import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { spawn, execFile, execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { renderTopic, HERE } from '../render.mjs';
import { recordFeedback, resetRate, cleanText, FEEDBACK_FILE, REASON_MAX } from '../feedback.mjs';
import { reportFeedback, __setSentryForTest } from '../sentry.mjs';
import { appendTelemetry, telemetryFilePath } from '../visual-validator.mjs';

const CHROME = process.env.CHROME || [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].find((p) => fs.existsSync(p));

function makeTopic(root, slug = 'fb-test') {
  const dir = path.join(root, slug);
  fs.mkdirSync(path.join(dir, 'data', 'qa'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'topic.json'), JSON.stringify({ slug, title: '赞踩测试', scope: '测试', learner: '测试', starters: ['一个问题'] }));
  const qa1 = { id: 'qa1', at: '2026-12-22T01:00:00Z', q: '第一个问题\n带换行', blocks: [{ t: 'text', md: '第一个回答，讲一段话。' }] };
  const qa2 = { id: 'qa2', at: '2026-12-22T02:00:00Z', q: '第二个问题', blocks: [{ t: 'text', md: '第二个回答。' }] };
  const n1 = { id: 'n1q', at: '2026-12-22T03:00:00Z', thread: 'n1', anchor: { qa: 'qa1', text: '第一个回答', start: 0, end: 5 }, q: '备注里问的', blocks: [{ t: 'text', md: '备注里的回答。' }] };
  for (const q of [qa1, qa2, n1]) fs.writeFileSync(path.join(dir, 'data', 'qa', q.id + '.json'), JSON.stringify(q));
  return { dir, slug, qas: [qa1, qa2, n1] };
}
const readLines = (root) => fs.readFileSync(path.join(root, FEEDBACK_FILE), 'utf8').trim().split('\n').map((l) => JSON.parse(l));

test('recordFeedback appends JSONL, reports up/down but not clears, validates input', () => {
  resetRate();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-fb-unit-'));
  const { dir, slug } = makeTopic(root);
  const calls = [];
  const report = (vote, info) => calls.push({ vote, info });

  let r = recordFeedback({ root, dir, slug, body: { qa: 'qa1', vote: 'up' }, report });
  assert.equal(r.code, 200);
  r = recordFeedback({ root, dir, slug, body: { qa: 'qa1', vote: 'down' }, report });
  assert.equal(r.code, 200);
  r = recordFeedback({ root, dir, slug, body: { qa: 'qa1', vote: null }, report });
  assert.equal(r.code, 200);
  r = recordFeedback({ root, dir, slug, body: { qa: 'n1q', vote: 'down', reason: '图\u0007看不懂\n太乱' + 'x'.repeat(900) }, report });
  assert.equal(r.code, 200);
  assert.equal(r.body.kind, 'reason');

  const lines = readLines(root);
  assert.deepEqual(lines.map((l) => l.vote), ['up', 'down', null, 'down']);
  assert.deepEqual(lines.map((l) => l.kind), ['vote', 'vote', 'vote', 'reason']);
  assert.equal(lines[0].answerId, 'qa1');
  assert.equal(lines[0].slug, slug);
  assert.equal(lines[0].page, '');
  assert.equal(lines[0].questionKey, '第一个问题 带换行');
  assert.ok(!Number.isNaN(Date.parse(lines[0].ts)));
  assert.equal(lines[3].page, 'n1');
  assert.equal(lines[3].reason.length, REASON_MAX);
  assert.ok(lines[3].reason.startsWith('图 看不懂 太乱'));
  assert.doesNotMatch(lines[3].reason, /[\u0000-\u001f]/);

  // 清掉不报；赞、踩、原因各报一条
  assert.deepEqual(calls.map((c) => [c.vote, c.info.kind]), [['up', 'vote'], ['down', 'vote'], ['down', 'reason']]);
  assert.equal(calls[2].info.reason, lines[3].reason);
  assert.equal(calls[0].info.answerId, 'qa1');

  // 校验
  assert.equal(recordFeedback({ root, dir, slug, body: { qa: 'qa1', vote: 'meh' }, report }).code, 400);
  assert.equal(recordFeedback({ root, dir, slug, body: { qa: '../x', vote: 'up' }, report }).code, 400);
  assert.equal(recordFeedback({ root, dir, slug, body: { qa: 'nope', vote: 'up' }, report }).code, 404);
  assert.equal(recordFeedback({ root, dir, slug, body: { qa: 'qa1', vote: null, reason: 'x' }, report }).code, 400);
  assert.equal(recordFeedback({ root, dir, slug, body: { qa: 'qa1', vote: 'up', reason: 5 }, report }).code, 400);
  assert.equal(recordFeedback({ root, dir, slug, body: [], report }).code, 400);
  assert.equal(readLines(root).length, 4);

  // Sentry 出错也不影响保存
  r = recordFeedback({ root, dir, slug, body: { qa: 'qa2', vote: 'up' }, report: () => { throw new Error('sentry down'); } });
  assert.equal(r.code, 200);
  assert.equal(readLines(root).length, 5);

  // 限速
  resetRate();
  let last;
  for (let i = 0; i < 45; i++) last = recordFeedback({ root, dir, slug, body: { qa: 'qa2', vote: 'up' }, now: 1000 });
  assert.equal(last.code, 429);
  resetRate();
  assert.equal(cleanText('a\u0000b\r\nc', 10), 'a b c');
});

test('reportFeedback sends one Sentry message per vote with tags, extra and fingerprint (mocked)', () => {
  assert.equal(reportFeedback('up', {}), false, 'no-op without SENTRY_DSN');
  const events = [];
  const fake = {
    withScope(fn) {
      const sc = { tags: {}, extra: {}, level: null, fp: null, setLevel(l) { this.level = l; }, setTag(k, v) { this.tags[k] = v; }, setExtra(k, v) { this.extra[k] = v; }, setContext() {}, setFingerprint(f) { this.fp = f; } };
      fn(sc);
      events.push(sc);
    },
    captureMessage(msg, level) { events.at(-1)?.msgs?.push(msg); this.last = { msg, level }; this.all = (this.all || []).concat({ msg, level }); },
  };
  __setSentryForTest(fake);
  try {
    assert.equal(reportFeedback('up', { kind: 'vote', slug: 'fb-test', page: '', answerId: 'qa1', questionKey: 'q'.repeat(300) }), true);
    assert.equal(reportFeedback('down', { kind: 'vote', slug: 'fb-test', page: 'n1', answerId: 'n1q', questionKey: '问' }), true);
    assert.equal(reportFeedback('down', { kind: 'reason', slug: 'fb-test', page: 'n1', answerId: 'n1q', reason: 'r'.repeat(800) }), true);
    assert.equal(reportFeedback(null, {}), false);
    assert.deepEqual(fake.all, [
      { msg: 'answer feedback: up', level: 'info' },
      { msg: 'answer feedback: down', level: 'warning' },
      { msg: 'answer feedback: down', level: 'warning' },
    ]);
    assert.deepEqual(events.map((e) => e.fp), [['answer-feedback', 'up'], ['answer-feedback', 'down'], ['answer-feedback', 'down']]);
    assert.equal(events[0].tags['feedback.vote'], 'up');
    assert.equal(events[0].tags['feedback.page'], 'fb-test');
    assert.equal(events[0].tags['feedback.kind'], 'vote');
    assert.equal(events[1].tags['feedback.page'], 'fb-test#n1');
    assert.equal(events[2].tags['feedback.kind'], 'reason');
    assert.equal(events[0].extra.answer_id, 'qa1');
    assert.equal(events[0].extra.question_key.length, 200);
    assert.equal(events[2].extra.reason.length, 500);
    for (const e of events) for (const k of Object.keys(e.extra)) assert.doesNotMatch(k, /ip|cookie|user|email/i);
    // Sentry 自己抛错：吞掉
    __setSentryForTest({ withScope() { throw new Error('boom'); } });
    assert.equal(reportFeedback('up', { answerId: 'x' }), false);
  } finally {
    __setSentryForTest(null);
  }
});

function freePort() {
  return new Promise((ok, no) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => ok(port)); }); s.on('error', no); });
}

