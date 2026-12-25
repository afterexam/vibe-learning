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
  // 2. Path draw-on via getTotalLength + stroke-dashoffset (extracted to shared vendor/vl-svg.js)
  assert.match(svgJs, /getTotalLength/);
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
  assert.match(svgJs, /const stDrawCleanup = new WeakMap\(\)/, 'stDrawCleanup must live in shared vendor/vl-svg.js');
  assert.doesNotMatch(html, /function\s+prepMotionIn\b/, 'template.html must not duplicate prepMotionIn');
  assert.doesNotMatch(html, /function\s+syncDrawGeom\b/, 'template.html must not duplicate syncDrawGeom');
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

test('headless Chrome verifies multi-SVG steps standby reset, step entrance, replay reset, and dynamic autoplay delay', { skip: !CHROME }, () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-multi-svg-steps-'));
  try {
    const topicDir = path.join(tmpRoot, 'multi-svg-steps');
    fs.mkdirSync(path.join(topicDir, 'data', 'qa'), { recursive: true });
    fs.writeFileSync(path.join(topicDir, 'topic.json'), JSON.stringify({
      slug: 'multi-svg-steps',
      title: '多图分步动效回归测试',
      scope: '验证非 .st.layer 每步独立 SVG 的隐藏帧待机复位、切步入场、单步重播与动态自动播放步长',
      learner: '测试学习者',
      starters: ['测试问题'],
    }));
    const qa = {
      id: 'qa-multi-svg',
      at: '2026-12-24T00:00:00Z',
      q: '多图分步动效回归测试',
      blocks: [{
        t: 'view',
        kind: 'steps',
        title: '多图分步编排',
        alt: '三步独立 SVG 动效',
        steps: [
          {
            md: '第一步：初始帧',
            svg: '<svg viewBox="0 0 420 140">' +
              '<path data-role="f1-draw" data-anim="draw" data-dur="220ms" stroke-dasharray="6 4" d="M20 40 L220 40" style="fill:none;stroke:var(--accent);stroke-width:3"/>' +
              '<circle data-role="f1-pulse" data-anim="pulse" cx="300" cy="40" r="14" style="fill:var(--ok)"/>' +
              '</svg>',
          },
          {
            md: '第二步：含长时延绘制与变换',
            svg: '<svg viewBox="0 0 420 180">' +
              '<path data-role="f2-draw" data-anim="draw" data-delay="800ms" data-dur="1200ms" stroke-dasharray="6 4" d="M20 40 L220 40" style="fill:none;stroke:var(--accent);stroke-width:3"/>' +
              '<g data-role="f2-slide" data-anim="slide" data-from="left" data-dur="220ms"><rect x="20" y="70" width="90" height="36" rx="6" style="fill:var(--accent-soft)"/></g>' +
              '<g data-role="f2-scale" data-anim="scale" data-from="0.7" data-dur="220ms"><rect x="140" y="70" width="90" height="36" rx="6" style="fill:var(--sheet)"/></g>' +
              '<g data-role="f2-rotate" data-anim="rotate" data-from="-18" data-dur="220ms"><rect x="260" y="70" width="90" height="36" rx="6" style="fill:var(--marker)"/></g>' +
              '<circle data-role="f2-pulse" data-anim="pulse" cx="380" cy="88" r="12" style="fill:var(--ok)"/>' +
              '</svg>',
          },
          {
            md: '第三步：收尾帧',
            svg: '<svg viewBox="0 0 420 120">' +
              '<path data-role="f3-draw" data-anim="draw" data-dur="200ms" d="M20 60 L200 60" style="fill:none;stroke:var(--accent);stroke-width:3"/>' +
              '</svg>',
          },
        ],
      }],
    };
    const baseHtml = renderTopic(topicDir).replaceAll('"/_vendor/', '"' + pathToFileURL(path.join(HERE, 'vendor')).href + '/');
    const dataJson = JSON.stringify({ qa: [qa] }).replace(/</g, '\\u003c');
    const probe = `<script>try{localStorage.removeItem('vl-motion-paused');}catch{} window.__VL_DATA = ${dataJson}; window.__VL_ERRORS = []; window.addEventListener('error', (e) => window.__VL_ERRORS.push(String(e.message || e)));</script>`;
    const runner = `<script>
setTimeout(() => {
  const res = {};
  const st = document.querySelector('.st:not(.layer)');
  const frames = [...st.querySelectorAll('.st-frame')];
  const q = (role) => st.querySelector('[data-role="' + role + '"]');
  const f1Draw = q('f1-draw');
  const f1Pulse = q('f1-pulse');
  const f2Draw = q('f2-draw');
  const f2Slide = q('f2-slide');
  const f2Scale = q('f2-scale');
  const f2Rotate = q('f2-rotate');
  const f2Pulse = q('f2-pulse');

  // 1. Initial render: frame 1 quiet final state, hidden frame 2 standby reset
  res.isNonLayer = !!st && !st.classList.contains('layer');
  res.f1HasDraw = f1Draw.classList.contains('st-draw');
  res.f1Dash = getComputedStyle(f1Draw).strokeDasharray;
  res.f1PulseOn = f1Pulse.classList.contains('st-pulse-on');
  res.f2InitLen = parseFloat(f2Draw.style.getPropertyValue('--st-len'));
  res.f2InitHasDraw = f2Draw.classList.contains('st-draw');
  res.f2InitDashoffset = parseFloat(getComputedStyle(f2Draw).strokeDashoffset);
  res.f2InitPulseOn = f2Pulse.classList.contains('st-pulse-on');
  res.f2InitSlideTranslate = getComputedStyle(f2Slide).translate;
  res.f2InitScale = getComputedStyle(f2Scale).scale;
  res.f2InitRotate = getComputedStyle(f2Rotate).rotate;

  // 2. Step to frame 2: activates frame 2 entrance & pulse, disables frame 1 pulse and re-arms frame 1 draw
  st.querySelector('[data-stmove="1"]').click();
  res.afterStepF1PulseOn = f1Pulse.classList.contains('st-pulse-on');
  res.afterStepF1HasDraw = f1Draw.classList.contains('st-draw');
  res.afterStepF2PulseOn = f2Pulse.classList.contains('st-pulse-on');
  res.afterStepF2ResetHasDraw = f2Draw.classList.contains('st-draw');
  res.afterStepF2ResetDashoffset = parseFloat(getComputedStyle(f2Draw).strokeDashoffset);

  // 3. Container-level .st-frame.st-replay-reset CSS verification
  frames[1].classList.add('st-replay-reset');
  res.frameResetDashoffset = parseFloat(getComputedStyle(f2Draw).strokeDashoffset);
  res.frameResetTranslate = getComputedStyle(f2Slide).translate;
  res.frameResetScale = getComputedStyle(f2Scale).scale;
  res.frameResetRotate = getComputedStyle(f2Rotate).rotate;
  frames[1].classList.remove('st-replay-reset');

  // 4. Click replay on frame 2: instant reset values must match initial transform/dashoffset
  setTimeout(() => {
    st.querySelector('[data-streplay]').click();
    res.replayResetHasDraw = f2Draw.classList.contains('st-draw');
    res.replayResetDashoffset = parseFloat(getComputedStyle(f2Draw).strokeDashoffset);
    res.replayResetTranslate = getComputedStyle(f2Slide).translate;
    res.replayResetScale = getComputedStyle(f2Scale).scale;
    res.replayResetRotate = getComputedStyle(f2Rotate).rotate;

    // Next frame after replay: .st-replay-reset cleared and targets transition toward final state
    setTimeout(() => {
      res.replayActiveResetCleared = !f2Slide.classList.contains('st-replay-reset') && !f2Draw.classList.contains('st-replay-reset');

      // 5. Autoplay delay on frame 2 (data-delay="800ms" + data-dur="1200ms" => >= 2900ms)
      const origSetTimeout = window.setTimeout;
      const delays = [];
      window.setTimeout = function(fn, delay) {
        delays.push(Number(delay));
        return origSetTimeout.apply(this, arguments);
      };
      st.querySelector('[data-stplay]').click();
      window.setTimeout = origSetTimeout;
      res.playDelays = delays;
      st.querySelector('[data-stplay]').click();

      // 6. Pause motion mid-draw on frame 2 clears .st-draw and restores dashed stroke-dasharray
      const btnMotion = document.getElementById('btn-motion');
      btnMotion.click();
      res.pauseClearedDraw = !f2Draw.classList.contains('st-draw');
      res.pauseRestoredDash = getComputedStyle(f2Draw).strokeDasharray;
      res.pauseStoppedPulse = !f2Pulse.classList.contains('st-pulse-on');
      btnMotion.click();
      res.resumeRestoredPulse = f2Pulse.classList.contains('st-pulse-on');
      res.resumeHiddenF1Pulse = f1Pulse.classList.contains('st-pulse-on');
      res.errors = window.__VL_ERRORS;

      const pre = document.createElement('pre');
      pre.id = 'multi-svg-result';
      pre.textContent = JSON.stringify(res);
      document.body.appendChild(pre);
    }, 120);
  }, 150);
}, 900);
</script>`;
    const file = path.join(tmpRoot, 'index.html');
    fs.writeFileSync(file, baseHtml.replace('<div class="app"', probe + '\n<div class="app"').replace(/<\/html>\s*$/, runner + '\n</html>\n'));
    const dom = execFileSync(CHROME, ['--headless=new', '--no-sandbox', '--disable-gpu', '--window-size=1280,900', '--virtual-time-budget=6000', '--dump-dom', pathToFileURL(file).href], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
    const m = dom.match(/<pre id="multi-svg-result">([\s\S]*?)<\/pre>/);
    assert.ok(m, 'multi-svg-result element should be rendered');
    const res = JSON.parse(m[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&'));
    assert.deepEqual(res.errors, []);
    assert.equal(res.isNonLayer, true);
    // Initial render
    assert.equal(res.f1HasDraw, false, 'active frame 1 quiet render should clear .st-draw');
    assert.equal(res.f1Dash, '6px, 4px', 'active frame 1 should restore dashed stroke-dasharray');
    assert.equal(res.f1PulseOn, true, 'active frame 1 pulse should be enabled');
    assert.ok(res.f2InitLen >= 200, `expected --st-len >= 200, got ${res.f2InitLen}`);
    assert.equal(res.f2InitHasDraw, true, 'hidden frame 2 must keep .st-draw armed');
    assert.equal(res.f2InitDashoffset, res.f2InitLen, 'hidden frame 2 draw path must stay at stroke-dashoffset === --st-len');
    assert.equal(res.f2InitPulseOn, false, 'hidden frame 2 pulse must not be active');
    assert.equal(res.f2InitSlideTranslate, '-24px');
    assert.equal(res.f2InitScale, '0.7');
    assert.equal(res.f2InitRotate, '-18deg');
    // After stepping to frame 2
    assert.equal(res.afterStepF1PulseOn, false, 'hidden frame 1 pulse must turn off');
    assert.equal(res.afterStepF1HasDraw, true, 'hidden frame 1 must re-arm .st-draw');
    assert.equal(res.afterStepF2PulseOn, true, 'active frame 2 pulse must activate');
    assert.equal(res.afterStepF2ResetHasDraw, true, 'frame 2 entrance should start with .st-draw armed');
    assert.equal(res.afterStepF2ResetDashoffset, res.f2InitLen);
    // Container-level .st-frame.st-replay-reset
    assert.equal(res.frameResetDashoffset, res.f2InitLen);
    assert.equal(res.frameResetTranslate, '-24px');
    assert.equal(res.frameResetScale, '0.7');
    assert.equal(res.frameResetRotate, '-18deg');
    // Replay button on frame 2
    assert.equal(res.replayResetHasDraw, true);
    assert.equal(res.replayResetDashoffset, res.f2InitLen);
    assert.equal(res.replayResetTranslate, '-24px');
    assert.equal(res.replayResetScale, '0.7');
    assert.equal(res.replayResetRotate, '-18deg');
    assert.equal(res.replayActiveResetCleared, true);
    // Dynamic autoplay delay (>= 2900ms for 800ms delay + 1200ms dur + 900ms reading buffer)
    assert.ok(res.playDelays.some((d) => d >= 2900), `expected autoplay delay >= 2900ms, got ${JSON.stringify(res.playDelays)}`);
    // Pause & resume motion
    assert.equal(res.pauseClearedDraw, true);
    assert.equal(res.pauseRestoredDash, '6px, 4px');
    assert.equal(res.pauseStoppedPulse, true);
    assert.equal(res.resumeRestoredPulse, true);
    assert.equal(res.resumeHiddenF1Pulse, false, 'resuming motion must not activate pulse on hidden frames');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('headless Chrome scopes nested pulse, focus, replay, and autoplay delay inside layered <g data-step="N">', { skip: !CHROME }, () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-layered-nested-motion-'));
  try {
    const topicDir = path.join(tmpRoot, 'layered-nested-motion');
    fs.mkdirSync(path.join(topicDir, 'data', 'qa'), { recursive: true });
    fs.writeFileSync(path.join(topicDir, 'topic.json'), JSON.stringify({
      slug: 'layered-nested-motion',
      title: '分层嵌套动效回归测试',
      scope: '验证分层 steps 中嵌套 pulse、focus、replay 与 stepPlayDelay 沿祖先链查询',
      learner: '测试学习者',
      starters: ['测试问题'],
    }));
    const qa = {
      id: 'qa-layered-nested',
      at: '2026-12-25T00:00:00Z',
      q: '分层嵌套动效回归测试',
      blocks: [{
        t: 'view',
        kind: 'steps',
        title: '分层嵌套动效',
        alt: '四步分层嵌套动效图',
        steps: [
          { md: '第一步：起点' },
          { md: '第二步：嵌套长时延绘制' },
          { md: '第三步：嵌套脉冲与聚焦' },
          { md: '第四步：收尾' },
        ],
        svg: '<svg viewBox="0 0 600 180">' +
          '<rect x="20" y="60" width="90" height="50" rx="8" style="fill:var(--accent-soft)"/>' +
          '<g id="grp-s2" data-step="2">' +
            '<path data-role="nested-draw-s2" data-anim="draw" data-delay="800ms" data-dur="1200ms" d="M120 85 L260 85" style="fill:none;stroke:var(--accent);stroke-width:3"/>' +
          '</g>' +
          '<g id="grp-s3" data-step="3">' +
            '<rect data-role="nested-focus-glow" data-focus="glow" x="280" y="55" width="120" height="60" rx="10" style="fill:var(--sheet);stroke:var(--accent);stroke-width:2"/>' +
            '<rect data-role="nested-focus-dim" data-focus="dim" x="280" y="125" width="120" height="36" rx="6" style="fill:var(--accent-soft)"/>' +
            '<circle data-role="nested-pulse" data-anim="pulse" cx="390" cy="65" r="8" style="fill:var(--ok)"/>' +
            '<path data-role="nested-draw-s3" data-anim="draw" data-delay="1800ms" data-dur="1400ms" d="M410 85 L520 85" style="fill:none;stroke:var(--marker);stroke-width:3"/>' +
          '</g>' +
          '<rect data-step="4" x="530" y="60" width="50" height="50" rx="8" style="fill:var(--marker)"/>' +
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
  const q = (role) => st.querySelector('[data-role="' + role + '"]');
  const pulse = q('nested-pulse');
  const fGlow = q('nested-focus-glow');
  const fDim = q('nested-focus-dim');
  const drawS3 = q('nested-draw-s3');

  // Step 1: nested pulse & focus inside hidden <g data-step="3"> must NOT activate
  res.s1PulseOn = pulse.classList.contains('st-pulse-on');
  res.s1GlowFocus = fGlow.classList.contains('st-focus');
  res.s1Dim = fDim.classList.contains('st-dim');

  // Step 2: still hidden for step-3 group; autoplay delay on step 2 must reflect nested 800ms + 1200ms (>= 2900ms) and NOT include hidden step-3 (1800+1400+900=4100ms)
  st.querySelector('[data-stmove="1"]').click();
  res.s2PulseOn = pulse.classList.contains('st-pulse-on');
  res.s2GlowFocus = fGlow.classList.contains('st-focus');
  const origSetTimeout = window.setTimeout;
  const delays = [];
  window.setTimeout = function(fn, delay) {
    delays.push(Number(delay));
    return origSetTimeout.apply(this, arguments);
  };
  st.querySelector('[data-stplay]').click();
  window.setTimeout = origSetTimeout;
  res.s2PlayDelays = delays;
  st.querySelector('[data-stplay]').click();

  // Step 3: nested pulse & focus glow activate; replay re-arms nested draw
  st.querySelector('[data-stmove="1"]').click();
  res.s3PulseOn = pulse.classList.contains('st-pulse-on');
  res.s3GlowFocus = fGlow.classList.contains('st-focus');
  res.s3Dim = fDim.classList.contains('st-dim');
  st.querySelector('[data-streplay]').click();
  res.s3ReplayDrawArmed = drawS3.classList.contains('st-draw');

  // Step 4: step-3 pulse turns off, focus="dim" dims
  st.querySelector('[data-stmove="1"]').click();
  res.s4PulseOn = pulse.classList.contains('st-pulse-on');
  res.s4GlowFocus = fGlow.classList.contains('st-focus');
  res.s4Dim = fDim.classList.contains('st-dim');
  res.errors = window.__VL_ERRORS;

  const pre = document.createElement('pre');
  pre.id = 'layered-nested-result';
  pre.textContent = JSON.stringify(res);
  document.body.appendChild(pre);
}, 1200);
</script>`;
    const file = path.join(tmpRoot, 'index.html');
    fs.writeFileSync(file, baseHtml.replace('<div class="app"', probe + '\n<div class="app"').replace(/<\/html>\s*$/, runner + '\n</html>\n'));
    const dom = execFileSync(CHROME, ['--headless=new', '--no-sandbox', '--disable-gpu', '--window-size=1280,900', '--virtual-time-budget=6000', '--dump-dom', pathToFileURL(file).href], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
    const m = dom.match(/<pre id="layered-nested-result">([\s\S]*?)<\/pre>/);
    assert.ok(m, 'layered-nested-result element should be rendered');
    const res = JSON.parse(m[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&'));
    assert.deepEqual(res.errors, []);
    // Step 1: hidden <g data-step="3"> children must not activate prematurely
    assert.equal(res.s1PulseOn, false, 'nested pulse inside <g data-step="3"> must not activate on step 1');
    assert.equal(res.s1GlowFocus, false, 'nested focus inside <g data-step="3"> must not activate on step 1');
    assert.equal(res.s1Dim, false, 'nested focus="dim" inside <g data-step="3"> must not dim on step 1');
    // Step 2: still inactive for step-3 children, and autoplay delay >= 2900ms (800 + 1200 + 900)
    assert.equal(res.s2PulseOn, false, 'nested pulse inside <g data-step="3"> must not activate on step 2');
    assert.equal(res.s2GlowFocus, false, 'nested focus inside <g data-step="3"> must not activate on step 2');
    assert.ok(res.s2PlayDelays.some((d) => d >= 2900 && d < 4000), `expected step-2 autoplay delay >= 2900ms and < 4000ms, got ${JSON.stringify(res.s2PlayDelays)}`);
    // Step 3: active & replayable
    assert.equal(res.s3PulseOn, true, 'nested pulse inside <g data-step="3"> should activate on step 3');
    assert.equal(res.s3GlowFocus, true, 'nested focus="glow" inside <g data-step="3"> should activate on step 3');
    assert.equal(res.s3Dim, false);
    assert.equal(res.s3ReplayDrawArmed, true, 'replaying step 3 should re-arm nested draw path');
    // Step 4: step-3 pulse off, focus="dim" on
    assert.equal(res.s4PulseOn, false, 'nested pulse inside <g data-step="3"> should stop on step 4');
    assert.equal(res.s4GlowFocus, false, 'nested focus="glow" inside <g data-step="3"> should clear on step 4');
    assert.equal(res.s4Dim, true, 'nested focus="dim" inside <g data-step="3"> should dim on step 4');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
