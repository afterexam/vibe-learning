// 附的图要真的到模型手里，到不了就说清楚；页面上能选的模式，服务端要真的能用。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ANSWER = fs.readFileSync(path.join(REPO, 'eval', 'fixtures', 'answer-sample.txt'), 'utf8').trim();
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((ok) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => ok(port)); }); });

async function serve(t, env) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-img-'));
  const home = path.join(tmp, 'data');
  const bin = path.join(tmp, 'bin');
  fs.mkdirSync(bin);
  fs.mkdirSync(path.join(home, 't1', 'data', 'qa'), { recursive: true });
  fs.writeFileSync(path.join(home, 't1', 'topic.json'), JSON.stringify({ slug: 't1', title: 't1', scope: '测试', brief: '底稿', starters: ['问'] }));
  fs.writeFileSync(path.join(bin, 'claude'), `#!/usr/bin/env node
let s = '';
process.stdin.on('data', (d) => { s += d; }).on('end', () => {
  require('fs').writeFileSync(${JSON.stringify(path.join(tmp, 'prompt.txt'))}, s);
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: ${JSON.stringify(ANSWER)}, usage: { input_tokens: 1, output_tokens: 1 } }) + '\\n');
});
`, { mode: 0o755 });
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [path.join(REPO, 'serve.mjs'), 'run'], {
    cwd: REPO,
    env: { ...process.env, HOME: tmp, USERPROFILE: tmp, VIBE_LEARNING_HOME: home, VIBE_LEARNING_PORT: String(port), VIBE_LEARNING_DREAM: 'off', VIBE_LEARNING_FAST_KEY: '', VIBE_LEARNING_FAST_BASE: '', VIBE_LEARNING_WAJO_KEY: '', SENTRY_DSN: '', http_proxy: '', HTTP_PROXY: '', PATH: bin + path.delimiter + process.env.PATH, ...env },
    stdio: 'ignore',
  });
  t.after(async () => { const gone = new Promise((ok) => child.once('exit', ok)); child.kill('SIGKILL'); await gone; fs.rmSync(tmp, { recursive: true, force: true }); });
  for (let i = 0; i < 100; i++) { try { if ((await fetch(base + '/__vl')).ok) break; } catch { /* 还没起来 */ } await sleep(100); }
  const post = (u, b) => fetch(base + '/t1/api/' + u, { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json' }, body: JSON.stringify(b) });
  return {
    home,
    modes: async () => (await (await fetch(base + '/t1/api/rev')).json()).modes,
    prompt: () => fs.readFileSync(path.join(tmp, 'prompt.txt'), 'utf8'),
    askWithImage: async () => {
      const { name } = await (await post('upload', { data: PNG })).json();
      const lines = (await (await post('ask', { mode: 'deep', turns: [{ role: 'user', content: '这图讲什么' }], images: [name], qa: { id: 'q1', q: '问', at: '2026-01-01T00:00:00Z' } })).text()).trim().split('\n');
      return { name, end: JSON.parse(lines.at(-1)) };
    },
  };
}
async function api(t, status = 200) {
  const hits = [];
  const srv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    hits.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    if (status !== 200) { res.writeHead(status); return res.end('{"error":{"message":"image_url is not supported"}}'); }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify({ choices: [{ delta: { content: ANSWER }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
  });
  const port = await freePort();
  await new Promise((ok) => srv.listen(port, '127.0.0.1', ok));
  t.after(() => new Promise((ok) => { srv.close(ok); srv.closeAllConnections(); }));
  return { hits, env: { VIBE_LEARNING_AGENT: 'openai', VIBE_LEARNING_OPENAI_BASE: `http://127.0.0.1:${port}`, VIBE_LEARNING_OPENAI_MODEL: 'm', VIBE_LEARNING_OPENAI_KEY: 'k' } };
}

test('用本机的 claude 回答：提示词里写明附图在哪，让它自己打开看', async (t) => {
  const s = await serve(t, { VIBE_LEARNING_AGENT: 'claude' });
  const { name, end } = await s.askWithImage();
  assert.equal(end.done, true);
  assert.ok(s.prompt().includes(path.join(s.home, 't1', 'media', name)));
});

test('只配了一个接口、没有快速模式：图直接发给它', async (t) => {
  const a = await api(t);
  const s = await serve(t, a.env);
  const { end } = await s.askWithImage();
  assert.equal(end.done, true, end.message);
  const parts = a.hits[0].messages.at(-1).content;
  assert.equal(parts.find((p) => p.type === 'image_url').image_url.url, PNG);
});

test('接口看不了图：说清楚是图的问题', async (t) => {
  const a = await api(t, 400);
  const s = await serve(t, a.env);
  const { end } = await s.askWithImage();
  assert.equal(end.error, 'no_vision');
});

test('快速模式缺了地址就不列出来，免得选了快速、答的却是深度', async (t) => {
  const a = await api(t);
  assert.deepEqual(await (await serve(t, { ...a.env, VIBE_LEARNING_FAST_KEY: 'k' })).modes(), ['deep']);
  assert.deepEqual(await (await serve(t, { ...a.env, VIBE_LEARNING_FAST_KEY: 'k', VIBE_LEARNING_FAST_BASE: 'http://127.0.0.1:9' })).modes(), ['deep', 'fast']);
});

test('服务端自己给的出错代号，页面都要有话说', () => {
  const html = fs.readFileSync(path.join(REPO, 'template.html'), 'utf8');
  const err = /const ERR = (\{[\s\S]*?\n {2}\});/.exec(html)[1];
  for (const code of ['timeout', 'no_vision', 'visual_validation_failed', 'no_public_host']) assert.ok(new RegExp('\\b' + code + ':').test(err), code);
});

test('服务用到的每个文件改了，都算代码变了', () => {
  const src = fs.readFileSync(path.join(REPO, 'serve.mjs'), 'utf8');
  const code = /const CODE = [^\n]*/.exec(src)[0];
  for (const [, f] of src.matchAll(/^import .* from '\.\/([\w-]+\.mjs)';/gm)) assert.ok(code.includes(`'${f}'`), f);
  const list = (f) => /\['serve\.mjs',[^\]]*\]/.exec(fs.readFileSync(path.join(REPO, f), 'utf8'))[0];
  for (const f of ['mcp-server.mjs', 'scripts/deploy-server.mjs']) assert.equal(list(f), list('serve.mjs'), f + ' 算得不一样，会把好好的服务当旧的重启');
});
