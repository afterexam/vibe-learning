// 学习画像内存快照缓存、去重问答查询、COL_CACHE 复用、请求合并与 ETag / 304 协商回归测试
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve) => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => resolve(port));
  });
});
const writeJson = (f, o) => {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(o, null, 2));
};

function seedWorkspace(root) {
  const now = new Date().toISOString();
  writeJson(path.join(root, 'learner-profile.json'), {
    v: 2,
    at: now,
    mode: 'deep',
    from: ['t1', 't2'],
    general: '喜欢先看例子（项目 t1）。',
    subjects: { 数学: '学到导数（项目 t1）。', 物理: '学到牛顿定律（项目 t2）。' },
  });
  // t1: 4 个知识点共享 2 个问答文件（q1 被 3 个点共享，r1 被 1 个点引用）
  writeJson(path.join(root, 't1', 'topic.json'), {
    slug: 't1',
    title: '微积分入门',
    mode: 'deep',
    learner: '学习者',
    brief: '底稿',
    dream: {
      at: now,
      mode: 'deep',
      qaCount: 2,
      qaIds: ['q1', 'r1'],
      left: 0,
      digest: { subject: '数学', text: '小结' },
      points: [
        { id: 'p1', name: '导数', level: '已掌握', why: '讲对了', retell: '对', qa: ['q1', 'r1'], at: '2026-01-04T00:00:00Z' },
        { id: 'p2', name: '极限', level: '大概懂', why: '接着问了', qa: ['q1'], at: '2026-01-03T00:00:00Z' },
        { id: 'p3', name: '连续', level: '讲过', myth: '连续不一定可导', qa: ['q1'], at: '2026-01-02T00:00:00Z' },
        { id: 'p4', name: '微分', level: '讲过', qa: ['q1'], at: '2026-01-01T00:00:00Z' },
      ],
    },
  });
  writeJson(path.join(root, 't1', 'data', 'qa', 'q1.json'), {
    id: 'q1',
    q: '什么是导数',
    at: '2026-01-01T00:00:00Z',
    thread: 'th1',
    blocks: [{ t: 'text', md: '瞬时变化率' }],
  });
  writeJson(path.join(root, 't1', 'data', 'qa', 'r1.json'), {
    id: 'r1',
    q: '复述导数',
    at: '2026-01-04T00:00:00Z',
    thread: 'rt1',
    retell: { qa: 'q1' },
    blocks: [{ t: 'text', md: '讲对了' }],
  });

  // t2: 2 个知识点共享 1 个问答文件
  writeJson(path.join(root, 't2', 'topic.json'), {
    slug: 't2',
    title: '力学基础',
    mode: 'deep',
    learner: '学习者',
    brief: '底稿',
    dream: {
      at: now,
      mode: 'deep',
      qaCount: 1,
      qaIds: ['q2'],
      left: 0,
      digest: { subject: '物理', text: '力学小结' },
      points: [
        { id: 'm1', name: '牛顿第一定律', level: '大概懂', qa: ['q2'], at: '2026-01-02T00:00:00Z' },
        { id: 'm2', name: '惯性', level: '讲过', qa: ['q2'], at: '2026-01-01T00:00:00Z' },
      ],
    },
  });
  writeJson(path.join(root, 't2', 'data', 'qa', 'q2.json'), {
    id: 'q2',
    q: '什么是惯性',
    at: '2026-01-01T00:00:00Z',
    thread: 'th2',
    blocks: [{ t: 'text', md: '保持运动状态不变' }],
  });
}

