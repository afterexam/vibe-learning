import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { HERE } from '../render.mjs';
import {
  THEME_TOKEN_COLORS,
  resolveSvgColor,
  compositeOver,
  wcagContrastRatio,
  parseTransformMatrix,
  validateSvgMarkup,
} from '../visual-validator.mjs';
import { buildBlockRepairPrompt } from '../answer-repair.mjs';

const CHROME = process.env.CHROME || [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/Chromium',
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

async function connectCdp(chromeProc, port) {
  let target = null;
  for (let i = 0; i < 300; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      const list = await res.json();
      target = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (target) break;
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(target, 'Chrome CDP target not ready');
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  let seq = 0;
  const pending = new Map();
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(String(ev.data));
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else resolve(msg.result);
    }
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evalJs = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) {
      throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'JS eval error');
    }
    return r.result?.value;
  };
  return { ws, send, evalJs };
}

test('Single source of truth: visual-validator THEME_TOKEN_COLORS matches vendor/vl-theme.css light and dark tokens', () => {
  const css = fs.readFileSync(path.join(HERE, 'vendor', 'vl-theme.css'), 'utf8');
  const darkIdx = css.indexOf('@media (prefers-color-scheme: dark)');
  assert.ok(darkIdx > 0, 'vendor/vl-theme.css must define @media (prefers-color-scheme: dark)');

  const extractColorTokens = (block) => {
    const out = {};
    for (const m of block.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)) {
      const name = m[1].toLowerCase();
      const val = m[2].trim();
      if (/^(#[0-9a-fA-F]{3,8}|rgba?\([^)]+\))$/.test(val)) {
        out[name] = val;
      }
    }
    return out;
  };

  const cssLight = extractColorTokens(css.slice(0, darkIdx));
  const cssDark = extractColorTokens(css.slice(darkIdx));

  for (const [mode, cssMap] of [['light', cssLight], ['dark', cssDark]]) {
    const validatorMap = THEME_TOKEN_COLORS[mode];
    assert.ok(validatorMap, `Missing THEME_TOKEN_COLORS.${mode}`);
    for (const [tok, val] of Object.entries(cssMap)) {
      assert.equal(
        validatorMap[tok]?.toUpperCase(),
        val.toUpperCase(),
        `${mode} token ${tok} drifted between vendor/vl-theme.css (${val}) and visual-validator.mjs (${validatorMap[tok]})`,
      );
    }
    for (const tok of Object.keys(validatorMap)) {
      assert.ok(tok in cssMap, `Extra ${mode} token ${tok} in THEME_TOKEN_COLORS not found in vendor/vl-theme.css`);
    }
  }
});

test('Color parser, Alpha compositing, and 2D transform matrix helpers', () => {
  // Hex, rgb/rgba, named colors, color-mix
  assert.deepEqual(resolveSvgColor('#FFE07A', 'dark'), { r: 255, g: 224, b: 122, a: 1 });
  assert.deepEqual(resolveSvgColor('#fff', 'dark'), { r: 255, g: 255, b: 255, a: 1 });
  assert.deepEqual(resolveSvgColor('rgba(255, 224, 122, 0.5)', 'dark'), { r: 255, g: 224, b: 122, a: 0.5 });
  assert.deepEqual(resolveSvgColor('rgb(255 224 122 / 50%)', 'dark'), { r: 255, g: 224, b: 122, a: 0.5 });
  assert.deepEqual(resolveSvgColor('yellow', 'dark'), { r: 255, g: 255, b: 0, a: 1 });

  // color-mix(in srgb, var(--marker) 80%, var(--sheet)) in dark mode
  const mixed = resolveSvgColor('color-mix(in srgb, var(--marker) 80%, var(--sheet))', 'dark');
  assert.ok(mixed);
  assert.ok(Math.abs(mixed.r - (216 * 0.8 + 22 * 0.2)) < 0.5);
  assert.ok(Math.abs(mixed.g - (180 * 0.8 + 28 * 0.2)) < 0.5);
  assert.ok(Math.abs(mixed.b - (63 * 0.8 + 36 * 0.2)) < 0.5);
  assert.equal(mixed.a, 1);

  // Alpha compositing
  const darkSheet = resolveSvgColor('--sheet', 'dark');
  const darkMarker = resolveSvgColor('--marker', 'dark');
  const darkInk = resolveSvgColor('--ink', 'dark');
  const comp = compositeOver(darkMarker, 0.5, darkSheet);
  const cr = wcagContrastRatio(darkInk, comp);
  assert.ok(cr < 4.5, `Expected 50% --marker over dark --sheet with --ink to be < 4.5:1, got ${cr.toFixed(2)}`);

  // 2D affine matrix parsing: matrix(), translate(), scale(), rotate()
  const m1 = parseTransformMatrix('transform="matrix(1, 0, 0, 1, 100, 50)"');
  assert.deepEqual(m1, [1, 0, 0, 1, 100, 50]);

  const m2 = parseTransformMatrix('transform="translate(10, 20) scale(2, 3)"');
  assert.deepEqual(m2, [2, 0, 0, 3, 10, 20]);

  const mRot = parseTransformMatrix('transform="rotate(90, 100, 100)"');
  // Rotating (150, 100) by 90 deg around (100, 100) -> (100, 150)
  const rx = mRot[0] * 150 + mRot[2] * 100 + mRot[4];
  const ry = mRot[1] * 150 + mRot[3] * 100 + mRot[5];
  assert.ok(Math.abs(rx - 100) < 1e-6);
  assert.ok(Math.abs(ry - 150) < 1e-6);
});

