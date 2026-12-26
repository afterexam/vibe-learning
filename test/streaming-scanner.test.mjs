import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawn } from 'node:child_process';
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
const ROOT = path.resolve(HERE, '..');
const TEMPLATE_PATH = path.join(ROOT, 'template.html');

function loadScannerContext() {
  const html = fs.readFileSync(TEMPLATE_PATH, 'utf8');
  const mathJs = fs.readFileSync(path.join(ROOT, 'vendor', 'vl-math.js'), 'utf8');
  const sIdx = html.indexOf('const fixEscapes =');
  const eIdx = html.indexOf('function toBlocks(objs, raw)');
  assert(sIdx >= 0 && eIdx >= 0, 'Scanner functions not found in template.html');
  let brace = 0;
  let endPos = -1;
  for (let i = html.indexOf('{', eIdx); i < html.length; i++) {
    if (html[i] === '{') brace++;
    else if (html[i] === '}') {
      brace--;
      if (brace === 0) { endPos = i + 1; break; }
    }
  }
  assert(endPos > eIdx, 'Could not find end of toBlocks');
  const snippet = html.slice(sIdx, endPos);

  let jsonParseCount = 0;
  const origParse = JSON.parse;
  const ctx = vm.createContext({
    window: {},
    JSON: {
      parse(s, ...rest) {
        jsonParseCount++;
        return origParse.call(JSON, s, ...rest);
      },
      stringify: JSON.stringify,
    },
    console: { warn() {} },
    str: (x) => typeof x === 'string' && x.trim().length > 0,
    RENDER: { draw: () => '', steps: () => '', formula: () => '' },
  });
  ctx.globalThis = ctx.window;
  vm.runInContext(mathJs, ctx);
  vm.runInContext(snippet, ctx);
  return {
    ctx,
    getParseCount: () => jsonParseCount,
    resetParseCount: () => { jsonParseCount = 0; },
  };
}

test('scanStep produces exact same objs and tail as full scan(text) across arbitrary chunk boundaries', () => {
  const { ctx } = loadScannerContext();
  // Construct a tricky payload with escaped quotes, nested braces, LaTeX single backslashes,
  // unicode escapes, and an invalid JSON line mixed in.
  const lines = [
    '{"t":"text","md":"Hello \\"world\\" with braces {a:{b:1}} and math $\\frac{\\theta}{\\varphi + \\beta}$ and $\\mu, \\nu, \\nabla, \\\\$ and \\u03b1"}',
    '{"t":"view","kind":"draw","title":"Nested {diagram}","svg":"<svg viewBox=\\"0 0 200 100\\"><text x=\\"10\\" y=\\"20\\">$\\frac{1}{2}$</text></svg>"}',
    '{not valid json at all: [1, 2, }',
    '{"t":"view","kind":"steps","title":"Steps","steps":[{"md":"Step 1: $\\theta_1$"},{"md":"Step 2: \\"quoted\\""}],"svg":"<svg viewBox=\\"0 0 100 100\\"><rect data-step=\\"1\\" width=\\"10\\" height=\\"10\\"/></svg>"}',
    '{"t":"fold","kind":"quiz","title":"参考答案与解析（含 $\\\\frac{1}{2}$）","md":"（1）选 A；\\n（2）代入 $\\\\theta$ 求解。"}',
    '{"t":"saved","path":"files/notes.md","note":"saved {ok}"}',
    '{"t":"text","md":"Trailing partial block with \\"quote\\" and {brace',
  ];
  const payload = lines.join('\n');

  for (const step of [1, 3, 7, 17, 64, 120]) {
    const st = ctx.createScan();
    for (let end = step; ; end += step) {
      const clamped = Math.min(end, payload.length);
      const slice = payload.slice(0, clamped);
      const inc = ctx.scanStep(st, slice);
      const full = ctx.scan(slice);
      assert.deepEqual(
        JSON.parse(JSON.stringify(inc.objs)),
        JSON.parse(JSON.stringify(full.objs)),
        `objs mismatch at step=${step}, end=${clamped}`
      );
      assert.equal(inc.tail, full.tail, `tail mismatch at step=${step}, end=${clamped}`);
      assert.equal(inc.dropped, full.dropped, `dropped mismatch at step=${step}, end=${clamped}`);
      assert.deepEqual(
        JSON.parse(JSON.stringify(inc.blocks)),
        JSON.parse(JSON.stringify(ctx.toBlocks(full.objs, ''))),
        `blocks mismatch at step=${step}, end=${clamped}`
      );
      if (clamped >= payload.length) break;
    }
  }

  // Deterministic pseudo-random chunk sizes
  let seed = 42;
  const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return (seed % 23) + 1; };
  const st = ctx.createScan();
  let off = 0;
  while (off < payload.length) {
    off = Math.min(payload.length, off + rand());
    const slice = payload.slice(0, off);
    const inc = ctx.scanStep(st, slice);
    const full = ctx.scan(slice);
    assert.deepEqual(JSON.parse(JSON.stringify(inc.objs)), JSON.parse(JSON.stringify(full.objs)));
    assert.equal(inc.tail, full.tail);
  }
  const foldBlock = st.blocks.find((b) => b.t === 'fold');
  assert.ok(foldBlock, 'scanStep must preserve completed fold(kind:quiz) block');
  assert.equal(foldBlock.kind, 'quiz');
  assert.ok(foldBlock.title.includes('参考答案与解析'));
  assert.ok(foldBlock.md.includes('选 A'));
});