async function startInstrumentedServer(t, extraEnv = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-profile-cache-'));
  seedWorkspace(root);
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const probePath = path.join(root, '_probe.mjs');
  const reportPath = path.join(root, '_report.json');

  fs.writeFileSync(probePath, `
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
const ROOT = ${JSON.stringify(root)};
const REPORT = ${JSON.stringify(reportPath)};
let stats = { reads: {}, stats: {} };
const track = (bag, p) => {
  const s = String(p || '');
  if (!s.startsWith(ROOT)) return;
  const rel = path.relative(ROOT, s).split(path.sep).join('/');
  if (!rel || rel.startsWith('..') || rel.startsWith('_')) return;
  bag[rel] = (bag[rel] || 0) + 1;
};
const origRead = fsp.readFile;
const origStat = fsp.stat;
fsp.readFile = function (p, ...args) {
  track(stats.reads, p);
  return origRead.call(this, p, ...args);
};
fsp.stat = function (p, ...args) {
  track(stats.stats, p);
  return origStat.call(this, p, ...args);
};
process.on('SIGUSR2', () => {
  const tmp = REPORT + '.tmp.' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(stats));
  fs.renameSync(tmp, REPORT);
  stats = { reads: {}, stats: {} };
});
`);

  const srv = spawn(process.execPath, ['--import', probePath, path.join(REPO, 'serve.mjs'), 'run'], {
    cwd: REPO,
    env: { ...process.env, VIBE_LEARNING_HOME: root, VIBE_LEARNING_PORT: String(port), VIBE_LEARNING_DREAM: 'off', ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  srv.stdout.on('data', (c) => { logs += c; });
  srv.stderr.on('data', (c) => { logs += c; });
  t.after(async () => {
    srv.kill('SIGTERM');
    await new Promise((r) => {
      const k = setTimeout(() => { srv.kill('SIGKILL'); r(); }, 2000);
      srv.once('exit', () => { clearTimeout(k); r(); });
    });
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(base + '/__vl')).ok) break; } catch { /* starting */ }
    await sleep(50);
  }
  async function flushStats() {
    try { fs.unlinkSync(reportPath); } catch { /* none */ }
    srv.kill('SIGUSR2');
    for (let i = 0; i < 60; i++) {
      if (fs.existsSync(reportPath)) return JSON.parse(fs.readFileSync(reportPath, 'utf8'));
      await sleep(25);
    }
    throw new Error('Timed out waiting for fs probe report: ' + logs);
  }
  const startupReads = new Set();
  for (let i = 0; i < 100 && !['t1/data/qa/q1.json', 't1/data/qa/r1.json', 't2/data/qa/q2.json'].every((f) => startupReads.has(f)); i++) {
    for (const f of Object.keys((await flushStats()).reads)) startupReads.add(f);
  }
  const postProfile = async (body) => {
    const r = await fetch(base + '/api/profile', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify(body),
    });
    return { status: r.status, etag: r.headers.get('etag'), body: await r.json() };
  };
  return { root, base, flushStats, postProfile };
}

test('GET /api/profile: ETag/304、冷启动去重读取、单轮 topic.json stat、稳态 0 次问答读盘', async (t) => {
  const s = await startInstrumentedServer(t);
  await s.flushStats();

  // 1. 冷启动：t1 的 q1 被 3 个知识点共享，只读一次；t2 的 q2 被 2 个知识点共享，只读一次；topic.json 每个只 stat 一次
  const r1 = await fetch(s.base + '/api/profile');
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get('cache-control'), 'no-cache');
  const etag1 = r1.headers.get('etag');
  assert.ok(etag1 && etag1.startsWith('"') && etag1.endsWith('"'), 'returns strong ETag');
  const d1 = await r1.json();
  assert.equal(d1.subjects.find((x) => x.name === '数学').points.length, 4);
  assert.equal(d1.subjects.find((x) => x.name === '物理').points.length, 2);

  const cold = await s.flushStats();
  assert.equal(cold.reads['t1/data/qa/q1.json'], 1, 'shared qa q1 read once on cold start');
  assert.equal(cold.reads['t1/data/qa/r1.json'], 1, 'qa r1 read once on cold start');
  assert.equal(cold.reads['t2/data/qa/q2.json'], 1, 'shared qa q2 read once on cold start');
  assert.equal(cold.stats['t1/topic.json'], 1, 't1/topic.json statted once (no dreamSlugs double stat)');
  assert.equal(cold.stats['t2/topic.json'], 1, 't2/topic.json statted once');

  // 2. 稳态重复 GET（无 If-None-Match）与 304 协商：均触发 0 次问答磁盘读取
  const r2 = await fetch(s.base + '/api/profile');
  assert.equal(r2.status, 200);
  assert.equal(r2.headers.get('etag'), etag1);
  assert.deepEqual(await r2.json(), d1);

  const r304 = await fetch(s.base + '/api/profile', { headers: { 'If-None-Match': etag1 } });
  assert.equal(r304.status, 304);
  assert.equal(r304.headers.get('etag'), etag1);
  assert.equal(r304.headers.get('cache-control'), 'no-cache');
  assert.equal(await r304.text(), '');

  const warm = await s.flushStats();
  const qaReads = Object.entries(warm.reads).filter(([k]) => k.includes('/data/qa/'));
  assert.deepEqual(qaReads, [], 'steady-state GET and 304 must trigger 0 QA disk reads');
  const topicReads = Object.entries(warm.reads).filter(([k]) => k.endsWith('/topic.json'));
  assert.deepEqual(topicReads, [], 'steady-state GET and 304 must trigger 0 topic.json reads');
});

