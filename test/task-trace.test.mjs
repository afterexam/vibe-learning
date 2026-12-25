// 任务记录（sentry.mjs）：回答、做梦各记一条，成功失败都记；每个任务一个自己的 trace；不带学习者写的字。
// 起真的服务和真的 Sentry SDK，上报地址指到本机的假接口；模型是假的 claude 命令。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { task, step, startStep, taskOutcome, sampleRate, inRequest, __setSentryForTest } from '../sentry.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const hasSdk = !!(await import('@sentry/node-core/light').catch(() => null));
const needSdk = { skip: hasSdk ? false : '没装 @sentry/node-core（可选依赖）' };

const SVG = "<svg viewBox='0 0 720 220'><rect x='30' y='60' width='220' height='80' rx='10' style='fill:var(--accent-soft);stroke:var(--accent)'/><text x='140' y='106' text-anchor='middle' font-size='16'>浏览器</text><line x1='250' y1='100' x2='460' y2='100' style='stroke:var(--accent);stroke-width:2'/></svg>";
const VIEW = { t: 'view', kind: 'draw', title: '请求流向', alt: '一个框一条线', svg: SVG };
const BAD_VIEW = { ...VIEW, svg: SVG.replace('<rect', '<style>.x{fill:red}</style><rect') };
const SECRET = '绝密问题原文';
const ANSWER = '回答原文不该出现';
const text = { t: 'text', md: ANSWER };
const L = (...o) => o.map((x) => JSON.stringify(x)).join('\n');

const freePort = () => new Promise((ok) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => ok(port)); }); });
async function until(what, fn, ms = 20000) {
  for (const end = Date.now() + ms; Date.now() < end;) { const v = fn(); if (v) return v; await new Promise((r) => setTimeout(r, 50)); }
  assert.fail('等不到：' + what);
}

