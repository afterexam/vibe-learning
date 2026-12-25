// 定向修图（answer-repair.mjs + api/ask）：回答没过视觉校验时只修坏的那一块、或只补一张图，不整段重答、不清空页面上的字。
// 模型都是假的：单元测试注入 run()，集成测试用一个假的 claude 命令（和 visual-validator.test.mjs 同一套）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { repairAnswer, scanAnswer, buildBlockRepairPrompt, buildMissingViewPrompt, inferExpectedBlockType } from '../answer-repair.mjs';
import { validateAnswer, telemetryFilePath } from '../visual-validator.mjs';
import { resolveThreadRepairContext } from '../serve.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVE = path.join(REPO, 'serve.mjs');

const GOOD_SVG =
  "<svg viewBox='0 0 720 220'>" +
  "<rect x='30' y='60' width='220' height='80' rx='10' style='fill:var(--accent-soft);stroke:var(--accent)'/>" +
  "<text x='140' y='106' text-anchor='middle' font-size='16'>浏览器</text>" +
  "<line x1='250' y1='100' x2='460' y2='100' style='stroke:var(--accent);stroke-width:2'/>" +
  "<rect x='460' y='60' width='220' height='80' rx='10' style='fill:var(--sheet);stroke:var(--ink-3)'/>" +
  "<text x='570' y='106' text-anchor='middle' font-size='16'>服务器</text>" +
  '</svg>';
const GOOD_VIEW = { t: 'view', kind: 'draw', title: '请求流向', alt: '两个框一条线', svg: GOOD_SVG };
// 坏图一：带 <style>（会被 DOMPurify 清掉）——能照原样显示
const STYLE_VIEW = { t: 'view', kind: 'draw', title: '请求流向', alt: '两个框一条线', svg: GOOD_SVG.replace("<rect", '<style>.x{fill:red}</style><rect') };
// 坏图二：标签没闭合、没有 viewBox——画不了
const BROKEN_VIEW = { t: 'view', kind: 'draw', title: '坏图', alt: '坏图', svg: "<svg><g><rect x='1' y='1' width='5' height='5'/></svg>" };
const TEXT1 = { t: 'text', md: '浏览器把**请求**发给服务器。' };
const TEXT2 = { t: 'text', md: '所以，服务器没回，页面就一直转圈。' };
const L = (...objs) => objs.map((o) => JSON.stringify(o)).join('\n');

// ---------------------------------------------------------------------------
// 1. 单元测试（注入假的 run）
// ---------------------------------------------------------------------------

test('bad view block is repaired in one shot: text preserved byte-for-byte, one small model call', async () => {
  const text = L(TEXT1, STYLE_VIEW, TEXT2);
  assert.equal(validateAnswer(text).ok, false);
  const prompts = [];
  const statuses = [];
  const r = await repairAnswer({
    text,
    question: '为什么网页一直转圈？',
    onStatus: (s) => statuses.push(s),
    run: async (prompt) => { prompts.push(prompt); return { text: JSON.stringify(GOOD_VIEW) }; },
  });
  assert.equal(r.calls, 1);
  assert.equal(prompts.length, 1);
  assert.equal(r.repaired, 1);
  assert.equal(r.dropped, 0);
  assert.equal(r.validation.ok, true, r.validation.errors.join('; '));
  const lines = r.text.split('\n');
  assert.equal(lines.length, 3);
  assert.equal(lines[0], JSON.stringify(TEXT1), 'first text line untouched');
  assert.equal(lines[2], JSON.stringify(TEXT2), 'last text line untouched');
  assert.deepEqual(JSON.parse(lines[1]), GOOD_VIEW, 'repaired view spliced back in place');
  // 提示词小、只有这一块：有这块的原文、具体的错、问题和前后的话，没有整段回答格式
  const p = prompts[0];
  assert.ok(p.length < 4000, 'repair prompt should be small, got ' + p.length);
  assert.ok(p.includes('为什么网页一直转圈'));
  assert.ok(p.includes('DOMPurify'), 'specific validator error included');
  assert.ok(p.includes(JSON.stringify(STYLE_VIEW)), 'bad block JSON included');
  assert.ok(p.includes('浏览器把**请求**发给服务器'), 'previous text as context');
  assert.ok(p.includes('只重写这一块'));
  assert.ok(statuses.some((s) => s.includes('正在修正第 1 张图')), statuses.join('|'));
});

test('repair fails twice: answer kept, unrenderable block dropped, other blocks untouched', async () => {
  const text = L(TEXT1, GOOD_VIEW, BROKEN_VIEW, TEXT2);
  let calls = 0;
  const r = await repairAnswer({ text, run: async () => { calls++; return { text: JSON.stringify(BROKEN_VIEW) }; } });
  assert.equal(calls, 2, 'bounded at 2 attempts');
  assert.equal(r.rounds, 2);
  assert.equal(r.dropped, 1);
  assert.equal(r.repaired, 0);
  const objs = scanAnswer(r.text).slots.map((s) => s.obj);
  assert.deepEqual(objs, [TEXT1, GOOD_VIEW, TEXT2]);
  assert.equal(r.validation.ok, true, 'remaining answer is valid');
});

