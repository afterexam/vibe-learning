// 做梦看他到底懂没懂：提问里的信号进材料；分三档，「已掌握」要复述讲对过；旧数据里讲过就算的「已掌握」当大概懂用
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVE_URL = pathToFileURL(path.join(REPO, 'serve.mjs')).href;
const HOUR = 3600000;
const iso = (ms) => new Date(ms).toISOString();
const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const write = (f, o) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(o)); };
const OUT = { brief: '新底稿', starters: ['接着问？'], scope: '范围', digest: { subject: '数学', text: '小结（qa: q1）' } };

let seq = 0;
async function sandbox(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-dream-level-'));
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
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: typeof v === 'string' ? v : JSON.stringify(v) }) + '\\n');
});
`, { mode: 0o755 });
  const env = { VIBE_LEARNING_HOME: root, VIBE_LEARNING_AGENT: 'claude', PATH: bin + path.delimiter + process.env.PATH };
  const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  const log = console.log;
  const logs = [];
  console.log = (...a) => logs.push(a.join(' '));
  t.after(() => {
    console.log = log;
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const dir = path.join(root, 't1');
  const box = {
    root, dir, logs,
    mod: await import(`${SERVE_URL}?dream_level=${++seq}`),
    reply: (topic, global = { general: '习惯', subjects: { 数学: '数学画像' } }) => fs.writeFileSync(replyFile, JSON.stringify({ topic: typeof topic === 'string' ? topic : { ...OUT, ...topic }, global })),
    prompts: () => fs.readdirSync(calls).sort().map((f) => fs.readFileSync(path.join(calls, f), 'utf8')),
    topic: () => read(path.join(dir, 'topic.json')),
    seed: (o = {}, slug = 't1') => write(path.join(root, slug, 'topic.json'), { slug, title: slug, mode: 'deep', learner: '学习者', brief: '旧底稿', ...o }),
    qa: (id, hoursAgo, o = {}) => write(path.join(dir, 'data', 'qa', id + '.json'), { id, q: '问' + id, at: iso(Date.now() - hoursAgo * HOUR), blocks: [{ t: 'text', md: '答' + id }], ...o }),
    vote: (answerId, vote, o = {}) => fs.appendFileSync(path.join(root, 'feedback.jsonl'), JSON.stringify({ ts: iso(Date.now()), slug: 't1', answerId, vote, kind: 'vote', ...o }) + '\n'),
    dream: () => box.mod.topicDream(dir),
    // 学习页走异步那个，别的接口走同步那个，两个要一样
    async served() {
      const o = box.mod.servedTopic(box.topic(), dir);
      if (box.mod.servedTopicAsync) assert.deepEqual(await box.mod.servedTopicAsync(box.topic(), dir), o);
      return o;
    },
    level: (name) => box.topic().dream.points.find((p) => p.name === name)?.level,
  };
  box.reply({});
  return box;
}
const headOf = (p, id) => p.split('\n').find((l) => l.startsWith('### 问答 ' + id)) || '';
// q1 平常问；n1、n2 选中 q1 里一段来问、又追问；r1 复述 q1，r2 是复述页里接着说的
function seedAsks(box) {
  box.seed();
  box.qa('q1', 50, { q: '什么是导数' });
  box.qa('n1', 49, { q: '这是啥', thread: 'note1', anchor: { qa: 'q1', start: 0, end: 4, text: '瞬时变化率' } });
  box.qa('n2', 48, { q: '还是没懂，换个说法', thread: 'note1' });
  box.qa('r1', 47, { q: '导数就是一直放大看到的斜率', thread: 'rt1', retell: { qa: 'q1' }, blocks: [{ t: 'text', md: '讲对了核心意思' }] });
  box.qa('r2', 46, { q: '再讲一遍', thread: 'rt1' });
}

test('材料里写明每个问答是怎么问出来的：选中追问、第几次、复述、踩和原因', async (t) => {
  const box = await sandbox(t);
  seedAsks(box);
  box.vote('q1', 'up');
  box.vote('q1', 'down');
  box.vote('q1', 'down', { kind: 'reason', reason: '图看不清' });
  box.vote('n1', 'down');
  box.vote('n1', null);
  box.vote('q1', 'up', { slug: 'other' });
  await box.dream();
  const [p] = box.prompts();
  assert.match(headOf(p, 'q1'), /他点了踩，原因：图看不清/);
  assert.match(headOf(p, 'n1'), /问答 q1「什么是导数」的回答里选中「瞬时变化率」来问/);
  assert.ok(!headOf(p, 'n1').includes('踩'), '取消了的不算');
  assert.match(headOf(p, 'n2'), /接着追问选中的「瞬时变化率」，第 2 次/);
  assert.match(headOf(p, 'r1'), /他在复述：问答 q1/);
  assert.match(headOf(p, 'r2'), /在复述页里接着说的/);
  assert.ok(!box.logs.join('\n').includes('图看不清'), '踩的原因不进日志');
});

test('「已掌握」要有复述讲对的依据，只凭提问最多到「大概懂」', async (t) => {
  const box = await sandbox(t);
  seedAsks(box);
  box.reply({ points: [
    { name: '导数', level: '已掌握', why: '复述讲对了', retell: '对', qa: ['q1', 'r1'] },
    { name: '极限', level: '已掌握', why: '接着问得更深', qa: ['q1', 'n1'] },
    { name: '切线', level: '已掌握', why: '说是复述过', retell: '对', qa: ['n2', '不存在的'] },
    { name: '连续', level: '已掌握', why: '讲偏了', retell: '偏', stuck: '和可导弄反了', qa: ['r2'] },
    { name: '微分', level: '乱写的', qa: ['q1'] },
  ] });
  await box.dream();
  assert.equal(box.level('导数'), '已掌握');
  for (const n of ['极限', '切线', '连续']) assert.equal(box.level(n), '大概懂', n);
  assert.equal(box.level('微分'), '讲过');
  const ps = box.topic().dream.points;
  assert.deepEqual(ps.find((x) => x.name === '切线').qa, ['n2'], '编出来的依据不留');
  assert.deepEqual(ps.find((x) => x.name === '导数').signs, ['复述']);
  assert.match(box.logs.join('\n'), /讲过 1，大概懂 3，已掌握 1，没有复述依据、改成大概懂的 3 个/);
  assert.ok(!box.logs.join('\n').includes('弄反'), '日志只记个数');

  const s = await box.served();
  assert.match(s.learner, /已掌握（[^）]*）：导数\n/);
  assert.match(s.learner, /大概懂（[^）]*一句话带过，别整个跳过）：极限、切线、连续\n/);
  assert.match(s.learner, /连续：和可导弄反了/);
  assert.deepEqual(Object.keys(s.dream).sort(), ['at', 'digest', 'mode', 'qaCount'], '清单、依据这些内部记录不发给页面');
  assert.ok(!s.learner.includes('r1'), '不带问答 id');
});

test('下一次做梦：没提到的点原样留着，按 id 改；看得到以前问过什么、后来点的赞踩', async (t) => {
  const box = await sandbox(t);
  seedAsks(box);
  box.reply({ points: [{ name: '导数', level: '已掌握', retell: '对', qa: ['r1'] }, { name: '极限', level: '大概懂', qa: ['q1'] }] });
  await box.dream();
  box.vote('n2', 'down', { ts: iso(Date.now() + 1000), kind: 'reason', reason: '看不懂' });
  box.qa('q9', 1, { q: '极限到底是啥' });
  box.reply({ points: [{ id: 'p2', name: '函数极限', level: '讲过', stuck: '说不清靠近', again: true, qa: ['q9'] }] });
  await box.dream();
  const p = box.prompts()[1];
  assert.match(p, /- p1 导数：已掌握（复述对了）\n- p2 极限：大概懂/);
  assert.match(p, /- r1（[\d-]+）导数就是一直放大看到的斜率（复述）/);
  assert.match(p, /- n1（[\d-]+）这是啥（选中「瞬时变化率」问的）/);
  assert.match(p, /对以前的回答点的赞和踩】\n- 问答 n2「还是没懂，换个说法」：他点了踩，原因：看不懂/);
  assert.equal(headOf(p, 'r1'), '', '读过的不再读');
  const ps = box.topic().dream.points;
  assert.deepEqual(ps.map((x) => [x.id, x.name, x.level]), [['p1', '导数', '已掌握'], ['p2', '函数极限', '讲过']]);
  assert.deepEqual(ps[1].qa, ['q1', 'q9']);
  assert.deepEqual(ps[1].signs, ['反复问']);

  // 模型漏写 points：不丢清单，也不把整份当坏的
  box.qa('q10', 1);
  box.reply({});
  await box.dream();
  assert.equal(box.prompts().length, 3);
  assert.deepEqual(box.topic().dream.points, ps);
});

test('旧底稿、旧画像里讲过就算的「已掌握」：还没重新做梦时，提问就当大概懂用，文件不动', async (t) => {
  const box = await sandbox(t);
  box.seed({ brief: '导数：已掌握，别再从头讲', dream: { at: iso(Date.now() - 100 * HOUR), mode: 'deep', qaIds: ['q1', 'r1'], left: 0, digest: { subject: '数学', text: '已掌握导数' } } });
  const prof = { at: iso(Date.now() - 100 * HOUR), general: '喜欢例子', subjects: { 数学: '已掌握导数' } };
  write(path.join(box.root, 'learner-profile.json'), prof);
  const s = await box.served();
  assert.match(s.learner, /这份是旧的[^\n]*当成大概懂[\s\S]*学习习惯：喜欢例子[\s\S]*底稿里写的「已掌握」[^\n]*别整个跳过/);
  assert.equal(s.brief, '导数：已掌握，别再从头讲');
  assert.deepEqual(read(path.join(box.root, 'learner-profile.json')), prof);

  // 重新做梦：读过的复述再读一遍，讲对过的不会因为换了规矩就丢掉
  box.qa('q1', 200);
  box.qa('r1', 199, { q: '导数是斜率', thread: 'rt1', retell: { qa: 'q1' } });
  for (const id of ['a', 'b', 'c']) box.qa(id, 5);
  box.reply({ points: [{ name: '导数', level: '已掌握', retell: '对', qa: ['r1'] }] });
  await box.dream();
  const [p] = box.prompts();
  assert.match(headOf(p, 'r1'), /他在复述/);
  assert.equal(headOf(p, 'q1'), '');
  assert.equal(box.level('导数'), '已掌握');
  assert.ok(!(await box.served()).learner.includes('底稿里写的「已掌握」'), '重写过就不用再提醒');
});

test('还没做过梦的项目、没有这些字段的旧问答：照常能用，不多带东西', async (t) => {
  const box = await sandbox(t);
  box.seed();
  assert.equal((await box.served()).learner, '学习者');
  box.qa('q1', 5);
  assert.equal(await box.dream(), true);
  assert.equal(headOf(box.prompts()[0], 'q1'), '### 问答 q1');
  assert.deepEqual(box.topic().dream.points, []);
  assert.equal((await box.served()).learner, '学习者');
});

test('总梦：带上每个点懂到哪，旧画像注明要降档，写回以后就算新的', async (t) => {
  const box = await sandbox(t);
  const dream = (points, h) => ({ at: iso(Date.now() - h * HOUR), mode: 'deep', qaIds: [], left: 0, digest: { subject: '数学', text: '小结' }, ...(points ? { points } : {}) });
  box.seed({ dream: dream([{ id: 'p1', name: '导数', level: '已掌握', retell: '对', signs: ['复述'], qa: ['r1'] }, { id: 'p2', name: '极限', level: '大概懂', stuck: '说不清靠近', qa: ['q1'] }], 30) });
  box.seed({ dream: dream(null, 30) }, 't2');
  write(path.join(box.root, 'learner-profile.json'), { at: iso(Date.now() - 200 * HOUR), general: '习惯', subjects: { 数学: '已掌握一切' } });
  await box.mod.dreamTick();
  const p = box.prompts().at(-1);
  assert.match(p, /懂到哪：已掌握：导数；大概懂：极限；卡在：极限（说不清靠近）；重点（他专门复述过的）：导数/);
  assert.match(p, /【现在的画像】（旧版本写的[^\n]*改成「大概懂」/);
  assert.equal(read(path.join(box.root, 'learner-profile.json')).v, 2);
  assert.ok(!(await box.served()).learner.includes('这份是旧的'));
});

test('输出不能用时，日志只写多少字，不写内容', async (t) => {
  const box = await sandbox(t);
  seedAsks(box);
  box.reply('他把导数和极限弄反了，写不出 JSON');
  await box.dream();
  const logs = box.logs.join('\n');
  assert.match(logs, /次不能用/);
  assert.ok(!logs.includes('弄反'));
});
