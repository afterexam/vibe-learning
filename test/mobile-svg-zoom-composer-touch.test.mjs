// 回归测试：共享原生 SVG 全屏缩放灯箱、双行移动端输入区与 44px 移动端触控热区
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { renderTopic } from '../render.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const CHROME = process.env.CHROME || [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].find((p) => fs.existsSync(p));

const VENDOR_URL = pathToFileURL(path.join(REPO, 'vendor')).href + '/';

function runChromeDump(tmpDir, htmlFile, width, height) {
  const dom = execFileSync(CHROME, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--allow-file-access-from-files',
    `--window-size=${width},${height}`,
    '--virtual-time-budget=7000',
    '--user-data-dir=' + path.join(tmpDir, `prof-${width}-${height}-${Math.random().toString(36).slice(2, 7)}`),
    '--dump-dom',
    pathToFileURL(htmlFile).href,
  ], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
  const m = dom.match(/<pre id="test-result">([\s\S]*?)<\/pre>/);
  assert.ok(m, `test-result rendered (${width}x${height})`);
  return JSON.parse(
    m[1]
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&amp;/g, '&'),
  );
}

const SAMPLE_SVG =
  '<svg viewBox="0 0 720 180">' +
  '<defs><marker id="arr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto">' +
  '<path d="M0 0L10 5L0 10z" style="fill:var(--accent)"/></marker></defs>' +
  '<rect x="20" y="30" width="220" height="110" rx="10" style="fill:var(--accent-soft);stroke:var(--accent)"/>' +
  '<text x="130" y="75" text-anchor="middle" font-size="14">输入变量</text>' +
  '<text x="130" y="106" text-anchor="middle" font-size="12" style="fill:var(--ink-2)">标注 $E = mc^2$</text>' +
  '<line x1="240" y1="85" x2="460" y2="85" style="stroke:var(--accent);stroke-width:2" marker-end="url(#arr)"/>' +
  '<rect x="460" y="30" width="240" height="110" rx="10" style="fill:var(--sheet);stroke:var(--ink-3)"/>' +
  '<text x="580" y="75" text-anchor="middle" font-size="14">输出结论</text>' +
  '<text x="580" y="106" text-anchor="middle" font-size="12" style="fill:var(--ink-2)">清晰可读标注</text>' +
  '</svg>';

function makeTopicFixture(tmpDir) {
  const dir = path.join(tmpDir, 't-mobile');
  fs.mkdirSync(path.join(dir, 'data', 'qa'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'topic.json'), JSON.stringify({
    title: '移动端适配测试',
    scope: '测试 SVG 缩放、输入区和触控热区',
    modes: ['deep', 'fast', 'balanced'],
  }));
  const qas = [
    {
      id: 'q1',
      at: '2026-12-01T10:00:00Z',
      q: '帮我画一张流程图说明原理',
      blocks: [
        { t: 'text', md: '这是第一行正文，用来确认右上角按钮不会遮挡首行文字。' },
        { t: 'view', kind: 'draw', title: '核心流程图', alt: '核心流程图', svg: SAMPLE_SVG },
      ],
    },
    {
      id: 'r1',
      at: '2026-12-01T10:05:00Z',
      q: '我来复述一下这个模型',
      thread: 'rt-1',
      retell: { qa: 'q1' },
      blocks: [
        { t: 'text', md: '复述得不错，可以收进思维模型。' },
        { t: 'view', kind: 'draw', title: '可收藏模型图', alt: '可收藏模型图', svg: SAMPLE_SVG },
      ],
    },
  ];
  return { dir, qas };
}

