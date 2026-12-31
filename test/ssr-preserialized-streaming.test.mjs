// 预序列化内联快照、静态壳 CSP nonce 槽位切分、有界 LRU 字节上限与分段流式压缩回归测试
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
import {
  embed,
  renderTopic,
  renderTopicAsync,
  SCRIPT_SLOT,
  HTML_SEGMENTS,
} from '../render.mjs';
import { createAccess, sendCompressedSegments } from '../access.mjs';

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

function seedTopic(root, slug, { qaCount = 6, bodyPad = '' } = {}) {
  const dir = path.join(root, slug);
  fs.mkdirSync(path.join(dir, 'data', 'qa'), { recursive: true });
  writeJson(path.join(dir, 'topic.json'), {
    schema: 2,
    slug,
    title: `主题 <${slug}> & "测试"`,
    learner: '学习者',
    scope: '预序列化与分段流式 SSR',
    brief: '底稿 </script><script>alert(1)</script>',
    starters: ['为什么分段流式更快？'],
  });
  for (let i = 0; i < qaCount; i++) {
    const id = `q-${String(i).padStart(3, '0')}`;
    writeJson(path.join(dir, 'data', 'qa', `${id}.json`), {
      id,
      at: `2026-01-01T00:${String(i).padStart(2, '0')}:00.000Z`,
      q: `问题 ${i}：内联快照如何避免重复序列化？`,
      blocks: [{ t: 'text', md: `回答 ${i}：预序列化 UTF-8 Buffer。${bodyPad}` }],
    });
  }
  return dir;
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

test('renderTopicAsync({ segments: true }) 拼接结果与 renderTopic 字节级一致，且精确识别 2 处脚本槽位', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-seg-parity-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const dir = seedTopic(tmp, 'parity-topic', { qaCount: 4 });

  const initPayload = {
    qa: [{ id: 'q-000', q: '测试 </script>\u2028\u2029', blocks: [{ t: 'text', md: '内容 <script>' }] }],
    revs: { 'qa/q-000': 1700000000000 },
  };
  const preSerialized = { buf: Buffer.from(embed(initPayload), 'utf8') };

  const syncHtml = renderTopic(dir, (x) => x, initPayload);
  const segResult = await renderTopicAsync(dir, (x) => x, preSerialized, null, { segments: true });

  assert.equal(segResult[HTML_SEGMENTS], true);
  assert.ok(Array.isArray(segResult.parts));

  const slotCount = segResult.parts.filter((p) => p === SCRIPT_SLOT).length;
  assert.equal(slotCount, 2, 'template.html should have exactly 2 standalone <script> slots');

  // 1. 槽位填回 <script> 后与同步 renderTopic 完全字节级一致
  const plainJoined = Buffer.concat(
    segResult.parts.map((p) => (p === SCRIPT_SLOT ? Buffer.from('<script>', 'utf8') : p)),
  ).toString('utf8');
  assert.equal(plainJoined, syncHtml);

  // 2. 槽位填入随机 nonce 后与整段正则替换完全字节级一致
  const fakeNonce = 'AbCdEf0123456789+/==';
  const nonceJoined = Buffer.concat(
    segResult.parts.map((p) => (p === SCRIPT_SLOT ? Buffer.from(`<script nonce="${fakeNonce}">`, 'utf8') : p)),
  ).toString('utf8');
  assert.equal(nonceJoined, syncHtml.replace(/^<script>$/gm, `<script nonce="${fakeNonce}">`));

  // 3. initData 为 null 时也保持字节级一致
  const syncNull = renderTopic(dir, (x) => x, null);
  const segNull = await renderTopicAsync(dir, (x) => x, null, null, { segments: true });
  const nullJoined = Buffer.concat(
    segNull.parts.map((p) => (p === SCRIPT_SLOT ? Buffer.from('<script>', 'utf8') : p)),
  ).toString('utf8');
  assert.equal(nullJoined, syncNull);
});

