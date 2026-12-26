// 守住登录和权限：没登录进不来、AI 拿不到多的工具和文件、别的文件绕不过 access.mjs 和 permissions.mjs。
// Stitch 改服务端代码的 PR 测试绿了就自动合，靠这里拦住会放松登录或权限的改动。
// 这个文件本身也在自动合并的 SENSITIVE 名单里：要改它，就要人看过。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { appRule, createPermissions, grantTools } from '../permissions.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(REPO, f), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

const PASSWORD = 'open sesame';
const SALT = crypto.randomBytes(16);
const HASH = ['scrypt', 1024, 8, 1, SALT.toString('base64'), crypto.scryptSync(PASSWORD, SALT, 32, { N: 1024, r: 8, p: 1 }).toString('base64')].join('$');
const UPLOAD = 'up-' + 'a'.repeat(24) + '.png';
const LEARN = ['Read,Grep,Glob,WebSearch,WebFetch,Write,Edit', 'WebSearch,WebFetch,Edit(./files/**)'];
const RESEARCH = ['Read,Grep,Glob,WebSearch,WebFetch', 'WebSearch,WebFetch'];

async function start(t, env = {}) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vl-guard-')));
  const root = path.join(tmp, 'home', '.vibe-learning');
  const bin = path.join(tmp, 'bin');
  const log = path.join(tmp, 'claude.jsonl');
  const put = (f, v) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, typeof v === 'string' ? v : JSON.stringify(v)); };
  put(path.join(root, 't1', 'topic.json'), { slug: 't1', title: '项目', mode: 'deep', brief: '底稿', course: { video: path.join(tmp, 'outside.mp4'), captions: path.join(tmp, 'outside.vtt') } });
  put(path.join(root, 't1', 'files', 'ok.md'), 'ok');
  put(path.join(root, 't1', 'media', UPLOAD), 'png');
  put(path.join(tmp, 'outside.mp4'), 'SECRET');
  put(path.join(tmp, 'outside.vtt'), 'SECRET');
  put(path.join(tmp, 'outside.png'), 'SECRET');
  fs.symlinkSync(path.join(tmp, 'outside.vtt'), path.join(root, 't1', 'files', 'link.md'));
  fs.symlinkSync(path.join(tmp, 'outside.png'), path.join(root, 't1', 'media', 'link.png'));
  put(path.join(bin, 'claude'), `#!${process.execPath}
require('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + '\\n');
process.stdin.resume();
process.stdin.on('end', () => console.log(JSON.stringify({ type: 'result', subtype: 'success', result: '{"t":"text","md":"好"}' })));
`);
  fs.chmodSync(path.join(bin, 'claude'), 0o755);
  const port = await freePort();
  const childEnv = { ...process.env, HOME: path.join(tmp, 'home'), USERPROFILE: path.join(tmp, 'home'), PATH: bin + path.delimiter + process.env.PATH, VIBE_LEARNING_HOME: root, VIBE_LEARNING_PORT: String(port), VIBE_LEARNING_DREAM: 'off', VIBE_LEARNING_AGENT: 'claude', ...env };
  for (const k of ['VIBE_LEARNING_LISTEN', 'VIBE_LEARNING_PUBLIC_HOST', 'VIBE_LEARNING_VIDEO_DIRS', 'VIBE_LEARNING_FRAME_ANCESTORS', 'SENTRY_DSN']) if (!(k in env)) delete childEnv[k];
  const child = spawn(process.execPath, [path.join(REPO, 'serve.mjs'), 'run'], { cwd: REPO, env: childEnv, stdio: 'ignore' });
  t.after(async () => {
    child.kill('SIGTERM');
    await Promise.race([new Promise((r) => child.once('exit', r)), sleep(2000).then(() => child.kill('SIGKILL'))]);
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  // 不用 fetch：它不让改 Host
  const send = (method, url, headers = {}, body = '') => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: url, headers: { Host: `127.0.0.1:${port}`, 'Content-Length': Buffer.byteLength(body), ...headers } }, (res) => {
      let s = '';
      res.on('data', (c) => { s += c; });
      res.on('end', () => resolve({ code: res.statusCode, headers: res.headers, body: s }));
    });
    r.setTimeout(10000, () => r.destroy(new Error('太久没回 ' + method + ' ' + url)));
    r.on('error', reject);
    r.end(body);
  });
  for (let i = 0; ; i++) {
    try { if ((await send('GET', '/__vl')).code === 200) break; } catch { /* 还没起来 */ }
    assert.ok(i < 100, 'serve.mjs 没起来');
    await sleep(100);
  }
  const origin = `http://127.0.0.1:${port}`;
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  return { tmp, root, port, origin, send, calls, json: { Origin: origin, 'Content-Type': 'application/json' } };
}

