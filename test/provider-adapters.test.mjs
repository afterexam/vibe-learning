import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import vm from 'node:vm';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');

// Isolate serve.mjs module state in a temp directory before importing
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-adapter-test-'));
process.env.VIBE_LEARNING_HOME = TMP_ROOT;
process.env.VIBE_LEARNING_PORT = '4197';
delete process.env.VIBE_LEARNING_FAST_KEY;
delete process.env.VIBE_LEARNING_WAJO_KEY;

const serveMod = await import('../serve.mjs');
const {
  SYSTEM,
  PROVIDER_ADAPTERS,
  getAdapter,
  listAdapters,
  buildPromptEnvelope,
  formatTurnsTranscript,
  negotiateImages,
  checkAnswer,
  validateAnswer,
  startClaude,
  startAgy,
  startApp,
  startWajo,
  startOpenAI,
  writeAppToken,
  handle,
} = serveMod;

const VALID_ANSWER = [
  JSON.stringify({ t: 'text', md: '先看整体结构。' }),
  JSON.stringify({ t: 'view', kind: 'draw', title: '示意图', alt: '一个框', svg: '<svg viewBox="0 0 200 100"><rect x="10" y="10" width="180" height="80"/></svg>' }),
].join('\n');

const MALFORMED_JSON_ANSWER = '{"t":"text","md":"hello"\n{"t":"view","kind":"draw","svg":"<svg></svg>"';
const INCOMPLETE_SVG_ANSWER = [
  JSON.stringify({ t: 'text', md: '有图的回答' }),
  JSON.stringify({ t: 'view', kind: 'draw', title: '残缺图', svg: '<svg viewBox="0 0 200 100"><rect x="10" y="10"/>' }),
].join('\n');

function createTinyPng(dir, name = 'up-0123456789abcdef01234567.png') {
  const mediaDir = path.join(dir, 'media');
  fs.mkdirSync(mediaDir, { recursive: true });
  // 1x1 transparent PNG
  const buf = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  const file = path.join(mediaDir, name);
  fs.writeFileSync(file, buf);
  return { name, file, kind: 'image', mime: 'image/png', url: '' };
}

function createTopic(slug) {
  const dir = path.join(TMP_ROOT, slug);
  fs.mkdirSync(path.join(dir, 'data', 'qa'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'topic.json'), JSON.stringify({ title: '测试主题', slug, mode: 'deep' }));
  return dir;
}

