---
layout: page
title: "言語ランタイムのコスト構造を計測で解剖する"
---

起動を 780ms 短くするために、ビルドであと 60 秒待つ価値はあるでしょうか。答えは、コードを何度ビルドし、アプリを何度起動し、起動後に何件のリクエストを処理するかで変わります。

気になる問いから読めるよう、全 33 回をテーマ別にまとめました。各回の冒頭に計測結果の要点があります。

## Java の起動、メモリ、処理性能

- 第1回　[Spring Boot の起動を 819ms から 39ms に。Native Image の代償は？](./01-native-image-build-startup.md)
- 第2回　[Spring Boot を Native Image にすると、どのスレッドが減るのか](./02-native-image-threads.md)
- 第3回　[JVM と Native Image のスレッド数の差は、コンテナの大きさで変わるか](./03-jvm-gc-resources.md)
- 第4回　[手書きのクラスは二つ。7,134 個の Method を持っているのは誰か](./04-spring-method-heap.md)
- 第5回　[Native Image 版の処理件数は JVM 版の約 4 割。Spring Boot はどこで CPU を使ったか](./05-native-image-throughput.md)
- 第6回　[整数のソートで Native Image 版の命令数が 5.5 倍になった理由](./06-java-sort-instructions.md)
- 第7回　[V8、JavaScriptCore、HotSpot は最適化の段階が多いほど速いのか](./07-jit-tiers.md)

## JavaScript の最適化と GC

- 第8回　[V8 の最適化で JavaScript は C や Java にどこまで迫れるか](./08-v8-jit-performance.md)
- 第9回　[10 万行を 1,000 行ずつ処理すると、なぜ GC が短くなるのか](./09-v8-gc-batching.md)
- 第10回　[Java の GC 停止が短いのはメモリに余裕があるからか](./10-js-java-memory-limits.md)
- 第11回　[同じ数のオブジェクトで Java と JavaScript の GC を比べる](./11-gc-object-lifetime.md)

## 文字列、オブジェクト、ソートと HTTP

- 第12回　[10 万行をつなぐとき、V8 は何を後回しにするのか](./12-v8-string-concat.md)
- 第13回　[文字列の集計が遅いのは parseInt か、関数呼び出しか](./13-v8-parse-int.md)
- 第14回　[なぜ V8 は文字列の格納形式をループの中で確かめるのか](./14-v8-string-layout.md)
- 第15回　[9,000 万個の Point は本当に作られたか](./15-v8-object-allocation.md)
- 第16回　[同じ Int32Array のソートが Bun で約 12 倍速かった理由](./16-typed-array-sort.md)
- 第17回　[Node.js と Bun の起動時間と HTTP スループット](./17-js-startup-http.md)

## Rust のビルド時間とディスク使用量

- 第18回　[Rust の初回ビルドにかかる 15 秒はどこに消えるか](./18-rust-build-time.md)
- 第19回　[Rust の再ビルドはリンカを替えれば速くなるか](./19-rust-link-time.md)
- 第20回　[5.5 MiB の Rust アプリに、なぜ target が 765 MiB 必要なのか](./20-rust-disk.md)
- 第21回　[Rust はなぜ同じメタデータを二度保存するのか](./21-rust-metadata.md)

## Rust と LLVM の最適化

- 第22回　[Rust の release 版が debug 版より遅くなった理由](./22-rust-optimization-regression.md)
- 第23回　[LLVM の読み戻しを 1 命令置き換えたら、どれだけ速くなるか](./23-llvm-spill-reload.md)
- 第24回　[図形が 4 種類でも、1 種類だけで学習したほうが速いのはなぜか](./24-rust-pgo.md)

## Web サーバーの処理件数と待ち時間

- 第25回　[Rust、Node.js、Java、PHP で同じ商品を並べて同じ JSON を返す](./25-http-matched-input.md)
- 第26回　[PHP の処理件数は、ワーカー数と入力でどう変わるか](./26-php-workers-jit.md)
- 第27回　[DB 待ちが長いほど、PHP の実行モデルが効く理由](./27-php-io-wait.md)
- 第28回　[256 接続で 5ms ずつ待つとき、PHP と Java の処理件数を何が決めるか](./28-php-java-concurrency.md)
- 第29回　[PHP で 300 ファイルを読み込み済みでも、なぜ遅くなるのか](./29-php-initialization.md)
- 第30回　[HTTP の p99 が 238ms なら、GC で 238ms 止まったのか](./30-http-tail-latency.md)

## JVM のウォームアップと連載のまとめ

- 第31回　[HotSpot が C2 でコンパイルするのは何回呼ばれたときか](./31-hotspot-c2.md)
- 第32回　[Spring Boot のウォームアップに何リクエスト必要か](./32-spring-warmup.md)
- 第33回　[ビルドで待つか、起動で待つか、リクエストのたびに待つか](./33-runtime-costs.md)

<details class="evidence" markdown="1">
<summary>共通の計測環境と、数字を比べるときの注意点</summary>

主な計測は 2026 年 12 月、Ryzen 9 9955HX（16 コア、32 スレッド）、メモリ 29 GiB、Debian 13 のマシンで行いました。HTTP サーバーの比較では原則としてアプリを論理 CPU 2〜5、負荷をかける wrk 4.2.0 を 8〜11 に固定しました。物理コアを 4 個専有したという意味ではありません。

Java は Temurin 25.0.5.1 を使いました。比較に使った構成は、GraalVM 25.0.4、Spring Boot 4.1.2、Quarkus 3.33.4 の組み合わせと、GraalVM 25.6.5.1、Spring Boot 4.2.0、Quarkus 4.0.2 の組み合わせです。JavaScript は Node.js 26.15.0 と Bun 1.4.5、PHP は 8.4.28 と 8.6.0、Rust は主に 1.100.1 です。

特に断りのない限り、`/hello` は固定文字列を返し、`/work` は 200 件の商品を生成して価格順に並べ、上位 50 件を JSON で返します。乱数の生成方法や JSON の実装、接続の扱いも含めたアプリ全体の比較です。処理件数は個々の負荷試験の結果で、小さな差が繰り返し再現するとは限りません。

計算実験の一部には論理 CPU 12〜15（1 個の場合は 12）を使いました。一部の試験は、同じマシンの別の論理 CPU でビルドやほかの試験を進めながら測っています。電力やキャッシュを共有するため、別の試験で得た絶対値の小さな差には注意が必要です。

</details>
