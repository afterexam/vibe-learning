// 在 /mcp 里点名看一张图：编号稳不稳、给的 SVG 单独能不能画、不该带出去的带没带。真服务那一遍在 test/access-guard.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createMcpRead } from '../mcp-read.mjs';
import { SVG_POLICY } from '../visual-validator.mjs';
import { CHROME } from '../eval/harness.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const THEME = fs.readFileSync(path.join(REPO, 'vendor', 'vl-theme.css'), 'utf8');
const UPLOAD = 'up-' + 'b'.repeat(24) + '.png';
const draw = (svg, over = {}) => ({ t: 'view', kind: 'draw', title: '面团变大', alt: '两个圆', svg, ...over });
const STEPS = { t: 'view', kind: 'steps', title: '发两次', steps: [{ say: '先长香味' }, { say: '再长个子' }, '最后进炉子'], svg: '<svg viewBox="0 0 100 50"><rect id="a" width="9" height="9" style="fill:var(--accent)"/><g id="b" data-step="2"><path d="M0 0L9 9"/></g><g id="c" data-step="2-2"><path d="M0 0L9 9"/></g><g id="s1" data-say="1"><text>先</text></g><g id="s3" data-say="3"><text>炉</text></g></svg>' };

function reader(qas, over = {}) {
  const handle = createMcpRead({
    root: '/data', version: '1', theme: THEME, svgTags: SVG_POLICY.allowedTags,
    profile: async () => ({ subjects: [], projects: {} }), dream: async () => null,
    topics: async () => [{ slug: 'bread', title: '面包怎么发起来', count: 1, at: '2026-01-02T00:00:00.000Z' }],
    qas: async () => qas, qa: async (_, id) => qas.find((q) => q.id === id) || null, made: async () => ({ record: null }),
    ...over,
  });
  return async (args) => { const { result } = (await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read_project', arguments: { project: 'bread', ...args } } })).body; return (result.isError ? '错：' : '') + result.content[0].text; };
}
const ask = (id, blocks, i = 0) => ({ id, at: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(), q: '问 ' + id, blocks });
const svgOf = (s) => s.slice(s.indexOf('<svg'), s.lastIndexOf('</svg>') + 6);

test('不点名：摘要和原来一样，全文只多了编号，都不给 SVG；多问几句编号不变', async () => {
  const qas = [ask('q1', [{ t: 'text', md: '看图' }, draw('<svg><circle r="1"/></svg>'), { t: 'text', md: '再看' }, STEPS])];
  const brief = await reader(qas)({});
  assert.ok(brief.includes('答：看图 ［图：面团变大；两个圆］ 再看 ［图：发两次；先长香味；再长个子］'));
  const full = await reader(qas)({ full: true });
  assert.match(full, /［图 q1-1：面团变大；两个圆］[\s\S]*［图 q1-2：发两次；先长香味；再长个子］/);
  assert.ok(!(brief + full).includes('<svg'));
  assert.match(await reader([...qas, ask('q2', [draw('<svg/>')], 1)])({ full: true }), /［图 q1-2：发两次/);
});

test('点名：给那一张的 SVG、每页的话和它是怎么来的', async () => {
  const call = reader([ask('q1', [draw('<svg viewBox="0 0 9 9"><circle r="7"/></svg>'), STEPS])], { made: async (slug, id) => {
    assert.deepEqual([slug, id], ['bread', 'q1']);
    return { record: { mode: 'deep', initialOk: false, ok: false, latencyMs: 42000, repairAttempts: 2, repairedBlocks: 1, bestEffortBlocks: 1, errors: ['字出界了'] }, vote: { vote: 'down', reason: '太挤' } };
  } });
  const s = await call({ figure: 'q1-2' });
  assert.match(s, /^# 图 q1-2：发两次\n\n项目：面包怎么发起来\n问：问 q1（2026-01-01 00:00 UTC）\n类型：steps\n第 1 页的话：先长香味\n第 2 页的话：再长个子\n第 3 页的话：最后进炉子\n/);
  assert.match(s, /模式：deep；答完用了 42 秒\n- 第一遍没通过检查，又来了 2 轮：修好 1 块，没修好照原样留 1 块\n- 最后还有没过的：字出界了\n- 他点了踩，原因：太挤\n- 用的哪个模型没有存/);
  assert.match(s, /这张图分 3 页翻/);
  assert.ok(!s.includes('r="7"'), '只给点名的那一张');
  assert.match(await reader([ask('q1', [STEPS])])({ figure: 'q1-1' }), /没有留下检查记录\n- 他没点赞也没点踩/);
});

test('编号错了：说清楚没有，列出有哪些', async () => {
  const call = reader([ask('q1', [draw('<svg/>')]), ask('q2', [draw('<svg/>', { title: '炉子' })], 1)]);
  for (const figure of ['q1-2', 'q1-0', 'q1', 'q9-1', '', '../q1-1']) assert.match(await call({ figure }), /^错：这个项目里没有编号是「.*」的图。一共 2 张：\n- q2-1｜炉子\n- q1-1｜面团变大$/, figure);
  assert.match(await call({ figure: 7 }), /^错：figure 写得不对/);
  assert.match(await call({ figure: 'q1-1', page: 2 }), /^错：这张图一共 1 页/);
  assert.match(await reader([ask('q1', [{ t: 'text', md: '没图' }])])({ figure: 'q1-1' }), /它还没有图/);
  const many = await reader(Array.from({ length: 60 }, (_, i) => ask('m' + i, [draw('<svg/>')], i)))({ figure: 'x' });
  assert.match(many, /一共 60 张，先列最近的 40 张：\n- m59-1/);
  assert.equal(many.match(/^- /gm).length, 40);
});

test('附件地址、脚本、指到外面的地址都不带出去，编码过的也不行；图里自己的引用留着', async () => {
  const bad = [
    `<image href="media/secret.jpg"/>`, `<image xlink:href='/bread/media/${UPLOAD}'/>`, `<a href="https://evil.example/x"><circle id="keep1" r="1"/></a>`,
    `<use href="media&#47;secret.jpg#x"/>`, `<feImage href="&#x6d;edia/secret.jpg"/>`, `<script>secret</script>`, `<style>@import "https://evil.example/a.css"</style>`,
    `<foreignObject><img src="media/secret.jpg"/></foreignObject>`, `<rect onclick="secret()" style="fill:url(https://evil.example/p)"/>`, `<rect fill="url(media/secret.jpg)"/>`,
    `<feImage id="rel" href="other.svg#x"/>`, `<rect fill="url(other.svg#x)"/>`, `<rect style="fill:u\\72l(//evil.example)"/>`, `<rect style="fill:ur&#108;('m&#101;dia/secret.jpg')"/>`, `<text>/data/bread 和 media/secret.jpg 和 ${UPLOAD.replace('u', '&#117;')}</text>`, `<!-- secret -->`,
    `<text aria-label="看 media/secret.jpg">字</text>`,
  ].join('');
  const s = await reader([ask('q1', [draw(`<svg viewBox="0 0 9 9" onload="secret()"><defs><marker id="m"><path d="M0 0"/></marker></defs><line id="keep2" marker-end="url(#m)" data-tip="a>b"/>${bad}</svg>`, { title: '见 media/secret.jpg', alt: UPLOAD })])])({ figure: 'q1-1' });
  assert.doesNotMatch(s, /secret|evil|other\.svg|up-b|\/data|<(image|a|use|script|iframe|foreignObject)\b|onload|onclick/i);
  for (const want of ['id="keep1"', '<line id="keep2" marker-end="url(#m)" data-tip="a>b"/>', '<text>［数据目录］/bread 和 ［附件］ 和 ［附件］</text>', '<text>字</text>']) assert.ok(s.includes(want), want + '\n' + s);
});

test('大小有上限：太大的不给；课程笔记一步一张的分页给，一张不切开', async () => {
  const big = `<svg viewBox="0 0 9 9">${'<circle r="1"/>'.repeat(3000)}</svg>`;
  const s = await reader([ask('q1', [draw(big)])])({ figure: 'q1-1' });
  assert.match(s, /太大，有 \d+ 个字，没有给/);
  assert.ok(s.length < 2000);
  // 故意写坏的也不能把服务卡住
  for (const junk of ['media/', '<a "', '<!--', 'url(', '&#x', '<svg ']) {
    const t0 = Date.now();
    await reader([ask('q1', [draw(`<svg><text a="1">${junk.repeat(Math.floor(39000 / junk.length))}</text></svg>`)])])({ figure: 'q1-1' });
    assert.ok(Date.now() - t0 < 3000, junk);
  }
  const step = (i) => ({ say: '话 ' + i, svg: `<svg viewBox="0 0 9 9"><desc>第${i}张</desc>${'<circle r="1"/>'.repeat(1200)}</svg>` });
  const call = reader([ask('q1', [{ t: 'view', kind: 'steps', title: '课', steps: [1, 2, 3, 4, 5].map(step) }])]);
  let seen = '';
  for (let page = 1; page <= 3; page++) { const p = await call({ figure: 'q1-1', page }); assert.ok(p.length < 45000); assert.match(p, new RegExp(`第 ${page} 页，共 3 页`)); seen += p; }
  for (let i = 1; i <= 5; i++) assert.ok(seen.includes(`第 ${i} 步\n<svg`) && seen.includes(`第${i}张`));
  assert.equal(seen.match(/<svg/g).length - 3, seen.match(/<\/svg>/g).length, '说明里提到一次 <svg>，其余都是完整的一张');
});

test('没有 SVG 的图给内容', async () => {
  const s = await reader([ask('q1', [{ t: 'view', kind: 'compare', title: '两种面', items: [{ name: '高筋' }, { name: '低筋' }], rows: [{ aspect: '做什么', values: ['面包', `蛋糕 media/secret.jpg ${UPLOAD}`] }] }])])({ figure: 'q1-1' });
  assert.match(s, /类型：compare[\s\S]*## 内容\n[\s\S]*"高筋"[\s\S]*"蛋糕 ［附件］ ［附件］"/);
});

test('真浏览器里单独打开：颜色有值，明暗能换，改页码就是那一页', { skip: !CHROME }, async (t) => {
  const svg = svgOf((await reader([ask('q1', [STEPS])])({ figure: 'q1-1' })).split('## SVG\n')[1].split('\n\n').slice(1).join('\n\n'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-fig-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const file = path.join(dir, 'f.html');
  fs.writeFileSync(file, `<!doctype html><meta charset="utf-8">${svg}<pre id="out"></pre><script>
    const root = document.querySelector('svg'), css = (id) => getComputedStyle(document.getElementById(id));
    const see = () => ['a', 'b', 'c', 's1', 's3'].filter((id) => css(id).display !== 'none').map((id) => id + (css(id).opacity === '1' ? '' : '淡')).join(' ');
    const out = { first: root.dataset.page, light: css('a').fill, bg: getComputedStyle(root).backgroundColor };
    for (const p of [1, 2, 3]) { root.dataset.page = p; out['p' + p] = see(); }
    root.dataset.theme = 'dark'; out.dark = css('a').fill;
    document.getElementById('out').textContent = JSON.stringify(out);
  </script>`);
  const dom = execFileSync(CHROME, ['--headless=new', '--no-sandbox', '--disable-gpu', '--window-size=900,600', '--virtual-time-budget=3000', '--dump-dom', pathToFileURL(file).href], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 60000 });
  assert.deepEqual(JSON.parse(/<pre id="out">(.*?)<\/pre>/.exec(dom)[1]), {
    first: '3', light: 'rgb(46, 68, 198)', bg: 'rgb(255, 255, 255)', p1: 'a s1', p2: 'a b c s1淡', p3: 'a b s1淡 s3', dark: 'rgb(141, 156, 255)',
  });
});
