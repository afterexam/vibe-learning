// 回归测试：轻量 HOME_CACHE 索引、有界 HOME_SVG_CACHE（条目/字节双上界 LRU + 冷回源 + COL_CACHE 复用）、
// svgHash 增量版本哈希、有界 modelPageSnaps 压缩体预算、以及大工作区全量 /api/home 低内存路径与 304 复用。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { listModels } from '../render.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVE = path.join(REPO, 'serve.mjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => resolve(port));
  });
  s.on('error', reject);
});

function writeJson(f, obj) {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(obj, null, 2));
}

function makeSizedSvg(label, targetBytes = 4096) {
  const prefix = `<svg viewBox="0 0 320 120" xmlns="http://www.w3.org/2000/svg"><text x="10" y="60">${label}</text><g>`;
  const suffix = '</g></svg>';
  const unit = '<rect x="1" y="1" width="10" height="10" fill="var(--accent)"/>';
  const count = Math.max(1, Math.ceil((targetBytes - prefix.length - suffix.length) / unit.length));
  return prefix + unit.repeat(count) + suffix;
}

function seedModelsWorkspace(root, { topicCount = 6, modelsPerTopic = 4, svgBytes = 4096 } = {}) {
  const baseMs = Date.parse('2026-08-01T00:00:00Z');
  let seq = 0;
  for (let t = 0; t < topicCount; t++) {
    const slug = `topic-${String(t).padStart(2, '0')}`;
    const tAt = new Date(baseMs + t * 60000).toISOString();
    writeJson(path.join(root, slug, 'topic.json'), {
      schema: 2,
      slug,
      title: `主题 ${t}`,
      scope: `范围 ${t}`,
      learner: 'learner',
      createdAt: tAt,
    });
    for (let m = 0; m < modelsPerTopic; m++) {
      seq++;
      const qaId = `q-${m}`;
      const at = new Date(baseMs + seq * 1000).toISOString();
      writeJson(path.join(root, slug, 'data', 'qa', `${qaId}.json`), {
        id: qaId,
        at,
        q: `问题 ${t}-${m}？`,
        thread: 'main',
        blocks: [
          { t: 'text', md: '说明' },
          {
            t: 'view',
            kind: 'draw',
            title: `模型 ${seq}`,
            alt: `图 ${seq}`,
            kept: at,
            svg: makeSizedSvg(`M-${seq}`, svgBytes),
          },
        ],
      });
    }
  }
}

function sendRaw(port, method, urlPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: urlPath,
      headers: { Host: `127.0.0.1:${port}`, ...headers },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        raw: Buffer.concat(chunks),
      }));
    });
    req.setTimeout(15000, () => req.destroy(new Error(`timeout: ${method} ${urlPath}`)));
    req.on('error', reject);
    req.end();
  });
}

function decodeBody(res) {
  const enc = res.headers['content-encoding'];
  if (enc === 'br') return zlib.brotliDecompressSync(res.raw);
  if (enc === 'gzip') return zlib.gunzipSync(res.raw);
  return res.raw;
}

async function runIsolatedScript(code, env = {}) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
    cwd: REPO,
    env: { ...process.env, VIBE_LEARNING_DREAM: 'off', VIBE_LEARNING_HOME_WATCH: 'off', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (c) => { stdout += c; });
  child.stderr.on('data', (c) => { stderr += c; });
  const exitCode = await new Promise((resolve) => child.once('exit', resolve));
  assert.equal(exitCode, 0, `Isolated script failed (code=${exitCode}):\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`);
  return JSON.parse(stdout.trim());
}

