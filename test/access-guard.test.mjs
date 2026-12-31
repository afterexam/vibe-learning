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
import { createAccess } from '../access.mjs';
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
  return [...out, ...top, ['GET', '/'], ['GET', '/t1/'], ['GET', '/_profile/'], ['GET', '/_course/x/'], ['GET', '/_vendor/vl-theme.css'], ['GET', '/t1/video'], ['GET', '/t1/captions'], ['GET', '/t1/media/a.png'], ['GET', '/no-such-page'], ['POST', '/no-such-page'], ['GET', '/mcp'], ['POST', '/mcp'], ['GET', '/_connections/'], ['POST', '/_connections/']];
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

test('登录跳转 next 只放行严格同源站内路径，拒绝控制字符、反斜杠和循环跳转', async (t) => {
  const s = await start(t, { VIBE_LEARNING_PASSWORD_HASH: HASH });
  const badNexts = [
    '/\t/example.com',
    '/\n/example.com',
    '/\r/example.com',
    '/\t\\example.com',
    '/\x00/example.com',
    '//evil.example',
    '/\\evil.example',
    '/a/..//evil.example',
    '/_login?x=1',
    '/_login/',
    '/\t/_login',
    '/a/../_login',
  ];
  for (const next of badNexts) {
    const getRes = await s.send('GET', '/_login?next=' + encodeURIComponent(next));
    assert.equal(getRes.code, 200, `GET /_login next=${JSON.stringify(next)}`);
    assert.match(getRes.body, /<input type="hidden" name="next" value="\/">/, `GET /_login 隐藏域回退为 /: ${JSON.stringify(next)}`);

    const formBody = 'password=' + encodeURIComponent(PASSWORD) + '&next=' + encodeURIComponent(next);
    const formRes = await s.send('POST', '/_login', { Origin: s.origin, 'Content-Type': FORM }, formBody);
    assert.equal(formRes.code, 303, `POST /_login (form) next=${JSON.stringify(next)}`);
    assert.equal(formRes.headers.location, '/', `POST /_login (form) 回退为 /: ${JSON.stringify(next)}`);
    assert.equal(new URL(formRes.headers.location, s.origin).origin, s.origin);

    const jsonRes = await s.send('POST', '/_login', s.json, JSON.stringify({ password: PASSWORD, next }));
    assert.equal(jsonRes.code, 303, `POST /_login (json) next=${JSON.stringify(next)}`);
    assert.equal(jsonRes.headers.location, '/', `POST /_login (json) 回退为 /: ${JSON.stringify(next)}`);
    assert.equal(new URL(jsonRes.headers.location, s.origin).origin, s.origin);
  }

  for (const okNext of ['/t1/?tab=qa#s1', '/t1/']) {
    const getRes = await s.send('GET', '/_login?next=' + encodeURIComponent(okNext));
    assert.equal(getRes.code, 200, `GET /_login valid next=${okNext}`);
    assert.ok(getRes.body.includes(`<input type="hidden" name="next" value="${okNext}">`), `GET /_login 保留合法 next: ${okNext}`);

    const formBody = 'password=' + encodeURIComponent(PASSWORD) + '&next=' + encodeURIComponent(okNext);
    const formRes = await s.send('POST', '/_login', { Origin: s.origin, 'Content-Type': FORM }, formBody);
    assert.equal(formRes.code, 303);
    assert.equal(formRes.headers.location, okNext, `POST /_login (form) 保留合法 next: ${okNext}`);

    const jsonRes = await s.send('POST', '/_login', s.json, JSON.stringify({ password: PASSWORD, next: okNext }));
    assert.equal(jsonRes.code, 303);
    assert.equal(jsonRes.headers.location, okNext, `POST /_login (json) 保留合法 next: ${okNext}`);
  }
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

// ---------- 给 Claude、Antigravity、Gemini 读的口子 /mcp ----------
const CLIENT = 'https://claude.ai/oauth/mcp-oauth-client-metadata';
const CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
const VERIFIER = 'v'.repeat(50);
const CHALLENGE = crypto.createHash('sha256').update(VERIFIER).digest('base64url');
const FORM = 'application/x-www-form-urlencoded';
const TOOLS = ['get_learning_profile', 'list_stuck_points', 'list_projects', 'read_project'];
const CLAUDE = { client_id: CLIENT, redirect_uri: CALLBACK };
const ANTIGRAVITY = { client_id: 'https://antigravity.google/oauth/client-metadata.json', redirect_uri: 'https://antigravity.google/oauth-callback' };
const GEMINI_CALLBACK = 'https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-100000000000000000001-learn-example-com';
const ask = (over = {}) => ({ ...CLAUDE, response_type: 'code', code_challenge: CHALLENGE, code_challenge_method: 'S256', state: 's&1"<', ...over });
function claude(s, app = CLAUDE, secret = {}) {
  const post = (url, fields, headers = {}) => s.send('POST', url, { 'Content-Type': FORM, ...headers }, new URLSearchParams(fields).toString());
  const consent = (over = {}, headers = {}) => post('/_oauth/authorize', { ...ask(app), password: PASSWORD, decision: 'allow', ...over }, { Origin: s.origin, ...headers });
  const codeOf = (r) => new URL(r.headers.location).searchParams.get('code');
  const redeem = (code, over = {}) => post('/_oauth/token', { grant_type: 'authorization_code', ...app, ...secret, code, code_verifier: VERIFIER, ...over });
  const refresh = (refresh_token, over = {}) => post('/_oauth/token', { grant_type: 'refresh_token', client_id: app.client_id, ...secret, refresh_token, ...over });
  const connect = async () => JSON.parse((await redeem(codeOf(await consent()))).body);
  const rpc = (token, method, params, headers = {}) => s.send('POST', '/mcp', { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(token ? { Authorization: 'Bearer ' + token } : {}), ...headers }, JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }));
  const works = async (token) => (await rpc(token, 'tools/list')).code;
  return { post, consent, codeOf, redeem, refresh, connect, rpc, works };
}
const login = async (s) => String((await s.send('POST', '/_login', s.json, JSON.stringify({ password: PASSWORD }))).headers['set-cookie']).split(';')[0];

test('没设密码：/mcp 和授权都不开', async (t) => {
  const s = await start(t);
  const c = claude(s);
  assert.equal((await s.send('POST', '/mcp', s.json, '{}')).code, 404);
  assert.equal((await c.rpc('', 'tools/list')).code, 403);
  for (const url of ['/mcp', '/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-authorization-server', '/_oauth/authorize?' + new URLSearchParams(ask()), '/_connections/']) assert.equal((await s.send('GET', url)).code, 404, url);
  assert.equal((await c.consent()).code, 415);
  assert.ok(!fs.existsSync(path.join(s.root, 'mcp-grants.json')));
});

