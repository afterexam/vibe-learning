// 首页写的第一句话不能丢：多长都打得开，刷新、换设备都接得上；服务重启时没做完的要收尾，不能一直转圈。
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

async function serve(t, tmp, delay) {
  const home = path.join(tmp, 'data');
  const bin = path.join(tmp, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(bin, 'claude'), `#!/usr/bin/env node
let s = '';
process.stdin.on('data', (d) => { s += d; }).on('end', () => {
  const result = s.includes('摸清他的基础') ? JSON.stringify({ questions: [{ q: '会哪些', multi: true, options: ['甲', '乙'] }] })
    : s.includes('这次多一个字段 split') ? JSON.stringify({ scope: '范围', brief: '底稿', starters: ['a'], sources: [], split: [] })
    : ${JSON.stringify(ANSWER)};
  setTimeout(() => process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result, usage: { input_tokens: 1, output_tokens: 1 } }) + '\\n'), ${delay});
});
`, { mode: 0o755 });
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [path.join(REPO, 'serve.mjs'), 'run'], {
    cwd: REPO,
    env: { ...process.env, HOME: tmp, USERPROFILE: tmp, VIBE_LEARNING_HOME: home, VIBE_LEARNING_PORT: String(port), VIBE_LEARNING_AGENT: 'claude', VIBE_LEARNING_DREAM: 'off', SENTRY_DSN: '', http_proxy: '', HTTP_PROXY: '', PATH: bin + path.delimiter + process.env.PATH },
    stdio: 'ignore',
  });
  const stop = async () => { if (child.exitCode !== null || child.signalCode) return; const gone = new Promise((ok) => child.once('exit', ok)); child.kill('SIGKILL'); await gone; };
  t.after(stop);
  for (let i = 0; i < 100; i++) { try { if ((await fetch(base + '/__vl')).ok) break; } catch { /* 还没起来 */ } await sleep(100); }
  const headers = { Origin: base, 'Content-Type': 'application/json' };
  return {
    base, home, stop,
    post: (u, b, signal) => fetch(base + u, { method: 'POST', headers, signal, body: JSON.stringify(b) }),
    busy: async () => (await (await fetch(base + '/__vl')).json()).busy,
    read: (f) => { try { return JSON.parse(fs.readFileSync(path.join(home, f), 'utf8')); } catch { return null; } },
  };
}
const tmpDir = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-first-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
async function until(f, ms) {
  for (let i = 0; i < ms / 50; i++) { const v = await f(); if (v) return v; await sleep(50); }
  return null;
}

test('第一句话记在项目里，问出去才去掉；开题没做完时不算空闲', async (t) => {
  const s = await serve(t, tmpDir(t), 1200);
  const q = '长'.repeat(4000);
  const { slug } = await (await s.post('/api/new', { q })).json();
  const f = slug + '/topic.json';
  assert.equal(s.read(f).first.q, q);
  assert.equal(await s.busy(), true, '开题做到一半，上线脚本要等');
  const html = await (await fetch(s.base + '/' + slug + '/')).text();
  assert.ok(html.includes(q), '页面里要有这句话');
  assert.ok(await until(() => { const x = s.read(f); return x && !x.preparing && !x.probing && !x.splitting; }, 5000));
  assert.equal(s.read(f).first.q, q, '开题写回时不能把它写没');
  assert.equal(await s.busy(), false);
  await (await s.post('/' + slug + '/api/ask', { turns: [{ role: 'user', content: q }], qa: { id: 'q1', q, at: '2026-01-01T00:00:00Z' } })).text();
  assert.equal(s.read(f).first, undefined);
});

test('首页跳转不把整句话放进地址', () => {
  const home = fs.readFileSync(path.join(REPO, 'home.html'), 'utf8');
  assert.doesNotMatch(home, /\?ask=/);
});

test('重启后：没答完的问题写明白，开题的几个「正在」去掉', async (t) => {
  const tmp = tmpDir(t);
  const s = await serve(t, tmp, 20000);
  const { slug } = await (await s.post('/api/new', { q: '重启' })).json();
  const ctl = new AbortController();
  s.post('/' + slug + '/api/ask', { turns: [{ role: 'user', content: '问' }], qa: { id: 'q1', q: '问', at: '2026-01-01T00:00:00Z' } }, ctl.signal).catch(() => {});
  await sleep(300);
  ctl.abort();
  const doc = slug + '/data/qa/q1.json';
  assert.ok(await until(() => s.read(doc)?.pending, 5000));
  await s.stop();
  const again = await serve(t, tmp, 20000);
  const d = await until(() => { const x = again.read(doc); return x && !x.pending ? x : null; }, 5000);
  assert.ok(d, '不能一直「还在回答」');
  assert.equal(d.interrupted, true);
  assert.equal(d.q, '问');
  const topic = again.read(slug + '/topic.json');
  assert.deepEqual([topic.preparing, topic.probing, topic.splitting], [undefined, undefined, undefined]);
  assert.equal(await again.busy(), false);
});