test('home.html: 375px & 320px 双行输入区宽度、思维模型 SVG 可读字号/溢出提示与全屏缩放灯箱', { skip: !CHROME }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-home-mob-'));
  try {
    const homeRaw = fs.readFileSync(path.join(REPO, 'home.html'), 'utf8');
    const homeData = {
      page: 1,
      modes: ['deep', 'fast', 'balanced'],
      topics: [{ slug: 'demo', title: '示例项目', scope: '测试', count: 2, at: '2026-12-01T10:00:00Z' }],
      models: [{
        slug: 'demo',
        thread: 'rt-1',
        qa: 'r1',
        i: 1,
        at: '2026-12-01T10:05:00Z',
        title: '核心思维模型',
        project: '示例项目',
        alt: '核心思维模型',
        svg: SAMPLE_SVG,
      }],
    };
    const baseHtml = homeRaw
      .replaceAll('"/_vendor/', '"' + VENDOR_URL)
      .replace('__HOME_JSON__', JSON.stringify(homeData).replace(/</g, '\\u003c'));

    const runner = `<script>
setTimeout(() => {
  const res = { errors: [] };
  const q = document.getElementById('q');
  const attach = document.getElementById('btn-attach');
  const modes = document.getElementById('modes');
  const send = document.getElementById('go');
  const qR = q.getBoundingClientRect();
  const aR = attach.getBoundingClientRect();
  const mR = modes.getBoundingClientRect();
  const sR = send.getBoundingClientRect();
  res.innerWidth = window.innerWidth;
  res.pageOverflowX = document.documentElement.scrollWidth > document.documentElement.clientWidth + 1;
  res.qWidth = Math.round(qR.width);
  res.dualRow = aR.top >= qR.bottom - 2 && mR.top >= qR.bottom - 2 && sR.top >= qR.bottom - 2;

  const dw = document.querySelector('.model .dw');
  const svg = dw && dw.querySelector(':scope > svg');
  const zoomBtn = document.querySelector('.mw > .vl-svg-zoom-btn');
  const hint = document.querySelector('.model .vl-dw-hint');
  res.hasZoomBtn = !!zoomBtn;
  res.zoomBtnOutsideAnchor = !!zoomBtn && !zoomBtn.closest('a.model');
  res.dwOverflow = !!dw && dw.scrollWidth > dw.clientWidth + 2;
  res.hintVisible = !!hint && !hint.hidden && getComputedStyle(hint).display !== 'none';
  res.hintText = hint ? hint.textContent.trim() : '';

  let minTextH = Infinity;
  if (svg) {
    svg.querySelectorAll('text').forEach((t) => {
      if (!(t.textContent || '').trim()) return;
      const r = t.getBoundingClientRect();
      if (r.height > 0 && r.height < minTextH) minTextH = r.height;
    });
  }
  res.minTextH = Number.isFinite(minTextH) ? Math.round(minTextH * 10) / 10 : 0;

  // 测试点击「看大图」不触发外层 a.model 跳转，并验证放大/缩小/还原/Esc/焦点还原/ID 重写/暗色主题
  let navigated = false;
  document.querySelector('a.model').addEventListener('click', (e) => {
    e.preventDefault();
    navigated = true;
  });
  zoomBtn.focus();
  zoomBtn.click();
  const modal = document.getElementById('vl-svg-modal');
  res.navigatedOnZoomClick = navigated;
  res.modalOpen = !!modal && !modal.hidden;
  const origIds = [...svg.querySelectorAll('[id]')].map((el) => el.id);
  const cloneSvg = modal && modal.querySelector('.vl-svg-stage-canvas > svg');
  const cloneIds = cloneSvg ? [...cloneSvg.querySelectorAll('[id]')].map((el) => el.id) : [];
  res.hasClone = !!cloneSvg;
  res.idCollision = origIds.some((id) => cloneIds.includes(id));
  res.cloneHasKatex = !!(cloneSvg && cloneSvg.querySelector('foreignObject.vlm-fo .katex'));

  const btnIn = modal.querySelector('[data-act="in"]');
  const btnOut = modal.querySelector('[data-act="out"]');
  const btnReset = modal.querySelector('[data-act="reset"]');
  const pct = modal.querySelector('.vl-svg-pct');
  btnIn.click();
  res.scaleAfterIn = window.VLSvgViewer.getState().scale;
  res.pctAfterIn = pct.textContent;
  btnOut.click();
  res.scaleAfterOut = window.VLSvgViewer.getState().scale;
  btnIn.click();
  btnReset.click();
  res.scaleAfterReset = window.VLSvgViewer.getState().scale;

  // 切换暗色主题验证查看器主题变量适配
  const lightBg = getComputedStyle(modal.querySelector('.vl-svg-dialog')).backgroundColor;
  document.documentElement.setAttribute('data-theme', 'dark');
  window.dispatchEvent(new CustomEvent('vl-theme-change', { detail: { theme: 'dark' } }));
  const darkBg = getComputedStyle(modal.querySelector('.vl-svg-dialog')).backgroundColor;
  res.themeAdapted = lightBg !== darkBg;

  // 按 Esc 关闭，焦点应准确回到 zoomBtn
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  res.modalClosedAfterEsc = modal.hidden;
  res.focusRestoredToBtn = document.activeElement === zoomBtn;

  // 点击卡片主体（非按钮）应命中 a.model
  document.querySelector('a.model b').click();
  res.cardBodyNavigates = navigated;

  const pre = document.createElement('pre');
  pre.id = 'test-result';
  pre.textContent = JSON.stringify(res);
  document.body.appendChild(pre);
}, 1200);
</script>`;

    const tourSkip = '<script>try { localStorage.setItem("vl-tour-home", "1"); } catch {}</script>';
    const file = path.join(tmp, 'home.html');
    fs.writeFileSync(file, baseHtml.replace('<main class="home"', tourSkip + '\n<main class="home"').replace(/<\/html>\s*$/, runner + '\n</html>\n'));

    const r375 = runChromeDump(tmp, file, 375, 812);
    assert.equal(r375.pageOverflowX, false, '375px home page has no horizontal overflow');
    assert.ok(r375.qWidth >= 280, `375px #q width >= 280px, got ${r375.qWidth}`);
    assert.equal(r375.dualRow, true, '375px home composer is dual-row');
    assert.equal(r375.hasZoomBtn, true, 'home model card has zoom button');
    assert.equal(r375.zoomBtnOutsideAnchor, true, 'zoom button is not nested inside <a>');
    assert.equal(r375.dwOverflow, true, '720px model SVG overflows 375px .dw');
    assert.equal(r375.hintVisible, true, 'overflow hint is visible on 375px');
    assert.equal(r375.hintText, '左右滑动看全图');
    assert.ok(r375.minTextH >= 11, `375px home SVG min text height >= 11px, got ${r375.minTextH}`);
    assert.equal(r375.navigatedOnZoomClick, false, 'clicking zoom button does not navigate card link');
    assert.equal(r375.modalOpen, true, 'SVG viewer modal opens');
    assert.equal(r375.hasClone, true, 'cloned SVG rendered inside modal');
    assert.equal(r375.idCollision, false, 'cloned SVG rewrites IDs to prevent collision');
    assert.equal(r375.cloneHasKatex, true, 'cloned SVG preserves KaTeX foreignObject');
    assert.ok(r375.scaleAfterIn > 1.2, `zoom in works: ${r375.scaleAfterIn}`);
    assert.ok(Math.abs(r375.scaleAfterOut - 1) < 0.05, `zoom out works: ${r375.scaleAfterOut}`);
    assert.equal(r375.scaleAfterReset, 1, 'reset restores 1x');
    assert.equal(r375.themeAdapted, true, 'modal adapts background to dark theme');
    assert.equal(r375.modalClosedAfterEsc, true, 'Esc closes SVG viewer modal');
    assert.equal(r375.focusRestoredToBtn, true, 'Esc restores focus to trigger zoom button');
    assert.equal(r375.cardBodyNavigates, true, 'clicking card body still triggers <a> navigation');

    const r320 = runChromeDump(tmp, file, 320, 568);
    assert.equal(r320.pageOverflowX, false, '320px home page has no horizontal overflow');
    assert.ok(r320.qWidth >= 230, `320px #q width >= 230px, got ${r320.qWidth}`);
    assert.equal(r320.dualRow, true, '320px home composer is dual-row');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('template.html: 375px & 320px 双行输入区、44px 触控热区/防贴边与 SVG 全屏灯箱', { skip: !CHROME }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-tpl-mob-'));
  try {
    const { dir, qas } = makeTopicFixture(tmp);
    const baseHtml = renderTopic(dir).replaceAll('"/_vendor/', '"' + VENDOR_URL);
    const probe = `<script>window.__VL_DATA = ${JSON.stringify({ qa: qas }).replace(/</g, '\\u003c')}; window.__E = []; addEventListener('error', (e) => __E.push(String(e.message)));</script>`;
    const runner = `<script>
setTimeout(() => {
  const overlaps = (a, b) => !(a.right <= b.left || a.left >= b.right || a.bottom <= b.top || a.top >= b.bottom);
  const res = {};
  const inp = document.getElementById('ask-input');
  const attach = document.getElementById('btn-attach');
  const modes = document.getElementById('ask-modes');
  const send = document.getElementById('btn-send');
  const iR = inp.getBoundingClientRect();
  const aR = attach.getBoundingClientRect();
  const mR = modes.getBoundingClientRect();
  const sR = send.getBoundingClientRect();

  res.innerWidth = window.innerWidth;
  res.pageOverflowX = document.documentElement.scrollWidth > document.documentElement.clientWidth + 1;
  res.inputWidth = Math.round(iR.width);
  res.dualRow = aR.top >= iR.bottom - 2 && mR.top >= iR.bottom - 2 && sR.top >= iR.bottom - 2;

  const rt = document.querySelector('#main .ico.rt');
  const undo = document.querySelector('#main .ico.undo');
  const fbBtns = [...document.querySelectorAll('#main .fb-b')];
  const rtR = rt.getBoundingClientRect();
  const undoR = undo.getBoundingClientRect();
  const fb0R = fbBtns[0].getBoundingClientRect();
  const fb1R = fbBtns[1].getBoundingClientRect();

  res.rtSize = [Math.round(rtR.width), Math.round(rtR.height)];
  res.undoSize = [Math.round(undoR.width), Math.round(undoR.height)];
  res.rtRightMargin = Math.round(window.innerWidth - rtR.right);
  res.rtUndoOverlap = overlaps(rtR, undoR);
  res.fb0Size = [Math.round(fb0R.width), Math.round(fb0R.height)];
  res.fb1Size = [Math.round(fb1R.width), Math.round(fb1R.height)];
  res.fbOverlap = overlaps(fb0R, fb1R);

  // 检查 SVG 看大图入口与溢出提示
  const dw = document.querySelector('#main .dw');
  const zoomBtn = document.querySelector('#main .vl-svg-zoom-btn');
  const hint = document.querySelector('#main .vl-dw-hint');
  res.hasZoomBtn = !!zoomBtn;
  res.dwOverflow = !!dw && dw.scrollWidth > dw.clientWidth + 2;
  res.hintVisible = !!hint && !hint.hidden;

  zoomBtn.focus();
  zoomBtn.click();
  const modal = document.getElementById('vl-svg-modal');
  res.modalOpen = !!modal && !modal.hidden;
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  res.modalClosed = modal.hidden;
  res.focusRestored = document.activeElement === zoomBtn;

  // 进入复述页检查 .ico.keep 热区尺寸
  rt.click();
  setTimeout(() => {
    const keep = document.querySelector('#main .ico.keep');
    const keepR = keep ? keep.getBoundingClientRect() : null;
    res.keepSize = keepR ? [Math.round(keepR.width), Math.round(keepR.height)] : null;
    res.errors = window.__E;
    const pre = document.createElement('pre');
    pre.id = 'test-result';
    pre.textContent = JSON.stringify(res);
    document.body.appendChild(pre);
  }, 300);
}, 1200);
</script>`;

    const file = path.join(tmp, 'topic.html');
    fs.writeFileSync(
      file,
      baseHtml
        .replace('<div class="app"', probe + '\n<div class="app"')
        .replace(/<\/html>\s*$/, runner + '\n</html>\n'),
    );

    const r375 = runChromeDump(tmp, file, 375, 812);
    assert.deepEqual(r375.errors, []);
    assert.equal(r375.pageOverflowX, false, '375px topic page has no horizontal overflow');
    assert.ok(r375.inputWidth >= 280, `375px #ask-input width >= 280px, got ${r375.inputWidth}`);
    assert.equal(r375.dualRow, true, '375px topic composer is dual-row');
    assert.ok(r375.rtSize[0] >= 44 && r375.rtSize[1] >= 44, `375px .ico.rt >= 44x44: ${r375.rtSize}`);
    assert.ok(r375.undoSize[0] >= 44 && r375.undoSize[1] >= 44, `375px .ico.undo >= 44x44: ${r375.undoSize}`);
    assert.ok(r375.keepSize && r375.keepSize[0] >= 44 && r375.keepSize[1] >= 44, `375px .ico.keep >= 44x44: ${r375.keepSize}`);
    assert.ok(r375.fb0Size[0] >= 44 && r375.fb0Size[1] >= 44, `375px .fb-b[0] >= 44x44: ${r375.fb0Size}`);
    assert.ok(r375.fb1Size[0] >= 44 && r375.fb1Size[1] >= 44, `375px .fb-b[1] >= 44x44: ${r375.fb1Size}`);
    assert.equal(r375.rtUndoOverlap, false, '.ico.rt and .ico.undo do not overlap');
    assert.equal(r375.fbOverlap, false, 'adjacent .fb-b buttons do not overlap');
    assert.ok(r375.rtRightMargin >= 12, `375px .ico.rt right edge >= 12px from viewport edge, got ${r375.rtRightMargin}`);
    assert.equal(r375.hasZoomBtn, true, 'topic SVG has zoom button');
    assert.equal(r375.dwOverflow, true, '523px+ SVG overflows 375px .dw');
    assert.equal(r375.hintVisible, true, 'topic overflowing SVG shows scroll hint');
    assert.equal(r375.modalOpen, true, 'topic SVG viewer modal opens');
    assert.equal(r375.modalClosed, true, 'topic SVG viewer closes on Esc');
    assert.equal(r375.focusRestored, true, 'topic SVG viewer restores focus to trigger');

    const r320 = runChromeDump(tmp, file, 320, 568);
    assert.deepEqual(r320.errors, []);
    assert.equal(r320.pageOverflowX, false, '320px topic page has no horizontal overflow');
    assert.ok(r320.inputWidth >= 230, `320px #ask-input width >= 230px, got ${r320.inputWidth}`);
    assert.equal(r320.dualRow, true, '320px topic composer is dual-row');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
