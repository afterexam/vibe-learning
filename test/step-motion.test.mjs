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

function runMotionFixture(qa, { probeExtra = '', runner, resultId, budget = 8000 }) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-nested-motion-test-'));
  try {
    const topicDir = path.join(tmpRoot, 'topic');
    fs.mkdirSync(path.join(topicDir, 'data', 'qa'), { recursive: true });
    fs.writeFileSync(path.join(topicDir, 'topic.json'), JSON.stringify({
      slug: 'topic',
      title: '动效测试',
      scope: '验证嵌套分组动效与受控 SMIL 生命周期',
      learner: '测试学习者',
      starters: ['测试问题'],
    }));
    const baseHtml = renderTopic(topicDir).replaceAll('"/_vendor/', '"' + pathToFileURL(path.join(HERE, 'vendor')).href + '/');
    const dataJson = JSON.stringify({ qa: [qa] }).replace(/</g, '\\u003c');
    const probe = `<script>
window.__VL_DATA = ${dataJson};
window.__VL_ERRORS = [];
window.__SMIL_CALLS = [];
window.addEventListener('error', (e) => window.__VL_ERRORS.push(String(e.message || e)));
(function () {
  const protos = [window.SVGAnimateElement, window.SVGAnimateTransformElement, window.SVGAnimationElement].map((c) => c && c.prototype).filter(Boolean);
  for (const proto of new Set(protos)) {
    for (const m of ['beginElement', 'beginElementAt', 'endElement']) {
      if (typeof proto[m] !== 'function') continue;
      const orig = proto[m];
      proto[m] = function (...args) {
        window.__SMIL_CALLS.push({ key: this.tagName.toLowerCase() + ':' + (this.getAttribute('attributeName') || ''), method: m, arg: args[0] ?? null });
        return orig.apply(this, args);
      };
    }
  }
})();
${probeExtra}
</script>`;
    const file = path.join(tmpRoot, 'index.html');
    fs.writeFileSync(file, baseHtml.replace('<div class="app"', probe + '\n<div class="app"').replace(/<\/html>\s*$/, runner + '\n</html>\n'));
    const dom = execFileSync(CHROME, ['--headless=new', '--no-sandbox', '--disable-gpu', '--window-size=1280,900', `--virtual-time-budget=${budget}`, '--dump-dom', pathToFileURL(file).href], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
    const m = dom.match(new RegExp(`<pre id="${resultId}">([\\s\\S]*?)</pre>`));
    assert.ok(m, `${resultId} element should be rendered`);
    return JSON.parse(m[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&'));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

test('headless Chrome verifies nested <g data-step> motion, replay reset, and controlled SMIL lifecycle', { skip: !CHROME }, () => {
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
        '<g data-step="2">' +
          '<path id="n-draw" data-anim="draw" data-dur="400ms" d="M110 80 L210 80" style="fill:none;stroke:var(--accent);stroke-width:3"/>' +
          '<g id="n-slide" data-anim="slide" data-from="left" data-delay="120ms" data-dur="400ms"><rect x="210" y="50" width="90" height="60" rx="10" style="fill:var(--sheet);stroke:var(--accent);stroke-width:2"/></g>' +
          '<g id="n-scale" data-anim="scale" data-from="0.7" data-delay="100ms" data-dur="300ms"><circle cx="345" cy="80" r="24" style="fill:var(--marker)"/></g>' +
          '<g id="n-rotate" data-anim="rotate" data-from="-18" data-delay="150ms" data-dur="300ms"><rect x="390" y="58" width="44" height="44" rx="6" style="fill:var(--accent-soft);stroke:var(--ink)"/></g>' +
          '<circle id="n-pulse" data-anim="pulse" cx="468" cy="80" r="9" style="fill:var(--ok)"/>' +
          '<circle cx="110" cy="80" r="6" style="fill:var(--accent)"><animate attributeName="cx" from="110" to="210" dur="1s" begin="indefinite" fill="freeze"/></circle>' +
          '<g transform="translate(530,80)"><rect x="-14" y="-14" width="28" height="28" rx="4" style="fill:var(--accent-soft);stroke:var(--accent);stroke-width:2"><animateTransform attributeName="transform" type="rotate" from="0 0 0" to="90 0 0" dur="0.8s" begin="0s" repeatCount="1" fill="freeze"/></rect></g>' +
          '<circle cx="300" cy="140" r="5" style="fill:var(--accent)"><animate attributeName="opacity" from="0.2" to="1" dur="0.6s" begin="0.2s" repeatCount="1" fill="freeze"/></circle>' +
        '</g>' +
        '<g data-step="3"><rect x="500" y="130" width="70" height="30" rx="6" style="fill:var(--accent-soft)"/></g>' +
        '</svg>',
    }],
  };
  const runner = `<script>
setTimeout(() => {
  const res = {};
  const st = document.querySelector('.st.layer');
  const svg = st.querySelector('svg');
  const bySuffix = (s) => svg.querySelector('[id$="' + s + '"]');
  const g2 = st.querySelector('g[data-step="2"]');
  const [drawEl, slideEl, scaleEl, rotateEl, pulseEl] = ['n-draw', 'n-slide', 'n-scale', 'n-rotate', 'n-pulse'].map(bySuffix);
  const smilIndef = svg.querySelector('animate[attributeName="cx"]');
  const smilFinite = svg.querySelector('animateTransform[attributeName="transform"]');
  const smilOffset = svg.querySelector('animate[attributeName="opacity"]');
  const calls = (el, m) => window.__SMIL_CALLS.filter((c) => c.key === el.tagName.toLowerCase() + ':' + (el.getAttribute('attributeName') || '') && c.method === m);

  res.s1GroupOff = g2.classList.contains('st-off');
  res.s1Transforms = [slideEl, scaleEl, rotateEl].map((el) => getComputedStyle(el).transform);
  res.s1PulseOn = pulseEl.classList.contains('st-pulse-on');
  res.s1Begins = [smilFinite.getAttribute('begin'), smilOffset.getAttribute('begin')];
  res.s1Triggers = [calls(smilIndef, 'beginElement').length, calls(smilFinite, 'beginElement').length, calls(smilOffset, 'beginElementAt').length + calls(smilOffset, 'beginElement').length];

  st.querySelector('[data-stmove="1"]').click();
  res.s2GroupOff = g2.classList.contains('st-off');
  res.s2PulseOn = pulseEl.classList.contains('st-pulse-on');
  res.s2Triggers = [calls(smilIndef, 'beginElement').length, calls(smilFinite, 'beginElement').length, calls(smilOffset, 'beginElementAt').length];
  res.s2OffsetArg = calls(smilOffset, 'beginElementAt').at(-1)?.arg ?? null;

  setTimeout(() => {
    const animEls = [slideEl, scaleEl, rotateEl, drawEl];
    res.s2HasAnims = animEls.map((el) => el.getAnimations().length > 0);
    animEls.forEach((el) => el.getAnimations().forEach((a) => { try { a.finish(); } catch {} }));
    res.s2Settled = [slideEl, scaleEl, rotateEl].map((el) => getComputedStyle(el).transform);
    res.s2SettledDrawOffset = parseFloat(getComputedStyle(drawEl).strokeDashoffset);

    const origRaf = window.requestAnimationFrame;
    const queuedRafs = [];
    window.requestAnimationFrame = (cb) => { queuedRafs.push(cb); return queuedRafs.length; };
    st.querySelector('[data-streplay]').click();
    window.requestAnimationFrame = origRaf;
    res.replayResets = [slideEl, scaleEl, rotateEl, drawEl, pulseEl].map((el) => el.classList.contains('st-replay-reset'));
    res.replaySlideTransform = getComputedStyle(slideEl).transform;
    res.replayTriggers = [calls(smilIndef, 'beginElement').length, calls(smilFinite, 'beginElement').length, calls(smilOffset, 'beginElementAt').length];

    queuedRafs.forEach((cb) => cb(performance.now()));
    res.afterReplayCleared = !slideEl.classList.contains('st-replay-reset');
    st.querySelector('[data-stmove="-1"]').click();
    res.backS1PulseOn = pulseEl.classList.contains('st-pulse-on');
    res.backS1SlideTransform = getComputedStyle(slideEl).transform;
    res.backS1Ends = calls(smilIndef, 'endElement').length;
    res.errors = window.__VL_ERRORS;
    const pre = document.createElement('pre');
    pre.id = 'nested-motion-result';
    pre.textContent = JSON.stringify(res);
    document.body.appendChild(pre);
  }, 600);
}, 600);
</script>`;
  const res = runMotionFixture(qa, { runner, resultId: 'nested-motion-result' });
  assert.equal(res.s1GroupOff, true);
  res.s1Transforms.forEach((t) => assert.notEqual(t, 'none'));
  assert.equal(res.s1PulseOn, false);
  assert.deepEqual(res.s1Begins, ['indefinite', 'indefinite']);
  assert.deepEqual(res.s1Triggers, [0, 0, 0]);

  assert.equal(res.s2GroupOff, false);
  assert.equal(res.s2PulseOn, true);
  assert.deepEqual(res.s2Triggers, [1, 1, 1]);
  assert.ok(Math.abs(res.s2OffsetArg - 0.2) < 1e-6);
  assert.deepEqual(res.s2HasAnims, [true, true, true, true]);
  const isIdentity = (t) => t === 'none' || t === 'matrix(1, 0, 0, 1, 0, 0)';
  res.s2Settled.forEach((t) => assert.ok(isIdentity(t), `Expected identity transform, got ${t}`));
  assert.equal(res.s2SettledDrawOffset, 0);

  assert.deepEqual(res.replayResets, [true, true, true, true, true]);
  assert.notEqual(res.replaySlideTransform, 'none');
  assert.deepEqual(res.replayTriggers, [2, 2, 2]);
  assert.equal(res.afterReplayCleared, true);

  assert.equal(res.backS1PulseOn, false);
  assert.notEqual(res.backS1SlideTransform, 'none');
  assert.ok(res.backS1Ends >= 1);
  assert.deepEqual(res.errors, []);
});

test('headless Chrome keeps nested pulse and step SMIL static under prefers-reduced-motion: reduce', { skip: !CHROME }, () => {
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
          '<circle cx="140" cy="70" r="6" style="fill:var(--accent)"><animate attributeName="cx" from="140" to="240" dur="1s" begin="indefinite" fill="freeze"/></circle>' +
        '</g>' +
        '</svg>',
    }],
  };
  const probeExtra = `const _origMM = window.matchMedia ? window.matchMedia.bind(window) : null;
window.matchMedia = (q) => /prefers-reduced-motion\\s*:\\s*reduce/i.test(String(q))
  ? { matches: true, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }
  : (_origMM ? _origMM(q) : { matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });`;
  const runner = `<script>
setTimeout(() => {
  const st = document.querySelector('.st.layer');
  const svg = st.querySelector('svg');
  const pulse = svg.querySelector('[id$="rm-pulse"]');
  st.querySelector('[data-stmove="1"]').click();
  st.querySelector('[data-streplay]').click();
  const res = {
    pulseOn: pulse.classList.contains('st-pulse-on'),
    smilTriggers: window.__SMIL_CALLS.filter((c) => c.method === 'beginElement' || c.method === 'beginElementAt').length,
    svgPaused: typeof svg.animationsPaused === 'function' ? svg.animationsPaused() : null,
    errors: window.__VL_ERRORS,
  };
  const pre = document.createElement('pre');
  pre.id = 'reduced-motion-result';
  pre.textContent = JSON.stringify(res);
  document.body.appendChild(pre);
}, 1000);
</script>`;
  const res = runMotionFixture(qa, { probeExtra, runner, resultId: 'reduced-motion-result', budget: 6000 });
  assert.equal(res.pulseOn, false);
  assert.equal(res.smilTriggers, 0);
  assert.equal(res.svgPaused, true);
  assert.deepEqual(res.errors, []);
});
