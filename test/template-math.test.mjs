// 学习主页 template.html 行内 KaTeX 渲染、公式安全截断、CSS 子代选择器与划词兼容回归测试：
// 1. 单元测试 VLMath.truncateMath 与 VLSvg.inlineMathHTML（含强行内模式、坏公式降级、XSS 防护）；
// 2. 真浏览器测试 template.html 全部 31 处可见 DOM 文本位点、CSS 子代布局与 .q 划词/历史 qmarks 兼容。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function loadUmd(file) {
  const mod = { exports: {} };
  const fn = vm.runInThisContext(`(function(exports, module) { ${fs.readFileSync(file, 'utf8')}\n})`, { filename: file });
  fn(mod.exports, mod);
  return mod.exports;
}

const VLMath = loadUmd(path.join(REPO, 'vendor', 'vl-math.js'));
const katex = loadUmd(path.join(REPO, 'vendor', 'katex', 'katex.min.js'));

function loadVLSvg() {
  const win = { VLMath, katex };
  const ctx = vm.createContext({
    window: win,
    globalThis: win,
    document: {},
    console,
    Math,
    Number,
    String,
    Array,
    Object,
    RegExp,
    Set,
    Map,
    JSON,
    parseFloat,
    isFinite,
  });
  vm.runInContext(fs.readFileSync(path.join(REPO, 'vendor', 'vl-svg.js'), 'utf8'), ctx, { filename: 'vendor/vl-svg.js' });
  return win.VLSvg;
}

const VLSvg = loadVLSvg();

const CHROME = process.env.CHROME || [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].find((p) => fs.existsSync(p));

const HOUR = 3600000;
const iso = (ago) => new Date(Date.now() - ago).toISOString();
const write = (f, o) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(o)); };
const freePort = () => new Promise((resolve) => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

// 1x1 透明 PNG，用于测试课程截图 figcaption
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

// ============================================================================
// 1. Unit tests for VLMath.truncateMath & VLSvg.inlineMathHTML
// ============================================================================

test('VLMath.truncateMath 不切碎任何数学定界符并保持普通文本兼容', () => {
  assert.equal(typeof VLMath.truncateMath, 'function');

  // 不超长原样返回
  assert.equal(VLMath.truncateMath('短标题 $E = mc^2$', 30), '短标题 $E = mc^2$');
  assert.equal(VLMath.truncateMath('', 10), '');

  // 普通文本保持与 slice(0, n) + '…' 一致
  assert.equal(VLMath.truncateMath('这是一段没有公式的长文本', 5), '这是一段没…');

  // 截断点落入 $...$ 内部 -> 回退到公式前并加省略号
  const s1 = '为什么 $\\nabla f(x) = 0$ 在最优化中是必要条件';
  const r1 = VLMath.truncateMath(s1, 10);
  assert.equal(r1, '为什么…');
  assert.equal(VLMath.hasUnclosedMathDelim(r1), false);

  // 截断点落入 \(...\) 内部 -> 回退到公式前
  const s2 = '证明 \\(\\alpha + \\beta = \\gamma\\) 在三角形中成立';
  const r2 = VLMath.truncateMath(s2, 12);
  assert.equal(r2, '证明…');
  assert.equal(VLMath.hasUnclosedMathDelim(r2), false);

  // 截断点落入 $$...$$ 内部 -> 回退到公式前
  const s3 = '能量公式 $$E^2 = (pc)^2 + (mc^2)^2$$ 的推导';
  const r3 = VLMath.truncateMath(s3, 15);
  assert.equal(r3, '能量公式…');
  assert.equal(VLMath.hasUnclosedMathDelim(r3), false);

  // 开头就是超长公式 -> 保留完整首个公式，不切碎也不输出空省略号
  const s4 = '$\\nabla f(x) = \\sum_{i=1}^n w_i x_i = 0$ 是驻点条件';
  const r4 = VLMath.truncateMath(s4, 10);
  assert.equal(r4, '$\\nabla f(x) = \\sum_{i=1}^n w_i x_i = 0$…');
  assert.equal(VLMath.hasUnclosedMathDelim(r4), false);

  // 对常见截断长度 30、40、60 均不切出未闭合定界符，经 inlineMathHTML 渲染后不出现裸露 $
  const longTitle = '关于梯度下降中 $\\nabla f(x) = 0$ 与复杂度 $O(n \\log n)$ 以及区间 $0 < p < 1$ 的收敛性证明细节';
  for (const n of [14, 30, 40, 60]) {
    const cut = VLMath.truncateMath(longTitle, n);
    assert.equal(VLMath.hasUnclosedMathDelim(cut), false, `长度 ${n} 截断后不得有未闭合定界符: ${cut}`);
    const html = VLMath.inlineMathHTML(cut, { katex });
    assert.doesNotMatch(html, /\$/, `长度 ${n} 渲染后不得裸露 $: ${cut}`);
    assert.doesNotMatch(html, /katex-error/);
  }
});

test('VLSvg.inlineMathHTML 强制行内模式、安全转义 XSS 并降级坏公式', () => {
  assert.equal(typeof VLSvg.inlineMathHTML, 'function');

  // 基本行内公式与 $$...$$ 强制 displayMode: false
  const h1 = VLSvg.inlineMathHTML('能量 $$E = mc^2$$ 与 \\(0 < p < 1\\)');
  assert.match(h1, /class="katex"/);
  assert.doesNotMatch(h1, /katex-display/);
  assert.doesNotMatch(h1, /katex-error/);

  // \begin{align} 等 display-only 环境在 allowDisplay: false（template.html mathText 使用的强行内模式）下不得触发 displayMode: true，应安全降级为 .math-fallback
  const hEnv = VLSvg.inlineMathHTML('推导 \\begin{align}a &= b\\end{align} 与 $x^2$', { allowDisplay: false });
  assert.doesNotMatch(hEnv, /katex-display/, 'inlineMathHTML(allowDisplay: false) 不得为 \\begin{align} 输出块级 .katex-display');
  assert.doesNotMatch(hEnv, /katex-error/);
  assert.doesNotMatch(hEnv, /VLMATHx\d+x/);
  assert.match(hEnv, /class="math-fallback"/);
  assert.match(hEnv, /class="katex"/);

  // 坏公式降级不影响同串其他合法公式
  const hBad = VLSvg.inlineMathHTML('坏公式 $\\frac{1$ 和好公式 $O(n \\log n)$');
  assert.doesNotMatch(hBad, /katex-error/);
  assert.doesNotMatch(hBad, /VLMATHx\d+x/);
  assert.match(hBad, /class="math-fallback"/);
  assert.match(hBad, /class="katex"/);

  // XSS 载荷严格转义
  const hXss = VLSvg.inlineMathHTML('<img src=x onerror=1> 与 $<script>alert(1)</script>$ 和 $E = mc^2$');
  assert.doesNotMatch(hXss, /<img\b/i);
  assert.doesNotMatch(hXss, /<script\b/i);
  assert.doesNotMatch(hXss, /<[^>]*\bonerror\s*=/i);
});

test('VLSvg.inlineMathHTML 在 allowDisplay: true 下支持混排块级环境并保持普通公式行内渲染', () => {
  const svg = loadVLSvg();
  const errors = [];
  svg.init({ onMathError: (e) => errors.push(e) });

  // 混排说明文字 + \begin{align} + 行内公式 -> 块级环境正常输出 .katex-display，无降级与报错
  const hAlign = svg.inlineMathHTML(
    '推导如下：\\begin{align}a &= b + c \\\\ d &= e + f\\end{align} 其中 $x^2 > 0$',
    { allowDisplay: true, preserveCode: false, context: 'formula.tex' },
  );
  assert.match(hAlign, /class="katex-display"/);
  assert.doesNotMatch(hAlign, /class="math-fallback"/);
  assert.doesNotMatch(hAlign, /katex-error/);
  assert.doesNotMatch(hAlign, /VLMATHx\d+x/);
  assert.equal(errors.length, 0);

  // 普通行内公式与 $$...$$ 在 allowDisplay: true 下仍保持行内渲染，不误升级为块级元素
  const hInline = svg.inlineMathHTML(
    '能量 $$E = mc^2$$ 与 $x^2 + y^2$',
    { allowDisplay: true, preserveCode: false, context: 'formula.tex' },
  );
  assert.match(hInline, /class="katex"/);
  assert.doesNotMatch(hInline, /katex-display/);
  assert.doesNotMatch(hInline, /katex-error/);
  assert.equal(errors.length, 0);

  // 坏公式安全降级且保留 formula.tex 上下文，不阻断同串其他合法块级公式
  const hBad = svg.inlineMathHTML(
    '坏公式 $\\frac{1$ 与合法 \\begin{align}y &= z\\end{align}',
    { allowDisplay: true, preserveCode: false, context: 'formula.tex' },
  );
  assert.match(hBad, /class="math-fallback"/);
  assert.match(hBad, /class="katex-display"/);
  assert.doesNotMatch(hBad, /katex-error/);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].context, 'formula.tex');

  // HTML 特殊字符在 allowDisplay: true 下继续严格转义
  const hXss = svg.inlineMathHTML(
    '<img src=x onerror=1> \\begin{align}p &= q\\end{align}',
    { allowDisplay: true, preserveCode: false, context: 'formula.tex' },
  );
  assert.match(hXss, /class="katex-display"/);
  assert.doesNotMatch(hXss, /<img\b/i);
  assert.doesNotMatch(hXss, /<[^>]*\bonerror\s*=/i);
});

