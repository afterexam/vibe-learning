// 学习画像页：能看能改能删；他改过的，后面做梦不能改回去
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mergePoints, editPoint, pointsForDream, pointsForTutor, invitesFor, askSignals } from '../mastery.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVE_URL = pathToFileURL(path.join(REPO, 'serve.mjs')).href;
const CHROME = process.env.CHROME || ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium'].find((p) => fs.existsSync(p));
const HOUR = 3600000;
const iso = (ago) => new Date(Date.now() - ago).toISOString();
const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const write = (f, o) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(o)); };
const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

const POINTS = [
  { id: 'p1', name: '导数', level: '已掌握', why: '用自己的话讲对了', retell: '对', signs: ['复述'], qa: ['q1', 'r1'], at: iso(50 * HOUR) },
  { id: 'p2', name: '极限的 ε-δ 定义', level: '大概懂', why: '接着问了更深的', stuck: '分不清谁先取', signs: ['反复问'], qa: ['q1'], at: iso(100 * HOUR) },
  { id: 'p3', name: '连续', level: '讲过', myth: '以为连续就一定可导，其实 |x| 在 0 处连续但不可导', qa: ['q1'], at: iso(60 * HOUR) },
];
function seed(root) {
  write(path.join(root, 'learner-profile.json'), { v: 2, at: iso(30 * HOUR), mode: 'deep', from: ['t1'], general: '喜欢先看例子（项目 t1）。', subjects: { 数学: '学到导数（项目 t1）。', 物理: '学到牛顿定律。' }, prev: { general: '旧习惯', subjects: { 物理: '旧物理' } } });
  write(path.join(root, 't1', 'topic.json'), { slug: 't1', title: '微积分入门', mode: 'deep', learner: '学习者', brief: '底稿', dream: { at: iso(30 * HOUR), mode: 'deep', qaCount: 2, qaIds: ['q1', 'r1'], left: 0, digest: { subject: '数学', text: '小结' }, points: POINTS } });
  write(path.join(root, 't1', 'data', 'qa', 'q1.json'), { id: 'q1', q: '什么是导数', at: iso(100 * HOUR), blocks: [{ t: 'text', md: '瞬时变化率' }] });
  write(path.join(root, 't1', 'data', 'qa', 'r1.json'), { id: 'r1', q: '就是斜率', at: iso(50 * HOUR), thread: 'rt1', retell: { qa: 'q1' }, blocks: [{ t: 'text', md: '讲对了' }] });
}
// 真起一个服务
async function serve(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-profile-'));
  seed(root);
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const srv = spawn(process.execPath, [path.join(REPO, 'serve.mjs'), 'run'], { cwd: REPO, env: { ...process.env, VIBE_LEARNING_HOME: root, VIBE_LEARNING_PORT: String(port), VIBE_LEARNING_DREAM: 'off' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  srv.stdout.on('data', (c) => { logs += c; });
  srv.stderr.on('data', (c) => { logs += c; });
  t.after(async () => {
    srv.kill('SIGTERM');
    await new Promise((r) => { const k = setTimeout(() => { srv.kill('SIGKILL'); r(); }, 2000); srv.once('exit', () => { clearTimeout(k); r(); }); });
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  for (let i = 0; i < 100; i++) { try { if ((await fetch(base + '/__vl')).ok) break; } catch { /* 还没起来 */ } await new Promise((r) => setTimeout(r, 100)); }
  const post = async (body, headers = {}) => {
    const r = await fetch(base + '/api/profile', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base, ...headers }, body: JSON.stringify(body) });
    return { code: r.status, body: await r.json() };
  };
  return { root, base, post, get: async () => (await fetch(base + '/api/profile')).json(), learner: async () => (await (await fetch(base + '/t1/api/topic')).json()).topic.learner, logs: () => logs };
}

// #101 出过：读和写之间插进了别的请求，几个请求都返回 200，改动却只留下最后一个
test('同时改几个知识点、几科的画像，一个都不丢', async (t) => {
  const s = await serve(t);
  const ids = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6'];
  const f = path.join(s.root, 't1', 'topic.json');
  const subjects = ['数学', '物理', '化学', '历史'];
  for (let k = 0; k < 8; k++) {
    const topic = read(f);
    topic.dream.points = ids.map((id) => ({ id, name: '点' + id, level: '讲过', qa: ['q1'], at: iso(50 * HOUR) }));
    write(f, topic);
    const at = iso(30 * HOUR);
    write(path.join(s.root, 'learner-profile.json'), { v: 2, at, mode: 'deep', from: ['t1'], general: '', subjects: Object.fromEntries(subjects.map((n) => [n, '旧的' + n])) });
    write(path.join(s.root, 'learner-edits.json'), { subjects: {} });
    const rs = await Promise.all([
      ...ids.map((id) => s.post({ op: 'level', slug: 't1', id, level: '大概懂' })),
      ...subjects.map((name) => s.post({ op: 'text', key: 'subject', name, text: '我写的' + name, at })),
    ]);
    assert.deepEqual(rs.map((r) => r.code), rs.map(() => 200));
    assert.deepEqual(read(f).dream.points.map((p) => p.id + p.level), ids.map((id) => id + '大概懂'), `第 ${k + 1} 轮丢了知识点的改动`);
    assert.deepEqual(subjects.map((n) => read(path.join(s.root, 'learner-edits.json')).subjects[n]?.text), subjects.map((n) => '我写的' + n), `第 ${k + 1} 轮丢了画像的改动`);
  }
});

test('看：学习习惯、每一科、每个点的档和依据；首页有入口', async (t) => {
  const s = await serve(t);
  const v = await s.get();
  assert.equal(v.general.text, '喜欢先看例子（项目 t1）。');
  assert.deepEqual(v.subjects.map((x) => [x.name, x.points.map((p) => p.name)]), [['数学', ['导数', '极限的 ε-δ 定义', '连续']], ['物理', []]]);
  const p = v.subjects[0].points[0];
  assert.deepEqual([p.slug, p.level, p.why, p.retell, p.qa, p.thread], ['t1', '已掌握', '用自己的话讲对了', '对', 'r1', 'rt1']);
  const page = await (await fetch(s.base + '/_profile/')).text();
  assert.ok(page.includes('喜欢先看例子') && !page.includes('__PROFILE_JSON__'));
  assert.match(await (await fetch(s.base + '/')).text(), /href="\/_profile\/"/);
});

test('改：他写的原样留着，提问时以它为准；写接口照样只认自己的页面', async (t) => {
  const s = await serve(t);
  assert.equal((await s.post({ op: 'level', slug: 't1', id: 'p1', level: '讲过' }, { Origin: 'http://evil.example' })).code, 403);
  assert.equal((await s.post({ op: 'level', slug: 't1', id: 'p1', level: '乱写' })).code, 400);
  assert.equal((await s.post({ op: 'level', slug: '../t1', id: 'p1', level: '讲过' })).code, 400);
  assert.equal((await s.post({ op: 'level', slug: 't1', id: 'p99', level: '讲过' })).code, 404);
  const { at } = await s.get();
  assert.equal((await s.post({ op: 'text', key: 'general', text: '   ', at })).code, 400);
  assert.equal((await s.post({ op: 'text', key: 'general', text: '新的', at: '看的是旧页面' })).code, 409);
  const r = await s.post({ op: 'text', key: 'general', text: '我喜欢先看定义，暗号甲', at });
  assert.deepEqual(r.body.general, { name: '', text: '我喜欢先看定义，暗号甲', mine: true, more: '' });
  await s.post({ op: 'text', key: 'subject', name: '数学', text: '我数学挺好', at });
  await s.post({ op: 'level', slug: 't1', id: 'p2', level: '已掌握' });
  const l = await s.learner();
  assert.match(l, /学习习惯：我喜欢先看定义，暗号甲（以上是他自己写的，以它为准）/);
  assert.match(l, /在「数学」这一科：我数学挺好/);
  assert.match(l, /已掌握（[^）]*）：导数、极限的 ε-δ 定义/);
  assert.ok(!l.includes('喜欢先看例子') && !l.includes('分不清谁先取'));
  assert.ok(!s.logs().includes('暗号甲'), '画像内容不进日志');
});

test('删：提问时不再带，旧的一份挪进 _deleted，能恢复整理', async (t) => {
  const s = await serve(t);
  await s.post({ op: 'del', key: 'subject', name: '物理' });
  const r = await s.post({ op: 'drop', slug: 't1', id: 'p2' });
  assert.deepEqual(r.body.off.subjects, ['物理']);
  assert.deepEqual(r.body.subjects.map((x) => [x.name, x.points.length]), [['数学', 2]]);
  assert.ok(!(await s.learner()).includes('ε-δ'));
  assert.ok(!JSON.stringify(read(path.join(s.root, 'learner-profile.json'))).includes('物理'), '上一版里的也删掉');
  const kept = fs.readdirSync(path.join(s.root, '_deleted', '画像')).map((f) => read(path.join(s.root, '_deleted', '画像', f)));
  assert.ok(kept.some((x) => x.text === '学到牛顿定律。') && kept.some((x) => x.point?.id === 'p2'));
  assert.deepEqual((await s.post({ op: 'restore', key: 'subject', name: '物理' })).body.off.subjects, []);
  assert.equal((await s.post({ op: 'restore', key: 'subject', name: '物理' })).code, 404);
});

test('后面的项目梦：他定过的档不动，删掉的点不写回来；只有他后来又复述讲对了才升', () => {
  let ps = editPoint(POINTS, 'p1', { level: '讲过' }, iso(40 * HOUR));
  ps = editPoint(ps, 'p2', { gone: true });
  const run = (changes, extra = []) => {
    const qas = [{ id: 'q1', q: 'a' }, { id: 'r1', q: 'b', thread: 'rt1', retell: { qa: 'q1' } }, ...extra];
    return mergePoints(ps, changes, { known: new Set(qas.map((q) => q.id)), sigs: askSignals(qas), times: new Map([['q1', Date.now() - 100 * HOUR], ['r1', Date.now() - 50 * HOUR], ['r2', Date.now()]]) }).points;
  };
  const a = run([{ id: 'p1', name: '改名', level: '已掌握', retell: '对', qa: ['r1'] }, { name: '极限的 ε-δ 定义', level: '大概懂', qa: ['q1'] }, { id: 'p2', name: '换个名字', level: '讲过' }]);
  assert.deepEqual(a.map((p) => [p.id, p.name, p.level || '删了']), [['p1', '导数', '讲过'], ['p2', '极限的 ε-δ 定义', '删了'], ['p3', '连续', '讲过']]);
  const b = run([{ id: 'p1', level: '已掌握', retell: '对', qa: ['r2'] }], [{ id: 'r2', q: 'c', thread: 'rt2', retell: { qa: 'q1' } }]);
  assert.equal(b[0].level, '已掌握');
  assert.equal(b[0].mine, undefined);
  assert.match(pointsForDream(ps), /p1 导数：讲过（复述对了）（他自己定的档，别改）[\s\S]*他删掉的点，别再写：极限的 ε-δ 定义/);
  assert.ok(!pointsForTutor(ps).includes('ε-δ'));
  assert.deepEqual(invitesFor(editPoint(POINTS, 'p2', { level: '大概懂' })), [], '他自己定过档的不再邀请');
});

// 总梦：假模型照样想重写
test('后面的总梦：他写的一字不动，只能补充；删掉的那科写了也不要；做梦中途改的也算数', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-profile-dream-'));
  const root = path.join(tmp, 'home');
  const bin = path.join(tmp, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  seed(root);
  const topic = read(path.join(root, 't1', 'topic.json'));
  topic.dream.at = iso(1000);
  write(path.join(root, 't1', 'topic.json'), topic);
  write(path.join(root, 't2', 'topic.json'), { ...topic, slug: 't2' });
  const edits = path.join(root, 'learner-edits.json');
  write(edits, { general: { text: '我自己写的习惯', at: iso(2 * HOUR) }, subjects: { 物理: { off: true, at: iso(2 * HOUR) } } });
  // 模型答题的时候，他在页面上改了「数学」
  fs.writeFileSync(path.join(bin, 'claude'), `#!/usr/bin/env node
const fs = require('node:fs');
const chunks = [];
process.stdin.on('data', (c) => chunks.push(c));
process.stdin.on('end', () => {
  fs.writeFileSync(${JSON.stringify(path.join(tmp, 'prompt'))}, Buffer.concat(chunks));
  const e = JSON.parse(fs.readFileSync(${JSON.stringify(edits)}, 'utf8'));
  e.subjects['数学'] = { text: '刚改的数学', at: new Date().toISOString() };
  fs.writeFileSync(${JSON.stringify(edits)}, JSON.stringify(e));
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: JSON.stringify({ general: '新补充的习惯', subjects: { 数学: '模型写的数学', 物理: '模型又写物理', 化学: '新的化学' } }) }) + '\\n');
});
`, { mode: 0o755 });
  const env = { VIBE_LEARNING_HOME: root, VIBE_LEARNING_AGENT: 'claude', PATH: bin + path.delimiter + process.env.PATH };
  const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  const log = console.log;
  console.log = () => {};
  t.after(() => {
    console.log = log;
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const mod = await import(`${SERVE_URL}?profile_page=1`);
  await mod.dreamTick();
  const prompt = fs.readFileSync(path.join(tmp, 'prompt'), 'utf8');
  assert.match(prompt, /【他自己改过的】[^\n]*\n- general：我自己写的习惯/);
  assert.match(prompt, /【他删掉、不要再整理的】学科「物理」/);
  const prof = read(path.join(root, 'learner-profile.json'));
  assert.equal(prof.general, '新补充的习惯');
  assert.deepEqual(prof.subjects, { 化学: '新的化学' });
  assert.equal(read(edits).general.text, '我自己写的习惯', '做梦从来不写他改的那个文件');
  const { learner } = mod.servedTopic(read(path.join(root, 't1', 'topic.json')));
  assert.match(learner, /学习习惯：我自己写的习惯（以上是他自己写的，以它为准）\n后来整理时补充的：新补充的习惯/);
  assert.match(learner, /在「数学」这一科：刚改的数学/);
});

// 真浏览器：开一个 Chrome，用调试协议点页面。设了 VL_SHOTS 就顺便把画面存成图，给改样式的人看
async function browser(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-profile-chrome-'));
  const port = await freePort();
  const chrome = spawn(CHROME, ['--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--hide-scrollbars', `--remote-debugging-port=${port}`, `--user-data-dir=${dir}`, 'about:blank'], { stdio: 'ignore' });
  let ws;
  t.after(async () => {
    try { ws?.close(); } catch { /* 无所谓 */ }
    const gone = new Promise((r) => chrome.once('exit', r));
    chrome.kill('SIGTERM');
    await Promise.race([gone, new Promise((r) => setTimeout(() => { chrome.kill('SIGKILL'); r(); }, 3000))]);
    // 主进程退出后，子进程可能还在往里写，多试几次；临时目录删不掉不算测试失败
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); } catch { /* 系统会清 */ }
  });
  let target;
  for (let i = 0; i < 100 && !target; i++) {
    try { target = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((x) => x.type === 'page'); } catch { /* 还没起来 */ }
    if (!target) await new Promise((r) => setTimeout(r, 100));
  }
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => { ws.onopen = r; });
  let n = 0;
  const waits = new Map();
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (waits.has(m.id)) { waits.get(m.id)(m); waits.delete(m.id); } };
  const send = (method, params = {}) => new Promise((resolve, reject) => { const id = ++n; waits.set(id, (m) => (m.error ? reject(new Error(m.error.message)) : resolve(m.result))); ws.send(JSON.stringify({ id, method, params })); });
  const run = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  await send('Page.enable');
  return {
    run,
    async until(expr) { for (let i = 0; i < 100; i++) { if (await run(`!!(${expr})`)) return; await new Promise((r) => setTimeout(r, 50)); } throw new Error('等不到：' + expr); },
    async open(url, width, height, dark = false) {
      await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 600 });
      await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: dark ? 'dark' : 'light' }] });
      await send('Page.navigate', { url: 'about:blank' });
      await send('Page.navigate', { url });
      await this.until('document.readyState === "complete" && location.protocol === "http:"');
    },
    async shot(name) {
      if (!process.env.VL_SHOTS) return;
      fs.mkdirSync(process.env.VL_SHOTS, { recursive: true });
      fs.writeFileSync(path.join(process.env.VL_SHOTS, name + '.png'), Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
    },
  };
}
const click = (sel) => `document.querySelector(${JSON.stringify(sel)}).click()`;

