import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEMPLATE = fs.readFileSync(path.join(REPO, 'template.html'), 'utf8');
const VENDOR_DIR = path.join(REPO, 'vendor');
const CHROME = process.env.CHROME || [
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
].find((p) => fs.existsSync(p));

const MIME = {
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
};

function buildPageHtml(topic, initialQas, extraScript) {
  const safeJson = (v) => JSON.stringify(v).replace(/</g, '\\u003c');
  let html = TEMPLATE
    .replace('__TITLE__', topic.title)
    .replace('__TOPIC_JSON__', safeJson(topic))
    .replace('__SPEC_JSON__', safeJson(''))
    .replace('__SVG_POLICY_JSON__', safeJson({}))
    .replace('__INIT_DATA_JSON__', safeJson({ qa: initialQas, revs: Object.fromEntries(initialQas.map((q) => ['qa/' + q.id, '1'])) }));

  const harness = `<script>
try {
  localStorage.setItem('vl-tour-1', '1');
  localStorage.setItem('vl-tour-2', '1');
  localStorage.setItem('vl-tour-v1', '1');
  localStorage.setItem('vl-tour-v2', '1');
} catch {}
window.addEventListener('load', () => {
  const out = {};
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const waitFor = async (fn, tries = 120) => {
    for (let i = 0; i < tries; i++) {
      const v = fn();
      if (v) return v;
      await sleep(50);
    }
    return fn();
  };
  (async () => {
    try {
      await waitFor(() => !document.getElementById('ask-input').disabled);
      ${extraScript}
    } catch (e) {
      out.error = String(e && e.stack ? e.stack : e);
    }
    const pre = document.createElement('pre');
    pre.id = 'test-result';
    pre.textContent = JSON.stringify(out);
    document.body.appendChild(pre);
  })();
});
</script>`;
  html = html.replace('<script>', harness + '\n<script>');
  return html;
}

async function runScenario(t, { name, topic, initialQas = [], modes = ['deep', 'fast', 'balanced'], askResponses, script }) {
  assert.ok(CHROME, 'Chrome is required to run inline-error-card tests');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-err-card-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const html = buildPageHtml(topic, initialQas, script);
  const requests = [];
  const savedDocs = new Map(initialQas.map((q) => ['qa/' + q.id, q]));
  let askIdx = 0;

  const srv = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname.startsWith('/_vendor/')) {
      const f = path.join(VENDOR_DIR, u.pathname.slice('/_vendor/'.length));
      if (fs.existsSync(f) && fs.statSync(f).isFile()) {
        res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream' });
        res.end(fs.readFileSync(f));
        return;
      }
      res.writeHead(404);
      res.end();
      return;
    }
    if (u.pathname.endsWith('/api/rev')) {
      const docs = {};
      for (const k of savedDocs.keys()) docs[k] = '1';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ docs, modes, page: 'p1', topic: 't1', lives: [] }));
      return;
    }
    if (u.pathname.endsWith('/api/col')) {
      const docs = [...savedDocs.values()].map((d) => ({ id: d.id, data: d }));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ docs }));
      return;
    }
    if (u.pathname.endsWith('/api/docs')) {
      const ids = (u.searchParams.get('ids') || '').split(',').filter(Boolean);
      const docs = ids.map((id) => savedDocs.get('qa/' + id)).filter(Boolean).map((d) => ({ id: d.id, data: d }));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ docs }));
      return;
    }
    if (u.pathname.endsWith('/api/doc')) {
      const p = u.searchParams.get('path') || '';
      if (req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: savedDocs.get(p) || null }));
        return;
      }
      const chunks = [];
      for await (const c of req) chunks.push(c);
      if (req.method === 'PUT' && p) {
        try { savedDocs.set(p, JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { /* ignore */ }
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (u.pathname.endsWith('/api/at')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
      return;
    }
    if (u.pathname.endsWith('/api/upload')) {
      const ext = u.searchParams.get('ext') || 'png';
      const hex = String(Math.random()).replace('.', '').slice(0, 24).padEnd(24, 'a');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ name: 'up-' + hex + '.' + ext }));
      return;
    }
    if (u.pathname.endsWith('/api/ask')) {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      requests.push(body);
      const plan = askResponses[Math.min(askIdx++, askResponses.length - 1)];
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8' });
      for (const line of plan) {
        res.write(JSON.stringify(line) + '\n');
      }
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  });

  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
  const { port } = srv.address();
  t.after(() => new Promise((ok) => { srv.close(ok); srv.closeAllConnections(); }));

  const { stdout: dom } = await execFileAsync(CHROME, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--window-size=1280,900',
    '--virtual-time-budget=20000',
    '--user-data-dir=' + path.join(tmpDir, `prof-${name}-${Math.random().toString(36).slice(2, 7)}`),
    '--dump-dom',
    `http://127.0.0.1:${port}/t1/`,
  ], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });

  const m = dom.match(/<pre id="test-result"[^>]*>([\s\S]*?)<\/pre>/);
  assert.ok(m, `Missing #test-result in DOM for ${name}`);
  const out = JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'));
  assert.equal(out.error, undefined, `Page script error in ${name}: ${out.error}`);
  return { out, requests };
}