// topics：{ 项目名: { dream: [每次的输出] } }；answers：按顺序给的回答
async function start(t, { topics, answers = [], env = {} }) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-trace-'));
  const home = path.join(tmp, 'data');
  const bin = path.join(tmp, 'bin');
  fs.mkdirSync(bin);
  for (const [slug, o] of Object.entries(topics)) {
    const qa = path.join(home, slug, 'data', 'qa');
    fs.mkdirSync(qa, { recursive: true });
    fs.writeFileSync(path.join(home, slug, 'topic.json'), JSON.stringify({ slug, title: slug, scope: '测试', brief: '底稿', starters: ['问'] }));
    if (!o.dream) continue;
    const at = new Date(Date.now() - 3600000);
    fs.writeFileSync(path.join(qa, 'qa1.json'), JSON.stringify({ id: 'qa1', q: SECRET, at: at.toISOString(), blocks: [text] }));
    fs.utimesSync(path.join(qa, 'qa1.json'), at, at);
  }
  // 按工作目录（项目）分别数到第几次
  fs.writeFileSync(path.join(bin, 'claude'), `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path');
const topics = ${JSON.stringify(topics)}, answers = ${JSON.stringify(answers)};
process.stdin.resume().on('end', () => {
  const slug = path.basename(process.cwd()), f = ${JSON.stringify(tmp)} + '/n-' + slug;
  let n = 0; try { n = +fs.readFileSync(f, 'utf8'); } catch {}
  fs.writeFileSync(f, String(n + 1));
  const outs = topics[slug]?.dream || answers;
  const v = outs[Math.min(n, outs.length - 1)];
  const usage = { input_tokens: 10, cache_read_input_tokens: 5, output_tokens: 7 };
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: typeof v === 'string' ? v : JSON.stringify(v), usage }) + '\\n');
});
`, { mode: 0o755 });

  const sent = []; // [类型, 内容]
  const sink = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const lines = Buffer.concat(chunks).toString('utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
      for (let i = 1; i + 1 < lines.length; i += 2) sent.push([lines[i].type, lines[i + 1]]);
      res.end('{}');
    });
  });
  await new Promise((ok) => sink.listen(0, '127.0.0.1', ok));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [path.join(REPO, 'serve.mjs'), 'run'], {
    cwd: REPO,
    env: {
      ...process.env, HOME: tmp, USERPROFILE: tmp, VIBE_LEARNING_HOME: home, VIBE_LEARNING_PORT: String(port), VIBE_LEARNING_AGENT: 'claude', VIBE_LEARNING_DREAM: 'off',
      http_proxy: '', HTTP_PROXY: '', SENTRY_TRACES_SAMPLE_RATE: '', SENTRY_DSN: `http://key@127.0.0.1:${sink.address().port}/1`,
      PATH: bin + path.delimiter + process.env.PATH, ...env,
    },
    stdio: 'ignore',
  });
  t.after(async () => {
    const gone = new Promise((ok) => child.once('exit', ok));
    child.kill('SIGKILL');
    await gone;
    sink.closeAllConnections();
    sink.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  for (let i = 0; i < 100; i++) { try { if ((await fetch(base + '/__vl')).ok) break; } catch { /* 还没起来 */ } await new Promise((r) => setTimeout(r, 100)); }
  const tasks = (op) => sent.filter(([k, e]) => k === 'transaction' && e.contexts.trace.op === op).map(([, e]) => e);
  // 调模型那几步（gen_ai.*）SDK 不放在任务那条里，另外成批发
  const runs = (e) => sent.filter(([k]) => k === 'span').flatMap(([, b]) => b.items).filter((s) => s.trace_id === e.contexts.trace.trace_id)
    .map((s) => ({ ...s, data: Object.fromEntries(Object.entries(s.attributes).map(([k, v]) => [k, v.value])) })).sort((a, b) => a.start_timestamp - b.start_timestamp);
  return { base, sent, tasks, runs };
}
async function ask(h, id) {
  const r = await fetch(h.base + '/t1/api/ask', { method: 'POST', headers: { Origin: h.base, 'Content-Type': 'application/json' }, body: JSON.stringify({ turns: [{ role: 'user', content: SECRET }], qa: { id, q: SECRET, at: new Date().toISOString() } }) });
  assert.equal(r.status, 200);
  return (await r.text()).trim().split('\n').map((l) => JSON.parse(l)).at(-1);
}

test('回答：一次一条，成功也记；修图是里面的一步；两次回答的 trace 不同；不带原文', needSdk, async (t) => {
  const h = await start(t, { topics: { t1: {} }, answers: [L(text, VIEW), L(text, BAD_VIEW), JSON.stringify(VIEW)] });
  assert.equal((await ask(h, 'q1')).done, true);
  assert.equal((await ask(h, 'q2')).done, true);
  const [a, b] = await until('两条回答记录', () => h.tasks('task.answer').length === 2 && h.tasks('task.answer'));
  const da = a.contexts.trace.data;
  const db = b.contexts.trace.data;
  assert.equal(da['vl.outcome'], 'ok');
  assert.equal(da['vl.first_try_ok'], true);
  assert.equal(da['vl.node_id'], 'q1');
  assert.ok(da['vl.output_chars'] > 0);
  assert.equal(db['vl.outcome'], 'ok');
  assert.equal(db['vl.first_try_ok'], false);
  assert.equal(db['vl.repaired_blocks'], 1);
  assert.notEqual(a.contexts.trace.trace_id, b.contexts.trace.trace_id);
  await until('三次调模型', () => h.runs(a).length === 1 && h.runs(b).length === 2);
  assert.deepEqual(h.runs(b).map((s) => s.data['vl.phase']), ['answer', 'repair']);
  assert.ok(h.runs(b).every((s) => s.parent_span_id === b.contexts.trace.span_id));
  const run = h.runs(a)[0].data;
  assert.equal(run['vl.phase'], 'answer');
  assert.equal(run['gen_ai.usage.input_tokens'], 15, '读缓存的也算输入');
  assert.equal(run['gen_ai.usage.output_tokens'], 7);
  assert.equal(run['gen_ai.usage.total_tokens'], 22);
  for (const e of [a, b, h.runs(a), h.runs(b)]) for (const s of [SECRET, ANSWER, '请求流向']) assert.ok(!JSON.stringify(e).includes(s), '记录里带了原文：' + s);
});

test('做梦：重试后成功、两次都不行，各记一条；报错和它的任务在同一个 trace 里', needSdk, async (t) => {
  const good = { brief: '新底稿', starters: ['下一步？'], scope: '范围', digest: { subject: '数学', text: '学到哪' } };
  const h = await start(t, {
    topics: { good: { dream: [{ nope: 1 }, good] }, bad: { dream: ['不是 JSON'] } },
    env: { VIBE_LEARNING_DREAM: '', VIBE_LEARNING_DREAM_MIN_QA: '1', VIBE_LEARNING_DREAM_IDLE_MIN: '0', VIBE_LEARNING_DREAM_FIRST_MIN: '0.005', VIBE_LEARNING_DREAM_TICK_MIN: '60' },
  });
  const all = await until('两条做梦记录', () => h.tasks('task.dream').length === 2 && h.tasks('task.dream'));
  const by = (slug) => all.find((e) => e.contexts.trace.data['vl.slug'] === slug);
  const askOf = (e) => e.spans.find((s) => s.op === 'dream.ask');
  assert.equal(by('good').contexts.trace.data['vl.outcome'], 'ok');
  assert.equal(by('good').contexts.trace.data['vl.digest_chars'], 3);
  assert.equal(askOf(by('good')).data['vl.attempts'], 2);
  await until('两次调模型', () => h.runs(by('good')).length === 2);
  assert.ok(h.runs(by('good')).every((s) => s.parent_span_id === askOf(by('good')).span_id));
  assert.ok(!JSON.stringify(all).includes('不是 JSON'), '记录里带了模型输出');
  assert.equal(by('bad').contexts.trace.data['vl.outcome'], 'failed');
  assert.notEqual(by('bad').contexts.trace.status, 'ok');
  assert.equal(askOf(by('bad')).data['vl.error_code'], 'no_json');
  assert.notEqual(by('good').contexts.trace.trace_id, by('bad').contexts.trace.trace_id);
  const gaveUp = await until('放弃的报错', () => h.sent.find(([k, e]) => k === 'event' && e.tags?.error_code === 'gave_up'));
  assert.equal(gaveUp[1].contexts.trace.trace_id, by('bad').contexts.trace.trace_id);
});

test('SENTRY_TRACES_SAMPLE_RATE：空或乱写按 1，0 是不留', () => {
  assert.deepEqual([undefined, '', '0', '0.25', '2', 'x'].map((v) => sampleRate(v)), [1, 1, 0, 0.25, 1, 1]);
});

test('记录出错不影响任务：没开、SDK 坏了都照常运行一次；任务自己的错照样抛', async (t) => {
  t.after(() => __setSentryForTest(null));
  const boom = () => { throw new Error('sentry down'); };
  const badSpan = { setAttributes: boom, setStatus: boom, end: boom };
  const broken = [
    null,
    { startSpan: boom, startInactiveSpan: boom, withIsolationScope: boom, startNewTrace: boom },
    { startSpan: (o, f) => f(badSpan), startInactiveSpan: () => badSpan, withIsolationScope: (f) => f(), startNewTrace: (f) => f() },
  ];
  for (const s of broken) {
    __setSentryForTest(s);
    let n = 0;
    const v = await task({ op: 'x', name: 'x' }, () => step({ op: 'y', name: 'y' }, async (end) => { n++; startStep({ op: 'z', name: 'z' })('ok'); end('ok'); taskOutcome('ok'); return 42; }));
    assert.equal(v, 42);
    assert.equal(inRequest({ headers: {}, url: '/', method: 'GET' }, () => { n++; return 7; }), 7);
    assert.equal(n, 2);
    let m = 0;
    await assert.rejects(async () => task({ op: 'x', name: 'x' }, async () => { m++; throw new Error('任务的错'); }), /任务的错/);
    assert.throws(() => task({ op: 'x', name: 'x' }, () => { m++; throw new Error('任务的错'); }), /任务的错/);
    assert.equal(m, 2);
  }
});
