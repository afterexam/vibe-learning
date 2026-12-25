import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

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

function makeSampleTopic(slug = 'demo-topic', extra = {}) {
  return {
    schema: 2,
    slug,
    title: '概率与 <Script> & "引述"',
    learner: '本科生，学过微积分',
    scope: '理解条件概率与贝叶斯定理',
    brief: '底稿内容 </script><script>alert(1)</script>',
    starters: ['什么是条件概率？'],
    prevDream: { old: true },
    dream: {
      at: '2026-01-02T00:00:00.000Z',
      mode: 'deep',
      qaCount: 3,
      qaIds: ['q1', 'q2', 'q3'],
      left: 0,
      digest: { subject: '概率统计', text: '掌握了古典概型' },
    },
    ...extra,
  };
}

async function createIsolatedRenderModule(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-render-iso-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  for (const name of ['render.mjs', 'visual-validator.mjs', 'view-schema.mjs', 'vendor/vl-math.js', 'vendor/katex/katex.min.js']) {
    const dst = path.join(tmp, name);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(path.join(REPO, name), dst);
  }
  const tplPath = path.join(tmp, 'template.html');
  const specPath = path.join(tmp, 'answer-spec.md');
  fs.writeFileSync(
    tplPath,
    '<head><title>__TITLE__</title></head>\n<body>\n<script type="application/json" id="topic-data">__TOPIC_JSON__</script>\n<script type="application/json" id="spec-data">__SPEC_JSON__</script>\n<script type="application/json" id="svg-policy-data">__SVG_POLICY_JSON__</script>\n<!-- tpl-v1 -->\n</body>',
    'utf8',
  );
  fs.writeFileSync(specPath, '# Spec v1\n回答规范第一版', 'utf8');
  const mod = await import(`${pathToFileURL(path.join(tmp, 'render.mjs')).href}?t=${Date.now()}-${Math.random()}`);
  return { tmp, tplPath, specPath, mod };
}

test('renderTopicAsync matches renderTopic byte-for-byte including profile, lastPage, dream trimming, and course captions', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-render-parity-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const vlHome = path.join(tmp, 'home');
  const dir = path.join(vlHome, 'demo-topic');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'lesson.mp4'), 'fake-mp4', 'utf8');
  fs.writeFileSync(path.join(dir, 'lesson.zh.vtt'), 'WEBVTT\n\n00:00:00.000 --> 00:00:01.000\n你好\n', 'utf8');
  writeJson(path.join(dir, 'topic.json'), makeSampleTopic('demo-topic', {
    course: { name: '概率论', no: 1, total: 10, video: 'lesson.mp4' },
  }));
  writeJson(path.join(dir, 'last.json'), { t: 'qa-42' });
  writeJson(path.join(vlHome, 'learner-profile.json'), {
    at: '2026-01-03T00:00:00.000Z',
    general: '喜欢先看直观例子再看定义',
    subjects: { '概率': '对条件概率的样本空间收缩理解扎实' },
  });
  writeJson(path.join(vlHome, 'profile.json'), { learner: '默认画像学习者' });

  const prevHome = process.env.VIBE_LEARNING_HOME;
  process.env.VIBE_LEARNING_HOME = vlHome;
  t.after(() => {
    if (prevHome === undefined) delete process.env.VIBE_LEARNING_HOME;
    else process.env.VIBE_LEARNING_HOME = prevHome;
  });

  const { renderTopic, renderTopicAsync } = await import(`../render.mjs`);
  const { servedTopic, servedTopicAsync, profileForAsync } = await import(`${pathToFileURL(SERVE).href}?parity=${Date.now()}`);

  const profText = await profileForAsync('概率统计');
  assert.match(profText, /学习习惯：喜欢先看直观例子再看定义/);
  assert.match(profText, /在「概率」这一科：对条件概率的样本空间收缩理解扎实/);

  const readJsonSync = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
  const readJsonAsync = async (f) => { try { return JSON.parse(await fsp.readFile(f, 'utf8')); } catch { return null; } };

  const syncHtml = renderTopic(dir, (raw) => {
    const o = servedTopic(raw, dir);
    const at = readJsonSync(path.join(dir, 'last.json'));
    return o && at && typeof at.t === 'string' ? Object.assign({}, o, { lastPage: at.t }) : o;
  });

  const asyncHtml = await renderTopicAsync(dir, async (raw) => {
    if (!raw) return null;
    const [o, at] = await Promise.all([
      servedTopicAsync(raw, dir),
      readJsonAsync(path.join(dir, 'last.json')),
    ]);
    return o && at && typeof at.t === 'string' ? Object.assign({}, o, { lastPage: at.t }) : o;
  });

  assert.equal(typeof syncHtml, 'string');
  assert.equal(asyncHtml, syncHtml);
  assert.ok(asyncHtml.includes('"lastPage":"qa-42"'));
  assert.ok(asyncHtml.includes('"hasCaptions":true'));
  assert.ok(asyncHtml.includes('"captionsLang":"zh"'));
  assert.ok(!asyncHtml.includes('prevDream'));
  assert.ok(!asyncHtml.includes('qaIds'));

  // Also test fallback to profile.json when topic.learner is empty
  const noLearnerTopic = makeSampleTopic('demo-topic', { learner: '   ' });
  const syncNoLearner = servedTopic(noLearnerTopic, dir);
  const asyncNoLearner = await servedTopicAsync(noLearnerTopic, dir);
  assert.deepEqual(asyncNoLearner, syncNoLearner);
  assert.ok(asyncNoLearner.learner.startsWith('默认画像学习者'));
});

