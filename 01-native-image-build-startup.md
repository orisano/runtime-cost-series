---
layout: page
episode: 1
title: "Spring Boot の起動を 819ms から 39ms に。Native Image の代償は？"
---

> **検証する俗説** 「GraalVM Native Image を使うと、Java アプリの起動が速くなる」
>
> **測ってわかったこと** Spring Boot の起動確認は 819ms から 39ms に縮んだ。一方、クリーンビルドは 4 秒から 64 秒に延びた。前の実行ファイルを残して空行を一つ足しただけでも、作り直すのに約 65 秒かかった。負荷をかけ続けると、商品の並べ替えと JSON 出力を行う処理のスループットは JVM 版の約 44% にとどまった。

サーバーが混み始めて、手元にあるバイナリからもう 1 台起動したい。そんなとき、起動が 0.8 秒早いのはありがたい。では、コードを 1 行直して、動作を確かめるために 1 回だけ起動したいときはどうだろう。

同じ Spring Boot アプリで、ビルドする人が待つ時間と、できあがったアプリが応答するまでの時間を分けて測った。

## 起動は約 21 倍速く、ビルドは約 16 倍長くなった

Spring Boot 4.2.0 を、Temurin 25.0.5.1 で動かす JVM 版と、GraalVM 25.6.5.1 で実行ファイルを作る Native Image 版に分けて比べた。

| 測ったもの | JVM 版 | Native Image 版 |
|---|---:|---:|
| Maven のビルド時間 | 4.01 秒 | 64.12 秒 |
| ビルド時のピーク RSS | 510 MiB | 7.21 GiB |
| 起動直前から `/hello` の HTTP 200 を確認するまで | 819.07ms | 39.23ms |
| 起動確認直後の RSS | 189.0 MiB | 80.9 MiB |

ビルドには Maven を使い、テストを省いて `clean package` と `clean -Pnative native:compile` を各 1 回実行した。ビルド時間には依存関係の解決なども含まれる。ソースの一部だけを変えたときの差分ビルドや、毎回の待ち時間を示す値ではない。

RSS は物理メモリに載っているページの合計で、ビルド時は親子のプロセスのうち最も大きかったピーク値を示す。起動時間と起動直後の RSS は、アプリを論理 CPU 4 個で 20 回起動したときの中央値だ。`/hello` は固定文字列を返すだけで、商品の並べ替えや JSON への変換はまだ実行していない。

**ビルドが 1 回なら、何回起動すると時間の差が埋まるか。** ビルド時間の差は 60.11 秒。起動 1 回あたりの短縮は約 0.78 秒。単純に足し合わせると、同じ実行ファイルを 78 回起動したところで、起動時間の短縮分がビルドの追加時間を上回る。

<div data-chart="startup"></div>

もちろん、78 回が採用の目安になるわけではない。CI であらかじめビルドできれば、急にアクセスが増えても、サーバーを増やすたびにビルドを待つ必要はない。逆に、更新のたびにビルドの完了を待つなら、その 1 分は毎回デプロイにかかる。複数台を並行して起動する場合も、利用者の待ち時間が台数分短くなるわけではない。

## ビルドの 64 秒で何をしているのか

Native Image は、実行時に呼び出され得るコードを解析し、あらかじめ機械語に変換する。今回のビルドログでは、到達可能と判定されたのは **19,659 型、100,361 メソッド**。解析に 10.9 秒、メソッドのコンパイルに 25.6 秒かかった。ビルドにはマシンの論理 CPU 32 個を使える状態だった。

さらに、初期化したオブジェクトの一部を実行ファイルに保存する。今回のログでは、この領域（image heap）は 37.69 MiB で、425,618 個のオブジェクトと 521 個のリソースを含んでいた。起動時にその場で作る必要がないぶん、開発者は何をビルド時に作ってよいかを考える必要がある。

## 空行を一つ足しても、また 1 分待つのか

冒頭の疑問に戻ろう。前回のビルド結果が残っていれば、コードを少し直したときの待ち時間は短くなるだろうか。

ここでは依存関係を取得済みの状態で Maven をオフラインで動かし、論理 CPU 32 個を使えるようにした。クリーンビルドと、実行ファイルを含む `target` を残して `App.java` の末尾に空行を一つ足した後のビルドを各 1 回測った。後者では `clean` を省いた。

