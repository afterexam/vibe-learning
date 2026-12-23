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
