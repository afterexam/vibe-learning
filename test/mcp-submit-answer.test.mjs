import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { validateAnswer, QUALITY_GATES, QUALITY_GATE_HINTS } from '../visual-validator.mjs';
import { formatValidationError } from '../mcp-server.mjs';
import { checkTopic } from '../render.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MCP_SERVER = path.join(REPO, 'mcp-server.mjs');
const SERVE = path.join(REPO, 'serve.mjs');
const SERVER_CODE = String(
  Math.max(...['serve.mjs', 'render.mjs', 'access.mjs', 'permissions.mjs', 'visual-validator.mjs', 'view-schema.mjs', 'answer-repair.mjs', 'mastery.mjs', 'profile.mjs', 'feedback.mjs', 'mcp-read.mjs', 'sentry.mjs'].map((f) => fs.statSync(path.join(REPO, f)).mtimeMs)),
);

const VALID_SVG =
  '<svg viewBox="0 0 720 220">' +
  '<rect x="30" y="60" width="220" height="80" rx="10" style="fill:var(--accent-soft);stroke:var(--accent)"/>' +
  '<text x="140" y="106" text-anchor="middle" font-size="16">浏览器</text>' +
  '<line x1="250" y1="100" x2="460" y2="100" style="stroke:var(--accent);stroke-width:2"/>' +
  '<rect x="460" y="60" width="220" height="80" rx="10" style="fill:var(--sheet);stroke:var(--ink-3)"/>' +
  '<text x="570" y="106" text-anchor="middle" font-size="16">服务器</text>' +
  '</svg>';

const PROLOG_SVG =
  '<?xml version="1.0" encoding="UTF-8"?>\n' +
  '<!-- leading comment before svg root -->\n' +
  VALID_SVG;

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

async function createMockHarness() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-mcp-test-'));
  const token = 'test-app-token-12345';
  fs.writeFileSync(path.join(home, '.app-token'), token);
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ agent: 'app' }));

  const queue = [];
  const waiting = new Map();
  const answers = [];
  const fails = [];

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/__vl') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ app: 'vibe-learning', code: SERVER_CODE, pid: process.pid }));
      return;
    }
    if (req.headers['x-vl-token'] !== token) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'token' }));
      return;
    }
    if (url.pathname === '/__app/next' && req.method === 'GET') {
      const job = queue.shift() || null;
      if (job) waiting.set(job.id, job);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ request: job, answering: waiting.size }));
      return;
    }
    if (url.pathname === '/__app/answer' && req.method === 'POST') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      answers.push(body);
      const existed = waiting.delete(body.id);
      if (!existed) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'gone' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, delivered: 1 }));
      return;
    }
    if (url.pathname === '/__app/fail' && req.method === 'POST') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      fails.push(body);
      waiting.delete(body.id);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, delivered: 1 }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not_found' }));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  const mcp = spawnMcpClient(port, home);

  async function close() {
    await mcp.close();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(home, { recursive: true, force: true });
  }

  return {
    home,
    port,
    queue,
    waiting,
    answers,
    fails,
    rpc: mcp.rpc,
    callTool: mcp.callTool,
    close,
  };
}

function spawnMcpClient(port, home) {
  const child = spawn(process.execPath, [MCP_SERVER], {
    cwd: REPO,
    env: {
      ...process.env,
      VIBE_LEARNING_PORT: String(port),
      VIBE_LEARNING_HOME: home,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let nextId = 1;
  let buf = '';
  const pending = new Map();

  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const entry = pending.get(msg.id);
      if (entry) {
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        entry.resolve(msg);
      }
    }
  });

  function rpc(method, params) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`RPC timeout for ${method}`));
      }, 8000);
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  async function callTool(name, args = {}) {
    const resp = await rpc('tools/call', { name, arguments: args });
    assert.equal(resp.error, undefined, `unexpected JSON-RPC error: ${JSON.stringify(resp.error)}`);
    return resp.result;
  }

  async function close() {
    for (const { timer } of pending.values()) clearTimeout(timer);
    pending.clear();
    child.kill('SIGTERM');
    await new Promise((resolve) => {
      const t = setTimeout(() => {
        child.kill('SIGKILL');
        resolve();
      }, 1500);
      child.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
    });
  }

  return { rpc, callTool, close };
}

test('submit_answer rejects text-only answers locally without calling /__app/answer', async () => {
  const h = await createMockHarness();
  try {
    h.queue.push({ id: 'req-text-only', prompt: '解释一下 HTTP', cwd: h.home, validate: 'answer' });
    await h.callTool('next_request');

    const rBlocks = await h.callTool('submit_answer', {
      request_id: 'req-text-only',
      blocks: [{ t: 'text', md: '这是一段纯文字解释，没有配图。' }],
    });
    assert.equal(rBlocks.isError, true);
    const msgBlocks = rBlocks.content[0].text;
    assert.match(msgBlocks, /view_required/);
    assert.equal(h.answers.length, 0);

    const rText = await h.callTool('submit_answer', {
      request_id: 'req-text-only',
      text: JSON.stringify({ t: 'text', md: '纯文字文本提交。' }),
    });
    assert.equal(rText.isError, true);
    const msgText = rText.content[0].text;
    assert.match(msgText, /view_required/);
    assert.equal(h.answers.length, 0);
    assert.equal(h.waiting.has('req-text-only'), true);
  } finally {
    await h.close();
  }
});

