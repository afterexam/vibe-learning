import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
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
  if (publicHost) {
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
      {
        host: '127.0.0.1',
        port,
        method,
        path: reqPath,
        headers,
      },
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

test('/_logout rejects GET and cross-origin or missing-origin POST without clearing vl_session, and allows same-origin POST', async (t) => {
  const password = 'logout-test-password';
  const srv = await startServer(t, { passwordHash: makeScryptHash(password) });
  const cookieHeader = await srv.login(password);

  // Confirm session works before logout attempts
  const before = await fetch(`${srv.base}/api/home`, { headers: { Cookie: cookieHeader } });
  assert.equal(before.status, 200);

  // 1. Cross-site GET /_logout -> 405, no Set-Cookie
  const getCrossOrigin = await fetch(`${srv.base}/_logout`, {
    method: 'GET',
    redirect: 'manual',
    headers: { Origin: 'https://untrusted.example', Cookie: cookieHeader },
  });
  assert.equal(getCrossOrigin.status, 405);
  assert.equal(getCrossOrigin.headers.get('set-cookie'), null);
  assert.deepEqual(await getCrossOrigin.json(), { error: 'method' });

  // 2. Same-origin GET /_logout -> 405, no Set-Cookie
  const getSameOrigin = await fetch(`${srv.base}/_logout`, {
    method: 'GET',
    redirect: 'manual',
    headers: { Origin: srv.base, Cookie: cookieHeader },
  });
  assert.equal(getSameOrigin.status, 405);
  assert.equal(getSameOrigin.headers.get('set-cookie'), null);
  assert.deepEqual(await getSameOrigin.json(), { error: 'method' });

  // 3. Cross-site POST /_logout -> 403, no Set-Cookie
  const postCrossOrigin = await fetch(`${srv.base}/_logout`, {
    method: 'POST',
    redirect: 'manual',
    headers: { Origin: 'https://untrusted.example', Cookie: cookieHeader },
  });
  assert.equal(postCrossOrigin.status, 403);
  assert.equal(postCrossOrigin.headers.get('set-cookie'), null);
  assert.deepEqual(await postCrossOrigin.json(), { error: 'origin' });

  // 4. POST /_logout without Origin header -> 403, no Set-Cookie
  const postNoOrigin = await fetch(`${srv.base}/_logout`, {
    method: 'POST',
    redirect: 'manual',
    headers: { Cookie: cookieHeader },
  });
  assert.equal(postNoOrigin.status, 403);
  assert.equal(postNoOrigin.headers.get('set-cookie'), null);
  assert.deepEqual(await postNoOrigin.json(), { error: 'origin' });

  // Session is still valid after all rejected logout attempts
  const stillAuth = await fetch(`${srv.base}/api/home`, { headers: { Cookie: cookieHeader } });
  assert.equal(stillAuth.status, 200);

  // 5. Same-origin POST /_logout -> 303, clears vl_session cookie
  const postSameOrigin = await fetch(`${srv.base}/_logout`, {
    method: 'POST',
    redirect: 'manual',
    headers: { Origin: srv.base, Cookie: cookieHeader },
  });
  assert.equal(postSameOrigin.status, 303);
  assert.equal(postSameOrigin.headers.get('location'), '/_login');
  assert.equal(postSameOrigin.headers.get('cache-control'), 'no-store');
  const clearedCookie = postSameOrigin.headers.get('set-cookie') || '';
  assert.match(clearedCookie, /^vl_session=;/);
  assert.match(clearedCookie, /Max-Age=0/);
  assert.match(clearedCookie, /HttpOnly/);
  assert.match(clearedCookie, /SameSite=Lax/);
});

test('/_logout allows https://<VIBE_LEARNING_PUBLIC_HOST> origin and sets Secure when configured', async (t) => {
  const password = 'public-host-logout-password';
  const publicHost = 'learn.example.com';
  const srv = await startServer(t, {
    passwordHash: makeScryptHash(password),
    publicHost,
  });
  const cookieHeader = await srv.login(password);

  // Cross-site origin against public host is rejected
  const badRes = await rawRequest(srv.port, {
    method: 'POST',
    path: '/_logout',
    headers: {
      Host: publicHost,
      Origin: 'https://untrusted.example',
      Cookie: cookieHeader,
    },
  });
  assert.equal(badRes.status, 403);
  assert.equal(badRes.headers['set-cookie'], undefined);
  assert.deepEqual(JSON.parse(badRes.body), { error: 'origin' });

  // Matching https://<PUBLIC_HOST> origin succeeds and includes Secure
  const okRes = await rawRequest(srv.port, {
    method: 'POST',
    path: '/_logout',
    headers: {
      Host: publicHost,
      Origin: `https://${publicHost}`,
      Cookie: cookieHeader,
    },
  });
  assert.equal(okRes.status, 303);
  assert.equal(okRes.headers.location, '/_login');
  assert.equal(okRes.headers['cache-control'], 'no-store');
  const setCookie = Array.isArray(okRes.headers['set-cookie'])
    ? okRes.headers['set-cookie'].join('; ')
    : String(okRes.headers['set-cookie'] || '');
  assert.match(setCookie, /^vl_session=;/);
  assert.match(setCookie, /Max-Age=0/);
  assert.match(setCookie, /Secure/);
});
