---
layout: page
episode: 5
title: "Native Image 版の処理件数は JVM 版の約 4 割。Spring Boot はどこで CPU を使ったか"
---

> **測ってわかったこと** Quarkus は JVM 版の 37%、Spring Boot は 44% の処理件数でした。Spring Boot では JSON 出力中の 3 関数が CPU サイクルの約 2 割を占めました。

[第1回](./01-native-image-build-startup.md)は、Spring Boot の起動確認が約 780ms 短くなる一方、ビルドには約 60 秒余計にかかることを見ました。同じプロセスを使い続ける限り、起動時間の短縮が効くのは一度だけです。一方、ハンドラの呼び出しや商品のソートにかかる時間は、リクエストのたびに積み重なります。

## 起動直後と、負荷をかけ続けた後を比べる

Ryzen 9 9955HX の論理 CPU 2〜5 に HTTP アプリを固定し、wrk で負荷をかけました。`/work` は 200 件の商品を生成し、価格順に並べて上位 50 件を JSON で返します。

次の表は、Spring Boot 4.2.0、Quarkus 4.0.2、GraalVM 25.6.5.1 での結果です。Spring Boot 4.1.2 と Quarkus 3.33.4 の試験には GraalVM 25.0.4 を使いました。標準の JVM には Temurin 25.0.5.1 を使いました。

TTFR はプロセスの起動直前から、起動確認用の `/hello` で HTTP 200 を確認するまでの時間です。`/work` の初回処理や、応答本文を最後まで受け取る時間は含めていません。

| 構成 | ビルド時間 | 実行ファイルのサイズ | TTFR | `/work`（件/秒） |
|---|---|---|---|---|
| spring jvm | — | — | 819.07ms | 86,568 |
| spring native | 64s | 87.8MB | 39.23ms | 37,701 |
| quarkus jvm | — | — | 431.91ms | 109,294 |
| quarkus native | 約 68s（再ビルド） | 59.2MB | 10.84ms | 40,128 |
| spring jvm-aot | — | — | 378.50ms | 92,451 |
| quarkus graal-jvm | — | — | 510.50ms | 113,878 |

起動時間は各構成で 2 回の予備起動を済ませてから、毎回新しいプロセスで 20 回測りました。表の TTFR はその中央値です。OS のファイルキャッシュは消さず、`/hello` の確認に失敗したら 0.5ms 待って再試行しました。

`/work` は同じプロセスに 1 秒ずつ 60 回負荷をかけたあと、30 秒間の試験を 1 回行った値です。処理件数がプロセスを起動し直すたびにどれだけ変わるかは、この表からはわかりません。同じフレームワークの JVM 版を基準にすると、Native Image 版の毎秒の処理件数は Spring Boot で約 44%、Quarkus で約 37% でした。

Quarkus 4.0.2 の Native Image 版では、試験全体のサーバーログに接続切断によるエラーも残っていました。上の件数は wrk が集計した応答数です。

<div data-chart="ttfr"></div>

## Spring Boot は JSON を書き出すときに何をしているか

注目したのは、実行時にメソッドを呼び出す仕組み、MethodHandle に関わる `MethodHandleUtils::cast`、`LambdaForm::interpretName`、`MethodHandleIntrinsicImpl::execute` です。Spring Boot 4.1.2 の Native Image 版では、この 3 関数だけで CPU サイクルの約 18% を占めていました。

perf で関数名を確認できるよう、`-g` を付けてビルドし、生成された `.debug` ファイルをバイナリと同じディレクトリに置きました。

Spring Boot 4.1.2 と Quarkus 3.33.4 に対し、64 接続で `/work` に 30 秒間負荷をかけました。

| 構成 | JVM（件/秒） | Native Image（件/秒） |
|---|---|---|
| Spring Boot 4.1.2 | 80,604 | 40,470 |
| Quarkus 3.33.4 | 100,956 | 86,648 |

