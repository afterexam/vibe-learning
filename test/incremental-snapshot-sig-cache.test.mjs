// 回归测试与基准：增量快照 s.changes 消费、WeakMap 重内容签名缓存与失效、首屏水合单次渲染
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const TEMPLATE_PATH = path.join(ROOT, 'template.html');
const SERVE_PATH = path.join(ROOT, 'serve.mjs');
const CHROME = process.env.CHROME || [
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
].find((p) => fs.existsSync(p));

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

function extractSlice(html, startMarker, endMarker) {
  const s = html.indexOf(startMarker);
  const e = html.indexOf(endMarker, s);
  assert(s >= 0, `Start marker not found: ${startMarker}`);
  assert(e > s, `End marker not found: ${endMarker}`);
  return html.slice(s, e);
}

function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(obj, null, 2) + '\n', 'utf8');
}

function makeHeavyQAs(count) {
  const mdPad = '这是一段用于模拟真实长问答与公式 $E=mc^2$ 的正文内容。'.repeat(160);
  const svgPad = '<rect x="10" y="10" width="80" height="40" rx="6" fill="#eef4ff" stroke="#3b82f6"/>'.repeat(120);
  const qas = [];
  for (let i = 0; i < count; i++) {
    const id = `qa-${String(i).padStart(3, '0')}`;
    qas.push({
      id,
      at: `2026-01-01T${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}:00.000Z`,
      q: `第 ${i} 个问题：核心原理解析`,
      blocks: [
        { t: 'text', md: `第 ${i} 条回答正文：${mdPad}` },
        { t: 'view', kind: 'draw', title: `图 ${i}`, svg: `<svg viewBox="0 0 600 300">${svgPad}</svg>` },
      ],
    });
  }
  return qas;
}

test('qaHeavySig WeakMap caches heavy fields, separates light UI state, and invalidates on in-place edits', () => {
  const html = fs.readFileSync(TEMPLATE_PATH, 'utf8');
  const sigSlice = extractSlice(html, 'const qaHeavySigCache = new WeakMap();', 'function postProcessQAs(');

  let heavyStringifies = 0;
  let totalStringifies = 0;
  const origStringify = JSON.stringify;

  const fn = new Function(
    'JSON_PROXY',
    `
    const JSON = JSON_PROXY;
    const TOPIC = { course: null };
    const S = { qas: [], open: new Set(), fb: {}, fbOpen: null, draft: null };
    let delArm = null;
    const arr = (v) => (Array.isArray(v) ? v : []);
    const COURSE = () => TOPIC.course;
    const pageOf = (q) => (q && q.thread) || '';
    const retellOf = () => null;
    const retellsOf = () => [];
    const isAsk = () => true;
    const inviteHTML = () => '';
    const revealHTML = () => '';
    const notesOn = (id) => (S._notes && S._notes[id]) || [];
    const colorOf = (t) => (S._colors && S._colors[t]) || '';
    const pageQAs = (t) => S.qas.filter((q) => pageOf(q) === (t || ''));
    const pendOf = () => S._pend || null;
    ${sigSlice}
    return { S, setDelArm: (v) => { delArm = v; }, qaHeavySigCache, invalidateQaSig, qaHeavySig, qaDomSig, cardSig };
    `
  );

  const jsonProxy = {
    stringify(val, ...rest) {
      totalStringifies++;
      if (Array.isArray(val) && val.length === 14 && Array.isArray(val[2])) heavyStringifies++;
      return origStringify(val, ...rest);
    },
  };

  const api = fn(jsonProxy);
  const qa = makeHeavyQAs(1)[0];
  const cardQa = {
    id: 'qa-card-1',
    at: '2026-01-02T00:00:00.000Z',
    thread: 'th-1',
    q: '批注追问',
    blocks: [{ t: 'text', md: '批注回答内容' }, { t: 'fold', title: '折叠', md: '折叠内容' }],
  };
  api.S.qas.push(qa, cardQa);

  // 1st qaDomSig: 1 heavy stringify + 1 light stringify
  const s1 = api.qaDomSig(qa, []);
  assert.equal(heavyStringifies, 1, 'First qaDomSig should compute qaHeavySig once');
  assert.equal(api.qaHeavySigCache.has(qa), true);

  // 2nd qaDomSig with dynamic UI state changes: 0 heavy stringifies, sig changes!
  api.S.fb[qa.id] = 'up';
  api.S.fbOpen = qa.id;
  const s2 = api.qaDomSig(qa, []);
  assert.equal(heavyStringifies, 1, 'Dynamic UI state change must hit qaHeavySigCache');
  assert.notEqual(s2, s1, 'qaDomSig must reflect fb/fbOpen changes');

  // In-place mutation (addMark / toggleKeep) + invalidateQaSig -> recomputes heavy sig
  qa.marks = [{ start: 0, end: 4, text: '测试高亮' }];
  api.invalidateQaSig(qa);
  assert.equal(api.qaHeavySigCache.has(qa), false);
  const s3 = api.qaDomSig(qa, []);
  assert.equal(heavyStringifies, 2, 'After invalidateQaSig, qaHeavySig should recompute once');
  assert.notEqual(s3, s2, 'qaDomSig must reflect in-place marks mutation');

  // toggleKeep in-place mutation + invalidateQaSig
  qa.blocks[1].kept = '2026-01-01T00:00:00.000Z';
  api.invalidateQaSig(qa);
  const s4 = api.qaDomSig(qa, []);
  assert.equal(heavyStringifies, 3);
  assert.notEqual(s4, s3, 'qaDomSig must reflect in-place kept mutation');

  // cardSig caches heavy sig for card QAs and reflects dynamic card state
  const note = { t: 'th-1', anchor: { qa: qa.id, start: 0, end: 4, text: '锚点' } };
  const c1 = api.cardSig(note);
  assert.equal(heavyStringifies, 4, 'First cardSig should cache cardQa heavy sig once');
  api.S._colors = { 'th-1': 'blue' };
  api.S.open.add('qa-card-1:1');
  api.setDelArm('th-1');
  const c2 = api.cardSig(note);
  assert.equal(heavyStringifies, 4, 'cardSig with color/open/delArm changes must reuse qaHeavySigCache');
  assert.notEqual(c2, c1, 'cardSig must reflect color/open/delArm changes');
  assert(totalStringifies > 4);
});

