import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { revAsync, listFilesAsync, invalidateRevCache } from '../serve.mjs';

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

function seedTopic(root, slug, { filesCount = 3, qaCount = 3, withFilesDir = true, withQaDir = true } = {}) {
  const dir = path.join(root, slug);
  fs.mkdirSync(dir, { recursive: true });
  writeJson(path.join(dir, 'topic.json'), {
    schema: 2,
    slug,
    title: `Topic ${slug}`,
    learner: 'tester',
    scope: 'rev async test',
    brief: 'brief',
    starters: ['q1'],
  });
  if (withFilesDir) {
    const filesDir = path.join(dir, 'files');
    fs.mkdirSync(filesDir, { recursive: true });
    for (let i = 0; i < filesCount; i++) {
      const sub = i % 5 === 0 ? path.join(filesDir, `dir-${i % 10}`) : filesDir;
      fs.mkdirSync(sub, { recursive: true });
      fs.writeFileSync(path.join(sub, `file-${String(i).padStart(3, '0')}.md`), `# File ${i}\n`, 'utf8');
    }
  }
  if (withQaDir) {
    const qaDir = path.join(dir, 'data', 'qa');
    fs.mkdirSync(qaDir, { recursive: true });
    for (let i = 0; i < qaCount; i++) {
      const id = `q-${String(i).padStart(3, '0')}`;
      writeJson(path.join(qaDir, `${id}.json`), {
        id,
        at: '2026-01-01T00:00:00.000Z',
        q: `Question ${i}`,
        blocks: [{ t: 'text', md: `Answer ${i}` }],
      });
    }
  }
  return dir;
}

async function startServer(t, { extraEnv = {} } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-rev-async-'));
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

  async function req(method, urlPath, body, extraHeaders = {}) {
    const headers = { ...extraHeaders };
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
    return { status: res.status, text, json, headers: res.headers };
  }

  return { tmp, vlHome, base, req };
}

test('revAsync performs zero sync fs calls and preserves response shape and edge cases', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-rev-nosync-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const dir = seedTopic(tmp, 'normal', { filesCount: 5, qaCount: 4 });
  // Add hidden file and symlink inside files/ to verify they are skipped
  fs.writeFileSync(path.join(dir, 'files', '.hidden'), 'secret', 'utf8');
  fs.symlinkSync(path.join(dir, 'topic.json'), path.join(dir, 'files', 'link.json'));

  const emptyDir = seedTopic(tmp, 'empty', { withFilesDir: false, withQaDir: false });
  const cappedDir = seedTopic(tmp, 'capped', { filesCount: 315, qaCount: 2 });

  const syncFns = ['existsSync', 'statSync', 'readdirSync', 'realpathSync', 'readFileSync'];
  const originals = {};
  const syncHits = [];
  for (const name of syncFns) {
    originals[name] = fs[name];
    fs[name] = function (...args) {
      syncHits.push({ name, arg: String(args[0] ?? '') });
      return originals[name].apply(this, args);
    };
  }

  let rNormal, rEmpty, rCapped, filesList;
  try {
    invalidateRevCache(dir);
    invalidateRevCache(emptyDir);
    invalidateRevCache(cappedDir);

    rNormal = await revAsync(dir);
    rEmpty = await revAsync(emptyDir);
    rCapped = await revAsync(cappedDir);
    filesList = await listFilesAsync(dir);
  } finally {
    for (const name of syncFns) fs[name] = originals[name];
  }

  assert.deepEqual(syncHits, [], `Expected 0 sync fs calls, saw: ${JSON.stringify(syncHits)}`);

  assert.equal(typeof rNormal.page, 'number');
  assert.ok(rNormal.page > 0);
  assert.equal(typeof rNormal.topic, 'number');
  assert.ok(rNormal.topic > 0);
  assert.ok(rNormal.files.startsWith('5:'), `Expected 5 files, got ${rNormal.files}`);
  assert.equal(Object.keys(rNormal.docs).length, 4);
  assert.ok(Array.isArray(rNormal.modes) && rNormal.modes.includes('deep'));
  assert.equal(rNormal.lives, undefined);
  assert.equal(rNormal.live, undefined);

  assert.equal(rEmpty.files, '0:0');
  assert.deepEqual(rEmpty.docs, {});

  assert.ok(rCapped.files.startsWith('300:'), `Expected 300-file cap, got ${rCapped.files}`);
  assert.equal(filesList.length, 5);
  assert.ok(filesList.every((f) => !f.name.startsWith('.') && f.name !== 'link.json'));
});

