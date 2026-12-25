// 回归：共享 vendor/vl-svg.js 与 vendor/vl-svg.css 统一首页（home.html）与学习页（template.html）SVG 渲染与净化管线。
// 覆盖 5 项核心场景：XML 前导头、KaTeX 公式与内部小 svg 保护、文字避让与边界扩框、SMIL 10ms 门禁、data-anim="pulse" 动效与暂停按钮，
// 以及 codeRev()/codeRevAsync() 热更新监听和 window.katex 不可用时的安全降级。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { HERE, codeRev, codeRevAsync } from '../render.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVE = path.join(REPO, 'serve.mjs');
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

async function withCdpPage(url, { width = 1280, height = 900 } = {}, fn) {
  const cdpPort = await getFreePort();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-svg-shared-cdp-'));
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
    const evaluate = async (expression) => {
      const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) {
        throw new Error('Page eval error: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
      }
      return r.result?.value;
    };

    await send('Page.enable');
    await send('Runtime.enable');
    await send('Page.addScriptToEvaluateOnNewDocument', {
      source: `try { localStorage.setItem('vl-tour-home', '1'); localStorage.setItem('vl-tour-learn', '1'); localStorage.removeItem('vl-motion-paused'); } catch {}`,
    });
    await send('Page.navigate', { url });
    await sleep(1200);

    return await fn({ send, evaluate });
  } finally {
    try { ws?.close(); } catch { /* ignore */ }
    if (!chromeExit) {
      try { chromeProc.kill('SIGKILL'); } catch { /* ignore */ }
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 2000);
        chromeProc.once('exit', () => { clearTimeout(timer); resolve(); });
      });
    }
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
    } catch { /* ignore late Chrome subprocess lock on tmp dir */ }
  }
}

