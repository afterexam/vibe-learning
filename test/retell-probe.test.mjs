// 复述先追问、再对答案：追问只有一句字、不补图；最多两轮，由页面数、服务端把关；讲错没改过来的记成误区
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { validateAnswer } from '../visual-validator.mjs';
import { askSignals, signalNote, mergePoints, pointsForTutor, pointsForDream } from '../mastery.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = fs.readFileSync(path.join(REPO, 'template.html'), 'utf8');
const slice = (a, b) => { const s = html.indexOf(a); const e = html.indexOf(b, s); assert.ok(s >= 0 && e > s, a); return html.slice(s, e); };
const ASK = '{"t":"text","ask":true,"md":"那两次不也确认了吗？"}';
const VIEW = '{"t":"view","kind":"draw","title":"你讲的模型","alt":"两个框","svg":"<svg viewBox=\'0 0 720 240\'><rect x=\'40\' y=\'40\' width=\'200\' height=\'80\' style=\'fill:var(--paper);stroke:var(--ok)\'/><text x=\'140\' y=\'86\' text-anchor=\'middle\' font-size=\'16\' style=\'fill:var(--ink)\'>客户端</text></svg>"}';
const FULL = '{"t":"text","md":"讲对了一半。"}\n' + VIEW;

test('校验：允许追问时一句话就合格；不允许、或者不是追问，照旧要有图', () => {
  assert.equal(validateAnswer(ASK, { askBack: true }).ok, true);
  assert.equal(validateAnswer(ASK).ok, false);
  assert.equal(validateAnswer('{"t":"text","md":"随便一句"}', { askBack: true }).ok, false);
  assert.equal(validateAnswer(FULL, { askBack: true }).ok, true);
});

