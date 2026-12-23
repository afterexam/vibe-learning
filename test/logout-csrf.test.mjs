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

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVE = path.join(REPO, 'serve.mjs');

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

function makeScryptHash(password, { N = 16384, r = 8, p = 1 } = {}) {
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(password, salt, 32, {
    N,
    r,
    p,
    maxmem: 256 * N * r + (1 << 20),
  });
  return `scrypt$${N}$${r}$${p}$${salt.toString('base64')}$${derived.toString('base64')}`;
}

async function startServer(t, { passwordHash, publicHost } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-logout-csrf-'));
  const port = await getFreePort();
  const base = `http://127.0.0.1:${port}`;
  const env = {
    ...process.env,
    VIBE_LEARNING_HOME: tmp,
    VIBE_LEARNING_PORT: String(port),
    VIBE_LEARNING_PASSWORD_HASH: passwordHash,
  };
  if (publicHost !== undefined) {
    env.VIBE_LEARNING_PUBLIC_HOST = publicHost;
  }

  const child = spawn(process.execPath, [SERVE, 'run'], {
    cwd: REPO,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  t.after(async () => {
    child.kill('SIGTERM');
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        resolve();
      }, 2000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  let ready = false;
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`${base}/__vl`);
      if (res.ok) {
        ready = true;
        break;
      }
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(ready, true, 'serve.mjs did not become ready in time');

  async function login(password) {
    const res = await fetch(`${base}/_login`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        Origin: base,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ password }),
    });
    assert.equal(res.status, 303);
    const setCookie = res.headers.get('set-cookie') || '';
    assert.match(setCookie, /^vl_session=/);
    return setCookie.split(';')[0];
  }

  return { port, base, login };
}

function rawRequest(port, { method, path: reqPath, headers = {} }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method, path: reqPath, headers },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

test('/_logout rejects GET, cross-origin POST, and missing-Origin POST without clearing vl_session, and allows same-origin POST', async (t) => {
  const password = 'logout-csrf-test-password';
  const hash = makeScryptHash(password);
  const srv = await startServer(t, { passwordHash: hash });
  const cookieHeader = await srv.login(password);

  // GET /_logout with cross-origin header -> 405, no Set-Cookie
  const getCross = await fetch(`${srv.base}/_logout`, {
    method: 'GET',
    redirect: 'manual',
    headers: { Origin: 'https://untrusted.example', Cookie: cookieHeader },
  });
  assert.equal(getCross.status, 405);
  assert.deepEqual(await getCross.json(), { error: 'method' });
  assert.equal(getCross.headers.get('set-cookie'), null);

  // GET /_logout even with same-origin header -> 405, no Set-Cookie
  const getSame = await fetch(`${srv.base}/_logout`, {
    method: 'GET',
    redirect: 'manual',
    headers: { Origin: srv.base, Cookie: cookieHeader },
  });
  assert.equal(getSame.status, 405);
  assert.deepEqual(await getSame.json(), { error: 'method' });
  assert.equal(getSame.headers.get('set-cookie'), null);

  // POST /_logout with cross-origin Origin -> 403, no Set-Cookie
  const postCross = await fetch(`${srv.base}/_logout`, {
    method: 'POST',
    redirect: 'manual',
    headers: { Origin: 'https://untrusted.example', Cookie: cookieHeader },
  });
  assert.equal(postCross.status, 403);
  assert.deepEqual(await postCross.json(), { error: 'origin' });
  assert.equal(postCross.headers.get('set-cookie'), null);

  // POST /_logout without Origin header -> 403, no Set-Cookie
  const postNoOrigin = await fetch(`${srv.base}/_logout`, {
    method: 'POST',
    redirect: 'manual',
    headers: { Cookie: cookieHeader },
  });
  assert.equal(postNoOrigin.status, 403);
  assert.deepEqual(await postNoOrigin.json(), { error: 'origin' });
  assert.equal(postNoOrigin.headers.get('set-cookie'), null);

  // Session cookie still authenticates protected endpoints
  const stillAuthed = await fetch(`${srv.base}/api/home`, { headers: { Cookie: cookieHeader } });
  assert.equal(stillAuthed.status, 200);

  // Same-origin POST /_logout -> 303 redirect to /_login and clears vl_session cookie
  const postSame = await fetch(`${srv.base}/_logout`, {
    method: 'POST',
    redirect: 'manual',
    headers: { Origin: srv.base, Cookie: cookieHeader },
  });
  assert.equal(postSame.status, 303);
  assert.equal(postSame.headers.get('location'), '/_login');
  assert.equal(postSame.headers.get('cache-control'), 'no-store');
  const clearedCookie = postSame.headers.get('set-cookie') || '';
  assert.match(clearedCookie, /^vl_session=;\s*Path=\/;\s*Max-Age=0;\s*HttpOnly;\s*SameSite=Lax$/);
});

test('/_logout accepts https://<VIBE_LEARNING_PUBLIC_HOST> Origin and rejects untrusted/http origins', async (t) => {
  const password = 'public-host-logout-password';
  const hash = makeScryptHash(password);
  const publicHost = 'learn.example.com';
  const srv = await startServer(t, { passwordHash: hash, publicHost });
  const cookieHeader = await srv.login(password);

  // Wrong scheme (http:// instead of https://) -> 403
  const httpOriginRes = await rawRequest(srv.port, {
    method: 'POST',
    path: '/_logout',
    headers: {
      Host: publicHost,
      Origin: `http://${publicHost}`,
      Cookie: cookieHeader,
    },
  });
  assert.equal(httpOriginRes.status, 403);
  assert.deepEqual(JSON.parse(httpOriginRes.body), { error: 'origin' });
  assert.equal(httpOriginRes.headers['set-cookie'], undefined);

  // Untrusted origin -> 403
  const untrustedRes = await rawRequest(srv.port, {
    method: 'POST',
    path: '/_logout',
    headers: {
      Host: publicHost,
      Origin: 'https://untrusted.example',
      Cookie: cookieHeader,
    },
  });
  assert.equal(untrustedRes.status, 403);
  assert.deepEqual(JSON.parse(untrustedRes.body), { error: 'origin' });
  assert.equal(untrustedRes.headers['set-cookie'], undefined);

  // Valid https://<PUBLIC_HOST> origin -> 303 and Secure cookie clear
  const validRes = await rawRequest(srv.port, {
    method: 'POST',
    path: '/_logout',
    headers: {
      Host: publicHost,
      Origin: `https://${publicHost}`,
      Cookie: cookieHeader,
    },
  });
  assert.equal(validRes.status, 303);
  assert.equal(validRes.headers.location, '/_login');
  assert.equal(validRes.headers['cache-control'], 'no-store');
  const setCookies = Array.isArray(validRes.headers['set-cookie'])
    ? validRes.headers['set-cookie'].join('; ')
    : String(validRes.headers['set-cookie'] || '');
  assert.match(setCookies, /vl_session=;\s*Path=\/;\s*Max-Age=0;\s*HttpOnly;\s*SameSite=Lax;\s*Secure/);
});
