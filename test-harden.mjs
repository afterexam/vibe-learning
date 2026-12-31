#!/usr/bin/env node
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { checkAnswer, stripSvgProlog, repairJson, validAppToken } from './serve.mjs';

test('stripSvgProlog strips BOM, XML declaration, DOCTYPE, and comments', () => {
  const raw = '\uFEFF  <?xml version="1.0" encoding="UTF-8"?>\n<!-- first comment -->\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n<!-- second\nmultiline comment -->\n<svg viewBox="0 0 100 100"><rect width="10" height="10"/></svg>';
  const cleaned = stripSvgProlog(raw);
  assert.match(cleaned, /^<svg viewBox="0 0 100 100">/);
  assert.ok(cleaned.endsWith('</svg>'));
});

test('stripSvgProlog leaves non-SVG content non-matching', () => {
  const cleaned = stripSvgProlog('<!-- comment --><div>not svg</div>');
  assert.equal(cleaned, '<div>not svg</div>');
});

test('checkAnswer recovers unescaped quotes in SVG attributes and marks repaired', () => {
  const payload = '{"t":"view","kind":"draw","title":"图","svg":"<svg viewBox="0 0 300 100"><rect x="10" y="10" width="80" height="40" style="fill:var(--paper);stroke:var(--rule)"/><text x="50" y="35" text-anchor="middle">Hello</text></svg>"}';
  const r = checkAnswer(payload);
  assert.equal(r.error, undefined);
  assert.equal(r.repaired, true);
  assert.equal(r.objs.length, 1);
  assert.equal(r.objs[0].kind, 'draw');
  assert.match(r.objs[0].svg, /^<svg viewBox="0 0 300 100">/);
});

test('checkAnswer accepts XML prolog and comments before <svg>', () => {
  const payload = JSON.stringify({
    t: 'view',
    kind: 'draw',
    svg: '\uFEFF<?xml version="1.0" encoding="UTF-8"?><!-- note --><svg viewBox="0 0 200 100"><circle cx="50" cy="50" r="20"/></svg>',
  });
  const r = checkAnswer(payload);
  assert.equal(r.error, undefined);
  assert.equal(r.repaired, false);
  assert.equal(r.objs.length, 1);
});

test('checkAnswer recovers bare newlines and LaTeX escapes with repairJson', () => {
  const payload = '{"t":"text","md":"公式 $\\frac{1}{2}$ 和\n换行"}\n{"t":"view","kind":"draw","svg":"<?xml version="1.0"?>\n<svg viewBox="0 0 100 100"><rect x=\"5\" y=\"5\" width=\"20\" height=\"10\"/><text x="10" y="20">\\alpha</text></svg>"}';
  const r = checkAnswer(payload);
  assert.equal(r.error, undefined);
  assert.equal(r.repaired, true);
  assert.equal(r.objs.length, 2);
});

test('checkAnswer rejects unrecoverable JSON and non-SVG svg fields', () => {
  const badJson = checkAnswer('{not valid at all}');
  assert.ok(badJson.error);

  const badSvg = checkAnswer(JSON.stringify({ t: 'view', kind: 'draw', svg: '<!-- comment --><div>oops</div>' }));
  assert.ok(badSvg.error);
});

test('checkAnswer rejects non-fence residual text outside JSON blocks with json_format=false while allowing code fences', () => {
  const textBlock = JSON.stringify({ t: 'text', md: '浏览器把请求发给服务器。' });
  const viewBlock = JSON.stringify({
    t: 'view',
    kind: 'draw',
    title: '请求流向',
    alt: '两个框一条线',
    svg: "<svg viewBox='0 0 300 100'><rect x='10' y='20' width='80' height='40' style='fill:var(--paper);stroke:var(--rule)'/><text x='50' y='45' text-anchor='middle'>A</text><line x1='90' y1='40' x2='200' y2='40' style='stroke:var(--accent)'/><circle cx='230' cy='40' r='20' style='fill:var(--sheet);stroke:var(--ink-3)'/><text x='230' y='45' text-anchor='middle'>B</text></svg>",
  });

  for (const bad of [
    '好的，下面开始讲解：\n' + textBlock + '\n' + viewBlock,
    textBlock + '\n这里是夹在中间的散文\n' + viewBlock,
    textBlock + '\n' + viewBlock + '\n希望有帮助！',
  ]) {
    const r = checkAnswer(bad);
    assert.equal(r.ok, false);
    assert.equal(r.gates.json_format, false);
    assert.match(r.error, /残余文本/);
  }

  const fenced = '```json\n' + textBlock + '\n' + viewBlock + '\n```';
  const okRes = checkAnswer(fenced);
  assert.equal(okRes.ok, true, okRes.errors.join('; '));
  assert.equal(okRes.gates.json_format, true);
  assert.equal(okRes.objs.length, 2);
});

