import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawn } from 'node:child_process';
import { HERE } from '../render.mjs';
import { MEASURE_DARK_CONTRAST } from '../eval/visual-eval.mjs';
import { hardColorAnswer } from './fixtures/hard-color-figures.mjs';

const CHROME = process.env.CHROME || ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium'].find((p) => fs.existsSync(p));
const read = (f) => fs.readFileSync(path.join(HERE, f), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('手动选的暗色和跟随系统的暗色是同一套颜色', () => {
  const css = read('vendor/vl-theme.css');
  const block = (re) => {
    const m = re.exec(css);
    assert.ok(m, String(re));
    return m[1].split('\n').map((l) => l.trim()).filter((l) => l.startsWith('--'));
  };
  const system = block(/@media \(prefers-color-scheme: dark\) \{\s*:root:not\(\[data-theme="light"\]\) \{([^}]*)\}/);
  const picked = block(/\n:root\[data-theme="dark"\] \{([^}]*--paper[^}]*)\}/);
  assert.ok(system.length > 20);
  assert.deepEqual(picked, system);
});

test('每个页面都有切换图标，明暗在样式之前就定好', () => {
  for (const f of ['template.html', 'home.html', 'profile.html']) {
    const html = read(f);
    const js = html.indexOf('<script src="/_vendor/vl-theme.js"></script>');
    assert.ok(js > 0 && js < html.indexOf('/_vendor/vl-theme.css') && js < html.indexOf('<style>'), f);
    assert.equal(html.match(/data-theme-toggle/g).length, 1, f);
  }
  assert.match(read('render.mjs'), /m\('vendor\/vl-theme\.js'\)[\s\S]*m\('vendor\/vl-theme\.js'\)/);
});

function loadTheme({ dark = false, stored = {}, blocked = false } = {}) {
  const attrs = {};
  const on = {};
  const button = { title: '', attrs: {}, setAttribute(k, v) { this.attrs[k] = v; }, closest: () => button };
  const mql = { matches: dark, addEventListener: (t, f) => { mql.fire = f; } };
  const events = [];
  const window = { matchMedia: () => mql, addEventListener: (t, f) => { on[t] = f; }, dispatchEvent: (e) => events.push(e.type) };
  const guard = (f) => (...a) => { if (blocked) throw new Error('SecurityError'); return f(...a); };
  const ctx = {
    window,
    Event: class { constructor(type) { this.type = type; } },
    localStorage: { getItem: guard((k) => stored[k] ?? null), setItem: guard((k, v) => { stored[k] = v; }), removeItem: guard((k) => { delete stored[k]; }) },
    document: {
      readyState: 'complete',
      documentElement: { getAttribute: (k) => attrs[k] ?? null, setAttribute: (k, v) => { attrs[k] = v; }, removeAttribute: (k) => { delete attrs[k]; } },
      querySelectorAll: () => [button],
      addEventListener: (t, f) => { on[t] = f; },
    },
  };
  vm.runInNewContext(read('vendor/vl-theme.js'), ctx);
  return { attrs, stored, button, mql, events, theme: window.VLTheme, click: () => on.click({ target: button }), storage: (key) => on.storage({ key }) };
}

test('没选过跟系统走，点一下记住，再点回系统那种就恢复跟随', () => {
  const p = loadTheme({ dark: true });
  assert.equal(p.attrs['data-theme'], undefined);
  assert.equal(p.theme.current(), 'dark');
  assert.equal(p.button.attrs['aria-label'], '切换到浅色');
  assert.equal(p.button.attrs['aria-pressed'], 'true');
  p.click();
  assert.equal(p.attrs['data-theme'], 'light');
  assert.equal(p.stored['vl-theme'], 'light');
  assert.equal(p.button.attrs['aria-label'], '切换到暗色');
  assert.equal(p.button.attrs['aria-pressed'], 'false');
  assert.deepEqual(p.events, ['vl-theme-change']);
  assert.equal(loadTheme({ dark: true, stored: { 'vl-theme': 'light' } }).attrs['data-theme'], 'light');
  p.click();
  assert.equal(p.attrs['data-theme'], undefined);
  assert.equal('vl-theme' in p.stored, false);
  assert.equal(p.theme.current(), 'dark');
});

