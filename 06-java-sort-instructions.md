---
layout: page
episode: 6
title: "整数のソートで Native Image 版の命令数が 5.5 倍になった理由"
---

> **測ってわかったこと** HotSpot はソートの一部を CPU に合わせた実装に置き換えていました。二つの置き換えを止めると、JVM 版も Native Image 版も約 45ms になりました。

[第5回](./05-native-image-throughput.md)の `/work` では商品オブジェクト 200 件を `List.sort` で価格順に並べました。今度は 100 万個の整数を `Arrays.sort(int[])` で並べます。

同じ疑似乱数列を作ってソートする処理を 60 回繰り返すと、プロセス全体で実行した命令数は Native Image 版が JVM 版の **5.5 倍**でした。何がそんなに増えたのでしょうか。手がかりは、速かった JVM 版のほうにありました。

<div data-chart="sort"></div>

## JVM が置き換えていた二つの処理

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

**二つとも無効にすると、JVM 版も約 45ms かかりました。** 命令数は約 214 億増え、JVM 標準と Native Image 版の差（約 262 億）の 82% に相当します。専用の実装を使えるかどうかで、差の大半を説明できます。残る約 48 億命令の内訳はわかりません。配列の境界チェックがどれだけ占めるかも、この比較からは決められません。

## 命令数が多いほうが、なぜ速いのか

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

Spring Boot で調べるべき箇所の一つは、商品を JSON に変換する処理です。一方、整数配列のソートで見つけた最適化が、商品オブジェクトを並べる処理にも同じように効くとは限りません。
