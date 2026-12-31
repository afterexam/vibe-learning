// HTTP 协商压缩（node:zlib br/gzip）与 /_vendor ETag / 304 协商回归测试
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
import { pickEncoding, variantEtag, compressBufferAsync, sendCompressed } from '../access.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve) => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => resolve(port));
  });
});

function writeJson(f, obj) {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(obj, null, 2));
}

function sendRaw(port, method, urlPath, headers = {}, body = '') {
  return new Promise((resolve, reject) => {
    const bodyBuf = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
    const reqHeaders = { Host: `127.0.0.1:${port}`, ...headers };
    if (bodyBuf.length) reqHeaders['Content-Length'] = bodyBuf.length;
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers: reqHeaders }, (res) => {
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
    req.end(bodyBuf.length ? bodyBuf : undefined);
  });
}

function decodeBody(res) {
  const enc = res.headers['content-encoding'];
  if (enc === 'br') return zlib.brotliDecompressSync(res.raw);
  if (enc === 'gzip') return zlib.gunzipSync(res.raw);
  return res.raw;
}

async function startServer(t, opts = {}) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vl-compress-')));
  const root = path.join(tmp, 'data');
  const bin = path.join(tmp, 'bin');
  const now = new Date().toISOString();

  // 构造超过 1024 B 的首页/画像/问答数据，覆盖各类 JSON 压缩路径
  const longText = '微积分与线性代数核心直觉：' + '变化率、累积量、特征方向与正交分解。'.repeat(opts.longRepeat ?? 40);
  writeJson(path.join(root, 'learner-profile.json'), {
    v: 2,
    at: now,
    mode: 'deep',
    from: ['t1'],
    general: longText,
    subjects: { 数学: longText, 物理: longText },
  });
  writeJson(path.join(root, 't1', 'topic.json'), {
    slug: 't1',
    title: '微积分与压缩回归测试项目',
    mode: 'deep',
    at: now,
    brief: longText,
    dream: {
      at: now,
      mode: 'deep',
      qaCount: 1,
      qaIds: ['q1'],
      left: 0,
      digest: { subject: '数学', text: longText },
      points: [
        { id: 'p1', name: '导数', level: '已掌握', why: longText, qa: ['q1'], at: now },
        { id: 'p2', name: '积分', level: '大概懂', why: longText, qa: ['q1'], at: now },
      ],
    },
  });
  for (let i = 2; i <= 12; i++) {
    writeJson(path.join(root, `t${i}`, 'topic.json'), {
      slug: `t${i}`,
      title: `压缩测试专题 ${i}：深入理解数学与物理直观模型`,
      mode: 'deep',
      at: now,
      brief: '底稿',
    });
  }
  writeJson(path.join(root, 't1', 'data', 'qa', 'q1.json'), {
    id: 'q1',
    q: '什么是导数与积分的互逆关系？',
    at: now,
    thread: 'th1',
    blocks: [{ t: 'text', md: longText.repeat(3) }],
  });

  // 假 claude 可执行文件用于验证 POST /t1/api/ask 流式 NDJSON 不被压缩
  fs.mkdirSync(bin, { recursive: true });
  const fakeClaude = path.join(bin, 'claude');
  fs.writeFileSync(fakeClaude, `#!${process.execPath}
process.stdin.resume();
process.stdin.on('end', () => {
  console.log(JSON.stringify({ type: 'result', subtype: 'success', result: JSON.stringify({ t: 'text', md: ${JSON.stringify(longText)} }) }));
});
`);
  fs.chmodSync(fakeClaude, 0o755);

  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const nodeArgs = [];
  if (opts.preload) nodeArgs.push('--import', pathToFileURL(opts.preload).href);
  nodeArgs.push(path.join(REPO, 'serve.mjs'), 'run');
  let stderr = '';
  const child = spawn(process.execPath, nodeArgs, {
    cwd: REPO,
    env: {
      ...process.env,
      PATH: bin + path.delimiter + process.env.PATH,
      VIBE_LEARNING_HOME: root,
      VIBE_LEARNING_PORT: String(port),
      VIBE_LEARNING_DREAM: 'off',
      VIBE_LEARNING_AGENT: 'claude',
      ...(opts.extraEnv || {}),
    },
    stdio: opts.captureStderr ? ['ignore', 'ignore', 'pipe'] : 'ignore',
  });
  if (opts.captureStderr && child.stderr) {
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
  }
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
  return { port, origin, root, tmp, getStderr: () => stderr };
}

