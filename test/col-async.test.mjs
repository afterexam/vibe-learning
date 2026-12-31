import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  listColAsync,
  invalidateColCache,
  loadColSnapshot,
  getColSerialized,
  snapshotVariant,
} from '../serve.mjs';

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

  const totalDirs = 8; // 超过上限 6：一份就可能有几 MB，留多了内存超红线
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

test('getColSerialized whitelists orderBy ("" and "at"), keeps non-whitelisted sorting accurate, and snapshotVariant releases body', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-col-orderby-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const dir = seedTopic(tmp, 'orderby-topic', { qaCount: 0 });
  const qaDir = path.join(dir, 'data', 'qa');
  writeJson(path.join(qaDir, 'b.json'), { id: 'b', at: '2026-01-02T00:00:00.000Z', q: 'Alpha', blocks: [] });
  writeJson(path.join(qaDir, 'a.json'), { id: 'a', at: '2026-01-01T00:00:00.000Z', q: 'Charlie', blocks: [] });
  writeJson(path.join(qaDir, 'c.json'), { id: 'c', at: '2026-01-03T00:00:00.000Z', q: 'Bravo', blocks: [] });
  invalidateColCache(qaDir);

  const snap = await loadColSnapshot(qaDir);
  const sDefault = getColSerialized(snap, '');
  const sAt = getColSerialized(snap, 'at');
  assert.equal(snap.serialized.size, 2);
  assert.ok(Buffer.isBuffer(sDefault.raw));
  assert.equal(sDefault.body, undefined, 'getColSerialized must not retain JSON body string');
  assert.ok(Buffer.isBuffer(sAt.raw));
  assert.equal(sAt.body, undefined);
  assert.deepEqual(JSON.parse(sAt.raw.toString('utf8')).docs.map((d) => d.id), ['a', 'b', 'c']);
  // Re-reading whitelisted keys returns cached reference
  assert.equal(getColSerialized(snap, 'at'), sAt);

  // Non-whitelisted orderBy keys must still sort accurately but never grow snap.serialized
  for (let i = 0; i < 10; i++) {
    const key = i === 0 ? 'q' : `custom_${i}`;
    const res = getColSerialized(snap, key);
    assert.ok(Buffer.isBuffer(res.raw));
    assert.equal(res.body, undefined);
    assert.ok(res.etag.startsWith('"') && res.etag.endsWith('"'));
    if (key === 'q') {
      assert.deepEqual(JSON.parse(res.raw.toString('utf8')).docs.map((d) => d.id), ['b', 'c', 'a']);
    }
  }
  assert.equal(snap.serialized.size, 2, 'Non-whitelisted orderBy must not grow snap.serialized');

  // snapshotVariant converts snap.body to snap.raw and releases snap.body = null
  const jsonSnap = { body: JSON.stringify({ ok: true, pad: 'x'.repeat(2048) }), etag: '"v1"' };
  const v1 = snapshotVariant({ headers: { 'accept-encoding': 'br, gzip' } }, jsonSnap);
  assert.ok(Buffer.isBuffer(jsonSnap.raw));
  assert.equal(jsonSnap.body, null, 'snapshotVariant must clear snap.body after materializing snap.raw');
  assert.equal(v1.enc, 'br');
  assert.equal(v1.etag, '"v1-br"');
  const v2 = snapshotVariant({ headers: { 'accept-encoding': 'gzip' } }, jsonSnap);
  assert.equal(v2.enc, 'gzip');
  assert.equal(v2.etag, '"v1-gzip"');
});