test('真浏览器里看、改、删：手机和电脑都不横向溢出，按钮够大，改了就存上', { skip: !CHROME }, async (t) => {
  const s = await serve(t);
  const b = await browser(t);
  for (const [w, h, dark] of [[1280, 900, false], [390, 844, false], [390, 844, true]]) {
    await b.open(s.base + '/_profile/', w, h, dark);
    await b.until('document.querySelectorAll(".pt").length === 3');
    const m = await b.run(`({ over: document.documentElement.scrollWidth - innerWidth, small: [...document.querySelectorAll('button')].filter((x) => x.offsetParent && (x.getBoundingClientRect().height < 24 || x.getBoundingClientRect().width < 24)).map((x) => x.textContent), text: document.querySelector('.txt').textContent, href: document.querySelector('.pt a').getAttribute('href') })`);
    assert.ok(m.over <= 0, w + ' 宽时横向溢出 ' + m.over);
    assert.deepEqual(m.small, []);
    assert.equal(m.text, '喜欢先看例子（「微积分入门」）。', '项目 id 显示成项目名');
    assert.equal(m.href, '/t1/#t=rt1&q=r1');
    await b.shot(`profile-${w}${dark ? '-dark' : ''}`);
  }
  const topic = () => read(path.join(s.root, 't1', 'topic.json')).dream.points;
  await b.run(click('[data-pt="t1/p3"][data-lv="大概懂"]'));
  await b.until('document.querySelector(\'[data-pt="t1/p3"][data-lv="大概懂"]\').getAttribute("aria-pressed") === "true"');
  assert.equal(topic()[2].level, '大概懂');
  await b.run(click('[data-edit="general"]'));
  await b.run('{ const x = document.getElementById("edit-text"); x.value = "我自己写的"; x.dispatchEvent(new Event("input", { bubbles: true })); }');
  await b.shot('profile-edit');
  await b.run(click('.edit button[type=submit]'));
  await b.until('document.querySelector(\'[data-sec="general"] .txt\')?.textContent === "我自己写的"');
  await b.run(click('[data-del="p:t1/p2"]'));
  assert.equal(topic()[1].gone, undefined, '点一下只是问，不删');
  await b.shot('profile-after');
  await b.run(click('[data-del="p:t1/p2"]'));
  await b.until('document.querySelectorAll(".pt").length === 2');
  assert.ok(topic()[1].gone);
});