test.after(() => {
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

test('1. All six modes register through shared adapter contract with explicit capability flags', () => {
  const adapters = listAdapters();
  const ids = adapters.map((a) => a.id).sort();
  assert.deepEqual(ids, ['agy', 'app', 'balanced', 'claude', 'custom', 'openai']);

  for (const { id, capabilities } of adapters) {
    assert.ok(PROVIDER_ADAPTERS[id], `adapter ${id} exists in PROVIDER_ADAPTERS`);
    assert.equal(typeof capabilities.systemRole, 'string', `${id}.systemRole`);
    assert.equal(typeof capabilities.multiTurn, 'boolean', `${id}.multiTurn`);
    assert.equal(typeof capabilities.streaming, 'boolean', `${id}.streaming`);
    assert.equal(typeof capabilities.vision, 'string', `${id}.vision`);
    assert.equal(capabilities.validation, true, `${id}.validation must be true`);
  }

  // Non-streaming bridges must explicitly declare streaming: false and document the transport limit
  for (const id of ['app', 'balanced']) {
    const cap = getAdapter(id).capabilities;
    assert.equal(cap.streaming, false, `${id} should declare streaming: false`);
    assert.ok(typeof cap.streamingNote === 'string' && cap.streamingNote.length > 10, `${id} should document streaming transport limit`);
  }

  // Message-capable backends declare native systemRole and multiTurn
  for (const id of ['openai', 'custom']) {
    const cap = getAdapter(id).capabilities;
    assert.equal(cap.systemRole, 'native');
    assert.equal(cap.multiTurn, true);
    assert.equal(cap.streaming, true);
  }
});

test('2. Shared prompt envelope preserves structured multi-turn history and isolates SYSTEM without personal-assistant guardrails', () => {
  const turns = [
    { role: 'user', content: '什么是哈希表？' },
    { role: 'assistant', content: '哈希表通过哈希函数把键映射到槽位。' },
    { role: 'user', content: '冲突了怎么办？' },
  ];

  // OpenAI and custom preserve structured multi-turn messages with dedicated system role
  for (const id of ['openai', 'custom']) {
    const env = buildPromptEnvelope({ adapter: getAdapter(id), turns, mode: id });
    assert.ok(Array.isArray(env.messages), `${id} produces messages array`);
    assert.equal(env.messages.length, 4);
    assert.equal(env.messages[0].role, 'system');
    assert.ok(env.messages[0].content.includes(SYSTEM));
    assert.deepEqual(env.messages.slice(1), turns);
  }

  // Claude isolates system separately from userText
  const claudeEnv = buildPromptEnvelope({ adapter: getAdapter('claude'), turns, tools: 'learn', cwd: TMP_ROOT });
  assert.ok(claudeEnv.system.includes(SYSTEM));
  assert.ok(!claudeEnv.userText.includes(SYSTEM));
  assert.ok(claudeEnv.userText.includes('冲突了怎么办？'));

  // agy, app, balanced isolate SYSTEM in an explicit system header
  for (const id of ['agy', 'app', 'balanced']) {
    const env = buildPromptEnvelope({ adapter: getAdapter(id), turns, tools: 'learn', cwd: TMP_ROOT });
    assert.ok(env.fullPrompt.startsWith('【系统指令】\n'), `${id} starts with explicit system header`);
    assert.ok(env.fullPrompt.includes(SYSTEM), `${id} includes SYSTEM`);
    assert.ok(env.fullPrompt.includes('\n\n【用户消息】\n'), `${id} separates user message section`);
    assert.ok(env.fullPrompt.includes('冲突了怎么办？'));
  }

  // balanced mode must not contain personal-assistant guardrails
  const balEnv = buildPromptEnvelope({ adapter: getAdapter('balanced'), turns, cwd: TMP_ROOT });
  for (const banned of ['打电话', '发邮件', '发消息', '下单', '付款', '授权']) {
    assert.ok(!balEnv.system.includes(banned), `balanced system prompt must not mention ${banned}`);
    assert.ok(!balEnv.fullPrompt.includes(banned), `balanced fullPrompt must not mention ${banned}`);
  }
});

test('3. Image capability negotiation prevents silent drops across claude, agy, app, openai, balanced, and custom', async () => {
  const topicDir = createTopic('img-test');
  const img = createTinyPng(topicDir);

  // Without a vision preprocessor, claude / agy / app must return explicit unsupported_image errors
  for (const [name, fn] of [['claude', startClaude], ['agy', startAgy], ['app', startApp]]) {
    const run = fn({
      turns: [{ role: 'user', content: '看看这张图' }],
      images: [img],
      cwd: topicDir,
      tools: 'none',
      canDescribeImagesFn: () => false,
    });
    const res = await run.done;
    assert.equal(res.error, 'unsupported_image', `${name} must return unsupported_image when vision preprocessor is unavailable`);
    assert.ok(res.message.includes(name), `${name} error message names the mode`);
  }

  // With a vision preprocessor, claude / agy / app negotiate preprocess strategy and inject description
  for (const id of ['claude', 'agy', 'app']) {
    const res = await negotiateImages(getAdapter(id), {
      images: [img],
      mode: id,
      describeImagesFn: async () => '图1：一个包含输入和输出箭头的流程图',
    });
    assert.equal(res.ok, true);
    assert.equal(res.strategy, 'preprocess');
    assert.ok(res.imageText.includes('图1：一个包含输入和输出箭头的流程图'));
  }

  // OpenAI deep mode negotiates preprocess or unsupported_image; fast mode negotiates native
  const deepNoVision = await negotiateImages(getAdapter('openai'), {
    images: [img],
    mode: 'deep',
    canDescribeImagesFn: () => false,
  });
  assert.equal(deepNoVision.ok, false);
  assert.equal(deepNoVision.error, 'unsupported_image');

  const prevAgent = process.env.VIBE_LEARNING_AGENT;
  const prevFast = process.env.VIBE_LEARNING_FAST_KEY;
  process.env.VIBE_LEARNING_AGENT = 'openai';
  process.env.VIBE_LEARNING_FAST_KEY = 'test-fast-key';
  try {
    const fastNative = await negotiateImages(getAdapter('openai'), { images: [img], mode: 'fast' });
    assert.equal(fastNative.ok, true);
    assert.equal(fastNative.strategy, 'native');
    const env = buildPromptEnvelope({
      adapter: getAdapter('openai'),
      turns: [{ role: 'user', content: '看图' }],
      mode: 'fast',
      images: fastNative.nativeImages,
    });
    assert.ok(Array.isArray(env.messages[1].content));
    assert.equal(env.messages[1].content[1].type, 'image_url');
    assert.ok(env.messages[1].content[1].image_url.url.startsWith('data:image/png;base64,'));
  } finally {
    if (prevAgent === undefined) delete process.env.VIBE_LEARNING_AGENT; else process.env.VIBE_LEARNING_AGENT = prevAgent;
    if (prevFast === undefined) delete process.env.VIBE_LEARNING_FAST_KEY; else process.env.VIBE_LEARNING_FAST_KEY = prevFast;
  }

  // Balanced mode uses native-url when public URL is available, else preprocess or unsupported_image
  const balUrl = await negotiateImages(getAdapter('balanced'), {
    images: [{ ...img, url: 'https://example.com/topic/media/up-test01.png' }],
    mode: 'balanced',
    canDescribeImagesFn: () => false,
  });
  assert.equal(balUrl.ok, true);
  assert.equal(balUrl.strategy, 'native-url');
  assert.ok(balUrl.imageText.includes('https://example.com/topic/media/up-test01.png'));

  const balNoVision = await negotiateImages(getAdapter('balanced'), {
    images: [img],
    mode: 'balanced',
    canDescribeImagesFn: () => false,
  });
  assert.equal(balNoVision.ok, false);
  assert.equal(balNoVision.error, 'unsupported_image');

  // Custom mode always negotiates native image_url
  const customImg = await negotiateImages(getAdapter('custom'), { images: [img], mode: 'custom' });
  assert.equal(customImg.ok, true);
  assert.equal(customImg.strategy, 'native');
});

test('4. checkAnswer & validateAnswer enforce valid JSON and complete <svg> blocks', () => {
  assert.equal(validateAnswer(VALID_ANSWER).ok, true);
  assert.equal(validateAnswer('').ok, false);
  assert.equal(validateAnswer(MALFORMED_JSON_ANSWER).ok, false);
  assert.equal(validateAnswer(MALFORMED_JSON_ANSWER).error, 'format');
  assert.equal(validateAnswer(INCOMPLETE_SVG_ANSWER).ok, false);
  assert.equal(validateAnswer(INCOMPLETE_SVG_ANSWER).error, 'format');
  assert.ok(checkAnswer(INCOMPLETE_SVG_ANSWER).error.includes('<svg>'));
});

test('5. HTTP endpoints enforce checkAnswer across appRoute, customSubmit, and api/ask (plus multi-turn customPrompt)', async () => {
  const topicDir = createTopic('http-test');
  const img = createTinyPng(topicDir, 'up-abcdef0123456789abcdef01.png');
  writeAppToken();
  const token = fs.readFileSync(path.join(TMP_ROOT, '.app-token'), 'utf8').trim();

  // Start in-process server using serve.mjs handle()
  const server = http.createServer((req, res) => { handle(req, res); });
  await new Promise((ok) => server.listen(4197, '127.0.0.1', ok));
  const base = 'http://127.0.0.1:4197';
  const hdrs = { 'Content-Type': 'application/json', Origin: base };

  try {
    // 5a. customPrompt preserves structured multi-turn history and attaches native image_url
    const prRes = await fetch(base + '/http-test/api/prompt', {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        turns: [
          { role: 'user', content: '第一问' },
          { role: 'assistant', content: '第一答' },
          { role: 'user', content: '结合图片再讲讲' },
        ],
        images: [img.name],
        qa: { id: 'q-prompt-1', at: '2026-12-22T00:00:00Z', q: '结合图片再讲讲' },
      }),
    });
    assert.equal(prRes.status, 200);
    const prJson = await prRes.json();
    assert.equal(prJson.messages.length, 4);
    assert.equal(prJson.messages[0].role, 'system');
    assert.equal(prJson.messages[1].role, 'user');
    assert.equal(prJson.messages[2].role, 'assistant');
    assert.equal(prJson.messages[3].role, 'user');
    assert.ok(Array.isArray(prJson.messages[3].content));
    assert.equal(prJson.messages[3].content[1].type, 'image_url');

    // 5b. customSubmit rejects malformed JSON and incomplete <svg>, accepts valid answer
    for (const [label, badText] of [['malformed JSON', MALFORMED_JSON_ANSWER], ['incomplete SVG', INCOMPLETE_SVG_ANSWER]]) {
      const r = await fetch(base + '/http-test/api/submit', {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({ qa: { id: 'q-bad-custom', at: '2026-12-22T00:00:00Z', q: 'q' }, text: badText }),
      });
      assert.equal(r.status, 422, `customSubmit rejects ${label}`);
      const j = await r.json();
      assert.equal(j.error, 'format');
      assert.equal(fs.existsSync(path.join(topicDir, 'data', 'qa', 'q-bad-custom.json')), false);
    }

    const goodSub = await fetch(base + '/http-test/api/submit', {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ qa: { id: 'q-good-custom', at: '2026-12-22T00:00:00Z', q: 'q' }, text: VALID_ANSWER }),
    });
    assert.equal(goodSub.status, 200);
    assert.equal(fs.existsSync(path.join(topicDir, 'data', 'qa', 'q-good-custom.json')), true);

    // 5c. appRoute rejects malformed JSON and incomplete <svg> with 422 and keeps job open until valid answer arrives
    const appRun = startApp({
      turns: [{ role: 'user', content: '画一张图' }],
      images: [img],
      cwd: topicDir,
      tools: 'none',
      describeImagesFn: async () => '图1：测试图内容',
    });
    // Wait a tick for async image negotiation to enqueue the job
    await new Promise((r) => setTimeout(r, 30));
    const nextRes = await fetch(base + '/__app/next', { headers: { 'X-VL-Token': token } });
    assert.equal(nextRes.status, 200);
    const nextJson = await nextRes.json();
    assert.ok(nextJson.request && nextJson.request.id);
    assert.ok(nextJson.request.prompt.includes('【系统指令】'));
    assert.ok(nextJson.request.prompt.includes('图1：测试图内容'));

    for (const badText of [MALFORMED_JSON_ANSWER, INCOMPLETE_SVG_ANSWER]) {
      const badApp = await fetch(base + '/__app/answer', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-VL-Token': token },
        body: JSON.stringify({ id: nextJson.request.id, text: badText }),
      });
      assert.equal(badApp.status, 422);
      const j = await badApp.json();
      assert.equal(j.error, 'format');
    }

    const okApp = await fetch(base + '/__app/answer', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-VL-Token': token },
      body: JSON.stringify({ id: nextJson.request.id, text: VALID_ANSWER }),
    });
    assert.equal(okApp.status, 200);
    const appResult = await appRun.done;
    assert.equal(appResult.text, VALID_ANSWER);
  } finally {
    await new Promise((ok) => server.close(ok));
  }
});

