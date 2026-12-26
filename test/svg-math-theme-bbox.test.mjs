// 回归：SVG 内嵌 KaTeX 公式（foreignObject.vlm-fo）在深浅色模式动态切换时必须实时同步主题颜色与对比度，
// 且按实测包围盒紧缩 foreignObject，使 start/middle/end 对齐公式在 scale/rotate/pulse 动效期间围绕自身中心变换。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { renderTopic, HERE } from '../render.mjs';

const CHROME = process.env.CHROME || [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].find((p) => fs.existsSync(p));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function parseRgb(str) {
  const m = String(str || '').match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
  if (!m) return null;
  return [+m[1], +m[2], +m[3]];
}

function relLuminance([r, g, b]) {
  const f = (c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

function contrastRatio(c1, c2) {
  const l1 = relLuminance(c1);
  const l2 = relLuminance(c2);
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}

function buildHtml(tmpRoot, qas) {
  const topicDir = path.join(tmpRoot, 'math-theme-bbox');
  fs.mkdirSync(path.join(topicDir, 'data', 'qa'), { recursive: true });
  fs.writeFileSync(path.join(topicDir, 'topic.json'), JSON.stringify({
    slug: 'math-theme-bbox',
    title: '公式主题与包围盒回归',
    scope: '测试主题切换与动效中心',
    learner: '测试',
    starters: ['测试'],
  }));
  const baseHtml = renderTopic(topicDir).replaceAll('"/_vendor/', '"' + pathToFileURL(path.join(HERE, 'vendor')).href + '/');
  const probe = `<style>.vl-test-rule-accent { fill: var(--accent); }</style>
<script>
try { localStorage.setItem('vl-tour-learn', '1'); localStorage.setItem('vl-tour-home', '1'); } catch {}
window.__VL_DATA = ${JSON.stringify({ qa: qas }).replace(/</g, '\\u003c')};
</script>`;
  const file = path.join(tmpRoot, 'index.html');
  fs.writeFileSync(file, baseHtml.replace('<div class="app"', probe + '\n<div class="app"'));
  return file;
}

async function withCdpPage(url, { width = 1280, height = 900 } = {}, fn) {
  const cdpPort = await getFreePort();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-cdp-prof-'));
  const chromeProc = spawn(CHROME, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${userDataDir}`,
    `--window-size=${width},${height}`,
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });

  let chromeStderr = '';
  chromeProc.stderr?.on('data', (chunk) => {
    chromeStderr = (chromeStderr + chunk.toString('utf8')).slice(-4096);
  });
  let chromeExit = null;
  chromeProc.once('exit', (code, signal) => { chromeExit = { code, signal }; });

  let ws = null;
  try {
    const deadline = Date.now() + 30000;
    let wsUrl = null;
    let lastErr = '';
    while (Date.now() < deadline) {
      if (chromeExit) throw new Error(`Chrome exited early (${JSON.stringify(chromeExit)}): ${chromeStderr}`);
      try {
        const res = await fetch(`http://127.0.0.1:${cdpPort}/json`, { signal: AbortSignal.timeout(2000) });
        if (res.ok) {
          const tabs = await res.json();
          const page = Array.isArray(tabs)
            ? tabs.find((t) => t && t.type === 'page' && typeof t.webSocketDebuggerUrl === 'string' && t.webSocketDebuggerUrl)
            : null;
          if (page) { wsUrl = page.webSocketDebuggerUrl; break; }
          lastErr = 'no page target';
        }
      } catch (e) { lastErr = e?.message || String(e); }
      await sleep(150);
    }
    if (!wsUrl) throw new Error(`Timed out waiting for Chrome CDP: ${lastErr}\n${chromeStderr}`);

    ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', (err) => reject(new Error(`CDP WS error: ${err?.message || err}`)), { once: true });
    });

    let cid = 0;
    const pend = new Map();
    ws.addEventListener('message', (m) => {
      const o = JSON.parse(m.data);
      if (o.id && pend.has(o.id)) { pend.get(o.id)(o.result); pend.delete(o.id); }
    });
    const send = (method, params = {}) => new Promise((r) => {
      const i = ++cid;
      pend.set(i, r);
      ws.send(JSON.stringify({ id: i, method, params }));
    });
    const ev = async (expr) => {
      const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
      if (r?.exceptionDetails) throw new Error('Browser error: ' + JSON.stringify(r.exceptionDetails));
      return r?.result?.value;
    };

    await send('Page.enable');
    await send('Runtime.enable');
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 500 });
    await send('Page.navigate', { url });

    // Wait for KaTeX foreignObjects to render and fonts to settle
    for (let i = 0; i < 60; i++) {
      const ready = await ev(`(async () => {
        if (document.readyState !== 'complete') return false;
        if (!document.querySelector('foreignObject.vlm-fo .katex')) return false;
        if (document.fonts && document.fonts.ready) await document.fonts.ready;
        return true;
      })()`);
      if (ready) break;
      await sleep(100);
    }
    await sleep(250);

    return await fn({ send, ev });
  } finally {
    try { ws?.close(); } catch {}
    if (!chromeExit) {
      try { chromeProc.kill('SIGKILL'); } catch {}
      await new Promise((r) => {
        const t = setTimeout(r, 1500);
        chromeProc.once('exit', () => { clearTimeout(t); r(); });
      });
    }
    try { fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
  }
}

