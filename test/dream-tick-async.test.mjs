import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const SERVE_URL = pathToFileURL(path.join(REPO, 'serve.mjs')).href;

function writeJson(file, obj, mtimeMs = null) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  if (mtimeMs != null) {
    const t = new Date(mtimeMs);
    fs.utimesSync(file, t, t);
  }
}

function makeQa(id, q = '问题', at = '2026-01-01T00:00:00.000Z') {
  return {
    id,
    q,
    at,
    blocks: [
      { t: 'text', md: '简短回答' },
      { t: 'view', kind: 'draw', title: '图', alt: '示意图', svg: '<svg viewBox="0 0 100 60"><rect width="100" height="60"/></svg>' },
    ],
  };
}

// Instrument sync fs APIs and async fsp APIs for a specific root directory
function instrumentFs(root) {
  const syncCalls = [];
  const asyncReads = [];
  const asyncReaddirs = [];
  const asyncStats = [];

  const inRoot = (p) => {
    const s = String(p || '');
    return s === root || s.startsWith(root + path.sep);
  };

  const orig = {
    readdirSync: fs.readdirSync,
    readFileSync: fs.readFileSync,
    statSync: fs.statSync,
    existsSync: fs.existsSync,
    fspReadFile: fsp.readFile,
    fspReaddir: fsp.readdir,
    fspStat: fsp.stat,
  };

  fs.readdirSync = function (p, ...args) {
    if (inRoot(p)) syncCalls.push('readdirSync:' + path.relative(root, String(p)));
    return orig.readdirSync.call(this, p, ...args);
  };
  fs.readFileSync = function (p, ...args) {
    if (inRoot(p)) syncCalls.push('readFileSync:' + path.relative(root, String(p)));
    return orig.readFileSync.call(this, p, ...args);
  };
  fs.statSync = function (p, ...args) {
    if (inRoot(p)) syncCalls.push('statSync:' + path.relative(root, String(p)));
    return orig.statSync.call(this, p, ...args);
  };
  fs.existsSync = function (p, ...args) {
    if (inRoot(p)) syncCalls.push('existsSync:' + path.relative(root, String(p)));
    return orig.existsSync.call(this, p, ...args);
  };
  fsp.readFile = function (p, ...args) {
    if (inRoot(p)) asyncReads.push(path.relative(root, String(p)));
    return orig.fspReadFile.call(this, p, ...args);
  };
  fsp.readdir = function (p, ...args) {
    if (inRoot(p)) asyncReaddirs.push(path.relative(root, String(p)));
    return orig.fspReaddir.call(this, p, ...args);
  };
  fsp.stat = function (p, ...args) {
    if (inRoot(p)) asyncStats.push(path.relative(root, String(p)));
    return orig.fspStat.call(this, p, ...args);
  };

  return {
    syncCalls,
    asyncReads,
    asyncReaddirs,
    asyncStats,
    reset() {
      syncCalls.length = 0;
      asyncReads.length = 0;
      asyncReaddirs.length = 0;
      asyncStats.length = 0;
    },
    restore() {
      fs.readdirSync = orig.readdirSync;
      fs.readFileSync = orig.readFileSync;
      fs.statSync = orig.statSync;
      fs.existsSync = orig.existsSync;
      fsp.readFile = orig.fspReadFile;
      fsp.readdir = orig.fspReaddir;
      fsp.stat = orig.fspStat;
    },
  };
}