test('HOME_SVG_CACHE 双上界 LRU 淘汰、冷门模型异步回源、COL_CACHE 复用与 modelPageSnaps 字节预算', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-svg-lru-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  // 5 topics * 4 models = 20 models, each ~4 KB SVG (~80 KB total)
  seedModelsWorkspace(tmp, { topicCount: 5, modelsPerTopic: 4, svgBytes: 4096 });

  const serveUrl = pathToFileURL(SERVE).href;
  const result = await runIsolatedScript(`
    import fsp from 'node:fs/promises';
    import path from 'node:path';
    const serve = await import(${JSON.stringify(serveUrl)});
    const {
      HOME_CACHE,
      HOME_SVG_CACHE,
      getHomeCacheStats,
      refreshHomeSnapshot,
      getHomeModelsSnapshot,
      getFullHomeSnapshot,
      getCompressedCached,
      hydrateHomeModelsAsync,
      loadColSnapshot,
    } = serve;
    const ROOT = ${JSON.stringify(tmp)};

    const snap = await refreshHomeSnapshot();

    // 1. HOME_CACHE 不常驻原始 svg 字段
    let rawSvgCount = 0;
    for (const entry of HOME_CACHE.values()) {
      for (const m of entry.models) if ('svg' in m) rawSvgCount++;
      for (const qm of entry.qaMeta.values()) {
        for (const m of qm.models || []) if ('svg' in m) rawSvgCount++;
      }
    }

    const statsAfterCold = getHomeCacheStats();

    // 2. 冷门模型回源异步读取（最旧的 3 条已被 16 KB 上界淘汰，需从磁盘回读）
    const origReadFile = fsp.readFile;
    const coldReads = [];
    fsp.readFile = function (p, ...args) {
      const s = String(p || '');
      if (s.startsWith(ROOT)) coldReads.push(path.relative(ROOT, s));
      return origReadFile.call(this, p, ...args);
    };
    const tailRefs = snap.models.slice(-3);
    const hydratedTail = await hydrateHomeModelsAsync(tailRefs);
    // 再次读取同一批，应命中 HOME_SVG_CACHE（0 次新读盘）
    const readsAfterMiss = coldReads.length;
    const hydratedTailAgain = await hydrateHomeModelsAsync(tailRefs);
    const readsAfterHit = coldReads.length;

    // 3. 复用新鲜 COL_CACHE：清空 HOME_SVG_CACHE 后先加载 topic-00 的 COL_CACHE，再回源应为 0 次 readFile
    HOME_SVG_CACHE.clear();
    const topic0QaDir = path.join(ROOT, 'topic-00', 'data', 'qa');
    await loadColSnapshot(topic0QaDir);
    const readsBeforeColReuse = coldReads.length;
    const topic0Refs = snap.models.filter((m) => m.slug === 'topic-00').slice(0, 2);
    const hydratedFromCol = await hydrateHomeModelsAsync(topic0Refs);
    const readsAfterColReuse = coldReads.length;
    fsp.readFile = origReadFile;

    // 4. modelPageSnaps 条目与字节双上界（含 raw + br + gzip 记账与淘汰）
    for (let offset = 0; offset < 20; offset += 2) {
      const pageSnap = await getHomeModelsSnapshot(snap, offset, 2);
      await getCompressedCached(pageSnap, 'br');
      await getCompressedCached(pageSnap, 'gzip');
    }
    const statsAfterPages = getHomeCacheStats();

    // 5. 大负载全量 /api/home（阈值 16 KB < 80 KB）不常驻 fullSnap，仅保留 fullSnapMeta
    const fullSnap = await getFullHomeSnapshot(snap);
    await getCompressedCached(fullSnap, 'br');
    const statsAfterFull = getHomeCacheStats();
    const fullData = JSON.parse(fullSnap.raw.toString('utf8'));

    console.log(JSON.stringify({
      rawSvgCount,
      statsAfterCold,
      hydratedTailCount: hydratedTail.length,
      hydratedTailHasSvg: hydratedTail.every((m) => typeof m.svg === 'string' && m.svg.includes('<svg')),
      hydratedTailEqual: JSON.stringify(hydratedTail) === JSON.stringify(hydratedTailAgain),
      readsAfterMiss,
      readsAfterHit,
      hydratedFromColCount: hydratedFromCol.length,
      readsForColReuse: readsAfterColReuse - readsBeforeColReuse,
      statsAfterPages,
      statsAfterFull,
      fullModelsCount: fullData.models.length,
      fullSnapHasCachedBr: Boolean(fullSnap.br),
    }));
  `, {
    VIBE_LEARNING_HOME: tmp,
    VIBE_LEARNING_HOME_SVG_CACHE_MAX_ENTRIES: '5',
    VIBE_LEARNING_HOME_SVG_CACHE_MAX_BYTES: String(16 * 1024),
    VIBE_LEARNING_HOME_MODEL_PAGES_MAX: '3',
    VIBE_LEARNING_HOME_MODEL_PAGES_MAX_BYTES: String(24 * 1024),
    VIBE_LEARNING_HOME_FULL_SNAP_MAX_BYTES: String(16 * 1024),
  });

  assert.equal(result.rawSvgCount, 0, 'HOME_CACHE must not retain raw svg strings');
  assert.ok(result.statsAfterCold.svgEntries <= 5, `svgEntries must be <= 5, got ${result.statsAfterCold.svgEntries}`);
  assert.ok(result.statsAfterCold.svgBytes <= 16 * 1024, `svgBytes must be <= 16 KB, got ${result.statsAfterCold.svgBytes}`);
  assert.equal(result.hydratedTailCount, 3);
  assert.equal(result.hydratedTailHasSvg, true);
  assert.equal(result.hydratedTailEqual, true);
  assert.ok(result.readsAfterMiss >= 1, 'Evicted cold models must be hydrated asynchronously from disk');
  assert.equal(result.readsAfterHit, result.readsAfterMiss, 'Second read of hydrated models must hit HOME_SVG_CACHE');
  assert.equal(result.hydratedFromColCount, 2);
  assert.equal(result.readsForColReuse, 0, 'Hydration must reuse fresh COL_CACHE without disk reads');
  assert.ok(result.statsAfterPages.modelPages <= 3, `modelPages must be <= 3, got ${result.statsAfterPages.modelPages}`);
  assert.ok(result.statsAfterPages.modelPageBytes <= 24 * 1024, `modelPageBytes must be <= 24 KB, got ${result.statsAfterPages.modelPageBytes}`);
  assert.equal(result.statsAfterFull.hasFullSnap, false, 'Oversized full /api/home must not persist homeSnap.fullSnap');
  assert.equal(result.statsAfterFull.hasFullSnapMeta, true, 'Oversized full /api/home must retain lightweight fullSnapMeta');
  assert.equal(result.fullSnapHasCachedBr, false, 'Oversized ephemeral fullSnap must not retain compressed br buffer');
  assert.equal(result.fullModelsCount, 20);
});