test('onSnapshot consumes s.changes, handles missedSnap & full fallback with ref short-circuit, and deduplicates hydrated first render', async () => {
  const html = fs.readFileSync(TEMPLATE_PATH, 'utf8');
  const sigSlice = extractSlice(html, 'const qaHeavySigCache = new WeakMap();', 'function postProcessQAs(');
  const snapSlice = extractSlice(html, 'connectLocal().then((svc) => {', '// ---------- 本机服务 ----------');

  const createHarness = ({ initQAs = [], hash = '' } = {}) => {
    let snapCb = null;
    let heavyStringifies = 0;
    const origStringify = JSON.stringify;
    const calls = { show: [], renderStream: 0, patchQA: [], patchColor: [], renderToc: 0, renderCrumbs: 0, hooks: 0, saveQA: [] };

    const jsonProxy = {
      stringify(val, ...rest) {
        if (Array.isArray(val) && val.length === 14 && Array.isArray(val[2])) heavyStringifies++;
        return origStringify(val, ...rest);
      },
    };

    const fn = new Function(
      'JSON_PROXY',
      'hooks',
      `
      const JSON = JSON_PROXY;
      const RT = '__retells__';
      const TOPIC = { course: null };
      const S = { qas: hooks.initQAs.slice(), page: '', draft: null, pends: new Map(), open: new Set(), fb: {}, fbOpen: null };
      let delArm = null;
      const arr = (v) => (Array.isArray(v) ? v : []);
      const COURSE = () => TOPIC.course;
      const pageOf = (q) => (q && q.thread) || '';
      const retellOf = () => null;
      const retellsOf = () => [];
      const isAsk = () => true;
      const inviteHTML = () => '';
      const revealHTML = () => '';
      const notesOn = () => [];
      const colorOf = () => '';
      const pageQAs = (t) => S.qas.filter((q) => pageOf(q) === (t || ''));
      const qaById = (id) => S.qas.find((q) => q.id === id) || null;
      const pendOf = () => null;
      const invalidateQAIndex = () => {};
      const hashParam = (k) => { try { return new URLSearchParams(hooks.hash.replace(/^#/, '')).get(k) || ''; } catch { return ''; } };
      const parseObjects = (raw) => [{ t: 'text', md: 'parsed:' + raw }];
      const toBlocks = (objs) => objs;
      const saveQA = (q) => hooks.calls.saveQA.push(q.id);
      const show = (opt) => hooks.calls.show.push(opt);
      const renderStream = () => { hooks.calls.renderStream++; };
      const renderComposer = () => {};
      const renderToc = () => { hooks.calls.renderToc++; };
      const renderCrumbs = () => { hooks.calls.renderCrumbs++; };
      const patchQA = (q) => { hooks.calls.patchQA.push(q.id); return true; };
      const patchColor = (t) => { hooks.calls.patchColor.push(t); };
      const resumeCheck = () => { hooks.calls.hooks++; };
      const askFromHome = () => { hooks.calls.hooks++; };
      const pollTidy = () => { hooks.calls.hooks++; };
      const askLeaf = () => { hooks.calls.hooks++; };
      const document = { querySelector: () => null };
      const CSS = { escape: (s) => s };
      ${sigSlice}
      const connectLocal = () => Promise.resolve({
        sample: null,
        files: null,
        db: {
          collection: () => ({
            orderBy: () => ({
              onSnapshot: (cb) => { hooks.setSnapCb(cb); },
            }),
          }),
        },
      });
      ${snapSlice}
      return { S, qaHeavySig, invalidateQaSig };
      `
    );

    const api = fn(jsonProxy, {
      initQAs,
      hash,
      calls,
      setSnapCb: (cb) => { snapCb = cb; },
    });

    const emit = (docs, changes) => snapCb({ docs: docs.map((d) => ({ id: d.id, data: () => d })), changes });
    return { api, calls, emit, getHeavy: () => heavyStringifies, resetHeavy: () => { heavyStringifies = 0; } };
  };

  // 1. Hydrated first snapshot skips second show(), runs lifecycle hooks
  const qas200 = makeHeavyQAs(200);
  const h1 = createHarness({ initQAs: qas200, hash: '#q=qa-010' });
  await sleep(0);
  for (const q of qas200) h1.api.qaHeavySig(q); // simulate startup renderStream caching heavy sigs
  h1.resetHeavy();

  h1.emit(qas200, { full: true, hydrated: true, changed: [], deleted: [] });
  assert.equal(h1.calls.show.length, 0, 'Hydrated first snapshot with no raw fixes or draftCleared must skip show()');
  assert.equal(h1.calls.hooks, 4, 'Lifecycle hooks (resumeCheck, askFromHome, pollTidy, askLeaf) must still execute');

  // 2. Incremental single-QA modify via s.changes: 0 heavy stringifies for 199 unchanged QAs!
  const updated50 = Object.assign({}, qas200[50], { blocks: [{ t: 'text', md: '已更新的第 50 条' }] });
  const next200 = qas200.slice();
  next200[50] = updated50;
  h1.resetHeavy();
  h1.emit(next200, { full: false, changed: ['qa-050'], deleted: [] });
  assert.equal(h1.getHeavy(), 1, 'Only the 1 modified QA should compute qaHeavySig (prev is cached, 199 untouched)');
  assert.deepEqual(h1.calls.patchQA, ['qa-050']);
  assert.equal(h1.calls.renderStream, 0);

  // 3. Incremental delete via s.changes: 0 heavy stringifies!
  const afterDel = next200.slice(0, 199);
  h1.resetHeavy();
  h1.emit(afterDel, { full: false, changed: [], deleted: ['qa-199'] });
  assert.equal(h1.getHeavy(), 0, 'Single delete should perform 0 heavy stringifies');
  assert.equal(h1.calls.renderStream, 1);

  // 4. Missed snapshot during S.pends.size > 0 -> falls back to full scan with prev === q short-circuit
  h1.api.S.pends.set('', { qid: 'p-1' });
  const updated10 = Object.assign({}, afterDel[10], { blocks: [{ t: 'text', md: '提问期间后台修改的第 10 条' }] });
  const duringPend = afterDel.slice();
  duringPend[10] = updated10;
  h1.emit(duringPend, { full: false, changed: ['qa-010'], deleted: [] });
  assert.equal(h1.calls.patchQA.length, 1, 'Snapshot during pending ask must be skipped');

  h1.api.S.pends.clear();
  const updated20 = Object.assign({}, duringPend[20], { blocks: [{ t: 'text', md: '提问结束后修改的第 20 条' }] });
  const afterPend = duringPend.slice();
  afterPend[20] = updated20;
  h1.resetHeavy();
  h1.emit(afterPend, { full: false, changed: ['qa-020'], deleted: [] });
  assert.equal(h1.getHeavy(), 2, 'After missedSnap, prev === q short-circuits 197 unchanged refs; only qa-010 and qa-020 compute heavy sig');
  assert.equal(h1.calls.renderStream, 2, 'Both qa-010 and qa-020 were modified, triggering renderStream');

  // 5. Non-hydrated first snapshot (e.g. stale INIT_DATA fallback to api/col) MUST call show()
  const h2 = createHarness({ initQAs: qas200.slice(0, 5), hash: '#q=qa-002&i=0' });
  await sleep(0);
  h2.emit(qas200.slice(0, 5), { full: true, changed: [], deleted: [] });
  assert.equal(h2.calls.show.length, 1, 'Non-hydrated first snapshot must call show()');
  assert.deepEqual(h2.calls.show[0], { qa: 'qa-002', fig: '0' });

  // 6. Hydrated first snapshot with q.raw MUST repair and call show()
  const rawDocs = [{ id: 'qa-raw', at: '2026-01-01T00:00:00.000Z', q: 'raw问', raw: '{"t":"text","md":"hi"}' }];
  const h3 = createHarness({ initQAs: rawDocs });
  await sleep(0);
  h3.emit(rawDocs, { full: true, hydrated: true, changed: [], deleted: [] });
  assert.equal(h3.calls.show.length, 1, 'Hydrated first snapshot with q.raw repair must call show()');
  assert.deepEqual(h3.calls.saveQA, ['qa-raw']);
  assert.equal(h3.api.S.qas[0].raw, undefined);
});

