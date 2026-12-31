#!/usr/bin/env node
// 回归测试 + 基准测量：验证增量文档 diff、单文档拉取、本地删除、live 文本游标与 reset 恢复、以及就地 DOM 更新。
// 用法：node test-incremental-sync.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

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

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = await getFreePort();
const BASE = `http://127.0.0.1:${PORT}`;
const SLUG = 'bench-topic';
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-inc-test-'));
const HOME = path.join(TMP, 'home');
const BIN = path.join(TMP, 'bin');
const CHROME_PROF = path.join(TMP, 'chrome-prof');
const CHROME = process.env.CHROME || [
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
].find((p) => fs.existsSync(p));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 创建 mock claude：先流式输出 40 KB 文本，停顿一下供轮询验证游标和 excludeLive，
// 再发一次 tool_use 触发 onStatus 重置 live.text，最后输出重置后的新文本并结束。
fs.mkdirSync(BIN, { recursive: true });
const mockClaudePath = path.join(BIN, 'claude');
fs.writeFileSync(mockClaudePath, `#!${process.execPath}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const delta = (t) => emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: t } } });
(async () => {
  const big = JSON.stringify({ t: 'text', md: '第一阶段内容：' + 'A'.repeat(40000) }) + '\\n';
  delta(big);
  await sleep(1200);
  delta(JSON.stringify({ t: 'text', md: '第二块增量' }) + '\\n');
  await sleep(1200);
  // 触发 onStatus -> live.text = '' 且 live.reset++
  emit({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'topic.json' } }] } });
  await sleep(600);
  const afterReset = JSON.stringify({ t: 'text', md: '重置后的干净回答内容' }) + '\\n';
  delta(afterReset);
  await sleep(1500);
  emit({ type: 'result', subtype: 'success', is_error: false, result: afterReset });
})();
`, { mode: 0o755 });

// 生成 100 条 ~27 KB 的 QA 文档（总计 ~2.7 MB）+ 1 条挂在子线程的备注 QA
const topicDir = path.join(HOME, SLUG);
const qaDir = path.join(topicDir, 'data', 'qa');
fs.mkdirSync(qaDir, { recursive: true });
fs.writeFileSync(path.join(topicDir, 'topic.json'), JSON.stringify({
  slug: SLUG,
  title: '增量同步基准测试主题',
  learner: '测试学习者',
  scope: '验证 100 条问答下的增量同步与就地渲染',
  brief: '测试底稿',
  starters: ['什么是增量同步？'],
}, null, 2));

const filler = '这是一段用于模拟真实长回答与 SVG 图表体积的测试文字。'.repeat(350); // ~26.9 KB UTF-8 per QA
const pad = (n) => String(n).padStart(3, '0');
for (let i = 0; i < 100; i++) {
  const id = `qa-${pad(i)}`;
  const doc = {
    id,
    at: `2026-01-01T00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`,
    q: `第 ${i} 个问题：请解释概念 ${i}`,
    blocks: [{ t: 'text', md: `第 ${i} 个回答正文。${filler}` }],
  };
  fs.writeFileSync(path.join(qaDir, `${id}.json`), JSON.stringify(doc, null, 2) + '\n');
}
// 另加一条在独立备注线程里的 QA，用来测「非当前页修改不重画 #stream」
const offPageDoc = {
  id: 'qa-note-1',
  at: '2026-01-02T00:00:00.000Z',
  q: '备注里的追问',
  thread: 'th-note-1',
  anchor: { qa: 'qa-000', start: 0, end: 5, text: '第 0 个' },
  blocks: [{ t: 'text', md: '备注里的初始回答。' }],
};
fs.writeFileSync(path.join(qaDir, 'qa-note-1.json'), JSON.stringify(offPageDoc, null, 2) + '\n');

