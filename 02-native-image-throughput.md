---
layout: page
episode: 2
title: "起動は速いのに、なぜ Native Image 版の処理件数は JVM 版の約 4 割だったのか"
---

> **検証する問い** Native Image で起動が速くなるのは確かです。では、起動後のリクエスト処理でも有利なのでしょうか。
>
> **測ってわかったこと** Native Image 版の Quarkus は 10.84ms で起動を確認できました。一方、負荷をかけ続けたときの `/work` の処理件数は、Quarkus で JVM 版の 37%、Spring Boot で 44% でした。別に測った整数配列のソートでは、JVM の二つの最適化を切ると、両者の実行時間は約 45ms で並びました。

[前回](./01-native-image-build-startup.md)は、Spring Boot の起動確認が約 780ms 短くなる一方、ビルドには約 60 秒余計にかかることを見ました。同じプロセスを使い続ける限り、起動時間の短縮が効くのは一度だけです。一方、ハンドラの呼び出しや商品のソートにかかる時間は、リクエストのたびに積み重なります。

## 検証方法

Ryzen 9 9955HX の論理 CPU 2〜5 に HTTP アプリを固定し、wrk で負荷をかけました。`/work` は 200 件の商品を生成し、価格順に並べて上位 50 件を JSON で返します。

冒頭の数値と末尾の比較表では、Spring Boot 4.2.0、Quarkus 4.0.2、GraalVM 25.6.5.1 を使いました。ハンドラの呼び出し方を調べた構成は、Spring Boot 4.1.2、Quarkus 3.33.4、GraalVM 25.0.4 です。標準の JVM には Temurin 25.0.5.1 を使いました。

perf で関数名を確認できるよう、`-g` を付けてビルドし、生成された `.debug` ファイルをバイナリと同じディレクトリに置きました。

## Spring MVC がハンドラを呼び出すまで

Spring Boot 4.1.2 と Quarkus 3.33.4 に対し、64 接続で `/work` に 30 秒間負荷をかけました。

| 構成 | JVM（件/秒） | Native Image（件/秒） |
|---|---|---|
| Spring Boot 4.1.2 | 80,604 | 40,470 |
| Quarkus 3.33.4 | 100,956 | 86,648 |

JVM 版に対する Native Image 版の処理件数は、Spring Boot で約 50%、Quarkus で約 86% でした。そこで、デバッグ情報付きの Native Image 版を別途動かし、CPU がどの関数に時間を使っているか調べました。

Spring Boot の Native Image 版で perf の `cycles` を関数ごとに集計すると、`MethodHandleUtils::cast` が 6.28%、`LambdaForm::interpretName` が 5.81%、`MethodHandleIntrinsicImpl::execute` が 5.74%。合計で**約 18%** です。呼び出し先を含まない、各関数自身の割合です。