// 接口名直接从 serve.mjs 里取，新加的接口也会测到
function routes() {
  const src = read('serve.mjs');
  const out = [...src.matchAll(/case '(GET|POST|PUT|DELETE|PATCH) ([a-z-]+)':/g)].map((m) => [m[1], '/t1/api/' + m[2]]);
  assert.ok(out.length > 15, '没从 serve.mjs 里找到接口，写法变了的话这里也要改');
  const top = [...src.matchAll(/req\.method === '(\w+)' && parts\[1\] === '([a-z-]+)'/g)].map((m) => [m[1], '/api/' + m[2]]);
  assert.ok(top.length > 5, '没从 serve.mjs 里找到首页的接口，写法变了的话这里也要改');
  return [...out, ...top, ['GET', '/'], ['GET', '/t1/'], ['GET', '/_profile/'], ['GET', '/_course/x/'], ['GET', '/_vendor/vl-theme.css'], ['GET', '/t1/video'], ['GET', '/t1/captions'], ['GET', '/t1/media/a.png'], ['GET', '/no-such-page'], ['POST', '/no-such-page']];
}

test('设了密码：没登录，每个页面和接口都进不去；登录以后能进', async (t) => {
  const s = await start(t, { VIBE_LEARNING_PASSWORD_HASH: HASH });
  for (const [method, url] of routes()) {
    const api = await s.send(method, url, s.json, method === 'GET' ? '' : '{}');
    assert.equal(api.code, 401, `没登录：${method} ${url}`);
    const bad = await s.send(method, url, { ...s.json, Cookie: 'vl_session=9999999999999.aaaaaaaaaaaa.' + 'a'.repeat(43), 'X-VL-Token': 'x'.repeat(48) }, method === 'GET' ? '' : '{}');
    assert.equal(bad.code, 401, `假的 cookie 和口令：${method} ${url}`);
  }
  const page = await s.send('GET', '/t1/', { Accept: 'text/html' });
  assert.equal(page.code, 302);
  assert.match(page.headers.location, /^\/_login/);
  assert.ok(fs.existsSync(path.join(s.root, 't1', 'topic.json')), '没登录的删除不能生效');
  // 只有这两样不用登录：服务是不是开着，和名字猜不到的附件
  assert.equal((await s.send('GET', '/__vl')).code, 200);
  assert.equal((await s.send('GET', '/t1/media/' + UPLOAD)).code, 200);

  const login = (password, headers = {}) => s.send('POST', '/_login', { ...s.json, ...headers }, JSON.stringify({ password, next: '//evil.example' }));
  assert.equal((await login('wrong')).code, 401);
  assert.equal((await login(PASSWORD, { Origin: 'https://evil.example' })).code, 403);
  const ok = await login(PASSWORD);
  assert.equal(ok.code, 303);
  assert.equal(ok.headers.location, '/', '登录后不能跳去别的网站');
  const cookie = String(ok.headers['set-cookie']);
  assert.match(cookie, /HttpOnly; SameSite=Lax/);
  const Cookie = cookie.split(';')[0];
  assert.equal((await s.send('GET', '/api/home', { Cookie })).code, 200);
  assert.equal((await s.send('GET', '/t1/', { Cookie })).headers['x-frame-options'], 'SAMEORIGIN');
  // 登录了也只认自己的页面发来的改动
  assert.equal((await s.send('DELETE', '/api/project?slug=t1', { Cookie, Origin: 'https://evil.example' })).code, 403);
  for (let i = 0; i < 5; i++) await login('wrong');
  assert.equal((await login(PASSWORD)).code, 429, '连着试错要拦一阵');
});