test('timeout 错误渲染持久卡片超过 5 秒不消失，点击重试立即清除并重发', async (t) => {
  const { out, requests } = await runScenario(t, {
    name: 'timeout-retry',
    topic: { slug: 't1', title: '测试主题', scope: '测试', brief: '底稿', mode: 'deep' },
    askResponses: [
      [{ error: 'timeout', message: 'upstream timed out' }],
      [{ text: JSON.stringify({ t: 'text', md: '重试成功后的回答。' }) }],
    ],
    script: `
      const inp = document.getElementById('ask-input');
      inp.value = '为什么会超时？';
      document.getElementById('ask-form').dispatchEvent(new Event('submit', { cancelable: true }));
      const card = await waitFor(() => document.querySelector('#main > .err-card[role="alert"]'));
      out.hasCardImmediate = !!card;
      out.cardMsg = card ? card.querySelector('.err-msg').textContent : '';
      out.cardQ = card && card.querySelector('.err-q') ? card.querySelector('.err-q').textContent : '';
      out.toastHidden = document.getElementById('toast').hidden;
      await sleep(5200);
      out.stillVisibleAfter5s = !!document.querySelector('#main > .err-card[role="alert"]');
      document.querySelector('[data-err-retry]').click();
      out.removedOnRetryClick = !document.querySelector('#main > .err-card');
      const settledQa = await waitFor(() => document.querySelector('#main > .qa[data-qa]'));
      out.finalCardGone = !document.querySelector('#main > .err-card');
      out.qaText = settledQa ? settledQa.querySelector('.a').textContent.trim() : '';
    `,
  });

  assert.equal(out.hasCardImmediate, true);
  assert.match(out.cardMsg, /等太久了/);
  assert.equal(out.cardQ, '为什么会超时？');
  assert.equal(out.toastHidden, true);
  assert.equal(out.stillVisibleAfter5s, true, '错误卡片等待 5 秒后仍应可见');
  assert.equal(out.removedOnRetryClick, true, '点击重试瞬间应清除旧错误卡片');
  assert.equal(out.finalCardGone, true);
  assert.match(out.qaText, /重试成功后的回答/);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].qa.q, '为什么会超时？');
  assert.equal(requests[1].qa.q, '为什么会超时？');
  assert.equal(requests[1].mode, 'deep');
});

test('未知错误码透传并转义 serverMsg，点换模式同步更新模式并重发，点关闭清除卡片', async (t) => {
  const xssPayload = '今日调用次数已用完 <img src=x onerror="window.__XSS=1">';
  const { out, requests } = await runScenario(t, {
    name: 'unknown-and-switch',
    topic: { slug: 't1', title: '测试主题', scope: '测试', brief: '底稿', mode: 'deep' },
    askResponses: [
      [{ error: 'quota_exhausted', message: xssPayload }],
      [{ error: 'rate_limited_api' }],
    ],
    script: `
      const inp = document.getElementById('ask-input');
      inp.value = '帮我解释下量子隧穿';
      document.getElementById('ask-form').dispatchEvent(new Event('submit', { cancelable: true }));
      const card = await waitFor(() => document.querySelector('#main > .err-card[role="alert"]'));
      out.unknownMsg = card ? card.querySelector('.err-msg').textContent : '';
      out.xssExecuted = !!window.__XSS;
      out.hasInjectedImg = !!(card && card.querySelector('img'));
      document.querySelector('[data-err-switch]').click();
      const card2 = await waitFor(() => document.querySelector('#main > .err-card[data-err-code="rate_limited_api"]'));
      out.modeCur = document.getElementById('ask-modes-cur').textContent;
      out.modeBadge = document.querySelector('.mode-badge') ? document.querySelector('.mode-badge').textContent : '';
      out.secondErrMsg = card2 ? card2.querySelector('.err-msg').textContent : '';
      card2.querySelector('[data-err-dismiss]').click();
      out.dismissed = !document.querySelector('#main > .err-card');
    `,
  });

  assert.equal(out.unknownMsg, xssPayload);
  assert.equal(out.xssExecuted, false, 'end.message 必须转义防 XSS');
  assert.equal(out.hasInjectedImg, false, 'end.message 不应解析为 HTML');
  assert.equal(out.modeCur, '快速');
  assert.equal(out.modeBadge, '快速');
  assert.match(out.secondErrMsg, /额度用完了|太忙/);
  assert.equal(out.dismissed, true);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].mode, 'deep');
  assert.equal(requests[1].mode, 'fast');
  assert.equal(requests[1].qa.q, '帮我解释下量子隧穿');
});

