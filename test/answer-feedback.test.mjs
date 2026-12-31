import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { renderTopic, HERE } from '../render.mjs';
import { recordFeedback, resetRate, cleanText, FEEDBACK_FILE, REASON_MAX } from '../feedback.mjs';
import { reportFeedback, __setSentryForTest } from '../sentry.mjs';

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

test('点踩带上回答原文和模式，长回答分段不截断；点赞和清掉不带，feedback.jsonl 里也不存', () => {
  resetRate();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-fb-answer-'));
  const { dir, slug } = makeTopic(root);
  const blocks = [{ t: 'text', md: '开头' + '讲'.repeat(9000) + '结尾' }, { t: 'view', kind: 'draw', title: '图', svg: '<svg><text>标签</text></svg>' }];
  fs.writeFileSync(path.join(dir, 'data', 'qa', 'long.json'), JSON.stringify({ id: 'long', q: '长问题', blocks }));
  fs.mkdirSync(path.join(dir, 'data', 'prompts'));
  fs.writeFileSync(path.join(dir, 'data', 'prompts', 'long.txt'), '# 2026-12-22T01:00:00Z mode=balanced tools=learn turns=1\n\n提示词原文 mode=fast');
  const events = [];
  __setSentryForTest({
    withScope(fn) {
      const e = { tags: {}, extra: {} };
      fn({ setLevel() {}, setTag(k, v) { e.tags[k] = v; }, setExtra(k, v) { e.extra[k] = v; }, setContext() {}, setFingerprint() {} });
      events.push(e);
    },
    captureMessage() {},
  });
  const send = (body) => assert.equal(recordFeedback({ root, dir, slug, body, report: reportFeedback }).code, 200);
  const answerOf = (e) => Object.keys(e.extra).filter((k) => /^answer_\d+$/.test(k)).sort().map((k) => e.extra[k]);
  try {
    send({ qa: 'long', vote: 'down' });
    send({ qa: 'long', vote: 'down', reason: '讲反了' });
    send({ qa: 'long', vote: 'up' });
    send({ qa: 'long', vote: null });
    send({ qa: 'qa1', vote: 'down' });
  } finally {
    __setSentryForTest(null);
    resetRate();
  }
  assert.equal(events.length, 4);
  for (const e of events.slice(0, 2)) {
    const parts = answerOf(e);
    assert.deepEqual(JSON.parse(parts.join('')), blocks);
    assert.ok(parts.every((x) => Buffer.byteLength(x) <= 16000), 'Sentry 每一项最多 16 KB');
    assert.equal(e.tags.mode, 'balanced');
    assert.doesNotMatch(JSON.stringify(e), /提示词原文/);
  }
  assert.deepEqual(answerOf(events[2]), [], '点赞不带原文');
  assert.match(answerOf(events[3]).join(''), /第一个回答/);
  assert.equal(events[3].tags.mode, undefined, '不知道哪种模式就不写');
  assert.doesNotMatch(fs.readFileSync(path.join(root, FEEDBACK_FILE), 'utf8'), /讲讲讲/);
  fs.rmSync(root, { recursive: true, force: true });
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
  // .fb-b 默认不半透明降权（WCAG 2.2 SC 1.4.11），.fb-in:focus 不抹除焦点轮廓（SC 2.4.7 / F78）
  const fbRule = html.match(/\.fb-b\s*\{[^}]*\}/)?.[0] || '';
  assert.ok(fbRule, '.fb-b CSS rule exists');
  assert.doesNotMatch(fbRule, /opacity\s*:/, '.fb-b must stay opaque by default');
  const fbInFocus = html.match(/\.fb-in:focus\s*\{[^}]*\}/)?.[0] || '';
  assert.doesNotMatch(fbInFocus, /outline\s*:\s*(none|0)\b/, '.fb-in:focus must not suppress outline');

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
  res.fbOpacity = getComputedStyle(box('qa1').querySelector('[data-fbv="up"]')).opacity;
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
  const inpCs = getComputedStyle(inp);
  const inpZoom = inp.currentCSSZoom || parseFloat(getComputedStyle(inp.closest('.grid')).zoom) || 1;
  res.inFocusOutlineStyle = inpCs.outlineStyle;
  res.inFocusOutlineWidth = Math.round(parseFloat(inpCs.outlineWidth) * inpZoom * 100) / 100;
  res.inFocusOutlineOffset = Math.round(parseFloat(inpCs.outlineOffset) * inpZoom * 100) / 100;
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
    assert.equal(res.fbOpacity, '1', 'unhovered .fb-b stays opaque for >= 3:1 icon contrast');
    assert.equal(res.restored, 'false,true', 'state restored from localStorage');
    assert.equal(res.s0, 'false,false');
    assert.equal(res.s1, 'true,false');
    assert.equal(res.reasonOpen, true);
    assert.equal(res.placeholder, '可选：说说原因');
    assert.equal(res.focusKept, 'up');
    assert.equal(res.s2, 'false,true', 'clicking the other switches');
    assert.equal(res.stored2, 'down');
    assert.notEqual(res.inFocusOutlineStyle, 'none', 'focused .fb-in keeps a visible focus outline');
    assert.ok(res.inFocusOutlineWidth >= 2, 'focused .fb-in outline width >= 2px: ' + res.inFocusOutlineWidth);
    assert.ok(res.inFocusOutlineOffset >= 2, 'focused .fb-in outline offset >= 2px: ' + res.inFocusOutlineOffset);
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
