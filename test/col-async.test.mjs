import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { listColAsync, invalidateColCache } from '../serve.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVE = path.join(REPO, 'serve.mjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

function seedTopic(root, slug, { qaCount = 3, withQaDir = true } = {}) {
  const dir = path.join(root, slug);
  fs.mkdirSync(dir, { recursive: true });
  writeJson(path.join(dir, 'topic.json'), {
    schema: 2,
    slug,
    title: `Topic ${slug}`,
    learner: 'tester',
    scope: 'col async test',
    brief: 'brief',
    starters: ['q1'],
  });
  if (withQaDir) {
    const qaDir = path.join(dir, 'data', 'qa');
    fs.mkdirSync(qaDir, { recursive: true });
    for (let i = 0; i < qaCount; i++) {
      const id = `q-${String(i).padStart(3, '0')}`;
      writeJson(path.join(qaDir, `${id}.json`), {
        id,
        at: `2026-01-01T00:00:${String(i % 60).padStart(2, '0')}.000Z`,
        q: `Question ${i}`,
        blocks: [{ t: 'text', md: `Answer ${i}` }],
      });
    }
  }
  return dir;
}

async function startServer(t, { extraEnv = {} } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-col-async-'));
  const vlHome = path.join(tmp, 'home');
  fs.mkdirSync(vlHome, { recursive: true });

  const port = await getFreePort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [SERVE, 'run'], {
    cwd: REPO,
    env: {
      ...process.env,
      VIBE_LEARNING_HOME: vlHome,
      VIBE_LEARNING_PORT: String(port),
      VIBE_LEARNING_DREAM: 'off',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  t.after(async () => {
    child.kill('SIGTERM');
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        resolve();
      }, 2000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    fs.rmSync(tmp, { recursive: true, force: true });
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

  async function req(method, urlPath, body) {
    const headers = {};
    if (method !== 'GET') headers.Origin = base;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${base}${urlPath}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* ignore */ }
    return { status: res.status, text, json };
  }

  return { tmp, vlHome, base, req };
}

test('listColAsync performs zero sync fs calls and matches legacy listCol semantics & edge cases', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-col-nosync-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const missingData = path.join(tmp, 'missing', 'data');
  const emptyData = path.join(tmp, 'empty', 'data');
  fs.mkdirSync(path.join(emptyData, 'qa'), { recursive: true });

  const mixedData = path.join(tmp, 'mixed', 'data');
  const mixedQa = path.join(mixedData, 'qa');
  fs.mkdirSync(mixedQa, { recursive: true });
  writeJson(path.join(mixedQa, 'b.json'), { at: '2026-01-02T00:00:00Z', q: 'second' });
  writeJson(path.join(mixedQa, 'a.json'), { at: '2026-01-01T00:00:00Z', q: 'first' });
  writeJson(path.join(mixedQa, 'c.json'), { q: 'no-at' });
  fs.writeFileSync(path.join(mixedQa, 'broken.json'), '{not-valid-json', 'utf8');
  fs.writeFileSync(path.join(mixedQa, 'null.json'), 'null', 'utf8');
  fs.writeFileSync(path.join(mixedQa, 'num.json'), '42', 'utf8');
  fs.writeFileSync(path.join(mixedQa, 'str.json'), '"hello"', 'utf8');
  fs.writeFileSync(path.join(mixedQa, 'bool.json'), 'true', 'utf8');
  fs.writeFileSync(path.join(mixedQa, 'readme.txt'), '{"ignored":true}', 'utf8');

  const syncFns = ['readdirSync', 'readFileSync', 'statSync', 'existsSync', 'realpathSync'];
  const originals = {};
  const syncHits = [];
  for (const name of syncFns) {
    originals[name] = fs[name];
    fs[name] = function (...args) {
      syncHits.push({ name, arg: String(args[0] ?? '') });
      return originals[name].apply(this, args);
    };
  }

  let resMissing, resEmpty, resUnordered, resOrdered, resOrderedAgain;
  try {
    resMissing = await listColAsync(missingData, 'qa');
    resEmpty = await listColAsync(emptyData, 'qa');
    resUnordered = await listColAsync(mixedData, 'qa');
    resOrdered = await listColAsync(mixedData, 'qa', 'at');
    // Mutating returned array must not pollute cache
    resOrdered.reverse();
    resOrdered.push({ id: 'mutated', data: { at: '9999' } });
    resOrderedAgain = await listColAsync(mixedData, 'qa', 'at');
  } finally {
    for (const name of syncFns) fs[name] = originals[name];
  }

  assert.deepEqual(syncHits, [], `Expected 0 sync fs calls, saw: ${JSON.stringify(syncHits)}`);
  assert.deepEqual(resMissing, []);
  assert.deepEqual(resEmpty, []);
  assert.equal(resUnordered.length, 3);
  assert.deepEqual(
    resOrderedAgain.map((d) => d.id),
    ['c', 'a', 'b'],
    'orderBy should sort using String(a.data[orderBy] ?? "").localeCompare(...)'
  );

  // Also ensure serve.mjs route handler uses async sendCol/listColAsync rather than sync listCol
  const serveSrc = fs.readFileSync(SERVE, 'utf8');
  assert.match(serveSrc, /case 'GET col':[\s\S]{0,200}(?:await listColAsync\(|return sendCol\()/);
});

test('listColAsync coalesces concurrent scans, reuses fingerprints on warm reads, and detects external edits', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-col-cache-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const dir = seedTopic(tmp, 'cache-topic', { qaCount: 15 });
  const data = path.join(dir, 'data');
  const qaDir = path.join(data, 'qa');
  invalidateColCache(qaDir);

  const origReaddir = fsp.readdir;
  const origReadFile = fsp.readFile;
  let readdirCalls = 0;
  let readFileCalls = 0;
  fsp.readdir = function (p, ...args) {
    if (path.resolve(String(p)) === path.resolve(qaDir)) readdirCalls++;
    return origReaddir.call(this, p, ...args);
  };
  fsp.readFile = function (p, ...args) {
    if (path.resolve(path.dirname(String(p))) === path.resolve(qaDir)) readFileCalls++;
    return origReadFile.call(this, p, ...args);
  };

  try {
    // 10 concurrent cold reads -> 1 readdir, 15 readFile
    const batch = await Promise.all(Array.from({ length: 10 }, () => listColAsync(data, 'qa', 'at')));
    assert.equal(readdirCalls, 1, `Expected 1 coalesced readdir, got ${readdirCalls}`);
    assert.equal(readFileCalls, 15, `Expected 15 initial readFile calls, got ${readFileCalls}`);
    for (const docs of batch) assert.equal(docs.length, 15);

    // Warm read with no disk changes -> 0 additional readFile
    const warm = await listColAsync(data, 'qa', 'at');
    assert.equal(warm.length, 15);
    assert.equal(readFileCalls, 15, `Expected 0 readFile calls on warm read, got ${readFileCalls - 15}`);

    // External disk edit (1 modified, 1 added, 1 deleted) without markTopicDirty
    await sleep(20);
    writeJson(path.join(qaDir, 'q-000.json'), {
      id: 'q-000',
      at: '2026-01-01T00:00:00.000Z',
      q: 'Externally Edited Question 0',
      blocks: [{ t: 'text', md: 'Updated body' }],
    });
    writeJson(path.join(qaDir, 'q-ext.json'), {
      id: 'q-ext',
      at: '2026-01-02T00:00:00.000Z',
      q: 'Externally Added',
      blocks: [],
    });
    fs.unlinkSync(path.join(qaDir, 'q-001.json'));

    const afterExt = await listColAsync(data, 'qa', 'at');
    assert.equal(readFileCalls, 17, `Expected only 2 readFile calls for 1 edit + 1 add, got ${readFileCalls - 15}`);
    assert.equal(afterExt.length, 15);
    assert.equal(afterExt.find((d) => d.id === 'q-000')?.data.q, 'Externally Edited Question 0');
    assert.equal(afterExt.find((d) => d.id === 'q-ext')?.data.q, 'Externally Added');
    assert.equal(afterExt.find((d) => d.id === 'q-001'), undefined);
  } finally {
    fsp.readdir = origReaddir;
    fsp.readFile = origReadFile;
  }
});

test('listColAsync enforces cache directory cap (LRU eviction) without unbounded growth', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-col-lru-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const totalDirs = 36; // exceeds COL_CACHE_MAX_DIRS (32)
  const dirs = [];
  for (let i = 0; i < totalDirs; i++) {
    const d = seedTopic(tmp, `topic-${String(i).padStart(2, '0')}`, { qaCount: 1 });
    dirs.push(path.join(d, 'data'));
  }

  for (const data of dirs) {
    const docs = await listColAsync(data, 'qa');
    assert.equal(docs.length, 1);
  }

  const firstQaDir = path.resolve(path.join(dirs[0], 'qa'));
  const lastQaDir = path.resolve(path.join(dirs[totalDirs - 1], 'qa'));
  const origReadFile = fsp.readFile;
  let firstReads = 0;
  let lastReads = 0;
  fsp.readFile = function (p, ...args) {
    const parent = path.resolve(path.dirname(String(p)));
    if (parent === firstQaDir) firstReads++;
    if (parent === lastQaDir) lastReads++;
    return origReadFile.call(this, p, ...args);
  };

  try {
    // Most recent dir should still be cached (0 readFile)
    await listColAsync(dirs[totalDirs - 1], 'qa');
    assert.equal(lastReads, 0, 'Most recent directory should remain cached');
    // Oldest dir should have been evicted (>0 readFile)
    await listColAsync(dirs[0], 'qa');
    assert.equal(firstReads, 1, 'Oldest directory should have been evicted by LRU cap');
  } finally {
    fsp.readFile = origReadFile;
  }
});

test('listColAsync generation check prevents in-flight scan from backfilling stale snapshot during concurrent write', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-col-race-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const dir = seedTopic(tmp, 'race-topic', { qaCount: 2 });
  const data = path.join(dir, 'data');
  const qaDir = path.join(data, 'qa');
  const targetFile = path.join(qaDir, 'q-000.json');
  invalidateColCache(qaDir);

  // Warm initial cache
  const initial = await listColAsync(data, 'qa');
  assert.equal(initial.find((d) => d.id === 'q-000')?.data.q, 'Question 0');

  // Force a slow scan and trigger a concurrent write + invalidation mid-scan
  invalidateColCache(qaDir);
  const origReadFile = fsp.readFile;
  let releaseScan;
  const scanBlocked = new Promise((r) => { releaseScan = r; });
  let scanEntered;
  const enteredPromise = new Promise((r) => { scanEntered = r; });
  let hooked = false;

  fsp.readFile = async function (p, ...args) {
    if (!hooked && path.resolve(String(p)) === path.resolve(targetFile)) {
      hooked = true;
      const content = await origReadFile.call(this, p, ...args);
      scanEntered();
      await scanBlocked;
      return content;
    }
    return origReadFile.call(this, p, ...args);
  };

  try {
    const staleReadPromise = listColAsync(data, 'qa');
    await enteredPromise;

    // Concurrent write while scan 1 is in-flight (same byte length to test gen + per-file eviction)
    writeJson(targetFile, {
      id: 'q-000',
      at: '2026-01-01T00:00:00.000Z',
      q: 'Question X',
      blocks: [{ t: 'text', md: 'Answer X' }],
    });
    invalidateColCache(qaDir, 'q-000.json');

    // Second reader arrives after write while scan 1 is still blocked
    const freshReadPromise = listColAsync(data, 'qa');
    releaseScan();

    await staleReadPromise;
    const freshDocs = await freshReadPromise;
    assert.equal(
      freshDocs.find((d) => d.id === 'q-000')?.data.q,
      'Question X',
      'Reader arriving after invalidation must see the updated document'
    );

    // Subsequent read must also see fresh data (stale scan must not have backfilled cache)
    const afterDocs = await listColAsync(data, 'qa');
    assert.equal(afterDocs.find((d) => d.id === 'q-000')?.data.q, 'Question X');
  } finally {
    fsp.readFile = origReadFile;
  }
});

