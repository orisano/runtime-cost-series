---
layout: page
episode: 6
title: "release が debug に負ける — Rust の dyn ディスパッチ異常を LLVM パッチで直した話"
---

シリーズ「言語ランタイムのコスト構造を計測で解剖する」、この記事はシリーズ第6回です。前回は [Rust のコンパイルはなぜ重いか](./05-rust-build.md) で Rust のビルドの重さを解剖しました。今回はその計測の途中で見つかった、シリーズ中最も深い掘り下げです。Rust の release ビルドが debug ビルドより**遅い**という異常を発端に、原因を CPU の依存チェーンレベルまで特定し、最終的に LLVM 本体へパッチを書いた記録です。

## AOT は JIT に負けない — はずだった

「AOT コンパイルは JIT より速い」は半ば常識です。JIT は実行時コンパイルとウォームアップのコストを払い、AOT はビルド時に全てを最適化する。通常の計算カーネルなら AOT が負ける筋合いはありません。ところがカーネルベンチの **poly1/poly4** — `dyn Shape` ディスパッチで図形の面積を集約するベンチ — で異常が出ました。

| kernel | release | debug |
|---|---:|---:|
| mandelbrot | 40.4ms | 102ms |
| nbody | 14.1ms | 59ms |
| sort | 10.1ms | 301ms |
| **poly1/poly4 (dyn)** | **85ms** | **49ms** |

他のカーネルでは release が debug の 2.5〜30 倍速い。それが当然です。ところが poly だけ **release 85ms vs debug 49ms** — **1.7 倍の逆転**です。しかも同じ poly1 が **node 10.7ms / java ~10ms** で、JIT 言語の 5〜8 倍遅い。perf で見ると release 版は命令数こそ少ないのに IPC 0.76、debug の素朴なコードは IPC 3.81。「最適化」されたコードが、命令は減らしているのに遅いのです。

## 切り分け: 発火条件は「dispatch がアウトライン関数」

まず再現条件を絞ります (ms-a2、Rust 1.99.0 = LLVM 23.1.1。単一環境のマイクロベンチであり一般化には注意が必要ですが、以降の構造の話は環境に依存しません)。発火条件は**「dispatch がアウトライン関数になること」**でした。bench は `kernel()` が `fn() -> i64` の関数ポインタを返す設計のため `dispatch` が独立関数として codegen されます。同じソースでも dispatch を caller に inline 化させると `movapd` 版という異なるコードが生成され **48.8ms** — 異常は消えます。問題はソースではなく **LLVM が生成するコード**にあります。

## asm を読む: 内側ループの依存チェーン

アウトライン版 `-O2` の内側ループ (1要素あたり) はこういう形です。

```
ST acc   ; アキュムレータ xmm をスタックへ store
call     ; 間接 call (dyn ディスパッチ)
LD       ; スタックから reload
addsd    ; 返り値を加算
ST       ; 再び store
LD       ; ← これが要らない
```

最後の LD が問題です。実際の命令は `movsd %xmm1,(%rsp); movsd (%rsp),%xmm0` — xmm1 の値を xmm0 へ移したいだけなのに**スタックスロット経由**なのです。レジスタ間コピーなら `movapd` 一発で済むところを、store → load の往復になっています。

なぜ致命傷なのか。store 直後に同じアドレスから load すると、CPU は store フォワーディングで受け渡しますが約 7 サイクルのレイテンシ (store-forward hop) が乗ります。しかもこれが **loop-carried chain** — 次の反復が依存するアキュムレータの鎖 — の上に乗り、ループ全体が直列化します。1 反復あたりの依存チェーンは実測と相関します。

| ケース | 依存チェーン | 実測 |
|---|---:|---:|
| x86_64 -O2 アウトライン | **~20cy** | **85ms** |
| x86_64 -O2 インライン (movapd) | ~12cy | 48.7ms |
| x86_64 -O0 / GCC 14 -O2 | ~12cy | 48.8ms |
| aarch64 -O2 (d8 常駐) | ~4cy | 16.2ms (M-series) |
| 手動 4 アキュムレータ | ~5cy | **20.4ms** |

余計な store-forward hop 一発で ~12cy → ~20cy に伸び、**これだけで 85→49ms の差**を説明できます。

## 問題の 3 層構造

この異常は一つのバグではなく、3 層の問題の積み重なりでした。

**第 1 層: 冗長 spill+reload (missed optimization)。** 上で見た regmove-経由-memory です。注目点は、インライン時には `movapd` が選ばれること — スタックスロット経由は**ABI の強制でもなんでもなく、greedy register allocator の生成物に過ぎない**のです。最適化コンパイラがわざわざ悪い方を選んでいる。

**第 2 層: spill 配置の悪さ。** acc を xmm0 (call-clobbered) に置くため間接 call の前後に spill/reload が挟まり、**call が依存チェーンの内側に入る**。GCC は違います。acc をスタックスロット常駐にして `addsd mem,%xmm0` に fold し、call をチェーンの外に出します。皮肉なことに LLVM -O0 と同じ形で、これが ~12cy です。LLVM -O2 は生ポインタでメモリ常駐を強制しても mem2reg がレジスタに戻し、選べません。

**第 3 層: 構造的な壁。** SysV x86-64 ABI には **callee-saved な vector レジスタがゼロ**です。call を跨ぐ浮動小数点値は最低 1 回の store-forward hop が**不可避**です。win64 (xmm6-15) や aarch64 (d8-15) ではこの壁はなく、aarch64 では `blr` → `fadd d8,d8,d0` とチェーン外に出せて **16.2ms** (M-series)。この壁の中でどこまで良いコードを出せるかがコンパイラの腕の見せ所で、GCC はそれをやり、LLVM は第 1・2 層で失敗している — これが構図です。

