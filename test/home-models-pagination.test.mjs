// 首页快照拆分、轻量轮询解耦、/api/home/models 分页与 ETag/304 及浏览器端按需加载回归测试
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME || [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].find((p) => fs.existsSync(p));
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

function extractInlineJson(html, scriptId) {
  const re = new RegExp(`<script type="application/json" id="${scriptId}">([\\s\\S]*?)</script>`);
  const m = html.match(re);
  assert.ok(m, `Expected inline JSON script #${scriptId}`);
  return JSON.parse(m[1]);
}

// 构造约 12.7 KB 的真实结构 SVG（带 id、defs、SMIL 动效与公式文本）
function makeRealisticSvg(index) {
  const paths = [];
  for (let i = 0; i < 95; i++) {
    const x = 16 + (i % 10) * 32;
    const y = 24 + Math.floor(i / 10) * 14;
    paths.push(`<path id="seg-${i}" d="M${x} ${y} C${x + 8} ${y - 4} ${x + 18} ${y + 4} ${x + 26} ${y}" fill="none" stroke="var(--rule)" stroke-width="1.2"/>`);
  }
  return `<svg viewBox="0 0 360 180" xmlns="http://www.w3.org/2000/svg">`
    + `<defs><marker id="arr" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M0 0 L10 5 L0 10 z" fill="var(--accent)"/></marker></defs>`
    + `<rect id="box" x="10" y="10" width="340" height="160" rx="10" fill="var(--sheet)" stroke="var(--rule)"/>`
    + paths.join('')
    + `<circle id="dot" cx="40" cy="40" r="6" fill="var(--accent)"><animate attributeName="cx" values="40;320;40" dur="3s" repeatCount="indefinite"/></circle>`
    + `<text id="lbl" x="180" y="96" text-anchor="middle" fill="var(--ink)" font-size="14">模型 #${index} $E = mc^2$</text>`
    + `</svg>`;
}

function seedBenchmarkWorkspace(root, { topicCount = 20, modelsPerTopic = 5 } = {}) {
  const baseMs = Date.parse('2026-12-01T00:00:00Z');
  let mSeq = 0;
  for (let t = 0; t < topicCount; t++) {
    const slug = `topic-${String(t + 1).padStart(2, '0')}`;
    const tAt = new Date(baseMs + t * 60000).toISOString();
    writeJson(path.join(root, slug, 'topic.json'), {
      schema: 2,
      slug,
      title: `主题 ${t + 1}：系统动力学与反馈`,
      scope: `理解第 ${t + 1} 个系统的稳态与演进规律`,
      learner: '学习者',
      mode: 'deep',
      createdAt: tAt,
      at: tAt,
    });
    for (let m = 0; m < modelsPerTopic; m++) {
      mSeq++;
      const qaId = `q-${m + 1}`;
      const keptAt = new Date(baseMs + mSeq * 1000).toISOString();
      writeJson(path.join(root, slug, 'data', 'qa', `${qaId}.json`), {
        id: qaId,
        q: `第 ${t + 1}-${m + 1} 个问题？`,
        at: keptAt,
        thread: 'main',
        blocks: [
          { t: 'text', md: '核心直觉说明' },
          {
            t: 'view',
            kind: 'draw',
            title: `思维模型 ${String(mSeq).padStart(3, '0')} $x_{${mSeq}}$`,
            alt: `第 ${mSeq} 张示意图`,
            kept: keptAt,
            svg: makeRealisticSvg(mSeq),
          },
        ],
      });
    }
  }
}