test('submit_answer rejects SVG missing viewBox, containing <style>/<script>, and unclosed <g>', async () => {
  const h = await createMockHarness();
  try {
    h.queue.push({ id: 'req-bad-svg', prompt: '画图', cwd: h.home, validate: 'answer' });
    await h.callTool('next_request');

    const badSvg =
      '<svg><style>.a{fill:red}</style><script>alert(1)</script><g><rect x="0" y="0" width="50" height="50"/></svg>';

    const r = await h.callTool('submit_answer', {
      request_id: 'req-bad-svg',
      blocks: [
        { t: 'text', md: '说明' },
        { t: 'view', kind: 'draw', title: '坏图', alt: '坏图', svg: badSvg },
      ],
    });
    assert.equal(r.isError, true);
    const msg = r.content[0].text;
    assert.match(msg, /svg_root_and_viewbox/);
    assert.match(msg, /svg_balanced_tags/);
    assert.match(msg, /svg_forbidden_tags/);
    assert.match(msg, /viewBox/);
    assert.equal(h.answers.length, 0);
  } finally {
    await h.close();
  }
});

test('submit_answer rejects steps[].svg with <foreignObject> or non-SVG strings', async () => {
  const h = await createMockHarness();
  try {
    h.queue.push({ id: 'req-bad-steps', prompt: '分步画图', cwd: h.home, validate: 'answer' });
    await h.callTool('next_request');

    const r1 = await h.callTool('submit_answer', {
      request_id: 'req-bad-steps',
      blocks: [
        { t: 'text', md: '分步说明' },
        {
          t: 'view',
          kind: 'steps',
          title: '分步图',
          steps: [
            { say: '第一步', svg: '<svg viewBox="0 0 200 100"><foreignObject width="100" height="50"><div>hi</div></foreignObject></svg>' },
            { say: '第二步', svg: 'not an svg at all' },
          ],
        },
      ],
    });
    assert.equal(r1.isError, true);
    const msg = r1.content[0].text;
    assert.match(msg, /svg_forbidden_tags/);
    assert.match(msg, /svg_root_and_viewbox/);
    assert.equal(h.answers.length, 0);
  } finally {
    await h.close();
  }
});

test('submit_answer accepts valid SVG with XML prolog and leading comment via both blocks and text', async () => {
  const h = await createMockHarness();
  try {
    h.queue.push(
      { id: 'req-prolog-blocks', prompt: '画图 1', cwd: h.home, validate: 'answer' },
      { id: 'req-prolog-text', prompt: '画图 2', cwd: h.home, validate: 'answer' },
    );
    await h.callTool('next_request');
    await h.callTool('next_request');

    const blocks = [
      { t: 'text', md: '带 XML 声明的合法图示。' },
      { t: 'view', kind: 'draw', title: '请求流向', alt: '两个框和一条连线', svg: PROLOG_SVG },
    ];
    const rBlocks = await h.callTool('submit_answer', { request_id: 'req-prolog-blocks', blocks });
    assert.notEqual(rBlocks.isError, true);

    const rawText = blocks.map((o) => JSON.stringify(o)).join('\n');
    const rText = await h.callTool('submit_answer', { request_id: 'req-prolog-text', text: rawText });
    assert.notEqual(rText.isError, true);

    assert.equal(h.answers.length, 2);
    for (const ans of h.answers) {
      const v = validateAnswer(ans.text, { requireView: true });
      assert.equal(v.ok, true, `expected delivered answer to pass validateAnswer, got: ${v.errors.join('; ')}`);
    }
  } finally {
    await h.close();
  }
});

test('submit_answer accepts single-backslash LaTeX JSON via text and string-item blocks', async () => {
  const h = await createMockHarness();
  try {
    h.queue.push(
      { id: 'req-latex-text', prompt: '公式 1', cwd: h.home, validate: 'answer' },
      { id: 'req-latex-blocks', prompt: '公式 2', cwd: h.home, validate: 'answer' },
    );
    await h.callTool('next_request');
    await h.callTool('next_request');

    // Intentionally single-backslash LaTeX (\alpha, \sum, \frac) inside raw JSON strings
    const rawLatexTextLine = '{"t":"text","md":"公式 $\\alpha + \\sum_{i=1}^n \\frac{1}{i}$ 展示求和。"}'.replace(/\\\\/g, '\\');
    const viewLine = JSON.stringify({ t: 'view', kind: 'draw', title: '示意', alt: '示意', svg: VALID_SVG });

    const rText = await h.callTool('submit_answer', {
      request_id: 'req-latex-text',
      text: rawLatexTextLine + '\n' + viewLine,
    });
    assert.notEqual(rText.isError, true);

    const rBlocks = await h.callTool('submit_answer', {
      request_id: 'req-latex-blocks',
      blocks: [rawLatexTextLine, { t: 'view', kind: 'draw', title: '示意', alt: '示意', svg: VALID_SVG }],
    });
    assert.notEqual(rBlocks.isError, true);

    assert.equal(h.answers.length, 2);
    for (const ans of h.answers) {
      const v = validateAnswer(ans.text, { requireView: true });
      assert.equal(v.ok, true, `expected normalized LaTeX answer to pass validateAnswer, got: ${v.errors.join('; ')}`);
      assert.match(v.objs[0].md, /\\alpha/);
      assert.match(v.objs[0].md, /\\sum/);
      assert.match(v.objs[0].md, /\\frac/);
    }
  } finally {
    await h.close();
  }
});