// ============================================================================
// 2. Headless Chrome browser tests for template.html
// ============================================================================

function seed(root) {
  // 1. 常规 STEM 主题：覆盖问答标题、侧栏备注、复述、复述邀请、截图说明、学习地图、窄屏面包屑、XSS、坏公式、历史 qmarks
  const stemDir = path.join(root, 'stem-opt');
  fs.mkdirSync(path.join(stemDir, 'media'), { recursive: true });
  fs.writeFileSync(path.join(stemDir, 'media', 'shot1.png'), TINY_PNG);

  write(path.join(stemDir, 'topic.json'), {
    slug: 'stem-opt',
    title: '最优化 $\\nabla f(x) = 0$ 与 $O(n \\log n)$ <img src=x onerror="window.__xss=1">',
    scope: '从 $0 < p < 1$ 到凸优化',
    mode: 'deep',
    learner: '学习者',
    brief: '底稿',
  });
  write(path.join(stemDir, 'data', 'qa', 'q1.json'), {
    id: 'q1',
    q: '为什么 $\\nabla f(x) = 0$ 且 \\(0 < p < 1\\) 成立？坏公式 $\\frac{1$ <img src=x onerror="window.__xss=2">',
    at: iso(6 * HOUR),
    qmarks: [
      // 历史含原始 $...$ 定界符的 qmark（应通过 locate 兜底匹配恢复高亮）
      { start: 0, end: 18, text: '为什么 $\\nabla f(x) = 0$' },
      // 无法匹配的损坏历史 qmark（应安全跳过且不报错）
      { start: 999, end: 1010, text: '$\\unclosed_legacy_mark' },
    ],
    marks: [
      { start: 0, end: 12, text: '梯度为零 $O(n \\log n)$' },
    ],
    invite: {
      p: 'p-grad',
      name: '梯度下降驻点条件 $\\nabla f(x) = 0$ 与复杂度 $O(n \\log n)$ 推导',
      qa: 'q1',
      at: iso(5 * HOUR),
    },
    blocks: [
      { t: 'text', md: '梯度为零 $O(n \\log n)$ 是驻点的必要条件。' },
      { t: 'img', items: [{ src: 'media/shot1.png', caption: '损失曲面 $\\nabla f(x) = 0$ 示意图' }] },
    ],
  });
  // 侧栏备注线程 n1
  write(path.join(stemDir, 'data', 'qa', 'n1q1.json'), {
    id: 'n1q1',
    thread: 'n1',
    anchor: { qa: 'q1', start: 0, end: 10, text: '梯度为零 $O(n \\log n)$' },
    q: '这里 \\(\\alpha + \\beta\\) 怎么理解？',
    at: iso(4 * HOUR),
    blocks: [{ t: 'text', md: '表示步长组合。' }],
  });
  // 复述线程 rt1
  write(path.join(stemDir, 'data', 'qa', 'r1.json'), {
    id: 'r1',
    thread: 'rt1',
    retell: { qa: 'q1', p: 'p-other', name: '驻点条件 $\\nabla f(x) = 0$ 与复杂度 $O(n \\log n)$ 的关系' },
    q: '我认为 $\\nabla f(x) = 0$ 意味着导数为零',
    at: iso(3 * HOUR),
    blocks: [{ t: 'text', md: '讲得很准确。' }],
  });

  // 2. 课程主题：覆盖顶栏课程名 .crumb-up、lessonHeadHTML（.lh-course、h1、.lh-meta）
  write(path.join(root, 'course-calc', 'topic.json'), {
    slug: 'course-calc',
    title: 'L1 极限 $0 < \\delta < \\epsilon$',
    scope: '实分析入门',
    mode: 'deep',
    learner: '学习者',
    brief: '底稿',
    course: { id: 'calc', name: '微积分 $\\int_a^b f(x)dx$', no: 1, total: 3, teacher: '教授 $\\epsilon-\\delta$', duration: '45:00' },
  });
  write(path.join(root, 'course-calc', 'data', 'qa', 'l1.json'), {
    id: 'l1',
    q: '预习：什么是 $\\lim_{x \\to 0} \\frac{\\sin x}{x} = 1$？',
    at: iso(2 * HOUR),
    lesson: { part: 'pre' },
    blocks: [{ t: 'text', md: '重要极限。' }],
  });

  // 3. 空页 + 起始胶囊 + 摸底题主题：覆盖 emptyHTML 与 probeHTML
  write(path.join(root, 'empty-probe', 'topic.json'), {
    slug: 'empty-probe',
    title: '线性代数 $Ax = b$',
    scope: '矩阵分解 $A = Q R$ 入门',
    mode: 'deep',
    learner: '学习者',
    brief: '底稿',
    starters: ['为什么 $\\det(A) \\neq 0$ 可逆？'],
    probe: [
      { q: '你熟悉 $\\det(A)$ 与特征值 $\\lambda$ 吗？', multi: true, options: ['会算 $Ax = \\lambda x$', '了解 $O(n^3)$ 消元'] },
    ],
  });

  // 4. 拆分问题主题：覆盖 emptyHTML 拆分态与 headHTML 拆分叶子页
  write(path.join(root, 'split-math', 'topic.json'), {
    slug: 'split-math',
    title: '概率论 $0 < p < 1$ 与大数定律 $\\bar{X}_n \\to \\mu$ 详细推导',
    scope: '概率基础',
    mode: 'deep',
    learner: '学习者',
    brief: '底稿',
    leaves: [
      { t: 'lf1', q: '为什么期望 $E[X]$ 具有线性性？' },
      { t: 'lf2', q: '方差 $\\mathrm{Var}(X)$ 怎么算？' },
    ],
  });
  write(path.join(root, 'split-math', 'data', 'qa', 'lf1q1.json'), {
    id: 'lf1q1',
    thread: 'lf1',
    q: '为什么期望 $E[X]$ 具有线性性？',
    at: iso(1 * HOUR),
    blocks: [{ t: 'text', md: '由积分/求和的线性性直接得到。' }],
  });

  // 5. 因果（.ca-flip）与类比（.an-b）视图主题：覆盖前置标签与行内 KaTeX 样式隔离及纯文本对照
  write(path.join(root, 'cause-analogy-math', 'topic.json'), {
    slug: 'cause-analogy-math',
    title: '因果与类比公式隔离',
    scope: '验证 .ca-flip 与 .an-b 样式隔离',
    mode: 'deep',
    learner: '学习者',
    brief: '底稿',
  });
  write(path.join(root, 'cause-analogy-math', 'data', 'qa', 'ca1.json'), {
    id: 'ca1',
    q: '因果反转与类比失效中的行内公式如何排版？',
    at: iso(1 * HOUR),
    blocks: [
      {
        t: 'view',
        kind: 'cause',
        title: '能量守恒因果链',
        chain: [
          { text: '系统孤立且满足 $E = mc^2$' },
          { text: '总能量变化量为 $\\Delta E = 0$' },
        ],
        flip: '如果 $E = mc^2 + \\frac{a}{b}$ 不成立，那么 $\\nabla f(x) = 0$ 也会失效。',
      },
      {
        t: 'view',
        kind: 'analogy',
        title: '能量与水流类比',
        source: '水流',
        pairs: [
          { real: '能量 $E = mc^2$', like: '水压差 $\\Delta P$' },
        ],
        breaks: '当 $E = mc^2 + \\frac{a}{b}$ 存在奇点或 $0 < p < 1$ 越界时，水流类比失效。',
      },
      {
        t: 'view',
        kind: 'cause',
        title: '纯文本因果链对照',
        chain: [
          { text: '前提成立' },
          { text: '结论成立' },
        ],
        flip: '如果不满足前提，则结论不一定成立。',
      },
    ],
  });

  // 6. 公式视图混排块级环境主题：覆盖 RENDER.formula 混排 v.tex（allowDisplay: true）与 parts/read 强行内约束
  write(path.join(root, 'formula-mixed-align', 'topic.json'), {
    slug: 'formula-mixed-align',
    title: '混排公式视图块级环境',
    scope: '验证 RENDER.formula 混排 align 与行内字段隔离',
    mode: 'deep',
    learner: '学习者',
    brief: '底稿',
  });
  write(path.join(root, 'formula-mixed-align', 'data', 'qa', 'fm1.json'), {
    id: 'fm1',
    q: '混排公式视图中的多行 align 环境如何渲染？',
    at: iso(1 * HOUR),
    blocks: [
      {
        t: 'view',
        kind: 'formula',
        title: '混排块级公式推导',
        tex: '分步推导如下：\\begin{align} a &= b + c \\\\ d &= e + f \\end{align} 其中 $x^2 > 0$ 且 $$E = mc^2$$',
        parts: [
          { sym: '记号 \\begin{align}p &= q\\end{align}', means: '说明 \\begin{align}u &= v\\end{align} 与 $x^2$' },
          { sym: 'x^2', means: '正数项 $x^2 > 0$' },
        ],
        read: '读作 \\begin{align}r &= s\\end{align}，行内 $a = b + c$',
      },
      {
        t: 'view',
        kind: 'formula',
        title: '混排坏公式与转义兜底',
        tex: '含坏公式 $\\frac{1$ 与合法块级 \\begin{align}m &= n\\end{align} 及 <img src=x onerror="window.__xss=3">',
        parts: [],
      },
    ],
  });
}

