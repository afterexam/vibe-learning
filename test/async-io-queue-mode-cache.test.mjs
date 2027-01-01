import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVE = path.join(REPO, 'serve.mjs');
const SERVE_URL = pathToFileURL(SERVE).href;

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

function extractFunctionBody(src, sig) {
  const start = src.indexOf(sig);
  assert.ok(start >= 0, `Could not find ${sig} in serve.mjs`);
  const braceStart = src.indexOf('{', start);
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTpl = false;
  let esc = false;
  for (let i = braceStart; i < src.length; i++) {
    const ch = src[i];
    if (esc) { esc = false; continue; }
    if (inSingle) { if (ch === '\\') esc = true; else if (ch === '\'') inSingle = false; continue; }
    if (inDouble) { if (ch === '\\') esc = true; else if (ch === '"') inDouble = false; continue; }
    if (inTpl) { if (ch === '\\') esc = true; else if (ch === '`') inTpl = false; continue; }
    if (ch === '/' && src[i + 1] === '/') {
      const nl = src.indexOf('\n', i);
      if (nl < 0) break;
      i = nl;
      continue;
    }
    if (ch === '\'') { inSingle = true; continue; }
    if (ch === '"') { inDouble = true; continue; }
    if (ch === '`') { inTpl = true; continue; }
    if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return src.slice(start, i + 1);
  }
  throw new Error(`Unclosed function body for ${sig}`);
}