let importSeq = 0;
async function loadServeWithEnv(root, extraEnv = {}) {
  const saved = {};
  const env = {
    VIBE_LEARNING_HOME: root,
    VIBE_LEARNING_AGENT: 'claude',
    VIBE_LEARNING_DREAM_MIN_QA: '3',
    VIBE_LEARNING_DREAM_IDLE_MIN: '30',
    VIBE_LEARNING_DREAM_GAP_H: '24',
    VIBE_LEARNING_DREAM_MIN_TOPICS: '2',
    VIBE_LEARNING_DREAM_GLOBAL_GAP_H: '24',
    ...extraEnv,
  };
  for (const [k, v] of Object.entries(env)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await import(`${SERVE_URL}?dream_test=${++importSeq}`);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test('topicDreamGate short-circuits on DREAM.gapMs cooldown without scanning data/qa/ or calling fs.*Sync', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-dream-cooldown-'));
  try {
    const dir = path.join(root, 'alpha');
    const oldTime = Date.now() - 2 * 3600000;
    writeJson(path.join(dir, 'topic.json'), {
      slug: 'alpha',
      title: 'Alpha',
      dream: { at: new Date(Date.now() - 10 * 60000).toISOString(), qaIds: [] },
    });
    for (let i = 1; i <= 5; i++) {
      writeJson(path.join(dir, 'data', 'qa', `q${i}.json`), makeQa(`q${i}`), oldTime);
    }

    const mod = await loadServeWithEnv(root);
    const probe = instrumentFs(root);
    try {
      const why = await mod.topicDreamGate(dir);
      assert.equal(why, '离上次梦不到 24 小时');
      assert.deepEqual(probe.syncCalls, [], 'must not call sync fs APIs');
      assert.equal(
        probe.asyncReaddirs.some((p) => p.includes('qa')),
        false,
        `cooldown short-circuit must not readdir data/qa/, got: ${JSON.stringify(probe.asyncReaddirs)}`
      );
      assert.equal(
        probe.asyncReads.some((p) => p.includes('qa')),
        false,
        `cooldown short-circuit must not read data/qa/, got: ${JSON.stringify(probe.asyncReads)}`
      );

      // Second tick with unchanged topic.json should not even re-read topic.json
      probe.reset();
      const why2 = await mod.topicDreamGate(dir);
      assert.equal(why2, '离上次梦不到 24 小时');
      assert.deepEqual(probe.syncCalls, []);
      assert.deepEqual(probe.asyncReads, [], 'unchanged topic.json should reuse cached metadata');
    } finally {
      probe.restore();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('topicDreamGate short-circuits on LIVE_BY_DIR and LIVE_ASKS without touching data/qa/', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-dream-live-'));
  try {
    const dir = path.join(root, 'live-topic');
    const oldTime = Date.now() - 2 * 3600000;
    writeJson(path.join(dir, 'topic.json'), { slug: 'live-topic', title: 'Live' });
    for (let i = 1; i <= 4; i++) {
      writeJson(path.join(dir, 'data', 'qa', `q${i}.json`), makeQa(`q${i}`), oldTime);
    }

    const mod = await loadServeWithEnv(root);
    const probe = instrumentFs(root);
    try {
      // 1. LIVE_BY_DIR active
      mod.LIVE_BY_DIR.set(dir, new Map([['t1', { id: 'q5' }]]));
      const why1 = await mod.topicDreamGate(dir);
      assert.equal(why1, '正在答题');
      assert.deepEqual(probe.syncCalls, []);
      assert.equal(probe.asyncReaddirs.some((p) => p.includes('qa')), false);
      assert.equal(probe.asyncReads.some((p) => p.includes('qa')), false);
      mod.LIVE_BY_DIR.delete(dir);

      // 2. LIVE_ASKS active
      probe.reset();
      mod.LIVE_ASKS.set(dir + '\0q5', {});
      const why2 = await mod.topicDreamGate(dir);
      assert.equal(why2, '正在答题');
      assert.deepEqual(probe.syncCalls, []);
      assert.equal(probe.asyncReaddirs.some((p) => p.includes('qa')), false);
      assert.equal(probe.asyncReads.some((p) => p.includes('qa')), false);
      mod.LIVE_ASKS.delete(dir + '\0q5');

      // 3. Once no longer live, gate passes
      probe.reset();
      const why3 = await mod.topicDreamGate(dir);
      assert.equal(why3, true);
      assert.deepEqual(probe.syncCalls, []);
    } finally {
      mod.LIVE_BY_DIR.delete(dir);
      mod.LIVE_ASKS.delete(dir + '\0q5');
      probe.restore();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('already-processed qaIds are never read, idleMs short-circuits via stat, and unchanged fingerprints skip all JSON reads', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-dream-qaids-'));
  try {
    const dir = path.join(root, 'history');
    const oldTime = Date.now() - 48 * 3600000;
    const seenIds = [];
    for (let i = 1; i <= 10; i++) {
      const id = `old-${i}`;
      seenIds.push(id);
      writeJson(path.join(dir, 'data', 'qa', `${id}.json`), makeQa(id), oldTime);
    }
    // Add 1 unseen QA that is old (> 30 min) -> below minQa=3
    writeJson(path.join(dir, 'data', 'qa', 'new-1.json'), makeQa('new-1'), oldTime + 1000);
    writeJson(path.join(dir, 'topic.json'), {
      slug: 'history',
      title: 'History',
      dream: { at: new Date(oldTime).toISOString(), qaIds: seenIds },
    });

    const mod = await loadServeWithEnv(root);
    const probe = instrumentFs(root);
    try {
      // Cold check: should read topic.json + ONLY new-1.json, NEVER old-1..old-10
      const why1 = await mod.topicDreamGate(dir);
      assert.equal(why1, '新问答只有 1 个');
      assert.deepEqual(probe.syncCalls, []);
      const qaReads1 = probe.asyncReads.filter((p) => p.includes(path.join('data', 'qa')));
      assert.deepEqual(qaReads1, [path.join('history', 'data', 'qa', 'new-1.json')]);

      // Warm unchanged check: should read ZERO files (not even topic.json or new-1.json)
      probe.reset();
      const why2 = await mod.topicDreamGate(dir);
      assert.equal(why2, '新问答只有 1 个');
      assert.deepEqual(probe.syncCalls, []);
      assert.deepEqual(probe.asyncReads, [], `warm unchanged check must read 0 files, got: ${JSON.stringify(probe.asyncReads)}`);

      // Add a fresh recent QA (< 30 min old) -> idleMs should short-circuit via stat without reading QA JSONs
      probe.reset();
      writeJson(path.join(dir, 'data', 'qa', 'recent-2.json'), makeQa('recent-2'), Date.now() - 60000);
      const why3 = await mod.topicDreamGate(dir);
      assert.equal(why3, '最近 30 分钟内还在用');
      assert.deepEqual(probe.syncCalls, []);
      const qaReads3 = probe.asyncReads.filter((p) => p.includes(path.join('data', 'qa')));
      assert.deepEqual(qaReads3, [], `idleMs short-circuit must not read QA JSON bodies, got: ${JSON.stringify(qaReads3)}`);
    } finally {
      probe.restore();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('external QA additions on disk are detected via stat fingerprint and trigger topicDreamGate', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-dream-ext-'));
  try {
    const dir = path.join(root, 'ext-topic');
    const oldTime = Date.now() - 48 * 3600000;
    writeJson(path.join(dir, 'topic.json'), {
      slug: 'ext-topic',
      title: 'External Topic',
      dream: { at: new Date(oldTime).toISOString(), qaIds: ['q1', 'q2'] },
    });
    writeJson(path.join(dir, 'data', 'qa', 'q1.json'), makeQa('q1'), oldTime);
    writeJson(path.join(dir, 'data', 'qa', 'q2.json'), makeQa('q2'), oldTime);

    const mod = await loadServeWithEnv(root);
    const probe = instrumentFs(root);
    try {
      // Initial scan: all QAs already seen -> returns '' with 0 QA reads
      const why1 = await mod.topicDreamGate(dir);
      assert.equal(why1, '');
      assert.deepEqual(probe.syncCalls, []);
      assert.equal(probe.asyncReads.some((p) => p.includes('qa')), false);

      // Simulate external CLI writing 3 new QA files directly to disk (bypassing server writeJson)
      probe.reset();
      writeJson(path.join(dir, 'data', 'qa', 'q3.json'), makeQa('q3'), oldTime + 1000);
      writeJson(path.join(dir, 'data', 'qa', 'q4.json'), makeQa('q4'), oldTime + 2000);
      writeJson(path.join(dir, 'data', 'qa', 'q5.json'), makeQa('q5'), oldTime + 3000);

      const why2 = await mod.topicDreamGate(dir);
      assert.equal(why2, true, 'external QA additions must be detected by stat fingerprint and pass gate');
      assert.deepEqual(probe.syncCalls, []);
      // Must NOT have read q1 or q2
      const qaReads = probe.asyncReads.filter((p) => p.includes(path.join('data', 'qa'))).sort();
      assert.deepEqual(qaReads, [
        path.join('ext-topic', 'data', 'qa', 'q3.json'),
        path.join('ext-topic', 'data', 'qa', 'q4.json'),
        path.join('ext-topic', 'data', 'qa', 'q5.json'),
      ]);
    } finally {
      probe.restore();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('globalDreamGate short-circuits during globalGapMs cooldown without scanning topics', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-dream-global-cool-'));
  try {
    writeJson(path.join(root, 'learner-profile.json'), {
      at: new Date(Date.now() - 60 * 60000).toISOString(), // 1 hour ago (< 24h)
      general: '喜欢看图',
      subjects: {},
    });
    for (const slug of ['t1', 't2', 't3']) {
      writeJson(path.join(root, slug, 'topic.json'), {
        slug,
        title: slug,
        dream: {
          at: new Date().toISOString(),
          mode: 'deep',
          digest: { subject: '数学', text: '小结' },
        },
      });
    }

    const mod = await loadServeWithEnv(root);
    const probe = instrumentFs(root);
    try {
      const g = await mod.globalDreamGate();
      assert.deepEqual(g, { ok: false, why: '' });
      assert.deepEqual(probe.syncCalls, []);
      assert.deepEqual(probe.asyncReaddirs, [], 'cooldown globalDreamGate must not scan workspace dirs');
      assert.deepEqual(probe.asyncReads, ['learner-profile.json'], 'cooldown globalDreamGate must only read learner-profile.json');
    } finally {
      probe.restore();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('dreamTick reuses topic summaries in globalDreamGate without second pass, uses zero fs.*Sync, and deduplicates skip logs', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-dream-tick-'));
  try {
    const oldTime = Date.now() - 48 * 3600000;
    // Create 3 topics:
    // - t1: in cooldown, has 1 digest newer than profile (not enough for minDigests=2)
    // - t2: all QAs already seen, no digest
    // - t3: course topic (skipped silently)
    writeJson(path.join(root, 't1', 'topic.json'), {
      slug: 't1',
      title: 'Topic 1',
      dream: {
        at: new Date(Date.now() - 10 * 60000).toISOString(),
        mode: 'deep',
        qaIds: ['a1', 'a2', 'a3'],
        digest: { subject: '物理', text: '掌握了牛顿定律（qa: a1）' },
      },
    });
    writeJson(path.join(root, 't1', 'data', 'qa', 'a1.json'), makeQa('a1'), oldTime);

    writeJson(path.join(root, 't2', 'topic.json'), {
      slug: 't2',
      title: 'Topic 2',
      dream: { at: new Date(oldTime).toISOString(), qaIds: ['b1', 'b2'] },
    });
    writeJson(path.join(root, 't2', 'data', 'qa', 'b1.json'), makeQa('b1'), oldTime);
    writeJson(path.join(root, 't2', 'data', 'qa', 'b2.json'), makeQa('b2'), oldTime);

    writeJson(path.join(root, 't3', 'topic.json'), {
      slug: 't3',
      title: 'Course Episode',
      course: { id: 'c1', name: 'Course 1', no: 1, total: 2 },
    });

    const mod = await loadServeWithEnv(root);
    const probe = instrumentFs(root);
    const logs = [];
    const origLog = console.log;
    console.log = (...args) => { logs.push(args.join(' ')); };
    try {
      // Tick 1 (cold): reads each topic.json at most ONCE (not twice for globalDreamGate)
      await mod.dreamTick();
      assert.deepEqual(probe.syncCalls, [], `dreamTick must not invoke sync fs APIs, got: ${JSON.stringify(probe.syncCalls)}`);
      const topicReads = probe.asyncReads.filter((p) => p.endsWith('topic.json'));
      assert.equal(topicReads.length, 3, `each topic.json must be read once (not twice for globalDreamGate), got: ${JSON.stringify(topicReads)}`);
      const qaReads = probe.asyncReads.filter((p) => p.includes(path.join('data', 'qa')));
      assert.deepEqual(qaReads, [], 'idle dreamTick must not read any historical QA JSON bodies');
      assert.equal(mod.DREAM_SKIP.get('t1'), '离上次梦不到 24 小时');
      assert.equal(mod.DREAM_SKIP.get(''), '新 digest 只有 1 个');
      const tick1Logs = logs.length;
      assert.ok(tick1Logs >= 2, 'should log initial skip reasons');

      // Tick 2 (warm, unchanged): ZERO topic.json reads, ZERO QA reads, ZERO duplicate skip logs
      probe.reset();
      await mod.dreamTick();
      assert.deepEqual(probe.syncCalls, []);
      assert.deepEqual(
        probe.asyncReads.filter((p) => p !== 'learner-profile.json'),
        [],
        `warm idle dreamTick must not re-read workspace files, got: ${JSON.stringify(probe.asyncReads)}`
      );
      assert.equal(logs.length, tick1Logs, 'DREAM_SKIP must deduplicate repeated skip logs');
    } finally {
      console.log = origLog;
      probe.restore();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('dreamSlugs and doneQAs are fully async and preserve filtering/sorting semantics', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-dream-helpers-'));
  try {
    const dir = path.join(root, 'valid-topic');
    writeJson(path.join(dir, 'topic.json'), { slug: 'valid-topic', title: 'Valid' });
    fs.mkdirSync(path.join(root, '_deleted', 'old'), { recursive: true });
    fs.mkdirSync(path.join(root, 'no-topic'), { recursive: true });

    const base = Date.now() - 4 * 3600000;
    writeJson(path.join(dir, 'data', 'qa', 'q2.json'), makeQa('q2', 'Q2', '2026-01-02T00:00:00Z'), base + 2000);
    writeJson(path.join(dir, 'data', 'qa', 'q1.json'), makeQa('q1', 'Q1', '2026-01-01T00:00:00Z'), base + 1000);
    writeJson(path.join(dir, 'data', 'qa', 'lesson.json'), { id: 'lesson', q: 'Lesson', lesson: { part: 'pre' }, blocks: [{ t: 'text', md: 'note' }] }, base + 3000);
    writeJson(path.join(dir, 'data', 'qa', 'pend.json'), { id: 'pend', q: 'Pending', pending: true, blocks: [] }, base + 4000);
    writeJson(path.join(dir, 'data', 'qa', 'empty.json'), { id: 'empty', q: 'Empty', blocks: [] }, base + 5000);

    const mod = await loadServeWithEnv(root);
    const probe = instrumentFs(root);
    try {
      const slugs = await mod.dreamSlugs();
      assert.deepEqual(slugs, ['valid-topic']);
      const res = await mod.doneQAs(dir);
      assert.deepEqual(res.done.map((x) => x.id), ['q1', 'q2']);
      assert.equal(res.pending, true);
      assert.ok(res.lastMs >= base + 5000 - 1000);
      assert.deepEqual(probe.syncCalls, []);
    } finally {
      probe.restore();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('dreamTick detects externally added QAs, runs topicDream, and feeds refreshed digest into globalDream', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-dream-e2e-'));
  const binDir = path.join(tmp, 'bin');
  const root = path.join(tmp, 'home');
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(root, { recursive: true });

  const stub = `#!/usr/bin/env node
const chunks = [];
process.stdin.on('data', (c) => chunks.push(c));
process.stdin.on('end', () => {
  const input = Buffer.concat(chunks).toString('utf8');
  const isGlobal = input.includes('学习画像') && input.includes('新的项目小结');
  const result = isGlobal
    ? JSON.stringify({ general: '偏好图示和举例（项目 t1）', subjects: { '计算机': '掌握基础（项目 t1）' } })
    : JSON.stringify({
        brief: '已掌握核心概念。',
        starters: ['下一步学什么？'],
        scope: '深入理解主题',
        digest: { subject: '计算机', text: '掌握核心概念（qa: q3）。' },
      });
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result }) + '\\n');
});
`;
  fs.writeFileSync(path.join(binDir, 'claude'), stub, { mode: 0o755 });

  const oldTime = Date.now() - 48 * 3600000;
  // Topic 1: already has a digest newer than (non-existent) learner-profile.json, in cooldown
  writeJson(path.join(root, 't1', 'topic.json'), {
    slug: 't1',
    title: 'Topic 1',
    dream: {
      at: new Date(Date.now() - 10 * 60000).toISOString(),
      mode: 'deep',
      qaIds: ['a1'],
      digest: { subject: '计算机', text: '已有小结（qa: a1）。' },
    },
  });
  // Topic 2: initially all QAs seen; then external tool adds 3 new QAs
  const t2Dir = path.join(root, 't2');
  writeJson(path.join(t2Dir, 'topic.json'), {
    slug: 't2',
    title: 'Topic 2',
    dream: { at: new Date(oldTime).toISOString(), mode: 'deep', qaIds: ['q1'] },
  });
  writeJson(path.join(t2Dir, 'data', 'qa', 'q1.json'), makeQa('q1'), oldTime);

  const origPath = process.env.PATH;
  process.env.PATH = `${binDir}${path.delimiter}${origPath}`;
  try {
    const mod = await loadServeWithEnv(root);
    // Tick 1: t2 has no new QAs, only 1 digest -> no dreams run
    await mod.dreamTick();
    assert.equal(fs.existsSync(path.join(root, 'learner-profile.json')), false);

    // Externally add 3 old QAs to t2
    writeJson(path.join(t2Dir, 'data', 'qa', 'q2.json'), makeQa('q2'), oldTime + 1000);
    writeJson(path.join(t2Dir, 'data', 'qa', 'q3.json'), makeQa('q3'), oldTime + 2000);
    writeJson(path.join(t2Dir, 'data', 'qa', 'q4.json'), makeQa('q4'), oldTime + 3000);

    // Tick 2: detects t2 external QAs -> runs topicDream(t2) -> refreshes summary -> 2 digests -> runs globalDream
    await mod.dreamTick();
    const updatedT2 = JSON.parse(fs.readFileSync(path.join(t2Dir, 'topic.json'), 'utf8'));
    assert.equal(updatedT2.dream?.digest?.subject, '计算机');
    assert.ok(updatedT2.dream?.qaIds?.includes('q4'), 'topicDream should record new qaIds');

    const profile = JSON.parse(fs.readFileSync(path.join(root, 'learner-profile.json'), 'utf8'));
    assert.match(profile.general, /偏好图示/);
    assert.ok(profile.from.includes('t1') && profile.from.includes('t2'));
  } finally {
    process.env.PATH = origPath;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('topicDream preserves title changes made after model answers and serializes concurrent write-back via enqueuePathWrite with zero fs.*Sync', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-dream-writeback-'));
  const binDir = path.join(tmp, 'bin');
  const root = path.join(tmp, 'home');
  const dir = path.join(root, 'rename-race');
  const topicFile = path.join(dir, 'topic.json');
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(root, { recursive: true });

  const oldTime = Date.now() - 48 * 3600000;
  writeJson(topicFile, {
    slug: 'rename-race',
    title: '原标题',
    mode: 'fast',
    dream: { at: new Date(oldTime).toISOString(), mode: 'fast', qaIds: [] },
  });
  for (let i = 1; i <= 3; i++) {
    writeJson(path.join(dir, 'data', 'qa', `q${i}.json`), makeQa(`q${i}`), oldTime + i * 1000);
  }

  // Stub claude: update topic.json atomically before emitting the answer,
  // simulating a concurrent title/mode edit while topicDream is waiting for the model.
  const stub = `#!/usr/bin/env node
const fs = require('node:fs');
const topicFile = ${JSON.stringify(topicFile)};
const chunks = [];
process.stdin.on('data', (c) => chunks.push(c));
process.stdin.on('end', () => {
  const cur = JSON.parse(fs.readFileSync(topicFile, 'utf8'));
  cur.title = '模型答完后改的新标题';
  cur.mode = 'deep';
  const tmpFile = topicFile + '.tmp.' + process.pid;
  fs.writeFileSync(tmpFile, JSON.stringify(cur, null, 2) + '\\n', 'utf8');
  fs.renameSync(tmpFile, topicFile);

  const result = JSON.stringify({
    brief: '整理后的底稿。',
    starters: ['继续深入？'],
    scope: '新范围',
    digest: { subject: '计算机', text: '已掌握核心概念（qa: q3）。' },
  });
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result }) + '\\n');
});
`;
  fs.writeFileSync(path.join(binDir, 'claude'), stub, { mode: 0o755 });

  const origPath = process.env.PATH;
  process.env.PATH = `${binDir}${path.delimiter}${origPath}`;
  const mod = await loadServeWithEnv(root);
  const probe = instrumentFs(root);
  let concurrentEditPromise = null;
  const origFspReadFile = fsp.readFile;
  let topicAsyncReads = 0;
  // When topicDream starts its queued async re-read for write-back, reset probe and enqueue a concurrent
  // updateJsonAsync on topic.json; PATH_WRITE_QUEUES must serialize them so neither update is lost
  // and write-back itself performs zero sync fs calls.
  fsp.readFile = async function (p, ...args) {
    if (String(p) === topicFile) {
      topicAsyncReads++;
      if (topicAsyncReads === 2 && !concurrentEditPromise) {
        probe.reset();
        concurrentEditPromise = mod.updateJsonAsync(topicFile, (cur) => {
          cur.background = '并发补充的学习基础';
          return { write: true, data: cur, value: cur };
        });
      }
    }
    return origFspReadFile.call(this, p, ...args);
  };
  try {
    await mod.topicDream(dir);
    if (concurrentEditPromise) await concurrentEditPromise;
    await new Promise((r) => setImmediate(r));

    assert.deepEqual(probe.syncCalls, [], `topicDream write-back must not call sync fs APIs, got: ${JSON.stringify(probe.syncCalls)}`);
    assert.ok(topicAsyncReads >= 2, 'topicDream write-back must re-read topic.json asynchronously inside enqueuePathWrite');
    assert.equal(mod.PATH_WRITE_QUEUES.size, 0, 'PATH_WRITE_QUEUES must delete drained keys');
    const finalTopic = JSON.parse(fs.readFileSync(topicFile, 'utf8'));
    assert.equal(finalTopic.title, '模型答完后改的新标题', 'title updated after model answered must be preserved');
    assert.equal(finalTopic.mode, 'deep', 'mode updated after model answered must be preserved');
    assert.equal(finalTopic.background, '并发补充的学习基础', 'concurrent queued update during write-back must be preserved');
    assert.equal(finalTopic.brief, '整理后的底稿。');
    assert.equal(finalTopic.dream?.digest?.subject, '计算机');
    assert.ok(finalTopic.dream?.qaIds?.includes('q3'));
  } finally {
    fsp.readFile = origFspReadFile;
    probe.restore();
    process.env.PATH = origPath;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