test('revAsync coalesces 10 concurrent calls into a single disk scan and honors short TTL + invalidation', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-rev-coalesce-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const dir = seedTopic(tmp, 'coalesce', { filesCount: 20, qaCount: 20 });
  const qaDir = path.join(dir, 'data', 'qa');
  invalidateRevCache(dir);

  const origReaddir = fsp.readdir;
  let qaReaddirCount = 0;
  fsp.readdir = function (p, ...args) {
    if (path.resolve(String(p)) === path.resolve(qaDir)) qaReaddirCount++;
    return origReaddir.call(this, p, ...args);
  };

  try {
    // 10 concurrent cold requests -> 1 underlying scan
    const batch = await Promise.all(Array.from({ length: 10 }, () => revAsync(dir)));
    assert.equal(qaReaddirCount, 1, `Expected 1 qa readdir for 10 concurrent calls, got ${qaReaddirCount}`);
    for (const r of batch) {
      assert.equal(Object.keys(r.docs).length, 20);
      assert.ok(r.files.startsWith('20:'));
    }

    // Immediate follow-up within TTL -> cache hit, still 1 scan
    await revAsync(dir);
    assert.equal(qaReaddirCount, 1, 'Expected cache hit within TTL');

    // Explicit invalidation -> immediate rescan on next call
    invalidateRevCache(dir);
    await revAsync(dir);
    assert.equal(qaReaddirCount, 2, 'Expected rescan immediately after invalidation');

    // Wait past TTL (750ms) -> external edit becomes visible automatically
    await sleep(850);
    writeJson(path.join(qaDir, 'q-ext.json'), { id: 'q-ext', at: '2026-01-02T00:00:00Z', q: 'ext', blocks: [] });
    const afterTtl = await revAsync(dir);
    assert.equal(qaReaddirCount, 3, 'Expected rescan after TTL expiry');
    assert.ok('qa/q-ext' in afterTtl.docs, 'External QA file should be visible after TTL');
  } finally {
    fsp.readdir = origReaddir;
  }
});

test('HTTP write endpoints (POST add, PUT doc, DELETE doc) immediately invalidate rev cache and 404 still works', async (t) => {
  const h = await startServer(t);
  seedTopic(h.vlHome, 'write-test', { filesCount: 2, qaCount: 2 });

  // Invalid / missing topic -> 404
  const badSlug = await h.req('GET', '/BAD_SLUG/api/rev');
  assert.equal(badSlug.status, 404);
  const missingSlug = await h.req('GET', '/does-not-exist/api/rev');
  assert.equal(missingSlug.status, 404);

  // Warm cache
  const r0 = await h.req('GET', '/write-test/api/rev');
  assert.equal(r0.status, 200);
  assert.equal(Object.keys(r0.json.docs).length, 2);

  // POST add -> immediate GET rev sees new doc (no stale TTL read)
  const addRes = await h.req('POST', '/write-test/api/add?col=qa', {
    q: 'Added question',
    blocks: [{ t: 'text', md: 'Added answer' }],
  });
  assert.equal(addRes.status, 200);
  const newId = addRes.json.id;
  assert.ok(newId);

  const r1 = await h.req('GET', '/write-test/api/rev');
  assert.equal(r1.status, 200);
  assert.ok(`qa/${newId}` in r1.json.docs, 'POST add must immediately invalidate rev cache');
  const mtime1 = r1.json.docs[`qa/${newId}`];

  // Wait briefly so filesystem mtime advances, then PUT doc -> immediate GET rev sees new mtime
  await sleep(25);
  const putRes = await h.req('PUT', `/write-test/api/doc?path=qa/${newId}`, {
    q: 'Updated question',
    blocks: [{ t: 'text', md: 'Updated answer' }],
  });
  assert.equal(putRes.status, 200);

  const r2 = await h.req('GET', '/write-test/api/rev');
  assert.equal(r2.status, 200);
  assert.ok(r2.json.docs[`qa/${newId}`] > mtime1, 'PUT doc must immediately invalidate rev cache');

  // DELETE doc -> immediate GET rev drops the deleted doc
  const delRes = await h.req('DELETE', `/write-test/api/doc?path=qa/${newId}`);
  assert.equal(delRes.status, 200);

  const r3 = await h.req('GET', '/write-test/api/rev');
  assert.equal(r3.status, 200);
  assert.equal(`qa/${newId}` in r3.json.docs, false, 'DELETE doc must immediately invalidate rev cache');
});

