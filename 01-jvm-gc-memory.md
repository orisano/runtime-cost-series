---
layout: page
episode: 1
title: "Spring Boot のスレッドが 46 本から 27 本に。Native Image で何が減ったのか"
---

> **検証する俗説** 「Native Image にすると、Java のスレッドが大幅に減る」
>
> **測ってわかったこと** Spring Boot では 46 本から 27 本に減ったが、Tomcat のワーカーの差は 1 本だけだった。残る 18 本の差は、両方で同じ GC を使うと 8〜10 本に縮んだ。

Spring Boot で同じ Web アプリを動かし、負荷をかけた直後に OS のスレッドを数えた。19 本の差を説明するために、まずスレッド名を調べ、次に CPU の数やメモリの上限を変えてみた。

ヒープにも似た謎があった。自分で書いたクラスは二つなのに、メソッドの情報を表す `java.lang.reflect.Method` が 7 千個以上も残っていた。誰が何のために持っているのか。スレッド名とヒープダンプから、アプリの裏でランタイムとフレームワークが引き受けている仕事をたどってみた。

## 19 本の差を、スレッド名から分解する

Spring Boot 4.2.0 で、200 件の商品を作り、価格順に並べて上位 50 件を JSON で返す `/work` を用意した。Ryzen 9 9955HX の論理 CPU 4 個を使い、最大ヒープはどちらも `-Xmx1g`。起動確認から 2 秒後に、wrk で 16 接続、25 秒間の負荷をかけた。

負荷終了直後に Linux の `/proc/<pid>/task` で OS スレッドを数えた。JVM 版はその後に `jcmd Thread.print` を採り、スレッド ID で名前を照合した。診断のために起動した `Attach Listener` は表に含めていない。

| 役割 | JVM | Native Image | 差 |
|---|---:|---:|---:|
| Tomcat のリクエスト処理（`exec`） | 19 | 18 | 1 |
| 接続の受け付けと監視（`Acceptor`、`Poller`） | 2 | 2 | 0 |
| G1 の GC スレッド | 8 | 0 | 8 |
| JIT コンパイラ（C1、C2） | 2 | 0 | 2 |
| その他 | 15 | 7 | 8 |
| **合計** | **46** | **27** | **19** |