## なぜ JIT 言語は速いのか

では node 10.7ms / java ~10ms の正体は何か。答えは**投機的 devirtualize**です。C2 / Graal / V8 は「この call site は実質 Circle しか来ない」と実行時に判断し、ガード付きで call 自体を消します。call が消えれば第 3 層の壁ごと存在しなかったことになる。

Rust でも `-Cprofile-use` (PGO) で LLVM の ICP (indirect call promotion) による devirt は確認しました。しかし **48.7ms 止まり**。devirt は成功しているのに acc がメモリ常駐のまま残り (第 2 層)、node/java には届きません。

## これは Rust の問題ではない

重要な確認です。最小再現には vtable すら不要でした。

```c
double reduce(double (*f)(double), const double *xs, long n) {
    double t = 0.0;
    for (long i = 0; i < n; i++) t += f(xs[i]);
    return t;
}
```

関数ポインタで reduce するだけの素朴な C ですが、`clang -O2` (SysV x86-64) で**同一パターン** — Spill; call; Reload; addsd; Spill; **Reload** が出ます (GCC -O2 は最適形)。つまりこれは **Rust/dyn 特有ではなく LLVM x86 バックエンド汎用の missed optimization** です。llvm-dev には 2010 年と 2018 年に同種の報告があり、最も近い既存 issue は llvm/llvm-project#135639 (open)。**15 年以上知られていながら直っていない**領域でした。

## LLVM にパッチを書く

ここまで来ると「回避策を並べて終わり」にはしたくない。発生源は **greedy register allocator の spiller** で、phi バックエッジの値転送を `MOVSDmr %stack → MOVSDrm %stack` (隣接する store+reload) として生成していました。RA 内部の本格修正は大掛かりなので、**post-RA peephole** としてアプローチします。対象は既存パスの `MachineLateInstrsCleanup` — spill slot の追跡機構を既に持つパスで、ここに変換を追加しました。

```text
for 各 MBB:
    FI → {store MI, src reg} を追跡  (spill slot への最新 store)
    reload (LD FI→R2) を見つけたら:
        SrcReg が store 時点から未 clobber なら
        → COPY R2←SrcReg に置換  (FR64 同士なので movapd になる)
        call 跨ぎは regmask 捕捉で正しく弾く
        partial store / volatile / atomic も弾く
```

要点は「store した値がまだレジスタに生きているなら、メモリを経由せずコピーで済ませる」という forwarding です。RA 自身が FR64 コピーに movapd を使う以上合法です。

結果です (llvm trunk 29071ee の llc で同一 .ll を codegen)。

| llc | poly 相当 |
|---|---:|
| trunk (buggy) | 87ms |
| **patched** | **53ms** |

**1.6 倍の改善**で、`movapd` 版と同一の codegen が出るようになりました。`llvm-lit` の MIR テストは全ターゲットで **5532/5538 通過** (6 件はツール不在の環境起因)。テストは `machine-latecleanup-spill-reloads.mir` に 5 ケース追加し、既存 1 ケースの期待値を更新しています。

## 残る gap と実務回避策

パッチ後も 53ms → 20ms の gap が残ります。これは第 2 層 — call 自体が依存チェーンに残る問題で、GCC の「acc スロット常駐」戦略は RA の spill 配置の問題であり別件です。その先は第 3 層の ABI の構造的制約で、callee-saved XMM がゼロである以上、AOT でこの壁を完全に消すことはできません。

実務で今すぐ使える回避策は以下です。

| 回避策 | 効果 |
|---|---|
| **手動アンロール + 複数アキュムレータ** | **85→20.4ms** (最も効く。acc は 4call/1回だけ chain を経由) |
| `-Cprofile-use` (LLVM ICP で投機的 devirt) | 85→48.7ms |
| dispatch を caller に `#[inline(always)]` | 85→48.7ms |
| enum + match / generics (dyn をやめる) | 根本解決 |

upstream 報告には注意点があります。LLVM には **AI Tool Policy** があり、issue/PR の本文は人間が書き、AI 利用の開示が求められます。検証は済んだので、あとはポリシーに則って報告する段階です。

## 結論: JIT が構造的に勝つ領域と、直せるコンパイラ

俗説の検証としてまとめます。「AOT は JIT より速い」は**概ね正しいが、ディスパッチを跨ぐ FP 集約では構造的に逆転しうる**。JIT は投機的 devirtualize で call 自体を消せるのに対し、AOT は SysV ABI の制約に縛られ、さらに LLVM x86 バックエンドの missed optimization が乗ると、release が debug に 1.7 倍負け、JIT 言語に 5〜8 倍負ける異常事態になります。

もう一つの結論は、**コンパイラのバグは自分で直せる時代**だということです。15 年間報告され続けた問題が、依存チェーンの解析と post-RA peephole 一本で 1.6 倍速くなりました。コンパイラはブラックボックスではなく、asm を読んで依存チェーンを数えれば手が届く対象です。

最後にコストの話を。この問題の根本解決は「dyn をやめる」こと、つまり実行時の柔軟性を捨て静的ディスパッチに支払いを移すことです。JIT は柔軟性を残したまま実行時に払い、AOT はビルド時に先払いする。dyn ディスパッチはその境界線上にある、コストのダイヤルの一目盛りです。

---

次回は [「PHP は遅い」の正体は言語ではない](./07-php.md) です。題材は PHP。「PHP は遅い」という俗説を、言語そのものではなくプロセスモデルとブートストラップ税の観点から解剖します。
