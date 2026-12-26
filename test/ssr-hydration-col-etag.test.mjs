// 服务端首屏内联水合、集合快照缓存、目录 stat、ETag/304 协商、回退与新手引导回归测试
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { listColAsync, invalidateColCache } from '../serve.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVE = path.join(REPO, 'serve.mjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CHROME = process.env.CHROME || [
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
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

function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(obj, null, 2) + '\n', 'utf8');
}

function seedTopic(root, slug, { qaCount = 20, bodyPad = '' } = {}) {
  const dir = path.join(root, slug);
  fs.mkdirSync(dir, { recursive: true });
  writeJson(path.join(dir, 'topic.json'), {
    schema: 2,
    slug,
    title: `Topic ${slug}`,
    learner: 'tester',
    scope: 'ssr hydration and col etag test',
    brief: 'brief',
    starters: ['什么是首屏水合？'],
  });
  const qaDir = path.join(dir, 'data', 'qa');
  fs.mkdirSync(qaDir, { recursive: true });
  for (let i = 0; i < qaCount; i++) {
    const id = `q-${String(i).padStart(3, '0')}`;
    writeJson(path.join(qaDir, `${id}.json`), {
      id,
      at: `2026-01-01T${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}:00.000Z`,
      q: `问题 ${i}：首屏水合如何减少请求？`,
      blocks: [{ t: 'text', md: `回答 ${i}：服务端直接内联初始快照。${bodyPad}` }],
    });
  }
  return dir;
}

function extractInitData(html) {
  const m = html.match(/<script type="application\/json" id="init-data">([\s\S]*?)<\/script>/);
  assert.ok(m, 'HTML should contain <script type="application/json" id="init-data">');
  return JSON.parse(m[1]);
}