async function startServer(t, vlHome) {
  const port = await getFreePort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [SERVE, 'run'], {
    cwd: REPO,
    env: {
      ...process.env,
      VIBE_LEARNING_HOME: vlHome,
      VIBE_LEARNING_PORT: String(port),
      VIBE_LEARNING_DREAM: 'off',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    child.kill('SIGTERM');
    await new Promise((resolve) => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 2000);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
    });
  });
  let ready = false;
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${base}/__vl`);
      if (r.ok) { ready = true; break; }
    } catch { /* retry */ }
    await sleep(100);
  }
  assert.equal(ready, true, 'serve.mjs did not become ready in time');
  return base;
}

const SVG_PROLOG =
  '\uFEFF<?xml version="1.0" encoding="UTF-8"?>\n' +
  '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n' +
  '<!-- leading comment -->\n' +
  '<svg viewBox="0 0 360 140"><defs><linearGradient id="g1"><stop offset="0%" stop-color="#3b82f6"/></linearGradient></defs>' +
  '<rect x="16" y="16" width="328" height="108" rx="10" fill="url(#g1)"/>' +
  '<text x="180" y="76" text-anchor="middle" font-size="16" fill="#fff">XML 前导头正常渲染</text></svg>';

const SVG_KATEX =
  '<svg viewBox="0 0 420 160">' +
  '<rect x="12" y="12" width="396" height="136" rx="10" style="fill:var(--paper);stroke:var(--rule)"/>' +
  '<text x="210" y="64" text-anchor="middle" font-size="16">质能方程 $E = mc^2$</text>' +
  '<text x="210" y="114" text-anchor="middle" font-size="15">模长 $|v| = \\sqrt{x^2 + y^2}$</text>' +
  '</svg>';

const SVG_LAYOUT =
  '<svg viewBox="0 0 300 100">' +
  '<rect x="10" y="10" width="280" height="80" rx="8" style="fill:var(--paper);stroke:var(--rule)"/>' +
  '<text id="t-top" x="150" y="48" text-anchor="middle" font-size="14">第一行标签</text>' +
  '<text id="t-overlap" x="150" y="50" text-anchor="middle" font-size="14">重叠的第二行标签</text>' +
  '<text id="t-overflow" x="260" y="80" font-size="14">超出右边界的很长说明文本</text>' +
  '</svg>';

const SVG_SMIL_GATE =
  '<svg viewBox="0 0 360 120">' +
  '<rect x="10" y="10" width="340" height="100" rx="8" style="fill:var(--paper);stroke:var(--rule)"/>' +
  '<circle id="fast-blink" cx="90" cy="60" r="14" style="fill:var(--accent)">' +
  '<animate attributeName="opacity" values="0;1;0" dur="10ms" repeatCount="indefinite"/>' +
  '</circle>' +
  '<circle id="safe-move" cx="180" cy="60" r="12" style="fill:var(--ok)">' +
  '<animate attributeName="cx" from="180" to="280" dur="1.5s" repeatCount="indefinite"/>' +
  '</circle>' +
  '</svg>';

const SVG_PULSE =
  '<svg viewBox="0 0 360 120">' +
  '<rect x="10" y="10" width="340" height="100" rx="8" style="fill:var(--paper);stroke:var(--rule)"/>' +
  '<circle id="pulse-dot" data-anim="pulse" cx="180" cy="60" r="18" style="fill:var(--accent)"/>' +
  '</svg>';

// ============================================================================
// 1. Static architecture & codeRev() / codeRevAsync() checks
// ============================================================================

test('home.html and template.html share vendor/vl-svg.css & vendor/vl-svg.js without duplicated SVG pipeline', () => {
  const home = fs.readFileSync(path.join(HERE, 'home.html'), 'utf8');
  const tmpl = fs.readFileSync(path.join(HERE, 'template.html'), 'utf8');
  const svgCss = fs.readFileSync(path.join(HERE, 'vendor', 'vl-svg.css'), 'utf8');
  const svgJs = fs.readFileSync(path.join(HERE, 'vendor', 'vl-svg.js'), 'utf8');

  for (const [name, html] of [['home.html', home], ['template.html', tmpl]]) {
    assert.match(html, /href="\/_vendor\/katex\/katex\.min\.css"/, `${name} should load katex.min.css`);
    assert.match(html, /src="\/_vendor\/katex\/katex\.min\.js"/, `${name} should load katex.min.js`);
    assert.match(html, /href="\/_vendor\/vl-svg\.css"/, `${name} should load vl-svg.css`);
    assert.match(html, /src="\/_vendor\/vl-svg\.js"/, `${name} should load vl-svg.js`);
    assert.doesNotMatch(html, /function\s+stripSvgProlog\b/, `${name} must not duplicate stripSvgProlog`);
    assert.doesNotMatch(html, /function\s+parseSmilDurMs\b/, `${name} must not duplicate parseSmilDurMs`);
    assert.doesNotMatch(html, /function\s+svgMath\b/, `${name} must not duplicate svgMath`);
    assert.doesNotMatch(html, /function\s+fitSvgLayout\b/, `${name} must not duplicate fitSvgLayout`);
    assert.doesNotMatch(html, /function\s+resolveTextCollisions\b/, `${name} must not duplicate resolveTextCollisions`);
    assert.doesNotMatch(html, /function\s+fitSvgViewBox\b/, `${name} must not duplicate fitSvgViewBox`);
  }
  assert.doesNotMatch(home, /\.dw\s+svg\s*\{/, 'home.html must use .dw > svg rather than .dw svg');
  assert.match(home, /\.dw\s*>\s*svg\s*\{[^}]*max-height:\s*420px/, 'home.html must keep relaxed max-height: 420px');
  assert.doesNotMatch(svgCss, /\.dw\s+svg\s*\{/, 'vl-svg.css must use .dw > svg rather than .dw svg');
  assert.match(svgCss, /\.dw\s*>\s*svg\s*\{[^}]*overflow:\s*hidden/, 'vl-svg.css must set overflow: hidden on .dw > svg');
  assert.match(svgJs, /parseSmilDurMs/, 'vl-svg.js must implement parseSmilDurMs');
  assert.match(svgJs, /minSmilDurMs/, 'vl-svg.js must enforce minSmilDurMs');
});

test('render.mjs codeRev() and codeRevAsync() track vendor/vl-svg.js and vendor/vl-svg.css', async () => {
  const renderSrc = fs.readFileSync(path.join(HERE, 'render.mjs'), 'utf8');
  assert.match(renderSrc, /codeRev\(\)[\s\S]*?vendor\/vl-svg\.css[\s\S]*?vendor\/vl-svg\.js/);
  assert.match(renderSrc, /codeRevAsync\(\)[\s\S]*?vendor\/vl-svg\.css[\s\S]*?vendor\/vl-svg\.js/);
  const syncRev = codeRev();
  const asyncRev = await codeRevAsync();
  assert.equal(syncRev, asyncRev);
  const jsMtime = fs.statSync(path.join(HERE, 'vendor', 'vl-svg.js')).mtimeMs;
  const cssMtime = fs.statSync(path.join(HERE, 'vendor', 'vl-svg.css')).mtimeMs;
  assert.ok(syncRev >= jsMtime && syncRev >= cssMtime, 'codeRev must be >= mtime of vl-svg.js and vl-svg.css');
});

// ============================================================================
// 2. Headless Chrome E2E verification across all 5 scenarios (home + learning)
// ============================================================================

test('headless Chrome verifies all 5 SVG scenarios on home.html and parity with template.html', { skip: !CHROME }, async (t) => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-svg-shared-e2e-'));
  t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));

  const slug = 'svg-parity-e2e';
  const topicDir = path.join(tmpHome, slug);
  fs.mkdirSync(path.join(topicDir, 'data', 'qa'), { recursive: true });
  fs.writeFileSync(path.join(topicDir, 'topic.json'), JSON.stringify({
    slug,
    title: '共享 SVG 管线回归',
    scope: '验证首页与学习页 5 项 SVG 渲染与安全门禁',
    learner: '测试学习者',
    starters: ['测试'],
  }));

  const models = [
    { key: 'prolog', title: '1. XML 前导头', svg: SVG_PROLOG, at: '2026-12-24T00:05:00Z' },
    { key: 'katex', title: '2. KaTeX 公式', svg: SVG_KATEX, at: '2026-12-24T00:04:00Z' },
    { key: 'layout', title: '3. 文字避让与扩框', svg: SVG_LAYOUT, at: '2026-12-24T00:03:00Z' },
    { key: 'smil', title: '4. SMIL 10ms 门禁', svg: SVG_SMIL_GATE, at: '2026-12-24T00:02:00Z' },
    { key: 'pulse', title: '5. 脉冲动效', svg: SVG_PULSE, at: '2026-12-24T00:01:00Z' },
  ];
  fs.writeFileSync(path.join(topicDir, 'data', 'qa', 'qa-models.json'), JSON.stringify({
    id: 'qa-models',
    at: '2026-12-24T00:01:00Z',
    q: '展示 5 个测试思维模型',
    blocks: models.map((m) => ({
      t: 'view',
      kind: 'draw',
      title: m.title,
      alt: m.title,
      kept: m.at,
      svg: m.svg,
    })),
  }));

  const base = await startServer(t, tmpHome);

  // Verify home.html
  const homeRes = await withCdpPage(`${base}/`, { width: 1280, height: 1000 }, async ({ evaluate }) => {
    return await evaluate(`(async () => {
      await (document.fonts && document.fonts.ready ? document.fonts.ready : Promise.resolve());
      const cards = [...document.querySelectorAll('#mlist .model')];
      const byTitle = (prefix) => cards.find((c) => (c.querySelector('b')?.textContent || '').startsWith(prefix));

      // 1. XML prolog
      const c1 = byTitle('1.');
      const svg1 = c1?.querySelector('.dw > svg');
      const r1 = svg1 ? svg1.getBoundingClientRect() : { width: 0, height: 0 };

      // 2. KaTeX formula & inner svg not blown up
      const c2 = byTitle('2.');
      const svg2 = c2?.querySelector('.dw > svg');
      const r2 = svg2 ? svg2.getBoundingClientRect() : { width: 0, height: 0 };
      const fos2 = svg2 ? [...svg2.querySelectorAll('foreignObject.vlm-fo')] : [];
      const katexNodes2 = svg2 ? svg2.querySelectorAll('.katex').length : 0;
      const innerSvgs2 = svg2 ? [...svg2.querySelectorAll('.katex svg')].map((s) => s.getBoundingClientRect().width) : [];
      const maxInnerSvgW2 = innerSvgs2.length ? Math.max(...innerSvgs2) : 0;

      // 3. Text collision & viewBox expansion + overflow: hidden + no minWidth scrollbar
      const c3 = byTitle('3.');
      const dw3 = c3?.querySelector('.dw');
      const svg3 = c3?.querySelector('.dw > svg');
      const cs3 = svg3 ? getComputedStyle(svg3) : null;
      const vb3 = (svg3?.getAttribute('viewBox') || '').trim().split(/[\\s,]+/).map(Number);
      const tTop = svg3?.querySelector('[id$="t-top"]');
      const tOverlap = svg3?.querySelector('[id$="t-overlap"]');
      const rbTop = tTop?.getBoundingClientRect();
      const rbOv = tOverlap?.getBoundingClientRect();
      const verticalOverlap = rbTop && rbOv ? Math.min(rbTop.bottom, rbOv.bottom) - Math.max(rbTop.top, rbOv.top) : 999;

      // 4. SMIL 10ms gate
      const c4 = byTitle('4.');
      const svg4 = c4?.querySelector('.dw > svg');
      const fastAnim = svg4?.querySelector('[id$="fast-blink"] animate');
      const safeAnim = svg4?.querySelector('[id$="safe-move"] animate');

      // 5. data-anim="pulse" + #btn-motion
      const c5 = byTitle('5.');
      const svg5 = c5?.querySelector('.dw > svg');
      const pulseEl = svg5?.querySelector('[data-anim="pulse"]');
      const btnMotion = document.getElementById('btn-motion');
      const before = {
        btnHidden: btnMotion ? btnMotion.hidden : true,
        pressed: btnMotion ? btnMotion.getAttribute('aria-pressed') : null,
        hasPulseClass: pulseEl ? pulseEl.classList.contains('st-pulse-on') : false,
        animName: pulseEl ? getComputedStyle(pulseEl).animationName : '',
      };
      if (btnMotion) btnMotion.click();
      const after = {
        pressed: btnMotion ? btnMotion.getAttribute('aria-pressed') : null,
        hasPulseClass: pulseEl ? pulseEl.classList.contains('st-pulse-on') : false,
        animName: pulseEl ? getComputedStyle(pulseEl).animationName : '',
      };

      return {
        cardCount: cards.length,
        prolog: { hasSvg: !!svg1, width: r1.width, height: r1.height, fixed: svg1?.dataset.fixed },
        katex: {
          foCount: fos2.length,
          katexCount: katexNodes2,
          outerW: r2.width,
          innerSvgCount: innerSvgs2.length,
          maxInnerSvgW: maxInnerSvgW2,
        },
        layout: {
          overflow: cs3?.overflow,
          maxHeight: cs3?.maxHeight,
          minWidthInline: (svg3?.style.getPropertyValue('--vl-svg-min-w') || svg3?.style.minWidth || '').trim(),
          dwScrollW: dw3?.scrollWidth || 0,
          dwClientW: dw3?.clientWidth || 0,
          vb: vb3,
          overlapTransform: tOverlap?.getAttribute('transform') || '',
          verticalOverlap,
        },
        smil: {
          fastHasDur: fastAnim ? fastAnim.hasAttribute('dur') : null,
          safeDur: safeAnim ? safeAnim.getAttribute('dur') : null,
        },
        pulse: { before, after },
      };
    })()`);
  });

  assert.equal(homeRes.cardCount, 5, 'All 5 kept model cards should render on home.html');

  // 1. XML prolog
  assert.equal(homeRes.prolog.hasSvg, true, 'XML prolog SVG should render in home.html');
  assert.ok(homeRes.prolog.width > 50 && homeRes.prolog.height > 20, `Prolog SVG should be visible: ${JSON.stringify(homeRes.prolog)}`);

  // 2. KaTeX formula
  assert.equal(homeRes.katex.foCount, 2, 'Both formula <text> nodes should become foreignObject.vlm-fo in home.html');
  assert.ok(homeRes.katex.katexCount >= 2, 'KaTeX markup should render in home.html');
  assert.ok(homeRes.katex.innerSvgCount >= 1, 'Square root should produce an internal KaTeX <svg>');
  assert.ok(
    homeRes.katex.maxInnerSvgW < homeRes.katex.outerW * 0.5,
    `KaTeX internal <svg> (${homeRes.katex.maxInnerSvgW}px) must not be stretched to outer SVG width (${homeRes.katex.outerW}px)`,
  );

  // 3. Text collision & viewBox expansion + overflow: hidden + no horizontal scrollbar
  assert.equal(homeRes.layout.overflow, 'hidden', 'home.html .dw > svg computed overflow must be hidden');
  assert.equal(homeRes.layout.maxHeight, '420px', 'home.html .dw > svg must keep relaxed max-height: 420px');
  assert.equal(homeRes.layout.minWidthInline, '', 'home.html card SVG must not enable enforceSvgMinWidth');
  assert.ok(homeRes.layout.dwScrollW <= homeRes.layout.dwClientW + 1, `home.html card .dw must not have horizontal overflow (${homeRes.layout.dwScrollW} vs ${homeRes.layout.dwClientW})`);
  assert.match(homeRes.layout.overlapTransform, /translate\(0,/, 'Overlapping label should be nudged vertically');
  assert.ok(homeRes.layout.verticalOverlap <= 1, `Overlapping labels should no longer overlap vertically (got ${homeRes.layout.verticalOverlap})`);
  assert.ok(homeRes.layout.vb[2] > 300, `Overflowing text should expand viewBox width beyond 300 (got ${homeRes.layout.vb.join(' ')})`);

  // 4. SMIL 10ms gate
  assert.equal(homeRes.smil.fastHasDur, false, 'dur="10ms" must be stripped in home.html');
  assert.equal(homeRes.smil.safeDur, '1.5s', 'dur="1.5s" must be preserved in home.html');

  // 5. data-anim="pulse" + #btn-motion
  assert.equal(homeRes.pulse.before.btnHidden, false, '#btn-motion should be visible when data-anim="pulse" is present');
  assert.equal(homeRes.pulse.before.pressed, 'false');
  assert.equal(homeRes.pulse.before.hasPulseClass, true, 'Pulse element should have .st-pulse-on before pause');
  assert.equal(homeRes.pulse.before.animName, 'st-pulse', 'Pulse element should run st-pulse animation');
  assert.equal(homeRes.pulse.after.pressed, 'true', 'Clicking #btn-motion should set aria-pressed="true"');
  assert.equal(homeRes.pulse.after.hasPulseClass, false, 'Clicking #btn-motion should remove .st-pulse-on');
  assert.equal(homeRes.pulse.after.animName, 'none', 'Clicking #btn-motion should stop st-pulse animation');

  // Also verify learning page (template.html) parity on the same topic
  const learnRes = await withCdpPage(`${base}/${slug}/`, { width: 1280, height: 1000 }, async ({ evaluate }) => {
    return await evaluate(`(async () => {
      await (document.fonts && document.fonts.ready ? document.fonts.ready : Promise.resolve());
      const figs = [...document.querySelectorAll('.view-fig.v-draw')];
      const byTitle = (prefix) => figs.find((f) => (f.querySelector('.vt')?.textContent || '').startsWith(prefix));
      const svg1 = byTitle('1.')?.querySelector('.dw > svg');
      const svg2 = byTitle('2.')?.querySelector('.dw > svg');
      const svg3 = byTitle('3.')?.querySelector('.dw > svg');
      const svg4 = byTitle('4.')?.querySelector('.dw > svg');
      const svg5 = byTitle('5.')?.querySelector('.dw > svg');
      return {
        prologHasSvg: !!svg1,
        katexFos: svg2 ? svg2.querySelectorAll('foreignObject.vlm-fo').length : 0,
        layoutVbW: Number((svg3?.getAttribute('viewBox') || '').trim().split(/[\\s,]+/)[2] || 0),
        layoutHasMinWidth: !!(svg3 && svg3.style.getPropertyValue('--vl-svg-min-w').trim()),
        smilFastHasDur: svg4?.querySelector('[id$="fast-blink"] animate')?.hasAttribute('dur') ?? null,
        smilSafeDur: svg4?.querySelector('[id$="safe-move"] animate')?.getAttribute('dur') ?? null,
        pulseAnimName: svg5?.querySelector('[data-anim="pulse"]') ? getComputedStyle(svg5.querySelector('[data-anim="pulse"]')).animationName : '',
      };
    })()`);
  });

  assert.equal(learnRes.prologHasSvg, true);
  assert.equal(learnRes.katexFos, 2);
  assert.ok(learnRes.layoutVbW > 300);
  assert.equal(learnRes.layoutHasMinWidth, true, 'template.html must still enable enforceSvgMinWidth');
  assert.equal(learnRes.smilFastHasDur, false);
  assert.equal(learnRes.smilSafeDur, '1.5s');
  assert.equal(learnRes.pulseAnimName, 'st-pulse');
});

// ============================================================================
// 3. Offline / no-KaTeX graceful degradation test
// ============================================================================

test('home.html safely degrades without errors when window.katex is unavailable', { skip: !CHROME }, async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-svg-nokatex-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  const homeTpl = fs.readFileSync(path.join(HERE, 'home.html'), 'utf8');
  const vendorHref = pathToFileURL(path.join(HERE, 'vendor')).href + '/';
  const payload = {
    topics: [],
    models: [{
      slug: 'demo',
      project: '演示',
      qa: 'q1',
      thread: '',
      i: 0,
      title: '无 KaTeX 降级',
      alt: '公式降级测试',
      at: '2026-12-24T00:00:00Z',
      svg: SVG_KATEX,
    }],
    page: 1,
  };
  const html = homeTpl
    .replace('<script src="/_vendor/katex/katex.min.js"></script>', '<!-- katex omitted -->')
    .replaceAll('"/_vendor/', '"' + vendorHref)
    .replace('__HOME_JSON__', () => JSON.stringify(payload).replace(/</g, '\\u003c'))
    .replace('<main ', '<script>window.__ERRS = []; window.addEventListener("error", (e) => window.__ERRS.push(String(e.message || e)));</script>\n<main ');
  const file = path.join(tmpRoot, 'home.html');
  fs.writeFileSync(file, html);

  const res = await withCdpPage(pathToFileURL(file).href, { width: 1280, height: 900 }, async ({ evaluate }) => {
    return await evaluate(`(() => {
      const svg = document.querySelector('#mlist .dw > svg');
      return {
        errs: window.__ERRS || [],
        hasKatex: typeof window.katex !== 'undefined',
        hasSvg: !!svg,
        foCount: svg ? svg.querySelectorAll('foreignObject.vlm-fo').length : -1,
        textContent: svg ? svg.textContent : '',
      };
    })()`);
  });

  assert.deepEqual(res.errs, [], 'No runtime errors when window.katex is absent');
  assert.equal(res.hasKatex, false, 'window.katex should be absent in this test');
  assert.equal(res.hasSvg, true, 'SVG should still render without KaTeX');
  assert.equal(res.foCount, 0, 'Should skip foreignObject math replacement when window.katex is absent');
  assert.match(res.textContent, /E = mc\^2/, 'Original text should remain intact');
});

test('home.html initializes declarative SVG motion custom properties and #btn-motion pauses/resumes draw, pulse, and SMIL', { skip: !CHROME }, async (t) => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-home-motion-e2e-'));
  t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));

  const slug = 'home-motion-e2e';
  const topicDir = path.join(tmpHome, slug);
  fs.mkdirSync(path.join(topicDir, 'data', 'qa'), { recursive: true });
  fs.writeFileSync(path.join(topicDir, 'topic.json'), JSON.stringify({
    slug,
    title: '首页声明式动效回归',
    scope: '验证首页收藏思维模型的 --st-* 变量初始化与暂停按钮联动',
    learner: '测试学习者',
    starters: ['测试'],
  }));

  const svgDecl = '<svg viewBox="0 0 420 180">' +
    '<path data-role="hm-draw" data-anim="draw" data-delay="100ms" data-dur="1200ms" stroke-dasharray="6 4" d="M20 35 L220 35" style="fill:none;stroke:var(--accent);stroke-width:3"/>' +
    '<g data-role="hm-slide" data-anim="slide" data-from="left"><rect x="20" y="65" width="90" height="36" rx="6" style="fill:var(--accent-soft)"/></g>' +
    '<g data-role="hm-scale" data-anim="scale" data-from="0.75"><rect x="130" y="65" width="90" height="36" rx="6" style="fill:var(--sheet)"/></g>' +
    '<g data-role="hm-rotate" data-anim="rotate" data-from="-15"><rect x="240" y="65" width="90" height="36" rx="6" style="fill:var(--marker)"/></g>' +
    '<circle data-role="hm-pulse" data-anim="pulse" cx="370" cy="83" r="14" style="fill:var(--ok)"/>' +
    '<circle data-role="hm-smil" cx="60" cy="140" r="10" style="fill:var(--accent)"><animate attributeName="cx" from="60" to="320" dur="2s" repeatCount="indefinite"/></circle>' +
    '</svg>';

  fs.writeFileSync(path.join(topicDir, 'data', 'qa', 'qa-home-motion.json'), JSON.stringify({
    id: 'qa-home-motion',
    at: '2026-12-24T00:01:00Z',
    q: '首页声明式动效思维模型',
    blocks: [{
      t: 'view',
      kind: 'draw',
      title: '声明式动效模型',
      alt: '包含 draw/slide/scale/rotate/pulse/SMIL 的思维模型',
      kept: '2026-12-24T00:05:00Z',
      svg: svgDecl,
    }],
  }));

  const base = await startServer(t, tmpHome);
  const res = await withCdpPage(`${base}/`, { width: 1280, height: 900 }, async ({ evaluate }) => {
    return await evaluate(`(() => {
      const card = document.querySelector('#mlist .model');
      const svg = card && card.querySelector('.dw > svg');
      const q = (role) => card && card.querySelector('[data-role="' + role + '"]');
      const drawEl = q('hm-draw');
      const slideEl = q('hm-slide');
      const scaleEl = q('hm-scale');
      const rotateEl = q('hm-rotate');
      const pulseEl = q('hm-pulse');
      const btn = document.getElementById('btn-motion');

      const vars = {
        len: parseFloat(drawEl.style.getPropertyValue('--st-len')),
        delay: drawEl.style.getPropertyValue('--st-delay'),
        dur: drawEl.style.getPropertyValue('--st-dur'),
        dx: slideEl.style.getPropertyValue('--st-dx'),
        dy: slideEl.style.getPropertyValue('--st-dy'),
        scale: scaleEl.style.getPropertyValue('--st-scale'),
        rot: rotateEl.style.getPropertyValue('--st-rot'),
      };
      const before = {
        btnHidden: btn.hidden,
        pressed: btn.getAttribute('aria-pressed'),
        pulseOn: pulseEl.classList.contains('st-pulse-on'),
        pulseAnim: getComputedStyle(pulseEl).animationName,
        smilPaused: typeof svg.animationsPaused === 'function' ? svg.animationsPaused() : null,
      };

      // Force draw active then click pause to verify mid-draw pause clears .st-draw and disables transitions
      drawEl.classList.add('st-draw');
      btn.click();
      const paused = {
        pressed: btn.getAttribute('aria-pressed'),
        rootPaused: document.documentElement.classList.contains('vl-motion-paused'),
        hasDraw: drawEl.classList.contains('st-draw'),
        dashArray: getComputedStyle(drawEl).strokeDasharray,
        slideTransDur: getComputedStyle(slideEl).transitionDuration,
        pulseOn: pulseEl.classList.contains('st-pulse-on'),
        pulseAnim: getComputedStyle(pulseEl).animationName,
        smilPaused: typeof svg.animationsPaused === 'function' ? svg.animationsPaused() : null,
      };

      btn.click();
      const resumed = {
        pressed: btn.getAttribute('aria-pressed'),
        rootPaused: document.documentElement.classList.contains('vl-motion-paused'),
        pulseOn: pulseEl.classList.contains('st-pulse-on'),
        pulseAnim: getComputedStyle(pulseEl).animationName,
        smilPaused: typeof svg.animationsPaused === 'function' ? svg.animationsPaused() : null,
      };

      return { vars, before, paused, resumed };
    })()`);
  });

  assert.ok(res.vars.len >= 200, `expected --st-len >= 200, got ${res.vars.len}`);
  assert.equal(res.vars.delay, '100ms');
  assert.equal(res.vars.dur, '1200ms');
  assert.equal(res.vars.dx, '-24px');
  assert.equal(res.vars.dy, '0px');
  assert.equal(res.vars.scale, '0.75');
  assert.equal(res.vars.rot, '-15deg');

  assert.equal(res.before.btnHidden, false);
  assert.equal(res.before.pressed, 'false');
  assert.equal(res.before.pulseOn, true);
  assert.equal(res.before.pulseAnim, 'st-pulse');
  assert.equal(res.before.smilPaused, false);

  assert.equal(res.paused.pressed, 'true');
  assert.equal(res.paused.rootPaused, true);
  assert.equal(res.paused.hasDraw, false, 'pausing motion on home must clear .st-draw');
  assert.equal(res.paused.dashArray, '6px, 4px', 'pausing motion on home must restore dashed stroke-dasharray');
  assert.equal(res.paused.slideTransDur, '0s', 'pausing motion must disable declarative transitions');
  assert.equal(res.paused.pulseOn, false);
  assert.equal(res.paused.pulseAnim, 'none');
  assert.equal(res.paused.smilPaused, true);

  assert.equal(res.resumed.pressed, 'false');
  assert.equal(res.resumed.rootPaused, false);
  assert.equal(res.resumed.pulseOn, true);
  assert.equal(res.resumed.pulseAnim, 'st-pulse');
  assert.equal(res.resumed.smilPaused, false);
});