test('repair fails twice on a renderable block: best-effort block kept (page sanitizes it)', async () => {
  const text = L(TEXT1, STYLE_VIEW);
  const r = await repairAnswer({ text, run: async () => ({ text: '对不起，我画不出来' }) });
  assert.equal(r.calls, 2);
  assert.equal(r.dropped, 0);
  assert.equal(r.bestEffort, 1);
  assert.equal(scanAnswer(r.text).slots.length, 2);
  assert.equal(r.validation.ok, false);
});

test('repair fails twice on a view_schema failing block: unrenderable block is dropped', async () => {
  const badFormula = { t: 'view', kind: 'formula', title: '缺公式' };
  const text = L(TEXT1, GOOD_VIEW, badFormula, TEXT2);
  const r = await repairAnswer({ text, run: async () => ({ text: JSON.stringify(badFormula) }) });
  assert.equal(r.calls, 2);
  assert.equal(r.dropped, 1);
  assert.deepEqual(scanAnswer(r.text).slots.map((s) => s.obj), [TEXT1, GOOD_VIEW, TEXT2]);
  assert.equal(r.validation.ok, true);
});

test('second attempt fixes the block using the first attempt\'s output and its own errors', async () => {
  const text = L(TEXT1, BROKEN_VIEW);
  const prompts = [];
  const r = await repairAnswer({ text, run: async (p) => { prompts.push(p); return { text: JSON.stringify(prompts.length === 1 ? STYLE_VIEW : GOOD_VIEW) }; } });
  assert.equal(prompts.length, 2);
  assert.ok(prompts[1].includes(JSON.stringify(STYLE_VIEW)), 'second prompt carries the first repair output');
  assert.ok(prompts[1].includes('第 2 次修正'));
  assert.equal(r.repaired, 1);
  assert.equal(r.validation.ok, true);
});

test('missing diagram: one extra view block inserted after the first paragraph, no re-answer', async () => {
  const text = L(TEXT1, TEXT2);
  const prompts = [];
  const r = await repairAnswer({ text, question: '为什么网页一直转圈？', run: async (p) => { prompts.push(p); return { text: L(TEXT1, GOOD_VIEW) }; } });
  assert.equal(prompts.length, 1);
  assert.ok(prompts[0].includes('补画一张图'));
  assert.ok(prompts[0].includes('所以，服务器没回'), 'existing answer given as context');
  assert.equal(r.inserted, 1);
  const lines = r.text.split('\n');
  assert.deepEqual(lines.map((l) => JSON.parse(l)), [TEXT1, GOOD_VIEW, TEXT2]);
  assert.equal(lines[0], JSON.stringify(TEXT1));
  assert.equal(r.validation.ok, true);
});

test('plain prose answer (no JSON at all): kept as a text block and a diagram is added', async () => {
  const r = await repairAnswer({ text: '这是一段没有 JSON 的回答。', run: async () => ({ text: JSON.stringify(GOOD_VIEW) }) });
  assert.equal(r.calls, 1);
  assert.deepEqual(scanAnswer(r.text).slots.map((s) => s.obj), [{ t: 'text', md: '这是一段没有 JSON 的回答。' }, GOOD_VIEW]);
  assert.equal(r.validation.ok, true);
});

test('unescaped quote that the page can parse is normalized without a model call', async () => {
  const good = JSON.stringify(GOOD_VIEW);
  const bad = good.replace('请求流向', '请求"流向"'); // 字符串里没转义的引号
  const text = JSON.stringify(TEXT1) + '\n' + bad;
  assert.equal(validateAnswer(text).ok, false);
  const r = await repairAnswer({ text, run: async () => { throw new Error('should not be called'); } });
  assert.equal(r.calls, 0);
  assert.equal(r.validation.ok, true, r.validation.errors.join('; '));
});

test('cancelled during repair stops and reports cancelled', async () => {
  const r = await repairAnswer({ text: L(TEXT1, STYLE_VIEW), run: async () => ({ error: 'cancelled', text: '' }) });
  assert.equal(r.cancelled, true);
  assert.equal(r.calls, 1);
});

test('prompt builders are Chinese, single-block and bounded', () => {
  const p = buildBlockRepairPrompt({ question: 'q'.repeat(5000), before: 'b'.repeat(5000), after: 'a'.repeat(5000), blockRaw: '{}', errors: ['错'] });
  assert.ok(p.length < 5000, String(p.length));
  assert.ok(p.includes('只输出一行 JSON'));
  const m = buildMissingViewPrompt({ question: '问', answerText: 'x'.repeat(10000) });
  assert.ok(m.length < 6000, String(m.length));
  assert.ok(m.includes("viewBox='0 0 720 240'"), 'default widescreen viewBox kept when context omitted');
});