test('renderTopicAsync cache hit performs zero sync fs calls and skips re-reading template.html and answer-spec.md', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-render-nosync-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const vlHome = path.join(tmp, 'home');
  const dir = path.join(vlHome, 'cache-hit');
  fs.mkdirSync(dir, { recursive: true });
  writeJson(path.join(dir, 'topic.json'), makeSampleTopic('cache-hit'));
  writeJson(path.join(dir, 'last.json'), { t: 'qa-7' });
  writeJson(path.join(vlHome, 'learner-profile.json'), {
    at: '2026-01-03T00:00:00.000Z',
    general: '偏爱对比图',
    subjects: {},
  });

  const prevHome = process.env.VIBE_LEARNING_HOME;
  process.env.VIBE_LEARNING_HOME = vlHome;
  t.after(() => {
    if (prevHome === undefined) delete process.env.VIBE_LEARNING_HOME;
    else process.env.VIBE_LEARNING_HOME = prevHome;
  });

  const { renderTopic, renderTopicAsync } = await import('../render.mjs');
  const { servedTopicAsync } = await import(`${pathToFileURL(SERVE).href}?nosync=${Date.now()}`);
  const readJsonAsync = async (f) => { try { return JSON.parse(await fsp.readFile(f, 'utf8')); } catch { return null; } };

  // Warm up static shell cache
  const first = await renderTopicAsync(dir, async (raw) => {
    const [o, at] = await Promise.all([
      servedTopicAsync(raw, dir),
      readJsonAsync(path.join(dir, 'last.json')),
    ]);
    return o && at && typeof at.t === 'string' ? Object.assign({}, o, { lastPage: at.t }) : o;
  });
  assert.equal(typeof first, 'string');

  const syncCalls = [];
  const asyncReads = [];
  const origReadFileSync = fs.readFileSync;
  const origStatSync = fs.statSync;
  const origRealpathSync = fs.realpathSync;
  const origReadFileAsync = fsp.readFile;

  fs.readFileSync = (...args) => { syncCalls.push(['readFileSync', String(args[0])]); return origReadFileSync.apply(fs, args); };
  fs.statSync = (...args) => { syncCalls.push(['statSync', String(args[0])]); return origStatSync.apply(fs, args); };
  fs.realpathSync = (...args) => { syncCalls.push(['realpathSync', String(args[0])]); return origRealpathSync.apply(fs, args); };
  fsp.readFile = (...args) => { asyncReads.push(String(args[0])); return origReadFileAsync.apply(fsp, args); };

  try {
    const second = await renderTopicAsync(dir, async (raw) => {
      const [o, at] = await Promise.all([
        servedTopicAsync(raw, dir),
        readJsonAsync(path.join(dir, 'last.json')),
      ]);
      return o && at && typeof at.t === 'string' ? Object.assign({}, o, { lastPage: at.t }) : o;
    });
    assert.equal(second, first);
    assert.deepEqual(syncCalls, [], `Expected zero sync fs calls on cache hit, got: ${JSON.stringify(syncCalls)}`);
    assert.equal(asyncReads.some((p) => p.endsWith('template.html')), false, 'template.html should not be re-read on cache hit');
    assert.equal(asyncReads.some((p) => p.endsWith('answer-spec.md')), false, 'answer-spec.md should not be re-read on cache hit');

    // Sync renderTopic should also hit the static shell cache without re-reading template.html / answer-spec.md
    syncCalls.length = 0;
    const syncOut = renderTopic(dir);
    assert.equal(typeof syncOut, 'string');
    const syncTemplateReads = syncCalls.filter(([fn, p]) => fn === 'readFileSync' && (p.endsWith('template.html') || p.endsWith('answer-spec.md')));
    assert.deepEqual(syncTemplateReads, [], 'sync renderTopic should reuse cached static shell');
  } finally {
    fs.readFileSync = origReadFileSync;
    fs.statSync = origStatSync;
    fs.realpathSync = origRealpathSync;
    fsp.readFile = origReadFileAsync;
  }
});

