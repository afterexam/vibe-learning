// 回归：Prompt 深度意图路由、answer-spec.md 图简文详分层规范、answer-repair.mjs 深度模式保留细节迁移与 serve.mjs 透传
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { repairAnswer, buildBlockRepairPrompt } from '../answer-repair.mjs';
import { validateAnswer } from '../visual-validator.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HTML = fs.readFileSync(path.join(REPO, 'template.html'), 'utf8');
const SPEC = fs.readFileSync(path.join(REPO, 'answer-spec.md'), 'utf8');
const SERVE = path.join(REPO, 'serve.mjs');
const QUESTIONS = JSON.parse(fs.readFileSync(path.join(REPO, 'eval', 'questions.json'), 'utf8'));

function sliceHtml(startMarker, endMarker) {
  const s = HTML.indexOf(startMarker);
  const e = HTML.indexOf(endMarker, s);
  assert.ok(s >= 0 && e > s, `Failed to slice template.html from ${startMarker} to ${endMarker}`);
  return HTML.slice(s, e);
}

function loadPromptHelpers({ retellThreads = new Set() } = {}) {
  const arr = (v) => (Array.isArray(v) ? v : []);
  const str = (v) => typeof v === 'string' && v.trim();
  const KINDS = { draw: '图', steps: '一步步的图', compare: '对比', formula: '公式' };
  const answerSrc = sliceHtml('// 回答的字：', 'function anchorOf(t)');
  const gistSrc = sliceHtml('// ---------- 给 Claude 的材料 ----------', '// 一页是怎么一路长出来的');
  const buildPromptSrc = sliceHtml('function buildPrompt(', '// ---------- 问 ----------');

  const TOPIC = { title: '推荐系统架构', learner: '工程师', scope: '召回与排序', brief: '底稿内容', sources: [] };
  const SPEC_PLAIN = SPEC.replace(/\n## 复述\n[\s\S]*?(?=\n## |$)/, '');
  const pageQAs = () => [];
  const isLesson = () => false;
  const chainTo = () => [];
  const retellOf = (t) => (retellThreads.has(t) ? { qa: 'q0' } : null);
  const pathTo = () => [];
  const courseBrief = () => '';
  const retellBrief = () => '【这是一页复述】';
  const probeBrief = () => '';
  const pageLabel = () => '';
  const leafOf = () => null;
  const LEAVES = () => [];
  const askWithSel = (q) => q;
  const anchorOf = () => null;

  return new Function(
    'arr', 'str', 'KINDS', 'TOPIC', 'SPEC', 'SPEC_PLAIN',
    'pageQAs', 'isLesson', 'chainTo', 'retellOf', 'pathTo',
    'courseBrief', 'retellBrief', 'probeBrief', 'pageLabel',
    'leafOf', 'LEAVES', 'askWithSel', 'anchorOf',
    `${answerSrc}\n${gistSrc}\n${buildPromptSrc}\nreturn { buildPrompt, detectDetailIntent };`,
  )(
    arr, str, KINDS, TOPIC, SPEC, SPEC_PLAIN,
    pageQAs, isLesson, chainTo, retellOf, pathTo,
    courseBrief, retellBrief, probeBrief, pageLabel,
    leafOf, LEAVES, askWithSel, anchorOf,
  );
}

test('detectDetailIntent and buildPrompt route explicit detail queries into 图简文详 mode while keeping routine queries concise', () => {
  const { buildPrompt, detectDetailIntent } = loadPromptHelpers();

  const positiveCases = [
    '以meta为例 细说怎么做的',
    '详细讲讲推荐系统的双塔召回',
    '把精排阶段展开说说',
    '深入分析一下特征交叉机制',
    '具体怎么实现的？',
    '举例说明冷启动处理',
    '帮我拆解一下完整链路',
    '一步步讲一下 Raft 选举',
    '以 Meta 为例 deep dive 一下',
    '请 explain in detail 这个调度策略',
    'step by step 讲一下流程',
  ];
  for (const q of positiveCases) {
    assert.equal(detectDetailIntent(q), true, `Expected detail intent for: ${q}`);
  }

  const negativeCases = [
    '',
    '什么是缓存命中',
    'TCP 三次握手为什么是三次，不是两次？',
    '梯度下降是怎么一步步走到最低点的？学习率太大会怎样？',
    '带着我一起算',
    '为什么网页一直转圈？',
  ];
  for (const q of negativeCases) {
    assert.equal(detectDetailIntent(q), false, `Did not expect detail intent for: ${q}`);
  }

  const detailPrompt = buildPrompt('以meta为例 细说怎么做的', '', false, null, false);
  assert.ok(detailPrompt.includes('【深度讲解模式（图简文详）】'), 'detail prompt must include explicit detail mode header');
  assert.ok(detailPrompt.includes('图简文详'), 'detail prompt must include 图简文详 guidance');
  assert.ok(detailPrompt.includes('steps[].md'), 'detail prompt must route details to steps[].md');
  assert.ok(detailPrompt.includes('fold'), 'detail prompt must allow fold block for full case breakdown');
  assert.ok(!detailPrompt.includes('说明这次讲得太多：少讲几样'), 'detail prompt must not enforce legacy 少讲几样 rule');

  const normalPrompt = buildPrompt('什么是缓存命中', '', false, null, false);
  assert.ok(!normalPrompt.includes('【深度讲解模式（图简文详）】'), 'routine query must not trigger detail mode');
});

test('buildPrompt suppresses detail mode for narrow note cards (card: true) and retell pages', () => {
  const { buildPrompt } = loadPromptHelpers({ retellThreads: new Set(['th-retell']) });

  const cardPrompt = buildPrompt('以meta为例 细说怎么做的', 'th-card', true, null, false);
  assert.ok(cardPrompt.includes('【这次的回答显示在侧栏的备注卡片里】'));
  assert.ok(!cardPrompt.includes('【深度讲解模式（图简文详）】'), 'card: true must suppress detail mode');
  // 翻页图的那套不给卡片，但「细说」在卡片里也得管用：放开字数，图照旧小
  assert.ok(cardPrompt.includes('【备注卡片里细说】'), 'explicit detail request inside a card must lift the length limit');
  assert.ok(!buildPrompt('这是什么意思', 'th-card', true, null, false).includes('【备注卡片里细说】'), 'ordinary card question stays short');

  const retellPrompt = buildPrompt('以meta为例 细说怎么做的', 'th-retell', false, null, false);
  assert.ok(retellPrompt.includes('【这是一页复述】'));
  assert.ok(!retellPrompt.includes('【深度讲解模式（图简文详）】'), 'retell page must suppress detail mode');
});

test('answer-spec.md defines 图简文详 layered rules while staying strictly under 20480 bytes', () => {
  const retell = /\n## 复述\n[\s\S]*?(?=\n## |$)/.exec(SPEC)[0];
  const plainBytes = Buffer.byteLength(SPEC, 'utf8') - Buffer.byteLength(retell, 'utf8');
  assert.ok(plainBytes < 20480, `SPEC_PLAIN must be < 20480 bytes, got ${plainBytes}`);

  const plain = SPEC.replace(/\n## 复述\n[\s\S]*?(?=\n## |$)/, '');
  assert.ok(plain.includes('图简文详（深度细说）'), 'answer-spec.md must include 图简文详（深度细说） rule');
  assert.ok(plain.includes('steps[].md'), 'answer-spec.md must instruct writing detailed steps to steps[].md');
  assert.ok(plain.includes('fold'), 'answer-spec.md must allow fold block for detailed cases');
  assert.ok(!plain.includes('说明这次讲得太多：少讲几样'), 'answer-spec.md must not unconditionally require 少讲几样');
});

test('answer-repair.mjs in detailMode instructs migrating overlong data-say into steps[].md and validates repaired output', async () => {
  const overlongSay = '第一步先通过双塔向量索引从亿级候选池里快速召回几千条候选项，同时结合用户近期实时点击和兴趣标签做多路并发截断过滤，最后按阈值留下几千条送去粗排。';
  const badStepsView = {
    t: 'view',
    kind: 'steps',
    title: 'Meta 推荐漏斗',
    alt: '从召回到精排的分层漏斗',
    steps: [
      { say: overlongSay },
      { say: '第二步精排打分。' },
    ],
    svg:
      "<svg viewBox='0 0 720 240'>" +
      "<rect x='30' y='40' width='140' height='60' rx='8' style='fill:var(--accent-soft);stroke:var(--accent)'/>" +
      "<text x='100' y='75' text-anchor='middle' font-size='15' style='fill:var(--ink)'>多路召回</text>" +
      "<line data-step='2' x1='170' y1='70' x2='260' y2='70' stroke-width='2' style='stroke:var(--accent)'/>" +
      "<rect data-step='2' x='260' y='40' width='140' height='60' rx='8' style='fill:var(--sheet);stroke:var(--ink-3)'/>" +
      "<text data-step='2' x='330' y='75' text-anchor='middle' font-size='15' style='fill:var(--ink)'>精排打分</text>" +
      `<g data-say='1'><text x='30' y='150' font-size='14' style='fill:var(--ink)'>${overlongSay}</text></g>` +
      "<g data-say='2'><text x='30' y='180' font-size='14' style='fill:var(--ink)'>第二步精排打分。</text></g>" +
      '</svg>',
  };

  const repairedStepsView = {
    t: 'view',
    kind: 'steps',
    title: 'Meta 推荐漏斗',
    alt: '从召回到精排的分层漏斗',
    steps: [
      { md: '**多路召回**：先用双塔向量索引与实时点击兴趣从亿级候选池并发召回几千条候选，按阈值截断过滤。' },
      { md: '**精排打分**：对候选逐条计算点击率与停留时长等多目标预估分，并结合多样性规则重排输出。' },
    ],
    svg:
      "<svg viewBox='0 0 720 220'>" +
      "<rect x='30' y='60' width='150' height='60' rx='8' style='fill:var(--accent-soft);stroke:var(--accent)'/>" +
      "<text x='105' y='95' text-anchor='middle' font-size='15' style='fill:var(--ink)'>多路召回</text>" +
      "<line data-step='2' x1='180' y1='90' x2='280' y2='90' stroke-width='2' style='stroke:var(--accent)'/>" +
      "<rect data-step='2' x='280' y='60' width='150' height='60' rx='8' style='fill:var(--sheet);stroke:var(--ink-3)'/>" +
      "<text data-step='2' x='355' y='95' text-anchor='middle' font-size='15' style='fill:var(--ink)'>精排打分</text>" +
      '</svg>',
  };

  const textLine = JSON.stringify({ t: 'text', md: 'Meta 推荐系统核心是**多级漏斗**，把亿级内容逐层筛选到最终展示列表。' });
  const raw = `${textLine}\n${JSON.stringify(badStepsView)}`;
  assert.equal(validateAnswer(raw, { requireView: true }).ok, false, 'overlong data-say must fail initial validation');

  const prompts = [];
  const r = await repairAnswer({
    text: raw,
    question: '以meta为例 细说怎么做的',
    context: { detailMode: true },
    run: async (prompt) => {
      prompts.push(prompt);
      return { text: JSON.stringify(repairedStepsView) };
    },
  });

  assert.equal(r.repaired, 1);
  assert.equal(prompts.length, 1);
  assert.ok(prompts[0].includes('深度细说模式（图简文详）'), 'repair prompt must include detail mode context');
  assert.ok(prompts[0].includes('将详细讲解移至 `steps[].md`、保留案例细节'), 'repair prompt must instruct moving details to steps[].md');
  assert.equal(validateAnswer(r.text, { requireView: true }).ok, true, 'repaired detail answer must pass validateAnswer');

  // card: true or retell suppresses detail mode in buildBlockRepairPrompt
  const cardRepair = buildBlockRepairPrompt({
    question: '以meta为例 细说怎么做的',
    blockRaw: JSON.stringify(badStepsView),
    errors: ['data-say 超长'],
    context: { detailMode: true, card: true },
  });
  assert.ok(!cardRepair.includes('深度细说模式'), 'card: true must suppress detail mode in repair prompt');

  const retellRepair = buildBlockRepairPrompt({
    question: '以meta为例 细说怎么做的',
    blockRaw: JSON.stringify(badStepsView),
    errors: ['data-say 超长'],
    context: { detailMode: true, retell: { qa: 'q0' } },
  });
  assert.ok(!retellRepair.includes('深度细说模式'), 'retell must suppress detail mode in repair prompt');
});

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
    srv.on('error', reject);
  });
}

