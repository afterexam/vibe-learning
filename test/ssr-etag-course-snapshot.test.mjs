// SSR 变体 ETag 注入、课程专用精简快照与轮询过滤回归测试
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME || [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].find((p) => fs.existsSync(p));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve) => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => resolve(port));
  });
});

function writeJson(f, obj) {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(obj, null, 2));
}

function sendRaw(port, method, urlPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: urlPath,
      headers: { Host: `127.0.0.1:${port}`, ...headers },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        raw: Buffer.concat(chunks),
      }));
    });
    req.setTimeout(15000, () => req.destroy(new Error(`timeout: ${method} ${urlPath}`)));
    req.on('error', reject);
    req.end();
  });
}

function decodeBody(res) {
  const enc = res.headers['content-encoding'];
  if (enc === 'br') return zlib.brotliDecompressSync(res.raw);
  if (enc === 'gzip') return zlib.gunzipSync(res.raw);
  return res.raw;
}

function extractInlineJson(html, scriptId) {
  const re = new RegExp(`<script type="application/json" id="${scriptId}">([\\s\\S]*?)</script>`);
  const m = html.match(re);
  assert.ok(m, `Expected inline JSON script #${scriptId}`);
  return JSON.parse(m[1]);
}

async function startServer(t, extraEnv = {}) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vl-ssr-etag-')));
  const root = path.join(tmp, 'data');
  const now = new Date().toISOString();
  const longText = '课程与思维模型直觉说明：' + '变化率、状态转移、因果结构与系统反馈。'.repeat(30);
  const svgMarkup = '<svg viewBox="0 0 320 120" xmlns="http://www.w3.org/2000/svg"><rect x="10" y="10" width="300" height="100" fill="var(--sheet)" stroke="var(--rule)"/><text x="24" y="64" fill="var(--ink)">' + '思维模型示意图 '.repeat(25) + '</text></svg>';

  // 画像数据（> 1024 B，覆盖 br/gzip 压缩路径）
  writeJson(path.join(root, 'learner-profile.json'), {
    v: 2,
    at: now,
    mode: 'deep',
    from: ['solo1'],
    general: longText,
    subjects: { 计算机: longText, 物理: longText },
  });

  // 独立话题 + 保留的 SVG 思维模型
  writeJson(path.join(root, 'solo1', 'topic.json'), {
    slug: 'solo1',
    title: '独立话题：分布式共识',
    mode: 'deep',
    at: now,
    scope: longText,
    brief: longText,
    dream: {
      at: now,
      mode: 'deep',
      qaCount: 1,
      qaIds: ['q1'],
      left: 0,
      digest: { subject: '计算机', text: longText },
      points: [{ id: 'p1', name: 'Raft 选主', level: '大概懂', why: longText, qa: ['q1'], at: now }],
    },
  });
  writeJson(path.join(root, 'solo1', 'data', 'qa', 'q1.json'), {
    id: 'q1',
    q: 'Raft 如何保证日志一致？',
    at: now,
    thread: 'th1',
    blocks: [{ t: 'view', kind: 'draw', kept: now, svg: svgMarkup, alt: 'Raft 日志复制图', title: 'Raft 日志复制' }],
  });

  // 课程 cs101（5 集，超过 1024 B，触发 br/gzip）
  for (let i = 1; i <= 5; i++) {
    writeJson(path.join(root, `cs101-l${i}`, 'topic.json'), {
      slug: `cs101-l${i}`,
      title: `CS101 第 ${i} 讲：数据结构与算法基础`,
      mode: 'deep',
      at: new Date(Date.now() - i * 1000).toISOString(),
      scope: `第 ${i} 讲课程大纲：` + '数组、链表、树、图与复杂度分析。'.repeat(12),
      course: { id: 'cs101', name: 'CS101 计算机导论', teacher: '王老师', no: i, duration: '45:00' },
    });
  }

  // 另一门课程 phys201（用于验证不泄露无关课程）
  writeJson(path.join(root, 'phys201-l1', 'topic.json'), {
    slug: 'phys201-l1',
    title: 'PHYS201 第 1 讲：拉格朗日力学',
    mode: 'deep',
    at: now,
    scope: '最小作用量原理',
    course: { id: 'phys201', name: 'PHYS201 分析力学', teacher: '李老师', no: 1, duration: '50:00' },
  });

  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [path.join(REPO, 'serve.mjs'), 'run'], {
    cwd: REPO,
    env: {
      ...process.env,
      VIBE_LEARNING_HOME: root,
      VIBE_LEARNING_PORT: String(port),
      VIBE_LEARNING_DREAM: 'off',
      VIBE_LEARNING_HOME_TTL_MS: '0',
      ...extraEnv,
    },
    stdio: 'ignore',
  });
  t.after(async () => {
    child.kill('SIGTERM');
    await Promise.race([
      new Promise((r) => child.once('exit', r)),
      sleep(2000).then(() => child.kill('SIGKILL')),
    ]);
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  for (let i = 0; ; i++) {
    try {
      const r = await sendRaw(port, 'GET', '/__vl');
      if (r.status === 200) break;
    } catch { /* waiting */ }
    assert.ok(i < 100, 'serve.mjs did not start in time');
    await sleep(50);
  }
  return { port, origin, root, tmp };
}

test('首页、课程页与画像页 SSR 注入变体 ETag，同编码首轮轮询命中 304，跨编码安全回退 200', async (t) => {
  const s = await startServer(t);
  const cases = [
    { page: '/', api: '/api/home?models=none', scriptId: 'home-data' },
    { page: '/_course/cs101/', api: '/api/home?course=cs101', scriptId: 'home-data' },
    { page: '/_profile/', api: '/api/profile', scriptId: 'profile-data' },
  ];

  for (const c of cases) {
    for (const [acceptEnc, expectedSuffix] of [
      ['br, gzip', '-br"'],
      ['gzip', '-gzip"'],
      ['', '"'],
    ]) {
      const headers = acceptEnc ? { 'Accept-Encoding': acceptEnc } : {};
      const pageRes = await sendRaw(s.port, 'GET', c.page, headers);
      assert.equal(pageRes.status, 200, `${c.page} (${acceptEnc})`);
      const html = decodeBody(pageRes).toString('utf8');
      const inline = extractInlineJson(html, c.scriptId);
      assert.equal(typeof inline.etag, 'string', `${c.page} SSR JSON must include etag`);
      assert.ok(inline.etag.startsWith('"') && inline.etag.endsWith(expectedSuffix), `${c.page} (${acceptEnc}) etag=${inline.etag}`);

      // 首轮轮询携带 SSR 注入的 etag -> 304 Not Modified 且 0 B 响应体
      const pollRes = await sendRaw(s.port, 'GET', c.api, { ...headers, 'If-None-Match': inline.etag });
      assert.equal(pollRes.status, 304, `${c.api} (${acceptEnc}) should return 304 on first poll`);
      assert.equal(pollRes.raw.length, 0, `${c.api} (${acceptEnc}) 304 body must be 0 B`);
      assert.equal(pollRes.headers['content-length'], undefined);
      assert.equal(pollRes.headers.etag, inline.etag);
      assert.equal(pollRes.headers.vary, 'Accept-Encoding');
    }

    // 跨编码：SSR 用 br，轮询用 gzip -> 必须回退 200 OK 并返回 -gzip ETag
    const brPage = await sendRaw(s.port, 'GET', c.page, { 'Accept-Encoding': 'br, gzip' });
    const brInline = extractInlineJson(decodeBody(brPage).toString('utf8'), c.scriptId);
    assert.ok(brInline.etag.endsWith('-br"'));

    const mismatch = await sendRaw(s.port, 'GET', c.api, {
      'Accept-Encoding': 'gzip',
      'If-None-Match': brInline.etag,
    });
    assert.equal(mismatch.status, 200, `${c.api} cross-encoding must return 200`);
    assert.equal(mismatch.headers['content-encoding'], 'gzip');
    assert.ok(mismatch.headers.etag.endsWith('-gzip"'), `${c.api} cross-encoding returns -gzip etag`);
    assert.notEqual(mismatch.headers.etag, brInline.etag);

    // 公共 API JSON 载荷不含 etag 字段（不污染向后兼容契约）
    const apiJson = JSON.parse(decodeBody(mismatch).toString('utf8'));
    assert.equal('etag' in apiJson, false, `${c.api} JSON payload must not contain etag field`);
  }
});

test('课程页 SSR 与 GET /api/home?course=<id> 仅返回该课程话题且 models 为空，增删课程话题立即失效', async (t) => {
  const s = await startServer(t);

  // 1. 课程页 SSR 仅含 cs101 话题，不含 models 与其他课程/独立话题
  const coursePage = await sendRaw(s.port, 'GET', '/_course/cs101/', { 'Accept-Encoding': 'br, gzip' });
  const courseInline = extractInlineJson(decodeBody(coursePage).toString('utf8'), 'home-data');
  assert.equal(courseInline.course, 'cs101');
  assert.deepEqual(courseInline.models, []);
  assert.equal(courseInline.topics.length, 5);
  assert.ok(courseInline.topics.every((x) => x.course && x.course.id === 'cs101'));

  // 2. GET /api/home?course=cs101 与全量 GET /api/home 对比
  const courseApi = await sendRaw(s.port, 'GET', '/api/home?course=cs101', { 'Accept-Encoding': 'br, gzip' });
  assert.equal(courseApi.status, 200);
  const courseData = JSON.parse(decodeBody(courseApi).toString('utf8'));
  assert.deepEqual(courseData.models, []);
  assert.equal(courseData.topics.length, 5);
  assert.ok(courseData.topics.every((x) => x.course && x.course.id === 'cs101'));
  assert.equal('course' in courseData, false);
  assert.equal('etag' in courseData, false);

  const fullApi = await sendRaw(s.port, 'GET', '/api/home', { 'Accept-Encoding': 'br, gzip' });
  const fullData = JSON.parse(decodeBody(fullApi).toString('utf8'));
  assert.equal(fullData.topics.length, 7); // 1 solo + 5 cs101 + 1 phys201
  assert.equal(fullData.models.length, 1);
  assert.ok(fullApi.raw.length > courseApi.raw.length, 'full /api/home br payload should be larger than course slice');

  // 3. 不存在的课程 ID：返回空 topics、空 models，不泄露数据，且 SSR ETag 仍能命中 304
  const missingPage = await sendRaw(s.port, 'GET', '/_course/no-such-course/', { 'Accept-Encoding': 'br, gzip' });
  assert.equal(missingPage.status, 200);
  const missingInline = extractInlineJson(decodeBody(missingPage).toString('utf8'), 'home-data');
  assert.equal(missingInline.course, 'no-such-course');
  assert.deepEqual(missingInline.topics, []);
  assert.deepEqual(missingInline.models, []);
  const missing304 = await sendRaw(s.port, 'GET', '/api/home?course=no-such-course', {
    'Accept-Encoding': 'br, gzip',
    'If-None-Match': missingInline.etag,
  });
  assert.equal(missing304.status, 304);
  assert.equal(missing304.raw.length, 0);

  // 4. 修改无关课程（phys201）不应导致 cs101 的派生 ETag 失效
  const csEtag1 = courseApi.headers.etag;
  const physPath = path.join(s.root, 'phys201-l1', 'topic.json');
  const physTopic = JSON.parse(fs.readFileSync(physPath, 'utf8'));
  physTopic.title = 'PHYS201 第 1 讲：拉格朗日力学（已更新）';
  writeJson(physPath, physTopic);

  const csAfterUnrelated = await sendRaw(s.port, 'GET', '/api/home?course=cs101', {
    'Accept-Encoding': 'br, gzip',
    'If-None-Match': csEtag1,
  });
  assert.equal(csAfterUnrelated.status, 304, 'editing unrelated course should keep cs101 derived ETag valid');

  // 5. 新增 cs101 课程话题 -> 派生缓存与 ETag 立即更新
  writeJson(path.join(s.root, 'cs101-l6', 'topic.json'), {
    slug: 'cs101-l6',
    title: 'CS101 第 6 讲：动态规划',
    mode: 'deep',
    at: new Date().toISOString(),
    scope: '最优子结构与状态转移',
    course: { id: 'cs101', name: 'CS101 计算机导论', teacher: '王老师', no: 6, duration: '48:00' },
  });
  const csAfterAdd = await sendRaw(s.port, 'GET', '/api/home?course=cs101', {
    'Accept-Encoding': 'br, gzip',
    'If-None-Match': csEtag1,
  });
  assert.equal(csAfterAdd.status, 200);
  const csEtag2 = csAfterAdd.headers.etag;
  assert.notEqual(csEtag2, csEtag1);
  const addedData = JSON.parse(decodeBody(csAfterAdd).toString('utf8'));
  assert.equal(addedData.topics.length, 6);
  assert.ok(addedData.topics.some((x) => x.slug === 'cs101-l6'));

  // 6. 删除新增的 cs101 话题 -> 派生缓存与 ETag 立即更新
  fs.rmSync(path.join(s.root, 'cs101-l6'), { recursive: true, force: true });
  const csAfterDel = await sendRaw(s.port, 'GET', '/api/home?course=cs101', {
    'Accept-Encoding': 'br, gzip',
    'If-None-Match': csEtag2,
  });
  assert.equal(csAfterDel.status, 200);
  const csEtag3 = csAfterDel.headers.etag;
  assert.notEqual(csEtag3, csEtag2);
  const deletedData = JSON.parse(decodeBody(csAfterDel).toString('utf8'));
  assert.equal(deletedData.topics.length, 5);
  assert.ok(!deletedData.topics.some((x) => x.slug === 'cs101-l6'));
});

test('浏览器端首轮轮询自动携带 SSR ETag 并命中 304（首页、课程页、画像页）', { skip: !CHROME }, async (t) => {
  const s = await startServer(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-ssr-chrome-'));
  const cdpPort = await freePort();
  const chrome = spawn(CHROME, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--hide-scrollbars',
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${dir}`,
    'about:blank',
  ], { stdio: 'ignore' });
  let ws;
  t.after(async () => {
    try { ws?.close(); } catch { /* ignore */ }
    const gone = new Promise((r) => chrome.once('exit', r));
    chrome.kill('SIGTERM');
    await Promise.race([gone, sleep(2000).then(() => { chrome.kill('SIGKILL'); return gone; })]);
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 }); } catch { /* ignore */ }
  });

  let wsUrl = '';
  for (let i = 0; i < 300; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${cdpPort}/json`)).json();
      const page = list.find((x) => x.type === 'page' && x.webSocketDebuggerUrl);
      if (page) { wsUrl = page.webSocketDebuggerUrl; break; }
    } catch { /* waiting */ }
    await sleep(100);
  }
  assert.ok(wsUrl, 'Chrome CDP did not start in time');

  ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let seq = 0;
  const pending = new Map();
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { res, rej } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) rej(new Error(msg.error.message));
      else res(msg.result);
    }
  };
  const send = (method, params = {}) => new Promise((res, rej) => {
    const id = ++seq;
    pending.set(id, { res, rej });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evalJs = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || 'eval error');
    return r.result?.value;
  };

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Page.addScriptToEvaluateOnNewDocument', {
    source: `
      try { localStorage.setItem('vl-tour-home', '1'); } catch {}
      window.__vlPolls = [];
      window.__vlIntervalCbs = [];
      const origSetInterval = window.setInterval;
      window.setInterval = function(fn, ms, ...args) {
        if (ms === 4000) window.__vlIntervalCbs.push(() => fn(...args));
        return origSetInterval.call(window, fn, ms, ...args);
      };
      const origFetch = window.fetch;
      window.fetch = async function(input, init) {
        const url = typeof input === 'string' ? input : input.url;
        const ifNoneMatch = init && init.headers ? (init.headers['If-None-Match'] || init.headers['if-none-match'] || '') : '';
        const res = await origFetch.call(window, input, init);
        if (url.startsWith('/api/home') || url.startsWith('/api/profile')) {
          window.__vlPolls.push({ url, ifNoneMatch, status: res.status, etag: res.headers.get('etag') || '' });
        }
        return res;
      };
    `,
  });

  const goto = async (url) => {
    const loaded = new Promise((res) => {
      const prev = ws.onmessage;
      ws.onmessage = (ev) => {
        prev(ev);
        const msg = JSON.parse(ev.data);
        if (msg.method === 'Page.loadEventFired') { ws.onmessage = prev; res(); }
      };
    });
    await send('Page.navigate', { url });
    await loaded;
  };

  // 1. 首页 /
  await goto(s.origin + '/');
  const homePoll = await evalJs(`(async () => {
    const fn = window.__vlIntervalCbs[0];
    if (!fn) return null;
    await fn();
    return window.__vlPolls[0] || null;
  })()`);
  assert.ok(homePoll, 'home page should register poll callback');
  assert.equal(homePoll.url, '/api/home?models=none');
  assert.ok(homePoll.ifNoneMatch.length > 0, 'home first poll must send If-None-Match');
  assert.equal(homePoll.status, 304, 'home first poll must hit 304');

  // 2. 课程页 /_course/cs101/
  await goto(s.origin + '/_course/cs101/');
  const coursePoll = await evalJs(`(async () => {
    const fn = window.__vlIntervalCbs[0];
    if (!fn) return null;
    await fn();
    return {
      poll: window.__vlPolls[0] || null,
      modelsHidden: document.getElementById('models').hidden,
      cardCount: document.querySelectorAll('#list a.proj').length,
    };
  })()`);
  assert.ok(coursePoll.poll, 'course page should register poll callback');
  assert.equal(coursePoll.poll.url, '/api/home?course=cs101');
  assert.ok(coursePoll.poll.ifNoneMatch.length > 0, 'course first poll must send If-None-Match');
  assert.equal(coursePoll.poll.status, 304, 'course first poll must hit 304');
  assert.equal(coursePoll.modelsHidden, true);
  assert.equal(coursePoll.cardCount, 5);

  // 3. 画像页 /_profile/
  await goto(s.origin + '/_profile/');
  const profilePoll = await evalJs(`(async () => {
    const listEl = document.getElementById('list');
    let mutations = 0;
    const obs = new MutationObserver(() => { mutations++; });
    obs.observe(listEl, { childList: true, subtree: true });
    document.dispatchEvent(new Event('visibilitychange'));
    for (let i = 0; i < 40 && !window.__vlPolls.length; i++) await new Promise((r) => setTimeout(r, 25));
    obs.disconnect();
    return { poll: window.__vlPolls[0] || null, mutations };
  })()`);
  assert.ok(profilePoll.poll, 'profile page should poll on visibilitychange');
  assert.equal(profilePoll.poll.url, '/api/profile');
  assert.ok(profilePoll.poll.ifNoneMatch.length > 0, 'profile first poll must send If-None-Match');
  assert.equal(profilePoll.poll.status, 304, 'profile first poll must hit 304');
  assert.equal(profilePoll.mutations, 0, 'profile 304 must not redraw #list DOM');
});
