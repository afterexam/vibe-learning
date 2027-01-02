import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { codeRev, HERE } from '../render.mjs';

const CHROME = process.env.CHROME || [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].find((p) => fs.existsSync(p));

const SMIL_SVG =
  '<svg viewBox="0 0 600 160">' +
  '<rect x="16" y="16" width="568" height="128" rx="12" style="fill:var(--paper);stroke:var(--rule)"/>' +
  '<path d="M80 80 L500 80" style="fill:none;stroke:var(--accent);stroke-width:3"/>' +
  '<circle cx="80" cy="80" r="9" style="fill:var(--accent)">' +
  '<animate attributeName="cx" from="80" to="500" dur="1.6s" repeatCount="indefinite"/>' +
  '</circle>' +
  '<circle data-anim="pulse" cx="500" cy="80" r="10" style="fill:var(--ok)"/>' +
  '<text x="300" y="128" text-anchor="middle" font-size="14" style="fill:var(--ink-2)">连续流动示意</text>' +
  '</svg>';

const SHORT_SMIL_SVG =
  '<svg viewBox="0 0 400 100">' +
  '<rect x="10" y="10" width="380" height="80" rx="8" style="fill:var(--paper);stroke:var(--rule)"/>' +
  '<circle cx="50" cy="50" r="8" style="fill:var(--accent)">' +
  '<animate attributeName="cx" from="50" to="350" dur="1.5s" repeatCount="2"/>' +
  '</circle>' +
  '</svg>';

const STATIC_SVG =
  '<svg viewBox="0 0 400 100">' +
  '<rect x="10" y="10" width="380" height="80" rx="8" style="fill:var(--paper);stroke:var(--rule)"/>' +
  '<text x="200" y="55" text-anchor="middle" font-size="14" style="fill:var(--ink)">纯静态示意</text>' +
  '</svg>';

const LONG_FINITE_SMIL_SVG =
  '<svg viewBox="0 0 400 100">' +
  '<rect x="10" y="10" width="380" height="80" rx="8" style="fill:var(--paper);stroke:var(--rule)"/>' +
  '<circle cx="50" cy="50" r="8" style="fill:var(--accent)">' +
  '<animate attributeName="cx" from="50" to="350" dur="2s" repeatCount="3"/>' +
  '</circle>' +
  '</svg>';

const STEPPER_PULSE_SVG =
  '<svg viewBox="0 0 420 120">' +
  '<rect x="20" y="20" width="160" height="80" rx="8" style="fill:var(--paper);stroke:var(--rule)"/>' +
  '<circle data-step="1" data-anim="pulse" cx="40" cy="40" r="6" style="fill:var(--accent)"/>' +
  '<g data-step="2"><rect x="240" y="20" width="160" height="80" rx="8" style="fill:var(--paper);stroke:var(--accent)"/></g>' +
  '<circle data-step="2" data-anim="pulse" cx="260" cy="40" r="6" style="fill:var(--ok)"/>' +
  '</svg>';

