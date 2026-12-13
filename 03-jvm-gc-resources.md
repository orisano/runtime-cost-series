---
layout: page
episode: 3
title: "Native Image の効果は適正ですか？"
---

> **測ってわかったこと** 4 CPU でメモリ上限を 2 GiB から 1 GiB に下げると、JVM 版と Native Image 版のスレッド数の差は 18 本から 10 本に縮んだ。Native Image 版はどちらも 9 本。変わったのは、HotSpot が自動で選ぶ GC だった。いずれも Tomcat のリクエスト処理用ワーカーを除いた本数だ。

[第2回](./02-native-image-threads.md)では、Spring Boot 4.2.0 の JVM 版と Native Image 版を、どちらも 4 CPU、最大ヒープ 1 GiB で動かした。本番で使うのが 4 CPU、メモリ上限 1 GiB のコンテナなら、この試験で減ったスレッド数をそのまま見込んでいいだろうか。

HotSpot の起動ログに出ていたメモリ量は **29,759 MiB**。指定した `-Xmx1g` は Java ヒープの上限だ。プロセスが使えるメモリには上限を設けていなかったので、HotSpot はマシン全体のメモリ量をもとに GC を選んでいた。

HotSpot には、マシンの条件に合わせて GC の種類やワーカー数などを自動で決める仕組みがある。これを *ergonomics* と呼ぶ。今回の Temurin 25.0.5.1 では、[サーバー向けと判定する条件](https://github.com/openjdk/jdk25u/blob/master/src/hotspot/share/runtime/os.cpp#L1802-L1835)を満たすと [G1、それ以外では Serial GC が選ばれる](https://github.com/openjdk/jdk25u/blob/master/src/hotspot/share/gc/shared/gcConfig.cpp#L88-L104)。

## 最大ヒープをそろえても、メモリ上限で GC が変わる

両方のアプリで論理 CPU を 4 個、最大ヒープを `-Xmx512m` に固定し、Linux の cgroup v2 でメモリ上限だけを変えた。Native Image 版には同じ Serial GC のバイナリを使った。

各構成でプロセスを 3 回起動し、毎回 16 接続で 6 秒間、商品を並べて JSON を返す `/work` に負荷をかけた。Tomcat のワーカー（`exec`）は試行ごとに本数が変わるので、負荷終了直後の OS スレッドの合計から `exec` を引いて比べる。表は 3 回の中央値だ。

| メモリ上限 | HotSpot の GC | JVM 版（exec 除外） | Native Image 版（exec 除外） | 差 |
|---|---|---:|---:|---:|
| 1 GiB | Serial | 19 | 9 | 10 |
| 2 GiB | G1 | 27 | 9 | 18 |

この環境で GC が切り替わるメモリの境目は、HotSpot の判定式にある 2 GiB から 256 MiB を引いた **1,792 MiB** だ。4 CPU で JVM の起動ログを確認すると、1,791 MiB では Serial、1,792 MiB では G1 だった。CPU 側は利用可能な論理 CPU が少なくとも 2 個必要で、プロセッサの構成も判定に関わる。1 CPU では、メモリ上限を 2 GiB にしても Serial のままだった。

**2 GiB の環境で測った 18 本を、1 GiB の環境でも減らせると見込むと、8 本分の過大評価になる。** どちらの環境でも Native Image 版のほうが少ないが、1 GiB では JVM 版も最初から Serial GC を使う。

## CPU を増やすと、同じ G1 でも差が広がる

今度はメモリ上限を外し、最大ヒープを 1 GiB にそろえた。`taskset` で使える論理 CPU を変え、同じく 16 接続で 6 秒間測った。各条件とも、`exec` を除いた本数は 3 回とも同じだった。

<div data-chart="gc-threads"></div>

| 論理 CPU | HotSpot が選んだ GC | G1 の本数 | JVM 版（exec 除外） | Native Image 版（exec 除外） | 差 |
|---|---|---:|---:|---:|---:|
| 1 | Serial | 0 | 19 | 9 | 10 |
| 2 | G1 | 6 | 25 | 9 | 16 |
| 4 | G1 | 8 | 27 | 9 | 18 |
| 8 | G1 | 13 | 32 | 9 | 23 |

1 CPU から 2 CPU では GC の種類が変わった。2 CPU から 8 CPU では同じ G1 でも、並列処理に使う `GC Thread` が 2 本から 8 本に、並行マーキングの `G1 Conc` が 1 本から 2 本に増えた。設定上のワーカー数と実際に起動した本数は区別した。たとえば 4 CPU の起動ログでは `Concurrent Refinement Workers: 4` だが、終了時にいたのは `G1 Refine#0` の 1 本だった。

CPU を減らすと必ず GC スレッドがなくなるわけでもない。1 CPU で `-XX:+UseG1GC` を指定すると、G1 関連は 5 本になった。逆に 4 CPU で `-XX:+UseSerialGC` を指定すると、`exec` を除いた JVM 版は 19 本になり、1 CPU の既定値と一致した。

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

## 常駐メモリの差も、GC をそろえると小さくなる

上の表で、Native Image 版を Serial GC に固定して比べてみよう。HotSpot が G1 を使うと、常駐メモリ（RSS）の差は 395.5 − 155.4 ＝ **240.1 MiB**。HotSpot も Serial GC にすると、321.0 − 155.4 ＝ **165.6 MiB**。同じ 4 CPU でも、JVM 側の GC を替えるだけで、差が約 3 割縮んだ。

これは 6 秒間の試験で GC を指定して比べた結果だ。メモリ上限を 1 GiB に下げたときにも RSS の差が同じ割合で縮むかは、この表からはわからない。

### 減ったスレッドのスタックはどれくらいか

第2回の 4 CPU、16 接続、25 秒間の試験で、Spring Boot の RSS は負荷終了直後に JVM 版が **388.3 MiB**、Native Image 版が **158.6 MiB** だった。約 230 MiB の差を、スレッドのスタックで説明できるだろうか。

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

## 本番でどれだけ減るかを見積もるには

今回の 8 CPU の結果をもとに、1 CPU のコンテナでもスレッドが 23 本減ると予想したらどうか。実際の差は 10 本だから、見積もりは実測の 2 倍を超える。逆に、小さな環境で測れば大きな環境での差を見落とす。

まず本番と同じ CPU 数とメモリ上限で動かし、HotSpot の起動ログで選ばれた GC を確認する。そのうえで GC をそろえた結果も並べると、既定の設定で得られる差のうち、どれだけが実行環境に左右されるかが見えてくる。