まず G1 の 8 本。内訳は `GC Thread#0` から `#3` の 4 本と、`G1 Main Marker`、`G1 Conc#0`、`G1 Refine#0`、`G1 Service` が各 1 本だ。GraalVM 25.6.5.1 で作った今回の Native Image 版が使う [Serial GC](https://www.graalvm.org/latest/reference-manual/native-image/optimizations-and-performance/MemoryManagement/) は、回収処理を 1 本のスレッドで行う。G1 の並列処理やバックグラウンド作業のためのスレッドは必要ない。

次に JIT の 2 本。HotSpot では、実行中に機械語を生成する `C1 CompilerThread0` と `C2 CompilerThread0` が動いていた。Native Image ではビルド時に機械語を生成するので、この 2 本もない。

### JVM のまま GC と JIT を切り替えてみる

GC とコンパイラの分は、HotSpot の設定を変えても確かめられる。Temurin 25.0.5.1 で同じアプリを起動し、同じ負荷をかけた。

| 設定 | Tomcat の exec | G1 | C1・C2 | それ以外 | 合計 |
|---|---:|---:|---:|---:|---:|
| 標準（G1） | 19 | 8 | 2 | 17 | 46 |
| `-XX:+UseSerialGC` | 19 | 0 | 2 | 17 | 38 |
| 上と同じ GC で `-Xint` を指定 | 20 | 0 | 0 | 17 | 37 |

Serial GC に替えると G1 の 8 本が消えた。インタプリタだけで実行する `-Xint` ではコンパイラの 2 本も消えたが、合計は 1 本しか減っていない。Tomcat のワーカーが 1 本多かったからだ。

Quarkus 4.0.2 ではもっと分かりやすい。全体は JVM 版が 47 本、Native Image 版が 29 本だったが、**`executor-thread` はどちらも 19 本、Vert.x のイベントループもどちらも 4 本**だった。どの数も負荷終了時点の本数で、プールの上限や同時に処理できる件数を示してはいない。

## このマシンだから差が大きくなったのか

**19 本の差のうち 8 本は、今回の環境で HotSpot が G1 を選び、4 CPU に合わせてスレッドを起動したことで生じた。** では、同じアプリを小さなコンテナに移したら、この差はどこまで残るだろう。

HotSpot には、マシンの条件に合わせて GC の種類やワーカー数などを自動で決める仕組みがある。これを *ergonomics* と呼ぶ。今回の Temurin 25.0.5.1 では、[サーバー向けと判定する条件](https://github.com/openjdk/jdk25u/blob/master/src/hotspot/share/runtime/os.cpp#L1802-L1835)を満たすと [G1、それ以外では Serial GC が選ばれる](https://github.com/openjdk/jdk25u/blob/master/src/hotspot/share/gc/shared/gcConfig.cpp#L88-L104)。

ここで見るメモリ量は、`-Xmx` で指定した最大ヒープではない。冒頭の試験は `-Xmx1g` だが、GC の起動ログに出たメモリ量は **29,759 MiB** だった。アプリを 4 CPU に固定しても、マシンのメモリは制限していなかったからだ。

### CPU を 1 個から 8 個まで変える

Spring Boot に使わせる論理 CPU を `taskset` で変えた。最大ヒープは 1 GiB のまま、各構成でプロセスを 3 回起動し、毎回 16 接続で 6 秒間 `/work` に負荷をかけた。Tomcat の `exec` は試行ごとに本数が変わるので、ここでは**各プロセスの合計から `exec` だけを引いた本数**を比べる。表は負荷終了直後の中央値だ。各条件とも、`exec` を除いた本数は 3 回とも同じだった。

| 論理 CPU | HotSpot が選んだ GC | G1 の本数 | JVM 版（exec 除外） | Native Image 版（exec 除外） | 差 |
|---|---|---:|---:|---:|---:|
| 1 | Serial | 0 | 19 | 9 | 10 |
| 2 | G1 | 6 | 25 | 9 | 16 |
| 4 | G1 | 8 | 27 | 9 | 18 |
| 8 | G1 | 13 | 32 | 9 | 23 |

1 CPU から 2 CPU では GC の種類が変わった。2 CPU から 8 CPU では同じ G1 でも、並列処理に使う `GC Thread` が 2 本から 8 本に、並行マーキングの `G1 Conc` が 1 本から 2 本に増えた。設定上のワーカー数と実際に起動した本数は区別した。たとえば 4 CPU の起動ログでは `Concurrent Refinement Workers: 4` だが、終了時にいたのは `G1 Refine#0` の 1 本だった。

CPU を減らすと必ず GC スレッドがなくなるわけでもない。1 CPU で `-XX:+UseG1GC` を指定すると、G1 関連は 5 本になった。逆に 4 CPU で `-XX:+UseSerialGC` を指定すると、`exec` を除いた JVM 版は 19 本になり、1 CPU の既定値と一致した。

### 4 CPU のまま、メモリ上限を変える

次は Linux の cgroup v2 で、アプリのメモリ上限だけを変えた。最大ヒープはどちらも `-Xmx512m` に固定した。

| メモリ上限 | HotSpot の GC | JVM 版（exec 除外） | Native Image 版（exec 除外） | 差 |
|---|---|---:|---:|---:|
| 1 GiB | Serial | 19 | 9 | 10 |
| 2 GiB | G1 | 27 | 9 | 18 |

この環境で GC が切り替わるメモリの境目は、HotSpot の判定式にある 2 GiB から 256 MiB を引いた **1,792 MiB** だ。4 CPU で JVM の起動ログを確認すると、1,791 MiB では Serial、1,792 MiB では G1 だった。CPU 側は利用可能な論理 CPU が少なくとも 2 個必要で、プロセッサの構成も判定に関わる。1 CPU では、メモリ上限を 2 GiB にしても Serial のままだった。

Native Image 版では、ここまで同じ Serial GC のバイナリを使っている。CPU やメモリの割り当てを変えても、起動時に G1 へ切り替わることはない。

### Native Image でも G1 を選ぶとどうなるか

同じ Spring Boot アプリを [`--gc=G1`](https://www.graalvm.org/latest/reference-manual/native-image/optimizations-and-performance/MemoryManagement/) でビルドした。4 CPU、最大ヒープ 1 GiB、16 接続、6 秒間の条件で、GC とランタイムの組み合わせを比べた。各 3 回の中央値を示す。

| ランタイム | GC | G1 関連 | JIT | それ以外（exec 除外） | 合計（exec 除外） | RSS |
|---|---|---:|---:|---:|---:|---:|
| HotSpot | G1 | 8 | 2 | 17 | 27 | 395.5 MiB |
| Native Image | G1 | 8 | 0 | 11 | 19 | 182.5 MiB |
| HotSpot | Serial | 0 | 2 | 17 | 19 | 321.0 MiB |
| Native Image | Serial | 0 | 0 | 9 | 9 | 155.4 MiB |

**標準の組み合わせでは 18 本あった差が、両方を G1 にすると 8 本、両方を Serial にすると 10 本になった。** いずれも Tomcat の `exec` を除いた差だ。

意外だったのは、Native Image で Serial から G1 に替えると、8 本ではなく **10 本** 増えたことだ。G1 の 8 本のほかに、VM 操作用と定期処理用のスレッドも 1 本ずつ現れた。冒頭で「その他」にまとめたスレッドにも、GC の選択で変わるものがあった。

## 「その他」の 8 本は、仕事ごとなくなったのか

冒頭の 19 本の差に戻ろう。Tomcat のワーカーが 1 本、G1 が 8 本、JIT が 2 本。残りの 8 本は、HotSpot を Serial GC に替えても残った。Native Image の Serial 版でそれぞれの仕事を追うと、同じ仕事を別のスレッドが引き受ける場合と、機能や実装そのものが違う場合があった。

### 後始末をするのは誰か

たとえば `Common-Cleaner`。JDK は、オブジェクトが使われなくなったときにリソースを解放するため、共通の Cleaner を持っている。専用スレッドが見えない Native Image では、どこで後始末をしているのだろう。

Spring Boot とは別の小さな Java プログラムで、JDK 内部の `CleanerFactory.cleaner()` に、実行中のスレッド名を出力する処理を登録した。対象のオブジェクトへの参照を手放し、`System.gc()` で回収を促した。また、GC の管理用オブジェクト（MXBean）が通知に対応する場合は、リスナーを登録して通知を受け取るスレッドも調べた。

| 実際に動いた処理 | HotSpot・G1 | HotSpot・Serial | Native Image・Serial |
|---|---|---|---|
| 共通 Cleaner の後始末 | Common-Cleaner | Common-Cleaner | Reference Handler |
| GC 通知の受信 | Notification Thread | Notification Thread | 1 秒以内に受信なし |

Native Image の [`ReferenceHandlerThread`](https://github.com/oracle/graal/blob/master/substratevm/src/com.oracle.svm.core/src/com/oracle/svm/core/heap/ReferenceHandlerThread.java) は参照を処理したあと、[共通 Cleaner のキューも処理する](https://github.com/oracle/graal/blob/master/substratevm/src/com.oracle.svm.core/src/com/oracle/svm/core/heap/ReferenceHandler.java)。**専用の 1 本は減っても、後始末は残る。** Native Image の G1 版でも、同じプログラムで後始末をしたのは `Reference Handler` だった。アプリが `Cleaner.create()` で作った独自の Cleaner はこの実験の対象外だ。

一方、HotSpot の [`Notification Thread`](https://github.com/openjdk/jdk25u/blob/master/src/hotspot/share/runtime/notificationThread.cpp) は GC などの通知を配送する。今回の Native Image の Serial GC では、二つの GC MXBean が返した通知情報はどちらも 0 件だった。GraalVM 25.6.5.1 に同梱された `IncrementalGarbageCollectorMXBean` と `CompleteGarbageCollectorMXBean` を読むと、どちらもリスナー登録メソッドの中身が空だった。ここでは、別のスレッドが同じ通知を届けているわけではない。

もう一つ、`Finalizer` は古い `finalize()` のためのスレッドだ。Native Image は [Finalizer とそのスレッドをビルド時に除外する](https://github.com/oracle/graal/blob/master/substratevm/src/com.oracle.svm.core/src/com/oracle/svm/core/heap/Target_java_lang_ref_Finalizer.java)。小さなプログラムを HotSpot で動かした場合も、`--finalization=disabled` を指定すると `Finalizer` は起動しなかった。

### HotSpot の内部処理を担う 4 本

| HotSpot のスレッド | 仕事と Native Image の Serial 版での違い |
|---|---|
| [VM Thread](https://github.com/openjdk/jdk25u/blob/master/src/hotspot/share/runtime/vmThread.hpp) | GC などの VM 操作を引き受ける。Native Image の[既定の実装](https://github.com/oracle/graal/blob/master/substratevm/src/com.oracle.svm.core/src/com/oracle/svm/core/thread/VMOperationControl.java)では、操作を依頼したスレッド自身がロックを取って実行する。 |
| [Monitor Deflation Thread](https://github.com/openjdk/jdk25u/blob/master/src/hotspot/share/runtime/monitorDeflationThread.cpp) | `synchronized` などで使うモニターが不要になると、オブジェクトから切り離す。今回の [Native Image のモニター実装](https://github.com/oracle/graal/blob/master/substratevm/src/com.oracle.svm.core/src/com/oracle/svm/core/monitor/MultiThreadedMonitorSupport.java)は、この切り離しを行わない。 |
| [VM Periodic Task Thread](https://github.com/openjdk/jdk25u/blob/master/src/hotspot/share/runtime/task.hpp) | HotSpot に登録された定期処理を実行する。Native Image では、たとえば性能カウンタの定期更新は [jvmstat をビルド時に有効にした場合](https://github.com/oracle/graal/blob/master/substratevm/src/com.oracle.svm.core/src/com/oracle/svm/core/jvmstat/PerfDataFeature.java)に [専用スレッド](https://github.com/oracle/graal/blob/master/substratevm/src/com.oracle.svm.core/src/com/oracle/svm/core/jvmstat/PerfManager.java)が担う。今回は有効にしていない。 |
| [Service Thread](https://github.com/openjdk/jdk25u/blob/master/src/hotspot/share/runtime/serviceThread.cpp) | HotSpot のクラスローダー管理領域の整理や、診断ツール向けのイベント処理などを引き受ける。 |

Native Image の G1 版では事情が変わる。GraalVM 25.6.5.1 の `SubstrateOptions` では、G1 を選ぶと `UseDedicatedVMOperationThread` が有効になる。実際、G1 版にだけ `VMOperationThread` と、Linux のスレッド名が `VM Periodic Tas` で始まるスレッドが現れた。後者が HotSpot とまったく同じ定期処理を担うかまでは確認していない。

### 最後の 1 本は、アプリを起動したスレッド

Linux で `java` と表示された 2 本のうち、プロセス ID と同じ ID のスレッドが起動役で、もう 1 本は負荷終了時に `jcmd` で `DestroyJavaVM` と表示された。[Linux の Java ランチャー](https://github.com/openjdk/jdk25u/blob/master/src/java.base/unix/native/libjli/java_md.c) は別のスレッドで Java の `main` を実行し、起動役はその終了を待つ。

小さなプログラムの `main` から `/proc/thread-self` を読むと、HotSpot ではプロセス ID とスレッド ID が異なり、Native Image では一致した。今回の [Native Image の起動処理](https://github.com/oracle/graal/blob/master/substratevm/src/com.oracle.svm.core/src/com/oracle/svm/core/JavaMainWrapper.java) では、起動役がそのまま `main` を実行できる。これで残りの 1 本も説明できる。

## スレッドが 19 本少ないと、メモリはどれだけ減るのか

冒頭の 25 秒間の試験で、Spring Boot の常駐メモリ（RSS）は負荷終了直後に JVM 版が **388.3 MiB**、Native Image 版が **158.6 MiB** だった。約 230 MiB の差を、スレッドのスタックで説明できるだろうか。

JVM 版で [Native Memory Tracking（NMT）](https://docs.oracle.com/en/java/javase/25/vm/native-memory-tracking.html) を有効にし、負荷終了直後に `jcmd VM.native_memory summary` で内訳を調べた。

| HotSpot の管理領域 | コミット済み |
|---|---:|
| Java ヒープ | 268.0 MiB |
| GC | 46.4 MiB |
| Metaspace（クラスのメタデータなど） | 31.5 MiB |
| Code（コンパイル済みのコードなど） | 24.2 MiB |
| Thread（スタックなど） | **4.1 MiB** |

スレッド関連は JVM 版の全体でも約 4 MiB だ。G1 の管理領域や実行時に生成したコードのほうが大きい。NMT のコミット量と Linux の RSS は別の指標なので、表の値を RSS から引いても Native Image との差額の内訳にはならない。

4 CPU で 6 秒間負荷をかけた試験では、HotSpot の GC を G1 から Serial に替えると、GC のコミット量は 46.4 MiB から 1.5 MiB に減った。一方、Java ヒープのコミット量は 269.0 MiB から 466.1 MiB に増え、RSS は 395.5 MiB から 321.0 MiB に減った。いずれも 3 回の中央値だ。**GC の選択はメモリにも効いたが、スレッドの本数から RSS の差は予測できない。**

では、いちばん大きい Java ヒープには何が残っているのだろう。コミット済みの領域には空きもある。実際に残っているオブジェクトをヒープダンプで調べた。

## アプリは 2 クラス。なぜ Method が 7,134 個もあるのか

手書きのクラスはコントローラの `App` と商品を表す `App.Item` だけだ。ところが、Spring Boot の JVM 版で負荷終了後に採ったヒープダンプには、メソッドの情報を表す `java.lang.reflect.Method` が **7,134 個**あった。

まず、どのクラスに宣言されたメソッドなのかを調べた。`org.springframework` 以下が 3,827 個、`java.lang` 以下が 1,075 個、`tools.jackson` 以下が 1,007 個。アプリの 2 クラスは合わせて 37 個だった。これはオブジェクトの個数で、同じメソッドを表すコピーも含む。

ただし、Spring のクラスに宣言されたメソッドでも、その情報を持ち続けているのが Spring とは限らない。そこで、GC が生存判定の起点にする **GC ルート**から、フィールドや配列要素を通って各 `Method` に至る参照経路を調べた。

### 最も多かったのは JDK のリフレクションキャッシュ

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

### Tomcat と Spring が強い参照を持つ場合もある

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

つまり、JDK がキャッシュを手放しても、Tomcat がコピーを持つ限り、元のオブジェクトは残る。

この依存関係を確かめるため、ダンプから作ったグラフで、Tomcat の `objectMethods` への参照を 1 本だけ外してみた。すると、**強い参照だけでは届かなくなる `Method` が 564 個**あった。Spring の `factoryMethodCandidateCache` だけを外すと 184 個だった。どちらもコピーから先の参照を含む。実際の JVM でキャッシュを消したり、回収量を測ったりしたわけではない。

### 7,134 個のうち、強い参照だけで届くのは何個か

元のグラフで各オブジェクトを一度ずつ数えると、次のようになった。

| Method の所在 | 強い参照だけで届く | ソフト参照を通って初めて届く | 合計 |
|---|---:|---:|---:|
| JDK のメソッド一覧にある | 745 | 4,791 | 5,536 |
| 一覧の外にあるコピー | 1,098 | 500 | 1,598 |
| **合計** | **1,843** | **5,291** | **7,134** |

一覧の外にあるコピーのうち、ソフト参照経由でのみ届く 500 個は、Spring の `ConcurrentReferenceHashMap` が使う `SoftEntryReference` を通る経路にあった。**ダンプに残っていた 7,134 個のうち、強い参照だけで届いたのは約 26%**。残りが次の GC で消えるという意味ではない。

### 参照をどう調べたか

スレッドを数えた試験とは別に、同じ負荷をかけた JVM で `jcmd GC.heap_dump` を実行した。今回の [HPROF](https://github.com/openjdk/jdk25u/blob/master/src/hotspot/share/services/heapDumper.cpp) には、`Class` から `reflectionData` と `annotationType` への参照が直接記録されていなかった。そこでダンプの直前に Java エージェントで既存の参照先を読み、クラスとの対応を弱参照で記録した。エージェント自身が強い参照でキャッシュを保持しないためだ。

この対応を使って二つのフィールドをグラフに補い、GC ルートから 2 通りの探索を行った。まず `Reference.referent` をたどらずに探索し、次にソフト参照の参照先だけを加えた。弱参照やファントム参照の参照先はどちらでも除外した。集計はこのグラフで確認できた経路に基づく。エージェントを使わない別の JVM でも、7,139 個のうち 5,534 個が JDK のメソッド一覧にあった。

## プロセスの合計からは、アプリの仕事量は読めない

冒頭で 19 本少なかったスレッドのうち、Tomcat のワーカーの差は 1 本だった。残る 18 本の差も、両方で G1 を使うと 8 本になる。ヒープに残った約 7 千個の `Method` も、その大半にはソフト参照を通らないと届かなかった。

だから、Native Image でスレッドが減ったときに、すぐにワーカーの上限を引き上げる理由はない。ヒープダンプで `Method` が目立っても、個数だけでメモリリークを疑うのは早い。まず、どのスレッドが減ったか、どの参照が残っているかを確かめたい。

次回は [GraalVM Native Image の起動時間とスループット](./02-native-image.md) を比べる。実行時のコンパイルを省くと、起動直後と負荷をかけ続けたあとで、性能はどう変わるのだろうか。