async function startChromeCdp() {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-cdp-'));
  const chrome = spawn(CHROME, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    'about:blank',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });

  const wsUrl = await new Promise((resolve, reject) => {
    let stderr = '';
    const timer = setTimeout(() => reject(new Error('Chrome CDP startup timeout: ' + stderr)), 15000);
    chrome.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) { clearTimeout(timer); resolve(m[1]); }
    });
    chrome.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited early (${code}): ${stderr}`));
    });
  });

  const baseHttp = wsUrl.replace(/^ws:\/\//, 'http://').replace(/\/devtools\/browser\/.*$/, '');
  const list = await (await fetch(`${baseHttp}/json/list`)).json();
  const pageTarget = list.find((t) => t.type === 'page') || list[0];
  const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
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

  function send(method, params = {}) {
    const id = ++seq;
    ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, 15000);
      pending.set(id, {
        resolve: (r) => { clearTimeout(t); resolve(r); },
        reject: (e) => { clearTimeout(t); reject(e); },
      });
    });
  }

  async function evalJs(expression) {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || JSON.stringify(r.exceptionDetails));
    return r.result ? r.result.value : undefined;
  }

  async function navigate(url) {
    await send('Page.navigate', { url });
    for (let i = 0; i < 60; i++) {
      const ready = await evalJs('document.readyState');
      if (ready === 'complete') break;
      await new Promise((r) => setTimeout(r, 100));
    }
    await new Promise((r) => setTimeout(r, 350));
  }

  return {
    send,
    evalJs,
    navigate,
    async close() {
      try { ws.close(); } catch { /* ignore */ }
      try { chrome.stdout && chrome.stdout.destroy(); } catch { /* ignore */ }
      try { chrome.stderr && chrome.stderr.destroy(); } catch { /* ignore */ }
      try { chrome.kill('SIGKILL'); } catch { /* ignore */ }
      try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch { /* ignore */ }
    },
  };
}

test('codeRev() tracks vendor/vl-a11y.css and vendor/vl-a11y.js', () => {
  const cssPath = path.join(HERE, 'vendor', 'vl-a11y.css');
  const jsPath = path.join(HERE, 'vendor', 'vl-a11y.js');
  assert.ok(fs.existsSync(cssPath), 'vendor/vl-a11y.css should exist');
  assert.ok(fs.existsSync(jsPath), 'vendor/vl-a11y.js should exist');

  const cssMtime = fs.statSync(cssPath).mtimeMs;
  const jsMtime = fs.statSync(jsPath).mtimeMs;
  const rev = codeRev();
  assert.ok(rev >= cssMtime, 'codeRev() should be >= vendor/vl-a11y.css mtime');
  assert.ok(rev >= jsMtime, 'codeRev() should be >= vendor/vl-a11y.js mtime');
});

test('serve.mjs serves /_vendor/vl-a11y.css and /_vendor/vl-a11y.js with HTTP 200 and Cache-Control: no-cache', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-a11y-test-'));
  const port = 4191 + Math.floor(Math.random() * 500);
  const child = spawn(process.execPath, [path.join(HERE, 'serve.mjs'), 'run'], {
    env: { ...process.env, VIBE_LEARNING_HOME: tmpHome, VIBE_LEARNING_PORT: String(port) },
    stdio: 'ignore',
  });
  try {
    let ready = false;
    for (let i = 0; i < 40; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/__vl`);
        if (r.ok) { ready = true; break; }
      } catch { /* wait */ }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(ready, 'serve.mjs did not become ready in time');

    for (const [rel, expectedType] of [
      ['vl-a11y.css', 'text/css'],
      ['vl-a11y.js', 'text/javascript'],
    ]) {
      const r = await fetch(`http://127.0.0.1:${port}/_vendor/${rel}`);
      assert.equal(r.status, 200, `/_vendor/${rel} should return 200`);
      assert.equal(r.headers.get('cache-control'), 'no-cache', `/_vendor/${rel} should have Cache-Control: no-cache`);
      assert.ok((r.headers.get('content-type') || '').includes(expectedType), `/_vendor/${rel} content-type should include ${expectedType}`);
      const body = await r.text();
      assert.ok(body.length > 100, `/_vendor/${rel} should be non-empty`);
    }
  } finally {
    child.kill('SIGTERM');
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('static HTML semantics are preserved across home.html, template.html, and antigravity/app.html', () => {
  const home = fs.readFileSync(path.join(HERE, 'home.html'), 'utf8');
  const tmpl = fs.readFileSync(path.join(HERE, 'template.html'), 'utf8');
  const app = fs.readFileSync(path.join(HERE, 'antigravity', 'app.html'), 'utf8');

  assert.match(home, /href="\/_vendor\/vl-a11y\.css"/);
  assert.match(home, /src="\/_vendor\/vl-a11y\.js"/);
  assert.match(home, /<a class="skip-link" href="#home">/);
  assert.match(home, /<label class="sr-only" for="q">/);
  assert.match(home, /<p class="status" id="status" role="status" aria-live="polite" aria-atomic="true"/);
  assert.match(home, /<h2 class="list-h">我的学习<\/h2>/);
  assert.match(home, /<h2 class="list-h">思维模型<\/h2>/);

  assert.match(tmpl, /href="\/_vendor\/vl-a11y\.css"/);
  assert.match(tmpl, /src="\/_vendor\/vl-a11y\.js"/);
  assert.match(tmpl, /<a class="skip-link" href="#main">/);
  assert.match(tmpl, /<main class="main" id="main" tabindex="-1">/);
  assert.match(tmpl, /<table class="cv-grid">/);
  assert.match(tmpl, /aria-label="' \+ \(count \? '追问这条备注' : '针对选中内容提问'\) \+ '"/);

  assert.doesNotMatch(app, /\/_vendor\//, 'antigravity/app.html must stay standalone without /_vendor/');
  assert.match(app, /<main>/);
  assert.match(app, /id="msg" role="status" aria-live="polite" aria-atomic="true"/);
  assert.match(app, /id="bar" role="status" aria-live="polite" aria-atomic="true"/);

  // SC 2.2.2 & SC 1.4.13 static contracts
  assert.doesNotMatch(home + tmpl, /btn-motion|暂停动画/);
  assert.match(home, /initMotionControl/);
  assert.match(tmpl, /initMotionControl/);
  assert.match(tmpl, /bindTooltips/);
  assert.doesNotMatch(tmpl, /\[data-tip\]:hover::after/, 'pseudo-element [data-tip] tooltip should be replaced by DOM tooltip');

  // SC 1.4.10 Reflow static contracts
  assert.match(home, /\.list\s*\{[^}]*minmax\(\s*min\(\s*100%\s*,\s*240px\s*\)\s*,\s*1fr\s*\)/);
  assert.match(home, /\.mlist\s*\{[^}]*minmax\(\s*min\(\s*100%\s*,\s*460px\s*\)\s*,\s*1fr\s*\)/);
  assert.match(home, /\.model\s*\{[^}]*min-width:\s*0/);
  assert.match(home, /\.model\s+b,\s*\.model\s+span\s*\{[^}]*overflow-wrap:\s*anywhere/);

  // SC 1.4.10 & SC 2.5.8 template.html breadcrumb reflow & .toc-chap target size contracts
  const a11yCss = fs.readFileSync(path.join(HERE, 'vendor', 'vl-a11y.css'), 'utf8');
  assert.match(tmpl, /\.crumbs\s*\{[^}]*flex:\s*1\s+1\s+180px/);
  assert.match(tmpl, /@media\s*\(max-width:\s*640px\)\s*\{[\s\S]*?\.crumbs\s*\{[^}]*flex:\s*1\s+0\s+100%/);
  assert.match(tmpl, /@media\s*\(max-width:\s*640px\)\s*\{[\s\S]*?button\.crumb\s*\{[^}]*min-width:\s*44px[^}]*min-height:\s*28px/);
  assert.match(tmpl, /\.toc-chap\s*\{[^}]*min-height:\s*24px/);
  assert.match(a11yCss, /\.toc-chap\s*\{[^}]*min-height:\s*24px/);
});

test('headless Chrome verifies SC 2.2.2 SMIL motion control (learning + home + live reduced-motion) and SC 1.4.13 tooltips (hoverable, Escape, zoom, mobile, offsets)', { skip: !CHROME }, async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-a11y-e2e-'));
  const slug = 'smil-a11y-demo';
  const topicDir = path.join(tmpHome, slug);
  fs.mkdirSync(path.join(topicDir, 'data', 'qa'), { recursive: true });
  fs.writeFileSync(path.join(topicDir, 'topic.json'), JSON.stringify({
    slug,
    title: 'SMIL 与悬浮提示无障碍测试',
    scope: '验证动效暂停与悬浮提示',
    learner: '测试学习者',
    starters: ['测试问题'],
  }));
  // Root QA with SMIL SVG + text for offset integrity check
  fs.writeFileSync(path.join(topicDir, 'data', 'qa', 'qa1.json'), JSON.stringify({
    id: 'qa1',
    at: '2026-12-22T00:00:00Z',
    q: '连续信号如何传播？',
    blocks: [
      { t: 'text', md: '第一段正文用于校验划词标注偏移量保持不变。' },
      { t: 'view', kind: 'draw', title: '连续流动图', alt: '连续流动示意', svg: SMIL_SVG },
      { t: 'view', kind: 'steps', title: '分步脉动图', alt: '两步脉动', steps: [{ md: '第一步' }, { md: '第二步' }], svg: STEPPER_PULSE_SVG },
    ],
  }));
  // Retell QA with a kept SMIL model so home.html #models renders it
  fs.writeFileSync(path.join(topicDir, 'data', 'qa', 'qa2.json'), JSON.stringify({
    id: 'qa2',
    at: '2026-12-22T00:01:00Z',
    thread: 'r:qa1',
    retell: { qa: 'qa1' },
    q: '用自己的话复述',
    blocks: [
      { t: 'text', md: '复述内容。' },
      { t: 'view', kind: 'draw', title: '首页思维模型动图', alt: '连续流动模型', kept: '2026-12-22T00:01:00Z', svg: SMIL_SVG },
    ],
  }));
  // Note pages for autoHide verification: text-only (no animations), data-anim-only, and .st-only
  fs.writeFileSync(path.join(topicDir, 'data', 'qa', 'qa3.json'), JSON.stringify({
    id: 'qa3',
    at: '2026-12-22T00:02:00Z',
    thread: 't-none',
    anchor: { qa: 'qa1', start: 0, end: 4, text: '第一段正' },
    q: '无动画纯文字页',
    blocks: [{ t: 'text', md: '这一页只有文字，没有任何图或动画。' }],
  }));
  fs.writeFileSync(path.join(topicDir, 'data', 'qa', 'qa4.json'), JSON.stringify({
    id: 'qa4',
    at: '2026-12-22T00:03:00Z',
    thread: 't-anim',
    anchor: { qa: 'qa1', start: 4, end: 8, text: '文用于校' },
    q: '只有 draw/slide 动效页',
    blocks: [
      { t: 'text', md: '只有声明式 draw/slide 动效。' },
      { t: 'view', kind: 'draw', title: '声明式动效图', alt: 'draw 与 slide', svg: '<svg viewBox="0 0 300 100"><path data-anim="draw" d="M20 50 L280 50" style="fill:none;stroke:var(--accent);stroke-width:3"/><g data-motion="slide"><rect x="40" y="20" width="80" height="40" rx="6" style="fill:var(--paper);stroke:var(--rule)"/></g></svg>' },
    ],
  }));
  fs.writeFileSync(path.join(topicDir, 'data', 'qa', 'qa5.json'), JSON.stringify({
    id: 'qa5',
    at: '2026-12-22T00:04:00Z',
    thread: 't-step',
    anchor: { qa: 'qa1', start: 8, end: 12, text: '验划词标' },
    q: '只有分步图页',
    blocks: [
      { t: 'text', md: '只有一步步翻的图。' },
      { t: 'view', kind: 'steps', title: '纯分步图', alt: '两步', steps: [{ md: '第一步' }, { md: '第二步' }], svg: '<svg viewBox="0 0 300 80"><rect x="10" y="10" width="100" height="40"/><g data-step="2"><rect x="150" y="10" width="100" height="40"/></g></svg>' },
    ],
  }));
  fs.writeFileSync(path.join(topicDir, 'data', 'qa', 'qa6.json'), JSON.stringify({
    id: 'qa6',
    at: '2026-12-22T00:05:00Z',
    thread: 't-smil-matrix',
    anchor: { qa: 'qa1', start: 12, end: 16, text: '注偏移量' },
    q: '不同动效时长对比页',
    blocks: [
      { t: 'view', kind: 'draw', title: '连续流动图', alt: '连续流动示意', svg: SMIL_SVG },
      { t: 'view', kind: 'draw', title: '短动效图', alt: '三秒一次性动效', svg: SHORT_SMIL_SVG },
      { t: 'view', kind: 'draw', title: '纯静态图', alt: '纯静态示意', svg: STATIC_SVG },
      { t: 'view', kind: 'draw', title: '长周期有限动效图', alt: '六秒有限循环动效', svg: LONG_FINITE_SMIL_SVG },
    ],
  }));

  const port = 4250 + Math.floor(Math.random() * 400);
  const server = spawn(process.execPath, [path.join(HERE, 'serve.mjs'), 'run'], {
    env: { ...process.env, VIBE_LEARNING_HOME: tmpHome, VIBE_LEARNING_PORT: String(port) },
    stdio: 'ignore',
  });

  let cdp = null;
  try {
    let ready = false;
    for (let i = 0; i < 40; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/__vl`);
        if (r.ok) { ready = true; break; }
      } catch { /* wait */ }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(ready, 'serve.mjs did not become ready');

    cdp = await startChromeCdp();
    await cdp.send('Page.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false });

    // Suppress guided tour popups
    await cdp.navigate(`http://127.0.0.1:${port}/`);
    await cdp.evalJs('localStorage.setItem("vl-tour-home","1"); localStorage.setItem("vl-tour-learn","1"); localStorage.setItem("vl-motion-paused","1");');

    // 1. 以前点过「暂停动画」留下的记录不再生效，动画照常播，记录清掉；按需注入局部暂停/播放按钮
    await cdp.navigate(`http://127.0.0.1:${port}/${slug}/`);
    const learnInit = await cdp.evalJs(`(() => {
      const figs = [...document.querySelectorAll('#qa-qa1 .view-fig')];
      const byTitle = Object.fromEntries(figs.map((f) => [
        (f.querySelector('.vt')?.textContent || '').trim(),
        f.querySelectorAll('.vl-fig-motion-btn').length,
      ]));
      const btn = document.querySelector('#qa-qa1 .vl-fig-motion-btn');
      return {
        paused: document.querySelector('.dw svg').animationsPaused(),
        pulseOn: document.querySelector('[data-anim="pulse"]').classList.contains('st-pulse-on'),
        stored: localStorage.getItem('vl-motion-paused'),
        button: Boolean(document.getElementById('btn-motion')),
        byTitle,
        btnText: btn ? btn.textContent : null,
        btnPressed: btn ? btn.getAttribute('aria-pressed') : null,
        btnLabel: btn ? btn.getAttribute('aria-label') : null,
        btnTip: btn ? btn.getAttribute('data-tip') : null,
      };
    })()`);
    assert.deepEqual(learnInit, {
      paused: false,
      pulseOn: true,
      stored: null,
      button: false,
      byTitle: {
        '连续流动图': 1,
        '分步脉动图': 0,
      },
      btnText: '',
      btnPressed: 'false',
      btnLabel: '暂停「连续流动图」动画',
      btnTip: '暂停动画',
    });

    // 1b. Per-figure click pause (preserves currentTime per G4) & resume, plus Escape shortcut
    await new Promise((r) => setTimeout(r, 120));
    const afterClickPause = await cdp.evalJs(`(() => {
      const fig = [...document.querySelectorAll('#qa-qa1 .view-fig')].find((f) => f.querySelector('.vt')?.textContent.trim() === '连续流动图');
      const svg = fig.querySelector('.dw > svg');
      const btn = fig.querySelector('.vl-fig-motion-btn');
      const dw = fig.querySelector('.dw');
      btn.click();
      return {
        paused: svg.animationsPaused(),
        timeAfterPause: typeof svg.getCurrentTime === 'function' ? svg.getCurrentTime() : 1,
        pressed: btn.getAttribute('aria-pressed'),
        label: btn.getAttribute('aria-label'),
        tip: btn.getAttribute('data-tip'),
        pulseOn: dw.querySelector('[data-anim="pulse"]').classList.contains('st-pulse-on'),
        dwPausedClass: dw.classList.contains('vl-fig-paused'),
      };
    })()`);
    assert.equal(afterClickPause.paused, true);
    assert.ok(afterClickPause.timeAfterPause > 0, 'user pause must preserve current SMIL time (WCAG G4)');
    assert.equal(afterClickPause.pressed, 'true');
    assert.equal(afterClickPause.label, '播放「连续流动图」动画');
    assert.equal(afterClickPause.tip, '播放动画');
    assert.equal(afterClickPause.pulseOn, false);
    assert.equal(afterClickPause.dwPausedClass, true);

    const afterClickResume = await cdp.evalJs(`(() => {
      const fig = [...document.querySelectorAll('#qa-qa1 .view-fig')].find((f) => f.querySelector('.vt')?.textContent.trim() === '连续流动图');
      const svg = fig.querySelector('.dw > svg');
      const btn = fig.querySelector('.vl-fig-motion-btn');
      const dw = fig.querySelector('.dw');
      btn.click();
      return {
        paused: svg.animationsPaused(),
        pressed: btn.getAttribute('aria-pressed'),
        label: btn.getAttribute('aria-label'),
        pulseOn: dw.querySelector('[data-anim="pulse"]').classList.contains('st-pulse-on'),
        dwPausedClass: dw.classList.contains('vl-fig-paused'),
      };
    })()`);
    assert.deepEqual(afterClickResume, {
      paused: false,
      pressed: 'false',
      label: '暂停「连续流动图」动画',
      pulseOn: true,
      dwPausedClass: false,
    });

    // Focus per-figure button: first Escape dismisses tooltip, second Escape pauses playing animation without moving focus
    await cdp.evalJs(`(() => {
      const btn = document.querySelector('#qa-qa1 .vl-fig-motion-btn');
      btn.scrollIntoView({ block: 'center' });
      btn.focus();
    })()`);
    await new Promise((r) => setTimeout(r, 80));
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await new Promise((r) => setTimeout(r, 60));
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await new Promise((r) => setTimeout(r, 60));
    const afterFigEsc = await cdp.evalJs(`(() => {
      const fig = document.querySelector('#qa-qa1 .view-fig');
      const btn = fig.querySelector('.vl-fig-motion-btn');
      const svg = fig.querySelector('.dw > svg');
      return {
        paused: svg.animationsPaused(),
        pressed: btn.getAttribute('aria-pressed'),
        focusKept: document.activeElement === btn,
      };
    })()`);
    assert.deepEqual(afterFigEsc, { paused: true, pressed: 'true', focusKept: true });
    // Resume back to playing for subsequent checks
    await cdp.evalJs('document.querySelector("#qa-qa1 .vl-fig-motion-btn").click()');

    // 1c. Verify data-anim="draw"-only note page (t-anim) does not inject .vl-fig-motion-btn,
    //     and SMIL duration matrix page (t-smil-matrix) injects only on indefinite & >5s SVGs
    await cdp.navigate(`http://127.0.0.1:${port}/${slug}/?v=anim#t=t-anim`);
    assert.equal(await cdp.evalJs('document.querySelectorAll(".vl-fig-motion-btn").length'), 0);

    await cdp.navigate(`http://127.0.0.1:${port}/${slug}/?v=matrix#t=t-smil-matrix`);
    const matrixCounts = await cdp.evalJs(`(() => Object.fromEntries(
      [...document.querySelectorAll('.view-fig')].map((f) => [
        (f.querySelector('.vt')?.textContent || '').trim(),
        f.querySelectorAll('.vl-fig-motion-btn').length,
      ])
    ))()`);
    assert.deepEqual(matrixCounts, {
      '连续流动图': 1,
      '短动效图': 0,
      '纯静态图': 0,
      '长周期有限动效图': 1,
    });

    // 1d. Verify retell page (.view-fig.keepable) renders .vl-fig-motion-btn non-overlapping with .keep
    await cdp.navigate(`http://127.0.0.1:${port}/${slug}/?v=retell#t=r%3Aqa1`);
    const retellBtnGeom = await cdp.evalJs(`(() => {
      const fig = document.querySelector('.view-fig.keepable');
      const keep = fig && fig.querySelector('.keep');
      const btn = fig && fig.querySelector('.vl-fig-motion-btn');
      if (!keep || !btn) return { found: false };
      const kr = keep.getBoundingClientRect();
      const br = btn.getBoundingClientRect();
      return {
        found: true,
        btnW: br.width,
        btnH: br.height,
        noOverlap: br.right <= kr.left || kr.right <= br.left || br.bottom <= kr.top || kr.bottom <= br.top,
      };
    })()`);
    assert.equal(retellBtnGeom.found, true, 'retell keepable SMIL figure must have both .keep and .vl-fig-motion-btn');
    assert.ok(retellBtnGeom.btnW >= 24 && retellBtnGeom.btnH >= 24);
    assert.equal(retellBtnGeom.noOverlap, true, '.vl-fig-motion-btn must not overlap .keep button');

    // 1e. Verify target size (>= 24x24) and SC 1.4.11 contrast (>= 3:1) in both light and dark themes
    await cdp.navigate(`http://127.0.0.1:${port}/${slug}/`);
    const contrastReport = await cdp.evalJs(`(() => {
      const parseRgb = (s) => {
        const m = /rgba?\\((\\d+),\\s*(\\d+),\\s*(\\d+)/.exec(String(s || ''));
        return m ? [+m[1], +m[2], +m[3]] : [0, 0, 0];
      };
      const lum = ([r, g, b]) => {
        const f = (c) => { const v = c / 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
        return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
      };
      const ratio = (c1, c2) => {
        const l1 = lum(parseRgb(c1));
        const l2 = lum(parseRgb(c2));
        return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      };
      const btn = document.querySelector('#qa-qa1 .vl-fig-motion-btn');
      const results = {};
      for (const theme of ['light', 'dark']) {
        document.documentElement.setAttribute('data-theme', theme);
        const surfaceBg = getComputedStyle(document.querySelector('#qa-qa1 .a')).backgroundColor;
        const csDefault = getComputedStyle(btn);
        btn.click();
        const csPaused = getComputedStyle(btn);
        btn.click();
        const r = btn.getBoundingClientRect();
        results[theme] = {
          width: r.width,
          height: r.height,
          iconDefault: ratio(csDefault.color, csDefault.backgroundColor),
          borderDefault: ratio(csDefault.borderTopColor, surfaceBg),
          iconPaused: ratio(csPaused.color, csPaused.backgroundColor),
          borderPaused: ratio(csPaused.borderTopColor, surfaceBg),
        };
      }
      document.documentElement.removeAttribute('data-theme');
      return results;
    })()`);
    for (const theme of ['light', 'dark']) {
      const t = contrastReport[theme];
      assert.ok(t.width >= 24 && t.height >= 24, `${theme} button size must be >= 24x24, got ${t.width}x${t.height}`);
      assert.ok(t.iconDefault >= 3, `${theme} default icon contrast must be >= 3:1, got ${t.iconDefault.toFixed(2)}`);
      assert.ok(t.borderDefault >= 3, `${theme} default border contrast must be >= 3:1, got ${t.borderDefault.toFixed(2)}`);
      assert.ok(t.iconPaused >= 3, `${theme} paused icon contrast must be >= 3:1, got ${t.iconPaused.toFixed(2)}`);
      assert.ok(t.borderPaused >= 3, `${theme} paused border contrast must be >= 3:1, got ${t.borderPaused.toFixed(2)}`);
    }

    // 2. Navigate to home page: SMIL model plays, has non-nested .vl-fig-motion-btn sibling of a.model, clicking pauses without navigating
    await cdp.navigate(`http://127.0.0.1:${port}/`);
    const homeSmilCheck = await cdp.evalJs(`(() => {
      const btn = document.querySelector('#mlist .vl-fig-motion-btn');
      const svg = document.querySelector('#mlist .dw svg');
      const initPaused = svg.animationsPaused();
      const insideAnchor = !!(btn && btn.closest('a'));
      const inMw = !!(btn && btn.parentElement && btn.parentElement.classList.contains('mw'));
      const r = btn ? btn.getBoundingClientRect() : { width: 0, height: 0 };
      btn.click();
      const pausedAfterClick = svg.animationsPaused();
      const pressedAfterClick = btn.getAttribute('aria-pressed');
      btn.click();
      const resumedAfterClick = svg.animationsPaused();
      return {
        initPaused,
        insideAnchor,
        inMw,
        width: r.width,
        height: r.height,
        pausedAfterClick,
        pressedAfterClick,
        resumedAfterClick,
        pathname: location.pathname,
      };
    })()`);
    assert.equal(homeSmilCheck.initPaused, false);
    assert.equal(homeSmilCheck.insideAnchor, false, 'home .vl-fig-motion-btn must not be nested inside <a>');
    assert.equal(homeSmilCheck.inMw, true, 'home .vl-fig-motion-btn must be direct child of .mw');
    assert.ok(homeSmilCheck.width >= 24 && homeSmilCheck.height >= 24);
    assert.equal(homeSmilCheck.pausedAfterClick, true);
    assert.equal(homeSmilCheck.pressedAfterClick, 'true');
    assert.equal(homeSmilCheck.resumedAfterClick, false);
    assert.equal(homeSmilCheck.pathname, '/', 'clicking home .vl-fig-motion-btn must not trigger navigation');

    // OS prefers-reduced-motion: reduce on fresh page load: paused by default, button aria-pressed="true", user can still play on demand
    await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await cdp.navigate(`http://127.0.0.1:${port}/${slug}/`);
    const reloadReduced = await cdp.evalJs(`(() => {
      const svg = document.querySelector('.dw svg');
      const btn = document.querySelector('#qa-qa1 .vl-fig-motion-btn');
      const initPaused = svg.animationsPaused();
      const initPressed = btn.getAttribute('aria-pressed');
      btn.click();
      const afterManualPlay = svg.animationsPaused();
      const pressedAfterManualPlay = btn.getAttribute('aria-pressed');
      return { initPaused, initPressed, afterManualPlay, pressedAfterManualPlay };
    })()`);
    assert.deepEqual(reloadReduced, {
      initPaused: true,
      initPressed: 'true',
      afterManualPlay: false,
      pressedAfterManualPlay: 'false',
    });
    await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
    await cdp.navigate(`http://127.0.0.1:${port}/`);

    // 3. Live prefers-reduced-motion: reduce change on home page
    await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await new Promise((r) => setTimeout(r, 150));
    const homeRmReduce = await cdp.evalJs(`(() => ({
      paused: document.querySelector('#mlist .dw svg').animationsPaused(),
    }))()`);
    assert.equal(homeRmReduce.paused, true);

    await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
    await new Promise((r) => setTimeout(r, 150));
    const homeRmOff = await cdp.evalJs(`(() => ({
      paused: document.querySelector('#mlist .dw svg').animationsPaused(),
    }))()`);
    assert.equal(homeRmOff.paused, false);

    // 3b. SC 1.4.10 Reflow at 320x640 CSS px on home page with rendered mental model cards
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 320, height: 640, deviceScaleFactor: 1, mobile: true });
    await new Promise((r) => setTimeout(r, 150));
    const homeReflow320 = await cdp.evalJs(`(() => {
      const mlist = document.getElementById('mlist');
      const mlistRect = mlist.getBoundingClientRect();
      const models = [...document.querySelectorAll('#mlist .model')];
      const modelBounds = models.map((el) => {
        const r = el.getBoundingClientRect();
        return { width: r.width, right: r.right, mlistRight: mlistRect.right, mlistWidth: mlistRect.width };
      });
      const list = document.getElementById('list');
      const listRect = list.getBoundingClientRect();
      const projs = [...document.querySelectorAll('#list .proj')];
      const projBounds = projs.map((el) => {
        const r = el.getBoundingClientRect();
        return { width: r.width, right: r.right, listRight: listRect.right, listWidth: listRect.width };
      });
      return {
        clientWidth: document.documentElement.clientWidth,
        scrollWidth: document.documentElement.scrollWidth,
        modelsHidden: document.getElementById('models').hidden,
        modelBounds,
        projBounds,
      };
    })()`);
    assert.equal(homeReflow320.modelsHidden, false, '#models must be visible during 320px reflow check');
    assert.ok(homeReflow320.modelBounds.length > 0, 'at least one .model card must be rendered');
    assert.ok(
      homeReflow320.scrollWidth <= homeReflow320.clientWidth,
      `home page must not horizontally overflow at 320px (scrollWidth=${homeReflow320.scrollWidth}, clientWidth=${homeReflow320.clientWidth})`
    );
    for (const m of homeReflow320.modelBounds) {
      assert.ok(
        m.right <= m.mlistRight + 0.5,
        `.model right edge (${m.right}) must not exceed .mlist right edge (${m.mlistRight}) at 320px`
      );
    }
    for (const p of homeReflow320.projBounds) {
      assert.ok(
        p.right <= p.listRight + 0.5,
        `.proj right edge (${p.right}) must not exceed .list right edge (${p.listRight}) at 320px`
      );
    }
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false });

    // 4. Learning page: live prefers-reduced-motion + SC 1.4.13 tooltips at 1920x1080 (--z = 1.3)
    await cdp.navigate(`http://127.0.0.1:${port}/${slug}/`);
    await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(await cdp.evalJs('document.querySelector(".dw svg").animationsPaused()'), true);
    await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(await cdp.evalJs('document.querySelector(".dw svg").animationsPaused()'), false);

    // Verify stepper pulse scoping when reduced motion turns on and off: only current step (step 2) pulses, not earlier step 1
    const pulses = `(() => { const st = document.querySelector('#qa-qa1 .st.layer'); return ['1', '2'].map((n) => st.querySelector('[data-step="' + n + '"][data-anim="pulse"]').classList.contains('st-pulse-on')); })()`;
    await cdp.evalJs(`document.querySelector('#qa-qa1 .st.layer [data-stgo="1"]').click()`);
    assert.deepEqual(await cdp.evalJs(pulses), [false, true]);
    await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await new Promise((r) => setTimeout(r, 150));
    assert.deepEqual(await cdp.evalJs(pulses), [false, false]);
    await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
    await new Promise((r) => setTimeout(r, 150));
    assert.deepEqual(await cdp.evalJs(pulses), [false, true], 'turning reduced motion off must only pulse the active step');

    // Record .a textContent before tooltip interaction (offset integrity check)
    const textBefore = await cdp.evalJs('document.querySelector("#qa-qa1 .a").textContent');

    // Hover .rt button via real CDP mouse move
    const rtRect = await cdp.evalJs(`(() => {
      const qa = document.querySelector('#qa-qa1');
      qa.scrollIntoView({ block: 'center' });
      const rt = qa.querySelector('.ico.rt');
      const r = rt.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, bottom: r.bottom, right: r.right, top: r.top, left: r.left };
    })()`);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rtRect.x, y: rtRect.y });
    await new Promise((r) => setTimeout(r, 100));

    const tipShown = await cdp.evalJs(`(() => {
      const tip = document.getElementById('vl-tooltip');
      const rt = document.querySelector('#qa-qa1 .ico.rt');
      const tr = tip ? tip.getBoundingClientRect() : null;
      const rr = rt.getBoundingClientRect();
      return {
        exists: !!tip,
        parentIsBody: tip ? tip.parentElement === document.body : false,
        role: tip && tip.getAttribute('role'),
        hidden: tip ? tip.hidden : true,
        text: tip && tip.textContent,
        describedBy: rt.getAttribute('aria-describedby'),
        inViewport: tr ? (tr.left >= 0 && tr.top >= 0 && tr.right <= window.innerWidth && tr.bottom <= window.innerHeight) : false,
        gapY: tr ? Math.min(Math.abs(tr.top - rr.bottom), Math.abs(rr.top - tr.bottom)) : 999,
        tipCenterX: tr ? tr.left + tr.width / 2 : 0,
        tipCenterY: tr ? tr.top + tr.height / 2 : 0,
      };
    })()`);
    assert.equal(tipShown.exists, true);
    assert.equal(tipShown.parentIsBody, true, 'tooltip must mount on document.body, not inside .a');
    assert.equal(tipShown.role, 'tooltip');
    assert.equal(tipShown.hidden, false);
    assert.equal(tipShown.text, '复述');
    assert.equal(tipShown.describedBy, null, 'aria-describedby should be omitted when data-tip equals aria-label');
    assert.equal(tipShown.inViewport, true, 'tooltip must stay inside viewport at 1920x1080 zoom');
    assert.ok(tipShown.gapY <= 10, `tooltip should sit adjacent to trigger under CSS zoom (gapY=${tipShown.gapY})`);

    // Move pointer into tooltip area and wait > 120ms: must stay visible (SC 1.4.13 Hoverable)
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: tipShown.tipCenterX, y: tipShown.tipCenterY });
    await new Promise((r) => setTimeout(r, 250));
    const stillVisible = await cdp.evalJs('!document.getElementById("vl-tooltip").hidden');
    assert.equal(stillVisible, true, 'tooltip must remain visible when pointer moves onto tooltip');

    // Focus .undo via keyboard and press Escape: hides tooltip without moving focus (SC 1.4.13 Dismissible)
    await cdp.evalJs('document.querySelector("#qa-qa1 .ico.undo").focus()');
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(await cdp.evalJs('document.getElementById("vl-tooltip").textContent'), '撤销');
    assert.equal(await cdp.evalJs('!document.getElementById("vl-tooltip").hidden'), true);

    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await new Promise((r) => setTimeout(r, 80));
    const afterEsc = await cdp.evalJs(`(() => ({
      hidden: document.getElementById('vl-tooltip').hidden,
      focusStillOnUndo: document.activeElement === document.querySelector('#qa-qa1 .ico.undo'),
    }))()`);
    assert.equal(afterEsc.hidden, true, 'Escape must dismiss visible tooltip');
    assert.equal(afterEsc.focusStillOnUndo, true, 'Escape must not move focus away from trigger');

    // Single Escape closes #ask-modes-menu even when a tooltip is currently open
    await cdp.evalJs(`(() => {
      const rt = document.querySelector('#qa-qa1 .ico.rt');
      rt.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
      document.getElementById('ask-modes-btn').click();
    })()`);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(await cdp.evalJs('!document.getElementById("vl-tooltip").hidden'), true);
    assert.equal(await cdp.evalJs('!document.getElementById("ask-modes-menu").hidden'), true);
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await new Promise((r) => setTimeout(r, 80));
    const afterMenuEsc = await cdp.evalJs(`(() => ({
      menuHidden: document.getElementById('ask-modes-menu').hidden,
      focusOnModeBtn: document.activeElement === document.getElementById('ask-modes-btn'),
    }))()`);
    assert.equal(afterMenuEsc.menuHidden, true, 'single Escape must close #ask-modes-menu even while tooltip is open');
    assert.equal(afterMenuEsc.focusOnModeBtn, true, 'closing #ask-modes-menu via Escape must restore focus to #ask-modes-btn');

    // Removing the hovered trigger from DOM automatically hides #vl-tooltip without scrolling
    const afterDetach = await cdp.evalJs(`(async () => {
      const b = document.createElement('button');
      b.type = 'button';
      b.setAttribute('data-tip', '即将移除');
      b.style.cssText = 'position:fixed;left:24px;top:80px;width:24px;height:24px;';
      document.body.appendChild(b);
      b.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
      const shown = !document.getElementById('vl-tooltip').hidden;
      b.remove();
      await new Promise((r) => setTimeout(r, 30));
      const hiddenAfterRemove = document.getElementById('vl-tooltip').hidden;
      return { shown, hiddenAfterRemove };
    })()`);
    assert.equal(afterDetach.shown, true);
    assert.equal(afterDetach.hiddenAfterRemove, true, 'tooltip must auto-hide when its trigger is removed from DOM');

    // Verify aria-describedby attaches when data-tip differs from aria-label
    const extraTip = await cdp.evalJs(`(() => {
      const b = document.createElement('button');
      b.type = 'button';
      b.id = 'test-extra-tip';
      b.setAttribute('aria-label', '收藏');
      b.setAttribute('data-tip', '收藏到思维模型列表');
      b.style.cssText = 'position:fixed;left:20px;top:80px;';
      document.body.appendChild(b);
      b.focus();
      const desc = b.getAttribute('aria-describedby');
      b.blur();
      const descAfter = b.getAttribute('aria-describedby');
      b.remove();
      return { desc, descAfter };
    })()`);
    assert.equal(extraTip.desc, 'vl-tooltip');
    assert.equal(extraTip.descAfter, null);

    // Verify .a textContent unchanged (no text node offset corruption)
    const textAfter = await cdp.evalJs('document.querySelector("#qa-qa1 .a").textContent');
    assert.equal(textAfter, textBefore, '.a textContent must remain identical');

    // 5. Mobile viewport (390x844): tooltip stays within viewport & .vl-fig-motion-btn >= 24x24
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await new Promise((r) => setTimeout(r, 150));
    const mobileTip = await cdp.evalJs(`(() => {
      const rt = document.querySelector('#qa-qa1 .ico.rt');
      rt.scrollIntoView({ block: 'center' });
      rt.focus();
      const tip = document.getElementById('vl-tooltip');
      const tr = tip.getBoundingClientRect();
      const figBtn = document.querySelector('#qa-qa1 .vl-fig-motion-btn');
      const fbr = figBtn ? figBtn.getBoundingClientRect() : { width: 0, height: 0 };
      return {
        hidden: tip.hidden,
        inViewport: tr.left >= 0 && tr.top >= 0 && tr.right <= window.innerWidth && tr.bottom <= window.innerHeight,
        figBtnW: fbr.width,
        figBtnH: fbr.height,
      };
    })()`);
    assert.equal(mobileTip.hidden, false);
    assert.equal(mobileTip.inViewport, true, 'tooltip must not clip on 390px mobile viewport');
    assert.ok(mobileTip.figBtnW >= 24 && mobileTip.figBtnH >= 24, `mobile .vl-fig-motion-btn must be >= 24x24, got ${mobileTip.figBtnW}x${mobileTip.figBtnH}`);
  } finally {
    if (cdp) await cdp.close();
    server.kill('SIGTERM');
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('headless Chrome verifies SC 2.4.3 / SC 4.1.2 focus preservation (probe, TOC, stepper, home poll) and SC 1.2.2 video captions', { skip: !CHROME }, async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-a11y-focus-'));
  // 1. Probe topic (empty QA, has probe questions)
  const probeSlug = 'probe-demo';
  fs.mkdirSync(path.join(tmpHome, probeSlug, 'data', 'qa'), { recursive: true });
  fs.writeFileSync(path.join(tmpHome, probeSlug, 'topic.json'), JSON.stringify({
    slug: probeSlug,
    title: '前置探测无障碍测试',
    scope: '验证单选多选就地更新与 aria-pressed',
    learner: '测试学习者',
    starters: [],
    probe: [
      { q: '你对概率了解多少？', multi: false, options: ['完全没接触', '学过一点', '比较熟悉'] },
      { q: '想重点看哪些部分？', multi: true, options: ['直觉图示', '公式推导', '生活例子'] },
    ],
  }));

  // 2. TOC + Stepper topic (has tidy chapters + archive + 2-step stepper)
  const tocSlug = 'toc-step-demo';
  fs.mkdirSync(path.join(tmpHome, tocSlug, 'data', 'qa'), { recursive: true });
  fs.writeFileSync(path.join(tmpHome, tocSlug, 'topic.json'), JSON.stringify({
    slug: tocSlug,
    title: '目录与步骤条焦点测试',
    scope: '验证目录折叠、归档切换与步骤条边界焦点',
    learner: '测试学习者',
    starters: [],
    titles: { 't-a': '核心概念', 't-b': '进阶例子', 't-dup': '重复笔记' },
    tidy: {
      at: '2026-12-22T00:00:00Z',
      chapters: [{ title: '第一章 基础', items: [{ t: 't-a', kids: [] }, { t: 't-b', kids: [] }] }],
      archive: [{ t: 't-dup', dup: 't-a' }],
    },
  }));
  fs.writeFileSync(path.join(tmpHome, tocSlug, 'data', 'qa', 'qa1.json'), JSON.stringify({
    id: 'qa1',
    at: '2026-12-22T00:00:00Z',
    q: '主线问题',
    blocks: [
      { t: 'text', md: '第一段主线文字内容，用来挂载三条备注页。' },
      { t: 'view', kind: 'steps', title: '两步图示', alt: '两步示意', steps: [{ md: '第一步说明' }, { md: '第二步说明' }], svg: STEPPER_PULSE_SVG },
    ],
  }));
  for (const [id, thread, start, end, text] of [
    ['qa2', 't-a', 0, 4, '第一段主'],
    ['qa3', 't-b', 4, 8, '线文字内'],
    ['qa4', 't-dup', 8, 12, '容，用来'],
  ]) {
    fs.writeFileSync(path.join(tmpHome, tocSlug, 'data', 'qa', id + '.json'), JSON.stringify({
      id,
      at: '2026-12-22T00:01:00Z',
      thread,
      anchor: { qa: 'qa1', start, end, text },
      q: '子问题 ' + thread,
      blocks: [{ t: 'text', md: '子回答 ' + thread }],
    }));
  }

  // 3. Course topic WITH captions
  const capSlug = 'course-with-cap';
  const capDir = path.join(tmpHome, capSlug);
  fs.mkdirSync(path.join(capDir, 'data', 'qa'), { recursive: true });
  fs.writeFileSync(path.join(capDir, 'lesson.mp4'), 'DUMMY_MP4');
  fs.writeFileSync(path.join(capDir, 'lesson.vtt'), 'WEBVTT\n\n00:00:00.000 --> 00:00:02.000\n课程第一句字幕。\n');
  fs.writeFileSync(path.join(capDir, 'topic.json'), JSON.stringify({
    slug: capSlug,
    title: '有字幕课程',
    scope: '验证自动挂载字幕',
    learner: '测试学习者',
    starters: [],
    course: { id: 'c1', name: '演示课', no: 1, total: 2, teacher: '老师', duration: '0:10', video: 'lesson.mp4' },
  }));
  fs.writeFileSync(path.join(capDir, 'data', 'qa', 'qa1.json'), JSON.stringify({
    id: 'qa1', at: '2026-12-22T00:00:00Z', q: '课程笔记', lesson: { part: 'learn', no: 1 },
    blocks: [{ t: 'text', md: '见视频 0:01 处。' }],
  }));

  // 4. Course topic WITHOUT captions
  const noCapSlug = 'course-no-cap';
  const noCapDir = path.join(tmpHome, noCapSlug);
  fs.mkdirSync(path.join(noCapDir, 'data', 'qa'), { recursive: true });
  fs.writeFileSync(path.join(noCapDir, 'lesson.mp4'), 'DUMMY_MP4');
  fs.writeFileSync(path.join(noCapDir, 'topic.json'), JSON.stringify({
    slug: noCapSlug,
    title: '无字幕课程',
    scope: '验证缺失字幕降级提示',
    learner: '测试学习者',
    starters: [],
    course: { id: 'c1', name: '演示课', no: 2, total: 2, teacher: '老师', duration: '0:10', video: 'lesson.mp4' },
  }));
  fs.writeFileSync(path.join(noCapDir, 'data', 'qa', 'qa1.json'), JSON.stringify({
    id: 'qa1', at: '2026-12-22T00:00:00Z', q: '课程笔记', lesson: { part: 'learn', no: 1 },
    blocks: [{ t: 'text', md: '见视频 0:01 处。' }],
  }));

  const port = 4250 + Math.floor(Math.random() * 400);
  const server = spawn(process.execPath, [path.join(HERE, 'serve.mjs'), 'run'], {
    env: { ...process.env, VIBE_LEARNING_HOME: tmpHome, VIBE_LEARNING_PORT: String(port), VIBE_LEARNING_DREAM: 'off' },
    stdio: 'ignore',
  });

  let cdp = null;
  try {
    let ready = false;
    for (let i = 0; i < 40; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/__vl`);
        if (r.ok) { ready = true; break; }
      } catch { /* wait */ }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(ready, 'serve.mjs did not become ready');

    cdp = await startChromeCdp();
    await cdp.send('Page.enable');
    await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

    await cdp.navigate(`http://127.0.0.1:${port}/`);
    await cdp.evalJs('localStorage.setItem("vl-tour-home","1"); localStorage.setItem("vl-tour-learn","1");');

    // A. Probe in-place update + aria-pressed + focus retention
    await cdp.navigate(`http://127.0.0.1:${port}/${probeSlug}/?ask=${encodeURIComponent('什么是条件概率？')}`);
    const probeRes = await cdp.evalJs(`(() => {
      const b0 = document.querySelector('[data-probe="0:0"]');
      const b1 = document.querySelector('[data-probe="0:1"]');
      const m0 = document.querySelector('[data-probe="1:0"]');
      const m1 = document.querySelector('[data-probe="1:1"]');
      const initPressed = [b0, b1, m0, m1].map((b) => b.getAttribute('aria-pressed'));
      b0.focus();
      b0.click();
      const afterB0 = { sameNode: document.activeElement === b0, pressed0: b0.getAttribute('aria-pressed'), on0: b0.classList.contains('on') };
      b1.focus();
      b1.click();
      const afterB1 = {
        sameNode: document.activeElement === b1,
        pressed0: b0.getAttribute('aria-pressed'),
        on0: b0.classList.contains('on'),
        pressed1: b1.getAttribute('aria-pressed'),
        on1: b1.classList.contains('on'),
      };
      m0.focus();
      m0.click();
      m1.focus();
      m1.click();
      const afterMulti = {
        sameNode: document.activeElement === m1,
        m0Pressed: m0.getAttribute('aria-pressed'),
        m1Pressed: m1.getAttribute('aria-pressed'),
      };
      return { initPressed, afterB0, afterB1, afterMulti };
    })()`);
    assert.deepEqual(probeRes.initPressed, ['false', 'false', 'false', 'false']);
    assert.deepEqual(probeRes.afterB0, { sameNode: true, pressed0: 'true', on0: true });
    assert.deepEqual(probeRes.afterB1, { sameNode: true, pressed0: 'false', on0: false, pressed1: 'true', on1: true });
    assert.deepEqual(probeRes.afterMulti, { sameNode: true, m0Pressed: 'true', m1Pressed: 'true' });

    // B. TOC chapter collapse + archive toggle + stepper boundary focus retention
    await cdp.navigate(`http://127.0.0.1:${port}/${tocSlug}/`);
    const tocStepRes = await cdp.evalJs(`(() => {
      const chap = document.querySelector('.toc [data-chap="第一章 基础"]');
      chap.focus();
      chap.click();
      const afterChapShut = {
        activeAttr: document.activeElement && document.activeElement.getAttribute('data-chap'),
        expanded: document.activeElement && document.activeElement.getAttribute('aria-expanded'),
      };
      document.activeElement.click();
      const afterChapOpen = {
        activeAttr: document.activeElement && document.activeElement.getAttribute('data-chap'),
        expanded: document.activeElement && document.activeElement.getAttribute('aria-expanded'),
      };
      const arch = document.querySelector('.toc [data-tidy="arch"]');
      arch.focus();
      arch.click();
      const afterArch = {
        activeTidy: document.activeElement && document.activeElement.getAttribute('data-tidy'),
        expanded: document.activeElement && document.activeElement.getAttribute('aria-expanded'),
      };

      const st = document.querySelector('#qa-qa1 .st');
      const prev = st.querySelector('[data-stmove="-1"]');
      const next = st.querySelector('[data-stmove="1"]');
      const initPrevDisabled = prev.getAttribute('aria-disabled');
      prev.focus();
      prev.click();
      const stepAfterDisabledPrev = [...st.querySelectorAll('.st-frame')].findIndex((f) => f.classList.contains('on'));
      next.focus();
      next.click();
      const afterLastStep = {
        step: [...st.querySelectorAll('.st-frame')].findIndex((f) => f.classList.contains('on')),
        nextAriaDisabled: next.getAttribute('aria-disabled'),
        prevAriaDisabled: prev.getAttribute('aria-disabled'),
        focusInStepper: st.contains(document.activeElement),
        focusNotBody: document.activeElement !== document.body,
      };
      prev.focus();
      prev.click();
      const afterFirstStep = {
        step: [...st.querySelectorAll('.st-frame')].findIndex((f) => f.classList.contains('on')),
        prevAriaDisabled: prev.getAttribute('aria-disabled'),
        focusInStepper: st.contains(document.activeElement),
        focusNotBody: document.activeElement !== document.body,
      };
      return { afterChapShut, afterChapOpen, afterArch, initPrevDisabled, stepAfterDisabledPrev, afterLastStep, afterFirstStep };
    })()`);
    assert.deepEqual(tocStepRes.afterChapShut, { activeAttr: '第一章 基础', expanded: 'false' });
    assert.deepEqual(tocStepRes.afterChapOpen, { activeAttr: '第一章 基础', expanded: 'true' });
    assert.deepEqual(tocStepRes.afterArch, { activeTidy: 'arch', expanded: 'true' });
    assert.equal(tocStepRes.initPrevDisabled, 'true');
    assert.equal(tocStepRes.stepAfterDisabledPrev, 0);
    assert.deepEqual(tocStepRes.afterLastStep, { step: 1, nextAriaDisabled: 'true', prevAriaDisabled: 'false', focusInStepper: true, focusNotBody: true });
    assert.deepEqual(tocStepRes.afterFirstStep, { step: 0, prevAriaDisabled: 'true', focusInStepper: true, focusNotBody: true });

    // B2. SC 2.5.8 (.toc-chap >= 24px height & non-overlapping with .toc-i at 1440x900)
    //     and SC 1.4.10 / SC 2.5.8 narrow-viewport breadcrumb reflow (320x640, 375x812)
    const tocGeom = await cdp.evalJs(`(() => {
      const chap = document.querySelector('.toc .toc-chap');
      const firstItem = chap && chap.nextElementSibling ? chap.nextElementSibling.querySelector('.toc-i') : null;
      const cr = chap.getBoundingClientRect();
      const ir = firstItem.getBoundingClientRect();
      return { chapHeight: cr.height, gapToItem: ir.top - cr.bottom };
    })()`);
    assert.ok(tocGeom.chapHeight >= 24, `expected .toc-chap height >= 24px, got ${tocGeom.chapHeight}`);
    assert.ok(tocGeom.gapToItem >= 0, `expected .toc-chap not to overlap .toc-i, gap=${tocGeom.gapToItem}`);

    for (const vp of [
      { width: 320, height: 640 },
      { width: 375, height: 812 },
    ]) {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: vp.width, height: vp.height, deviceScaleFactor: 1, mobile: true });
      await new Promise((r) => setTimeout(r, 120));
      const crumbGeom = await cdp.evalJs(`(() => {
        const crumbs = document.getElementById('crumbs');
        const btn = crumbs.querySelector('button.crumb');
        const badge = crumbs.querySelector('.mode-badge');
        const cr = crumbs.getBoundingClientRect();
        const br = btn.getBoundingClientRect();
        const mr = badge.getBoundingClientRect();
        const cs = getComputedStyle(btn);
        const contentW = br.width - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
        return {
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
          btnW: br.width,
          btnH: br.height,
          contentW,
          badgeInCrumbs: mr.left >= cr.left - 1 && mr.right <= cr.right + 1 && mr.width > 0,
          badgeInViewport: mr.right <= window.innerWidth + 1,
        };
      })()`);
      assert.ok(crumbGeom.scrollWidth <= crumbGeom.innerWidth, `${vp.width}px should not overflow horizontally (${crumbGeom.scrollWidth} > ${crumbGeom.innerWidth})`);
      assert.ok(crumbGeom.btnW >= 44, `${vp.width}px button.crumb width should be >= 44px, got ${crumbGeom.btnW}`);
      assert.ok(crumbGeom.btnH >= 24, `${vp.width}px button.crumb height should be >= 24px, got ${crumbGeom.btnH}`);
      assert.ok(crumbGeom.contentW > 0, `${vp.width}px button.crumb content width should be > 0, got ${crumbGeom.contentW}`);
      assert.equal(crumbGeom.badgeInCrumbs, true, `${vp.width}px .mode-badge must stay inside .crumbs`);
      assert.equal(crumbGeom.badgeInViewport, true, `${vp.width}px .mode-badge must stay inside viewport`);
    }

    // Course breadcrumb edge case at 320x640 with long course prefix (.crumb-up) + long title
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 320, height: 640, deviceScaleFactor: 1, mobile: true });
    await cdp.navigate(`http://127.0.0.1:${port}/${capSlug}/`);
    const courseCrumbGeom = await cdp.evalJs(`(() => {
      const up = document.querySelector('#crumbs .crumb-up');
      const btn = document.querySelector('#crumbs button.crumb');
      if (up) up.textContent = '微积分与数学分析完整入门课程合集';
      if (btn) btn.textContent = '第一讲：导数的几何意义与瞬时变化率详解';
      const crumbs = document.getElementById('crumbs');
      const badge = crumbs.querySelector('.mode-badge');
      const cr = crumbs.getBoundingClientRect();
      const br = btn.getBoundingClientRect();
      const mr = badge.getBoundingClientRect();
      return {
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        btnW: br.width,
        btnH: br.height,
        badgeInCrumbs: mr.left >= cr.left - 1 && mr.right <= cr.right + 1 && mr.width > 0,
        badgeInViewport: mr.right <= window.innerWidth + 1,
      };
    })()`);
    assert.ok(courseCrumbGeom.scrollWidth <= courseCrumbGeom.innerWidth, `course 320px should not overflow horizontally (${courseCrumbGeom.scrollWidth} > ${courseCrumbGeom.innerWidth})`);
    assert.ok(courseCrumbGeom.btnW >= 44, `course 320px button.crumb width should be >= 44px, got ${courseCrumbGeom.btnW}`);
    assert.ok(courseCrumbGeom.btnH >= 24, `course 320px button.crumb height should be >= 24px, got ${courseCrumbGeom.btnH}`);
    assert.equal(courseCrumbGeom.badgeInCrumbs, true, 'course 320px .mode-badge must stay inside .crumbs');
    assert.equal(courseCrumbGeom.badgeInViewport, true, 'course 320px .mode-badge must stay inside viewport');

    // Restore desktop viewport for remaining checks
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

    // C. Home page 4s poll focus preservation & hidden .pdel pointer-events check
    await cdp.navigate(`http://127.0.0.1:${port}/`);
    const pdelHitCheck = await cdp.evalJs(`(() => {
      if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
      const link = document.querySelector('#list a.proj[href="/${tocSlug}/"]');
      const delBtn = document.querySelector('#list button[data-del="${tocSlug}"]');
      delBtn.scrollIntoView({ block: 'center' });
      const rect = delBtn.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const idleHit = document.elementFromPoint(cx, cy);
      const idlePointerEvents = getComputedStyle(delBtn).pointerEvents;
      delBtn.focus();
      const focusedHit = document.elementFromPoint(cx, cy);
      const focusedPointerEvents = getComputedStyle(delBtn).pointerEvents;
      delBtn.blur();
      return {
        idleHitsLink: !!(idleHit && idleHit.closest('a.proj') === link),
        idleNotDelBtn: idleHit !== delBtn && !delBtn.contains(idleHit),
        idlePointerEvents,
        focusedHitsDelBtn: !!(focusedHit && (focusedHit === delBtn || delBtn.contains(focusedHit))),
        focusedPointerEvents,
      };
    })()`);
    assert.deepEqual(pdelHitCheck, {
      idleHitsLink: true,
      idleNotDelBtn: true,
      idlePointerEvents: 'none',
      focusedHitsDelBtn: true,
      focusedPointerEvents: 'auto',
    }, 'hidden .pdel must not intercept clicks when idle, and must restore pointer-events on focus');

    // Touch & narrow-screen .pdel contract: always visible, clickable, >= 44x44px, non-overlapping meta
    for (const vp of [
      { label: 'mobile 375x812 touch', width: 375, height: 812, dpr: 2 },
      { label: 'tablet 1024x768 touch', width: 1024, height: 768, dpr: 2 },
    ]) {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: vp.width, height: vp.height, deviceScaleFactor: vp.dpr, mobile: true });
      await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
      await cdp.navigate(`http://127.0.0.1:${port}/`);
      const touchCheck = await cdp.evalJs(`(() => {
        if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
        const link = document.querySelector('#list a.proj[href="/${tocSlug}/"]');
        const span = link.querySelector(':scope > span');
        const delBtn = document.querySelector('#list button[data-del="${tocSlug}"]');
        delBtn.scrollIntoView({ block: 'center' });
        const cs = getComputedStyle(delBtn);
        const delRect = delBtn.getBoundingClientRect();
        const spanRect = span.getBoundingClientRect();
        const cx = delRect.left + delRect.width / 2;
        const cy = delRect.top + delRect.height / 2;
        const hit = document.elementFromPoint(cx, cy);
        const range = document.createRange();
        range.selectNodeContents(span);
        const textRect = range.getBoundingClientRect();
        const idleOverlapsSpan = !(delRect.right <= spanRect.left + 0.5 || delRect.left >= spanRect.right - 0.5 || delRect.bottom <= spanRect.top + 0.5 || delRect.top >= spanRect.bottom - 0.5);
        const idleOverlapsText = !(delRect.right <= textRect.left + 0.5 || delRect.left >= textRect.right - 0.5 || delRect.bottom <= textRect.top + 0.5 || delRect.top >= textRect.bottom - 0.5);
        delBtn.click();
        const armed = delBtn.classList.contains('arm');
        const armedText = delBtn.textContent.trim();
        const armedRect = delBtn.getBoundingClientRect();
        const armedOverlapsSpan = !(armedRect.right <= spanRect.left + 0.5 || armedRect.left >= spanRect.right - 0.5 || armedRect.bottom <= spanRect.top + 0.5 || armedRect.top >= spanRect.bottom - 0.5);
        const armedOverlapsText = !(armedRect.right <= textRect.left + 0.5 || armedRect.left >= textRect.right - 0.5 || armedRect.bottom <= textRect.top + 0.5 || armedRect.top >= textRect.bottom - 0.5);
        return {
          opacity: cs.opacity,
          pointerEvents: cs.pointerEvents,
          width: delRect.width,
          height: delRect.height,
          hitsDelBtn: !!(hit && (hit === delBtn || delBtn.contains(hit))),
          idleOverlapsSpan,
          idleOverlapsText,
          armed,
          armedText,
          armedOverlapsSpan,
          armedOverlapsText,
        };
      })()`);
      assert.equal(touchCheck.opacity, '1', `${vp.label}: idle .pdel opacity should be 1`);
      assert.equal(touchCheck.pointerEvents, 'auto', `${vp.label}: idle .pdel pointer-events should be auto`);
      assert.ok(touchCheck.width >= 44, `${vp.label}: .pdel width should be >= 44px, got ${touchCheck.width}`);
      assert.ok(touchCheck.height >= 44, `${vp.label}: .pdel height should be >= 44px, got ${touchCheck.height}`);
      assert.equal(touchCheck.hitsDelBtn, true, `${vp.label}: elementFromPoint at .pdel center should hit .pdel`);
      assert.equal(touchCheck.idleOverlapsSpan, false, `${vp.label}: idle .pdel must not overlap .proj > span`);
      assert.equal(touchCheck.idleOverlapsText, false, `${vp.label}: idle .pdel must not overlap .proj > span text`);
      assert.equal(touchCheck.armed, true, `${vp.label}: first click on .pdel should arm confirmation`);
      assert.equal(touchCheck.armedText, '确定删除', `${vp.label}: armed .pdel should show 确定删除`);
      assert.equal(touchCheck.armedOverlapsSpan, false, `${vp.label}: armed .pdel must not overlap .proj > span`);
      assert.equal(touchCheck.armedOverlapsText, false, `${vp.label}: armed .pdel must not overlap .proj > span text`);
    }

    // Verify tapping the non-delete area of the card on mobile still navigates to the project page
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 375, height: 812, deviceScaleFactor: 2, mobile: true });
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    await cdp.navigate(`http://127.0.0.1:${port}/`);
    await cdp.evalJs(`(() => {
      const title = document.querySelector('#list a.proj[href="/${tocSlug}/"] b');
      title.scrollIntoView({ block: 'center' });
      const r = title.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      if (hit) hit.click();
    })()`);
    let navigatedToProject = false;
    for (let i = 0; i < 30; i++) {
      const pathname = await cdp.evalJs('location.pathname');
      if (pathname === `/${tocSlug}/`) { navigatedToProject = true; break; }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(navigatedToProject, true, 'tapping card title area on mobile should navigate to project page');

    // Restore desktop viewport & disable touch emulation for remaining poll checks
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false });
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await cdp.navigate(`http://127.0.0.1:${port}/`);

    const focusedHref = await cdp.evalJs(`(() => {
      const link = document.querySelector('#list a.proj[href="/${tocSlug}/"]');
      link.focus();
      return document.activeElement ? document.activeElement.getAttribute('href') : null;
    })()`);
    assert.equal(focusedHref, `/${tocSlug}/`);

    // Mutate topic title on disk so /api/home ETag changes and forces DOM rebuild on next poll
    const tocTopicPath = path.join(tmpHome, tocSlug, 'topic.json');
    const updatedTopic = JSON.parse(fs.readFileSync(tocTopicPath, 'utf8'));
    updatedTopic.title = '目录与步骤条焦点测试（已更新）';
    fs.writeFileSync(tocTopicPath, JSON.stringify(updatedTopic));

    // Wait for 4s poll to fire and update DOM
    let updated = false;
    for (let i = 0; i < 30; i++) {
      const txt = await cdp.evalJs(`document.querySelector('#list a.proj[href="/${tocSlug}/"] b')?.textContent || ''`);
      if (txt.includes('已更新')) { updated = true; break; }
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.equal(updated, true, 'home page poll should update topic card title');
    const homeAfterPoll = await cdp.evalJs(`(() => ({
      href: document.activeElement ? document.activeElement.getAttribute('href') : null,
      notBody: document.activeElement !== document.body,
    }))()`);
    assert.deepEqual(homeAfterPoll, { href: `/${tocSlug}/`, notBody: true });

    // Also test focus retention on delete button during poll update
    await cdp.evalJs(`document.querySelector('#list button[data-del="${tocSlug}"]').focus()`);
    updatedTopic.title = '目录与步骤条焦点测试（二次更新）';
    fs.writeFileSync(tocTopicPath, JSON.stringify(updatedTopic));
    let updated2 = false;
    for (let i = 0; i < 30; i++) {
      const txt = await cdp.evalJs(`document.querySelector('#list a.proj[href="/${tocSlug}/"] b')?.textContent || ''`);
      if (txt.includes('二次更新')) { updated2 = true; break; }
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.equal(updated2, true);
    const delAfterPoll = await cdp.evalJs('document.activeElement ? document.activeElement.getAttribute("data-del") : null');
    assert.equal(delAfterPoll, tocSlug, 'focus must stay on delete button after home poll re-render');

    // D. Course video WITH captions: mounts <track kind="captions">
    await cdp.navigate(`http://127.0.0.1:${port}/${capSlug}/`);
    await cdp.evalJs('document.getElementById("btn-video").click()');
    await new Promise((r) => setTimeout(r, 150));
    const capRes = await cdp.evalJs(`(() => {
      const tr = document.querySelector('#vid-el track[kind="captions"]');
      return {
        hasTrack: !!tr,
        src: tr && tr.getAttribute('src'),
        srclang: tr && tr.srclang,
        label: tr && tr.label,
        hasNote: !!document.getElementById('vid-cap-note'),
      };
    })()`);
    assert.deepEqual(capRes, { hasTrack: true, src: 'captions', srclang: 'zh', label: '中文字幕', hasNote: false });

    // E. Course video WITHOUT captions: no <track> (no 404) and no persistent missing-captions banner
    await cdp.navigate(`http://127.0.0.1:${port}/${noCapSlug}/`);
    await cdp.evalJs('document.getElementById("btn-video").click()');
    await new Promise((r) => setTimeout(r, 150));
    const noCapRes = await cdp.evalJs(`(() => {
      const tr = document.querySelector('#vid-el track[kind="captions"]');
      const vid = document.getElementById('vid');
      return {
        hasTrack: !!tr,
        hasNote: !!document.getElementById('vid-cap-note'),
        vidText: vid ? vid.textContent : '',
      };
    })()`);
    assert.equal(noCapRes.hasTrack, false);
    assert.equal(noCapRes.hasNote, false);
    assert.doesNotMatch(noCapRes.vidText, /暂无字幕/);
  } finally {
    if (cdp) await cdp.close();
    server.kill('SIGTERM');
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
