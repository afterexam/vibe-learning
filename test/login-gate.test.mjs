// 密码门：密码文件在、内容不对时要关着；一起涌来的错误密码也算次数。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAccess } from '../access.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const hashOf = (pw) => { const salt = crypto.randomBytes(16); return ['scrypt', 1024, 8, 1, salt.toString('base64'), crypto.scryptSync(pw, salt, 32, { N: 1024, r: 8, p: 1 }).toString('base64')].join('$'); };
const freePort = () => new Promise((ok) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => ok(port)); }); });

async function start(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-gate-'));
  const port = await freePort();
  const access = createAccess({ root, port, here: REPO, agentKind: () => 'claude', json: (res, code, v) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(v)); } });
  const ok = (req, res) => { res.writeHead(200); res.end('{}'); };
  const server = access.createServer({ around: (_req, _res, run) => run(), mcp: ok, app: ok, page: ok });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  t.after(() => { server.close(); server.closeAllConnections(); fs.rmSync(root, { recursive: true, force: true }); });
  const origin = `http://127.0.0.1:${port}`;
  return {
    pw: path.join(root, 'password-hash'),
    see: async () => (await fetch(origin + '/api/home')).status,
    login: async (password, headers = {}) => (await fetch(origin + '/_login', { method: 'POST', redirect: 'manual', headers: { Origin: origin, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ password }) })).status,
  };
}
const tally = (xs, code) => xs.filter((x) => x === code).length;

test('没有密码文件才不用登录；文件空着、读不了、写坏了都要关着', async (t) => {
  const s = await start(t);
  assert.equal(await s.see(), 200);
  fs.writeFileSync(s.pw, '');
  assert.equal(await s.see(), 401);
  fs.writeFileSync(s.pw, 'x');
  assert.equal(await s.see(), 401);
  fs.rmSync(s.pw);
  assert.equal(await s.see(), 200);
  fs.mkdirSync(s.pw);
  assert.equal(await s.see(), 401);
  assert.equal(await s.login('locked'), 401);
});

test('同时来一批错误密码，和一个一个来一样只给五次', async (t) => {
  const s = await start(t);
  fs.writeFileSync(s.pw, hashOf('right'));
  const codes = await Promise.all(Array.from({ length: 30 }, (_, i) => s.login('w' + i)));
  assert.equal(tally(codes, 401), 5);
  assert.equal(tally(codes, 429), 25);
});

test('自报的来源每次都换，也有总数管着；输对了就清零', async (t) => {
  const s = await start(t);
  fs.writeFileSync(s.pw, hashOf('right'));
  const codes = [];
  for (let i = 0; i < 40; i++) codes.push(await s.login('w' + i, { 'X-Forwarded-For': `10.0.0.${i}, 192.0.2.1` }));
  assert.equal(tally(codes, 401), 30);
  const other = { 'X-Forwarded-For': '10.0.1.1, 192.0.2.2' };
  for (let i = 0; i < 4; i++) assert.equal(await s.login('w', other), 401);
  assert.equal(await s.login('right', other), 303, '别的来源不受影响');
  assert.equal(await s.login('w', other), 401);
});

test('文档里改密码的命令：输完才换掉旧的，中途不会变成没有密码', () => {
  const cmd = fs.readFileSync(path.join(REPO, 'docs', 'install.md'), 'utf8').split('\n').find((l) => l.includes('scryptSync'));
  assert.doesNotMatch(cmd, />\s*~\/\.vibe-learning\/password-hash(\s|$)/);
  assert.match(cmd, /mv \S+ ~\/\.vibe-learning\/password-hash$/);
});