async function serve(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-tmpl-math-'));
  seed(root);
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const srv = spawn(process.execPath, [path.join(REPO, 'serve.mjs'), 'run'], {
    cwd: REPO,
    env: { ...process.env, VIBE_LEARNING_HOME: root, VIBE_LEARNING_PORT: String(port), VIBE_LEARNING_DREAM: 'off' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    srv.kill('SIGTERM');
    await new Promise((r) => {
      const k = setTimeout(() => { srv.kill('SIGKILL'); r(); }, 2000);
      srv.once('exit', () => { clearTimeout(k); r(); });
    });
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(base + '/__vl')).ok) break; } catch { /* wait */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  return { root, base };
}

async function browser(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-tmpl-chrome-'));
  const port = await freePort();
  const chrome = spawn(CHROME, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
    '--hide-scrollbars', `--remote-debugging-port=${port}`, `--user-data-dir=${dir}`, 'about:blank',
  ], { stdio: 'ignore' });
  let ws;
  t.after(async () => {
    try { ws?.close(); } catch { /* ignore */ }
    const gone = new Promise((r) => chrome.once('exit', r));
    chrome.kill('SIGTERM');
    await Promise.race([gone, new Promise((r) => setTimeout(() => { chrome.kill('SIGKILL'); r(); }, 3000))]);
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); } catch { /* ignore */ }
  });
  let target;
  for (let i = 0; i < 100 && !target; i++) {
    try { target = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((x) => x.type === 'page'); } catch { /* wait */ }
    if (!target) await new Promise((r) => setTimeout(r, 100));
  }
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => { ws.onopen = r; });
  let n = 0;
  const waits = new Map();
  const consoleErrors = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && waits.has(m.id)) { waits.get(m.id)(m); waits.delete(m.id); }
    if (m.method === 'Runtime.exceptionThrown') {
      consoleErrors.push(m.params?.exceptionDetails?.exception?.description || m.params?.exceptionDetails?.text || 'exception');
    }
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++n;
    waits.set(id, (m) => (m.error ? reject(new Error(m.error.message)) : resolve(m.result)));
    ws.send(JSON.stringify({ id, method, params }));
  });
  const run = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Page.addScriptToEvaluateOnNewDocument', {
    source: `try { localStorage.setItem('vl-tour-home', '1'); localStorage.setItem('vl-tour-learn', '1'); } catch {}
window.__katexErrors = [];
const __origFetch = window.fetch;
window.fetch = function(url, init) {
  try {
    if (typeof url === 'string' && url.includes('api/telemetry') && init && typeof init.body === 'string') {
      const payload = JSON.parse(init.body);
      if (payload && payload.event === 'katex_error') window.__katexErrors.push(payload);
    }
  } catch {}
  return __origFetch.apply(this, arguments);
};`,
  });
  return {
    run,
    consoleErrors,
    async until(expr) {
      for (let i = 0; i < 100; i++) {
        if (await run(`!!(${expr})`)) return;
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error('等不到：' + expr);
    },
    async open(url, width = 1480, height = 900) {
      await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 600 });
      await send('Page.navigate', { url: 'about:blank' });
      await send('Page.navigate', { url });
      await this.until('document.readyState === "complete" && location.protocol === "http:"');
    },
  };
}