test('并发 GET /api/profile 合并为一次快照重建', async (t) => {
  const s = await startInstrumentedServer(t);
  await s.flushStats();

  const results = await Promise.all(
    Array.from({ length: 8 }, () => fetch(s.base + '/api/profile').then(async (r) => ({
      status: r.status,
      etag: r.headers.get('etag'),
      data: await r.json(),
    }))),
  );
  for (const res of results) {
    assert.equal(res.status, 200);
    assert.equal(res.etag, results[0].etag);
    assert.deepEqual(res.data, results[0].data);
  }
  const st = await s.flushStats();
  assert.equal(st.reads['t1/data/qa/q1.json'], 1, '8 concurrent cold requests share 1 rebuild');
  assert.equal(st.reads['t1/data/qa/r1.json'], 1);
  assert.equal(st.reads['t2/data/qa/q2.json'], 1);
});

test('COL_CACHE 预热后冷启动 GET /api/profile 复用缓存、0 次问答读盘', async (t) => {
  const s = await startInstrumentedServer(t);
  // 先通过 GET /t1/api/col?col=qa 预热 t1 的 COL_CACHE
  const colRes = await fetch(s.base + '/t1/api/col?col=qa');
  assert.equal(colRes.status, 200);
  await colRes.json();
  await s.flushStats();

  const r = await fetch(s.base + '/api/profile');
  assert.equal(r.status, 200);
  const d = await r.json();
  const p1 = d.subjects.find((x) => x.name === '数学').points.find((p) => p.id === 'p1');
  assert.equal(p1.qa, 'r1');
  assert.equal(p1.thread, 'rt1');

  const st = await s.flushStats();
  assert.equal(st.reads['t1/data/qa/q1.json'] || 0, 0, 't1 q1 reused from COL_CACHE');
  assert.equal(st.reads['t1/data/qa/r1.json'] || 0, 0, 't1 r1 reused from COL_CACHE');
  assert.equal(st.reads['t2/data/qa/q2.json'], 1, 'unwarmed t2 q2 read once');
});