// 启动测试服务（缩短兜底全量核验周期以在 5s 窗口内验证外部原地覆盖 QA 文件）
const server = spawn(process.execPath, [path.join(HERE, 'serve.mjs'), 'run'], {
  env: {
    ...process.env,
    VIBE_LEARNING_HOME: HOME,
    VIBE_LEARNING_PORT: String(PORT),
    VIBE_LEARNING_AGENT: 'claude',
    VIBE_LEARNING_REV_VERIFY_MS: '1500',
    PATH: `${BIN}:${process.env.PATH || ''}`,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});

let serverLogs = '';
server.stdout.on('data', (b) => { serverLogs += b; });
server.stderr.on('data', (b) => { serverLogs += b; });

async function waitServer() {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${BASE}/__vl`);
      if (r.ok) return;
    } catch {}
    await sleep(100);
  }
  throw new Error('serve.mjs 启动超时:\n' + serverLogs);
}

let chromeProc = null;
let ws = null;

async function cleanup() {
  try { ws?.close(); } catch {}
  try { chromeProc?.kill('SIGKILL'); } catch {}
  try { server.kill('SIGTERM'); } catch {}
  await sleep(200);
  fs.rmSync(TMP, { recursive: true, force: true });
}

try {
  await waitServer();

  // ---------- 1. 服务端基准：GET api/col vs GET api/doc（预热后取 10 次均值） ----------
  await (await fetch(`${BASE}/${SLUG}/api/col?col=qa&orderBy=at`)).text();
  await (await fetch(`${BASE}/${SLUG}/api/doc?path=qa/qa-000`)).text();
  let colSumMs = 0, colKB = 0;
  for (let i = 0; i < 10; i++) {
    const t0 = performance.now();
    const text = await (await fetch(`${BASE}/${SLUG}/api/col?col=qa&orderBy=at`)).text();
    colSumMs += performance.now() - t0;
    colKB = Buffer.byteLength(text, 'utf8') / 1024;
  }
  let docSumMs = 0, docKB = 0;
  for (let i = 0; i < 10; i++) {
    const t0 = performance.now();
    const text = await (await fetch(`${BASE}/${SLUG}/api/doc?path=qa/qa-000`)).text();
    docSumMs += performance.now() - t0;
    docKB = Buffer.byteLength(text, 'utf8') / 1024;
  }
  const colMs = colSumMs / 10;
  const docMs = docSumMs / 10;

  console.log(`[基准] GET api/col (101 QAs): ${colKB.toFixed(1)} KB, ${colMs.toFixed(2)} ms (10-run avg)`);
  console.log(`[基准] GET api/doc (1 QA):    ${docKB.toFixed(1)} KB, ${docMs.toFixed(2)} ms (10-run avg)`);
  assert(colKB > 2000, `期望 full col > 2000 KB，实际 ${colKB.toFixed(1)} KB`);
  assert(docKB < 35, `期望 single doc < 35 KB，实际 ${docKB.toFixed(1)} KB`);

  // ---------- 2. Live stream 游标、excludeLive、向后兼容与 reset 恢复 ----------
  const liveId = 'live-test-001';
  const askPromise = fetch(`${BASE}/${SLUG}/api/ask`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: BASE },
    body: JSON.stringify({
      turns: [{ role: 'user', content: '测试 live 游标' }],
      qa: { id: liveId, q: '测试 live 游标', at: new Date().toISOString() },
      tools: false,
    }),
  });

  // 等待第一阶段 40 KB 到达 LIVE_BY_DIR
  let revLegacy = null;
  for (let i = 0; i < 40; i++) {
    await sleep(100);
    const r = await fetch(`${BASE}/${SLUG}/api/rev`);
    const j = await r.json();
    const L = (j.lives || []).find((x) => x.id === liveId);
    if (L && (L.text || '').length >= 40000) { revLegacy = { j, bytes: Buffer.byteLength(JSON.stringify(j), 'utf8') }; break; }
  }
  if (!revLegacy) {
    const r = await fetch(`${BASE}/${SLUG}/api/rev`);
    console.error('REV:', await r.text());
    console.error('SERVER LOGS:', serverLogs);
  }
  assert(revLegacy, '未收到 40 KB 初始 live.text');
  const legacyKB = revLegacy.bytes / 1024;
  const initLive = revLegacy.j.lives.find((x) => x.id === liveId);
  assert.equal(initLive.reset, 0, '初始 reset 应为 0');

  // 2a. 发起方标签页带 excludeLive：不返回 text
  const exRes = await fetch(`${BASE}/${SLUG}/api/rev?excludeLive=${liveId}`);
  const exBody = await exRes.text();
  const exJson = JSON.parse(exBody);
  const exLive = exJson.lives.find((x) => x.id === liveId);
  assert.equal('text' in exLive, false, 'excludeLive 不应返回 text');
  assert.equal('delta' in exLive, false, 'excludeLive 不应返回 delta');
  const exKB = Buffer.byteLength(exBody, 'utf8') / 1024;

  // 2b. 观察者标签页带 liveOffsets（稳态无新增）：返回空 delta，体积极小
  const off0 = initLive.text.length;
  const obsSteadyRes = await fetch(`${BASE}/${SLUG}/api/rev?liveOffsets=${liveId}:${off0}:0`);
  const obsSteadyBody = await obsSteadyRes.text();
  const obsSteadyJson = JSON.parse(obsSteadyBody);
  const obsSteadyLive = obsSteadyJson.lives.find((x) => x.id === liveId);
  assert.equal('text' in obsSteadyLive, false, '稳态 observer 不应返回完整 text');
  assert.equal(obsSteadyLive.offset, off0);
  assert.equal(obsSteadyLive.delta, '');
  const obsSteadyKB = Buffer.byteLength(obsSteadyBody, 'utf8') / 1024;

  // 2c. 等待第二块增量到达，观察者只收到新增 delta
  let obsDeltaLive = null;
  let obsDeltaKB = 0;
  for (let i = 0; i < 30; i++) {
    await sleep(100);
    const r = await fetch(`${BASE}/${SLUG}/api/rev?liveOffsets=${liveId}:${off0}:0`);
    const body = await r.text();
    const j = JSON.parse(body);
    const L = (j.lives || []).find((x) => x.id === liveId);
    if (L && typeof L.delta === 'string' && L.delta.length > 0) {
      obsDeltaLive = L;
      obsDeltaKB = Buffer.byteLength(body, 'utf8') / 1024;
      break;
    }
  }
  assert(obsDeltaLive, '观察者未收到增量 delta');
  assert(obsDeltaLive.delta.includes('第二块增量'), 'delta 应包含第二块增量');
  assert.equal('text' in obsDeltaLive, false, '增量返回不应含完整 text');
  const off1 = off0 + obsDeltaLive.delta.length;

  // 2d. 等待 onStatus 触发 reset++，观察者带旧 reset=0 请求应收到完整新 text 和 reset=1
  let resetLive = null;
  for (let i = 0; i < 40; i++) {
    await sleep(100);
    const r = await fetch(`${BASE}/${SLUG}/api/rev?liveOffsets=${liveId}:${off1}:0`);
    const j = await r.json();
    const L = (j.lives || []).find((x) => x.id === liveId);
    if (L && L.reset >= 1 && typeof L.text === 'string' && L.text.includes('重置后的干净回答内容')) {
      resetLive = L;
      break;
    }
  }
  assert(resetLive, 'reset 后观察者应收到完整替换 text');
  assert.equal(resetLive.reset, 1, 'reset 计数应递增为 1');
  assert.equal('delta' in resetLive, false, 'reset 后应返回完整 text 而非 delta');
  assert(!resetLive.text.includes('第一阶段内容'), '重置后的 text 不应残留旧内容');

  // 消费完 ask 响应流
  const askRes = await askPromise;
  await askRes.text();
  // 没有页面来存这一问，服务端几秒后会补存；和这里要数的请求无关，先撤掉
  await fetch(`${BASE}/${SLUG}/api/doc?path=qa/${liveId}`, { method: 'DELETE', headers: { Origin: BASE } });

  console.log(`[基准] GET api/rev (40KB live): legacy=${legacyKB.toFixed(2)} KB, excludeLive=${exKB.toFixed(2)} KB, observer steady=${obsSteadyKB.toFixed(2)} KB, observer delta=${obsDeltaKB.toFixed(2)} KB`);
  assert(legacyKB > 39, `legacy api/rev 应 > 39 KB，实际 ${legacyKB.toFixed(2)} KB`);
  // 注：101 条 doc mtime 约占 ~2.8 KB，不含 live 文本本身；单独看 live 部分体积远小于 2 KB
  const exLiveBytes = Buffer.byteLength(JSON.stringify(exLive), 'utf8');
  const obsSteadyLiveBytes = Buffer.byteLength(JSON.stringify(obsSteadyLive), 'utf8');
  const obsDeltaLiveBytes = Buffer.byteLength(JSON.stringify(obsDeltaLive), 'utf8');
  console.log(`[基准] live 字段体积: excludeLive=${exLiveBytes} B, observer steady=${obsSteadyLiveBytes} B, observer delta=${obsDeltaLiveBytes} B`);
  assert(exLiveBytes < 500, `excludeLive 条目应 < 500 B，实际 ${exLiveBytes} B`);
  assert(obsSteadyLiveBytes < 500, `observer steady 条目应 < 500 B，实际 ${obsSteadyLiveBytes} B`);
  assert(obsDeltaLiveBytes < 1000, `observer delta 条目应 < 1000 B，实际 ${obsDeltaLiveBytes} B`);

  // ---------- 3. 真实无头 Chrome 浏览器端到端验证 ----------
  assert(CHROME, '找不到 Chrome，无法跑浏览器端到端验证');
  const cdpPort = await getFreePort();
  chromeProc = spawn(CHROME, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${CHROME_PROF}`,
    '--window-size=1500,900',
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });

  let chromeStderr = '';
  chromeProc.stderr?.on('data', (chunk) => {
    chromeStderr = (chromeStderr + chunk.toString('utf8')).slice(-8192);
  });
  let chromeExit = null;
  chromeProc.once('exit', (code, signal) => {
    chromeExit = { code, signal };
  });
  let chromeSpawnErr = null;
  chromeProc.once('error', (err) => {
    chromeSpawnErr = err;
  });

  const cdpTimeoutMs = 30000;
  const cdpDeadline = Date.now() + cdpTimeoutMs;
  let wsUrl = null;
  let lastCdpErr = '';
  while (Date.now() < cdpDeadline) {
    if (chromeSpawnErr) {
      throw new Error(`Chrome 启动失败 (cdpPort=${cdpPort}): ${chromeSpawnErr.message}\nstderr:\n${chromeStderr.trim() || '(empty)'}`);
    }
    if (chromeExit) {
      throw new Error(`Chrome 在 CDP 就绪前提前退出 (cdpPort=${cdpPort}, code=${chromeExit.code}, signal=${chromeExit.signal})\nstderr:\n${chromeStderr.trim() || '(empty)'}`);
    }
    try {
      const res = await fetch(`http://127.0.0.1:${cdpPort}/json`, { signal: AbortSignal.timeout(2000) });
      if (res.ok) {
        const tabs = await res.json();
        const page = Array.isArray(tabs)
          ? tabs.find((t) => t && t.type === 'page' && typeof t.webSocketDebuggerUrl === 'string' && t.webSocketDebuggerUrl)
          : null;
        if (page) {
          wsUrl = page.webSocketDebuggerUrl;
          break;
        }
        lastCdpErr = `未找到可用 page 目标，/json 返回: ${JSON.stringify(tabs).slice(0, 300)}`;
      } else {
        lastCdpErr = `HTTP ${res.status}`;
      }
    } catch (err) {
      lastCdpErr = err?.message || String(err);
    }
    await sleep(200);
  }
  if (!wsUrl) {
    const exitInfo = chromeExit ? `code=${chromeExit.code}, signal=${chromeExit.signal}` : 'running';
    throw new Error(
      `等待 Chrome CDP 就绪超时 (${cdpTimeoutMs}ms, cdpPort=${cdpPort}, chrome=${exitInfo}, lastError=${lastCdpErr})\nstderr:\n${chromeStderr.trim() || '(empty)'}`
    );
  }
  ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', (err) => reject(new Error(`CDP WebSocket 连接失败: ${err?.message || err}`)), { once: true });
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
  // 在页面加载前挂钩 window.fetch，统计所有 api/col、api/doc、api/rev 请求，并关闭首次引导教程（避免并行 CI 慢时教程弹窗将 #main 置为 inert 导致选区失败）
  await send('Page.addScriptToEvaluateOnNewDocument', {
    source: `
      try { localStorage.setItem('vl-tour-learn', '1'); localStorage.setItem('vl-tour-home', '1'); } catch {}
      window.__NET = [];
      const _origFetch = window.fetch.bind(window);
      window.fetch = async function(input, init) {
        const url = typeof input === 'string' ? input : input.url;
        const method = (init && init.method) || 'GET';
        const res = await _origFetch(input, init);
        const clone = res.clone();
        const text = await clone.text().catch(() => '');
        window.__NET.push({ method, url, bytes: new TextEncoder().encode(text).length });
        return res;
      };
    `,
  });

  await send('Page.navigate', { url: `${BASE}/${SLUG}/` });
  // 等待 100 条 QA 加载完成
  for (let i = 0; i < 50; i++) {
    await sleep(150);
    const n = await ev('document.querySelectorAll("#main .qa").length');
    if (n === 100) break;
  }
  assert.equal(await ev('document.querySelectorAll("#main .qa").length'), 100, '首屏应渲染 100 条 QA');

  // 确认初始加载只调了 1 次 GET api/col
  const initColCount = await ev('window.__NET.filter(x => x.method === "GET" && x.url.includes("api/col")).length');
  assert.equal(initColCount, 1, '初始加载应只调用 1 次 GET api/col');

  // 滚到顶部展示 qa-000 与侧栏备注卡片，截取编辑前截图
  await ev('document.getElementById("stream-scroll").scrollTop = 0');
  await sleep(150);
  const shot1 = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync('/tmp/vl-incremental-before-edit.png', Buffer.from(shot1.data, 'base64'));

  // 标记兄弟节点与计数器，清空 __NET 开始测单条编辑
  await ev(`(() => {
    window.__NET = [];
    const sib = document.querySelector('#main .qa[data-qa="qa-005"]');
    sib.__survived = 'yes';
    window.__STREAM_CHILD = document.getElementById('main');
  })()`);

  // 3a. 在页面上给 qa-000 加一条高亮标记（模拟用户日常编辑 -> patchQA + saveQA -> PUT api/doc -> poll -> GET api/doc）
  await ev(`(() => {
    const el = document.querySelector('#main .qa[data-qa="qa-000"] .a-text');
    const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const tn = w.nextNode();
    const r = document.createRange();
    r.setStart(tn, 0);
    r.setEnd(tn, Math.min(4, tn.data.length));
    getSelection().removeAllRanges();
    getSelection().addRange(r);
    document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  })()`);
  for (let i = 0; i < 50; i++) {
    const ready = await ev(`Boolean(document.querySelector('#selbar:not([hidden]) [data-sb="mark"]'))`);
    if (ready) break;
    await sleep(100);
  }
  await ev(`document.querySelector('#selbar [data-sb="mark"]').click()`);
  for (let i = 0; i < 50; i++) {
    await sleep(100);
    const done = await ev(`(() => {
      const put = window.__NET.filter(x => x.method === 'PUT' && x.url.includes('api/doc')).length;
      const doc = window.__NET.filter(x => x.method === 'GET' && x.url.includes('api/doc')).length;
      const marks = document.querySelectorAll('#main .qa[data-qa="qa-000"] mark.hl').length;
      return put >= 1 && doc >= 1 && marks >= 1;
    })()`);
    if (done) break;
  }
  await sleep(150);

  const editStats = await ev(`(() => {
    const col = window.__NET.filter(x => x.method === 'GET' && x.url.includes('api/col'));
    const doc = window.__NET.filter(x => x.method === 'GET' && x.url.includes('api/doc'));
    const put = window.__NET.filter(x => x.method === 'PUT' && x.url.includes('api/doc'));
    const sib = document.querySelector('#main .qa[data-qa="qa-005"]');
    return {
      colCount: col.length,
      docUrls: doc.map(x => x.url),
      docBytes: doc.reduce((s, x) => s + x.bytes, 0),
      putCount: put.length,
      sibSurvived: sib && sib.__survived === 'yes',
      mainSameNode: document.getElementById('main') === window.__STREAM_CHILD,
      markCount: document.querySelectorAll('#main .qa[data-qa="qa-000"] mark.hl').length,
    };
  })()`);
  console.log('[测试 3a] 单条高亮编辑:', editStats);
  assert.equal(editStats.putCount, 1, '应发出 1 次 PUT api/doc');
  assert.equal(editStats.colCount, 0, '单条编辑不应触发任何 GET api/col');
  assert.equal(editStats.docUrls.length, 1, '单条编辑应最多触发 1 次 GET api/doc');
  assert(editStats.docUrls[0].includes('qa%2Fqa-000') || editStats.docUrls[0].includes('qa/qa-000'), '应只拉取 qa-000');
  assert(editStats.docBytes / 1024 < 40, `单条编辑拉取体积应 < 40 KB，实际 ${(editStats.docBytes / 1024).toFixed(1)} KB`);
  assert.equal(editStats.sibSurvived, true, '兄弟 QA DOM 节点不应被重建');
  assert.equal(editStats.mainSameNode, true, '$("stream").innerHTML 不应被替换');
  assert.equal(editStats.markCount, 1, '高亮标记应已渲染');

  // 截图 2：高亮后的页面（确认视觉正常）
  const shot2 = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync('/tmp/vl-incremental-after-mark.png', Buffer.from(shot2.data, 'base64'));

  // 3b. 外部工具修改磁盘上的单条 QA（当前页 qa-001）
  await ev('window.__NET = []');
  const qa1Path = path.join(qaDir, 'qa-001.json');
  const qa1 = JSON.parse(fs.readFileSync(qa1Path, 'utf8'));
  qa1.blocks[0].md = '外部工具已更新 qa-001 内容！' + filler;
  fs.writeFileSync(qa1Path, JSON.stringify(qa1, null, 2) + '\n');
  for (let i = 0; i < 25; i++) {
    await sleep(200);
    const txt = await ev('document.querySelector("#main .qa[data-qa=\\"qa-001\\"] .a").textContent');
    if (txt && txt.includes('外部工具已更新 qa-001 内容！')) break;
  }
  const extOnPage = await ev(`({
    colCount: window.__NET.filter(x => x.method === 'GET' && x.url.includes('api/col')).length,
    docCount: window.__NET.filter(x => x.method === 'GET' && x.url.includes('api/doc')).length,
    sibSurvived: document.querySelector('#main .qa[data-qa="qa-005"]').__survived === 'yes',
    mainSameNode: document.getElementById('main') === window.__STREAM_CHILD,
    updated: document.querySelector('#main .qa[data-qa="qa-001"] .a').textContent.includes('外部工具已更新 qa-001 内容！'),
  })`);
  console.log('[测试 3b] 外部修改当前页单条 QA:', extOnPage);
  assert.equal(extOnPage.colCount, 0);
  assert.equal(extOnPage.docCount, 1);
  assert.equal(extOnPage.sibSurvived, true);
  assert.equal(extOnPage.mainSameNode, true);
  assert.equal(extOnPage.updated, true);

  // 3c. 外部工具修改非当前页的 QA（先建一条不挂在当前页卡片上的二级备注线程 QA）
  await ev('window.__NET = []');
  const off2Path = path.join(qaDir, 'qa-off-2.json');
  fs.writeFileSync(off2Path, JSON.stringify({
    id: 'qa-off-2', at: '2026-01-03T00:00:00.000Z', q: '二层备注', thread: 'th-note-2',
    anchor: { qa: 'qa-note-1', start: 0, end: 3, text: '备注里' },
    blocks: [{ t: 'text', md: '初始二层备注' }],
  }, null, 2) + '\n');
  for (let i = 0; i < 30; i++) {
    await sleep(200);
    const c = await ev('window.__NET.filter(x => x.method === "GET" && x.url.includes("api/doc")).length');
    if (c >= 1) break;
  }
  await sleep(150);
  // 再就地更新这条非当前页的 QA
  await ev(`(() => { window.__NET = []; window.__STREAM_CHILD = document.getElementById('main'); document.querySelector('#main .qa[data-qa="qa-005"]').__survived = 'yes2'; })()`);
  const off2 = JSON.parse(fs.readFileSync(off2Path, 'utf8'));
  off2.blocks[0].md = '已更新的二层备注';
  fs.writeFileSync(off2Path, JSON.stringify(off2, null, 2) + '\n');
  for (let i = 0; i < 30; i++) {
    await sleep(200);
    const c = await ev('window.__NET.filter(x => x.method === "GET" && x.url.includes("api/doc")).length');
    if (c >= 1) break;
  }
  await sleep(150);
  const extOffPage = await ev(`({
    colCount: window.__NET.filter(x => x.method === 'GET' && x.url.includes('api/col')).length,
    docCount: window.__NET.filter(x => x.method === 'GET' && x.url.includes('api/doc')).length,
    sibSurvived: document.querySelector('#main .qa[data-qa="qa-005"]').__survived === 'yes2',
    mainSameNode: document.getElementById('main') === window.__STREAM_CHILD,
  })`);
  console.log('[测试 3c] 外部修改非当前页 QA:', extOffPage);
  assert.equal(extOffPage.colCount, 0);
  assert.equal(extOffPage.docCount, 1);
  assert.equal(extOffPage.sibSurvived, true);
  assert.equal(extOffPage.mainSameNode, true);

  // 3d. 删除单条 QA：零 GET api/col、零 GET api/doc
  await ev('window.__NET = []');
  fs.unlinkSync(path.join(qaDir, 'qa-099.json'));
  for (let i = 0; i < 25; i++) {
    await sleep(200);
    const n = await ev('document.querySelectorAll("#main .qa").length');
    if (n === 99) break;
  }
  const delStats = await ev(`({
    count: document.querySelectorAll('#main .qa').length,
    colCount: window.__NET.filter(x => x.method === 'GET' && x.url.includes('api/col')).length,
    docCount: window.__NET.filter(x => x.method === 'GET' && x.url.includes('api/doc')).length,
  })`);
  console.log('[测试 3d] 删除单条 QA:', delStats);
  assert.equal(delStats.count, 99, '删除后应剩 99 条 QA');
  assert.equal(delStats.colCount, 0, '删除不应触发 GET api/col');
  assert.equal(delStats.docCount, 0, '删除不应触发 GET api/doc');

  // 3e. 批量修改超过 10 条 QA -> 回退到 GET api/col
  await ev('window.__NET = []');
  const future = new Date(Date.now() + 5000);
  for (let i = 10; i < 22; i++) {
    fs.utimesSync(path.join(qaDir, `qa-${pad(i)}.json`), future, future);
  }
  for (let i = 0; i < 25; i++) {
    await sleep(200);
    const c = await ev('window.__NET.filter(x => x.method === "GET" && x.url.includes("api/col")).length');
    if (c >= 1) break;
  }
  const bulkStats = await ev(`({
    colCount: window.__NET.filter(x => x.method === 'GET' && x.url.includes('api/col')).length,
    docCount: window.__NET.filter(x => x.method === 'GET' && x.url.includes('api/doc')).length,
  })`);
  console.log('[测试 3e] 批量修改 12 条 QA 回退:', bulkStats);
  assert.equal(bulkStats.colCount, 1, '超过阈值应回退到 1 次 GET api/col');
  assert.equal(bulkStats.docCount, 0, '回退到 api/col 时不应发单个 GET api/doc');

  // 3f. 浏览器作为观察者标签页观看实时流：验证客户端携带 liveOffsets 且在 onStatus 重置后干净替换
  await ev('window.__NET = []');
  const liveId2 = 'live-obs-browser-001';
  const ask2 = fetch(`${BASE}/${SLUG}/api/ask`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: BASE },
    body: JSON.stringify({
      turns: [{ role: 'user', content: '观察者标签页实时流测试' }],
      qa: { id: liveId2, q: '观察者标签页实时流测试', at: new Date().toISOString() },
      tools: false,
    }),
  });
  let sawOffsetParam = false;
  let sawResetRendered = false;
  for (let i = 0; i < 45; i++) {
    await sleep(250);
    const st = await ev(`(() => {
      const revs = window.__NET.filter(x => x.url.includes('api/rev'));
      const liveEl = document.getElementById('live');
      return {
        hasOffset: revs.some(x => x.url.includes('liveOffsets=')),
        liveText: liveEl ? liveEl.textContent : '',
      };
    })()`);
    if (st.hasOffset) sawOffsetParam = true;
    if (st.liveText.includes('重置后的干净回答内容') && !st.liveText.includes('第一阶段内容')) {
      sawResetRendered = true;
      break;
    }
  }
  await (await ask2).text();
  // 没有页面来存这一问，服务端几秒后会补存；和这里要数的请求无关，先撤掉
  await fetch(`${BASE}/${SLUG}/api/doc?path=qa/${liveId2}`, { method: 'DELETE', headers: { Origin: BASE } });
  console.log('[测试 3f] 浏览器观察者实时流:', { sawOffsetParam, sawResetRendered });
  assert.equal(sawOffsetParam, true, '观察者标签页轮询应携带 liveOffsets 参数');
  assert.equal(sawResetRendered, true, '观察者标签页在 reset 后应干净替换缓冲并渲染新内容');

  console.log('\n全部增量同步回归测试通过！');
} finally {
  await cleanup();
}