test('真浏览器：学习主页问答标题、侧栏备注、复述、地图、窄屏面包屑、XSS 防护与划词高亮', { skip: !CHROME }, async (t) => {
  const s = await serve(t);
  const b = await browser(t);

  // 1. 宽屏打开 STEM 主题主页
  await b.open(s.base + '/stem-opt/', 1480, 900);
  await b.until('document.querySelector("#qa-q1 .q .katex") && document.querySelector(".rail .card")');

  const mainInfo = await b.run(`(() => {
    const qEl = document.querySelector('#qa-q1 .q');
    const invEl = document.querySelector('.inv');
    const cardEl = document.querySelector('.rail .card');
    const capEl = document.querySelector('.shot figcaption');
    const crumbEl = document.querySelector('#crumbs .crumb');
    const imgEl = document.querySelector('.shot img');
    return {
      xss: window.__xss ?? null,
      injectedInText: document.querySelectorAll('#crumbs img, #crumbs script, .q img, .q script, .card-quote img, .cq img').length,
      katexErrors: document.querySelectorAll('.katex-error').length,
      katexDisplayInChrome: document.querySelectorAll('#crumbs .katex-display, .q .katex-display, .inv .katex-display, .card-quote .katex-display, .cq .katex-display, .shot figcaption .katex-display').length,
      hasPlaceholderLeak: document.body.innerHTML.includes('VLMATHx'),
      crumbKatex: crumbEl.querySelectorAll('.katex').length,
      qKatex: qEl.querySelectorAll('.katex').length,
      qFallback: !!qEl.querySelector('code.math-fallback'),
      qLegacyMark: !!qEl.querySelector('mark.hl[data-in="q"]'),
      invKatex: !!invEl.querySelector('.katex'),
      invRawDollar: invEl.textContent.includes('$'),
      invKatexDisplay: getComputedStyle(invEl.querySelector('.katex')).display,
      cardQuoteKatex: !!cardEl.querySelector('.card-quote .katex'),
      cardCqKatex: !!cardEl.querySelector('.cq .katex'),
      captionKatex: !!capEl.querySelector('.katex'),
      imgAltPlain: imgEl.getAttribute('alt'),
      overflow: document.documentElement.scrollWidth - innerWidth,
    };
  })()`);

  assert.equal(mainInfo.xss, null, '不得执行 XSS 载荷');
  assert.equal(mainInfo.injectedInText, 0, '文本容器不得注入 img/script');
  assert.equal(mainInfo.katexErrors, 0, '不得输出 .katex-error');
  assert.equal(mainInfo.katexDisplayInChrome, 0, 'UI 文本不得输出块级 .katex-display');
  assert.equal(mainInfo.hasPlaceholderLeak, false, '不得泄漏 VLMATHx 占位符');
  assert.ok(mainInfo.crumbKatex >= 2, '顶栏面包屑应渲染 KaTeX');
  assert.ok(mainInfo.qKatex >= 2, '问答标题 .q 应同时渲染 $...$ 与 \\(...\\)');
  assert.equal(mainInfo.qFallback, true, '坏公式应降级为 <code class="math-fallback">');
  assert.equal(mainInfo.qLegacyMark, true, '历史含原始 $ 的 qmark 应通过 locate 兜底恢复高亮');
  assert.equal(mainInfo.invKatex, true, '复述邀请按钮 .inv 应渲染 KaTeX');
  assert.equal(mainInfo.invRawDollar, false, '复述邀请按钮经 short(30) 截断后不得裸露 $');
  assert.notEqual(mainInfo.invKatexDisplay, '-webkit-box', '.inv 内 .katex 不应被错误样式命中');
  assert.equal(mainInfo.cardQuoteKatex, true, '侧栏备注引用 .card-quote 应渲染 KaTeX');
  assert.equal(mainInfo.cardCqKatex, true, '侧栏备注追问 .cq 应渲染 KaTeX');
  assert.equal(mainInfo.captionKatex, true, '截图说明 figcaption 应渲染 KaTeX');
  assert.equal(mainInfo.imgAltPlain, '损失曲面 $\\nabla f(x) = 0$ 示意图', 'img alt 属性应保持纯文本');
  assert.ok(mainInfo.overflow <= 0, '宽屏不应横向溢出');

  // 2. 在含公式的 .q 标题上执行新建划词标记与取消标记
  const hlRes = await b.run(`(async () => {
    const qEl = document.querySelector('#qa-q1 .q');
    const w = document.createTreeWalker(qEl, NodeFilter.SHOW_TEXT);
    let target = null;
    for (let n = w.nextNode(); n; n = w.nextNode()) {
      if (n.data.includes('成立')) { target = n; break; }
    }
    const idx = target.data.indexOf('成立');
    const range = document.createRange();
    range.setStart(target, idx);
    range.setEnd(target, idx + 2);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 80));
    const markBtn = document.querySelector('#selbar [data-sb="mark"]');
    if (!markBtn) return { marked: false, unmarked: false, reason: 'no mark button' };
    markBtn.click();
    await new Promise((r) => setTimeout(r, 150));
    const newMark = [...document.querySelectorAll('#qa-q1 .q mark.hl[data-in="q"]')].find((el) => el.textContent.includes('成立'));
    if (!newMark) return { marked: false, unmarked: false, reason: 'no mark node' };
    newMark.click();
    await new Promise((r) => setTimeout(r, 80));
    const unmarkBtn = document.querySelector('#selbar [data-sb="unmark"]');
    if (!unmarkBtn) return { marked: true, unmarked: false, reason: 'no unmark button' };
    unmarkBtn.click();
    await new Promise((r) => setTimeout(r, 150));
    const stillThere = [...document.querySelectorAll('#qa-q1 .q mark.hl[data-in="q"]')].some((el) => el.textContent.includes('成立'));
    return { marked: true, unmarked: !stillThere };
  })()`);
  assert.equal(hlRes.marked, true, '含公式 .q 标题应支持新建划词标记');
  assert.equal(hlRes.unmarked, true, '含公式 .q 标题应支持取消划词标记');

  // 3. 打开学习地图：验证 .mb-h、.mb-q、.mmark 与 CSS 子代选择器
  await b.run('document.getElementById("btn-map").click()');
  await b.until('!document.getElementById("mapview").hidden && document.querySelector(".mblock")');
  const mapInfo = await b.run(`(() => {
    const mbH = document.querySelector('.mb-h');
    const mbQ = document.querySelector('.mb-q');
    const mmark = document.querySelector('.mmark');
    const mbHKatex = mbH.querySelector('.katex');
    const mbQKatex = mbQ.querySelector('.katex');
    const mmKatex = mmark.querySelector('.katex');
    return {
      mbHKatex: !!mbHKatex,
      mbQKatex: !!mbQKatex,
      mmarkKatex: !!mmKatex,
      mbHTitlePlain: mbH.getAttribute('title'),
      mbHKatexDisplay: mbHKatex ? getComputedStyle(mbHKatex).display : null,
      mbQKatexDisplay: mbQKatex ? getComputedStyle(mbQKatex).display : null,
      mmarkKatexDisplay: mmKatex ? getComputedStyle(mmKatex).display : null,
      katexErrors: document.querySelectorAll('#mapview .katex-error').length,
      katexDisplay: document.querySelectorAll('#mapview .katex-display').length,
    };
  })()`);
  assert.equal(mapInfo.mbHKatex, true, '地图块头 .mb-h 应渲染 KaTeX');
  assert.equal(mapInfo.mbQKatex, true, '地图问题 .mb-q 应渲染 KaTeX');
  assert.equal(mapInfo.mmarkKatex, true, '地图标记 .mmark 应渲染 KaTeX');
  assert.ok(mapInfo.mbHTitlePlain.includes('$\\nabla f(x) = 0$'), '地图 title 属性应保持纯文本');
  assert.notEqual(mapInfo.mbHKatexDisplay, '-webkit-box', '.mb-h 内 .katex 不应被 -webkit-box 命中');
  assert.notEqual(mapInfo.mbQKatexDisplay, '-webkit-box', '.mb-q 内 .katex 不应被 -webkit-box 命中');
  assert.notEqual(mapInfo.mmarkKatexDisplay, '-webkit-box', '.mmark 内 .katex 不应被 -webkit-box 命中');
  assert.equal(mapInfo.katexErrors, 0);
  assert.equal(mapInfo.katexDisplay, 0);
  await b.run('document.getElementById("map-close").click()');

  // 4. 复述合集页（retellsHTML）与复述详情页（headHTML）
  await b.run('document.getElementById("btn-retells").click()');
  await b.until('document.querySelector(".rt-card")');
  const rtListInfo = await b.run(`(() => {
    const card = document.querySelector('.rt-card');
    const bEl = card.querySelector('b');
    const pEl = card.querySelector('p');
    const bKatex = bEl.querySelector('.katex');
    const pKatex = pEl.querySelector('.katex');
    return {
      bKatex: !!bKatex,
      pKatex: !!pKatex,
      bColorMatches: bKatex ? getComputedStyle(bKatex).color === getComputedStyle(bEl).color : false,
      bSizeMatches: bKatex ? getComputedStyle(bKatex).fontSize === getComputedStyle(bEl).fontSize : false,
    };
  })()`);
  assert.equal(rtListInfo.bKatex, true, '复述卡片标题 <b> 应渲染 KaTeX');
  assert.equal(rtListInfo.pKatex, true, '复述卡片摘要 <p> 应渲染 KaTeX');
  assert.equal(rtListInfo.bColorMatches, true, '.rt-card <b> 内 .katex 颜色不应被 .rt-card > span 覆盖');
  assert.equal(rtListInfo.bSizeMatches, true, '.rt-card <b> 内 .katex 字号应为 1em 与标题一致');

  await b.run('document.querySelector(".rt-card").click()');
  await b.until('document.querySelector(".rt-title")');
  const rtHeadInfo = await b.run(`(() => ({
    rtTitleKatex: !!document.querySelector('.rt-title .katex'),
    rtTitleRawDollar: document.querySelector('.rt-title').textContent.includes('$'),
  }))()`);
  assert.equal(rtHeadInfo.rtTitleKatex, true, '复述页头部 .rt-title 应渲染 KaTeX');
  assert.equal(rtHeadInfo.rtTitleRawDollar, false, '复述页头部经 short 截断后不得裸露 $');

  // 5. 窄屏下进入备注页：验证 trailHTML（.trail-i）与备注页头部 headHTML（.q-quote 与 .hint）
  await b.open(s.base + '/stem-opt/#t=n1', 1000, 900);
  await b.until('document.querySelector(".trail.inline .trail-i") && document.querySelector(".thread-head .q-quote")');
  const notePageInfo = await b.run(`(() => {
    const trailItems = [...document.querySelectorAll('.trail.inline .trail-i')];
    const firstKatex = trailItems[0]?.querySelector('.katex');
    const lastKatex = trailItems[trailItems.length - 1]?.querySelector('.katex');
    return {
      trailFirstKatex: !!firstKatex,
      trailLastKatex: !!lastKatex,
      trailKatexDisplay: firstKatex ? getComputedStyle(firstKatex).display : null,
      trailTitlePlain: trailItems[0]?.getAttribute('title'),
      headQuoteKatex: !!document.querySelector('.thread-head .q-quote .katex'),
      headHintKatex: !!document.querySelector('.thread-head .hint .katex'),
      headHintRawDollar: document.querySelector('.thread-head .hint').textContent.includes('$'),
      overflow: document.documentElement.scrollWidth - innerWidth,
    };
  })()`);
  assert.equal(notePageInfo.trailFirstKatex, true, '窄屏面包屑祖先项应渲染 KaTeX');
  assert.equal(notePageInfo.trailLastKatex, true, '窄屏面包屑当前项应渲染 KaTeX');
  assert.notEqual(notePageInfo.trailKatexDisplay, '-webkit-box', '.trail-i 内 .katex 不应被 -webkit-box 命中');
  assert.ok(notePageInfo.trailTitlePlain.includes('$\\nabla f(x) = 0$'), 'trail-i title 属性应保持纯文本');
  assert.equal(notePageInfo.headQuoteKatex, true, '备注页头部引用 .q-quote 应渲染 KaTeX');
  assert.equal(notePageInfo.headHintKatex, true, '备注页头部来源提示 .hint 应渲染 KaTeX');
  assert.equal(notePageInfo.headHintRawDollar, false, '备注页头部来源提示经 short(40) 截断后不得裸露 $');
  assert.ok(notePageInfo.overflow <= 0, '窄屏备注页不应横向溢出');

  assert.deepEqual(b.consoleErrors, [], '全流程不得出现未捕获异常或控制台报错');
});