test('POST /<slug>/api/feedback: origin, content-type, body size, gate, write', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-fb-srv-'));
  const { slug } = makeTopic(home);
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const env = { ...process.env, VIBE_LEARNING_HOME: home, VIBE_LEARNING_PORT: String(port), SENTRY_DSN: '' };
  const child = spawn(process.execPath, [path.join(HERE, 'serve.mjs'), 'run'], { env, stdio: 'ignore' });
  t.after(() => { child.kill('SIGKILL'); fs.rmSync(home, { recursive: true, force: true }); });
  let up = false;
  for (let i = 0; i < 60 && !up; i++) { try { up = (await fetch(base + '/__vl')).ok; } catch { await new Promise((r) => setTimeout(r, 100)); } }
  assert.ok(up, 'server up');
  const url = `${base}/${slug}/api/feedback`;
  const post = (body, headers = {}) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base, ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });

  let r = await post({ qa: 'qa1', vote: 'up' });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true, vote: 'up', kind: 'vote' });
  r = await post({ qa: 'qa1', vote: 'up', reason: '讲得清楚' });
  assert.equal(r.status, 200);
  r = await post({ qa: 'qa1', vote: 'up' }, { Origin: 'https://evil.example' });
  assert.equal(r.status, 403);
  r = await post('qa=qa1', { 'Content-Type': 'application/x-www-form-urlencoded' });
  assert.equal(r.status, 415);
  r = await post({ qa: 'qa1', vote: 'up', reason: 'x'.repeat(5000) });
  assert.equal(r.status, 413);
  r = await post({ qa: 'missing', vote: 'down' });
  assert.equal(r.status, 404);
  r = await fetch(`${base}/nope-topic/api/feedback`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: '{}' });
  assert.equal(r.status, 404);
  const lines = readLines(home);
  assert.equal(lines.length, 2);
  assert.equal(lines[1].reason, '讲得清楚');
});