test('pickEncoding 与 variantEtag 遵循 RFC 9110 协商规则', () => {
  assert.equal(pickEncoding('br, gzip'), 'br');
  assert.equal(pickEncoding('gzip, br'), 'br');
  assert.equal(pickEncoding('gzip, deflate'), 'gzip');
  assert.equal(pickEncoding('br;q=0, gzip;q=1'), 'gzip');
  assert.equal(pickEncoding('br;q=0, *;q=1'), 'gzip');
  assert.equal(pickEncoding('br;q=0.5, gzip;q=0.9'), 'gzip');
  assert.equal(pickEncoding('br;q=0.8, gzip;q=0.8'), 'br');
  assert.equal(pickEncoding('br;q=0'), '');
  assert.equal(pickEncoding('deflate, zstd'), '');
  assert.equal(pickEncoding('*;q=0'), '');
  assert.equal(pickEncoding(''), '');
  assert.equal(pickEncoding(undefined), '');

  assert.equal(variantEtag('"abc"', 'br'), '"abc-br"');
  assert.equal(variantEtag('"abc"', 'gzip'), '"abc-gzip"');
  assert.equal(variantEtag('"abc"', ''), '"abc"');
});

test('HTML 页面（学习页、首页、画像页）按 Accept-Encoding 协商压缩并保留安全头', async (t) => {
  const s = await startServer(t);
  const stripNonce = (html) => html.replace(/nonce="[^"]+"/g, 'nonce="NONCE"');

  for (const route of ['/', '/t1/', '/_profile/']) {
    const plain = await sendRaw(s.port, 'GET', route);
    assert.equal(plain.status, 200, route);
    assert.equal(plain.headers['content-encoding'], undefined, `${route} without Accept-Encoding`);
    assert.equal(plain.headers.vary, 'Accept-Encoding', `${route} Vary header`);
    assert.equal(plain.headers['cache-control'], 'no-store');
    assert.match(plain.headers['content-security-policy'], /nonce-[^']+/);

    const stripDynamic = (html, expectedEnc) => {
      let out = stripNonce(html);
      if (route === '/' || route === '/_profile/') {
        const m = out.match(/"etag":"\\"(.*?)\\""/);
        assert.ok(m, `${route} SSR HTML should embed variant etag`);
        if (expectedEnc) {
          assert.ok(m[1].endsWith(`-${expectedEnc}`), `${route} ${expectedEnc} SSR etag should end with -${expectedEnc}: ${m[1]}`);
          out = out.replace(m[0], `"etag":"\\"${m[1].slice(0, -(expectedEnc.length + 1))}\\""`);
        }
      }
      return out;
    };

    const br = await sendRaw(s.port, 'GET', route, { 'Accept-Encoding': 'br, gzip' });
    assert.equal(br.status, 200);
    assert.equal(br.headers['content-encoding'], 'br', `${route} prefers br`);
    assert.equal(br.headers.vary, 'Accept-Encoding');
    assert.equal(Number(br.headers['content-length']), br.raw.length);
    assert.equal(stripDynamic(decodeBody(br).toString('utf8'), 'br'), stripDynamic(plain.raw.toString('utf8'), ''), `${route} br body parity`);

    const gz = await sendRaw(s.port, 'GET', route, { 'Accept-Encoding': 'gzip' });
    assert.equal(gz.status, 200);
    assert.equal(gz.headers['content-encoding'], 'gzip', `${route} falls back to gzip`);
    assert.equal(gz.headers.vary, 'Accept-Encoding');
    assert.equal(Number(gz.headers['content-length']), gz.raw.length);
    assert.equal(stripDynamic(decodeBody(gz).toString('utf8'), 'gzip'), stripDynamic(plain.raw.toString('utf8'), ''), `${route} gzip body parity`);

    const brDisabled = await sendRaw(s.port, 'GET', route, { 'Accept-Encoding': 'br;q=0, gzip;q=1' });
    assert.equal(brDisabled.headers['content-encoding'], 'gzip', `${route} respects br;q=0`);

    const noSupported = await sendRaw(s.port, 'GET', route, { 'Accept-Encoding': 'br;q=0' });
    assert.equal(noSupported.headers['content-encoding'], undefined, `${route} skips unsupported encoding`);
    assert.equal(noSupported.headers.vary, 'Accept-Encoding');

    // 体积收缩断言
    assert.ok(br.raw.length < plain.raw.length * 0.45, `${route} br (${br.raw.length} B) should shrink well below plain (${plain.raw.length} B)`);
    assert.ok(gz.raw.length < plain.raw.length * 0.45, `${route} gzip (${gz.raw.length} B) should shrink well below plain (${plain.raw.length} B)`);
  }
});

test('JSON 接口：小载荷跳过压缩，大载荷与快照接口启用压缩、Vary 与编码区分 ETag/304', async (t) => {
  const s = await startServer(t);

  // 小载荷 /__vl (< 1024 B) 跳过压缩，保留 Vary
  const ping = await sendRaw(s.port, 'GET', '/__vl', { 'Accept-Encoding': 'br, gzip' });
  assert.equal(ping.status, 200);
  assert.equal(ping.headers['content-encoding'], undefined, 'small payload skips compression');
  assert.equal(ping.headers.vary, 'Accept-Encoding');
  assert.equal(JSON.parse(ping.raw.toString('utf8')).app, 'vibe-learning');

  // json() 大载荷：/t1/api/col?col=qa
  const colPlain = await sendRaw(s.port, 'GET', '/t1/api/col?col=qa');
  const colBr = await sendRaw(s.port, 'GET', '/t1/api/col?col=qa', { 'Accept-Encoding': 'br, gzip' });
  const colGz = await sendRaw(s.port, 'GET', '/t1/api/col?col=qa', { 'Accept-Encoding': 'gzip' });
  assert.equal(colPlain.headers['content-encoding'], undefined);
  assert.equal(colBr.headers['content-encoding'], 'br');
  assert.equal(colGz.headers['content-encoding'], 'gzip');
  assert.equal(colBr.headers.vary, 'Accept-Encoding');
  assert.deepEqual(JSON.parse(decodeBody(colBr).toString('utf8')), JSON.parse(colPlain.raw.toString('utf8')));
  assert.deepEqual(JSON.parse(decodeBody(colGz).toString('utf8')), JSON.parse(colPlain.raw.toString('utf8')));
  assert.ok(colBr.raw.length < colPlain.raw.length * 0.5, 'large json() response shrinks with br');

  // 快照接口 /api/home 与 /api/profile：按编码区分 ETag 且支持 304 + Vary
  for (const endpoint of ['/api/home', '/api/profile']) {
    const rPlain = await sendRaw(s.port, 'GET', endpoint);
    const rBr = await sendRaw(s.port, 'GET', endpoint, { 'Accept-Encoding': 'br, gzip' });
    const rGz = await sendRaw(s.port, 'GET', endpoint, { 'Accept-Encoding': 'gzip' });

    assert.equal(rPlain.status, 200);
    assert.equal(rPlain.headers['content-encoding'], undefined);
    assert.equal(rPlain.headers.vary, 'Accept-Encoding');
    assert.equal(rBr.headers['content-encoding'], 'br');
    assert.equal(rBr.headers.vary, 'Accept-Encoding');
    assert.equal(rGz.headers['content-encoding'], 'gzip');
    assert.equal(rGz.headers.vary, 'Accept-Encoding');

    const ePlain = rPlain.headers.etag;
    const eBr = rBr.headers.etag;
    const eGz = rGz.headers.etag;
    assert.ok(eBr.endsWith('-br"'), `${endpoint} br ETag has -br suffix: ${eBr}`);
    assert.ok(eGz.endsWith('-gzip"'), `${endpoint} gzip ETag has -gzip suffix: ${eGz}`);
    assert.notEqual(ePlain, eBr);
    assert.notEqual(eBr, eGz);

    assert.deepEqual(JSON.parse(decodeBody(rBr).toString('utf8')), JSON.parse(rPlain.raw.toString('utf8')));
    assert.deepEqual(JSON.parse(decodeBody(rGz).toString('utf8')), JSON.parse(rPlain.raw.toString('utf8')));
    assert.ok(rBr.raw.length < rPlain.raw.length * 0.6, `${endpoint} br shrinks payload`);

    // 304 协商：同编码命中 304 且无响应体/Content-Length
    const r304 = await sendRaw(s.port, 'GET', endpoint, { 'Accept-Encoding': 'br, gzip', 'If-None-Match': eBr });
    assert.equal(r304.status, 304);
    assert.equal(r304.headers.etag, eBr);
    assert.equal(r304.headers.vary, 'Accept-Encoding');
    assert.equal(r304.headers['content-length'], undefined, `${endpoint} 304 omits Content-Length`);
    assert.equal(r304.raw.length, 0);

    // 跨编码不误判 304
    const rMismatch = await sendRaw(s.port, 'GET', endpoint, { 'Accept-Encoding': 'gzip', 'If-None-Match': eBr });
    assert.equal(rMismatch.status, 200);
    assert.equal(rMismatch.headers['content-encoding'], 'gzip');
    assert.equal(rMismatch.headers.etag, eGz);
  }
});

test('/_vendor/vl-* 支持强 ETag、304 协商、编码压缩与文件变更失效刷新', async (t) => {
  const s = await startServer(t);
  const diskBytes = fs.readFileSync(path.join(REPO, 'vendor', 'vl-svg.js'));

  const rPlain = await sendRaw(s.port, 'GET', '/_vendor/vl-svg.js');
  const rBr = await sendRaw(s.port, 'GET', '/_vendor/vl-svg.js', { 'Accept-Encoding': 'br, gzip' });
  const rGz = await sendRaw(s.port, 'GET', '/_vendor/vl-svg.js', { 'Accept-Encoding': 'gzip' });

  assert.equal(rPlain.status, 200);
  assert.equal(rPlain.headers['cache-control'], 'no-cache');
  assert.equal(rPlain.headers['x-content-type-options'], 'nosniff');
  assert.equal(rPlain.headers.vary, 'Accept-Encoding');
  assert.equal(rPlain.headers['content-encoding'], undefined);
  assert.deepEqual(rPlain.raw, diskBytes);

  assert.equal(rBr.status, 200);
  assert.equal(rBr.headers['content-encoding'], 'br');
  assert.equal(rBr.headers.vary, 'Accept-Encoding');
  assert.ok(rBr.headers.etag.endsWith('-br"'));
  assert.deepEqual(decodeBody(rBr), diskBytes);
  assert.ok(rBr.raw.length < diskBytes.length * 0.5, 'vl-svg.js br shrinks size');

  assert.equal(rGz.status, 200);
  assert.equal(rGz.headers['content-encoding'], 'gzip');
  assert.ok(rGz.headers.etag.endsWith('-gzip"'));
  assert.deepEqual(decodeBody(rGz), diskBytes);

  // If-None-Match 命中 304
  const r304 = await sendRaw(s.port, 'GET', '/_vendor/vl-svg.js', {
    'Accept-Encoding': 'br, gzip',
    'If-None-Match': rBr.headers.etag,
  });
  assert.equal(r304.status, 304);
  assert.equal(r304.headers.etag, rBr.headers.etag);
  assert.equal(r304.headers['cache-control'], 'no-cache');
  assert.equal(r304.headers.vary, 'Accept-Encoding');
  assert.equal(r304.headers['x-content-type-options'], 'nosniff');
  assert.equal(r304.headers['content-length'], undefined);
  assert.equal(r304.raw.length, 0);

  // 文件内容/mtime 变更后 ETag 自动失效刷新
  const tmpName = `vl-test-etag-${process.pid}-${Date.now()}.js`;
  const tmpFile = path.join(REPO, 'vendor', tmpName);
  const v1 = '// version 1\n' + 'const x = 1234567890;\n'.repeat(80);
  const v2 = '// version 2 updated\n' + 'const y = 9876543210;\n'.repeat(85);
  fs.writeFileSync(tmpFile, v1, 'utf8');
  t.after(() => { try { fs.unlinkSync(tmpFile); } catch { /* cleaned */ } });

  const first = await sendRaw(s.port, 'GET', '/_vendor/' + tmpName, { 'Accept-Encoding': 'br, gzip' });
  assert.equal(first.status, 200);
  assert.equal(first.headers['content-encoding'], 'br');
  assert.equal(decodeBody(first).toString('utf8'), v1);

  const hit304 = await sendRaw(s.port, 'GET', '/_vendor/' + tmpName, {
    'Accept-Encoding': 'br, gzip',
    'If-None-Match': first.headers.etag,
  });
  assert.equal(hit304.status, 304);

  fs.writeFileSync(tmpFile, v2, 'utf8');
  const future = new Date(Date.now() + 2000);
  fs.utimesSync(tmpFile, future, future);

  const second = await sendRaw(s.port, 'GET', '/_vendor/' + tmpName, {
    'Accept-Encoding': 'br, gzip',
    'If-None-Match': first.headers.etag,
  });
  assert.equal(second.status, 200, 'modified vendor file invalidates ETag');
  assert.notEqual(second.headers.etag, first.headers.etag);
  assert.equal(decodeBody(second).toString('utf8'), v2);
});

test('排除项：.woff2 字体与 application/x-ndjson 流式响应不启用压缩', async (t) => {
  const s = await startServer(t);

  // 1. .woff2 字体不压缩且不设 Vary，但支持 ETag / 304
  const fontDir = path.join(REPO, 'vendor', 'katex', 'fonts');
  const woff2Name = fs.readdirSync(fontDir).find((f) => f.endsWith('.woff2'));
  assert.ok(woff2Name, 'expected at least one .woff2 font in vendor/katex/fonts');
  const fontBytes = fs.readFileSync(path.join(fontDir, woff2Name));

  const fontRes = await sendRaw(s.port, 'GET', `/_vendor/katex/fonts/${woff2Name}`, { 'Accept-Encoding': 'br, gzip' });
  assert.equal(fontRes.status, 200);
  assert.equal(fontRes.headers['content-type'], 'font/woff2');
  assert.equal(fontRes.headers['content-encoding'], undefined, '.woff2 must not be compressed');
  assert.equal(fontRes.headers.vary, undefined, '.woff2 must not set Vary: Accept-Encoding');
  assert.ok(fontRes.headers.etag && !fontRes.headers.etag.endsWith('-br"'));
  assert.deepEqual(fontRes.raw, fontBytes);

  const font304 = await sendRaw(s.port, 'GET', `/_vendor/katex/fonts/${woff2Name}`, {
    'Accept-Encoding': 'br, gzip',
    'If-None-Match': fontRes.headers.etag,
  });
  assert.equal(font304.status, 304);
  assert.equal(font304.raw.length, 0);

  // 2. application/x-ndjson 流式问答不压缩
  const askRes = await sendRaw(
    s.port,
    'POST',
    '/t1/api/ask',
    {
      Origin: s.origin,
      'Content-Type': 'application/json',
      'Accept-Encoding': 'br, gzip',
    },
    JSON.stringify({ turns: [{ role: 'user', content: '解释导数' }], tools: false }),
  );
  assert.equal(askRes.status, 200);
  assert.match(String(askRes.headers['content-type']), /^application\/x-ndjson/);
  assert.equal(askRes.headers['content-encoding'], undefined, 'streaming NDJSON must not be compressed');
  const lines = askRes.raw.toString('utf8').trim().split('\n').filter(Boolean);
  assert.ok(lines.length >= 1, 'NDJSON stream returned at least one JSON line');
  for (const line of lines) assert.doesNotThrow(() => JSON.parse(line));
});

function createZlibSpyPreload(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vl-zspy-')));
  const logFile = path.join(dir, 'zlib.log');
  const preload = path.join(dir, 'spy.mjs');
  fs.writeFileSync(preload, `
import fs from 'node:fs';
import zlib from 'node:zlib';

const logFile = process.env.VL_ZLIB_LOG;
const delayMs = Number(process.env.VL_ZLIB_DELAY_MS || 0);
const failOnceFile = process.env.VL_ZLIB_FAIL_ONCE_FILE;
const record = (name) => { if (logFile) fs.appendFileSync(logFile, name + '\\n'); };
const shouldFailOnce = () => {
  if (!failOnceFile || !fs.existsSync(failOnceFile)) return false;
  try { fs.unlinkSync(failOnceFile); return true; } catch { return false; }
};

const origBr = zlib.brotliCompress;
const origGz = zlib.gzip;
const origBrSync = zlib.brotliCompressSync;
const origGzSync = zlib.gzipSync;
const origCreateBr = zlib.createBrotliCompress;
const origCreateGz = zlib.createGzip;

zlib.brotliCompress = function wrappedBr(buf, opts, cb) {
  record('br');
  const done = typeof opts === 'function' ? opts : cb;
  const run = () => {
    if (shouldFailOnce()) return done(new Error('injected brotli error'));
    return typeof opts === 'function' ? origBr.call(this, buf, done) : origBr.call(this, buf, opts, done);
  };
  if (delayMs > 0) setTimeout(run, delayMs);
  else run();
};
zlib.gzip = function wrappedGz(buf, opts, cb) {
  record('gzip');
  const done = typeof opts === 'function' ? opts : cb;
  const run = () => (typeof opts === 'function' ? origGz.call(this, buf, done) : origGz.call(this, buf, opts, done));
  if (delayMs > 0) setTimeout(run, delayMs);
  else run();
};
Object.defineProperty(zlib, 'createBrotliCompress', {
  configurable: true,
  enumerable: true,
  writable: true,
  value: function wrappedCreateBr(opts) {
    record('br');
    const stream = origCreateBr.call(this, opts);
    if (shouldFailOnce()) {
      const origEnd = stream.end.bind(stream);
      stream.end = (...args) => {
        process.nextTick(() => stream.destroy(new Error('injected brotli error')));
        return origEnd(...args);
      };
      return stream;
    }
    if (delayMs > 0) {
      const origEnd = stream.end.bind(stream);
      stream.end = (...args) => {
        setTimeout(() => { if (!stream.destroyed) origEnd(...args); }, delayMs);
        return stream;
      };
    }
    return stream;
  },
});
Object.defineProperty(zlib, 'createGzip', {
  configurable: true,
  enumerable: true,
  writable: true,
  value: function wrappedCreateGz(opts) {
    record('gzip');
    const stream = origCreateGz.call(this, opts);
    if (delayMs > 0) {
      const origEnd = stream.end.bind(stream);
      stream.end = (...args) => {
        setTimeout(() => { if (!stream.destroyed) origEnd(...args); }, delayMs);
        return stream;
      };
    }
    return stream;
  },
});
zlib.brotliCompressSync = function wrappedBrSync(...args) {
  record('brSync');
  return origBrSync.apply(this, args);
};
zlib.gzipSync = function wrappedGzSync(...args) {
  record('gzipSync');
  return origGzSync.apply(this, args);
};
`);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const readCounts = () => {
    const counts = { br: 0, gzip: 0, brSync: 0, gzipSync: 0 };
    if (!fs.existsSync(logFile)) return counts;
    for (const line of fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean)) {
      counts[line] = (counts[line] || 0) + 1;
    }
    return counts;
  };
  const reset = () => { if (fs.existsSync(logFile)) fs.writeFileSync(logFile, ''); };
  const failOnceFile = path.join(dir, 'fail-once');
  const armFailOnce = () => fs.writeFileSync(failOnceFile, '1');
  return { preload, logFile, failOnceFile, armFailOnce, readCounts, reset };
}

test('compressBufferAsync 与 sendCompressed：HEAD 跳过压缩、小载荷直出、大载荷异步压缩', async () => {
  const payload = Buffer.from('异步压缩单元测试数据：'.repeat(200), 'utf8');
  const brBuf = await compressBufferAsync(payload, 'br');
  const gzBuf = await compressBufferAsync(payload, 'gzip');
  assert.deepEqual(zlib.brotliDecompressSync(brBuf), payload);
  assert.deepEqual(zlib.gunzipSync(gzBuf), payload);
  assert.strictEqual(await compressBufferAsync(payload, ''), payload);

  // HEAD 请求同步返回、不触发压缩、保留 Vary 与 Content-Encoding 且不设 Content-Length
  let headCode = 0;
  let headHeaders = null;
  let headEnded = false;
  let headBody;
  const headRes = {
    req: { method: 'HEAD', headers: { 'accept-encoding': 'br, gzip' } },
    destroyed: false,
    writableEnded: false,
    headersSent: false,
    writeHead(code, h) { headCode = code; headHeaders = h; this.headersSent = true; },
    end(b) { headEnded = true; headBody = b; this.writableEnded = true; },
  };
  const headRet = sendCompressed(headRes, 200, { 'Content-Type': 'text/html; charset=utf-8' }, payload);
  assert.equal(headRet, undefined, 'HEAD returns synchronously without Promise');
  assert.equal(headCode, 200);
  assert.equal(headEnded, true);
  assert.equal(headBody, undefined);
  assert.equal(headHeaders.Vary, 'Accept-Encoding');
  assert.equal(headHeaders['Content-Encoding'], 'br');
  assert.equal(headHeaders['Content-Length'], undefined);

  // 客户端在压缩完成前已断开：不调用 writeHead/end，不抛异常
  let wroteAfterDestroy = false;
  const destroyedRes = {
    req: { method: 'GET', headers: { 'accept-encoding': 'br' } },
    destroyed: false,
    writableEnded: false,
    headersSent: false,
    writeHead() { wroteAfterDestroy = true; },
    end() { wroteAfterDestroy = true; },
  };
  const pending = sendCompressed(destroyedRes, 200, { 'Content-Type': 'text/plain' }, payload);
  assert.ok(pending && typeof pending.then === 'function', 'async compression returns Promise');
  destroyedRes.destroyed = true;
  await pending;
  assert.equal(wroteAfterDestroy, false, 'does not write to destroyed response');
});

test('HEAD 请求不触发压缩且响应头正确', async (t) => {
  const spy = createZlibSpyPreload(t);
  const s = await startServer(t, {
    preload: spy.preload,
    extraEnv: { VL_ZLIB_LOG: spy.logFile },
  });
  spy.reset();

  const res = await sendRaw(s.port, 'HEAD', '/', {
    Origin: s.origin,
    'Content-Type': 'application/json',
    'Accept-Encoding': 'br, gzip',
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.vary, 'Accept-Encoding');
  assert.equal(res.headers['content-encoding'], 'br');
  assert.equal(res.headers['content-length'], undefined);
  assert.equal(res.raw.length, 0);

  const counts = spy.readCounts();
  assert.equal(counts.br, 0, 'HEAD must not trigger async brotli');
  assert.equal(counts.gzip, 0, 'HEAD must not trigger async gzip');
  assert.equal(counts.brSync, 0, 'HEAD must not trigger sync brotli');
  assert.equal(counts.gzipSync, 0, 'HEAD must not trigger sync gzip');
});

test('并发冷请求 /api/home 与 /_vendor/vl-svg.js 仅执行一次压缩且返回一致 ETag 与内容', async (t) => {
  const spy = createZlibSpyPreload(t);
  const s = await startServer(t, {
    preload: spy.preload,
    extraEnv: { VL_ZLIB_LOG: spy.logFile, VL_ZLIB_DELAY_MS: '50' },
  });
  spy.reset();

  // 并发冷请求 /api/home（br）
  const homeResponses = await Promise.all(
    Array.from({ length: 8 }, () => sendRaw(s.port, 'GET', '/api/home', { 'Accept-Encoding': 'br, gzip' })),
  );
  const homeEtags = new Set(homeResponses.map((r) => r.headers.etag));
  assert.equal(homeEtags.size, 1, 'all concurrent /api/home responses share identical ETag');
  const firstHomeBody = decodeBody(homeResponses[0]).toString('utf8');
  for (const r of homeResponses) {
    assert.equal(r.status, 200);
    assert.equal(r.headers['content-encoding'], 'br');
    assert.equal(r.headers.vary, 'Accept-Encoding');
    assert.equal(decodeBody(r).toString('utf8'), firstHomeBody);
  }
  let counts = spy.readCounts();
  assert.equal(counts.br, 1, `expected single-flight /api/home br compression count=1, got ${counts.br}`);
  assert.equal(counts.brSync, 0);
  assert.equal(counts.gzipSync, 0);

  // 并发冷请求 /_vendor/vl-svg.js（br + gzip 分别去重）
  spy.reset();
  const diskBytes = fs.readFileSync(path.join(REPO, 'vendor', 'vl-svg.js'));
  const [vendorBr, vendorGz] = await Promise.all([
    Promise.all(Array.from({ length: 8 }, () => sendRaw(s.port, 'GET', '/_vendor/vl-svg.js', { 'Accept-Encoding': 'br, gzip' }))),
    Promise.all(Array.from({ length: 8 }, () => sendRaw(s.port, 'GET', '/_vendor/vl-svg.js', { 'Accept-Encoding': 'gzip' }))),
  ]);
  const brEtags = new Set(vendorBr.map((r) => r.headers.etag));
  const gzEtags = new Set(vendorGz.map((r) => r.headers.etag));
  assert.equal(brEtags.size, 1, 'all concurrent /_vendor/vl-svg.js br responses share ETag');
  assert.equal(gzEtags.size, 1, 'all concurrent /_vendor/vl-svg.js gzip responses share ETag');
  for (const r of vendorBr) {
    assert.equal(r.status, 200);
    assert.equal(r.headers['content-encoding'], 'br');
    assert.deepEqual(decodeBody(r), diskBytes);
  }
  for (const r of vendorGz) {
    assert.equal(r.status, 200);
    assert.equal(r.headers['content-encoding'], 'gzip');
    assert.deepEqual(decodeBody(r), diskBytes);
  }
  counts = spy.readCounts();
  assert.equal(counts.br, 1, `expected single-flight vendor br compression count=1, got ${counts.br}`);
  assert.equal(counts.gzip, 1, `expected single-flight vendor gzip compression count=1, got ${counts.gzip}`);
  assert.equal(counts.brSync, 0);
  assert.equal(counts.gzipSync, 0);
});

test('并发大响应压缩不阻塞轻量 /__vl 探针，且客户端提前断开不抛未捕获异常', async (t) => {
  const spy = createZlibSpyPreload(t);
  const s = await startServer(t, {
    preload: spy.preload,
    extraEnv: { VL_ZLIB_LOG: spy.logFile, VL_ZLIB_DELAY_MS: '80' },
    longRepeat: 250,
    captureStderr: true,
  });
  spy.reset();

  // 1. 并发发起大 HTML/JSON 压缩请求的同时探测 /__vl
  const heavy = [
    sendRaw(s.port, 'GET', '/t1/', { 'Accept-Encoding': 'br, gzip' }),
    sendRaw(s.port, 'GET', '/t1/', { 'Accept-Encoding': 'br, gzip' }),
    sendRaw(s.port, 'GET', '/t1/api/col?col=qa', { 'Accept-Encoding': 'br, gzip' }),
  ];
  await sleep(10);
  const probeTimes = [];
  for (let i = 0; i < 4; i++) {
    const t0 = performance.now();
    const p = await sendRaw(s.port, 'GET', '/__vl', { 'Accept-Encoding': 'br, gzip' });
    probeTimes.push(performance.now() - t0);
    assert.equal(p.status, 200);
    assert.equal(p.headers['content-encoding'], undefined);
  }
  const heavyRes = await Promise.all(heavy);
  for (const r of heavyRes) {
    assert.equal(r.status, 200);
    assert.equal(r.headers['content-encoding'], 'br');
  }
  const maxProbeMs = Math.max(...probeTimes);
  assert.ok(maxProbeMs < 60, `expected /__vl probes to stay non-blocked (< 60ms), got max ${maxProbeMs.toFixed(1)}ms`);

  // 2. 客户端在异步压缩进行中提前断开连接，服务端不抛未捕获异常且仍可正常响应
  await new Promise((resolve) => {
    const req = http.request({
      host: '127.0.0.1',
      port: s.port,
      method: 'GET',
      path: '/t1/',
      headers: { Host: `127.0.0.1:${s.port}`, 'Accept-Encoding': 'br, gzip' },
    });
    req.on('error', () => { /* expected ECONNRESET after client destroy */ });
    req.end();
    setTimeout(() => {
      req.destroy();
      resolve();
    }, 15);
  });
  await sleep(120);
  const after = await sendRaw(s.port, 'GET', '/__vl');
  assert.equal(after.status, 200);
  assert.equal(s.getStderr(), '', `expected no uncaught errors on stderr, got: ${s.getStderr()}`);
  const counts = spy.readCounts();
  assert.equal(counts.brSync, 0, 'no sync brotli used');
  assert.equal(counts.gzipSync, 0, 'no sync gzip used');
});

test('压缩失败时降级返回未压缩响应且单飞缓存槽位可恢复', async (t) => {
  const spy = createZlibSpyPreload(t);
  const s = await startServer(t, {
    preload: spy.preload,
    extraEnv: { VL_ZLIB_LOG: spy.logFile, VL_ZLIB_FAIL_ONCE_FILE: spy.failOnceFile },
    captureStderr: true,
  });
  spy.reset();

  // 1. sendCompressed 降级兜底：返回未压缩响应且不设 Content-Encoding
  spy.armFailOnce();
  const pageFallback = await sendRaw(s.port, 'GET', '/t1/', { 'Accept-Encoding': 'br, gzip' });
  assert.equal(pageFallback.status, 200);
  assert.equal(pageFallback.headers['content-encoding'], undefined, 'fallback omits Content-Encoding');
  assert.equal(pageFallback.headers.vary, 'Accept-Encoding');
  assert.equal(Number(pageFallback.headers['content-length']), pageFallback.raw.length);
  assert.match(pageFallback.raw.toString('utf8'), /<!DOCTYPE html>/i);

  // 2. sendJsonSnapshot 单飞失败后清除 brPromise，下一次请求恢复正常压缩
  spy.armFailOnce();
  const homeFallback = await sendRaw(s.port, 'GET', '/api/home', { 'Accept-Encoding': 'br, gzip' });
  assert.equal(homeFallback.status, 200);
  assert.equal(homeFallback.headers['content-encoding'], undefined, 'snapshot fallback omits Content-Encoding');
  assert.ok(!homeFallback.headers.etag.endsWith('-br"'), 'snapshot fallback uses uncompressed ETag');
  const parsedFallback = JSON.parse(homeFallback.raw.toString('utf8'));

  const homeRecovered = await sendRaw(s.port, 'GET', '/api/home', { 'Accept-Encoding': 'br, gzip' });
  assert.equal(homeRecovered.status, 200);
  assert.equal(homeRecovered.headers['content-encoding'], 'br', 'next request recovers brotli compression');
  assert.ok(homeRecovered.headers.etag.endsWith('-br"'));
  assert.deepEqual(JSON.parse(decodeBody(homeRecovered).toString('utf8')), parsedFallback);
  assert.equal(s.getStderr(), '', `expected no unhandled rejection on stderr, got: ${s.getStderr()}`);
});