test('真浏览器：课程头、开屏起始胶囊、摸底题与拆分问题页全部渲染行内 KaTeX', { skip: !CHROME }, async (t) => {
  const s = await serve(t);
  const b = await browser(t);

  // 1. 课程页：.crumb-up、.crumb、lessonHeadHTML（.lh-course、h1、.lh-meta）
  await b.open(s.base + '/course-calc/', 1280, 900);
  await b.until('document.querySelector(".lesson-head h1")');
  const courseInfo = await b.run(`(() => ({
    crumbUpKatex: !!document.querySelector('#crumbs .crumb-up .katex'),
    crumbKatex: !!document.querySelector('#crumbs .crumb .katex'),
    lhCourseKatex: !!document.querySelector('.lesson-head .lh-course .katex'),
    lhH1Katex: !!document.querySelector('.lesson-head h1 .katex'),
    lhMetaKatex: !!document.querySelector('.lesson-head .lh-meta span .katex'),
    lessonQKatex: !!document.querySelector('#qa-l1 .q .katex'),
    katexErrors: document.querySelectorAll('.katex-error').length,
    katexDisplay: document.querySelectorAll('.katex-display').length,
    overflow: document.documentElement.scrollWidth - innerWidth,
  }))()`);
  assert.equal(courseInfo.crumbUpKatex, true, '顶栏课程名 .crumb-up 应渲染 KaTeX');
  assert.equal(courseInfo.crumbKatex, true, '顶栏集名 .crumb 应渲染 KaTeX');
  assert.equal(courseInfo.lhCourseKatex, true, '课程头 .lh-course 应渲染 KaTeX');
  assert.equal(courseInfo.lhH1Katex, true, '课程头 h1 应渲染 KaTeX');
  assert.equal(courseInfo.lhMetaKatex, true, '课程头 .lh-meta 应渲染 KaTeX');
  assert.equal(courseInfo.lessonQKatex, true, '课程笔记标题 .q 应渲染 KaTeX');
  assert.equal(courseInfo.katexErrors, 0);
  assert.equal(courseInfo.katexDisplay, 0);
  assert.ok(courseInfo.overflow <= 0);

  // 2. 空页 + 起始胶囊（emptyHTML）
  await b.open(s.base + '/empty-probe/', 1280, 900);
  await b.until('document.querySelector(".empty .starters .fq")');
  const emptyInfo = await b.run(`(() => ({
    h1Katex: !!document.querySelector('.empty h1 .katex'),
    leadKatex: !!document.querySelector('.empty .lead .katex'),
    starterKatex: !!document.querySelector('.empty .fq .katex'),
    katexErrors: document.querySelectorAll('.katex-error').length,
  }))()`);
  assert.equal(emptyInfo.h1Katex, true, '空页 h1 应渲染 KaTeX');
  assert.equal(emptyInfo.leadKatex, true, '空页 scope .lead 应渲染 KaTeX');
  assert.equal(emptyInfo.starterKatex, true, '起始问题胶囊 .fq 应渲染 KaTeX');
  assert.equal(emptyInfo.katexErrors, 0);

  // 3. 摸底题页（probeHTML，通过 ?ask=... 触发）
  await b.open(s.base + '/empty-probe/?ask=' + encodeURIComponent('为什么 $A^T A$ 半正定？'), 1280, 900);
  await b.until('document.querySelector(".empty.probe .probe-o")');
  const probeInfo = await b.run(`(() => ({
    h1Katex: !!document.querySelector('.empty.probe h1 .katex'),
    askKatex: !!document.querySelector('.probe-ask .katex'),
    probeTKatex: !!document.querySelector('.probe-t .katex'),
    probeOptKatexCount: document.querySelectorAll('.probe-o .katex').length,
    katexErrors: document.querySelectorAll('.katex-error').length,
  }))()`);
  assert.equal(probeInfo.h1Katex, true, '摸底页 h1 应渲染 KaTeX');
  assert.equal(probeInfo.askKatex, true, '摸底页 .probe-ask 应渲染 KaTeX');
  assert.equal(probeInfo.probeTKatex, true, '摸底题干 .probe-t 应渲染 KaTeX');
  assert.equal(probeInfo.probeOptKatexCount, 2, '摸底选项 .probe-o 应全部渲染 KaTeX');
  assert.equal(probeInfo.katexErrors, 0);

  // 4. 拆分问题页（emptyHTML 拆分态与 headHTML 拆分叶子页）
  await b.open(s.base + '/split-math/', 1280, 900);
  await b.until('document.querySelector(".empty .starters .fq")');
  const splitInfo = await b.run(`(() => ({
    h1Katex: !!document.querySelector('.empty h1 .katex'),
    leafBtnKatexCount: document.querySelectorAll('.empty .fq .katex').length,
  }))()`);
  assert.equal(splitInfo.h1Katex, true, '拆分问题开屏 h1 应渲染 KaTeX');
  assert.equal(splitInfo.leafBtnKatexCount, 2, '拆分小问胶囊 .fq 应全部渲染 KaTeX');

  await b.run('document.querySelector(".empty .fq").click()');
  await b.until('document.querySelector(".thread-head .q-quote")');
  const leafHeadInfo = await b.run(`(() => ({
    leafQuoteKatex: !!document.querySelector('.thread-head .q-quote .katex'),
    leafHintKatex: !!document.querySelector('.thread-head .hint .katex'),
    leafHintRawDollar: document.querySelector('.thread-head .hint').textContent.includes('$'),
    leafQKatex: !!document.querySelector('#qa-lf1q1 .q .katex'),
  }))()`);
  assert.equal(leafHeadInfo.leafQuoteKatex, true, '拆分叶子页头部 .q-quote 应渲染 KaTeX');
  assert.equal(leafHeadInfo.leafHintKatex, true, '拆分叶子页来源提示 .hint 应渲染 KaTeX');
  assert.equal(leafHeadInfo.leafHintRawDollar, false, '拆分叶子页来源提示经 short(40) 截断后不得裸露 $');
  assert.equal(leafHeadInfo.leafQKatex, true, '拆分叶子页问题标题 .q 应渲染 KaTeX');

  assert.deepEqual(b.consoleErrors, [], '全流程不得出现未捕获异常或控制台报错');
});