test('写入与删除路径精确失效：POST level/drop/text/del/restore、删问答文件、删项目、外部修改', async (t) => {
  const s = await startInstrumentedServer(t, { VIBE_LEARNING_PROFILE_REVALIDATE_MS: '80' });

  const getWithEtag = async (prevEtag) => {
    const r = await fetch(s.base + '/api/profile', prevEtag ? { headers: { 'If-None-Match': prevEtag } } : {});
    return { status: r.status, etag: r.headers.get('etag'), data: r.status === 200 ? await r.json() : null };
  };

  let cur = await getWithEtag();
  assert.equal(cur.status, 200);
  await s.flushStats();

  // 1. op: 'level' 仅刷新受影响项目 t1，不重读 t2 与任何问答文件
  const lv = await s.postProfile({ op: 'level', slug: 't1', id: 'p3', level: '大概懂' });
  assert.equal(lv.status, 200);
  assert.ok(lv.etag && lv.etag !== cur.etag, 'level change updates ETag');
  const lvStats = await s.flushStats();
  assert.equal(lvStats.reads['t1/topic.json'], 1, 'only dirty t1/topic.json re-read');
  assert.equal(lvStats.reads['t2/topic.json'] || 0, 0, 'untouched t2/topic.json not re-read');
  assert.equal(lvStats.reads['t1/data/qa/q1.json'] || 0, 0, 't1 QA reused from PROFILE_QA_CACHE');
  assert.equal(lvStats.reads['t2/data/qa/q2.json'] || 0, 0, 't2 QA not re-read');

  cur = await getWithEtag(cur.etag);
  assert.equal(cur.status, 200);
  assert.equal(cur.etag, lv.etag);
  assert.equal(cur.data.subjects.find((x) => x.name === '数学').points.find((p) => p.id === 'p3').level, '大概懂');

  // 2. op: 'drop'
  const dr = await s.postProfile({ op: 'drop', slug: 't1', id: 'p4' });
  assert.equal(dr.status, 200);
  assert.notEqual(dr.etag, cur.etag);
  cur = await getWithEtag(cur.etag);
  assert.equal(cur.status, 200);
  assert.equal(cur.data.subjects.find((x) => x.name === '数学').points.some((p) => p.id === 'p4'), false);

  // 3. op: 'text' / 'del' / 'restore' 仅重合成文案，不重读项目问答文件
  await s.flushStats();
  const tx = await s.postProfile({ op: 'text', key: 'general', text: '先看定义再看例子', at: cur.data.at });
  assert.equal(tx.status, 200);
  assert.notEqual(tx.etag, cur.etag);
  const txStats = await s.flushStats();
  assert.deepEqual(Object.entries(txStats.reads).filter(([k]) => k.includes('/data/qa/')), [], 'text edit reads 0 QA files');
  cur = await getWithEtag(cur.etag);
  assert.equal(cur.status, 200);
  assert.equal(cur.data.general.text, '先看定义再看例子');

  const dl = await s.postProfile({ op: 'del', key: 'subject', name: '物理' });
  assert.equal(dl.status, 200);
  assert.notEqual(dl.etag, cur.etag);
  cur = await getWithEtag(cur.etag);
  assert.equal(cur.status, 200);
  assert.deepEqual(cur.data.off.subjects, ['物理']);

  const rs = await s.postProfile({ op: 'restore', key: 'subject', name: '物理' });
  assert.equal(rs.status, 200);
  assert.notEqual(rs.etag, cur.etag);
  cur = await getWithEtag(cur.etag);
  assert.equal(cur.status, 200);
  assert.deepEqual(cur.data.off.subjects, []);

  // 4. 通过 DELETE /t1/api/doc?path=qa/r1 删除问答文件 -> p1 的 qa/thread 立即变空且 ETag 更新
  const delDoc = await fetch(s.base + '/t1/api/doc?path=qa/r1', { method: 'DELETE', headers: { Origin: s.base } });
  assert.equal(delDoc.status, 200);
  const afterDelDoc = await getWithEtag(cur.etag);
  assert.equal(afterDelDoc.status, 200);
  assert.notEqual(afterDelDoc.etag, cur.etag);
  const p1After = afterDelDoc.data.subjects.find((x) => x.name === '数学').points.find((p) => p.id === 'p1');
  assert.equal(p1After.qa, '');
  assert.equal(p1After.thread, '');
  cur = afterDelDoc;

  // 5. 外部进程直接删除磁盘上的问答文件（不经过服务端写钩子）-> 超过兜底重校验间隔后自动生效
  fs.unlinkSync(path.join(s.root, 't1', 'data', 'qa', 'q1.json'));
  await sleep(100);
  const afterExtUnlink = await getWithEtag(cur.etag);
  assert.equal(afterExtUnlink.status, 200);
  assert.notEqual(afterExtUnlink.etag, cur.etag);
  const p2After = afterExtUnlink.data.subjects.find((x) => x.name === '数学').points.find((p) => p.id === 'p2');
  assert.equal(p2After.qa, '');
  assert.equal(p2After.thread, '');
  cur = afterExtUnlink;

  // 6. 删除项目 t2 -> 下次 GET 立即移除 t2 且 ETag 更新
  const delProj = await fetch(s.base + '/api/project?slug=t2', { method: 'DELETE', headers: { Origin: s.base } });
  assert.equal(delProj.status, 200);
  const afterDelProj = await getWithEtag(cur.etag);
  assert.equal(afterDelProj.status, 200);
  assert.notEqual(afterDelProj.etag, cur.etag);
  assert.equal(afterDelProj.data.projects.t2, undefined);
  assert.equal(afterDelProj.data.subjects.find((x) => x.name === '物理'), undefined);
});
