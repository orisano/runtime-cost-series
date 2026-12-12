---
layout: page
episode: 4
title: "手書きのクラスは二つ。7,134 個の Method を持っているのは誰か"
---

> **測ってわかったこと** Spring Boot の JVM 版でヒープダンプをたどると、5,536 個が JDK のメソッド一覧にあった。強い参照だけで到達できたのは、全体のうち 1,843 個だった。

Spring Boot 4.2.0 で商品を並べて JSON で返すアプリを作った。手書きのクラスはコントローラの `App` と商品を表す `App.Item` だけだ。ところが、Spring Boot の JVM 版で負荷終了後に採ったヒープダンプには、メソッドの情報を表す `java.lang.reflect.Method` が **7,134 個**あった。

Native Image のビルドログには、リフレクション用に 4,527 メソッドを登録したという記録もある。では、JVM 版が実行中に持っているメソッドの情報は、誰が使うためのものだろう。

ここで数えたのは、実行中のオブジェクトだ。ビルド時に登録したメソッド数とは単位が違うので、二つの数値の差からメモリの節約量はわからない。まず、どのクラスに宣言されたメソッドなのかを調べた。`org.springframework` 以下が 3,827 個、`java.lang` 以下が 1,075 個、`tools.jackson` 以下が 1,007 個。アプリの 2 クラスは合わせて 37 個だった。これはオブジェクトの個数で、同じメソッドを表すコピーも含む。

ただし、Spring のクラスに宣言されたメソッドでも、その情報を持ち続けているのが Spring とは限らない。そこで、GC が生存判定の起点にする **GC ルート**から、フィールドや配列要素を通って各 `Method` に至る参照経路を調べた。

## 最も多かったのは JDK のリフレクションキャッシュ

たとえば Jackson の `ObjectMapper` には、次の経路があった。矢印は参照の向きで、途中のコレクションは省略した。

    GC ルート（JNI グローバル参照）
      → AppClassLoader
      → ObjectMapper の Class オブジェクト
      → reflectionData（SoftReference）
      → Class$ReflectionData
      → declaredPublicMethods（Method 配列）
      → Method

[JDK の Class](https://github.com/openjdk/jdk25u/blob/master/src/java.base/share/classes/java/lang/Class.java#L2798-L2850) は、リフレクションで調べたメソッドの一覧をキャッシュする。`declaredMethods`、`declaredPublicMethods`、`publicMethods` の 3 種類の配列をたどり、同じオブジェクトを一度だけ数えると、**5,536 個、全体の約 78%** が見つかった。

ここで重要なのは、途中に [`SoftReference`](https://docs.oracle.com/en/java/javase/25/docs/api/java.base/java/lang/ref/SoftReference.html) があることだ。ほかに強い参照がなければ、メモリが必要になったときに GC がこの参照をクリアできる。たとえば `ObjectMapper` のキャッシュから届く 332 個には、強い参照だけで届く経路が一つも見つからなかった。

## Tomcat と Spring が強い参照を持つ場合もある

Tomcat では、クラスごとのメソッド一覧を持つ静的フィールドから 288 個の `Method` にたどり着いた。Spring では、Bean を作るメソッドの候補を保存するキャッシュから 170 個に届いた。

    Tomcat
    IntrospectionUtils.objectMethods
      → ConcurrentHashMap の値 → Method 配列 → Method

    Spring Boot
    SpringApplication.shutdownHook
      → contexts → アプリケーションコンテキスト
      → beanFactory → factoryMethodCandidateCache
      → ConcurrentHashMap の値 → Method 配列 → Method

ここで一つ、数え方に落とし穴がある。[JDK が Method をコピーするとき](https://github.com/openjdk/jdk25u/blob/master/src/java.base/share/classes/java/lang/reflect/Method.java#L142-L165)、コピーの `root` フィールドに元の `Method` への参照を残す。Tomcat が持つ 288 個からこの参照をたどると、別の 279 個に届いた。これらはすべて JDK のキャッシュからも参照されていた。ここでの `root` は `Method` のフィールド名で、探索の起点にした GC ルートとは別物だ。

![Tomcat が持つコピーの root から、JDK のキャッシュも参照する元の Method に強い参照が届く。](./assets/figures/method-root.svg)

つまり、JDK がキャッシュを手放しても、Tomcat がコピーを持つ限り、元のオブジェクトは残る。

この依存関係を確かめるため、ダンプから作ったグラフで、Tomcat の `objectMethods` への参照を 1 本だけ外してみた。すると、**強い参照だけでは届かなくなる `Method` が 564 個**あった。Spring の `factoryMethodCandidateCache` だけを外すと 184 個だった。どちらもコピーから先の参照を含む。実際の JVM でキャッシュを消したり、回収量を測ったりしたわけではない。

## 7,134 個のうち、強い参照だけで届くのは何個か

元のグラフで各オブジェクトを一度ずつ数えると、次のようになった。

| Method の所在 | 強い参照だけで届く | ソフト参照を通って初めて届く | 合計 |
|---|---:|---:|---:|
| JDK のメソッド一覧にある | 745 | 4,791 | 5,536 |
| 一覧の外にあるコピー | 1,098 | 500 | 1,598 |
| **合計** | **1,843** | **5,291** | **7,134** |

一覧の外にあるコピーのうち、ソフト参照経由でのみ届く 500 個は、Spring の `ConcurrentReferenceHashMap` が使う `SoftEntryReference` を通る経路にあった。**ダンプに残っていた 7,134 個のうち、強い参照だけで届いたのは約 26%**。残りが次の GC で消えるという意味ではない。

## 参照をどう調べたか

スレッドを数えた試験とは別に、同じ負荷をかけた JVM で `jcmd GC.heap_dump` を実行した。今回の [HPROF](https://github.com/openjdk/jdk25u/blob/master/src/hotspot/share/services/heapDumper.cpp) には、`Class` から `reflectionData` と `annotationType` への参照が直接記録されていなかった。そこでダンプの直前に Java エージェントで既存の参照先を読み、クラスとの対応を弱参照で記録した。エージェント自身が強い参照でキャッシュを保持しないためだ。

この対応を使って二つのフィールドをグラフに補い、GC ルートから 2 通りの探索を行った。まず `Reference.referent` をたどらずに探索し、次にソフト参照の参照先だけを加えた。弱参照やファントム参照の参照先はどちらでも除外した。集計はこのグラフで確認できた経路に基づく。エージェントを使わない別の JVM でも、7,139 個のうち 5,534 個が JDK のメソッド一覧にあった。
