#!/usr/bin/env node
// Regression tests for single-pass async cached workspace index + ETag polling.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { listTopics, listModels, loadWorkspaceAsync } from './render.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SVG = (label) => `<svg viewBox="0 0 200 100"><rect width="200" height="100"/><text x="10" y="50">${label}</text></svg>`;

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
  fs.writeFileSync(file, JSON.stringify(obj, null, 2));
}

function seedFixtureWorkspace(root) {
  // 1. Normal topic with regular QAs, retell thread, kept SVG, non-kept SVG, invalid QA
  writeJson(path.join(root, 'alpha', 'topic.json'), {
    schema: 2, slug: 'alpha', title: 'Alpha Topic', scope: 'Learn alpha',
    learner: 'learner', createdAt: '2026-01-01T00:00:00Z',
  });
  writeJson(path.join(root, 'alpha', 'data', 'qa', 'q1.json'), {
    id: 'q1', at: '2026-01-02T00:00:00Z', q: 'First question?',
    blocks: [
      { t: 'text', md: 'Answer 1' },
      { t: 'view', kind: 'draw', title: 'Draft', alt: 'a', svg: SVG('draft') },
      { t: 'view', kind: 'draw', title: 'Kept 1', alt: 'k1', svg: SVG('kept1'), kept: '2026-01-02T01:00:00Z' },
    ],
  });
  writeJson(path.join(root, 'alpha', 'data', 'qa', 'q2.json'), {
    id: 'q2', at: '2026-01-03T00:00:00Z', q: 'Second question?',
    blocks: [{ t: 'text', md: 'Answer 2' }],
  });
  writeJson(path.join(root, 'alpha', 'data', 'qa', 'r1.json'), {
    id: 'r1', at: '2026-01-04T00:00:00Z', q: 'Retell start', thread: 'rt1', retell: { qa: 'q1' },
    blocks: [
      { t: 'view', kind: 'draw', title: 'Kept Retell', alt: 'kr', svg: SVG('retell'), kept: '2026-01-04T01:00:00Z' },
    ],
  });
  writeJson(path.join(root, 'alpha', 'data', 'qa', 'r2.json'), {
    id: 'r2', at: '2026-01-05T00:00:00Z', q: 'Retell follow-up', thread: 'rt1',
    blocks: [{ t: 'text', md: 'Follow up' }],
  });
  fs.writeFileSync(path.join(root, 'alpha', 'data', 'qa', 'bad.json'), '{not-json');
  writeJson(path.join(root, 'alpha', 'data', 'qa', 'noq.json'), { id: 'noq', at: '2026-01-06T00:00:00Z', q: '   ', blocks: [] });

  // 2. Course topic with lesson notes + user question
  writeJson(path.join(root, 'course-l1', 'topic.json'), {
    schema: 2, slug: 'course-l1', title: 'L1 Intro', scope: 'Lesson 1',
    learner: 'learner', createdAt: '2026-01-01T10:00:00Z',
    course: { id: 'cs101', name: 'CS 101', no: 1, total: 2, teacher: 'Prof', duration: '01:00:00' },
  });
  writeJson(path.join(root, 'course-l1', 'data', 'qa', 'l1.json'), {
    id: 'l1', at: '2026-01-01T11:00:00Z', q: 'Lesson note', lesson: { part: 'pre' },
    blocks: [{ t: 'text', md: 'Note' }],
  });
  writeJson(path.join(root, 'course-l1', 'data', 'qa', 'u1.json'), {
    id: 'u1', at: '2026-01-01T12:00:00Z', q: 'Student question?',
    blocks: [{ t: 'view', kind: 'draw', title: 'Course Model', alt: 'cm', svg: SVG('course'), kept: '2026-01-03T05:00:00Z' }],
  });

  // 3. Preparing topic with no QAs
  writeJson(path.join(root, 'beta', 'topic.json'), {
    schema: 2, slug: 'beta', title: 'Beta', scope: '', learner: 'learner',
    createdAt: '2026-01-02T12:00:00Z', preparing: true,
  });

  // 4. Ignored directories
  fs.mkdirSync(path.join(root, '_deleted', 'old'), { recursive: true });
  fs.mkdirSync(path.join(root, 'no-topic-json'), { recursive: true });
}