test('serve.mjs api/ask forwards qa.detailMode into repairAnswer context and suppresses it for card: true', async (t) => {
  const overlongSay = '第一步先通过双塔向量索引从亿级候选池里快速召回几千条候选项，同时结合用户近期实时点击和兴趣标签做多路并发截断过滤，最后按阈值留下几千条送去粗排。';
  const badStepsView = {
    t: 'view',
    kind: 'steps',
    title: 'Meta 推荐漏斗',
    alt: '分层漏斗',
    steps: [{ say: overlongSay }, { say: '第二步精排打分。' }],
    svg:
      "<svg viewBox='0 0 720 240'>" +
      "<rect x='30' y='40' width='140' height='60' rx='8' style='fill:var(--accent-soft);stroke:var(--accent)'/>" +
      "<text x='100' y='75' text-anchor='middle' font-size='15' style='fill:var(--ink)'>多路召回</text>" +
      "<line data-step='2' x1='170' y1='70' x2='260' y2='70' stroke-width='2' style='stroke:var(--accent)'/>" +
      "<rect data-step='2' x='260' y='40' width='140' height='60' rx='8' style='fill:var(--sheet);stroke:var(--ink-3)'/>" +
      "<text data-step='2' x='330' y='75' text-anchor='middle' font-size='15' style='fill:var(--ink)'>精排打分</text>" +
      `<g data-say='1'><text x='30' y='150' font-size='14' style='fill:var(--ink)'>${overlongSay}</text></g>` +
      "<g data-say='2'><text x='30' y='180' font-size='14' style='fill:var(--ink)'>第二步精排打分。</text></g>" +
      '</svg>',
  };
  const fixedStepsView = {
    t: 'view',
    kind: 'steps',
    title: 'Meta 推荐漏斗',
    alt: '分层漏斗',
    steps: [
      { md: '**多路召回**：双塔向量索引与实时点击并发召回几千条候选并截断过滤。' },
      { md: '**精排打分**：多目标打分模型预估点击率与停留时长。' },
    ],
    svg:
      "<svg viewBox='0 0 720 220'>" +
      "<rect x='30' y='60' width='150' height='60' rx='8' style='fill:var(--accent-soft);stroke:var(--accent)'/>" +
      "<text x='105' y='95' text-anchor='middle' font-size='15' style='fill:var(--ink)'>多路召回</text>" +
      "<line data-step='2' x1='180' y1='90' x2='280' y2='90' stroke-width='2' style='stroke:var(--accent)'/>" +
      "<rect data-step='2' x='280' y='60' width='150' height='60' rx='8' style='fill:var(--sheet);stroke:var(--ink-3)'/>" +
      "<text data-step='2' x='355' y='95' text-anchor='middle' font-size='15' style='fill:var(--ink)'>精排打分</text>" +
      '</svg>',
  };
  const validCardView = {
    t: 'view',
    kind: 'draw',
    title: '召回简图',
    alt: '两框一线',
    svg: "<svg viewBox='0 0 300 180'><rect x='16' y='45' width='90' height='60' rx='8' style='fill:var(--accent-soft);stroke:var(--accent)'/><text x='61' y='80' text-anchor='middle' font-size='14'>召回</text><line x1='106' y1='75' x2='184' y2='75' style='stroke:var(--accent);stroke-width:2'/><circle cx='220' cy='75' r='26' style='fill:var(--sheet);stroke:var(--ink-3)'/><text x='220' y='80' text-anchor='middle' font-size='14'>精排</text></svg>",
  };
  const firstOut = `${JSON.stringify({ t: 'text', md: '分层筛选。' })}\n${JSON.stringify(badStepsView)}`;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-detail-route-'));
  const fakeHome = path.join(tmp, 'home');
  const vlHome = path.join(fakeHome, '.vibe-learning');
  const binDir = path.join(tmp, 'bin');
  const stateFile = path.join(tmp, 'state.json');
  fs.mkdirSync(binDir, { recursive: true });
  const topicDir = path.join(vlHome, 'detail-topic');
  fs.mkdirSync(path.join(topicDir, 'data', 'qa'), { recursive: true });
  fs.writeFileSync(path.join(topicDir, 'topic.json'), JSON.stringify({ slug: 'detail-topic', title: '推荐系统', learner: '测试', scope: '测试', brief: '底稿', starters: ['问'] }));

  const outs = [firstOut, JSON.stringify(fixedStepsView), firstOut, JSON.stringify(validCardView)];
  const stub = `#!/usr/bin/env node
const fs = require('node:fs');
const OUTS = ${JSON.stringify(outs)};
const chunks = [];
process.stdin.on('data', (c) => chunks.push(c));
process.stdin.on('end', () => {
  const prompt = Buffer.concat(chunks).toString('utf8');
  let st = { calls: 0, prompts: [] };
  try { st = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, 'utf8')); } catch {}
  st.calls++;
  st.prompts.push(prompt);
  fs.writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(st));
  const out = OUTS[Math.min(st.calls, OUTS.length) - 1];
  process.stdout.write(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: out } } }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: out }) + '\\n');
});
`;
  fs.writeFileSync(path.join(binDir, 'claude'), stub, { mode: 0o755 });

  const port = await getFreePort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [SERVE, 'run'], {
    cwd: REPO,
    env: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, VIBE_LEARNING_HOME: vlHome, VIBE_LEARNING_PORT: String(port), VIBE_LEARNING_AGENT: 'claude', VIBE_LEARNING_DREAM: 'off', SENTRY_DSN: '', PATH: `${binDir}${path.delimiter}${process.env.PATH || ''}` },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    child.kill('SIGTERM');
    await new Promise((resolve) => { const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 2000); child.once('exit', () => { clearTimeout(timer); resolve(); }); });
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(`${base}/__vl`); if (r.ok) break; } catch { /* wait */ }
    await new Promise((r) => setTimeout(r, 100));
  }

  // 1. Normal detailMode: true -> forwarded to repairAnswer
  const res1 = await fetch(`${base}/detail-topic/api/ask`, {
    method: 'POST',
    headers: { Origin: base, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      turns: [{ role: 'user', content: '以meta为例 细说怎么做的' }],
      qa: { id: 'qa-detail-1', at: new Date().toISOString(), q: '以meta为例 细说怎么做的', detailMode: true },
    }),
  });
  assert.equal(res1.status, 200);
  const lines1 = (await res1.text()).trim().split('\n').map((l) => JSON.parse(l));
  const end1 = lines1[lines1.length - 1];
  assert.equal(end1.done, true);
  assert.equal(end1.repairedBlocks, 1);
  assert.equal(validateAnswer(end1.text, { requireView: true }).ok, true);

  // 2. card: true with detailMode: true -> suppressed
  const res2 = await fetch(`${base}/detail-topic/api/ask`, {
    method: 'POST',
    headers: { Origin: base, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      turns: [{ role: 'user', content: '以meta为例 细说怎么做的' }],
      qa: { id: 'qa-card-1', at: new Date().toISOString(), q: '以meta为例 细说怎么做的', card: true, detailMode: true },
    }),
  });
  assert.equal(res2.status, 200);
  const lines2 = (await res2.text()).trim().split('\n').map((l) => JSON.parse(l));
  const end2 = lines2[lines2.length - 1];
  assert.equal(end2.done, true);
  assert.equal(end2.repairedBlocks, 1);

  const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(st.calls, 4);
  assert.ok(st.prompts[1].includes('深度细说模式（图简文详）'), 'repair prompt for detailMode must include detail mode guidance');
  assert.ok(st.prompts[1].includes('将详细讲解移至 `steps[].md`、保留案例细节'), 'repair prompt for detailMode must instruct moving details to steps[].md');
  assert.ok(!st.prompts[3].includes('深度细说模式'), 'card: true must suppress detail mode in server-side repair');
});

test('eval/questions.json includes an explicit 细说案例 question that triggers detectDetailIntent', () => {
  const { detectDetailIntent } = loadPromptHelpers();
  assert.ok(Array.isArray(QUESTIONS.questions) && QUESTIONS.questions.length >= 6);
  const detailQs = QUESTIONS.questions.filter((item) => detectDetailIntent(item.q));
  assert.ok(detailQs.length >= 1, 'eval/questions.json must contain at least one explicit detail-intent question');
});