test('平常提问不带「复述」那一节，别的节都在', () => {
  const spec = fs.readFileSync(path.join(REPO, 'answer-spec.md'), 'utf8');
  const plain = new Function('SPEC', 'return ' + /const SPEC_PLAIN = (.*);/.exec(html)[1])(spec);
  assert.ok(spec.includes('先追问一句') && !plain.includes('先追问一句') && !plain.includes('## 复述'));
  for (const h of spec.match(/^## .*/gm)) if (h !== '## 复述') assert.ok(plain.includes(h), h);
});

// 页面：数轮数、给模型的材料
function page(qas) {
  const S = { qas };
  const pageQAs = (t) => S.qas.filter((q) => (q.thread || '') === t);
  return new Function('arr', 'pageQAs', 'retellOf', 'answerText', slice('const ASK_ROUNDS', '// 课程：他在看笔记的哪一块') + '\nreturn { isAsk, askRounds, canProbe, probeBrief };')(
    (x) => (Array.isArray(x) ? x : []), pageQAs, (t) => (pageQAs(t).find((q) => q.retell) || {}).retell || null, (q) => q.blocks.map((b) => b.md || '').join(' '));
}
const say = (id, q, ask, o = {}) => ({ id, q, thread: 'rt', blocks: ask ? [{ t: 'text', md: ask, ask: true }] : [{ t: 'text', md: '对答案' }, { t: 'view', kind: 'draw' }], ...o });
const r0 = { retell: { qa: 'q1' } };

test('页面数轮数：最多追问两轮；对过答案以后重新数；点了直接对答案就不再问', () => {
  const one = page([say('a', '三次握手是确认双方都在', '那两次不也确认了吗？', r0)]);
  assert.equal(one.askRounds('rt'), 1);
  assert.equal(one.canProbe('rt'), true);
  assert.equal(one.canProbe('rt', true), false);
  assert.match(one.probeBrief('rt'), /已经追问过 1 次[\s\S]*他说：三次握手是确认双方都在\n你追问：那两次不也确认了吗？/);
  assert.match(one.probeBrief('rt', true), /直接对答案[^\n]*不再追问[^\n]*没补上/);
  const two = page([say('a', '甲', '问一？', r0), say('b', '乙', '问二？')]);
  assert.equal(two.canProbe('rt'), false);
  assert.match(two.probeBrief('rt'), /不能再追问，这次直接对答案/);
  const again = page([say('a', '甲', '问一？', r0), say('b', '乙', ''), say('c', '丙', '问三？')]);
  assert.equal(again.askRounds('rt'), 1);
  assert.ok(!again.probeBrief('rt').includes('甲'), '上一次复述的不混进来');
  assert.equal(page([{ id: 'x', q: 'x', blocks: [] }]).canProbe(''), false, '不是复述页');
});

test('api/ask：追问原样放行、不补图；不能再问了还追问，就请它直接对答案', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-probe-'));
  const root = path.join(tmp, 'home');
  const bin = path.join(tmp, 'bin');
  const calls = path.join(tmp, 'calls');
  for (const d of [path.join(root, 't1'), bin, calls]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(root, 't1', 'topic.json'), JSON.stringify({ slug: 't1', title: 't1', mode: 'deep', learner: 'x', brief: 'x' }));
  // 假模型：总想追问，直到提示词说这次不行
  fs.writeFileSync(path.join(bin, 'claude'), `#!/usr/bin/env node
const fs = require('node:fs');
const chunks = [];
process.stdin.on('data', (c) => chunks.push(c));
process.stdin.on('end', () => {
  const p = Buffer.concat(chunks).toString('utf8');
  fs.writeFileSync(${JSON.stringify(calls)} + '/' + fs.readdirSync(${JSON.stringify(calls)}).length, p);
  const out = p.includes('上一次又追问了') ? ${JSON.stringify(FULL)} : ${JSON.stringify(ASK)};
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: out }) + '\\n');
});
`, { mode: 0o755 });
  const port = await new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port: p } = s.address(); s.close(() => resolve(p)); }); });
  const base = `http://127.0.0.1:${port}`;
  const srv = spawn(process.execPath, [path.join(REPO, 'serve.mjs'), 'run'], { cwd: REPO, env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH, VIBE_LEARNING_HOME: root, VIBE_LEARNING_PORT: String(port), VIBE_LEARNING_AGENT: 'claude', VIBE_LEARNING_DREAM: 'off' }, stdio: 'ignore' });
  t.after(async () => {
    srv.kill('SIGTERM');
    await new Promise((r) => { const k = setTimeout(() => { srv.kill('SIGKILL'); r(); }, 2000); srv.once('exit', () => { clearTimeout(k); r(); }); });
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  for (let i = 0; i < 100; i++) { try { if ((await fetch(base + '/__vl')).ok) break; } catch { /* 还没起来 */ } await new Promise((r) => setTimeout(r, 100)); }
  const ask = async (id, qa) => {
    const before = fs.readdirSync(calls).length;
    const r = await fetch(base + '/t1/api/ask', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify({ turns: [{ role: 'user', content: '复述' }], mode: 'deep', qa: { id, at: new Date().toISOString(), q: '我来讲讲', thread: 'rt', ...qa } }) });
    const lines = (await r.text()).trim().split('\n').map((x) => JSON.parse(x));
    return { calls: fs.readdirSync(calls).length - before, last: lines.at(-1), all: JSON.stringify(lines) };
  };
  const a = await ask('a1', { ...r0, probe: true });
  assert.equal(a.calls, 1, '追问不触发补图');
  assert.ok(a.all.includes('那两次不也确认了吗'));
  const b = await ask('a2', { probe: false });
  assert.equal(b.calls, 2);
  assert.ok(JSON.stringify(b.last).includes('你讲的模型'), '最后给的是对答案');
});

test('做梦看得到追问的过程；没改过来的记成误区，讲对了划掉', () => {
  const qas = [{ id: 'q1', q: '丢包怎么办' }, { id: 'r1', q: '从头重传', thread: 'rt', ...r0, asked: true }, { id: 'r2', q: '直接对答案', thread: 'rt' }, { id: 'r3', q: '只重传丢的', thread: 'rt3', ...r0 }];
  const sigs = askSignals(qas);
  assert.match(signalNote(sigs.get('r1')), /导师这次只追问，还没对答案/);
  assert.match(signalNote(sigs.get('r2')), /他没接着讲，点了「直接对答案」/);
  const ctx = { known: new Set(qas.map((q) => q.id)), sigs, times: new Map() };
  const one = mergePoints([], [{ name: '重传', level: '讲过', retell: '偏', myth: '他以为丢一个包要从头重传，其实只重传丢的', qa: ['r2'] }], ctx).points;
  assert.match(pointsForTutor(one), /误区（[^）]*先用一句话点明[^）]*）：重传：他以为丢一个包要从头重传/);
  assert.match(pointsForDream(one), /；误区：他以为/);
  assert.equal(mergePoints(one, [{ id: 'p1', stuck: '' }], ctx).points[0].myth, one[0].myth, '没提到就留着');
  const two = mergePoints(one, [{ id: 'p1', level: '已掌握', retell: '对', qa: ['r3'] }], ctx).points;
  assert.equal(two[0].myth, undefined);
});