test('真浏览器里无障碍：删除确认语义同步、焦点恢复与 live region 播报', { skip: !CHROME }, async (t) => {
  const s = await serve(t);
  const b = await browser(t);
  await b.open(s.base + '/_profile/', 1280, 900, false);
  await b.until('document.querySelectorAll(".pt").length === 3');

  // #say 仅承担视觉提示条职责，不与 .vl-a11y-live 重复播报
  const sayAttrs = await b.run('({ role: document.getElementById("say").getAttribute("role"), live: document.getElementById("say").getAttribute("aria-live") })');
  assert.deepEqual(sayAttrs, { role: null, live: null });

  const liveText = () => b.run('document.querySelector(\'.vl-a11y-live[data-vl-live="polite"]\')?.textContent || ""');

  // 1. 保存编辑后焦点回到 [data-edit="general"] 且播报保存结果
  await b.run(click('[data-edit="general"]'));
  await b.run('{ const x = document.getElementById("edit-text"); x.value = "我自己写的新习惯"; x.dispatchEvent(new Event("input", { bubbles: true })); }');
  await b.run(click('.edit button[type=submit]'));
  await b.until('document.querySelector(\'[data-sec="general"] .txt\')?.textContent === "我自己写的新习惯"');
  assert.equal(await b.run('document.activeElement?.getAttribute("data-edit")'), 'general', '保存后焦点回到对应编辑按钮');
  await b.until('document.querySelector(\'.vl-a11y-live[data-vl-live="polite"]\')?.textContent.includes("已保存")');
  assert.match(await liveText(), /已保存/);

  // 2. 删除按钮进入与退出确认态时 textContent 与 aria-label 保持同步，并播报确认提示
  const beforeArm = await b.run('(() => { const el = document.querySelector(\'[data-del="p:t1/p2"]\'); return { text: el.textContent, label: el.getAttribute("aria-label") }; })()');
  assert.deepEqual(beforeArm, { text: '删除', label: '删除极限的 ε-δ 定义' });

  await b.run(click('[data-del="p:t1/p2"]'));
  const armed = await b.run('(() => { const el = document.querySelector(\'[data-del="p:t1/p2"]\'); return { text: el.textContent, label: el.getAttribute("aria-label") }; })()');
  assert.deepEqual(armed, { text: '确定删除', label: '确定删除极限的 ε-δ 定义' });
  assert.ok(armed.label.startsWith(armed.text), '确认态可见文案位于无障碍名称开头');
  await b.until('document.querySelector(\'.vl-a11y-live[data-vl-live="polite"]\')?.textContent.includes("再次点击确定删除")');
  assert.match(await liveText(), /再次点击确定删除极限的 ε-δ 定义/);

  // 点击别处取消确认态，textContent 与 aria-label 同步还原
  await b.run(click('h1'));
  const disarmed = await b.run('(() => { const el = document.querySelector(\'[data-del="p:t1/p2"]\'); return { text: el.textContent, label: el.getAttribute("aria-label") }; })()');
  assert.deepEqual(disarmed, { text: '删除', label: '删除极限的 ε-δ 定义' });

  // 3. 确认删除知识点后，焦点移至同节相邻知识点的首个档位按钮（不落到 [data-del]），并播报删除结果
  await b.run(click('[data-del="p:t1/p2"]'));
  await b.run(click('[data-del="p:t1/p2"]'));
  await b.until('document.querySelectorAll(".pt").length === 2');
  const afterDropFocus = await b.run('({ pt: document.activeElement?.getAttribute("data-pt"), lv: document.activeElement?.getAttribute("data-lv"), del: document.activeElement?.getAttribute("data-del") })');
  assert.equal(afterDropFocus.pt, 't1/p3', '删除知识点后聚焦相邻知识点');
  assert.ok(afterDropFocus.lv, '聚焦相邻知识点的档位按钮');
  assert.equal(afterDropFocus.del, null, '焦点不得落到删除按钮');
  await b.until('document.querySelector(\'.vl-a11y-live[data-vl-live="polite"]\')?.textContent.includes("已删除")');
  assert.match(await liveText(), /已删除「极限的 ε-δ 定义」/);

  // 4. 删除整节「物理」后，恢复按钮具有 aria-label="恢复物理" 且获得焦点；点击恢复后焦点安全降级且不落到任何 [data-del]
  await b.run(click('[data-del="s:物理"]'));
  const armedSubj = await b.run('(() => { const el = document.querySelector(\'[data-del="s:物理"]\'); return { text: el.textContent, label: el.getAttribute("aria-label") }; })()');
  assert.deepEqual(armedSubj, { text: '确定删除', label: '确定删除物理' });
  await b.run(click('[data-del="s:物理"]'));
  await b.until('document.querySelector(\'[data-restore="s:物理"]\')');
  assert.equal(await b.run('document.querySelector(\'[data-restore="s:物理"]\').getAttribute("aria-label")'), '恢复物理');
  assert.equal(await b.run('document.activeElement?.getAttribute("data-restore")'), 's:物理', '删除无知识点学科后聚焦新出现的恢复按钮');
  await b.until('document.querySelector(\'.vl-a11y-live[data-vl-live="polite"]\')?.textContent.includes("物理")');
  assert.match(await liveText(), /已删除「物理」/);

  await b.run(click('[data-restore="s:物理"]'));
  await b.until('!document.querySelector(\'[data-restore="s:物理"]\')');
  const afterRestoreFocus = await b.run('({ id: document.activeElement?.id, del: document.activeElement?.getAttribute("data-del") })');
  assert.equal(afterRestoreFocus.del, null, '恢复后焦点不得落到任何删除按钮');
  assert.equal(afterRestoreFocus.id, 'home', '无剩余恢复项且学科暂未重现时安全降级到 #home');
  await b.until('document.querySelector(\'.vl-a11y-live[data-vl-live="polite"]\')?.textContent.includes("下次整理时会再写")');
  assert.match(await liveText(), /好，下次整理时会再写/);
});