test('lives/live fields bypass rev snapshot cache and compute per-request offsets and excludeLive', async (t) => {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-rev-live-bin-'));
  t.after(() => fs.rmSync(binDir, { recursive: true, force: true }));

  const mockClaude = path.join(binDir, 'claude');
  fs.writeFileSync(mockClaude, `#!${process.execPath}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const delta = (t) => emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: t } } });
(async () => {
  const p1 = JSON.stringify({ t: 'text', md: 'hello-stream-part-1' }) + '\\n';
  delta(p1);
  await sleep(1500);
  emit({ type: 'result', subtype: 'success', is_error: false, result: p1 });
})();
`, { mode: 0o755 });

  const h = await startServer(t, {
    extraEnv: {
      VIBE_LEARNING_AGENT: 'claude',
      PATH: `${binDir}:${process.env.PATH || ''}`,
    },
  });
  seedTopic(h.vlHome, 'live-test', { filesCount: 1, qaCount: 1 });

  // Warm rev snapshot cache
  const warm = await h.req('GET', '/live-test/api/rev');
  assert.equal(warm.status, 200);
  assert.equal(warm.json.lives, undefined);

  // Start a streaming ask in the background
  const askPromise = fetch(`${h.base}/live-test/api/ask`, {
    method: 'POST',
    headers: { Origin: h.base, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      qa: { id: 'live-q1', q: 'Live question?' },
      turns: [{ role: 'user', content: 'Live question?' }],
    }),
  });

  // Poll until live text arrives
  let fullLive = null;
  for (let i = 0; i < 30; i++) {
    const r = await h.req('GET', '/live-test/api/rev');
    if (r.json?.live?.text && r.json.live.text.length > 10) {
      fullLive = r.json.live;
      break;
    }
    await sleep(50);
  }
  assert.ok(fullLive, 'Expected active live stream in rev response');
  assert.equal(fullLive.id, 'live-q1');

  // Immediately (well within 750ms TTL) query with excludeLive and with liveOffsets
  const [rExcluded, rDelta, rFull] = await Promise.all([
    h.req('GET', '/live-test/api/rev?excludeLive=live-q1'),
    h.req('GET', '/live-test/api/rev?liveOffsets=live-q1:5:0'),
    h.req('GET', '/live-test/api/rev'),
  ]);

  assert.equal(rExcluded.json.live.text, undefined);
  assert.equal(rExcluded.json.live.delta, undefined);

  assert.equal(rDelta.json.live.offset, 5);
  assert.equal(rDelta.json.live.text, undefined);
  assert.equal(rDelta.json.live.delta, fullLive.text.slice(5));

  assert.equal(rFull.json.live.text, fullLive.text);

  // Let ask finish cleanly
  const askRes = await askPromise;
  await askRes.text();
});

