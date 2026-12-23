// 定向修图（answer-repair.mjs + api/ask）：回答没过视觉校验时只修坏的那一块、或只补一张图，不整段重答、不清空页面上的字。
// 模型都是假的：单元测试注入 run()，集成测试用一个假的 claude 命令（和 visual-validator.test.mjs 同一套）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { repairAnswer, scanAnswer, buildBlockRepairPrompt, buildMissingViewPrompt } from '../answer-repair.mjs';
import { SVG_POLICY, validateAnswer, summarizeTelemetry, telemetryFilePath } from '../visual-validator.mjs';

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
});

test('single broken view block fails targeted repair -> triggers fallback missing-view repair and succeeds', async () => {
  const text = L(TEXT1, BROKEN_VIEW, TEXT2);
  const prompts = [];
  const metas = [];
  const r = await repairAnswer({
    text,
    question: '为什么网页一直转圈？',
    run: async (prompt, meta) => {
      prompts.push(prompt);
      metas.push(meta);
      if (meta.target === 'missing_fallback') return { text: JSON.stringify(GOOD_VIEW) };
      return { text: '不是合法 JSON' };
    },
  });
  assert.equal(r.calls, 3, '2 targeted repair attempts + 1 fallback missing-view attempt');
  assert.equal(r.dropped, 1);
  assert.equal(r.inserted, 1);
  assert.equal(r.repaired, 1);
  assert.equal(r.fallbackTriggered, true);
  assert.equal(r.validation.ok, true, r.validation.errors.join('; '));
  assert.ok(r.validation.viewCount > 0, 'remaining view count must be > 0');
  assert.equal(metas[2].target, 'missing_fallback');
  assert.ok(prompts[2].includes('补画一张图'));
  assert.ok(!prompts[2].includes('坏图'), 'dropped broken view should not pollute fallback answer context');
  const objs = scanAnswer(r.text).slots.map((s) => s.obj);
  assert.deepEqual(objs, [TEXT1, GOOD_VIEW, TEXT2]);
});

test('truncated unclosed JSON block fails targeted repair -> triggers fallback missing-view repair and succeeds', async () => {
  const text = JSON.stringify(TEXT1) + '\n{"t":"view","kind":"draw","title":"截断的图","svg":"<svg viewBox=\'0 0 720 200\'>';
  const metas = [];
  const r = await repairAnswer({
    text,
    question: '解释 TCP 握手',
    run: async (_prompt, meta) => {
      metas.push(meta);
      if (meta.target === 'missing_fallback') return { text: JSON.stringify(GOOD_VIEW) };
      return { text: '仍然不是 JSON' };
    },
  });
  assert.equal(r.calls, 3, '2 block repair attempts + 1 fallback attempt');
  assert.equal(r.dropped, 1);
  assert.equal(r.inserted, 1);
  assert.equal(r.repaired, 1);
  assert.equal(r.fallbackTriggered, true);
  assert.equal(r.validation.ok, true, r.validation.errors.join('; '));
  assert.ok(r.validation.viewCount > 0);
  assert.equal(metas[2].target, 'missing_fallback');
  const objs = scanAnswer(r.text).slots.map((s) => s.obj);
  assert.deepEqual(objs, [TEXT1, GOOD_VIEW]);
});

test('fallback missing-view repair also fails: bounded calls, fallbackTriggered=true, view_required=false', async () => {
  const text = L(TEXT1, BROKEN_VIEW);
  let calls = 0;
  const r = await repairAnswer({
    text,
    question: '解释 DNS',
    maxAttempts: 2,
    fallbackAttempts: 1,
    run: async () => { calls++; return { text: '无法生成 JSON' }; },
  });
  assert.equal(calls, 3, 'bounded at maxAttempts (2) + fallbackAttempts (1)');
  assert.equal(r.calls, 3);
  assert.equal(r.dropped, 1);
  assert.equal(r.inserted, 0);
  assert.equal(r.fallbackTriggered, true);
  assert.equal(r.validation.ok, false);
  assert.equal(r.validation.gates.view_required, false);
  assert.equal(r.validation.viewCount, 0);
  assert.deepEqual(scanAnswer(r.text).slots.map((s) => s.obj), [TEXT1]);
});