test('repairJson returns object for unescaped quotes', () => {
  const obj = repairJson('{"t":"view","svg":"<svg width="100"></svg>"}');
  assert.deepEqual(obj, { t: 'view', svg: '<svg width="100"></svg>' });
});

test('customSubmit persists serialized repaired JSON in qa.raw', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-unit-'));
  const slug = 'unit-topic';
  const topicDir = path.join(tmpHome, slug);
  fs.mkdirSync(topicDir, { recursive: true });
  fs.writeFileSync(path.join(topicDir, 'topic.json'), JSON.stringify({
    slug,
    title: 'Unit Topic',
    scope: 'scope',
    learner: 'learner',
    brief: 'brief',
  }));
  const port = await getFreePort();
  const child = spawn(process.execPath, [path.resolve('./serve.mjs'), 'run'], {
    env: { ...process.env, VIBE_LEARNING_HOME: tmpHome, VIBE_LEARNING_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    const base = `http://127.0.0.1:${port}`;
    let ready = false;
    for (let i = 0; i < 40; i++) {
      try {
        const res = await fetch(`${base}/__vl`);
        if (res.ok) { ready = true; break; }
      } catch { /* wait */ }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(ready, true, 'serve.mjs did not start in time');

    const qaId = 'qa-repaired-1';
    const unescapedText = '{"t":"view","kind":"draw","svg":"<?xml version="1.0"?><svg viewBox="0 0 120 60"><rect x="5" y="5" width="110" height="50"/></svg>"}';
    const res = await fetch(`${base}/${slug}/api/submit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify({
        qa: { id: qaId, q: '测试修复保存', at: '2026-12-22T00:00:00Z' },
        text: unescapedText,
      }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.objects, 1);

    const saved = JSON.parse(fs.readFileSync(path.join(topicDir, 'data', 'qa', `${qaId}.json`), 'utf8'));
    assert.equal(typeof saved.raw, 'string');
    // Saved raw must now be valid JSON per line (serialized from repaired r.objs)
    const parsed = JSON.parse(saved.raw);
    assert.equal(parsed.t, 'view');
    assert.equal(parsed.kind, 'draw');
    assert.match(parsed.svg, /<svg viewBox="0 0 120 60">/);
  } finally {
    child.kill('SIGTERM');
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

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
  const derived = crypto.scryptSync(password, salt, 32, { N, r, p, maxmem: 256 * N * r + (1 << 20) });
  return `scrypt$${N}$${r}$${p}$${salt.toString('base64')}$${derived.toString('base64')}`;
}

async function startServe(t, { extraEnv = {}, slug = 'demo-topic' } = {}) {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-csp-'));
  const topicDir = path.join(tmpHome, slug);
  fs.mkdirSync(topicDir, { recursive: true });
  fs.writeFileSync(path.join(topicDir, 'topic.json'), JSON.stringify({
    slug,
    title: 'Demo Topic',
    scope: 'scope',
    learner: 'learner',
    brief: 'brief',
    course: { id: 'demo-course', name: 'Demo Course', no: 1, total: 1 },
  }));
  const port = await getFreePort();
  const base = `http://127.0.0.1:${port}`;
  const env = { ...process.env, VIBE_LEARNING_HOME: tmpHome, VIBE_LEARNING_PORT: String(port) };
  delete env.VIBE_LEARNING_PUBLIC_HOST;
  delete env.VIBE_LEARNING_PASSWORD_HASH;
  delete env.VIBE_LEARNING_AGENT;
  delete env.VIBE_LEARNING_FRAME_ANCESTORS;
  Object.assign(env, extraEnv);

  const child = spawn(process.execPath, [path.resolve('./serve.mjs'), 'run'], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    child.kill('SIGTERM');
    await new Promise((resolve) => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 2000);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
    });
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  let ready = false;
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`${base}/__vl`);
      if (res.ok) { ready = true; break; }
    } catch { /* wait */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(ready, true, 'serve.mjs did not start in time');
  return { base, port, tmpHome };
}

test('HTML routes return baseline CSP with per-request nonce and SAMEORIGIN frame protection by default', async (t) => {
  const { base } = await startServe(t);
  const nonces = new Set();

  for (const ep of ['/', '/_course/demo-course/', '/demo-topic/']) {
    const res = await fetch(base + ep, { redirect: 'manual' });
    assert.equal(res.status, 200, `expected 200 on ${ep}`);
    const csp = res.headers.get('content-security-policy');
    const xfo = res.headers.get('x-frame-options');
    const xcto = res.headers.get('x-content-type-options');

    assert.ok(csp, `missing Content-Security-Policy on ${ep}`);
    assert.equal(xfo, 'SAMEORIGIN', `expected X-Frame-Options: SAMEORIGIN on ${ep}`);
    assert.equal(xcto, 'nosniff', `expected X-Content-Type-Options: nosniff on ${ep}`);
    assert.match(csp, /default-src 'self'/);
    assert.match(csp, /style-src 'self' 'unsafe-inline'/);
    assert.match(csp, /font-src 'self' data:/);
    assert.match(csp, /img-src 'self' data: blob:/);
    assert.match(csp, /media-src 'self' blob:/);
    assert.match(csp, /connect-src 'self' https: http:/);
    assert.match(csp, /object-src 'none'/);
    assert.match(csp, /base-uri 'self'/);
    assert.match(csp, /form-action 'self'/);
    assert.match(csp, /frame-ancestors 'self'(?:;|$)/);

    const m = /script-src 'self' 'nonce-([A-Za-z0-9+/=]+)'/.exec(csp);
    assert.ok(m, `expected nonce in script-src on ${ep}: ${csp}`);
    const nonce = m[1];
    nonces.add(nonce);

    const html = await res.text();
    assert.equal(/^<script>$/m.test(html), false, `found bare inline <script> without nonce on ${ep}`);
    const nonceTags = html.match(new RegExp(`<script nonce="${nonce.replace(/[+/=]/g, '\\$&')}">`, 'g')) || [];
    assert.ok(nonceTags.length >= 2, `expected inline scripts with matching nonce on ${ep}`);
  }

  assert.equal(nonces.size, 3, 'expected a fresh random nonce per HTML response');
});

test('loginPage returns strict CSP and DENY frame protection, and public/password-gated HTML stays strictly SAMEORIGIN', async (t) => {
  const password = 'test-csp-password';
  const { base } = await startServe(t, {
    extraEnv: {
      VIBE_LEARNING_PASSWORD_HASH: makeScryptHash(password),
      VIBE_LEARNING_PUBLIC_HOST: 'example.com',
      VIBE_LEARNING_AGENT: 'app',
      VIBE_LEARNING_FRAME_ANCESTORS: 'vscode-webview: http://127.0.0.1:9999',
    },
  });

  const loginRes = await fetch(`${base}/_login`, { redirect: 'manual' });
  assert.equal(loginRes.status, 200);
  assert.equal(loginRes.headers.get('x-frame-options'), 'DENY');
  assert.equal(
    loginRes.headers.get('content-security-policy'),
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  );

  const authRes = await fetch(`${base}/_login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { Origin: base, 'Content-Type': 'application/json' },
    body: JSON.stringify({ password }),
  });
  assert.equal(authRes.status, 303);
  const cookie = (authRes.headers.get('set-cookie') || '').split(';')[0];
  assert.match(cookie, /^vl_session=/);

  for (const ep of ['/', '/demo-topic/']) {
    const res = await fetch(base + ep, { headers: { Cookie: cookie }, redirect: 'manual' });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-frame-options'), 'SAMEORIGIN');
    const csp = res.headers.get('content-security-policy') || '';
    assert.match(csp, /frame-ancestors 'self'(?:;|$)/);
    assert.equal(csp.includes('vscode-webview:'), false);
  }
});

test('local non-public Antigravity app mode relaxes frame-ancestors to controlled local allowlist without wildcard', async (t) => {
  const { base } = await startServe(t, {
    extraEnv: { VIBE_LEARNING_AGENT: 'app' },
  });

  for (const ep of ['/', '/demo-topic/']) {
    const res = await fetch(base + ep, { redirect: 'manual' });
    assert.equal(res.status, 200);
    const csp = res.headers.get('content-security-policy') || '';
    const xfo = res.headers.get('x-frame-options');
    assert.equal(xfo, null, `expected X-Frame-Options omitted in local app mode on ${ep}`);
    assert.match(csp, /frame-ancestors 'self' http:\/\/127\.0\.0\.1:\* http:\/\/localhost:\* vscode-webview: antigravity:(?:;|$)/);
    assert.equal(/frame-ancestors[^;]*\s\*(?:\s|;|$)/.test(csp), false, 'frame-ancestors must not allow wildcard *');
  }
});

test('local non-public VIBE_LEARNING_FRAME_ANCESTORS accepts valid origins/schemes and rejects unsafe tokens', async (t) => {
  const { base } = await startServe(t, {
    extraEnv: {
      VIBE_LEARNING_FRAME_ANCESTORS: '* https: vscode-webview: http://127.0.0.1:9000 https://evil.com;script-src',
    },
  });

  const res = await fetch(`${base}/`, { redirect: 'manual' });
  assert.equal(res.status, 200);
  const csp = res.headers.get('content-security-policy') || '';
  assert.equal(res.headers.get('x-frame-options'), null);
  assert.match(csp, /frame-ancestors 'self' vscode-webview: http:\/\/127\.0\.0\.1:9000(?:;|$)/);
});

test('validAppToken compares tokens in constant time and handles edge cases safely', () => {
  const token = '0123456789abcdef0123456789abcdef0123456789abcdef';
  const sameLenWrong = '0123456789abcdef0123456789abcdef0123456789abcde0';
  const shorterWrong = '0123456789abcdef';
  const longerWrong = token + 'extra';
  const multiByteWrong = '口令🔑' + token.slice(4);

  assert.equal(validAppToken(token, token), true);
  assert.equal(validAppToken(sameLenWrong, token), false);
  assert.equal(validAppToken(shorterWrong, token), false);
  assert.equal(validAppToken(longerWrong, token), false);
  assert.equal(validAppToken(multiByteWrong, token), false);
  assert.equal(validAppToken('口令🔑', '口令🔑'), true);
  assert.equal(validAppToken('', token), false);
  assert.equal(validAppToken(undefined, token), false);
  assert.equal(validAppToken(null, token), false);
  assert.equal(validAppToken(12345, token), false);
  assert.equal(validAppToken([token], token), false);
  assert.equal(validAppToken(token, ''), false);
  assert.equal(validAppToken('', ''), false);
  // Default uninitialized APP_TOKEN when module is imported without listen()
  assert.equal(validAppToken(token), false);
  assert.equal(validAppToken(''), false);
  assert.equal(validAppToken(undefined), false);
});

test('APP_TOKEN verification protects /__app/next and password gate for valid, invalid, empty, and missing headers', async (t) => {
  const password = 'test-app-token-password';
  const { base, tmpHome } = await startServe(t, {
    extraEnv: {
      VIBE_LEARNING_PASSWORD_HASH: makeScryptHash(password),
    },
  });

  const token = fs.readFileSync(path.join(tmpHome, '.app-token'), 'utf8').trim();
  assert.match(token, /^[0-9a-f]{48}$/);
  const sameLenWrong = (token[0] === '0' ? '1' : '0') + token.slice(1);
  const diffLenWrong = token.slice(0, 12);

  // /__app/next: valid token succeeds
  const okAppRes = await fetch(`${base}/__app/next`, {
    headers: { 'x-vl-token': token },
  });
  assert.equal(okAppRes.status, 200);
  const okAppBody = await okAppRes.json();
  assert.deepEqual(okAppBody, { request: null, answering: 0 });

  // /__app/next: same-length wrong, different-length wrong, empty, and missing header return 403
  for (const headers of [
    { 'x-vl-token': sameLenWrong },
    { 'x-vl-token': diffLenWrong },
    { 'x-vl-token': '' },
    {},
  ]) {
    const res = await fetch(`${base}/__app/next`, { headers });
    assert.equal(res.status, 403);
    assert.deepEqual(await res.json(), { error: 'token' });
  }

  // Password gate: valid x-vl-token bypasses login for both API and HTML
  const okGateApi = await fetch(`${base}/demo-topic/api/rev`, {
    headers: { 'x-vl-token': token },
    redirect: 'manual',
  });
  assert.equal(okGateApi.status, 200);

  const okGateHtml = await fetch(`${base}/`, {
    headers: { 'x-vl-token': token, Accept: 'text/html' },
    redirect: 'manual',
  });
  assert.equal(okGateHtml.status, 200);

  // Password gate: wrong, empty, and missing x-vl-token are rejected with 401 (API) / 302 (HTML)
  for (const headers of [
    { 'x-vl-token': sameLenWrong },
    { 'x-vl-token': diffLenWrong },
    { 'x-vl-token': '' },
    {},
  ]) {
    const apiRes = await fetch(`${base}/demo-topic/api/rev`, { headers, redirect: 'manual' });
    assert.equal(apiRes.status, 401);
    assert.deepEqual(await apiRes.json(), { error: 'login' });

    const htmlRes = await fetch(`${base}/`, {
      headers: { ...headers, Accept: 'text/html' },
      redirect: 'manual',
    });
    assert.equal(htmlRes.status, 302);
    assert.equal(htmlRes.headers.get('location'), '/_login');
  }
});