test('All 9 dark-mode contrast bypass classes are rejected by validateSvgMarkup() with actionable contrast metrics', () => {
  const bypassCases = [
    {
      name: '1. Hardcoded hex yellow fill (#FFE07A) + default --ink',
      svg:
        '<svg viewBox="0 0 400 140">' +
        '<rect x="40" y="30" width="160" height="60" rx="8" style="fill:#FFE07A"/>' +
        '<text x="120" y="66" text-anchor="middle">价值网络</text>' +
        '<line x1="200" y1="60" x2="300" y2="60" style="stroke:var(--ink-2)"/>' +
        '</svg>',
      expectedText: '价值网络',
    },
    {
      name: '2. rgba() warm highlight fill + default --ink',
      svg:
        '<svg viewBox="0 0 400 140">' +
        '<rect x="40" y="30" width="160" height="60" rx="8" style="fill:rgba(255, 224, 122, 0.85)"/>' +
        '<text x="120" y="66" text-anchor="middle">暖色半透</text>' +
        '<line x1="200" y1="60" x2="300" y2="60" style="stroke:var(--ink-2)"/>' +
        '</svg>',
      expectedText: '暖色半透',
    },
    {
      name: '3. color-mix(in srgb, var(--marker) 80%, var(--sheet)) + default --ink',
      svg:
        '<svg viewBox="0 0 400 140">' +
        '<rect x="40" y="30" width="160" height="60" rx="8" style="fill:color-mix(in srgb, var(--marker) 80%, var(--sheet))"/>' +
        '<text x="120" y="66" text-anchor="middle">混色高亮</text>' +
        '<line x1="200" y1="60" x2="300" y2="60" style="stroke:var(--ink-2)"/>' +
        '</svg>',
      expectedText: '混色高亮',
    },
    {
      name: '4. Bright semantic token --r-causes (#F0A35E dark) + default --ink',
      svg:
        '<svg viewBox="0 0 400 140">' +
        '<rect x="40" y="30" width="160" height="60" rx="8" style="fill:var(--r-causes)"/>' +
        '<text x="120" y="66" text-anchor="middle">评论员 Critic</text>' +
        '<line x1="200" y1="60" x2="300" y2="60" style="stroke:var(--ink-2)"/>' +
        '</svg>',
      expectedText: '评论员 Critic',
    },
    {
      name: '5. Bright semantic tokens --ok / --r-contrast / --err as box fill + --ink',
      svg:
        '<svg viewBox="0 0 540 140">' +
        '<rect x="20" y="30" width="140" height="60" rx="8" style="fill:var(--ok)"/>' +
        '<text x="90" y="66" text-anchor="middle" style="fill:var(--ink)">绿底字</text>' +
        '<rect x="190" y="30" width="140" height="60" rx="8" style="fill:var(--r-contrast)"/>' +
        '<text x="260" y="66" text-anchor="middle" style="fill:var(--ink)">红底字</text>' +
        '<rect x="360" y="30" width="140" height="60" rx="8" style="fill:var(--err)"/>' +
        '<text x="430" y="66" text-anchor="middle" style="fill:var(--ink)">错红底</text>' +
        '<line x1="160" y1="60" x2="190" y2="60" style="stroke:var(--ink-2)"/>' +
        '</svg>',
      expectedText: '绿底字',
    },
    {
      name: '6. Semi-transparent fill-opacity < 0.5 (#FFE07A @ 0.45) composited over dark --sheet',
      svg:
        '<svg viewBox="0 0 400 140">' +
        '<rect x="40" y="30" width="160" height="60" rx="8" fill="#FFE07A" fill-opacity="0.45"/>' +
        '<text x="120" y="66" text-anchor="middle" style="fill:var(--ink)">低透叠色</text>' +
        '<line x1="200" y1="60" x2="300" y2="60" style="stroke:var(--ink-2)"/>' +
        '</svg>',
      expectedText: '低透叠色',
    },
    {
      name: '7. Stacked two 0.4-opacity --marker rects compounding over dark --sheet',
      svg:
        '<svg viewBox="0 0 400 140">' +
        '<rect x="40" y="30" width="160" height="60" rx="8" style="fill:var(--marker);fill-opacity:0.4"/>' +
        '<rect x="40" y="30" width="160" height="60" rx="8" style="fill:var(--marker);fill-opacity:0.4"/>' +
        '<text x="120" y="66" text-anchor="middle" style="fill:var(--ink)">双层叠透</text>' +
        '<line x1="200" y1="60" x2="300" y2="60" style="stroke:var(--ink-2)"/>' +
        '</svg>',
      expectedText: '双层叠透',
    },
    {
      name: '8. <linearGradient> warm highlight fill (url(#warmGrad)) + default --ink',
      svg:
        '<svg viewBox="0 0 400 140">' +
        '<defs><linearGradient id="warmGrad"><stop offset="0%" stop-color="#FFE07A"/><stop offset="100%" stop-color="#F0A35E"/></linearGradient></defs>' +
        '<rect x="40" y="30" width="160" height="60" rx="8" style="fill:url(#warmGrad)"/>' +
        '<text x="120" y="66" text-anchor="middle">渐变亮框</text>' +
        '<line x1="200" y1="60" x2="300" y2="60" style="stroke:var(--ink-2)"/>' +
        '</svg>',
      expectedText: '渐变亮框',
    },
    {
      name: '9. transform="matrix(...)" and rotate/scale shifting --marker box under text',
      svg:
        '<svg viewBox="0 0 400 160">' +
        '<g transform="matrix(1, 0, 0, 1, 100, 40)">' +
        '<rect x="0" y="0" width="140" height="60" rx="8" style="fill:var(--marker)"/>' +
        '</g>' +
        '<text x="170" y="74" text-anchor="middle">矩阵变换</text>' +
        '<line x1="240" y1="70" x2="330" y2="70" style="stroke:var(--ink-2)"/>' +
        '</svg>',
      expectedText: '矩阵变换',
    },
  ];

  for (const tc of bypassCases) {
    const r = validateSvgMarkup(tc.svg);
    assert.equal(r.ok, false, `Expected bypass case to fail: ${tc.name}`);
    assert.equal(r.gates.svg_highlight_contrast, false, `Expected svg_highlight_contrast=false for: ${tc.name}`);
    assert.ok(r.metrics.highlightInkMismatches >= 1, `Expected highlightInkMismatches >= 1 for: ${tc.name}`);
    assert.ok(
      r.errors.some((e) => e.includes(tc.expectedText)),
      `Expected contrast violation error mentioning ${tc.expectedText} for ${tc.name}, got: ${r.errors.join('; ')}`,
    );
  }

  // Normal-size --r-causes text on --paper now meets WCAG AA 4.5:1 in both light (4.92:1) and dark (8.90:1)
  const normalTextOrange =
    '<svg viewBox="0 0 400 140">' +
    '<rect x="40" y="30" width="160" height="60" rx="8" style="fill:var(--paper);stroke:var(--rule)"/>' +
    '<text x="120" y="66" text-anchor="middle" font-size="14" style="fill:var(--r-causes)">常规橙字</text>' +
    '<line x1="200" y1="60" x2="300" y2="60" style="stroke:var(--ink-2)"/>' +
    '</svg>';
  assert.equal(validateSvgMarkup(normalTextOrange).gates.svg_highlight_contrast, true);

  // Verify WCAG 2.2 large-text (>= 24px / 18pt or bold >= 18.66px / 14pt) 3.0:1 vs normal 4.5:1 threshold
  // Semantic token --ink-2 @ fill-opacity=0.75 on --paper has light ~3.89:1 (between 3.0 and 4.5) and dark ~5.32:1
  const normalTextBorderline =
    '<svg viewBox="0 0 400 140">' +
    '<rect x="40" y="30" width="160" height="60" rx="8" style="fill:var(--paper);stroke:var(--rule)"/>' +
    '<text x="120" y="66" text-anchor="middle" font-size="14" style="fill:var(--ink-2);fill-opacity:0.75">常规灰字</text>' +
    '<line x1="200" y1="60" x2="300" y2="60" style="stroke:var(--ink-2)"/>' +
    '</svg>';
  const largeTextBorderline = normalTextBorderline.replace('font-size="14"', 'font-size="24"');
  const bold19Borderline = normalTextBorderline.replace('font-size="14"', 'font-size="19" font-weight="bold"');
  assert.equal(validateSvgMarkup(normalTextBorderline).gates.svg_highlight_contrast, false);
  assert.equal(validateSvgMarkup(largeTextBorderline).gates.svg_highlight_contrast, true);
  assert.equal(validateSvgMarkup(bold19Borderline).gates.svg_highlight_contrast, true);
});

test('answer-spec.md and answer-repair.mjs enforce dual-theme safe container/text pairing guardrails', () => {
  const spec = fs.readFileSync(path.join(HERE, 'answer-spec.md'), 'utf8');
  assert.match(spec, /--r-causes/);
  assert.match(spec, /color-mix/);
  assert.match(spec, /渐变/);
  assert.match(spec, /--accent-soft/);
  assert.match(spec, /--marker-ink/);
  assert.match(spec, /--accent-ink/);
  assert.match(spec, /`--marker-ink`\s*与\s*`--accent-ink`.*严禁.*`--paper`.*`--sheet`/);

  const prompt = buildBlockRepairPrompt({
    question: '演员-评论员架构怎么工作？',
    blockRaw: '{"t":"view","kind":"draw","title":"Actor-Critic","svg":"<svg viewBox=\'0 0 400 140\'><rect x=\'20\' y=\'20\' width=\'120\' height=\'50\' style=\'fill:var(--marker)\'/><text x=\'80\' y=\'50\'>价值网络</text></svg>"}',
    errors: ['双主题对比度不足：文字「价值网络」落在 fill:var(--marker) 矩形 内，文字颜色为 未指定（默认继承 var(--ink)）（浅色 12.69:1 / 深色 1.62:1，要求 ≥ 4.5:1），请改用 style="fill:var(--marker-ink)"'],
  });
  assert.match(prompt, /var\(--marker-ink\)/);
  assert.match(prompt, /var\(--accent-soft\)/);
  assert.match(prompt, /color-mix/);
  assert.match(prompt, /1\.62:1/);
  assert.match(prompt, /var\(--marker-ink\)\s*与\s*var\(--accent-ink\).*严禁用于\s*--paper\/--sheet/);
});