test('COL_CACHE enforces total byte budget via LRU eviction, closes watchers, accounts compressed buffers, and bypasses oversized dirs', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-col-bytes-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // Deterministic pseudo-random incompressible payload (~3 KB JSON file -> ~9.3 KB estimated baseBytes)
  let seed = 1337;
  const nextChar = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return String.fromCharCode(33 + (seed % 90));
  };
  const padSmall = Array.from({ length: 2800 }, nextChar).join('');
  const padHuge = 'B'.repeat(15000); // ~15 KB JSON file -> ~45 KB estimated baseBytes > 25 KB budget
  const dirs = [];
  for (let i = 0; i < 3; i++) {
    const d = seedTopic(tmp, `small-${i}`, { qaCount: 0 });
    writeJson(path.join(d, 'data', 'qa', 'q0.json'), { id: 'q0', at: '2026-01-01T00:00:00Z', q: `Q${i}`, blocks: [{ t: 'text', md: padSmall }] });
    dirs.push(path.join(d, 'data', 'qa'));
  }
  const hugeDir = seedTopic(tmp, 'huge-0', { qaCount: 0 });
  writeJson(path.join(hugeDir, 'data', 'qa', 'q0.json'), { id: 'q0', at: '2026-01-01T00:00:00Z', q: 'Huge', blocks: [{ t: 'text', md: padHuge }] });
  const hugeQaDir = path.join(hugeDir, 'data', 'qa');

  const serveUrl = pathToFileURL(SERVE).href;
  const script = `
    import assert from 'node:assert/strict';
    import path from 'node:path';
    import {
      loadColSnapshot,
      getColSerialized,
      getCompressedCached,
      invalidateColCache,
      COL_CACHE,
      COL_WATCHERS,
    } from ${JSON.stringify(serveUrl)};

    const dirs = ${JSON.stringify(dirs)}.map((d) => path.resolve(d));
    const hugeQaDir = path.resolve(${JSON.stringify(hugeQaDir)});

    // 1. Load dir0 and dir1 (~9.3 KB + ~9.3 KB = ~18.6 KB <= 25 KB budget)
    const s0 = await loadColSnapshot(dirs[0]);
    const s1 = await loadColSnapshot(dirs[1]);
    assert.equal(COL_CACHE.has(dirs[0]), true);
    assert.equal(COL_CACHE.has(dirs[1]), true);
    assert.equal(COL_WATCHERS.has(dirs[0]), true);

    // 2. Loading dir2 pushes total (~27.9 KB) > 25 KB -> evicts oldest dir0 and closes its watcher
    const s2 = await loadColSnapshot(dirs[2]);
    assert.equal(COL_CACHE.has(dirs[0]), false, 'Oldest dir should be evicted by byte budget');
    assert.equal(COL_WATCHERS.has(dirs[0]), false, 'Evicted dir watcher must be closed');
    assert.equal(COL_CACHE.has(dirs[1]), true);
    assert.equal(COL_CACHE.has(dirs[2]), true);

    // 3. Serializing s2 fits (~21.6 KB <= 25 KB), then compressing br + gzip pushes over 25 KB and evicts s1
    const ser2 = getColSerialized(s2, 'at');
    assert.equal(COL_CACHE.has(dirs[1]), true, 's1 still fits before compressed buffers are added');
    const beforeCompBytes = s2.serializedBytes;
    const [brBuf, gzBuf] = await Promise.all([
      getCompressedCached(ser2, 'br'),
      getCompressedCached(ser2, 'gzip'),
    ]);
    assert.ok(brBuf.length > 0 && gzBuf.length > 0);
    assert.equal(s2.serializedBytes, beforeCompBytes + brBuf.length + gzBuf.length, 'Compressed buffers must be accounted in serializedBytes');
    assert.equal(COL_CACHE.has(dirs[1]), false, 's1 should be evicted after s2 compressed buffers exceed byte budget');
    assert.equal(COL_WATCHERS.has(dirs[1]), false, 'Evicted s1 watcher must be closed');
    assert.equal(COL_CACHE.has(dirs[2]), true);

    // 4. Oversized single directory (> 25 KB) returns snapshot without caching or leaving a watcher
    const sHuge = await loadColSnapshot(hugeQaDir);
    assert.equal(sHuge.docs.length, 1);
    assert.equal(COL_CACHE.has(hugeQaDir), false, 'Oversized dir must bypass COL_CACHE');
    assert.equal(COL_WATCHERS.has(hugeQaDir), false, 'Oversized dir must not retain watcher');
    assert.equal(COL_CACHE.has(dirs[2]), true, 'Existing cached dir remains intact when oversized dir bypasses cache');

    // 5. Evicting a snapshot and reloading must not corrupt budget accounting
    invalidateColCache(dirs[2]);
    assert.equal(COL_CACHE.size, 0);
    const s0Again = await loadColSnapshot(dirs[0]);
    assert.equal(COL_CACHE.has(dirs[0]), true);
    assert.equal(s0Again.docs.length, 1);

    // Clean up watchers so subprocess exits immediately
    for (const k of [...COL_CACHE.keys()]) invalidateColCache(k);
  `;

  const proc = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: REPO,
    env: {
      ...process.env,
      VIBE_LEARNING_COL_CACHE_MAX_BYTES: '25000',
      VIBE_LEARNING_DREAM: 'off',
    },
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(proc.status, 0, `Byte budget child test failed:\nSTDOUT:\n${proc.stdout}\nSTDERR:\n${proc.stderr}`);
});