test('static guard: migrated ask, polling/mode, mutation, and background dream paths have zero sync I/O calls', () => {
  const src = fs.readFileSync(SERVE, 'utf8');
  const migratedFunctions = [
    'async function newTopic(',
    'async function clearFlags(',
    'async function recoverInterrupted(',
    'async function deleteTopic(',
    'async function prepareTopic(',
    'async function addLeaf(',
    'async function probeTopic(',
    'async function saveBackground(',
    'async function tidyRun(',
    'async function tidySave(',
    'async function titleRun(',
    'async function topicDream(',
    'async function globalDream(',
    'function keepDeleted(',
    'async function editProfile(',
    'async function askImagesAsync(',
    'async function removePending(',
    'function saveIfPageDidNot(',
    'async function ask(',
    'async function answerAsk(',
    'async function customPrompt(',
    'async function customSubmit(',
    'function runAgent(',
    'async function agentInfoAsync(',
    'function startApi(',
    'async function wajoCall(',
    'function startWajo(',
    'function startOpenAI(',
  ];

  const forbidden = /\b(?:fs\.\w+Sync|readJson|writeJson|servedTopic|availableModes|validMode|wajoKey)\s*\(/g;

  for (const sig of migratedFunctions) {
    const body = extractFunctionBody(src, sig);
    const hits = [...body.matchAll(forbidden)].map((m) => m[0]);
    assert.deepEqual(hits, [], `${sig} must not invoke sync I/O helpers, found: ${JSON.stringify(hits)}`);
  }

  // Also check saveDreamFails uses writeJsonAsync
  assert.match(src, /const saveDreamFails = \(fails\) => writeJsonAsync\(DREAM_STATE_FILE,/);
  // Router must await deleteTopic
  assert.match(src, /if \(req\.method === 'DELETE' && parts\[1\] === 'project'\) return await deleteTopic\(/);
});

let modSeq = 0;
async function loadServe(root, extraEnv = {}) {
  const saved = {};
  const env = {
    VIBE_LEARNING_HOME: root,
    VIBE_LEARNING_AGENT: 'openai',
    VIBE_LEARNING_WAJO_KEY: '',
    VIBE_LEARNING_FAST_KEY: '',
    VIBE_LEARNING_FAST_BASE: '',
    VIBE_LEARNING_MODES_TTL_MS: '80',
    ...extraEnv,
  };
  for (const [k, v] of Object.entries(env)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await import(`${SERVE_URL}?async_io_test=${++modSeq}`);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test('wajoKeyAsync and validModeAsync cache within TTL with zero disk reads and refresh on wajo-key update after TTL', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-wajo-cache-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const keyFile = path.join(root, 'wajo-key');
  fs.writeFileSync(keyFile, 'wak_initial_key\n', 'utf8');

  const mod = await loadServe(root, { VIBE_LEARNING_MODES_TTL_MS: '120' });

  const syncCalls = [];
  const asyncStats = [];
  const asyncReads = [];
  const origReadSync = fs.readFileSync;
  const origStatSync = fs.statSync;
  const origFspStat = fsp.stat;
  const origFspRead = fsp.readFile;

  fs.readFileSync = function (p, ...args) {
    if (String(p).startsWith(root)) syncCalls.push(String(p));
    return origReadSync.call(this, p, ...args);
  };
  fs.statSync = function (p, ...args) {
    if (String(p).startsWith(root)) syncCalls.push(String(p));
    return origStatSync.call(this, p, ...args);
  };
  fsp.stat = function (p, ...args) {
    if (String(p) === keyFile) asyncStats.push(String(p));
    return origFspStat.call(this, p, ...args);
  };
  fsp.readFile = function (p, ...args) {
    if (String(p) === keyFile) asyncReads.push(String(p));
    return origFspRead.call(this, p, ...args);
  };

  t.after(() => {
    fs.readFileSync = origReadSync;
    fs.statSync = origStatSync;
    fsp.stat = origFspStat;
    fsp.readFile = origFspRead;
  });

  // Ensure env var is unset while calling wajoKeyAsync/validModeAsync
  const savedWajo = process.env.VIBE_LEARNING_WAJO_KEY;
  const savedAgent = process.env.VIBE_LEARNING_AGENT;
  process.env.VIBE_LEARNING_WAJO_KEY = '';
  process.env.VIBE_LEARNING_AGENT = 'openai';
  t.after(() => {
    if (savedWajo === undefined) delete process.env.VIBE_LEARNING_WAJO_KEY;
    else process.env.VIBE_LEARNING_WAJO_KEY = savedWajo;
    if (savedAgent === undefined) delete process.env.VIBE_LEARNING_AGENT;
    else process.env.VIBE_LEARNING_AGENT = savedAgent;
  });

  // 1. Concurrent cold calls coalesce into a single stat + read
  const [k1, k2, k3] = await Promise.all([mod.wajoKeyAsync(), mod.wajoKeyAsync(), mod.wajoKeyAsync()]);
  assert.equal(k1, 'wak_initial_key');
  assert.equal(k2, 'wak_initial_key');
  assert.equal(k3, 'wak_initial_key');
  assert.deepEqual(syncCalls, []);
  assert.equal(asyncStats.length, 1);
  assert.equal(asyncReads.length, 1);

  // 2. Repeated calls within TTL (simulating repeated 4s Wajo polls) do 0 disk I/O
  for (let i = 0; i < 6; i++) {
    assert.equal(await mod.wajoKeyAsync(), 'wak_initial_key');
    assert.equal(await mod.validModeAsync('balanced'), 'balanced');
  }
  assert.deepEqual(syncCalls, []);
  assert.equal(asyncStats.length, 1);
  assert.equal(asyncReads.length, 1);

  // 3. After TTL expires with unchanged file, only stat runs (0 extra readFile)
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(await mod.wajoKeyAsync(), 'wak_initial_key');
  assert.equal(asyncStats.length, 2);
  assert.equal(asyncReads.length, 1);

  // 4. Update wajo-key on disk and wait for TTL -> new key automatically picked up
  fs.writeFileSync(keyFile, 'wak_rotated_key_v2\n', 'utf8');
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(await mod.wajoKeyAsync(), 'wak_rotated_key_v2');
  assert.equal(asyncStats.length, 3);
  assert.equal(asyncReads.length, 2);
  assert.deepEqual(syncCalls, []);
});

test('concurrent addLeaf, saveBackground, and tidySave on same topic.json preserve all fields without lost updates', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-concurrent-topic-'));
  const vlHome = path.join(tmp, 'home');
  const slug = 't-concurrent';
  const dir = path.join(vlHome, slug);
  fs.mkdirSync(path.join(dir, 'data', 'qa'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'topic.json'), JSON.stringify({
    schema: 2,
    slug,
    title: '并发写序测试',
    mode: 'deep',
    learner: '学习者',
    brief: '底稿',
    starters: ['问题1'],
    leaves: [{ t: 'L0-init', q: '初始叶子' }],
    createdAt: '2026-01-01T00:00:00.000Z',
  }, null, 2) + '\n');

  const port = await getFreePort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [SERVE, 'run'], {
    cwd: REPO,
    env: { ...process.env, VIBE_LEARNING_HOME: vlHome, VIBE_LEARNING_PORT: String(port), VIBE_LEARNING_DREAM: 'off', SENTRY_DSN: '' },
    stdio: 'ignore',
  });
  t.after(async () => {
    child.kill('SIGTERM');
    await new Promise((ok) => {
      const k = setTimeout(() => { child.kill('SIGKILL'); ok(); }, 2000);
      child.once('exit', () => { clearTimeout(k); ok(); });
    });
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(`${base}/__vl`)).ok) break; } catch { /* wait */ }
    await new Promise((r) => setTimeout(r, 50));
  }

  const hdr = { 'Content-Type': 'application/json', Origin: base };
  const [r1, r2, r3, r4] = await Promise.all([
    fetch(`${base}/${slug}/api/leaf`, { method: 'POST', headers: hdr, body: JSON.stringify({ q: '并发叶子A' }) }),
    fetch(`${base}/${slug}/api/leaf`, { method: 'POST', headers: hdr, body: JSON.stringify({ q: '并发叶子B' }) }),
    fetch(`${base}/${slug}/api/background`, { method: 'POST', headers: hdr, body: JSON.stringify({ answers: [{ q: '学过吗', multi: false, picked: ['学过'] }] }) }),
    fetch(`${base}/${slug}/api/tidysave`, { method: 'POST', headers: hdr, body: JSON.stringify({ titles: { p1: '第一章' } }) }),
  ]);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.equal(r3.status, 200);
  assert.equal(r4.status, 200);

  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'topic.json'), 'utf8'));
  const leafQs = saved.leaves.map((x) => x.q);
  assert.ok(leafQs.includes('初始叶子'));
  assert.ok(leafQs.includes('并发叶子A'), 'leaf A must not be overwritten');
  assert.ok(leafQs.includes('并发叶子B'), 'leaf B must not be overwritten');
  assert.equal(saved.probeDone, true, 'saveBackground probeDone must not be overwritten');
  assert.match(saved.background, /学过/);
  assert.equal(saved.titles?.p1, '第一章', 'tidySave titles must not be overwritten');
});