test('context-aware prompt builders: card/anchor/retell/brief injected and bounded, no 720x240 or steps split in card mode', () => {
  const ctx = { card: true, anchor: { text: 'cwnd' }, retell: { qa: 'q1' }, brief: '画面约定：用水管流量比喻拥塞窗口' };
  const m = buildMissingViewPrompt({ question: '这是什么意思？', answerText: 'cwnd 表示拥塞窗口。', context: ctx });
  assert.ok(m.includes("viewBox='0 0 300 180'"), 'missing view prompt uses 300x180 in card mode');
  assert.ok(m.includes('高度不超过 200'), 'missing view prompt enforces height <= 200');
  assert.ok(m.includes('元素不超过 4 样'), 'missing view prompt enforces <= 4 elements');
  assert.ok(m.includes('禁用') && m.includes('steps'), 'missing view prompt disables steps');
  assert.ok(!m.includes("viewBox='0 0 720 240'"), 'missing view prompt removes 720x240');
  assert.ok(!m.includes('元素多于 4 个时用 kind "steps"'), 'missing view prompt removes steps splitting suggestion');
  assert.ok(m.includes('cwnd'), 'anchor text injected');
  assert.ok(m.includes('双图模型对比'), 'retell guidance injected');
  assert.ok(m.includes('画面约定：用水管流量比喻拥塞窗口'), 'brief injected');

  const b = buildBlockRepairPrompt({ question: '这是什么意思？', blockRaw: '{"t":"view","kind":"draw","svg":"<svg>"}', errors: ['缺少 viewBox'], context: ctx });
  assert.ok(b.includes("viewBox='0 0 300 180'"), 'block repair prompt uses 300x180 in card mode');
  assert.ok(b.includes('禁用') && b.includes('steps'), 'block repair prompt disables steps');
  assert.ok(!b.includes("viewBox='0 0 720 240'"), 'block repair prompt has no 720x240');
  assert.ok(b.includes('cwnd'), 'block repair prompt injects anchor');
  assert.ok(b.includes('双图模型对比'), 'block repair prompt injects retell');
  assert.ok(b.includes('画面约定：用水管流量比喻拥塞窗口'), 'block repair prompt injects brief');

  // 严格长度预算：即使所有字段超长，Prompt 仍控制在 6000 字符以内
  const hugeCtx = { card: true, anchor: { text: 'a'.repeat(2000) }, retell: { qa: 'q1' }, brief: 'b'.repeat(4000) };
  const mHuge = buildMissingViewPrompt({ question: 'q'.repeat(3000), answerText: 'x'.repeat(10000), context: hugeCtx });
  assert.ok(mHuge.length < 6000, 'bounded missing prompt with huge context: ' + mHuge.length);
  const bHuge = buildBlockRepairPrompt({ question: 'q'.repeat(3000), before: 'c'.repeat(2000), after: 'd'.repeat(2000), blockRaw: '{}', errors: ['错'], context: hugeCtx });
  assert.ok(bHuge.length < 6000, 'bounded block repair prompt with huge context: ' + bHuge.length);
});

test('inferExpectedBlockType identifies view/text/saved/fold prefixes and rejects unknown types', () => {
  assert.equal(inferExpectedBlockType('{"t":"view","kind":"draw","svg":"<svg'), 'view');
  assert.equal(inferExpectedBlockType(' { "t" : "text" , "md" : "未写完'), 'text');
  assert.equal(inferExpectedBlockType('{"t":"saved","path":"files/a.md"'), 'saved');
  assert.equal(inferExpectedBlockType('{"t":"fold","title":"自测"'), 'fold');
  assert.equal(inferExpectedBlockType('{"kind":"draw","svg":"<svg viewBox='), 'view');
  assert.equal(inferExpectedBlockType('{"t":"foo","bar":123'), null);
});

test('truncated view block rejects text downgrade and unknown block types (repaired=0, dropped=1)', async () => {
  const truncatedView = '{"t":"view","kind":"draw","title":"拥塞控制","svg":"<svg viewBox=\'0 0 720 220\'><rect x=\'10\'';
  const text = JSON.stringify(TEXT1) + '\n' + truncatedView;

  // 模型返回纯文字块试图静默降级
  const rText = await repairAnswer({
    text,
    question: '什么是 cwnd？',
    run: async () => ({ text: JSON.stringify({ t: 'text', md: '用纯文字替代被截断的图' }) }),
  });
  assert.equal(rText.calls, 2);
  assert.equal(rText.repaired, 0, 'text downgrade must not count as repaired');
  assert.equal(rText.bestEffort, 0, 'text downgrade must not count as bestEffort');
  assert.equal(rText.dropped, 1, 'unrepaired truncated view must be dropped');
  assert.equal(rText.validation.ok, false);
  assert.ok(!rText.text.includes('用纯文字替代被截断的图'), 'downgraded text must not be spliced into output');
  assert.deepEqual(scanAnswer(rText.text).slots.map((s) => s.obj), [TEXT1]);

  // 模型返回未知块类型 {"t":"foo","bar":123}
  const rFoo = await repairAnswer({
    text,
    question: '什么是 cwnd？',
    run: async () => ({ text: JSON.stringify({ t: 'foo', bar: 123 }) }),
  });
  assert.equal(rFoo.calls, 2);
  assert.equal(rFoo.repaired, 0, 'unknown block must not count as repaired');
  assert.equal(rFoo.bestEffort, 0);
  assert.equal(rFoo.dropped, 1);
  assert.equal(rFoo.validation.ok, false);
  assert.ok(!rFoo.text.includes('"foo"'), 'unknown block must not be spliced into output');

  // 模型返回合法 view 块时正常修复成功
  const rOk = await repairAnswer({
    text,
    question: '什么是 cwnd？',
    run: async () => ({ text: JSON.stringify(GOOD_VIEW) }),
  });
  assert.equal(rOk.calls, 1);
  assert.equal(rOk.repaired, 1);
  assert.equal(rOk.dropped, 0);
  assert.equal(rOk.validation.ok, true);
  assert.deepEqual(scanAnswer(rOk.text).slots.map((s) => s.obj), [TEXT1, GOOD_VIEW]);
});