test('headless Chrome verifies vendor/vl-svg.js dark-mode contrast guard fixes bestEffort yellow/orange SVGs & tspan.hl and restores on light switch', { skip: !CHROME }, async (t) => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-dark-guard-'));
  const chromeProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-chrome-dark-guard-'));
  const topicDir = path.join(tmpHome, 'ac-topic');
  fs.mkdirSync(path.join(topicDir, 'data', 'qa'), { recursive: true });
  fs.writeFileSync(path.join(topicDir, 'topic.json'), JSON.stringify({
    slug: 'ac-topic',
    title: '强化学习 Actor-Critic',
    scope: '暗色模式 SVG 对比度兜底回归测试',
    learner: '测试学习者',
    starters: ['Actor 和 Critic 怎么配合？'],
  }));

  // Deliberately un-repaired bestEffort SVG matching Sentry VIBE-LEARNING-2 + orange --r-causes box + compliant box
  const bestEffortSvg =
    '<svg viewBox="0 0 720 220">' +
    '<defs><marker id="arr" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M0 1L8 5L0 9z" style="fill:var(--ink-2)"/></marker></defs>' +
    '<rect x="30" y="50" width="180" height="100" rx="10" style="fill:var(--accent-soft);stroke:var(--accent);stroke-width:2"/>' +
    '<text id="t-actor" x="120" y="95" text-anchor="middle" font-size="16" font-weight="bold" style="fill:var(--ink)">演员 Actor</text>' +
    '<text id="t-actor-sub" x="120" y="122" text-anchor="middle" font-size="13" style="fill:var(--ink-2)">策略网络</text>' +
    '<rect x="270" y="50" width="180" height="100" rx="10" style="fill:var(--marker);stroke:var(--r-causes);stroke-width:2"/>' +
    '<text id="t-critic" x="360" y="95" text-anchor="middle" font-size="16" font-weight="bold">评论员 Critic</text>' +
    '<text id="t-value" x="360" y="122" text-anchor="middle" font-size="14">价值网络</text>' +
    '<rect x="510" y="50" width="180" height="100" rx="10" style="fill:var(--r-causes)"/>' +
    '<text id="t-td" x="600" y="106" text-anchor="middle" font-size="15" font-weight="bold">TD 误差</text>' +
    '<line x1="210" y1="100" x2="266" y2="100" stroke-width="2" marker-end="url(#arr)" style="stroke:var(--ink-2)"/>' +
    '<line x1="450" y1="100" x2="506" y2="100" stroke-width="2" marker-end="url(#arr)" style="stroke:var(--ink-2)"/>' +
    '</svg>';

  const qa = {
    id: 'qa-ac',
    at: '2026-12-25T00:00:00Z',
    q: '演员-评论员结构怎么工作？',
    a: '',
    blocks: [
      { t: 'text', md: '**演员（Actor）**负责出动作，**评论员（Critic）**负责给动作打分。' },
      { t: 'view', kind: 'draw', title: 'Actor-Critic 结构', alt: '演员、评论员与 TD 误差', svg: bestEffortSvg },
    ],
    // Add a user mark targeting "价值网络" inside SVG so applyMarks wraps it in <tspan class="hl">
    marks: [{ text: '价值网络', start: 40, end: 44 }],
  };
  fs.writeFileSync(path.join(topicDir, 'data', 'qa', 'qa-ac.json'), JSON.stringify(qa, null, 2));

  const port = await getFreePort();
  const cdpPort = await getFreePort();
  const base = `http://127.0.0.1:${port}`;
  const srv = spawn(process.execPath, [path.join(HERE, 'serve.mjs'), 'run'], {
    env: { ...process.env, VIBE_LEARNING_HOME: tmpHome, VIBE_LEARNING_PORT: String(port) },
    stdio: 'ignore',
  });
  const chrome = spawn(CHROME, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${chromeProfile}`,
    '--window-size=1280,820',
    'about:blank',
  ], { stdio: 'ignore' });

  let ws = null;
  t.after(async () => {
    try { ws?.close(); } catch { /* ignore */ }
    for (const proc of [chrome, srv]) {
      if (proc.exitCode === null && proc.signalCode === null) {
        try { proc.kill('SIGTERM'); } catch { /* ignore */ }
        await new Promise((resolve) => {
          const timer = setTimeout(() => {
            try { proc.kill('SIGKILL'); } catch { /* ignore */ }
            resolve();
          }, 2000);
          proc.once('exit', () => { clearTimeout(timer); resolve(); });
        });
      }
    }
    try { fs.rmSync(chromeProfile, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 }); } catch { /* ignore */ }
    try { fs.rmSync(tmpHome, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 }); } catch { /* ignore */ }
  });

  let ready = false;
  for (let i = 0; i < 300; i++) {
    try {
      const r = await fetch(`${base}/__vl`);
      if (r.ok) { ready = true; break; }
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(ready, 'serve.mjs did not become ready');

  const cdp = await connectCdp(chrome, cdpPort);
  ws = cdp.ws;
  await cdp.send('Page.enable');

  // 1. Load page in DARK mode
  await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
  await cdp.send('Page.navigate', { url: `${base}/ac-topic/` });
  for (let i = 0; i < 60; i++) {
    const done = await cdp.evalJs(`Boolean(document.querySelector('.dw > svg [id$="t-critic"]'))`);
    if (done) break;
    await new Promise((r) => setTimeout(r, 100));
  }

  const measure = async () => cdp.evalJs(`(() => {
    const parseRgb = (s) => {
      const m = /rgba?\\(\\s*([0-9.]+)\\s*,\\s*([0-9.]+)\\s*,\\s*([0-9.]+)/i.exec(s || '');
      return m ? { r: +m[1], g: +m[2], b: +m[3] } : null;
    };
    const lum = (c) => {
      const lin = (v) => { const s = v / 255; return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); };
      return 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
    };
    const cr = (c1, c2) => {
      const l1 = lum(c1), l2 = lum(c2);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };
    const svg = document.querySelector('.dw > svg');
    const rects = [...svg.querySelectorAll('rect')];
    const actorBg = parseRgb(getComputedStyle(rects[0]).fill);
    const criticBg = parseRgb(getComputedStyle(rects[1]).fill);
    const tdBg = parseRgb(getComputedStyle(rects[2]).fill);
    const actorEl = svg.querySelector('[id$="t-actor"]');
    const criticEl = svg.querySelector('[id$="t-critic"]');
    const valueEl = svg.querySelector('tspan.hl') || svg.querySelector('[id$="t-value"]');
    const tdEl = svg.querySelector('[id$="t-td"]');
    return {
      hasTspanHl: Boolean(svg.querySelector('tspan.hl')),
      actorGuarded: actorEl.hasAttribute('data-vl-contrast-guard'),
      criticGuarded: criticEl.getAttribute('data-vl-contrast-guard'),
      valueGuarded: valueEl.getAttribute('data-vl-contrast-guard'),
      tdGuarded: tdEl.getAttribute('data-vl-contrast-guard'),
      actorCr: cr(parseRgb(getComputedStyle(actorEl).fill), actorBg),
      criticCr: cr(parseRgb(getComputedStyle(criticEl).fill), criticBg),
      valueCr: cr(parseRgb(getComputedStyle(valueEl).fill), criticBg),
      tdCr: cr(parseRgb(getComputedStyle(tdEl).fill), tdBg),
      guardCount: svg.querySelectorAll('[data-vl-contrast-guard]').length,
    };
  })()`);

  const darkRes = await measure();
  assert.equal(darkRes.hasTspanHl, true, 'Expected tspan.hl inside SVG for marked text');
  assert.equal(darkRes.actorGuarded, false, 'Compliant --ink on --accent-soft must NOT be modified by dark guard');
  assert.equal(darkRes.criticGuarded, 'var(--marker-ink)', 'Expected Critic text on --marker to be guarded with var(--marker-ink)');
  assert.equal(darkRes.valueGuarded, 'var(--marker-ink)', 'Expected tspan.hl inside --marker to be guarded with var(--marker-ink)');
  assert.equal(darkRes.tdGuarded, 'var(--marker-ink)', 'Expected TD error text on --r-causes to be guarded with var(--marker-ink)');
  assert.ok(darkRes.actorCr >= 4.5, `Dark Actor CR ${darkRes.actorCr.toFixed(2)} < 4.5`);
  assert.ok(darkRes.criticCr >= 4.5, `Dark Critic CR ${darkRes.criticCr.toFixed(2)} < 4.5`);
  assert.ok(darkRes.valueCr >= 4.5, `Dark tspan.hl CR ${darkRes.valueCr.toFixed(2)} < 4.5`);
  assert.ok(darkRes.tdCr >= 4.5, `Dark TD CR ${darkRes.tdCr.toFixed(2)} < 4.5`);

  // 2. Switch dynamically to LIGHT mode -> verify lossless restoration
  await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
  await new Promise((r) => setTimeout(r, 150));
  const lightRes = await measure();
  assert.equal(lightRes.guardCount, 0, 'Switching back to light mode must restore all data-vl-contrast-guard attributes');
  assert.equal(lightRes.criticGuarded, null);
  assert.equal(lightRes.valueGuarded, null);
  assert.equal(lightRes.tdGuarded, null);

  // 3. Switch back to DARK mode -> verify guard re-engages cleanly
  await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
  await new Promise((r) => setTimeout(r, 150));
  const darkRes2 = await measure();
  assert.equal(darkRes2.criticGuarded, 'var(--marker-ink)');
  assert.equal(darkRes2.valueGuarded, 'var(--marker-ink)');
  assert.equal(darkRes2.tdGuarded, 'var(--marker-ink)');
  assert.ok(darkRes2.criticCr >= 4.5 && darkRes2.valueCr >= 4.5 && darkRes2.tdCr >= 4.5);
});

test('Server-side contrast blind spots: bare-canvas text, omitted-fill shapes, and low-opacity text are rejected by validateSvgMarkup()', () => {
  const blindSpotCases = [
    {
      name: '1. Bare-canvas hardcoded #111111 text (no solidShapes in SVG)',
      svg:
        '<svg viewBox="0 0 400 120">' +
        '<line x1="20" y1="60" x2="380" y2="60" style="stroke:var(--ink-2)"/>' +
        '<text x="200" y="40" text-anchor="middle" fill="#111111">裸画布硬编码</text>' +
        '</svg>',
      expectedText: '裸画布硬编码',
    },
    {
      name: '2. Bare-canvas var(--marker-ink) text (unreadable on dark --sheet)',
      svg:
        '<svg viewBox="0 0 400 120">' +
        '<line x1="20" y1="60" x2="380" y2="60" style="stroke:var(--ink-2)"/>' +
        '<text x="200" y="40" text-anchor="middle" style="fill:var(--marker-ink)">画布亮黄墨色</text>' +
        '</svg>',
      expectedText: '画布亮黄墨色',
    },
    {
      name: '3. Bare-canvas var(--accent-ink) text (1.00:1 on light --sheet)',
      svg:
        '<svg viewBox="0 0 400 120">' +
        '<line x1="20" y1="60" x2="380" y2="60" style="stroke:var(--ink-2)"/>' +
        '<text x="200" y="40" text-anchor="middle" style="fill:var(--accent-ink)">画布强调反白</text>' +
        '</svg>',
      expectedText: '画布强调反白',
    },
    {
      name: '4. Omitted-fill <rect> covering text (inherits .dw > svg fill:var(--ink) -> 1.00:1)',
      svg:
        '<svg viewBox="0 0 400 140">' +
        '<rect x="40" y="30" width="160" height="60" rx="8" stroke="var(--rule)"/>' +
        '<text x="120" y="66" text-anchor="middle">省略填充矩形</text>' +
        '<line x1="200" y1="60" x2="300" y2="60" style="stroke:var(--ink-2)"/>' +
        '</svg>',
      expectedText: 'fill="none"',
    },
    {
      name: '5. Omitted-fill <circle> covering text',
      svg:
        '<svg viewBox="0 0 400 140">' +
        '<circle cx="120" cy="70" r="45" stroke="var(--rule)"/>' +
        '<text x="120" y="74" text-anchor="middle">省略填充圆</text>' +
        '</svg>',
      expectedText: 'fill="none"',
    },
    {
      name: '6. Omitted-fill closed <path> covering text',
      svg:
        '<svg viewBox="0 0 400 140">' +
        '<path d="M 40 30 H 200 V 100 H 40 Z" stroke="var(--rule)"/>' +
        '<text x="120" y="66" text-anchor="middle">省略填充路径</text>' +
        '</svg>',
      expectedText: 'fill="none"',
    },
    {
      name: '7. Low opacity="0.15" on bare-canvas <text>',
      svg:
        '<svg viewBox="0 0 400 120">' +
        '<line x1="20" y1="80" x2="380" y2="80" style="stroke:var(--ink-2)"/>' +
        '<text x="200" y="50" text-anchor="middle" opacity="0.15">极低透明字</text>' +
        '</svg>',
      expectedText: '极低透明字',
    },
    {
      name: '8. Low fill-opacity="0.15" on <text> inside compliant container',
      svg:
        '<svg viewBox="0 0 400 140">' +
        '<rect x="40" y="30" width="160" height="60" rx="8" style="fill:var(--paper);stroke:var(--rule)"/>' +
        '<text x="120" y="66" text-anchor="middle" fill-opacity="0.15" style="fill:var(--ink)">低填充透明</text>' +
        '<line x1="200" y1="60" x2="300" y2="60" style="stroke:var(--ink-2)"/>' +
        '</svg>',
      expectedText: '低填充透明',
    },
    {
      name: '9. Ancestor <g opacity="0.15"> + child <tspan fill-opacity="0.8">',
      svg:
        '<svg viewBox="0 0 400 120">' +
        '<line x1="20" y1="80" x2="380" y2="80" style="stroke:var(--ink-2)"/>' +
        '<g opacity="0.15"><text x="200" y="50" text-anchor="middle"><tspan fill-opacity="0.8">祖先透明</tspan></text></g>' +
        '</svg>',
      expectedText: '祖先透明',
    },
  ];

  for (const tc of blindSpotCases) {
    const r = validateSvgMarkup(tc.svg);
    assert.equal(r.ok, false, `Expected blind-spot case to fail: ${tc.name}`);
    assert.equal(r.gates.svg_highlight_contrast, false, `Expected svg_highlight_contrast=false for: ${tc.name}`);
    assert.ok(r.metrics.highlightInkMismatches >= 1, `Expected highlightInkMismatches >= 1 for: ${tc.name}`);
    assert.ok(
      r.errors.some((e) => e.includes(tc.expectedText)),
      `Expected actionable error mentioning ${tc.expectedText} for ${tc.name}, got: ${r.errors.join('; ')}`,
    );
  }

  // Compliant counterparts must pass cleanly with zero false positives
  const compliantSvg =
    '<svg viewBox="0 0 480 160">' +
    '<rect x="30" y="30" width="140" height="60" rx="8" fill="none" stroke="var(--rule)"/>' +
    '<text x="100" y="66" text-anchor="middle" style="fill:var(--ink)">描边显式空</text>' +
    '<g fill="none"><circle cx="240" cy="60" r="35" stroke="var(--rule)"/></g>' +
    '<text x="240" y="65" text-anchor="middle" style="fill:var(--ink-2)">继承空填充</text>' +
    '<line x1="170" y1="60" x2="205" y2="60" style="stroke:var(--ink-2)"/>' +
    '<text x="240" y="135" text-anchor="middle" style="fill:var(--ink)">裸画布合规文字</text>' +
    '</svg>';
  const rOk = validateSvgMarkup(compliantSvg);
  assert.equal(rOk.ok, true, `Expected compliant SVG to pass, got: ${rOk.errors.join('; ')}`);
  assert.equal(rOk.gates.svg_highlight_contrast, true);
  assert.equal(rOk.metrics.highlightInkMismatches, 0);
});

test('headless Chrome verifies dark-mode contrast guard fixes bare-canvas text and KaTeX sqrt foreignObject.vlm-fo without false path hits and restores losslessly', { skip: !CHROME }, async (t) => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-dark-katex-guard-'));
  const chromeProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-chrome-katex-guard-'));
  const topicDir = path.join(tmpHome, 'katex-topic');
  fs.mkdirSync(path.join(topicDir, 'data', 'qa'), { recursive: true });
  fs.writeFileSync(path.join(topicDir, 'topic.json'), JSON.stringify({
    slug: 'katex-topic',
    title: 'KaTeX 与裸画布暗色对比度',
    scope: '裸画布文字与 KaTeX 根号公式双主题兜底回归测试',
    learner: '测试学习者',
    starters: ['公式和画布旁注在暗色下可读吗？'],
  }));

  const svgWithKatexAndBareText =
    '<svg viewBox="0 0 720 260">' +
    '<text id="t-bare-hardcoded" x="180" y="42" text-anchor="middle" font-size="16" fill="#111111">裸画布深灰字</text>' +
    '<text id="t-bare-marker-ink" x="520" y="42" text-anchor="middle" font-size="16" style="fill:var(--marker-ink)">画布误用黄墨</text>' +
    '<text id="t-bare-ok" x="360" y="236" text-anchor="middle" font-size="15" style="fill:var(--ink)">裸画布合规字</text>' +
    '<rect id="r-marker" x="40" y="80" width="280" height="110" rx="10" style="fill:var(--marker);stroke:var(--r-causes);stroke-width:2"/>' +
    '<text class="f-marker-sqrt" x="180" y="138" text-anchor="middle" font-size="18">$\\sqrt{x^2 + 1}$</text>' +
    '<text class="f-bare-hardcoded" x="520" y="118" text-anchor="middle" font-size="18" fill="#111111">$\\sqrt{a^2 + b^2}$</text>' +
    '<text class="f-bare-ok" x="520" y="176" text-anchor="middle" font-size="18">$E = mc^2$</text>' +
    '<line x1="320" y1="135" x2="410" y2="135" stroke-width="2" style="stroke:var(--ink-2)"/>' +
    '</svg>';

  const qa = {
    id: 'qa-katex-guard',
    at: '2026-12-25T00:00:00Z',
    q: '暗色模式下裸画布文字与 KaTeX 根号公式对比度是否达标？',
    a: '',
    blocks: [
      { t: 'text', md: '验证暗色模式下裸画布文字与高亮容器内 KaTeX 根号公式的对比度兜底与浅色无损还原。' },
      { t: 'view', kind: 'draw', title: '裸画布与 KaTeX 对比度测试', alt: '含裸画布文字与根号公式的示意图', svg: svgWithKatexAndBareText },
    ],
  };
  fs.writeFileSync(path.join(topicDir, 'data', 'qa', 'qa-katex-guard.json'), JSON.stringify(qa, null, 2));

  const port = await getFreePort();
  const cdpPort = await getFreePort();
  const base = `http://127.0.0.1:${port}`;
  const srv = spawn(process.execPath, [path.join(HERE, 'serve.mjs'), 'run'], {
    env: { ...process.env, VIBE_LEARNING_HOME: tmpHome, VIBE_LEARNING_PORT: String(port) },
    stdio: 'ignore',
  });
  const chrome = spawn(CHROME, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${chromeProfile}`,
    '--window-size=1280,820',
    'about:blank',
  ], { stdio: 'ignore' });

  let ws = null;
  t.after(async () => {
    try { ws?.close(); } catch { /* ignore */ }
    for (const proc of [chrome, srv]) {
      if (proc.exitCode === null && proc.signalCode === null) {
        try { proc.kill('SIGTERM'); } catch { /* ignore */ }
        await new Promise((resolve) => {
          const timer = setTimeout(() => {
            try { proc.kill('SIGKILL'); } catch { /* ignore */ }
            resolve();
          }, 2000);
          proc.once('exit', () => { clearTimeout(timer); resolve(); });
        });
      }
    }
    try { fs.rmSync(chromeProfile, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 }); } catch { /* ignore */ }
    try { fs.rmSync(tmpHome, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 }); } catch { /* ignore */ }
  });

  let ready = false;
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${base}/__vl`);
      if (r.ok) { ready = true; break; }
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(ready, 'serve.mjs did not become ready');

  const cdp = await connectCdp(chrome, cdpPort);
  ws = cdp.ws;
  await cdp.send('Page.enable');

  // 1. Load page in DARK mode
  await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
  await cdp.send('Page.navigate', { url: `${base}/katex-topic/` });
  for (let i = 0; i < 60; i++) {
    const done = await cdp.evalJs(`Boolean(document.querySelector('.dw > svg foreignObject.vlm-fo.f-marker-sqrt .katex'))`);
    if (done) break;
    await new Promise((r) => setTimeout(r, 100));
  }

  const measure = async () => cdp.evalJs(`(() => {
    const parseRgb = (s) => {
      const m = /rgba?\\(\\s*([0-9.]+)\\s*,\\s*([0-9.]+)\\s*,\\s*([0-9.]+)/i.exec(s || '');
      if (m) return { r: +m[1], g: +m[2], b: +m[3] };
      const h = /^#([0-9a-f]{6})$/i.exec((s || '').trim());
      return h ? { r: parseInt(h[1].slice(0, 2), 16), g: parseInt(h[1].slice(2, 4), 16), b: parseInt(h[1].slice(4, 6), 16) } : null;
    };
    const lum = (c) => {
      const lin = (v) => { const s = v / 255; return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); };
      return 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
    };
    const cr = (c1, c2) => {
      const l1 = lum(c1), l2 = lum(c2);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };
    const svg = document.querySelector('.dw > svg');
    const sheetBg = parseRgb(getComputedStyle(document.documentElement).getPropertyValue('--sheet'));
    const markerBg = parseRgb(getComputedStyle(svg.querySelector('[id$="r-marker"]')).fill);

    const tHard = svg.querySelector('[id$="t-bare-hardcoded"]');
    const tMarkInk = svg.querySelector('[id$="t-bare-marker-ink"]');
    const tOk = svg.querySelector('[id$="t-bare-ok"]');

    const foMarker = svg.querySelector('foreignObject.vlm-fo.f-marker-sqrt');
    const boxMarker = foMarker.querySelector('.vlm-box');
    const foBareHard = svg.querySelector('foreignObject.vlm-fo.f-bare-hardcoded');
    const boxBareHard = foBareHard.querySelector('.vlm-box');
    const foBareOk = svg.querySelector('foreignObject.vlm-fo.f-bare-ok');
    const boxBareOk = foBareOk.querySelector('.vlm-box');

    // Confirm KaTeX radical actually contains an internal <path> inside foreignObject
    const katexInnerPathCount = foMarker.querySelectorAll('path').length;

    return {
      katexInnerPathCount,
      tMarkInkGuarded: tMarkInk.getAttribute('data-vl-contrast-guard'),
      tOkGuarded: tOk.hasAttribute('data-vl-contrast-guard'),
      boxMarkerGuarded: boxMarker.getAttribute('data-vl-contrast-guard'),
      boxBareOkGuarded: boxBareOk.hasAttribute('data-vl-contrast-guard'),
      boxMarkerOrigColorAttr: boxMarker.getAttribute('data-vl-orig-color'),
      boxMarkerInlineColor: boxMarker.style.color,
      boxBareHardInlineColor: boxBareHard.style.color,
      tHardCr: cr(parseRgb(getComputedStyle(tHard).fill), sheetBg),
      tMarkInkCr: cr(parseRgb(getComputedStyle(tMarkInk).fill), sheetBg),
      tOkCr: cr(parseRgb(getComputedStyle(tOk).fill), sheetBg),
      boxMarkerCr: cr(parseRgb(getComputedStyle(boxMarker).color), markerBg),
      boxBareHardCr: cr(parseRgb(getComputedStyle(boxBareHard).color), sheetBg),
      boxBareOkCr: cr(parseRgb(getComputedStyle(boxBareOk).color), sheetBg),
      guardCount: svg.querySelectorAll('[data-vl-contrast-guard]').length,
      origColorAttrCount: svg.querySelectorAll('[data-vl-orig-color]').length,
      origFillAttrCount: svg.querySelectorAll('[data-vl-orig-fill]').length,
    };
  })()`);

  const darkRes = await measure();
  assert.ok(darkRes.katexInnerPathCount >= 1, 'Expected KaTeX sqrt formula to contain internal <path> inside foreignObject');
  assert.equal(darkRes.tMarkInkGuarded, 'var(--ink)', 'Bare-canvas var(--marker-ink) text must be guarded to var(--ink)');
  assert.equal(darkRes.tOkGuarded, false, 'Compliant bare-canvas var(--ink) text must NOT be touched');
  assert.equal(darkRes.boxMarkerGuarded, 'var(--marker-ink)', 'KaTeX sqrt inside --marker box must be guarded to var(--marker-ink)');
  assert.equal(darkRes.boxBareOkGuarded, false, 'Compliant bare-canvas KaTeX formula must NOT be touched');
  assert.ok(darkRes.tHardCr >= 4.5, `Dark bare #111111 CR ${darkRes.tHardCr.toFixed(2)} < 4.5`);
  assert.ok(darkRes.tMarkInkCr >= 4.5, `Dark bare --marker-ink CR ${darkRes.tMarkInkCr.toFixed(2)} < 4.5`);
  assert.ok(darkRes.tOkCr >= 4.5, `Dark bare --ink CR ${darkRes.tOkCr.toFixed(2)} < 4.5`);
  assert.ok(darkRes.boxMarkerCr >= 4.5, `Dark KaTeX on --marker CR ${darkRes.boxMarkerCr.toFixed(2)} < 4.5`);
  assert.ok(darkRes.boxBareHardCr >= 4.5, `Dark bare #111111 KaTeX CR ${darkRes.boxBareHardCr.toFixed(2)} < 4.5`);
  assert.ok(darkRes.boxBareOkCr >= 4.5, `Dark compliant KaTeX CR ${darkRes.boxBareOkCr.toFixed(2)} < 4.5`);

  // 2. Switch dynamically to LIGHT mode -> verify lossless restoration of both fill and color
  await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
  await new Promise((r) => setTimeout(r, 150));
  const lightRes = await measure();
  assert.equal(lightRes.guardCount, 0, 'Light switch must remove all data-vl-contrast-guard attributes');
  assert.equal(lightRes.origColorAttrCount, 0, 'Light switch must clean up all data-vl-orig-color attributes');
  assert.equal(lightRes.origFillAttrCount, 0, 'Light switch must clean up all data-vl-orig-fill attributes');
  assert.equal(lightRes.boxMarkerInlineColor, 'inherit', 'KaTeX .vlm-box inside --marker must restore original inline color');
  assert.equal(lightRes.boxBareHardInlineColor, 'rgb(17, 17, 17)', 'Bare hardcoded KaTeX .vlm-box must restore original #111111 color');
  assert.ok(lightRes.tHardCr >= 4.5, `Light restored #111111 text CR ${lightRes.tHardCr.toFixed(2)} < 4.5`);
  assert.ok(lightRes.boxBareHardCr >= 4.5, `Light restored #111111 KaTeX CR ${lightRes.boxBareHardCr.toFixed(2)} < 4.5`);

  // 3. Switch back to DARK mode -> verify guards re-engage cleanly
  await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
  await new Promise((r) => setTimeout(r, 150));
  const darkRes2 = await measure();
  assert.equal(darkRes2.tMarkInkGuarded, 'var(--ink)');
  assert.equal(darkRes2.boxMarkerGuarded, 'var(--marker-ink)');
  assert.equal(darkRes2.tOkGuarded, false);
  assert.equal(darkRes2.boxBareOkGuarded, false);
  assert.ok(darkRes2.tHardCr >= 4.5 && darkRes2.tMarkInkCr >= 4.5 && darkRes2.boxMarkerCr >= 4.5 && darkRes2.boxBareHardCr >= 4.5);
});