test('HTTP GET /<slug>/api/col stays consistent across POST add, PUT doc, DELETE doc, and external edits', async (t) => {
  const h = await startServer(t);
  const dir = seedTopic(h.vlHome, 'http-col', { qaCount: 2 });

  // Invalid col -> 400 { error: 'col' }
  const badCol = await h.req('GET', '/http-col/api/col?col=invalid');
  assert.equal(badCol.status, 400);
  assert.deepEqual(badCol.json, { error: 'col' });

  // Initial GET col
  const c0 = await h.req('GET', '/http-col/api/col?col=qa&orderBy=at');
  assert.equal(c0.status, 200);
  assert.equal(c0.json.docs.length, 2);

  // POST add -> immediate GET col reflects new doc
  const addRes = await h.req('POST', '/http-col/api/add?col=qa', {
    at: '2026-01-03T00:00:00.000Z',
    q: 'Added Q1',
    blocks: [{ t: 'text', md: 'Body 1' }],
  });
  assert.equal(addRes.status, 200);
  const newId = addRes.json.id;
  assert.ok(newId);

  const c1 = await h.req('GET', '/http-col/api/col?col=qa&orderBy=at');
  assert.equal(c1.status, 200);
  assert.equal(c1.json.docs.length, 3);
  assert.equal(c1.json.docs.find((d) => d.id === newId)?.data.q, 'Added Q1');

  // Immediate PUT doc with exact same byte length (tests per-file cache eviction even within same mtime tick)
  const putRes = await h.req('PUT', `/http-col/api/doc?path=qa/${newId}`, {
    at: '2026-01-03T00:00:00.000Z',
    q: 'Added Q2',
    blocks: [{ t: 'text', md: 'Body 2' }],
  });
  assert.equal(putRes.status, 200);

  const c2 = await h.req('GET', '/http-col/api/col?col=qa&orderBy=at');
  assert.equal(c2.status, 200);
  assert.equal(c2.json.docs.find((d) => d.id === newId)?.data.q, 'Added Q2');

  // DELETE doc -> immediate GET col removes doc
  const delRes = await h.req('DELETE', `/http-col/api/doc?path=qa/${newId}`);
  assert.equal(delRes.status, 200);

  const c3 = await h.req('GET', '/http-col/api/col?col=qa&orderBy=at');
  assert.equal(c3.status, 200);
  assert.equal(c3.json.docs.length, 2);
  assert.equal(c3.json.docs.find((d) => d.id === newId), undefined);

  // External disk edit -> next GET col sees change via mtime/size fingerprint
  await sleep(20);
  writeJson(path.join(dir, 'data', 'qa', 'q-000.json'), {
    id: 'q-000',
    at: '2026-01-01T00:00:00.000Z',
    q: 'External Disk Update',
    blocks: [{ t: 'text', md: 'Updated directly on disk' }],
  });
  const c4 = await h.req('GET', '/http-col/api/col?col=qa&orderBy=at');
  assert.equal(c4.status, 200);
  assert.equal(c4.json.docs.find((d) => d.id === 'q-000')?.data.q, 'External Disk Update');
});

