import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, execFileSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';

import {
  SVG_POLICY,
  validateSvgMarkup,
  buildRepairPrompt,
  appendSvgStripTelemetry,
  summarizeTelemetry,
  telemetryFilePath,
} from '../visual-validator.mjs';
import { renderTopic, HERE } from '../render.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVE = path.join(REPO, 'serve.mjs');
const CHROME = process.env.CHROME || [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].find((p) => fs.existsSync(p));

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

function makeTempTopic(tmpRoot, slug, qas) {
  const dir = path.join(tmpRoot, slug);
  fs.mkdirSync(path.join(dir, 'data', 'qa'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'topic.json'), JSON.stringify({
    slug,
    title: 'SVG 策略与 SMIL 测试',
    scope: '验证前后端白名单一致、受控 SMIL 动效与剥离遥测',
    learner: '测试学习者',
    brief: '测试底稿',
    starters: ['测试问题'],
  }));
  for (const qa of qas) {
    fs.writeFileSync(path.join(dir, 'data', 'qa', `${qa.id}.json`), JSON.stringify(qa));
  }
  return dir;
}

const VALID_SMIL_SVG =
  '<svg viewBox="0 0 720 220">' +
  '<rect x="24" y="24" width="672" height="172" rx="12" style="fill:var(--paper);stroke:var(--rule)"/>' +
  '<text x="44" y="54" font-size="16" font-weight="bold" style="fill:var(--ink)">信号传播与齿轮转动</text>' +
  '<path data-anim="draw" data-dur="400ms" d="M80 120 L420 120" stroke-width="3" style="fill:none;stroke:var(--accent)"/>' +
  '<circle cx="80" cy="120" r="8" style="fill:var(--accent)">' +
  '<animate attributeName="cx" from="80" to="420" dur="1.8s" calcMode="linear" repeatCount="indefinite"/>' +
  '<animate attributeName="opacity" values="0.4;1;0.4" keyTimes="0;0.5;1" dur="1.8s" begin="0s" repeatCount="indefinite" fill="freeze"/>' +
  '</circle>' +
  '<g transform="translate(560,120)">' +
  '<rect x="-26" y="-26" width="52" height="52" rx="8" style="fill:var(--accent-soft);stroke:var(--accent);stroke-width:2">' +
  '<animateTransform attributeName="transform" type="rotate" from="0 0 0" to="360 0 0" dur="4s" repeatCount="indefinite"/>' +
  '</rect>' +
  '</g>' +
  '<circle data-anim="pulse" cx="420" cy="120" r="10" style="fill:var(--ok)"/>' +
  '<text x="250" y="160" text-anchor="middle" font-size="14" style="fill:var(--ink-2)">连续传播</text>' +
  '<text x="560" y="176" text-anchor="middle" font-size="14" style="fill:var(--ink-2)">同步旋转</text>' +
  '</svg>';

// ============================================================================
// 1. Server-side unified policy & SMIL validation tests
// ============================================================================

test('validateSvgMarkup accepts controlled SMIL (<animate>, <animateTransform>) and valid data-anim', () => {
  const r = validateSvgMarkup(VALID_SMIL_SVG);
  assert.equal(r.ok, true, `Expected valid SMIL SVG to pass, got: ${r.errors.join('; ')}`);
  assert.equal(r.gates.svg_forbidden_tags, true);
  assert.equal(r.metrics.smilCount, 3);
});

