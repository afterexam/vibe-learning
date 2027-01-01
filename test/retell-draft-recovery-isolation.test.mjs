// 回归测试：复述首条撤销原地退回草稿态、按页输入隔离、顶部「再复述一次」与轮次切换、「直接对答案」独立草稿保护与安全重试
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { renderTopic } from '../render.mjs';

const execFileAsync = promisify(execFile);

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const CHROME = process.env.CHROME || [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].find((p) => fs.existsSync(p));

const VENDOR_DIR = path.join(REPO, 'vendor');

const SAMPLE_SVG =
  '<svg viewBox="0 0 640 160">' +
  '<rect x="20" y="30" width="220" height="90" rx="10" style="fill:var(--accent-soft);stroke:var(--accent)"/>' +
  '<text x="130" y="80" text-anchor="middle" font-size="15">复述模型</text>' +
  '<rect x="380" y="30" width="220" height="90" rx="10" style="fill:var(--sheet);stroke:var(--ink-3)"/>' +
  '<text x="490" y="80" text-anchor="middle" font-size="15">正确对照</text>' +
  '</svg>';

function makeFixture(tmpDir) {
  const dir = path.join(tmpDir, 't-retell');
  fs.mkdirSync(path.join(dir, 'data', 'qa'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'topic.json'), JSON.stringify({
    title: 'TCP 三次握手',
    scope: '理解连接建立与可靠性',
    modes: ['deep', 'fast', 'balanced'],
  }));
  const qas = [
    {
      id: 'q1',
      at: '2026-12-01T10:00:00Z',
      q: '为什么 TCP 需要三次握手？',
      blocks: [
        { t: 'text', md: '三次握手是为了确认双方都能发也能收，并同步初始序列号。' },
        { t: 'view', kind: 'draw', title: '三次握手示意', alt: '三次握手', svg: SAMPLE_SVG },
      ],
    },
    {
      id: 'r1',
      at: '2026-12-01T10:05:00Z',
      q: '三次握手是为了确认客户端和服务器都在线，顺便对齐序列号。',
      thread: 'rt-1',
      retell: { qa: 'q1' },
      blocks: [
        { t: 'text', md: '如果只有两次握手，服务器怎么知道客户端真的收到了自己的回复？', ask: true },
      ],
    },
  ];
  return { dir, qas };
}

async function runChromeHarness(tmpDir, name, extraScript) {
  const { dir, qas } = makeFixture(tmpDir);
  let html = renderTopic(dir);
  const harness = `<script>
try { localStorage.setItem('vl-tour-learn', '1'); } catch {}
window.__VL_MOCK_SVC = (() => {
  const qas = ${JSON.stringify(qas)};
  const calls = [];
  let sampleMode = 'probe';
  const deleted = [];
  const saved = [];
  const db = {
    collection: () => ({
      orderBy() { return this; },
      async get() { return qas.slice(); },
      onSnapshot(cb) { cb({ docs: qas.map((q) => ({ id: q.id, data: () => q })) }); return () => {}; },
    }),
    doc(p) {
      return {
        async set(v) { saved.push({ p, v }); },
        async delete() { deleted.push(p); },
      };
    },
    resync() {},
  };
  const sample = async (turns, opt) => {
    const prompt = turns && turns[0] ? turns[0].content : '';
    calls.push({
      q: opt && opt.qa ? opt.qa.q : '',
      probe: opt && opt.qa ? opt.qa.probe : undefined,
      images: opt && opt.images ? opt.images.slice() : [],
      prompt,
    });
    if (sampleMode === 'fail') {
      const err = new Error('network failed');
      err.code = 'upstream_error';
      throw err;
    }
    if (sampleMode === 'reveal-ok') {
      return {
        text: JSON.stringify({ t: 'text', md: '好的，直接对答案：两次握手无法确认客户端接收能力。' }) + '\\n' +
          JSON.stringify({ t: 'view', kind: 'draw', title: '对照模型', alt: '对照', svg: ${JSON.stringify(SAMPLE_SVG)} }),
      };
    }
    return {
      text: JSON.stringify({ t: 'text', md: '追问一句：如果第三次丢了会怎样？', ask: true }),
    };
  };
  window.confirm = () => true;
  window.__VL_TEST = { calls, deleted, saved, setMode: (m) => { sampleMode = m; } };
  return { db, sample, files: null };
})();
window.addEventListener('load', () => {
  const out = {};
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  (async () => {
    try {
      await sleep(150);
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
  html = html.replace(
    'function connectLocal() {',
    'function connectLocal() { if (window.__VL_MOCK_SVC) return Promise.resolve(window.__VL_MOCK_SVC);',
  );
  html = html.replace('<script>', harness + '\n<script>');
  const MIME = { '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf' };
  const srv = http.createServer((req, res) => {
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
    if (u.pathname.endsWith('/api/at')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
      return;
    }
    if (u.pathname.endsWith('/api/upload')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ name: 'draft-pic.png' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
  const { port } = srv.address();
  try {
    const { stdout: dom } = await execFileAsync(CHROME, [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--window-size=1280,900',
      '--virtual-time-budget=9000',
      '--user-data-dir=' + path.join(tmpDir, `prof-${name}-${Math.random().toString(36).slice(2, 7)}`),
      '--dump-dom',
      `http://127.0.0.1:${port}/t-retell/`,
    ], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
    const m = dom.match(/<pre id="test-result"[^>]*>([\s\S]*?)<\/pre>/);
    assert.ok(m, `test-result rendered (${name}): ${dom.slice(-600)}`);
    const res = JSON.parse(
      m[1]
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&amp;/g, '&'),
    );
    assert.equal(res.error, undefined, `unexpected error in ${name}: ${res.error}`);
    return res;
  } finally {
    srv.close();
  }
}