test('真浏览器：因果 .ca-flip 与类比 .an-b 前置标签隔离行内 KaTeX 样式', { skip: !CHROME }, async (t) => {
  const s = await serve(t);
  const b = await browser(t);

  for (const [label, width] of [['宽屏', 1280], ['窄屏', 390]]) {
    await b.open(s.base + '/cause-analogy-math/', width, 900);
    await b.until('document.querySelector(".ca-flip .katex") && document.querySelector(".an-b .katex")');

    const info = await b.run(`(() => {
      const inspect = (containerSel, labelSel) => {
        const box = document.querySelector(containerSel);
        const lbl = box.querySelector(labelSel);
        const katex = box.querySelector('.katex');
        const mord = box.querySelector('.katex .mord');
        const boxStyle = getComputedStyle(box);
        const lblStyle = lbl ? getComputedStyle(lbl) : null;
        const katexStyle = katex ? getComputedStyle(katex) : null;
        const mordStyle = mord ? getComputedStyle(mord) : null;
        return {
          hasLabel: !!lbl,
          labelDisplay: lblStyle?.display ?? null,
          labelFontSize: lblStyle?.fontSize ?? null,
          labelColorDiffersFromBody: lblStyle ? lblStyle.color !== boxStyle.color : false,
          katexCount: box.querySelectorAll('.katex').length,
          katexDisplay: katexStyle?.display ?? null,
          mordDisplay: mordStyle?.display ?? null,
          katexColorMatchesBody: katexStyle ? katexStyle.color === boxStyle.color : false,
          mordColorMatchesBody: mordStyle ? mordStyle.color === boxStyle.color : false,
          katexFontSizeNotLabel: katexStyle ? parseFloat(katexStyle.fontSize) > 12 : false,
          katexHeight: katex ? Math.round(katex.getBoundingClientRect().height * 10) / 10 : null,
          boxHeight: Math.round(box.getBoundingClientRect().height * 10) / 10,
        };
      };
      const plainBoxes = [...document.querySelectorAll('.ca-flip')];
      const plainBox = plainBoxes[1];
      const plainLbl = plainBox?.querySelector(':scope > .ca-flip-label');
      return {
        cause: inspect('.ca-flip', ':scope > .ca-flip-label'),
        analogy: inspect('.an-b', ':scope > .an-b-label'),
        plainLabelDisplay: plainLbl ? getComputedStyle(plainLbl).display : null,
        plainLabelFontSize: plainLbl ? getComputedStyle(plainLbl).fontSize : null,
        katexErrors: document.querySelectorAll('.katex-error').length,
        katexDisplay: document.querySelectorAll('.ca-flip .katex-display, .an-b .katex-display').length,
        overflow: document.documentElement.scrollWidth - innerWidth,
      };
    })()`);

    for (const [name, item] of [['.ca-flip', info.cause], ['.an-b', info.analogy]]) {
      assert.equal(item.hasLabel, true, `${label} ${name} 应包含显式类名前置标签`);
      assert.equal(item.labelDisplay, 'block', `${label} ${name} 前置标签应保持 display: block`);
      assert.equal(item.labelFontSize, '11.5px', `${label} ${name} 前置标签字号应保持 11.5px`);
      assert.equal(item.labelColorDiffersFromBody, true, `${label} ${name} 前置标签应保持浅灰字色`);
      assert.ok(item.katexCount >= 2, `${label} ${name} 应渲染多个行内 KaTeX 公式`);
      assert.notEqual(item.katexDisplay, 'block', `${label} ${name} 内 .katex 不得被设为 display: block`);
      assert.notEqual(item.mordDisplay, 'block', `${label} ${name} 内 .mord 不得被设为 display: block`);
      assert.equal(item.katexColorMatchesBody, true, `${label} ${name} 内 .katex 应继承容器正文颜色`);
      assert.equal(item.mordColorMatchesBody, true, `${label} ${name} 内 .mord 应继承容器正文颜色`);
      assert.equal(item.katexFontSizeNotLabel, true, `${label} ${name} 内 .katex 字号不应被缩小为 11.5px`);
      assert.ok(item.katexHeight < 50, `${label} ${name} 内行内公式高度不应异常膨胀（当前 ${item.katexHeight}px）`);
    }

    assert.equal(info.plainLabelDisplay, 'block', `${label} 纯文本 .ca-flip 前置标签应保持 block`);
    assert.equal(info.plainLabelFontSize, '11.5px', `${label} 纯文本 .ca-flip 前置标签字号应保持 11.5px`);
    assert.equal(info.katexErrors, 0, `${label} 不得出现 .katex-error`);
    assert.equal(info.katexDisplay, 0, `${label} .ca-flip 与 .an-b 内不得出现块级 .katex-display`);
    assert.ok(info.overflow <= 0, `${label} 不应出现横向溢出（overflow=${info.overflow}）`);
  }

  assert.deepEqual(b.consoleErrors, [], '因果与类比公式隔离测试不得出现控制台报错');
});