test('热请求命中 snap.inlineCache 时 0 次重复序列化且 html() 跳过全量正则扫描', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-seg-nocopy-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const vlHome = path.join(tmp, 'home');
  const dir = seedTopic(vlHome, 'hot-topic', { qaCount: 5, bodyPad: '填充内容。'.repeat(40) });
  const qaDir = path.join(dir, 'data', 'qa');

  const prevHome = process.env.VIBE_LEARNING_HOME;
  process.env.VIBE_LEARNING_HOME = vlHome;
  t.after(() => {
    if (prevHome === undefined) delete process.env.VIBE_LEARNING_HOME;
    else process.env.VIBE_LEARNING_HOME = prevHome;
  });

  const serveMod = await import(`${pathToFileURL(SERVE).href}?hot=${Date.now()}`);
  const snap = await serveMod.loadColSnapshot(qaDir);
  t.after(() => serveMod.invalidateColCache(qaDir));

  // 冷快照首次调用：执行 1 次 JSON.stringify 序列化并缓存 UTF-8 Buffer
  let stringifyCount = 0;
  const origStringify = JSON.stringify;
  JSON.stringify = function wrappedStringify(...args) {
    stringifyCount++;
    return origStringify.apply(this, args);
  };
  let firstEntry;
  let secondEntry;
  let segResult;
  try {
    firstEntry = serveMod.getInlineHydrateData(snap);
    assert.ok(firstEntry && Buffer.isBuffer(firstEntry.buf), 'first call should return pre-serialized Buffer');
    assert.equal(stringifyCount, 1, 'cold snapshot should serialize inline payload exactly once');

    // 热命中：0 次 JSON.stringify，复用同一 Buffer 实例
    stringifyCount = 0;
    secondEntry = serveMod.getInlineHydrateData(snap);
    assert.strictEqual(secondEntry, firstEntry, 'warm hit should reuse cached inlineCache entry');
    assert.strictEqual(secondEntry.buf, firstEntry.buf, 'warm hit should reuse exact Buffer reference');
    assert.equal(stringifyCount, 0, 'warm hit should perform 0 JSON.stringify calls');

    // renderTopicAsync({ segments: true }) 传入预序列化 Buffer 时仅序列化 topic（不重序列化 initData）
    stringifyCount = 0;
    segResult = await renderTopicAsync(dir, (x) => x, secondEntry, null, { segments: true });
    assert.equal(stringifyCount, 1, 'segmented render should only serialize topic.json, not initData');
    assert.ok(segResult.parts.includes(firstEntry.buf), 'segmented parts should include cached init Buffer directly');
  } finally {
    JSON.stringify = origStringify;
  }

  // html() 接收分段结构时不执行全量 /^<script>$/gm 正则替换
  const access = createAccess({
    root: vlHome,
    port: 0,
    here: REPO,
    json: () => {},
    agentKind: () => 'claude',
  });
  let scriptRegexCalls = 0;
  const origReplace = String.prototype.replace;
  String.prototype.replace = function wrappedReplace(pattern, ...rest) {
    if (pattern instanceof RegExp && pattern.source === '^<script>$') {
      scriptRegexCalls++;
    }
    return origReplace.call(this, pattern, ...rest);
  };
  const chunks = [];
  let statusCode = 0;
  let resHeaders = null;
  const mockRes = {
    req: { method: 'GET', headers: {} },
    destroyed: false,
    writableEnded: false,
    headersSent: false,
    writeHead(code, h) { statusCode = code; resHeaders = h; this.headersSent = true; },
    write(c) { chunks.push(Buffer.from(c)); },
    end(c) { if (c) chunks.push(Buffer.from(c)); this.writableEnded = true; },
  };
  try {
    access.html(mockRes, segResult);
  } finally {
    String.prototype.replace = origReplace;
  }

  assert.equal(statusCode, 200);
  assert.equal(scriptRegexCalls, 0, 'segmented html() must skip full-body /^<script>$/gm regex scan');
  assert.equal(resHeaders['Cache-Control'], 'no-store');
  assert.equal(resHeaders['X-Content-Type-Options'], 'nosniff');
  assert.equal(resHeaders.Vary, 'Accept-Encoding');
  const cspMatch = resHeaders['Content-Security-Policy'].match(/'nonce-([^']+)'/);
  assert.ok(cspMatch, 'CSP header must contain nonce');
  const outHtml = Buffer.concat(chunks).toString('utf8');
  const scriptNonces = [...outHtml.matchAll(/<script nonce="([^"]+)">/g)].map((m) => m[1]);
  assert.deepEqual(scriptNonces, [cspMatch[1], cspMatch[1]], 'both <script> slots must receive the header nonce');
  assert.equal(/^<script>$/gm.test(outHtml), false, 'no bare <script> tags should remain');
});