test('别的标签页切了这边跟着变；存不了也能切；存了怪值当没选', () => {
  const p = loadTheme();
  p.stored['vl-theme'] = 'dark';
  p.storage('vl-theme');
  assert.equal(p.attrs['data-theme'], 'dark');
  const q = loadTheme({ blocked: true });
  q.click();
  assert.equal(q.theme.current(), 'dark');
  assert.equal(loadTheme({ stored: { 'vl-theme': 'x"y' } }).attrs['data-theme'], undefined);
});

async function openBrowser(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-theme-home-'));
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-theme-chrome-'));
  const dir = path.join(home, 'figs');
  fs.mkdirSync(path.join(dir, 'data', 'qa'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'topic.json'), JSON.stringify({ slug: 'figs', title: '寄信', scope: '暗色下的图', learner: '测试', starters: ['怎么干的？'] }));
  fs.writeFileSync(path.join(dir, 'data', 'qa', 'qa-hard.json'), JSON.stringify(hardColorAnswer()));
  const freePort = () => new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
  const port = await freePort();
  const cdpPort = await freePort();
  const procs = [
    spawn(process.execPath, [path.join(HERE, 'serve.mjs'), 'run'], { env: { ...process.env, VIBE_LEARNING_HOME: home, VIBE_LEARNING_PORT: String(port) }, stdio: 'ignore' }),
    spawn(CHROME, ['--headless=new', '--no-sandbox', '--disable-gpu', `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`, '--window-size=1280,900', 'about:blank'], { stdio: 'ignore' }),
  ];
  let ws = null;
  t.after(async () => {
    try { ws?.close(); } catch { ws = null; }
    await Promise.all(procs.map((p) => new Promise((done) => {
      if (p.exitCode !== null || p.signalCode !== null) return done();
      const timer = setTimeout(() => p.kill('SIGKILL'), 2000);
      p.once('exit', () => { clearTimeout(timer); done(); });
      p.kill('SIGTERM');
    })));
    for (const d of [home, profile]) { try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 }); } catch (e) { if (e.code !== 'ENOTEMPTY') throw e; } }
  });
  const until = async (what, f) => {
    for (let i = 0; i < 150; i++) {
      try { const v = await f(); if (v) return v; } catch { await sleep(0); }
      await sleep(100);
    }
    throw new Error('等不到：' + what);
  };
  await until('服务', async () => (await fetch(`http://127.0.0.1:${port}/__vl`)).ok);
  const target = await until('Chrome', async () => (await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json()).find((x) => x.type === 'page'));
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.addEventListener('open', resolve, { once: true }); ws.addEventListener('error', reject, { once: true }); });
  let seq = 0;
  const pending = new Map();
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(String(ev.data));
    if (!pending.has(m.id)) return;
    const { resolve, reject } = pending.get(m.id);
    pending.delete(m.id);
    if (m.error) reject(new Error(m.error.message)); else resolve(m.result);
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params })); });
  const js = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  await send('Page.enable');
  return {
    send, js, until,
    base: `http://127.0.0.1:${port}`,
    system: (value) => send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value }] }),
    size: (width, height, mobile = false) => send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile }),
    open: async (url, ready) => { await send('Page.navigate', { url: 'about:blank' }); await send('Page.navigate', { url }); await until(url, () => js(`location.href !== 'about:blank' && document.readyState === 'complete' && Boolean(${ready})`)); await sleep(300); },
  };
}

const COLORS = `JSON.stringify([...document.querySelectorAll('#main .dw > svg')].map((svg) => [svg, ...svg.querySelectorAll('rect, circle, path, line, text, stop')].map((el) => { const s = getComputedStyle(el); return [s.fill, s.stroke, s.stopColor, s.backgroundColor].join('|'); })))`;
const BRIGHT = `(() => {
  const lum = (s) => { const m = /rgba?\\(([^)]+)\\)/.exec(s || ''); if (!m) return null; const [r, g, b, a = 1] = m[1].split(',').map(Number); const f = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return a < 0.5 ? null : 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
  const out = [];
  document.querySelectorAll('#main .dw > svg').forEach((svg, i) => {
    const b = svg.getBoundingClientRect();
    const hit = (what, c) => { const l = lum(c); if (l !== null && l > 0.6) out.push(i + ' ' + what + ' ' + c); };
    hit('background', getComputedStyle(svg).backgroundColor);
    svg.querySelectorAll('rect, circle').forEach((el) => { const r = el.getBoundingClientRect(); if (r.width * r.height > b.width * b.height * 0.02) hit(el.outerHTML.slice(0, 80), getComputedStyle(el).fill); });
  });
  return out;
})()`;