| [Native Image の工程](https://www.graalvm.org/jdk25/reference-manual/native-image/overview/BuildOutput/) | クリーンビルド | 空行追加後 |
|---|---:|---:|
| 到達可能性の解析 | 10.7 秒 | 11.2 秒 |
| メソッドの機械語へのコンパイル | 26.7 秒 | 25.9 秒 |
| 機械語の配置 | 6.6 秒 | 6.5 秒 |
| **Maven の起動から完了まで（ほかの工程も含む）** | **66.31 秒** | **64.55 秒** |

**空行を足しただけでも、解析と機械語の生成がほぼ同じ規模で繰り返された。** 到達可能と判定されたメソッドはどちらも 100,355 件。生成したコードのコンパイル単位も初回が 58,464 件、空行追加後が 58,468 件だった。今回の `native:compile` では、変更したクラスだけを機械語に変換して済ませることはできなかった。

同じマシンで [第4回の Rust の Web アプリ](./04-rust-build.md)も論理 CPU 32 個で測ると、release ビルドは初回の 8.84 秒から空行追加後の 0.58 秒に縮んだ。こちらは依存ライブラリをコンパイルし直さずに済んだ。アプリの規模もフレームワークも違うが、編集のたびに何をやり直すかはビルドログから読み取れる。

### 設定の誤りを早く見つけたいときは

同じ Spring Boot アプリで、ビルドの途中で止めたり、最適化を減らしたりすると、どれだけ短くなるだろう。依存関係を取得済みの状態から、それぞれ 1 回ずつクリーンビルドを試した。

- **静的解析までなら 19.19 秒。** 実験用オプション `-H:+ExitAfterAnalysis` で解析後に終了できる。解析中に起きるエラーは拾えるが、その後のコード生成やリンクが成功するかはわからない。
- **実行ファイルを作るなら 42.42 秒。** [高速ビルドの `-Ob`](https://www.graalvm.org/jdk25/reference-manual/native-image/optimizations-and-performance/) で最適化を減らすと、機械語へのコンパイルが 26.7 秒から 9.0 秒に縮んだ。到達可能性の解析には依然として 10.4 秒かかった。

## 最初のビルドが通るまでにかかる手間

ここまでの計測は、Spring Boot アプリの設定が済んだところから始めている。**最初の実行ファイルができるまでに、設定を調べたり、エラーの原因を探したりした時間は含んでいない。**

今回の Spring Boot アプリでは、Maven の `pom.xml` に `native-maven-plugin` を追加し、生成する実行ファイルの名前を `app` に設定した。ビルドには GraalVM を使い、Maven の `native` プロファイルを有効にした。フレームワークが用意してくれている仕組みを使っても、自分のプロジェクトに合わせて設定する作業は残る。

もう一つの比較対象、Quarkus 4.0.2 では、設定を済ませても一度ではビルドが通らなかった。原因は、外部との通信用に用意した HTTP クライアントを、次のように初期化していたことだ。

    static final HttpClient HTTP = HttpClient.newHttpClient();

このクラスはビルド中に初期化される。そのため、ここで作ったクライアントまで image heap に保存しようとして、実行時に初期化する設定の `HttpClientFacade` が含まれているとエラーになった。

クライアントが必要になるのは、`/io-upstream` などで実際に通信するときだ。そこで、必要になった時点で作って以後は使い回すようにした。これでビルドは通った。ただし、クライアントを作る時間は最初に通信するリクエストが負担する。冒頭で測った `/hello` の起動時間には表れない。

こうした導入の手間は、AI にコードやログを読んでもらえるようになって、以前より軽くなったと感じる。たとえば、`pom.xml` とエラーログを渡して「どの設定が足りないか」「このオブジェクトをビルド中に作っているのはどこか」と聞けば、調べ始める場所を絞り込める。

ただ、ビルドが通っても、最初のリクエストで利用者を待たせてよいとは限らない。AI が提案した修正を採用するかは、起動時間と初回の応答時間の両方を見て決めたい。

## ビルド時に決めた GC は起動後にどうなるか

ビルド時に決まるのは機械語や初期値だけではない。今回の Native Image では、どのガベージコレクタ（GC）を使うかもビルド時に選ぶ。実行環境に応じて HotSpot が起動時に GC を選ぶ JVM 版とは、同じアプリでも動き方が変わる。

その違いがよく見えたのが、負荷をかけたあとのスレッド数だった。Spring Boot の JVM 版は 46 本、Native Image 版は 27 本。起動が速くなった代わりに、リクエストを処理するワーカーも 19 本減ったのだろうか。

### 19 本の差をスレッド名から分解する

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

ここで見るメモリ量は、`-Xmx` で指定した最大ヒープではない。25 秒間の負荷試験は `-Xmx1g` だが、GC の起動ログに出たメモリ量は **29,759 MiB** だった。アプリを 4 CPU に固定しても、マシンのメモリは制限していなかったからだ。

### CPU を 1 個から 8 個まで変える

Spring Boot に使わせる論理 CPU を `taskset` で変えた。最大ヒープは 1 GiB のまま、各構成でプロセスを 3 回起動し、毎回 16 接続で 6 秒間 `/work` に負荷をかけた。Tomcat の `exec` は試行ごとに本数が変わるので、ここでは**各プロセスの合計から `exec` だけを引いた本数**を比べる。表は負荷終了直後の中央値だ。各条件とも、`exec` を除いた本数は 3 回とも同じだった。

| 論理 CPU | HotSpot が選んだ GC | G1 の本数 | JVM 版（exec 除外） | Native Image 版（exec 除外） | 差 |
|---|---|---:|---:|---:|---:|
| 1 | Serial | 0 | 19 | 9 | 10 |
| 2 | G1 | 6 | 25 | 9 | 16 |
| 4 | G1 | 8 | 27 | 9 | 18 |
| 8 | G1 | 13 | 32 | 9 | 23 |

<div data-chart="gc-threads"></div>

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

意外だったのは、Native Image で Serial から G1 に替えると、8 本ではなく **10 本** 増えたことだ。G1 の 8 本のほかに、VM 操作用と定期処理用のスレッドも 1 本ずつ現れた。最初の表で「その他」にまとめたスレッドにも、GC の選択で変わるものがあった。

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

## スレッドが 19 本少ないと、メモリはどれだけ減るのか

25 秒間の試験で、Spring Boot の常駐メモリ（RSS）は負荷終了直後に JVM 版が **388.3 MiB**、Native Image 版が **158.6 MiB** だった。約 230 MiB の差を、スレッドのスタックで説明できるだろうか。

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

Native Image のビルドログには、リフレクション用に 4,527 メソッドを登録したという記録もある。では、JVM 版が実行中に持っているメソッドの情報は、誰が使うためのものだろう。

## アプリは 2 クラス。なぜ Method が 7,134 個もあるのか

手書きのクラスはコントローラの `App` と商品を表す `App.Item` だけだ。ところが、Spring Boot の JVM 版で負荷終了後に採ったヒープダンプには、メソッドの情報を表す `java.lang.reflect.Method` が **7,134 個**あった。

ここで数えたのは、実行中のオブジェクトだ。ビルド時に登録したメソッド数とは単位が違うので、二つの数値の差からメモリの節約量はわからない。まず、どのクラスに宣言されたメソッドなのかを調べた。`org.springframework` 以下が 3,827 個、`java.lang` 以下が 1,075 個、`tools.jackson` 以下が 1,007 個。アプリの 2 クラスは合わせて 37 個だった。これはオブジェクトの個数で、同じメソッドを表すコピーも含む。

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

![Tomcat が持つコピーの root から、JDK のキャッシュも参照する元の Method に強い参照が届く。](./assets/figures/method-root.svg)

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

## 起動の 0.8 秒を、どこで取り戻したいか

今回の Spring Boot では、Native Image にすると起動確認が約 0.8 秒早まり、起動直後の RSS も約 108 MiB 小さくなった。この利点を何回受け取れるかは、一度作ったバイナリを何回起動するかで変わる。一方、今回のクリーンビルドでは約 1 分余計にかかり、ビルド中のピーク RSS は 7.21 GiB に達した。開発中に毎回 Native Image で動作を確認するなら、空行を足しただけでもまた約 1 分待つことになる。

運用にも違いがある。起動先の CPU やメモリに合わせて GC を変えたいなら、Native Image ではビルド時に選んでおく。JVM で GC 通知を監視に使っているなら、同じ通知が届くかも確かめたい。今回の Serial GC 版では、リスナーを登録しても届かなかった。

そして、サーバーを一度起動して何日も動かすなら、起動を 0.8 秒縮めることより、その間に何件のリクエストを処理できるかが気になる。

[次回](./02-native-image-throughput.md)は、Spring Boot の Native Image 版で毎秒の処理件数が JVM 版の約 44% にとどまった理由を、ハンドラの呼び出し方や生成された機械語から探る。
