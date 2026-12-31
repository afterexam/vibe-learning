import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { createMcpRead } from '../mcp-read.mjs';
import {
  COL_CACHE,
  MCP_QA_CACHE,
  listColAsync,
  invalidateColCache,
  mcpTopics,
  readMcpQasDirAsync,
  getMcpQaCacheStats,
} from '../serve.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(obj), 'utf8');
}

function makeSvg(tag, size = 24000) {
  const pad = 'x'.repeat(Math.max(0, size - 64));
  return `<svg xmlns="http://www.w3.org/2000/svg"><text>${tag}</text><desc>${pad}</desc></svg>`;
}

function seedDeepTopic(root, slug, { qaCount = 100, svgBytes = 24000, scope = '理解核心原理' } = {}) {
  const dir = path.join(root, slug);
  writeJson(path.join(dir, 'topic.json'), {
    schema: 2,
    slug,
    title: `深度主题 ${slug}`,
    scope,
    createdAt: '2026-01-01T00:00:00.000Z',
    dream: {
      at: '2026-01-05T00:00:00.000Z',
      digest: { subject: '计算机', text: `${slug} 的阶段小结` },
      points: [{ id: 'p1', name: '核心概念', level: '大概懂', qa: ['q0'], at: '2026-01-02T00:00:00.000Z' }],
    },
  });
  const qaDir = path.join(dir, 'data', 'qa');
  fs.mkdirSync(qaDir, { recursive: true });
  for (let i = 0; i < qaCount; i++) {
    const id = `q${String(i).padStart(3, '0')}`;
    writeJson(path.join(qaDir, `${id}.json`), {
      id,
      at: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
      q: `主题 ${slug} 第 ${i} 个问题`,
      blocks: [
        { t: 'text', md: `主题 ${slug} 第 ${i} 个回答正文。` },
        {
          t: 'view',
          kind: 'draw',
          title: `图示 ${i}`,
          alt: `说明 ${i}`,
          svg: makeSvg(`SECRET-SVG-${slug}-${i}`, svgBytes),
          steps: [{ say: `步骤一 ${i}` }, { md: `步骤二 ${i}` }],
        },
      ],
    });
  }
  return dir;
}

test('80 主题冷缓存：mcpTopics(slug) 直查单个 topic.json，不扫描全工作区，拒绝非法 slug', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-mcp-direct-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  for (let i = 0; i < 80; i++) {
    const slug = `topic-${String(i).padStart(2, '0')}`;
    seedDeepTopic(tmp, slug, { qaCount: 2, svgBytes: 512, scope: `范围 ${i}` });
  }

  let rootReaddirCount = 0;
  const origReaddir = fsp.readdir;
  fsp.readdir = async function patchedReaddir(p, ...rest) {
    if (path.resolve(String(p)) === path.resolve(tmp)) rootReaddirCount++;
    return origReaddir.call(this, p, ...rest);
  };
  t.after(() => { fsp.readdir = origReaddir; });

  const t0 = performance.now();
  const hit = await mcpTopics('topic-42', tmp);
  const elapsedMs = performance.now() - t0;

  assert.equal(rootReaddirCount, 0, '单项目查找不应扫描根目录');
  assert.deepEqual(hit, [{ slug: 'topic-42', title: '深度主题 topic-42', scope: '范围 42' }]);
  assert.ok(elapsedMs < 50, `单项目直查耗时应远小于全工作区扫描，实际 ${elapsedMs.toFixed(2)}ms`);

  for (const bad of ['../topic-00', '_deleted', 'not-exists', '', 'UPPER']) {
    assert.deepEqual(await mcpTopics(bad, tmp), [], `非法或不存在的 slug 应返回空数组：${bad}`);
  }
  assert.equal(rootReaddirCount, 0, '非法 slug 也不应触发全工作区扫描');
});