test('single-source view rules sync: repair and missing-view prompts include all 12 forbidden tags, data-anim, and controlled SMIL rules', () => {
  const blockPrompt = buildBlockRepairPrompt({ question: 'q'.repeat(5000), before: 'b'.repeat(5000), after: 'a'.repeat(5000), blockRaw: '{}', errors: ['错'] });
  const missingPrompt = buildMissingViewPrompt({ question: '问', answerText: 'x'.repeat(10000) });
  assert.ok(blockPrompt.length < 5000, 'blockPrompt length ' + blockPrompt.length);
  assert.ok(missingPrompt.length < 6000, 'missingPrompt length ' + missingPrompt.length);

  for (const [name, prompt] of [['blockPrompt', blockPrompt], ['missingPrompt', missingPrompt]]) {
    for (const tag of SVG_POLICY.forbidTags) {
      assert.ok(prompt.includes(`<${tag}>`), `${name} missing forbidden tag <${tag}>`);
    }
    for (const anim of SVG_POLICY.allowedDataAnims) {
      assert.ok(prompt.includes(anim), `${name} missing allowedDataAnim ${anim}`);
    }
    for (const smilTag of SVG_POLICY.smilTags) {
      assert.ok(prompt.includes(`<${smilTag}>`), `${name} missing SMIL tag <${smilTag}>`);
    }
    for (const attr of SVG_POLICY.smilAttrs) {
      assert.ok(prompt.includes(attr), `${name} missing SMIL attr ${attr}`);
    }
    assert.ok(prompt.includes(String(SVG_POLICY.maxSmilNodes)), `${name} missing maxSmilNodes`);
    assert.ok(prompt.includes(String(SVG_POLICY.minSmilDurMs / 1000) + 's'), `${name} missing minSmilDur`);
    for (const attr of ['data-focus', 'data-from', 'data-delay', 'data-dur']) {
      assert.ok(prompt.includes(attr), `${name} missing declarative attr ${attr}`);
    }
  }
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
async function startServer(t, outs, { delayFirstMs = 0 } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-targeted-repair-'));
  const fakeHome = path.join(tmp, 'home');
  const vlHome = path.join(fakeHome, '.vibe-learning');
  const binDir = path.join(tmp, 'bin');
  const stateFile = path.join(tmp, 'state.json');
  fs.mkdirSync(binDir, { recursive: true });
  const topicDir = path.join(vlHome, 'test-topic');
  fs.mkdirSync(path.join(topicDir, 'data', 'qa'), { recursive: true });
  fs.writeFileSync(path.join(topicDir, 'topic.json'), JSON.stringify({ slug: 'test-topic', title: '测试主题', learner: '初学者', scope: '测试', brief: '底稿', starters: ['问'] }));
  const stub = `#!/usr/bin/env node
const fs = require('node:fs');
const OUTS = ${JSON.stringify(outs)};
const DELAY_FIRST = ${Number(delayFirstMs) || 0};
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
  const emit = () => {
    process.stdout.write(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: out } } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: out }) + '\\n');
  };
  if (st.calls === 1 && DELAY_FIRST > 0) setTimeout(emit, DELAY_FIRST);
  else emit();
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

async function ask(h, id, q) {
  const res = await fetch(`${h.base}/test-topic/api/ask`, {
    method: 'POST',
    headers: { Origin: h.base, 'Content-Type': 'application/json' },
    body: JSON.stringify({ turns: [{ role: 'user', content: '【整段回答格式说明 MARKER-BASE-PROMPT】\n' + q }], qa: { id, q, at: 'Thu 2026-01-01 8:00 AM CST (UTC+08:00)' } }),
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

test('api/ask: single broken view fails targeted repair -> fallback missing-view succeeds with valid diagram', async (t) => {
  const first = L(TEXT1, BROKEN_VIEW, TEXT2);
  // 1: initial answer, 2-3: targeted block repair fails twice, 4: fallback missing-view succeeds
  const h = await startServer(t, [first, '无法修复', '无法修复', JSON.stringify(GOOD_VIEW)]);
  const lines = await ask(h, 'qa-tr-fb-ok', '为什么网页一直转圈？');
  const end = lines[lines.length - 1];
  assert.equal(end.done, true);
  assert.equal(end.droppedBlocks, 1);
  assert.equal(end.insertedBlocks, 1);
  assert.equal(end.visualDegraded, undefined);
  assert.equal(end.gates.view_required, true);
  assert.equal(validateAnswer(end.text).ok, true);
  assert.deepEqual(scanAnswer(end.text).slots.map((s) => s.obj), [TEXT1, GOOD_VIEW, TEXT2]);
  assert.equal(h.state().calls, 4);
  const tel = fs.readFileSync(telemetryFilePath(h.topicDir), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(tel[0].ok, true);
  assert.equal(tel[0].visualDegraded, false);
  const summary = summarizeTelemetry(h.topicDir);
  assert.equal(summary.visualDegradedTotal, 0);
});

test('api/ask: fallback also fails -> foreground stream, detached qa file, and telemetry mark visualDegraded', async (t) => {
  const first = L(TEXT1, BROKEN_VIEW);
  const h = await startServer(t, [first, '修不好', '修不好', '补图也失败'], { delayFirstMs: 300 });

  // 1) Foreground streaming request
  const lines = await ask(h, 'qa-tr-fb-fail-fg', '解释 DNS');
  const end = lines[lines.length - 1];
  assert.equal(end.done, true);
  assert.equal(end.droppedBlocks, 1);
  assert.equal(end.insertedBlocks, 0);
  assert.equal(end.gates.view_required, false);
  assert.equal(end.visualDegraded, true);
  assert.equal(end.degradedReason, 'missing_view_after_repair');
  assert.ok(end.text.includes('浏览器把**请求**发给服务器'), 'text preserved despite degradation');

  // 2) Detached request (client disconnects mid-stream -> persisted to data/qa/<id>.json)
  const hBg = await startServer(t, [first, '修不好', '修不好', '补图也失败'], { delayFirstMs: 2200 });
  const detachedId = 'qa-tr-fb-fail-bg';
  const url = new URL(`${hBg.base}/test-topic/api/ask`);
  await new Promise((resolve) => {
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname,
        method: 'POST',
        headers: { Origin: hBg.base, 'Content-Type': 'application/json' },
      },
      () => {},
    );
    req.on('error', () => resolve());
    req.end(JSON.stringify({
      turns: [{ role: 'user', content: '解释 DNS（后台）' }],
      qa: { id: detachedId, q: '解释 DNS（后台）', at: 'Thu 2026-01-01 8:05 AM CST (UTC+08:00)' },
    }));
    setTimeout(() => { req.destroy(); resolve(); }, 200);
  });

  const qaFile = path.join(hBg.topicDir, 'data', 'qa', `${detachedId}.json`);
  let saved = null;
  for (let i = 0; i < 60; i++) {
    if (fs.existsSync(qaFile)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(qaFile, 'utf8'));
        if (!parsed.pending) { saved = parsed; break; }
      } catch { /* wait */ }
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(saved, 'detached qa file should be persisted');
  assert.equal(saved.visualDegraded, true);
  assert.equal(saved.degradedReason, 'missing_view_after_repair');
  assert.equal(saved.dropped, 1);
  assert.ok(String(saved.raw || '').includes('浏览器把**请求**发给服务器'));

  // 3) Telemetry JSONL and summarizeTelemetry (foreground + detached)
  for (const dir of [h.topicDir, hBg.topicDir]) {
    const tel = fs.readFileSync(telemetryFilePath(dir), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(tel.length, 1);
    assert.equal(tel[0].visualDegraded, true);
    assert.equal(tel[0].degradedReason, 'missing_view_after_repair');
    assert.equal(tel[0].kept, true);
    assert.equal(tel[0].gates.view_required, false);
    const summary = summarizeTelemetry(dir);
    assert.equal(summary.visualDegradedTotal, 1);
  }
});