test('300 files + 300 QAs with 10 concurrent revAsync calls stays non-blocking and coalesces to 1 scan', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-rev-bench-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const dir = seedTopic(tmp, 'bench', { filesCount: 300, qaCount: 300 });
  const qaDir = path.join(dir, 'data', 'qa');
  invalidateRevCache(dir);

  const origReaddir = fsp.readdir;
  let qaScans = 0;
  fsp.readdir = function (p, ...args) {
    if (path.resolve(String(p)) === path.resolve(qaDir)) qaScans++;
    return origReaddir.call(this, p, ...args);
  };

  // Yield a tick before measuring so setup work does not pollute the measurement
  await sleep(10);
  const hist = monitorEventLoopDelay({ resolution: 1 });
  hist.enable();

  let revDone = false;
  let ticksDuringScan = 0;
  const tickTimer = setInterval(() => {
    if (!revDone) ticksDuringScan++;
  }, 1);

  let results;
  try {
    results = await Promise.all(Array.from({ length: 10 }, () => revAsync(dir)));
    revDone = true;
  } finally {
    clearInterval(tickTimer);
    hist.disable();
    fsp.readdir = origReaddir;
  }

  assert.equal(results.length, 10);
  assert.ok(results[0].files.startsWith('300:'));
  assert.equal(Object.keys(results[0].docs).length, 300);
  assert.equal(qaScans, 1, `Expected 1 coalesced scan for 10 concurrent calls, got ${qaScans}`);
  assert.ok(ticksDuringScan >= 1, `Expected event loop to remain responsive (timer ticks during scan >= 1, got ${ticksDuringScan})`);
});

test('100 QA + 100 files idle polling at 2000ms intervals hits REV_CACHE with <= 10 fs calls per poll', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-rev-idle-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const dir = seedTopic(tmp, 'idle-100', { filesCount: 100, qaCount: 100 });
  const qaDir = path.join(dir, 'data', 'qa');
  invalidateRevCache(dir);

  // Cold warm-up
  const first = await revAsync(dir);
  assert.equal(Object.keys(first.docs).length, 100);
  assert.ok(first.files.startsWith('100:'));

  const tracked = ['stat', 'readdir', 'realpath', 'readFile'];
  const orig = {};
  let totalCalls = 0;
  let qaReaddirs = 0;
  for (const name of tracked) {
    orig[name] = fsp[name];
    fsp[name] = function (p, ...args) {
      totalCalls++;
      if (name === 'readdir' && path.resolve(String(p)) === path.resolve(qaDir)) qaReaddirs++;
      return orig[name].call(this, p, ...args);
    };
  }

  try {
    const perPollCalls = [];
    for (let i = 0; i < 5; i++) {
      await sleep(2000);
      totalCalls = 0;
      const r = await revAsync(dir);
      assert.equal(Object.keys(r.docs).length, 100);
      assert.equal(qaReaddirs, 0, `Poll ${i + 1} unexpectedly rescanned data/qa`);
      perPollCalls.push(totalCalls);
    }
    const avgCalls = perPollCalls.reduce((a, b) => a + b, 0) / perPollCalls.length;
    assert.ok(avgCalls <= 10, `Expected avg <= 10 fs calls per 2000ms idle poll, got ${avgCalls.toFixed(2)} (${JSON.stringify(perPollCalls)})`);
    assert.ok(Math.min(...perPollCalls) <= 4, `Expected O(1) fingerprint hit <= 4 fs calls, got ${JSON.stringify(perPollCalls)}`);
  } finally {
    for (const name of tracked) fsp[name] = orig[name];
  }
});