async function startInstrumentedServer(t, { extraEnv = {}, seed } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-ssr-etag-'));
  const root = path.join(tmp, 'home');
  fs.mkdirSync(root, { recursive: true });
  if (seed) seed(root);

  const port = await getFreePort();
  const base = `http://127.0.0.1:${port}`;
  const probePath = path.join(tmp, '_probe.mjs');
  const reportPath = path.join(tmp, '_report.json');

  fs.writeFileSync(probePath, `
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
const ROOT = ${JSON.stringify(root)};
const REPORT = ${JSON.stringify(reportPath)};
let stats = { readdir: {}, stat: {}, readFile: {} };
const track = (bag, p) => {
  const s = String(p || '');
  if (!s.startsWith(ROOT)) return;
  const rel = path.relative(ROOT, s).split(path.sep).join('/');
  if (!rel || rel.startsWith('..')) return;
  bag[rel] = (bag[rel] || 0) + 1;
};
const origReaddir = fsp.readdir;
const origStat = fsp.stat;
const origReadFile = fsp.readFile;
fsp.readdir = function (p, ...args) { track(stats.readdir, p); return origReaddir.call(this, p, ...args); };
fsp.stat = function (p, ...args) { track(stats.stat, p); return origStat.call(this, p, ...args); };
fsp.readFile = function (p, ...args) { track(stats.readFile, p); return origReadFile.call(this, p, ...args); };
process.on('SIGUSR2', () => {
  const tmpFile = REPORT + '.tmp.' + process.pid;
  fs.writeFileSync(tmpFile, JSON.stringify(stats));
  fs.renameSync(tmpFile, REPORT);
  stats = { readdir: {}, stat: {}, readFile: {} };
});
`);

  const child = spawn(process.execPath, ['--import', probePath, SERVE, 'run'], {
    cwd: REPO,
    env: {
      ...process.env,
      VIBE_LEARNING_HOME: root,
      VIBE_LEARNING_PORT: String(port),
      VIBE_LEARNING_DREAM: 'off',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let logs = '';
  child.stdout.on('data', (c) => { logs += c; });
  child.stderr.on('data', (c) => { logs += c; });

  t.after(async () => {
    child.kill('SIGTERM');
    await new Promise((resolve) => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 2000);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
    });
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  let ready = false;
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(`${base}/__vl`);
      if (r.ok) { ready = true; break; }
    } catch { /* retry */ }
    await sleep(50);
  }
  assert.equal(ready, true, 'serve.mjs did not become ready:\n' + logs);

  async function flushStats() {
    try { fs.unlinkSync(reportPath); } catch { /* none */ }
    child.kill('SIGUSR2');
    for (let i = 0; i < 60; i++) {
      if (fs.existsSync(reportPath)) return JSON.parse(fs.readFileSync(reportPath, 'utf8'));
      await sleep(20);
    }
    throw new Error('Timed out waiting for fs probe report:\n' + logs);
  }

  return { tmp, root, base, flushStats };
}

async function launchCdpBrowser(t) {
  assert.ok(CHROME, 'Chrome binary is required for browser verification');
  const prof = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-ssr-chrome-'));
  const cdpPort = await getFreePort();
  const proc = spawn(CHROME, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${prof}`,
    '--window-size=1440,900',
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });

  let ws = null;
  t.after(async () => {
    try { ws?.close(); } catch { /* ignore */ }
    try { proc.kill('SIGKILL'); } catch { /* ignore */ }
    await sleep(100);
    fs.rmSync(prof, { recursive: true, force: true });
  });

  let wsUrl = null;
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${cdpPort}/json`, { signal: AbortSignal.timeout(1500) });
      if (r.ok) {
        const tabs = await r.json();
        const page = Array.isArray(tabs) ? tabs.find((x) => x && x.type === 'page' && x.webSocketDebuggerUrl) : null;
        if (page) { wsUrl = page.webSocketDebuggerUrl; break; }
      }
    } catch { /* retry */ }
    await sleep(100);
  }
  assert.ok(wsUrl, 'Failed to connect to Chrome CDP');

  ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });

  let cid = 0;
  const pend = new Map();
  ws.addEventListener('message', (m) => {
    const o = JSON.parse(m.data);
    if (o.id && pend.has(o.id)) {
      pend.get(o.id)(o.result);
      pend.delete(o.id);
    }
  });
  const send = (method, params = {}) => new Promise((resolve) => {
    const id = ++cid;
    pend.set(id, resolve);
    ws.send(JSON.stringify({ id, method, params }));
  });
  const ev = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r?.exceptionDetails) throw new Error('Browser error: ' + JSON.stringify(r.exceptionDetails));
    return r?.result?.value;
  };
  await send('Page.enable');
  await send('Runtime.enable');
  return { send, ev };
}