async function startServer(t, { topicCount = 20, modelsPerTopic = 5, extraEnv = {} } = {}) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vl-home-models-')));
  const root = path.join(tmp, 'data');
  seedBenchmarkWorkspace(root, { topicCount, modelsPerTopic });

  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [path.join(REPO, 'serve.mjs'), 'run'], {
    cwd: REPO,
    env: {
      ...process.env,
      VIBE_LEARNING_HOME: root,
      VIBE_LEARNING_PORT: String(port),
      VIBE_LEARNING_DREAM: 'off',
      VIBE_LEARNING_HOME_TTL_MS: '0',
      ...extraEnv,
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
  return { port, origin, root, tmp };
}

test('20 主题 + 100 模型基准：SSR 内联恒为 12 个，轻量轮询不含原始 SVG 且体积有界，默认 /api/home 向后兼容', async (t) => {
  const s = await startServer(t, { topicCount: 20, modelsPerTopic: 5 });

  // 1. 首页 SSR：内联模型固定为 12 个，modelsTotal === 100，携带轻量摘要 ETag
  const ssrRes = await sendRaw(s.port, 'GET', '/', { 'Accept-Encoding': 'br, gzip' });
  assert.equal(ssrRes.status, 200);
  const ssrHtml = decodeBody(ssrRes).toString('utf8');
  const inline = extractInlineJson(ssrHtml, 'home-data');
  assert.equal(inline.topics.length, 20);
  assert.equal(inline.modelsTotal, 100);
  assert.equal(inline.models.length, 12, 'SSR must cap initial inline models at 12');
  assert.equal(typeof inline.modelsVersion, 'string');
  assert.ok(inline.modelsVersion.length > 0 && inline.modelsVersion !== '0');
  assert.ok(inline.etag.endsWith('-br"'), `SSR etag should be br variant, got ${inline.etag}`);

  // 2. 首轮轻量轮询携带 SSR 注入 ETag 命中 304
  const poll304 = await sendRaw(s.port, 'GET', '/api/home?models=none', {
    'Accept-Encoding': 'br, gzip',
    'If-None-Match': inline.etag,
  });
  assert.equal(poll304.status, 304);
  assert.equal(poll304.raw.length, 0);

  // 3. 轻量摘要响应不含 models/原始 SVG，体积保持在常数级（远小于全量 1.2+ MB）
  const summaryRes = await sendRaw(s.port, 'GET', '/api/home?models=none');
  assert.equal(summaryRes.status, 200);
  const summaryText = summaryRes.raw.toString('utf8');
  const summaryJson = JSON.parse(summaryText);
  assert.equal('models' in summaryJson, false, 'summary snapshot must not contain models array');
  assert.equal('etag' in summaryJson, false, 'public API JSON must not contain etag field');
  assert.equal(summaryText.includes('<svg'), false, 'summary snapshot must not contain raw SVG');
  assert.equal(summaryJson.topics.length, 20);
  assert.equal(summaryJson.modelsTotal, 100);
  assert.equal(summaryJson.modelsVersion, inline.modelsVersion);
  assert.ok(summaryRes.raw.length < 16 * 1024, `summary JSON should stay small (<16 KB), got ${summaryRes.raw.length} B`);

  // 4. 默认无参数 GET /api/home 仍向后兼容返回全部 100 个模型
  const fullRes = await sendRaw(s.port, 'GET', '/api/home');
  assert.equal(fullRes.status, 200);
  const fullJson = JSON.parse(fullRes.raw.toString('utf8'));
  assert.equal(fullJson.topics.length, 20);
  assert.equal(fullJson.models.length, 100);
  assert.equal('etag' in fullJson, false);
  assert.ok(fullRes.raw.length > summaryRes.raw.length * 50, `full /api/home (${fullRes.raw.length} B) should be >50x summary (${summaryRes.raw.length} B)`);

  // 5. 任意主题标题/问答/preparing 变更后：轻量轮询返回 200，但不含 SVG 且 modelsVersion 不变
  const topicPath = path.join(s.root, 'topic-01', 'topic.json');
  const topicObj = JSON.parse(fs.readFileSync(topicPath, 'utf8'));
  topicObj.title = '主题 1：标题已更新';
  topicObj.preparing = true;
  writeJson(topicPath, topicObj);

  const afterTopicUpdate = await sendRaw(s.port, 'GET', '/api/home?models=none', {
    'Accept-Encoding': 'br, gzip',
    'If-None-Match': inline.etag,
  });
  assert.equal(afterTopicUpdate.status, 200);
  const updatedText = decodeBody(afterTopicUpdate).toString('utf8');
  const updatedJson = JSON.parse(updatedText);
  assert.equal(updatedText.includes('<svg'), false);
  assert.equal(updatedJson.modelsVersion, inline.modelsVersion, 'topic title/preparing change must not change modelsVersion');
  assert.equal(updatedJson.modelsTotal, 100);
  assert.ok(updatedJson.topics.some((x) => x.slug === 'topic-01' && x.title === '主题 1：标题已更新' && x.preparing === true));
});

test('GET /api/home/models 分页、边界校验、br/gzip 变体 ETag 304 与密码门鉴权', async (t) => {
  const s = await startServer(t, { topicCount: 4, modelsPerTopic: 15 }); // 60 models

  // 1. 默认参数（offset=0, limit=12）与 br 压缩 + 304
  const p1 = await sendRaw(s.port, 'GET', '/api/home/models', { 'Accept-Encoding': 'br, gzip' });
  assert.equal(p1.status, 200);
  assert.equal(p1.headers['content-encoding'], 'br');
  assert.equal(p1.headers.vary, 'Accept-Encoding');
  assert.ok(p1.headers.etag.endsWith('-br"'));
  const d1 = JSON.parse(decodeBody(p1).toString('utf8'));
  assert.equal('etag' in d1, false, '/api/home/models JSON must not include etag');
  assert.equal(d1.offset, 0);
  assert.equal(d1.limit, 12);
  assert.equal(d1.total, 60);
  assert.equal(d1.hasMore, true);
  assert.equal(d1.models.length, 12);

  // If-None-Match 命中 304
  const p1_304 = await sendRaw(s.port, 'GET', '/api/home/models?offset=0&limit=12', {
    'Accept-Encoding': 'br, gzip',
    'If-None-Match': p1.headers.etag,
  });
  assert.equal(p1_304.status, 304);
  assert.equal(p1_304.raw.length, 0);
  assert.equal(p1_304.headers.etag, p1.headers.etag);

  // 跨编码（gzip）回退 200 并返回 -gzip ETag
  const p1_gz = await sendRaw(s.port, 'GET', '/api/home/models?offset=0&limit=12', {
    'Accept-Encoding': 'gzip',
    'If-None-Match': p1.headers.etag,
  });
  assert.equal(p1_gz.status, 200);
  assert.equal(p1_gz.headers['content-encoding'], 'gzip');
  assert.ok(p1_gz.headers.etag.endsWith('-gzip"'));

  // 2. 边界校验：负 offset、非数字、limit 超上限 50、limit<=0、越界 offset
  const clamped = await sendRaw(s.port, 'GET', '/api/home/models?offset=-10&limit=999');
  assert.equal(clamped.status, 200);
  const clampedJson = JSON.parse(clamped.raw.toString('utf8'));
  assert.equal(clampedJson.offset, 0);
  assert.equal(clampedJson.limit, 50);
  assert.equal(clampedJson.models.length, 50);
  assert.equal(clampedJson.hasMore, true);

  const minLim = await sendRaw(s.port, 'GET', '/api/home/models?offset=abc&limit=0');
  const minLimJson = JSON.parse(minLim.raw.toString('utf8'));
  assert.equal(minLimJson.offset, 0);
  assert.equal(minLimJson.limit, 1);
  assert.equal(minLimJson.models.length, 1);

  const tail = await sendRaw(s.port, 'GET', '/api/home/models?offset=55&limit=12');
  const tailJson = JSON.parse(tail.raw.toString('utf8'));
  assert.equal(tailJson.offset, 55);
  assert.equal(tailJson.models.length, 5);
  assert.equal(tailJson.hasMore, false);

  const pastEnd = await sendRaw(s.port, 'GET', '/api/home/models?offset=500&limit=12');
  const pastEndJson = JSON.parse(pastEnd.raw.toString('utf8'));
  assert.equal(pastEndJson.models.length, 0);
  assert.equal(pastEndJson.hasMore, false);

  // 3. 修改无关主题（无模型）不影响模型页 ETag；新增收藏模型则 ETag 与 version 立即更新
  writeJson(path.join(s.root, 'topic-extra', 'topic.json'), {
    schema: 2, slug: 'topic-extra', title: '无模型新主题', scope: '测试', createdAt: new Date().toISOString(),
  });
  const still304 = await sendRaw(s.port, 'GET', '/api/home/models?offset=0&limit=12', {
    'Accept-Encoding': 'br, gzip',
    'If-None-Match': p1.headers.etag,
  });
  assert.equal(still304.status, 304, 'adding topic without models must keep /api/home/models ETag valid');

  writeJson(path.join(s.root, 'topic-extra', 'data', 'qa', 'qa-new.json'), {
    id: 'qa-new',
    q: '新收藏模型？',
    at: '2026-12-30T00:00:00Z',
    thread: 'main',
    blocks: [{ t: 'view', kind: 'draw', title: '最新收藏模型', alt: 'new', kept: '2026-12-30T00:00:00Z', svg: makeRealisticSvg(999) }],
  });
  const afterNewModel = await sendRaw(s.port, 'GET', '/api/home/models?offset=0&limit=12', {
    'Accept-Encoding': 'br, gzip',
    'If-None-Match': p1.headers.etag,
  });
  assert.equal(afterNewModel.status, 200);
  assert.notEqual(afterNewModel.headers.etag, p1.headers.etag);
  const afterNewJson = JSON.parse(decodeBody(afterNewModel).toString('utf8'));
  assert.equal(afterNewJson.total, 61);
  assert.notEqual(afterNewJson.version, d1.version);
  assert.equal(afterNewJson.models[0].title, '最新收藏模型');

  // 4. 密码门开启时 /api/home/models 同样经过统一 guard 返回 401
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync('secret-pass', salt, 64).toString('hex');
  const gated = await startServer(t, {
    topicCount: 1,
    modelsPerTopic: 1,
    extraEnv: { VIBE_LEARNING_PASSWORD_HASH: `${salt}:${hash}` },
  });
  const unauth = await sendRaw(gated.port, 'GET', '/api/home/models');
  assert.equal(unauth.status, 401, '/api/home/models must enforce password gate');
});

test('浏览器端验证：首屏 12 条 + 轻量轮询解耦 + 加载更多追加渲染 + 模型变更自动刷新 + <=12 隐藏按钮', { skip: !CHROME }, async (t) => {
  const s = await startServer(t, { topicCount: 5, modelsPerTopic: 6 }); // 30 models
  const smallSrv = await startServer(t, { topicCount: 2, modelsPerTopic: 3 }); // 6 models <= 12

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-home-models-chrome-'));
  const cdpPort = await freePort();
  const chrome = spawn(CHROME, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--hide-scrollbars',
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${dir}`,
    'about:blank',
  ], { stdio: 'ignore' });
  let ws;
  t.after(async () => {
    try { ws?.close(); } catch { /* ignore */ }
    const gone = new Promise((r) => chrome.once('exit', r));
    chrome.kill('SIGTERM');
    await Promise.race([gone, sleep(2000).then(() => { chrome.kill('SIGKILL'); return gone; })]);
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 }); } catch { /* ignore */ }
  });

  let wsUrl = '';
  for (let i = 0; i < 300; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${cdpPort}/json`)).json();
      const page = list.find((x) => x.type === 'page' && x.webSocketDebuggerUrl);
      if (page) { wsUrl = page.webSocketDebuggerUrl; break; }
    } catch { /* waiting */ }
    await sleep(100);
  }
  assert.ok(wsUrl, 'Chrome CDP did not start in time');

  ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let seq = 0;
  const pending = new Map();
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { res, rej } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) rej(new Error(msg.error.message));
      else res(msg.result);
    }
  };
  const send = (method, params = {}) => new Promise((res, rej) => {
    const id = ++seq;
    pending.set(id, { res, rej });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evalJs = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || 'eval error');
    return r.result?.value;
  };

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Page.addScriptToEvaluateOnNewDocument', {
    source: `
      try { localStorage.setItem('vl-tour-home', '1'); } catch {}
      window.__vlReqs = [];
      window.__vlIntervalCbs = [];
      const origSetInterval = window.setInterval;
      window.setInterval = function(fn, ms, ...args) {
        if (ms === 4000) window.__vlIntervalCbs.push(() => fn(...args));
        return origSetInterval.call(window, fn, ms, ...args);
      };
      const origFetch = window.fetch;
      window.fetch = async function(input, init) {
        const url = typeof input === 'string' ? input : input.url;
        const ifNoneMatch = init && init.headers ? (init.headers['If-None-Match'] || init.headers['if-none-match'] || '') : '';
        const res = await origFetch.call(window, input, init);
        if (url.startsWith('/api/home')) {
          window.__vlReqs.push({ url, ifNoneMatch, status: res.status });
        }
        return res;
      };
    `,
  });

  const goto = async (url) => {
    const loaded = new Promise((res) => {
      const prev = ws.onmessage;
      ws.onmessage = (ev) => {
        prev(ev);
        const msg = JSON.parse(ev.data);
        if (msg.method === 'Page.loadEventFired') { ws.onmessage = prev; res(); }
      };
    });
    await send('Page.navigate', { url });
    await loaded;
  };

  // A. 30 个模型场景：首屏 12 张 + 展示加载更多按钮
  await goto(s.origin + '/');
  const initState = await evalJs(`(() => ({
    cards: document.querySelectorAll('#mlist .model').length,
    moreHidden: document.getElementById('models-more').hidden,
    moreText: document.getElementById('btn-models-more').textContent,
    katexCount: document.querySelectorAll('#mlist .model b .katex').length,
    motionBtns: document.querySelectorAll('#mlist .vl-fig-motion-btn').length,
  }))()`);
  assert.equal(initState.cards, 12);
  assert.equal(initState.moreHidden, false);
  assert.equal(initState.moreText, '加载更多');
  assert.equal(initState.katexCount, 12);
  assert.equal(initState.motionBtns, 12);

  // B. 首轮轮询命中 304，不触发 /api/home/models
  const firstPollReqs = await evalJs(`(async () => {
    window.__vlReqs = [];
    await window.__vlIntervalCbs[0]();
    return window.__vlReqs;
  })()`);
  assert.equal(firstPollReqs.length, 1);
  assert.equal(firstPollReqs[0].url, '/api/home?models=none');
  assert.equal(firstPollReqs[0].status, 304);

  // C. 更新主题标题后轮询：/api/home?models=none 返回 200 并更新 #list，零 /api/home/models 请求
  const t1Path = path.join(s.root, 'topic-01', 'topic.json');
  const t1 = JSON.parse(fs.readFileSync(t1Path, 'utf8'));
  t1.title = '主题 1：轮询已更新标题';
  writeJson(t1Path, t1);
  const afterTitleReqs = await evalJs(`(async () => {
    window.__vlReqs = [];
    await window.__vlIntervalCbs[0]();
    return {
      reqs: window.__vlReqs,
      hasUpdatedTitle: document.getElementById('list').textContent.includes('轮询已更新标题'),
    };
  })()`);
  assert.equal(afterTitleReqs.reqs.length, 1, 'topic title change must not trigger /api/home/models');
  assert.equal(afterTitleReqs.reqs[0].url, '/api/home?models=none');
  assert.equal(afterTitleReqs.reqs[0].status, 200);
  assert.equal(afterTitleReqs.hasUpdatedTitle, true);

  // D. 点击「加载更多」追加渲染第 13-24 条，验证 fixIds 前缀隔离、动效按钮与公式
  const afterLoadMore = await evalJs(`(async () => {
    window.__vlReqs = [];
    document.getElementById('btn-models-more').click();
    for (let i = 0; i < 60; i++) {
      if (document.querySelectorAll('#mlist .model').length === 24) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const svgs = [...document.querySelectorAll('#mlist .dw > svg')];
    const ids = svgs.map((svg) => svg.querySelector('rect')?.id || '');
    const uniqueIds = new Set(ids);
    return {
      reqs: window.__vlReqs,
      cards: document.querySelectorAll('#mlist .model').length,
      moreHidden: document.getElementById('models-more').hidden,
      uniqueRectIds: uniqueIds.size,
      hasM0: ids[0].startsWith('m0-'),
      hasM12: ids[12].startsWith('m12-'),
      motionBtns: document.querySelectorAll('#mlist .vl-fig-motion-btn').length,
      katexCount: document.querySelectorAll('#mlist .model b .katex').length,
    };
  })()`);
  assert.equal(afterLoadMore.cards, 24);
  assert.equal(afterLoadMore.moreHidden, false);
  assert.equal(afterLoadMore.reqs.length, 1);
  assert.equal(afterLoadMore.reqs[0].url, '/api/home/models?offset=12&limit=12');
  assert.equal(afterLoadMore.uniqueRectIds, 24, 'all 24 SVGs must have distinct prefixed IDs');
  assert.equal(afterLoadMore.hasM0, true);
  assert.equal(afterLoadMore.hasM12, true);
  assert.equal(afterLoadMore.motionBtns, 24);
  assert.equal(afterLoadMore.katexCount, 24);

  // E. 后台新增收藏模型后轮询：modelsVersion 变化 -> 自动请求 /api/home/models?offset=0&limit=24 并更新 #mlist
  writeJson(path.join(s.root, 'topic-01', 'data', 'qa', 'qa-fresh.json'), {
    id: 'qa-fresh',
    q: '新增模型问题',
    at: '2026-12-30T12:00:00Z',
    thread: 'main',
    blocks: [{
      t: 'view',
      kind: 'draw',
      title: '自动同步的新模型',
      alt: 'fresh',
      kept: '2026-12-30T12:00:00Z',
      svg: makeRealisticSvg(777),
    }],
  });
  const afterModelAdd = await evalJs(`(async () => {
    window.__vlReqs = [];
    await window.__vlIntervalCbs[0]();
    return {
      reqs: window.__vlReqs,
      cards: document.querySelectorAll('#mlist .model').length,
      firstTitle: document.querySelector('#mlist .model b')?.textContent || '',
    };
  })()`);
  assert.equal(afterModelAdd.reqs.length, 2);
  assert.equal(afterModelAdd.reqs[0].url, '/api/home?models=none');
  assert.equal(afterModelAdd.reqs[1].url, '/api/home/models?offset=0&limit=24');
  assert.equal(afterModelAdd.cards, 24);
  assert.equal(afterModelAdd.firstTitle, '自动同步的新模型');

  // F. 模型数 <= 12 时不显示「加载更多」按钮
  await goto(smallSrv.origin + '/');
  const smallState = await evalJs(`(() => ({
    cards: document.querySelectorAll('#mlist .model').length,
    moreHidden: document.getElementById('models-more').hidden,
  }))()`);
  assert.equal(smallState.cards, 6);
  assert.equal(smallState.moreHidden, true, 'load-more button must stay hidden when total <= 12');
});