test('HTTP GET /:slug/api/rev supports ETag/304 negotiation, immediate external dir detection, fallback nested file verify, and live bypass', async (t) => {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-rev-etag-bin-'));
  t.after(() => fs.rmSync(binDir, { recursive: true, force: true }));

  const mockClaude = path.join(binDir, 'claude');
  fs.writeFileSync(mockClaude, `#!${process.execPath}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const delta = (t) => emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: t } } });
(async () => {
  const p1 = JSON.stringify({ t: 'text', md: 'etag-live-bypass' }) + '\\n';
  delta(p1);
  await sleep(1200);
  emit({ type: 'result', subtype: 'success', is_error: false, result: p1 });
})();
`, { mode: 0o755 });

  const h = await startServer(t, {
    extraEnv: {
      VIBE_LEARNING_REV_VERIFY_MS: '350',
      VIBE_LEARNING_AGENT: 'claude',
      PATH: `${binDir}:${process.env.PATH || ''}`,
    },
  });
  const dir = seedTopic(h.vlHome, 'etag-topic', { filesCount: 3, qaCount: 2 });
  const nestedDir = path.join(dir, 'files', 'nested');
  const nestedFile = path.join(nestedDir, 'note.md');
  fs.mkdirSync(nestedDir, { recursive: true });
  fs.writeFileSync(nestedFile, '# initial\n', 'utf8');

  // 1. Initial GET without If-None-Match -> 200 with ETag & Cache-Control: no-cache
  const r0 = await h.req('GET', '/etag-topic/api/rev');
  assert.equal(r0.status, 200);
  const etag0 = r0.headers.get('etag');
  assert.ok(etag0 && etag0.startsWith('"'), `Expected strong ETag, got ${etag0}`);
  assert.equal(r0.headers.get('cache-control'), 'no-cache');
  assert.equal(Object.keys(r0.json.docs).length, 2);

  // 2. Idle poll with matching If-None-Match -> 304 Not Modified with 0-byte body
  const r304 = await h.req('GET', '/etag-topic/api/rev', undefined, { 'If-None-Match': etag0 });
  assert.equal(r304.status, 304);
  assert.equal(r304.text, '');
  assert.equal(r304.headers.get('etag'), etag0);
  assert.equal(r304.headers.get('cache-control'), 'no-cache');

  // 3. Backward compatibility: omitting If-None-Match still returns 200 + full JSON
  const r200Again = await h.req('GET', '/etag-topic/api/rev');
  assert.equal(r200Again.status, 200);
  assert.equal(r200Again.headers.get('etag'), etag0);
  assert.equal(Object.keys(r200Again.json.docs).length, 2);

  // 4. Server write (POST add) -> immediately returns 200 with new ETag
  const addRes = await h.req('POST', '/etag-topic/api/add?col=qa', {
    q: 'Write invalidation',
    blocks: [{ t: 'text', md: 'ok' }],
  });
  assert.equal(addRes.status, 200);
  const rAfterAdd = await h.req('GET', '/etag-topic/api/rev', undefined, { 'If-None-Match': etag0 });
  assert.equal(rAfterAdd.status, 200);
  const etag1 = rAfterAdd.headers.get('etag');
  assert.ok(etag1 && etag1 !== etag0);
  assert.ok(`qa/${addRes.json.id}` in rAfterAdd.json.docs);

  // 5. External create & delete in data/qa/ -> immediately detected via dir mtime without waiting for fallback verify
  await sleep(25);
  const extQa = path.join(dir, 'data', 'qa', 'q-external.json');
  writeJson(extQa, { id: 'q-external', at: '2026-01-03T00:00:00Z', q: 'ext', blocks: [] });
  const rExtAdd = await h.req('GET', '/etag-topic/api/rev', undefined, { 'If-None-Match': etag1 });
  assert.equal(rExtAdd.status, 200);
  const etag2 = rExtAdd.headers.get('etag');
  assert.ok(etag2 && etag2 !== etag1);
  assert.ok('qa/q-external' in rExtAdd.json.docs);

  await sleep(25);
  fs.unlinkSync(extQa);
  const rExtDel = await h.req('GET', '/etag-topic/api/rev', undefined, { 'If-None-Match': etag2 });
  assert.equal(rExtDel.status, 200);
  const etag3 = rExtDel.headers.get('etag');
  assert.ok(etag3 && etag3 !== etag2);
  assert.equal('qa/q-external' in rExtDel.json.docs, false);

  // 6. External topic.json edit -> immediately detected via topic.json mtime/size
  await sleep(25);
  writeJson(path.join(dir, 'topic.json'), {
    schema: 2,
    slug: 'etag-topic',
    title: 'Topic Updated Externally',
    learner: 'tester',
    scope: 'rev async test',
    brief: 'brief',
    starters: ['q1'],
  });
  const rTopicEdit = await h.req('GET', '/etag-topic/api/rev', undefined, { 'If-None-Match': etag3 });
  assert.equal(rTopicEdit.status, 200);
  const etag4 = rTopicEdit.headers.get('etag');
  assert.ok(etag4 && etag4 !== etag3);
  assert.ok(rTopicEdit.json.topic > rExtDel.json.topic);

  // 7. External in-place overwrite of nested files/sub/note.md -> detected after fallback verify window
  await sleep(25);
  const filesBefore = rTopicEdit.json.files;
  fs.writeFileSync(nestedFile, '# updated in place\n', 'utf8');
  await sleep(400);
  const rNested = await h.req('GET', '/etag-topic/api/rev', undefined, { 'If-None-Match': etag4 });
  assert.equal(rNested.status, 200);
  const etag5 = rNested.headers.get('etag');
  assert.ok(etag5 && etag5 !== etag4);
  assert.notEqual(rNested.json.files, filesBefore, 'Expected fallback full verify to pick up nested file overwrite');

  // 8. Active live stream bypasses 304 even when client sends matching idle ETag
  const askPromise = fetch(`${h.base}/etag-topic/api/ask`, {
    method: 'POST',
    headers: { Origin: h.base, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      qa: { id: 'live-etag-1', q: 'Bypass 304?' },
      turns: [{ role: 'user', content: 'Bypass 304?' }],
    }),
  });
  let liveResp = null;
  for (let i = 0; i < 30; i++) {
    const r = await h.req('GET', '/etag-topic/api/rev', undefined, { 'If-None-Match': etag5 });
    if (r.status === 200 && r.json?.live?.id === 'live-etag-1') {
      liveResp = r;
      break;
    }
    await sleep(50);
  }
  assert.ok(liveResp, 'Expected active live stream to bypass 304 even with matching If-None-Match');
  assert.equal(liveResp.headers.get('etag'), null, 'Live response should not emit idle ETag');
  assert.equal(liveResp.headers.get('cache-control'), 'no-store');
  const askRes = await askPromise;
  await askRes.text();
});

