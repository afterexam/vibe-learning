// 手机锁屏、切后台、网络抖一下，回答的流会断，可服务端照样接着答。
// 页面上的 serverKept 靠 api/rev 判断「服务端还收着这一问」：在答（lives 里有它）或已经存好（docs 里有 qa/<id>）。
// 这里起真的服务、假的 claude（慢慢答），中途掐断流，看 api/rev 是否如页面所想；再看页面代码确实先问服务端、收着了就不把问题塞回提问框。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const freePort = () => new Promise((ok) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => ok(port)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('流中途断了：服务端接着答，api/rev 先在 lives 里有这一问，答完 docs 里有 qa/<id>', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-drop-'));
  const home = path.join(tmp, 'data');
  const bin = path.join(tmp, 'bin');
  fs.mkdirSync(bin);
  fs.mkdirSync(path.join(home, 't1', 'data', 'qa'), { recursive: true });
  fs.writeFileSync(path.join(home, 't1', 'topic.json'), JSON.stringify({ slug: 't1', title: 't1', scope: '测试', brief: '底稿', starters: ['问'] }));
  const answer = JSON.stringify({ t: 'text', md: '慢慢答完的回答' });
  fs.writeFileSync(path.join(bin, 'claude'), `#!/usr/bin/env node
process.stdin.resume().on('end', () => setTimeout(() => {
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: ${JSON.stringify(answer)}, usage: { input_tokens: 1, output_tokens: 1 } }) + '\\n');
}, 6000));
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

  const id = 'qdrop1';
  const ctl = new AbortController();
  const r = await fetch(base + '/t1/api/ask', { method: 'POST', signal: ctl.signal, headers: { Origin: base, 'Content-Type': 'application/json' }, body: JSON.stringify({ turns: [{ role: 'user', content: '问' }], qa: { id, q: '问', at: new Date().toISOString() } }) });
  assert.equal(r.status, 200);
  await sleep(800);
  assert.equal((await (await fetch(base + '/__vl')).json()).busy, true, '回答还在写，上线脚本要等');
  ctl.abort(); // 掐断，像手机锁屏
  await sleep(2000); // 页面 serverKept 也等 2 秒
  const rev = await (await fetch(base + '/t1/api/rev', { cache: 'no-store' })).json();
  const lives = Array.isArray(rev.lives) ? rev.lives : rev.live ? [rev.live] : [];
  assert.ok(lives.some((L) => L && L.id === id) || (rev.docs && rev.docs['qa/' + id]), '流断后服务端应还收着这一问');

  let done = null;
  for (let i = 0; i < 100 && !done; i++) {
    await sleep(200);
    const f = path.join(home, 't1', 'data', 'qa', id + '.json');
    if (fs.existsSync(f)) { const j = JSON.parse(fs.readFileSync(f, 'utf8')); if (!j.pending) done = j; }
  }
  assert.ok(done, '后台应接着答完');
  assert.equal(done.q, '问');
  const rev2 = await (await fetch(base + '/t1/api/rev', { cache: 'no-store' })).json();
  assert.ok(rev2.docs && rev2.docs['qa/' + id], '答完 docs 里有 qa/<id>');
});

test('页面：流断了先问服务端，收着了就不把问题塞回提问框', () => {
  const src = fs.readFileSync(path.join(REPO, 'template.html'), 'utf8');
  const i = src.indexOf('async function ask(');
  const body = src.slice(i, src.indexOf('async function settle(', i));
  const kept = body.indexOf('await serverKept(p,');
  const refill = body.indexOf("$('ask-input').value = question");
  assert.ok(kept > 0 && refill > kept, '先问服务端，再决定要不要塞回');
  assert.match(body.slice(kept, refill), /if \(kept[^)]*\) \{[\s\S]*?return;/);
  assert.match(src, /async function serverKept\(p, [\s\S]*?api\/rev[\s\S]*?'qa\/' \+ qid/);
});