test('500 QA docs (~11.8 KB each): cold listColAsync keeps event loop responsive and warm/partial reads skip unchanged files', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-col-bench-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const dir = seedTopic(tmp, 'bench-500', { qaCount: 0 });
  const data = path.join(dir, 'data');
  const qaDir = path.join(data, 'qa');
  const pad = '这是一段用于模拟真实问答卡片与 SVG 内容的填充文本。'.repeat(220); // ~11.8 KB per doc
  for (let i = 0; i < 500; i++) {
    const id = `q-${String(i).padStart(4, '0')}`;
    writeJson(path.join(qaDir, `${id}.json`), {
      id,
      at: `2026-01-01T${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}:00.000Z`,
      q: `Benchmark Question ${i}`,
      blocks: [{ t: 'text', md: pad }],
    });
  }
  invalidateColCache(qaDir);

  // Yield before measuring
  await sleep(15);

  const hist = monitorEventLoopDelay({ resolution: 1 });
  hist.enable();
  let ticksDuringCold = 0;
  let coldDone = false;
  const tickTimer = setInterval(() => {
    if (!coldDone) ticksDuringCold++;
  }, 1);

  const tCold0 = performance.now();
  const coldDocs = await listColAsync(data, 'qa', 'at');
  const coldMs = performance.now() - tCold0;
  coldDone = true;
  clearInterval(tickTimer);
  hist.disable();

  const maxElDelayMs = hist.max / 1e6;
  assert.equal(coldDocs.length, 500);
  assert.ok(ticksDuringCold >= 1, `Expected event loop timer ticks during cold scan, got ${ticksDuringCold}`);

  // Warm read: 0 file reads, dramatically faster than cold
  const origReadFile = fsp.readFile;
  let warmReads = 0;
  fsp.readFile = function (p, ...args) {
    if (path.resolve(path.dirname(String(p))) === path.resolve(qaDir)) warmReads++;
    return origReadFile.call(this, p, ...args);
  };
  let warmMs, partialMs, partialReads;
  try {
    const tWarm0 = performance.now();
    const warmDocs = await listColAsync(data, 'qa', 'at');
    warmMs = performance.now() - tWarm0;
    assert.equal(warmDocs.length, 500);
    assert.equal(warmReads, 0, `Expected 0 readFile calls on warm 500-doc read, got ${warmReads}`);

    // Partial update: modify 5 docs on disk -> only 5 readFile calls
    await sleep(20);
    for (let i = 0; i < 5; i++) {
      const id = `q-${String(i).padStart(4, '0')}`;
      writeJson(path.join(qaDir, `${id}.json`), {
        id,
        at: `2026-01-01T00:${String(i).padStart(2, '0')}:00.000Z`,
        q: `Modified Question ${i}`,
        blocks: [{ t: 'text', md: pad + '!' }],
      });
    }
    const tPart0 = performance.now();
    const partialDocs = await listColAsync(data, 'qa', 'at');
    partialMs = performance.now() - tPart0;
    partialReads = warmReads;
    assert.equal(partialDocs.length, 500);
    assert.equal(partialReads, 5, `Expected 5 readFile calls for 5 modified docs, got ${partialReads}`);
    assert.equal(partialDocs.find((d) => d.id === 'q-0000')?.data.q, 'Modified Question 0');
  } finally {
    fsp.readFile = origReadFile;
  }

  console.log(
    `[col-async bench 500 docs] cold=${coldMs.toFixed(2)}ms (maxELDelay=${maxElDelayMs.toFixed(2)}ms, ticks=${ticksDuringCold}) warm=${warmMs.toFixed(2)}ms partial(5)=${partialMs.toFixed(2)}ms`
  );
  assert.ok(warmMs < coldMs, `Expected warm read (${warmMs.toFixed(2)}ms) < cold read (${coldMs.toFixed(2)}ms)`);
  assert.ok(partialMs < coldMs, `Expected partial read (${partialMs.toFixed(2)}ms) < cold read (${coldMs.toFixed(2)}ms)`);
});