function loadTemplateServiceHarness(fetchImpl) {
  const html = fs.readFileSync(path.join(REPO, 'template.html'), 'utf8');
  const startMarker = '// ---------- 本机服务 ----------';
  const endMarker = '// Claude Code 重新生成了学习页：';
  const start = html.indexOf(startMarker);
  const end = html.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, 'Failed to locate connectLocal/makeService in template.html');
  const slice = html.slice(start, end);

  const listeners = new Map();
  let intervalCb = null;
  const stats = { liveChanged: 0, renderAskModes: 0, pageChanged: 0, topicChanged: 0 };
  const S = { pends: new Map(), lives: [], liveAt: 0, modes: ['deep'] };
  const doc = {
    visibilityState: 'visible',
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
  };

  const factory = new Function(
    'location', 'fetch', 'window', 'document', 'setInterval', 'S', 'VLC',
    'liveChanged', 'renderAskModes', 'pageChanged', 'topicChanged',
    `${slice}\nreturn { connectLocal, makeService };`,
  );
  const { connectLocal, makeService } = factory(
    { protocol: 'http:' },
    fetchImpl,
    {},
    doc,
    (fn) => { intervalCb = fn; return 1; },
    S,
    null,
    () => { stats.liveChanged++; },
    () => { stats.renderAskModes++; },
    () => { stats.pageChanged++; },
    () => { stats.topicChanged++; },
  );

  async function triggerPoll() {
    assert.ok(intervalCb, 'Expected makeService to register polling interval');
    intervalCb();
    // Flush microtasks for async poll() and any triggered fire(s)
    for (let i = 0; i < 10; i++) await Promise.resolve();
    await sleep(10);
  }

  return { connectLocal, makeService, triggerPoll, stats, S };
}

function makeMockResp({ status = 200, etag = '', jsonData = null, jsonError = null } = {}) {
  const hdrs = new Map();
  if (etag) hdrs.set('etag', etag);
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (k) => hdrs.get(String(k).toLowerCase()) ?? null },
    async json() {
      if (jsonError) throw jsonError;
      return jsonData;
    },
  };
}

