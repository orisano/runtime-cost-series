---
layout: page
title: "言語ランタイムのコスト構造を計測で解剖する"
---

Java / Node.js / Rust / PHP の「俗説」を、ベンチマークの設計・実行と
perf / JFR / smaps / cpu-prof による掘り下げで検証した連載です。

一貫したテーマはひとつ: **コストは消えない。いつ、誰が、何を払うかが
変わるだけ**。言語ランタイムの差は「速さ」ではなく、コストをいつ払うか
(リクエスト毎 / デプロイ毎 / ビルド時) の設計決定として現れます。

## 記事一覧

1. [ベンチマークの半分は嘘 — 測定ハーネス自身が計測を壊していた話](./01-measurement-harness.md)
   計測の前提である「ハーネスは正しい」が崩れた実例。孤儿プロセスが
   生んだ偽データと、測定を信頼可能にする設計
2. [「Java は GC で止まる」は嘘 — p99=238ms の犯人を JFR で追う](./02-jvm-gc-memory.md)
   STW は中央 1ms だった。テールレイテンシとメモリ 393MB の本当の内訳
3. [native-image は最速か — GraalVM AOT の対価を解剖する](./03-native-image.md)
   起動 10ms の代償: MethodHandle の解釈実行、境界チェック残存、
   投機的 devirt 不可。AOT は性能を削って起動を買う技術
4. [「V8 は速い」は本当か — JSC との比較と node_modules の起動税](./04-v8-node.md)
   sort で 10 倍負ける、1 CPU で 3.2 倍劣化、起動に +168ms。
   V8 の速さは条件付きで本当
5. [await を越えるとスタックは死ぬ — Node.js 可観測性の断絶](./05-node-observability.md)
   self-time は帰属できても caller chain は断絶する。
   「なぜ遅いか」が見えない構造的理由
6. [Rust のコンパイルはなぜ重いか — 139 クレートの解剖](./06-rust-build.md)
   自分のコードは全体の 6%。ring・ICU・Windows 死蔵コード、
   そして monomorphization という本質的な冗長
7. [release が debug に負ける — Rust の dyn ディスパッチ異常を LLVM パッチで直した話](./07-llvm-poly-patch.md)
   dyn ディスパッチで JIT 言語の 5-8 倍遅い異常の原因を特定し、
   LLVM trunk にパッチを書いて 1.6 倍速くした記録
8. [「PHP は遅い」の正体は言語ではない — プロセスモデルとブートストラップ税](./08-php.md)
   tracing JIT は Java 級に届く。真の制約は worker = 同時実行数の
   上限と、リクエスト毎のブートストラップ
9. [コンカレンシーモデルを変えると何が起きるか — Swoole/ReactPHP/FrankenPHP vs Java VT](./09-concurrency-models.md)
   常駐化だけでは解決しない。ブロッキングかどうかが全て。
   Virtual Threads は同期コードのまま理論上限の 96%
10. [コストは消えない、移動するだけ — JIT の設計思想と「いつ払うか」のダイヤル](./10-cost-dial.md)
    総括。言語選択とは速さではなく「支払いの構造」を選ぶこと

## 計測環境

- Ryzen 9 9955HX (16C/32T), 29GiB, Debian 13 — ベンチ対象は 4 コアにピン留め
- 計測時期: 2026年12月。Temurin 25 系 / GraalVM 25.6.5.1 / Spring Boot 4.2.0 /
  Quarkus 4.0.2 / Node 22 系 / Bun / PHP 8.6.0 / Rust 1.100.1
- 全ての数値は単一環境のマイクロベンチであり、他環境への一般化には注意が
  必要です。それでも「なぜ」を掘り下げた結果の多くは構造的な性質の話です