test('toBlocks preserves valid fold blocks (with/without kind, pure fold) and drops malformed folds', () => {
  const { ctx } = loadScannerContext();
  const blocks = ctx.toBlocks([
    { t: 'fold', kind: ' quiz ', title: '参考答案', md: '第一步推导' },
    { t: 'fold', title: '无 kind 折叠块', md: '正文内容' },
    { t: 'fold', kind: '   ', title: '空白 kind 折叠块', md: '正文内容 2' },
    { t: 'fold', kind: 'raw', title: '老师原话', md: '原话内容' },
    { t: 'fold', kind: 'quiz', title: '   ', md: '缺标题应丢弃' },
    { t: 'fold', kind: 'quiz', title: '缺正文应丢弃', md: '   ' },
    { t: 'fold', kind: 'quiz', title: '无 md 字段' },
  ], '');
  const plain = JSON.parse(JSON.stringify(blocks));
  assert.deepEqual(plain, [
    { t: 'fold', title: '参考答案', md: '第一步推导', kind: 'quiz' },
    { t: 'fold', title: '无 kind 折叠块', md: '正文内容' },
    { t: 'fold', title: '空白 kind 折叠块', md: '正文内容 2' },
    { t: 'fold', title: '老师原话', md: '原话内容', kind: 'raw' },
  ]);

  // Pure fold answer must return the fold block rather than falling back to raw JSONL text or []
  const pureRaw = '{"t":"fold","kind":"quiz","title":"仅折叠块回答","md":"完整解析"}';
  const pureBlocks = JSON.parse(JSON.stringify(ctx.toBlocks(ctx.parseObjects(pureRaw), pureRaw)));
  assert.deepEqual(pureBlocks, [
    { t: 'fold', title: '仅折叠块回答', md: '完整解析', kind: 'quiz' },
  ]);
});