test('static shell cache invalidates immediately when template.html or answer-spec.md changes (mtimeMs or size)', async (t) => {
  const { tmp, tplPath, specPath, mod } = await createIsolatedRenderModule(t);
  const dir = path.join(tmp, 'sample');
  fs.mkdirSync(dir, { recursive: true });
  writeJson(path.join(dir, 'topic.json'), makeSampleTopic('sample'));

  const v1Async = await mod.renderTopicAsync(dir);
  const v1Sync = mod.renderTopic(dir);
  assert.equal(v1Async, v1Sync);
  assert.ok(v1Async.includes('<!-- tpl-v1 -->'));
  assert.ok(v1Async.includes('回答规范第一版'));

  // 1. Update template.html with new content & newer mtime
  const tplStat1 = fs.statSync(tplPath);
  const nextTpl = fs.readFileSync(tplPath, 'utf8').replace('<!-- tpl-v1 -->', '<!-- tpl-v2-updated -->');
  fs.writeFileSync(tplPath, nextTpl, 'utf8');
  const t2 = new Date(tplStat1.mtimeMs + 2000);
  fs.utimesSync(tplPath, t2, t2);

  const v2Async = await mod.renderTopicAsync(dir);
  assert.ok(v2Async.includes('<!-- tpl-v2-updated -->'));
  assert.ok(!v2Async.includes('<!-- tpl-v1 -->'));
  assert.equal(mod.renderTopic(dir), v2Async);

  // 2. Update answer-spec.md with new content & newer mtime
  const specStat1 = fs.statSync(specPath);
  fs.writeFileSync(specPath, '# Spec v2\n回答规范第二版', 'utf8');
  const t3 = new Date(specStat1.mtimeMs + 2000);
  fs.utimesSync(specPath, t3, t3);

  const v3Sync = mod.renderTopic(dir);
  assert.ok(v3Sync.includes('回答规范第二版'));
  assert.ok(!v3Sync.includes('回答规范第一版'));
  assert.equal(await mod.renderTopicAsync(dir), v3Sync);

  // 3. Same mtimeMs but different size still invalidates cache
  const specStat2 = fs.statSync(specPath);
  fs.writeFileSync(specPath, '# Spec v3\n回答规范第三版（更长一点）', 'utf8');
  fs.utimesSync(specPath, specStat2.atime, specStat2.mtime);

  const v4Async = await mod.renderTopicAsync(dir);
  assert.ok(v4Async.includes('回答规范第三版（更长一点）'));
});

test('renderTopicAsync coalesces concurrent cold-cache reads and handles missing/corrupt topic.json gracefully', async (t) => {
  const { tmp, tplPath, specPath, mod } = await createIsolatedRenderModule(t);
  const dir = path.join(tmp, 'concurrent');
  fs.mkdirSync(dir, { recursive: true });
  writeJson(path.join(dir, 'topic.json'), makeSampleTopic('concurrent'));

  let tplReads = 0;
  let specReads = 0;
  const origReadFile = fsp.readFile;
  fsp.readFile = async (...args) => {
    const p = String(args[0]);
    if (p === tplPath) { tplReads++; await sleep(20); }
    if (p === specPath) { specReads++; await sleep(20); }
    return origReadFile.apply(fsp, args);
  };

  try {
    const results = await Promise.all(
      Array.from({ length: 10 }, () => mod.renderTopicAsync(dir)),
    );
    for (const html of results) assert.equal(html, results[0]);
    assert.equal(tplReads, 1, `Expected 1 coalesced template.html read, got ${tplReads}`);
    assert.equal(specReads, 1, `Expected 1 coalesced answer-spec.md read, got ${specReads}`);
  } finally {
    fsp.readFile = origReadFile;
  }

  // Missing topic.json -> null
  const missingDir = path.join(tmp, 'missing');
  fs.mkdirSync(missingDir, { recursive: true });
  assert.equal(mod.renderTopic(missingDir), null);
  assert.equal(await mod.renderTopicAsync(missingDir), null);

  // Corrupt topic.json -> null
  const corruptDir = path.join(tmp, 'corrupt');
  fs.mkdirSync(corruptDir, { recursive: true });
  fs.writeFileSync(path.join(corruptDir, 'topic.json'), '{not-valid-json', 'utf8');
  assert.equal(mod.renderTopic(corruptDir), null);
  assert.equal(await mod.renderTopicAsync(corruptDir), null);

  // serve returning null (sync & async) -> null
  assert.equal(await mod.renderTopicAsync(dir, () => null), null);
  assert.equal(await mod.renderTopicAsync(dir, async () => null), null);
});