test('/mcp：没有通行证、乱写的、登录 cookie、插件口令都读不到，回的是怎么去授权', async (t) => {
  const s = await start(t, { VIBE_LEARNING_PASSWORD_HASH: HASH, VIBE_LEARNING_PUBLIC_HOST: 'learn.example.com' });
  const c = claude(s);
  const Cookie = await login(s);
  assert.equal((await s.send('GET', '/api/home', { Cookie })).code, 200, 'cookie 本身是好的');
  const app = fs.readFileSync(path.join(s.root, '.app-token'), 'utf8');
  for (const h of [{}, { Authorization: 'Bearer ' + 'x'.repeat(43) }, { Authorization: 'Basic eDp4' }, { Cookie }, { 'X-VL-Token': app }, { Authorization: 'Bearer ' + app }]) {
    const r = await c.rpc('', 'tools/list', {}, h);
    assert.equal(r.code, 401, JSON.stringify(h));
    assert.match(r.headers['www-authenticate'], /^Bearer .*resource_metadata="https:\/\/learn\.example\.com\/\.well-known\/oauth-protected-resource\/mcp"/);
  }
  const { access_token } = await c.connect();
  assert.equal(await c.works(access_token), 200);
  assert.equal((await s.send('GET', '/mcp?access_token=' + access_token)).code, 401, '不收写在地址里的通行证');
  assert.equal((await s.send('GET', '/mcp', { Authorization: 'Bearer ' + access_token })).code, 405);
  assert.equal((await c.rpc(access_token, 'tools/list', {}, { Origin: 'https://evil.example' })).code, 403);
  assert.equal((await c.rpc(access_token, 'tools/list', {}, { Host: 'evil.example' })).code, 403);
  const meta = async (u) => JSON.parse((await s.send('GET', u)).body);
  for (const u of ['/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-protected-resource']) {
    const m = await meta(u);
    assert.equal(m.resource, 'https://learn.example.com/mcp');
    assert.deepEqual(m.authorization_servers, ['https://learn.example.com']);
  }
  const as = await meta('/.well-known/oauth-authorization-server');
  assert.equal(as.issuer, 'https://learn.example.com');
  assert.deepEqual(as.code_challenge_methods_supported, ['S256']);
  assert.ok(as.client_id_metadata_document_supported && as.token_endpoint_auth_methods_supported.includes('none') && as.scopes_supported.includes('offline_access'));
  assert.equal(as.registration_endpoint, 'https://learn.example.com/_oauth/register', 'Gemini 要自己来注册');
});

test('通行证只能用在 /mcp：别的页面和接口都不认', async (t) => {
  const s = await start(t, { VIBE_LEARNING_PASSWORD_HASH: HASH });
  const { access_token, refresh_token } = await claude(s).connect();
  for (const [method, url] of routes().filter(([, u]) => u !== '/mcp')) {
    for (const tok of [access_token, refresh_token]) {
      const r = await s.send(method, url, { ...s.json, Authorization: 'Bearer ' + tok, Cookie: 'vl_session=' + tok, 'X-VL-Token': tok }, method === 'GET' ? '' : '{}');
      assert.equal(r.code, 401, `${method} ${url}`);
    }
  }
  assert.equal(await claude(s).works(refresh_token), 401, '续期用的那张不能拿来读');
  assert.equal((await s.send('GET', '/__app/next', { Authorization: 'Bearer ' + access_token, 'X-VL-Token': access_token })).code, 403);
});

test('授权：只认 Claude 的身份和回调，密码要对，要从自己的页面点同意', async (t) => {
  const s = await start(t, { VIBE_LEARNING_PASSWORD_HASH: HASH });
  const c = claude(s);
  const bad = [
    'https://evil.example/api/mcp/auth_callback', 'http://claude.ai/api/mcp/auth_callback', CALLBACK + '/', CALLBACK + '?x=1', CALLBACK + '/../../../evil', 'https://claude.ai.evil.example/api/mcp/auth_callback',
    'https://claude.ai@evil.example/api/mcp/auth_callback', 'http://localhost:3118/callback', 'https://CLAUDE.ai/api/mcp/auth_callback', '',
  ].map((redirect_uri) => ({ redirect_uri }));
  for (const over of [...bad, { client_id: 'https://evil.example/client' }, { client_id: '' }]) {
    for (const r of [await s.send('GET', '/_oauth/authorize?' + new URLSearchParams(ask(over))), await c.consent(over)]) {
      assert.equal(r.code, 400, JSON.stringify(over));
      assert.equal(r.headers.location, undefined, '不能跳出去');
      assert.doesNotMatch(r.body, /type="password"/);
    }
  }
  const twice = await s.send('GET', '/_oauth/authorize?' + new URLSearchParams(ask()) + '&redirect_uri=' + encodeURIComponent('https://evil.example/'));
  assert.equal(twice.code, 400, '同一个参数写两遍');

  const why = (r) => { assert.equal(r.code, 303); const u = new URL(r.headers.location); assert.equal(u.origin + u.pathname, CALLBACK); assert.equal(u.searchParams.get('code'), null); assert.equal(u.searchParams.get('state'), 's&1"<'); return u.searchParams.get('error'); };
  assert.equal(why(await c.consent({ code_challenge: '' })), 'invalid_request');
  assert.equal(why(await c.consent({ code_challenge_method: 'plain' })), 'invalid_request');
  assert.equal(why(await c.consent({ response_type: 'token' })), 'unsupported_response_type');
  assert.equal(why(await c.consent({ resource: 'https://other.example/mcp' })), 'invalid_target');
  assert.equal(why(await c.consent({ decision: 'deny', password: '' })), 'access_denied');
  assert.equal(why(await c.consent({ decision: '' })), 'access_denied', '没点同意就是不同意');

  const page = await s.send('GET', '/_oauth/authorize?' + new URLSearchParams(ask({ resource: s.origin + '/mcp' })), { Cookie: await login(s) });
  assert.equal(page.code, 200);
  assert.match(page.body, /claude\.ai/);
  assert.match(page.body, /type="password"/, '登录着也要再输一次密码');
  assert.ok(page.body.includes('value="s&amp;1&quot;&lt;"'), 'state 要转义');
  assert.match(page.headers['content-security-policy'], /default-src 'none'.*frame-ancestors 'none'/);
  assert.equal(page.headers['x-frame-options'], 'DENY');

  assert.equal((await c.consent({}, { Origin: 'https://evil.example' })).code, 403);
  assert.equal((await c.consent({}, { Origin: 'null' })).code, 403);
  assert.equal((await c.consent({}, { Origin: '' })).code, 403);
  for (let i = 0; i < 5; i++) { const r = await c.consent({ password: 'wrong' }); assert.equal(r.code, 401); assert.equal(r.headers.location, undefined); }
  assert.equal((await c.consent()).code, 429, '授权页也不能一直试密码');
  assert.equal((await s.send('POST', '/_login', s.json, JSON.stringify({ password: PASSWORD }))).code, 429, '和登录页合起来算');
});

test('Antigravity：也只认它自己那一对；授权页写清是谁；几个应用的码和续期票不能混用', async (t) => {
  const s = await start(t, { VIBE_LEARNING_PASSWORD_HASH: HASH });
  const c = claude(s);
  const a = claude(s, ANTIGRAVITY);
  const open = (over) => s.send('GET', '/_oauth/authorize?' + new URLSearchParams(ask(over)));
  for (const over of [{ client_id: ANTIGRAVITY.client_id }, { redirect_uri: ANTIGRAVITY.redirect_uri }, { ...ANTIGRAVITY, redirect_uri: 'https://antigravity.google.com/oauth/callback' }, { ...ANTIGRAVITY, redirect_uri: ANTIGRAVITY.redirect_uri + '/' }]) {
    const r = await open(over);
    assert.equal(r.code, 400, JSON.stringify(over));
    assert.equal(r.headers.location, undefined);
  }
  const page = (await open(ANTIGRAVITY)).body;
  assert.match(page, /让 Antigravity 读你的学习记录[\s\S]*<b>antigravity\.google<\/b>[\s\S]*别发给任何人/);
  assert.doesNotMatch(page, /claude/i);
  assert.doesNotMatch((await open()).body, /antigravity/i);

  const go = await a.consent();
  assert.ok(go.headers.location.startsWith(ANTIGRAVITY.redirect_uri + '?'));
  assert.equal((await c.redeem(a.codeOf(go))).code, 400, 'Claude 拿 Antigravity 的码');
  assert.equal((await a.redeem(c.codeOf(await c.consent()), { redirect_uri: CALLBACK })).code, 400, 'Antigravity 拿 Claude 的码');
  const [x, y] = [await a.connect(), await c.connect()];
  assert.equal(await a.works(x.access_token), 200);
  assert.equal((await c.refresh(x.refresh_token)).code, 400);
  assert.equal((await a.refresh(y.refresh_token)).code, 400);
  assert.equal((await a.refresh(x.refresh_token)).code, 200, '别人拿错过，不影响自己续');
  const list = (await s.send('GET', '/_connections/', { Cookie: await login(s) })).body;
  assert.match(list, /<b>Antigravity<\/b>/);
  assert.match(list, /<b>Claude<\/b>/);
});