test('rejected submission leaves APP_QUEUE job waiting and retry with same request_id succeeds', async () => {
  const h = await createMockHarness();
  try {
    h.queue.push({ id: 'req-retry', prompt: '画图', cwd: h.home, validate: 'answer' });
    await h.callTool('next_request');

    // First attempt: invalid (text-only)
    const r1 = await h.callTool('submit_answer', {
      request_id: 'req-retry',
      blocks: [{ t: 'text', md: '只有文字' }],
    });
    assert.equal(r1.isError, true);
    assert.equal(h.answers.length, 0);
    assert.equal(h.waiting.has('req-retry'), true);

    // Second attempt: fixed with valid view block and same request_id
    const r2 = await h.callTool('submit_answer', {
      request_id: 'req-retry',
      blocks: [
        { t: 'text', md: '补上图示' },
        { t: 'view', kind: 'draw', title: '请求流向', alt: '两个框和一条连线', svg: VALID_SVG },
      ],
    });
    assert.notEqual(r2.isError, true);
    assert.equal(h.answers.length, 1);
    assert.equal(h.answers[0].id, 'req-retry');
    assert.equal(h.waiting.has('req-retry'), false);
  } finally {
    await h.close();
  }
});

test('next_request with validate: repair allows single text block repair and defaults uncached ids to json', async () => {
  const h = await createMockHarness();
  try {
    h.queue.push({ id: 'req-repair-1', prompt: '修单个文字块', cwd: h.home, validate: 'repair' });
    const picked = await h.callTool('next_request');
    assert.equal(picked.structuredContent.request.id, 'req-repair-1');
    assert.equal(picked.structuredContent.request.validate, 'repair');

    // Single text block should pass when validate is 'repair'
    const r = await h.callTool('submit_answer', {
      request_id: 'req-repair-1',
      blocks: [{ t: 'text', md: '修复后的单个文字块。' }],
    });
    assert.notEqual(r.isError, true);
    assert.equal(h.answers.length, 1);
    assert.equal(h.answers[0].id, 'req-repair-1');

    // Cache entry was cleared: uncached request_id defaults to 'json' mode and reaches /__app/answer (404 gone)
    const rUncached = await h.callTool('submit_answer', {
      request_id: 'req-repair-1',
      blocks: [{ title: '未缓存的普通 JSON' }],
    });
    assert.equal(rUncached.isError, true);
    assert.match(rUncached.content[0].text, /没人等了/);
    assert.equal(h.answers.length, 2);
  } finally {
    await h.close();
  }
});

test('non-answer phases (open_topic, probe, title, tidy, dream_topic, dream_global) deliver plain JSON to /__app/answer', async () => {
  const h = await createMockHarness();
  try {
    const cases = [
      {
        phase: 'open_topic',
        req: { id: 'req-open-topic', prompt: '开题', cwd: h.home, validate: 'json' },
        payload: { title: 'TCP 三次握手', scope: '传输层连接建立', brief: '通过状态机与序列号讲解握手过程' },
        via: 'text',
      },
      {
        phase: 'probe',
        req: { id: 'req-probe', prompt: '问基础', cwd: h.home, validate: 'json' },
        payload: { questions: [{ q: '你之前了解过 TCP/IP 吗？', multi: false, options: ['没接触过', '用过 HTTP', '写过 socket'] }] },
        via: 'blocks',
      },
      {
        phase: 'title',
        req: { id: 'req-title', prompt: '起标题', cwd: h.home, validate: 'json' },
        payload: { title: '为什么需要第三次握手？' },
        via: 'text',
      },
      {
        phase: 'tidy',
        req: { id: 'req-tidy', prompt: '整理目录', cwd: h.home, validate: 'json' },
        payload: { chapters: [{ title: '连接建立', items: ['q1', 'q2'] }] },
        via: 'blocks',
      },
      {
        phase: 'dream_topic',
        // Missing validate field should default to 'json'
        req: { id: 'req-dream-topic', prompt: '项目做梦', cwd: h.home },
        payload: { summary: '已理解握手与挥手', notes: ['补充半连接队列直觉'] },
        via: 'text',
      },
      {
        phase: 'dream_global',
        // Unrecognized validate value should default to 'json'
        req: { id: 'req-dream-global', prompt: '总做梦', cwd: h.home, validate: 'unknown_mode' },
        payload: { themes: [{ name: '计算机网络', topics: ['tcp-handshake'] }] },
        via: 'blocks',
      },
    ];

    for (const c of cases) {
      h.queue.push(c.req);
      const picked = await h.callTool('next_request');
      assert.equal(picked.structuredContent.request.id, c.req.id);

      const args = c.via === 'blocks'
        ? { request_id: c.req.id, blocks: [c.payload] }
        : { request_id: c.req.id, text: JSON.stringify(c.payload) };
      const res = await h.callTool('submit_answer', args);
      assert.notEqual(res.isError, true, `expected phase ${c.phase} to succeed, got: ${res.content?.[0]?.text}`);
    }

    assert.equal(h.answers.length, 6);
    for (let i = 0; i < cases.length; i++) {
      assert.equal(h.answers[i].id, cases[i].req.id);
      assert.deepEqual(JSON.parse(h.answers[i].text.trim()), cases[i].payload);
    }

    // Invalid JSON in 'json' mode should still be rejected locally without calling /__app/answer
    h.queue.push({ id: 'req-bad-json', prompt: '开题', cwd: h.home, validate: 'json' });
    await h.callTool('next_request');
    const badJson = await h.callTool('submit_answer', {
      request_id: 'req-bad-json',
      text: '{"title": "未闭合',
    });
    assert.equal(badJson.isError, true);
    assert.equal(h.answers.length, 6);
    assert.equal(h.waiting.has('req-bad-json'), true);
  } finally {
    await h.close();
  }
});

