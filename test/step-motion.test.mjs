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
  // 1. Smooth exit fades & crossfades (no transition: none on .st-off)
  assert.doesNotMatch(html, /\.st-pic\s+\.st-off\s*\{[^}]*transition:\s*none/);
  assert.match(html, /\.st-frame:not\(\.on\)\s*\{[^}]*opacity:\s*0/);
  // 2. Path draw-on via getTotalLength + stroke-dashoffset
  assert.match(html, /getTotalLength/);
  assert.match(html, /stroke-dashoffset/);
  // 3. Transform choreography (slide, scale, rotate, pulse)
  assert.match(html, /data-anim="slide"/);
  assert.match(html, /data-anim="scale"/);
  assert.match(html, /data-anim="rotate"/);
  assert.match(html, /@keyframes\s+st-pulse/);
  // 4. Focus highlight & dimming
  assert.match(html, /\[data-focus\]/);
  assert.match(html, /\.st-pic\s+\.st-dim/);
  assert.match(html, /\.st-pic\s+\.st-focus/);
  // 5. Staggered timing
  assert.match(html, /--st-delay/);
  assert.match(html, /--st-dur/);
  // 6. Playback controls & reduced motion
  assert.match(html, /data-stplay/);
  assert.match(html, /data-streplay/);
  assert.match(html, /prefers-reduced-motion:\s*reduce/);
  // Security guardrail: DOMPurify uses unified SVG_POLICY.forbidTags (including all 5 original forbidden tags + use/set/discard/mpath/iframe)
  assert.match(html, /FORBID_TAGS:\s*SVG_POLICY\.forbidTags/);
  assert.match(html, /forbidTags:\s*\['style',\s*'image',\s*'foreignObject',\s*'a',\s*'script'/);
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

test('headless Chrome verifies nested <g data-step> motion, autoplay delay, replay reset, and controlled SMIL lifecycle', { skip: !CHROME }, () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-nested-motion-test-'));
  try {
    const topicDir = path.join(tmpRoot, 'nested-motion-test');
    fs.mkdirSync(path.join(topicDir, 'data', 'qa'), { recursive: true });
    fs.writeFileSync(path.join(topicDir, 'topic.json'), JSON.stringify({
      slug: 'nested-motion-test',
      title: '嵌套动效与 SMIL 同步测试',
      scope: '验证嵌套分组动效、自动播放时长、单步重播与受控 SMIL 生命周期',
      learner: '测试学习者',
      starters: ['测试问题'],
    }));
    const qa = {
      id: 'qa-nested-motion',
      at: '2026-12-22T00:00:00Z',
      q: '嵌套分步动效与 SMIL 测试',
      blocks: [{
        t: 'view',
        kind: 'steps',
        title: '嵌套动效与受控 SMIL',
        alt: '包含嵌套五类动效与受控 SMIL 的三步图解',
        steps: [{ md: '第一步：准备舞台' }, { md: '第二步：嵌套组合入场与 SMIL' }, { md: '第三步：收尾' }],
        svg: '<svg viewBox="0 0 600 180">' +
          '<rect x="20" y="50" width="90" height="60" rx="10" style="fill:var(--accent-soft);stroke:var(--accent);stroke-width:2"/>' +
          '<text x="65" y="85" text-anchor="middle" font-size="14" style="fill:var(--ink)">起点</text>' +
          '<g data-step="2">' +
            '<path id="n-draw" data-anim="draw" data-dur="400ms" d="M110 80 L210 80" style="fill:none;stroke:var(--accent);stroke-width:3"/>' +
            '<g id="n-slide" data-anim="slide" data-from="left" data-delay="800ms" data-dur="400ms"><rect x="210" y="50" width="90" height="60" rx="10" style="fill:var(--sheet);stroke:var(--accent);stroke-width:2"/></g>' +
            '<g id="n-scale" data-anim="scale" data-from="0.7" data-delay="100ms" data-dur="300ms"><circle cx="345" cy="80" r="24" style="fill:var(--marker)"/></g>' +
            '<g id="n-rotate" data-anim="rotate" data-from="-18" data-delay="150ms" data-dur="300ms"><rect x="390" y="58" width="44" height="44" rx="6" style="fill:var(--accent-soft);stroke:var(--ink)"/></g>' +
            '<circle id="n-pulse" data-anim="pulse" cx="468" cy="80" r="9" style="fill:var(--ok)"/>' +
            '<circle cx="110" cy="80" r="6" style="fill:var(--accent)">' +
              '<animate attributeName="cx" from="110" to="210" dur="1s" begin="indefinite" fill="freeze"/>' +
            '</circle>' +
            '<g transform="translate(530,80)">' +
              '<rect x="-14" y="-14" width="28" height="28" rx="4" style="fill:var(--accent-soft);stroke:var(--accent);stroke-width:2">' +
                '<animateTransform attributeName="transform" type="rotate" from="0 0 0" to="90 0 0" dur="0.8s" begin="0s" repeatCount="1" fill="freeze"/>' +
              '</rect>' +
            '</g>' +
            '<circle cx="300" cy="140" r="5" style="fill:var(--accent)">' +
              '<animate attributeName="opacity" from="0.2" to="1" dur="0.6s" begin="0.2s" repeatCount="1" fill="freeze"/>' +
            '</circle>' +
            '<text x="20" y="160" font-size="14" style="fill:var(--ink-2)">第二步：五个嵌套动效与受控 SMIL</text>' +
          '</g>' +
          '<g data-step="3"><rect x="500" y="130" width="70" height="30" rx="6" style="fill:var(--accent-soft)"/></g>' +
          '</svg>',
      }],
    };
    const baseHtml = renderTopic(topicDir).replaceAll('"/_vendor/', '"' + pathToFileURL(path.join(HERE, 'vendor')).href + '/');
    const dataJson = JSON.stringify({ qa: [qa] }).replace(/</g, '\\u003c');
    const probe = `<script>
window.__VL_DATA = ${dataJson};
window.__VL_ERRORS = [];
window.__SMIL_CALLS = [];
window.addEventListener('error', (e) => window.__VL_ERRORS.push(String(e.message || e)));
(function () {
  const protos = [window.SVGAnimateElement && window.SVGAnimateElement.prototype, window.SVGAnimateTransformElement && window.SVGAnimateTransformElement.prototype, window.SVGAnimationElement && window.SVGAnimationElement.prototype].filter(Boolean);
  const seen = new Set();
  for (const proto of protos) {
    if (seen.has(proto)) continue;
    seen.add(proto);
    for (const m of ['beginElement', 'beginElementAt', 'endElement']) {
      if (typeof proto[m] !== 'function') continue;
      const orig = proto[m];
      proto[m] = function (...args) {
        const key = this.tagName.toLowerCase() + ':' + (this.getAttribute('attributeName') || '');
        window.__SMIL_CALLS.push({ key, method: m, arg: args[0] ?? null });
        return orig.apply(this, args);
      };
    }
  }
})();
</script>`;
    const runner = `<script>
setTimeout(() => {
  const res = {};
  const st = document.querySelector('.st.layer');
  const svg = st.querySelector('svg');
  const bySuffix = (suffix) => svg.querySelector('[id$="' + suffix + '"]');
  const g2 = st.querySelector('g[data-step="2"]');
  const drawEl = bySuffix('n-draw');
  const slideEl = bySuffix('n-slide');
  const scaleEl = bySuffix('n-scale');
  const rotateEl = bySuffix('n-rotate');
  const pulseEl = bySuffix('n-pulse');
  const smilIndef = svg.querySelector('animate[attributeName="cx"]');
  const smilFinite = svg.querySelector('animateTransform[attributeName="transform"]');
  const smilOffset = svg.querySelector('animate[attributeName="opacity"]');

  const keyOf = (el) => el.tagName.toLowerCase() + ':' + (el.getAttribute('attributeName') || '');
  const countCalls = (el, method) => window.__SMIL_CALLS.filter((c) => c.key === keyOf(el) && c.method === method).length;
  const lastArg = (el, method) => {
    const list = window.__SMIL_CALLS.filter((c) => c.key === keyOf(el) && c.method === method);
    return list.length ? list[list.length - 1].arg : null;
  };

  // Step 1 (hidden) checks
  res.s1GroupOff = g2.classList.contains('st-off');
  res.s1SlideTransform = getComputedStyle(slideEl).transform;
  res.s1ScaleTransform = getComputedStyle(scaleEl).transform;
  res.s1RotateTransform = getComputedStyle(rotateEl).transform;
  res.s1PulseOn = pulseEl.classList.contains('st-pulse-on');
  res.s1FiniteBegin = smilFinite.getAttribute('begin');
  res.s1OffsetBegin = smilOffset.getAttribute('begin');
  res.s1IndefTriggers = countCalls(smilIndef, 'beginElement');
  res.s1FiniteTriggers = countCalls(smilFinite, 'beginElement');
  res.s1OffsetTriggers = countCalls(smilOffset, 'beginElementAt') + countCalls(smilOffset, 'beginElement');

  // Advance to Step 2
  st.querySelector('[data-stmove="1"]').click();
  res.s2GroupOff = g2.classList.contains('st-off');
  res.s2PulseOn = pulseEl.classList.contains('st-pulse-on');
  res.s2IndefTriggers = countCalls(smilIndef, 'beginElement');
  res.s2FiniteTriggers = countCalls(smilFinite, 'beginElement');
  res.s2OffsetBeginAt = countCalls(smilOffset, 'beginElementAt');
  res.s2OffsetArg = lastArg(smilOffset, 'beginElementAt');

  // Capture auto-play delay on Step 2
  const origSetTimeout = window.setTimeout;
  const playDelays = [];
  window.setTimeout = function (fn, delay, ...rest) {
    playDelays.push(delay);
    return origSetTimeout.call(this, fn, delay, ...rest);
  };
  const playBtn = st.querySelector('[data-stplay]');
  playBtn.click();
  playBtn.click();
  window.setTimeout = origSetTimeout;
  res.s2PlayDelay = playDelays[0] ?? null;

  // Wait for Step 2 transitions to start, verify they are running, then finish them to check final settled state
  setTimeout(() => {
    res.s2SlideHasAnim = slideEl.getAnimations().length > 0;
    res.s2ScaleHasAnim = scaleEl.getAnimations().length > 0;
    res.s2RotateHasAnim = rotateEl.getAnimations().length > 0;
    res.s2DrawHasAnim = drawEl.getAnimations().length > 0;
    [slideEl, scaleEl, rotateEl, drawEl].forEach((el) => {
      el.getAnimations().forEach((a) => { try { a.finish(); } catch {} });
    });
    res.s2SettledSlide = getComputedStyle(slideEl).transform;
    res.s2SettledScale = getComputedStyle(scaleEl).transform;
    res.s2SettledRotate = getComputedStyle(rotateEl).transform;
    res.s2SettledDrawOffset = parseFloat(getComputedStyle(drawEl).strokeDashoffset);
    res.s2ViewBox = svg.getAttribute('viewBox');

    // Replay Step 2 (capture rAF callback to deterministically flush next frame under --dump-dom)
    const origRaf = window.requestAnimationFrame;
    const queuedRafs = [];
    window.requestAnimationFrame = (cb) => { queuedRafs.push(cb); return queuedRafs.length; };
    st.querySelector('[data-streplay]').click();
    window.requestAnimationFrame = origRaf;
    res.replayResetSlide = slideEl.classList.contains('st-replay-reset');
    res.replayResetScale = scaleEl.classList.contains('st-replay-reset');
    res.replayResetRotate = rotateEl.classList.contains('st-replay-reset');
    res.replayResetDraw = drawEl.classList.contains('st-replay-reset');
    res.replayResetPulse = pulseEl.classList.contains('st-replay-reset');
    res.replaySlideTransform = getComputedStyle(slideEl).transform;
    res.replayIndefTriggers = countCalls(smilIndef, 'beginElement');
    res.replayFiniteTriggers = countCalls(smilFinite, 'beginElement');
    res.replayOffsetBeginAt = countCalls(smilOffset, 'beginElementAt');

    // Flush next animation frame to verify replayStep clears st-replay-reset, then return to Step 1
    queuedRafs.forEach((cb) => cb(performance.now()));
    res.afterReplaySlideResetCleared = !slideEl.classList.contains('st-replay-reset');
    st.querySelector('[data-stmove="-1"]').click();
    res.backS1PulseOn = pulseEl.classList.contains('st-pulse-on');
    res.backS1SlideTransform = getComputedStyle(slideEl).transform;
    res.backS1IndefEnds = countCalls(smilIndef, 'endElement');
    res.errors = window.__VL_ERRORS;
    const pre = document.createElement('pre');
    pre.id = 'nested-motion-result';
    pre.textContent = JSON.stringify(res);
    document.body.appendChild(pre);
  }, 600);
}, 600);
</script>`;
    const file = path.join(tmpRoot, 'index.html');
    fs.writeFileSync(file, baseHtml.replace('<div class="app"', probe + '\n<div class="app"').replace(/<\/html>\s*$/, runner + '\n</html>\n'));
    const dom = execFileSync(CHROME, ['--headless=new', '--no-sandbox', '--disable-gpu', '--window-size=1280,900', '--virtual-time-budget=8000', '--dump-dom', pathToFileURL(file).href], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
    const m = dom.match(/<pre id="nested-motion-result">([\s\S]*?)<\/pre>/);
    assert.ok(m, 'nested-motion-result element should be rendered');
    const res = JSON.parse(m[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&'));

    // Step 1 hidden initial state assertions
    assert.equal(res.s1GroupOff, true);
    assert.notEqual(res.s1SlideTransform, 'none');
    assert.notEqual(res.s1ScaleTransform, 'none');
    assert.notEqual(res.s1RotateTransform, 'none');
    assert.equal(res.s1PulseOn, false);
    assert.equal(res.s1FiniteBegin, 'indefinite');
    assert.equal(res.s1OffsetBegin, 'indefinite');
    assert.equal(res.s1IndefTriggers, 0);
    assert.equal(res.s1FiniteTriggers, 0);
    assert.equal(res.s1OffsetTriggers, 0);

    // Step 2 entrance & SMIL assertions
    assert.equal(res.s2GroupOff, false);
    assert.equal(res.s2PulseOn, true);
    assert.equal(res.s2IndefTriggers, 1);
    assert.equal(res.s2FiniteTriggers, 1);
    assert.equal(res.s2OffsetBeginAt, 1);
    assert.ok(Math.abs(res.s2OffsetArg - 0.2) < 1e-6);

    // Auto-play delay covers 800ms delay + 400ms dur + 900ms buffer = 2100ms
    assert.ok(typeof res.s2PlayDelay === 'number' && res.s2PlayDelay >= 2100, `Expected autoplay delay >= 2100, got ${res.s2PlayDelay}`);

    // Settled final state on Step 2
    assert.equal(res.s2SlideHasAnim, true);
    assert.equal(res.s2ScaleHasAnim, true);
    assert.equal(res.s2RotateHasAnim, true);
    assert.equal(res.s2DrawHasAnim, true);
    const isIdentity = (t) => t === 'none' || t === 'matrix(1, 0, 0, 1, 0, 0)';
    assert.ok(isIdentity(res.s2SettledSlide), `Expected settled slide transform to be identity, got ${res.s2SettledSlide}`);
    assert.ok(isIdentity(res.s2SettledScale), `Expected settled scale transform to be identity, got ${res.s2SettledScale}`);
    assert.ok(isIdentity(res.s2SettledRotate), `Expected settled rotate transform to be identity, got ${res.s2SettledRotate}`);
    assert.equal(res.s2SettledDrawOffset, 0);
    assert.ok(res.s2ViewBox && res.s2ViewBox.split(/\s+/).length === 4);

    // Replay Step 2 assertions
    assert.equal(res.replayResetSlide, true);
    assert.equal(res.replayResetScale, true);
    assert.equal(res.replayResetRotate, true);
    assert.equal(res.replayResetDraw, true);
    assert.equal(res.replayResetPulse, true);
    assert.notEqual(res.replaySlideTransform, 'none');
    assert.equal(res.replayIndefTriggers, 2);
    assert.equal(res.replayFiniteTriggers, 2);
    assert.equal(res.replayOffsetBeginAt, 2);
    assert.equal(res.afterReplaySlideResetCleared, true);

    // Returning to Step 1 hides pulse and ends Step 2 SMIL
    assert.equal(res.backS1PulseOn, false);
    assert.notEqual(res.backS1SlideTransform, 'none');
    assert.ok(res.backS1IndefEnds >= 1);
    assert.deepEqual(res.errors, []);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('headless Chrome keeps nested pulse and step SMIL static under prefers-reduced-motion: reduce', { skip: !CHROME }, () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-reduced-motion-test-'));
  try {
    const topicDir = path.join(tmpRoot, 'reduced-motion-test');
    fs.mkdirSync(path.join(topicDir, 'data', 'qa'), { recursive: true });
    fs.writeFileSync(path.join(topicDir, 'topic.json'), JSON.stringify({
      slug: 'reduced-motion-test',
      title: '减弱动态效果测试',
      scope: '验证 prefers-reduced-motion: reduce 下脉冲与 SMIL 保持静止',
      learner: '测试学习者',
      starters: ['测试问题'],
    }));
    const qa = {
      id: 'qa-reduced-motion',
      at: '2026-12-22T00:00:00Z',
      q: '减弱动态效果测试',
      blocks: [{
        t: 'view',
        kind: 'steps',
        title: '减弱动态效果',
        alt: '两步图解',
        steps: [{ md: '第一步' }, { md: '第二步' }],
        svg: '<svg viewBox="0 0 600 140">' +
          '<rect x="20" y="40" width="100" height="60" rx="8" style="fill:var(--accent-soft)"/>' +
          '<g data-step="2">' +
            '<circle id="rm-pulse" data-anim="pulse" cx="240" cy="70" r="10" style="fill:var(--ok)"/>' +
            '<circle cx="140" cy="70" r="6" style="fill:var(--accent)">' +
              '<animate id="rm-smil" attributeName="cx" from="140" to="240" dur="1s" begin="indefinite" fill="freeze"/>' +
            '</circle>' +
          '</g>' +
          '</svg>',
      }],
    };
    const baseHtml = renderTopic(topicDir).replaceAll('"/_vendor/', '"' + pathToFileURL(path.join(HERE, 'vendor')).href + '/');
    const dataJson = JSON.stringify({ qa: [qa] }).replace(/</g, '\\u003c');
    const probe = `<script>
window.__VL_DATA = ${dataJson};
window.__VL_ERRORS = [];
window.__SMIL_TRIGGERS = 0;
window.addEventListener('error', (e) => window.__VL_ERRORS.push(String(e.message || e)));
const _origMM = window.matchMedia ? window.matchMedia.bind(window) : null;
window.matchMedia = (q) => {
  if (/prefers-reduced-motion\\s*:\\s*reduce/i.test(String(q))) {
    return { matches: true, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} };
  }
  return _origMM ? _origMM(q) : { matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} };
};
(function () {
  const protos = [window.SVGAnimateElement && window.SVGAnimateElement.prototype, window.SVGAnimateTransformElement && window.SVGAnimateTransformElement.prototype, window.SVGAnimationElement && window.SVGAnimationElement.prototype].filter(Boolean);
  const seen = new Set();
  for (const proto of protos) {
    if (seen.has(proto)) continue;
    seen.add(proto);
    for (const m of ['beginElement', 'beginElementAt']) {
      if (typeof proto[m] !== 'function') continue;
      const orig = proto[m];
      proto[m] = function (...args) {
        window.__SMIL_TRIGGERS++;
        return orig.apply(this, args);
      };
    }
  }
})();
</script>`;
    const runner = `<script>
setTimeout(() => {
  const st = document.querySelector('.st.layer');
  const svg = st.querySelector('svg');
  const pulse = svg.querySelector('[id$="rm-pulse"]');
  st.querySelector('[data-stmove="1"]').click();
  st.querySelector('[data-streplay]').click();
  const res = {
    pulseOn: pulse.classList.contains('st-pulse-on'),
    smilTriggers: window.__SMIL_TRIGGERS,
    svgPaused: typeof svg.animationsPaused === 'function' ? svg.animationsPaused() : null,
    errors: window.__VL_ERRORS,
  };
  const pre = document.createElement('pre');
  pre.id = 'reduced-motion-result';
  pre.textContent = JSON.stringify(res);
  document.body.appendChild(pre);
}, 1000);
</script>`;
    const file = path.join(tmpRoot, 'index.html');
    fs.writeFileSync(file, baseHtml.replace('<div class="app"', probe + '\n<div class="app"').replace(/<\/html>\s*$/, runner + '\n</html>\n'));
    const dom = execFileSync(CHROME, ['--headless=new', '--no-sandbox', '--disable-gpu', '--window-size=1280,900', '--virtual-time-budget=6000', '--dump-dom', pathToFileURL(file).href], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
    const m = dom.match(/<pre id="reduced-motion-result">([\s\S]*?)<\/pre>/);
    assert.ok(m, 'reduced-motion-result element should be rendered');
    const res = JSON.parse(m[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&'));
    assert.equal(res.pulseOn, false);
    assert.equal(res.smilTriggers, 0);
    assert.equal(res.svgPaused, true);
    assert.deepEqual(res.errors, []);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
