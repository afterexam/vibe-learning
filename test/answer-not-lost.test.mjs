// 回答不能丢：断线的时机不巧、页面没来得及存、手机锁屏后醒来，最后存下来的都得是完整的回答；
// 模型真的报错时要把错误说出来，不能说成「还在后台接着写」；停止要真的停。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ANSWER = fs.readFileSync(path.join(REPO, 'eval', 'fixtures', 'answer-sample.txt'), 'utf8').trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((ok) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => ok(port)); }); });

async function serve(t, answerAfter) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-keep-'));
  const home = path.join(tmp, 'data');
  const bin = path.join(tmp, 'bin');
  fs.mkdirSync(bin);
  fs.mkdirSync(path.join(home, 't1', 'data', 'qa'), { recursive: true });
  fs.writeFileSync(path.join(home, 't1', 'topic.json'), JSON.stringify({ slug: 't1', title: 't1', scope: '测试', brief: '底稿', starters: ['问'] }));
  fs.writeFileSync(path.join(bin, 'claude'), `#!/usr/bin/env node
process.stdin.resume().on('end', () => setTimeout(() => {
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: ${JSON.stringify(ANSWER)}, usage: { input_tokens: 1, output_tokens: 1 } }) + '\\n');
}, ${answerAfter}));
`, { mode: 0o755 });
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [path.join(REPO, 'serve.mjs'), 'run'], {
    cwd: REPO,
    env: { ...process.env, HOME: tmp, USERPROFILE: tmp, VIBE_LEARNING_HOME: home, VIBE_LEARNING_PORT: String(port), VIBE_LEARNING_AGENT: 'claude', VIBE_LEARNING_DREAM: 'off', SENTRY_DSN: '', http_proxy: '', HTTP_PROXY: '', PATH: bin + path.delimiter + process.env.PATH },
    stdio: 'ignore',
  });
  t.after(async () => { const gone = new Promise((ok) => child.once('exit', ok)); child.kill('SIGKILL'); await gone; fs.rmSync(tmp, { recursive: true, force: true }); });
  for (let i = 0; i < 100; i++) { try { if ((await fetch(base + '/__vl')).ok) break; } catch { /* 还没起来 */ } await sleep(100); }
  const headers = { Origin: base, 'Content-Type': 'application/json' };
  return {
    base,
    headers,
    ask: (id, signal) => fetch(base + '/t1/api/ask', { method: 'POST', signal, headers, body: JSON.stringify({ turns: [{ role: 'user', content: '问' }], qa: { id, q: '问', at: new Date().toISOString() } }) }),
    doc: (id) => { try { return JSON.parse(fs.readFileSync(path.join(home, 't1', 'data', 'qa', id + '.json'), 'utf8')); } catch { return null; } },
  };
}
async function until(f, ms) {
  for (let i = 0; i < ms / 100; i++) { const v = await f(); if (v) return v; await sleep(100); }
  return null;
}

test('刚断线、回答就写完了：照样存下来', async (t) => {
  const s = await serve(t, 1200);
  const ctl = new AbortController();
  s.ask('q1', ctl.signal).catch(() => {});
  await sleep(700);
  ctl.abort();
  const d = await until(() => { const x = s.doc('q1'); return x && !x.pending ? x : null; }, 6000);
  assert.ok(d, '断线后 1.5 秒内答完的，也要存');
  assert.equal(d.raw.trim(), ANSWER);
});

test('回答送到了、页面却没存上：服务端补存；页面存过或删过的不动它', async (t) => {
  const s = await serve(t, 200);
  for (const id of ['lost', 'saved', 'undone']) await (await s.ask(id)).text();
  const put = (id) => fetch(s.base + '/t1/api/doc?path=qa/' + id, { method: 'PUT', headers: s.headers, body: JSON.stringify({ id, q: '问', at: '2026-01-01T00:00:00Z', blocks: [{ t: 'text', md: '页面存的' }] }) });
  await put('saved');
  await put('undone');
  await fetch(s.base + '/t1/api/doc?path=qa/undone', { method: 'DELETE', headers: s.headers });
  const d = await until(() => s.doc('lost'), 15000);
  assert.ok(d, '页面没存，服务端要补上');
  assert.equal(d.raw.trim(), ANSWER);
  await sleep(500);
  assert.equal(s.doc('saved').blocks[0].md, '页面存的');
  assert.equal(s.doc('undone'), null, '撤销掉的不能又冒出来');
});

test('页面关了、后台还在答的，点停止要真的停，占位也收掉', async (t) => {
  const s = await serve(t, 5000);
  const ctl = new AbortController();
  s.ask('q1', ctl.signal).catch(() => {});
  await sleep(200);
  ctl.abort();
  assert.ok(await until(() => s.doc('q1')?.pending, 5000), '断线后先放占位');
  const r = await fetch(s.base + '/t1/api/cancel?id=q1', { method: 'POST', headers: s.headers, body: '{}' });
  assert.equal((await r.json()).live, true);
  assert.ok(await until(() => !s.doc('q1'), 1500), '停了以后占位要没');
  assert.equal((await (await fetch(s.base + '/__vl')).json()).busy, false);
  await sleep(4500);
  assert.equal(s.doc('q1'), null, '停掉的回答不能又写回来');
});

