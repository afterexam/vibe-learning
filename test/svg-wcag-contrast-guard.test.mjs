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
  for (let i = 0; i < 60; i++) {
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

  // Verify WCAG 2.2 large-text (>= 24px / 18pt or bold >= 18.66px / 14pt) 3.0:1 vs normal 4.5:1 threshold
  // Semantic token --r-causes on --paper has light ~4.36:1 (between 3.0 and 4.5) and dark ~8.90:1
  const normalTextOrange =
    '<svg viewBox="0 0 400 140">' +
    '<rect x="40" y="30" width="160" height="60" rx="8" style="fill:var(--paper);stroke:var(--rule)"/>' +
    '<text x="120" y="66" text-anchor="middle" font-size="14" style="fill:var(--r-causes)">常规橙字</text>' +
    '<line x1="200" y1="60" x2="300" y2="60" style="stroke:var(--ink-2)"/>' +
    '</svg>';
  const largeTextOrange = normalTextOrange.replace('font-size="14"', 'font-size="24"');
  const bold19Orange = normalTextOrange.replace('font-size="14"', 'font-size="19" font-weight="bold"');
  assert.equal(validateSvgMarkup(normalTextOrange).gates.svg_highlight_contrast, false);
  assert.equal(validateSvgMarkup(largeTextOrange).gates.svg_highlight_contrast, true);
  assert.equal(validateSvgMarkup(bold19Orange).gates.svg_highlight_contrast, true);
});

test('answer-spec.md and answer-repair.mjs enforce dual-theme safe container/text pairing guardrails', () => {
  const spec = fs.readFileSync(path.join(HERE, 'answer-spec.md'), 'utf8');
  assert.match(spec, /--r-causes/);
  assert.match(spec, /color-mix/);
  assert.match(spec, /渐变/);
  assert.match(spec, /--accent-soft/);
  assert.match(spec, /--marker-ink/);
  assert.match(spec, /--accent-ink/);

  const prompt = buildBlockRepairPrompt({
    question: '演员-评论员架构怎么工作？',
    blockRaw: '{"t":"view","kind":"draw","title":"Actor-Critic","svg":"<svg viewBox=\'0 0 400 140\'><rect x=\'20\' y=\'20\' width=\'120\' height=\'50\' style=\'fill:var(--marker)\'/><text x=\'80\' y=\'50\'>价值网络</text></svg>"}',
    errors: ['双主题对比度不足：文字「价值网络」落在 fill:var(--marker) 矩形 内，文字颜色为 未指定（默认继承 var(--ink)）（浅色 12.69:1 / 深色 1.62:1，要求 ≥ 4.5:1），请改用 style="fill:var(--marker-ink)"'],
  });
  assert.match(prompt, /var\(--marker-ink\)/);
  assert.match(prompt, /var\(--accent-soft\)/);
  assert.match(prompt, /color-mix/);
  assert.match(prompt, /1\.62:1/);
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
      tHardGuarded: tHard.getAttribute('data-vl-contrast-guard'),
      tMarkInkGuarded: tMarkInk.getAttribute('data-vl-contrast-guard'),
      tOkGuarded: tOk.hasAttribute('data-vl-contrast-guard'),
      boxMarkerGuarded: boxMarker.getAttribute('data-vl-contrast-guard'),
      boxBareHardGuarded: boxBareHard.getAttribute('data-vl-contrast-guard'),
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
  assert.equal(darkRes.tHardGuarded, 'var(--ink)', 'Bare-canvas #111111 text must be guarded to var(--ink)');
  assert.equal(darkRes.tMarkInkGuarded, 'var(--ink)', 'Bare-canvas var(--marker-ink) text must be guarded to var(--ink)');
  assert.equal(darkRes.tOkGuarded, false, 'Compliant bare-canvas var(--ink) text must NOT be touched');
  assert.equal(darkRes.boxMarkerGuarded, 'var(--marker-ink)', 'KaTeX sqrt inside --marker box must be guarded to var(--marker-ink)');
  assert.equal(darkRes.boxBareHardGuarded, 'var(--ink)', 'Bare-canvas hardcoded #111111 KaTeX sqrt must be guarded to var(--ink)');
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
  assert.equal(darkRes2.tHardGuarded, 'var(--ink)');
  assert.equal(darkRes2.tMarkInkGuarded, 'var(--ink)');
  assert.equal(darkRes2.boxMarkerGuarded, 'var(--marker-ink)');
  assert.equal(darkRes2.boxBareHardGuarded, 'var(--ink)');
  assert.equal(darkRes2.tOkGuarded, false);
  assert.equal(darkRes2.boxBareOkGuarded, false);
  assert.ok(darkRes2.tHardCr >= 4.5 && darkRes2.tMarkInkCr >= 4.5 && darkRes2.boxMarkerCr >= 4.5 && darkRes2.boxBareHardCr >= 4.5);
});
