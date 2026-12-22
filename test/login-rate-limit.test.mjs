import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  normalizeIp,
  parseTrustedProxies,
  createClientIpResolver,
  createLoginRateLimiter,
} from '../serve.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVE = path.join(REPO, 'serve.mjs');

function makeTestPasswordHash(password) {
  const N = 16384;
  const r = 8;
  const p = 1;
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 32, { N, r, p });
  return `scrypt$${N}$${r}$${p}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

const TEST_PW_HASH = makeTestPasswordHash('correct-test-password');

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

async function startServer(t, extraEnv = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-login-rl-'));
  const port = await getFreePort();
  const base = `http://127.0.0.1:${port}`;
  const env = {
    ...process.env,
    VIBE_LEARNING_HOME: tmp,
    VIBE_LEARNING_PORT: String(port),
    VIBE_LEARNING_DREAM: 'off',
    VIBE_LEARNING_PASSWORD_HASH: TEST_PW_HASH,
    VIBE_LEARNING_TRUSTED_PROXIES: '',
    VIBE_LEARNING_TRUST_CLOUDFLARE: '',
    ...extraEnv,
  };

  const child = spawn(process.execPath, [SERVE, 'run'], {
    cwd: REPO,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });

  t.after(async () => {
    child.kill('SIGTERM');
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        resolve();
      }, 3000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/__vl`);
      if (res.ok) return { base, port };
    } catch {
      // wait for server startup
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`serve.mjs did not start in time: ${stderr}`);
}

async function postLogin(base, password, headers = {}) {
  const res = await fetch(`${base}/_login`, {
    method: 'POST',
    headers: {
      Origin: base,
      'Content-Type': 'application/json',
      ...headers,
    },
    body: JSON.stringify({ password }),
    redirect: 'manual',
  });
  return res.status;
}

test('POST /_login baseline returns 401 x5 then 429 on 6th attempt', async (t) => {
  const { base } = await startServer(t);
  const statuses = [];
  for (let i = 0; i < 6; i++) {
    statuses.push(await postLogin(base, 'wrong-password'));
  }
  assert.deepEqual(statuses, [401, 401, 401, 401, 401, 429]);
});

test('POST /_login ignores rotating CF-Connecting-IP and X-Forwarded-For from untrusted peer', async (t) => {
  const { base } = await startServer(t);
  const statuses = [];
  for (let i = 1; i <= 7; i++) {
    statuses.push(
      await postLogin(base, 'wrong-password', {
        'CF-Connecting-IP': `198.51.100.${i}`,
        'X-Forwarded-For': `203.0.113.${i}`,
      })
    );
  }
  assert.deepEqual(statuses, [401, 401, 401, 401, 401, 429, 429]);
});

test('POST /_login in trusted proxy mode reads rightmost untrusted X-Forwarded-For hop and ignores CF-Connecting-IP by default', async (t) => {
  const { base } = await startServer(t, {
    VIBE_LEARNING_TRUSTED_PROXIES: '127.0.0.1,10.0.0.0/8',
  });

  // Leftmost spoofed values rotate, rightmost untrusted hop stays 203.0.113.10 behind trusted 10.1.2.3
  const statusesA = [];
  for (let i = 1; i <= 6; i++) {
    statusesA.push(
      await postLogin(base, 'wrong-password', {
        'CF-Connecting-IP': `198.51.100.${i}`,
        'X-Forwarded-For': `192.0.2.${i}, 203.0.113.10, 10.1.2.3`,
      })
    );
  }
  assert.deepEqual(statusesA, [401, 401, 401, 401, 401, 429]);

  // A different client IP behind the trusted proxy is not locked out yet
  assert.equal(
    await postLogin(base, 'wrong-password', {
      'X-Forwarded-For': '203.0.113.11, 10.1.2.3',
    }),
    401
  );

  // Rotating CF-Connecting-IP without X-Forwarded-For (Cloudflare mode OFF) falls back to peer 127.0.0.1
  const statusesCfIgnored = [];
  for (let i = 1; i <= 6; i++) {
    statusesCfIgnored.push(
      await postLogin(base, 'wrong-password', {
        'CF-Connecting-IP': `198.51.100.${50 + i}`,
      })
    );
  }
  assert.deepEqual(statusesCfIgnored, [401, 401, 401, 401, 401, 429]);
});

test('POST /_login in trusted proxy + Cloudflare mode honors valid CF-Connecting-IP', async (t) => {
  const { base } = await startServer(t, {
    VIBE_LEARNING_TRUSTED_PROXIES: '127.0.0.1',
    VIBE_LEARNING_TRUST_CLOUDFLARE: '1',
  });

  const statuses = [];
  for (let i = 0; i < 6; i++) {
    statuses.push(
      await postLogin(base, 'wrong-password', {
        'CF-Connecting-IP': '198.51.100.77',
      })
    );
  }
  assert.deepEqual(statuses, [401, 401, 401, 401, 401, 429]);

  // Different CF-Connecting-IP is tracked separately
  assert.equal(
    await postLogin(base, 'wrong-password', {
      'CF-Connecting-IP': '198.51.100.78',
    }),
    401
  );
});

test('normalizeIp and createClientIpResolver handle IPv4-mapped IPv6, CIDR, multi-hop XFF, and malformed headers', () => {
  assert.equal(normalizeIp('::ffff:127.0.0.1'), '127.0.0.1');
  assert.equal(normalizeIp('::FFFF:10.2.3.4'), '10.2.3.4');
  assert.equal(normalizeIp('0:0:0:0:0:ffff:127.0.0.1'), '127.0.0.1');
  assert.equal(normalizeIp('::ffff:7f00:1'), '127.0.0.1');
  assert.equal(normalizeIp('fe80::1%lo0'), 'fe80::1');
  assert.equal(normalizeIp('not-an-ip'), '');

  const proxies = parseTrustedProxies('127.0.0.1, 10.0.0.0/8, fc00::/7, invalid/999, garbage');
  assert.equal(proxies.matches('::ffff:127.0.0.1'), true);
  assert.equal(proxies.matches('10.20.30.40'), true);
  assert.equal(proxies.matches('fd12::1'), true);
  assert.equal(proxies.matches('203.0.113.5'), false);

  const resolve = createClientIpResolver({
    trustedProxies: '127.0.0.1, 10.0.0.0/8',
    trustCloudflare: false,
  });

  // IPv4-mapped IPv6 peer matches IPv4 trusted proxy and reads rightmost untrusted hop
  assert.equal(
    resolve({
      socket: { remoteAddress: '::ffff:127.0.0.1' },
      headers: { 'x-forwarded-for': 'spoofed-garbage, 203.0.113.9, 10.0.0.5' },
    }),
    '203.0.113.9'
  );

  // Malformed rightmost hop safely falls back to normalized peer
  assert.equal(
    resolve({
      socket: { remoteAddress: '::ffff:127.0.0.1' },
      headers: { 'x-forwarded-for': '203.0.113.9, not-an-ip' },
    }),
    '127.0.0.1'
  );

  // All trusted hops safely fall back to normalized peer
  assert.equal(
    resolve({
      socket: { remoteAddress: '::ffff:127.0.0.1' },
      headers: { 'x-forwarded-for': '10.0.0.1, 10.0.0.2' },
    }),
    '127.0.0.1'
  );

  // Untrusted peer still ignores CF-Connecting-IP even when trustCloudflare is true
  const resolveCf = createClientIpResolver({
    trustedProxies: '10.0.0.0/8',
    trustCloudflare: true,
  });
  assert.equal(
    resolveCf({
      socket: { remoteAddress: '192.0.2.99' },
      headers: { 'cf-connecting-ip': '198.51.100.1' },
    }),
    '192.0.2.99'
  );
});

test('createLoginRateLimiter bounds map size without clearing active lockouts and enforces global cap', () => {
  let now = 1_000_000;
  const limiter = createLoginRateLimiter({
    windowMs: 60_000,
    maxFailsPerIp: 5,
    maxKeys: 5000,
    globalMaxFails: 6000, // keep global cap above 5005 here so we specifically verify per-IP lockout survival
    nowFn: () => now,
  });

  // Lock out victim/attacker IP first
  const lockedIp = '203.0.113.1';
  for (let i = 0; i < 5; i++) limiter.recordFail(lockedIp);
  assert.equal(limiter.tooManyFails(lockedIp), true);

  // Insert > 5000 distinct other IPs (1 fail each)
  for (let i = 0; i < 5050; i++) {
    limiter.recordFail(`198.51.${Math.floor(i / 256)}.${i % 256}`);
  }

  // Map stays bounded at 5000 and active lockout is NOT cleared
  assert.ok(limiter.fails.size <= 5000, `expected size <= 5000, got ${limiter.fails.size}`);
  assert.equal(limiter.fails.has(lockedIp), true);
  assert.equal(limiter.tooManyFails(lockedIp), true);

  // Advance clock past window -> expired keys are pruned first
  now += 61_000;
  limiter.recordFail('203.0.113.2');
  assert.equal(limiter.tooManyFails(lockedIp), false);
  assert.equal(limiter.fails.has(lockedIp), false);

  // Global failure cap blocks rotating IPs
  let now2 = 2_000_000;
  const globalLimiter = createLoginRateLimiter({
    windowMs: 60_000,
    maxFailsPerIp: 5,
    maxKeys: 5000,
    globalMaxFails: 100,
    nowFn: () => now2,
  });
  for (let i = 0; i < 100; i++) {
    assert.equal(globalLimiter.tooManyFails(`198.51.100.${i}`), false);
    globalLimiter.recordFail(`198.51.100.${i}`);
  }
  // 101st distinct IP is blocked by global cap
  assert.equal(globalLimiter.tooManyFails('203.0.113.200'), true);

  // After 60s window expires, global cap resets
  now2 += 60_001;
  assert.equal(globalLimiter.tooManyFails('203.0.113.200'), false);
});