test('10 个深度主题（各 100 篇含 SVG QA）：不写入 COL_CACHE，MCP 轻量缓存严守 8 目录 / 2 MiB 上限且堆增长 < 2 MiB', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-mcp-mem-'));
  t.after(() => {
    for (let i = 0; i < 10; i++) {
      invalidateColCache(path.join(tmp, `deep-${i}`, 'data', 'qa'));
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  for (let i = 0; i < 10; i++) {
    seedDeepTopic(tmp, `deep-${i}`, { qaCount: 100, svgBytes: 24000 });
  }

  const colSizeBefore = COL_CACHE.size;
  const handle = createMcpRead({
    root: tmp,
    version: '1.0.0',
    profile: async () => ({ at: '', projects: {}, subjects: [] }),
    topics: (slug) => mcpTopics(slug, tmp),
    dream: async () => null,
    qas: (slug) => readMcpQasDirAsync(path.join(tmp, slug, 'data', 'qa')),
    qa: async () => null,
    made: async () => ({}),
    theme: '',
    svgTags: [],
  });

  for (let i = 0; i < 10; i++) {
    const res = await handle({
      jsonrpc: '2.0',
      id: i + 1,
      method: 'tools/call',
      params: { name: 'read_project', arguments: { project: `deep-${i}`, full: true, page: 1 } },
    });
    assert.equal(res.code, 200);
    assert.ok(!res.body.result.isError);
    assert.doesNotMatch(res.body.result.content[0].text, /SECRET-SVG|<svg/);
  }

  assert.equal(COL_CACHE.size, colSizeBefore, 'MCP 轻量读取绝不能往 COL_CACHE 新增条目');
  const stats = getMcpQaCacheStats();
  assert.ok(stats.dirs <= stats.maxDirs && stats.dirs <= 8, `MCP 缓存目录数超限：${stats.dirs}`);
  assert.ok(stats.bytes <= stats.maxBytes && stats.bytes <= 2 * 1024 * 1024, `MCP 缓存字节超限：${stats.bytes}`);

  // 在独立子进程里开启 --expose-gc 实测连续读取 10 个深度主题后的常驻 Heap 增量
  const script = `
    import path from 'node:path';
    import { createMcpRead } from './mcp-read.mjs';
    import { COL_CACHE, mcpTopics, readMcpQasDirAsync, getMcpQaCacheStats } from './serve.mjs';
    const root = process.env.TEST_ROOT;
    const handle = createMcpRead({
      root,
      version: '1.0.0',
      profile: async () => ({ at: '', projects: {}, subjects: [] }),
      topics: (slug) => mcpTopics(slug, root),
      dream: async () => null,
      qas: (slug) => readMcpQasDirAsync(path.join(root, slug, 'data', 'qa')),
      qa: async () => null,
      made: async () => ({}),
      theme: '',
      svgTags: [],
    });
    global.gc();
    const before = process.memoryUsage().heapUsed;
    for (let i = 0; i < 10; i++) {
      await handle({
        jsonrpc: '2.0',
        id: i + 1,
        method: 'tools/call',
        params: { name: 'read_project', arguments: { project: 'deep-' + i, full: true, page: 1 } },
      });
    }
    global.gc();
    const after = process.memoryUsage().heapUsed;
    console.log(JSON.stringify({
      deltaBytes: after - before,
      colCacheSize: COL_CACHE.size,
      stats: getMcpQaCacheStats(),
    }));
  `;
  const out = execFileSync(process.execPath, ['--expose-gc', '--input-type=module', '-e', script], {
    cwd: REPO,
    env: { ...process.env, TEST_ROOT: tmp, VIBE_LEARNING_DREAM: 'off' },
    encoding: 'utf8',
  });
  const metrics = JSON.parse(out.trim().split('\n').at(-1));
  assert.equal(metrics.colCacheSize, 0, '独立进程中 COL_CACHE.size 应为 0');
  assert.ok(metrics.stats.dirs <= 8 && metrics.stats.bytes <= 2 * 1024 * 1024);
  assert.ok(
    metrics.deltaBytes < 2 * 1024 * 1024,
    `连续读取 10 个深度主题后常驻 Heap 增量应 < 2 MiB，实际 ${(metrics.deltaBytes / 1024 / 1024).toFixed(2)} MiB`,
  );
});

test('COL_CACHE 新鲜命中直接投影不读盘；MCP 翻页复用缓存且感知文件增删改', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-mcp-cache-'));
  const dirA = seedDeepTopic(tmp, 'proj-a', { qaCount: 5, svgBytes: 4000 });
  const dirB = seedDeepTopic(tmp, 'proj-b', { qaCount: 5, svgBytes: 4000 });
  const qaDirA = path.join(dirA, 'data', 'qa');
  const qaDirB = path.join(dirB, 'data', 'qa');
  t.after(() => {
    invalidateColCache(qaDirA);
    invalidateColCache(qaDirB);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // 1. 先预热 proj-a 的 COL_CACHE，再调 readMcpQasDirAsync 应 0 次 readFile
  await listColAsync(path.join(dirA, 'data'), 'qa', 'at');
  let readFileCalls = 0;
  const origReadFile = fsp.readFile;
  fsp.readFile = async function patchedReadFile(p, ...rest) {
    if (String(p).startsWith(tmp)) readFileCalls++;
    return origReadFile.call(this, p, ...rest);
  };
  t.after(() => { fsp.readFile = origReadFile; });

  const fromCol = await readMcpQasDirAsync(qaDirA);
  assert.equal(fromCol.length, 5);
  assert.equal(readFileCalls, 0, '命中新鲜 COL_CACHE 时不应重复读盘');

  // 2. proj-b 未在 COL_CACHE 中：首次读盘 5 次，连续翻页第 2 次 0 次读盘
  readFileCalls = 0;
  const coldB = await readMcpQasDirAsync(qaDirB);
  assert.equal(coldB.length, 5);
  assert.equal(readFileCalls, 5);
  assert.equal(COL_CACHE.has(path.resolve(qaDirB)), false);

  readFileCalls = 0;
  const warmB = await readMcpQasDirAsync(qaDirB);
  assert.equal(warmB.length, 5);
  assert.equal(readFileCalls, 0, '同一项目连续翻页应命中 MCP 轻量缓存，0 次读盘');

  // 3. 外部修改单个 QA、新增 QA、删除 QA 都能及时感知
  const q0Path = path.join(qaDirB, 'q000.json');
  const q0 = JSON.parse(fs.readFileSync(q0Path, 'utf8'));
  q0.q = '修改后的第 0 个问题';
  fs.writeFileSync(q0Path, JSON.stringify(q0), 'utf8');
  const future = new Date(Date.now() + 2000);
  fs.utimesSync(q0Path, future, future);

  readFileCalls = 0;
  const editedB = await readMcpQasDirAsync(qaDirB);
  assert.equal(readFileCalls, 1, '仅重读修改过的单个文件');
  assert.equal(editedB[0].q, '修改后的第 0 个问题');

  const qNewPath = path.join(qaDirB, 'q999.json');
  writeJson(qNewPath, { id: 'q999', at: '2026-01-02T00:00:00.000Z', q: '新增问题', blocks: [{ t: 'text', md: '新增回答' }] });
  const addedB = await readMcpQasDirAsync(qaDirB);
  assert.equal(addedB.length, 6);
  assert.equal(addedB.at(-1).q, '新增问题');

  fs.unlinkSync(qNewPath);
  const deletedB = await readMcpQasDirAsync(qaDirB);
  assert.equal(deletedB.length, 5);
});

test('分页等价性与防泄露：full=false / full=true 所有页码（含越界）与原 listColAsync 路径逐字一致', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-mcp-equiv-'));
  const slug = 'equiv-proj';
  const dir = path.join(tmp, slug);
  const qaDir = path.join(dir, 'data', 'qa');
  t.after(() => {
    invalidateColCache(qaDir);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const SECRET = 'TOP-SECRET-TOKEN-987654';
  const UPLOAD = 'up-0123456789abcdef01234567.png';
  writeJson(path.join(dir, 'topic.json'), {
    schema: 2,
    slug,
    title: '等价性验证项目',
    scope: '验证所有块类型与分页边界',
    createdAt: '2026-01-01T00:00:00.000Z',
    dream: {
      at: '2026-01-05T00:00:00.000Z',
      digest: { subject: '测试', text: '项目小结文本' },
      points: [{ id: 'p1', name: '分页', level: '已掌握', qa: ['q0'], at: '2026-01-02T00:00:00.000Z' }],
    },
  });

  for (let i = 0; i < 65; i++) {
    const id = `q${String(i).padStart(3, '0')}`;
    const base = {
      id,
      at: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
      q: `第 ${i} 问：怎么理解 media/${UPLOAD} ？`,
    };
    if (i === 0) {
      // 旧版 raw 格式（无 blocks 数组）
      base.raw = [
        JSON.stringify({ t: 'text', md: `来自 raw 的正文 ${'甲'.repeat(600)} 路径 ${path.join(tmp, slug)}` }),
        JSON.stringify({ t: 'view', title: '原始图', alt: '图注', svg: `<svg>${SECRET}</svg>`, steps: [{ say: '第一步' }, { md: '第二步' }] }),
      ].join('\n');
    } else {
      if (i % 7 === 0) base.retell = true;
      if (i % 5 === 0) base.anchor = { text: `被追问的句子 ${i}`, start: 0, end: 5 };
      base.blocks = [
        { t: 'text', md: `第 ${i} 答：![图](media/${UPLOAD}) 存放在 ${tmp}，内容 ${'乙'.repeat(800)}` },
        { t: 'view', title: `视图 ${i}`, alt: `说明 ${i}`, svg: `<svg>${SECRET}</svg>`, steps: [{ say: `讲解 ${i}` }] },
        { t: 'fold', kind: i % 2 === 0 ? 'quiz' : 'raw', title: `折叠 ${i}`, md: SECRET },
        { t: 'saved', path: `files/${SECRET}.md`, note: SECRET },
        { t: 'img', items: [{ src: `media/${SECRET}.jpg` }] },
      ];
    }
    writeJson(path.join(qaDir, `${id}.json`), base);
  }

  const dreamFn = async () => JSON.parse(fs.readFileSync(path.join(dir, 'topic.json'), 'utf8')).dream;
  const legacyHandle = createMcpRead({
    root: tmp,
    version: '1.0.0',
    profile: async () => ({ at: '', projects: {}, subjects: [] }),
    topics: async () => [{ slug, title: '等价性验证项目', scope: '验证所有块类型与分页边界' }],
    dream: dreamFn,
    qas: async () => (await listColAsync(path.join(dir, 'data'), 'qa', 'at')).map(({ data }) => (
      data && !Array.isArray(data.blocks) && typeof data.raw === 'string'
        ? { ...data, blocks: data.raw.split('\n').map((l) => JSON.parse(l)) }
        : data
    )),
    qa: async () => null,
    made: async () => ({}),
    theme: '',
    svgTags: [],
  });

  // 先确保轻量读取器在冷 COL_CACHE 下运行
  invalidateColCache(qaDir);
  const lightHandle = createMcpRead({
    root: tmp,
    version: '1.0.0',
    profile: async () => ({ at: '', projects: {}, subjects: [] }),
    topics: (s) => mcpTopics(s, tmp),
    dream: dreamFn,
    qas: () => readMcpQasDirAsync(qaDir),
    qa: async () => null,
    made: async () => ({}),
    theme: '',
    svgTags: [],
  });

  const call = async (h, args) => (await h({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'read_project', arguments: args },
  })).body.result;

  for (const full of [false, true]) {
    for (let page = 1; page <= 5; page++) {
      const want = await call(legacyHandle, { project: slug, full, page });
      const got = await call(lightHandle, { project: slug, full, page });
      assert.deepEqual(got, want, `full=${full} page=${page} 输出必须逐字一致`);
      const text = got.content[0].text;
      assert.ok(!text.includes(SECRET), '不能泄露 svg / fold.md / saved 敏感内容');
      assert.ok(!text.includes('<svg'), '不能泄露 svg 标签');
      assert.ok(!text.includes(UPLOAD), '不能泄露附件名');
      assert.ok(!text.includes(tmp), '不能泄露服务器路径');
    }
  }

  // 确认 MCP_QA_CACHE 中也没有残留任何敏感内容
  const cachedEntry = MCP_QA_CACHE.get(path.resolve(qaDir));
  assert.ok(cachedEntry, '应命中并缓存于 MCP_QA_CACHE');
  const serializedCache = JSON.stringify(cachedEntry.list);
  assert.ok(!serializedCache.includes(SECRET), 'MCP_QA_CACHE 中不能残留 svg / raw / saved / fold.md');
  assert.ok(!serializedCache.includes('<svg'), 'MCP_QA_CACHE 中不能残留 svg');
});