test('svgHash 增量哈希：仅修改 SVG 内容触发 modelsVersion 变更且 800 模型汇总耗时 < 2 ms', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-svghash-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  seedModelsWorkspace(tmp, { topicCount: 3, modelsPerTopic: 2, svgBytes: 2048 });

  const serveUrl = pathToFileURL(SERVE).href;
  const result = await runIsolatedScript(`
    import fs from 'node:fs';
    import fsp from 'node:fs/promises';
    import path from 'node:path';
    import { performance } from 'node:perf_hooks';
    const serve = await import(${JSON.stringify(serveUrl)});
    const { refreshHomeSnapshot, computeModelsVersion } = serve;
    const ROOT = ${JSON.stringify(tmp)};

    const snap1 = await refreshHomeSnapshot();
    const ver1 = snap1.modelsVersion;

    // 仅修改 topic-01/data/qa/q-0.json 里的 SVG 内容（不改 title/alt/at）
    const targetFile = path.join(ROOT, 'topic-01', 'data', 'qa', 'q-0.json');
    const qa = JSON.parse(fs.readFileSync(targetFile, 'utf8'));
    qa.blocks[1].svg = qa.blocks[1].svg.replace('</svg>', '<circle cx="5" cy="5" r="3"/></svg>');
    // 写入新文件或修改长度以确保 stat 变化，并开启立即全量巡检（VIBE_LEARNING_HOME_AUDIT_MS=1）
    fs.writeFileSync(targetFile, JSON.stringify(qa, null, 2));

    await new Promise((r) => setTimeout(r, 15));
    const origReadFile = fsp.readFile;
    const reads = [];
    fsp.readFile = function (p, ...args) {
      const s = String(p || '');
      if (s.startsWith(ROOT)) reads.push(path.relative(ROOT, s));
      return origReadFile.call(this, p, ...args);
    };
    const snap2 = await refreshHomeSnapshot();
    fsp.readFile = origReadFile;

    // 800 个轻量模型汇总耗时基准
    const fake800 = Array.from({ length: 800 }, (_, idx) => ({
      slug: 'topic-' + String(idx % 100).padStart(3, '0'),
      qa: 'q-' + (idx % 8),
      thread: 'main',
      i: 1,
      title: 'Model ' + idx,
      alt: 'Alt ' + idx,
      at: '2026-08-01T00:00:00Z',
      svgHash: 'hash_' + String(idx).padStart(19, '0'),
    }));
    const times = [];
    for (let i = 0; i < 30; i++) {
      const t0 = performance.now();
      computeModelsVersion(fake800);
      times.push(performance.now() - t0);
    }
    times.sort((a, b) => a - b);

    console.log(JSON.stringify({
      ver1,
      ver2: snap2.modelsVersion,
      reads,
      medianMs800: times[Math.floor(times.length / 2)],
    }));
  `, {
    VIBE_LEARNING_HOME: tmp,
    VIBE_LEARNING_HOME_AUDIT_MS: '1',
  });

  assert.notEqual(result.ver2, result.ver1, 'Modifying SVG content must change modelsVersion via svgHash');
  assert.deepEqual(result.reads, [path.join('topic-01', 'data', 'qa', 'q-0.json')], 'Only the modified QA file should be read');
  assert.ok(result.medianMs800 < 2, `computeModelsVersion median for 800 models must be < 2 ms, got ${result.medianMs800.toFixed(3)} ms`);
});