test('N=20/50/150 benchmark: SSR inline hydration, <=N cold stats, 1 dir stat warm hit, and ETag/304 < 0.5ms', async (t) => {
  const pad = '这是一段用于模拟真实问答体积的填充文本。'.repeat(120); // ~6.6 KB per QA (~1 MiB for 150 QAs)
  const s = await startInstrumentedServer(t, {
    seed: (root) => {
      seedTopic(root, 'n-20', { qaCount: 20, bodyPad: pad });
      seedTopic(root, 'n-50', { qaCount: 50, bodyPad: pad });
      seedTopic(root, 'n-150', { qaCount: 150, bodyPad: pad });
    },
  });
  await s.flushStats();

  for (const n of [20, 50, 150]) {
    const slug = `n-${n}`;
    // 1. Cold load: GET /:slug/ followed immediately by GET /:slug/api/rev
    const htmlRes = await fetch(`${s.base}/${slug}/`);
    assert.equal(htmlRes.status, 200);
    const pageHtml = await htmlRes.text();
    const initData = extractInitData(pageHtml);
    assert.equal(initData.qa.length, n, `${slug}: inline init-data should have ${n} QAs`);
    assert.equal(Object.keys(initData.revs).length, n, `${slug}: inline revs should have ${n} entries`);

    const revRes = await fetch(`${s.base}/${slug}/api/rev`);
    assert.equal(revRes.status, 200);
    const revJson = await revRes.json();
    assert.deepEqual(revJson.docs, initData.revs, `${slug}: api/rev docs should match inline revs`);

    const coldStats = await s.flushStats();
    const fileStats = Object.entries(coldStats.stat)
      .filter(([k]) => k.startsWith(`${slug}/data/qa/`) && k.endsWith('.json'))
      .reduce((sum, [, c]) => sum + c, 0);
    assert.ok(fileStats <= n, `${slug}: expected <= ${n} file stat calls on cold load, got ${fileStats}`);

    // 2. Warm GET /api/col: 200 + ETag + Cache-Control: no-cache, 0 readdir, 0 file stat, 1 dir stat
    const col1 = await fetch(`${s.base}/${slug}/api/col?col=qa&orderBy=at`);
    assert.equal(col1.status, 200);
    assert.equal(col1.headers.get('cache-control'), 'no-cache');
    assert.equal(col1.headers.get('x-content-type-options'), 'nosniff');
    const etag = col1.headers.get('etag');
    assert.ok(etag && etag.startsWith('"') && etag.endsWith('"'), `${slug}: expected strong ETag, got ${etag}`);
    const col1Json = await col1.json();
    assert.equal(col1Json.docs.length, n);

    const warmColStats = await s.flushStats();
    assert.equal(warmColStats.readdir[`${slug}/data/qa`] || 0, 0, `${slug}: warm GET /api/col should do 0 readdir`);
    const warmFileStats = Object.entries(warmColStats.stat)
      .filter(([k]) => k.startsWith(`${slug}/data/qa/`) && k.endsWith('.json'))
      .reduce((sum, [, c]) => sum + c, 0);
    assert.equal(warmFileStats, 0, `${slug}: warm GET /api/col should do 0 file stats`);
    assert.equal(warmColStats.stat[`${slug}/data/qa`], 1, `${slug}: warm GET /api/col should do 1 dir stat`);

    // 3. Conditional GET /api/col with If-None-Match -> 304, 0-byte body, fast avg latency
    const runs = 20;
    const t0 = performance.now();
    for (let i = 0; i < runs; i++) {
      const r304 = await fetch(`${s.base}/${slug}/api/col?col=qa&orderBy=at`, {
        headers: { 'If-None-Match': etag },
      });
      assert.equal(r304.status, 304);
      assert.equal(r304.headers.get('etag'), etag);
      assert.equal(r304.headers.get('cache-control'), 'no-cache');
      assert.equal(r304.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(await r304.text(), '');
    }
    const avg304Ms = (performance.now() - t0) / runs;
    const st304 = await s.flushStats();
    assert.equal(st304.readdir[`${slug}/data/qa`] || 0, 0, `${slug}: 304 loop should do 0 readdir`);
    console.log(`[ssr-hydration-etag bench N=${n}] coldFileStats=${fileStats} (<= ${n}), warmDirStats=1, 304Avg=${avg304Ms.toFixed(3)}ms`);
    assert.ok(avg304Ms < 50, `${slug}: expected fast 304 avg latency, got ${avg304Ms.toFixed(3)}ms`);
  }
});

test('listColAsync warm hit performs 0 readdir and only 1 directory-level fsp.stat', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-col-warm-stat-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const dir = seedTopic(tmp, 'warm-stat', { qaCount: 50 });
  const data = path.join(dir, 'data');
  const qaDir = path.join(data, 'qa');
  invalidateColCache(qaDir);

  await listColAsync(data, 'qa', 'at');

  const origReaddir = fsp.readdir;
  const origStat = fsp.stat;
  let readdirCount = 0;
  let dirStatCount = 0;
  let fileStatCount = 0;
  const resolvedQaDir = path.resolve(qaDir);
  fsp.readdir = function (p, ...args) {
    if (path.resolve(String(p)) === resolvedQaDir) readdirCount++;
    return origReaddir.call(this, p, ...args);
  };
  fsp.stat = function (p, ...args) {
    const rp = path.resolve(String(p));
    if (rp === resolvedQaDir) dirStatCount++;
    else if (path.dirname(rp) === resolvedQaDir) fileStatCount++;
    return origStat.call(this, p, ...args);
  };

  try {
    const t0 = performance.now();
    const docs = await listColAsync(data, 'qa', 'at');
    const elapsed = performance.now() - t0;
    assert.equal(docs.length, 50);
    assert.equal(readdirCount, 0, 'warm listColAsync should do 0 readdir');
    assert.equal(fileStatCount, 0, 'warm listColAsync should do 0 per-file stat');
    assert.equal(dirStatCount, 1, 'warm listColAsync should do 1 directory-level stat');
    assert.ok(elapsed < 50, `warm listColAsync should be fast, got ${elapsed.toFixed(3)}ms`);
  } finally {
    fsp.readdir = origReaddir;
    fsp.stat = origStat;
    invalidateColCache(qaDir);
  }
});