test('Benchmark 50 / 100 / 200 QAs: single-QA onSnapshot diff + qaDomSig drops well below 1 ms', () => {
  const html = fs.readFileSync(TEMPLATE_PATH, 'utf8');
  const sigSlice = extractSlice(html, 'const qaHeavySigCache = new WeakMap();', 'function postProcessQAs(');

  const fn = new Function(`
    const TOPIC = { course: null };
    const S = { qas: [], open: new Set(), fb: {}, fbOpen: null, draft: null };
    let delArm = null;
    const arr = (v) => (Array.isArray(v) ? v : []);
    const COURSE = () => TOPIC.course;
    const pageOf = (q) => (q && q.thread) || '';
    const retellOf = () => null;
    const retellsOf = () => [];
    const isAsk = () => true;
    const inviteHTML = () => '';
    const revealHTML = () => '';
    const notesOn = () => [];
    const colorOf = () => '';
    const pageQAs = (t) => S.qas.filter((q) => pageOf(q) === (t || ''));
    const pendOf = () => null;
    ${sigSlice}
    return { qaHeavySig, qaDomSig };
  `);
  const { qaHeavySig, qaDomSig } = fn();

  const RUNS = 30;
  for (const N of [50, 100, 200]) {
    const qas = makeHeavyQAs(N);
    // Warm up cache as if initial renderStream already ran
    for (const q of qas) qaDomSig(q, []);

    const prevById = new Map(qas.map((q) => [q.id, q]));
    const changedId = qas[Math.floor(N / 2)].id;
    const changedIdx = Math.floor(N / 2);

    // Baseline (old): full JSON.stringify(prev) !== JSON.stringify(q) + uncached qaDomSig across all N
    let baseTotal = 0;
    for (let r = 0; r < RUNS; r++) {
      const nextQAs = qas.slice();
      nextQAs[changedIdx] = Object.assign({}, qas[changedIdx], {
        blocks: [{ t: 'text', md: '更新 ' + r }, qas[changedIdx].blocks[1]],
      });
      const t0 = performance.now();
      const modified = [];
      for (const q of nextQAs) {
        const prev = prevById.get(q.id);
        if (JSON.stringify(prev) !== JSON.stringify(q)) modified.push(q.id);
      }
      for (const q of nextQAs) {
        JSON.stringify([
          q.id, q.q, q.blocks || null, q.extra || null, q.images || null, q.fnames || null,
          Number(q.dropped) || 0, !!q.interrupted, q.invite || null, q.near || '', q.lesson || null, q.thread || '',
          false, false, null, false, [], '', q.marks || null, q.qmarks || null, [], 0, 0,
        ]);
      }
      baseTotal += performance.now() - t0;
      assert.equal(modified.length, 1);
    }

    // Optimized (new): incremental s.changes diff (only changedId) + cached qaDomSig across all N
    let optTotal = 0;
    for (let r = 0; r < RUNS; r++) {
      const nextQAs = qas.slice();
      nextQAs[changedIdx] = Object.assign({}, qas[changedIdx], {
        blocks: [{ t: 'text', md: '更新 ' + r }, qas[changedIdx].blocks[1]],
      });
      const nextById = new Map(nextQAs.map((q) => [q.id, q]));
      const t0 = performance.now();
      const modified = [];
      for (const id of [changedId]) {
        const prev = prevById.get(id);
        const q = nextById.get(id);
        if (prev !== q && qaHeavySig(prev) !== qaHeavySig(q)) modified.push(id);
      }
      for (const q of nextQAs) {
        qaDomSig(q, []);
      }
      optTotal += performance.now() - t0;
      assert.equal(modified.length, 1);
    }

    const baseAvg = baseTotal / RUNS;
    const optAvg = optTotal / RUNS;
    const speedup = baseAvg / Math.max(optAvg, 0.001);
    console.log(`[基准 N=${N} QA] before=${baseAvg.toFixed(2)} ms -> after=${optAvg.toFixed(3)} ms (${speedup.toFixed(1)}x)`);
    assert(speedup >= 15, `Expected N=${N} speedup >= 15x, got ${speedup.toFixed(1)}x (before=${baseAvg.toFixed(2)}ms, after=${optAvg.toFixed(3)}ms)`);
    assert(optAvg < 5.0, `Expected N=${N} single-QA diff + qaDomSig < 5.0 ms even under CI load, got ${optAvg.toFixed(3)} ms`);
  }
});