test('removePending removes pending QA asynchronously via enqueuePathWrite without sync fs calls', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-pending-async-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const mod = await loadServe(root);
  const qaFile = path.join(root, 't1', 'data', 'qa', 'qpend.json');
  fs.mkdirSync(path.dirname(qaFile), { recursive: true });
  fs.writeFileSync(qaFile, JSON.stringify({ id: 'qpend', q: '问', pending: true, blocks: [] }));

  const syncCalls = [];
  const origRead = fs.readFileSync;
  const origUnlink = fs.unlinkSync;
  fs.readFileSync = function (p, ...args) {
    if (String(p).startsWith(root)) syncCalls.push('readFileSync');
    return origRead.call(this, p, ...args);
  };
  fs.unlinkSync = function (p, ...args) {
    if (String(p).startsWith(root)) syncCalls.push('unlinkSync');
    return origUnlink.call(this, p, ...args);
  };
  t.after(() => {
    fs.readFileSync = origRead;
    fs.unlinkSync = origUnlink;
  });

  await mod.removePending(qaFile);
  assert.deepEqual(syncCalls, []);
  assert.equal(fs.existsSync(qaFile), false);
  assert.equal(mod.PATH_WRITE_QUEUES.size, 0);
});

test('POST /:slug/api/prompt and POST /:slug/api/submit + DELETE /api/project work asynchronously end-to-end', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-e2e-async-'));
  const vlHome = path.join(tmp, 'home');
  fs.mkdirSync(vlHome, { recursive: true });

  // Fake OpenAI server for background prepareTopic/probeTopic
  const aiPort = await getFreePort();
  const aiSrv = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify({ choices: [{ delta: { content: '{"scope":"s","brief":"b","starters":["q1"],"questions":[{"q":"会吗","multi":false,"options":["会","不会"]}]}' }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
  });
  await new Promise((ok) => aiSrv.listen(aiPort, '127.0.0.1', ok));
  t.after(() => new Promise((ok) => { aiSrv.close(ok); aiSrv.closeAllConnections(); }));

  const port = await getFreePort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [SERVE, 'run'], {
    cwd: REPO,
    env: {
      ...process.env,
      VIBE_LEARNING_HOME: vlHome,
      VIBE_LEARNING_PORT: String(port),
      VIBE_LEARNING_AGENT: 'openai',
      VIBE_LEARNING_OPENAI_BASE: `http://127.0.0.1:${aiPort}`,
      VIBE_LEARNING_OPENAI_MODEL: 'm',
      VIBE_LEARNING_OPENAI_KEY: 'k',
      VIBE_LEARNING_DREAM: 'off',
      SENTRY_DSN: '',
    },
    stdio: 'ignore',
  });
  t.after(async () => {
    child.kill('SIGTERM');
    await new Promise((ok) => {
      const k = setTimeout(() => { child.kill('SIGKILL'); ok(); }, 2000);
      child.once('exit', () => { clearTimeout(k); ok(); });
    });
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(`${base}/__vl`)).ok) break; } catch { /* wait */ }
    await new Promise((r) => setTimeout(r, 50));
  }

  const hdr = { 'Content-Type': 'application/json', Origin: base };
  const newRes = await fetch(`${base}/api/new`, { method: 'POST', headers: hdr, body: JSON.stringify({ q: '想学异步 IO', mode: 'custom' }) });
  assert.equal(newRes.status, 200);
  const { slug } = await newRes.json();
  assert.ok(slug);

  const promptRes = await fetch(`${base}/${slug}/api/prompt`, {
    method: 'POST',
    headers: hdr,
    body: JSON.stringify({ turns: [{ role: 'user', content: '解释事件循环' }], qa: { id: 'qcustom1', q: '解释事件循环', at: new Date().toISOString() } }),
  });
  assert.equal(promptRes.status, 200);
  assert.ok(fs.existsSync(path.join(vlHome, slug, 'data', 'prompts', 'qcustom1.txt')));

  const validAnswer = fs.readFileSync(path.join(REPO, 'eval', 'fixtures', 'answer-sample.txt'), 'utf8').trim();
  const submitRes = await fetch(`${base}/${slug}/api/submit`, {
    method: 'POST',
    headers: hdr,
    body: JSON.stringify({ qa: { id: 'qcustom1', q: '解释事件循环', at: new Date().toISOString() }, text: validAnswer }),
  });
  assert.equal(submitRes.status, 200);
  assert.ok(fs.existsSync(path.join(vlHome, slug, 'data', 'qa', 'qcustom1.json')));

  const delRes = await fetch(`${base}/api/project?slug=${slug}`, { method: 'DELETE', headers: { Origin: base } });
  assert.equal(delRes.status, 200);
  assert.equal(fs.existsSync(path.join(vlHome, slug)), false);
});

