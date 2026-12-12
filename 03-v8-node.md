---
layout: page
episode: 3
title: "「V8 は速い」は本当か — JSC との比較と node_modules の起動税"
---

シリーズ「言語ランタイムのコスト構造を計測で解剖する」。この記事はシリーズ第3回です。前回は [native-image は最速か — GraalVM AOT の対価を解剖する](./02-native-image.md)。

## 「V8 はとても速い」という常識

Node.js の心臓である V8 は「JIT を積んだ非常に速い JavaScript エンジン」として半ば常識になっている。しかし「速い」には比較対象と条件が必要だ。何と比べて速いのか。どんな環境でも速いのか。今回は同じベンチマークを Node (V8) と Bun (JavaScriptCore / JSC) で走らせ、マルチコア化・I/O ワークロード・起動時間という運用面まで含めて検証した。

計測環境はシリーズ共通: Ryzen 9 9955HX (16C/32T)、ベンチ対象を CPU 2-5 の 4 コアにピン留めし、負荷は別コアから wrk でかける。単一マシン・単一ワークロードのマイクロベンチであり、他環境への一般化には注意が必要である。

## カーネル比較: 「速い」のは本当、ただし最速ではない

同一の計算カーネルを JS に忠実移植し、定常状態 (ウォームアップ後) の実行時間を比較した。

| kernel | Node/V8 | Bun/JSC | Java C2 (参考) |
|---|---:|---:|---:|
| mandelbrot | 41ms | 43ms | ~40ms |
| nbody | 12.5ms | 18ms | ~13ms |
| sort (Int32Array) | **47ms** | **4.5ms** | ~35ms |
| hashmap | 28ms | 21ms | - |
| poly4 | 24ms | 36ms | ~40ms |
| alloc | 48ms (1cpu: 157ms) | 20ms | - |

まず俗説が正しい部分を確認しよう。mandelbrot と nbody では V8 は Java C2 と互角で JSC より速い。数値計算カーネルにおいて「V8 はとても速い」は**本当**で、TurboFan の仕上がりは Java C2 と同じ水準にある。

しかし sort を見ると様子が違う。Int32Array のソートで **Node 47ms vs Bun 4.5ms — 10 倍差**だ。理由は実装にある。JSC は Int32Array.sort に radix sort を使うが、V8 の TimSort は比較器ベースのままで int に特化していない。カーネル全体の幾何平均を取ると Bun/JSC は **0.75×**、つまり V8 より 25% 速い。「V8 が最速の JS エンジン」という含意を伴う俗説は、少なくとも現時点では成立しない。

## V8 の速さには2つの条件がある

### 条件1: 十分な CPU

alloc カーネルで注目すべき数字は括弧内だ。1 CPU に拘束すると V8 は **48ms → 157ms と 3.2 倍劣化**する。V8 のスカラー置換や escape analysis は最適化層 (TurboFan) 依存であり、1 CPU ではバックグラウンドのコンパイルスレッドと本体が競合して最適化完了が遅れ、定常性能そのものを削る。対照的に Bun/JSC は不変だった。JSC の tiering (LLInt→Baseline→DFG→FTL) は軽量で、コンパイル負荷が実行と争いにくい。

Java (HotSpot) では 1 CPU でもウォームアップが伸びるだけで定常性能は保たれる。V8 の**定常性能自体の劣化**は構造差であり、クラウドで一般的な small instance (1-2 vCPU) では、ベンチマーク記事に載るような V8 のピーク性能は出にくいと考えられる。

### 条件2: 十分なウォームアップ

もう一つの爆弾は収束時間だ。alloc カーネルはデフォルト設定でも **イテレーション 47 回・7.5 秒**かけて定常化した。一方 mandelbrot は it1=88ms で即座に収束する。JIT の収束速度はカーネルによって桁違いに異なり、Java (it1-it4 でほぼ収束) と比べてもばらつきが激しい。サーバーレス関数やワンショットのバッチのような**短寿命プロセスでは、V8 のピーク性能はそもそも到達しない**。

## マルチコア: 使えるが自動ではない

V8 はシングルスレッドのイベントループモデルなので、マルチコアを使うにはプロセスを複製するしかない。4 CPU で single → multi (cluster 4 workers / Bun reusePort) を比較した。

| target | /work single | /work multi | 倍率 | /hello single→multi |
|---|---:|---:|---:|---:|
| nhttp (cluster) | 12.8k | 50.0k | **3.9×** | 139k → 568k |
| bun-serve (reusePort) | 27.5k | 93.5k | **3.4×** | 208k → 688k |
| bun-http (multi) | 25.0k | 25.0k | **1.0×** | — |

cluster や reusePort を明示的に書けば 4 コアでほぼ線形 (3.4-3.9×) にスケールする。問題は**書かなければ 1 コアしか使わない**ことだ。スレッドプールが既定で全コアを使う Java との構造差である。

落とし穴もある。`bun-http` (node:http 互換 API) の multi は 1.0× — まったくスケールしなかった。SO_REUSEPORT が互換 API では効かず、4 ワーカー中 3 つが EADDRINUSE で死亡していたのが原因だ (ログに記録)。Bun でマルチコア化するには `Bun.serve({reusePort:true})` が必須で、Bun 独自 API へのロックインを意味する。

代償もある。プロセス複製なので V8 ヒープもコードキャッシュも共有されず、**RSS は worker 数に比例**する (nhttp 147MB→472MB、bun-serve 61MB→240MB)。ヒープを共有する Java のスレッドモデルと対照的だ。

