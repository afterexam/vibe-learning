// 做梦写超字数：目标以上、上限以内直接收；再超只压超长的那几段，别的段照常写回；压不下来就照长的留，不截断、不放弃整轮
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVE_URL = pathToFileURL(path.join(REPO, 'serve.mjs')).href;

const sentences = (head, n) => { let s = head; for (let i = 1; s.length < n; i++) s += `第${i}个要点讲清楚了（项目 t1）。`; return s; };
const OLD_PROFILE = { at: '2026-01-01T00:00:00.000Z', mode: 'deep', from: ['t0'], general: '旧的习惯', subjects: { 物理: '旧的物理', 数学: '旧的数学' } };

let seq = 0;
// 问答项目 t1：能直接做项目梦的
function seedTopicForDream(root) {
  const dir = path.join(root, 't1');
  fs.mkdirSync(path.join(dir, 'data', 'qa'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'topic.json'), JSON.stringify({ slug: 't1', title: 't1', mode: 'deep', brief: '旧底稿' }));
  for (const id of ['q1', 'q2', 'q3']) fs.writeFileSync(path.join(dir, 'data', 'qa', id + '.json'), JSON.stringify({ id, q: '问', at: '2026-01-01T00:00:00.000Z', blocks: [{ t: 'text', md: '答' }] }));
  return dir;
}
// replies：假模型第 1、2、3… 次调用各回什么（对象或原文），用完了就一直回最后一个。返回写回后的画像、每次收到的提示词和日志
async function runGlobalDream(replies, { profile = OLD_PROFILE, topicDream = false } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-dream-over-'));
  const bin = path.join(tmp, 'bin');
  const root = path.join(tmp, 'home');
  const calls = path.join(tmp, 'calls');
  for (const d of [bin, root, calls]) fs.mkdirSync(d);
  fs.writeFileSync(path.join(tmp, 'replies.json'), JSON.stringify(replies.map((r) => (typeof r === 'string' ? r : JSON.stringify(r)))));
  fs.writeFileSync(path.join(bin, 'claude'), `#!/usr/bin/env node
const fs = require('node:fs');
const chunks = [];
process.stdin.on('data', (c) => chunks.push(c));
process.stdin.on('end', () => {
  const calls = ${JSON.stringify(calls)};
  const n = fs.readdirSync(calls).length;
  fs.writeFileSync(calls + '/' + String(n).padStart(3, '0'), Buffer.concat(chunks));
  const replies = JSON.parse(fs.readFileSync(${JSON.stringify(path.join(tmp, 'replies.json'))}, 'utf8'));
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: replies[Math.min(n, replies.length - 1)] }) + '\\n');
});
`, { mode: 0o755 });
  const file = path.join(root, 'learner-profile.json');
  if (profile) fs.writeFileSync(file, JSON.stringify(profile));
  const topicDir = topicDream ? seedTopicForDream(root) : '';
  if (!topicDream) for (const slug of ['t1', 't2']) {
    fs.mkdirSync(path.join(root, slug));
    fs.writeFileSync(path.join(root, slug, 'topic.json'), JSON.stringify({
      slug, title: slug, dream: { at: new Date().toISOString(), mode: 'deep', qaIds: [], digest: { subject: '数学', text: '小结 ' + slug } },
    }));
  }
  const env = { VIBE_LEARNING_HOME: root, VIBE_LEARNING_AGENT: 'claude', PATH: bin + path.delimiter + process.env.PATH };
  const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  const log = console.log;
  const logs = [];
  console.log = (...a) => logs.push(a.join(' '));
  try {
    const mod = await import(`${SERVE_URL}?dream_over=${++seq}`);
    if (topicDream) await mod.topicDream(topicDir);
    else await mod.dreamTick();
    return {
      topic: topicDream ? JSON.parse(fs.readFileSync(path.join(topicDir, 'topic.json'), 'utf8')) : null,
      learner: mod.servedTopic({ slug: 't1', learner: '学习者', dream: { digest: { subject: '数学', text: '' } } }).learner,
      profile: fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null,
      prompts: fs.readdirSync(calls).sort().map((f) => fs.readFileSync(path.join(calls, f), 'utf8')),
      logs: logs.join('\n'),
    };
  } finally {
    console.log = log;
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

test('目标以上、上限以内（一科 955 字、general 880 字）：一次通过，不重写不压缩，存下来和提问时带上的都是完整的', async () => {
  const math = sentences('数学原文。', 955).slice(0, 954) + '尾';
  const general = sentences('习惯原文。', 880).slice(0, 879) + '尾';
  assert.equal(math.length, 955);
  const r = await runGlobalDream([{ general, subjects: { 物理: '新的物理', 数学: math } }]);
  assert.equal(r.prompts.length, 1);
  assert.equal(r.profile.general, general);
  assert.deepEqual(r.profile.subjects, { 物理: '新的物理', 数学: math });
  assert.ok(r.learner.includes(general) && r.learner.includes(math), '提问时带的画像没被旧上限截断');
  assert.match(r.logs, /总梦写好了.*general 880 字.*数学 955 字.*没压缩/);
  assert.ok(!r.logs.includes('数学原文'), '日志只记字数，不记内容');
});

test('一科超过 1200：只拿这一科去压，别的段原样写回', async () => {
  const long = sentences('数学原文。', 1300);
  const short = sentences('数学压过的。', 800);
  const r = await runGlobalDream([
    { general: '新的习惯', subjects: { 物理: '新的物理', 数学: long } },
    // 压缩时顺手改了没让它动的段：不采用
    { general: '不该采用的习惯', subjects: { 数学: short, 物理: '不该采用的物理' } },
  ]);
  assert.equal(r.prompts.length, 2);
  assert.ok(r.prompts[1].includes(long), '压缩的提示词要带上超长的原文');
  assert.ok(!r.prompts[1].includes('新的物理') && !r.prompts[1].includes('新的习惯'), '没超长的段不用再发一遍');
  assert.equal(r.profile.general, '新的习惯');
  assert.deepEqual(r.profile.subjects, { 物理: '新的物理', 数学: short });
  assert.deepEqual(r.profile.prev, OLD_PROFILE);
  assert.match(r.logs, /总梦写好了.*压缩过/);
});

test('压两次还超：留最短的那一版，不截断，整轮照常写回，提问时也完整带上', async () => {
  const shorter = sentences('数学第一次压。', 1230);
  const r = await runGlobalDream([
    { general: '新的习惯', subjects: { 物理: '新的物理', 数学: sentences('数学原文。', 1500) } },
    { subjects: { 数学: shorter } },
    { subjects: { 数学: sentences('数学第二次反而更长。', 1300) } },
  ]);
  assert.equal(r.prompts.length, 3);
  assert.equal(r.profile.general, '新的习惯');
  assert.deepEqual(r.profile.subjects, { 物理: '新的物理', 数学: shorter });
  assert.ok(r.learner.includes(shorter));
  assert.match(r.logs, /总梦写好了.*压缩过但还超/);
  assert.notEqual(r.profile.at, OLD_PROFILE.at, '写回了，下一轮不会十分钟后又从头再来');
});

test('general 和一科都超长，分两次压好', async () => {
  const g = sentences('习惯压过的。', 600);
  const m = sentences('数学压过的。', 800);
  const r = await runGlobalDream([
    { general: sentences('习惯原文。', 1000), subjects: { 物理: '新的物理', 数学: sentences('数学原文。', 1400) } },
    { general: g, subjects: { 数学: sentences('数学原文。', 1300) } },
    { subjects: { 数学: m } },
  ]);
  assert.equal(r.prompts.length, 3);
  assert.equal(r.profile.general, g);
  assert.deepEqual(r.profile.subjects, { 物理: '新的物理', 数学: m });
});

test('压缩时几乎什么都没留、或回的不是 JSON：不采用，留原文', async () => {
  const long = sentences('数学原文。', 1300);
  for (const bad of [{ subjects: { 数学: '略' } }, '我压不了']) {
    const r = await runGlobalDream([{ general: '新的习惯', subjects: { 数学: long } }, bad]);
    assert.equal(r.profile.subjects.数学, long);
  }
});

test('整份就不能用（不是 JSON、缺 general）：还是放弃，画像原样不动', async () => {
  for (const bad of ['我想不出来', { subjects: { 数学: '有内容' } }]) {
    const r = await runGlobalDream([bad]);
    assert.equal(r.prompts.length, 2);
    assert.deepEqual(r.profile, OLD_PROFILE);
  }
});

test('项目小结：450 字以内一次通过；再超只压小结，底稿不重写', async () => {
  const base = { brief: '新底稿全文', starters: ['接着问？'], scope: '范围' };
  const ok = sentences('小结。', 400);
  const a = await runGlobalDream([{ ...base, digest: { subject: '数学', text: ok } }], { topicDream: true });
  assert.equal(a.prompts.length, 1);
  assert.equal(a.topic.dream.digest.text, ok);
  assert.match(a.logs, new RegExp('项目梦写好了.*digest ' + ok.length + ' 字.*没压缩'));

  const short = sentences('压过的小结。', 280);
  const b = await runGlobalDream([{ ...base, digest: { subject: '数学', text: sentences('小结。', 500) } }, { digest: { text: short } }], { topicDream: true });
  assert.equal(b.prompts.length, 2);
  assert.ok(!b.prompts[1].includes('新底稿全文'));
  assert.equal(b.topic.brief, '新底稿全文');
  assert.deepEqual(b.topic.dream.digest, { subject: '数学', text: short });
});