test('开题还没写完就删项目，删掉的不会又冒出来', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-delete-while-opening-'));
  const api = http.createServer((req, res) => { req.resume(); res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.write(': hi\n\n'); });
  await new Promise((r) => api.listen(0, '127.0.0.1', r));
  const port = await getFreePort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [SERVE, 'run'], {
    env: { ...process.env, VIBE_LEARNING_HOME: root, VIBE_LEARNING_PORT: String(port), VIBE_LEARNING_AGENT: 'openai', VIBE_LEARNING_OPENAI_BASE: `http://127.0.0.1:${api.address().port}`, VIBE_LEARNING_OPENAI_MODEL: 'm', VIBE_LEARNING_OPENAI_KEY: 'k', VIBE_LEARNING_FAST_KEY: '', VIBE_LEARNING_WAJO_KEY: '' },
    stdio: 'ignore',
  });
  t.after(async () => {
    child.kill();
    await new Promise((r) => (child.exitCode !== null || child.signalCode !== null ? r() : child.once('exit', r)));
    api.closeAllConnections();
    api.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  for (let i = 0; i < 100 && !(await fetch(base + '/').then((r) => r.ok, () => false)); i++) await wait(100);
  const headers = { 'Content-Type': 'application/json', Origin: base };
  for (let i = 0; i < 5; i++) {
    const { slug } = await (await fetch(base + '/api/new', { method: 'POST', headers, body: JSON.stringify({ q: '什么是导数' }) })).json();
    await wait(150);
    assert.equal((await fetch(base + '/api/project?slug=' + slug, { method: 'DELETE', headers })).status, 200);
    await wait(250);
    assert.equal(fs.existsSync(path.join(root, slug)), false, '删掉的项目又出现在数据目录里');
  }
});