const HTML = fs.readFileSync(path.join(REPO, 'template.html'), 'utf8');
const cut = (from, to) => { const a = HTML.indexOf(from); const b = HTML.indexOf(to, a); assert.ok(a > 0 && b > a, '找不到 ' + from); return HTML.slice(a, b); };

async function failAsk(error, { rev, text = '', stopAt = 0 }) {
  const seen = { toasts: [], settled: [], resync: 0, input: { value: '' }, errs: new Map() };
  let waits = 0;
  const p0 = {};
  const known = {
    S: {
      page: '', imgs: [], inputs: {}, pends: new Map(), errs: seen.errs, draft: null, db: { resync: () => { seen.resync++; } },
      sample: async (_turns, o) => { p0.signal = o.signal; o.onText({ text }); throw Object.assign(new Error(error.code), { text }, error); },
    },
    window: {}, VLC: null, ERR: { upstream_error: '出错', rate_limited: '问得太多' }, AbortController, console,
    setTimeout: (fn) => { waits++; if (waits === stopAt) known.ctl.abort(); setImmediate(fn); return 1; },
    clearTimeout: () => {}, setInterval: () => 1, clearInterval: () => {}, requestAnimationFrame: () => 1, cancelAnimationFrame: () => {},
    fetch: async () => rev(waits),
    $: (id) => (id === 'ask-input' ? seen.input : {}),
    ready: () => true, isSplit: () => false, retellOf: () => null, newId: () => 'q1', now: () => 'now', createScan: () => ({}), nearLesson: () => null, detectDetailIntent: () => false, mountPending: () => true, buildPrompt: () => '',
    parseObjects: (s) => s.split('\n').flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } }),
    toBlocks: (xs) => xs,
    arr: (v) => (Array.isArray(v) ? v : []),
    str: (v) => (v == null ? '' : String(v)),
    toast: (m) => seen.toasts.push(m),
    settle: async (_p, blocks, interrupted) => { seen.settled.push({ n: blocks.length, interrupted }); },
    pendOf: () => null,
  };
  Object.defineProperty(known, 'ctl', { get: () => ({ abort: () => [...known.S.pends.values()].forEach((p) => p.ctl.abort()) }) });
  const env = new Proxy(known, { has: (_t, k) => typeof k === 'string' && k !== 'fnResult' && !['Promise', 'Object', 'Array', 'String', 'Number', 'Date', 'JSON', 'encodeURIComponent', 'undefined'].includes(k), get: (o, k) => (k in o ? o[k] : typeof k === 'string' ? () => undefined : undefined) });
  const src = cut('  async function ask(question, opt) {', '  async function settle(');
  const run = vm.runInThisContext('(function (env) { with (env) { ' + src + '\nreturn ask; } })')(env);
  await run('问题', {});
  return seen;
}
const revOf = (j) => ({ ok: true, json: async () => j });
const BLOCK = JSON.stringify({ t: 'text', md: '第一块' }) + '\n';

test('页面：模型报错就把错误说出来，问题放回输入框', async () => {
  const s = await failAsk({ code: 'rate_limited' }, { rev: () => revOf({ lives: [{ id: 'q1', done: true }], docs: {} }) });
  assert.equal(s.errs.get('')?.msg, '问得太多');
  assert.equal(s.errs.get('')?.code, 'rate_limited');
  assert.deepEqual(s.toasts, []);
  assert.equal(s.input.value, '问题');
});

test('页面：收到一半断了，服务端存好了整段，就不拿半段去盖它', async () => {
  const s = await failAsk({ code: 'upstream_error', broken: true }, { text: BLOCK, rev: () => revOf({ docs: { 'qa/q1': 1 } }) });
  assert.deepEqual(s.settled, [], '不能存残稿');
  assert.equal(s.resync, 1, '等的时候错过的更新要补上');
});

test('页面：断线后网没马上回来，等它回来再问服务端', async () => {
  const s = await failAsk({ code: 'upstream_error', broken: true }, { text: BLOCK, rev: (n) => { if (n < 4) throw new TypeError('offline'); return revOf({ lives: [{ id: 'q1', done: false }], docs: {} }); } });
  assert.deepEqual(s.settled, []);
  assert.equal(s.input.value, '');
});

test('页面：服务端也没有这一问，收到的部分留着', async () => {
  const s = await failAsk({ code: 'upstream_error', broken: true }, { text: BLOCK, rev: () => revOf({ lives: [{ id: 'q1', done: true }], docs: {} }) });
  assert.deepEqual(s.settled, [{ n: 1, interrupted: true }]);
});

test('页面：重连的时候点停止，就按停止收', async () => {
  const s = await failAsk({ code: 'upstream_error', broken: true }, { text: BLOCK, stopAt: 2, rev: () => { throw new TypeError('offline'); } });
  assert.deepEqual(s.settled, []);
  assert.deepEqual(s.toasts, []);
  assert.equal(s.errs.size, 0);
  assert.equal(s.input.value, '问题');
});