test('template.html poll() does not advance lastRevEtag when resp.json() throws mid-body', async () => {
  const revHeadersSeen = [];
  let revCall = 0;

  const harness = loadTemplateServiceHarness(async (url, init = {}) => {
    if (url.startsWith('api/rev')) {
      revCall++;
      revHeadersSeen.push((init.headers && init.headers['If-None-Match']) || '');
      if (revCall === 1) {
        return makeMockResp({
          status: 200,
          etag: '"etag-v1"',
          jsonData: { docs: { 'qa/q1': 100 }, topic: 100, page: 100, modes: ['deep'] },
        });
      }
      if (revCall === 2) {
        // Headers arrived with new ETag, then connection dropped mid-body during resp.json()
        return makeMockResp({
          status: 200,
          etag: '"etag-v2"',
          jsonError: new TypeError('network error: aborted mid-body'),
        });
      }
      if (revCall === 3) {
        // Server returns 304 only if client sent the new ETag; since client must still send etag-v1, return 200
        if (init.headers && init.headers['If-None-Match'] === '"etag-v2"') {
          return makeMockResp({ status: 304, etag: '"etag-v2"' });
        }
        return makeMockResp({
          status: 200,
          etag: '"etag-v2"',
          jsonData: { docs: { 'qa/q1': 200 }, topic: 200, page: 100, modes: ['deep'] },
        });
      }
      return makeMockResp({ status: 304, etag: '"etag-v2"' });
    }
    if (url.startsWith('api/col')) {
      return makeMockResp({
        status: 200,
        jsonData: { docs: [{ id: 'q1', data: { id: 'q1', at: '2026-01-01T00:00:00Z', q: 'v1' } }] },
      });
    }
    if (url.startsWith('api/doc')) {
      return makeMockResp({
        status: 200,
        jsonData: { data: { id: 'q1', at: '2026-01-01T00:00:00Z', q: 'v2' } },
      });
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  });

  const svc = await harness.connectLocal();
  assert.ok(svc, 'connectLocal() should return service');

  const snapshots = [];
  svc.db.collection('qa').orderBy('at').onSnapshot((snap) => {
    snapshots.push(snap.docs.map((d) => d.data()));
  });
  await sleep(10);
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0][0].q, 'v1');

  // Poll #1: resp.json() fails mid-body; ETag must stay '"etag-v1"'
  await harness.triggerPoll();
  assert.equal(revHeadersSeen[1], '"etag-v1"');
  assert.equal(harness.stats.topicChanged, 0);
  assert.equal(snapshots.length, 1);

  // Poll #2: must still send '"etag-v1"', receive 200 with v2, and update topic + doc
  await harness.triggerPoll();
  assert.equal(revHeadersSeen[2], '"etag-v1"', 'Expected poll() to keep old ETag after resp.json() error');
  assert.equal(harness.stats.topicChanged, 1, 'Expected topicChanged() to fire once v2 succeeded');
  assert.equal(snapshots.length, 2, 'Expected subscriber to receive v2 snapshot');
  assert.equal(snapshots[1][0].q, 'v2');

  // Poll #3: now that v2 was applied, poll() should send '"etag-v2"'
  await harness.triggerPoll();
  assert.equal(revHeadersSeen[3], '"etag-v2"', 'Expected poll() to commit new ETag after applying v2');
});