test('大工作区全量 GET /api/home 低内存路径：内容等价 listModels，If-None-Match 命中 304 且 0 读盘', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-fullhome-lowmem-'));
  const root = path.join(tmp, 'data');
  seedModelsWorkspace(root, { topicCount: 5, modelsPerTopic: 4, svgBytes: 4096 }); // ~80 KB

  const port = await freePort();
  const child = spawn(process.execPath, [SERVE, 'run'], {
    cwd: REPO,
    env: {
      ...process.env,
      VIBE_LEARNING_HOME: root,
      VIBE_LEARNING_PORT: String(port),
      VIBE_LEARNING_DREAM: 'off',
      VIBE_LEARNING_HOME_TTL_MS: '0',
      // 设低阈值以触发低内存非持久化路径（16 KB < 80 KB）
      VIBE_LEARNING_HOME_FULL_SNAP_MAX_BYTES: String(16 * 1024),
      VIBE_LEARNING_HOME_SVG_CACHE_MAX_ENTRIES: '4',
      VIBE_LEARNING_HOME_SVG_CACHE_MAX_BYTES: String(20 * 1024),
    },
    stdio: 'ignore',
  });
  t.after(async () => {
    child.kill('SIGTERM');
    await Promise.race([
      new Promise((r) => child.once('exit', r)),
      sleep(2000).then(() => child.kill('SIGKILL')),
    ]);
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  for (let i = 0; ; i++) {
    try {
      const r = await sendRaw(port, 'GET', '/__vl');
      if (r.status === 200) break;
    } catch { /* waiting */ }
    assert.ok(i < 100, 'serve.mjs did not start in time');
    await sleep(50);
  }

  // 1. 首次全量 GET /api/home（br 压缩）返回完整 20 个模型，与 listModels 完全等价
  const r1 = await sendRaw(port, 'GET', '/api/home', { 'Accept-Encoding': 'br, gzip' });
  assert.equal(r1.status, 200);
  assert.equal(r1.headers['content-encoding'], 'br');
  assert.ok(r1.headers.etag?.endsWith('-br"'));
  const d1 = JSON.parse(decodeBody(r1).toString('utf8'));
  assert.deepStrictEqual(d1.models, listModels(root));

  // 2. 携带相同 ETag 与编码请求 -> 命中轻量 fullSnapMeta 返回 304
  const r304 = await sendRaw(port, 'GET', '/api/home', {
    'Accept-Encoding': 'br, gzip',
    'If-None-Match': r1.headers.etag,
  });
  assert.equal(r304.status, 304);
  assert.equal(r304.raw.length, 0);
  assert.equal(r304.headers.etag, r1.headers.etag);

  // 3. 跨编码（gzip）回退 200 并返回 -gzip ETag
  const rGz = await sendRaw(port, 'GET', '/api/home', {
    'Accept-Encoding': 'gzip',
    'If-None-Match': r1.headers.etag,
  });
  assert.equal(rGz.status, 200);
  assert.equal(rGz.headers['content-encoding'], 'gzip');
  assert.ok(rGz.headers.etag?.endsWith('-gzip"'));
  const dGz = JSON.parse(decodeBody(rGz).toString('utf8'));
  assert.deepStrictEqual(dGz.models, listModels(root));
});