test('headless Chrome verifies layered step SVG steady-state contrast guard, mutually exclusive tone recomputation, and lossless step/theme restoration', { skip: !CHROME }, async (t) => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-step-dark-guard-'));
  const chromeProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-chrome-step-dark-guard-'));
  const topicDir = path.join(tmpHome, 'step-dark-topic');
  fs.mkdirSync(path.join(topicDir, 'data', 'qa'), { recursive: true });
  fs.writeFileSync(path.join(topicDir, 'topic.json'), JSON.stringify({
    slug: 'step-dark-topic',
    title: '分步 SVG 暗色对比度与色调重算',
    scope: '非静默切步稳态透明度评估与互斥步骤色调重算回归测试',
    learner: '测试学习者',
    starters: ['暗色下点击下一步后文字与重叠图形可读吗？'],
  }));

  // 1) Layered step SVG with non-delayed and delayed slide bright nodes + KaTeX formulas
  const stepBrightNodesSvg =
    '<svg id="svg-step-bright" viewBox="0 0 720 240">' +
    '<g data-step="1">' +
    '<rect x="30" y="50" width="180" height="120" rx="10" style="fill:var(--accent-soft);stroke:var(--accent);stroke-width:2"/>' +
    '<text id="s1-base" x="120" y="114" text-anchor="middle" font-size="16" style="fill:var(--ink)">第 1 步起点</text>' +
    '</g>' +
    '<g id="g-step2-nodelay" data-step="2">' +
    '<rect id="r-step2-marker" x="260" y="50" width="190" height="120" rx="10" style="fill:var(--marker);stroke:var(--r-causes);stroke-width:2"/>' +
    '<text id="t-step2-marker" x="355" y="92" text-anchor="middle" font-size="16" font-weight="bold">无延迟亮黄节点</text>' +
    '<text class="f-step2-marker" x="355" y="136" text-anchor="middle" font-size="17">$V(s) = r + \\gamma$</text>' +
    '</g>' +
    '<g id="g-step2-delay" data-step="2" data-anim="slide" data-delay="120ms">' +
    '<rect id="r-step2-causes" x="490" y="50" width="200" height="120" rx="10" style="fill:var(--r-causes)"/>' +
    '<text id="t-step2-causes" x="590" y="92" text-anchor="middle" font-size="16" font-weight="bold">延迟滑入亮橙节点</text>' +
    '<text class="f-step2-causes" x="590" y="136" text-anchor="middle" font-size="17">$\\delta_t = R_t - V$</text>' +
    '</g>' +
    '</svg>';

  // 2) Layered step SVG with mutually exclusive step ranges (1-1 bright #FFE07A vs 2 overlapping #1E293B shapes & text)
  const stepMutuallyExclusiveSvg =
    '<svg id="svg-step-exclusive" viewBox="0 0 600 220">' +
    '<g id="g-excl-s1" data-step="1-1">' +
    '<rect id="r-excl-s1" x="80" y="36" width="440" height="148" rx="12" fill="#FFE07A"/>' +
    '<text id="t-excl-s1" x="300" y="114" text-anchor="middle" font-size="16" fill="#1E293B">第 1 步亮底高亮块</text>' +
    '</g>' +
    '<g id="g-excl-s2" data-step="2">' +
    '<circle id="c-excl-s2" cx="220" cy="100" r="18" fill="#1E293B"/>' +
    '<path id="p-excl-s2" d="M 248 100 L 390 100" fill="none" stroke="#1E293B" stroke-width="3"/>' +
    '<text id="t-excl-s2" x="300" y="150" text-anchor="middle" font-size="16" fill="#1E293B">第 2 步深色图形说明</text>' +
    '</g>' +
    '</svg>';

  // 3) Standalone non-step SVG with intentional opacity="0" bright rect (must NOT trigger false guard)
  const standaloneZeroOpacitySvg =
    '<svg id="svg-standalone-zero" viewBox="0 0 400 120">' +
    '<rect x="40" y="24" width="320" height="72" rx="8" opacity="0" style="fill:var(--marker)"/>' +
    '<text id="t-standalone-zero" x="200" y="66" text-anchor="middle" font-size="16" style="fill:var(--ink)">透明底上正常字</text>' +
    '</svg>';

  const qa = {
    id: 'qa-step-dark',
    at: '2026-12-29T00:00:00Z',
    q: '暗色主题下分步图切步后文字和重叠深色图形是否保持高对比度？',
    a: '',
    blocks: [
      { t: 'text', md: '验证暗色主题下分步图的稳态透明度对比度守卫、互斥步骤色调重算及切回无损还原。' },
      {
        t: 'view',
        kind: 'steps',
        title: '分步亮色节点（含延迟滑入）',
        alt: '两步亮色节点与公式',
        steps: [{ md: '第 1 步展示起点节点。' }, { md: '第 2 步同时呈现无延迟与延迟滑入的亮色节点。' }],
        svg: stepBrightNodesSvg,
      },
      {
        t: 'view',
        kind: 'steps',
        title: '互斥步骤重叠图形',
        alt: '第 1 步亮块与第 2 步深色图形互斥重叠',
        steps: [{ md: '第 1 步展示亮黄底块。' }, { md: '第 2 步隐藏第 1 步并在同位置展示深色图形与文字。' }],
        svg: stepMutuallyExclusiveSvg,
      },
      {
        t: 'view',
        kind: 'draw',
        title: '独立图故意透明矩形语义',
        alt: '显式 opacity=0 矩形不应误触发文字变色',
        svg: standaloneZeroOpacitySvg,
      },
    ],
  };
  fs.writeFileSync(path.join(topicDir, 'data', 'qa', 'qa-step-dark.json'), JSON.stringify(qa, null, 2));

  const port = await getFreePort();
  const cdpPort = await getFreePort();
  const base = `http://127.0.0.1:${port}`;
  const srv = spawn(process.execPath, [path.join(HERE, 'serve.mjs'), 'run'], {
    env: { ...process.env, VIBE_LEARNING_HOME: tmpHome, VIBE_LEARNING_PORT: String(port) },
    stdio: 'ignore',
  });
  const chrome = spawn(CHROME, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${chromeProfile}`,
    '--window-size=1280,900',
    'about:blank',
  ], { stdio: 'ignore' });

  let ws = null;
  t.after(async () => {
    try { ws?.close(); } catch { /* ignore */ }
    for (const proc of [chrome, srv]) {
      if (proc.exitCode === null && proc.signalCode === null) {
        try { proc.kill('SIGTERM'); } catch { /* ignore */ }
        await new Promise((resolve) => {
          const timer = setTimeout(() => {
            try { proc.kill('SIGKILL'); } catch { /* ignore */ }
            resolve();
          }, 2000);
          proc.once('exit', () => { clearTimeout(timer); resolve(); });
        });
      }
    }
    try { fs.rmSync(chromeProfile, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 }); } catch { /* ignore */ }
    try { fs.rmSync(tmpHome, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 }); } catch { /* ignore */ }
  });

  let ready = false;
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${base}/__vl`);
      if (r.ok) { ready = true; break; }
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(ready, 'serve.mjs did not become ready');

  const cdp = await connectCdp(chrome, cdpPort);
  ws = cdp.ws;
  await cdp.send('Page.enable');
  // Pre-seed onboarding flags so tour overlay does not interfere with clicks
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `localStorage.setItem('vl-tour-learn', '1'); localStorage.setItem('vl-tour-home', '1');`,
  });

  // 1. Load page in DARK mode
  await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
  await cdp.send('Page.navigate', { url: `${base}/step-dark-topic/` });
  for (let i = 0; i < 80; i++) {
    const done = await cdp.evalJs(`Boolean(
      document.querySelector('.st.layer .st-pic svg foreignObject.vlm-fo.f-step2-causes .katex') &&
      document.querySelectorAll('.st.layer').length >= 2 &&
      document.querySelector('[id$="t-standalone-zero"]')
    )`);
    if (done) break;
    await new Promise((r) => setTimeout(r, 100));
  }

  const measureAll = async () => cdp.evalJs(`(() => {
    const parseRgb = (s) => {
      const m = /rgba?\\(\\s*([0-9.]+)\\s*,\\s*([0-9.]+)\\s*,\\s*([0-9.]+)/i.exec(s || '');
      if (m) return { r: +m[1], g: +m[2], b: +m[3] };
      const h = /^#([0-9a-f]{6})$/i.exec((s || '').trim());
      return h ? { r: parseInt(h[1].slice(0, 2), 16), g: parseInt(h[1].slice(2, 4), 16), b: parseInt(h[1].slice(4, 6), 16) } : null;
    };
    const lum = (c) => {
      const lin = (v) => { const s = v / 255; return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); };
      return 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
    };
    const cr = (c1, c2) => {
      const l1 = lum(c1), l2 = lum(c2);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };

    const sheetBg = parseRgb(getComputedStyle(document.documentElement).getPropertyValue('--sheet'));
    const sts = [...document.querySelectorAll('.st.layer')];
    const svgBright = sts[0].querySelector('.st-pic .dw > svg');
    const svgExcl = sts[1].querySelector('.st-pic .dw > svg');
    const tStandalone = document.querySelector('[id$="t-standalone-zero"]');

    const rMarker = svgBright.querySelector('[id$="r-step2-marker"]');
    const tMarker = svgBright.querySelector('[id$="t-step2-marker"]');
    const fMarkerBox = svgBright.querySelector('foreignObject.vlm-fo.f-step2-marker .vlm-box');
    const rCauses = svgBright.querySelector('[id$="r-step2-causes"]');
    const tCauses = svgBright.querySelector('[id$="t-step2-causes"]');
    const fCausesBox = svgBright.querySelector('foreignObject.vlm-fo.f-step2-causes .vlm-box');
    const gDelay = svgBright.querySelector('[id$="g-step2-delay"]');

    const markerBg = parseRgb(getComputedStyle(rMarker).fill);
    const causesBg = parseRgb(getComputedStyle(rCauses).fill);

    const rExclS1 = svgExcl.querySelector('[id$="r-excl-s1"]');
    const tExclS1 = svgExcl.querySelector('[id$="t-excl-s1"]');
    const cExclS2 = svgExcl.querySelector('[id$="c-excl-s2"]');
    const pExclS2 = svgExcl.querySelector('[id$="p-excl-s2"]');
    const tExclS2 = svgExcl.querySelector('[id$="t-excl-s2"]');

    const exclS1Bg = parseRgb(getComputedStyle(rExclS1).fill);

    return {
      standaloneGuarded: tStandalone.hasAttribute('data-vl-contrast-guard'),
      bright: {
        delayComputedOpacity: parseFloat(getComputedStyle(gDelay).opacity),
        tMarkerGuard: tMarker.getAttribute('data-vl-contrast-guard'),
        fMarkerGuard: fMarkerBox.getAttribute('data-vl-contrast-guard'),
        tCausesGuard: tCauses.getAttribute('data-vl-contrast-guard'),
        fCausesGuard: fCausesBox.getAttribute('data-vl-contrast-guard'),
        tMarkerCr: cr(parseRgb(getComputedStyle(tMarker).fill), markerBg),
        fMarkerCr: cr(parseRgb(getComputedStyle(fMarkerBox).color), markerBg),
        tCausesCr: cr(parseRgb(getComputedStyle(tCauses).fill), causesBg),
        fCausesCr: cr(parseRgb(getComputedStyle(fCausesBox).color), causesBg),
        guardCount: svgBright.querySelectorAll('[data-vl-contrast-guard]').length,
        origFillCount: svgBright.querySelectorAll('[data-vl-orig-fill]').length,
        origColorCount: svgBright.querySelectorAll('[data-vl-orig-color]').length,
      },
      excl: {
        vlToned: svgExcl.dataset.vlToned || null,
        vlToneStep: svgExcl.dataset.vlToneStep ?? null,
        s1Tone: rExclS1.getAttribute('data-vl-tone'),
        tS1Cr: cr(parseRgb(getComputedStyle(tExclS1).fill), exclS1Bg),
        cS2Tone: cExclS2.getAttribute('data-vl-tone'),
        pS2Tone: pExclS2.getAttribute('data-vl-tone'),
        tS2Tone: tExclS2.getAttribute('data-vl-tone'),
        cS2InlineFill: cExclS2.style.fill,
        pS2InlineStroke: pExclS2.style.stroke,
        tS2InlineFill: tExclS2.style.fill,
        cS2AttrFill: cExclS2.getAttribute('fill'),
        pS2AttrStroke: pExclS2.getAttribute('stroke'),
        tS2AttrFill: tExclS2.getAttribute('fill'),
        cS2Cr: cr(parseRgb(getComputedStyle(cExclS2).fill), sheetBg),
        pS2Cr: cr(parseRgb(getComputedStyle(pExclS2).stroke), sheetBg),
        tS2Cr: cr(parseRgb(getComputedStyle(tExclS2).fill), sheetBg),
        toneCount: svgExcl.querySelectorAll('[data-vl-tone]').length,
        guardCount: svgExcl.querySelectorAll('[data-vl-contrast-guard]').length,
      },
    };
  })()`);

  // Verify initial step 1 state & standalone opacity="0" preservation
  const initDark = await measureAll();
  assert.equal(initDark.standaloneGuarded, false, 'Standalone SVG with opacity="0" bright rect must NOT trigger contrast guard');
  assert.equal(initDark.excl.cS2Tone, null, 'Hidden step 2 circle must NOT be toned on step 1');
  assert.equal(initDark.excl.pS2Tone, null, 'Hidden step 2 path must NOT be toned on step 1');
  assert.ok(initDark.excl.tS1Cr >= 4.5, `Step 1 dark text on #FFE07A CR ${initDark.excl.tS1Cr.toFixed(2)} < 4.5`);

  // 2. Click Next on both layered step SVGs (non-silent setStep(st, 1, false)) and measure IMMEDIATELY on first frame!
  const firstFrame = await cdp.evalJs(`new Promise((resolve) => {
    const sts = [...document.querySelectorAll('.st.layer')];
    sts[0].querySelector('[data-stmove="1"]').click();
    sts[1].querySelector('[data-stmove="1"]').click();
    requestAnimationFrame(() => {
      const svgBright = sts[0].querySelector('.st-pic .dw > svg');
      const gDelay = svgBright.querySelector('[id$="g-step2-delay"]');
      resolve({
        delayOpacityAtFirstFrame: parseFloat(getComputedStyle(gDelay).opacity),
        tMarkerGuard: svgBright.querySelector('[id$="t-step2-marker"]').getAttribute('data-vl-contrast-guard'),
        fMarkerGuard: svgBright.querySelector('foreignObject.vlm-fo.f-step2-marker .vlm-box').getAttribute('data-vl-contrast-guard'),
        tCausesGuard: svgBright.querySelector('[id$="t-step2-causes"]').getAttribute('data-vl-contrast-guard'),
        fCausesGuard: svgBright.querySelector('foreignObject.vlm-fo.f-step2-causes .vlm-box').getAttribute('data-vl-contrast-guard'),
      });
    });
  })`);

  assert.ok(firstFrame.delayOpacityAtFirstFrame < 0.2, `Expected delayed slide node to still be near opacity 0 on first frame, got ${firstFrame.delayOpacityAtFirstFrame}`);
  assert.equal(firstFrame.tMarkerGuard, 'var(--marker-ink)', 'First frame: no-delay --marker text must be guarded');
  assert.equal(firstFrame.fMarkerGuard, 'var(--marker-ink)', 'First frame: no-delay --marker KaTeX formula must be guarded');
  assert.equal(firstFrame.tCausesGuard, 'var(--marker-ink)', 'First frame: delayed slide --r-causes text must be guarded');
  assert.equal(firstFrame.fCausesGuard, 'var(--marker-ink)', 'First frame: delayed slide --r-causes KaTeX formula must be guarded');

  // 3. Wait for CSS transitions (120ms delay + 380ms duration) to finish and verify steady-state contrast & tones
  await new Promise((r) => setTimeout(r, 650));
  const step2Dark = await measureAll();
  assert.equal(step2Dark.bright.tMarkerGuard, 'var(--marker-ink)');
  assert.equal(step2Dark.bright.fMarkerGuard, 'var(--marker-ink)');
  assert.equal(step2Dark.bright.tCausesGuard, 'var(--marker-ink)');
  assert.equal(step2Dark.bright.fCausesGuard, 'var(--marker-ink)');
  assert.ok(step2Dark.bright.tMarkerCr >= 4.5, `Step 2 --marker text CR ${step2Dark.bright.tMarkerCr.toFixed(2)} < 4.5`);
  assert.ok(step2Dark.bright.fMarkerCr >= 4.5, `Step 2 --marker KaTeX CR ${step2Dark.bright.fMarkerCr.toFixed(2)} < 4.5`);
  assert.ok(step2Dark.bright.tCausesCr >= 4.5, `Step 2 delayed --r-causes text CR ${step2Dark.bright.tCausesCr.toFixed(2)} < 4.5`);
  assert.ok(step2Dark.bright.fCausesCr >= 4.5, `Step 2 delayed --r-causes KaTeX CR ${step2Dark.bright.fCausesCr.toFixed(2)} < 4.5`);

  // Mutually exclusive step 2 dark shapes & text must be toned and high contrast
  assert.ok(step2Dark.excl.cS2Tone, 'Step 2 overlapping #1E293B circle must be marked with data-vl-tone');
  assert.ok(step2Dark.excl.pS2Tone, 'Step 2 overlapping #1E293B path stroke must be marked with data-vl-tone');
  assert.ok(step2Dark.excl.tS2Tone, 'Step 2 overlapping #1E293B text must be marked with data-vl-tone');
  assert.ok(step2Dark.excl.cS2Cr >= 3.0, `Step 2 circle CR ${step2Dark.excl.cS2Cr.toFixed(2)} < 3.0`);
  assert.ok(step2Dark.excl.pS2Cr >= 3.0, `Step 2 path stroke CR ${step2Dark.excl.pS2Cr.toFixed(2)} < 3.0`);
  assert.ok(step2Dark.excl.tS2Cr >= 4.5, `Step 2 text CR ${step2Dark.excl.tS2Cr.toFixed(2)} < 4.5`);

  // 4. Step back from Step 2 to Step 1 -> verify lossless restoration of step 2 tones
  await cdp.evalJs(`(() => {
    const sts = [...document.querySelectorAll('.st.layer')];
    sts[0].querySelector('[data-stmove="-1"]').click();
    sts[1].querySelector('[data-stmove="-1"]').click();
  })()`);
  await new Promise((r) => setTimeout(r, 150));
  const backToStep1 = await measureAll();
  assert.equal(backToStep1.excl.cS2Tone, null, 'Stepping back to step 1 must remove data-vl-tone from step 2 circle');
  assert.equal(backToStep1.excl.pS2Tone, null, 'Stepping back to step 1 must remove data-vl-tone from step 2 path');
  assert.equal(backToStep1.excl.tS2Tone, null, 'Stepping back to step 1 must remove data-vl-tone from step 2 text');
  assert.equal(backToStep1.excl.cS2InlineFill, '', 'Step 2 circle inline fill must be cleanly removed on step 1');
  assert.equal(backToStep1.excl.pS2InlineStroke, '', 'Step 2 path inline stroke must be cleanly removed on step 1');
  assert.equal(backToStep1.excl.tS2InlineFill, '', 'Step 2 text inline fill must be cleanly removed on step 1');
  assert.equal(backToStep1.excl.cS2AttrFill, '#1E293B');
  assert.equal(backToStep1.excl.pS2AttrStroke, '#1E293B');
  assert.equal(backToStep1.excl.tS2AttrFill, '#1E293B');

  // 5. Advance back to Step 2, switch Dark -> Light -> Dark and verify complete lossless restoration
  await cdp.evalJs(`(() => {
    const sts = [...document.querySelectorAll('.st.layer')];
    sts[0].querySelector('[data-stmove="1"]').click();
    sts[1].querySelector('[data-stmove="1"]').click();
  })()`);
  await new Promise((r) => setTimeout(r, 150));

  await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
  await new Promise((r) => setTimeout(r, 150));
  const step2Light = await measureAll();
  assert.equal(step2Light.bright.guardCount, 0, 'Light switch must remove all contrast guards on step SVG');
  assert.equal(step2Light.bright.origFillCount, 0);
  assert.equal(step2Light.bright.origColorCount, 0);
  assert.equal(step2Light.excl.vlToned, null, 'Light switch must remove data-vl-toned');
  assert.equal(step2Light.excl.vlToneStep, null, 'Light switch must remove data-vl-tone-step');
  assert.equal(step2Light.excl.toneCount, 0, 'Light switch must remove all data-vl-tone attributes');
  assert.equal(step2Light.excl.cS2InlineFill, '');
  assert.equal(step2Light.excl.pS2InlineStroke, '');
  assert.equal(step2Light.excl.tS2InlineFill, '');

  await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
  await new Promise((r) => setTimeout(r, 150));
  const step2DarkAgain = await measureAll();
  assert.equal(step2DarkAgain.bright.tMarkerGuard, 'var(--marker-ink)');
  assert.equal(step2DarkAgain.bright.fMarkerGuard, 'var(--marker-ink)');
  assert.equal(step2DarkAgain.bright.tCausesGuard, 'var(--marker-ink)');
  assert.equal(step2DarkAgain.bright.fCausesGuard, 'var(--marker-ink)');
  assert.ok(step2DarkAgain.excl.cS2Tone && step2DarkAgain.excl.pS2Tone && step2DarkAgain.excl.tS2Tone);
  assert.ok(step2DarkAgain.excl.cS2Cr >= 3.0 && step2DarkAgain.excl.pS2Cr >= 3.0 && step2DarkAgain.excl.tS2Cr >= 4.5);
});

