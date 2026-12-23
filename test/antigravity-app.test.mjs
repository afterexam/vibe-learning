import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import vm from 'node:vm';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MCP_SERVER = path.join(REPO, 'mcp-server.mjs');

async function readAppHtml(port = 4178) {
  const child = spawn(process.execPath, [MCP_SERVER], {
    cwd: REPO,
    env: { ...process.env, VIBE_LEARNING_PORT: String(port) },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  try {
    const responsePromise = new Promise((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error('Timed out reading app.html from mcp-server.mjs')), 5000);
      child.stdout.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        const nl = buf.indexOf('\n');
        if (nl >= 0) {
          clearTimeout(timer);
          resolve(JSON.parse(buf.slice(0, nl)));
        }
      });
      child.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'resources/read',
        params: { uri: 'ui://vibe-learning/app.html' },
      }) + '\n',
    );
    const resp = await responsePromise;
    assert.equal(resp.error, undefined);
    const html = resp.result?.contents?.[0]?.text;
    assert.equal(typeof html, 'string');
    return html;
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => {
      const t = setTimeout(() => {
        child.kill('SIGKILL');
        resolve();
      }, 1000);
      child.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
    });
  }
}

function mountApp(html) {
  const match = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(match, 'expected inline <script> in antigravity/app.html');
  const scriptSrc = match[1];

  const elements = {
    msg: { hidden: false, textContent: '正在打开 Vibe Learning……' },
    vl: { hidden: true, src: '' },
    bar: { textContent: '', style: { display: '' } },
  };
  const posted = [];
  const listeners = new Map();
  const parentWindow = {
    postMessage(data, targetOrigin) {
      posted.push({ data, targetOrigin });
    },
  };
  const otherFrame = {
    postMessage() {},
  };
  const win = {
    parent: parentWindow,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
  };

  const sandbox = {
    window: win,
    document: { getElementById: (id) => elements[id] || null },
    URL,
    Map,
    Promise,
    Error,
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
  };

  vm.runInNewContext(scriptSrc, sandbox);

  function dispatchMessage({ source, origin, data }) {
    for (const fn of listeners.get('message') || []) {
      fn({ source, origin, data });
    }
  }

  async function flush() {
    for (let i = 0; i < 8; i++) await Promise.resolve();
  }

  return { elements, posted, parentWindow, otherFrame, dispatchMessage, flush };
}

test('antigravity/app.html rejects postMessage from non-parent frames', async () => {
  const html = await readAppHtml(4178);
  const app = mountApp(html);

  assert.equal(app.posted.length, 1);
  assert.equal(app.posted[0].data.method, 'ui/initialize');
  assert.equal(app.posted[0].targetOrigin, '*');

  // Cross-origin sibling frame attempts tool-result navigation (valid and prefix-bypass URLs)
  app.dispatchMessage({
    source: app.otherFrame,
    origin: 'http://127.0.0.1:4178',
    data: {
      jsonrpc: '2.0',
      method: 'ui/notifications/tool-result',
      params: { structuredContent: { url: 'http://127.0.0.1:4178/valid/' } },
    },
  });
  app.dispatchMessage({
    source: app.otherFrame,
    origin: 'http://evil.invalid',
    data: {
      jsonrpc: '2.0',
      method: 'ui/notifications/tool-result',
      params: { structuredContent: { url: 'http://127.0.0.1:41780/marker' } },
    },
  });
  assert.equal(app.elements.vl.hidden, true);
  assert.equal(app.elements.vl.src, '');

  // Non-parent frame attempts to spoof ui/initialize response and ping
  app.dispatchMessage({
    source: app.otherFrame,
    origin: 'https://antigravity.host',
    data: { jsonrpc: '2.0', id: app.posted[0].data.id, result: {} },
  });
  app.dispatchMessage({
    source: app.otherFrame,
    origin: 'https://antigravity.host',
    data: { jsonrpc: '2.0', id: 99, method: 'ping' },
  });
  await app.flush();

  // Only the initial ui/initialize request was ever posted
  assert.equal(app.posted.length, 1);
});

test('antigravity/app.html pins host origin on ui/initialize and enforces ev.origin', async () => {
  const html = await readAppHtml(4178);
  const app = mountApp(html);
  const hostOrigin = 'https://antigravity.host';

  const initReq = app.posted[0].data;
  app.dispatchMessage({
    source: app.parentWindow,
    origin: hostOrigin,
    data: { jsonrpc: '2.0', id: initReq.id, result: {} },
  });
  await app.flush();

  // Subsequent outbound messages use the pinned hostOrigin instead of '*'
  const initializedMsg = app.posted.find((p) => p.data.method === 'ui/notifications/initialized');
  const serverUrlMsg = app.posted.find((p) => p.data.method === 'tools/call' && p.data.params?.name === 'server_url');
  assert.ok(initializedMsg);
  assert.ok(serverUrlMsg);
  assert.equal(initializedMsg.targetOrigin, hostOrigin);
  assert.equal(serverUrlMsg.targetOrigin, hostOrigin);

  // ping from pinned origin receives reply targeted to pinned hostOrigin
  app.dispatchMessage({
    source: app.parentWindow,
    origin: hostOrigin,
    data: { jsonrpc: '2.0', id: 77, method: 'ping' },
  });
  const pong = app.posted.find((p) => p.data.id === 77);
  assert.ok(pong);
  assert.equal(pong.targetOrigin, hostOrigin);

  // Message with mismatched ev.origin is ignored even if source === window.parent
  app.dispatchMessage({
    source: app.parentWindow,
    origin: 'https://evil.invalid',
    data: {
      jsonrpc: '2.0',
      method: 'ui/notifications/tool-result',
      params: { structuredContent: { url: 'http://127.0.0.1:4178/should-ignore' } },
    },
  });
  assert.equal(app.elements.vl.hidden, true);
  assert.equal(app.elements.vl.src, '');
});

