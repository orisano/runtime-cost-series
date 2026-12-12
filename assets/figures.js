// Each chart supplements the measurements and explanation in the article.
document.querySelectorAll('[data-chart]').forEach(root => {
  const fig = document.createElement('figure');
  fig.className = 'chart';
  const number = n => n.toLocaleString('ja-JP');
  const options = (labels, type = 'radio', initial = 0) => '<div class="options">' +
    labels.map((label, i) => `<label><input type="${type}" name="${root.dataset.chart}" value="${i}"
      ${type === 'checkbox' || i === initial ? 'checked' : ''}>${label}</label>`).join('') + '</div>';
  const range = (label, min, max, step, value) =>
    `<label><span class="row" style="width:100%">${label}<b></b></span>
      <input type="range" min="${min}" max="${max}" step="${step}" value="${value}"></label>`;
  const bar = (label, text, width, second = 0) =>
    `<div class="row"><span>${label}</span><b>${text}</b></div>
    <div class="track" aria-hidden="true"><span style="width:${width}%"></span><span class="other" style="width:${second}%"></span></div>`;
  function chart(title, controls, note, render) {
    fig.innerHTML = `<figcaption>${title}</figcaption>${controls}<div class="plot"></div>
      <output></output><small>${note}</small>`;
    const inputs = [...fig.querySelectorAll('input')];
    function update() {
      const [plot, summary] = render(inputs);
      fig.querySelector('.plot').innerHTML = plot;
      fig.querySelector('output').textContent = summary;
    }
    fig.addEventListener('input', update);
    update();
    root.replaceWith(fig);
  }
  function showValue(input, text) {
    input.parentElement.querySelector('b').textContent = text;
    input.setAttribute('aria-valuetext', text);
  }
  switch (root.dataset.chart) {
    case 'gc-threads':
      chart('CPU 数を変えると、どのスレッドが増えるか', options(['1 CPU', '2 CPU', '4 CPU', '8 CPU'], 'radio', 2),
        '緑は G1 以外、橙は G1 関連。Tomcat の exec を除いた本数。最大ヒープは 1 GiB、GC は既定の設定。',
        inputs => {
          const gc = [0,6,8,13][inputs.findIndex(i => i.checked)];
          return [bar(gc ? 'JVM（G1）' : 'JVM（Serial）', (19 + gc) + ' 本', 19 / 32 * 100, gc / 32 * 100)
            + bar('Native Image（Serial）', '9 本', 9 / 32 * 100),
            '差は ' + (10 + gc) + ' 本。うち G1 関連は ' + gc + ' 本。'];
        });
      break;
    case 'partition':
      chart('比較結果を使って整数を二つに分ける', range('基準値', 1, 10, 1, 5),
        '16 個の整数のうち先頭 4 個に絞った例です。1 の位置にある値だけを、元の順に詰めて書き出します。',
        ([pivot]) => {
          const p = +pivot.value, values = [7, 2, 9, 1];
          showValue(pivot, p);
          const cells = (label, test) => '<div class="lanes"><span>' + label + '</span>' +
            values.map(v => `<b class="${!test ? '' : test(v) ? 'selected' : 'muted'}">${test ? Number(test(v)) : v}</b>`).join('') + '</div>';
          const low = v => v < p, high = v => v >= p;
          return [cells('入力') + cells('k2（未満）', low) + cells('k1（以上）', high),
            p + ' 未満 [' + values.filter(low).join(', ') + ']　' + p + ' 以上 [' + values.filter(high).join(', ') + ']'];
        });
      break;
    case 'ttfr':
      chart('起動にかかる時間と、起動後の処理件数', options(['Spring Boot', 'Quarkus']),
        '起動時間は 20 回の中央値。処理件数は予熱後に 30 秒間、各 1 回測った値です。',
        ([spring]) => {
          const [j, n, jr, nr] = spring.checked ? [819.07,39.23,86568,37701] : [431.91,10.84,109294,40128];
          return ['<b>/hello の初回応答まで</b>' + bar('JVM', j + ' ms', j / 9) + bar('Native Image', n + ' ms', 0, n / 9)
            + '<b class="subhead">定常時の /work</b>' + bar('JVM', number(jr) + ' 件/秒', jr / 1200)
            + bar('Native Image', number(nr) + ' 件/秒', 0, nr / 1200),
            'Native Image の起動時間は JVM の約 1/' + Math.round(j/n) + '、処理件数は約 ' + Math.round(nr/jr*100) + '%'];
        });
      break;
    case 'mandelbrot':
      chart('マンデルブロ集合の計算時間', options(['V8 標準', 'Sparkplug まで']),
        '100 万点を計算した時間の中央値。横軸は 0〜550 ms で固定し、JavaScript の最適化だけを切り替える。',
        ([standard]) => {
          const ms = standard.checked ? 40.16 : 539.06;
          return [bar('JavaScript', ms + ' ms', ms / 5.5) + bar('C', '40.34 ms', 0, 40.34 / 5.5)
            + bar('Java', '39.98 ms', 0, 39.98 / 5.5),
            standard.checked ? '3 言語とも約 40 ms' : 'JavaScript は標準設定の約 13.4 倍の時間がかかった。'];
        });
      break;
    case 'young':
      chart('Node.js の若い世代を広げるとどうなるか', options(['標準', '32 MiB', '64 MiB', '128 MiB'], 'radio', 3),
        '指定値は --max-semi-space-size。時間の棒の右端は標準設定の値。GC 停止と処理時間は集計区間が異なる。',
        inputs => {
          const [rss, gc, elapsed] = [[110,2225,3608],[203,777,2025],[293,341,1525],[358,255,1438]][inputs.findIndex(i => i.checked)];
          return [bar('GC 停止の合計', number(gc) + ' ms', gc / 2225 * 100)
            + bar('80 回の処理時間', number(elapsed) + ' ms', elapsed / 3608 * 100)
            + '<b class="subhead">ピーク RSS（メモリ上限 512 MiB）</b>' + bar('使用量', rss + ' MiB', 0, rss / 512 * 100),
            '標準設定に対して GC 停止は ' + Math.round(gc / 2225 * 100) + '%、ピーク RSS は ' + (rss / 110).toFixed(1) + ' 倍'];
        });
      break;
    case 'thread-limit':
      chart('256 接続で通常スレッドの上限を変える', options(['上限 200 本','上限 320 本']),
        '5 ms 待つ処理を各 3 回測った中央値。仮想スレッド版の値は比較用に固定しています。',
        ([limit]) => {
          const pair = (label, regular, virtual) => '<b class="subhead">' + label + '</b>'
            + bar('通常スレッド', number(regular) + ' 件/秒', regular / 512)
            + bar('仮想スレッド', number(virtual) + ' 件/秒', 0, virtual / 512);
          return [pair('Spring Boot', limit.checked ? 38630 : 48916, 47818) + pair('Quarkus', limit.checked ? 38880 : 48894, 48170),
            limit.checked ? '200 本で同時に待てるのは最大 200 件。待ち時間だけで毎秒 4 万件が上限です。'
              : '320 本なら、256 接続すべてが同時に待てます。'];
        });
      break;
    case 'startup':
      chart('ビルド 1 回と起動にかかる合計時間', range('同じ成果物の起動回数', 1, 150, 1, 78),
        '緑はビルド、橙は起動の累計。各時間を単純に足した試算で、並行起動時の待ち時間は表していない。',
        ([count]) => {
          const n = +count.value;
          showValue(count, n + ' 回');
          const jvm = 4.01 + n * .81907, native = 64.12 + n * .03923;
          const row = (label, build, total) => bar(label, total.toFixed(2) + ' 秒', build / 1.3, (total - build) / 1.3);
          return [row('JVM', 4.01, jvm) + row('Native Image', 64.12, native),
            (jvm < native ? 'JVM' : 'Native Image') + ' 版が ' + Math.abs(jvm - native).toFixed(2) + ' 秒短い'];
        });
      break;
    case 'sort':
      chart('JVM の二つの最適化を切り替える', options(['分割を置き換える', '仕上げを置き換える'], 'checkbox'),
        '棒は配列の確保と生成を含む 1 回の時間。命令数はプロセス全体の合計です。各組み合わせの実測値を表示します。',
        ([partition, sort]) => {
          const [ms, instructions] = partition.checked
            ? (sort.checked ? [6.59, 58.5] : [19.59, 187.9])
            : (sort.checked ? [32.95, 144.6] : [45.57, 272.6]);
          return [bar('JVM', ms + ' ms', ms * 2) + bar('Native Image', '45.20 ms', 0, 45.2 * 2),
            'JVM の実行命令数は ' + instructions + ' 億（標準の ' + (instructions / 58.5).toFixed(2) + ' 倍）'];
        });
      break;
    case 'waiting':
      chart('同時に何件が DB の応答を待つか',
        range('毎秒の処理件数', 1000, 20000, 1000, 10000) + range('平均の待ち時間', 1, 50, 1, 5),
        '1 マスは 10 件分。1 件につき 1 回問い合わせ、処理が安定していると仮定した平均値です。ワーカー数の推奨値ではありません。',
        ([rate, wait]) => {
          showValue(rate, number(+rate.value) + ' 件/秒');
          showValue(wait, wait.value + ' ms');
          const count = rate.value * wait.value / 1000;
          const grid = Array.from({length:100}, (_, i) => {
            const x = i % 20 * 16, y = Math.floor(i / 20) * 16;
            const w = 13 * Math.max(0, Math.min(1, count / 10 - i));
            return `<rect x="${x}" y="${y}" width="13" height="13" rx="2" fill="var(--line)"/>
              <rect x="${x}" y="${y}" width="${w}" height="13" rx="2" fill="var(--accent)"/>`;
          }).join('');
          return [`<svg viewBox="0 0 317 77" aria-hidden="true">${grid}</svg>`,
            number(+rate.value) + ' × ' + (wait.value / 1000).toFixed(3) + ' 秒 ＝ 平均 ' + number(count) + ' 件'];
        });
      break;
    case 'io':
      chart('5 ms 待つ処理のスループット', options(['64 接続', '256 接続']),
        '64 接続は 30 秒、256 接続は 15 秒の各 1 回。棒の右端は毎秒 51,200 件です。Spring Boot は仮想スレッド、FrankenPHP は同期処理の 4 ワーカーです。',
        ([small]) => {
          const rows = [['FrankenPHP', 787, 782], ['OpenSwoole', 11927, 43389],
            ['ReactPHP', 11189, 47954], ['Spring Boot', 12442, 48772]];
          return [rows.map(([name, a, b], i) => {
            const v = small.checked ? a : b;
            return bar(name, number(v) + ' 件/秒', i ? v / 512 : 0, i ? 0 : v / 512);
          }).join(''), '接続数と待ち時間だけから求めた上限は毎秒 ' + (small.checked ? '12,800' : '51,200') + ' 件'];
        });
      break;
    case 'warmup':
      chart('App.work の C2 コンパイル完了時', options(['経過時間', '応答の累計']),
        'Spring Boot の通常スレッド版。最初の /work 送信から数えます。図の上から 2 条件は各 3 回の中央値、毎秒約 10 件は 1 回の結果です。',
        ([time]) => {
          const rows = [['高負荷・64 接続', .41, 2389], ['毎秒約 320 件・64 接続', 1.17, 370], ['毎秒約 10 件・1 接続', 33.34, 321]];
          return [rows.map(([label, s, n]) => time.checked
            ? bar(label, s.toFixed(2) + ' 秒', s / 35 * 100)
            : bar(label, number(n) + ' 件', 0, n / 25)).join(''),
            time.checked ? '高負荷では 1 秒もかからず完了しました。' : '完了までに応答を最も多く返したのは高負荷のときです。'];
        });
      break;
  }
});