// ---------- Test 1: Deep equality + single-pass unit test ----------
async function testUnitEquivalenceAndSinglePass() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-unit-'));
  try {
    seedFixtureWorkspace(root);
    const syncTopics = listTopics(root);
    const syncModels = listModels(root);

    // Instrument fs sync + fsp.readFile to verify 0 sync calls & at most 1 read per file
    const origReaddirSync = fs.readdirSync;
    const origReadFileSync = fs.readFileSync;
    const origReadFileAsync = fsp.readFile;
    let syncCalls = 0;
    const asyncReads = new Map();

    fs.readdirSync = function (...args) { syncCalls++; return origReaddirSync.apply(this, args); };
    fs.readFileSync = function (...args) { syncCalls++; return origReadFileSync.apply(this, args); };
    fsp.readFile = function (p, ...args) {
      const key = String(p);
      asyncReads.set(key, (asyncReads.get(key) || 0) + 1);
      return origReadFileAsync.call(this, p, ...args);
    };

    let asyncRes;
    try {
      asyncRes = await loadWorkspaceAsync(root);
    } finally {
      fs.readdirSync = origReaddirSync;
      fs.readFileSync = origReadFileSync;
      fsp.readFile = origReadFileAsync;
    }

    assert.equal(syncCalls, 0, `loadWorkspaceAsync must not invoke sync fs calls (got ${syncCalls})`);
    assert.deepStrictEqual(asyncRes.topics, syncTopics, 'async topics must deep-equal listTopics');
    assert.deepStrictEqual(asyncRes.models, syncModels, 'async models must deep-equal listModels');
    assert.equal(asyncRes.topics.length, 3);
    assert.equal(asyncRes.models.length, 3);
    for (const [file, count] of asyncReads.entries()) {
      assert.equal(count, 1, `file ${file} must be read once, was read ${count} times`);
    }
    console.log('PASS: unit equivalence & single-pass async read');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// ---------- Test 2: Live server caching, ETag 304, coalescing, mutations, zero sync scans ----------
async function testLiveServer() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-srv-'));
  const port = await getFreePort();
  const base = `http://127.0.0.1:${port}`;
  const origin = base;
  const probePath = path.join(root, '_fs_probe.mjs');
  const reportPath = path.join(root, '_fs_report.json');

  seedFixtureWorkspace(root);

  // Preload script instruments fs sync + fsp.readFile inside serve.mjs for workspace files under root
  fs.writeFileSync(probePath, `
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
const ROOT = ${JSON.stringify(root)};
const REPORT = ${JSON.stringify(reportPath)};
let stats = { syncWorkspaceCalls: [], asyncReads: {} };
const isWorkspaceTopicOrQa = (p) => {
  const s = String(p || '');
  if (!s.startsWith(ROOT)) return false;
  const rel = path.relative(ROOT, s);
  if (!rel || rel.startsWith('..') || rel.startsWith('_')) return false;
  return rel.endsWith('topic.json') || rel.includes(path.sep + 'qa') || rel.split(path.sep).length <= 2;
};
const origReaddirSync = fs.readdirSync;
const origReadFileSync = fs.readFileSync;
const origReadFile = fsp.readFile;
fs.readdirSync = function (p, ...args) {
  if (String(p) === ROOT || isWorkspaceTopicOrQa(p)) stats.syncWorkspaceCalls.push('readdirSync:' + p);
  return origReaddirSync.call(this, p, ...args);
};
fs.readFileSync = function (p, ...args) {
  if (isWorkspaceTopicOrQa(p)) stats.syncWorkspaceCalls.push('readFileSync:' + p);
  return origReadFileSync.call(this, p, ...args);
};
fsp.readFile = function (p, ...args) {
  const s = String(p || '');
  if (s.startsWith(ROOT) && !path.basename(s).startsWith('_')) {
    const rel = path.relative(ROOT, s);
    stats.asyncReads[rel] = (stats.asyncReads[rel] || 0) + 1;
  }
  return origReadFile.call(this, p, ...args);
};
process.on('SIGUSR2', () => {
  const tmpReport = REPORT + '.tmp.' + process.pid;
  fs.writeFileSync(tmpReport, JSON.stringify(stats));
  fs.renameSync(tmpReport, REPORT);
  stats = { syncWorkspaceCalls: [], asyncReads: {} };
});
`);

  const child = spawn(process.execPath, ['--import', probePath, path.join(HERE, 'serve.mjs'), 'run'], {
    env: { ...process.env, VIBE_LEARNING_HOME: root, VIBE_LEARNING_PORT: String(port), VIBE_LEARNING_AGENT: 'claude' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  async function flushStats() {
    try { fs.unlinkSync(reportPath); } catch {}
    child.kill('SIGUSR2');
    for (let i = 0; i < 40; i++) {
      if (fs.existsSync(reportPath)) return JSON.parse(fs.readFileSync(reportPath, 'utf8'));
      await sleep(25);
    }
    throw new Error('Timed out waiting for probe report');
  }

  try {
    for (let i = 0; i < 50; i++) {
      try { const r = await fetch(base + '/__vl'); if (r.ok) break; } catch {}
      await sleep(100);
    }
    // Clear startup stats
    await flushStats();

    // 2a. Concurrent cold GET /api/home (10 simultaneous requests share 1 async scan, 0 sync calls, 1 read per file)
    const coldResponses = await Promise.all(Array.from({ length: 10 }, () => fetch(base + '/api/home')));
    const coldBodies = await Promise.all(coldResponses.map((r) => r.text()));
    const coldStats = await flushStats();

    assert.equal(coldStats.syncWorkspaceCalls.length, 0, `Concurrent /api/home must not call sync workspace fs: ${JSON.stringify(coldStats.syncWorkspaceCalls)}`);
    for (const [rel, count] of Object.entries(coldStats.asyncReads)) {
      if (rel === 'settings.json' || rel === 'password-hash' || rel === 'wajo-key') continue;
      assert.equal(count, 1, `Concurrent cold /api/home must read ${rel} once, read ${count} times`);
    }
    const etag1 = coldResponses[0].headers.get('etag');
    assert.ok(etag1 && etag1.startsWith('"'), `Expected strong ETag, got ${etag1}`);
    assert.match(coldResponses[0].headers.get('cache-control') || '', /no-cache|no-store/);
    for (let i = 0; i < coldResponses.length; i++) {
      assert.equal(coldResponses[i].status, 200);
      assert.equal(coldResponses[i].headers.get('etag'), etag1);
      assert.equal(coldBodies[i], coldBodies[0]);
    }
    const coldJson = JSON.parse(coldBodies[0]);
    assert.deepStrictEqual(coldJson.topics, listTopics(root));
    assert.deepStrictEqual(coldJson.models, listModels(root));
    console.log('PASS: concurrent cold /api/home coalesced single-pass with zero sync calls');

    // 2b. Warm unchanged poll with If-None-Match returns 304 with 0 body bytes and 0 file reads
    const warmRes = await fetch(base + '/api/home', { headers: { 'If-None-Match': etag1 } });
    const warmBuf = await warmRes.arrayBuffer();
    const warmStats = await flushStats();
    assert.equal(warmRes.status, 304);
    assert.equal(warmBuf.byteLength, 0);
    assert.equal(warmRes.headers.get('etag'), etag1);
    assert.equal(warmStats.syncWorkspaceCalls.length, 0);
    const warmWorkspaceReads = Object.keys(warmStats.asyncReads).filter((k) => k !== 'settings.json' && k !== 'password-hash' && k !== 'wajo-key');
    assert.equal(warmWorkspaceReads.length, 0, `Warm unchanged poll should not read workspace files: ${JSON.stringify(warmWorkspaceReads)}`);
    console.log('PASS: warm unchanged poll returns 304 with 0 bytes and 0 file reads');

    // 2c. POST /api/new creates a topic, updates only that topic, changes ETag
    const newRes = await fetch(base + '/api/new', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin },
      body: JSON.stringify({ q: 'What is Fourier transform?' }),
    });
    assert.equal(newRes.status, 200);
    const { slug: newSlug } = await newRes.json();
    await flushStats();

    const afterNew = await fetch(base + '/api/home', { headers: { 'If-None-Match': etag1 } });
    assert.equal(afterNew.status, 200);
    const etag2 = afterNew.headers.get('etag');
    assert.notEqual(etag2, etag1);
    const afterNewJson = await afterNew.json();
    assert.ok(afterNewJson.topics.some((t) => t.slug === newSlug));
    const afterNewStats = await flushStats();
    assert.equal(afterNewStats.syncWorkspaceCalls.length, 0);
    assert.equal(afterNewStats.asyncReads[path.join('alpha', 'topic.json')] || 0, 0, 'Unchanged topic alpha must not be re-read');
    console.log('PASS: POST /api/new updates only new topic and changes ETag');

    // 2d. PUT /<slug>/api/doc updates only affected topic and changes ETag
    const putRes = await fetch(`${base}/${newSlug}/api/doc?path=qa/qa1`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Origin: origin },
      body: JSON.stringify({
        id: 'qa1', at: '2026-02-01T00:00:00Z', q: 'Fourier basics',
        blocks: [{ t: 'view', kind: 'draw', title: 'Wave', alt: 'w', svg: SVG('wave'), kept: '2026-02-01T00:01:00Z' }],
      }),
    });
    assert.equal(putRes.status, 200);
    await flushStats();

    const afterPut = await fetch(base + '/api/home', { headers: { 'If-None-Match': etag2 } });
    assert.equal(afterPut.status, 200);
    const etag3 = afterPut.headers.get('etag');
    assert.notEqual(etag3, etag2);
    const afterPutJson = await afterPut.json();
    assert.equal(afterPutJson.topics.find((t) => t.slug === newSlug)?.count, 1);
    assert.ok(afterPutJson.models.some((m) => m.slug === newSlug && m.qa === 'qa1'));
    const afterPutStats = await flushStats();
    assert.equal(afterPutStats.asyncReads[path.join('alpha', 'topic.json')] || 0, 0, 'Unchanged topic alpha must not be re-read on PUT');
    console.log('PASS: PUT doc updates only affected topic and changes ETag');

    // 2e. DELETE /<slug>/api/doc updates only affected topic and changes ETag
    const delDocRes = await fetch(`${base}/${newSlug}/api/doc?path=qa/qa1`, {
      method: 'DELETE',
      headers: { Origin: origin },
    });
    assert.equal(delDocRes.status, 200);
    await flushStats();

    const afterDelDoc = await fetch(base + '/api/home', { headers: { 'If-None-Match': etag3 } });
    assert.equal(afterDelDoc.status, 200);
    const etag4 = afterDelDoc.headers.get('etag');
    assert.notEqual(etag4, etag3);
    const afterDelDocJson = await afterDelDoc.json();
    assert.equal(afterDelDocJson.topics.find((t) => t.slug === newSlug)?.count, 0);
    assert.ok(!afterDelDocJson.models.some((m) => m.slug === newSlug));
    console.log('PASS: DELETE doc updates affected topic and changes ETag');

    // 2f. DELETE /api/project removes topic and changes ETag
    const delProjRes = await fetch(`${base}/api/project?slug=${encodeURIComponent(newSlug)}`, {
      method: 'DELETE',
      headers: { Origin: origin },
    });
    assert.equal(delProjRes.status, 200);
    await flushStats();

    const afterDelProj = await fetch(base + '/api/home', { headers: { 'If-None-Match': etag4 } });
    assert.equal(afterDelProj.status, 200);
    const etag5 = afterDelProj.headers.get('etag');
    assert.notEqual(etag5, etag4);
    const afterDelProjJson = await afterDelProj.json();
    assert.ok(!afterDelProjJson.topics.some((t) => t.slug === newSlug));
    console.log('PASS: DELETE /api/project removes topic and changes ETag');

    // 2g. External filesystem edit updates ONLY the modified topic and changes ETag
    await sleep(20);
    const betaPath = path.join(root, 'beta', 'topic.json');
    const beta = JSON.parse(fs.readFileSync(betaPath, 'utf8'));
    beta.title = 'Beta Externally Edited';
    beta.preparing = false;
    fs.writeFileSync(betaPath, JSON.stringify(beta, null, 2));
    await flushStats();

    const afterExt = await fetch(base + '/api/home', { headers: { 'If-None-Match': etag5 } });
    assert.equal(afterExt.status, 200);
    const etag6 = afterExt.headers.get('etag');
    assert.notEqual(etag6, etag5);
    const afterExtJson = await afterExt.json();
    assert.equal(afterExtJson.topics.find((t) => t.slug === 'beta')?.title, 'Beta Externally Edited');
    const afterExtStats = await flushStats();
    assert.equal(afterExtStats.asyncReads[path.join('beta', 'topic.json')], 1);
    assert.equal(afterExtStats.asyncReads[path.join('alpha', 'topic.json')] || 0, 0, 'Unchanged topic alpha must not be re-read on external edit');
    console.log('PASS: external filesystem edit detected and refreshes only affected topic');

    // 2h. Hydrated HTML routes GET / and GET /_course/cs101/
    const homeHtmlRes = await fetch(base + '/');
    assert.equal(homeHtmlRes.status, 200);
    const homeHtml = await homeHtmlRes.text();
    assert.ok(homeHtml.includes('Beta Externally Edited'), 'GET / must include hydrated topic title');

    const courseHtmlRes = await fetch(base + '/_course/cs101/');
    assert.equal(courseHtmlRes.status, 200);
    const courseHtml = await courseHtmlRes.text();
    assert.ok(courseHtml.includes('"course":"cs101"'), 'GET /_course/cs101/ must include hydrated course id');
    console.log('PASS: GET / and GET /_course/<id>/ render hydrated HTML from async snapshot');
  } finally {
    child.kill('SIGTERM');
    await sleep(150);
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// ---------- Test 3: Warm 304 polling O(T) stat/readdir bounds + external QA mutations + watcher cleanup ----------
async function spawnInstrumentedServer(root, extraEnv = {}) {
  const port = await getFreePort();
  const base = `http://127.0.0.1:${port}`;
  const probePath = path.join(root, '_fs_probe.mjs');
  const reportPath = path.join(root, '_fs_report.json');

  fs.writeFileSync(probePath, `
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
const ROOT = ${JSON.stringify(root)};
const REPORT = ${JSON.stringify(reportPath)};
let openWatchers = 0;
let stats = { syncWorkspaceCalls: [], asyncReads: {}, workspaceStats: 0, workspaceReaddirs: 0, openWatchers: 0 };
const isWorkspacePath = (p) => {
  const s = String(p || '');
  if (s === ROOT) return true;
  if (!s.startsWith(ROOT + path.sep)) return false;
  const rel = path.relative(ROOT, s);
  return Boolean(rel && !rel.startsWith('..') && !rel.startsWith('_'));
};
const origReaddirSync = fs.readdirSync;
const origStatSync = fs.statSync;
const origReadFileSync = fs.readFileSync;
const origReadFile = fsp.readFile;
const origStat = fsp.stat;
const origReaddir = fsp.readdir;
const origWatch = fs.watch;
fs.readdirSync = function (p, ...args) {
  if (isWorkspacePath(p)) stats.syncWorkspaceCalls.push('readdirSync:' + p);
  return origReaddirSync.call(this, p, ...args);
};
fs.statSync = function (p, ...args) {
  if (isWorkspacePath(p)) stats.syncWorkspaceCalls.push('statSync:' + p);
  return origStatSync.call(this, p, ...args);
};
fs.readFileSync = function (p, ...args) {
  if (isWorkspacePath(p)) stats.syncWorkspaceCalls.push('readFileSync:' + p);
  return origReadFileSync.call(this, p, ...args);
};
fsp.readFile = function (p, ...args) {
  const s = String(p || '');
  if (s.startsWith(ROOT + path.sep) && !path.basename(s).startsWith('_')) {
    const rel = path.relative(ROOT, s);
    stats.asyncReads[rel] = (stats.asyncReads[rel] || 0) + 1;
  }
  return origReadFile.call(this, p, ...args);
};
fsp.stat = function (p, ...args) {
  if (isWorkspacePath(p)) stats.workspaceStats++;
  return origStat.call(this, p, ...args);
};
fsp.readdir = function (p, ...args) {
  if (isWorkspacePath(p)) stats.workspaceReaddirs++;
  return origReaddir.call(this, p, ...args);
};
fs.watch = function (...args) {
  const w = origWatch.apply(this, args);
  openWatchers++;
  let closed = false;
  const dec = () => { if (!closed) { closed = true; openWatchers--; } };
  const origClose = w.close.bind(w);
  w.close = () => { dec(); return origClose(); };
  w.on('close', dec);
  return w;
};
process.on('SIGUSR2', () => {
  stats.openWatchers = openWatchers;
  const tmpReport = REPORT + '.tmp.' + process.pid;
  fs.writeFileSync(tmpReport, JSON.stringify(stats));
  fs.renameSync(tmpReport, REPORT);
  stats = { syncWorkspaceCalls: [], asyncReads: {}, workspaceStats: 0, workspaceReaddirs: 0, openWatchers };
});
`);

  const child = spawn(process.execPath, ['--import', probePath, path.join(HERE, 'serve.mjs'), 'run'], {
    env: { ...process.env, VIBE_LEARNING_HOME: root, VIBE_LEARNING_PORT: String(port), VIBE_LEARNING_AGENT: 'claude', VIBE_LEARNING_DREAM: 'off', ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  async function flushStats() {
    try { fs.unlinkSync(reportPath); } catch {}
    child.kill('SIGUSR2');
    for (let i = 0; i < 40; i++) {
      if (fs.existsSync(reportPath)) return JSON.parse(fs.readFileSync(reportPath, 'utf8'));
      await sleep(25);
    }
    throw new Error('Timed out waiting for probe report');
  }

  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(base + '/__vl'); if (r.ok) break; } catch {}
    await sleep(100);
  }
  await flushStats();
  return { base, child, flushStats };
}

async function stopChildCleanly(child) {
  const exitPromise = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  child.kill('SIGTERM');
  const res = await Promise.race([
    exitPromise,
    sleep(2000).then(() => ({ timeout: true })),
  ]);
  if (res.timeout) {
    child.kill('SIGKILL');
    throw new Error('Server did not exit cleanly on SIGTERM within 2s');
  }
  assert.equal(res.code, 0, `Expected clean exit code 0 on SIGTERM, got code=${res.code} signal=${res.signal}`);
}

async function testTwoLayerStatBounds() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-bounds-'));
  const T = 4;
  const Q = 30;
  for (let t = 0; t < T; t++) {
    const slug = `topic-${t}`;
    writeJson(path.join(root, slug, 'topic.json'), {
      schema: 2, slug, title: `Topic ${t}`, scope: 'bench',
      learner: 'learner', createdAt: `2026-01-0${t + 1}T00:00:00Z`,
    });
    for (let q = 0; q < Q; q++) {
      writeJson(path.join(root, slug, 'data', 'qa', `q${q}.json`), {
        id: `q${q}`, at: `2026-01-0${t + 1}T00:${String(q).padStart(2, '0')}:00Z`,
        q: `Question ${t}-${q}?`, blocks: [{ t: 'text', md: 'ok' }],
      });
    }
  }
  // TTL=0 forces every GET /api/home to run the lightweight directory fingerprint path
  const { base, child, flushStats } = await spawnInstrumentedServer(root, { VIBE_LEARNING_HOME_TTL_MS: '0' });
  try {
    const cold = await fetch(base + '/api/home');
    assert.equal(cold.status, 200);
    const etag = cold.headers.get('etag');
    const coldData = await cold.json();
    assert.equal(coldData.topics.length, T);
    assert.equal(coldData.topics[0].count, Q);
    await flushStats();

    // Warm 304 poll must NOT stat per-QA files or readdir data/qa subdirectories
    const warm = await fetch(base + '/api/home', { headers: { 'If-None-Match': etag } });
    assert.equal(warm.status, 304);
    assert.equal((await warm.arrayBuffer()).byteLength, 0);
    const warmStats = await flushStats();
    assert.equal(warmStats.syncWorkspaceCalls.length, 0, `Unexpected sync calls: ${JSON.stringify(warmStats.syncWorkspaceCalls)}`);
    const warmWorkspaceReads = Object.keys(warmStats.asyncReads).filter((k) => k !== 'settings.json' && k !== 'password-hash' && k !== 'wajo-key');
    assert.equal(warmWorkspaceReads.length, 0, `Warm 304 poll must not read workspace files: ${JSON.stringify(warmWorkspaceReads)}`);
    assert.ok(warmStats.workspaceStats <= 2 * T, `Expected workspace fsp.stat <= ${2 * T} (O(T)), got ${warmStats.workspaceStats}`);
    assert.ok(warmStats.workspaceReaddirs <= 1, `Expected workspace fsp.readdir <= 1, got ${warmStats.workspaceReaddirs}`);
    console.log(`PASS: warm 304 poll bounded to ${warmStats.workspaceStats} fsp.stat (<= ${2 * T}) and ${warmStats.workspaceReaddirs} fsp.readdir (<= 1) across ${T * Q} QAs`);
  } finally {
    await stopChildCleanly(child);
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function testExternalQaMutationsAndCleanup() {
  // 4a. With fs.watch enabled (default TTL): add, in-place edit, delete, and watcher cleanup on topic delete + SIGTERM
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-extqa-'));
  seedFixtureWorkspace(root);
  const { base, child, flushStats } = await spawnInstrumentedServer(root);
  try {
    const r0 = await fetch(base + '/api/home');
    assert.equal(r0.status, 200);
    const etag0 = r0.headers.get('etag');
    const d0 = await r0.json();
    const origAlphaCount = d0.topics.find((t) => t.slug === 'alpha').count;
    const beforeDeleteStats = await flushStats();

    // External add in alpha/data/qa/
    const extQaPath = path.join(root, 'alpha', 'data', 'qa', 'ext-qa.json');
    writeJson(extQaPath, {
      id: 'ext-qa', at: '2026-03-01T00:00:00Z', q: 'External added QA?',
      blocks: [{ t: 'text', md: 'Added' }],
    });
    await sleep(40);
    await flushStats();

    const r1 = await fetch(base + '/api/home', { headers: { 'If-None-Match': etag0 } });
    assert.equal(r1.status, 200);
    const etag1 = r1.headers.get('etag');
    assert.notEqual(etag1, etag0);
    const d1 = await r1.json();
    assert.equal(d1.topics.find((t) => t.slug === 'alpha').count, origAlphaCount + 1);
    assert.equal(d1.topics.find((t) => t.slug === 'alpha').last, 'External added QA?');
    const addStats = await flushStats();
    assert.equal(addStats.asyncReads[path.join('course-l1', 'topic.json')] || 0, 0, 'Unchanged topic must not be re-read on external QA add');

    // External in-place edit of alpha/data/qa/ext-qa.json (directory mtime does NOT change)
    await sleep(20);
    writeJson(extQaPath, {
      id: 'ext-qa', at: '2026-03-01T00:00:00Z', q: 'External edited in-place QA?',
      blocks: [{ t: 'view', kind: 'draw', title: 'InPlace', alt: 'ip', svg: SVG('inplace'), kept: '2026-03-01T01:00:00Z' }],
    });
    await sleep(40);
    await flushStats();

    const r2 = await fetch(base + '/api/home', { headers: { 'If-None-Match': etag1 } });
    assert.equal(r2.status, 200);
    const etag2 = r2.headers.get('etag');
    assert.notEqual(etag2, etag1);
    const d2 = await r2.json();
    assert.equal(d2.topics.find((t) => t.slug === 'alpha').last, 'External edited in-place QA?');
    assert.ok(d2.models.some((m) => m.slug === 'alpha' && m.qa === 'ext-qa'));

    // External delete of alpha/data/qa/ext-qa.json
    await sleep(20);
    fs.unlinkSync(extQaPath);
    await sleep(40);
    await flushStats();

    const r3 = await fetch(base + '/api/home', { headers: { 'If-None-Match': etag2 } });
    assert.equal(r3.status, 200);
    const etag3 = r3.headers.get('etag');
    assert.notEqual(etag3, etag2);
    const d3 = await r3.json();
    assert.equal(d3.topics.find((t) => t.slug === 'alpha').count, origAlphaCount);
    assert.ok(!d3.models.some((m) => m.slug === 'alpha' && m.qa === 'ext-qa'));

    // Deleting a project must release its per-topic watchers on non-recursive platforms
    const delRes = await fetch(`${base}/api/project?slug=beta`, {
      method: 'DELETE',
      headers: { Origin: base },
    });
    assert.equal(delRes.status, 200);
    const afterDeleteStats = await flushStats();
    if (process.platform !== 'darwin' && process.platform !== 'win32') {
      assert.ok(afterDeleteStats.openWatchers < beforeDeleteStats.openWatchers, `Expected watcher count to drop after topic deletion (before=${beforeDeleteStats.openWatchers}, after=${afterDeleteStats.openWatchers})`);
    }
    console.log('PASS: external QA add/in-place-edit/delete detected with fs.watch & watcher released on topic delete');
  } finally {
    await stopChildCleanly(child);
    fs.rmSync(root, { recursive: true, force: true });
  }

  // 4b. With fs.watch disabled (fallback mode): light dir check + periodic full audit detects in-place edit
  const rootFallback = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-fallback-'));
  seedFixtureWorkspace(rootFallback);
  const srv2 = await spawnInstrumentedServer(rootFallback, {
    VIBE_LEARNING_HOME_WATCH: 'off',
    VIBE_LEARNING_HOME_AUDIT_MS: '80',
  });
  try {
    const r0 = await fetch(srv2.base + '/api/home');
    assert.equal(r0.status, 200);
    const etag0 = r0.headers.get('etag');
    const st0 = await srv2.flushStats();
    assert.equal(st0.openWatchers, 0, 'VIBE_LEARNING_HOME_WATCH=off must not open fs.watch handles');

    // External in-place edit of alpha/data/qa/q2.json (dir mtime unchanged)
    await sleep(20);
    const q2Path = path.join(rootFallback, 'alpha', 'data', 'qa', 'q2.json');
    const q2 = JSON.parse(fs.readFileSync(q2Path, 'utf8'));
    q2.q = 'Edited via periodic audit fallback?';
    fs.writeFileSync(q2Path, JSON.stringify(q2, null, 2));

    // Wait for periodic full audit window to elapse
    await sleep(100);
    const r1 = await fetch(srv2.base + '/api/home', { headers: { 'If-None-Match': etag0 } });
    assert.equal(r1.status, 200);
    assert.notEqual(r1.headers.get('etag'), etag0);
    const d1 = await r1.json();
    assert.equal(d1.topics.find((t) => t.slug === 'alpha').last, 'Edited via periodic audit fallback?');
    console.log('PASS: fallback periodic full audit detects in-place QA edit when fs.watch is disabled');
  } finally {
    await stopChildCleanly(srv2.child);
    fs.rmSync(rootFallback, { recursive: true, force: true });
  }
}

await testUnitEquivalenceAndSinglePass();
await testLiveServer();
await testTwoLayerStatBounds();
await testExternalQaMutationsAndCleanup();
console.log('ALL HOME INDEX TESTS PASSED');
