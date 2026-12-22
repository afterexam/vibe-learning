import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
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

async function startServer(t, { passwordHash } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-login-scrypt-'));
  const port = await getFreePort();
  const base = `http://127.0.0.1:${port}`;
  const env = {
    ...process.env,
    VIBE_LEARNING_HOME: tmp,
    VIBE_LEARNING_PORT: String(port),
    VIBE_LEARNING_TRUSTED_PROXIES: '127.0.0.1',
  };
  if (passwordHash !== undefined) {
    env.VIBE_LEARNING_PASSWORD_HASH = passwordHash;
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

  async function postLogin(password, { ip, form = false, next } = {}) {
    const headers = {
      Origin: base,
      'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json',
    };
    if (ip) headers['X-Forwarded-For'] = ip;
    const body = form
      ? new URLSearchParams({ password, ...(next ? { next } : {}) }).toString()
      : JSON.stringify({ password, ...(next ? { next } : {}) });
    const res = await fetch(`${base}/_login`, {
      method: 'POST',
      redirect: 'manual',
      headers,
      body,
    });
    const text = await res.text();
    return {
      status: res.status,
      location: res.headers.get('location'),
      setCookie: res.headers.get('set-cookie') || '',
      text,
    };
  }

  return { tmp, base, postLogin };
}

test('POST /_login validates passwords, sets vl_session cookie, rejects invalid/empty/oversized passwords, and rate limits', async (t) => {
  const password = 'correct-horse-battery-staple';
  const hash = makeScryptHash(password, { N: 16384 });
  const srv = await startServer(t, { passwordHash: hash });

  // Valid password returns 303 with vl_session cookie
  const okRes = await srv.postLogin(password, { ip: '198.51.100.1', next: '/demo/' });
  assert.equal(okRes.status, 303);
  assert.equal(okRes.location, '/demo/');
  assert.match(okRes.setCookie, /^vl_session=/);
  assert.match(okRes.setCookie, /HttpOnly/);
  assert.match(okRes.setCookie, /SameSite=Lax/);

  // Session cookie authenticates protected endpoints
  const cookiePair = okRes.setCookie.split(';')[0];
  const unauthApi = await fetch(`${srv.base}/api/home`);
  assert.equal(unauthApi.status, 401);
  const authApi = await fetch(`${srv.base}/api/home`, { headers: { Cookie: cookiePair } });
  assert.equal(authApi.status, 200);

  // Wrong password returns 401
  const wrongRes = await srv.postLogin('wrong-password', { ip: '198.51.100.2' });
  assert.equal(wrongRes.status, 401);

  // Empty password returns 401
  const emptyRes = await srv.postLogin('', { ip: '198.51.100.3' });
  assert.equal(emptyRes.status, 401);

  // Oversized password (> 1024 chars) returns 401
  const oversizedRes = await srv.postLogin('a'.repeat(1025), { ip: '198.51.100.4' });
  assert.equal(oversizedRes.status, 401);

  // 5 failures from the same IP trigger 429
  const rateLimitIp = '198.51.100.5';
  for (let i = 0; i < 5; i++) {
    const r = await srv.postLogin('nope', { ip: rateLimitIp });
    assert.equal(r.status, 401);
  }
  const limited = await srv.postLogin(password, { ip: rateLimitIp });
  assert.equal(limited.status, 429);
});

test('POST /_login returns 401 for malformed scrypt hashes without crashing', async (t) => {
  const malformedHashes = [
    'not-a-valid-hash',
    // Non-power-of-two N (scrypt rejects N=1000)
    'scrypt$1000$8$1$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
    // Zero-length decoded hash ("====" decodes to 0 bytes)
    'scrypt$16384$8$1$AAAAAAAAAAAAAAAAAAAAAA==$====',
    // Zero r parameter (invalid)
    'scrypt$16384$0$1$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
  ];

  const srv = await startServer(t);
  const pwFile = path.join(srv.tmp, 'password-hash');

  for (let i = 0; i < malformedHashes.length; i++) {
    fs.writeFileSync(pwFile, malformedHashes[i], 'utf8');
    const res = await srv.postLogin('any-password', { ip: `198.51.100.${20 + i}` });
    assert.equal(res.status, 401, `Expected 401 for malformed hash: ${malformedHashes[i]}`);
  }
});

test('concurrent POST /_login at N=32768 does not block GET /__vl health probes on the event loop', async (t) => {
  const password = 'bench-password';
  const N = 32768;
  const hash = makeScryptHash(password, { N });
  const srv = await startServer(t, { passwordHash: hash });

  // Measure single scrypt verification duration on this machine
  const salt = crypto.randomBytes(16);
  const tSingle0 = performance.now();
  crypto.scryptSync(password, salt, 32, { N, r: 8, p: 1, maxmem: 256 * N * 8 + (1 << 20) });
  const singleScryptMs = performance.now() - tSingle0;

  let done = false;
  const probeLatencies = [];
  const prober = (async () => {
    while (!done) {
      const t0 = performance.now();
      const res = await fetch(`${srv.base}/__vl`);
      assert.equal(res.status, 200);
      await res.text();
      probeLatencies.push(performance.now() - t0);
      await new Promise((r) => setTimeout(r, 5));
    }
  })();

  // Fire 10 concurrent login requests from distinct IPs so all 10 run scrypt
  const logins = Array.from({ length: 10 }, (_, idx) =>
    srv.postLogin(idx === 0 ? password : 'wrong-password', { ip: `203.0.113.${idx + 1}` }),
  );
  const results = await Promise.all(logins);
  done = true;
  await prober;

  assert.equal(results[0].status, 303);
  for (let i = 1; i < results.length; i++) {
    assert.equal(results[i].status, 401);
  }

  assert.ok(probeLatencies.length >= 5, `Expected multiple /__vl probes during logins, got ${probeLatencies.length}`);
  const maxProbeMs = Math.max(...probeLatencies);
  // With scryptSync, maxProbeMs is >= singleScryptMs (and typically several x singleScryptMs).
  // With async crypto.scrypt, /__vl stays responsive well below a single scrypt duration.
  const thresholdMs = Math.max(30, singleScryptMs * 0.6);
  assert.ok(
    maxProbeMs < thresholdMs,
    `Expected max GET /__vl latency (${maxProbeMs.toFixed(1)}ms) to stay well below single scrypt duration (${singleScryptMs.toFixed(1)}ms, threshold ${thresholdMs.toFixed(1)}ms)`,
  );
});
