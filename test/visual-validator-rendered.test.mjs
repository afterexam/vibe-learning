import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { renderTopic } from '../render.mjs';
import { findChrome } from '../eval/visual-eval.mjs';
import { runCheckOnSvg } from '../eval/harness.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// 页面画图时会自动扩开 viewBox（fitSvgViewBox）、把同页重叠的字往下挪（resolveTextCollisions），
// 所以浏览器里不该再看到这两类问题；同时通过仅用于测试的 VL_CHECK_SKIP_SVG_AUTOFIT 开关验证 check.mjs 检出能力。
test('rendered page auto-fits <text> clipped by viewBox (no clip error after render)', () => {
  const clippedSvg =
    '<svg viewBox="0 0 300 120">' +
    '<rect x="10" y="20" width="280" height="80" rx="8" style="fill:var(--accent-soft);stroke:var(--accent)"/>' +
    '<text x="275" y="66" font-size="18">这段文字明显超出了右侧 viewBox 边界</text>' +
    '</svg>';
  const res = runCheckOnSvg(clippedSvg);
  assert.equal(res.exitCode, 0, `Expected exitCode 0 after auto-fit:\n${res.stdout}`);
  assert.ok(!res.stdout.includes('SVG 文字超出 viewBox'), `viewBox was not auto-fitted:\n${res.stdout}`);
  assert.ok(!res.stdout.includes('SVG 文字超出图框'), `Clipped text still overflows the figure:\n${res.stdout}`);
  assert.ok(res.stdout.includes('宽屏（1500×900）：没问题'), `Expected wide viewport to pass:\n${res.stdout}`);
  assert.ok(res.stdout.includes('手机（390×844）：没问题'), `Expected mobile viewport to pass:\n${res.stdout}`);
});

test('rendered page nudges overlapping sibling <text> apart (no overlap error after render)', () => {
  const overlappingSvg =
    '<svg viewBox="0 0 400 140">' +
    '<rect x="20" y="20" width="360" height="100" rx="8" style="fill:var(--accent-soft);stroke:var(--accent)"/>' +
    '<text x="120" y="70" font-size="18">第一段重叠标签</text>' +
    '<text x="125" y="72" font-size="18">第二段重叠标签</text>' +
    '</svg>';
  const res = runCheckOnSvg(overlappingSvg);
  assert.equal(res.exitCode, 0, `Expected exitCode 0 after collision nudging:\n${res.stdout}`);
  assert.ok(!res.stdout.includes('SVG 文字重叠'), `Overlapping text was not separated:\n${res.stdout}`);
  assert.ok(res.stdout.includes('宽屏（1500×900）：没问题'), `Expected wide viewport to pass:\n${res.stdout}`);
  assert.ok(res.stdout.includes('手机（390×844）：没问题'), `Expected mobile viewport to pass:\n${res.stdout}`);
});