test('submit_answer passes parseable JSON through after 2 local visual-validation rejections', async () => {
  const h = await createMockHarness();
  try {
    h.queue.push({ id: 'req-cap', prompt: '画图讲解', cwd: h.home, validate: 'answer' });
    await h.callTool('next_request');

    const badVisualBlocks = [{ t: 'text', md: '只有文字，一直没画图。' }];

    // 1st local rejection
    const r1 = await h.callTool('submit_answer', { request_id: 'req-cap', blocks: badVisualBlocks });
    assert.equal(r1.isError, true);
    assert.match(r1.content[0].text, /view_required/);
    assert.equal(h.answers.length, 0);
    assert.equal(h.waiting.has('req-cap'), true);

    // 2nd local rejection
    const r2 = await h.callTool('submit_answer', { request_id: 'req-cap', blocks: badVisualBlocks });
    assert.equal(r2.isError, true);
    assert.match(r2.content[0].text, /view_required/);
    assert.equal(h.answers.length, 0);
    assert.equal(h.waiting.has('req-cap'), true);

    // Unparseable JSON after 2 rejections must still be rejected
    const rUnparseable = await h.callTool('submit_answer', { request_id: 'req-cap', text: '{"t":"text","md":"broken' });
    assert.equal(rUnparseable.isError, true);
    assert.equal(h.answers.length, 0);
    assert.equal(h.waiting.has('req-cap'), true);

    // 3rd parseable submission (after 2 local rejections) passes through to /__app/answer for backend repairAnswer
    const r3 = await h.callTool('submit_answer', { request_id: 'req-cap', blocks: badVisualBlocks });
    assert.notEqual(r3.isError, true);
    assert.equal(h.answers.length, 1);
    assert.equal(h.answers[0].id, 'req-cap');
    assert.deepEqual(JSON.parse(h.answers[0].text.trim()), badVisualBlocks[0]);
    assert.equal(h.waiting.has('req-cap'), false);
  } finally {
    await h.close();
  }
});

