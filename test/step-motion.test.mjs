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

test('headless Chrome measures static resting state on interactive step change and restores original viewBox', { skip: !CHROME }, () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-step-measure-test-'));
  try {
    const topicDir = path.join(tmpRoot, 'step-measure-test');
    fs.mkdirSync(path.join(topicDir, 'data', 'qa'), { recursive: true });
    fs.writeFileSync(path.join(topicDir, 'topic.json'), JSON.stringify({
      slug: 'step-measure-test',
      title: '静止态测量测试',
      scope: '测试翻页静止态快照测量与原始 viewBox 恢复',
      learner: '测试学习者',
      starters: ['测试问题'],
    }));
    const qa = {
      id: 'qa-step-measure',
      at: '2026-12-22T00:00:00Z',
      q: '静止态测量测试',
      blocks: [{
        t: 'view',
        kind: 'steps',
        title: '静止态测量',
        alt: '三步滑入与恢复测试',
        steps: [{ md: '第一步' }, { md: '第二步' }, { md: '第三步' }],
        svg: '<svg viewBox="0 0 400 120">' +
          '<text x="20" y="24" font-size="14" style="fill:var(--ink)">顶部标题</text>' +
          '<text data-step="2" data-anim="slide" data-from="0,-78" data-delay="300ms" x="20" y="102" font-size="14" style="fill:var(--accent)">延迟滑入说明</text>' +
          '<rect data-step="2" data-anim="slide" data-from="right" x="340" y="40" width="50" height="40" rx="6" style="fill:var(--accent-soft)"/>' +
          '<rect data-step="3" x="380" y="40" width="40" height="40" rx="6" style="fill:var(--marker)"/>' +
          '</svg>',
      }, {
        t: 'view',
        kind: 'steps',
        title: '无 viewBox 图',
        alt: '无 viewBox 的分步 SVG',
        steps: [{ md: '第一步' }, { md: '第二步' }],
        svg: '<svg data-orig-view-box="">' +
          '<rect data-step="1" x="10" y="10" width="80" height="40" style="fill:var(--accent-soft)"/>' +
          '<rect data-step="2" x="110" y="10" width="80" height="40" style="fill:var(--marker)"/>' +
          '</svg>',
      }],
    };
    const baseHtml = renderTopic(topicDir).replaceAll('"/_vendor/', '"' + pathToFileURL(path.join(HERE, 'vendor')).href + '/');
    const dataJson = JSON.stringify({ qa: [qa] }).replace(/</g, '\\u003c');
    const probe = `<script>window.__VL_DATA = ${dataJson}; window.__VL_ERRORS = []; window.addEventListener('error', (e) => window.__VL_ERRORS.push(String(e.message || e)));</script>`;
    const runner = `<script>
setTimeout(() => {
  const res = {};
  const [st, stNoVb] = document.querySelectorAll('.st.layer');
  const svg = st.querySelector('svg');
  const noVbSvg = stNoVb.querySelector('svg');
  const slideText = st.querySelector('text[data-step="2"]');
  const slideRect = st.querySelector('rect[data-step="2"]');
  res.s1ViewBox = svg.getAttribute('viewBox');
  stNoVb.querySelector('[data-stmove="1"]').click();
  res.noVbHasAttrAfterStep = noVbSvg.hasAttribute('viewBox');
  res.noVbAttrAfterStep = noVbSvg.getAttribute('viewBox');
  // 交互点击下一步进入第二步（触发 data-from="0,-78" data-delay="300ms" 与 data-from="right"）
  st.querySelector('[data-stmove="1"]').click();
  res.s2SyncReplayReset = slideText.classList.contains('st-replay-reset');
  setTimeout(() => {
    res.s2ViewBox = svg.getAttribute('viewBox');
    res.s2TextTransform = slideText.getAttribute('transform') || '';
    res.s2ReplayCleared = !slideText.classList.contains('st-replay-reset') && !slideRect.classList.contains('st-replay-reset');
    // 进入第三步：真实超界元素应扩开 viewBox
    st.querySelector('[data-stmove="1"]').click();
    res.s3ViewBox = svg.getAttribute('viewBox');
    // 快速连点翻回第一步，校验原始 viewBox 恢复且无残留 .st-replay-reset
    st.querySelector('[data-stmove="-1"]').click();
    st.querySelector('[data-stgo="0"]').click();
    setTimeout(() => {
      res.backToS1ViewBox = svg.getAttribute('viewBox');
      res.backToS1TextTransform = slideText.getAttribute('transform') || '';
      res.leftoverReplayReset = st.querySelectorAll('.st-replay-reset').length;
      res.errors = window.__VL_ERRORS;
      const pre = document.createElement('pre');
      pre.id = 'measure-result';
      pre.textContent = JSON.stringify(res);
      document.body.appendChild(pre);
    }, 300);
  }, 1200);
}, 800);
</script>`;
    const file = path.join(tmpRoot, 'index.html');
    fs.writeFileSync(file, baseHtml.replace('<div class="app"', probe + '\n<div class="app"').replace(/<\/html>\s*$/, runner + '\n</html>\n'));
    const dom = execFileSync(CHROME, ['--headless=new', '--no-sandbox', '--disable-gpu', '--window-size=1280,900', '--virtual-time-budget=6000', '--dump-dom', pathToFileURL(file).href], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
    const m = dom.match(/<pre id="measure-result">([\s\S]*?)<\/pre>/);
    assert.ok(m, 'measure-result element should be rendered');
    const res = JSON.parse(m[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&'));
    assert.equal(res.s1ViewBox, '0 0 400 120');
    assert.equal(res.noVbHasAttrAfterStep, false);
    assert.equal(res.noVbAttrAfterStep, null);
    assert.equal(res.s2SyncReplayReset, true);
    assert.equal(res.s2ViewBox, '0 0 400 120');
    assert.equal(res.s2TextTransform, '');
    assert.equal(res.s2ReplayCleared, true);
    assert.notEqual(res.s3ViewBox, '0 0 400 120');
    assert.equal(res.backToS1ViewBox, '0 0 400 120');
    assert.equal(res.backToS1TextTransform, '');
    assert.equal(res.leftoverReplayReset, 0);
    assert.deepEqual(res.errors, []);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
