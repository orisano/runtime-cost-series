---
layout: page
episode: 2
title: "Native Image で減った 19 本のスレッドのうち、8 本は GC の違いだった"
---

> **測ってわかったこと** Spring Boot の負荷試験後、OS スレッドは JVM 版が 46 本、Native Image 版が 27 本だった。ところが JVM 版の GC を Native Image 版と同じ Serial GC に替えるだけで、差は 19 本から 11 本に縮んだ。

同じマシンで同じアプリを動かし、使える CPU も最大ヒープもそろえた。それでも「Native Image にするとスレッドが 19 本減る」と期待して本番に持ち込むと、効果を大きく見積もりすぎるかもしれない。

理由は HotSpot の *ergonomics* にある。HotSpot は起動時に使える CPU やメモリに応じて、ガベージコレクタ（GC）の種類やワーカー数を自動で決める。今回のマシンでは G1 が選ばれた。一方、Native Image 版はビルド時に決まった Serial GC で動く。**両方を既定の設定で動かすと、ランタイムと一緒に GC も変わっていた。**

## 19 本のうち、リクエストを処理するワーカーの差は 1 本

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

## JVM のままでも 8 本減らせる理由

まず G1 の 8 本。内訳は `GC Thread#0` から `#3` の 4 本と、`G1 Main Marker`、`G1 Conc#0`、`G1 Refine#0`、`G1 Service` が各 1 本だ。GraalVM 25.6.5.1 で作った今回の Native Image 版が使う [Serial GC](https://www.graalvm.org/latest/reference-manual/native-image/optimizations-and-performance/MemoryManagement/) は、回収処理を 1 本のスレッドで行う。G1 の並列処理やバックグラウンド作業のためのスレッドは必要ない。

次に JIT の 2 本。HotSpot では、実行中に機械語を生成する `C1 CompilerThread0` と `C2 CompilerThread0` が動いていた。Native Image ではビルド時に機械語を生成するので、この 2 本もない。

### GC と JIT を一つずつ切り替える

GC とコンパイラの分は、HotSpot の設定を変えても確かめられる。Temurin 25.0.5.1 で同じアプリを起動し、同じ負荷をかけた。

| 設定 | Tomcat の exec | G1 | C1・C2 | それ以外 | 合計 |
|---|---:|---:|---:|---:|---:|
| 標準（G1） | 19 | 8 | 2 | 17 | 46 |
| `-XX:+UseSerialGC` | 19 | 0 | 2 | 17 | 38 |
| 上と同じ GC で `-Xint` を指定 | 20 | 0 | 0 | 17 | 37 |

Serial GC に替えると、Tomcat のワーカーは 19 本のまま、G1 の 8 本が消えた。**最初に見た 19 本の差のうち、約 4 割は JVM の GC を替えるだけで消えたことになる。** これはスレッド数の比較で、Serial GC でも同じ処理件数や停止時間になるかは別に測る必要がある。

インタプリタだけで実行する `-Xint` ではコンパイラの 2 本も消えたが、合計は 1 本しか減っていない。Tomcat のワーカーが 1 本多かったからだ。

Quarkus 4.0.2 ではもっと分かりやすい。全体は JVM 版が 47 本、Native Image 版が 29 本だったが、**`executor-thread` はどちらも 19 本、Vert.x のイベントループもどちらも 4 本**だった。どの数も負荷終了時点の本数で、プールの上限や同時に処理できる件数を示してはいない。

## 「その他」の 8 本は、仕事ごとなくなったのか

最初に見た 19 本の差に戻ろう。Tomcat のワーカーが 1 本、G1 が 8 本、JIT が 2 本。残りの 8 本は、HotSpot を Serial GC に替えても残った。Native Image の Serial 版でそれぞれの仕事を追うと、同じ仕事を別のスレッドが引き受ける場合と、機能や実装そのものが違う場合があった。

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

## 本番の JVM も G1 を選ぶか

今回の 19 本には、GC の選択で変わるものも、ランタイムごとに仕事の分担が違うものも含まれていた。監視に使っていた GC 通知が、今回の Native Image の Serial GC 版では届かなかった例もある。本数が少ないほど効率がよいとは限らない。

では、本番のコンテナが小さく、HotSpot が最初から Serial GC を選ぶとしたらどうか。[第3回](./03-jvm-gc-resources.md)では、同じアプリのまま CPU とメモリの割り当てを変え、スレッド数と常駐メモリの差を調べる。