test('复述全流程：首条撤销原地恢复草稿态、按页输入隔离、再复述一次与轮次切换、直接对答案草稿保护与安全重试', { skip: !CHROME }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-retell-iso-'));
  try {
    // 场景 1 & 5：进入复述页，测试草稿按页隔离（看原回答 + 返回复述页）与首条撤销原地恢复草稿态
    const s1 = await runChromeHarness(tmp, 'undo-and-isolation', `
      // 1) 主页先写一段草稿
      const inp = document.getElementById('ask-input');
      inp.value = '主页原有草稿';
      inp.dispatchEvent(new Event('input', { bubbles: true }));

      // 2) 点击白框右上角复述图标进入 rt-1
      document.querySelector('.rt[data-retell="q1"]').click();
      await sleep(80);
      out.afterEnterRetellVal = inp.value;
      out.retellHash = location.hash;

      // 3) 在复述页写一段草稿，然后点「看原回答」跳回主页
      inp.value = '复述页写了一半的草稿';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('[data-goqa="q1"]').click();
      await sleep(80);
      out.homeHashAfterGoqa = location.hash;
      out.homeInputAfterGoqa = inp.value;

      // 4) 再次进入复述页，确认复述页草稿完整恢复
      document.querySelector('.rt[data-retell="q1"]').click();
      await sleep(80);
      out.retellInputRestored = inp.value;

      // 5) 在复述页撤销首条复述 r1，确认原地退回草稿态、hash 保持 #t=rt-1、输入框可见并恢复原文且聚焦
      const origText = '三次握手是为了确认客户端和服务器都在线，顺便对齐序列号。';
      document.querySelector('.undo[data-undo="r1"]').click();
      await sleep(100);
      out.hashAfterUndo = location.hash;
      out.composerHiddenAfterUndo = document.getElementById('ask-form').hidden;
      out.inputValAfterUndo = inp.value;
      out.inputMatchesOrig = inp.value === origText;
      out.focusedAfterUndo = document.activeElement === inp;
      out.placeholderAfterUndo = inp.placeholder;
      out.qasRemainingAfterUndo = document.querySelectorAll('#main .qa').length;
      out.hasRetellHeadAfterUndo = !!document.querySelector('#main .rt-head');
      out.deletedPaths = window.__VL_TEST.deleted;

      // 6) 修改后直接重新发送，确认仍以复述首条身份提交到 rt-1，且顶部出现「再复述一次」
      inp.value = origText + '（补充了序列号同步）';
      document.getElementById('ask-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await sleep(120);
      out.qasAfterResend = document.querySelectorAll('#main .qa').length;
      out.hasNewRetellAfterResend = !!document.querySelector('#main .rt-head [data-retell-new="rt-1"]');
    `);

    assert.equal(s1.afterEnterRetellVal, '', '进入复述页不应带入主页草稿');
    assert.equal(s1.retellHash, '#t=rt-1');
    assert.equal(s1.homeInputAfterGoqa, '主页原有草稿', '点「看原回答」回主页应恢复主页草稿而非泄漏复述草稿');
    assert.equal(s1.retellInputRestored, '复述页写了一半的草稿', '返回复述页应完整恢复复述草稿');
    assert.equal(s1.hashAfterUndo, '#t=rt-1', '首条复述撤销后应停留在当前复述页而非跳回 #t=~r');
    assert.equal(s1.composerHiddenAfterUndo, false, '首条复述撤销后底部输入框应保持可见');
    assert.equal(s1.inputMatchesOrig, true, '首条复述撤销后输入框应恢复刚提交的复述全文');
    assert.equal(s1.focusedAfterUndo, true, '首条复述撤销后输入框应自动聚焦');
    assert.equal(s1.placeholderAfterUndo, '一两句话讲讲就行');
    assert.equal(s1.qasRemainingAfterUndo, 0);
    assert.equal(s1.hasRetellHeadAfterUndo, true);
    assert.deepEqual(s1.deletedPaths, ['qa/r1']);
    assert.equal(s1.qasAfterResend, 1, '撤销后修改重发应成功落盘到当前复述页');
    assert.equal(s1.hasNewRetellAfterResend, true, '重发完成后顶部应出现「再复述一次」');

    // 场景 2：再复述一次与轮次切换
    const s2 = await runChromeHarness(tmp, 'new-retell-and-rounds', `
      document.querySelector('.rt[data-retell="q1"]').click();
      await sleep(80);
      const newBtn = document.querySelector('#main .rt-head [data-retell-new="rt-1"]');
      out.hasNewBtn = !!newBtn;
      out.newBtnText = newBtn ? newBtn.textContent : '';
      newBtn.click();
      await sleep(80);
      out.newHash = location.hash;
      out.newPageQaCount = document.querySelectorAll('#main .qa').length;
      out.newPageHasNewBtn = !!document.querySelector('#main .rt-head [data-retell-new]');
      out.newPageRoundsText = [...document.querySelectorAll('#main .rt-rounds .rt-round')].map((el) => el.textContent);
      out.focusedOnNew = document.activeElement === document.getElementById('ask-input');

      // 提交第 2 次复述
      const inp = document.getElementById('ask-input');
      inp.value = '第二次盲测：三次握手确认双方收发能力。';
      document.getElementById('ask-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await sleep(120);
      out.afterSecondSubmitQaCount = document.querySelectorAll('#main .qa').length;
      out.afterSecondRoundsText = [...document.querySelectorAll('#main .rt-rounds .rt-round')].map((el) => el.textContent);
      out.afterSecondHasNewBtn = !!document.querySelector('#main .rt-head [data-retell-new]');

      // 点「第 1 次」切回历史复述记录
      const r1Btn = document.querySelector('#main .rt-rounds [data-go="rt-1"]');
      out.hasRound1Btn = !!r1Btn;
      r1Btn.click();
      await sleep(80);
      out.backToR1Hash = location.hash;
      out.backToR1HasQa = !!document.querySelector('#main .qa[data-qa="r1"]');
      out.r1RoundsText = [...document.querySelectorAll('#main .rt-rounds .rt-round')].map((el) => el.textContent);
    `);

    assert.equal(s2.hasNewBtn, true);
    assert.equal(s2.newBtnText, '再复述一次');
    assert.notEqual(s2.newHash, '#t=rt-1', '点「再复述一次」应进入新复述页');
    assert.equal(s2.newPageQaCount, 0, '新复述页应为空白盲测页');
    assert.equal(s2.newPageHasNewBtn, false, '空白盲测页不显示「再复述一次」');
    assert.deepEqual(s2.newPageRoundsText, ['第 1 次', '第 2 次复述']);
    assert.equal(s2.focusedOnNew, true);
    assert.equal(s2.afterSecondSubmitQaCount, 1);
    assert.deepEqual(s2.afterSecondRoundsText, ['第 1 次', '第 2 次复述']);
    assert.equal(s2.afterSecondHasNewBtn, true);
    assert.equal(s2.hasRound1Btn, true);
    assert.equal(s2.backToR1Hash, '#t=rt-1');
    assert.equal(s2.backToR1HasQa, true, '历史复述记录应完整保留');
    assert.deepEqual(s2.r1RoundsText, ['第 1 次复述', '第 2 次']);

    // 场景 3 & 4：「直接对答案」独立草稿保护、附件不误带、失败不回填字面量且安全重试保持 reveal: true
    const s3 = await runChromeHarness(tmp, 'reveal-draft-protection', `
      document.querySelector('.rt[data-retell="q1"]').click();
      await sleep(80);

      // 模拟用户在输入框写了草稿，并粘贴了一张图片附件
      const inp = document.getElementById('ask-input');
      inp.value = '我写了一半的追问草稿，不想丢';
      inp.dispatchEvent(new Event('input', { bubbles: true }));

      // 注入真实 1x1 PNG 图片附件（通过 #ask-file change 走真实上传路径）
      const pngBytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='), (c) => c.charCodeAt(0));
      const dt = new DataTransfer();
      dt.items.add(new File([pngBytes], 'note.png', { type: 'image/png' }));
      const fileInp = document.getElementById('ask-file');
      fileInp.files = dt.files;
      fileInp.dispatchEvent(new Event('change', { bubbles: true }));
      await sleep(250);
      out.imgCountBeforeReveal = document.querySelectorAll('#ask-imgs .ask-img').length;

      // 1) 先模拟「直接对答案」失败
      window.__VL_TEST.setMode('fail');
      document.querySelector('[data-reveal="r1"]').click();
      await sleep(120);
      out.failCall = window.__VL_TEST.calls[0];
      out.inputAfterFail = inp.value;
      out.imgCountAfterFail = document.querySelectorAll('#ask-imgs .ask-img').length;
      out.toastAfterFail = document.getElementById('toast').textContent;
      out.revealBtnVisibleAfterFail = !!document.querySelector('[data-reveal="r1"]');

      // 2) 清空输入框再测一次失败，确认即使输入框为空也绝不写入「直接对答案」字面量
      inp.value = '';
      document.querySelector('[data-reveal="r1"]').click();
      await sleep(120);
      out.emptyInputAfterFail = inp.value;
      out.revealBtnStillVisible = !!document.querySelector('[data-reveal="r1"]');

      // 3) 恢复草稿后重试点击「直接对答案」并成功
      inp.value = '继续保留的草稿';
      window.__VL_TEST.setMode('reveal-ok');
      document.querySelector('[data-reveal="r1"]').click();
      await sleep(120);
      out.retryCall = window.__VL_TEST.calls[2];
      out.inputAfterSuccess = inp.value;
      out.imgCountAfterSuccess = document.querySelectorAll('#ask-imgs .ask-img').length;
      out.qaCountAfterSuccess = document.querySelectorAll('#main .qa').length;
    `);

    assert.equal(s3.imgCountBeforeReveal, 1, '前置：附件应已挂到输入框');
    assert.equal(s3.failCall.probe, false, '直接对答案请求应传递 probe: false');
    assert.deepEqual(s3.failCall.images, [], '直接对答案不应附带用户已选图片');
    assert.match(s3.failCall.prompt, /直接对答案.*不再追问/, '直接对答案 prompt 应包含 reveal 指示');
    assert.equal(s3.inputAfterFail, '我写了一半的追问草稿，不想丢', '失败后已有草稿必须保持原样');
    assert.equal(s3.imgCountAfterFail, 1, '失败后已有图片附件必须保持原样');
    assert.equal(s3.toastAfterFail, '对答案失败，点一下再试');
    assert.equal(s3.revealBtnVisibleAfterFail, true, '失败后「直接对答案」按钮必须保留可点击');
    assert.equal(s3.emptyInputAfterFail, '', '即使输入框为空，失败也绝不能回填「直接对答案」字面量');
    assert.equal(s3.revealBtnStillVisible, true);
    assert.equal(s3.retryCall.probe, false, '重试点击「直接对答案」仍须保持 probe: false / reveal: true');
    assert.deepEqual(s3.retryCall.images, [], '重试点击「直接对答案」仍不应附带图片');
    assert.match(s3.retryCall.prompt, /直接对答案.*不再追问/);
    assert.equal(s3.inputAfterSuccess, '继续保留的草稿', '对答案成功后用户草稿仍保持原样');
    assert.equal(s3.imgCountAfterSuccess, 1, '对答案成功后用户图片附件仍保持原样');
    assert.equal(s3.qaCountAfterSuccess, 2, '对答案成功后应落盘新回答');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