test('Chrome：写死白底的图在暗色下不刺眼、字看得清，切回浅色和原来一样', { skip: !CHROME }, async (t) => {
  const b = await openBrowser(t);
  const ready = `document.querySelectorAll('#main .dw > svg').length >= 6`;
  await b.system('light');
  await b.open(`${b.base}/figs/`, ready);
  const light = await b.js(COLORS);
  assert.equal(await b.js(`document.querySelectorAll('[data-vl-tone]').length`), 0);

  await b.system('dark');
  await b.open(`${b.base}/figs/`, ready);
  assert.deepEqual(await b.js(BRIGHT), []);
  const seen = JSON.parse(await b.js(MEASURE_DARK_CONTRAST));
  assert.equal(seen.isDark, true);
  assert.ok(seen.checked >= 20, String(seen.checked));
  assert.deepEqual(seen.issues, []);
  const figs = await b.js(`(() => {
    const g = [...document.querySelectorAll('#main .dw > svg')];
    const by = (i, s) => { const e = g[i].querySelector(s); return e.getAttribute('style') + '|' + e.getAttribute('fill') + '|' + getComputedStyle(e).fill; };
    return { sheet: getComputedStyle(document.querySelector('#main .a')).backgroundColor, darkBg: by(3, 'rect'), tokens: g[4].outerHTML.includes('data-vl-tone'), mark: by(2, 'rect:nth-of-type(2)') };
  })()`);
  assert.match(figs.darkBg, /rgb\(15, 23, 42\)$/);
  assert.equal(figs.tokens, false);

  await b.js(`document.querySelector('[data-theme-toggle]').click()`);
  assert.equal(await b.js(COLORS), light);
  assert.equal(await b.js(`document.querySelectorAll('[data-vl-tone], [data-vl-contrast-guard]').length`), 0);
  await b.js(`document.querySelector('[data-theme-toggle]').click()`);
  assert.deepEqual(await b.js(BRIGHT), []);
  await b.js(`document.querySelector('.st [data-stmove="1"]').click()`);
  await sleep(700);
  assert.deepEqual(JSON.parse(await b.js(MEASURE_DARK_CONTRAST)).issues, []);
});

test('Chrome：图标在手机屏幕右上角点得到，选过的刷新和换页都还在', { skip: !CHROME }, async (t) => {
  const b = await openBrowser(t);
  await b.system('light');
  const paper = `getComputedStyle(document.body).backgroundColor`;
  const pages = { '/figs/': `document.querySelector('#main .dw > svg')`, '/': `document.querySelector('#list .proj')`, '/_profile/': `document.querySelector('.back')` };
  for (const width of [360, 390, 412]) {
    await b.size(width, 800, true);
    for (const [url, ready] of Object.entries(pages)) {
      await b.open(b.base + url, ready);
      const r = await b.js(`(() => { const e = document.querySelector('[data-theme-toggle]'); const r = e.getBoundingClientRect(); const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return { right: innerWidth - r.right, top: r.top, w: r.width, h: r.height, hit: e.contains(top), wide: document.documentElement.scrollWidth - innerWidth }; })()`);
      const where = `${url} ${width} ${JSON.stringify(r)}`;
      assert.ok(r.right >= 0 && r.right <= 30 && r.top >= 0 && r.top <= 70, where);
      assert.ok(r.w >= 30 && r.h >= 30 && r.hit && r.wide <= 0, where);
      if (url === '/figs/' && width >= 390) assert.ok(await b.js(`!document.getElementById('btn-motion').hidden && document.getElementById('btn-tour').getBoundingClientRect().bottom < 50`), '手机上顶栏按钮要排在一行 ' + width);
    }
  }
  await b.open(b.base + '/figs/', pages['/figs/']);
  assert.equal(await b.js(paper), 'rgb(242, 244, 247)');
  await b.js(`document.querySelector('[data-theme-toggle]').click()`);
  assert.equal(await b.js(paper), 'rgb(15, 20, 26)');
  for (const [url, ready] of Object.entries(pages)) {
    await b.open(b.base + url, ready);
    assert.equal(await b.js(paper), 'rgb(15, 20, 26)', url);
    assert.equal(await b.js(`getComputedStyle(document.documentElement).colorScheme`), 'dark', url);
  }
});