test('没设密码：别的域名、别的网站、没口令的插件请求都进不去', async (t) => {
  const s = await start(t);
  for (const [method, url] of [...routes(), ['GET', '/__vl'], ['GET', '/__app/next']]) {
    assert.equal((await s.send(method, url, { ...s.json, Host: 'evil.example' })).code, 403, `别的域名：${method} ${url}`);
    if (method === 'GET') continue;
    assert.equal((await s.send(method, url, { 'Content-Type': 'application/json', Origin: 'https://evil.example' }, '{}')).code, 403, `别的网站：${method} ${url}`);
    assert.equal((await s.send(method, url, { 'Content-Type': 'application/json' }, '{}')).code, 403, `没有 Origin：${method} ${url}`);
    if (method !== 'DELETE') assert.equal((await s.send(method, url, { Origin: s.origin, 'Content-Type': 'text/plain' }, '{}')).code, 415, `不用预检的类型：${method} ${url}`);
  }
  for (const [method, url] of [['GET', '/__app/next'], ['POST', '/__app/answer'], ['POST', '/__app/fail'], ['GET', '/__app/x']]) {
    assert.equal((await s.send(method, url, s.json, method === 'GET' ? '' : '{}')).code, 403, `没口令：${url}`);
    assert.equal((await s.send(method, url, { ...s.json, 'X-VL-Token': 'x'.repeat(48) }, method === 'GET' ? '' : '{}')).code, 403, `口令不对：${url}`);
  }
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(s.root, '.app-token')).mode & 0o077, 0, '口令文件只有自己能读');
  const page = await s.send('GET', '/t1/');
  assert.match(page.headers['content-security-policy'], /script-src 'self' 'nonce-[^']+';.*object-src 'none';.*frame-ancestors 'self'$/);
  // 默认只在本机开口
  const outer = Object.values(os.networkInterfaces()).flat().find((a) => a && a.family === 'IPv4' && !a.internal);
  if (outer) await assert.rejects(new Promise((resolve, reject) => { const c = net.connect({ host: outer.address, port: s.port, timeout: 1500 }, () => { c.destroy(); resolve(); }); c.on('error', reject); c.on('timeout', () => { c.destroy(); reject(new Error('timeout')); }); }), '没设 VIBE_LEARNING_LISTEN 时别的机器连得上');
});

test('网页取不到项目外面的文件', async (t) => {
  const s = await start(t);
  assert.equal(JSON.parse((await s.send('GET', '/t1/api/file?name=ok.md')).body).text, 'ok');
  const outside = path.join(s.tmp, 'outside.vtt');
  const names = ['link.md', '../topic.json', '../../../../outside.vtt', outside].map(encodeURIComponent);
  for (const url of [
    ...names.map((n) => '/t1/api/file?name=' + n),
    '/t1/media/link.png', '/t1/media/..%2Ftopic.json', '/t1/media/%2e%2e%2ftopic.json',
    '/t1/video', '/t1/captions',
    '/_vendor/../serve.mjs', '/_vendor/..%2fserve.mjs', '/_vendor/%2e%2e/package.json',
    '/.app-token', '/t1/topic.json', '/t1/../.app-token', '/%2e%2e/outside.vtt',
  ]) {
    const r = await s.send('GET', url);
    assert.ok(r.code >= 400 && r.code < 500, `${url} 回了 ${r.code}`);
    assert.doesNotMatch(r.body, /SECRET/, url);
  }
});