test('半截回答中断时在半截问答下方渲染错误卡片，不重建已有问答节点', async (t) => {
  const existingQa = {
    id: 'qa-old',
    at: '2026-01-01T00:00:00Z',
    q: '旧问题',
    blocks: [{ t: 'text', md: '旧回答内容。' }],
  };
  const { out } = await runScenario(t, {
    name: 'partial-answer',
    topic: { slug: 't1', title: '测试主题', scope: '测试', brief: '底稿', mode: 'deep' },
    initialQas: [existingQa],
    askResponses: [
      [
        { delta: JSON.stringify({ t: 'text', md: '先写出来的一半内容。' }) + '\n' },
        { error: 'timeout' },
      ],
    ],
    script: `
      const oldNode = document.querySelector('#main > .qa[data-qa="qa-old"]');
      oldNode.__marker = 'keep-me';
      const inp = document.getElementById('ask-input');
      inp.value = '第二问';
      document.getElementById('ask-form').dispatchEvent(new Event('submit', { cancelable: true }));
      const card = await waitFor(() => document.querySelector('#main > .err-card[role="alert"]'));
      const afterOld = document.querySelector('#main > .qa[data-qa="qa-old"]');
      out.oldNodePreserved = !!(afterOld && afterOld.__marker === 'keep-me');
      const children = [...document.getElementById('main').children].filter((el) => el.classList.contains('qa') || el.classList.contains('err-card'));
      out.order = children.map((el) => el.classList.contains('err-card') ? 'err' : 'qa:' + el.dataset.qa);
      out.dupQuestionHidden = !!(card && !card.querySelector('.err-q'));
    `,
  });

  assert.equal(out.oldNodePreserved, true, '增量协调不应重建未变化的已有问答 DOM');
  assert.equal(out.order.length, 3);
  assert.equal(out.order[0], 'qa:qa-old');
  assert.match(out.order[1], /^qa:/);
  assert.equal(out.order[2], 'err');
  assert.equal(out.dupQuestionHidden, true, '紧随半截问答下方时不再重复显示问题标题');
});

test('输入框发新问题自动清除错误卡片；从均衡模式换模式再问时过滤非图片附件并保留图片', async (t) => {
  const { out, requests } = await runScenario(t, {
    name: 'balanced-filter-and-new-ask',
    topic: { slug: 't1', title: '测试主题', scope: '测试', brief: '底稿', mode: 'balanced' },
    askResponses: [
      [{ error: 'no_vision' }],
      [{ text: JSON.stringify({ t: 'text', md: '换模式后只带图的回答。' }) }],
      [{ error: 'timeout' }],
      [{ text: JSON.stringify({ t: 'text', md: '新问题成功回答。' }) }],
    ],
    script: `
      // 模拟在均衡模式下附上 1 张图片 + 1 个 pdf 文件
      const pngBytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII='), (c) => c.charCodeAt(0));
      const dt = new DataTransfer();
      dt.items.add(new File([pngBytes], 'chart.png', { type: 'image/png' }));
      dt.items.add(new File(['hello pdf'], 'notes.pdf', { type: 'application/pdf' }));
      const fileInput = document.getElementById('ask-file');
      fileInput.files = dt.files;
      fileInput.dispatchEvent(new Event('change'));
      await waitFor(() => document.querySelectorAll('#ask-imgs .ask-img:not(.up)').length === 2);

      const inp = document.getElementById('ask-input');
      inp.value = '帮我看下附件和图';
      document.getElementById('ask-form').dispatchEvent(new Event('submit', { cancelable: true }));
      const card = await waitFor(() => document.querySelector('#main > .err-card[role="alert"]'));
      out.noVisionMsg = card ? card.querySelector('.err-msg').textContent : '';
      card.querySelector('[data-err-switch]').click();
      await waitFor(() => document.querySelectorAll('#main > .qa[data-qa]').length === 1);

      // 再次触发超时错误后，直接在输入框发新问题应清除旧错误卡片
      inp.value = '再问一个问题';
      document.getElementById('ask-form').dispatchEvent(new Event('submit', { cancelable: true }));
      await waitFor(() => document.querySelector('#main > .err-card[data-err-code="timeout"]'));
      inp.value = '全新的问题';
      document.getElementById('ask-form').dispatchEvent(new Event('submit', { cancelable: true }));
      out.clearedOnNewAsk = !document.querySelector('#main > .err-card');
      await waitFor(() => document.querySelectorAll('#main > .qa[data-qa]').length === 2);
      out.finalErrGone = !document.querySelector('#main > .err-card');
    `,
  });

  assert.match(out.noVisionMsg, /看不了图/);
  assert.equal(out.clearedOnNewAsk, true);
  assert.equal(out.finalErrGone, true);
  assert.equal(requests.length, 4);
  assert.equal(requests[0].mode, 'balanced');
  assert.equal(requests[0].images.length, 2, '首次均衡模式应带上图片和 PDF 文件');
  assert.equal(requests[1].mode, 'deep');
  assert.equal(requests[1].images.length, 1, '切出均衡模式后应自动过滤非图片文件');
  assert.match(requests[1].images[0], /\.png$/, '图片附件应保留');
});