test('validateSvgMarkup rejects disallowed tags, invalid SMIL attributes, limits, and invalid data-anim', () => {
  const cases = [
    ['<use>', '<svg viewBox="0 0 200 100"><defs><rect id="r" width="20" height="20"/></defs><rect x="0" y="0" width="10" height="10"/><use href="#r" x="30" y="30"/></svg>'],
    ['<set>', '<svg viewBox="0 0 200 100"><rect x="10" y="10" width="40" height="40"><set attributeName="opacity" to="0.5" begin="0s"/></rect></svg>'],
    ['<discard>', '<svg viewBox="0 0 200 100"><rect x="10" y="10" width="40" height="40"/><discard begin="1s"/></svg>'],
    ['<mpath>', '<svg viewBox="0 0 200 100"><path id="p" d="M0 0 L100 0"/><circle r="5"><mpath href="#p"/></circle></svg>'],
    ['<iframe>', '<svg viewBox="0 0 200 100"><rect x="10" y="10" width="40" height="40"/><iframe src="https://example.com"/></svg>'],
    ['attributeName=href', '<svg viewBox="0 0 200 100"><rect x="10" y="10" width="40" height="40"><animate attributeName="href" from="#a" to="https://evil.example" dur="1s"/></rect></svg>'],
    ['attributeName=xlink:href', '<svg viewBox="0 0 200 100"><rect x="10" y="10" width="40" height="40"><animate attributeName="xlink:href" to="javascript:alert(1)" dur="1s"/></rect></svg>'],
    ['onbegin event', '<svg viewBox="0 0 200 100"><circle cx="20" cy="20" r="10"><animate attributeName="cx" from="20" to="80" dur="1s" onbegin="alert(1)"/></circle></svg>'],
    ['external url()', '<svg viewBox="0 0 200 100"><rect x="10" y="10" width="40" height="40" style="fill:url(https://evil.example/a.svg#g)"/></svg>'],
    ['external href', '<svg viewBox="0 0 200 100"><rect x="10" y="10" width="40" height="40" href="https://evil.example/x"/></svg>'],
    ['javascript URI', '<svg viewBox="0 0 200 100"><rect x="10" y="10" width="40" height="40"><animate attributeName="fill" to="javascript:alert(1)" dur="1s"/></rect></svg>'],
    ['invalid data-anim', '<svg viewBox="0 0 200 100"><rect data-anim="explode" x="10" y="10" width="40" height="40"/></svg>'],
    ['invalid data-motion', '<svg viewBox="0 0 200 100"><rect data-motion="blink-fast" x="10" y="10" width="40" height="40"/></svg>'],
    ['dur < 200ms', '<svg viewBox="0 0 200 100"><circle cx="20" cy="20" r="10"><animate attributeName="opacity" from="0" to="1" dur="0.05s"/></circle></svg>'],
    ['unsafe begin', '<svg viewBox="0 0 200 100"><circle cx="20" cy="20" r="10"><animate attributeName="opacity" from="0" to="1" dur="1s" begin="click"/></circle></svg>'],
    ['>20 SMIL nodes', '<svg viewBox="0 0 200 100"><circle cx="20" cy="20" r="10">' + '<animate attributeName="opacity" from="0" to="1" dur="1s"/>'.repeat(21) + '</circle></svg>'],
  ];

  for (const [label, svg] of cases) {
    const r = validateSvgMarkup(svg);
    assert.equal(r.ok, false, `Expected case [${label}] to be rejected`);
    assert.equal(r.gates.svg_forbidden_tags, false, `Expected svg_forbidden_tags=false for [${label}]`);
  }
});

test('buildRepairPrompt documents controlled SMIL rules and newly forbidden tags', () => {
  const prompt = buildRepairPrompt('BASE', '{}', { ok: false, errors: ['svg 包含禁用标签'], gates: { svg_forbidden_tags: false } }, 1);
  assert.match(prompt, /<animate>/);
  assert.match(prompt, /<animateTransform>/);
  assert.match(prompt, /<use>/);
  assert.match(prompt, /<set>/);
  assert.match(prompt, /<discard>/);
  assert.match(prompt, /<mpath>/);
});

// ============================================================================
// 2. Frontend-Backend Parity & Security Regression in Real Headless Chrome
// ============================================================================