test('升级以前连好的 Claude 不用重连：没写是谁的通行证都算 Claude 的', async (t) => {
  const s = await start(t, { VIBE_LEARNING_PASSWORD_HASH: HASH });
  const c = claude(s);
  const old = await c.connect();
  const file = path.join(s.root, 'mcp-grants.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const g of saved.grants) delete g.client;
  fs.writeFileSync(file, JSON.stringify(saved));
  assert.equal(await c.works(old.access_token), 200);
  assert.equal((await claude(s, ANTIGRAVITY).refresh(old.refresh_token)).code, 400);
  const next = JSON.parse((await c.refresh(old.refresh_token)).body);
  assert.equal(await c.works(next.access_token), 200);
  assert.match((await s.send('GET', '/_connections/', { Cookie: await login(s) })).body, /<b>Claude<\/b>/);
});

test('Gemini：要先登记他自己账号的回调；别人的 Gemini、没有密钥的都不行；重新登记，旧的作废', async (t) => {
  const s = await start(t, { VIBE_LEARNING_PASSWORD_HASH: HASH, VIBE_LEARNING_PUBLIC_HOST: 'learn.example.com' });
  const origin = 'https://learn.example.com';
  const Cookie = await login(s);
  const file = path.join(s.root, 'mcp-gemini.json');
  const FORM_URL = '/_connections/gemini';
  const put = (over = {}, headers = {}) => claude(s).post(FORM_URL, { redirect: GEMINI_CALLBACK, password: PASSWORD, ...over }, { Origin: origin, Cookie, ...headers });
  const keys = (r) => { const [client_id, client_secret] = [...r.body.matchAll(/readonly value="([^"]+)"/g)].map((m) => m[1]); return { client_id, client_secret }; };

  assert.equal((await s.send('GET', '/_oauth/authorize?' + new URLSearchParams(ask({ client_id: 'vl-gemini-' + 'a'.repeat(16), redirect_uri: GEMINI_CALLBACK })))).code, 400, '还没登记');
  assert.match((await s.send('GET', '/_connections/', { Cookie })).body, /href="\/_connections\/gemini"/);
  assert.match((await s.send('GET', FORM_URL, { Cookie })).body, /https:\/\/learn\.example\.com\/mcp/);
  assert.notEqual((await s.send('GET', FORM_URL)).code, 200, '没登录看不到');
  assert.equal((await put({}, { Cookie: '' })).code, 401);
  assert.equal((await put({}, { Origin: 'https://evil.example' })).code, 403);
  for (const redirect of ['', 'https://evil.example/r/user_bound_custom-mcp-1', 'http://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-1', 'https://oauth-redirect.googleusercontent.com.evil.example/r/user_bound_custom-mcp-1', 'https://oauth-redirect.googleusercontent.com@evil.example/r/user_bound_custom-mcp-1',
    'https://oauth-redirect.googleusercontent.com/r/someones-cloud-project', 'https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-', 'https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-../x', GEMINI_CALLBACK + '/x', GEMINI_CALLBACK + '?x=1', GEMINI_CALLBACK + '#x', GEMINI_CALLBACK + '%2f', CALLBACK]) assert.equal((await put({ redirect })).code, 400, redirect);
  assert.equal((await put({ password: 'wrong' })).code, 401, '登录着也要再输一次密码');
  assert.ok(!fs.existsSync(file));

  const made = await put();
  assert.equal(made.code, 200);
  assert.equal(made.headers['cache-control'], 'no-store');
  const k = keys(made);
  const g = { client_id: k.client_id, redirect_uri: GEMINI_CALLBACK };
  assert.ok(!fs.readFileSync(file, 'utf8').includes(k.client_secret.slice(4)), '密钥只存哈希');
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o077, 0);
  assert.ok(!(await s.send('GET', FORM_URL, { Cookie })).body.includes(k.client_secret), '只显示一次');

  const open = (over) => s.send('GET', '/_oauth/authorize?' + new URLSearchParams(ask({ ...g, ...over })));
  assert.match((await open()).body, /让 Gemini 读你的学习记录[\s\S]*<b>gemini\.google\.com<\/b>/);
  const other = await open({ redirect_uri: GEMINI_CALLBACK.replace('001-', '002-') });
  assert.equal(other.code, 400, '别的 Google 账号');
  assert.equal(other.headers.location, undefined);
  assert.doesNotMatch(other.body, /type="password"/);
  assert.equal((await open({ client_id: CLIENT })).code, 400);

  const c = claude(s, g, { client_secret: k.client_secret });
  const agree = () => c.consent({}, { Origin: origin });
  const basic = (id, secret) => ({ Authorization: 'Basic ' + Buffer.from(id + ':' + secret).toString('base64') });
  const bare = { grant_type: 'authorization_code', redirect_uri: GEMINI_CALLBACK, code_verifier: VERIFIER };
  const code = c.codeOf(await agree());
  assert.equal((await c.redeem(code, { client_secret: '' })).code, 401);
  assert.equal((await c.redeem(code, { client_secret: k.client_secret + 'x' })).code, 401);
  const no = await c.post('/_oauth/token', { ...bare, code }, basic(k.client_id, 'wrong'));
  assert.equal(no.code, 401);
  assert.match(no.headers['www-authenticate'], /^Basic /);
  assert.equal((await c.post('/_oauth/token', { ...bare, code, client_id: CLIENT }, basic(k.client_id, k.client_secret))).code, 401, '两处写的不是同一个');
  assert.equal((await c.post('/_oauth/token', { ...bare, code }, { Authorization: 'Basic ' + Buffer.from('%:%').toString('base64') })).code, 401);
  const a = JSON.parse((await c.redeem(code)).body);
  const b = JSON.parse((await c.post('/_oauth/token', { ...bare, code: c.codeOf(await agree()) }, basic(k.client_id, k.client_secret))).body);
  for (const x of [a, b]) assert.equal(await c.works(x.access_token), 200);
  assert.equal((await c.refresh(a.refresh_token, { client_secret: '' })).code, 401, '光有续期票不够');
  assert.equal((await claude(s).refresh(a.refresh_token)).code, 400);
  const again = JSON.parse((await c.refresh(a.refresh_token)).body);
  assert.equal(again.refresh_token, a.refresh_token, 'Google 要求续期票不换');
  assert.equal(await c.works(again.access_token), 200);
  assert.match((await s.send('GET', '/_connections/', { Cookie })).body, /<b>Gemini<\/b>/);

  const mine = await claude(s).post('/_oauth/authorize', { ...ask(), password: PASSWORD, decision: 'allow' }, { Origin: origin });
  const cl = JSON.parse((await claude(s).redeem(c.codeOf(mine))).body);
  const pending = c.codeOf(await agree());
  const k2 = keys(await put());
  assert.notEqual(k2.client_id, k.client_id);
  assert.equal((await c.redeem(pending)).code, 401);
  for (const x of [a, b, again]) assert.equal(await c.works(x.access_token), 401, '旧的 Gemini 连接作废');
  assert.equal(await c.works(cl.access_token), 200, 'Claude 不受影响');
});

test('授权码：伪造的、校验串不对的不给；用第二次，前一次发的也作废', async (t) => {
  const s = await start(t, { VIBE_LEARNING_PASSWORD_HASH: HASH });
  const c = claude(s);
  const refused = async (r) => { const x = await r; assert.equal(x.code, 400); assert.equal(JSON.parse(x.body).error, 'invalid_grant'); };
  await refused(c.redeem('x'.repeat(43)));
  await refused(c.redeem(''));
  const code = async () => c.codeOf(await c.consent());
  const k1 = await code();
  await refused(c.redeem(k1, { code_verifier: 'w'.repeat(50) }));
  await refused(c.redeem(k1));
  await refused(c.redeem(await code(), { code_verifier: '' }));
  await refused(c.redeem(await code(), { redirect_uri: 'https://evil.example/' }));
  assert.equal((await c.redeem(await code(), { client_id: 'https://evil.example/client' })).code, 401);
  assert.equal((await c.redeem(await code(), { resource: 'https://other.example/mcp' })).code, 400);
  assert.equal((await c.redeem(await code(), { grant_type: 'client_credentials' })).code, 400);

  const k = await code();
  const first = JSON.parse((await c.redeem(k)).body);
  assert.equal(await c.works(first.access_token), 200);
  await refused(c.redeem(k));
  assert.equal(await c.works(first.access_token), 401);
  await refused(c.refresh(first.refresh_token));
});

test('通行证：存的只有哈希；作废、改密码以后都读不到，也续不了', async (t) => {
  const s = await start(t);
  const pw = path.join(s.root, 'password-hash');
  fs.writeFileSync(pw, HASH);
  const c = claude(s);
  const [a, b] = [await c.connect(), await c.connect()];
  const file = path.join(s.root, 'mcp-grants.json');
  for (const tok of [a.access_token, a.refresh_token]) assert.ok(!fs.readFileSync(file, 'utf8').includes(tok.slice(4)));
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o077, 0);

  const Cookie = await login(s);
  assert.match((await s.send('GET', '/_profile/', { Cookie })).body, /href="\/_connections\/"/, '画像页上找得到');
  const page = (await s.send('GET', '/_connections/', { Cookie })).body;
  const ids = [...page.matchAll(/name="id" value="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(ids.length, 2);
  const revoke = (headers) => c.post('/_connections/', { id: ids[0] }, headers);
  assert.equal((await revoke({ Origin: s.origin })).code, 401, '没登录不能作废');
  assert.equal((await revoke({ Origin: 'https://evil.example', Cookie })).code, 403);
  assert.equal(await c.works(a.access_token), 200);
  assert.equal((await revoke({ Origin: s.origin, Cookie })).code, 303);
  assert.equal(await c.works(a.access_token), 401);
  assert.equal((await c.refresh(a.refresh_token)).code, 400);
  assert.equal(await c.works(b.access_token), 200, '只作废点的那一个');

  const salt = crypto.randomBytes(16);
  fs.writeFileSync(pw, ['scrypt', 1024, 8, 1, salt.toString('base64'), crypto.scryptSync('another', salt, 32, { N: 1024, r: 8, p: 1 }).toString('base64')].join('$'));
  assert.equal(await c.works(b.access_token), 401);
  assert.equal((await c.refresh(b.refresh_token)).code, 400);
  fs.rmSync(pw);
  assert.notEqual(await c.works(b.access_token), 200, '关掉密码门，/mcp 也跟着关');
});

test('过期：授权码两分钟（Antigravity 要手动贴，十分钟），通行证一小时，续期三十天；用过的续期票再来就整个作废', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-guard-'));
  fs.writeFileSync(path.join(root, 'password-hash'), HASH);
  const port = await freePort();
  const access = createAccess({ root, port, here: REPO, agentKind: () => 'claude', json: (res, code, v) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(v)); } });
  const server = access.createServer({ around: (req, res, run) => run(), mcp: (req, res) => { res.writeHead(200); res.end('{}'); }, app: () => {}, page: () => {} });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  const real = Date.now;
  let skip = 0;
  Date.now = () => real() + skip;
  t.after(() => { Date.now = real; server.close(); server.closeAllConnections?.(); fs.rmSync(root, { recursive: true, force: true }); });
  const send = async (method, url, headers, body) => { const r = await fetch(`http://127.0.0.1:${port}${url}`, { method, headers, body, redirect: 'manual' }); return { code: r.status, headers: Object.fromEntries(r.headers), body: await r.text() }; };
  const c = claude({ send, origin: `http://127.0.0.1:${port}` });
  const MIN = 60000, DAY = 1440 * MIN;

  const late = c.codeOf(await c.consent());
  skip += 2 * MIN + 1000;
  assert.equal((await c.redeem(late)).code, 400, '授权码过期');

  const hand = claude({ send, origin: `http://127.0.0.1:${port}` }, ANTIGRAVITY);
  const [slow, slower] = [hand.codeOf(await hand.consent()), hand.codeOf(await hand.consent())];
  skip += 9 * MIN;
  assert.equal((await hand.redeem(slow)).code, 200);
  skip += 2 * MIN;
  assert.equal((await hand.redeem(slower)).code, 400);

  const a = await c.connect();
  assert.equal(a.expires_in, 3600);
  skip += 59 * MIN;
  assert.equal(await c.works(a.access_token), 200);
  skip += 2 * MIN;
  assert.equal(await c.works(a.access_token), 401, '通行证过期');
  const b = JSON.parse((await c.refresh(a.refresh_token)).body);
  assert.equal(await c.works(b.access_token), 200, '续得上');
  skip += 30000;
  const again = JSON.parse((await c.refresh(a.refresh_token)).body);
  assert.equal(await c.works(again.access_token), 200, '回信丢了，马上再来一次还给');
  skip += 40000;
  assert.equal((await c.refresh(a.refresh_token)).code, 400);
  assert.equal(await c.works(again.access_token), 401, '过后又拿旧的来：整个连接作废');
  assert.equal((await c.refresh(b.refresh_token)).code, 400);

  let x = await c.connect();
  for (let i = 0; i < 3; i++) { skip += 29 * DAY; x = JSON.parse((await c.refresh(x.refresh_token)).body); }
  assert.equal(await c.works(x.access_token), 200, '一直在用就一直续');
  skip += 30 * DAY + MIN;
  assert.equal((await c.refresh(x.refresh_token)).code, 400, '三十天没用就失效');

  const Origin = `http://127.0.0.1:${port}`;
  const Cookie = (await send('POST', '/_login', { 'Content-Type': 'application/json', Origin }, JSON.stringify({ password: PASSWORD }))).headers['set-cookie'].split(';')[0];
  const made = await c.post('/_connections/gemini', { redirect: GEMINI_CALLBACK, password: PASSWORD }, { Origin, Cookie });
  const [client_id, client_secret] = [...made.body.matchAll(/readonly value="([^"]+)"/g)].map((m) => m[1]);
  const g = claude({ send, origin: Origin }, { client_id, redirect_uri: GEMINI_CALLBACK }, { client_secret });
  const first = await g.connect();
  let y = first;
  for (let i = 0; i < 3; i++) { skip += 29 * DAY; y = JSON.parse((await g.refresh(first.refresh_token)).body); }
  assert.equal(await g.works(y.access_token), 200, 'Gemini 一直拿同一张也续得上');
  skip += 30 * DAY + MIN;
  assert.equal((await g.refresh(first.refresh_token)).code, 400);
});