test('rendered page nudges overlapping <text> inside transformed <g> containers without overlap or abnormal viewBox expansion', () => {
  const transformedSvg =
    '<svg viewBox="0 0 820 280">' +
    '<rect x="10" y="10" width="800" height="260" rx="8" style="fill:var(--sheet);stroke:var(--ink-3)"/>' +
    // 1. rotate(-90 ...)
    '<g transform="rotate(-90 120 120)">' +
    '<text id="t-rot-a" x="90" y="110" font-size="14">旋转重叠甲</text>' +
    '<text id="t-rot-b" x="94" y="112" font-size="14">旋转重叠乙</text>' +
    '</g>' +
    // 2. vertical flip scale(1, -1)
    '<g transform="translate(0, 240) scale(1, -1)">' +
    '<text id="t-flip-a" x="210" y="120" font-size="14">翻转重叠甲</text>' +
    '<text id="t-flip-b" x="214" y="122" font-size="14">翻转重叠乙</text>' +
    '</g>' +
    // 3. scale(0.5)
    '<g transform="scale(0.5)">' +
    '<text id="t-half-a" x="720" y="240" font-size="28">缩小重叠甲</text>' +
    '<text id="t-half-b" x="728" y="244" font-size="28">缩小重叠乙</text>' +
    '</g>' +
    // 4. scale(2) positioned near bottom so 2x overshoot would expand viewBox
    '<g transform="scale(2)">' +
    '<text id="t-dbl-a" x="260" y="110" font-size="7">放大重叠甲</text>' +
    '<text id="t-dbl-b" x="262" y="111" font-size="7">放大重叠乙</text>' +
    '</g>' +
    // 5. element with its own transform inside transformed <g>
    '<g transform="scale(2)">' +
    '<text id="t-self-a" x="340" y="70" font-size="7">自带变换甲</text>' +
    '<text id="t-self-b" x="338" y="69" font-size="7" transform="translate(4, 2)">自带变换乙</text>' +
    '</g>' +
    // 6. singular matrix container should never throw or emit NaN
    '<g transform="scale(0)">' +
    '<text id="t-zero-a" x="10" y="10" font-size="14">奇异甲</text>' +
    '<text id="t-zero-b" x="10" y="10" font-size="14">奇异乙</text>' +
    '</g>' +
    '</svg>';

  const res = runCheckOnSvg(transformedSvg);
  assert.equal(res.exitCode, 0, `Expected exitCode 0 for transformed <g> collision nudging:\n${res.stdout}`);
  assert.ok(!res.stdout.includes('SVG 文字重叠'), `Overlapping text inside transformed <g> was not separated:\n${res.stdout}`);
  assert.ok(res.stdout.includes('宽屏（1500×900）：没问题'), `Expected wide viewport to pass:\n${res.stdout}`);
  assert.ok(res.stdout.includes('中等窗口（1143×1000）：没问题'), `Expected medium viewport to pass:\n${res.stdout}`);
  assert.ok(res.stdout.includes('大屏（2048×1100）：没问题'), `Expected large viewport to pass:\n${res.stdout}`);
  assert.ok(res.stdout.includes('手机（390×844）：没问题'), `Expected mobile viewport to pass:\n${res.stdout}`);

  // Also inspect rendered SVG geometry directly in headless Chrome to verify viewBox did not abnormally expand
  // and self-transform was preserved without NaN.
  const chrome = findChrome(process.env);
  assert.ok(chrome, 'Chrome binary is required for SVG geometry inspection');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-ctm-nudge-'));
  const dir = path.join(tmp, 'ctm-test');
  try {
    fs.mkdirSync(path.join(dir, 'data', 'qa'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'topic.json'),
      JSON.stringify({ slug: 'ctm-test', title: 'CTM 避让检查', learner: '初学者', scope: '测试', brief: '底稿', starters: ['问'] }),
    );
    const qa = {
      id: 'qa-ctm',
      q: '变换容器避让检查',
      at: '2026-01-01T00:00:00Z',
      blocks: [
        { t: 'text', md: '检查变换容器内的文字避让。' },
        { t: 'view', kind: 'draw', title: '变换容器避让', alt: '变换容器避让', svg: transformedSvg },
      ],
    };
    fs.writeFileSync(path.join(dir, 'data', 'qa', 'qa-ctm.json'), JSON.stringify(qa));
    const pageHtml = renderTopic(dir).replaceAll('"/_vendor/', '"' + pathToFileURL(path.join(REPO, 'vendor')).href + '/');
    const dataScript = `<script>window.__VL_DATA = ${JSON.stringify({ qa: [qa] }).replace(/</g, '\\u003c')};</script>`;
    const inspectScript = `<script>setTimeout(() => {
      const svg = document.querySelector('.dw > svg');
      const byText = (txt) => [...svg.querySelectorAll('text')].find((el) => el.textContent.trim() === txt);
      const out = {
        viewBox: svg ? svg.getAttribute('viewBox') : null,
        rotATransform: byText('旋转重叠甲')?.getAttribute('transform') || '',
        rotBTransform: byText('旋转重叠乙')?.getAttribute('transform') || '',
        flipATransform: byText('翻转重叠甲')?.getAttribute('transform') || '',
        flipBTransform: byText('翻转重叠乙')?.getAttribute('transform') || '',
        selfBTransform: byText('自带变换乙')?.getAttribute('transform') || '',
        anyNaN: [...svg.querySelectorAll('text')].some((el) => /NaN|Infinity/i.test(el.getAttribute('transform') || '')),
      };
      const pre = document.createElement('pre');
      pre.id = 'vl-ctm-out';
      pre.textContent = JSON.stringify(out);
      document.body.appendChild(pre);
    }, 1500);</script>`;
    const htmlFile = path.join(tmp, 'index.html');
    fs.writeFileSync(
      htmlFile,
      pageHtml.replace('<div class="app"', dataScript + '\n<div class="app"').replace(/<\/html>\s*$/, inspectScript + '\n</html>\n'),
    );
    const dom = execFileSync(
      chrome,
      ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--window-size=1500,950', '--virtual-time-budget=6000', '--dump-dom', 'file://' + htmlFile],
      { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'], timeout: 60000 },
    );
    const m = dom.match(/<pre id="vl-ctm-out">([\s\S]*?)<\/pre>/);
    assert.ok(m, 'Expected CTM inspection output in DOM');
    const info = JSON.parse(m[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&'));
    assert.equal(info.viewBox, '0 0 820 280', `Expected viewBox not to expand abnormally, got ${info.viewBox}`);
    assert.equal(info.anyNaN, false, 'Expected no NaN/Infinity in any text transform');
    const rotNudge = info.rotATransform || info.rotBTransform;
    assert.match(rotNudge, /^translate\(-\d+(?:\.\d+)?,0\)$/, `Expected rotated text to nudge along negative local X, got ${JSON.stringify(info)}`);
    const flipNudge = info.flipATransform || info.flipBTransform;
    assert.match(flipNudge, /^translate\(0,-\d+(?:\.\d+)?\)$/, `Expected flipped text to nudge along negative local Y, got ${JSON.stringify(info)}`);
    assert.match(info.selfBTransform, /^translate\(0,\d+(?:\.\d+)?\)\s+translate\(4,\s*2\)$/, `Expected self-transform to be preserved, got ${info.selfBTransform}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