[Spring MVC の InvocableHandlerMethod](https://raw.githubusercontent.com/spring-projects/spring-framework/main/spring-web/src/main/java/org/springframework/web/method/support/InvocableHandlerMethod.java) にはリフレクションでハンドラを呼び出す経路があります。JDK 18 以降の [コアリフレクションの実装](https://openjdk.org/jeps/416)は MethodHandle を使います。今回のプロファイルには、MethodHandle の処理手順を解釈する関数が現れていました。

一方、Quarkus の Native Image 版では、同じ三つの関数は perf の集計に現れませんでした。サンプルがないことだけで、呼び出しが一度もなかったとは言えません。

約 18% は Spring Boot の Native Image 版の中での割合です。JVM 版との差のうち何割がハンドラの呼び出しに由来するかを知るには、同じアプリで呼び出し方だけを変えて比較する必要があります。

## ソートで命令数が増えたのはなぜか

100 万個の整数を並べると、Native Image 版は JVM 版の **5.5 倍の命令**を実行しました。何がそんなに増えたのでしょうか。手がかりは、速かった JVM 版のほうにありました。

ここで使うのは、毎回同じ疑似乱数列を作って `Arrays.sort(int[])` に渡すベンチマークです。先ほどの `/work` は商品オブジェクト 200 件を価格順に並べる `List.sort` を使います。ここからは、HTTP の処理件数とは切り離して、同じ Java コードからどうして違う命令列が生まれるのかを追います。

### JVM が置き換えていた二つの処理

HotSpot のコンパイルログを `-XX:+PrintIntrinsics` で見ると、`DualPivotQuicksort` に次の 2 行がありました。

    @ 42   java.util.DualPivotQuicksort::sort (13 bytes)   (intrinsic)
    @ 511  java.util.DualPivotQuicksort::partition (17 bytes)   (intrinsic)

`intrinsic` は、JVM が特定のメソッドを認識して、専用の実装に置き換えた印です。[JDK 25 のソース](https://github.com/openjdk/jdk25u/blob/master/src/java.base/share/classes/java/util/DualPivotQuicksort.java)で呼び出し元を見ると、二つの役割がわかります。

- **分割（`partition`）**　基準値と比べて、配列をいくつかの区間に分けます。大きな区間はさらに分割します。
- **仕上げ（`sort`）**　区間が十分小さくなったら、その中を並べます。ログの 13 バイトの `sort` は、この仕上げを呼び出すメソッドです。

[HotSpot の C2 コンパイラ](https://github.com/openjdk/jdk25u/blob/master/src/hotspot/share/opto/library_call.cpp)では、この二つにそれぞれ `_arrayPartition` と `_arraySort` という名前が付いています。そこで、同じ JVM のまま `-XX:+UnlockDiagnosticVMOptions -XX:DisableIntrinsic=_arrayPartition` のように指定して、一つずつ置き換えを止めてみました。

| 実行条件 | 1 回の時間 | 実行命令数 | 分岐予測ミス |
|---|---:|---:|---:|
| JVM 標準 | 6.59ms | 58.5 億 | 3,194 万 |
| 仕上げの置き換えだけ無効 | 19.59ms | 187.9 億 | 1 億 613 万 |
| 分割の置き換えだけ無効 | 32.95ms | 144.6 億 | 2 億 9,420 万 |
| 両方無効 | 45.57ms | 272.6 億 | 3 億 6,630 万 |
| Native Image | 45.20ms | 320.7 億 | 3 億 5,882 万 |

Ryzen 9 9955HX の同じ論理 CPU 1 個に固定し、Temurin 25.0.5.1 と GraalVM Native Image 25.0.4 を各条件で 3 回ずつ起動しました。1 回の時間は配列の確保と値の生成を含み、60 回のうち最後の 20 回の中央値です。命令数と分岐予測ミスは `perf stat` で測った、起動や JIT を含むプロセス全体のユーザーモードの合計です。表には各指標について 3 プロセスの中央値を載せています。

<div data-chart="sort"></div>

**二つとも無効にすると、JVM 版も約 45ms かかりました。** 命令数は約 214 億増え、JVM 標準と Native Image 版の差（約 262 億）の 82% に相当します。専用の実装を使えるかどうかで、差の大半を説明できます。残る約 48 億命令の内訳はわかりません。配列の境界チェックがどれだけ占めるかも、この比較からは決められません。

### 命令数が多いほうが、なぜ速いのか

表の真ん中の 2 行を見比べてください。仕上げの置き換えを止めたほうが、分割の置き換えを止めたときより約 43 億命令も多いのに、1 回あたり約 13ms 早く終わっています。

違いが際立つのが分岐予測ミスです。分割の置き換えを止めると、標準の約 3,200 万回から約 2 億 9,400 万回に増えました。疑似乱数を一つずつ基準値と比較して左右に振り分けると、次の値がどちらに行くかを CPU が予測するのは難しくなります。では、標準の JVM はどう振り分けていたのでしょうか。

`perf record` で JVM 標準の実行を追うと、ユーザーモードのサイクルの 38.2% が `libsimdsort.so` の `partition_avx512_unrolled` に集まっていました。この関数から、振り分けに使う命令を抜き出します。

    vpcmpnltd   k1,zmm1,zmm7
    knotw       k2,k1
    vpcompressd ZMMWORD PTR [r11+r10*4]{k2},zmm1
    vpcompressd ZMMWORD PTR [r11+rdx*4+0x40]{k1},zmm1

最初の命令は **32 ビット整数 16 個を一度に比較**します。基準値以上の位置に 1 を立てた 16 ビットのマスクが `k1` に入り、それを反転した `k2` は基準値未満の位置を示します。あとは [`vpcompressd`](https://www.felixcloutier.com/x86/vpcompressd) が、それぞれのマスクで選んだ値を隙間なく詰めて書き出します。

たとえば、基準値が 5 で、先頭の 4 個が `[7, 2, 9, 1]` なら、片方に `[2, 1]`、もう片方に `[7, 9]` がまとまって書かれます。**値ごとに分岐しなくても、左右への振り分けが済む**わけです。

<div data-chart="partition"></div>

両方の置き換えを止めた JVM 版と Native Image 版では、`libsimdsort.so` にサンプルはありませんでした。分岐予測ミスだけで時間差を何ミリ秒とまでは言えませんが、分割をまとめて処理できると、命令数に加えて予測の難しい分岐も減ることがわかります。

## 実行時の型が一つでも、学習に使う処理で結果が変わる

インターフェースを通してメソッドを呼び出す処理も比べました。実行時に現れる型が 1 種類の `poly1` と 4 種類の `poly4` です。Native Image 版ではどちらも 48.7ms でした。`poly1` の perf のサンプルは 99.9% が `dispatch` に集中し、逆アセンブルでも間接呼び出しが残っていました。

JIT は実行中に集めた情報から「ここには今のところ同じ型しか来ていない」と判断できます。そこで、その型を前提に呼び出し先の処理を呼び出し元に埋め込みます（インライン化）。別の型が来たら、最適化を取り消して実行を続けられます（脱最適化）。

AOT でも、静的解析や[プロファイルに基づく最適化（PGO）](https://www.graalvm.org/latest/reference-manual/native-image/optimizations-and-performance/PGO/)で呼び出し先を絞れます。学習データの影響を見るため、GraalVM 25.0.4 の Native Image で全条件を `-O3` にそろえ、学習に使う処理を変えました。

| 1 回の実行時間 | 標準の推定プロファイル | 全種目で学習 | poly1 だけで学習 |
|---|---:|---:|---:|
| poly1 | 51.83ms | 51.84ms | **8.67ms** |
| alloc | 25.28ms | **3.91ms** | 未計測 |

PGO の比較には論理 CPU 12〜15 を使い、各種目を 15 回ずつ実行して学習させました。計測は条件ごとにプロセスを 3 回起動し、それぞれ 60 回中最後の 20 回の中央値を取り、さらに 3 個の中央値を取りました。

全種目のデータを使うと、大量のオブジェクトを作る `alloc` は短縮し、`poly1` はほぼ変わりません。ところが `poly1` だけで学習すると、同じ入力の処理時間は約 6 分の 1 になりました。型が混ざる本番の処理で同じ効果を期待できるかは、実際の型の出現頻度に近いデータで確かめる必要があります。

## HotSpot はいつ C2 でコンパイルするのか

ここで、標準の JVM が「よく実行される処理」をどう見分けるかを見てみます。HotSpot の段階的コンパイルでは、C1 で実行の傾向を記録し、頻繁に通るメソッドを C2 でさらに最適化する経路があります。

今回の Temurin 25.0.5.1 で `-XX:+PrintFlagsFinal` を使って設定を確認しました。[HotSpot の判定式](https://github.com/openjdk/jdk25u/blob/master/src/hotspot/share/compiler/compilationPolicy.cpp#L285-L375)に当てはめると、実行時の型や分岐を詳しく記録する段階（レベル 3）から C2（レベル 4）に進む目安は次のとおりです。ここでは負荷によるしきい値の補正を 1 倍とします。

| 判定する場面 | C2 の候補になる目安 |
|---|---|
| メソッドの呼び出し | 呼び出しが 5,000 回以上、または呼び出しが 600 回以上で、呼び出しとループの後方分岐が合計 15,000 回以上 |
| 実行中のループ | 後方分岐が 40,000 回以上 |

後方分岐は、たとえばループの末尾から先頭へ戻る動きです。長いループでは、メソッドから戻る前に、途中から実行できる機械語を用意して切り替えることもあります。これを OSR（On-Stack Replacement）と呼びます。

**5,000 リクエストでアプリ全体が暖まるわけではありません。** たとえば `/work` のハンドラを 1 回呼ぶ間に、商品を作るループは 200 回繰り返されます。HotSpot は通常の呼び出し用のコードを作るときにも、[すでにどの段階まで OSR 版を作ったか](https://github.com/openjdk/jdk25u/blob/master/src/hotspot/share/compiler/compilationPolicy.cpp#L1332-L1347)を考慮します。ループの多いメソッドなら、表の呼び出し回数に届く前に通常版も C2 でコンパイルされる場合があります。

また、レベル 3 での判定には[プロファイルに記録された回数の増分](https://github.com/openjdk/jdk25u/blob/master/src/hotspot/share/compiler/compilationPolicy.cpp#L1283-L1299)を使います。コンパイル待ちの行列が長くなるとしきい値も上がります。さらに、コンパイラが機械語を作っている間にも、アプリは次のリクエストを処理しています。

[第8回](./08-build-startup-request-costs.md)では Spring Boot と Quarkus に送るリクエストの頻度を変え、C2 コンパイルが完了するまでの時間と、その間に処理した件数を測ります。

## 同じ Graal を JIT として使ってみる

Graal を JVM 上の JIT として使うとどうなるでしょうか。Oracle GraalVM 25.0.4 で `-XX:+UnlockExperimentalVMOptions` を指定し、`-XX:-UseJVMCICompiler`（C2）と `-XX:+UseJVMCICompiler`（Graal JIT）を比べました。`poly4` を 60 回実行し、起動やコンパイルも含むプロセス全体のユーザーモードの命令数とサイクル数を `perf stat` で測りました。各設定で 3 回起動し、指標ごとに中央値を取りました。

| | 命令数 | IPC | cycles |
|---|---|---|---|
| C2 | 562 億 | 3.71 | 151 億 |
| Graal JIT | **242 億** | **5.86** | 41.4 億 |

各プロセスの最後の 20 回に絞ると、1 回あたりの実行時間の中央値は C2 で 51.81ms、Graal JIT で 12.08ms でした。プロセス全体の命令数も約 57% 減っています。どの呼び出し先をインライン化したかは、この数字だけではわかりません。

Quarkus 4.0.2 の `/work` では、標準の JVM が毎秒 109,294 件、Graal JIT が 113,878 件でした。単発の測定で、JDK の配布元も違うため、この差をそのままコンパイラの効果とはみなせません。

## JIT を使いながら起動を速くする

[JDK 25 の AOT キャッシュ](https://openjdk.org/jeps/515)では、事前にアプリを動かして得たメソッドの実行プロファイルを次の起動で再利用できます。まず Spring Boot 4.1.2 で試しました。

- 起動直前から `/hello` の HTTP 200 を確認するまでの中央値は、論理 CPU 4 個で **764ms → 367ms**、1 個で 1,886ms → 945ms
- 定常時の処理件数は毎秒 87,300 件から 90,200 件へ約 3% 増加

定常時の数字は 45 秒間ウォームアップしてから 30 秒間ずつ 2 回測ったときの集計です。上の表と同じ試験では毎秒 80,604 件から 90,673 件へ約 12.5% 増えており、伸び幅は一定ではありません。起動確認までの時間はほぼ半分にできました。

## 起動から初回応答までの時間（TTFR）と定常時の処理件数

TTFR はプロセスの起動直前から、起動確認用の `/hello` で HTTP 200 を確認するまでの時間です。`/work` の初回処理や、応答本文を最後まで受け取る時間は含めていません。

| 構成 | ビルド | バイナリ |  TTFR| /work rps |
|---|---|---|---|---|
| spring jvm | — | — | 819.07ms | 86,568 |
| spring native | 64s | 87.8MB | 39.23ms | 37,701 |
| quarkus jvm | — | — | 431.91ms | 109,294 |
| quarkus native | 約 68s（再ビルド） | 59.2MB | 10.84ms | 40,128 |
| spring jvm-aot | — | — | 378.50ms | 92,451 |
| quarkus graal-jvm | — | — | 510.50ms | 113,878 |

ttfr は 20 回の中央値です。ファイルサイズは生成したバイナリの大きさです。`/work` の毎秒の処理件数は、同じフレームワークの JVM 版を基準にすると Spring Boot で約 44%、Quarkus で約 37% でした。

<div data-chart="ttfr"></div>

Quarkus 3.33.4 ではこの比率が約 86% だったのに対し、4.0.2 では約 37% です。GraalVM のバージョンも初期化のコードも異なるため、差の原因は特定できません。Quarkus 4.0.2 の Native Image 版では、試験全体のサーバーログに接続切断によるエラーも残っていました。上の件数は wrk が集計した応答数です。

## プロセスはどれくらい長く動くか

今回の HTTP サーバーでは、Native Image 版は約 11〜39ms で `/hello` の HTTP 200 を確認できました。短いジョブや頻繁に起動するサービスでも、最初の処理までにかかる時間を比べる価値があります。

一方、長時間動き続けるサービスでは、起動時に一度だけかかる時間より、ハンドラの呼び出しや配列の操作で毎回かかる時間が効いてきます。今回の `/work` のような処理が中心なら、私は JIT を残し、AOT キャッシュで起動時間を短くします。

今回の結果は一つの環境で測ったものです。特に MethodHandle の影響は、フレームワークがハンドラをどう呼び出すかによって変わります。

次回は [V8 の最適化](./03-v8-jit-performance.md) で JavaScript が C や Java の速さにどこまで迫れるかを調べます。