test('GET /<slug>/ serves async-rendered HTML with CSP nonce, lastPage, profile, and silent degradation when optional files are absent', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-render-http-'));
  const vlHome = path.join(tmp, 'home');
  const slugA = 'topic-full';
  const slugB = 'topic-minimal';
  const dirA = path.join(vlHome, slugA);
  const dirB = path.join(vlHome, slugB);
  fs.mkdirSync(dirA, { recursive: true });
  fs.mkdirSync(dirB, { recursive: true });

  writeJson(path.join(dirA, 'topic.json'), makeSampleTopic(slugA));
  writeJson(path.join(dirA, 'last.json'), { t: 'qa-99' });
  writeJson(path.join(vlHome, 'learner-profile.json'), {
    at: '2026-01-03T00:00:00.000Z',
    general: '习惯边画图边推公式',
    subjects: { '概率统计': '已掌握全概率公式' },
  });

  writeJson(path.join(dirB, 'topic.json'), {
    schema: 2,
    slug: slugB,
    title: 'Minimal Topic',
    learner: 'tester',
    scope: 'minimal',
    brief: 'brief',
    starters: ['q1'],
  });

  const port = await getFreePort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [SERVE, 'run'], {
    cwd: REPO,
    env: {
      ...process.env,
      VIBE_LEARNING_HOME: vlHome,
      VIBE_LEARNING_PORT: String(port),
      VIBE_LEARNING_DREAM: 'off',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  t.after(async () => {
    child.kill('SIGTERM');
    await new Promise((resolve) => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 2000);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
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

  // Full topic: two sequential requests (cold + warm) plus concurrent burst
  const res1 = await fetch(`${base}/${slugA}/`);
  assert.equal(res1.status, 200);
  assert.equal(res1.headers.get('cache-control'), 'no-store');
  assert.equal(res1.headers.get('x-content-type-options'), 'nosniff');
  const csp1 = res1.headers.get('content-security-policy') || '';
  const nonceMatch1 = csp1.match(/'nonce-([^']+)'/);
  assert.ok(nonceMatch1, `Expected CSP nonce in header: ${csp1}`);
  const html1 = await res1.text();
  assert.ok(html1.includes(`<script nonce="${nonceMatch1[1]}">`));
  assert.ok(html1.includes('"lastPage":"qa-99"'));
  assert.ok(html1.includes('习惯边画图边推公式'));
  assert.ok(html1.includes('已掌握全概率公式'));
  assert.ok(!html1.includes('prevDream'));
  assert.ok(!html1.includes('qaIds'));

  // Concurrent requests get distinct nonces and valid HTML
  const burst = await Promise.all(
    Array.from({ length: 5 }, () => fetch(`${base}/${slugA}/`).then(async (r) => ({
      status: r.status,
      csp: r.headers.get('content-security-policy') || '',
      text: await r.text(),
    }))),
  );
  const nonces = new Set();
  for (const item of burst) {
    assert.equal(item.status, 200);
    const m = item.csp.match(/'nonce-([^']+)'/);
    assert.ok(m);
    nonces.add(m[1]);
    assert.ok(item.text.includes(`<script nonce="${m[1]}">`));
  }
  assert.equal(nonces.size, 5, 'Each HTTP response should have a unique CSP nonce');

  // Minimal topic without last.json still renders cleanly
  const resMin = await fetch(`${base}/${slugB}/`);
  assert.equal(resMin.status, 200);
  const htmlMin = await resMin.text();
  assert.ok(htmlMin.includes('<title>Minimal Topic</title>'));
  assert.ok(!htmlMin.includes('"lastPage"'));
});
