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

test('template.html defines all 6 declarative motion primitives and keeps DOMPurify FORBID_TAGS intact', () => {
  const html = fs.readFileSync(path.join(HERE, 'template.html'), 'utf8');
  const svgCss = fs.readFileSync(path.join(HERE, 'vendor', 'vl-svg.css'), 'utf8');
  const svgJs = fs.readFileSync(path.join(HERE, 'vendor', 'vl-svg.js'), 'utf8');
  assert.match(html, /href="\/_vendor\/vl-svg\.css"/);
  assert.match(html, /src="\/_vendor\/vl-svg\.js"/);
  const combined = html + '\n' + svgCss + '\n' + svgJs;
  // 1. Smooth exit fades & crossfades (no transition: none on .st-off)
  assert.doesNotMatch(combined, /\.st-pic\s+\.st-off\s*\{[^}]*transition:\s*none/);
  assert.match(html, /\.st-frame:not\(\.on\)\s*\{[^}]*opacity:\s*0/);
  // 2. Path draw-on via getTotalLength + stroke-dashoffset
  assert.match(html, /getTotalLength/);
  assert.match(combined, /stroke-dashoffset/);
  // 3. Transform choreography (slide, scale, rotate, pulse) via individual CSS transform properties
  assert.match(combined, /data-anim="slide"/);
  assert.match(combined, /data-anim="scale"/);
  assert.match(combined, /data-anim="rotate"/);
  const pulseBlock = svgCss.match(/@keyframes\s+st-pulse\s*\{[\s\S]*?\n\}/);
  assert.ok(pulseBlock, '@keyframes st-pulse block should exist');
  assert.match(pulseBlock[0], /scale:\s*1\.06/);
  assert.doesNotMatch(pulseBlock[0], /transform:/);
  assert.match(svgCss, /\[data-motion="slide"\]\.st-replay-reset\s*\{\s*translate:\s*var\(--st-dx/);
  assert.match(svgCss, /\[data-motion="scale"\]\.st-replay-reset\s*\{\s*scale:\s*var\(--st-scale/);
  assert.match(svgCss, /\[data-motion="rotate"\]\.st-replay-reset\s*\{\s*rotate:\s*var\(--st-rot/);
  assert.doesNotMatch(svgCss, /\[data-motion="(?:slide|scale|rotate)"\]\.st-replay-reset\s*\{[^}]*transform:/);
  assert.match(svgCss, /will-change:\s*translate,\s*scale,\s*rotate,\s*opacity/);
  // 4. Focus highlight & dimming
  assert.match(combined, /\[data-focus\]/);
  assert.match(html, /\.st-pic\s+\.st-dim/);
  assert.match(html, /\.st-pic\s+\.st-focus/);
  // 5. Staggered timing
  assert.match(combined, /--st-delay/);
  assert.match(combined, /--st-dur/);
  // 6. Playback controls & reduced motion
  assert.match(html, /data-stplay/);
  assert.match(html, /data-streplay/);
  assert.match(html, /prefers-reduced-motion:\s*reduce/);
  const cleanupDeclIdx = html.indexOf('const stDrawCleanup = new WeakMap()');
  const motionInitIdx = html.indexOf('initMotionControl(');
  assert.ok(cleanupDeclIdx > 0 && motionInitIdx > 0 && cleanupDeclIdx < motionInitIdx, 'stDrawCleanup must be declared before initMotionControl');
  assert.match(html, /onChange\s*\(\s*paused\s*\)\s*\{[\s\S]*?syncDrawIn\(document,\s*true\)/);
  // Security guardrail: DOMPurify uses unified SVG_POLICY.forbidTags (including all 5 original forbidden tags + use/set/discard/mpath/iframe)
  assert.match(svgJs, /FORBID_TAGS:\s*SVG_POLICY\.forbidTags/);
  assert.match(svgJs, /forbidTags:\s*\['style',\s*'image',\s*'foreignObject',\s*'a',\s*'script'/);
});

test('headless Chrome verifies draw-on, transforms, focus, smooth exit, playback, and DOMPurify security', { skip: !CHROME }, () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-motion-test-'));
  try {
    const topicDir = path.join(tmpRoot, 'motion-test');
    fs.mkdirSync(path.join(topicDir, 'data', 'qa'), { recursive: true });
    fs.writeFileSync(path.join(topicDir, 'topic.json'), JSON.stringify({
      slug: 'motion-test',
      title: '动效测试',
      scope: '测试声明式动效编排',
      learner: '测试学习者',
      starters: ['测试问题'],
    }));
    const qa = {
      id: 'qa-motion',
      at: '2026-12-22T00:00:00Z',
      q: '动效测试',
      blocks: [{
        t: 'view',
        kind: 'steps',
        title: '动效编排',
        alt: '三步动效',
        steps: [{ md: '第一步' }, { md: '第二步' }, { md: '第三步' }],
        svg: '<svg viewBox="0 0 600 140">' +
          '<g data-focus="1"><rect x="20" y="40" width="120" height="60" rx="10" style="fill:var(--accent-soft)"/></g>' +
          '<path data-step="2" data-anim="draw" data-dur="400ms" d="M140 70 L240 70" style="fill:none;stroke:var(--accent);stroke-width:3"/>' +
          '<g data-step="2" data-anim="slide" data-from="left" data-delay="120ms" data-focus="dim"><rect x="240" y="40" width="120" height="60" rx="10" style="fill:var(--sheet)"/></g>' +
          '<rect data-step="2-2" x="235" y="35" width="130" height="70" rx="12" style="fill:none;stroke:var(--marker);stroke-width:4"/>' +
          '<g data-step="3" data-anim="scale" data-delay="150ms"><rect x="440" y="40" width="120" height="60" rx="10" style="fill:var(--marker)"/></g>' +
          '<circle data-step="3" data-anim="pulse" cx="550" cy="50" r="7" style="fill:var(--ok)"/>' +
          '<style>.bad{fill:red}</style><script>window.__BAD=1</script><image href="https://example.com/x.png" width="10" height="10"/><foreignObject width="10" height="10"><div>x</div></foreignObject>' +
          '</svg>',
      }],
    };
    const baseHtml = renderTopic(topicDir).replaceAll('"/_vendor/', '"' + pathToFileURL(path.join(HERE, 'vendor')).href + '/');
    const dataJson = JSON.stringify({ qa: [qa] }).replace(/</g, '\\u003c');
    const probe = `<script>window.__VL_DATA = ${dataJson}; window.__VL_ERRORS = []; window.addEventListener('error', (e) => window.__VL_ERRORS.push(String(e.message || e)));</script>`;
    const runner = `<script>
setTimeout(() => {
  const res = {};
  const st = document.querySelector('.st.layer');
  const svg = st.querySelector('svg');
  const p2 = st.querySelector('path[data-step="2"][data-anim="draw"]');
  const g2 = st.querySelector('g[data-step="2"][data-anim="slide"]');
  const f1 = st.querySelector('g[data-focus="1"]');
  const ring = st.querySelector('rect[data-step="2-2"]');
  const pulse = st.querySelector('[data-anim="pulse"]');
  res.bad = !!window.__BAD;
  res.forbidden = svg.querySelectorAll('style, script, image, foreignObject, a').length;
  res.len = parseFloat(p2.style.getPropertyValue('--st-len'));
  res.dx = g2.style.getPropertyValue('--st-dx');
  res.delay = g2.style.getPropertyValue('--st-delay');
  res.s1Focus = f1.classList.contains('st-focus');
  res.s1Off = p2.classList.contains('st-off');
  st.querySelector('[data-stmove="1"]').click();
  res.s2Off = p2.classList.contains('st-off');
  res.s2Dim = f1.classList.contains('st-dim');
  st.querySelector('[data-stmove="1"]').click();
  res.exitDur = getComputedStyle(ring).transitionDuration;
  res.s3Dim = g2.classList.contains('st-dim');
  res.s3Pulse = pulse.classList.contains('st-pulse-on');
  const playBtn = st.querySelector('[data-stplay]');
  playBtn.click();
  res.playingOn = st.classList.contains('playing');
  playBtn.click();
  res.playingOff = !st.classList.contains('playing');
  st.querySelector('[data-streplay]').click();
  st.querySelector('[data-stgo="0"]').click();
  res.resetOff = p2.classList.contains('st-off');
  res.errors = window.__VL_ERRORS;
  const pre = document.createElement('pre');
  pre.id = 'motion-result';
  pre.textContent = JSON.stringify(res);
  document.body.appendChild(pre);
}, 1500);
</script>`;
    const file = path.join(tmpRoot, 'index.html');
    fs.writeFileSync(file, baseHtml.replace('<div class="app"', probe + '\n<div class="app"').replace(/<\/html>\s*$/, runner + '\n</html>\n'));
    const dom = execFileSync(CHROME, ['--headless=new', '--no-sandbox', '--disable-gpu', '--window-size=1280,900', '--virtual-time-budget=6000', '--dump-dom', pathToFileURL(file).href], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
    const m = dom.match(/<pre id="motion-result">([\s\S]*?)<\/pre>/);
    assert.ok(m, 'motion-result element should be rendered');
    const res = JSON.parse(m[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&'));
    assert.equal(res.bad, false);
    assert.equal(res.forbidden, 0);
    assert.ok(res.len >= 100);
    assert.equal(res.dx, '-24px');
    assert.equal(res.delay, '120ms');
    assert.equal(res.s1Focus, true);
    assert.equal(res.s1Off, true);
    assert.equal(res.s2Off, false);
    assert.equal(res.s2Dim, true);
    assert.notEqual(res.exitDur.split(',')[0].trim(), '0s');
    assert.equal(res.s3Dim, true);
    assert.equal(res.s3Pulse, true);
    assert.equal(res.playingOn, true);
    assert.equal(res.playingOff, true);
    assert.equal(res.resetOff, true);
    assert.deepEqual(res.errors, []);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('headless Chrome preserves SVG transform during motion and restores dashed stroke-dasharray after draw', { skip: !CHROME }, () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-motion-transform-draw-'));
  try {
    const topicDir = path.join(tmpRoot, 'motion-transform-draw');
    fs.mkdirSync(path.join(topicDir, 'data', 'qa'), { recursive: true });
    fs.writeFileSync(path.join(topicDir, 'topic.json'), JSON.stringify({
      slug: 'motion-transform-draw',
      title: '变换与虚线回归测试',
      scope: '验证独立变换属性与 .st-draw 生命周期清理',
      learner: '测试学习者',
      starters: ['测试问题'],
    }));
    const qa = {
      id: 'qa-transform-draw',
      at: '2026-12-24T00:00:00Z',
      q: '变换与虚线回归测试',
      blocks: [{
        t: 'view',
        kind: 'steps',
        title: '变换与虚线',
        alt: '两步动效验证变换与虚线',
        steps: [{ md: '第一步' }, { md: '第二步' }],
        svg: '<svg viewBox="0 0 600 280">' +
          '<path data-role="draw-s1" data-anim="draw" data-dur="180ms" stroke-dasharray="6 4" d="M20 20 L220 20" style="fill:none;stroke:var(--accent);stroke-width:3"/>' +
          '<text data-role="col-a" x="40" y="60" font-size="16">第一行碰撞文字</text>' +
          '<text data-role="col-b" x="40" y="62" font-size="16" data-anim="pulse">第二行碰撞文字</text>' +
          '<g data-role="g-slide" data-step="2" data-anim="slide" data-from="left" transform="translate(300, 120)"><rect x="0" y="0" width="80" height="36" rx="6" style="fill:var(--accent-soft)"/></g>' +
          '<g data-role="g-scale" data-step="2" data-anim="scale" transform="translate(300, 120)"><rect x="0" y="0" width="80" height="36" rx="6" style="fill:var(--sheet)"/></g>' +
          '<g data-role="g-rotate" data-step="2" data-anim="rotate" transform="translate(300, 120)"><rect x="0" y="0" width="80" height="36" rx="6" style="fill:var(--sheet)"/></g>' +
          '<g data-role="g-pulse" data-step="2" data-anim="pulse" transform="translate(300, 120)"><circle cx="20" cy="18" r="10" style="fill:var(--ok)"/></g>' +
          '<text data-role="col-c" x="40" y="160" font-size="16">步骤二上行</text>' +
          '<text data-role="col-d" x="40" y="162" font-size="16" data-step="2" data-anim="slide">步骤二下行</text>' +
          '<path data-role="draw-s2" data-step="2" data-anim="draw" data-dur="180ms" stroke-dasharray="6 4" d="M20 220 L220 220" style="fill:none;stroke:var(--accent);stroke-width:3"/>' +
          '<g data-role="draw-grp" data-step="2" data-anim="draw" data-dur="180ms"><path data-role="draw-child" stroke-dasharray="6 4" d="M20 250 L220 250" style="fill:none;stroke:var(--marker);stroke-width:3"/></g>' +
          '</svg>',
      }, {
        t: 'view',
        kind: 'draw',
        title: '独立图示动效',
        alt: '独立 draw 视图验证虚线恢复与变换保留',
        svg: '<svg viewBox="0 0 400 100">' +
          '<path data-role="dw-dash" data-anim="draw" data-dur="160ms" stroke-dasharray="6 4" d="M20 50 L200 50" style="fill:none;stroke:var(--accent);stroke-width:3"/>' +
          '<g data-role="dw-pulse" data-anim="pulse" transform="translate(260, 30)"><rect x="0" y="0" width="80" height="36" rx="6" style="fill:var(--accent-soft)"/></g>' +
          '</svg>',
      }],
    };
    const baseHtml = renderTopic(topicDir).replaceAll('"/_vendor/', '"' + pathToFileURL(path.join(HERE, 'vendor')).href + '/');
    const dataJson = JSON.stringify({ qa: [qa] }).replace(/</g, '\\u003c');
    const probe = `<script>window.__VL_DATA = ${dataJson}; window.__VL_ERRORS = []; window.addEventListener('error', (e) => window.__VL_ERRORS.push(String(e.message || e)));</script>`;
    const runner = `<script>
setTimeout(() => {
  const res = {};
  const st = document.querySelector('.st.layer');
  const q = (role) => st.querySelector('[data-role="' + role + '"]');
  const drawS1 = q('draw-s1');
  const drawS2 = q('draw-s2');
  const drawChild = q('draw-child');
  const gSlide = q('g-slide');
  const gScale = q('g-scale');
  const gRotate = q('g-rotate');
  const gPulse = q('g-pulse');
  const colA = q('col-a');
  const colB = q('col-b');
  const colD = q('col-d');
  // 1. Quiet first render: step-1 draw path should have .st-draw cleared and restore dashed stroke-dasharray
  res.s1HasDraw = drawS1.classList.contains('st-draw');
  res.s1Dash = getComputedStyle(drawS1).strokeDasharray;
  const dwDash = document.querySelector('[data-role="dw-dash"]');
  const dwPulse = document.querySelector('[data-role="dw-pulse"]');
  res.dwDashHasDraw = dwDash.classList.contains('st-draw');
  res.dwDashArray = getComputedStyle(dwDash).strokeDasharray;
  res.dwPulseActive = dwPulse.classList.contains('st-pulse-on');
  res.dwPulseTransform = getComputedStyle(dwPulse).transform;
  // 2. Step-2 draw paths are hidden (.st-off) so they must keep .st-draw armed
  res.s2OffHasDraw = drawS2.classList.contains('st-draw');
  res.childOffHasDraw = drawChild.classList.contains('st-draw');
  // 3. In .st-off, slide/scale/rotate must use individual CSS properties without clobbering SVG transform="translate(300, 120)"
  res.slideOffTransform = getComputedStyle(gSlide).transform;
  res.slideOffTranslate = getComputedStyle(gSlide).translate;
  res.scaleOffTransform = getComputedStyle(gScale).transform;
  res.scaleOffScale = getComputedStyle(gScale).scale;
  res.rotateOffTransform = getComputedStyle(gRotate).transform;
  res.rotateOffRotate = getComputedStyle(gRotate).rotate;
  // 4. Collision-nudged text with pulse must keep its translate(0, dy) SVG transform
  res.colBPulse = colB.classList.contains('st-pulse-on');
  res.colBAttr = colB.getAttribute('transform') || '';
  res.colBTransform = getComputedStyle(colB).transform;
  res.colBDeltaY = colB.getBoundingClientRect().top - colA.getBoundingClientRect().top;

  // Go to step 2
  st.querySelector('[data-stmove="1"]').click();
  res.s2ActivePulse = gPulse.classList.contains('st-pulse-on');
  res.s2PulseTransform = getComputedStyle(gPulse).transform;
  res.s2ImmediateHasDraw = drawS2.classList.contains('st-draw');
  res.childImmediateHasDraw = drawChild.classList.contains('st-draw');
  res.colDAttr = colD.getAttribute('transform') || '';
  res.colDTransform = getComputedStyle(colD).transform;

  // Wait for draw completion (dur 180ms + 80ms fallback)
  setTimeout(() => {
    res.s2DoneHasDraw = drawS2.classList.contains('st-draw');
    res.s2DoneDash = getComputedStyle(drawS2).strokeDasharray;
    res.childDoneHasDraw = drawChild.classList.contains('st-draw');
    res.childDoneDash = getComputedStyle(drawChild).strokeDasharray;

    // Trigger replay on step 2: should re-arm .st-draw during reset, then clean up again after draw finishes
    st.querySelector('[data-streplay]').click();
    res.replayResetHasDraw = drawS2.classList.contains('st-draw');
    res.replayChildResetHasDraw = drawChild.classList.contains('st-draw');

    setTimeout(() => {
      res.replayDoneHasDraw = drawS2.classList.contains('st-draw');
      res.replayDoneDash = getComputedStyle(drawS2).strokeDasharray;
      res.replayChildDoneHasDraw = drawChild.classList.contains('st-draw');
      res.replayChildDoneDash = getComputedStyle(drawChild).strokeDasharray;

      // Return to step 1: step-2 draw paths should re-arm .st-draw for future entry
      st.querySelector('[data-stgo="0"]').click();
      res.backOffHasDraw = drawS2.classList.contains('st-draw');
      res.backChildOffHasDraw = drawChild.classList.contains('st-draw');
      res.errors = window.__VL_ERRORS;

      const pre = document.createElement('pre');
      pre.id = 'transform-draw-result';
      pre.textContent = JSON.stringify(res);
      document.body.appendChild(pre);
    }, 600);
  }, 500);
}, 1200);
</script>`;
    const file = path.join(tmpRoot, 'index.html');
    fs.writeFileSync(file, baseHtml.replace('<div class="app"', probe + '\n<div class="app"').replace(/<\/html>\s*$/, runner + '\n</html>\n'));
    const dom = execFileSync(CHROME, ['--headless=new', '--no-sandbox', '--disable-gpu', '--window-size=1280,900', '--virtual-time-budget=6000', '--dump-dom', pathToFileURL(file).href], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
    const m = dom.match(/<pre id="transform-draw-result">([\s\S]*?)<\/pre>/);
    assert.ok(m, 'transform-draw-result element should be rendered');
    const res = JSON.parse(m[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&'));
    assert.deepEqual(res.errors, []);
    // Quiet first render & standalone draw block
    assert.equal(res.s1HasDraw, false, 'quiet first render should clear .st-draw on visible draw path');
    assert.equal(res.s1Dash, '6px, 4px', 'quiet first render should restore dashed stroke-dasharray');
    assert.equal(res.dwDashHasDraw, false, 'standalone draw path should clear .st-draw after draw completes');
    assert.equal(res.dwDashArray, '6px, 4px', 'standalone draw path should restore dashed stroke-dasharray');
    assert.equal(res.dwPulseActive, true);
    assert.equal(res.dwPulseTransform, 'matrix(1, 0, 0, 1, 260, 30)');
    // Hidden draw paths keep .st-draw armed
    assert.equal(res.s2OffHasDraw, true);
    assert.equal(res.childOffHasDraw, true);
    // Individual CSS transform properties preserve SVG transform="translate(300, 120)"
    assert.equal(res.slideOffTransform, 'matrix(1, 0, 0, 1, 300, 120)');
    assert.equal(res.slideOffTranslate, '-24px');
    assert.equal(res.scaleOffTransform, 'matrix(1, 0, 0, 1, 300, 120)');
    assert.equal(res.scaleOffScale, '0.84');
    assert.equal(res.rotateOffTransform, 'matrix(1, 0, 0, 1, 300, 120)');
    assert.equal(res.rotateOffRotate, '-12deg');
    // Pulse keeps SVG transform
    assert.equal(res.s2ActivePulse, true);
    assert.equal(res.s2PulseTransform, 'matrix(1, 0, 0, 1, 300, 120)');
    // Collision-nudged text keeps translate(0, dy) under pulse and slide
    assert.equal(res.colBPulse, true);
    assert.match(res.colBAttr, /^translate\(0,\s*[1-9]/);
    assert.notEqual(res.colBTransform, 'none');
    assert.ok(res.colBDeltaY > 10, `expected collision-nudged text vertical separation > 10px, got ${res.colBDeltaY}`);
    assert.match(res.colDAttr, /^translate\(0,\s*[1-9]/);
    assert.notEqual(res.colDTransform, 'none');
    // Draw lifecycle: armed while drawing, cleaned up after completion
    assert.equal(res.s2ImmediateHasDraw, true);
    assert.equal(res.childImmediateHasDraw, true);
    assert.equal(res.s2DoneHasDraw, false);
    assert.equal(res.s2DoneDash, '6px, 4px');
    assert.equal(res.childDoneHasDraw, false);
    assert.equal(res.childDoneDash, '6px, 4px');
    // Replay re-arms .st-draw and cleans up again after replay finishes
    assert.equal(res.replayResetHasDraw, true);
    assert.equal(res.replayChildResetHasDraw, true);
    assert.equal(res.replayDoneHasDraw, false);
    assert.equal(res.replayDoneDash, '6px, 4px');
    assert.equal(res.replayChildDoneHasDraw, false);
    assert.equal(res.replayChildDoneDash, '6px, 4px');
    // Returning to hidden step re-arms .st-draw
    assert.equal(res.backOffHasDraw, true);
    assert.equal(res.backChildOffHasDraw, true);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('headless Chrome clears .st-draw and restores dashed stroke-dasharray when clicking pause motion mid-draw', { skip: !CHROME }, () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-motion-pause-draw-'));
  try {
    const topicDir = path.join(tmpRoot, 'motion-pause-draw');
    fs.mkdirSync(path.join(topicDir, 'data', 'qa'), { recursive: true });
    fs.writeFileSync(path.join(topicDir, 'topic.json'), JSON.stringify({
      slug: 'motion-pause-draw',
      title: '暂停动画虚线恢复测试',
      scope: '验证 draw 动效播到一半点暂停动画时清理 .st-draw 并恢复虚线',
      learner: '测试学习者',
      starters: ['测试问题'],
    }));
    const qa = {
      id: 'qa-pause-draw',
      at: '2026-12-24T00:00:00Z',
      q: '暂停动画虚线恢复测试',
      blocks: [{
        t: 'view',
        kind: 'steps',
        title: '中途暂停绘制',
        alt: '两步动效验证中途暂停恢复虚线',
        steps: [{ md: '第一步' }, { md: '第二步' }],
        svg: '<svg viewBox="0 0 400 140">' +
          '<rect x="20" y="20" width="80" height="30" rx="6" style="fill:var(--accent-soft)"/>' +
          '<path data-role="pause-draw" data-step="2" data-anim="draw" data-dur="1200ms" stroke-dasharray="6 4" d="M20 75 L260 75" style="fill:none;stroke:var(--accent);stroke-width:3"/>' +
          '<g data-role="pause-grp" data-step="2" data-anim="draw" data-dur="1200ms"><path data-role="pause-child" stroke-dasharray="6 4" d="M20 110 L260 110" style="fill:none;stroke:var(--marker);stroke-width:3"/></g>' +
          '</svg>',
      }],
    };
    const baseHtml = renderTopic(topicDir).replaceAll('"/_vendor/', '"' + pathToFileURL(path.join(HERE, 'vendor')).href + '/');
    const dataJson = JSON.stringify({ qa: [qa] }).replace(/</g, '\\u003c');
    const probe = `<script>try{localStorage.removeItem('vl-motion-paused');}catch{} window.__VL_DATA = ${dataJson}; window.__VL_ERRORS = []; window.addEventListener('error', (e) => window.__VL_ERRORS.push(String(e.message || e)));</script>`;
    const runner = `<script>
setTimeout(() => {
  const res = {};
  const st = document.querySelector('.st.layer');
  const btn = document.getElementById('btn-motion');
  const drawEl = st.querySelector('[data-role="pause-draw"]');
  const childEl = st.querySelector('[data-role="pause-child"]');
  res.btnVisible = !!btn && !btn.hidden;
  res.btnInitialPressed = btn ? btn.getAttribute('aria-pressed') : null;
  // Advance to step 2 to start the 1200ms draw animation
  st.querySelector('[data-stmove="1"]').click();
  setTimeout(() => {
    // Mid-draw: .st-draw must still be active and stroke-dasharray overridden by --st-len
    res.midHasDraw = drawEl.classList.contains('st-draw');
    res.midChildHasDraw = childEl.classList.contains('st-draw');
    res.midDash = getComputedStyle(drawEl).strokeDasharray;
    res.midChildDash = getComputedStyle(childEl).strokeDasharray;
    // Click「暂停动画」mid-draw
    btn.click();
    res.btnPausedPressed = btn.getAttribute('aria-pressed');
    res.htmlPausedClass = document.documentElement.classList.contains('vl-motion-paused');
    res.afterPauseHasDraw = drawEl.classList.contains('st-draw');
    res.afterPauseDash = getComputedStyle(drawEl).strokeDasharray;
    res.afterPauseChildHasDraw = childEl.classList.contains('st-draw');
    res.afterPauseChildDash = getComputedStyle(childEl).strokeDasharray;
    // Click「恢复动画」and verify dashed style remains intact
    btn.click();
    res.btnResumedPressed = btn.getAttribute('aria-pressed');
    res.afterResumeHasDraw = drawEl.classList.contains('st-draw');
    res.afterResumeDash = getComputedStyle(drawEl).strokeDasharray;
    // Return to step 1: step-2 draw paths should re-arm .st-draw
    st.querySelector('[data-stgo="0"]').click();
    res.backOffHasDraw = drawEl.classList.contains('st-draw');
    res.backChildOffHasDraw = childEl.classList.contains('st-draw');
    res.errors = window.__VL_ERRORS;
    const pre = document.createElement('pre');
    pre.id = 'pause-draw-result';
    pre.textContent = JSON.stringify(res);
    document.body.appendChild(pre);
  }, 150);
}, 1000);
</script>`;
    const file = path.join(tmpRoot, 'index.html');
    fs.writeFileSync(file, baseHtml.replace('<div class="app"', probe + '\n<div class="app"').replace(/<\/html>\s*$/, runner + '\n</html>\n'));
    const dom = execFileSync(CHROME, ['--headless=new', '--no-sandbox', '--disable-gpu', '--window-size=1280,900', '--virtual-time-budget=6000', '--dump-dom', pathToFileURL(file).href], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
    const m = dom.match(/<pre id="pause-draw-result">([\s\S]*?)<\/pre>/);
    assert.ok(m, 'pause-draw-result element should be rendered');
    const res = JSON.parse(m[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&'));
    assert.deepEqual(res.errors, []);
    assert.equal(res.btnVisible, true, 'motion toggle button should be visible on animated page');
    assert.equal(res.btnInitialPressed, 'false');
    // Mid-draw state before pausing
    assert.equal(res.midHasDraw, true, 'draw path should still have .st-draw mid-animation');
    assert.equal(res.midChildHasDraw, true, 'grouped draw child should still have .st-draw mid-animation');
    assert.notEqual(res.midDash, '6px, 4px', 'draw path should still be drawing mid-animation');
    assert.notEqual(res.midChildDash, '6px, 4px', 'grouped draw child should still be drawing mid-animation');
    // Immediately after clicking「暂停动画」mid-draw
    assert.equal(res.btnPausedPressed, 'true');
    assert.equal(res.htmlPausedClass, true);
    assert.equal(res.afterPauseHasDraw, false, 'pausing motion mid-draw should clear .st-draw');
    assert.equal(res.afterPauseDash, '6px, 4px', 'pausing motion mid-draw should restore dashed stroke-dasharray');
    assert.equal(res.afterPauseChildHasDraw, false, 'pausing motion mid-draw should clear .st-draw on grouped child');
    assert.equal(res.afterPauseChildDash, '6px, 4px', 'pausing motion mid-draw should restore dashed stroke-dasharray on grouped child');
    // After resuming motion
    assert.equal(res.btnResumedPressed, 'false');
    assert.equal(res.afterResumeHasDraw, false);
    assert.equal(res.afterResumeDash, '6px, 4px');
    // Returning to hidden step re-arms .st-draw
    assert.equal(res.backOffHasDraw, true);
    assert.equal(res.backChildOffHasDraw, true);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