test('liveTailHTML and pendingTailHTML render default-collapsed fold preview and clear SVG throttle timer', () => {
  const html = fs.readFileSync(TEMPLATE_PATH, 'utf8');
  const mathJs = fs.readFileSync(path.join(ROOT, 'vendor', 'vl-math.js'), 'utf8');

  const sliceFn = (marker) => {
    const idx = html.indexOf(marker);
    assert(idx >= 0, `Marker not found: ${marker}`);
    let brace = 0;
    let end = -1;
    for (let i = html.indexOf('{', idx); i < html.length; i++) {
      if (html[i] === '{') brace++;
      else if (html[i] === '}') {
        brace--;
        if (brace === 0) { end = i + 1; break; }
      }
    }
    assert(end > idx, `Could not find end of ${marker}`);
    return html.slice(idx, end);
  };

  let clearedTimers = 0;
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const ctx = vm.createContext({
    window: {},
    console: { warn() {} },
    Date,
    Math,
    setTimeout,
    clearTimeout() { clearedTimers++; },
    arr: (v) => (Array.isArray(v) ? v : []),
    str: (x) => typeof x === 'string' && x.trim().length > 0,
    esc,
    mathText: (s) => esc(s),
    md: (s) => '<p>' + esc(s) + '</p>',
    RENDER: { draw: () => '', steps: () => '' },
    viewHTML: () => '<div class="view"></div>',
    keySteps: (h) => h,
    pendOf: () => null,
    renderPending: () => {},
    SVG_PREVIEW_THROTTLE_MS: 200,
  });
  ctx.globalThis = ctx.window;
  vm.runInContext(mathJs, ctx);
  vm.runInContext([
    'const fixEscapes = (s) => window.VLMath.fixEscapes(s);',
    sliceFn('function parseLoose(s)'),
    sliceFn('function repair(s)'),
    sliceFn('function foldTailHTML(o)'),
    sliceFn('function liveTailHTML(L, tail)'),
    sliceFn('function clearPendingPreview(p)'),
    sliceFn('function pendingViewSig(o)'),
    sliceFn('function pendingTailHTML(p, tail)'),
  ].join('\n'), ctx);

  // 1. Title-only unclosed fold (md not yet arrived)
  const titleOnly = '{"t":"fold","kind":"quiz","title":"参考答案与解析';
  const liveTitleHtml = ctx.liveTailHTML({ text: titleOnly }, 0);
  assert.match(liveTitleHtml, /^<details class="fold fold-quiz typing"><summary>参考答案与解析<\/summary><\/details>$/);
  assert.ok(!/\bopen\b/.test(liveTitleHtml), 'Streaming fold preview must stay collapsed (no open attr)');

  // 2. Pending tail clears prior SVG throttle timer before rendering fold preview
  const p = {
    qid: 'q1',
    t: '',
    text: titleOnly,
    scan: { blocks: [] },
    svgPreview: { blockIdx: 0, tail: 0, lastSvgRenderedAt: 0, lastHTML: '<svg/>', timer: 12345 },
  };
  const pendTitleHtml = ctx.pendingTailHTML(p, 0);
  assert.equal(pendTitleHtml, liveTitleHtml);
  assert.equal(clearedTimers, 1, 'pendingTailHTML must clear existing SVG throttle timer');
  assert.equal(p.svgPreview, null, 'pendingTailHTML must reset p.svgPreview');

  // 3. Unclosed fold with partial md still renders collapsed (no spoiler)
  const withMd = '{"t":"fold","kind":"quiz","title":"参考答案","md":"（1）选 A';
  const liveMdHtml = ctx.liveTailHTML({ text: withMd }, 0);
  assert.match(liveMdHtml, /^<details class="fold fold-quiz typing"><summary>参考答案<\/summary><div class="md"><p>（1）选 A<\/p><\/div><\/details>$/);
  assert.ok(!/\bopen\b/.test(liveMdHtml), 'Streaming fold with md must stay collapsed');

  p.text = withMd;
  assert.equal(ctx.pendingTailHTML(p, 0), liveMdHtml);

  // 4. Unclosed fold without kind & unclosed fold before title arrives
  const noKind = '{"t":"fold","title":"无类型折叠';
  assert.match(ctx.liveTailHTML({ text: noKind }, 0), /^<details class="fold typing"><summary>无类型折叠<\/summary><\/details>$/);
  const noTitle = '{"t":"fold","kind":"quiz"';
  assert.equal(ctx.liveTailHTML({ text: noTitle }, 0), '');
});