test('template.html poll() retries failed subscriptions (s.sig === null) on 304 Not Modified', async () => {
  let revCall = 0;
  let docCall = 0;

  const harness = loadTemplateServiceHarness(async (url) => {
    if (url.startsWith('api/rev')) {
      revCall++;
      if (revCall === 1) {
        return makeMockResp({
          status: 200,
          etag: '"etag-1"',
          jsonData: { docs: { 'qa/q1': 100 }, topic: 100, page: 100, modes: ['deep'] },
        });
      }
      if (revCall === 2) {
        return makeMockResp({
          status: 200,
          etag: '"etag-2"',
          jsonData: { docs: { 'qa/q1': 200 }, topic: 100, page: 100, modes: ['deep'] },
        });
      }
      return makeMockResp({ status: 304, etag: '"etag-2"' });
    }
    if (url.startsWith('api/col')) {
      return makeMockResp({
        status: 200,
        jsonData: { docs: [{ id: 'q1', data: { id: 'q1', at: '2026-01-01T00:00:00Z', q: 'v1' } }] },
      });
    }
    if (url.startsWith('api/doc')) {
      docCall++;
      if (docCall === 1) {
        // First document fetch fails -> fire(s) resets s.sig = null
        return makeMockResp({ status: 500 });
      }
      return makeMockResp({
        status: 200,
        jsonData: { data: { id: 'q1', at: '2026-01-01T00:00:00Z', q: 'v2' } },
      });
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  });

  const svc = await harness.connectLocal();
  assert.ok(svc);

  const snapshots = [];
  svc.db.collection('qa').orderBy('at').onSnapshot((snap) => {
    snapshots.push(snap.docs.map((d) => d.data()));
  });
  await sleep(10);
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0][0].q, 'v1');

  // Poll #1: rev returns 200 with updated qa/q1 and etag-2, but api/doc fails -> s.sig becomes null
  await harness.triggerPoll();
  assert.equal(docCall, 1);
  assert.equal(snapshots.length, 1, 'Failed api/doc should not emit updated snapshot');

  // Poll #2: rev returns 304 Not Modified, but poll() must still retry fire(s) since s.sig === null
  await harness.triggerPoll();
  assert.equal(docCall, 2, 'Expected 304 poll to retry failed subscription');
  assert.equal(snapshots.length, 2, 'Expected retried fire(s) to emit v2 snapshot');
  assert.equal(snapshots[1][0].q, 'v2');

  // Poll #3: rev returns 304 again, and since s.sig now matches sigOf(s), fire(s) should not refire
  await harness.triggerPoll();
  assert.equal(docCall, 2, 'Up-to-date subscription should not refire on subsequent 304');
});

test('REV_CACHE enforces LRU cap via VIBE_LEARNING_REV_CACHE_MAX_DIRS and prunes stale REV_GEN keys', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-rev-lru-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const dirs = [];
  for (let i = 0; i < 20; i++) {
    dirs.push(seedTopic(tmp, `rev-lru-${String(i).padStart(2, '0')}`, { filesCount: 1, qaCount: 1 }));
  }

  const serveUrl = pathToFileURL(SERVE).href;
  const script = `
    import assert from 'node:assert/strict';
    import path from 'node:path';
    import { revAsync, invalidateRevCache, REV_CACHE, REV_GEN } from ${JSON.stringify(serveUrl)};

    const dirs = ${JSON.stringify(dirs)}.map((d) => path.resolve(d));

    // Fill cache to max capacity (4)
    for (let i = 0; i < 4; i++) await revAsync(dirs[i]);
    assert.equal(REV_CACHE.size, 4);

    // Hit dirs[0] to refresh its LRU position so dirs[1] becomes oldest
    await revAsync(dirs[0]);

    // Loading dirs[4] should evict dirs[1] while keeping dirs[0] and dirs[4]
    await revAsync(dirs[4]);
    assert.equal(REV_CACHE.size, 4);
    assert.equal(REV_CACHE.has(dirs[1]), false, 'Least recently used dir (dirs[1]) must be evicted');
    assert.equal(REV_CACHE.has(dirs[0]), true, 'Recently touched dir (dirs[0]) must stay cached');
    assert.equal(REV_CACHE.has(dirs[4]), true, 'Newly loaded dir (dirs[4]) must be cached');

    // Invalidate and load all 20 dirs so REV_GEN exceeds 4 * 4 = 16 and triggers pruning
    for (const d of dirs) {
      await revAsync(d);
      invalidateRevCache(d);
    }
    await revAsync(dirs[19]);
    assert.ok(REV_CACHE.size <= 4, \`Expected REV_CACHE.size <= 4, got \${REV_CACHE.size}\`);
    assert.ok(REV_GEN.size <= 16, \`Expected REV_GEN.size <= 16 after pruning, got \${REV_GEN.size}\`);
  `;

  const proc = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: REPO,
    env: {
      ...process.env,
      VIBE_LEARNING_REV_CACHE_MAX_DIRS: '4',
      VIBE_LEARNING_DREAM: 'off',
    },
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(proc.status, 0, `REV_CACHE LRU child test failed:\nSTDOUT:\n${proc.stdout}\nSTDERR:\n${proc.stderr}`);
});