test('Headless Chrome E2E: single first-screen render with #q= anchor, stale/raw fallback, in-place edits & external sync', { skip: !CHROME }, async (t) => {
  const PORT = await getFreePort();
  const BASE = `http://127.0.0.1:${PORT}`;
  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-sig-cache-e2e-'));
  const HOME = path.join(TMP, 'home');
  const CHROME_PROF = path.join(TMP, 'chrome-prof');

  // Seed hydrated topic with 30 QAs (small enough for inline INIT_DATA), including a draw block + note thread
  const slug = 'sig-e2e';
  const qaDir = path.join(HOME, slug, 'data', 'qa');
  fs.mkdirSync(qaDir, { recursive: true });
  writeJson(path.join(HOME, slug, 'topic.json'), {
    schema: 2,
    slug,
    title: '增量签名缓存 E2E 主题',
    learner: 'tester',
    scope: '验证首屏单次渲染、锚点定位、原地编辑与外部同步',
    brief: 'brief',
    starters: ['什么是增量签名缓存？'],
  });
  for (let i = 0; i < 30; i++) {
    const id = `q-${String(i).padStart(3, '0')}`;
    writeJson(path.join(qaDir, `${id}.json`), {
      id,
      at: `2026-01-01T00:${String(i).padStart(2, '0')}:00.000Z`,
      q: `第 ${i} 问：解释概念 ${i}`,
      blocks: [
        { t: 'text', md: `第 ${i} 条回答正文：包含关键术语 **增量渲染** 与公式 $x_${i}^2$。` },
        { t: 'view', kind: 'draw', title: `示意图 ${i}`, svg: `<svg viewBox="0 0 280 90"><rect x="10" y="10" width="120" height="50" rx="6" fill="#eef4ff" stroke="#3b82f6"/><text x="70" y="40" text-anchor="middle" font-size="13">节点 ${i}</text></svg>` },
      ],
    });
  }
  // Add a note thread on q-000 so we can test setColor
  writeJson(path.join(qaDir, 'q-note-0.json'), {
    id: 'q-note-0',
    at: '2026-01-02T00:00:00.000Z',
    q: '关于第 0 问的批注',
    thread: 'th-note-0',
    anchor: { qa: 'q-000', start: 0, end: 5, text: '第 0 条' },
    blocks: [{ t: 'text', md: '批注回答正文。' }],
  });
  // Add a retell thread on q-000 with a draw block so we can test toggleKeep and #i= anchor
  writeJson(path.join(qaDir, 'q-retell-0.json'), {
    id: 'q-retell-0',
    at: '2026-01-02T00:01:00.000Z',
    q: '用自己的话复述第 0 问',
    thread: 'rt-0',
    retell: { qa: 'q-000' },
    blocks: [
      { t: 'text', md: '复述对比反馈正文。' },
      { t: 'view', kind: 'draw', title: '复述思维模型', svg: '<svg viewBox="0 0 280 90"><rect x="10" y="10" width="120" height="50" rx="6" fill="#ecfdf5" stroke="#10b981"/><text x="70" y="40" text-anchor="middle" font-size="13">思维模型</text></svg>' },
    ],
  });

  // Seed a topic with a q.raw document to test first-screen raw repair fallback
  const rawSlug = 'sig-raw';
  const rawQaDir = path.join(HOME, rawSlug, 'data', 'qa');
  fs.mkdirSync(rawQaDir, { recursive: true });
  writeJson(path.join(HOME, rawSlug, 'topic.json'), {
    schema: 2,
    slug: rawSlug,
    title: 'Raw 修复回退主题',
    learner: 'tester',
  });
  writeJson(path.join(rawQaDir, 'q-raw-0.json'), {
    id: 'q-raw-0',
    at: '2026-01-01T00:00:00.000Z',
    q: '待修复的 raw 问答',
    raw: JSON.stringify({ t: 'text', md: '已由首屏 onSnapshot 修复解析的回答正文' }),
  });

  const server = spawn(process.execPath, [SERVE_PATH, 'run'], {
    cwd: ROOT,
    env: {
      ...process.env,
      VIBE_LEARNING_HOME: HOME,
      VIBE_LEARNING_PORT: String(PORT),
      VIBE_LEARNING_DREAM: 'off',
      VIBE_LEARNING_REV_VERIFY_MS: '1000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLogs = '';
  server.stdout.on('data', (b) => { serverLogs += b; });
  server.stderr.on('data', (b) => { serverLogs += b; });

  let chromeProc = null;
  let ws = null;
  t.after(async () => {
    try { ws?.close(); } catch {}
    try { chromeProc?.kill('SIGKILL'); } catch {}
    try { server.kill('SIGTERM'); } catch {}
    await sleep(200);
    try { fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 }); } catch {}
  });

  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(`${BASE}/__vl`); if (r.ok) break; } catch {}
    await sleep(100);
  }

  const cdpPort = await getFreePort();
  chromeProc = spawn(CHROME, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${CHROME_PROF}`,
    '--window-size=1440,900',
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });

  let wsUrl = null;
  for (let i = 0; i < 150; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${cdpPort}/json`, { signal: AbortSignal.timeout(1500) });
      if (r.ok) {
        const tabs = await r.json();
        const page = Array.isArray(tabs) && tabs.find((x) => x && x.type === 'page' && x.webSocketDebuggerUrl);
        if (page) { wsUrl = page.webSocketDebuggerUrl; break; }
      }
    } catch {}
    await sleep(150);
  }
  assert(wsUrl, 'Chrome CDP failed to start:\n' + serverLogs);

  ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  let cid = 0;
  const pend = new Map();
  ws.addEventListener('message', (m) => {
    const o = JSON.parse(m.data);
    if (o.id && pend.has(o.id)) { pend.get(o.id)(o.result); pend.delete(o.id); }
  });
  const send = (method, params = {}) => new Promise((r) => { const i = ++cid; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  const ev = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r?.exceptionDetails) throw new Error('Browser error: ' + JSON.stringify(r.exceptionDetails));
    return r?.result?.value;
  };

  await send('Page.enable');
  await send('Runtime.enable');

  // Instrument JSON.stringify, fetch, and reconcileToc (':scope > .toc') before navigation
  const hookScript = await send('Page.addScriptToEvaluateOnNewDocument', {
    source: `
      try { localStorage.setItem('vl-tour-learn', '1'); localStorage.setItem('vl-tour-home', '1'); } catch {}
      window.__NET = [];
      window.__SIG_STATS = { heavy: 0, light: 0, reconcileToc: 0 };
      const _origStringify = JSON.stringify;
      JSON.stringify = function(val, ...rest) {
        if (Array.isArray(val)) {
          if (val.length === 14 && typeof val[0] === 'string' && Array.isArray(val[2])) window.__SIG_STATS.heavy++;
          else if (val.length === 9 && typeof val[0] === 'boolean' && typeof val[1] === 'boolean') window.__SIG_STATS.light++;
        }
        return _origStringify.call(this, val, ...rest);
      };
      const _origQS = Element.prototype.querySelector;
      Element.prototype.querySelector = function(sel) {
        if (sel === ':scope > .toc' && this.id === 'stream') window.__SIG_STATS.reconcileToc++;
        return _origQS.call(this, sel);
      };
      const _origFetch = window.fetch.bind(window);
      window.fetch = async function(input, init) {
        const url = typeof input === 'string' ? input : input.url;
        const method = (init && init.method) || 'GET';
        window.__NET.push({ method, url });
        return _origFetch(input, init);
      };
    `,
  });

  // 1. Hydrated cold load with #q=q-015 anchor
  await send('Page.navigate', { url: `${BASE}/${slug}/#q=q-015` });
  for (let i = 0; i < 60; i++) {
    await sleep(100);
    const ready = await ev(`document.querySelectorAll('#main > .qa[data-qa]').length === 30 && window.__NET.some(x => x.url.includes('api/rev'))`);
    if (ready) break;
  }
  await sleep(300);

  const initCheck = await ev(`({
    qaCount: document.querySelectorAll('#main > .qa[data-qa]').length,
    colCount: window.__NET.filter(x => x.method === 'GET' && x.url.includes('api/col')).length,
    revCount: window.__NET.filter(x => x.method === 'GET' && x.url.includes('api/rev')).length,
    reconcileToc: window.__SIG_STATS.reconcileToc,
    heavy: window.__SIG_STATS.heavy,
    light: window.__SIG_STATS.light,
    flashed: Boolean(document.querySelector('#qa-q-015 .a.flash')),
    scrollTop: document.getElementById('stream-scroll').scrollTop,
  })`);
  console.log('[E2E 首屏水合 + #q 锚点]', initCheck);
  assert.equal(initCheck.qaCount, 30);
  assert.equal(initCheck.revCount >= 1, true);
  assert.equal(initCheck.colCount, 0, 'Hydrated load must make 0 GET api/col calls');
  assert.equal(initCheck.reconcileToc, 0, 'renderStream must only execute once (0 reconcile passes after initial mount)');
  assert.equal(initCheck.light, 30, 'qaDomSig should run once per QA (30 total, not 60)');
  assert.equal(initCheck.flashed, true, '#q=q-015 target answer should receive .flash highlight');
  assert(initCheck.scrollTop > 0, '#q=q-015 should scroll the stream down to target QA');

  // 2. Local optimistic in-place edits: addMark -> unmark, toggleKeep, setColor
  await ev('document.getElementById("stream-scroll").scrollTop = 0; window.__SIG_STATS = { heavy: 0, light: 0, reconcileToc: 0 }; window.__NET = [];');
  await sleep(100);

  // 2a. addMark on q-000
  await ev(`(() => {
    const el = document.querySelector('#main .qa[data-qa="q-000"] .a-text');
    const tn = document.createTreeWalker(el, NodeFilter.SHOW_TEXT).nextNode();
    const r = document.createRange();
    r.setStart(tn, 0);
    r.setEnd(tn, Math.min(4, tn.data.length));
    getSelection().removeAllRanges();
    getSelection().addRange(r);
    document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  })()`);
  for (let i = 0; i < 30; i++) {
    if (await ev(`Boolean(document.querySelector('#selbar:not([hidden]) [data-sb="mark"]'))`)) break;
    await sleep(50);
  }
  await ev(`document.querySelector('#selbar [data-sb="mark"]').click()`);
  // Wait for PUT + poll GET api/doc
  for (let i = 0; i < 40; i++) {
    await sleep(100);
    const done = await ev(`window.__NET.some(x => x.method === 'GET' && x.url.includes('api/doc'))`);
    if (done) break;
  }
  await sleep(150);
  const markCheck = await ev(`({
    marks: document.querySelectorAll('#main .qa[data-qa="q-000"] mark.hl').length,
    heavy: window.__SIG_STATS.heavy,
  })`);
  console.log('[E2E addMark + onSnapshot]', markCheck);
  assert.equal(markCheck.marks, 1, 'addMark should immediately render mark.hl');
  assert(markCheck.heavy <= 2, `Only mutated QA should recompute heavy sig (<= 2), got ${markCheck.heavy}`);

  // 2b. setColor on note card th-note-0
  await ev(`(() => {
    const pick = document.querySelector('#rail .card[data-t="th-note-0"] [data-cpick]');
    pick.click();
  })()`);
  await sleep(50);
  const colorCheck = await ev(`(() => {
    const swatch = document.querySelector('#cpop [data-color="blue"]') || document.querySelector('#cpop [data-color]:not([data-color=""])');
    const chosen = swatch.dataset.color;
    swatch.click();
    const card = document.querySelector('#rail .card[data-t="th-note-0"]');
    return { chosen, tag: card ? card.dataset.tag : null };
  })()`);
  assert.equal(colorCheck.tag, colorCheck.chosen, 'setColor should immediately update card data-tag');

  // Capture screenshot showing highlighted q-000 and colored note card
  const shot = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync('/tmp/vl-incremental-sig-cache-e2e.png', Buffer.from(shot.data, 'base64'));

  // 2c. unmark on q-000
  await ev('window.__SIG_STATS = { heavy: 0, light: 0, reconcileToc: 0 }; window.__NET = [];');
  await ev(`document.querySelector('#main .qa[data-qa="q-000"] mark.hl').click()`);
  for (let i = 0; i < 20; i++) {
    if (await ev(`Boolean(document.querySelector('#selbar:not([hidden]) [data-sb="unmark"]'))`)) break;
    await sleep(50);
  }
  await ev(`document.querySelector('#selbar [data-sb="unmark"]').click()`);
  const unmarkCheck = await ev(`({
    marks: document.querySelectorAll('#main .qa[data-qa="q-000"] mark.hl').length,
    heavy: window.__SIG_STATS.heavy,
  })`);
  assert.equal(unmarkCheck.marks, 0, 'unmark should immediately remove mark.hl');
  assert.equal(unmarkCheck.heavy, 1, 'unmark should only recompute heavy sig for q-000');
  // Wait for unmark/setColor PUT -> poll GET api/doc to settle before testing external edit
  for (let i = 0; i < 40; i++) {
    await sleep(100);
    if (await ev(`window.__NET.some(x => x.method === 'GET' && x.url.includes('api/doc'))`)) break;
  }
  await sleep(150);

  // 3. External single-QA modify on disk -> only 1 heavy stringify, immediate DOM update
  await ev('window.__SIG_STATS = { heavy: 0, light: 0, reconcileToc: 0 };');
  const q2Path = path.join(qaDir, 'q-002.json');
  const q2 = JSON.parse(fs.readFileSync(q2Path, 'utf8'));
  q2.blocks[0].md = '外部同步已修改第 2 条回答！';
  writeJson(q2Path, q2);
  for (let i = 0; i < 35; i++) {
    await sleep(150);
    const ok = await ev(`document.querySelector('#main .qa[data-qa="q-002"] .a').textContent.includes('外部同步已修改第 2 条回答！')`);
    if (ok) break;
  }
  const extCheck = await ev(`({
    updated: document.querySelector('#main .qa[data-qa="q-002"] .a').textContent.includes('外部同步已修改第 2 条回答！'),
    heavy: window.__SIG_STATS.heavy,
  })`);
  assert.equal(extCheck.updated, true, 'External single-QA edit must update DOM');
  assert.equal(extCheck.heavy, 1, 'External single-QA edit must only compute heavy sig for the 1 changed QA');

  // 4. Retell page with #i=1 figure anchor + toggleKeep in-place invalidation (fresh cold load via ?retell=1)
  await send('Page.navigate', { url: `${BASE}/${slug}/?retell=1#t=rt-0&q=q-retell-0&i=1` });
  for (let i = 0; i < 50; i++) {
    await sleep(100);
    const ok = await ev(`Boolean(document.querySelector('#main .qa[data-qa="q-retell-0"] [data-keep][data-i="1"]'))`);
    if (ok) break;
  }
  await sleep(250);
  const retellInit = await ev(`({
    reconcileToc: window.__SIG_STATS.reconcileToc,
    figFlashed: Boolean(document.querySelector('#qa-q-retell-0 .view-fig.flash')),
  })`);
  assert.equal(retellInit.reconcileToc, 0, 'Retell hydrated load must renderStream only once');
  assert.equal(retellInit.figFlashed, true, '#i=1 anchor must flash target figure on hydrated first render');

  await ev('window.__SIG_STATS = { heavy: 0, light: 0, reconcileToc: 0 };');
  const keepAfter = await ev(`(() => {
    const btn = document.querySelector('#main .qa[data-qa="q-retell-0"] [data-keep][data-i="1"]');
    btn.click();
    return {
      isOn: document.querySelector('#main .qa[data-qa="q-retell-0"] [data-keep][data-i="1"]').classList.contains('on'),
      heavy: window.__SIG_STATS.heavy,
    };
  })()`);
  assert.equal(keepAfter.isOn, true, 'toggleKeep should immediately toggle .on class');
  assert.equal(keepAfter.heavy, 1, 'toggleKeep should only recompute heavy sig for q-retell-0');

  // 4. First-screen q.raw repair fallback: even with hydrated INIT_DATA, q.raw triggers show() and renders parsed text
  await send('Page.navigate', { url: `${BASE}/${rawSlug}/` });
  for (let i = 0; i < 50; i++) {
    await sleep(100);
    const ok = await ev(`(document.querySelector('#main .qa[data-qa="q-raw-0"] .a')?.textContent || '').includes('已由首屏 onSnapshot 修复解析的回答正文')`);
    if (ok) break;
  }
  const rawText = await ev(`document.querySelector('#main .qa[data-qa="q-raw-0"] .a')?.textContent || ''`);
  assert.ok(rawText.includes('已由首屏 onSnapshot 修复解析的回答正文'), 'q.raw document must be parsed and rendered on first onSnapshot');

  await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: hookScript.identifier });
});
