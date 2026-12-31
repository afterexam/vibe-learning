// Claude、Antigravity、Gemini 连上以后读到什么，和真浏览器里点同意、作废。谁能进、不能改数据那些在 test/access-guard.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createMcpRead } from '../mcp-read.mjs';
import { listTopics, loadWorkspaceAsync } from '../render.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME || ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium'].find((p) => fs.existsSync(p));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

const point = (name, over = {}) => ({ id: name, name, level: '讲过', qa: [], at: '2026-01-02T00:00:00.000Z', slug: 'bread', project: '面包怎么发起来', ...over });
function reader(over = {}) {
  const qa = Array.from({ length: 95 }, (_, i) => ({ id: 'q' + i, at: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(), q: '第 ' + i + ' 个问题', blocks: [{ t: 'text', md: '第 ' + i + ' 个回答' + '。'.repeat(1000) }] }));
  const handle = createMcpRead({
    root: '/data', version: '1.2.3',
    profile: async () => ({ at: '2026-01-03T04:05:00.000Z', projects: { bread: '面包怎么发起来' }, general: { text: '先看图', more: '', mine: true }, subjects: [
      { name: '烘焙', text: '懂酵母（项目 bread）', more: '会看状态', points: [point('二次发酵', { stuck: '分不清过发', level: '大概懂' }), point('酵母', { level: '已掌握', retell: '对' })] },
      { name: '天文', text: '刚开始', more: '', points: [point('月相', { myth: '以为是地球的影子', at: '2026-01-05T00:00:00.000Z' })] },
    ] }),
    topics: async () => [
      { slug: 'moon', title: '月亮为什么有圆缺', scope: '', count: 3, at: '2026-01-05T00:00:00.000Z', course: null },
      { slug: 'bread', title: '面包怎么发起来', scope: '弄懂酵母', count: 95, at: '2026-01-02T00:00:00.000Z', course: null },
    ],
    dream: async (slug) => (slug === 'bread' ? { digest: { subject: '烘焙', text: '讲到二次发酵' }, points: [point('二次发酵', { stuck: '分不清过发' })] } : null),
    qas: async (slug) => (slug === 'bread' ? qa : []),
    qa: async () => null, made: async () => ({}), theme: '', svgTags: [],
    ...over,
  });
  const rpc = (method, params, protocol) => handle({ jsonrpc: '2.0', id: 7, method, params }, protocol);
  return { handle, rpc, call: async (name, args) => { const { result } = (await rpc('tools/call', { name, arguments: args })).body; return (result.isError ? '错：' : '') + result.content[0].text; } };
}

test('协议：握手、通知、不认识的版本和方法', async () => {
  const { handle, rpc } = reader();
  assert.equal((await rpc('initialize', { protocolVersion: '2025-06-18' })).body.result.protocolVersion, '2025-06-18');
  const r = (await rpc('initialize', { protocolVersion: '1999-01-01' })).body.result;
  assert.equal(r.protocolVersion, '2025-11-25');
  assert.equal(r.serverInfo.version, '1.2.3');
  assert.deepEqual(r.capabilities, { tools: {} });
  assert.deepEqual(await handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), { code: 202 });
  assert.equal((await rpc('tools/list', {}, '1999-01-01')).code, 400);
  assert.equal((await rpc('tools/list', {}, '2025-11-25')).code, 200);
  for (const bad of [null, [], [{ jsonrpc: '2.0', id: 1, method: 'ping' }], 'x', { id: 1, method: 'ping' }]) assert.equal((await handle(bad)).code, 400);
  await assert.rejects(reader({ profile: async () => { throw new Error('disk'); } }).call('get_learning_profile', {}), /disk/, '服务自己的错交给外面报');
});

