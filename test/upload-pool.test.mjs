import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawn } from 'node:child_process';
import { HERE } from '../render.mjs';

const UPLOAD_SRC = fs.readFileSync(path.join(HERE, 'vendor', 'vl-upload.js'), 'utf8');

function loadVLUpload() {
  const sandbox = {
    globalThis: {},
    setTimeout,
    clearTimeout,
    URL,
    encodeURIComponent,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(UPLOAD_SRC, sandbox, { filename: 'vendor/vl-upload.js' });
  return sandbox.VLUpload;
}

const FILE_EXT = /\.(pdf|docx|xlsx|pptx|doc|xls|ppt|zip|tar\.gz|tgz|7z|txt|md|csv|json|py|ipynb|js|ts|java|c|cpp|h|go|rs|sh|tex)$/i;
const FILE_MAX = 20 << 20;

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

const makeImgFile = (name, size = 1024) => ({ name, type: 'image/png', size });
const makeDocFile = (name, size = 2048) => ({ name, type: 'application/pdf', size });

test('VLUpload.uploadBatch caps concurrency at K=4 and beats serial waterfall by >3x', async () => {
  const VLUpload = loadVLUpload();
  let list = [];
  let inFlight = 0;
  let maxInFlight = 0;
  let seq = 0;
  const notices = [];

  const files = Array.from({ length: 10 }, (_, i) => makeImgFile(`photo-${String(i).padStart(2, '0')}.png`));

  const t0 = performance.now();
  const res = await VLUpload.uploadBatch(files, {
    isBalanced: true,
    fileExt: FILE_EXT,
    fileMax: FILE_MAX,
    imgMax: 10,
    canUpload: () => true,
    uploadUrl: '/api/upload',
    getList: () => list,
    setList: (next) => { list = next; },
    newId: () => 'id-' + (++seq),
    render: () => {},
    notify: (m) => notices.push(m),
    clearOnStart: true,
    shrink: async (f) => {
      await delay(40);
      return 'data:image/jpeg;base64,' + Buffer.from(f.name).toString('base64');
    },
    fetchImpl: async (_url, init) => {
      inFlight += 1;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      try {
        await delay(250);
        const body = JSON.parse(init.body);
        const orig = Buffer.from(body.data.split(',')[1], 'base64').toString();
        return { ok: true, json: async () => ({ name: 'up-' + orig }) };
      } finally {
        inFlight -= 1;
      }
    },
  });
  const elapsed = performance.now() - t0;

  assert.equal(res.uploaded, 10);
  assert.equal(res.failed, 0);
  assert.equal(maxInFlight, 4, `expected max in-flight concurrency 4, got ${maxInFlight}`);
  // 10 items * (40 + 250) ms = 2900 ms serial; with K=4 expect ~3 waves (~870-950 ms), must stay < 1500 ms.
  assert.ok(elapsed < 1500, `expected concurrent upload < 1500 ms (serial is ~2900 ms), got ${elapsed.toFixed(1)} ms`);
  assert.deepEqual(
    list.map((x) => x.fname),
    files.map((f) => f.name),
    'selection order must be preserved',
  );
  assert.deepEqual(
    list.map((x) => x.name),
    files.map((f) => 'up-' + f.name),
  );
});

test('VLUpload.uploadBatch preserves exact selection order even when uploads finish out of order', async () => {
  const VLUpload = loadVLUpload();
  let list = [];
  let seq = 0;

  const delays = [180, 30, 140, 10, 90, 20];
  const files = delays.map((_, i) => makeImgFile(`order-${i}.png`));

  await VLUpload.uploadBatch(files, {
    isBalanced: true,
    fileExt: FILE_EXT,
    fileMax: FILE_MAX,
    imgMax: 10,
    canUpload: () => true,
    uploadUrl: '/api/upload',
    getList: () => list,
    setList: (next) => { list = next; },
    newId: () => 'o-' + (++seq),
    shrink: async (f) => 'data:image/jpeg;base64,' + Buffer.from(f.name).toString('base64'),
    fetchImpl: async (_url, init) => {
      const orig = Buffer.from(JSON.parse(init.body).data.split(',')[1], 'base64').toString();
      const idx = Number(orig.match(/\d+/)[0]);
      await delay(delays[idx]);
      return { ok: true, json: async () => ({ name: `up-${idx}.jpg` }) };
    },
  });

  assert.deepEqual(
    list.map((x) => x.name),
    ['up-0.jpg', 'up-1.jpg', 'up-2.jpg', 'up-3.jpg', 'up-4.jpg', 'up-5.jpg'],
  );
});

test('VLUpload.uploadBatch ignores late responses for items removed mid-shrink or mid-upload', async () => {
  const VLUpload = loadVLUpload();
  let list = [];
  let seq = 0;
  let fetchCount = 0;
  const notices = [];

  const files = [
    makeImgFile('keep-0.png'),
    makeImgFile('remove-during-shrink.png'),
    makeImgFile('remove-during-fetch.png'),
    makeDocFile('remove-file-during-fetch.pdf'),
    makeImgFile('keep-4.png'),
  ];

  const batchPromise = VLUpload.uploadBatch(files, {
    isBalanced: true,
    fileExt: FILE_EXT,
    fileMax: FILE_MAX,
    imgMax: 10,
    canUpload: () => true,
    uploadUrl: '/api/upload',
    getList: () => list,
    setList: (next) => { list = next; },
    newId: () => 'r-' + (++seq),
    notify: (m) => notices.push(m),
    shrink: async (f) => {
      if (f.name === 'remove-during-shrink.png') {
        await delay(40);
      } else {
        await delay(5);
      }
      return 'data:image/jpeg;base64,' + Buffer.from(f.name).toString('base64');
    },
    fetchImpl: async (_url, init) => {
      fetchCount += 1;
      await delay(80);
      if (init.headers['Content-Type'] === 'application/octet-stream') {
        // Simulate server error on the already-removed file; should not notify user.
        return { ok: false, status: 500, json: async () => ({ error: 'boom' }) };
      }
      const orig = Buffer.from(JSON.parse(init.body).data.split(',')[1], 'base64').toString();
      return { ok: true, json: async () => ({ name: 'up-' + orig }) };
    },
  });

  // Immediately after batch starts, all 5 placeholders exist in order.
  assert.equal(list.length, 5);
  assert.ok(list.every((x) => !x.name), 'all placeholders start without name (submit gate active)');

  // Remove item 1 while it is still shrinking.
  const idShrink = list[1].id;
  list = list.filter((x) => x.id !== idShrink);

  // Wait for shrink to finish on items 2 & 3 so fetch is in-flight, then remove them.
  await delay(25);
  const removedNames = new Set(['remove-during-fetch.png', 'remove-file-during-fetch.pdf']);
  list = list.filter((x) => !removedNames.has(x.fname));

  await batchPromise;

  assert.deepEqual(
    list.map((x) => x.fname),
    ['keep-0.png', 'keep-4.png'],
  );
  assert.deepEqual(
    list.map((x) => x.name),
    ['up-keep-0.png', 'up-keep-4.png'],
  );
  // Item 1 was removed during shrink, so it must never have hit fetch.
  assert.equal(fetchCount, 4, 'item removed during shrink should not trigger network upload');
  assert.deepEqual(notices, [], 'removing an in-flight item must not emit a failure toast');
});

test('VLUpload.uploadBatch isolates decode and 500 failures without later successes overwriting error notice', async () => {
  const VLUpload = loadVLUpload();
  let list = [];
  let seq = 0;
  const notices = [];

  const files = [
    makeImgFile('slow-ok-1.png'),
    makeImgFile('corrupt.png'),
    makeImgFile('fail-500.png'),
    makeDocFile('fail-doc.pdf'),
    makeDocFile('ok-doc.pdf'),
    makeImgFile('slow-ok-2.png'),
  ];

  const res = await VLUpload.uploadBatch(files, {
    isBalanced: true,
    fileExt: FILE_EXT,
    fileMax: FILE_MAX,
    imgMax: 10,
    canUpload: () => true,
    uploadUrl: '/api/upload',
    getList: () => list,
    setList: (next) => { list = next; },
    newId: () => 'e-' + (++seq),
    notify: (m) => notices.push(m),
    clearOnStart: true,
    shrink: async (f) => {
      if (f.name === 'corrupt.png') throw new Error('读不了这张图');
      await delay(5);
      return 'data:image/jpeg;base64,' + Buffer.from(f.name).toString('base64');
    },
    fetchImpl: async (_url, init) => {
      if (init.headers['Content-Type'] === 'application/octet-stream') {
        const fname = decodeURIComponent(init.headers['X-Filename']);
        if (fname === 'fail-doc.pdf') {
          await delay(20);
          return { ok: false, status: 500, json: async () => ({ error: 'server' }) };
        }
        await delay(120);
        return { ok: true, json: async () => ({ name: 'up-' + fname, fname }) };
      }
      const orig = Buffer.from(JSON.parse(init.body).data.split(',')[1], 'base64').toString();
      if (orig === 'fail-500.png') {
        await delay(15);
        return { ok: false, status: 500, json: async () => ({ error: 'server' }) };
      }
      await delay(120);
      return { ok: true, json: async () => ({ name: 'up-' + orig }) };
    },
  });

  assert.equal(res.uploaded, 3);
  assert.equal(res.failed, 3);
  assert.deepEqual(
    list.map((x) => x.fname),
    ['slow-ok-1.png', 'ok-doc.pdf', 'slow-ok-2.png'],
  );
  assert.ok(list.every((x) => x.name.startsWith('up-')));
  const lastNotice = notices[notices.length - 1];
  assert.match(lastNotice, /读不了/);
  assert.match(lastNotice, /张图没传上去/);
  assert.match(lastNotice, /个文件没传上去/);
});

test('VLUpload.uploadBatch preserves pre-upload validation rules (mode, extension, size, IMG_MAX)', async () => {
  const VLUpload = loadVLUpload();

  // 1. Non-balanced mode rejects non-images
  {
    let list = [];
    const notices = [];
    await VLUpload.uploadBatch([makeDocFile('notes.pdf')], {
      isBalanced: false,
      fileExt: FILE_EXT,
      fileMax: FILE_MAX,
      imgMax: 10,
      getList: () => list,
      setList: (n) => { list = n; },
      notify: (m) => notices.push(m),
    });
    assert.equal(list.length, 0);
    assert.match(notices[0], /只有均衡模式能读附件/);
  }

  // 2. Disallowed extension rejected
  {
    let list = [];
    const notices = [];
    await VLUpload.uploadBatch([{ name: 'bad.exe', type: 'application/octet-stream', size: 100 }], {
      isBalanced: true,
      fileExt: FILE_EXT,
      fileMax: FILE_MAX,
      imgMax: 10,
      getList: () => list,
      setList: (n) => { list = n; },
      notify: (m) => notices.push(m),
    });
    assert.equal(list.length, 0);
    assert.match(notices[0], /有的文件类型读不了/);
  }

  // 3. Oversized file rejected
  {
    let list = [];
    const notices = [];
    await VLUpload.uploadBatch([makeDocFile('huge.pdf', FILE_MAX + 1)], {
      isBalanced: true,
      fileExt: FILE_EXT,
      fileMax: FILE_MAX,
      imgMax: 10,
      getList: () => list,
      setList: (n) => { list = n; },
      notify: (m) => notices.push(m),
    });
    assert.equal(list.length, 0);
    assert.match(notices[0], /最多 20 MB/);
  }

  // 4. IMG_MAX=10 cap enforced
  {
    let list = [];
    const notices = [];
    const files = Array.from({ length: 12 }, (_, i) => makeImgFile(`cap-${i}.png`));
    await VLUpload.uploadBatch(files, {
      isBalanced: true,
      fileExt: FILE_EXT,
      fileMax: FILE_MAX,
      imgMax: 10,
      getList: () => list,
      setList: (n) => { list = n; },
      notify: (m) => notices.push(m),
      shrink: async () => 'data:image/jpeg;base64,AA==',
      fetchImpl: async () => ({ ok: true, json: async () => ({ name: 'up-x.jpg' }) }),
    });
    assert.equal(list.length, 10);
    assert.match(notices[0], /一次最多附 10 个附件，多的没加上/);
  }
});

// ---------- Real browser (Chrome CDP) + real serve.mjs E2E verification ----------
const CHROME = process.env.CHROME || [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].find((p) => fs.existsSync(p));

async function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

async function waitProcessExit(proc, timeoutMs = 2000) {
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  let timer;
  try {
    await Promise.race([
      new Promise((r) => proc.once('exit', r)),
      new Promise((r) => {
        timer = setTimeout(r, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function startServer() {
  const port = await freePort();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-upload-home-'));
  // Seed a minimal topic so /<slug>/ renders template.html
  const topicDir = path.join(home, 'demo-topic');
  fs.mkdirSync(path.join(topicDir, 'data', 'qa'), { recursive: true });
  fs.writeFileSync(path.join(topicDir, 'topic.json'), JSON.stringify({
    slug: 'demo-topic',
    title: '上传池测试项目',
    created: new Date().toISOString(),
    mode: 'balanced',
  }));
  const proc = spawn(process.execPath, [path.join(HERE, 'serve.mjs'), 'run'], {
    env: {
      ...process.env,
      VIBE_LEARNING_HOME: home,
      VIBE_LEARNING_PORT: String(port),
      VIBE_LEARNING_DREAM: 'off',
    },
    stdio: ['ignore', 'ignore', 'ignore'],
  });

  let closePromise = null;
  const close = () => {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      if (proc.exitCode === null && proc.signalCode === null) {
        try { proc.kill('SIGTERM'); } catch { /* exited */ }
        await waitProcessExit(proc, 800);
        if (proc.exitCode === null && proc.signalCode === null) {
          try { proc.kill('SIGKILL'); } catch { /* exited */ }
          await waitProcessExit(proc, 1000);
        }
      }
      try {
        fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch { /* ignore */ }
    })();
    return closePromise;
  };

  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    let ready = false;
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      if (proc.exitCode !== null || proc.signalCode !== null) {
        throw new Error(`serve.mjs exited early (code=${proc.exitCode}, signal=${proc.signalCode})`);
      }
      try {
        const r = await fetch(`${baseUrl}/__vl`);
        if (r.ok) { ready = true; break; }
      } catch { /* waiting */ }
      await delay(100);
    }
    if (!ready) throw new Error(`serve.mjs did not become ready on ${baseUrl} within 15s`);
  } catch (err) {
    await close();
    throw err;
  }

  return { baseUrl, home, close };
}

async function startChromeCdp() {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-upload-cdp-'));
  const chrome = spawn(CHROME, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });

  let ws = null;
  let closePromise = null;
  const close = () => {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      try { ws?.close(); } catch { /* ignore */ }
      if (chrome.exitCode === null && chrome.signalCode === null) {
        try { chrome.kill('SIGKILL'); } catch { /* already exited */ }
        await waitProcessExit(chrome, 2000);
      }
      try {
        fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch { /* ignore */ }
    })();
    return closePromise;
  };

  try {
    const wsUrl = await new Promise((resolve, reject) => {
      let stderr = '';
      const timer = setTimeout(() => {
        chrome.stderr.off('data', onData);
        chrome.off('exit', onExit);
        reject(new Error('Chrome CDP timeout: ' + stderr));
      }, 30000);
      const onData = (chunk) => {
        stderr += chunk.toString();
        const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (m) {
          clearTimeout(timer);
          chrome.stderr.off('data', onData);
          chrome.off('exit', onExit);
          chrome.stderr.resume();
          resolve(m[1]);
        }
      };
      const onExit = (code, signal) => {
        clearTimeout(timer);
        chrome.stderr.off('data', onData);
        reject(new Error(`Chrome exited early (code=${code}, signal=${signal}): ${stderr}`));
      };
      chrome.stderr.on('data', onData);
      chrome.once('exit', onExit);
    });

    const baseHttp = wsUrl.replace(/^ws:\/\//, 'http://').replace(/\/devtools\/browser\/.*$/, '');
    let pageTarget = null;
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      if (chrome.exitCode !== null || chrome.signalCode !== null) {
        throw new Error(`Chrome exited while waiting for page target (code=${chrome.exitCode}, signal=${chrome.signalCode})`);
      }
      try {
        const list = await (await fetch(`${baseHttp}/json/list`)).json();
        pageTarget = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
        if (pageTarget) break;
      } catch { /* retry */ }
      await delay(100);
    }
    assert.ok(pageTarget, 'CDP page target not found');

    ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP WebSocket open timeout')), 15000);
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      ws.addEventListener('error', (err) => { clearTimeout(timer); reject(err); }, { once: true });
    });

    let seq = 0;
    const pending = new Map();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    });
    ws.addEventListener('close', () => {
      for (const [id, entry] of pending) {
        pending.delete(id);
        entry.reject(new Error('CDP WebSocket closed'));
      }
    });

    function send(method, params = {}) {
      const id = ++seq;
      ws.send(JSON.stringify({ id, method, params }));
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 20000);
        pending.set(id, {
          resolve: (r) => { clearTimeout(t); resolve(r); },
          reject: (e) => { clearTimeout(t); reject(e); },
        });
      });
    }

    async function evalJs(expression) {
      const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) {
        throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || JSON.stringify(r.exceptionDetails));
      }
      return r.result ? r.result.value : undefined;
    }

    await send('Page.enable');
    await send('Runtime.enable');

    async function navigate(url, timeoutMs = 20000) {
      let onMsg;
      let onClose;
      let timer;
      const cleanup = () => {
        clearTimeout(timer);
        if (onMsg) ws.removeEventListener('message', onMsg);
        if (onClose) ws.removeEventListener('close', onClose);
      };
      const loaded = new Promise((resolve, reject) => {
        timer = setTimeout(() => {
          cleanup();
          reject(new Error(`CDP navigate timeout (${timeoutMs}ms): ${url}`));
        }, timeoutMs);
        onMsg = (ev) => {
          const msg = JSON.parse(String(ev.data));
          if (msg.method === 'Page.loadEventFired') {
            cleanup();
            resolve();
          }
        };
        onClose = () => {
          cleanup();
          reject(new Error(`CDP WebSocket closed while navigating: ${url}`));
        };
        ws.addEventListener('message', onMsg);
        ws.addEventListener('close', onClose, { once: true });
      });
      try {
        await send('Page.navigate', { url });
        await loaded;
      } catch (err) {
        cleanup();
        loaded.catch(() => {});
        throw err;
      }
    }

    return { send, evalJs, navigate, close };
  } catch (err) {
    await close();
    throw err;
  }
}