## 「I/O 中心なら言語性能は不要」の検証

Node 擁護の定番であるこの主張も、定常 req/s で検証した (single、4 CPU)。

| endpoint | nhttp | bun-serve | spring jvm | quarkus jvm |
|---|---:|---:|---:|---:|
| /hello | 139k | 208k | 182k | 492k |
| /work (CPU) | **12.8k** | 27.5k | **89k** | **106k** |
| /io-file (64KiB) | 49.7k | 21.7k | 12.5k | 12.5k |
| /io-sleep (5ms) | 10.2k | 12.4k | 58.5k | 73.6k |
| /io-upstream | 25.9k | 142k | 75.5k | 83.8k |

**本当な部分**: `/io-file` では node が Java の **4 倍**だ。実 I/O が律速するなら言語の JIT 性能は確かに効かない。

**嘘な部分**は3つある。

1. 実サービスの「I/O 中心」リクエストにも必ず CPU 処理 (ルーティング・JSON・認証) が混ざる。`/work` では Java が node の **7-8 倍** (89k vs 12.8k) で、CPU 処理が混ざった瞬間に差は逆転する。
2. ブロッキングモデルは待ち時間をスレッドで吸収できる。`/io-sleep` では Java 58-74k vs node 10k。I/O 待ちが支配的ならむしろ**スレッドモデルの方がスケールする**場面がある。
3. 言語ではなくランタイム実装差が出る。`/io-upstream` で Bun 142k vs Node 26k — **同じ JavaScript でもランタイムが違うだけで 5.5 倍**だ。性能は undici fetch の接続管理のような実装詳細に支配される。

## node_modules の起動税

最後に起動時間だ。実務の Node アプリは数百ファイルの require を伴う。そのコストを定量化した。

| | wall ms (warm) | wall ms (cold page cache) | RSS |
|---|---:|---:|---:|
| node hello.js | 13.2 | - | 47MB |
| node heavy (303 files require) | 89.5 | **181** | 88MB |
| bun hello | 2.0 | - | 21MB |
| bun heavy (290 files) | 64.7 | - | 60MB |
| bun-compiled (115MB 単一バイナリ) | 59.2 | - | 61MB |

require 303 ファイルで **+76ms (warm)、さらに cold page cache で +92ms**。node hello の 13.2ms に対し heavy は 89.5ms — 起動時間の大部分が module tax である。cold の +92ms は「初回デプロイやコンテナ起動だけ遅い」という現場の不満の正体だろう。

重要なのは **Bun もこの税を解決しない**ことだ。同じ require 経路で 65ms vs node の 90ms — 1.4 倍速いだけで桁は同じ。`bun build --compile` で 115MB の単一バイナリに固めても 59ms で、bundling の効果は小さい。hello 2.0ms とネイティブ級の起動速度を持つ Bun (これは本物) でさえ、node_modules というエコシステムの構造的コストの前では差は縮まる。`node --build-snapshot` はどうか — mksnapshot の require が package resolution を持たず `Cannot find module 'express'` で失敗する。Node 公式には「フレームワーク込みスナップショット」の答えがない。

## compile cache の限界

Node 22+ の `NODE_COMPILE_CACHE` は、ソースファイルごとの V8 bytecode をディスクにキャッシュする。効果は実在した。

| | wall ms |
|---|---:|
| node heavy (no cache) | 89.1 |
| node heavy (compile cache, warm) | **73.0** (-18%) |
| require() 部分のみ | 76→58ms (-24%) |

しかし限界は明確だ。compile cache が保存するのは **parse/frontend の成果物** (Ignition bytecode) だけである。Java の AOT cache (JDK 25) が効くのは**プロファイル情報 — 実行中に集めた型・分岐統計 — を引き継ぐ**からで (spring ttfr 764→367ms + 定常 +3%)、V8 にはこれに相当するものがない。feedback vector は毎起動ゼロから収集され、Sparkplug/Maglev/TurboFan の最適化も毎プロセスやり直しだ。「2 回目以降の起動が速い」のは parse までで、「早く最適化状態に入る」ことは得られない。

## 結論: 条件付きで本当

「V8 は速い」— この俗説はどこが正しくてどこが嘘か。

正しい部分: 数値計算カーネルで TurboFan が収束すれば、V8 は Java C2 と互角の一流の JIT である。嘘、あるいは条件が必要な部分: (1) 最速ではない — JSC は sort で 10 倍、幾何平均で 25% 速い。(2) 速さには**十分な CPU** が要る — 1 CPU では定常性能自体が最大 3.2 倍削られる。(3) **十分なウォームアップ**が要る — 7.5 秒かかるカーネルもあり、プロファイルはプロセスをまたげない。(4) マルチコアも起動税も、ランタイムが自動で解決してくれない。

つまり V8 の速さは「条件付きで本当」だが、その条件 — 潤沢な CPU、長いウォームアップ、明示的なチューニング — は、クラウドの small instance や短寿命ワークロードという現代のデプロイ形態では最も満たされにくいものだ。コストは消えない。V8 はそれを「プロセスの立ち上がりから最初の数十秒」に置く設計なのである。

次回は [await を越えるとスタックは死ぬ — Node.js 可観測性の断絶](./04-node-observability.md)。V8 のもう一つの構造問題、非同期境界を越えたときにスタックトレースとプロファイラがどう壊れるかを掘る。