test('regression protection: completed blocks are parsed exactly once across streaming frames', () => {
  const { ctx, getParseCount, resetParseCount } = loadScannerContext();
  const lines = [];
  for (let i = 0; i < 12; i++) {
    if (i % 2 === 0) {
      lines.push(JSON.stringify({ t: 'text', md: `Block ${i}: ` + 'Streaming content with $\\frac{a}{b}$. '.repeat(20) }));
    } else {
      const svg = `<svg viewBox="0 0 400 200"><rect id="r${i}" width="100" height="50"/></svg>`;
      lines.push(JSON.stringify({ t: 'view', kind: 'draw', title: `Fig ${i}`, svg }));
    }
  }
  const payload = lines.join('\n') + '\n';
  const st = ctx.createScan();
  resetParseCount();
  let scannedBytes = 0;
  for (let off = 120; ; off += 120) {
    const end = Math.min(off, payload.length);
    const prevPos = st.pos;
    ctx.scanStep(st, payload.slice(0, end));
    scannedBytes += (st.pos - prevPos);
    if (end >= payload.length) break;
  }
  assert.equal(st.blocks.length, 12, 'Should produce 12 completed blocks');
  assert.equal(getParseCount(), 12, 'JSON.parse must be called exactly once per completed block (no reparsing)');
  assert.equal(scannedBytes, payload.length, 'Total scanned bytes must equal payload length (O(M))');
});