test('non-view unparsed block enforces block type whitelist and required fields', async () => {
  const brokenOther = '{"t":"text","md":"截断的补充说明';
  const text = L(TEXT1, GOOD_VIEW) + '\n' + brokenOther;

  // 拒绝未知块类型 {"t":"foo"}
  const rFoo = await repairAnswer({ text, run: async () => ({ text: JSON.stringify({ t: 'foo', md: 'x' }) }) });
  assert.equal(rFoo.repaired, 0);
  assert.equal(rFoo.bestEffort, 0);
  assert.equal(rFoo.dropped, 1);
  assert.ok(!rFoo.text.includes('"foo"'));

  // 拒绝缺少 md 的 text 块和缺少 path 的 saved 块
  const rEmptyText = await repairAnswer({ text, run: async () => ({ text: JSON.stringify({ t: 'text', md: '   ' }) }) });
  assert.equal(rEmptyText.repaired, 0);
  assert.equal(rEmptyText.dropped, 1);

  const rBadSaved = await repairAnswer({ text, run: async () => ({ text: JSON.stringify({ t: 'saved', note: '无路径' }) }) });
  assert.equal(rBadSaved.repaired, 0);
  assert.equal(rBadSaved.dropped, 1);

  // 合法 text 块通过
  const rGoodText = await repairAnswer({ text, run: async () => ({ text: JSON.stringify({ t: 'text', md: '补充说明已写完整。' }) }) });
  assert.equal(rGoodText.repaired, 1);
  assert.equal(rGoodText.dropped, 0);
  assert.equal(rGoodText.validation.ok, true);
});

test('truncated text block with no other view triggers both text repair and missing view insertion', async () => {
  const text = JSON.stringify(TEXT1) + '\n{"t":"text","md":"未写完的第二段';
  const r = await repairAnswer({
    text,
    question: '为什么网页转圈？',
    run: async (prompt, meta) => {
      if (meta.target === 'missing') return { text: JSON.stringify(GOOD_VIEW) };
      return { text: JSON.stringify(TEXT2) };
    },
  });
  assert.equal(r.validation.ok, true, r.validation.errors.join('; '));
  assert.equal(r.inserted, 1);
  assert.deepEqual(scanAnswer(r.text).slots.map((s) => s.obj), [TEXT1, GOOD_VIEW, TEXT2]);
});

// ---------------------------------------------------------------------------
// 2. 集成测试：api/ask + 假的 claude 命令
// ---------------------------------------------------------------------------

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
    srv.on('error', reject);
  });
}

// outs：第 n 次调用回什么（超出的用最后一个）
async function startServer(t, outs, topicOverride = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-targeted-repair-'));
  const fakeHome = path.join(tmp, 'home');
  const vlHome = path.join(fakeHome, '.vibe-learning');
  const binDir = path.join(tmp, 'bin');
  const stateFile = path.join(tmp, 'state.json');
  fs.mkdirSync(binDir, { recursive: true });
  const topicDir = path.join(vlHome, 'test-topic');
  fs.mkdirSync(path.join(topicDir, 'data', 'qa'), { recursive: true });
  fs.writeFileSync(path.join(topicDir, 'topic.json'), JSON.stringify({ slug: 'test-topic', title: '测试主题', learner: '初学者', scope: '测试', brief: '底稿', starters: ['问'], ...topicOverride }));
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
  const state = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  return { base, topicDir, state };
}