test('SVG KaTeX formulas track dynamic prefers-color-scheme changes and maintain WCAG AA contrast', { skip: !CHROME }, async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-math-theme-'));
  try {
    const qas = [{
      id: 'qa-theme',
      at: 'Thu 2026-01-01 8:00 AM CST (UTC+08:00)',
      q: '主题动态切换公式对比度',
      blocks: [{
        t: 'view',
        kind: 'draw',
        title: '主题色公式',
        alt: '主题色公式测试图',
        svg: `<svg viewBox="0 0 720 260">
          <rect x="16" y="16" width="688" height="228" rx="10" style="fill:var(--sheet);stroke:var(--rule)"/>
          <text class="ref-ink" x="500" y="55" font-size="16">普通文本</text>
          <text class="ref-accent" x="500" y="105" font-size="16" style="fill:var(--accent)">强调文本</text>
          <text class="ref-ok" x="500" y="155" font-size="16" style="fill:var(--ok)">正确文本</text>
          <text class="f-inherit" x="48" y="55" font-size="16">$E = mc^2$</text>
          <text class="f-var-ink" x="48" y="105" font-size="16" fill="var(--ink)">$F = ma$</text>
          <text class="f-var-accent" x="48" y="155" font-size="16" style="fill:var(--accent)">$p = mv$</text>
          <g style="fill:var(--ok)"><text class="f-g-ok" x="48" y="205" font-size="16">$W = F \cdot d$</text></g>
          <g style="color:var(--accent)"><text class="f-current" x="260" y="155" font-size="16" fill="currentColor">$a^2 + b^2 = c^2$</text></g>
          <text class="f-rule-accent vl-test-rule-accent" x="260" y="55" font-size="16">$\\nabla \\cdot E = \\frac{\\rho}{\\varepsilon_0}$</text>
          <text class="f-static" x="260" y="205" font-size="16" fill="#b3261e">$c = 3 \times 10^8$</text>
        </svg>`,
      }],
    }];
    const file = buildHtml(tmpRoot, qas);

    const readColors = `(() => {
      const svg = document.querySelector('.dw > svg');
      const sheet = getComputedStyle(document.documentElement).getPropertyValue('--sheet').trim();
      const bgProbe = svg.querySelector('rect');
      const getTextFill = (sel) => getComputedStyle(svg.querySelector(sel)).fill;
      const getFormulaColor = (cls) => {
        const fo = svg.querySelector('foreignObject.vlm-fo.' + cls);
        const box = fo && fo.querySelector('.vlm-box');
        const katex = fo && fo.querySelector('.katex');
        return {
          inline: box ? box.style.color : null,
          boxColor: box ? getComputedStyle(box).color : null,
          katexColor: katex ? getComputedStyle(katex).color : null,
        };
      };
      return {
        sheet,
        bgFill: getComputedStyle(bgProbe).fill,
        refInk: getTextFill('.ref-ink'),
        refAccent: getTextFill('.ref-accent'),
        refOk: getTextFill('.ref-ok'),
        inherit: getFormulaColor('f-inherit'),
        varInk: getFormulaColor('f-var-ink'),
        varAccent: getFormulaColor('f-var-accent'),
        gOk: getFormulaColor('f-g-ok'),
        current: getFormulaColor('f-current'),
        ruleAccent: getFormulaColor('f-rule-accent'),
        staticColor: getFormulaColor('f-static'),
      };
    })()`;

    await withCdpPage(pathToFileURL(file).href, { width: 1280, height: 900 }, async ({ send, ev }) => {
      // 1. Light mode
      await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
      await sleep(100);
      const light = await ev(readColors);

      // 2. Dynamic switch: light -> dark
      await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
      await sleep(100);
      const dark = await ev(readColors);

      // 3. Dynamic switch: dark -> light
      await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
      await sleep(100);
      const backToLight = await ev(readColors);

      // Ensure light and dark themes actually switched
      assert.notEqual(light.refInk, dark.refInk, 'light and dark --ink should differ');
      assert.notEqual(light.refAccent, dark.refAccent, 'light and dark --accent should differ');
      assert.notEqual(light.bgFill, dark.bgFill, 'light and dark --sheet should differ');

      // Verify inline tokens were NOT frozen to static rgb(...)
      assert.equal(light.inherit.inline, 'inherit');
      assert.match(light.varInk.inline, /var\(--ink\)/);
      assert.match(light.varAccent.inline, /var\(--accent\)/);
      assert.match(light.gOk.inline, /var\(--ok\)/);
      assert.match(light.current.inline, /currentcolor/i);
      assert.match(light.ruleAccent.inline, /var\(--accent\)/);

      for (const [label, snap] of [['light', light], ['dark', dark], ['backToLight', backToLight]]) {
        const bgRgb = parseRgb(snap.bgFill);
        assert.ok(bgRgb, `${label}: valid bg rgb`);

        assert.equal(snap.inherit.katexColor, snap.refInk, `${label}: default inherited formula matches --ink`);
        assert.equal(snap.varInk.katexColor, snap.refInk, `${label}: fill="var(--ink)" formula matches --ink`);
        assert.equal(snap.varAccent.katexColor, snap.refAccent, `${label}: style="fill:var(--accent)" formula matches --accent`);
        assert.equal(snap.gOk.katexColor, snap.refOk, `${label}: ancestor <g style="fill:var(--ok)"> formula matches --ok`);
        assert.equal(snap.current.katexColor, snap.refAccent, `${label}: fill="currentColor" formula matches --accent`);
        assert.equal(snap.ruleAccent.katexColor, snap.refAccent, `${label}: CSS class rule fill:var(--accent) formula matches --accent`);
        if (label === 'dark') {
          const staticRgb = parseRgb(snap.staticColor.katexColor);
          assert.ok(staticRgb[0] > staticRgb[1] + 60 && staticRgb[0] > staticRgb[2] + 60, `${label}: static #b3261e formula stays red, only lighter, got ${snap.staticColor.katexColor}`);
          const staticCr = contrastRatio(staticRgb, bgRgb);
          assert.ok(staticCr >= 4.5, `${label}.staticColor: guarded contrast ratio ${staticCr.toFixed(2)}:1 should be >= 4.5:1`);
        } else {
          assert.equal(snap.staticColor.katexColor, 'rgb(179, 38, 30)', `${label}: explicit static color stays #b3261e`);
        }

        for (const key of ['inherit', 'varInk', 'varAccent', 'gOk', 'current', 'ruleAccent']) {
          const fgRgb = parseRgb(snap[key].katexColor);
          assert.ok(fgRgb, `${label}.${key}: valid fg rgb`);
          const cr = contrastRatio(fgRgb, bgRgb);
          assert.ok(cr >= 4.5, `${label}.${key}: contrast ratio ${cr.toFixed(2)}:1 should be >= 4.5:1`);
        }
      }
    });
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Tightened foreignObject keeps scale/rotate/pulse transform center drift <= 1 SVG unit for start/middle/end and hidden .st-off layers', { skip: !CHROME }, async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-math-bbox-'));
  try {
    const qas = [
      {
        id: 'qa-anim-pivot',
        at: 'Thu 2026-01-01 8:00 AM CST (UTC+08:00)',
        q: '动效变换枢轴稳定',
        blocks: [{
          t: 'view',
          kind: 'draw',
          title: '九宫格动效枢轴',
          alt: '九宫格动效公式测试',
          svg: `<svg viewBox="0 0 720 260">
            <rect x="10" y="10" width="700" height="240" rx="8" style="fill:var(--accent-soft);stroke:var(--accent)"/>
            <text class="a-start-scale" x="50" y="65" text-anchor="start" data-anim="scale" font-size="16">$f(x) = x^2 + 1$</text>
            <text class="a-middle-scale" x="360" y="65" text-anchor="middle" data-anim="scale" font-size="16">$f(x) = x^2 + 1$</text>
            <text class="a-end-scale" x="670" y="65" text-anchor="end" data-anim="scale" font-size="16">$f(x) = x^2 + 1$</text>
            <text class="a-start-rotate" x="50" y="135" text-anchor="start" data-anim="rotate" font-size="16">$\\frac{a}{b} + c$</text>
            <text class="a-middle-rotate" x="360" y="135" text-anchor="middle" data-anim="rotate" font-size="16">$\\frac{a}{b} + c$</text>
            <text class="a-end-rotate" x="670" y="135" text-anchor="end" data-anim="rotate" font-size="16">$\\frac{a}{b} + c$</text>
            <text class="a-start-pulse" x="50" y="205" text-anchor="start" data-anim="pulse" font-size="16">$\\sqrt{x^2 + y^2}$</text>
            <text class="a-middle-pulse" x="360" y="205" text-anchor="middle" data-anim="pulse" font-size="16">$\\sqrt{x^2 + y^2}$</text>
            <text class="a-end-pulse" x="670" y="205" text-anchor="end" data-anim="pulse" font-size="16">$\\sqrt{x^2 + y^2}$</text>
          </svg>`,
        }],
      },
      {
        id: 'qa-step-hidden',
        at: 'Thu 2026-01-01 8:01 AM CST (UTC+08:00)',
        q: '隐藏分步层延迟校准',
        blocks: [{
          t: 'view',
          kind: 'steps',
          title: '分步公式',
          alt: '两步公式图',
          steps: [{ md: '第一步' }, { md: '第二步' }],
          svg: `<svg viewBox="0 0 720 200">
            <rect x="20" y="20" width="680" height="160" rx="8" style="fill:var(--sheet);stroke:var(--rule)"/>
            <text x="60" y="75" text-anchor="start" font-size="16">第一步：$a + b$</text>
            <text class="step2-formula" data-step="2" data-anim="scale" x="60" y="135" text-anchor="start" font-size="16">第二步：$\\int_0^1 x^2\\,dx = \\frac{1}{3}$</text>
          </svg>`,
        }],
      },
    ];
    const file = buildHtml(tmpRoot, qas);

    await withCdpPage(pathToFileURL(file).href, { width: 1280, height: 900 }, async ({ ev }) => {
      const results = await ev(`(() => {
        const qa1 = document.querySelectorAll('.qa')[0];
        const svg = qa1.querySelector('.dw > svg');
        const vb = svg.getAttribute('viewBox').trim().split(/[\\s,]+/).map(Number);
        const sr = svg.getBoundingClientRect();
        const scale = Math.min(sr.width / vb[2], sr.height / vb[3]);
        const ox = sr.left + (sr.width - vb[2] * scale) / 2 - vb[0] * scale;
        const oy = sr.top + (sr.height - vb[3] * scale) / 2 - vb[1] * scale;
        const centerSvg = (el) => {
          const r = el.getBoundingClientRect();
          return {
            x: ((r.left + r.right) / 2 - ox) / scale,
            y: ((r.top + r.bottom) / 2 - oy) / scale,
          };
        };

        const cases = [];
        const anchors = ['start', 'middle', 'end'];
        const anims = ['scale', 'rotate', 'pulse'];
        for (const anchor of anchors) {
          for (const anim of anims) {
            const cls = 'a-' + anchor + '-' + anim;
            const fo = svg.querySelector('foreignObject.vlm-fo.' + cls);
            const span = fo.querySelector('.vlm');
            // Stop running animations/transitions to measure exact resting center
            fo.style.transition = 'none';
            fo.style.animation = 'none';
            fo.classList.remove('st-off', 'st-replay-reset', 'st-pulse-on');
            void fo.offsetWidth;
            const c0 = centerSvg(span);

            // Apply exact animated transform state (same rules as template.html)
            if (anim === 'scale' || anim === 'rotate') {
              fo.classList.add('st-off');
            } else {
              fo.style.transform = 'scale(1.06)';
            }
            void fo.offsetWidth;
            const c1 = centerSvg(span);

            // Clean up
            fo.classList.remove('st-off');
            fo.style.transform = '';
            const drift = Math.hypot(c1.x - c0.x, c1.y - c0.y);
            cases.push({
              cls,
              foW: parseFloat(fo.getAttribute('width')),
              foH: parseFloat(fo.getAttribute('height')),
              tight: fo.dataset.vlmTight,
              drift,
            });
          }
        }

        // Hidden .st-off step layer test: reset step2 to untightened, click next step, verify tightening & pivot
        const qa2 = document.querySelectorAll('.qa')[1];
        const st = qa2.querySelector('.st.layer');
        const svg2 = st.querySelector('.dw > svg');
        const fo2 = svg2.querySelector('foreignObject.vlm-fo.step2-formula');
        // Simulate formula that was hidden before first tightening
        delete fo2.dataset.vlmTight;
        fo2.setAttribute('width', '1440');
        fo2.querySelector('.vlm-box').style.width = '1440px';
        const step1Off = fo2.classList.contains('st-off');
        st.querySelector('[data-stmove="1"]').click();
        const step2Off = fo2.classList.contains('st-off');
        const step2W = parseFloat(fo2.getAttribute('width'));
        const step2Tight = fo2.dataset.vlmTight;

        const vb2 = svg2.getAttribute('viewBox').trim().split(/[\\s,]+/).map(Number);
        const sr2 = svg2.getBoundingClientRect();
        const sc2 = Math.min(sr2.width / vb2[2], sr2.height / vb2[3]);
        const ox2 = sr2.left + (sr2.width - vb2[2] * sc2) / 2 - vb2[0] * sc2;
        const oy2 = sr2.top + (sr2.height - vb2[3] * sc2) / 2 - vb2[1] * sc2;
        const cSvg2 = (el) => {
          const r = el.getBoundingClientRect();
          return { x: ((r.left + r.right) / 2 - ox2) / sc2, y: ((r.top + r.bottom) / 2 - oy2) / sc2 };
        };
        fo2.style.transition = 'none';
        const span2 = fo2.querySelector('.vlm');
        const s2c0 = cSvg2(span2);
        fo2.classList.add('st-off');
        void fo2.offsetWidth;
        const s2c1 = cSvg2(span2);
        fo2.classList.remove('st-off');
        const step2Drift = Math.hypot(s2c1.x - s2c0.x, s2c1.y - s2c0.y);

        return {
          viewBox: svg.getAttribute('viewBox'),
          cases,
          step: { step1Off, step2Off, step2W, step2Tight, step2Drift },
        };
      })()`);

      assert.equal(results.viewBox, '0 0 720 260', 'viewBox should remain 0 0 720 260');
      assert.equal(results.cases.length, 9);
      for (const c of results.cases) {
        assert.equal(c.tight, '1', `${c.cls} should be marked tightened`);
        assert.ok(c.foW > 20 && c.foW < 300, `${c.cls} width ${c.foW} should be tightly fitted`);
        assert.ok(c.foH > 10 && c.foH < 120, `${c.cls} height ${c.foH} should be tightly fitted`);
        assert.ok(c.drift <= 1.0, `${c.cls} center drift ${c.drift.toFixed(3)} SVG units should be <= 1.0`);
      }

      assert.equal(results.step.step1Off, true, 'step 2 formula starts hidden with .st-off');
      assert.equal(results.step.step2Off, false, 'step 2 formula becomes visible on step 2');
      assert.equal(results.step.step2Tight, '1', 'step 2 formula tightened once visible');
      assert.ok(results.step.step2W < 400, `step 2 formula width ${results.step.step2W} should be tightened`);
      assert.ok(results.step.step2Drift <= 1.0, `step 2 formula center drift ${results.step.step2Drift.toFixed(3)} should be <= 1.0`);
    });
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

for (const width of [390, 1500]) {
  test(`Complex sqrt/frac/vec/multi-line tspan formulas stay unclipped and unblown at ${width}px`, { skip: !CHROME }, async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-math-vp-'));
    try {
      const qas = [{
        id: 'qa-complex',
        at: 'Thu 2026-01-01 8:00 AM CST (UTC+08:00)',
        q: '复杂公式多视口',
        blocks: [{
          t: 'view',
          kind: 'draw',
          title: '复杂公式',
          alt: '根号分式向量与多行公式',
          svg: `<svg viewBox="0 0 720 260">
            <rect x="16" y="16" width="688" height="228" rx="10" style="fill:var(--sheet);stroke:var(--rule)"/>
            <text x="48" y="65" text-anchor="start" font-size="16">模长 $|v| = \\sqrt{x^2 + y^2}$</text>
            <text x="360" y="65" text-anchor="middle" font-size="16">$\\overrightarrow{AB} + \\vec{v}$</text>
            <text x="672" y="65" text-anchor="end" font-size="15">$\\frac{a}{b} = \\frac{\\sqrt{c}}{d}$</text>
            <text x="360" y="150" text-anchor="middle" font-size="15">
              <tspan x="360" dy="0">第一行：$E = mc^2$</tspan>
              <tspan x="360" dy="36">第二行：$p = \\frac{h}{\\lambda}$</tspan>
            </text>
          </svg>`,
        }],
      }];
      const file = buildHtml(tmpRoot, qas);

      await withCdpPage(pathToFileURL(file).href, { width, height: 900 }, async ({ ev }) => {
        const res = await ev(`(() => {
          const svg = document.querySelector('.dw > svg');
          const sr = svg.getBoundingClientRect();
          const fos = [...svg.querySelectorAll('foreignObject.vlm-fo')].map((fo) => {
            const span = fo.querySelector('.vlm');
            const r = span.getBoundingClientRect();
            return {
              tight: fo.dataset.vlmTight,
              w: parseFloat(fo.getAttribute('width')),
              h: parseFloat(fo.getAttribute('height')),
              spanW: span.offsetWidth,
              spanH: span.offsetHeight,
              insideSvg: r.left >= sr.left - 2 && r.right <= sr.right + 2 && r.top >= sr.top - 2 && r.bottom <= sr.bottom + 2,
            };
          });
          return { viewBox: svg.getAttribute('viewBox'), fos };
        })()`);

        assert.equal(res.viewBox, '0 0 720 260', `viewBox at ${width}px should stay 0 0 720 260`);
        assert.equal(res.fos.length, 5, 'all 5 formulas (3 standalone + 2 tspan) rendered');
        for (const fo of res.fos) {
          assert.equal(fo.tight, '1', 'formula tightened');
          assert.ok(fo.w >= fo.spanW && fo.w <= fo.spanW + 8, `fo width ${fo.w} tightly wraps span ${fo.spanW}`);
          assert.ok(fo.h >= fo.spanH && fo.h <= fo.spanH + 8, `fo height ${fo.h} tightly wraps span ${fo.spanH}`);
          assert.ok(fo.spanH < 80, `formula did not wrap unexpectedly (spanH=${fo.spanH})`);
          assert.equal(fo.insideSvg, true, 'formula stays inside SVG bounds without clipping');
        }
      });
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
}

test('Delayed KaTeX font load retightens hidden step layers and invisible SVGs without .vlm-box overflow', { skip: !CHROME }, async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-math-font-delay-'));
  try {
    const topicDir = path.join(tmpRoot, 'math-font-delay');
    fs.mkdirSync(path.join(topicDir, 'data', 'qa'), { recursive: true });
    fs.writeFileSync(path.join(topicDir, 'topic.json'), JSON.stringify({
      slug: 'math-font-delay',
      title: '字体延迟加载分步公式重测',
      scope: '测试备用字体测量后再加载 KaTeX 字体不溢出',
      learner: '测试',
      starters: ['测试'],
    }));

    const qas = [
      {
        id: 'qa-layer-step',
        at: 'Thu 2026-01-01 8:00 AM CST (UTC+08:00)',
        q: 'self-attention 分步图',
        blocks: [{
          t: 'view',
          kind: 'steps',
          title: '自注意力公式',
          alt: '分步展示自注意力公式',
          steps: [{ md: '第一步：准备 Q, K, V' }, { md: '第二步：所有词同时算' }],
          svg: `<svg viewBox="0 0 720 240">
            <rect x="16" y="16" width="688" height="208" rx="8" style="fill:var(--sheet);stroke:var(--rule)"/>
            <g data-step="1">
              <text class="s1-formula" x="360" y="75" text-anchor="middle" font-size="14">第一步：$Q, K, V$</text>
            </g>
            <g data-step="2">
              <text class="s2-formula" x="360" y="155" text-anchor="middle" font-size="14">所有词同时算：$\\text{softmax}(QK^T/\\sqrt{d_k})V$</text>
            </g>
          </svg>`,
        }],
      },
      {
        id: 'qa-frame-step',
        at: 'Thu 2026-01-01 8:01 AM CST (UTC+08:00)',
        q: '多帧分步图不可见 SVG',
        blocks: [{
          t: 'view',
          kind: 'steps',
          title: '多帧公式',
          alt: '多帧分步公式测试',
          steps: [
            {
              md: '第一帧',
              svg: `<svg viewBox="0 0 720 180">
                <text class="f1-formula" x="360" y="90" text-anchor="middle" font-size="14">第一帧：$E = mc^2$</text>
              </svg>`,
            },
            {
              md: '第二帧',
              svg: `<svg viewBox="0 0 720 180">
                <text class="f2-formula" x="360" y="90" text-anchor="middle" font-size="14">所有词同时算：$\\text{softmax}(QK^T/\\sqrt{d_k})V$</text>
              </svg>`,
            },
          ],
        }],
      },
    ];

    const vendorUrl = pathToFileURL(path.join(HERE, 'vendor')).href;
    const katexCssPath = path.join(HERE, 'vendor', 'katex', 'katex.min.css');
    const katexNoFontsCss = fs.readFileSync(katexCssPath, 'utf8').replace(/@font-face\{[^}]*\}/g, '');
    const noFontsCssPath = path.join(tmpRoot, 'katex-no-fonts.css');
    fs.writeFileSync(noFontsCssPath, katexNoFontsCss);

    const fullKatexCssUrl = pathToFileURL(katexCssPath).href;
    const noFontsCssUrl = pathToFileURL(noFontsCssPath).href;

    const baseHtml = renderTopic(topicDir)
      .replace('"/_vendor/katex/katex.min.css"', '"' + noFontsCssUrl + '"')
      .replaceAll('"/_vendor/', '"' + vendorUrl + '/');
    const probe = `<script>
try { localStorage.setItem('vl-tour-learn', '1'); localStorage.setItem('vl-tour-home', '1'); } catch {}
window.__VL_DATA = ${JSON.stringify({ qa: qas }).replace(/</g, '\\u003c')};
</script>`;
    const file = path.join(tmpRoot, 'index.html');
    fs.writeFileSync(file, baseHtml.replace('<div class="app"', probe + '\n<div class="app"'));

    await withCdpPage(pathToFileURL(file).href, { width: 1280, height: 900 }, async ({ ev }) => {
      const res = await ev(`(async () => {
        const layerSt = document.querySelectorAll('.qa')[0].querySelector('.st.layer');
        const fo2 = layerSt.querySelector('foreignObject.vlm-fo.s2-formula');
        const box2 = fo2.querySelector('.vlm-box');
        const span2 = fo2.querySelector('.vlm');

        const frameSt = document.querySelectorAll('.qa')[1].querySelector('.st');
        const frame2El = frameSt.querySelectorAll('.st-frame')[1];
        const frame2Fo = frame2El.querySelector('foreignObject.vlm-fo.f2-formula');
        const frame2Box = frame2Fo.querySelector('.vlm-box');
        // 模拟帧 2 在备用字体阶段曾被量过（标记 vlmTight 且保留较窄旧宽度），且字体加载时其容器处于 display:none（!svgVisible）
        frame2Fo.dataset.vlmTight = '1';
        frame2Fo.setAttribute('width', '180');
        frame2Box.style.width = '180px';
        frame2El.style.display = 'none';

        const beforeFonts = {
          layerStep2Off: !!fo2.closest('.st-off'),
          layerStep2Tight: fo2.dataset.vlmTight,
          layerStep2W: parseFloat(fo2.getAttribute('width')),
          frame2TightBefore: frame2Fo.dataset.vlmTight,
        };

        // 动态加载完整 KaTeX 样式表（含 @font-face），触发字体加载与 loadingdone -> retightenAllMathFOs
        const link = document.createElement('link');
        link.rel = 'stylesheet';
        link.href = ${JSON.stringify(fullKatexCssUrl)};
        await new Promise((resolve, reject) => {
          link.onload = resolve;
          link.onerror = reject;
          document.head.appendChild(link);
        });
        await Promise.all([
          document.fonts.load('14px KaTeX_Main'),
          document.fonts.load('italic 14px KaTeX_Math'),
          document.fonts.load('14px KaTeX_Size1'),
        ]);
        await document.fonts.ready;
        await new Promise((r) => setTimeout(r, 80));

        const afterFontsOnStep1 = {
          layerStep2Off: !!fo2.closest('.st-off'),
          layerStep2ClientW: box2.clientWidth,
          layerStep2ScrollW: box2.scrollWidth,
          layerStep2SpanW: span2.offsetWidth,
          frame2TightCleared: frame2Fo.dataset.vlmTight === undefined,
        };

        // 恢复帧 2 可见并翻到第 2 步
        frame2El.style.display = '';
        layerSt.querySelector('[data-stmove="1"]').click();
        frameSt.querySelector('[data-stmove="1"]').click();
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

        const afterStep2 = {
          layerStep2Off: !!fo2.closest('.st-off'),
          layerStep2Tight: fo2.dataset.vlmTight,
          layerStep2ClientW: box2.clientWidth,
          layerStep2ScrollW: box2.scrollWidth,
          layerStep2SpanW: span2.offsetWidth,
          frame2Tight: frame2Fo.dataset.vlmTight,
          frame2ClientW: frame2Box.clientWidth,
          frame2ScrollW: frame2Box.scrollWidth,
        };

        return { beforeFonts, afterFontsOnStep1, afterStep2 };
      })()`);

      assert.equal(res.beforeFonts.layerStep2Off, true, 'step 2 starts hidden with .st-off');
      assert.equal(res.beforeFonts.layerStep2Tight, '1', 'step 2 was initially measured with fallback font');
      assert.equal(res.beforeFonts.frame2TightBefore, '1', 'frame 2 had stale vlmTight before fonts loaded');

      assert.equal(res.afterFontsOnStep1.layerStep2Off, true, 'step 2 is still hidden on step 1');
      assert.ok(
        res.afterFontsOnStep1.layerStep2ScrollW <= res.afterFontsOnStep1.layerStep2ClientW + 2,
        `step 2 .vlm-box on step 1 should not overflow (scrollWidth=${res.afterFontsOnStep1.layerStep2ScrollW}, clientWidth=${res.afterFontsOnStep1.layerStep2ClientW})`,
      );
      assert.equal(res.afterFontsOnStep1.frame2TightCleared, true, 'invisible frame 2 vlmTight flag should be cleared on font load');

      assert.equal(res.afterStep2.layerStep2Off, false, 'step 2 is visible after advancing');
      assert.equal(res.afterStep2.layerStep2Tight, '1', 'step 2 formula is tightened');
      assert.ok(
        res.afterStep2.layerStep2ScrollW <= res.afterStep2.layerStep2ClientW + 2,
        `step 2 .vlm-box should not overflow after advancing (scrollWidth=${res.afterStep2.layerStep2ScrollW}, clientWidth=${res.afterStep2.layerStep2ClientW})`,
      );
      assert.equal(res.afterStep2.frame2Tight, '1', 'frame 2 formula retightened after becoming visible');
      assert.ok(
        res.afterStep2.frame2ScrollW <= res.afterStep2.frame2ClientW + 2,
        `frame 2 .vlm-box should not overflow after advancing (scrollWidth=${res.afterStep2.frame2ScrollW}, clientWidth=${res.afterStep2.frame2ClientW})`,
      );
    });
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