JVM 版に対する Native Image 版の処理件数は、Spring Boot で約 50%、Quarkus で約 86% でした。そこで、デバッグ情報付きの Native Image 版を別途動かし、CPU がどの関数に時間を使っているか調べました。

Spring Boot 4.1.2 の Native Image 版で perf の `cycles` を関数ごとに集計すると、`MethodHandleUtils::cast` が 6.28%、`LambdaForm::interpretName` が 5.81%、`MethodHandleIntrinsicImpl::execute` が 5.74%。合計で**約 18%** です。呼び出し先を含まない、各関数自身の割合です。

この集計からわかるのは、どの関数で CPU を使ったかまでです。Spring MVC が商品の一覧を返すメソッドを呼んだときなのか、その一覧を JSON に変換したときなのかは、呼び出し元をたどらないと区別できません。

一方、Quarkus の Native Image 版では、同じ三つの関数は perf の集計に現れませんでした。サンプルがないことだけで、呼び出しが一度もなかったとは言えません。

Quarkus 3.33.4 では JVM 版に対する Native Image 版の処理件数の割合が約 86% だったのに対し、4.0.2 では約 37% です。GraalVM のバージョンも初期化のコードも異なるため、差の原因は特定できません。

冒頭と同じ Spring Boot 4.2.0 を使い、呼び出し履歴を記録できるようにフレームポインタを残した Native Image 版を作りました。64 接続で `/work` に 5 秒間負荷をかけた後、同じ接続数で別の試験を行い、`perf record` で 10 秒間、ユーザーモードの CPU サイクルと呼び出しスタックを採取しました。

**3 関数のいずれかで採れた 2,854 サンプルすべてに、Jackson が商品のプロパティを読み出す処理がありました。** たとえば `cast` では、途中の関数を省くと次の順に呼び出されていました。

    Spring MVC がハンドラの戻り値を受け取る
      → ObjectWriter.writeValue             JSON を書き出す
        → BeanPropertyWriter.serializeAsProperty
          → BeanPropertyWriter.get          値を取り出す
            → MethodHandle.invokeBasic
              → MethodHandleUtils.cast

全 14,457 サンプルを、各サンプルが代表するサイクル数で重み付けすると、3 関数の合計は **21.3%** です。今回の 4.2.0 で負荷が集中していたのは、ハンドラが結果を返した後の JSON 出力でした。4.1.2 の約 18% にも同じ呼び出し元があったかは未確認です。また、21.3% は Native Image 版の中での割合で、JVM 版との処理件数の差を何割説明できるかはわかりません。

## JIT を使いながら起動を速くする

[JDK 25 の AOT キャッシュ](https://openjdk.org/jeps/515)では、事前にアプリを動かして得たメソッドの実行プロファイルを次の起動で再利用できます。まず Spring Boot 4.1.2 で試しました。

- 起動直前から `/hello` の HTTP 200 を確認するまでの中央値は、論理 CPU 4 個で **764ms → 367ms**、1 個で 1,886ms → 945ms
- 定常時の処理件数は毎秒 87,300 件から 90,200 件へ約 3% 増加

定常時の数字は 45 秒間ウォームアップしてから 30 秒間ずつ 2 回測ったときの集計です。4.1.2 の別の試験では毎秒 80,604 件から 90,673 件へ約 12.5% 増えており、伸び幅は一定ではありません。起動確認までの時間はほぼ半分にできました。スループットについては、試行間のばらつきに比べて効果がどれほど大きいかは判断できません。

## プロセスはどれくらい長く動くか

今回の HTTP サーバーでは、Native Image 版は約 11〜39ms で `/hello` の HTTP 200 を確認できました。短いジョブや頻繁に起動するサービスでも、最初の処理までにかかる時間を比べる価値があります。

一方、長時間動き続けるサービスでは、起動時に一度だけかかる時間より、JSON の出力や配列の操作で毎回かかる時間が効いてきます。今回の `/work` のような処理が中心なら、私は JIT を残し、AOT キャッシュで起動時間を短くします。