async function ask(h, id, q, extraQa = {}) {
  const res = await fetch(`${h.base}/test-topic/api/ask`, {
    method: 'POST',
    headers: { Origin: h.base, 'Content-Type': 'application/json' },
    body: JSON.stringify({ turns: [{ role: 'user', content: '【整段回答格式说明 MARKER-BASE-PROMPT】\n' + q }], qa: { id, q, at: 'Thu 2026-01-01 8:00 AM CST (UTC+08:00)', ...extraQa } }),
  });
  assert.equal(res.status, 200);
  return (await res.text()).split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

test('api/ask: bad block repaired in place — no reset, streamed text kept, one small repair call', async (t) => {
  const first = L(TEXT1, STYLE_VIEW, TEXT2);
  const h = await startServer(t, [first, JSON.stringify(GOOD_VIEW)]);
  const lines = await ask(h, 'qa-tr-1', '为什么网页一直转圈？');
  assert.equal(lines.some((m) => m.reset === true && /修正|重新回答/.test(m.status || '')), false, 'no reset for repair');
  const streamed = lines.filter((m) => typeof m.delta === 'string').map((m) => m.delta).join('');
  assert.equal(streamed, first, 'only the first answer is streamed; repair output is not appended');
  assert.ok(lines.some((m) => typeof m.status === 'string' && m.status.includes('正在修正第 1 张图')));
  const end = lines[lines.length - 1];
  assert.equal(end.done, true);
  assert.equal(end.repairedBlocks, 1);
  assert.equal(end.droppedBlocks, 0);
  assert.equal(end.repairAttempts, 1);
  assert.equal(validateAnswer(end.text).ok, true);
  const outLines = end.text.split('\n');
  assert.equal(outLines[0], JSON.stringify(TEXT1));
  assert.equal(outLines[2], JSON.stringify(TEXT2));
  const st = h.state();
  assert.equal(st.calls, 2);
  assert.ok(!st.prompts[1].includes('MARKER-BASE-PROMPT'), 'repair prompt does not resend the whole base prompt');
  assert.ok(st.prompts[1].length < 4000);
  const tel = fs.readFileSync(telemetryFilePath(h.topicDir), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(tel.length, 1);
  assert.equal(tel[0].ok, true);
  assert.equal(tel[0].initialOk, false);
  assert.equal(tel[0].repairedBlocks, 1);
  assert.equal(tel[0].repairCalls, 1);
});

test('api/ask: repair fails twice — answer kept, bad block dropped and counted', async (t) => {
  const first = L(TEXT1, GOOD_VIEW, BROKEN_VIEW, TEXT2);
  const h = await startServer(t, [first, JSON.stringify(BROKEN_VIEW)]);
  const lines = await ask(h, 'qa-tr-2', '解释 DNS');
  const end = lines[lines.length - 1];
  assert.equal(end.done, true, JSON.stringify(end).slice(0, 300));
  assert.equal(end.droppedBlocks, 1);
  assert.equal(end.repairAttempts, 2);
  assert.deepEqual(end.text.split('\n').map((l) => JSON.parse(l)), [TEXT1, GOOD_VIEW, TEXT2]);
  assert.equal(h.state().calls, 3, '1 answer + 2 single-block repairs');
  const tel = fs.readFileSync(telemetryFilePath(h.topicDir), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(tel[0].droppedBlocks, 1);
  assert.equal(tel[0].kept, true);
});

test('api/ask: missing diagram — one extra view inserted, no re-answer', async (t) => {
  const first = L(TEXT1, TEXT2);
  const h = await startServer(t, [first, JSON.stringify(GOOD_VIEW)]);
  const lines = await ask(h, 'qa-tr-3', '为什么网页一直转圈？');
  const end = lines[lines.length - 1];
  assert.equal(end.done, true);
  assert.equal(end.insertedBlocks, 1);
  assert.deepEqual(end.text.split('\n').map((l) => JSON.parse(l)), [TEXT1, GOOD_VIEW, TEXT2]);
  const st = h.state();
  assert.equal(st.calls, 2);
  assert.ok(st.prompts[1].includes('补画一张图'));
  assert.ok(!st.prompts[1].includes('MARKER-BASE-PROMPT'));
});

test('api/ask: sidebar card + anchor + retell + brief propagated end-to-end into repair prompt', async (t) => {
  const first = L(TEXT1, TEXT2);
  const narrowView = {
    t: 'view',
    kind: 'draw',
    title: 'cwnd 窄卡图',
    alt: '300px 窄卡示意图',
    svg: "<svg viewBox='0 0 300 180'><rect x='20' y='50' width='90' height='60' rx='8' style='fill:var(--accent-soft);stroke:var(--accent)'/><text x='65' y='85' text-anchor='middle' font-size='14'>cwnd</text><line x1='110' y1='80' x2='190' y2='80' style='stroke:var(--accent);stroke-width:2'/><circle cx='220' cy='80' r='26' style='fill:var(--sheet);stroke:var(--ink-3)'/><text x='220' y='85' text-anchor='middle' font-size='14'>发送</text></svg>",
  };
  const h = await startServer(t, [first, JSON.stringify(narrowView)], { brief: '画面约定：用水管流量比喻 cwnd' });
  const lines = await ask(h, 'qa-tr-card', '这是啥？', {
    card: true,
    thread: 'th-card-1',
    anchor: { qa: 'q0', start: 0, end: 4, text: 'cwnd' },
    retell: { qa: 'q0' },
  });
  const end = lines[lines.length - 1];
  assert.equal(end.done, true);
  assert.equal(end.insertedBlocks, 1);
  const st = h.state();
  assert.equal(st.calls, 2);
  const repairPrompt = st.prompts[1];
  assert.ok(repairPrompt.includes("viewBox='0 0 300 180'"), 'repair prompt uses 300x180');
  assert.ok(!repairPrompt.includes("viewBox='0 0 720 240'"), 'repair prompt omits 720x240');
  assert.ok(repairPrompt.includes('禁用') && repairPrompt.includes('steps'), 'repair prompt disables steps');
  assert.ok(repairPrompt.includes('cwnd'), 'repair prompt carries anchor text');
  assert.ok(repairPrompt.includes('双图模型对比'), 'repair prompt carries retell guidance');
  assert.ok(repairPrompt.includes('画面约定：用水管流量比喻 cwnd'), 'repair prompt carries topic brief');
});

test('api/ask: truncated view block cannot silently downgrade to text or unknown block', async (t) => {
  const first = JSON.stringify(TEXT1) + '\n{"t":"view","kind":"draw","title":"被截断的图","svg":"<svg viewBox=\'0 0 720 220\'';
  const h = await startServer(t, [first, JSON.stringify({ t: 'text', md: '降级纯文字' })]);
  const lines = await ask(h, 'qa-tr-trunc', '解释 TCP 拥塞控制');
  const end = lines[lines.length - 1];
  assert.equal(end.done, true);
  assert.equal(end.repairedBlocks, 0, 'text downgrade must not be counted as repaired');
  assert.equal(end.droppedBlocks, 1, 'truncated view block must be dropped');
  assert.ok(!end.text.includes('降级纯文字'), 'downgraded text must not appear in final answer');
  const tel = fs.readFileSync(telemetryFilePath(h.topicDir), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(tel.length, 1);
  assert.equal(tel[0].ok, false);
  assert.equal(tel[0].repairedBlocks, 0);
  assert.equal(tel[0].droppedBlocks, 1);
});

test('repairAnswer (card: true): repairs steps/oversized draw, warns without repair on 300x210, and keeps renderable diagrams (dropped=0) when repair always fails', async () => {
  const cardDrawSvg =
    "<svg viewBox='0 0 300 180'>" +
    "<rect x='16' y='45' width='90' height='60' rx='8' style='fill:var(--accent-soft);stroke:var(--accent)'/>" +
    "<text x='61' y='80' text-anchor='middle' font-size='14'>cwnd</text>" +
    "<line x1='106' y1='75' x2='184' y2='75' style='stroke:var(--accent);stroke-width:2'/>" +
    "<circle cx='220' cy='75' r='26' style='fill:var(--sheet);stroke:var(--ink-3)'/>" +
    "<text x='220' y='80' text-anchor='middle' font-size='14'>发送</text>" +
    '</svg>';
  const cardDrawView = { t: 'view', kind: 'draw', title: 'cwnd 窄卡图', alt: '300x180 小图', svg: cardDrawSvg };
  const softTallView = { t: 'view', kind: 'draw', title: '稍高窄卡图', alt: '300x210', svg: cardDrawSvg.replace('0 0 300 180', '0 0 300 210') };
  const oversizedDrawView = { t: 'view', kind: 'draw', title: '超宽图', alt: '360x220', svg: cardDrawSvg.replace('0 0 300 180', '0 0 360 220') };
  const wideDrawView = { t: 'view', kind: 'draw', title: '宽页图', alt: '720x240', svg: cardDrawSvg.replace('0 0 300 180', '0 0 720 240') };
  const wideStepsView = {
    t: 'view',
    kind: 'steps',
    title: '宽页翻页图',
    alt: '两步翻页图',
    steps: [{ md: '第一步' }, { md: '第二步' }],
    svg: "<svg viewBox='0 0 720 340'><rect x='30' y='60' width='200' height='80'/><text x='130' y='106'>A</text><line data-step='2' x1='230' y1='100' x2='460' y2='100'/><circle data-step='2' cx='500' cy='100' r='30'/><text data-step='2' x='500' y='106'>B</text></svg>",
  };

  // 1. 初始 steps 图在 card: true 下触发修图；第 1 次返回超宽 draw 被拒，第 2 次返回 300x180 draw 修好
  const prompts = [];
  const rOk = await repairAnswer({
    text: L(TEXT1, wideStepsView),
    question: 'cwnd 是什么？',
    context: { card: true },
    run: async (p) => {
      prompts.push(p);
      return { text: JSON.stringify(prompts.length === 1 ? oversizedDrawView : cardDrawView) };
    },
  });
  assert.equal(rOk.calls, 2);
  assert.equal(rOk.repaired, 1);
  assert.equal(rOk.dropped, 0);
  assert.equal(rOk.bestEffort, 0);
  assert.equal(rOk.validation.ok, true, rOk.validation.errors.join('; '));
  assert.ok(prompts[0].includes('steps'), 'first prompt reports steps rejection');
  assert.ok(prompts[1].includes('360×220'), 'second prompt reports oversized viewBox rejection');
  assert.deepEqual(scanAnswer(rOk.text).slots.map((s) => s.obj), [TEXT1, cardDrawView]);

  // 2. card: true 且修图一直失败时：300x210（仅 warning 不调模型）、720x240 和 steps 三种图都保留，dropped 为 0
  const rSoft = await repairAnswer({
    text: L(TEXT1, softTallView),
    question: 'cwnd 是什么？',
    context: { card: true },
    run: async () => ({ error: 'upstream_error', text: '' }),
  });
  assert.equal(rSoft.calls, 0, '300x210 should not trigger repair calls');
  assert.equal(rSoft.dropped, 0, '300x210 must not be dropped');
  assert.equal(rSoft.bestEffort, 0);
  assert.equal(rSoft.validation.ok, true);
  assert.ok(rSoft.validation.warnings.some((w) => w.includes('300×210')), rSoft.validation.warnings.join('; '));
  assert.deepEqual(scanAnswer(rSoft.text).slots.map((s) => s.obj), [TEXT1, softTallView]);

  for (const view of [wideDrawView, wideStepsView]) {
    const rKeep = await repairAnswer({
      text: L(TEXT1, view),
      question: 'cwnd 是什么？',
      context: { card: true },
      run: async () => ({ text: '对不起，修不好' }),
    });
    assert.equal(rKeep.calls, 2, `${view.title} should attempt repair twice`);
    assert.equal(rKeep.repaired, 0);
    assert.equal(rKeep.bestEffort, 1, `${view.title} should be kept as bestEffort when repair fails`);
    assert.equal(rKeep.dropped, 0, `${view.title} must not be dropped when repair fails`);
    assert.equal(rKeep.validation.ok, false);
    assert.deepEqual(scanAnswer(rKeep.text).slots.map((s) => s.obj), [TEXT1, view]);
  }

  // 3. 真正画不出来的坏图（缺 viewBox / 标签未闭合）在 card: true 下仍会被丢弃
  const rBroken = await repairAnswer({
    text: L(TEXT1, BROKEN_VIEW),
    question: 'cwnd 是什么？',
    context: { card: true },
    run: async () => ({ text: JSON.stringify(BROKEN_VIEW) }),
  });
  assert.equal(rBroken.calls, 2);
  assert.equal(rBroken.dropped, 1);
  assert.equal(rBroken.bestEffort, 0);
  assert.deepEqual(scanAnswer(rBroken.text).slots.map((s) => s.obj), [TEXT1]);
});

test('resolveThreadRepairContext recovers earliest thread anchor/retell and skips corrupt JSON safely', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-thread-ctx-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const qaDir = path.join(tmp, 'data', 'qa');
  fs.mkdirSync(qaDir, { recursive: true });
  fs.writeFileSync(path.join(qaDir, 'corrupt.json'), '{bad json');
  fs.writeFileSync(path.join(qaDir, 'q-other.json'), JSON.stringify({ id: 'q-other', thread: 'th-other', at: '2026-01-01T01:00:00Z', anchor: { qa: 'q0', start: 0, end: 3, text: '无关锚点' } }));
  fs.writeFileSync(path.join(qaDir, 'q-later.json'), JSON.stringify({ id: 'q-later', thread: 'th-1', at: '2026-01-01T02:00:00Z', anchor: { qa: 'q0', start: 0, end: 4, text: '较晚锚点' } }));
  fs.writeFileSync(path.join(qaDir, 'q-first.json'), JSON.stringify({ id: 'q-first', thread: 'th-1', at: '2026-01-01T01:00:00Z', anchor: { qa: 'q0', start: 0, end: 4, text: '首条划词锚点' }, retell: { qa: 'q0' } }));

  const ctx = await resolveThreadRepairContext(tmp, { id: 'q-round2', thread: 'th-1', card: true });
  assert.deepEqual(ctx.anchor, { qa: 'q0', start: 0, end: 4, text: '首条划词锚点' });
  assert.deepEqual(ctx.retell, { qa: 'q0' });

  // 已有字段优先保留，不覆盖
  const partial = await resolveThreadRepairContext(tmp, { id: 'q-round2', thread: 'th-1', anchor: { qa: 'q0', start: 1, end: 2, text: '本次锚点' } });
  assert.equal(partial.anchor.text, '本次锚点');
  assert.deepEqual(partial.retell, { qa: 'q0' });

  // 无 thread 时返回空
  const none = await resolveThreadRepairContext(tmp, { id: 'q-no-thread' });
  assert.deepEqual(none, { anchor: null, retell: null });
});

test('api/ask: round-2 note card follow-up intercepts 720x340 steps, recovers thread anchor into repair prompt, and does not write anchor onto round-2 QA', async (t) => {
  const wideStepsView = {
    t: 'view',
    kind: 'steps',
    title: '慢启动翻页图',
    alt: '两步翻页图',
    steps: [{ md: '第一步' }, { md: '第二步' }],
    svg: "<svg viewBox='0 0 720 340'><rect x='30' y='60' width='200' height='80' style='fill:var(--accent-soft);stroke:var(--accent)'/><text x='130' y='106' text-anchor='middle' font-size='16'>发送端</text><line data-step='2' x1='230' y1='100' x2='460' y2='100' style='stroke:var(--accent);stroke-width:2'/><circle data-step='2' cx='500' cy='100' r='30' style='fill:var(--sheet);stroke:var(--ink-3)'/><text data-step='2' x='500' y='106' text-anchor='middle' font-size='16'>接收端</text></svg>",
  };
  const validCardView = {
    t: 'view',
    kind: 'draw',
    title: 'cwnd 窄卡图',
    alt: '300x180 小图',
    svg: "<svg viewBox='0 0 300 180'><rect x='16' y='45' width='90' height='60' rx='8' style='fill:var(--accent-soft);stroke:var(--accent)'/><text x='61' y='80' text-anchor='middle' font-size='14'>cwnd</text><line x1='106' y1='75' x2='184' y2='75' style='stroke:var(--accent);stroke-width:2'/><circle cx='220' cy='75' r='26' style='fill:var(--sheet);stroke:var(--ink-3)'/><text x='220' y='80' text-anchor='middle' font-size='14'>发送</text></svg>",
  };
  const first = L(TEXT1, wideStepsView);
  const h = await startServer(t, [first, JSON.stringify(validCardView)], { brief: '画面约定：用水管流量比喻 cwnd' });

  // 模拟该备注线程第 1 轮问答已落盘（带 anchor），同时放入一个损坏的 JSON 文件验证容错
  fs.writeFileSync(path.join(h.topicDir, 'data', 'qa', 'qa-card-r1.json'), JSON.stringify({
    id: 'qa-card-r1',
    q: 'cwnd 是什么？',
    at: 'Thu 2026-01-01 8:00 AM CST (UTC+08:00)',
    thread: 'th-note-1',
    card: true,
    anchor: { qa: 'q0', start: 10, end: 22, text: '拥塞窗口 cwnd' },
    blocks: [TEXT1, validCardView],
  }));
  fs.writeFileSync(path.join(h.topicDir, 'data', 'qa', 'broken-concurrent.json'), '{"id":"partial"');

  // 第 2 轮备注追问：前端清空 S.draft 后不再传 anchor 与 retell
  const lines = await ask(h, 'qa-card-r2', '那丢包之后会怎样？', {
    card: true,
    thread: 'th-note-1',
  });
  const end = lines[lines.length - 1];
  assert.equal(end.done, true);
  assert.equal(end.repairedBlocks, 1);
  assert.equal(end.droppedBlocks, 0);
  assert.equal(validateAnswer(end.text, { card: true }).ok, true);

  const st = h.state();
  assert.equal(st.calls, 2, '720x340 steps in card mode must trigger repair');
  const repairPrompt = st.prompts[1];
  assert.ok(repairPrompt.includes('steps') && repairPrompt.includes('窄卡'), 'repair prompt explains narrow-card steps rejection');
  assert.ok(repairPrompt.includes('拥塞窗口 cwnd'), 'repair prompt recovers thread anchor from round 1');
  assert.ok(repairPrompt.includes("viewBox='0 0 300 180'"), 'repair prompt keeps 300x180 card guidance');
  assert.equal(fs.existsSync(path.join(h.topicDir, 'data', 'qa', 'qa-card-r2.json')), false, 'online ask does not mutate/persist round-2 anchor');
});

test('api/ask: round-2 retell follow-up recovers thread retell guidance into repair prompt', async (t) => {
  const first = L(TEXT1, STYLE_VIEW);
  const h = await startServer(t, [first, JSON.stringify(GOOD_VIEW)]);

  // 模拟复述页第 1 轮已落盘（带 retell）
  fs.writeFileSync(path.join(h.topicDir, 'data', 'qa', 'qa-retell-r1.json'), JSON.stringify({
    id: 'qa-retell-r1',
    q: '我理解的是浏览器发请求后等服务器回包',
    at: 'Thu 2026-01-01 8:00 AM CST (UTC+08:00)',
    thread: 'th-retell-1',
    retell: { qa: 'q0' },
    blocks: [TEXT1, GOOD_VIEW],
  }));

  // 第 2 轮二次复述：请求中不再带 retell
  const lines = await ask(h, 'qa-retell-r2', '我再讲一遍：先 DNS 解析，再建 TCP 连接', {
    thread: 'th-retell-1',
  });
  const end = lines[lines.length - 1];
  assert.equal(end.done, true);
  assert.equal(end.repairedBlocks, 1);
  assert.equal(validateAnswer(end.text).ok, true);

  const st = h.state();
  assert.equal(st.calls, 2);
  assert.ok(st.prompts[1].includes('双图模型对比'), 'repair prompt recovers retell guidance from round 1');
});

test('buildBlockRepairPrompt includes strict semantic color token whitelist and forwards contrast violation details', async () => {
  const badContrastView = {
    t: 'view',
    kind: 'draw',
    title: '价值网络',
    alt: '评论员框',
    svg: "<svg viewBox='0 0 420 160'><rect x='40' y='40' width='180' height='60' rx='8' style='fill:var(--r-causes)'/><text x='130' y='76' text-anchor='middle'>价值网络</text><line x1='220' y1='70' x2='340' y2='70' style='stroke:var(--ink-2)'/></svg>",
  };
  const fixedView = {
    t: 'view',
    kind: 'draw',
    title: '价值网络',
    alt: '评论员框',
    svg: "<svg viewBox='0 0 420 160'><rect x='40' y='40' width='180' height='60' rx='8' style='fill:var(--marker);stroke:var(--r-causes)'/><text x='130' y='76' text-anchor='middle' style='fill:var(--marker-ink)'>价值网络</text><line x1='220' y1='70' x2='340' y2='70' style='stroke:var(--ink-2)'/></svg>",
  };

  const prompts = [];
  const r = await repairAnswer({
    text: L(TEXT1, badContrastView),
    question: '评论员网络的作用是什么？',
    run: async (prompt) => {
      prompts.push(prompt);
      return { text: JSON.stringify(fixedView) };
    },
  });
  assert.equal(r.calls, 1);
  assert.equal(r.repaired, 1);
  assert.equal(r.validation.ok, true, r.validation.errors.join('; '));

  const p = prompts[0];
  assert.ok(p.includes('color-mix'), 'repair prompt forbids color-mix');
  assert.ok(p.includes('渐变'), 'repair prompt forbids gradients');
  assert.ok(p.includes('--ok-soft') && p.includes('--accent-soft'), 'repair prompt lists whitelisted soft container tokens');
  assert.ok(p.includes('--r-causes/--ok/--r-contrast'), 'repair prompt restricts bright semantic tokens to stroke/arrow/text');
  assert.ok(p.includes('var(--r-causes)') && p.includes('价值网络'), 'repair prompt forwards specific contrast violation reason');
});

