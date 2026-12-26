import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const TEMPLATE_PATH = path.join(ROOT, 'template.html');
const CHROME = process.env.CHROME || [
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
].find((p) => fs.existsSync(p));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

function extractSlice(html, startMarker, endMarker) {
  const s = html.indexOf(startMarker);
  const e = html.indexOf(endMarker, s);
  assert(s >= 0, `Start marker not found: ${startMarker}`);
  assert(e > s, `End marker not found: ${endMarker}`);
  return html.slice(s, e);
}

function median(nums) {
  const sorted = nums.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

test('blockHTML & qaHTML LRU caches hit on repeated renders, ignore transient state, bound memory, and reportSvgStrip only once', () => {
  const html = fs.readFileSync(TEMPLATE_PATH, 'utf8');
  const cacheBlockSlice = extractSlice(
    html,
    '// 带容量上限的 LRU 缓存',
    '// ---------- 解析 Claude 的输出'
  );
  const qaSlice = extractSlice(
    html,
    'const ICON_RETELL =',
    '// 一页的问答。课程的开头那一页'
  );

  let mdCalls = 0;
  let mathTextCalls = 0;
  let sanitizeCalls = 0;
  let stripReports = 0;

  const fn = new Function(
    'hooks',
    `
    const TOPIC = { title: 'Cache Test', titles: {}, leaves: [], course: null };
    const S = { qas: [], page: '', draft: null, pends: new Map(), open: new Set(), fb: {}, fbOpen: null, fbDraft: '', active: null };
    const UP_RE = /^[\\w.-]+$/;
    const IMG_RE = /\\.(png|jpe?g|gif|webp)$/i;
    const arr = (v) => (Array.isArray(v) ? v : []);
    const str = (v) => typeof v === 'string' && v.trim();
    const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const COURSE = () => TOPIC.course;
    const isLesson = (q) => !!q.lesson;
    const isAsk = (q) => !!(q && q.blocks && q.blocks.length && !q.lesson);
    const pageOf = (q) => (q && q.thread) || '';
    const pageQAs = (t) => S.qas.filter((q) => pageOf(q) === (t || ''));
    const qaById = (id) => S.qas.find((q) => q.id === id) || null;
    const retellOf = (t) => (t === 'rt-1' ? { qa: 'qa-0' } : null);
    const retellsOf = (id) => (S._retells && S._retells[id]) || [];
    const pendOf = () => null;
    const inviteHTML = () => '';
    const revealHTML = () => '';
    const md = (src) => { hooks.onMd(); return '<p>' + esc(src) + '</p>'; };
    const mathText = (src) => { hooks.onMathText(); return esc(src); };
    const viewHTML = (v) => {
      hooks.onSanitize();
      if (v.svg && v.svg.includes('<script>')) hooks.onStrip();
      return '<figure class="view-fig v-' + esc(v.kind) + '"><div class="dw">' + String(v.svg || '').replace(/<script>.*<\\/script>/g, '') + '</div></figure>';
    };
    ${cacheBlockSlice}
    ${qaSlice}
    return { S, blockCache, qaBodyCache, blockHTML, qaHTML };
    `
  );

  const api = fn({
    onMd: () => { mdCalls++; },
    onMathText: () => { mathTextCalls++; },
    onSanitize: () => { sanitizeCalls++; },
    onStrip: () => { stripReports++; },
  });

  const qa = {
    id: 'qa-0',
    q: '测试问题',
    thread: 'rt-1',
    blocks: [
      { t: 'text', md: '第一段 **Markdown** 与 $x^2$' },
      { t: 'view', kind: 'draw', title: '图1', svg: '<svg viewBox="0 0 100 60"><script>bad()</script><rect width="80" height="40"/></svg>' },
      { t: 'fold', kind: 'quiz', title: '自测题', md: '答案是 $42$' },
    ],
  };
  api.S.qas.push(qa);

  // 1st render: cache miss
  const h1 = api.qaHTML(qa);
  assert.equal(mdCalls, 2); // text + fold
  assert.equal(mathTextCalls, 1); // fold summary
  assert.equal(sanitizeCalls, 1); // draw view
  assert.equal(stripReports, 1); // reported once

  // 2nd render with transient state changes (fb, fbOpen, fbDraft, active): qaBodyCache hits!
  api.S.fb['qa-0'] = 'up';
  api.S.fbOpen = 'qa-0';
  api.S.fbDraft = '很有帮助';
  api.S.active = 'note-1';
  const h2 = api.qaHTML(qa);
  assert.notEqual(h2, h1, 'Transient fb HTML should update');
  assert.equal(mdCalls, 2, 'Transient fb/active changes must not re-run md()');
  assert.equal(sanitizeCalls, 1, 'Transient fb/active changes must not re-sanitize SVG');
  assert.equal(stripReports, 1, 'reportSvgStrip must only fire once');

  // Toggle fold open: qaBodyCache misses (openBits changed), but blockCache hits!
  api.S.open.add('qa-0:2');
  const h3 = api.qaHTML(qa);
  assert(h3.includes('data-fold="qa-0:2" open>'), 'Fold should render open');
  assert.equal(mdCalls, 2, 'Toggling fold must hit blockCache and not re-run md()');
  assert.equal(sanitizeCalls, 1, 'Toggling fold must hit blockCache and not re-sanitize SVG');

  // Toggle kept on draw block in retell: qaBodyCache misses, but blockCache ignores kept!
  qa.blocks[1].kept = '2026-01-01T00:00:00.000Z';
  const h4 = api.qaHTML(qa);
  assert(h4.includes('class="ico keep on"'), 'Keep button should reflect kept state');
  assert.equal(sanitizeCalls, 1, 'Toggling kept must hit blockCache and not re-sanitize SVG');
  assert.equal(stripReports, 1, 'reportSvgStrip must still be 1');

  // Bounded LRU eviction: inserting 250 unique QAs keeps qaBodyCache.size <= 200
  for (let i = 0; i < 250; i++) {
    api.qaHTML({ id: 'evict-' + i, q: 'Q' + i, blocks: [{ t: 'text', md: 'M' + i }] });
  }
  assert.equal(api.qaBodyCache.size, 200, 'qaBodyCache must stay bounded at 200 entries');
  assert(api.blockCache.size <= 600, 'blockCache must stay bounded at 600 entries');
});

test('headless Chrome 50-QA E2E: startNote/dropDraft < 50ms, ask->settle->onSnapshot 0 historical rebuilds, course near & narrow cache hit', { skip: !CHROME }, async () => {
  const PORT = await getFreePort();
  const BASE = `http://127.0.0.1:${PORT}`;
  const SLUG = 'perf-50qa';
  const COURSE_SLUG = 'perf-course';
  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-inc-dom-'));
  const HOME = path.join(TMP, 'home');
  const BIN = path.join(TMP, 'bin');
  const CHROME_PROF = path.join(TMP, 'chrome-prof');

  // Mock claude returning a text block (with KaTeX) + SVG draw block
  fs.mkdirSync(BIN, { recursive: true });
  const mockClaude = path.join(BIN, 'claude');
  fs.writeFileSync(mockClaude, `#!${process.execPath}
const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const delta = (t) => emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: t } } });
(async () => {
  const b1 = JSON.stringify({ t: 'text', md: '新回答正文：能量公式 $E = mc^2$ 与动量守恒。' }) + '\\n';
  const b2 = JSON.stringify({ t: 'view', kind: 'draw', title: '新示意图', svg: '<svg viewBox="0 0 320 120"><rect x="10" y="10" width="120" height="60" rx="8" fill="#eef4ff" stroke="#3b82f6"/><text x="70" y="45" text-anchor="middle" font-size="14">新节点</text></svg>' }) + '\\n';
  delta(b1);
  await new Promise((r) => setTimeout(r, 80));
  delta(b2);
  await new Promise((r) => setTimeout(r, 80));
  emit({ type: 'result', subtype: 'success', is_error: false, result: b1 + b2 });
})();
`, { mode: 0o755 });

  // 1. Create 50-QA topic with Markdown + KaTeX + SVG
  const qaDir = path.join(HOME, SLUG, 'data', 'qa');
  fs.mkdirSync(qaDir, { recursive: true });
  fs.writeFileSync(path.join(HOME, SLUG, 'topic.json'), JSON.stringify({
    slug: SLUG,
    title: '50 QA 增量渲染基准主题',
    learner: '测试学习者',
    scope: '验证 50 条含 Markdown + KaTeX + SVG 问答的增量 DOM 协调与缓存',
    brief: '测试底稿',
    starters: ['什么是增量 DOM 协调？'],
  }, null, 2));

  const pad = (n) => String(n).padStart(3, '0');
  for (let i = 0; i < 50; i++) {
    const id = `qa-${pad(i)}`;
    fs.writeFileSync(path.join(qaDir, `${id}.json`), JSON.stringify({
      id,
      at: `2026-01-01T00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`,
      q: `第 ${i} 问：解释定理 ${i}`,
      blocks: [
        { t: 'text', md: `第 ${i} 条回答包含行内公式 $f_${i}(x) = x^2 + ${i}$ 以及重点概念 **节点复用** 与局部更新。` },
        { t: 'view', kind: 'draw', title: `图 ${i}`, svg: `<svg viewBox="0 0 320 110"><rect x="12" y="14" width="130" height="54" rx="8" fill="#f3f6fb" stroke="#4b6bfb"/><text x="77" y="46" text-anchor="middle" font-size="14">模块 ${i}</text><rect x="178" y="14" width="130" height="54" rx="8" fill="#fdf2f8" stroke="#db2777"/><text x="243" y="46" text-anchor="middle" font-size="14">输出 ${i}</text></svg>` },
      ],
    }, null, 2) + '\n');
  }

  // 2. Create a course topic to test `near` follow-up insertion without rebuilding sibling lessons
  const courseQaDir = path.join(HOME, COURSE_SLUG, 'data', 'qa');
  fs.mkdirSync(courseQaDir, { recursive: true });
  fs.writeFileSync(path.join(HOME, COURSE_SLUG, 'topic.json'), JSON.stringify({
    slug: COURSE_SLUG,
    title: '课程 near 追问测试',
    learner: '测试学习者',
    course: { name: '微积分入门', no: 1, total: 3 },
  }, null, 2));
  for (let i = 0; i < 4; i++) {
    const id = `ls-${i}`;
    fs.writeFileSync(path.join(courseQaDir, `${id}.json`), JSON.stringify({
      id,
      at: `2026-01-01T00:00:0${i}.000Z`,
      q: `第 ${i + 1} 节核心概念`,
      lesson: { part: i < 2 ? 'learn' : 'review', idx: i },
      blocks: [{ t: 'text', md: `课程第 ${i + 1} 节正文内容。` }],
    }, null, 2) + '\n');
  }

  const server = spawn(process.execPath, [path.join(ROOT, 'serve.mjs'), 'run'], {
    env: {
      ...process.env,
      VIBE_LEARNING_HOME: HOME,
      VIBE_LEARNING_PORT: String(PORT),
      VIBE_LEARNING_AGENT: 'claude',
      VIBE_LEARNING_DREAM: 'off',
      PATH: `${BIN}:${process.env.PATH || ''}`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLogs = '';
  server.stdout.on('data', (b) => { serverLogs += b; });
  server.stderr.on('data', (b) => { serverLogs += b; });

  let chromeProc = null;
  let ws = null;
  try {
    for (let i = 0; i < 60; i++) {
      try { const r = await fetch(`${BASE}/__vl`); if (r.ok) break; } catch {}
      await sleep(100);
    }

    const cdpPort = await getFreePort();
    chromeProc = spawn(CHROME, [
      '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${CHROME_PROF}`,
      '--window-size=1500,900',
      'about:blank',
    ], { stdio: ['ignore', 'ignore', 'pipe'] });

    let wsUrl = null;
    for (let i = 0; i < 150; i++) {
      try {
        const res = await fetch(`http://127.0.0.1:${cdpPort}/json`, { signal: AbortSignal.timeout(2000) });
        if (res.ok) {
          const tabs = await res.json();
          const page = Array.isArray(tabs) && tabs.find((t) => t && t.type === 'page' && t.webSocketDebuggerUrl);
          if (page) { wsUrl = page.webSocketDebuggerUrl; break; }
        }
      } catch {}
      await sleep(200);
    }
    assert(wsUrl, 'Chrome CDP failed to start');

    ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });
    let cid = 0;
    const pend = new Map();
    ws.addEventListener('message', (m) => {
      const o = JSON.parse(m.data);
      if (o.id && pend.has(o.id)) { pend.get(o.id)(o.result); pend.delete(o.id); }
    });
    const send = (method, params = {}) => new Promise((r) => { const i = ++cid; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
    const ev = async (expr) => {
      const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
      if (r?.exceptionDetails) throw new Error('Browser error: ' + JSON.stringify(r.exceptionDetails));
      return r?.result?.value;
    };

    await send('Page.enable');
    await send('Runtime.enable');
    await send('Emulation.setFocusEmulationEnabled', { enabled: true });
    await send('Page.addScriptToEvaluateOnNewDocument', {
      source: `
        try { localStorage.setItem('vl-tour-learn', '1'); localStorage.setItem('vl-tour-home', '1'); } catch {}
        window.__C = { marked: 0, purify: 0, katex: 0, enhanceBatch: 0, enhanceSvgs: 0 };
        window.__wrapBench = function() {
          if (window.__wrapped) return;
          window.__wrapped = true;
          if (window.marked && window.marked.parse) {
            const orig = window.marked.parse.bind(window.marked);
            window.marked.parse = function() { window.__C.marked++; return orig.apply(this, arguments); };
          }
          if (window.DOMPurify && window.DOMPurify.sanitize) {
            const orig = window.DOMPurify.sanitize.bind(window.DOMPurify);
            window.DOMPurify.sanitize = function() { window.__C.purify++; return orig.apply(this, arguments); };
          }
          if (window.katex && window.katex.renderToString) {
            const orig = window.katex.renderToString.bind(window.katex);
            window.katex.renderToString = function() { window.__C.katex++; return orig.apply(this, arguments); };
          }
          if (window.VLSvg && window.VLSvg.enhanceDrawingsBatch) {
            const orig = window.VLSvg.enhanceDrawingsBatch.bind(window.VLSvg);
            window.VLSvg.enhanceDrawingsBatch = function(items) {
              window.__C.enhanceBatch++;
              window.__C.enhanceSvgs += Array.isArray(items) ? items.length : 0;
              return orig.apply(this, arguments);
            };
          }
        };
      `,
    });

    await send('Page.navigate', { url: `${BASE}/${SLUG}/` });
    for (let i = 0; i < 60; i++) {
      await sleep(150);
      const n = await ev('document.querySelectorAll("#main .qa").length');
      if (n === 50) break;
    }
    assert.equal(await ev('document.querySelectorAll("#main .qa").length'), 50, 'Initial load should render 50 QAs');

    // Attach counters & tag all 50 .qa and SVG nodes
    await ev(`(() => {
      window.__wrapBench();
      window.__MAIN_REF = document.getElementById('main');
      window.__QA_REFS = {};
      window.__SVG_REFS = {};
      document.querySelectorAll('#main > .qa[data-qa]').forEach((el) => {
        const id = el.dataset.qa;
        window.__QA_REFS[id] = el;
        const svg = el.querySelector('.dw > svg');
        if (svg) window.__SVG_REFS[id] = svg;
      });
      document.getElementById('stream-scroll').scrollTop = 0;
    })()`);

    // ---------- 1. Benchmark startNote() & dropDraft() (5 iterations) ----------
    const startTimes = [];
    const dropTimes = [];
    for (let run = 0; run < 5; run++) {
      await ev('window.__C = { marked: 0, purify: 0, katex: 0, enhanceBatch: 0, enhanceSvgs: 0 };');
      // Select text in qa-000
      await ev(`(() => {
        const el = document.querySelector('#main .qa[data-qa="qa-000"] .a-text');
        const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        const tn = w.nextNode();
        const r = document.createRange();
        r.setStart(tn, 0);
        r.setEnd(tn, Math.min(6, tn.data.length));
        getSelection().removeAllRanges();
        getSelection().addRange(r);
        document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      })()`);
      for (let i = 0; i < 30; i++) {
        if (await ev(`Boolean(document.querySelector('#selbar:not([hidden]) [data-sb="note"]'))`)) break;
        await sleep(30);
      }
      const startRes = await ev(`(() => {
        const btn = document.querySelector('#selbar [data-sb="note"]');
        const t0 = performance.now();
        btn.click();
        const dt = performance.now() - t0;
        const active = document.activeElement;
        return {
          dt,
          focusedCard: !!(active && active.classList.contains('card-input')),
          cards: document.querySelectorAll('#rail .card').length,
          cms: document.querySelectorAll('#main .qa[data-qa="qa-000"] .cm').length,
          counts: Object.assign({}, window.__C),
        };
      })()`);
      startTimes.push(startRes.dt);
      assert.equal(startRes.focusedCard, true, 'startNote should focus .card-input');
      assert.equal(startRes.cards, 1, 'startNote should mount 1 draft card');
      assert(startRes.cms >= 1, 'startNote should mount .cm anchor on host QA');
      assert.equal(startRes.counts.marked, 0, 'startNote must not call marked.parse');
      assert.equal(startRes.counts.enhanceSvgs, 0, 'startNote must not re-enhance SVGs');

      if (run === 0) {
        const shot = await send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync('/tmp/vl-incremental-50qa-draft.png', Buffer.from(shot.data, 'base64'));
      }

      const dropRes = await ev(`(() => {
        const btn = document.querySelector('#rail .card [data-cancel]');
        const t0 = performance.now();
        btn.click();
        const dt = performance.now() - t0;
        return {
          dt,
          cards: document.querySelectorAll('#rail .card').length,
          cms: document.querySelectorAll('#main .qa[data-qa="qa-000"] .cm').length,
          counts: Object.assign({}, window.__C),
        };
      })()`);
      dropTimes.push(dropRes.dt);
      assert.equal(dropRes.cards, 0, 'dropDraft should remove draft card');
      assert.equal(dropRes.cms, 0, 'dropDraft should unwrap draft .cm anchor');
      assert.equal(dropRes.counts.marked, 0, 'dropDraft must not call marked.parse');
      assert.equal(dropRes.counts.enhanceSvgs, 0, 'dropDraft must not re-enhance SVGs');
    }

    const medStart = median(startTimes);
    const medDrop = median(dropTimes);
    console.log(`[50-QA 基准] startNote median=${medStart.toFixed(2)} ms, dropDraft median=${medDrop.toFixed(2)} ms`);
    assert(medStart < 50, `startNote median expected < 50ms, got ${medStart.toFixed(2)}ms`);
    assert(medDrop < 50, `dropDraft median expected < 50ms, got ${medDrop.toFixed(2)}ms`);

    // Verify 100% DOM node & SVG identity preservation across all 50 QAs
    const identityAfterDraft = await ev(`(() => {
      let qaSame = 0, svgSame = 0;
      for (const [id, ref] of Object.entries(window.__QA_REFS)) {
        const cur = document.querySelector('#main > .qa[data-qa="' + id + '"]');
        if (cur === ref) qaSame++;
        const svg = cur && cur.querySelector('.dw > svg');
        if (svg && svg === window.__SVG_REFS[id] && svg.dataset.fixed === '1') svgSame++;
      }
      return { mainSame: document.getElementById('main') === window.__MAIN_REF, qaSame, svgSame };
    })()`);
    assert.equal(identityAfterDraft.mainSame, true, '#main must be preserved');
    assert.equal(identityAfterDraft.qaSame, 50, 'All 50 .qa nodes must be preserved');
    assert.equal(identityAfterDraft.svgSame, 50, 'All 50 enhanced SVGs must be preserved');

    // ---------- 2. Test SVG tspan draft mount & dropDraft unwrap + normalize ----------
    const svgDraftCheck = await ev(`(() => {
      const svgText = document.querySelector('#main .qa[data-qa="qa-001"] .dw > svg text');
      const tn = svgText.firstChild;
      const beforeText = svgText.textContent;
      const r = document.createRange();
      r.setStart(tn, 0);
      r.setEnd(tn, Math.min(2, tn.data.length));
      getSelection().removeAllRanges();
      getSelection().addRange(r);
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      return beforeText;
    })()`);
    for (let i = 0; i < 30; i++) {
      if (await ev(`Boolean(document.querySelector('#selbar:not([hidden]) [data-sb="note"]'))`)) break;
      await sleep(30);
    }
    const svgWrapRes = await ev(`(() => {
      document.querySelector('#selbar [data-sb="note"]').click();
      const hasTspan = document.querySelectorAll('#main .qa[data-qa="qa-001"] .dw > svg tspan.cm').length;
      document.querySelector('#rail .card [data-cancel]').click();
      const svgText = document.querySelector('#main .qa[data-qa="qa-001"] .dw > svg text');
      return {
        hasTspan,
        afterTspan: document.querySelectorAll('#main .qa[data-qa="qa-001"] .dw > svg tspan.cm').length,
        afterText: svgText.textContent,
        childNodes: svgText.childNodes.length,
      };
    })()`);
    assert.equal(svgWrapRes.hasTspan, 1, 'SVG text draft should wrap in tspan.cm');
    assert.equal(svgWrapRes.afterTspan, 0, 'dropDraft should unwrap SVG tspan.cm');
    assert.equal(svgWrapRes.afterText, svgDraftCheck, 'SVG text content should be intact after dropDraft');
    assert.equal(svgWrapRes.childNodes, 1, 'SVG text node should be normalized back to 1 text node');

    // ---------- 3. Benchmark ask -> settle -> onSnapshot (0 historical rebuilds) ----------
    await ev('window.__C = { marked: 0, purify: 0, katex: 0, enhanceBatch: 0, enhanceSvgs: 0 };');
    await ev(`(() => {
      const inp = document.getElementById('ask-input');
      inp.value = '第 51 问：验证增量提问落盘与快照同步';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('btn-send').click();
    })()`);

    // Wait for settle + saveQA + poll + onSnapshot
    for (let i = 0; i < 80; i++) {
      await sleep(100);
      const done = await ev(`document.querySelectorAll('#main > .qa[data-qa]').length === 51 && !document.querySelector('[data-pend]')`);
      if (done) break;
    }
    // Wait an extra poll cycle so onSnapshot definitely fires after saveQA
    await sleep(600);

    const askRes = await ev(`(() => {
      let histQaSame = 0, histSvgSame = 0;
      for (const [id, ref] of Object.entries(window.__QA_REFS)) {
        const cur = document.querySelector('#main > .qa[data-qa="' + id + '"]');
        if (cur === ref) histQaSame++;
        const svg = cur && cur.querySelector('.dw > svg');
        if (svg && svg === window.__SVG_REFS[id] && svg.dataset.fixed === '1') histSvgSame++;
      }
      const totalQAs = document.querySelectorAll('#main > .qa[data-qa]').length;
      const lastText = document.querySelector('#main > .qa[data-qa]:last-of-type .a').textContent;
      return {
        mainSame: document.getElementById('main') === window.__MAIN_REF,
        totalQAs,
        histQaSame,
        histSvgSame,
        hasNewAnswer: lastText.includes('新回答正文'),
        counts: Object.assign({}, window.__C),
      };
    })()`);
    console.log('[50-QA 基准] ask->settle->onSnapshot:', askRes);
    assert.equal(askRes.mainSame, true, '#main must not be recreated during ask->settle->onSnapshot');
    assert.equal(askRes.totalQAs, 51, 'Should have 51 QAs after settle');
    assert.equal(askRes.histQaSame, 50, 'All 50 historical .qa nodes must have 0 rebuilds');
    assert.equal(askRes.histSvgSame, 50, 'All 50 historical SVGs must have 0 rebuilds');
    assert.equal(askRes.hasNewAnswer, true, 'New settled QA should be rendered');
    assert(askRes.counts.enhanceSvgs <= 2, `enhanceDrawingsBatch should only enhance the 1 new SVG (streaming + settled <= 2), got ${askRes.counts.enhanceSvgs}`);
    assert(askRes.counts.marked <= 4, `marked.parse should only run for the 1 new QA (<= 4), got ${askRes.counts.marked}`);

    // ---------- 4. Narrow/Wide switch hits qaBodyCache (0 marked/katex/purify calls) ----------
    await ev('window.__C = { marked: 0, purify: 0, katex: 0, enhanceBatch: 0, enhanceSvgs: 0 };');
    await send('Emulation.setDeviceMetricsOverride', { width: 800, height: 900, deviceScaleFactor: 1, mobile: false });
    await sleep(250);
    await send('Emulation.setDeviceMetricsOverride', { width: 1500, height: 900, deviceScaleFactor: 1, mobile: false });
    await sleep(250);
    const resizeCounts = await ev('Object.assign({}, window.__C)');
    console.log('[50-QA 基准] narrow<->wide cache hit counts:', resizeCounts);
    assert.equal(resizeCounts.marked, 0, 'Wide<->narrow container rebuild should hit qaBodyCache with 0 marked.parse calls');
    assert.equal(resizeCounts.katex, 0, 'Wide<->narrow container rebuild should hit qaBodyCache with 0 katex calls');
    assert.equal(resizeCounts.purify, 0, 'Wide<->narrow container rebuild should hit qaBodyCache with 0 DOMPurify calls');

    // ---------- 5. Feedback input focus preservation ----------
    const fbCheck = await ev(`(() => {
      const upBtn = document.querySelector('#main > .qa[data-qa="qa-000"] .fb-b[data-fbv="up"]');
      upBtn.click();
      const inp = document.querySelector('#main > .qa[data-qa="qa-000"] .fb-in');
      inp.focus();
      inp.value = '讲得很清楚';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      return { focused: document.activeElement === inp, value: inp.value };
    })()`);
    assert.equal(fbCheck.focused, true, 'Feedback input should be focused');
    assert.equal(fbCheck.value, '讲得很清楚');

    // ---------- 6. Course `near` follow-up inserts after target lesson without rebuilding siblings ----------
    await send('Page.navigate', { url: `${BASE}/${COURSE_SLUG}/` });
    for (let i = 0; i < 60; i++) {
      await sleep(150);
      const n = await ev('document.querySelectorAll("#main > .qa.lesson").length');
      if (n === 4) break;
    }
    await ev(`(() => {
      window.__COURSE_REFS = {};
      document.querySelectorAll('#main > .qa[data-qa]').forEach((el) => { window.__COURSE_REFS[el.dataset.qa] = el; });
      const ls1 = document.querySelector('#main > .qa[data-qa="ls-1"]');
      ls1.scrollIntoView({ block: 'start' });
    })()`);
    await sleep(100);
    await ev(`(() => {
      const inp = document.getElementById('ask-input');
      inp.value = '关于第 2 节的追问';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('btn-send').click();
    })()`);
    for (let i = 0; i < 80; i++) {
      await sleep(100);
      const done = await ev(`document.querySelectorAll('#main > .qa[data-qa]').length === 5 && !document.querySelector('[data-pend]')`);
      if (done) break;
    }
    const courseRes = await ev(`(() => {
      let same = 0;
      for (const [id, ref] of Object.entries(window.__COURSE_REFS)) {
        if (document.querySelector('#main > .qa[data-qa="' + id + '"]') === ref) same++;
      }
      const order = [...document.querySelectorAll('#main > .qa[data-qa]')].map((el) => el.dataset.qa);
      return { same, order, hasAsked: !!document.querySelector('#main > .qa.asked') };
    })()`);
    console.log('[课程 near 追问]', courseRes);
    assert.equal(courseRes.same, 4, 'All 4 sibling lesson .qa nodes must be preserved');
    assert.equal(courseRes.hasAsked, true, 'Course near follow-up should have .asked class');
  } finally {
    try { ws?.close(); } catch {}
    if (chromeProc && chromeProc.exitCode === null && chromeProc.signalCode === null) {
      const exited = new Promise((resolve) => chromeProc.once('exit', resolve));
      try { chromeProc.kill('SIGKILL'); } catch {}
      await Promise.race([exited, sleep(1500)]);
    }
    try { server.kill('SIGTERM'); } catch {}
    await sleep(200);
    try { fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 }); } catch {}
  }
});