const HTML = fs.readFileSync(path.join(REPO, 'template.html'), 'utf8');
function fnSrc(head) {
  const a = HTML.indexOf(head);
  assert.ok(a > 0, '找不到 ' + head);
  return HTML.slice(a, HTML.indexOf('\n  }\n', a) + 4);
}
function run(src, name, known) {
  const keep = ['Promise', 'Object', 'Array', 'String', 'Number', 'JSON', 'URLSearchParams', 'undefined'];
  const env = new Proxy(known, { has: (_t, k) => typeof k === 'string' && !keep.includes(k), get: (o, k) => (k in o ? o[k] : typeof k === 'string' ? () => undefined : undefined) });
  return vm.runInThisContext('(function (env) { with (env) { ' + src + '\nreturn ' + name + '; } })')(env);
}
const arr = (v) => (Array.isArray(v) ? v : []);
const str = (v) => typeof v === 'string' && v.trim().length > 0;

test('页面：地址里没有那句话，就用项目里记的，附图一起带上', () => {
  const seen = [];
  const S = { qas: [], page: '', pends: new Map(), imgs: [] };
  run(fnSrc('  function askFromHome() {'), 'askFromHome', {
    S, arr, str, location: { search: '' }, TOPIC: { first: { q: '第一句', images: ['a.jpg'], fnames: {} }, probeDone: true },
    UP_RE: /^\w+\.\w+$/, IMG_RE: /\.jpg$/, IMG_MAX: 10, newId: () => 'i', startHome: (q) => seen.push(q),
  })();
  assert.deepEqual(seen, ['第一句']);
  assert.deepEqual(S.imgs.map((x) => x.name), ['a.jpg']);
});

test('页面：拆成几个小问题时，附图每一页都带', async () => {
  const seen = [];
  const img = { id: 'i', name: 'a.jpg' };
  const S = { imgs: [img] };
  const leaves = [{ t: 'L0' }, { t: 'L1' }, { t: 'L2' }];
  await run(fnSrc('  async function startHome(q) {'), 'startHome', { S, TOPIC: {}, isSplit: () => true, LEAVES: () => leaves, askLeaf: (t, _bg, imgs) => seen.push([t, imgs]) })('问');
  assert.deepEqual(seen, leaves.map((l) => [l.t, [img]]));
  assert.deepEqual(S.imgs, []);
});

test('页面更新时，备注卡片里打了一半的字不能被刷新冲掉', () => {
  const at = (S) => { let n = 0; run(fnSrc('  function pageChanged() {'), 'pageChanged', { S: { pends: new Map(), imgs: [], inputs: {}, fbDraft: '', ...S }, str, $: () => ({ value: '' }), location: { reload: () => n++ }, toast: () => {} })(); return n; };
  assert.equal(at({}), 1);
  assert.equal(at({ inputs: { c1: '打了一半' } }), 0);
  assert.equal(at({ imgs: [{}] }), 0);
  assert.equal(at({ homeQ: '在选基础' }), 0);
});

test('页面：还在出题时自己重拉话题，不靠版本号轮询（快速模型几秒出完题，早于页面连上服务）', async () => {
  const S = { qas: [], page: '', pends: new Map(), imgs: [] };
  let pulls = 0;
  const env = {
    S, arr, str, location: { search: '' }, TOPIC: { first: { q: '第一句', images: [], fnames: {} }, probing: true },
    UP_RE: /^\w+\.\w+$/, IMG_RE: /\.jpg$/, IMG_MAX: 10, newId: () => 'i', renderStream: () => {}, startHome: () => assert.fail('出题时不该直接开答'),
    sleep: () => Promise.resolve(), setTimeout: () => 0,
  };
  env.topicChanged = async () => { pulls++; env.TOPIC = { ...env.TOPIC, probing: false, probe: [{ q: '学过吗', options: ['是', '否'] }] }; };
  run(fnSrc('  function askFromHome() {'), 'askFromHome', env)();
  await new Promise((r) => setImmediate(r));
  assert.equal(pulls, 1);
  assert.equal(S.homeQ, '第一句');
  assert.equal(env.TOPIC.probe.length, 1);
});