test('6. api/ask enforces checkAnswer and preserves multi-turn messages against an OpenAI-compatible backend', async () => {
  const capturedBodies = [];
  let responsePayload = VALID_ANSWER;

  // Mock OpenAI-compatible SSE server
  const mockApi = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      capturedBodies.push(JSON.parse(body));
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      const mid = Math.ceil(responsePayload.length / 2);
      const chunks = [responsePayload.slice(0, mid), responsePayload.slice(mid)];
      for (const piece of chunks) {
        res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: piece } }] }) + '\n\n');
      }
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  await new Promise((ok) => mockApi.listen(0, '127.0.0.1', ok));
  const mockPort = mockApi.address().port;

  // Spawn an isolated serve.mjs run pointing at mock OpenAI server
  const runRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-ask-test-'));
  const topicDir = path.join(runRoot, 'demo');
  fs.mkdirSync(path.join(topicDir, 'data', 'qa'), { recursive: true });
  fs.writeFileSync(path.join(topicDir, 'topic.json'), JSON.stringify({ title: 'Demo', slug: 'demo', mode: 'deep' }));
  const port = 4198;
  const child = spawn(process.execPath, [path.join(REPO, 'serve.mjs'), 'run'], {
    env: {
      ...process.env,
      VIBE_LEARNING_HOME: runRoot,
      VIBE_LEARNING_PORT: String(port),
      VIBE_LEARNING_AGENT: 'openai',
      VIBE_LEARNING_OPENAI_BASE: `http://127.0.0.1:${mockPort}/v1`,
      VIBE_LEARNING_OPENAI_MODEL: 'mock-model',
      VIBE_LEARNING_OPENAI_KEY: 'sk-test',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(base + '/__vl');
      if (r.ok) break;
    } catch { /* wait */ }
    await new Promise((r) => setTimeout(r, 100));
  }

  try {
    const postAsk = async (turns, id) => {
      const r = await fetch(base + '/demo/api/ask', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base },
        body: JSON.stringify({ turns, mode: 'deep', qa: { id, at: '2026-12-22T00:00:00Z', q: 'q' } }),
      });
      const text = await r.text();
      return text.trim().split('\n').map((l) => JSON.parse(l));
    };

    // Valid answer passes and preserves multi-turn structure
    responsePayload = VALID_ANSWER;
    const okEvents = await postAsk([
      { role: 'user', content: '第一轮问题' },
      { role: 'assistant', content: '第一轮回答' },
      { role: 'user', content: '第二轮追问' },
    ], 'qa-ok');
    const lastOk = okEvents.at(-1);
    assert.equal(lastOk.done, true);
    assert.equal(lastOk.text, VALID_ANSWER);
    assert.equal(capturedBodies[0].messages.length, 4);
    assert.equal(capturedBodies[0].messages[0].role, 'system');
    assert.equal(capturedBodies[0].messages[2].role, 'assistant');

    // Incomplete SVG triggers targeted repair in api/ask: bad view block is dropped, valid text is kept
    responsePayload = INCOMPLETE_SVG_ANSWER;
    const badSvgEvents = await postAsk([{ role: 'user', content: '画残缺图' }], 'qa-bad-svg');
    const lastBadSvg = badSvgEvents.at(-1);
    assert.equal(lastBadSvg.done, true);
    assert.equal(lastBadSvg.droppedBlocks, 1);
    assert.ok(lastBadSvg.text.includes('有图的回答'));
    assert.ok(Array.isArray(lastBadSvg.validationErrors) && lastBadSvg.validationErrors.length > 0);

    // Malformed JSON is rejected by checkAnswer in api/ask
    responsePayload = MALFORMED_JSON_ANSWER;
    const badJsonEvents = await postAsk([{ role: 'user', content: '坏格式' }], 'qa-bad-json');
    const lastBadJson = badJsonEvents.at(-1);
    assert.equal(lastBadJson.error, 'format');
  } finally {
    child.kill('SIGTERM');
    await new Promise((ok) => mockApi.close(ok));
    fs.rmSync(runRoot, { recursive: true, force: true });
  }
});

