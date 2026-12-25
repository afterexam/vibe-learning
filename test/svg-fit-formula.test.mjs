// 回归：图里的字带 KaTeX 公式（换成 foreignObject.vlm-fo）时，自动适配 viewBox（fitSvgViewBox）不能把图撑大。
// 根号、向量箭头这些 KaTeX 内部自带一个画得极宽的小 svg（靠外层裁掉），以前被当成图里的形状量进去，viewBox 从 720 撑到 7000 多，
// 手机上要横向滚几千像素。另外顺带查：存好的回答里有修图时去掉的块（qa.dropped），页面要说一句。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { renderTopic, HERE } from '../render.mjs';

const CHROME = process.env.CHROME || [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].find((p) => fs.existsSync(p));

const BOX = "<rect x='20' y='20' width='680' height='180' rx='10' style='fill:var(--accent-soft);stroke:var(--accent)'/>";
const qa = (id, inner, extra = {}) => ({ id, at: 'Thu 2026-01-01 8:00 AM CST (UTC+08:00)', q: id, blocks: [{ t: 'text', md: id }, { t: 'view', kind: 'draw', title: id, alt: id, svg: "<svg viewBox='0 0 720 220'>" + BOX + inner + '</svg>' }], ...extra });
const QAS = [
  qa('plain', "<text x='360' y='80' text-anchor='middle' font-size='16'>质能关系</text><text x='360' y='130' text-anchor='middle' font-size='13'>能量和质量</text>"),
  qa('sqrt', "<text x='360' y='80' text-anchor='middle' font-size='16'>模长 $|v| = \\sqrt{x^2 + y^2}$</text><text x='360' y='130' text-anchor='middle' font-size='13'>勾股定理</text>"),
  qa('vec', "<text x='120' y='80' font-size='16'>$\\overrightarrow{AB} + \\vec{v}$</text><text x='360' y='150' text-anchor='middle' font-size='13'>向量加法</text>"),
  qa('frac', "<text x='600' y='80' text-anchor='end' font-size='15'>$\\frac{a}{b} = \\frac{\\sqrt{c}}{d}$</text><text x='360' y='150' text-anchor='middle' font-size='13'>分式</text>", { dropped: 1 }),
  // 真的画出界的图：照样扩开 viewBox
  qa('overflow', "<text x='360' y='80' text-anchor='middle' font-size='16'>出界</text><rect x='650' y='100' width='140' height='40' style='fill:var(--marker)'/>"),
];

function render(width) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-fo-fit-'));
  try {
    const topicDir = path.join(tmpRoot, 'fo-fit');
    fs.mkdirSync(path.join(topicDir, 'data', 'qa'), { recursive: true });
    fs.writeFileSync(path.join(topicDir, 'topic.json'), JSON.stringify({ slug: 'fo-fit', title: '公式图', scope: '测试', learner: '测试', starters: ['问'] }));
    const baseHtml = renderTopic(topicDir).replaceAll('"/_vendor/', '"' + pathToFileURL(path.join(HERE, 'vendor')).href + '/');
    const probe = `<script>window.__VL_DATA = ${JSON.stringify({ qa: QAS }).replace(/</g, '\\u003c')};</script>`;
    const runner = `<script>
setTimeout(() => {
  const out = {};
  document.querySelectorAll('.qa').forEach((el) => {
    const svg = el.querySelector('.dw > svg');
    if (!svg) return;
    out[el.querySelector('.q').textContent] = { viewBox: svg.getAttribute('viewBox'), minW: parseFloat(svg.style.getPropertyValue('--vl-svg-min-w') || svg.style.minWidth) || 0, scroll: svg.parentElement.scrollWidth, fos: svg.querySelectorAll('foreignObject.vlm-fo').length, warn: !!el.querySelector('.drop-warn') };
  });
  const pre = document.createElement('pre');
  pre.id = 'fit-result';
  pre.textContent = JSON.stringify(out);
  document.body.appendChild(pre);
}, 2500);
</script>`;
    const file = path.join(tmpRoot, 'index.html');
    fs.writeFileSync(file, baseHtml.replace('<div class="app"', probe + '\n<div class="app"').replace(/<\/html>\s*$/, runner + '\n</html>\n'));
    const dom = execFileSync(CHROME, ['--headless=new', '--no-sandbox', '--disable-gpu', '--window-size=' + width + ',900', '--virtual-time-budget=8000', '--dump-dom', pathToFileURL(file).href], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
    const m = dom.match(/<pre id="fit-result">([\s\S]*?)<\/pre>/);
    assert.ok(m, 'fit-result should be rendered');
    return JSON.parse(m[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&'));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

for (const width of [390, 1500]) {
  test(`KaTeX formulas in a drawing do not blow up the auto-fit viewBox (${width}px)`, { skip: !CHROME }, () => {
    const r = render(width);
    for (const id of ['plain', 'sqrt', 'vec', 'frac']) {
      assert.ok(r[id], id + ' rendered');
      assert.equal(r[id].viewBox, '0 0 720 220', `${id}: viewBox should stay 0 0 720 220, got ${r[id].viewBox}`);
      assert.ok(r[id].minW <= 720, `${id}: min-width ${r[id].minW}px`);
      assert.ok(r[id].scroll <= 760, `${id}: drawing scroll width ${r[id].scroll}px`);
    }
    for (const id of ['sqrt', 'vec', 'frac']) assert.equal(r[id].fos, 1, id + ' formula rendered as foreignObject');
    const vb = r.overflow.viewBox.split(' ').map(Number);
    assert.ok(vb[2] > 720 && vb[2] <= 820, 'real overflow still expands to fit (790 + pad): ' + r.overflow.viewBox);
    assert.equal(r.frac.warn, true, 'saved answer with dropped blocks shows the drop warning');
    assert.equal(r.plain.warn, false);
  });
}