test('真的起 AI 时：开题能查不能写，回答只能写 files/，别的都没有工具', async (t) => {
  const s = await start(t);
  const made = await s.send('POST', '/api/new', s.json, JSON.stringify({ q: '什么是导数' }));
  assert.equal(made.code, 200);
  assert.equal((await s.send('POST', '/t1/api/ask', s.json, JSON.stringify({ turns: [{ role: 'user', content: '为什么' }] }))).code, 200);
  const flag = (a, k) => (a.includes(k) ? a[a.indexOf(k) + 1] : null);
  let calls;
  for (let i = 0; i < 100; i++) { calls = s.calls(); if ([LEARN[0], RESEARCH[0], ''].every((x) => calls.some((a) => flag(a, '--tools') === x))) break; await sleep(100); }
  const seen = new Set();
  for (const a of calls) {
    const tools = flag(a, '--tools');
    seen.add(tools);
    const allowed = { [LEARN[0]]: LEARN[1], [RESEARCH[0]]: RESEARCH[1], '': null };
    assert.ok(tools in allowed, '多出来的工具：' + tools);
    assert.equal(flag(a, '--allowedTools'), allowed[tools]);
    if (tools) assert.equal(flag(a, '--permission-mode'), 'dontAsk');
    assert.ok(a.includes('--safe-mode') && a.includes('--strict-mcp-config'));
    assert.ok(!a.includes('--add-dir'), '用户没批准过别的目录');
    assert.ok(!a.some((x) => /dangerously|bypassPermissions/i.test(x)));
  }
  assert.deepEqual([...seen].sort(), ['', LEARN[0], RESEARCH[0]].sort());
});

