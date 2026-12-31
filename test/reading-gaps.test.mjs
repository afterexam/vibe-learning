// 几处「东西明明在，却看不到」：没打开过的后台回答、撤销整理后的标题、服务重启那几秒打开的页面、读屏念图名。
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
const HTML = fs.readFileSync(path.join(REPO, 'template.html'), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((ok) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => ok(port)); }); });
const fnSrc = (src, head) => { const a = src.indexOf(head); assert.ok(a > 0, '找不到 ' + head); return src.slice(a, src.indexOf('\n  }\n', a) + 4); };

test('关了页面、后台答完、还没再打开过的回答：连接的应用也读得到', { skip: process.platform === 'win32' }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-gap-'));
  const home = path.join(tmp, 'data');
  const qa = path.join(home, 't1', 'data', 'qa');
  fs.mkdirSync(qa, { recursive: true });
  fs.writeFileSync(path.join(home, 't1', 'topic.json'), JSON.stringify({ slug: 't1', title: '后台', scope: '', brief: '', starters: [] }));
  fs.writeFileSync(path.join(qa, 'q1.json'), JSON.stringify({ id: 'q1', q: '问', at: '2026-01-01T00:00:00.000Z', raw: '{"t":"text","md":"后台答完的话"}\n{"t":"view","kind":"draw","title":"一张图","alt":"说明","svg":"<svg></svg>"}' }));
  const { createMcpRead } = await import('../mcp-read.mjs');
  const src = fs.readFileSync(path.join(REPO, 'serve.mjs'), 'utf8');
  const provider = /\n {2}qas: (async \(slug\) => [^\n]*),\n/.exec(src)[1];
  const withBlocks = /const withBlocks = [^\n]*/.exec(src)[0];
  const rawBlocks = /function rawBlocks\(raw\) \{[\s\S]*?\n\}/.exec(src)?.[0] || '';
  const listColAsync = async (dir, col) => fs.readdirSync(path.join(dir, col)).map((f) => ({ data: JSON.parse(fs.readFileSync(path.join(dir, col, f), 'utf8')) }));
  const qas = new Function('listColAsync', 'path', 'ROOT', 'fixEscapes', rawBlocks + '\n' + withBlocks + '\nreturn ' + provider)(listColAsync, path, home, (s) => s);
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const read = createMcpRead({ root: home, version: '1', profile: async () => ({}), dream: async () => null, qas, theme: '', svgTags: [], topics: async () => [{ slug: 't1', title: '后台', scope: '', count: 1, at: '2026-01-01T00:00:00.000Z' }] });
  const r = await read({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read_project', arguments: { project: 't1', full: true } } });
  assert.match(r.body.result.content[0].text, /答：后台答完的话[\s\S]*一张图/);
});

test('撤销整理：整理以后新开的页，标题要留着', async () => {
  let sent;
  const TOPIC = { titles: { a: '整理起的', b: '后来起的' }, tidy: { chapters: [{ title: '一', items: [{ t: 'a', kids: [] }] }], archive: [], prevTitles: { a: '原来的' } } };
  const env = { TOPIC, TITLES: () => TOPIC.titles, arr: (v) => (Array.isArray(v) ? v : []), fetch: async (_u, o) => { sent = JSON.parse(o.body); return { ok: false, json: async () => null }; }, toast: () => {}, Object, Set, JSON };
  await vm.runInNewContext('(' + fnSrc(HTML, '  async function undoTidy() {').trim() + ')', env)();
  assert.deepEqual(sent.titles, { a: '原来的', b: '后来起的' });
});

test('打开页面时服务正好在重启：起来以后自己接上', async () => {
  let n = 0;
  const env = {
    location: { protocol: 'https:' }, Promise, setTimeout: (f) => setImmediate(f),
    fetch: async () => { n++; if (n === 1) throw new TypeError('refused'); if (n === 2) return { ok: false, status: 502 }; return { ok: true, status: 200, headers: { get: () => 'e' }, json: async () => ({ docs: {} }) }; },
    makeService: (first, etag) => ({ first, etag }),
  };
  const svc = await vm.runInNewContext('(' + fnSrc(HTML, '  function connectLocal() {').trim() + ')', env)();
  assert.equal(svc?.etag, 'e');
});

test('读屏念图名：公式只念一遍', () => {
  const src = fs.readFileSync(path.join(REPO, 'vendor', 'vl-a11y.js'), 'utf8');
  const title = vm.runInNewContext('(' + fnSrc(src, '  function getFigureTitle(svg, host) {').trim() + ')', { String });
  const cap = (parts) => ({
    get textContent() { return parts.map((p) => p.text).join(''); },
    querySelector: () => parts.find((p) => p.math) || null,
    querySelectorAll: () => parts.filter((p) => p.math).map((p) => ({ remove: () => parts.splice(parts.indexOf(p), 1) })),
    cloneNode: () => cap(parts.slice()),
  });
  const c = cap([{ text: '面积 ' }, { text: 'x2x^2', math: true }, { text: 'x2' }]);
  assert.equal(title(null, { querySelector: () => c }), '面积 x2');
});

test('整理目录时模型给了空目录：算没成功，再要一次，别每次打开都弹提示', { skip: process.platform === 'win32' }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-gap-'));
  const bin = path.join(tmp, 'bin');
  fs.mkdirSync(bin);
  fs.mkdirSync(path.join(tmp, 'data', 't1', 'data', 'qa'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'data', 't1', 'topic.json'), JSON.stringify({ slug: 't1', title: 't1', scope: '', brief: '', starters: [] }));
  fs.writeFileSync(path.join(bin, 'claude'), `#!/usr/bin/env node
process.stdin.resume().on('end', () => process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: '{"chapters":[]}', usage: {} }) + '\\n'));
`, { mode: 0o755 });
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [path.join(REPO, 'serve.mjs'), 'run'], { cwd: REPO, stdio: 'ignore', env: { ...process.env, HOME: tmp, VIBE_LEARNING_HOME: path.join(tmp, 'data'), VIBE_LEARNING_PORT: String(port), VIBE_LEARNING_AGENT: 'claude', VIBE_LEARNING_DREAM: 'off', SENTRY_DSN: '', http_proxy: '', HTTP_PROXY: '', PATH: bin + path.delimiter + process.env.PATH } });
  t.after(async () => { const gone = new Promise((ok) => child.once('exit', ok)); child.kill('SIGKILL'); await gone; fs.rmSync(tmp, { recursive: true, force: true }); });
  for (let i = 0; i < 100; i++) { try { if ((await fetch(base + '/__vl')).ok) break; } catch { /* 还没起来 */ } await sleep(100); }
  await fetch(base + '/t1/api/tidy', { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json' }, body: JSON.stringify({ skeleton: '一页' }) });
  let job;
  for (let i = 0; i < 60; i++) { job = (await (await fetch(base + '/t1/api/tidy')).json()).job; if (job.state !== 'running') break; await sleep(100); }
  assert.equal(job.state, 'failed');
});