test('/mcp 的工具只有这四个，都是只读：怎么调都不改数据、不起 AI、不带出文件和密钥', async (t) => {
  const s = await start(t, { VIBE_LEARNING_PASSWORD_HASH: HASH });
  const put = (f, v) => { const p = path.join(s.root, f); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, typeof v === 'string' ? v : JSON.stringify(v)); };
  const NO = 'DO-NOT-LEAK';
  put('settings.json', { openai: { key: NO } });
  put('wajo-key', NO);
  put('profile.json', { learner: NO });
  put('t1/files/notes.md', NO);
  put('t1/topic.json', { slug: 't1', title: '面包怎么发起来', scope: '弄懂酵母', mode: 'deep', learner: NO, brief: NO, sources: [{ path: '/srv/' + NO }], approvedSourceDirs: ['/srv/' + NO], createdAt: '2026-01-01T00:00:00.000Z',
    dream: { at: '2026-01-03T00:00:00.000Z', digest: { subject: '烘焙', text: '讲到二次发酵' }, points: [{ id: 'p1', name: '二次发酵', level: '大概懂', stuck: '分不清过发', myth: '以为越久越好', qa: ['q1'], at: '2026-01-02T00:00:00.000Z' }] } });
  put('t1/data/qa/q1.json', { id: 'q1', at: '2026-01-02T00:00:00.000Z', q: '为什么要发两次 media/' + UPLOAD, imgs: [UPLOAD], blocks: [
    { t: 'text', md: `第一次长香味。![图](media/${UPLOAD}) 存在 ${path.join(s.root, 't1', 'files', 'notes.md')}` },
    { t: 'view', kind: 'draw', title: '面团变大', alt: '两个圆', svg: `<svg viewBox="0 0 9 9"><script>${NO}</script><image href="media/${NO}.jpg"/><a href="/t1/media/${UPLOAD}"><circle r="3"/></a><text>${path.join(s.root, 't1')} media/${UPLOAD}</text></svg>` }, { t: 'saved', path: 'files/' + NO + '.md', note: NO }, { t: 'img', items: [{ src: 'media/' + NO + '.jpg' }] }, { t: 'fold', kind: 'raw', title: '原话', md: NO },
  ] });
  put('t1/data/telemetry/visual-quality.jsonl', JSON.stringify({ qaId: 'q1', mode: 'deep', ok: false, initialOk: false, repairAttempts: 1, latencyMs: 42000, errors: ['箭头穿过了字 ' + s.root] }) + '\n');
  put('feedback.jsonl', JSON.stringify({ ts: '2026-01-02T00:01:00.000Z', slug: 't1', answerId: 'q1', vote: 'down', reason: '圆看不清' }) + '\n');
  put('learner-profile.json', { v: 2, at: '2026-01-03T00:00:00.000Z', general: '喜欢先看图', subjects: { 烘焙: '懂酵母，见项目 t1' } });
  const c = claude(s);
  const { access_token: tok } = await c.connect();
  const listed = JSON.parse((await c.rpc(tok, 'tools/list')).body).result.tools;
  assert.deepEqual(listed.map((x) => x.name), TOOLS);
  for (const x of listed) assert.ok(x.annotations.readOnlyHint === true && x.annotations.destructiveHint === false && x.inputSchema.additionalProperties === false, x.name);

  const snap = () => {
    const out = {};
    const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) { out[f] = 'dir'; walk(f); } else if (e.name !== 'mcp-grants.json') out[f] = fs.statSync(f).mtimeMs + ' ' + crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex'); } };
    walk(s.root);
    return out;
  };
  const before = snap();
  const call = async (name, args) => JSON.parse((await c.rpc(tok, 'tools/call', { name, arguments: args })).body);
  const odd = [undefined, {}, { subject: '烘焙' }, { subject: '没有这科' }, { subject: 1 }, { query: '面包' }, { query: '天文' }, { since: '2026-01-01', limit: 1 }, { since: '以前' }, { limit: 0 }, { project: 't1' }, { project: 't1', full: true }, { project: 't1', page: 9 }, { project: '../t1' }, { project: '_deleted' }, { project: 't1', delete: true }, { project: 't1', figure: 'q1-1' }, { project: 't1', figure: 'q1-9' }, { project: 't1', figure: '../../topic-1' }, { project: 't1', figure: 1 }, { __proto__: null, constructor: 1 }];
  let all = '';
  for (const name of TOOLS) for (const args of odd) { const r = await call(name, args); assert.ok(r.result?.content?.[0]?.text, name + JSON.stringify(args)); all += r.result.content[0].text + '\n'; }
  for (const method of ['resources/list', 'prompts/list', 'sampling/createMessage', 'completion/complete']) assert.equal(JSON.parse((await c.rpc(tok, method, {})).body).error.code, -32601);
  for (const name of ['write', 'delete_project', 'ask', 'constructor', '__proto__']) assert.equal((await call(name, {})).error.code, -32602);
  for (const method of ['PUT', 'PATCH', 'DELETE']) assert.equal((await s.send(method, '/mcp', { ...s.json, Authorization: 'Bearer ' + tok }, '{}')).code, 405);
  assert.deepEqual(snap(), before, '数据被改了');
  assert.deepEqual(s.calls(), [], '起了 AI');

  for (const want of ['喜欢先看图', '懂酵母，见「面包怎么发起来」', '分不清过发', '以为越久越好', '讲到二次发酵', '第一次长香味', '［图 q1-1：面团变大', '<circle r="3"/>', '箭头穿过了字', '圆看不清']) assert.ok(all.includes(want), '应该读得到：' + want);
  for (const [what, x] of Object.entries({ 不该给的内容: NO, 附件的名字: UPLOAD, 服务器上的路径: s.root, 密码哈希: HASH.split('$')[4] })) assert.ok(!all.includes(x), what + '带出去了');
  assert.doesNotMatch(JSON.stringify(await call('list_projects', {})), /第一次长香味/, '列表里不带正文');

  const src = code('mcp-read.mjs');
  assert.deepEqual([...src.matchAll(/^import .* from '([^']+)'/gm)].map((m) => m[1]), ['./mastery.mjs'], 'mcp-read.mjs 不能自己碰文件、网络');
  assert.doesNotMatch(src, /\bimport\(|\brequire\(|\bprocess\b|\bfetch\(|globalThis/);
  assert.deepEqual([...code('serve.mjs').match(/const mcpRead = createMcpRead\(\{([\s\S]*?)\n\}\);/)[1].matchAll(/^  (\w+)[:,]/gm)].map((m) => m[1]), ['root', 'version', 'profile', 'topics', 'dream', 'qas', 'qa', 'made', 'theme', 'svgTags'], '递给 /mcp 的只有这几样');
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

test('Gemini 自己来注册：只收 Google 的回调，注册了也还要输密码同意', async (t) => {
  const s = await start(t, { VIBE_LEARNING_PASSWORD_HASH: HASH, VIBE_LEARNING_PUBLIC_HOST: 'learn.example.com' });
  const origin = 'https://learn.example.com';
  const sfx = 'user_bound_custom-mcp-1ee468fae46d1c758dbe8793';
  const six = ['', '-sandbox', '-test'].flatMap((h) => ['r', 'a'].map((d) => `https://oauth-redirect${h}.googleusercontent.com/${d}/${sfx}`));
  const reg = (body, headers = {}) => s.send('POST', '/_oauth/register', { 'Content-Type': 'application/json', ...headers }, typeof body === 'string' ? body : JSON.stringify(body));
  for (const redirect_uris of [[], [CALLBACK], [...six, 'https://evil.example/cb'], ['https://oauth-redirect.googleusercontent.com/r/someones-cloud-project'], [six[0] + '/x'], [six[0] + '?x=1'], 'x', [1]]) {
    assert.equal((await reg({ redirect_uris, token_endpoint_auth_method: 'client_secret_post' })).code, 400, JSON.stringify(redirect_uris));
  }
  assert.equal((await reg('not json')).code, 400);
  assert.equal((await reg({ redirect_uris: six, token_endpoint_auth_method: 'private_key_jwt' })).code, 400);
  assert.equal((await reg({ redirect_uris: six, grant_types: ['client_credentials'] })).code, 400);
  assert.equal((await s.send('GET', '/_oauth/register')).code, 405);

  const r = await reg({ client_name: 'Google', redirect_uris: six, token_endpoint_auth_method: 'client_secret_post', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] });
  assert.equal(r.code, 201);
  const k = JSON.parse(r.body);
  assert.match(k.client_id, /^vl-dcr-/);
  assert.ok(k.client_secret);
  const file = path.join(s.root, 'mcp-clients.json');
  assert.ok(!fs.readFileSync(file, 'utf8').includes(k.client_secret.slice(4)), '密钥只存哈希');
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o077, 0);

  const g = { client_id: k.client_id, redirect_uri: six[0] };
  const open = (over) => s.send('GET', '/_oauth/authorize?' + new URLSearchParams(ask({ ...g, ...over })));
  const page = (await open()).body;
  assert.match(page, /让 Gemini 读你的学习记录[\s\S]*type="password"/);
  assert.match(page, /认不出它属于哪个 Google 账号/);
  assert.doesNotMatch(page, /你登记过的那个 Google 账号/, '自己注册来的不能说成他登记过的');
  for (const redirect_uri of [six[0].replace('8793', '8794'), CALLBACK, 'https://evil.example/cb']) {
    const x = await open({ redirect_uri });
    assert.equal(x.code, 400, redirect_uri);
    assert.equal(x.headers.location, undefined);
  }
  const c = claude(s, g, { client_secret: k.client_secret });
  assert.equal((await c.consent({ password: 'wrong' }, { Origin: origin })).code, 401, '注册了也要密码');
  const ok = await c.consent({}, { Origin: origin });
  assert.ok(ok.headers.location.startsWith(six[0] + '?'), '回到它这次用的那个回调');
  const code = c.codeOf(ok);
  assert.equal((await c.redeem(code, { client_secret: 'wrong' })).code, 401);
  const tk = JSON.parse((await c.redeem(code)).body);
  assert.equal(await c.works(tk.access_token), 200);
  const again = JSON.parse((await c.refresh(tk.refresh_token)).body);
  assert.equal(await c.works(again.access_token), 200);

  const pub = JSON.parse((await reg({ redirect_uris: [six[0]], token_endpoint_auth_method: 'none' })).body);
  assert.equal(pub.client_secret, undefined);
  const pc = claude(s, { client_id: pub.client_id, redirect_uri: six[0] });
  const pt = JSON.parse((await pc.redeem(pc.codeOf(await pc.consent({}, { Origin: origin })))).body);
  assert.equal(JSON.parse((await pc.refresh(pt.refresh_token)).body).refresh_token, pt.refresh_token, '没有密钥的 Gemini 也交回同一张续期票');

  // 刷注册：一分钟最多 10 个，文件最多留 20 个，换到过通行证的那个留着
  let limited = false;
  for (let i = 0; i < 12; i++) if ((await reg({ redirect_uris: [six[0]] })).code === 429) limited = true;
  assert.ok(limited, '一分钟里注册太多要慢下来');
  const kept = JSON.parse(fs.readFileSync(file, 'utf8')).clients.map((x) => x.id);
  assert.ok(kept.length <= 20 && kept.includes(k.client_id));
});

test('同时来一批注册也只收 10 个，挤不掉刚注册的那个', async (t) => {
  const s = await start(t, { VIBE_LEARNING_PASSWORD_HASH: HASH, VIBE_LEARNING_PUBLIC_HOST: 'learn.example.com' });
  const redirect_uri = 'https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-1ee468fae46d1c758dbe8793';
  const body = JSON.stringify({ redirect_uris: [redirect_uri], token_endpoint_auth_method: 'client_secret_post' });
  const first = JSON.parse((await s.send('POST', '/_oauth/register', { 'Content-Type': 'application/json' }, body)).body);
  const codes = await Promise.all(Array.from({ length: 40 }, () => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: s.port, method: 'POST', path: '/_oauth/register', headers: { Host: `127.0.0.1:${s.port}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    r.on('error', reject);
    r.write(body.slice(0, 5));
    setTimeout(() => r.end(body.slice(5)), 500);
  })));
  assert.equal(codes.filter((c) => c === 201).length, 9);
  assert.equal((await s.send('GET', '/_oauth/authorize?' + new URLSearchParams(ask({ client_id: first.client_id, redirect_uri })))).code, 200);
});

test('动态注册按来源 IP 隔离限流：单个 IP 触发 429 不影响其他 IP 注册', async (t) => {
  const s = await start(t, { VIBE_LEARNING_PASSWORD_HASH: HASH, VIBE_LEARNING_PUBLIC_HOST: 'learn.example.com' });
  const redirect_uri = 'https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-legit-client';
  const body = JSON.stringify({ redirect_uris: [redirect_uri] });
  const reg = (headers = {}) => s.send('POST', '/_oauth/register', { 'Content-Type': 'application/json', ...headers }, body);

  for (let i = 0; i < 10; i++) {
    assert.equal((await reg({ 'CF-Connecting-IP': '198.51.100.10', 'X-Forwarded-For': '198.51.100.10' })).code, 201, `第 ${i + 1} 次应成功`);
  }
  const blocked = await reg({ 'CF-Connecting-IP': '198.51.100.10', 'X-Forwarded-For': '198.51.100.10' });
  assert.equal(blocked.code, 429);
  assert.deepEqual(JSON.parse(blocked.body), { error: 'slow_down' });

  const otherCf = await reg({ 'CF-Connecting-IP': '203.0.113.50', 'X-Forwarded-For': '203.0.113.50' });
  assert.equal(otherCf.code, 201, '不同 CF-Connecting-IP 不受单 IP 限流影响');

  const otherXff = await reg({ 'X-Forwarded-For': '192.0.2.77, 10.0.0.1' });
  assert.equal(otherXff.code, 201, '不同 X-Forwarded-For 不受单 IP 限流影响');

  const direct = await reg();
  assert.equal(direct.code, 201, '无代理头时回退到 socket.remoteAddress 且不受其他 IP 影响');
});

test('动态注册按来源 IP 隔离待授权记录：单 IP 刷注册不驱逐他人待授权客户端，兼容旧格式记录', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-guard-'));
  fs.writeFileSync(path.join(root, 'password-hash'), HASH);
  const port = await freePort();
  const access = createAccess({ root, port, here: REPO, agentKind: () => 'claude', json: (res, code, v) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(v)); } });
  const server = access.createServer({ around: (req, res, run) => run(), mcp: (req, res) => { res.writeHead(200); res.end('{}'); }, app: () => {}, page: () => {} });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  const real = Date.now;
  let skip = 0;
  Date.now = () => real() + skip;
  t.after(() => { Date.now = real; server.close(); server.closeAllConnections?.(); fs.rmSync(root, { recursive: true, force: true }); });
  const send = async (method, url, headers, body) => { const r = await fetch(`http://127.0.0.1:${port}${url}`, { method, headers, body, redirect: 'manual' }); return { code: r.status, headers: Object.fromEntries(r.headers), body: await r.text() }; };

  const redirect_uri = 'https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-legit-client';
  const file = path.join(root, 'mcp-clients.json');
  const legacyId = 'vl-dcr-legacyClient1234';
  fs.writeFileSync(file, JSON.stringify({ clients: [{ id: legacyId, redirects: [redirect_uri], at: Date.now() - 1000 }] }));

  const reg = (headers = {}) => send('POST', '/_oauth/register', { 'Content-Type': 'application/json', ...headers }, JSON.stringify({ redirect_uris: [redirect_uri], token_endpoint_auth_method: 'client_secret_post' }));

  const legit = JSON.parse((await reg({ 'CF-Connecting-IP': '203.0.113.50' })).body);
  const authed = JSON.parse((await reg({ 'CF-Connecting-IP': '192.0.2.88' })).body);
  const ac = claude({ send, origin: `http://127.0.0.1:${port}` }, { client_id: authed.client_id, redirect_uri }, { client_secret: authed.client_secret });
  const tokens = await ac.connect();
  assert.equal(await ac.works(tokens.access_token), 200);

  // 单个攻击来源跨多个 60 秒窗口持续注册 25 次，超过旧全局上限 20 与单 IP 待授权上限 10
  const attackerIds = [];
  for (let round = 0; round < 3; round++) {
    const count = round < 2 ? 10 : 5;
    for (let i = 0; i < count; i++) {
      skip += 10;
      const r = await reg({ 'CF-Connecting-IP': '198.51.100.10' });
      assert.equal(r.code, 201);
      attackerIds.push(JSON.parse(r.body).client_id);
    }
    skip += 61 * 1000;
  }

  const rawFile = fs.readFileSync(file, 'utf8');
  assert.ok(!rawFile.includes('198.51.100.10') && !rawFile.includes('203.0.113.50'), '来源 IP 以哈希形式存放');
  const storedIds = JSON.parse(rawFile).clients.map((c) => c.id);
  const keptAttacker = attackerIds.filter((id) => storedIds.includes(id));
  assert.equal(keptAttacker.length, 10, '单 IP 最多保留 10 条未授权记录');
  assert.deepEqual(keptAttacker, attackerIds.slice(-10), '只淘汰同 IP 最早的未授权记录');

  assert.equal((await send('GET', '/_oauth/authorize?' + new URLSearchParams(ask({ client_id: legit.client_id, redirect_uri })))).code, 200, '其他 IP 的待授权客户端不应被驱逐');
  assert.equal((await send('GET', '/_oauth/authorize?' + new URLSearchParams(ask({ client_id: legacyId, redirect_uri })))).code, 200, '兼容无来源 IP 字段的旧格式记录');
  assert.equal((await send('GET', '/_oauth/authorize?' + new URLSearchParams(ask({ client_id: authed.client_id, redirect_uri })))).code, 200, '已换取令牌的客户端不受影响');

  // 超过待授权过期时间后，未授权记录失效，但已换取令牌的客户端和无过期字段的旧记录仍可用
  skip += 25 * 3600 * 1000;
  assert.equal((await send('GET', '/_oauth/authorize?' + new URLSearchParams(ask({ client_id: legit.client_id, redirect_uri })))).code, 400, '过期的待授权客户端不再接受授权');
  assert.equal((await send('GET', '/_oauth/authorize?' + new URLSearchParams(ask({ client_id: authed.client_id, redirect_uri })))).code, 200, '已换取令牌的客户端不过期');
  assert.equal((await send('GET', '/_oauth/authorize?' + new URLSearchParams(ask({ client_id: legacyId, redirect_uri })))).code, 200, '旧格式记录向后兼容');
  assert.equal((await reg({ 'CF-Connecting-IP': '203.0.113.51' })).code, 201);
  const afterPurge = JSON.parse(fs.readFileSync(file, 'utf8')).clients.map((c) => c.id);
  assert.ok(!afterPurge.includes(legit.client_id), '新注册时自动清理已过期的待授权记录');
  assert.ok(afterPurge.includes(authed.client_id), '清理过期记录时不删除已换取令牌的客户端');

  // 作废以后，应用还拿原来的 Client ID 回来重连
  fs.writeFileSync(path.join(root, 'mcp-grants.json'), JSON.stringify({ grants: [] }));
  assert.equal((await reg({ 'CF-Connecting-IP': '203.0.113.52' })).code, 201);
  assert.equal(await ac.works((await ac.connect()).access_token), 200, '连过的客户端作废后隔几天还能重连');
});

test('已保留客户端在通行证作废后，不会被同 IP 或跨 IP 的 DCR 注册洪水驱逐，且待授权记录仍受上限约束', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-guard-'));
  fs.writeFileSync(path.join(root, 'password-hash'), HASH);
  const port = await freePort();
  const access = createAccess({ root, port, here: REPO, agentKind: () => 'claude', json: (res, code, v) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(v)); } });
  const server = access.createServer({ around: (req, res, run) => run(), mcp: (req, res) => { res.writeHead(200); res.end('{}'); }, app: () => {}, page: () => {} });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  const real = Date.now;
  let skip = 0;
  Date.now = () => real() + skip;
  t.after(() => { Date.now = real; server.close(); server.closeAllConnections?.(); fs.rmSync(root, { recursive: true, force: true }); });
  const origin = `http://127.0.0.1:${port}`;
  const send = async (method, url, headers, body) => { const r = await fetch(`${origin}${url}`, { method, headers, body, redirect: 'manual' }); return { code: r.status, headers: Object.fromEntries(r.headers), body: await r.text() }; };

  const redirectA = 'https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-kept-a';
  const redirectB = 'https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-kept-b';
  const redirectFlood = 'https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-flood';
  const file = path.join(root, 'mcp-clients.json');
  const legacyId = 'vl-dcr-legacyKept000001';
  fs.writeFileSync(file, JSON.stringify({ clients: [{ id: legacyId, redirects: [redirectA], at: Date.now() - 2000 }] }));

  const reg = (redirect, ip) => send('POST', '/_oauth/register', { 'Content-Type': 'application/json', 'CF-Connecting-IP': ip }, JSON.stringify({ redirect_uris: [redirect], token_endpoint_auth_method: 'client_secret_post' }));

  const clientA = JSON.parse((await reg(redirectA, '203.0.113.10')).body);
  const clientB = JSON.parse((await reg(redirectB, '203.0.113.20')).body);
  const acA = claude({ send, origin }, { client_id: clientA.client_id, redirect_uri: redirectA }, { client_secret: clientA.client_secret });
  const acB = claude({ send, origin }, { client_id: clientB.client_id, redirect_uri: redirectB }, { client_secret: clientB.client_secret });
  const tokA = await acA.connect();
  const tokB = await acB.connect();
  assert.equal(await acA.works(tokA.access_token), 200);
  assert.equal(await acB.works(tokB.access_token), 200);

  // 通过 /_connections/ 作废全部通行证，使 clientA 与 clientB 不再满足 inUse(id)
  const Cookie = await login({ send, origin, json: { Origin: origin, 'Content-Type': 'application/json' } });
  const page = (await send('GET', '/_connections/', { Cookie })).body;
  const grantIds = [...page.matchAll(/name="id" value="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(grantIds.length, 2);
  for (const id of grantIds) {
    assert.equal((await acA.post('/_connections/', { id }, { Origin: origin, Cookie })).code, 303);
  }
  assert.equal(await acA.works(tokA.access_token), 401);
  assert.equal(await acB.works(tokB.access_token), 401);

  // 新的 60s 窗口内发起 10 次同 IP（203.0.113.10）+ 190 次跨 IP 注册（共 200 次）
  skip += 61 * 1000;
  const sameIpFloodIds = [];
  for (let i = 0; i < 10; i++) {
    skip += 10;
    const r = await reg(redirectFlood, '203.0.113.10');
    assert.equal(r.code, 201);
    sameIpFloodIds.push(JSON.parse(r.body).client_id);
  }
  const crossIpFloodIds = [];
  for (let ip = 1; ip <= 19; ip++) {
    for (let j = 0; j < 10; j++) {
      skip += 10;
      const r = await reg(redirectFlood, `198.51.100.${ip}`);
      assert.equal(r.code, 201);
      crossIpFloodIds.push(JSON.parse(r.body).client_id);
    }
  }

  // 下一个 60s 窗口继续超限注册，验证单 IP 与全局待授权上限仍会正常淘汰最早的待授权攻击记录
  skip += 61 * 1000;
  for (let i = 0; i < 2; i++) {
    skip += 10;
    const r = await reg(redirectFlood, '203.0.113.10');
    assert.equal(r.code, 201);
    sameIpFloodIds.push(JSON.parse(r.body).client_id);
  }
  const afterSameIpIds = JSON.parse(fs.readFileSync(file, 'utf8')).clients.map((c) => c.id);
  assert.deepEqual(sameIpFloodIds.filter((id) => afterSameIpIds.includes(id)), sameIpFloodIds.slice(-10), '单 IP 待授权超限时应只淘汰同 IP 最早的未授权记录');

  for (let i = 0; i < 10; i++) {
    skip += 10;
    const r = await reg(redirectFlood, '198.51.100.20');
    assert.equal(r.code, 201);
    crossIpFloodIds.push(JSON.parse(r.body).client_id);
  }

  const stored = JSON.parse(fs.readFileSync(file, 'utf8')).clients;
  const storedIds = stored.map((c) => c.id);
  assert.ok(storedIds.includes(clientA.client_id), '同 IP 洪水不得驱逐已保留客户端 clientA');
  assert.ok(storedIds.includes(clientB.client_id), '跨 IP 全局洪水不得驱逐已保留客户端 clientB');
  assert.ok(storedIds.includes(legacyId), '无 exp 的旧格式记录也不得被驱逐');

  const pendingClients = stored.filter((c) => typeof c.exp === 'number');
  assert.equal(pendingClients.length, 200, '全局待授权记录数量应严格受 DCR_MAX(200) 约束');
  assert.ok(!storedIds.includes(sameIpFloodIds[0]) && !storedIds.includes(sameIpFloodIds[9]), '最早的同 IP 待授权攻击记录应被淘汰');
  assert.ok(!storedIds.includes(crossIpFloodIds[0]), '超限后最早的全局待授权攻击记录应被淘汰');

  assert.equal((await send('GET', '/_oauth/authorize?' + new URLSearchParams(ask({ client_id: clientA.client_id, redirect_uri: redirectA })))).code, 200);
  assert.equal((await send('GET', '/_oauth/authorize?' + new URLSearchParams(ask({ client_id: clientB.client_id, redirect_uri: redirectB })))).code, 200);
  assert.equal((await send('GET', '/_oauth/authorize?' + new URLSearchParams(ask({ client_id: legacyId, redirect_uri: redirectA })))).code, 200);
  assert.equal(await acA.works((await acA.connect()).access_token), 200, 'clientA 作废并遭遇洪水后仍可重连');
  assert.equal(await acB.works((await acB.connect()).access_token), 200, 'clientB 作废并遭遇洪水后仍可重连');
});


test('动态增删 password-hash 与不可读时，安全头与画像页 gate 字段即时生效，且热路径不调 fs.existsSync', async (t) => {
  const s = await start(t, { VIBE_LEARNING_FRAME_ANCESTORS: 'https://embed.example' });
  const pw = path.join(s.root, 'password-hash');
  const parseProfile = (body) => {
    const m = body.match(/<script type="application\/json" id="profile-data">([\s\S]*?)<\/script>/);
    assert.ok(m, 'profile-data json missing');
    return JSON.parse(m[1]);
  };

  // 1. 初始无 password-hash：放行额外 frame-ancestors，gate 为 false
  const r0 = await s.send('GET', '/_profile/');
  assert.equal(r0.code, 200);
  assert.match(r0.headers['content-security-policy'], /frame-ancestors 'self' https:\/\/embed\.example$/);
  assert.equal(r0.headers['x-frame-options'], undefined);
  assert.equal(parseProfile(r0.body).gate, false);

  // 2. 动态写入 password-hash：安全头立即收紧为同源，画像页 gate 为 true
  fs.writeFileSync(pw, HASH);
  const Cookie = await login(s);
  const r1 = await s.send('GET', '/_profile/', { Cookie });
  assert.equal(r1.code, 200);
  assert.match(r1.headers['content-security-policy'], /frame-ancestors 'self'$/);
  assert.equal(r1.headers['x-frame-options'], 'SAMEORIGIN');
  assert.equal(parseProfile(r1.body).gate, true);

  // 3. 动态删除 password-hash：安全头立即恢复，画像页 gate 为 false
  fs.rmSync(pw);
  const r2 = await s.send('GET', '/_profile/');
  assert.equal(r2.code, 200);
  assert.match(r2.headers['content-security-policy'], /frame-ancestors 'self' https:\/\/embed\.example$/);
  assert.equal(r2.headers['x-frame-options'], undefined);
  assert.equal(parseProfile(r2.body).gate, false);

  // 4. password-hash 在、却读不了（目录触发 EISDIR，非 ENOENT）：先关着门，不能当成没设密码
  fs.mkdirSync(pw);
  const r3 = await s.send('GET', '/_profile/');
  assert.ok([302, 401].includes(r3.code), String(r3.code));

  // 5. createAccess 启动异步探测后，hasPasswordGate 与 html() 均不触发 fs.existsSync
  const root2 = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-gate-nosync-'));
  t.after(() => fs.rmSync(root2, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root2, 'password-hash'), HASH);
  const access = createAccess({ root: root2, port: 4178, here: REPO, agentKind: () => 'claude', json: () => {} });
  await sleep(50);

  let existsCalls = 0;
  const origExistsSync = fs.existsSync;
  fs.existsSync = (...args) => { existsCalls++; return origExistsSync.apply(fs, args); };
  try {
    assert.equal(access.hasPasswordGate(), true);
    let sentHeaders = null;
    const fakeRes = {
      req: { method: 'GET', headers: {} },
      writeHead(_code, headers) { sentHeaders = headers; },
      end() {},
    };
    access.html(fakeRes, '<html><script>\n</script></html>');
    assert.equal(sentHeaders['X-Frame-Options'], 'SAMEORIGIN');
    assert.match(sentHeaders['Content-Security-Policy'], /frame-ancestors 'self'$/);
    assert.equal(existsCalls, 0, `Expected 0 fs.existsSync calls, got ${existsCalls}`);
  } finally {
    fs.existsSync = origExistsSync;
  }
});