test('全局内联预序列化缓存字节上限按访问顺序淘汰最旧快照，失效时释放字节计数', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-inline-lru-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const vlHome = path.join(tmp, 'home');
  const pad = '有界缓存淘汰测试载荷。'.repeat(120); // ~4 KB per QA, ~40 KB per topic
  const dirA = seedTopic(vlHome, 'topic-a', { qaCount: 10, bodyPad: pad });
  const dirB = seedTopic(vlHome, 'topic-b', { qaCount: 10, bodyPad: pad });
  const dirC = seedTopic(vlHome, 'topic-c', { qaCount: 10, bodyPad: pad });

  // 通过子进程精确控制 VIBE_LEARNING_INLINE_CACHE_MAX_BYTES 与 VIBE_LEARNING_INLINE_MAX_BYTES
  const script = `
import assert from 'node:assert/strict';
import path from 'node:path';
import { loadColSnapshot, getInlineHydrateData, getInlineCacheStats, invalidateColCache } from ${JSON.stringify(pathToFileURL(SERVE).href)};

const qaA = path.join(${JSON.stringify(dirA)}, 'data', 'qa');
const qaB = path.join(${JSON.stringify(dirB)}, 'data', 'qa');
const qaC = path.join(${JSON.stringify(dirC)}, 'data', 'qa');

const snapA = await loadColSnapshot(qaA);
const snapB = await loadColSnapshot(qaB);
const snapC = await loadColSnapshot(qaC);

const eA = getInlineHydrateData(snapA);
assert.ok(Buffer.isBuffer(eA.buf));
let st = getInlineCacheStats();
assert.equal(st.entries, 1);
assert.equal(st.totalBytes, eA.bytes);
assert.ok(st.totalBytes <= st.maxBytes);

// 加载 B 后总字节超过上限，最旧的 A 被淘汰
const eB = getInlineHydrateData(snapB);
assert.ok(Buffer.isBuffer(eB.buf));
st = getInlineCacheStats();
assert.equal(st.entries, 1);
assert.equal(st.totalBytes, eB.bytes);
assert.ok(st.totalBytes <= st.maxBytes);
assert.equal(snapA.inlineCache, undefined, 'oldest snapA inlineCache should be evicted');
assert.strictEqual(snapB.inlineCache, eB, 'snapB inlineCache should remain');

// 加载 C 后淘汰 B
const eC = getInlineHydrateData(snapC);
assert.ok(Buffer.isBuffer(eC.buf));
st = getInlineCacheStats();
assert.equal(st.entries, 1);
assert.equal(st.totalBytes, eC.bytes);
assert.equal(snapB.inlineCache, undefined, 'snapB inlineCache should be evicted');
assert.strictEqual(snapC.inlineCache, eC, 'snapC inlineCache should remain');

// 失效 C 后总字节归零
invalidateColCache(qaC);
st = getInlineCacheStats();
assert.equal(st.entries, 0);
assert.equal(st.totalBytes, 0);
assert.equal(snapC.inlineCache, undefined);
invalidateColCache(qaA);
invalidateColCache(qaB);
`;

  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    cwd: REPO,
    env: {
      ...process.env,
      VIBE_LEARNING_HOME: vlHome,
      VIBE_LEARNING_DREAM: 'off',
      VIBE_LEARNING_INLINE_CACHE_MAX_BYTES: '60000', // 仅够容纳 1 个 ~40 KB 主题
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (c) => { out += c; });
  child.stderr.on('data', (c) => { out += c; });
  const code = await new Promise((resolve) => child.once('exit', resolve));
  assert.equal(code, 0, `LRU eviction subprocess failed:\n${out}`);
});