test('真浏览器里：回答下面的邀请看得见，点了开讲那个点的复述页', { skip: !CHROME }, async (t) => {
  const s = await serve(t);
  write(path.join(s.root, 't1', 'data', 'qa', 'q2.json'), { id: 'q2', q: '极限怎么用在导数里', at: iso(HOUR), blocks: [{ t: 'text', md: '导数就是差商的**极限**。' }], invite: { p: 'p2', name: '极限的 ε-δ 定义', qa: 'q1', at: iso(HOUR) } });
  const b = await browser(t);
  for (const w of [1280, 390]) {
    await b.open(s.base + '/t1/', w, 844);
    await b.until('document.querySelector(".inv")');
    assert.equal(await b.run('document.querySelector(".inv").textContent'), '用一两句话讲讲「极限的 ε-δ 定义」');
    await b.shot('invite-' + w);
  }
  await b.run(click('.inv'));
  await b.until('document.querySelector(".rt-head")');
  assert.match(await b.run('document.querySelector(".rt-head").textContent'), /复述「极限的 ε-δ 定义」/);
  await b.shot('invite-retell');
  // 导师追问以后：下面有「直接对答案」，接着问的输入框还在
  write(path.join(s.root, 't1', 'data', 'qa', 'r5.json'), { id: 'r5', q: '极限就是越来越靠近', at: iso(1000), thread: 'rt5', retell: { qa: 'q1' }, blocks: [{ t: 'text', ask: true, md: '那 0.9 也越来越靠近 1，它的极限就是 1 吗？' }] });
  await b.open(s.base + '/t1/#t=rt5', 390, 844);
  await b.until('document.querySelector("[data-reveal]")');
  assert.equal(await b.run('document.querySelector("[data-reveal]").textContent'), '直接对答案');
  assert.equal(await b.run('document.getElementById("ask-input").placeholder'), '接着讲');
  await b.shot('probe-390');
});