test('template: feedback buttons render under answers, toggle/switch/clear, persist locally, reason box opens and closes', { skip: !CHROME }, () => {
  const html = fs.readFileSync(path.join(HERE, 'template.html'), 'utf8');
  // 一步步的图记页的那一行还在（stepAt invariant）
  assert.match(html, /\n\s*if \(st\.dataset\.key\) S\.stepAt\[st\.dataset\.key\] = k;/);
  // 正在写的回答不给赞踩
  const pend = html.slice(html.indexOf('function pendingInner'), html.indexOf('function pendingInner') + 1500);
  assert.doesNotMatch(pend, /fbHTML/);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-fb-dom-'));
  try {
    const { dir, slug, qas } = makeTopic(tmp);
    const baseHtml = renderTopic(dir).replaceAll('"/_vendor/', '"' + pathToFileURL(path.join(HERE, 'vendor')).href + '/');
    const data = JSON.stringify({ qa: qas }).replace(/</g, '\\u003c');
    const probe = `<script>try { localStorage.clear(); localStorage.setItem('vl:${slug}:fb', JSON.stringify({ qa2: 'down' })); } catch (e) {} window.__VL_DATA = ${data}; window.__E = []; addEventListener('error', (e) => __E.push(String(e.message)));</script>`;
    const runner = `<script>
setTimeout(() => {
  const res = {};
  const box = (id) => document.querySelector('#main .fb[data-fb="' + id + '"]');
  const st = (id) => [...box(id).querySelectorAll('[data-fbv]')].map((b) => b.getAttribute('aria-pressed')).join(',');
  res.count = document.querySelectorAll('#main .qa .fb').length;
  res.labels = [...box('qa1').querySelectorAll('[data-fbv]')].map((b) => b.getAttribute('aria-label')).join(',');
  res.size = (() => { const r = box('qa1').querySelector('[data-fbv]').getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)]; })();
  res.outsideA = !box('qa1').closest('.a');
  res.restored = st('qa2');
  res.s0 = st('qa1');
  box('qa1').querySelector('[data-fbv="up"]').click();
  res.s1 = st('qa1');
  res.reasonOpen = !!box('qa1').querySelector('.fb-in');
  res.placeholder = box('qa1').querySelector('.fb-in') && box('qa1').querySelector('.fb-in').placeholder;
  res.focusKept = document.activeElement && document.activeElement.dataset.fbv;
  box('qa1').querySelector('[data-fbv="down"]').click();
  res.s2 = st('qa1');
  res.stored2 = JSON.parse(localStorage.getItem('vl:${slug}:fb')).qa1;
  const inp = box('qa1').querySelector('.fb-in');
  inp.focus();
  inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  res.escClosed = !box('qa1').querySelector('.fb-in');
  res.escFocus = document.activeElement && document.activeElement.dataset.fbv;
  res.s3 = st('qa1');
  box('qa1').querySelector('[data-fbv="down"]').click();
  res.s4 = st('qa1');
  res.clearedClosed = !box('qa1').querySelector('.fb-in');
  res.stored4 = JSON.parse(localStorage.getItem('vl:${slug}:fb')).qa1 === undefined;
  box('qa2').querySelector('[data-fbv="up"]').click();
  const in2 = box('qa2').querySelector('.fb-in');
  in2.value = '图很好';
  in2.dispatchEvent(new Event('input', { bubbles: true }));
  in2.form.requestSubmit();
  res.submitClosed = !box('qa2').querySelector('.fb-in');
  res.s5 = st('qa2');
  res.cardFb = document.querySelectorAll('#rail .card .fb[data-fb="n1q"], #main > .card .fb[data-fb="n1q"]').length;
  setTimeout(() => {
    res.toast = document.getElementById('toast').textContent;
    res.errors = __E;
    const pre = document.createElement('pre'); pre.id = 'fb-result'; pre.textContent = JSON.stringify(res); document.body.appendChild(pre);
  }, 100);
}, 1500);
</script>`;
    const file = path.join(tmp, 'index.html');
    fs.writeFileSync(file, baseHtml.replace('<div class="app"', probe + '\n<div class="app"').replace(/<\/html>\s*$/, runner + '\n</html>\n'));
    const dom = execFileSync(CHROME, ['--headless=new', '--no-sandbox', '--disable-gpu', '--allow-file-access-from-files', '--window-size=1500,1000', '--virtual-time-budget=6000', '--user-data-dir=' + path.join(tmp, 'prof'), '--dump-dom', pathToFileURL(file).href], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
    const m = dom.match(/<pre id="fb-result">([\s\S]*?)<\/pre>/);
    assert.ok(m, 'fb-result rendered');
    const res = JSON.parse(m[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&'));
    assert.deepEqual(res.errors, []);
    assert.equal(res.count, 2, 'one bar under each answer on the main page');
    assert.equal(res.labels, '赞,踩');
    assert.ok(res.size[0] >= 24 && res.size[0] <= 28 && res.size[1] >= 24 && res.size[1] <= 28, 'hit target ~24-28px: ' + res.size);
    assert.equal(res.outsideA, true, 'bar sits outside .a so anchors/marks are unaffected');
    assert.equal(res.restored, 'false,true', 'state restored from localStorage');
    assert.equal(res.s0, 'false,false');
    assert.equal(res.s1, 'true,false');
    assert.equal(res.reasonOpen, true);
    assert.equal(res.placeholder, '可选：说说原因');
    assert.equal(res.focusKept, 'up');
    assert.equal(res.s2, 'false,true', 'clicking the other switches');
    assert.equal(res.stored2, 'down');
    assert.equal(res.escClosed, true);
    assert.equal(res.escFocus, 'down');
    assert.equal(res.s3, 'false,true', 'Esc keeps the vote');
    assert.equal(res.s4, 'false,false', 'clicking again clears');
    assert.equal(res.clearedClosed, true);
    assert.equal(res.stored4, true);
    assert.equal(res.submitClosed, true);
    assert.equal(res.s5, 'true,false');
    assert.match(res.toast, /收到/);
    assert.equal(res.cardFb, 1, 'answers inside note cards get a bar too');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('recordFeedback enriches feedback.jsonl and report callback from QA metadata and visual-quality.jsonl with graceful fallback', () => {
  resetRate();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-fb-enrich-'));
  try {
    const { dir, slug } = makeTopic(root);
    // 1. QA with rich blocks + multiple telemetry entries (older, newer, svg_strip) -> picks latest matching qaId
    const qaRich = {
      id: 'qa-rich',
      at: '2026-12-22T04:00:00Z',
      q: '解释 TCP 三次握手',
      model: 'qa-fallback-model',
      blocks: [
        { t: 'text', md: '先看流程。' },
        { t: 'view', kind: 'steps', title: '握手', alt: '握手', svg: '<svg viewBox="0 0 100 100"></svg>' },
        { t: 'view', kind: 'draw', title: '状态', alt: '状态', svg: '<svg viewBox="0 0 100 100"></svg>' },
        { t: 'view', kind: 'draw', title: '重复类型去重', alt: '图', svg: '<svg viewBox="0 0 100 100"></svg>' },
      ],
    };
    fs.writeFileSync(path.join(dir, 'data', 'qa', 'qa-rich.json'), JSON.stringify(qaRich));
    appendTelemetry(dir, {
      endpoint: 'ask', qaId: 'qa-rich', mode: 'claude', model: 'old-model',
      ok: false, initialOk: false, repairAttempts: 0, repairedBlocks: 0, bestEffortBlocks: 0, droppedBlocks: 0, insertedBlocks: 0,
    });
    appendTelemetry(dir, {
      endpoint: 'ask', qaId: 'qa-rich', mode: 'balanced', model: 'wajo-fo',
      ok: true, initialOk: false, repairAttempts: 1, repairedBlocks: 1, bestEffortBlocks: 1, droppedBlocks: 0, insertedBlocks: 1,
    });
    fs.appendFileSync(telemetryFilePath(dir), JSON.stringify({ event: 'svg_strip', qaId: 'qa-rich', removedCount: 1 }) + '\n', 'utf8');

    // 2. QA saved with raw + QA-level quality metadata (no telemetry entry)
    const qaRaw = {
      id: 'qa-raw',
      at: '2026-12-22T04:01:00Z',
      q: '离线保存的回答',
      raw: JSON.stringify({ t: 'text', md: '一段字' }) + '\n' + JSON.stringify({ t: 'view', kind: 'draw', title: '图', alt: '图', svg: '<svg viewBox="0 0 10 10"></svg>' }),
      model: 'opus',
      repairAttempts: 2,
      gates: { json_format: true, view_required: false },
      repairedBlocks: 0,
      bestEffortBlocks: 0,
      droppedBlocks: 1,
      insertedBlocks: 0,
      interrupted: true,
    };
    fs.writeFileSync(path.join(dir, 'data', 'qa', 'qa-raw.json'), JSON.stringify(qaRaw));

    const reports = [];
    const report = (vote, info) => reports.push({ vote, info });

    let r = recordFeedback({ root, dir, slug, body: { qa: 'qa-rich', vote: 'down', reason: '图有降级' }, report });
    assert.equal(r.code, 200);
    r = recordFeedback({ root, dir, slug, body: { qa: 'qa-raw', vote: 'down' }, report });
    assert.equal(r.code, 200);
    // 3. Historical QA without telemetry or quality fields
    r = recordFeedback({ root, dir, slug, body: { qa: 'qa1', vote: 'up' }, report });
    assert.equal(r.code, 200);

    // 4. Corrupt telemetry file must not break feedback save
    fs.writeFileSync(telemetryFilePath(dir), '{not-json\n{"qaId":"qa2"\n', 'utf8');
    r = recordFeedback({ root, dir, slug, body: { qa: 'qa2', vote: 'up' }, report });
    assert.equal(r.code, 200);

    const lines = readLines(root);
    assert.equal(lines.length, 4);

    // Verify enriched telemetry-matched record
    assert.equal(lines[0].mode, 'balanced');
    assert.equal(lines[0].model, 'wajo-fo');
    assert.equal(lines[0].blockCount, 4);
    assert.deepEqual(lines[0].viewKinds, ['steps', 'draw']);
    assert.equal(lines[0].validationOk, true);
    assert.equal(lines[0].initialOk, false);
    assert.equal(lines[0].repairAttempts, 1);
    assert.equal(lines[0].repairedBlocks, 1);
    assert.equal(lines[0].bestEffortBlocks, 1);
    assert.equal(lines[0].droppedBlocks, 0);
    assert.equal(lines[0].insertedBlocks, 1);
    assert.equal(lines[0].interrupted, false);
    assert.equal(reports[0].info.mode, 'balanced');
    assert.equal(reports[0].info.model, 'wajo-fo');
    assert.deepEqual(reports[0].info.viewKinds, ['steps', 'draw']);

    // Verify QA-level fallback record (raw parsed + interrupted + dropped)
    assert.equal(lines[1].mode, 'unknown');
    assert.equal(lines[1].model, 'opus');
    assert.equal(lines[1].blockCount, 2);
    assert.deepEqual(lines[1].viewKinds, ['draw']);
    assert.equal(lines[1].validationOk, false);
    assert.equal(lines[1].initialOk, null);
    assert.equal(lines[1].repairAttempts, 2);
    assert.equal(lines[1].droppedBlocks, 1);
    assert.equal(lines[1].interrupted, true);

    // Verify historical QA graceful defaults
    assert.equal(lines[2].mode, 'unknown');
    assert.equal(lines[2].model, 'unknown');
    assert.equal(lines[2].blockCount, 1);
    assert.deepEqual(lines[2].viewKinds, []);
    assert.equal(lines[2].validationOk, null);
    assert.equal(lines[2].initialOk, null);
    assert.equal(lines[2].repairAttempts, 0);
    assert.equal(lines[2].repairedBlocks, 0);
    assert.equal(lines[2].bestEffortBlocks, 0);
    assert.equal(lines[2].droppedBlocks, 0);
    assert.equal(lines[2].insertedBlocks, 0);
    assert.equal(lines[2].interrupted, false);
  } finally {
    resetRate();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('reportFeedback includes low-cardinality quality attribution tags and structured extra without PII', () => {
  const events = [];
  const fake = {
    withScope(fn) {
      const sc = { tags: {}, extra: {}, level: null, fp: null, setLevel(l) { this.level = l; }, setTag(k, v) { this.tags[k] = v; }, setExtra(k, v) { this.extra[k] = v; }, setContext() {}, setFingerprint(f) { this.fp = f; } };
      fn(sc);
      events.push(sc);
    },
    captureMessage(msg, level) { this.all = (this.all || []).concat({ msg, level }); },
  };
  __setSentryForTest(fake);
  try {
    assert.equal(reportFeedback('up', {
      kind: 'vote', slug: 'fb-test', page: '', answerId: 'qa-ok', questionKey: '什么是 HTTP',
      mode: 'claude', model: 'opus', blockCount: 2, viewKinds: ['draw'],
      validationOk: true, initialOk: true, repairAttempts: 0, repairedBlocks: 0, bestEffortBlocks: 0, droppedBlocks: 0, insertedBlocks: 0, interrupted: false,
    }), true);
    assert.equal(reportFeedback('down', {
      kind: 'reason', slug: 'fb-test', page: 'n1', answerId: 'qa-deg', questionKey: '什么是 TCP', reason: '图太乱',
      mode: 'balanced', model: 'wajo-fo', blockCount: 3, viewKinds: ['steps', 'draw'],
      validationOk: false, initialOk: false, repairAttempts: 2, repairedBlocks: 1, bestEffortBlocks: 1, droppedBlocks: 1, insertedBlocks: 0, interrupted: false,
    }), true);

    assert.equal(events.length, 2);
    // Up event: clean pass
    assert.deepEqual(events[0].fp, ['answer-feedback', 'up']);
    assert.equal(events[0].tags['feedback.mode'], 'claude');
    assert.equal(events[0].tags['feedback.model'], 'opus');
    assert.equal(events[0].tags['feedback.validation'], 'pass');
    assert.equal(events[0].tags['feedback.repaired'], 'no');
    assert.equal(events[0].tags['feedback.degraded'], 'no');
    assert.equal(events[0].extra.block_count, 2);
    assert.deepEqual(events[0].extra.view_kinds, ['draw']);
    assert.equal(events[0].extra.validation_ok, true);
    assert.equal(events[0].extra.repair_attempts, 0);

    // Down event: repaired + degraded + failed validation
    assert.deepEqual(events[1].fp, ['answer-feedback', 'down']);
    assert.equal(events[1].tags['feedback.mode'], 'balanced');
    assert.equal(events[1].tags['feedback.model'], 'wajo-fo');
    assert.equal(events[1].tags['feedback.validation'], 'fail');
    assert.equal(events[1].tags['feedback.repaired'], 'yes');
    assert.equal(events[1].tags['feedback.degraded'], 'yes');
    assert.equal(events[1].extra.block_count, 3);
    assert.deepEqual(events[1].extra.view_kinds, ['steps', 'draw']);
    assert.equal(events[1].extra.validation_ok, false);
    assert.equal(events[1].extra.initial_ok, false);
    assert.equal(events[1].extra.repair_attempts, 2);
    assert.equal(events[1].extra.repaired_blocks, 1);
    assert.equal(events[1].extra.best_effort_blocks, 1);
    assert.equal(events[1].extra.dropped_blocks, 1);
    assert.equal(events[1].extra.interrupted, false);

    // Zero PII constraint
    for (const e of events) {
      for (const k of Object.keys(e.tags)) assert.doesNotMatch(k, /ip|cookie|user|email/i);
      for (const k of Object.keys(e.extra)) assert.doesNotMatch(k, /ip|cookie|user|email/i);
    }
  } finally {
    __setSentryForTest(null);
  }
});

test('template: setVote rolls back state on HTTP 500 or network failure, retries original vote, and guards concurrent clicks', { skip: !CHROME }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-fb-rollback-'));
  const { dir, slug, qas } = makeTopic(tmp);
  const vendorDir = path.join(HERE, 'vendor');
  const baseHtml = renderTopic(dir);
  const data = JSON.stringify({ qa: qas }).replace(/</g, '\\u003c');
  const received = [];
  let reqCount = 0;

  const probe = `<script>try { localStorage.clear(); localStorage.setItem('vl:${slug}:fb', JSON.stringify({ qa2: 'down' })); } catch (e) {} window.__VL_DATA = ${data}; window.__E = []; addEventListener('error', (e) => __E.push(String(e.message)));</script>`;
  const runner = `<script>
setTimeout(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const box = (id) => document.querySelector('#main .fb[data-fb="' + id + '"]');
  const st = (id) => [...box(id).querySelectorAll('[data-fbv]')].map((b) => b.getAttribute('aria-pressed')).join(',');
  const stored = (id) => (JSON.parse(localStorage.getItem('vl:${slug}:fb') || '{}'))[id] ?? null;
  const res = {};

  // 1. Click 'up' on qa1 -> server returns 500 -> must roll back state, localStorage, reason box, and show toast
  box('qa1').querySelector('[data-fbv="up"]').click();
  res.optimistic1 = st('qa1');
  await sleep(150);
  res.after500 = st('qa1');
  res.storedAfter500 = stored('qa1');
  res.reasonAfter500 = !!box('qa1').querySelector('.fb-in');
  res.toastAfter500 = document.getElementById('toast').textContent;

  // 2. Click 'up' on qa1 again -> must retry vote: 'up' (not null!) -> server returns 200
  box('qa1').querySelector('[data-fbv="up"]').click();
  await sleep(150);
  res.afterRetry = st('qa1');
  res.storedAfterRetry = stored('qa1');

  // 3. Switch qa2 from 'down' to 'up' -> network error (socket destroyed) -> must roll back to 'down'
  box('qa2').querySelector('[data-fbv="up"]').click();
  await sleep(150);
  res.afterNetErr = st('qa2');
  res.storedAfterNetErr = stored('qa2');

  // 4. Concurrent clicks on qa2: click 'up' (slow 500), immediately click 'down' (fast 200) -> stale failure must not clobber 'down'
  box('qa2').querySelector('[data-fbv="up"]').click();
  await sleep(10);
  box('qa2').querySelector('[data-fbv="down"]').click();
  await sleep(300);
  res.afterConcurrent = st('qa2');
  res.storedAfterConcurrent = stored('qa2');
  res.errors = __E;

  const pre = document.createElement('pre');
  pre.id = 'fb-rollback-result';
  pre.textContent = JSON.stringify(res);
  document.body.appendChild(pre);
}, 1200);
</script>`;

  const pageHtml = baseHtml
    .replace('<div class="app"', probe + '\n<div class="app"')
    .replace(/<\/html>\s*$/, runner + '\n</html>\n');

  const srv = http.createServer((req, res) => {
    const urlPath = (req.url || '/').split('?')[0];
    if (urlPath === '/' || urlPath === `/${slug}/`) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(pageHtml);
      return;
    }
    if (urlPath.startsWith('/_vendor/')) {
      const f = path.join(vendorDir, path.basename(urlPath));
      if (fs.existsSync(f)) {
        const ct = f.endsWith('.css') ? 'text/css' : f.endsWith('.js') ? 'application/javascript' : 'application/octet-stream';
        res.writeHead(200, { 'Content-Type': ct });
        res.end(fs.readFileSync(f));
        return;
      }
    }
    if (req.method === 'POST' && urlPath.endsWith('/api/feedback')) {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}');
        reqCount++;
        received.push(parsed);
        if (reqCount === 1) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'write' }));
        } else if (reqCount === 2) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, vote: parsed.vote, kind: 'vote' }));
        } else if (reqCount === 3) {
          // Simulate network drop
          req.socket.destroy();
        } else if (reqCount === 4) {
          // Slow 500 (stale request in concurrent pair)
          setTimeout(() => {
            if (!res.writableEnded) {
              res.writeHead(500, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: 'write' }));
            }
          }, 120);
        } else {
          // Fast 200 (latest request in concurrent pair)
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, vote: parsed.vote, kind: 'vote' }));
        }
      });
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });

  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  t.after(() => { srv.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

  const dom = await new Promise((resolve, reject) => {
    execFile(
      CHROME,
      ['--headless=new', '--no-sandbox', '--disable-gpu', '--window-size=1500,1000', '--virtual-time-budget=6000', '--user-data-dir=' + path.join(tmp, 'prof'), '--dump-dom', `http://127.0.0.1:${port}/${slug}/`],
      { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 },
      (err, stdout) => (err ? reject(err) : resolve(stdout)),
    );
  });
  const m = dom.match(/<pre id="fb-rollback-result">([\s\S]*?)<\/pre>/);
  assert.ok(m, 'fb-rollback-result rendered');
  const res = JSON.parse(m[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&'));

  assert.deepEqual(res.errors, []);
  assert.equal(res.optimistic1, 'true,false', 'optimistic highlight applied immediately');
  assert.equal(res.after500, 'false,false', 'aria-pressed rolled back after 500');
  assert.equal(res.storedAfter500, null, 'localStorage rolled back after 500');
  assert.equal(res.reasonAfter500, false, 'reason box closed after 500 rollback');
  assert.match(res.toastAfter500, /没存上/);

  // Retrying the same button sends vote: 'up' (not null!)
  assert.deepEqual(received[0], { qa: 'qa1', vote: 'up' });
  assert.deepEqual(received[1], { qa: 'qa1', vote: 'up' });
  assert.equal(res.afterRetry, 'true,false');
  assert.equal(res.storedAfterRetry, 'up');

  // Network failure restores previous vote ('down')
  assert.equal(res.afterNetErr, 'false,true');
  assert.equal(res.storedAfterNetErr, 'down');

  // Stale concurrent failure does not clobber newer vote ('down')
  assert.equal(res.afterConcurrent, 'false,true');
  assert.equal(res.storedAfterConcurrent, 'down');
});