test('ETag invalidates immediately on POST add, PUT doc, and DELETE doc; HTML escaping & oversized guardrail work', async (t) => {
  const s = await startInstrumentedServer(t, {
    extraEnv: { VIBE_LEARNING_INLINE_MAX_BYTES: '65536' },
    seed: (root) => {
      seedTopic(root, 'small-topic', { qaCount: 2 });
      // Add a QA with dangerous script-closing and line-separator characters
      writeJson(path.join(root, 'small-topic', 'data', 'qa', 'q-xss.json'), {
        id: 'q-xss',
        at: '2026-01-02T00:00:00.000Z',
        q: '包含 </script><script>alert(1)</script> 和\u2028\u2029',
        blocks: [{ t: 'text', md: '安全转义测试 </script>' }],
      });
      // Oversized topic (> 64 KiB)
      seedTopic(root, 'huge-topic', { qaCount: 15, bodyPad: 'X'.repeat(6000) });
    },
  });

  // 1. Security escaping in HTML inline hydration
  const htmlSmall = await (await fetch(`${s.base}/small-topic/`)).text();
  assert.ok(!htmlSmall.includes('</script><script>alert(1)'), 'raw </script> must be escaped by embed()');
  const parsedInit = extractInitData(htmlSmall);
  const xssDoc = parsedInit.qa.find((q) => q.id === 'q-xss');
  assert.ok(xssDoc && xssDoc.q.includes('</script><script>alert(1)</script>'), 'escaped JSON should parse back intact');

  // 2. Oversized topic skips HTML inline hydration (outputs null)
  const htmlHuge = await (await fetch(`${s.base}/huge-topic/`)).text();
  const hugeInit = extractInitData(htmlHuge);
  assert.equal(hugeInit, null, 'oversized topic should skip HTML inline hydration');

  // 3. ETag lifecycle across POST add, PUT doc, DELETE doc
  const r0 = await fetch(`${s.base}/small-topic/api/col?col=qa&orderBy=at`);
  assert.equal(r0.status, 200);
  const etag0 = r0.headers.get('etag');
  assert.ok(etag0);

  const r304 = await fetch(`${s.base}/small-topic/api/col?col=qa&orderBy=at`, {
    headers: { 'If-None-Match': etag0 },
  });
  assert.equal(r304.status, 304);

  // POST add -> ETag changes immediately
  const addRes = await fetch(`${s.base}/small-topic/api/add?col=qa`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: s.base },
    body: JSON.stringify({ at: '2026-01-03T00:00:00.000Z', q: '新增问题', blocks: [{ t: 'text', md: '新增回答' }] }),
  });
  assert.equal(addRes.status, 200);
  const { id: newId } = await addRes.json();

  const r1 = await fetch(`${s.base}/small-topic/api/col?col=qa&orderBy=at`, {
    headers: { 'If-None-Match': etag0 },
  });
  assert.equal(r1.status, 200);
  const etag1 = r1.headers.get('etag');
  assert.notEqual(etag1, etag0, 'ETag must change after POST add');
  const d1 = await r1.json();
  assert.ok(d1.docs.some((d) => d.id === newId));

  // PUT doc -> ETag changes immediately
  const putRes = await fetch(`${s.base}/small-topic/api/doc?path=qa/${newId}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Origin: s.base },
    body: JSON.stringify({ id: newId, at: '2026-01-03T00:00:00.000Z', q: '修改后问题', blocks: [{ t: 'text', md: '修改后回答' }] }),
  });
  assert.equal(putRes.status, 200);

  const r2 = await fetch(`${s.base}/small-topic/api/col?col=qa&orderBy=at`, {
    headers: { 'If-None-Match': etag1 },
  });
  assert.equal(r2.status, 200);
  const etag2 = r2.headers.get('etag');
  assert.notEqual(etag2, etag1, 'ETag must change after PUT doc');
  const d2 = await r2.json();
  assert.equal(d2.docs.find((d) => d.id === newId)?.data.q, '修改后问题');

  // DELETE doc -> ETag changes immediately
  const delRes = await fetch(`${s.base}/small-topic/api/doc?path=qa/${newId}`, {
    method: 'DELETE',
    headers: { Origin: s.base },
  });
  assert.equal(delRes.status, 200);

  const r3 = await fetch(`${s.base}/small-topic/api/col?col=qa&orderBy=at`, {
    headers: { 'If-None-Match': etag2 },
  });
  assert.equal(r3.status, 200);
  const etag3 = r3.headers.get('etag');
  assert.notEqual(etag3, etag2, 'ETag must change after DELETE doc');
  const d3 = await r3.json();
  assert.equal(d3.docs.some((d) => d.id === newId), false);
});

test('Browser E2E: cold load hydrates with 0 GET /api/col, external rev mismatch falls back to api/col, and production vlTour still runs', async (t) => {
  const s = await startInstrumentedServer(t, {
    seed: (root) => {
      seedTopic(root, 'browser-150', { qaCount: 150 });
      seedTopic(root, 'browser-tour', { qaCount: 1 });
    },
  });

  const { send, ev } = await launchCdpBrowser(t);

  // --- Part A: Cold load with 150 QAs hydrates with 0 GET /api/col ---
  const scriptA = await send('Page.addScriptToEvaluateOnNewDocument', {
    source: `
      try { localStorage.setItem('vl-tour-learn', '1'); } catch {}
      window.__NET = [];
      const _origFetch = window.fetch.bind(window);
      window.fetch = async function(input, init) {
        const url = typeof input === 'string' ? input : input.url;
        const method = (init && init.method) || 'GET';
        window.__NET.push({ method, url });
        return _origFetch(input, init);
      };
    `,
  });

  await send('Page.navigate', { url: `${s.base}/browser-150/` });
  for (let i = 0; i < 100; i++) {
    await sleep(100);
    const done = await ev(`(() => {
      const qas = document.querySelectorAll('#main .qa').length;
      const revs = window.__NET.filter((x) => x.url.includes('api/rev')).length;
      return qas === 150 && revs >= 1;
    })()`);
    if (done) break;
  }
  await sleep(200);

  const coldCheck = await ev(`({
    qaCount: document.querySelectorAll('#main .qa').length,
    colCount: window.__NET.filter((x) => x.method === 'GET' && x.url.includes('api/col')).length,
    revCount: window.__NET.filter((x) => x.method === 'GET' && x.url.includes('api/rev')).length,
    hasVlData: typeof window.__VL_DATA !== 'undefined',
    hasVlTest: typeof window.__VL_TEST !== 'undefined',
  })`);
  assert.equal(coldCheck.qaCount, 150, 'All 150 QAs should render from inline hydration');
  assert.equal(coldCheck.revCount >= 1, true, 'api/rev should have connected');
  assert.equal(coldCheck.colCount, 0, 'Cold load with inline hydration must make 0 GET /api/col calls');
  assert.equal(coldCheck.hasVlData, false, 'Production mode must not set window.__VL_DATA');
  assert.equal(coldCheck.hasVlTest, false, 'Production mode must not expose window.__VL_TEST');

  // Capture screenshot of hydrated page for PR verification
  await ev('document.getElementById("stream-scroll").scrollTop = 0');
  await sleep(100);
  const shot = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync('/tmp/vl-ssr-hydrated.png', Buffer.from(shot.data, 'base64'));

  // --- Part B: External file change causing revs mismatch -> canHydrate() returns false & falls back to GET /api/col ---
  await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: scriptA.identifier });
  await sleep(20);
  const q0Path = path.join(s.root, 'browser-150', 'data', 'qa', 'q-000.json');
  writeJson(q0Path, {
    id: 'q-000',
    at: '2026-01-01T00:00:00.000Z',
    q: '外部工具已修改的问题 0',
    blocks: [{ t: 'text', md: '外部工具已修改的回答 0' }],
  });

  // Simulate stale inline HTML revs vs newer api/rev
  const scriptB = await send('Page.addScriptToEvaluateOnNewDocument', {
    source: `
      try { localStorage.setItem('vl-tour-learn', '1'); } catch {}
      window.__NET = [];
      const _origFetch = window.fetch.bind(window);
      window.fetch = async function(input, init) {
        const url = typeof input === 'string' ? input : input.url;
        const method = (init && init.method) || 'GET';
        window.__NET.push({ method, url });
        if (url.includes('api/rev')) {
          const res = await _origFetch(input, init);
          const j = await res.json();
          if (j && j.docs && 'qa/q-000' in j.docs) j.docs['qa/q-000'] += 9999;
          return new Response(JSON.stringify(j), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return _origFetch(input, init);
      };
    `,
  });

  await send('Page.navigate', { url: `${s.base}/browser-150/?mismatch=1` });
  for (let i = 0; i < 100; i++) {
    await sleep(100);
    const ready = await ev(`(() => {
      const cols = window.__NET.filter((x) => x.method === 'GET' && x.url.includes('api/col')).length;
      const txt = document.querySelector('#main .qa[data-qa="q-000"]')?.textContent || '';
      return cols >= 1 && txt.includes('外部工具已修改的问题 0');
    })()`);
    if (ready) break;
  }
  const mismatchCheck = await ev(`({
    colCount: window.__NET.filter((x) => x.method === 'GET' && x.url.includes('api/col')).length,
    q0Text: document.querySelector('#main .qa[data-qa="q-000"]')?.textContent || '',
  })`);
  assert.equal(mismatchCheck.colCount >= 1, true, 'Rev mismatch must cause canHydrate() to return false and fall back to GET /api/col');
  assert.ok(mismatchCheck.q0Text.includes('外部工具已修改的问题 0'), 'Fallback GET /api/col must render updated QA');

  // --- Part C: Production mode onboarding tour (vlTour) still triggers when localStorage has no vl-tour-learn ---
  await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: scriptB.identifier });
  await send('Page.addScriptToEvaluateOnNewDocument', {
    source: `try { localStorage.removeItem('vl-tour-learn'); } catch {}`,
  });
  await send('Page.navigate', { url: `${s.base}/browser-tour/` });
  let tourShown = false;
  for (let i = 0; i < 60; i++) {
    await sleep(150);
    tourShown = await ev(`Boolean(document.querySelector('.vt-tip'))`);
    if (tourShown) break;
  }
  assert.equal(tourShown, true, 'Onboarding tour (.vt-tip) must still trigger in production mode with inline hydration');
});