test('每个阶段能用哪些工具写死在 permissions.mjs，要多了也不给', () => {
  const want = { open_topic: 'research', dream_topic: 'research', answer: 'learn', leaf: 'learn' };
  for (const phase of ['open_topic', 'dream_topic', 'answer', 'leaf', 'dream_global', 'probe', 'tidy', 'title', 'repair', 'agent', 'new_phase', undefined]) {
    for (const asked of ['learn', 'research', 'none', 'everything', undefined]) {
      assert.equal(grantTools(phase, asked), want[phase] && want[phase] === asked ? asked : 'none', `${phase} 要 ${asked}`);
    }
  }
  assert.match(appRule('none', '/x'), /不要读写文件、不要上网、不要运行命令/);
  assert.match(appRule('learn', '/x'), /只能往那里写；别处只读不写，不要运行命令/);
  assert.match(read('serve.mjs'), /function runAgent\(o\) \{\n  const opts = \{ \.\.\.o, tools: grantTools\(o\.phase, o\.tools\) \};/, '起 AI 前要先过 grantTools');
});

test('敏感目录，用户批准了也不给，除非开了 readAnywhere', (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vl-guard-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const root = path.join(tmp, 'data');
  const ok = path.join(tmp, 'notes');
  for (const d of [root, ok]) fs.mkdirSync(d);
  const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
  const p = createPermissions({ root, readJson, readJsonAsync: async (f) => readJson(f) });
  const write = (o) => fs.writeFileSync(path.join(root, 'settings.json'), JSON.stringify(o));
  write({ approvedSourceDirs: [ok, root, '/', '/etc', os.homedir(), 'notes'] });
  assert.deepEqual(p.sourceDirs(root), [ok]);
  assert.deepEqual(p.allowedVideoRoots(ok), [ok]);
  write({ readAnywhere: true, approvedSourceDirs: [ok, root] });
  assert.deepEqual(p.sourceDirs(root), [ok, root]);
});

// ---------- 别的文件不能绕过去 ----------
// 从两个入口顺着 import 找到所有会在服务里跑的文件
function runtimeFiles() {
  const seen = new Set();
  const walk = (f) => {
    if (seen.has(f)) return;
    seen.add(f);
    for (const m of read(f).matchAll(/(?:from|import)\s*\(?\s*['"](\.[^'"]+)['"]/g)) walk(path.normalize(path.join(path.dirname(f), m[1])));
  };
  walk('serve.mjs');
  walk('mcp-server.mjs');
  return [...seen].sort();
}
const code = (f) => read(f).split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');

test('开端口只在 access.mjs，起程序只在说好的几处', () => {
  const files = runtimeFiles();
  assert.ok(files.includes('access.mjs') && files.includes('permissions.mjs') && files.length > 8, files.join(' '));
  // 会开端口、起程序、连网络底层的模块，谁能用
  const may = {
    http: ['access.mjs'],
    child_process: ['mcp-server.mjs', 'permissions.mjs', 'sentry.mjs', 'serve.mjs'],
  };
  for (const mod of ['http', 'https', 'http2', 'net', 'tls', 'dgram', 'cluster', 'worker_threads', 'child_process', 'inspector', 'repl', 'wasi']) {
    const users = files.filter((f) => new RegExp(`(?:from|import|require)\\s*\\(?\\s*['"](?:node:)?${mod}(?:/[a-z]+)?['"]`).test(code(f)));
    assert.deepEqual(users, may[mod] || [], `谁用了 ${mod}`);
  }
  for (const f of files) {
    const s = code(f);
    if (f !== 'access.mjs') assert.doesNotMatch(s, /\.listen\(/, f + ' 不能自己开端口');
    assert.doesNotMatch(s, /process\.binding|getBuiltinModule|\bnew Function\b/, f);
    const dyn = [...s.matchAll(/\bimport\(([^)]*)\)/g)].map((m) => m[1]);
    assert.deepEqual(dyn.filter((x) => !/^'@sentry\/node(-core\/light)?'$/.test(x)), [], f + ' 里临时加载的模块');
  }
  const runs = (f) => [...code(f).matchAll(/(?<![.\w])(?:spawn|spawnSync|exec|execSync|execFile|execFileSync|fork)\((?!\{)[^,]*,(?: \[[^\]]*\])?/g)].map((m) => m[0]);
  assert.deepEqual(runs('serve.mjs'), [
    "spawn(process.execPath, [SELF, 'run']",
    `execFile('cmd', ['/c', 'start', '""', url]`,
    "execFile(process.platform === 'darwin' ? 'open' : 'xdg-open', [url]",
  ]);
  assert.deepEqual(runs('mcp-server.mjs'), ["spawn(process.execPath, [path.join(HERE, 'serve.mjs'), 'run']"]);
  assert.deepEqual(runs('sentry.mjs'), ["execFileSync('git', ['rev-parse', 'HEAD']"]);
  for (const f of ['serve.mjs', 'mcp-server.mjs']) assert.match(code(f), f === 'serve.mjs' ? /import \{ spawn, execFile \} from 'node:child_process';/ : /import \{ spawn \} from 'node:child_process';/, f + ' 换了名字引入');
  // 用户批准的目录和 readAnywhere 只由 permissions.mjs 读，别处不能写
  for (const f of files) if (f !== 'permissions.mjs') assert.doesNotMatch(code(f), /readAnywhere|approvedSourceDirs/, f);
});

test('Antigravity 的 agent 只有这几个工具', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-guard-'));
  const child = spawn(process.execPath, [path.join(REPO, 'mcp-server.mjs')], { env: { ...process.env, VIBE_LEARNING_HOME: tmp }, stdio: ['pipe', 'pipe', 'ignore'] });
  t.after(() => { child.kill(); fs.rmSync(tmp, { recursive: true, force: true }); });
  const line = new Promise((resolve) => { let s = ''; child.stdout.on('data', (c) => { s += c; if (s.includes('\n')) resolve(s.split('\n')[0]); }); });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n');
  const { result } = JSON.parse(await line);
  assert.deepEqual(result.tools.map((x) => [x.name, x._meta.ui.visibility.join('+')]), [
    ['open', 'model+app'], ['submit_answer', 'model'], ['server_url', 'app'], ['next_request', 'app'], ['fail_request', 'app'],
  ]);
});