test('连续 GET /:slug/ 请求每次生成严格不同的 16 字节 CSP nonce，保留安全头且 br/gzip 解压一致', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-seg-http-'));
  const vlHome = path.join(tmp, 'home');
  seedTopic(vlHome, 'nonce-demo', { qaCount: 15, bodyPad: '并发安全与压缩测试内容。'.repeat(50) });

  const port = await getFreePort();
  const child = spawn(process.execPath, [SERVE, 'run'], {
    cwd: REPO,
    env: {
      ...process.env,
      VIBE_LEARNING_HOME: vlHome,
      VIBE_LEARNING_PORT: String(port),
      VIBE_LEARNING_DREAM: 'off',
    },
    stdio: 'ignore',
  });
  t.after(async () => {
    child.kill('SIGTERM');
    await Promise.race([new Promise((r) => child.once('exit', r)), sleep(2000).then(() => child.kill('SIGKILL'))]);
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

  const r1 = await sendRaw(port, 'GET', '/nonce-demo/', { 'Accept-Encoding': 'br, gzip' });
  const r2 = await sendRaw(port, 'GET', '/nonce-demo/', { 'Accept-Encoding': 'br, gzip' });
  const rGz = await sendRaw(port, 'GET', '/nonce-demo/', { 'Accept-Encoding': 'gzip' });
  const rPlain = await sendRaw(port, 'GET', '/nonce-demo/');

  const nonces = new Set();
  const normalizedBodies = [];
  for (const [label, r, expectedEnc] of [
    ['br#1', r1, 'br'],
    ['br#2', r2, 'br'],
    ['gzip', rGz, 'gzip'],
    ['plain', rPlain, undefined],
  ]) {
    assert.equal(r.status, 200, label);
    assert.equal(r.headers['content-encoding'], expectedEnc, `${label} encoding`);
    assert.equal(r.headers['cache-control'], 'no-store', `${label} cache-control`);
    assert.equal(r.headers['x-content-type-options'], 'nosniff', `${label} nosniff`);
    assert.equal(r.headers.vary, 'Accept-Encoding', `${label} vary`);
    assert.equal(r.headers['x-frame-options'], 'SAMEORIGIN', `${label} x-frame-options`);
    assert.equal(Number(r.headers['content-length']), r.raw.length, `${label} content-length`);

    const csp = String(r.headers['content-security-policy'] || '');
    assert.match(csp, /frame-ancestors 'self'/);
    const m = csp.match(/'nonce-([^']+)'/);
    assert.ok(m, `${label} CSP has nonce`);
    const nonce = m[1];
    assert.equal(Buffer.from(nonce, 'base64').length, 16, `${label} nonce must be 16 random bytes`);
    assert.equal(nonces.has(nonce), false, `${label} nonce must be unique per request`);
    nonces.add(nonce);

    const html = decodeBody(r).toString('utf8');
    const scriptNonces = [...html.matchAll(/<script nonce="([^"]+)">/g)].map((x) => x[1]);
    assert.deepEqual(scriptNonces, [nonce, nonce], `${label} both <script> tags must match CSP nonce`);
    assert.equal(/^<script>$/gm.test(html), false, `${label} must not contain bare <script>`);

    normalizedBodies.push(html.replaceAll(nonce, 'NONCE'));
  }

  for (let i = 1; i < normalizedBodies.length; i++) {
    assert.equal(normalizedBodies[i], normalizedBodies[0], 'all encodings must decode to identical HTML');
  }
});

test('sendCompressedSegments：HEAD、小载荷与客户端提前断开安全处理', async () => {
  const segs = [Buffer.from('hello '), Buffer.from('world!'.repeat(300))];
  const totalBytes = segs.reduce((s, b) => s + b.length, 0);

  // HEAD 请求同步返回、不触发压缩且不设 Content-Length
  let headHeaders = null;
  let headEnded = false;
  const headRes = {
    req: { method: 'HEAD', headers: { 'accept-encoding': 'br, gzip' } },
    destroyed: false,
    writableEnded: false,
    headersSent: false,
    writeHead(_c, h) { headHeaders = h; this.headersSent = true; },
    end() { headEnded = true; this.writableEnded = true; },
  };
  const ret = sendCompressedSegments(headRes, 200, { 'Content-Type': 'text/html; charset=utf-8' }, segs, totalBytes);
  assert.equal(ret, undefined);
  assert.equal(headEnded, true);
  assert.equal(headHeaders['Content-Encoding'], 'br');
  assert.equal(headHeaders['Content-Length'], undefined);

  // 小载荷直出不压缩
  const smallSegs = [Buffer.from('<p>'), Buffer.from('hi'), Buffer.from('</p>')];
  const smallTotal = smallSegs.reduce((s, b) => s + b.length, 0);
  const smallOut = [];
  let smallHeaders = null;
  const smallRes = {
    req: { method: 'GET', headers: { 'accept-encoding': 'br, gzip' } },
    destroyed: false,
    writableEnded: false,
    headersSent: false,
    writeHead(_c, h) { smallHeaders = h; this.headersSent = true; },
    write(c) { smallOut.push(Buffer.from(c)); },
    end(c) { if (c) smallOut.push(Buffer.from(c)); this.writableEnded = true; },
  };
  sendCompressedSegments(smallRes, 200, { 'Content-Type': 'text/html; charset=utf-8' }, smallSegs, smallTotal);
  assert.equal(smallHeaders['Content-Encoding'], undefined);
  assert.equal(smallHeaders['Content-Length'], smallTotal);
  assert.equal(Buffer.concat(smallOut).toString('utf8'), '<p>hi</p>');

  // 客户端在压缩完成前触发 close 事件：不写入响应且不抛异常
  let closeCb = null;
  let wrote = false;
  const closedRes = {
    req: { method: 'GET', headers: { 'accept-encoding': 'br' } },
    destroyed: false,
    writableEnded: false,
    headersSent: false,
    once(ev, cb) { if (ev === 'close') closeCb = cb; },
    off() {},
    writeHead() { wrote = true; },
    write() { wrote = true; },
    end() { wrote = true; },
  };
  const pending = sendCompressedSegments(closedRes, 200, { 'Content-Type': 'text/html; charset=utf-8' }, segs, totalBytes);
  closedRes.destroyed = true;
  if (closeCb) closeCb();
  await pending;
  assert.equal(wrote, false);
});
