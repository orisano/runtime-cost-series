---
layout: page
episode: 3
title: "JVM と Native Image のスレッド数の差は、コンテナの大きさで変わるか"
---

> **測ってわかったこと** 同じ 4 CPU でも、メモリ上限が 1 GiB なら差は 10 本、2 GiB なら 18 本。HotSpot が自動で選ぶ GC が変わった。

[第2回](./02-native-image-threads.md)の Spring Boot 4.2.0 では、JVM 版と Native Image 版で負荷試験後の OS スレッド数が 19 本違った。ここではリクエスト数に応じて増減する Tomcat のワーカー（`exec`）を除く。残る 18 本の差のうち 8 本は G1 のスレッドだ。

HotSpot には、マシンの条件に合わせて GC の種類やワーカー数などを自動で決める仕組みがある。これを *ergonomics* と呼ぶ。今回の Temurin 25.0.5.1 では、[サーバー向けと判定する条件](https://github.com/openjdk/jdk25u/blob/master/src/hotspot/share/runtime/os.cpp#L1802-L1835)を満たすと [G1、それ以外では Serial GC が選ばれる](https://github.com/openjdk/jdk25u/blob/master/src/hotspot/share/gc/shared/gcConfig.cpp#L88-L104)。

<div data-chart="gc-threads"></div>

ここで見るメモリ量は、`-Xmx` で指定した最大ヒープではない。25 秒間の負荷試験は `-Xmx1g` だが、GC の起動ログに出たメモリ量は **29,759 MiB** だった。アプリを 4 CPU に固定しても、マシンのメモリは制限していなかったからだ。

## CPU を 1 個から 8 個まで変える

Spring Boot に使わせる論理 CPU を `taskset` で変えた。最大ヒープは 1 GiB のまま、各構成でプロセスを 3 回起動し、毎回 16 接続で 6 秒間 `/work` に負荷をかけた。Tomcat の `exec` は試行ごとに本数が変わるので、ここでは**各プロセスの合計から `exec` だけを引いた本数**を比べる。表は負荷終了直後の中央値だ。各条件とも、`exec` を除いた本数は 3 回とも同じだった。

| 論理 CPU | HotSpot が選んだ GC | G1 の本数 | JVM 版（exec 除外） | Native Image 版（exec 除外） | 差 |
|---|---|---:|---:|---:|---:|
| 1 | Serial | 0 | 19 | 9 | 10 |
| 2 | G1 | 6 | 25 | 9 | 16 |
| 4 | G1 | 8 | 27 | 9 | 18 |
| 8 | G1 | 13 | 32 | 9 | 23 |

1 CPU から 2 CPU では GC の種類が変わった。2 CPU から 8 CPU では同じ G1 でも、並列処理に使う `GC Thread` が 2 本から 8 本に、並行マーキングの `G1 Conc` が 1 本から 2 本に増えた。設定上のワーカー数と実際に起動した本数は区別した。たとえば 4 CPU の起動ログでは `Concurrent Refinement Workers: 4` だが、終了時にいたのは `G1 Refine#0` の 1 本だった。

CPU を減らすと必ず GC スレッドがなくなるわけでもない。1 CPU で `-XX:+UseG1GC` を指定すると、G1 関連は 5 本になった。逆に 4 CPU で `-XX:+UseSerialGC` を指定すると、`exec` を除いた JVM 版は 19 本になり、1 CPU の既定値と一致した。

## 4 CPU のまま、メモリ上限を変える

次は Linux の cgroup v2 で、アプリのメモリ上限だけを変えた。最大ヒープはどちらも `-Xmx512m` に固定した。

| メモリ上限 | HotSpot の GC | JVM 版（exec 除外） | Native Image 版（exec 除外） | 差 |
|---|---|---:|---:|---:|
| 1 GiB | Serial | 19 | 9 | 10 |
| 2 GiB | G1 | 27 | 9 | 18 |

この環境で GC が切り替わるメモリの境目は、HotSpot の判定式にある 2 GiB から 256 MiB を引いた **1,792 MiB** だ。4 CPU で JVM の起動ログを確認すると、1,791 MiB では Serial、1,792 MiB では G1 だった。CPU 側は利用可能な論理 CPU が少なくとも 2 個必要で、プロセッサの構成も判定に関わる。1 CPU では、メモリ上限を 2 GiB にしても Serial のままだった。

Native Image 版では、ここまで同じ Serial GC のバイナリを使っている。CPU やメモリの割り当てを変えても、起動時に G1 へ切り替わることはない。

## Native Image でも G1 を選ぶとどうなるか

同じ Spring Boot アプリを [`--gc=G1`](https://www.graalvm.org/latest/reference-manual/native-image/optimizations-and-performance/MemoryManagement/) でビルドした。4 CPU、最大ヒープ 1 GiB、16 接続、6 秒間の条件で、GC とランタイムの組み合わせを比べた。各 3 回の中央値を示す。

| ランタイム | GC | G1 関連 | JIT | それ以外（exec 除外） | 合計（exec 除外） | RSS |
|---|---|---:|---:|---:|---:|---:|
| HotSpot | G1 | 8 | 2 | 17 | 27 | 395.5 MiB |
| Native Image | G1 | 8 | 0 | 11 | 19 | 182.5 MiB |
| HotSpot | Serial | 0 | 2 | 17 | 19 | 321.0 MiB |
| Native Image | Serial | 0 | 0 | 9 | 9 | 155.4 MiB |

**標準の組み合わせでは 18 本あった差が、両方を G1 にすると 8 本、両方を Serial にすると 10 本になった。** いずれも Tomcat の `exec` を除いた差だ。

意外だったのは、Native Image で Serial から G1 に替えると、8 本ではなく **10 本** 増えたことだ。G1 の 8 本のほかに、VM 操作用と定期処理用のスレッドも 1 本ずつ現れた。第2回で「その他」にまとめたスレッドにも、GC の選択で変わるものがあった。

## スレッドの数でメモリの差を説明できるか

第2回の 4 CPU、16 接続、25 秒間の試験で、Spring Boot の常駐メモリ（RSS）は負荷終了直後に JVM 版が **388.3 MiB**、Native Image 版が **158.6 MiB** だった。約 230 MiB の差を、スレッドのスタックで説明できるだろうか。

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