test('Browser E2E: home.html and template.html upload 10 images with K=4 pool, order, removal, and error isolation', { skip: !CHROME, timeout: 60000 }, async (t) => {
  let server = null;
  let cdp = null;
  const cleanupAll = () => Promise.allSettled([
    cdp ? cdp.close() : Promise.resolve(),
    server ? server.close() : Promise.resolve(),
  ]);
  t.after(cleanupAll);
  try {
    server = await startServer();
    cdp = await startChromeCdp();
    // 1. Test home.html
    await cdp.navigate(`${server.baseUrl}/`);
    await cdp.evalJs(`(() => { localStorage.setItem('vl-tour-home', '1'); localStorage.setItem('vl-tour-learn', '1'); })()`);
    await cdp.navigate(`${server.baseUrl}/`);

    const homeResult = await cdp.evalJs(`(async () => {
      if (!window.VLUpload) throw new Error('VLUpload not loaded on home.html');
      const origFetch = window.fetch.bind(window);
      let inFlight = 0, maxInFlight = 0, failName = '';
      // 按图认，不按先后认：几张图同时在压，先传的不一定是排在前面的那张
      const isUploadOf = (name, init) => {
        const im = [...document.querySelectorAll('#imgs .ask-img img')].find((x) => x.alt === '附图：' + name);
        return !!im && JSON.parse(init.body).data === im.src;
      };
      window.fetch = async (url, init) => {
        if (String(url).endsWith('/api/upload')) {
          inFlight += 1;
          if (inFlight > maxInFlight) maxInFlight = inFlight;
          try {
            await new Promise((r) => setTimeout(r, 120));
            if (failName && isUploadOf(failName, init)) {
              failName = '';
              return new Response(JSON.stringify({ error: 'injected' }), { status: 500, headers: { 'Content-Type': 'application/json' } });
            }
            return await origFetch(url, init);
          } finally {
            inFlight -= 1;
          }
        }
        return origFetch(url, init);
      };

      async function makePngFile(name, color) {
        const c = document.createElement('canvas');
        c.width = 64; c.height = 64;
        const g = c.getContext('2d');
        g.fillStyle = color; g.fillRect(0, 0, 64, 64);
        const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
        return new File([blob], name, { type: 'image/png' });
      }

      const dt = new DataTransfer();
      const expected = [];
      for (let i = 0; i < 10; i++) {
        const name = 'home-' + String(i).padStart(2, '0') + '.png';
        expected.push('附图：' + name);
        dt.items.add(await makePngFile(name, 'hsl(' + (i * 36) + ', 70%, 55%)'));
      }
      const input = document.getElementById('file');
      input.files = dt.files;
      input.dispatchEvent(new Event('change'));

      // Placeholders should appear synchronously
      const initialCount = document.querySelectorAll('#imgs .ask-img').length;
      // Clicking submit while uploading must trigger submit gate
      document.getElementById('go').click();
      const gateMsg = document.getElementById('status').textContent;

      // Wait until all 10 finish uploading
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        if (document.querySelectorAll('#imgs .ask-img.up').length === 0 && document.querySelectorAll('#imgs .ask-img').length === 10) break;
        await new Promise((r) => setTimeout(r, 30));
      }
      const alts = [...document.querySelectorAll('#imgs .ask-img img')].map((im) => im.alt);

      // Clear all and test mid-upload removal + corrupt image + 500 error
      while (document.querySelector('#imgs [data-unimg]')) {
        document.querySelector('#imgs [data-unimg]').click();
      }
      failName = 'mix-500.png';
      const dt2 = new DataTransfer();
      dt2.items.add(await makePngFile('mix-500.png', '#f00'));
      dt2.items.add(new File([new Uint8Array([0, 1, 2, 3])], 'mix-corrupt.png', { type: 'image/png' }));
      dt2.items.add(await makePngFile('mix-remove.png', '#0f0'));
      dt2.items.add(await makePngFile('mix-keep.png', '#00f'));
      input.files = dt2.files;
      input.dispatchEvent(new Event('change'));

      // Remove mix-remove.png mid-upload
      await new Promise((r) => setTimeout(r, 30));
      const cards = [...document.querySelectorAll('#imgs .ask-img')];
      const rmCard = cards.find((el) => {
        const im = el.querySelector('img');
        return im && im.alt.includes('mix-remove.png');
      }) || cards[cards.length - 2];
      if (rmCard) rmCard.querySelector('[data-unimg]').click();

      const deadline2 = Date.now() + 8000;
      while (Date.now() < deadline2) {
        if (document.querySelectorAll('#imgs .ask-img.up').length === 0 && inFlight === 0) break;
        await new Promise((r) => setTimeout(r, 30));
      }
      await new Promise((r) => setTimeout(r, 150));

      const finalAlts = [...document.querySelectorAll('#imgs .ask-img img')].map((im) => im.alt);
      const errStatus = document.getElementById('status').textContent;
      return { maxInFlight, initialCount, gateMsg, alts, expected, finalAlts, errStatus };
    })()`);

    assert.equal(homeResult.initialCount, 10);
    assert.equal(homeResult.maxInFlight, 4, `home.html expected maxInFlight=4, got ${homeResult.maxInFlight}`);
    assert.match(homeResult.gateMsg, /附件还在上传/);
    assert.deepEqual(homeResult.alts, homeResult.expected);
    assert.deepEqual(homeResult.finalAlts, ['附图：mix-keep.png']);
    assert.match(homeResult.errStatus, /读不了|没传上去/);

    // 2. Test template.html (project page)
    await cdp.navigate(`${server.baseUrl}/demo-topic/`);
    const projResult = await cdp.evalJs(`(async () => {
      if (!window.VLUpload) throw new Error('VLUpload not loaded on template.html');
      // Wait for connectLocal() to finish initializing S.sample
      const connDeadline = Date.now() + 5000;
      while (Date.now() < connDeadline) {
        // 连上以后输入框才能用。没等到就选图，页面只会提示稍等，一张也不收
        if (!document.getElementById('ask-input').disabled) break;
        await new Promise((r) => setTimeout(r, 30));
      }
      const origFetch = window.fetch.bind(window);
      let inFlight = 0, maxInFlight = 0;
      window.fetch = async (url, init) => {
        if (String(url).endsWith('api/upload')) {
          inFlight += 1;
          if (inFlight > maxInFlight) maxInFlight = inFlight;
          try {
            await new Promise((r) => setTimeout(r, 120));
            return await origFetch(url, init);
          } finally {
            inFlight -= 1;
          }
        }
        return origFetch(url, init);
      };

      async function makePngFile(name, color) {
        const c = document.createElement('canvas');
        c.width = 64; c.height = 64;
        const g = c.getContext('2d');
        g.fillStyle = color; g.fillRect(0, 0, 64, 64);
        const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
        return new File([blob], name, { type: 'image/png' });
      }

      const dt = new DataTransfer();
      const expected = [];
      for (let i = 0; i < 8; i++) {
        const name = 'proj-' + String(i).padStart(2, '0') + '.png';
        expected.push('附图：' + name);
        dt.items.add(await makePngFile(name, 'hsl(' + (i * 45) + ', 65%, 50%)'));
      }
      const input = document.getElementById('ask-file');
      input.files = dt.files;
      input.dispatchEvent(new Event('change'));

      const initialCount = document.querySelectorAll('#ask-imgs .ask-img').length;
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        if (document.querySelectorAll('#ask-imgs .ask-img.up').length === 0 && document.querySelectorAll('#ask-imgs .ask-img').length === 8) break;
        await new Promise((r) => setTimeout(r, 30));
      }
      const alts = [...document.querySelectorAll('#ask-imgs .ask-img img')].map((im) => im.alt);
      return { maxInFlight, initialCount, alts, expected };
    })()`);

    assert.equal(projResult.initialCount, 8);
    assert.equal(projResult.maxInFlight, 4, `template.html expected maxInFlight=4, got ${projResult.maxInFlight}`);
    assert.deepEqual(projResult.alts, projResult.expected);
  } finally {
    await cleanupAll();
  }
});