test('画像和卡点：能按科目读，项目 id 换成标题，最近的在前', async () => {
  const { call } = reader();
  const all = await call('get_learning_profile', {});
  assert.match(all, /2026-01-03 04:05 UTC[\s\S]*学习习惯（他自己写的）\n先看图[\s\S]*## 烘焙\n懂酵母（「面包怎么发起来」）\n后来整理时补充的：会看状态[\s\S]*## 天文/);
  const one = await call('get_learning_profile', { subject: '烘焙' });
  assert.match(one, /已掌握：酵母；大概懂：二次发酵；卡在：二次发酵（分不清过发）/);
  assert.doesNotMatch(one, /天文|先看图/);
  assert.match(await call('get_learning_profile', { subject: '历史' }), /^错：没有「历史」这一科。现在有：烘焙、天文/);
  const stuck = await call('list_stuck_points', {});
  assert.match(stuck, /^- 月相（天文[\s\S]*误区：以为是地球的影子\n- 二次发酵（烘焙[\s\S]*卡在：分不清过发$/);
  assert.doesNotMatch(stuck, /酵母（/);
  assert.doesNotMatch(await call('list_stuck_points', { subject: '烘焙' }), /月相/);
});

test('项目：列表能筛，默认只给每问的开头，写了 full 才给全文，长的分页', async () => {
  const { call } = reader();
  assert.match(await call('list_projects', {}), /^共 2 个：\n- moon｜月亮为什么有圆缺｜还没分科｜3 问｜最近 2026-01-05 00:00 UTC\n- bread｜面包怎么发起来｜烘焙｜95 问/);
  assert.match(await call('list_projects', { limit: 1 }), /先列最近的 1 个：\n- moon.*$/);
  assert.match(await call('list_projects', { query: '烘焙' }), /^共 1 个：\n- bread/);
  assert.match(await call('list_projects', { since: '2026-01-04' }), /^共 1 个：\n- moon/);
  const brief = await call('read_project', { project: 'bread' });
  assert.match(brief, /想弄懂：弄懂酵母\n小结：讲到二次发酵\n讲过：二次发酵；卡在：二次发酵（分不清过发）/);
  assert.match(brief, /第 1 页，共 3 页/);
  assert.ok(brief.indexOf('第 94 个问题') < brief.indexOf('第 93 个问题'));
  assert.ok(!brief.includes('。'.repeat(200)));
  let seen = '';
  for (let page = 1; page <= 3; page++) {
    const s = await call('read_project', { project: 'bread', full: true, page });
    assert.ok(s.length < 42000, '一页太长');
    seen += s;
  }
  for (let i = 0; i < 95; i++) assert.ok(seen.includes(`第 ${i} 个回答`), '漏了第 ' + i + ' 个');
  assert.match(await call('read_project', { project: 'bread', full: true, page: 4 }), /^错：一共 3 页/);
  assert.match(await call('read_project', { project: 'moon' }), /还没有小结[\s\S]*还没有问答/);
  assert.match(await call('read_project', { project: 'nope' }), /^错：没有这个项目/);
});

test('项目列表：摘要带 subject 时不调用 dream，缺 subject 时先筛再按需读', async (t) => {
  // 1. topics() 已携带 subject（来自 HOME_CACHE）：任何筛选下 dream 调用次数均为 0
  const cachedCalls = [];
  const cached = reader({
    topics: async () => [
      { slug: 'moon', title: '月亮为什么有圆缺', scope: '', subject: '', count: 3, at: '2026-01-05T00:00:00.000Z', course: null },
      { slug: 'bread', title: '面包怎么发起来', scope: '弄懂酵母', subject: '烘焙', count: 95, at: '2026-01-02T00:00:00.000Z', course: null },
      { slug: 'orbit', title: '轨道力学入门', scope: '', subject: '天文', count: 12, at: '2026-01-01T00:00:00.000Z', course: null },
    ],
    dream: async (slug) => { cachedCalls.push(slug); return null; },
  });
  assert.match(await cached.call('list_projects', {}), /^共 3 个：\n- moon｜月亮为什么有圆缺｜还没分科｜3 问｜最近 2026-01-05 00:00 UTC\n- bread｜面包怎么发起来｜烘焙｜95 问[\s\S]*\n- orbit｜轨道力学入门｜天文｜12 问/);
  assert.match(await cached.call('list_projects', { query: '烘焙' }), /^共 1 个：\n- bread｜面包怎么发起来｜烘焙｜95 问/);
  assert.match(await cached.call('list_projects', { since: '2026-01-04' }), /^共 1 个：\n- moon｜月亮为什么有圆缺｜还没分科｜3 问/);
  assert.match(await cached.call('list_projects', { limit: 1 }), /^共 3 个，先列最近的 1 个：\n- moon｜月亮为什么有圆缺｜还没分科｜3 问/);
  assert.deepEqual(cachedCalls, [], 'topics() 已有 subject 时不应调用 dream');

  // 2. topics() 省略 subject（兼容路径）：无 query 时先 since 再 limit 截断，有 query 时仅读通过 since 的条目
  const fallbackTopics = [
    { slug: 'moon', title: '月亮为什么有圆缺', scope: '', count: 3, at: '2026-01-05T00:00:00.000Z', course: null },
    { slug: 'bread', title: '面包怎么发起来', scope: '弄懂酵母', count: 95, at: '2026-01-02T00:00:00.000Z', course: null },
    { slug: 'orbit', title: '轨道力学入门', scope: '', count: 12, at: '2026-01-01T00:00:00.000Z', course: null },
  ];
  const subjects = { bread: '烘焙', orbit: '天文' };
  let dreamCalls = [];
  const fallback = reader({
    topics: async () => fallbackTopics,
    dream: async (slug) => {
      dreamCalls.push(slug);
      return subjects[slug] ? { digest: { subject: subjects[slug], text: '' } } : null;
    },
  });

  dreamCalls = [];
  assert.match(await fallback.call('list_projects', { limit: 1 }), /^共 3 个，先列最近的 1 个：\n- moon｜月亮为什么有圆缺｜还没分科｜3 问/);
  assert.deepEqual(dreamCalls, ['moon'], '无 query + limit=1 时只读截断后的条目');

  dreamCalls = [];
  assert.match(await fallback.call('list_projects', { since: '2026-01-04' }), /^共 1 个：\n- moon｜月亮为什么有圆缺｜还没分科｜3 问/);
  assert.deepEqual(dreamCalls, ['moon'], 'since 过滤后只读符合时间的条目');

  dreamCalls = [];
  assert.match(await fallback.call('list_projects', { since: '2026-01-02', query: '烘焙' }), /^共 1 个：\n- bread｜面包怎么发起来｜烘焙｜95 问/);
  assert.deepEqual(dreamCalls, ['moon', 'bread'], '有 query 时仅对通过 since 过滤的条目调用 dream');

  dreamCalls = [];
  assert.equal(await fallback.call('list_projects', { since: '2026-02-01' }), '没有符合的项目。');
  assert.deepEqual(dreamCalls, [], 'since 过滤后为空时不应调用 dream');

  // 3. render.mjs 的 buildTopicSummary（经 listTopics / loadWorkspaceAsync）保留 subject
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-subject-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const writeTopic = (slug, obj) => {
    fs.mkdirSync(path.join(dir, slug), { recursive: true });
    fs.writeFileSync(path.join(dir, slug, 'topic.json'), JSON.stringify(obj));
  };
  writeTopic('bread', { slug: 'bread', title: '面包', createdAt: '2026-01-02T00:00:00.000Z', dream: { digest: { subject: '烘焙', text: '小结' } } });
  writeTopic('moon', { slug: 'moon', title: '月亮', createdAt: '2026-01-05T00:00:00.000Z', dream: { digest: { subject: '   ' } } });
  writeTopic('raw', { slug: 'raw', title: '新题', createdAt: '2026-01-01T00:00:00.000Z' });

  const sync = listTopics(dir);
  const asyncSnap = await loadWorkspaceAsync(dir);
  assert.deepEqual(asyncSnap.topics, sync);
  assert.deepEqual(
    sync.map((x) => [x.slug, x.subject]),
    [['moon', ''], ['bread', '烘焙'], ['raw', '']],
  );
});

test('read_project 传 slug 给 topics(project)，且 list_projects 回退分支受并发上限约束', async () => {
  const topicArgs = [];
  const { call } = reader({
    topics: async (slug) => {
      topicArgs.push(slug);
      return slug === 'bread'
        ? [{ slug: 'bread', title: '面包怎么发起来', scope: '弄懂酵母' }]
        : [];
    },
  });
  const ok = await call('read_project', { project: 'bread' });
  assert.match(ok, /^# 面包怎么发起来\n\n想弄懂：弄懂酵母/);
  assert.match(await call('read_project', { project: '../bread' }), /^错：没有这个项目，先用 list_projects 看 id$/);
  assert.match(await call('read_project', { project: '_deleted' }), /^错：没有这个项目，先用 list_projects 看 id$/);
  assert.deepEqual(topicArgs, ['bread', '../bread', '_deleted']);

  // list_projects 缺少 subject 时的回退分支不应无上限并发调用 dream
  let active = 0;
  let peak = 0;
  const many = Array.from({ length: 24 }, (_, i) => ({
    slug: `p-${i}`,
    title: `项目 ${i}`,
    scope: '',
    count: 1,
    at: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
    course: null,
  }));
  const bounded = reader({
    topics: async () => many,
    dream: async (slug) => {
      active++;
      if (active > peak) peak = active;
      await sleep(5);
      active--;
      return { digest: { subject: slug === 'p-3' ? '物理' : '数学', text: '' } };
    },
  });
  const res = await bounded.call('list_projects', { query: '物理' });
  assert.match(res, /^共 1 个：\n- p-3｜项目 3｜物理/);
  assert.ok(peak > 1 && peak <= 8, `dream 峰值并发应受限于 8，实际 ${peak}`);
});

// 真浏览器：开一个 Chrome 走授权页。去 claude.ai 和谷歌的请求拦下来，不真的发出去
test('真浏览器里：输密码点同意，带着授权码回到 Claude；作废按钮好用；登记 Gemini，跳两次也回得去', { skip: !CHROME }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-mcp-'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-mcp-chrome-'));
  const [port, cdp] = [await freePort(), await freePort()];
  const salt = crypto.randomBytes(16);
  const hash = ['scrypt', 1024, 8, 1, salt.toString('base64'), crypto.scryptSync('open sesame', salt, 32, { N: 1024, r: 8, p: 1 }).toString('base64')].join('$');
  const env = { ...process.env, VIBE_LEARNING_HOME: root, VIBE_LEARNING_PORT: String(port), VIBE_LEARNING_PASSWORD_HASH: hash, VIBE_LEARNING_DREAM: 'off' };
  for (const k of ['VIBE_LEARNING_LISTEN', 'VIBE_LEARNING_PUBLIC_HOST', 'SENTRY_DSN']) delete env[k];
  const kids = [
    spawn(process.execPath, [path.join(REPO, 'serve.mjs'), 'run'], { cwd: REPO, env, stdio: 'ignore' }),
    spawn(CHROME, ['--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--hide-scrollbars', `--remote-debugging-port=${cdp}`, `--user-data-dir=${dir}`, 'about:blank'], { stdio: 'ignore' }),
  ];
  let ws;
  t.after(async () => {
    try { ws?.close(); } catch { /* 无所谓 */ }
    await Promise.all(kids.map((k) => { const gone = new Promise((r) => k.once('exit', r)); k.kill('SIGTERM'); return Promise.race([gone, sleep(3000).then(() => k.kill('SIGKILL'))]); }));
    for (const d of [root, dir]) try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); } catch { /* 系统会清 */ }
  });
  const base = `http://127.0.0.1:${port}`;
  let target;
  for (let i = 0; i < 200 && !target; i++) {
    try { await fetch(base + '/__vl'); target = (await (await fetch(`http://127.0.0.1:${cdp}/json`)).json()).find((x) => x.type === 'page'); } catch { /* 还没起来 */ }
    if (!target) await sleep(100);
  }
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => { ws.onopen = r; });
  let n = 0;
  const waits = new Map();
  const toClaude = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (waits.has(m.id)) { waits.get(m.id)(m); waits.delete(m.id); }
    if (m.method === 'Fetch.requestPaused') {
      const to = new URL(m.params.request.url);
      if (to.pathname === '/api/mcp/auth_callback') toClaude.push(m.params.request);
      if (to.host === 'oauth-redirect.googleusercontent.com') send('Fetch.fulfillRequest', { requestId: m.params.requestId, responseCode: 302, responseHeaders: [{ name: 'Location', value: 'https://gemini.google.com/linked' + to.search }] });
      else send('Fetch.fulfillRequest', { requestId: m.params.requestId, responseCode: 200, body: Buffer.from('<title>back</title>').toString('base64') });
    }
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => { const id = ++n; waits.set(id, (m) => (m.error ? reject(new Error(m.error.message)) : resolve(m.result))); ws.send(JSON.stringify({ id, method, params })); });
  const run = async (expression) => (await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })).result.value;
  const until = async (expr) => { for (let i = 0; i < 200; i++) { if (await run(`!!(${expr})`)) return; await sleep(50); } throw new Error('等不到：' + expr); };
  const open = async (url, width, dark) => {
    await send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: process.env.VL_SHOTS ? 2 : 1, mobile: width < 600 });
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: dark ? 'dark' : 'light' }] });
    await send('Page.navigate', { url: 'about:blank' });
    await send('Page.navigate', { url });
    await until('document.readyState === "complete" && location.protocol === "http:"');
  };
  const shot = async (name) => {
    if (!process.env.VL_SHOTS) return;
    fs.mkdirSync(process.env.VL_SHOTS, { recursive: true });
    fs.writeFileSync(path.join(process.env.VL_SHOTS, name + '.png'), Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
  };
  await send('Page.enable');
  await send('Fetch.enable', { patterns: ['claude.ai', 'antigravity.google', 'oauth-redirect.googleusercontent.com', 'gemini.google.com'].map((h) => ({ urlPattern: `https://${h}/*` })) });

  const url = base + '/_oauth/authorize?' + new URLSearchParams({ client_id: 'https://claude.ai/oauth/mcp-oauth-client-metadata', redirect_uri: 'https://claude.ai/api/mcp/auth_callback', response_type: 'code', code_challenge: crypto.createHash('sha256').update('v'.repeat(50)).digest('base64url'), code_challenge_method: 'S256', state: 'abc', resource: base + '/mcp' });
  const type = (sel, v) => `document.querySelector(${JSON.stringify(sel)}).value = ${JSON.stringify(v)}`;
  const click = (sel) => `document.querySelector(${JSON.stringify(sel)}).click()`;
  for (const [width, dark] of [[1100, false], [390, false], [390, true]]) {
    await open(url, width, dark);
    const m = await run('({ over: document.documentElement.scrollWidth - innerWidth, small: [...document.querySelectorAll("button")].filter((x) => x.getBoundingClientRect().height < 40).length, first: [...document.querySelectorAll("button")].sort((a, b) => a.getBoundingClientRect().x - b.getBoundingClientRect().x)[0].value })');
    assert.deepEqual(m, { over: 0, small: 0, first: 'deny' }, width + ' 宽');
    await shot(`consent-${width}${dark ? '-dark' : ''}`);
  }
  await run(type('[name=password]', 'wrong'));
  await run(click('[value=allow]'));
  await until('document.querySelector(".err")');
  assert.equal(toClaude.length, 0);
  await run(type('[name=password]', 'open sesame'));
  await run(click('[value=allow]'));
  await until('location.host === "claude.ai"');
  const back = new URL(toClaude[0].url);
  assert.equal(back.origin + back.pathname, 'https://claude.ai/api/mcp/auth_callback');
  assert.equal(back.searchParams.get('state'), 'abc');
  assert.ok(back.searchParams.get('code'));
  assert.ok(!toClaude[0].headers.Referer, '授权地址不带给别的网站');

  await open(url, 390, false);
  await run(click('[value=deny]'));
  await until('location.host === "claude.ai"');
  assert.equal(new URL(toClaude.at(-1).url).searchParams.get('error'), 'access_denied');

  const r = await (await fetch(base + '/_oauth/token', { method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code', client_id: 'https://claude.ai/oauth/mcp-oauth-client-metadata', redirect_uri: 'https://claude.ai/api/mcp/auth_callback', code: back.searchParams.get('code'), code_verifier: 'v'.repeat(50) }) })).json();
  assert.ok(r.access_token);
  await open(base + '/_connections/', 390, false);
  await run(type('[name=password]', 'open sesame'));
  await run(click('button'));
  await until('document.querySelector(".conn")');
  await shot('connections');

  const FIT = '({ over: document.documentElement.scrollWidth - innerWidth, small: [...document.querySelectorAll("button")].filter((x) => x.getBoundingClientRect().height < 40).length })';
  const google = 'https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-100000000000000000001-' + 'learn-example-com-'.repeat(4) + 'x';
  for (const [width, dark] of [[1100, false], [390, true]]) {
    await open(base + '/_connections/gemini', width, dark);
    assert.deepEqual(await run(FIT), { over: 0, small: 0 }, 'Gemini 登记页 ' + width);
    await shot(`gemini-${width}${dark ? '-dark' : ''}`);
  }
  await run(type('[name=redirect]', google));
  await run(type('[name=password]', 'open sesame'));
  await run(click('button.main'));
  await until('document.querySelector("input.copy")');
  assert.deepEqual(await run(FIT), { over: 0, small: 0 });
  await shot('gemini-done');
  const [id, secret] = await run('[...document.querySelectorAll("input.copy")].map((x) => x.value)');
  const askAs = (client_id, redirect_uri) => { const u = new URL(url); u.searchParams.set('client_id', client_id); u.searchParams.set('redirect_uri', redirect_uri); return u.href; };
  await open(askAs(id, google), 390, false);
  await shot('consent-gemini');
  await run(type('[name=password]', 'open sesame'));
  await run(click('[value=allow]'));
  await until('location.host === "gemini.google.com"');
  const code = await run('new URLSearchParams(location.search).get("code")');
  const got = await fetch(base + '/_oauth/token', { method: 'POST', headers: { Authorization: 'Basic ' + Buffer.from(id + ':' + secret).toString('base64') }, body: new URLSearchParams({ grant_type: 'authorization_code', redirect_uri: google, code, code_verifier: 'v'.repeat(50) }) });
  assert.equal(got.status, 200);
  await open(askAs('https://antigravity.google/oauth/client-metadata.json', 'https://antigravity.google/oauth-callback'), 390, false);
  await shot('consent-antigravity');
  await run(type('[name=password]', 'open sesame'));
  await run(click('[value=allow]'));
  await until('location.host === "antigravity.google"');
  await open(base + '/_connections/', 390, false);
  assert.deepEqual(await run('[...document.querySelectorAll(".conn b")].map((x) => x.textContent)'), ['Claude', 'Gemini']);
  await shot('connections-two');
  await run(click('.conn button'));
  await until('document.querySelectorAll(".conn").length === 1');
  assert.equal((await fetch(base + '/mcp', { method: 'POST', headers: { Authorization: 'Bearer ' + r.access_token } })).status, 401);
});