test('真浏览器：RENDER.formula 混排 v.tex 渲染块级 .katex-display 且 parts/read 维持强行内约束', { skip: !CHROME }, async (t) => {
  const s = await serve(t);
  const b = await browser(t);

  await b.open(s.base + '/formula-mixed-align/', 1280, 900);
  await b.until('document.querySelectorAll(".v-formula .fm").length >= 2');

  const info = await b.run(`(() => {
    const figs = [...document.querySelectorAll('.v-formula')];
    const [fig1, fig2] = figs;
    const fm1 = fig1.querySelector('.fm');
    const fm2 = fig2.querySelector('.fm');
    return {
      fm1DisplayCount: fm1.querySelectorAll('.katex-display').length,
      fm1KatexCount: fm1.querySelectorAll('.katex').length,
      fm1FallbackCount: fm1.querySelectorAll('.math-fallback').length,
      fm1KatexErrorCount: fm1.querySelectorAll('.katex-error').length,
      partsDtDisplayCount: fig1.querySelectorAll('.fm-parts dt .katex-display').length,
      partsDtFallbackCount: fig1.querySelectorAll('.fm-parts dt .math-fallback').length,
      partsDdDisplayCount: fig1.querySelectorAll('.fm-parts dd .katex-display').length,
      partsDdFallbackCount: fig1.querySelectorAll('.fm-parts dd .math-fallback').length,
      readDisplayCount: fig1.querySelectorAll('.v-bottom .katex-display').length,
      readFallbackCount: fig1.querySelectorAll('.v-bottom .math-fallback').length,
      fm2DisplayCount: fm2.querySelectorAll('.katex-display').length,
      fm2FallbackCount: fm2.querySelectorAll('.math-fallback').length,
      fm2InjectedImgCount: fm2.querySelectorAll('img').length,
      xss: window.__xss ?? null,
      katexErrors: window.__katexErrors || [],
      overflow: document.documentElement.scrollWidth - innerWidth,
    };
  })()`);

  assert.equal(info.fm1DisplayCount, 1, '混排 v.tex 中仅 \\begin{align} 应渲染为 .katex-display，普通行内与 $$...$$ 不误升级');
  assert.ok(info.fm1KatexCount >= 3, '混排 v.tex 中的 align、$x^2 > 0$ 与 $$E = mc^2$$ 均应渲染为 KaTeX');
  assert.equal(info.fm1FallbackCount, 0, '合法混排 align 不得降级为 .math-fallback');
  assert.equal(info.fm1KatexErrorCount, 0, '不得输出 .katex-error');

  assert.equal(info.partsDtDisplayCount, 0, 'parts[].sym 混排仍应受 allowDisplay: false 约束，不得输出 .katex-display');
  assert.ok(info.partsDtFallbackCount >= 1, 'parts[].sym 中的 align 应安全降级为 .math-fallback');
  assert.equal(info.partsDdDisplayCount, 0, 'parts[].means 仍应受 allowDisplay: false 约束，不得输出 .katex-display');
  assert.ok(info.partsDdFallbackCount >= 1, 'parts[].means 中的 align 应安全降级为 .math-fallback');
  assert.equal(info.readDisplayCount, 0, 'read 仍应受 allowDisplay: false 约束，不得输出 .katex-display');
  assert.ok(info.readFallbackCount >= 1, 'read 中的 align 应安全降级为 .math-fallback');

  assert.equal(info.fm2DisplayCount, 1, '含坏公式的混排 v.tex 不应阻断同串合法 \\begin{align} 渲染');
  assert.equal(info.fm2FallbackCount, 1, '含坏公式的混排 v.tex 应安全降级为 .math-fallback');
  assert.equal(info.fm2InjectedImgCount, 0, '混排 v.tex 中的 HTML 特殊字符必须转义');
  assert.equal(info.xss, null, '混排 v.tex 不得执行 XSS 载荷');

  assert.equal(
    info.katexErrors.some((e) => e.context === 'formula.tex' && String(e.tex || '').includes('a &= b + c')),
    false,
    '合法混排 align 不得上报 katex_error 遥测',
  );
  assert.equal(
    info.katexErrors.some((e) => e.context === 'formula.tex' && String(e.tex || '').includes('\\frac{1')),
    true,
    '混排 v.tex 坏公式报错遥测应保留 formula.tex 上下文',
  );
  assert.ok(info.overflow <= 0, `不应横向溢出（overflow=${info.overflow}）`);
  assert.deepEqual(b.consoleErrors, [], '混排公式视图测试不得出现控制台报错');
});
