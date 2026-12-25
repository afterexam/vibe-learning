// 做梦不丢东西、不反复烧额度：没读到的问答留到下一轮；没被总梦用上的小结留着；失败后隔得越来越久再试，重启也记得
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVE_URL = pathToFileURL(path.join(REPO, 'serve.mjs')).href;
const HOUR = 3600000;
const T0 = Date.now();
const iso = (ms) => new Date(ms).toISOString();
const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const write = (f, o) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(o)); };

let seq = 0;
// 一个临时数据目录 + 假模型。reply(n, prompt) 之类的变化靠改 reply.json：{ topic, global }，值是对象或原文
async function sandbox(t, extraEnv = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-dream-loss-'));
  const root = path.join(tmp, 'home');
  const bin = path.join(tmp, 'bin');
  const calls = path.join(tmp, 'calls');
  for (const d of [root, bin, calls]) fs.mkdirSync(d);
  const replyFile = path.join(tmp, 'reply.json');
  fs.writeFileSync(path.join(bin, 'claude'), `#!/usr/bin/env node
const fs = require('node:fs');
const chunks = [];
process.stdin.on('data', (c) => chunks.push(c));
process.stdin.on('end', () => {
  const p = Buffer.concat(chunks).toString('utf8');
  const calls = ${JSON.stringify(calls)};
  fs.writeFileSync(calls + '/' + String(fs.readdirSync(calls).length).padStart(3, '0'), p);
  const r = JSON.parse(fs.readFileSync(${JSON.stringify(replyFile)}, 'utf8'));
  const v = p.includes('【新的项目小结】') ? r.global : r.topic;
  const state = ${JSON.stringify(path.join(root, '_dream-state.json'))};
  if (fs.existsSync(state)) fs.copyFileSync(state, ${JSON.stringify(path.join(tmp, 'state-while-running.json'))});
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: typeof v === 'string' ? v : JSON.stringify(v) }) + '\\n');
});
`, { mode: 0o755 });
  const env = { VIBE_LEARNING_HOME: root, VIBE_LEARNING_AGENT: 'claude', PATH: bin + path.delimiter + process.env.PATH, ...extraEnv };
  const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  const realNow = Date.now;
  const log = console.log;
  const logs = [];
  console.log = (...a) => logs.push(a.join(' '));
  t.after(() => {
    Date.now = realNow;
    console.log = log;
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const box = {
    root, logs, tmp,
    now: T0,
    mod: null,
    // 重启服务：内存里的东西全丢，只剩盘上的
    async restart() { box.mod = await import(`${SERVE_URL}?dream_loss=${++seq}`); },
    reply(o) { fs.writeFileSync(replyFile, JSON.stringify({ topic: topicReply('小结'), global: { general: '习惯', subjects: { 数学: '数学画像' } }, ...o })); },
    prompts() { return fs.readdirSync(calls).sort().map((f) => fs.readFileSync(path.join(calls, f), 'utf8')); },
    pass(ms) { box.now += ms; },
    topic(slug = 't1') { return read(path.join(root, slug, 'topic.json')); },
    profile() { const f = path.join(root, 'learner-profile.json'); return fs.existsSync(f) ? read(f) : null; },
    gate(slug = 't1') { return box.mod.topicDreamGate(path.join(root, slug)); },
    qa(id, text, hoursAgo, slug = 't1') {
      const f = path.join(root, slug, 'data', 'qa', id + '.json');
      const at = T0 - hoursAgo * HOUR;
      write(f, { id, q: '问' + id, at: iso(at), blocks: [{ t: 'text', md: text }] });
      fs.utimesSync(f, new Date(at), new Date(at));
    },
    seed(slug, o = {}) { write(path.join(root, slug, 'topic.json'), { slug, title: slug, mode: 'deep', brief: '旧底稿', ...o }); },
  };
  Date.now = () => box.now;
  // new Date() 不经过 Date.now，跟着拨一下
  const RealDate = Date;
  globalThis.Date = class extends RealDate { constructor(...a) { super(...(a.length ? a : [box.now])); } static now() { return box.now; } };
  t.after(() => { globalThis.Date = RealDate; });
  box.reply({});
  await box.restart();
  return box;
}
const topicReply = (text) => ({ brief: '新底稿', starters: ['接着问？'], scope: '范围', digest: { subject: '数学', text } });
const long = (id, n = 12000) => (id + '开头。').padEnd(n - 10, '字') + id + '结尾。';
const hasAll = (p, id) => p.includes(id + '开头。') && p.includes(id + '结尾。');

test('一次读不完的问答：没读到的不算读过，从早到晚一批批读完，之后回到平常的间隔', async (t) => {
  const box = await sandbox(t);
  box.seed('t1');
  for (let i = 1; i <= 5; i++) box.qa('q' + i, long('q' + i), 100 - i);

  assert.equal(await box.gate(), true);
  await box.mod.dreamTick();
  let [p] = box.prompts();
  assert.deepEqual([1, 2, 3, 4, 5].filter((i) => hasAll(p, 'q' + i)), [1, 2], '先读最早的，装不下的留着');
  assert.deepEqual(box.topic().dream.qaIds, ['q1', 'q2']);
  assert.match(box.logs.join('\n'), /还剩 3 个/);

  // 不会十分钟后就接着跑，也不用等满 24 小时
  box.pass(10 * 60000);
  await box.mod.dreamTick();
  assert.equal(box.prompts().length, 1);
  box.pass(HOUR);
  await box.mod.dreamTick();
  assert.deepEqual(box.topic().dream.qaIds, ['q1', 'q2', 'q3', 'q4']);
  // 只剩 1 个，不够平常要的 3 个，也读完；重启也接得上
  box.pass(HOUR + 1);
  await box.restart();
  await box.mod.dreamTick();
  const all = box.prompts();
  assert.equal(all.length, 3);
  assert.ok(hasAll(all[1], 'q3') && hasAll(all[1], 'q4') && hasAll(all[2], 'q5'));
  assert.ok(!hasAll(all[2], 'q1'), '读过的不再读');
  assert.deepEqual(box.topic().dream.qaIds, ['q1', 'q2', 'q3', 'q4', 'q5']);
  box.pass(HOUR + 1);
  assert.equal(await box.gate(), '离上次梦不到 24 小时');
  box.pass(24 * HOUR);
  assert.equal(await box.gate(), '');
});

test('一个问答就超过一次能读的量：分几次读完，读完才算读过', async (t) => {
  const box = await sandbox(t, { VIBE_LEARNING_DREAM_MIN_QA: '1' });
  box.seed('t1');
  const marks = Array.from({ length: 70 }, (_, i) => `【第${i}段】`);
  box.qa('big', marks.map((m) => m.padEnd(1000, '字')).join(''), 50);
  box.qa('small', '小问答的答案', 49);
  await box.mod.dreamTick();
  assert.deepEqual(box.topic().dream.qaIds, []);
  for (let i = 0; i < 2; i++) { box.pass(HOUR + 1); await box.mod.dreamTick(); }
  const all = box.prompts();
  assert.equal(all.length, 3);
  for (const p of all) assert.ok(p.length < 60000);
  const joined = all.map((p) => p.slice(p.indexOf('【还没消化的问答】'))).join('');
  assert.deepEqual(marks.filter((m) => !joined.includes(m)), [], '每一段都读到');
  assert.ok(all[2].includes('小问答的答案'), '读完大的，剩下的地方接着放后面的');
  assert.deepEqual(box.topic().dream.qaIds, ['big', 'small']);
});

test('旧版本误标成读过的：项目再有新问答时先读新的，再补读漏掉的，标明是旧的', async (t) => {
  const box = await sandbox(t);
  for (let i = 1; i <= 5; i++) box.qa('o' + i, long('o' + i), 200 - i);
  // 旧版本从最新的往回读 3 万字（o5、o4），五个都记成读过
  box.seed('t1', { dream: { at: iso(T0 - 100 * HOUR), mode: 'deep', qaCount: 5, qaIds: ['o1', 'o2', 'o3', 'o4', 'o5'], digest: { subject: '数学', text: '旧小结' } } });
  assert.equal(await box.gate(), '', '没有新问答就不为补读单独花额度');
  for (let i = 1; i <= 3; i++) box.qa('n' + i, long('n' + i, 5000), 50 - i);
  await box.mod.dreamTick();
  const first = box.prompts()[0];
  for (const id of ['n1', 'n2', 'n3', 'o1']) assert.ok(hasAll(first, id), id);
  assert.ok(first.indexOf('n3开头') < first.indexOf('o1开头'));
  assert.match(first, /### 问答 o1（补读）/);
  assert.doesNotMatch(first, /### 问答 n1（补读）/);
  box.pass(HOUR + 1);
  await box.mod.dreamTick();
  const second = box.prompts().at(-1);
  assert.ok(hasAll(second, 'o2') && hasAll(second, 'o3'));
  assert.match(second, /### 问答 o2（补读）/);
  assert.ok(!hasAll(first + second, 'o4') && !hasAll(first + second, 'o5'), '当时读到的不重读');
  assert.deepEqual([...box.topic().dream.qaIds].sort(), ['n1', 'n2', 'n3', 'o1', 'o2', 'o3', 'o4', 'o5']);
  box.pass(24 * HOUR);
  assert.equal(await box.gate(), '', '补过一次就不再补');
});

test('小结没被总梦用上就留着：总梦一次全拿到，用掉的才清', async (t) => {
  const box = await sandbox(t);
  box.seed('t1');
  const round = async (k, text) => {
    for (let i = 0; i < 3; i++) box.qa(`r${k}_${i}`, '答', 90 - k * 10 - i);
    box.reply({ topic: topicReply(text) });
    await box.mod.dreamTick();
    box.pass(24 * HOUR + 1);
  };
  await round(1, '第一份小结');
  await round(2, '第二份小结');
  assert.equal(box.profile(), null, '单个项目才两天，总梦还没跑');
  // 另一个项目也有了小结，凑够两个
  box.seed('t2', { dream: { at: iso(box.now - HOUR), mode: 'deep', qaIds: [], digest: { subject: '物理', text: '物理小结' } } });
  await round(3, '第三份小结');
  const g = box.prompts().filter((p) => p.includes('【新的项目小结】'));
  assert.equal(g.length, 1);
  const at = ['第一份小结', '第二份小结', '第三份小结', '物理小结'].map((s) => g[0].indexOf(s));
  assert.ok(at.every((x) => x > 0), '没用上的小结都要进总梦：' + at);
  assert.ok(at[0] < at[1] && at[1] < at[2], '同一个项目从早到晚');
  assert.deepEqual(box.profile().from, ['t1', 't2']);
  // 用掉的不再带第二次
  await round(4, '第四份小结');
  assert.ok(!JSON.stringify(box.topic().dream).includes('第二份小结'));
  assert.equal(box.topic().dream.digest.text, '第四份小结');
});

test('只学一个项目：小结等满 3 天总梦也跑，跑完重新等', async (t) => {
  const box = await sandbox(t);
  box.seed('t1', { dream: { at: iso(T0), mode: 'deep', qaIds: [], digest: { subject: '数学', text: '唯一的小结' } } });
  await box.mod.dreamTick();
  box.pass(71 * HOUR);
  await box.mod.dreamTick();
  assert.equal(box.prompts().length, 0);
  box.pass(HOUR);
  await box.mod.dreamTick();
  assert.equal(box.prompts().length, 1);
  assert.equal(box.profile().general, '习惯');
  box.pass(240 * HOUR);
  await box.mod.dreamTick();
  assert.equal(box.prompts().length, 1, '没有新小结就不再跑');
});

test('总梦失败：1、4、16、24、24 小时后再试，重启也记得，有新小结也不提前；做成就清零', async (t) => {
  const box = await sandbox(t);
  const digest = (text) => ({ at: iso(box.now), mode: 'deep', qaIds: [], digest: { subject: '数学', text } });
  for (const s of ['t1', 't2']) box.seed(s, { dream: digest('小结' + s) });
  box.reply({ global: '我想不出来' });
  let calls = 0;
  for (const h of [1, 4, 16, 24, 24]) {
    await box.mod.dreamTick();
    calls += 2;
    assert.equal(box.prompts().length, calls, h + ' 小时那次该试');
    box.seed('t3', { dream: digest('新小结') });
    box.pass(h * HOUR - 60000);
    await box.restart();
    await box.mod.dreamTick();
    await box.mod.dreamTick();
    assert.equal(box.prompts().length, calls, `不到 ${h} 小时不该试`);
    box.pass(60000);
  }
  assert.equal(box.profile(), null);
  assert.equal(box.logs.filter((l) => l.includes('总梦跳过 连着 2 次没做成，4 小时后再试')).length, 1);
  box.reply({});
  await box.mod.dreamTick();
  assert.equal(box.profile().general, '习惯');
  // 清零：下次失败又从 1 小时开始
  box.pass(24 * HOUR + 1);
  for (const s of ['t1', 't2']) box.seed(s, { dream: digest('又一份' + s) });
  box.pass(1);
  box.reply({ global: '坏的' });
  const before = box.prompts().length;
  await box.mod.dreamTick();
  box.pass(HOUR);
  await box.mod.dreamTick();
  assert.equal(box.prompts().length, before + 4);
});

test('项目梦失败：只停这个项目，topic.json 一个字不动；开跑就记一笔，中途被重启也不会马上重来', async (t) => {
  const box = await sandbox(t);
  for (const s of ['t1', 't2']) { box.seed(s); for (let i = 0; i < 3; i++) box.qa('q' + i, '答', 50 - i, s); }
  const before = fs.readFileSync(path.join(box.root, 't1', 'topic.json'), 'utf8');
  box.reply({ topic: '坏的' });
  await box.mod.dreamTick();
  assert.equal(box.prompts().length, 4);
  assert.ok(fs.existsSync(path.join(box.tmp, 'state-while-running.json')), '模型还在跑的时候盘上已经记着');
  assert.equal(fs.readFileSync(path.join(box.root, 't1', 'topic.json'), 'utf8'), before);
  box.pass(10 * 60000);
  box.qa('q9', '答', 2);
  await box.restart();
  await box.mod.dreamTick();
  assert.equal(box.prompts().length, 4, '十分钟后不重跑，有新问答也不提前');
  assert.equal(await box.gate(), '连着 1 次没做成，1 小时后再试');
  box.pass(HOUR);
  box.reply({});
  fs.rmSync(path.join(box.root, 't2'), { recursive: true });
  await box.mod.dreamTick();
  assert.deepEqual(box.topic().dream.qaIds, ['q0', 'q1', 'q2', 'q9']);
  assert.deepEqual(read(path.join(box.root, '_dream-state.json')), { fails: {} }, '做成的、删掉的项目都不留');
});

test('失败记录坏了：当没有，照常做梦', async (t) => {
  const box = await sandbox(t);
  box.seed('t1');
  for (let i = 0; i < 3; i++) box.qa('q' + i, '答', 50 - i);
  for (const bad of ['{坏的', '[]', '{"fails":[1]}', '{"fails":{"t1":"x"}}']) {
    fs.writeFileSync(path.join(box.root, '_dream-state.json'), bad);
    await box.restart();
    assert.equal(await box.gate(), true, bad);
  }
});

test('发给页面的项目不带做梦的内部记录', async (t) => {
  const box = await sandbox(t);
  box.seed('t1');
  for (let i = 1; i <= 4; i++) box.qa('q' + i, long('q' + i, 29000), 100 - i);
  await box.mod.dreamTick();
  box.pass(HOUR + 1);
  await box.mod.dreamTick();
  assert.ok(Object.keys(box.topic().dream).length > 5, '盘上有内部记录');
  assert.deepEqual(Object.keys(box.mod.servedTopic(box.topic()).dream).sort(), ['at', 'digest', 'mode', 'qaCount']);
  assert.ok(!('dream' in box.mod.servedTopic({ slug: 'x' })));
});