test('SVG contrast gate semantics: unclosed filled <path>, invisible fill="none"/alpha=0 <text>/<tspan>, and fill="currentColor"', () => {
  // 1. Unclosed filled <path> (omitting Z) with hardcoded #ffffff and highlight var(--accent) must match explicit-Z rejection
  const unclosedWhitePath =
    '<svg viewBox="0 0 400 140">' +
    '<path d="M 40 30 H 220 V 100 H 40" fill="#ffffff"/>' +
    '<text x="130" y="70" text-anchor="middle" style="fill:var(--ink)">无Z白底</text>' +
    '<line x1="220" y1="65" x2="320" y2="65" style="stroke:var(--ink-2)"/>' +
    '</svg>';
  const closedWhitePath = unclosedWhitePath.replace('V 100 H 40"', 'V 100 H 40 Z"');
  const rUnclosedWhite = validateSvgMarkup(unclosedWhitePath);
  const rClosedWhite = validateSvgMarkup(closedWhitePath);
  assert.equal(rUnclosedWhite.ok, false);
  assert.equal(rUnclosedWhite.gates.svg_highlight_contrast, false);
  assert.ok(rUnclosedWhite.metrics.highlightInkMismatches >= 1);
  assert.equal(rUnclosedWhite.ok, rClosedWhite.ok);
  assert.equal(rUnclosedWhite.metrics.highlightInkMismatches, rClosedWhite.metrics.highlightInkMismatches);

  const unclosedAccentPath =
    '<svg viewBox="0 0 400 140">' +
    '<path d="M 40 30 H 220 V 100 H 40" style="fill:var(--accent)"/>' +
    '<text x="130" y="70" text-anchor="middle" style="fill:var(--ink)">无Z高亮</text>' +
    '<line x1="220" y1="65" x2="320" y2="65" style="stroke:var(--ink-2)"/>' +
    '</svg>';
  const closedAccentPath = unclosedAccentPath.replace('V 100 H 40"', 'V 100 H 40 Z"');
  const rUnclosedAccent = validateSvgMarkup(unclosedAccentPath);
  const rClosedAccent = validateSvgMarkup(closedAccentPath);
  assert.equal(rUnclosedAccent.ok, false);
  assert.equal(rUnclosedAccent.gates.svg_highlight_contrast, false);
  assert.ok(rUnclosedAccent.metrics.highlightInkMismatches >= 1);
  assert.equal(rUnclosedAccent.ok, rClosedAccent.ok);
  assert.equal(rUnclosedAccent.metrics.highlightInkMismatches, rClosedAccent.metrics.highlightInkMismatches);

  // Degenerate open line and fill="none" wireframe <path> must NOT false-positive
  const degenerateAndStrokeOnlyPaths =
    '<svg viewBox="0 0 400 140">' +
    '<path d="M 40 65 L 180 65 L 320 65" style="fill:var(--accent);stroke:var(--ink-2)"/>' +
    '<path d="M 40 30 H 220 V 100 H 40" fill="none" stroke="var(--rule)"/>' +
    '<text x="130" y="70" text-anchor="middle" style="fill:var(--ink)">正常文字</text>' +
    '</svg>';
  const rDegenerate = validateSvgMarkup(degenerateAndStrokeOnlyPaths);
  assert.equal(rDegenerate.ok, true, rDegenerate.errors.join('; '));
  assert.equal(rDegenerate.metrics.highlightInkMismatches, 0);

  // 2. Non-empty <text> and <tspan> inheriting fill="none" or with zero effective alpha must be rejected with actionable guidance
  const invisibleTextCases = [
    {
      name: '<g fill="none"> inherited by <text>',
      svg:
        '<svg viewBox="0 0 400 140">' +
        '<g fill="none" stroke="var(--rule)">' +
        '<rect x="40" y="30" width="160" height="60" rx="8"/>' +
        '<text x="120" y="66" text-anchor="middle">隐形继承字</text>' +
        '</g>' +
        '<line x1="200" y1="60" x2="300" y2="60" style="stroke:var(--ink-2)"/>' +
        '</svg>',
    },
    {
      name: '<g style="fill:none"> inherited by <tspan>',
      svg:
        '<svg viewBox="0 0 400 140">' +
        '<g style="fill:none;stroke:var(--rule)">' +
        '<rect x="40" y="30" width="160" height="60" rx="8"/>' +
        '<text x="120" y="66" text-anchor="middle"><tspan>隐形段</tspan></text>' +
        '</g>' +
        '<line x1="200" y1="60" x2="300" y2="60" style="stroke:var(--ink-2)"/>' +
        '</svg>',
    },
    {
      name: 'explicit fill-opacity="0" on <text>',
      svg:
        '<svg viewBox="0 0 400 140">' +
        '<rect x="40" y="30" width="160" height="60" rx="8" style="fill:var(--accent-soft)"/>' +
        '<text x="120" y="66" text-anchor="middle" fill-opacity="0" style="fill:var(--ink)">零透明字</text>' +
        '<line x1="200" y1="60" x2="300" y2="60" style="stroke:var(--ink-2)"/>' +
        '</svg>',
    },
  ];
  for (const tc of invisibleTextCases) {
    const res = validateSvgMarkup(tc.svg);
    assert.equal(res.ok, false, `[${tc.name}] must be rejected`);
    assert.equal(res.gates.svg_highlight_contrast, false, `[${tc.name}] must fail svg_highlight_contrast`);
    assert.ok(res.metrics.highlightInkMismatches >= 1, `[${tc.name}] must increment highlightInkMismatches`);
    assert.ok(
      res.errors.some((e) => e.includes('不可见') && e.includes('style="fill:var(--ink)"')),
      `[${tc.name}] expected invisible-text guidance, got: ${res.errors.join('; ')}`,
    );
  }

  // 3. fill="currentColor" maps to --ink: passes on bare canvas and var(--accent-soft), enforces highlight ink on --marker/--accent, and checks dual-theme contrast on low-contrast bg
  const currentColorLegalSvg =
    '<svg viewBox="0 0 480 140">' +
    '<rect x="20" y="30" width="160" height="60" rx="8" style="fill:var(--accent-soft)"/>' +
    '<text x="100" y="66" text-anchor="middle" fill="currentColor">语义底色字</text>' +
    '<text x="320" y="66" text-anchor="middle" style="fill:currentColor">裸画布字</text>' +
    '<line x1="180" y1="60" x2="260" y2="60" style="stroke:var(--ink-2)"/>' +
    '</svg>';
  const rCcLegal = validateSvgMarkup(currentColorLegalSvg);
  assert.equal(rCcLegal.ok, true, rCcLegal.errors.join('; '));
  assert.equal(rCcLegal.gates.svg_highlight_contrast, true);
  assert.equal(rCcLegal.metrics.highlightInkMismatches, 0);

  const currentColorOnMarker =
    '<svg viewBox="0 0 400 140">' +
    '<rect x="40" y="30" width="160" height="60" rx="8" style="fill:var(--marker)"/>' +
    '<text x="120" y="66" text-anchor="middle" fill="currentColor">高亮底电流色</text>' +
    '<line x1="200" y1="60" x2="300" y2="60" style="stroke:var(--ink-2)"/>' +
    '</svg>';
  const rCcMarker = validateSvgMarkup(currentColorOnMarker);
  assert.equal(rCcMarker.ok, false);
  assert.equal(rCcMarker.gates.svg_highlight_contrast, false);
  assert.ok(rCcMarker.errors.some((e) => e.includes('高亮配色不匹配') && e.includes('var(--marker-ink)')), rCcMarker.errors.join('; '));

  const currentColorLowContrast =
    '<svg viewBox="0 0 400 140">' +
    '<rect x="40" y="30" width="160" height="60" rx="8" style="fill:var(--marker);fill-opacity:0.4"/>' +
    '<rect x="40" y="30" width="160" height="60" rx="8" style="fill:var(--marker);fill-opacity:0.4"/>' +
    '<text x="120" y="66" text-anchor="middle" fill="currentColor">低对比叠色</text>' +
    '<line x1="200" y1="60" x2="300" y2="60" style="stroke:var(--ink-2)"/>' +
    '</svg>';
  const rCcLow = validateSvgMarkup(currentColorLowContrast);
  assert.equal(rCcLow.ok, false);
  assert.equal(rCcLow.gates.svg_highlight_contrast, false);
  assert.ok(
    rCcLow.errors.some((e) => e.includes('双主题对比度不足') && !e.includes('硬编码色值') && !e.includes('无法解析双主题对比度')),
    `Expected dual-theme contrast error for currentColor on low-contrast bg, got: ${rCcLow.errors.join('; ')}`,
  );
});
