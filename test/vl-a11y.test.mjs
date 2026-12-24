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
  assert.match(home, /id="btn-motion"/);
  assert.match(home, /initMotionControl/);
  assert.match(tmpl, /id="btn-motion"/);
  assert.match(tmpl, /initMotionControl/);
  assert.match(tmpl, /bindTooltips/);
  assert.doesNotMatch(tmpl, /\[data-tip\]:hover::after/, 'pseudo-element [data-tip] tooltip should be replaced by DOM tooltip');
});

test('headless Chrome verifies SC 2.2.2 SMIL motion control (learning + home + persistence + live reduced-motion) and SC 1.4.13 tooltips (hoverable, Escape, zoom, mobile, offsets)', { skip: !CHROME }, async () => {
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
    await cdp.evalJs('localStorage.setItem("vl-tour-home","1"); localStorage.setItem("vl-tour-learn","1"); localStorage.removeItem("vl-motion-paused");');

    // 1. Learning page: SMIL motion toggle + persistence
    await cdp.navigate(`http://127.0.0.1:${port}/${slug}/`);
    const learnInit = await cdp.evalJs(`(() => {
      const btn = document.getElementById('btn-motion');
      const svg = document.querySelector('.dw svg');
      const pulse = document.querySelector('[data-anim="pulse"]');
      return {
        btnText: btn && btn.textContent,
        pressed: btn && btn.getAttribute('aria-pressed'),
        paused: svg ? svg.animationsPaused() : null,
        pulseOn: pulse ? pulse.classList.contains('st-pulse-on') : null,
      };
    })()`);
    assert.equal(learnInit.btnText, '暂停动画');
    assert.equal(learnInit.pressed, 'false');
    assert.equal(learnInit.paused, false);
    assert.equal(learnInit.pulseOn, true);

    // Click #btn-motion to pause
    await cdp.evalJs('document.getElementById("btn-motion").click()');
    await new Promise((r) => setTimeout(r, 100));
    const learnPaused = await cdp.evalJs(`(() => {
      const btn = document.getElementById('btn-motion');
      const svg = document.querySelector('.dw svg');
      const pulse = document.querySelector('[data-anim="pulse"]');
      return {
        btnText: btn.textContent,
        pressed: btn.getAttribute('aria-pressed'),
        paused: svg.animationsPaused(),
        pulseOn: pulse.classList.contains('st-pulse-on'),
        stored: localStorage.getItem('vl-motion-paused'),
      };
    })()`);
    assert.equal(learnPaused.btnText, '恢复动画');
    assert.equal(learnPaused.pressed, 'true');
    assert.equal(learnPaused.paused, true);
    assert.equal(learnPaused.pulseOn, false);
    assert.equal(learnPaused.stored, '1');

    // 2. Navigate to home page: persisted paused state applies to #models SMIL SVG
    await cdp.navigate(`http://127.0.0.1:${port}/`);
    const homePersisted = await cdp.evalJs(`(() => {
      const btn = document.getElementById('btn-motion');
      const svg = document.querySelector('#mlist .dw svg');
      return {
        hidden: btn ? btn.hidden : true,
        btnText: btn && btn.textContent,
        pressed: btn && btn.getAttribute('aria-pressed'),
        paused: svg ? svg.animationsPaused() : null,
      };
    })()`);
    assert.equal(homePersisted.hidden, false, 'home #btn-motion should be visible when SMIL model exists');
    assert.equal(homePersisted.btnText, '恢复动画');
    assert.equal(homePersisted.pressed, 'true');
    assert.equal(homePersisted.paused, true);

    // Resume on home page
    await cdp.evalJs('document.getElementById("btn-motion").click()');
    await new Promise((r) => setTimeout(r, 100));
    const homeResumed = await cdp.evalJs(`(() => ({
      pressed: document.getElementById('btn-motion').getAttribute('aria-pressed'),
      paused: document.querySelector('#mlist .dw svg').animationsPaused(),
      stored: localStorage.getItem('vl-motion-paused'),
    }))()`);
    assert.equal(homeResumed.pressed, 'false');
    assert.equal(homeResumed.paused, false);
    assert.equal(homeResumed.stored, null, 'resuming when system reduced-motion is off must clear vl-motion-paused');

    // Verify Pause -> Resume followed by OS prefers-reduced-motion: reduce on fresh page load respects OS preference
    await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await cdp.navigate(`http://127.0.0.1:${port}/${slug}/`);
    const reloadReduced = await cdp.evalJs(`(() => ({
      pressed: document.getElementById('btn-motion').getAttribute('aria-pressed'),
      paused: document.querySelector('.dw svg').animationsPaused(),
    }))()`);
    assert.equal(reloadReduced.pressed, 'true', 'fresh page load under prefers-reduced-motion: reduce must stay paused after earlier Pause->Resume');
    assert.equal(reloadReduced.paused, true);
    await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
    await cdp.navigate(`http://127.0.0.1:${port}/`);

    // 3. Live prefers-reduced-motion: reduce change on home page
    await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await new Promise((r) => setTimeout(r, 150));
    const homeRmReduce = await cdp.evalJs(`(() => ({
      pressed: document.getElementById('btn-motion').getAttribute('aria-pressed'),
      paused: document.querySelector('#mlist .dw svg').animationsPaused(),
    }))()`);
    assert.equal(homeRmReduce.pressed, 'true');
    assert.equal(homeRmReduce.paused, true);

    await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
    await new Promise((r) => setTimeout(r, 150));
    const homeRmOff = await cdp.evalJs(`(() => ({
      pressed: document.getElementById('btn-motion').getAttribute('aria-pressed'),
      paused: document.querySelector('#mlist .dw svg').animationsPaused(),
    }))()`);
    assert.equal(homeRmOff.pressed, 'false');
    assert.equal(homeRmOff.paused, false);

    // 4. Learning page: live prefers-reduced-motion + SC 1.4.13 tooltips at 1920x1080 (--z = 1.3)
    await cdp.navigate(`http://127.0.0.1:${port}/${slug}/`);
    await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(await cdp.evalJs('document.querySelector(".dw svg").animationsPaused()'), true);
    await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(await cdp.evalJs('document.querySelector(".dw svg").animationsPaused()'), false);

    // Verify stepper pulse scoping on Pause -> Resume: only current step (step 2) pulses, not earlier step 1
    const pulseResume = await cdp.evalJs(`(() => {
      const st = document.querySelector('#qa-qa1 .st.layer');
      const p1 = st.querySelector('[data-step="1"][data-anim="pulse"]');
      const p2 = st.querySelector('[data-step="2"][data-anim="pulse"]');
      st.querySelector('[data-stgo="1"]').click();
      const beforePause = { p1: p1.classList.contains('st-pulse-on'), p2: p2.classList.contains('st-pulse-on') };
      document.getElementById('btn-motion').click();
      const whilePaused = { p1: p1.classList.contains('st-pulse-on'), p2: p2.classList.contains('st-pulse-on') };
      document.getElementById('btn-motion').click();
      const afterResume = { p1: p1.classList.contains('st-pulse-on'), p2: p2.classList.contains('st-pulse-on') };
      return { beforePause, whilePaused, afterResume };
    })()`);
    assert.deepEqual(pulseResume.beforePause, { p1: false, p2: true });
    assert.deepEqual(pulseResume.whilePaused, { p1: false, p2: false });
    assert.deepEqual(pulseResume.afterResume, { p1: false, p2: true }, 'resuming motion must only pulse the active step');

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

    // 5. Mobile viewport (390x844): tooltip stays within viewport
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await new Promise((r) => setTimeout(r, 150));
    const mobileTip = await cdp.evalJs(`(() => {
      const rt = document.querySelector('#qa-qa1 .ico.rt');
      rt.scrollIntoView({ block: 'center' });
      rt.focus();
      const tip = document.getElementById('vl-tooltip');
      const tr = tip.getBoundingClientRect();
      return {
        hidden: tip.hidden,
        inViewport: tr.left >= 0 && tr.top >= 0 && tr.right <= window.innerWidth && tr.bottom <= window.innerHeight,
      };
    })()`);
    assert.equal(mobileTip.hidden, false);
    assert.equal(mobileTip.inViewport, true, 'tooltip must not clip on 390px mobile viewport');

    // 6. Auto-hide #btn-motion on pages without animations, show on data-anim-only and .st-only pages
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await cdp.navigate(`http://127.0.0.1:${port}/${slug}/#t=t-none`);
    assert.equal(await cdp.evalJs('document.getElementById("btn-motion").hidden'), true, 'text-only page without animations must hide #btn-motion');

    await cdp.evalJs('document.querySelector(".toc-i[data-go=\\"t-anim\\"]").click()');
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(await cdp.evalJs('document.getElementById("btn-motion").hidden'), false, 'page with data-anim/data-motion must show #btn-motion');

    await cdp.evalJs('document.querySelector(".toc-i[data-go=\\"t-none\\"]").click()');
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(await cdp.evalJs('document.getElementById("btn-motion").hidden'), true, 'navigating from animated page to text-only page must hide #btn-motion');

    await cdp.evalJs('document.querySelector(".toc-i[data-go=\\"t-step\\"]").click()');
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(await cdp.evalJs('document.getElementById("btn-motion").hidden'), false, 'page with .st stepper must show #btn-motion');
  } finally {
    if (cdp) await cdp.close();
    server.kill('SIGTERM');
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