test('headless Chrome E2E: DOM stability, step preservation, mid-stream renderStream, and onStatus reset', async () => {
  const CHROME = process.env.CHROME || [
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ].find((p) => fs.existsSync(p));
  assert(CHROME, 'Chrome binary required for E2E test');

  const PORT = await getFreePort();
  const BASE = `http://127.0.0.1:${PORT}`;
  const SLUG = 'stream-test';
  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-stream-e2e-'));
  const HOME = path.join(TMP, 'home');
  const BIN = path.join(TMP, 'bin');
  const CHROME_PROF = path.join(TMP, 'chrome-prof');
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  fs.mkdirSync(BIN, { recursive: true });
  const topicDir = path.join(HOME, SLUG);
  fs.mkdirSync(path.join(topicDir, 'data', 'qa'), { recursive: true });
  fs.writeFileSync(path.join(topicDir, 'topic.json'), JSON.stringify({
    slug: SLUG,
    title: '流式增量渲染测试',
    learner: '测试学习者',
    scope: '验证 DOM 稳定性、一步步翻页保留与重置',
    brief: '测试底稿',
    starters: ['开始流式测试'],
  }, null, 2));

  // Mock claude controlled via a trigger file or question text:
  // - If prompt includes "RESET_TEST", emit a block, then tool_use (reset=true), then replacement block.
  // - Otherwise emit 3 completed blocks (text+math, svg draw, 3-step diagram) + slow trailing text block.
  const mockClaudePath = path.join(BIN, 'claude');
  fs.writeFileSync(mockClaudePath, `#!${process.execPath}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const delta = (t) => emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: t } } });
let stdin = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { stdin += c; });
process.stdin.on('end', async () => {
  const isReset = stdin.includes('RESET_TEST');
  if (isReset) {
    const stale = JSON.stringify({ t: 'text', md: 'STALE_BEFORE_RESET_BLOCK' }) + '\\n';
    delta(stale);
    await sleep(600);
    emit({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'topic.json' } }] } });
    await sleep(600);
    const fresh = JSON.stringify({ t: 'text', md: 'FRESH_AFTER_RESET_BLOCK' }) + '\\n';
    delta(fresh);
    await sleep(300);
    emit({ type: 'result', subtype: 'success', is_error: false, result: fresh });
    return;
  }
  const b0 = JSON.stringify({ t: 'text', md: '第一段正文：能量公式 $E = mc^2$ 与分数 $\\\\frac{\\\\theta}{\\\\varphi}$。' }) + '\\n';
  const b1 = JSON.stringify({
    t: 'view', kind: 'draw', title: '向量场示意',
    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 120"><defs><marker id="arr" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M0 0 L10 5 L0 10 z" fill="#468"/></marker></defs><rect x="20" y="25" width="120" height="60" rx="8" fill="#eef4ff" stroke="#468"/><text x="80" y="60" text-anchor="middle" font-size="14">$\\\\nabla \\\\cdot E$</text><line x1="140" y1="55" x2="220" y2="55" stroke="#468" stroke-width="2" marker-end="url(#arr)"/><rect x="220" y="25" width="120" height="60" rx="8" fill="#f3f8ee" stroke="#486"/><text x="280" y="60" text-anchor="middle" font-size="14">结果</text></svg>'
  }) + '\\n';
  const b2 = JSON.stringify({
    t: 'view', kind: 'steps', title: '三步演示图',
    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 100"><rect data-step="1" x="20" y="20" width="80" height="50" rx="6" fill="#eef" stroke="#468"/><rect data-step="2" x="120" y="20" width="80" height="50" rx="6" fill="#efe" stroke="#486"/><rect data-step="3" x="220" y="20" width="80" height="50" rx="6" fill="#fee" stroke="#844"/></svg>',
    steps: [{ md: '第一步：起点' }, { md: '第二步：转换' }, { md: '第三步：完成' }]
  }) + '\\n';
  const b3 = JSON.stringify({ t: 'text', md: '最后一段正在逐字流式输出的总结文字，用来验证前面已完成的块保持原节点不被重建。'.repeat(3) }) + '\\n';

  delta(b0);
  await sleep(150);
  delta(b1);
  await sleep(150);
  delta(b2);
  await sleep(150);
  // First send enough of b3 so repair() renders non-empty text in .pend-tail immediately
  delta(b3.slice(0, 30));
  await sleep(120);
  // Stream the rest of b3 slowly in small chunks so test can inspect DOM identity, click steps, and trigger renderStream
  for (let i = 30; i < b3.length; i += 8) {
    delta(b3.slice(i, i + 8));
    await sleep(120);
  }
  await sleep(250);
  emit({ type: 'result', subtype: 'success', is_error: false, result: b0 + b1 + b2 + b3 });
});
`, { mode: 0o755 });

  const server = spawn(process.execPath, [path.join(ROOT, 'serve.mjs'), 'run'], {
    env: {
      ...process.env,
      VIBE_LEARNING_HOME: HOME,
      VIBE_LEARNING_PORT: String(PORT),
      VIBE_LEARNING_AGENT: 'claude',
      PATH: `${BIN}:${process.env.PATH || ''}`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let serverLogs = '';
  server.stdout.on('data', (b) => { serverLogs += b; });
  server.stderr.on('data', (b) => { serverLogs += b; });

  let chromeProc = null;
  let ws = null;
  const cleanup = async () => {
    try { ws?.close(); } catch {}
    try { chromeProc?.kill('SIGKILL'); } catch {}
    try { server.kill('SIGTERM'); } catch {}
    await sleep(150);
    try {
      fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
    } catch { /* ignore late Chrome subprocess lock on tmp dir */ }
  };

  try {
    for (let i = 0; i < 60; i++) {
      try { if ((await fetch(`${BASE}/__vl`)).ok) break; } catch {}
      await sleep(100);
    }

    const CDP_PORT = await getFreePort();
    chromeProc = spawn(CHROME, [
      '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      `--remote-debugging-port=${CDP_PORT}`,
      `--user-data-dir=${CHROME_PROF}`,
      '--window-size=1280,900',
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
        throw new Error(`Chrome failed to spawn (cdpPort=${CDP_PORT}): ${chromeSpawnErr.message}\nstderr:\n${chromeStderr.trim() || '(empty)'}`);
      }
      if (chromeExit) {
        throw new Error(`Chrome exited before CDP was ready (cdpPort=${CDP_PORT}, code=${chromeExit.code}, signal=${chromeExit.signal})\nstderr:\n${chromeStderr.trim() || '(empty)'}`);
      }
      try {
        const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json`, { signal: AbortSignal.timeout(2000) });
        if (res.ok) {
          const tabs = await res.json();
          const page = Array.isArray(tabs)
            ? tabs.find((t) => t && t.type === 'page' && typeof t.webSocketDebuggerUrl === 'string' && t.webSocketDebuggerUrl)
            : null;
          if (page) {
            wsUrl = page.webSocketDebuggerUrl;
            break;
          }
          lastCdpErr = `no page target with webSocketDebuggerUrl in /json: ${JSON.stringify(tabs).slice(0, 300)}`;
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
        `Timed out waiting for Chrome CDP (${cdpTimeoutMs}ms, cdpPort=${CDP_PORT}, chrome=${exitInfo}, lastError=${lastCdpErr})\nstderr:\n${chromeStderr.trim() || '(empty)'}`
      );
    }
    ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', (err) => reject(new Error(`CDP WebSocket error: ${err?.message || err}`)), { once: true });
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
    await send('Page.navigate', { url: `${BASE}/${SLUG}/` });

    // Wait for page + connectLocal() to be ready (submit retries until [data-pend] mounts)
    for (let i = 0; i < 40; i++) {
      await sleep(100);
      const started = await ev(`(() => {
        if (document.querySelector('[data-pend]')) return true;
        const inp = document.getElementById('ask-input');
        const btn = document.getElementById('btn-send');
        if (!inp || !btn || btn.disabled) return false;
        inp.value = '请给我讲一下能量公式并画图';
        inp.dispatchEvent(new Event('input', { bubbles: true }));
        btn.click();
        return !!document.querySelector('[data-pend]');
      })()`);
      if (started) break;
    }

    // Wait until 3 completed blocks are in .pend-done AND .pend-tail has partial text
    let readyState = null;
    for (let i = 0; i < 50; i++) {
      await sleep(80);
      readyState = await ev(`(() => {
        const p = document.querySelector('[data-pend]');
        const toast = document.getElementById('toast')?.textContent || '';
        const qas = document.querySelectorAll('#main .qa[data-qa]').length;
        if (!p) return { ready: false, hasPend: false, toast, qas };
        const done = p.querySelector(':scope > .pend-done');
        const tail = p.querySelector(':scope > .pend-tail');
        return {
          ready: !!(done && done.children.length === 3 && tail && tail.textContent.trim().length > 0),
          hasPend: true,
          doneCount: done ? done.children.length : -1,
          tailText: tail ? tail.textContent.trim().slice(0, 40) : '',
          statusText: p.querySelector('.pend-status')?.textContent || '',
          toast,
          qas,
        };
      })()`);
      if (readyState.ready) break;
    }
    assert.equal(readyState.ready, true, 'Timed out waiting for streaming state: ' + JSON.stringify(readyState) + '\nServer logs:\n' + serverLogs);

    // Tag completed nodes and click "下一步" on the step diagram in .pend-done
    const midCheck1 = await ev(`(() => {
      const p = document.querySelector('[data-pend]');
      const done = p.querySelector(':scope > .pend-done');
      const tail = p.querySelector(':scope > .pend-tail');
      const status = p.querySelector(':scope > .pend-status');
      window.__DONE_NODES = [...done.children];
      window.__SVG_NODE = done.querySelector('.dw > svg');
      window.__MARKER_ID = done.querySelector('.dw > svg marker')?.id || '';
      const nextBtn = done.querySelector('.st [data-stmove="1"]');
      nextBtn.click();
      return {
        doneCount: done.children.length,
        hasTail: tail.children.length > 0,
        hasStatus: !!status && status.textContent.length > 0,
        svgFixed: window.__SVG_NODE?.dataset.fixed === '1',
        markerPrefixed: /^d\\d+-arr$/.test(window.__MARKER_ID),
        hasKatex: !!done.querySelector('.katex'),
        stepKey: done.querySelector('.st')?.dataset.key || '',
        activeStepIdx: [...done.querySelectorAll('.st .st-frame')].findIndex((f) => f.classList.contains('on')),
        tailLen1: tail.textContent.length,
      };
    })()`);
    assert.equal(midCheck1.doneCount, 3, 'Should have 3 completed blocks in .pend-done');
    assert.equal(midCheck1.hasTail, true, 'Should have active partial block in .pend-tail');
    assert.equal(midCheck1.hasStatus, true, 'Should have .pend-status');
    assert.equal(midCheck1.svgFixed, true, 'Completed SVG in .pend-done should have fixDrawings applied');
    assert.equal(midCheck1.markerPrefixed, true, 'Completed SVG marker ID should be prefixed');
    assert.equal(midCheck1.hasKatex, true, 'KaTeX math should be rendered');
    assert.match(midCheck1.stepKey, /^pending:.+:2$/, 'Steps block should have pending data-key');
    assert.equal(midCheck1.activeStepIdx, 1, 'Clicking next step should advance to step index 1');

    // Capture mid-stream screenshot
    const midShot = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync('/tmp/vl-streaming-mid.png', Buffer.from(midShot.data, 'base64'));

    // Wait several frames for more tail chunks to arrive and verify DOM node identity is preserved!
    await sleep(450);
    const midCheck2 = await ev(`(() => {
      const p = document.querySelector('[data-pend]');
      const done = p.querySelector(':scope > .pend-done');
      const tail = p.querySelector(':scope > .pend-tail');
      const curNodes = [...done.children];
      return {
        stillPending: !!p,
        sameCount: curNodes.length === window.__DONE_NODES.length,
        allSameIdentity: window.__DONE_NODES.every((n, i) => curNodes[i] === n),
        sameSvgIdentity: done.querySelector('.dw > svg') === window.__SVG_NODE,
        sameMarkerId: done.querySelector('.dw > svg marker')?.id === window.__MARKER_ID,
        activeStepIdx: [...done.querySelectorAll('.st .st-frame')].findIndex((f) => f.classList.contains('on')),
        tailLen2: tail.textContent.length,
      };
    })()`);
    assert.equal(midCheck2.stillPending, true, 'Answer should still be streaming');
    assert.equal(midCheck2.sameCount, true);
    assert.equal(midCheck2.allSameIdentity, true, 'Completed block DOM nodes in .pend-done must keep exact identity across frames');
    assert.equal(midCheck2.sameSvgIdentity, true, 'Completed SVG node must not be replaced');
    assert.equal(midCheck2.sameMarkerId, true, 'Completed SVG marker ID must not be rewritten');
    assert.equal(midCheck2.activeStepIdx, 1, 'Active step index must be preserved across frames');
    assert(midCheck2.tailLen2 > midCheck1.tailLen1, 'Trailing partial block should have advanced');

    // Trigger a mid-stream full re-mount via window resize / hash or matchMedia-like renderStream
    // (Clicking the title/nav or triggering hashchange isn't needed if we navigate to ~r and back!)
    await ev(`location.hash = '#t=~r'`);
    await sleep(150);
    await ev(`location.hash = ''`);
    await sleep(200);
    const rehydrateCheck = await ev(`(() => {
      const p = document.querySelector('[data-pend]');
      if (!p) return { stillPending: false };
      const done = p.querySelector(':scope > .pend-done');
      return {
        stillPending: true,
        doneCount: done.children.length,
        stepKey: done.querySelector('.st')?.dataset.key || '',
        activeStepIdx: [...done.querySelectorAll('.st .st-frame')].findIndex((f) => f.classList.contains('on')),
      };
    })()`);
    assert.equal(rehydrateCheck.stillPending, true, 'Should still be streaming after navigating back');
    assert.equal(rehydrateCheck.doneCount, 3, 'Mid-stream renderStream must rehydrate 3 completed blocks without duplicates');
    assert.match(rehydrateCheck.stepKey, /^pending:.+:2$/, 'Step key must be preserved after mid-stream remount');
    assert.equal(rehydrateCheck.activeStepIdx, 1, 'Step position must be preserved after mid-stream remount');

    // Wait for answer to settle
    for (let i = 0; i < 60; i++) {
      await sleep(150);
      const settled = await ev('!document.querySelector("[data-pend]") && document.querySelectorAll("#main .qa[data-qa]").length === 1');
      if (settled) break;
    }
    const settleCheck = await ev(`(() => {
      const qa = document.querySelector('#main .qa[data-qa]');
      return {
        hasQa: !!qa,
        activeStepIdx: [...qa.querySelectorAll('.st .st-frame')].findIndex((f) => f.classList.contains('on')),
        textCount: qa.querySelectorAll('.a-text').length,
        svgCount: qa.querySelectorAll('.dw > svg').length,
      };
    })()`);
    assert.equal(settleCheck.hasQa, true, 'Answer should settle into a saved QA');
    assert.equal(settleCheck.activeStepIdx, 1, 'Step index must migrate cleanly from pending to settled QA');
    assert.equal(settleCheck.textCount, 2, 'Should settle with 2 text blocks');
    assert.equal(settleCheck.svgCount, 2, 'Should settle with 2 SVG diagrams (draw + steps)');

    const settledShot = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync('/tmp/vl-streaming-settled.png', Buffer.from(settledShot.data, 'base64'));

    // 2. Test onStatus(st, true) mid-stream reset
    await ev(`(() => {
      const inp = document.getElementById('ask-input');
      inp.value = 'RESET_TEST 触发中途重置';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('btn-send').click();
    })()`);

    // Wait until STALE_BEFORE_RESET_BLOCK renders in .pend-done
    let sawStale = false;
    for (let i = 0; i < 40; i++) {
      await sleep(50);
      sawStale = await ev(`(() => {
        const p = document.querySelector('[data-pend] > .pend-done');
        return !!(p && p.textContent.includes('STALE_BEFORE_RESET_BLOCK'));
      })()`);
      if (sawStale) break;
    }
    assert.equal(sawStale, true, 'Should render initial block before reset');

    // Wait until FRESH_AFTER_RESET_BLOCK renders and STALE is gone
    let sawResetClean = false;
    for (let i = 0; i < 60; i++) {
      await sleep(80);
      const st = await ev(`(() => {
        const p = document.querySelector('[data-pend]');
        if (p) {
          const txt = p.textContent || '';
          return { done: false, hasFresh: txt.includes('FRESH_AFTER_RESET_BLOCK'), hasStale: txt.includes('STALE_BEFORE_RESET_BLOCK') };
        }
        const qas = [...document.querySelectorAll('#main .qa[data-qa]')];
        const last = qas[qas.length - 1];
        const txt = last ? last.textContent : '';
        return { done: qas.length === 2, hasFresh: txt.includes('FRESH_AFTER_RESET_BLOCK'), hasStale: txt.includes('STALE_BEFORE_RESET_BLOCK') };
      })()`);
      if (st.hasFresh && !st.hasStale) { sawResetClean = true; break; }
    }
    assert.equal(sawResetClean, true, 'onStatus(st, true) must clear .pend-done and scanner state without stale blocks');
  } finally {
    await cleanup();
  }
});