test('antigravity/app.html supports opaque "null" host origin with "*" outbound fallback', async () => {
  const html = await readAppHtml(4178);
  const app = mountApp(html);

  app.dispatchMessage({
    source: app.parentWindow,
    origin: 'null',
    data: { jsonrpc: '2.0', id: app.posted[0].data.id, result: {} },
  });
  await app.flush();

  const initializedMsg = app.posted.find((p) => p.data.method === 'ui/notifications/initialized');
  const serverUrlMsg = app.posted.find((p) => p.data.method === 'tools/call' && p.data.params?.name === 'server_url');
  assert.ok(initializedMsg);
  assert.ok(serverUrlMsg);
  assert.equal(initializedMsg.targetOrigin, '*');
  assert.equal(serverUrlMsg.targetOrigin, '*');

  // Mismatched origin is rejected even when pinned to 'null'
  app.dispatchMessage({
    source: app.parentWindow,
    origin: 'https://evil.invalid',
    data: {
      jsonrpc: '2.0',
      method: 'ui/notifications/tool-result',
      params: { structuredContent: { url: 'http://127.0.0.1:4178/ignored' } },
    },
  });
  assert.equal(app.elements.vl.hidden, true);

  // Valid server_url response from opaque parent loads #vl
  app.dispatchMessage({
    source: app.parentWindow,
    origin: 'null',
    data: {
      jsonrpc: '2.0',
      id: serverUrlMsg.data.id,
      result: { structuredContent: { url: 'http://127.0.0.1:4178' } },
    },
  });
  await app.flush();
  assert.equal(app.elements.vl.hidden, false);
  assert.equal(app.elements.msg.hidden, true);
  assert.equal(app.elements.vl.src, 'http://127.0.0.1:4178/');
});

test('antigravity/app.html rejects cross-origin prefix/userinfo/protocol/malformed URLs and accepts valid BASE URLs', async () => {
  const html = await readAppHtml(4178);
  const app = mountApp(html);
  const hostOrigin = 'https://antigravity.host';

  app.dispatchMessage({
    source: app.parentWindow,
    origin: hostOrigin,
    data: { jsonrpc: '2.0', id: app.posted[0].data.id, result: {} },
  });
  await app.flush();

  const serverUrlMsg = app.posted.find((p) => p.data.method === 'tools/call' && p.data.params?.name === 'server_url');
  assert.ok(serverUrlMsg);

  // Malicious server_url response using prefix bypass must be rejected
  app.dispatchMessage({
    source: app.parentWindow,
    origin: hostOrigin,
    data: {
      jsonrpc: '2.0',
      id: serverUrlMsg.data.id,
      result: { structuredContent: { url: 'http://127.0.0.1:41780' } },
    },
  });
  await app.flush();
  assert.equal(app.elements.vl.hidden, true);
  assert.equal(app.elements.vl.src, '');

  const invalidUrls = [
    'http://127.0.0.1:41780/marker',
    'http://127.0.0.1:4178@example.invalid/marker',
    'http://user:pass@127.0.0.1:4178/topic',
    'https://127.0.0.1:4178/topic',
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'not a valid url',
    '/relative/path',
    '',
  ];
  for (const url of invalidUrls) {
    app.dispatchMessage({
      source: app.parentWindow,
      origin: hostOrigin,
      data: {
        jsonrpc: '2.0',
        method: 'ui/notifications/tool-result',
        params: { structuredContent: { url } },
      },
    });
    assert.equal(app.elements.vl.hidden, true, `expected ${url} to be rejected`);
    assert.equal(app.elements.vl.src, '', `expected #vl.src to remain empty for ${url}`);
  }

  // Valid same-origin URL from window.parent loads normally
  const validUrl = 'http://127.0.0.1:4178/my-topic/?ask=hello';
  app.dispatchMessage({
    source: app.parentWindow,
    origin: hostOrigin,
    data: {
      jsonrpc: '2.0',
      method: 'ui/notifications/tool-result',
      params: { structuredContent: { url: validUrl } },
    },
  });
  assert.equal(app.elements.vl.hidden, false);
  assert.equal(app.elements.msg.hidden, true);
  assert.equal(app.elements.vl.src, validUrl);
});