test('headless Chrome RENDER.draw has 0% unexpected stripping for valid SMIL SVGs and blocks all malicious payloads', { skip: !CHROME }, () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-svg-parity-'));
  try {
    const qas = [
      {
        id: 'qa-valid-smil',
        at: '2026-12-22T00:00:00Z',
        q: '受控 SMIL 独立图测试',
        blocks: [
          { t: 'text', md: '展示受控 SMIL 连续动效与声明式入场动效。' },
          { t: 'view', kind: 'draw', title: '受控 SMIL 样例', alt: '信号点移动与方块旋转', svg: VALID_SMIL_SVG },
        ],
      },
      {
        id: 'qa-malicious',
        at: '2026-12-22T00:01:00Z',
        q: '恶意 SVG 回归测试',
        blocks: [
          { t: 'text', md: '恶意载荷应全部被剥离。' },
          {
            t: 'view',
            kind: 'draw',
            title: '恶意载荷样例',
            alt: '恶意载荷',
            svg:
              '<svg viewBox="0 0 400 160">' +
              '<rect x="10" y="10" width="80" height="40" onclick="window.__XSS=1" style="fill:url(https://evil.example/a.svg#g)"/>' +
              '<use href="#x"/>' +
              '<set attributeName="x" to="20"/>' +
              '<discard begin="1s"/>' +
              '<mpath href="#p"/>' +
              '<iframe src="https://evil.example"/>' +
              '<script>window.__XSS=2</script>' +
              '<circle cx="50" cy="80" r="10">' +
              '<animate attributeName="href" to="javascript:window.__XSS=3" dur="1s" onbegin="window.__XSS=4"/>' +
              '</circle>' +
              '</svg>',
          },
        ],
      },
    ];
    const topicDir = makeTempTopic(tmpRoot, 'parity-test', qas);
    const baseHtml = renderTopic(topicDir).replaceAll('"/_vendor/', '"' + pathToFileURL(path.join(HERE, 'vendor')).href + '/');
    const dataJson = JSON.stringify({ qa: qas }).replace(/</g, '\\u003c');
    const probe = `<script>
window.__VL_DATA = ${dataJson};
window.__VL_WARNS = [];
const _origWarn = console.warn.bind(console);
console.warn = (...args) => { window.__VL_WARNS.push(args.map(a => typeof a === 'object' ? JSON.stringify(a) : String(a)).join(' ')); _origWarn(...args); };
</script>`;
    const runner = `<script>
setTimeout(() => {
  const figs = [...document.querySelectorAll('.view-fig.v-draw')];
  const validSvg = figs[0].querySelector('svg');
  const malSvg = figs[1].querySelector('svg');
  const validAnimate = validSvg.querySelector('animate[attributeName="cx"]');
  const validTransform = validSvg.querySelector('animateTransform[attributeName="transform"]');
  const drawPath = validSvg.querySelector('path[data-anim="draw"]');
  const pulseDot = validSvg.querySelector('circle[data-anim="pulse"]');
  const res = {
    xss: !!window.__XSS,
    validAnimateKept: !!validAnimate && validAnimate.getAttribute('from') === '80' && validAnimate.getAttribute('to') === '420' && validAnimate.getAttribute('calcMode') === 'linear',
    validTransformKept: !!validTransform && validTransform.getAttribute('from') === '0 0 0' && validTransform.getAttribute('to') === '360 0 0' && validTransform.getAttribute('type') === 'rotate',
    validSmilCount: validSvg.querySelectorAll('animate, animateTransform').length,
    validAnimPaused: typeof validSvg.animationsPaused === 'function' ? validSvg.animationsPaused() : null,
    drawPathLen: parseFloat(drawPath.style.getPropertyValue('--st-len')),
    pulseActive: pulseDot.classList.contains('st-pulse-on'),
    malDangerousTags: malSvg.querySelectorAll('use, set, discard, mpath, iframe, script, animate, animateTransform').length,
    malOnclick: malSvg.querySelectorAll('[onclick],[onbegin]').length,
    malExternalStyle: (malSvg.querySelector('rect')?.getAttribute('style') || '').includes('evil.example'),
    warns: window.__VL_WARNS,
  };
  const pre = document.createElement('pre');
  pre.id = 'parity-result';
  pre.textContent = JSON.stringify(res);
  document.body.appendChild(pre);
}, 1200);
</script>`;
    const file = path.join(tmpRoot, 'index.html');
    fs.writeFileSync(file, baseHtml.replace('<div class="app"', probe + '\n<div class="app"').replace(/<\/html>\s*$/, runner + '\n</html>\n'));
    const dom = execFileSync(CHROME, ['--headless=new', '--no-sandbox', '--disable-gpu', '--window-size=1280,900', '--virtual-time-budget=5000', '--dump-dom', pathToFileURL(file).href], {
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const m = dom.match(/<pre id="parity-result">([\s\S]*?)<\/pre>/);
    assert.ok(m, 'parity-result should be rendered');
    const res = JSON.parse(m[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&'));

    assert.equal(res.xss, false, 'No XSS script should execute');
    assert.equal(res.validAnimateKept, true, 'Controlled <animate> with from/to/calcMode must be preserved');
    assert.equal(res.validTransformKept, true, 'Controlled <animateTransform> with from/to/type must be preserved');
    assert.equal(res.validSmilCount, 3, 'All 3 valid SMIL nodes should survive sanitization');
    assert.equal(res.validAnimPaused, false, 'SMIL animations should play when reduced motion is not active');
    assert.ok(res.drawPathLen >= 300, 'Standalone draw data-anim="draw" should compute stroke length');
    assert.equal(res.pulseActive, true, 'Standalone draw data-anim="pulse" should activate st-pulse-on');

    // Malicious SVG checks
    assert.equal(res.malDangerousTags, 0, 'All forbidden/malicious tags including invalid <animate attributeName="href"> must be stripped');
    assert.equal(res.malOnclick, 0, 'All inline event handlers must be stripped');
    assert.equal(res.malExternalStyle, false, 'External url(...) must be stripped');

    // Only the malicious SVG should have triggered a strip warning (0 warnings for valid SMIL SVG)
    const stripWarns = res.warns.filter((w) => w.includes('SVG 净化剥离'));
    assert.equal(stripWarns.length, 1, `Expected exactly 1 strip warning (malicious SVG only), got: ${JSON.stringify(stripWarns)}`);
    assert.ok(stripWarns[0].includes('use') && stripWarns[0].includes('set'), `Warning should list stripped tags: ${stripWarns[0]}`);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// ============================================================================
// 3. Reduced-Motion Accessibility Test in Real Headless Chrome
// ============================================================================

test('headless Chrome pauses SMIL animations and keeps static SVG readable when prefers-reduced-motion: reduce is active', { skip: !CHROME }, () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-smil-rm-'));
  try {
    const qas = [{
      id: 'qa-rm',
      at: '2026-12-22T00:00:00Z',
      q: '减弱动态效果测试',
      blocks: [
        { t: 'text', md: '开启减弱动态效果时 SMIL 动画应自动静止。' },
        { t: 'view', kind: 'draw', title: '无障碍静止测试', alt: '信号传播图', svg: VALID_SMIL_SVG },
      ],
    }];
    const topicDir = makeTempTopic(tmpRoot, 'rm-test', qas);
    const baseHtml = renderTopic(topicDir).replaceAll('"/_vendor/', '"' + pathToFileURL(path.join(HERE, 'vendor')).href + '/');
    const dataJson = JSON.stringify({ qa: qas }).replace(/</g, '\\u003c');
    const probe = `<script>window.__VL_DATA = ${dataJson};</script>`;
    const runner = `<script>
setTimeout(() => {
  const svg = document.querySelector('.view-fig.v-draw svg');
  const rect = svg.getBoundingClientRect();
  const res = {
    rmMatches: window.matchMedia('(prefers-reduced-motion: reduce)').matches,
    paused: typeof svg.animationsPaused === 'function' ? svg.animationsPaused() : null,
    datasetPaused: svg.dataset.smilPaused || '',
    visibleWidth: Math.round(rect.width),
    visibleHeight: Math.round(rect.height),
    textCount: svg.querySelectorAll('text').length,
    pulseActive: svg.querySelector('[data-anim="pulse"]').classList.contains('st-pulse-on'),
  };
  const pre = document.createElement('pre');
  pre.id = 'rm-result';
  pre.textContent = JSON.stringify(res);
  document.body.appendChild(pre);
}, 1000);
</script>`;
    const file = path.join(tmpRoot, 'index.html');
    fs.writeFileSync(file, baseHtml.replace('<div class="app"', probe + '\n<div class="app"').replace(/<\/html>\s*$/, runner + '\n</html>\n'));
    const dom = execFileSync(CHROME, ['--headless=new', '--no-sandbox', '--disable-gpu', '--force-prefers-reduced-motion', '--window-size=1280,900', '--virtual-time-budget=4000', '--dump-dom', pathToFileURL(file).href], {
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const m = dom.match(/<pre id="rm-result">([\s\S]*?)<\/pre>/);
    assert.ok(m, 'rm-result should be rendered');
    const res = JSON.parse(m[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&'));

    assert.equal(res.rmMatches, true);
    assert.equal(res.paused, true, 'SMIL animations must be paused under prefers-reduced-motion: reduce');
    assert.equal(res.datasetPaused, '1');
    assert.ok(res.visibleWidth > 200 && res.visibleHeight > 80, 'Static SVG must remain visible and readable');
    assert.equal(res.textCount, 3);
    assert.equal(res.pulseActive, false, 'Pulse animation should not run under reduced motion');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// ============================================================================
// 4. End-to-End Strip Telemetry Reporting via Live serve.mjs + Headless Chrome
// ============================================================================

test('client DOMPurify.removed reports to POST /api/telemetry and aggregates in GET /api/telemetry', { skip: !CHROME }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-strip-tel-'));
  const fakeHome = path.join(tmp, 'home');
  const vlHome = path.join(fakeHome, '.vibe-learning');
  fs.mkdirSync(vlHome, { recursive: true });

  const topicDir = makeTempTopic(vlHome, 'strip-demo', [{
    id: 'qa-strip-1',
    at: '2026-12-22T00:00:00Z',
    q: '剥离遥测样例',
    blocks: [
      { t: 'text', md: '包含会被 DOMPurify 剥离的标签。' },
      {
        t: 'view',
        kind: 'draw',
        title: '剥离告警样例',
        alt: '含禁用标签的图',
        svg: '<svg viewBox="0 0 400 140"><rect x="20" y="20" width="120" height="60"/><use href="#missing"/><set attributeName="x" to="40"/></svg>',
      },
    ],
  }]);

  const port = await getFreePort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [SERVE, 'run'], {
    cwd: REPO,
    env: {
      ...process.env,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      VIBE_LEARNING_HOME: vlHome,
      VIBE_LEARNING_PORT: String(port),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  t.after(async () => {
    child.kill('SIGTERM');
    await new Promise((resolve) => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 2000);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
    });
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(`${base}/__vl`); if (r.ok) break; } catch { /* wait */ }
    await new Promise((r) => setTimeout(r, 100));
  }

  // Open the live topic page in headless Chrome so RENDER.draw runs and POSTs strip telemetry
  execFileSync(CHROME, ['--headless=new', '--no-sandbox', '--disable-gpu', '--window-size=1280,900', '--virtual-time-budget=4000', '--dump-dom', `${base}/strip-demo/`], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'],
  });

  // Poll GET /strip-demo/api/telemetry for recorded strip event
  let tel = null;
  for (let i = 0; i < 20; i++) {
    const res = await fetch(`${base}/strip-demo/api/telemetry`);
    assert.equal(res.status, 200);
    tel = await res.json();
    if (tel.svgStrips && tel.svgStrips.total > 0) break;
    await new Promise((r) => setTimeout(r, 100));
  }

  assert.ok(tel && tel.svgStrips, 'GET telemetry must include svgStrips summary');
  assert.ok(tel.svgStrips.total >= 1, `Expected at least 1 strip event, got ${JSON.stringify(tel.svgStrips)}`);
  assert.ok(tel.svgStrips.byTag.use >= 1, `Expected byTag.use >= 1, got ${JSON.stringify(tel.svgStrips.byTag)}`);
  assert.ok(tel.svgStrips.byTag.set >= 1, `Expected byTag.set >= 1, got ${JSON.stringify(tel.svgStrips.byTag)}`);
  assert.equal(tel.total, 0, 'Strip telemetry must not pollute validation total count');
  assert.ok(fs.existsSync(telemetryFilePath(topicDir)), 'visual-quality.jsonl should exist');
});

// ============================================================================
// 5. Streaming Preview (live === true) vs Finalized (live === false) Regression
// ============================================================================

test('headless Chrome silences SVG strip warnings in live preview for draw & steps while keeping XSS sanitization and reporting finalized strips', { skip: !CHROME }, () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-live-svg-'));
  try {
    const topicDir = makeTempTopic(tmpRoot, 'live-svg-test', []);
    const baseHtml = renderTopic(topicDir).replaceAll('"/_vendor/', '"' + pathToFileURL(path.join(HERE, 'vendor')).href + '/');
    const validSvgJson = JSON.stringify(VALID_SMIL_SVG);
    const probe = `<script>
window.__VL_DATA = { qa: [] };
window.__VL_WARNS = [];
window.__VL_TEL_POSTS = [];
const _origWarn = console.warn.bind(console);
console.warn = (...args) => { window.__VL_WARNS.push(args.map(a => typeof a === 'object' ? JSON.stringify(a) : String(a)).join(' ')); _origWarn(...args); };
const _origFetch = window.fetch.bind(window);
window.fetch = (url, opts) => {
  if (String(url).includes('api/telemetry')) window.__VL_TEL_POSTS.push({ url: String(url), body: opts && opts.body });
  return _origFetch(url, opts);
};
</script>`;
    const runner = `<script>
setTimeout(() => {
  const host = document.createElement('div');
  host.id = 'live-test-host';
  document.body.appendChild(host);

  const renderPend = (qid, text) => {
    const html = window.__VL_TEST.pendingInner({ qid, text, scan: null });
    host.innerHTML = html;
    return host;
  };

  // 1) Truncated valid SMIL SVGs during live streaming (draw + all 3 steps paths)
  const unclosedJson = (obj) => JSON.stringify(obj).replace(/"\}$/, '');
  const liveChunks = [
    // draw: partial <sv prefix (not yet <svg)
    unclosedJson({ t: 'view', kind: 'draw', title: '流式前缀', svg: '<sv' }),
    // draw: truncated data-anim and <animate> without attributeName
    unclosedJson({ t: 'view', kind: 'draw', title: '流式SMIL', svg: '<svg viewBox="0 0 400 120"><path data-anim="dr"/><circle cx="20" cy="60" r="8"><animate' }),
    // steps (layer && !ss.length): svg started before steps array
    unclosedJson({ t: 'view', kind: 'steps', title: '流式单图无步', svg: '<svg viewBox="0 0 400 120"><circle cx="20" cy="60" r="8"><animate' }),
    // steps (layer && ss.length): steps present + truncated svg
    unclosedJson({ t: 'view', kind: 'steps', title: '流式单图分层', steps: [{ md: '第一步' }], svg: '<svg viewBox="0 0 400 120"><path data-anim="pu"/><circle cx="20" cy="60" r="8"><animate' }),
    // steps (!layer): multi-SVG steps with truncated step svg
    JSON.stringify({ t: 'view', kind: 'steps', title: '流式分步多图', steps: [{ md: '第一步', svg: '<svg viewBox="0 0 400 120"><circle cx="20" cy="60" r="8"><animate' }] }).replace(/"\}]\}$/, ''),
  ];
  for (let i = 0; i < liveChunks.length; i++) {
    renderPend('p-live-' + i, liveChunks[i]);
  }
  // Also exercise liveTailHTML path via setLive
  window.__VL_TEST.setLive({ id: 'live-1', text: liveChunks[1], reset: 0 });
  window.__VL_TEST.setLive({ id: 'live-2', text: liveChunks[4], reset: 0 });
  const warnsAfterTruncatedLive = window.__VL_WARNS.slice();

  // 2) Malicious payload during live === true must STILL be sanitized by DOMPurify, with 0 warnings
  const malLiveDraw = unclosedJson({
    t: 'view',
    kind: 'draw',
    title: '流式恶意图',
    svg: '<svg viewBox="0 0 300 100"><rect x="10" y="10" width="80" height="40" onclick="window.__LIVE_XSS=1"/><script>window.__LIVE_XSS=2<' + '/script><use href="#x"/><set attributeName="x" to="20"/>',
  });
  renderPend('p-mal-live-draw', malLiveDraw);
  const malLiveDrawSvg = host.querySelector('svg');
  const malLiveDrawDangerous = malLiveDrawSvg ? malLiveDrawSvg.querySelectorAll('script, use, set').length : -1;
  const malLiveDrawOnclick = malLiveDrawSvg ? malLiveDrawSvg.querySelectorAll('[onclick]').length : -1;

  const malLiveSteps = JSON.stringify({
    t: 'view',
    kind: 'steps',
    title: '流式恶意分步',
    steps: [{ md: '步1', svg: '<svg viewBox="0 0 300 100"><rect x="10" y="10" width="40" height="40" onclick="window.__LIVE_XSS=3"/><script>window.__LIVE_XSS=4<' + '/script><use href="#y"/>' }],
  }).replace(/"\}]\}$/, '');
  renderPend('p-mal-live-steps', malLiveSteps);
  const malLiveStepsSvg = host.querySelector('svg');
  const malLiveStepsDangerous = malLiveStepsSvg ? malLiveStepsSvg.querySelectorAll('script, use, set').length : -1;
  const malLiveStepsOnclick = malLiveStepsSvg ? malLiveStepsSvg.querySelectorAll('[onclick]').length : -1;
  const warnsAfterMalLive = window.__VL_WARNS.slice();

  // 3) Finalized valid SMIL SVG (live === false via completed JSON block -> blockHTML)
  const finalValidDraw = JSON.stringify({ t: 'view', kind: 'draw', title: '定稿合规图', svg: ${validSvgJson} }) + '\\n';
  const finalValidSteps = JSON.stringify({ t: 'view', kind: 'steps', title: '定稿合规分步', steps: [{ md: '第一步' }], svg: ${validSvgJson} }) + '\\n';
  renderPend('p-final-valid', finalValidDraw + finalValidSteps);
  const finalValidSmilCount = host.querySelectorAll('animate, animateTransform').length;
  const warnsAfterFinalValid = window.__VL_WARNS.slice();

  // 4) Finalized invalid SVG (same title & tags previously seen in live preview) must now warn
  const finalInvalidDraw = JSON.stringify({
    t: 'view',
    kind: 'draw',
    title: '流式恶意图',
    svg: '<svg viewBox="0 0 300 100"><rect x="10" y="10" width="80" height="40"/><use href="#x"/><set attributeName="x" to="20"/></svg>',
  }) + '\\n';
  renderPend('p-final-invalid', finalInvalidDraw);
  const warnsAfterFinalInvalid = window.__VL_WARNS.slice();

  const res = {
    xss: !!window.__LIVE_XSS,
    warnsAfterTruncatedLive,
    warnsAfterMalLive,
    warnsAfterFinalValid,
    warnsAfterFinalInvalid,
    telPosts: window.__VL_TEL_POSTS,
    malLiveDrawDangerous,
    malLiveDrawOnclick,
    malLiveStepsDangerous,
    malLiveStepsOnclick,
    finalValidSmilCount,
  };
  const pre = document.createElement('pre');
  pre.id = 'live-result';
  pre.textContent = JSON.stringify(res);
  document.body.appendChild(pre);
}, 800);
</script>`;
    const file = path.join(tmpRoot, 'index.html');
    fs.writeFileSync(file, baseHtml.replace('<div class="app"', probe + '\n<div class="app"').replace(/<\/html>\s*$/, runner + '\n</html>\n'));
    const dom = execFileSync(CHROME, ['--headless=new', '--no-sandbox', '--disable-gpu', '--window-size=1280,900', '--virtual-time-budget=5000', '--dump-dom', pathToFileURL(file).href], {
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const m = dom.match(/<pre id="live-result">([\s\S]*?)<\/pre>/);
    assert.ok(m, 'live-result should be rendered');
    const res = JSON.parse(m[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&'));

    assert.equal(res.xss, false, 'Malicious scripts in live preview must never execute');
    assert.equal(res.malLiveDrawDangerous, 0, 'DOMPurify must still strip <script>, <use>, <set> in live draw preview');
    assert.equal(res.malLiveDrawOnclick, 0, 'DOMPurify must still strip onclick in live draw preview');
    assert.equal(res.malLiveStepsDangerous, 0, 'DOMPurify must still strip <script>, <use>, <set> in live steps preview');
    assert.equal(res.malLiveStepsOnclick, 0, 'DOMPurify must still strip onclick in live steps preview');

    assert.equal(res.warnsAfterTruncatedLive.length, 0, `Truncated live preview must emit 0 warnings, got: ${JSON.stringify(res.warnsAfterTruncatedLive)}`);
    assert.equal(res.warnsAfterMalLive.length, 0, `Live preview with stripped tags must emit 0 warnings, got: ${JSON.stringify(res.warnsAfterMalLive)}`);
    assert.equal(res.warnsAfterFinalValid.length, 0, `Finalized valid SMIL SVGs must emit 0 warnings, got: ${JSON.stringify(res.warnsAfterFinalValid)}`);
    assert.equal(res.finalValidSmilCount, 6, 'Finalized valid draw + steps SVGs should preserve all 6 SMIL nodes');

    const finalStripWarns = res.warnsAfterFinalInvalid.filter((w) => w.includes('SVG 净化剥离'));
    assert.equal(finalStripWarns.length, 1, `Finalized invalid SVG must emit exactly 1 strip warning, got: ${JSON.stringify(res.warnsAfterFinalInvalid)}`);
    assert.ok(finalStripWarns[0].includes('use') && finalStripWarns[0].includes('set'), `Warning should list stripped tags: ${finalStripWarns[0]}`);
    assert.equal(res.telPosts.length, 0, 'file:// protocol should not post telemetry');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// ============================================================================
// 6. End-to-End Streaming Preview vs Finalized Telemetry via Live serve.mjs
// ============================================================================

test('live streaming chunks do not POST api/telemetry for truncated valid SMIL SVGs, and finalized invalid SVGs still report once', { skip: !CHROME }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-live-tel-'));
  const fakeHome = path.join(tmp, 'home');
  const vlHome = path.join(fakeHome, '.vibe-learning');
  const binDir = path.join(tmp, 'bin');
  fs.mkdirSync(vlHome, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  // Mock claude inspects stdin prompt to emit either a chunked valid SMIL response
  // or a chunked invalid SVG response (containing <use> and <set>).
  const mockClaude = path.join(binDir, 'claude');
  fs.writeFileSync(mockClaude, `#!${process.execPath}
const fs = require('fs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const delta = (t) => emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: t } } });
const VALID_SVG = ${JSON.stringify(VALID_SMIL_SVG)};
const prompt = fs.readFileSync(0, 'utf8');
(async () => {
  if (prompt.includes('CASE_INVALID_STREAM')) {
    const line = JSON.stringify({
      t: 'view',
      kind: 'draw',
      title: '流式转定稿违规图',
      svg: '<svg viewBox="0 0 400 140"><rect x="20" y="20" width="100" height="50"/><use href="#missing"/><set attributeName="x" to="40"/></svg>',
    }) + '\\n';
    // First chunk ends right after <set .../> so live preview sees the exact disallowed tags before closing JSON
    const cut = line.indexOf('</svg>');
    delta(line.slice(0, cut));
    await sleep(600);
    delta(line.slice(cut));
    await sleep(100);
    emit({ type: 'result', subtype: 'success', is_error: false, result: line });
  } else {
    const drawLine = JSON.stringify({ t: 'view', kind: 'draw', title: '流式合规图', svg: VALID_SVG }) + '\\n';
    const stepsLine = JSON.stringify({ t: 'view', kind: 'steps', title: '流式合规分步', steps: [{ md: '第一步' }], svg: VALID_SVG }) + '\\n';
    // Split right in the middle of data-anim="draw" and <animate attributeName=...
    const cut1 = drawLine.indexOf('data-anim=\\"dr') + 13;
    const cut2 = drawLine.indexOf('<animate') + 12;
    delta(drawLine.slice(0, cut1));
    await sleep(200);
    delta(drawLine.slice(cut1, cut2));
    await sleep(200);
    delta(drawLine.slice(cut2));
    await sleep(100);
    const scut = stepsLine.indexOf('<animate') + 12;
    delta(stepsLine.slice(0, scut));
    await sleep(200);
    delta(stepsLine.slice(scut));
    await sleep(100);
    emit({ type: 'result', subtype: 'success', is_error: false, result: drawLine + stepsLine });
  }
})();
`, { mode: 0o755 });

  makeTempTopic(vlHome, 'stream-valid', []);
  makeTempTopic(vlHome, 'stream-invalid', []);

  const port = await getFreePort();
  const cdpPort = await getFreePort();
  const chromeProf = path.join(tmp, 'chrome-prof');
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [SERVE, 'run'], {
    cwd: REPO,
    env: {
      ...process.env,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      VIBE_LEARNING_HOME: vlHome,
      VIBE_LEARNING_PORT: String(port),
      VIBE_LEARNING_AGENT: 'claude',
      PATH: `${binDir}:${process.env.PATH || ''}`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const chromeProc = spawn(CHROME, [
    '--headless=new', '--no-sandbox', '--disable-gpu',
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${chromeProf}`,
    '--window-size=1280,900',
    'about:blank',
  ], { stdio: 'ignore' });
  let ws = null;

  t.after(async () => {
    try { ws?.close(); } catch { /* ignore */ }
    chromeProc.kill('SIGTERM');
    child.kill('SIGTERM');
    await Promise.all([
      new Promise((resolve) => {
        const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 2000);
        child.once('exit', () => { clearTimeout(timer); resolve(); });
      }),
      new Promise((resolve) => {
        const timer = setTimeout(() => { chromeProc.kill('SIGKILL'); resolve(); }, 2000);
        chromeProc.once('exit', () => { clearTimeout(timer); resolve(); });
      }),
    ]);
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* ignore transient Chrome profile lock */ }
  });

  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(`${base}/__vl`); if (r.ok) break; } catch { /* wait */ }
    await new Promise((r) => setTimeout(r, 100));
  }

  let tabs = [];
  for (let i = 0; i < 50; i++) {
    try { tabs = await (await fetch(`http://127.0.0.1:${cdpPort}/json`)).json(); if (tabs.length) break; } catch { /* wait */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  const pageTab = tabs.find((tab) => tab.type === 'page');
  assert.ok(pageTab, 'Headless Chrome CDP page tab should be available');
  ws = new WebSocket(pageTab.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r, { once: true }));
  let cid = 0;
  const pend = new Map();
  ws.addEventListener('message', (m) => {
    const o = JSON.parse(m.data);
    if (o.id && pend.has(o.id)) { pend.get(o.id)(o.result); pend.delete(o.id); }
  });
  const send = (method, params = {}) => new Promise((r) => { const i = ++cid; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  const ev = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r?.exceptionDetails) throw new Error('Browser error: ' + JSON.stringify(r.exceptionDetails));
    return r?.result?.value;
  };
  await send('Page.enable');
  await send('Runtime.enable');

  // Case A: Stream truncated valid SMIL draw & steps SVGs -> 0 telemetry strips
  await send('Page.navigate', { url: `${base}/stream-valid/?ask=CASE_VALID_STREAM` });
  let validSettled = false;
  for (let i = 0; i < 80; i++) {
    await new Promise((r) => setTimeout(r, 100));
    const count = await ev('document.querySelectorAll(".qa .view-fig svg").length');
    if (count >= 2) { validSettled = true; break; }
  }
  assert.equal(validSettled, true, 'Streamed valid draw + steps SVGs should settle into finalized QA');
  const validTelRes = await fetch(`${base}/stream-valid/api/telemetry`);
  assert.equal(validTelRes.status, 200);
  const validTel = await validTelRes.json();
  assert.equal(validTel.svgStrips.total, 0, `Truncated valid SMIL streaming must produce 0 strip telemetry, got ${JSON.stringify(validTel.svgStrips)}`);

  // Case B: Stream invalid SVG (<use>, <set>) -> live preview must NOT POST telemetry or write reportedSvgStrips,
  // so finalized block reports exactly once to POST api/telemetry.
  await send('Page.navigate', { url: `${base}/stream-invalid/?ask=CASE_INVALID_STREAM` });
  let sawLivePreviewSvg = false;
  for (let i = 0; i < 50; i++) {
    await new Promise((r) => setTimeout(r, 50));
    const hasPendSvg = await ev('!!document.querySelector(".pend-tail svg")');
    if (hasPendSvg) {
      sawLivePreviewSvg = true;
      const midTel = await (await fetch(`${base}/stream-invalid/api/telemetry`)).json();
      assert.equal(midTel.svgStrips.total, 0, `Mid-stream live preview must not POST telemetry, got ${JSON.stringify(midTel.svgStrips)}`);
      break;
    }
  }
  assert.equal(sawLivePreviewSvg, true, 'Should observe live preview SVG in .pend-tail before block finalizes');

  let invalidTel = null;
  for (let i = 0; i < 60; i++) {
    const res = await fetch(`${base}/stream-invalid/api/telemetry`);
    assert.equal(res.status, 200);
    invalidTel = await res.json();
    if (invalidTel.svgStrips && invalidTel.svgStrips.total > 0) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(invalidTel && invalidTel.svgStrips, 'GET telemetry must include svgStrips summary');
  assert.equal(invalidTel.svgStrips.total, 1, `Finalized invalid SVG should be reported once (not during live preview and not deduped away), got ${JSON.stringify(invalidTel.svgStrips)}`);
  assert.ok(invalidTel.svgStrips.byTag.use >= 1, `Expected byTag.use >= 1, got ${JSON.stringify(invalidTel.svgStrips.byTag)}`);
  assert.ok(invalidTel.svgStrips.byTag.set >= 1, `Expected byTag.set >= 1, got ${JSON.stringify(invalidTel.svgStrips.byTag)}`);
});