test('7. vendor/vl-custom-api.js complete() emits incremental onDelta callbacks from SSE stream', async () => {
  const code = fs.readFileSync(path.join(REPO, 'vendor', 'vl-custom-api.js'), 'utf8');
  const sseChunks = [
    'data: {"choices":[{"delta":{"reasoning_content":"先想一下"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"{\\"t\\":\\"text\\",\\"md\\":\\"你好\\"}\\n"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"{\\"t\\":\\"view\\",\\"kind\\":\\"draw\\",\\"svg\\":\\"<svg></svg>\\"}"}}]}\n\n',
    'data: [DONE]\n\n',
  ];
  const enc = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const c of sseChunks) controller.enqueue(enc.encode(c));
      controller.close();
    },
  });

  const capturedAuth = [];
  const sandbox = {
    window: {},
    location: { protocol: 'http:' },
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    TextDecoder,
    URL,
    fetch: async (url, init) => {
      capturedAuth.push({ url, auth: init.headers.Authorization });
      return {
        ok: true,
        status: 200,
        headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'text/event-stream' : null) },
        body: stream,
      };
    },
  };
  vm.runInNewContext(code, sandbox);
  const VLC = sandbox.window.VLCustom;
  assert.ok(VLC && typeof VLC.complete === 'function');

  const deltas = [];
  const fullSnapshots = [];
  const progress = [];
  const out = await VLC.complete(
    { base: 'https://api.example.com/v1', key: 'sk-browser-only', model: 'gpt-4o-mini' },
    [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }],
    {
      onDelta: (delta, full) => { deltas.push(delta); fullSnapshots.push(full); },
      onProgress: (p) => progress.push(p),
    },
  );

  assert.equal(deltas.length, 2);
  assert.equal(fullSnapshots[0], deltas[0]);
  assert.equal(fullSnapshots[1], deltas[0] + deltas[1]);
  assert.equal(out.text, deltas.join(''));
  assert.equal(out.thought, 4);
  assert.ok(progress.length >= 1);
  // Key goes directly to the user-configured provider, never to serve.mjs
  assert.equal(capturedAuth[0].url, 'https://api.example.com/v1/chat/completions');
  assert.equal(capturedAuth[0].auth, 'Bearer sk-browser-only');
});

test('formatTurnsTranscript safely returns empty string for undefined, null, or empty turns', () => {
  assert.equal(formatTurnsTranscript(undefined), '');
  assert.equal(formatTurnsTranscript(null), '');
  assert.equal(formatTurnsTranscript([]), '');
  assert.equal(formatTurnsTranscript([{ role: 'user', content: '你好' }]), '你好');
});