test('end-to-end with real serve.mjs: /__app/next exposes validate mode for answer and json phases', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-mcp-e2e-'));
  const port = await getFreePort();
  const topicDir = path.join(home, 'demo-topic');
  fs.mkdirSync(path.join(topicDir, 'data', 'qa'), { recursive: true });
  fs.writeFileSync(
    path.join(topicDir, 'topic.json'),
    JSON.stringify({ title: '测试主题', brief: '测试', questions: [] }),
  );
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ agent: 'app' }));

  const srv = spawn(process.execPath, [SERVE, 'run'], {
    cwd: REPO,
    env: {
      ...process.env,
      VIBE_LEARNING_HOME: home,
      VIBE_LEARNING_PORT: String(port),
      VIBE_LEARNING_AGENT: 'app',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const base = `http://127.0.0.1:${port}`;
  let mcp;
  try {
    // Wait for serve.mjs to be ready
    for (let i = 0; i < 60; i++) {
      try {
        const r = await fetch(base + '/__vl');
        if (r.ok) break;
      } catch { /* retrying */ }
      await new Promise((r) => setTimeout(r, 100));
    }

    mcp = spawnMcpClient(port, home);

    // Start an /api/ask request in the background (it will queue in APP_QUEUE)
    const askPromise = fetch(base + '/demo-topic/api/ask', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify({
        turns: [{ role: 'user', content: '解释一下 HTTP 请求' }],
        qa: { id: 'q1', q: '解释一下 HTTP 请求', at: '2026-01-01T00:00:00Z' },
      }),
    }).then((r) => r.text());

    // Poll next_request via MCP until the queued job appears
    let req = null;
    for (let i = 0; i < 40; i++) {
      const picked = await mcp.callTool('next_request');
      if (picked.structuredContent?.request) {
        req = picked.structuredContent.request;
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(req, 'expected serve.mjs to enqueue ask request');
    assert.equal(req.validate, 'answer');

    // First submit invalid text-only answer -> rejected locally by mcp-server.mjs
    const badRes = await mcp.callTool('submit_answer', {
      request_id: req.id,
      blocks: [{ t: 'text', md: '纯文字回退' }],
    });
    assert.equal(badRes.isError, true);
    assert.match(badRes.content[0].text, /view_required/);

    // Second submit valid answer with XML prolog + LaTeX -> accepted and delivered to serve.mjs
    const rawLatexLine = '{"t":"text","md":"公式 $\\alpha + \\sum_i x_i$ 说明请求过程。"}'.replace(/\\\\/g, '\\');
    const okRes = await mcp.callTool('submit_answer', {
      request_id: req.id,
      blocks: [
        rawLatexLine,
        { t: 'view', kind: 'draw', title: '请求流向', alt: '两个框和一条连线', svg: PROLOG_SVG },
      ],
    });
    assert.notEqual(okRes.isError, true);

    const sseBody = await askPromise;
    assert.match(sseBody, /请求流向/);
    assert.match(sseBody, /"done":true/);

    // Also verify /api/new (open_topic + probe) enqueues with validate: 'json' and accepts plain JSON
    const newResp = await fetch(base + '/api/new', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify({ q: '学习 TCP 三次握手' }),
    });
    assert.equal(newResp.ok, true);

    let jsonReq = null;
    for (let i = 0; i < 40; i++) {
      const picked = await mcp.callTool('next_request');
      if (picked.structuredContent?.request) {
        jsonReq = picked.structuredContent.request;
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(jsonReq, 'expected serve.mjs to enqueue open_topic/probe request');
    assert.equal(jsonReq.validate, 'json');

    const jsonRes = await mcp.callTool('submit_answer', {
      request_id: jsonReq.id,
      text: JSON.stringify({ title: 'TCP 三次握手', scope: '传输层', brief: '讲解握手过程', questions: [{ q: '了解网络吗？', options: ['了解', '不了解'] }] }),
    });
    assert.notEqual(jsonRes.isError, true);
  } finally {
    if (mcp) await mcp.close();
    srv.kill('SIGTERM');
    await new Promise((resolve) => {
      const t = setTimeout(() => {
        srv.kill('SIGKILL');
        resolve();
      }, 2000);
      srv.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
    });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('formatValidationError covers every gate in QUALITY_GATES with actionable repair guidance', () => {
  assert.equal(QUALITY_GATES.length, 14);
  for (const gate of QUALITY_GATES) {
    assert.ok(QUALITY_GATE_HINTS[gate], `Expected QUALITY_GATE_HINTS to define ${gate}`);
    const gates = Object.fromEntries(QUALITY_GATES.map((g) => [g, g !== gate]));
    const msg = formatValidationError({ gates, errors: [`模拟失败：${gate}`] }, { fromText: false });
    assert.ok(msg.includes(gate), `Expected formatted error to mention gate ${gate}, got:\n${msg}`);
    assert.ok(
      msg.includes(QUALITY_GATE_HINTS[gate]),
      `Expected formatted error for ${gate} to include its repair hint, got:\n${msg}`,
    );
  }
  const highlightMsg = formatValidationError(
    { gates: { svg_highlight_contrast: false }, errors: ['高亮配色不匹配'] },
    { fromText: false },
  );
  assert.match(highlightMsg, /svg_highlight_contrast/);
  assert.match(highlightMsg, /--marker-ink/);
  assert.match(highlightMsg, /--accent-ink/);
});

test('submit_answer failing solely on svg_highlight_contrast returns gate name and --marker-ink/--accent-ink guidance and accepts fixed retry', async () => {
  const h = await createMockHarness();
  try {
    h.queue.push({ id: 'req-contrast-only', prompt: '画高亮图', cwd: h.home, validate: 'answer' });
    await h.callTool('next_request');

    const badContrastSvg =
      '<svg viewBox="0 0 400 140">' +
      '<path d="M 40 30 H 200 V 90 H 40 Z" style="fill:var(--accent)"/>' +
      '<text x="120" y="66" text-anchor="middle" style="fill:#fff">核心步骤</text>' +
      '<line x1="200" y1="60" x2="320" y2="60" style="stroke:var(--ink-2)"/>' +
      '</svg>';

    const rBad = await h.callTool('submit_answer', {
      request_id: 'req-contrast-only',
      blocks: [
        { t: 'text', md: '说明核心步骤。' },
        { t: 'view', kind: 'draw', title: '高亮步骤', alt: '高亮步骤', svg: badContrastSvg },
      ],
    });
    assert.equal(rBad.isError, true);
    const msg = rBad.content[0].text;
    assert.match(msg, /svg_highlight_contrast/);
    assert.match(msg, /--marker-ink/);
    assert.match(msg, /--accent-ink/);
    assert.equal(h.answers.length, 0);

    const fixedSvg = badContrastSvg.replace('style="fill:#fff"', 'style="fill:var(--accent-ink)"');
    const rFixed = await h.callTool('submit_answer', {
      request_id: 'req-contrast-only',
      blocks: [
        { t: 'text', md: '说明核心步骤。' },
        { t: 'view', kind: 'draw', title: '高亮步骤', alt: '高亮步骤', svg: fixedSvg },
      ],
    });
    assert.notEqual(rFixed.isError, true);
    assert.equal(h.answers.length, 1);
  } finally {
    await h.close();
  }
});

const CARD_VALID_SVG =
  '<svg viewBox="0 0 280 180">' +
  '<rect x="16" y="45" width="96" height="60" rx="8" style="fill:var(--accent-soft);stroke:var(--accent)"/>' +
  '<text x="64" y="80" text-anchor="middle" font-size="13">请求</text>' +
  '<line x1="112" y1="75" x2="168" y2="75" style="stroke:var(--accent);stroke-width:2"/>' +
  '<rect x="168" y="45" width="96" height="60" rx="8" style="fill:var(--sheet);stroke:var(--ink-3)"/>' +
  '<text x="216" y="80" text-anchor="middle" font-size="13">响应</text>' +
  '</svg>';

const CARD_SOFT_HEIGHT_SVG =
  '<svg viewBox="0 0 280 220">' +
  '<rect x="16" y="30" width="96" height="60" rx="8" style="fill:var(--accent-soft);stroke:var(--accent)"/>' +
  '<text x="64" y="65" text-anchor="middle" font-size="13">请求</text>' +
  '<line x1="112" y1="60" x2="168" y2="60" style="stroke:var(--accent);stroke-width:2"/>' +
  '<rect x="168" y="30" width="96" height="60" rx="8" style="fill:var(--sheet);stroke:var(--ink-3)"/>' +
  '<text x="216" y="65" text-anchor="middle" font-size="13">响应</text>' +
  '</svg>';

const VALID_STEPS_BLOCK = {
  t: 'view',
  kind: 'steps',
  title: '分步演示',
  alt: '两步流程',
  steps: [{ say: '第一步发出请求' }, { say: '第二步返回响应' }],
  svg:
    '<svg viewBox="0 0 280 160">' +
    '<g data-say="1"><text x="16" y="24" font-size="12">第一步发出请求</text></g>' +
    '<rect x="16" y="50" width="90" height="50" rx="8" style="fill:var(--accent-soft);stroke:var(--accent)"/>' +
    '<text x="61" y="80" text-anchor="middle" font-size="12">客户端</text>' +
    '<g data-step="2"><line x1="106" y1="75" x2="166" y2="75" style="stroke:var(--accent);stroke-width:2"/>' +
    '<rect x="166" y="50" width="90" height="50" rx="8" style="fill:var(--sheet);stroke:var(--ink-3)"/>' +
    '<text x="211" y="80" text-anchor="middle" font-size="12">服务端</text></g>' +
    '<g data-say="2"><text x="16" y="135" font-size="12">第二步返回响应</text></g>' +
    '</svg>',
};

test('formatValidationError includes narrow-card 300x240 and no-steps guidance when card is true', () => {
  const vbMsg = formatValidationError(
    { gates: { svg_root_and_viewbox: false }, errors: ['侧栏备注卡片 viewBox 超限'] },
    { fromText: false, card: true },
  );
  assert.match(vbMsg, /svg_root_and_viewbox/);
  assert.match(vbMsg, /300/);
  assert.match(vbMsg, /240/);
  assert.match(vbMsg, /200/);

  const schemaMsg = formatValidationError(
    { gates: { view_schema: false }, errors: ['侧栏备注卡片禁用 steps'] },
    { fromText: false, card: true },
  );
  assert.match(schemaMsg, /view_schema/);
  assert.match(schemaMsg, /steps/);
  assert.match(schemaMsg, /300/);
  assert.match(schemaMsg, /240/);
  assert.match(schemaMsg, /200/);

  // Non-card mode should not include narrow-card specific hints
  const wideMsg = formatValidationError(
    { gates: { svg_root_and_viewbox: false, view_schema: false }, errors: ['模拟错误'] },
    { fromText: false, card: false },
  );
  assert.doesNotMatch(wideMsg, /侧栏备注卡片/);
});

test('submit_answer enforces card: true in both answer and repair modes and accepts compact retry', async () => {
  const h = await createMockHarness();
  try {
    // 1. answer mode with card: true
    h.queue.push({ id: 'req-card-answer', prompt: '窄卡回答', cwd: h.home, validate: 'answer', card: true });
    const pickedAnswer = await h.callTool('next_request');
    assert.equal(pickedAnswer.structuredContent.request.card, true);

    // Oversized 720x220 draw SVG is rejected locally
    const rWide = await h.callTool('submit_answer', {
      request_id: 'req-card-answer',
      blocks: [
        { t: 'text', md: '窄卡说明。' },
        { t: 'view', kind: 'draw', title: '过宽图', alt: '过宽图', svg: VALID_SVG },
      ],
    });
    assert.equal(rWide.isError, true);
    assert.match(rWide.content[0].text, /svg_root_and_viewbox/);
    assert.match(rWide.content[0].text, /300/);
    assert.match(rWide.content[0].text, /240/);
    assert.match(rWide.content[0].text, /200/);
    assert.equal(h.answers.length, 0);
    assert.equal(h.waiting.has('req-card-answer'), true);

    // Forbidden steps block is also rejected locally (2nd reject)
    const rSteps = await h.callTool('submit_answer', {
      request_id: 'req-card-answer',
      blocks: [
        { t: 'text', md: '窄卡分步。' },
        VALID_STEPS_BLOCK,
      ],
    });
    assert.equal(rSteps.isError, true);
    assert.match(rSteps.content[0].text, /view_schema/);
    assert.match(rSteps.content[0].text, /steps/);
    assert.equal(h.answers.length, 0);

    // Compact 280x180 draw SVG passes on retry with same request_id
    const rFixed = await h.callTool('submit_answer', {
      request_id: 'req-card-answer',
      blocks: [
        { t: 'text', md: '窄卡修正说明。' },
        { t: 'view', kind: 'draw', title: '紧凑图', alt: '紧凑图', svg: CARD_VALID_SVG },
      ],
    });
    assert.notEqual(rFixed.isError, true);
    assert.equal(h.answers.length, 1);
    assert.equal(h.answers[0].id, 'req-card-answer');

    // 2. repair mode with card: true
    h.queue.push({ id: 'req-card-repair', prompt: '窄卡修图', cwd: h.home, validate: 'repair', card: true });
    await h.callTool('next_request');

    const rRepairWide = await h.callTool('submit_answer', {
      request_id: 'req-card-repair',
      blocks: [{ t: 'view', kind: 'draw', title: '过宽修图', alt: '过宽修图', svg: VALID_SVG }],
    });
    assert.equal(rRepairWide.isError, true);
    assert.match(rRepairWide.content[0].text, /svg_root_and_viewbox/);
    assert.equal(h.answers.length, 1);

    const rRepairSteps = await h.callTool('submit_answer', {
      request_id: 'req-card-repair',
      blocks: [VALID_STEPS_BLOCK],
    });
    assert.equal(rRepairSteps.isError, true);
    assert.match(rRepairSteps.content[0].text, /view_schema/);
    assert.equal(h.answers.length, 1);

    const rRepairOk = await h.callTool('submit_answer', {
      request_id: 'req-card-repair',
      blocks: [{ t: 'view', kind: 'draw', title: '紧凑修图', alt: '紧凑修图', svg: CARD_VALID_SVG }],
    });
    assert.notEqual(rRepairOk.isError, true);
    assert.equal(h.answers.length, 2);
    assert.equal(h.answers[1].id, 'req-card-repair');

    // 3. MAX_LOCAL_REJECTS (2) passthrough still works for card: true
    h.queue.push({ id: 'req-card-cap', prompt: '窄卡兜底', cwd: h.home, validate: 'answer', card: true });
    await h.callTool('next_request');
    const badCardBlocks = [
      { t: 'text', md: '持续过宽' },
      { t: 'view', kind: 'draw', title: '过宽图', alt: '过宽图', svg: VALID_SVG },
    ];
    assert.equal((await h.callTool('submit_answer', { request_id: 'req-card-cap', blocks: badCardBlocks })).isError, true);
    assert.equal((await h.callTool('submit_answer', { request_id: 'req-card-cap', blocks: badCardBlocks })).isError, true);
    assert.equal(h.answers.length, 2);
    const rPass = await h.callTool('submit_answer', { request_id: 'req-card-cap', blocks: badCardBlocks });
    assert.notEqual(rPass.isError, true);
    assert.equal(h.answers.length, 3);
    assert.equal(h.answers[2].id, 'req-card-cap');
  } finally {
    await h.close();
  }
});

test('end-to-end with real serve.mjs: /__app/next propagates card: true, dedupe key isolates card vs wide, and repair keeps card: true', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-mcp-card-e2e-'));
  const port = await getFreePort();
  const topicDir = path.join(home, 'card-topic');
  fs.mkdirSync(path.join(topicDir, 'data', 'qa'), { recursive: true });
  fs.writeFileSync(
    path.join(topicDir, 'topic.json'),
    JSON.stringify({ title: '窄卡测试主题', brief: '测试窄卡透传', questions: [] }),
  );
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ agent: 'app' }));

  const srv = spawn(process.execPath, [SERVE, 'run'], {
    cwd: REPO,
    env: {
      ...process.env,
      VIBE_LEARNING_HOME: home,
      VIBE_LEARNING_PORT: String(port),
      VIBE_LEARNING_AGENT: 'app',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const base = `http://127.0.0.1:${port}`;
  let mcp;
  try {
    for (let i = 0; i < 60; i++) {
      try {
        const r = await fetch(base + '/__vl');
        if (r.ok) break;
      } catch { /* retrying */ }
      await new Promise((r) => setTimeout(r, 100));
    }

    mcp = spawnMcpClient(port, home);

    // Enqueue identical prompt concurrently: one card: true (note thread) and one wide (main thread)
    const sameTurns = [{ role: 'user', content: '解释一下 TCP 握手' }];
    const cardAskPromise = fetch(base + '/card-topic/api/ask', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify({
        turns: sameTurns,
        qa: { id: 'q-card', q: '解释一下 TCP 握手', at: '2026-01-01T00:00:00Z', thread: 't-card', card: true },
      }),
    }).then((r) => r.text());

    const wideAskPromise = fetch(base + '/card-topic/api/ask', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify({
        turns: sameTurns,
        qa: { id: 'q-wide', q: '解释一下 TCP 握手', at: '2026-01-01T00:00:01Z', thread: 't-wide' },
      }),
    }).then((r) => r.text());

    // Poll until both distinct jobs are picked (dedupe key must NOT merge card vs wide)
    const picked = [];
    for (let i = 0; i < 50 && picked.length < 2; i++) {
      const res = await mcp.callTool('next_request');
      if (res.structuredContent?.request) picked.push(res.structuredContent.request);
      else await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(picked.length, 2, 'expected card and wide requests with same prompt to enqueue separately');
    assert.notEqual(picked[0].id, picked[1].id);
    const cardReq = picked.find((r) => r.card === true);
    const wideReq = picked.find((r) => r.card === false);
    assert.ok(cardReq, 'expected one request with card: true');
    assert.ok(wideReq, 'expected one request with card: false');
    assert.equal(cardReq.validate, 'answer');
    assert.equal(wideReq.validate, 'answer');

    // Wide request accepts 720x220 SVG
    const wideSubmit = await mcp.callTool('submit_answer', {
      request_id: wideReq.id,
      blocks: [
        { t: 'text', md: '宽页解释。' },
        { t: 'view', kind: 'draw', title: '宽页图示', alt: '宽页图示', svg: VALID_SVG },
      ],
    });
    assert.notEqual(wideSubmit.isError, true);
    const wideSse = await wideAskPromise;
    assert.match(wideSse, /"done":true/);

    // Card request rejects 720x220 SVG twice, then passes through on 3rd attempt -> triggers repairAnswer with card: true
    const oversizedCardBlocks = [
      { t: 'text', md: '窄卡过宽。' },
      { t: 'view', kind: 'draw', title: '过宽窄卡图', alt: '过宽窄卡图', svg: VALID_SVG },
    ];
    assert.equal((await mcp.callTool('submit_answer', { request_id: cardReq.id, blocks: oversizedCardBlocks })).isError, true);
    assert.equal((await mcp.callTool('submit_answer', { request_id: cardReq.id, blocks: oversizedCardBlocks })).isError, true);
    const passthrough = await mcp.callTool('submit_answer', { request_id: cardReq.id, blocks: oversizedCardBlocks });
    assert.notEqual(passthrough.isError, true);

    // serve.mjs repairAnswer should enqueue a repair job that also carries card: true
    let repairReq = null;
    for (let i = 0; i < 40; i++) {
      const res = await mcp.callTool('next_request');
      if (res.structuredContent?.request) {
        repairReq = res.structuredContent.request;
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(repairReq, 'expected serve.mjs repairAnswer to enqueue a repair request');
    assert.equal(repairReq.validate, 'repair');
    assert.equal(repairReq.card, true);

    // Repair job also rejects steps locally, then accepts compact draw SVG
    const badRepair = await mcp.callTool('submit_answer', {
      request_id: repairReq.id,
      blocks: [VALID_STEPS_BLOCK],
    });
    assert.equal(badRepair.isError, true);
    assert.match(badRepair.content[0].text, /view_schema/);

    const okRepair = await mcp.callTool('submit_answer', {
      request_id: repairReq.id,
      blocks: [{ t: 'view', kind: 'draw', title: '修好的窄卡图', alt: '修好的窄卡图', svg: CARD_VALID_SVG }],
    });
    assert.notEqual(okRepair.isError, true);

    const cardSse = await cardAskPromise;
    assert.match(cardSse, /修好的窄卡图/);
    assert.match(cardSse, /"done":true/);
  } finally {
    if (mcp) await mcp.close();
    srv.kill('SIGTERM');
    await new Promise((resolve) => {
      const t = setTimeout(() => {
        srv.kill('SIGKILL');
        resolve();
      }, 2000);
      srv.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
    });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('render.mjs checkTopic detects persisted card: true oversized draw, forbidden steps, and soft-height warnings', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-check-topic-card-'));
  const dir = path.join(tmpRoot, 'card-check-topic');
  try {
    fs.mkdirSync(path.join(dir, 'data', 'qa'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'topic.json'),
      JSON.stringify({
        slug: 'card-check-topic',
        title: '离线窄卡校验测试',
        learner: '测试学习者',
        brief: '测试 checkTopic 透传 qa.card',
        starters: ['示例问题一', '示例问题二'],
      }),
    );

    const writeQa = (qa) => fs.writeFileSync(path.join(dir, 'data', 'qa', `${qa.id}.json`), JSON.stringify(qa));

    writeQa({
      id: 'qa-card-oversize',
      at: '2026-01-01T00:00:00Z',
      q: '过宽窄卡',
      card: true,
      blocks: [
        { t: 'text', md: '说明' },
        { t: 'view', kind: 'draw', title: '过宽图', alt: '过宽图', svg: VALID_SVG },
      ],
    });
    writeQa({
      id: 'qa-card-steps',
      at: '2026-01-01T00:00:01Z',
      q: '窄卡翻页图',
      card: true,
      blocks: [
        { t: 'text', md: '说明' },
        VALID_STEPS_BLOCK,
      ],
    });
    writeQa({
      id: 'qa-card-soft-height',
      at: '2026-01-01T00:00:02Z',
      q: '窄卡高度偏高',
      card: true,
      blocks: [
        { t: 'text', md: '说明' },
        { t: 'view', kind: 'draw', title: '偏高图', alt: '偏高图', svg: CARD_SOFT_HEIGHT_SVG },
      ],
    });
    writeQa({
      id: 'qa-card-ok',
      at: '2026-01-01T00:00:03Z',
      q: '合格窄卡',
      card: true,
      blocks: [
        { t: 'text', md: '说明' },
        { t: 'view', kind: 'draw', title: '合格图', alt: '合格图', svg: CARD_VALID_SVG },
      ],
    });
    writeQa({
      id: 'qa-wide-ok',
      at: '2026-01-01T00:00:04Z',
      q: '合格宽页',
      blocks: [
        { t: 'text', md: '说明' },
        { t: 'view', kind: 'draw', title: '宽图', alt: '宽图', svg: VALID_SVG },
        VALID_STEPS_BLOCK,
      ],
    });

    const res = checkTopic(dir);
    assert.equal(res.errors.length, 0, `unexpected errors: ${res.errors.join('; ')}`);
    assert.ok(
      res.warnings.some((w) => w.includes('qa-card-oversize.json') && w.includes('viewBox 尺寸超限')),
      `expected oversized card warning, got: ${res.warnings.join('\n')}`,
    );
    assert.ok(
      res.warnings.some((w) => w.includes('qa-card-steps.json') && w.includes('禁用 kind 为 steps')),
      `expected forbidden steps card warning, got: ${res.warnings.join('\n')}`,
    );
    assert.ok(
      res.warnings.some((w) => w.includes('qa-card-soft-height.json') && w.includes('高度偏高')),
      `expected soft-height card warning, got: ${res.warnings.join('\n')}`,
    );
    assert.equal(
      res.warnings.some((w) => w.includes('qa-card-ok.json')),
      false,
      `expected no warning for valid compact card, got: ${res.warnings.join('\n')}`,
    );
    assert.equal(
      res.warnings.some((w) => w.includes('qa-wide-ok.json')),
      false,
      `expected no warning for wide page, got: ${res.warnings.join('\n')}`,
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
