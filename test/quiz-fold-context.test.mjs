// 回归：真题与多小问 Prompt 规范、fold 折叠块标题公式渲染与 XSS 转义、answerText / qaGist / buildPrompt 多小问上下文保留
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { renderTopic, HERE } from '../render.mjs';
import { validateAnswer } from '../visual-validator.mjs';
import { scanAnswer } from '../answer-repair.mjs';
import { qaAnswerText } from '../serve.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HTML = fs.readFileSync(path.join(REPO, 'template.html'), 'utf8');
const SPEC = fs.readFileSync(path.join(REPO, 'answer-spec.md'), 'utf8');

const CHROME = process.env.CHROME || [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].find((p) => fs.existsSync(p));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function sliceHtml(startMarker, endMarker) {
  const s = HTML.indexOf(startMarker);
  const e = HTML.indexOf(endMarker, s);
  assert.ok(s >= 0 && e > s, `Failed to slice template.html from ${startMarker} to ${endMarker}`);
  return HTML.slice(s, e);
}

function loadContextHelpers(qas = []) {
  const arr = (v) => (Array.isArray(v) ? v : []);
  const str = (v) => typeof v === 'string' && v.trim();
  const KINDS = { draw: '图', steps: '一步步的图', tree: '组成', web: '关系', flow: '流程', compare: '对比', cause: '因果', analogy: '类比', layers: '分层', instance: '实物', timeline: '历史', scale: '尺度', formula: '公式' };
  const answerSrc = sliceHtml('// 回答的字：', 'function anchorOf(t)');
  const gistSrc = sliceHtml('// ---------- 给 Claude 的材料 ----------', '// 一页是怎么一路长出来的');
  const buildPromptSrc = sliceHtml('function buildPrompt(', '// ---------- 问 ----------');

  const TOPIC = { title: '高等数学真题练习', learner: '测试学习者', scope: '导数与积分', brief: '底稿内容', sources: [] };
  const SPEC_PLAIN = SPEC.replace(/\n## 复述\n[\s\S]*?(?=\n## |$)/, '');
  const pageQAs = (t) => qas.filter((q) => (q.thread || '') === (t || ''));
  const isLesson = (q) => !!(q && q.lesson);
  const chainTo = () => [];
  const retellOf = () => null;
  const pathTo = () => [];
  const courseBrief = () => '';
  const retellBrief = () => '';
  const probeBrief = () => '';
  const pageLabel = () => '';
  const leafOf = () => null;
  const LEAVES = () => [];
  const askWithSel = (q) => q;
  const anchorOf = () => null;

  return new Function(
    'arr', 'str', 'KINDS', 'TOPIC', 'SPEC', 'SPEC_PLAIN',
    'pageQAs', 'isLesson', 'chainTo', 'retellOf', 'pathTo',
    'courseBrief', 'retellBrief', 'probeBrief', 'pageLabel',
    'leafOf', 'LEAVES', 'askWithSel', 'anchorOf',
    `${answerSrc}\n${gistSrc}\n${buildPromptSrc}\nreturn { answerText, qaGist, formatGistBody, buildPrompt, GIST_BUDGET_DEFAULT, GIST_BUDGET_LATEST, GIST_BUDGET_OLDER };`,
  )(
    arr, str, KINDS, TOPIC, SPEC, SPEC_PLAIN,
    pageQAs, isLesson, chainTo, retellOf, pathTo,
    courseBrief, retellBrief, probeBrief, pageLabel,
    leafOf, LEAVES, askWithSel, anchorOf,
  );
}

test('answer-spec.md 文档包含真题 fold(kind:quiz) 规范与多小问按序讲解规则且体积符合上限', () => {
  const retell = /\n## 复述\n[\s\S]*?(?=\n## |$)/.exec(SPEC)[0];
  const plainBytes = Buffer.byteLength(SPEC, 'utf8') - Buffer.byteLength(retell, 'utf8');
  assert.ok(plainBytes < 20480, `SPEC_PLAIN must be < 20 KB, got ${plainBytes} bytes`);

  const plain = SPEC.replace(/\n## 复述\n[\s\S]*?(?=\n## |$)/, '');
  assert.ok(plain.includes('## 真题练习与多小问讲解'), 'SPEC_PLAIN should include 真题练习与多小问讲解');
  assert.match(plain, /"t":"fold","kind":"quiz"/);
  assert.match(plain, /从第（1）小问开始/);
  assert.match(plain, /（1）→（2）→（3）/);
  assert.match(plain, /3–7 页/);

  const foldLines = plain.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('{"t":"fold","kind":"quiz"'));
  assert.ok(foldLines.length >= 1, 'Expected at least one JSON fold example in answer-spec.md');
  const parsed = JSON.parse(foldLines[0]);
  assert.equal(parsed.t, 'fold');
  assert.equal(parsed.kind, 'quiz');
  assert.ok(parsed.title && parsed.md);
});

test('visual-validator 与 answer-repair 允许含 fold(kind:quiz) 的真题练习回答通过 requireView:true 门禁', () => {
  const raw = [
    JSON.stringify({
      t: 'text',
      md: '真题练习：已知函数 $f(x) = x^3 - 3x^2 + 2$。\n（1）求 $f(x)$ 的单调区间；\n（2）求 $f(x)$ 在 $[-1, 3]$ 上的最值；\n（3）若 $f(x) = k$ 有三个实根，求 $k$ 的取值范围。',
    }),
    JSON.stringify({
      t: 'view',
      kind: 'draw',
      title: '三次函数极值示意',
      alt: '单调递增到极大值后递减到极小值再递增',
      svg: "<svg viewBox='0 0 720 220'><defs><marker id='a' viewBox='0 0 10 10' refX='8' refY='5' markerWidth='6' markerHeight='6' orient='auto'><path d='M0 1L8 5L0 9z' style='fill:var(--ink-2)'/></marker></defs><line x1='40' y1='170' x2='680' y2='170' stroke-width='2' marker-end='url(#a)' style='stroke:var(--ink-2)'/><path d='M80 155 Q200 35 320 110 T560 45' fill='none' stroke-width='3' style='stroke:var(--accent)'/><circle cx='200' cy='72' r='6' style='fill:var(--marker);stroke:var(--r-causes)'/><text x='200' y='52' text-anchor='middle' font-size='14' style='fill:var(--ink)'>极大值 x=0</text><circle cx='440' cy='142' r='6' style='fill:var(--accent)'/><text x='440' y='162' text-anchor='middle' font-size='14' style='fill:var(--ink)'>极小值 x=2</text></svg>",
    }),
    JSON.stringify({
      t: 'fold',
      kind: 'quiz',
      title: '参考答案与解析（含 $f\'(x) = 3x(x-2)$）',
      md: '（1）增区间 $(-\\infty, 0)$ 与 $(2, +\\infty)$，减区间 $(0, 2)$。\n（2）最大值为 $2$，最小值为 $-2$。\n（3）$-2 < k < 2$。',
    }),
  ].join('\n');

  const vr = validateAnswer(raw, { requireView: true });
  assert.equal(vr.ok, true, `Expected valid quiz answer, got errors: ${vr.errors.join('; ')}`);
  const scanned = scanAnswer(raw);
  assert.equal(scanned.slots.length, 3);
  assert.equal(scanned.slots[2].obj.t, 'fold');
  assert.equal(scanned.slots[2].obj.kind, 'quiz');

  // 串联前端解析与转换链路：validateAnswer -> parseObjects -> toBlocks -> blockHTML / answerText
  const mathJs = fs.readFileSync(path.join(REPO, 'vendor', 'vl-math.js'), 'utf8');
  const parserSrc = sliceHtml('const fixEscapes =', '// ---------- 页：开头那一页');
  const blockHtmlSrc = sliceHtml('function blockHTML(b, key)', '// ---------- 解析 Claude 的输出');
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const arr = (v) => (Array.isArray(v) ? v : []);
  const str = (v) => typeof v === 'string' && v.trim();
  const win = {};
  new Function('window', 'globalThis', mathJs)(win, win);
  const pipeline = new Function(
    'window', 'arr', 'str', 'esc', 'mathText', 'md', 'viewHTML', 'mediaSrc', 'S', 'RENDER', 'blockCache',
    `${parserSrc}\n${blockHtmlSrc}\nreturn { parseObjects, toBlocks, blockHTML };`,
  )(
    win, arr, str, esc, (s) => esc(s), (s) => '<p>' + esc(s) + '</p>',
    () => '<div class="view"></div>', () => '', { open: new Set() }, { draw: () => '' }, { get: () => undefined, set: (k, v) => v },
  );

  const objs = pipeline.parseObjects(raw);
  const blocks = pipeline.toBlocks(objs, '');
  assert.equal(blocks.length, 3, 'toBlocks must preserve all 3 blocks including fold(quiz)');
  assert.equal(blocks[2].t, 'fold');
  assert.equal(blocks[2].kind, 'quiz');
  assert.ok(blocks[2].title.includes('参考答案与解析'));
  assert.ok(blocks[2].md.includes('减区间'));

  const foldHtml = pipeline.blockHTML(blocks[2], 'qa-e2e:2');
  assert.match(foldHtml, /^<details class="fold fold-quiz" data-fold="qa-e2e:2"><summary>.*<\/summary><div class="md">.*<\/div><\/details>$/s);
  assert.ok(!/\bopen\b/.test(foldHtml), 'Rendered fold(quiz) must default to collapsed');

  const helpers = loadContextHelpers([]);
  const txt = helpers.answerText({ blocks });
  assert.ok(txt.includes('参考答案与解析'), 'answerText must preserve fold(quiz) title after toBlocks');
  assert.ok(txt.includes('减区间'), 'answerText must preserve fold(quiz) body after toBlocks');
});

test('serve.mjs 的 qaAnswerText 保留 fold(kind:quiz) 与无 kind 折叠块并过滤 fold(kind:raw)', () => {
  const blocks = [
    { t: 'text', md: '真题题干：求导数。' },
    { t: 'fold', kind: 'quiz', title: '参考答案与解析', md: '（1）一阶导数为 $2x$。' },
    { t: 'fold', title: '补充提示', md: '注意定义域边界。' },
    { t: 'fold', kind: 'raw', title: '老师原话', md: '这段原始字幕不应进入总结。' },
  ];

  const fromBlocks = qaAnswerText({ blocks });
  assert.ok(fromBlocks.includes('真题题干：求导数。'));
  assert.ok(fromBlocks.includes('【参考答案与解析】 （1）一阶导数为 $2x$。'));
  assert.ok(fromBlocks.includes('【补充提示】 注意定义域边界。'));
  assert.ok(!fromBlocks.includes('这段原始字幕不应进入总结'), 'qaAnswerText must exclude fold(kind:raw)');

  const raw = blocks.map((b) => JSON.stringify(b)).join('\n');
  const fromRaw = qaAnswerText({ raw });
  assert.equal(fromRaw, fromBlocks, 'qaAnswerText should produce consistent output for blocks and raw JSONL');
});

test('answerText、qaGist 与 buildPrompt 完整保留 538 字符多小问真题、fold(quiz) 与非 steps 视图摘要，并排除 raw 字幕', () => {
  // 构造 >= 538 字符的多小问真题题干 + fold(quiz) + fold(raw) + 非 steps 视图块
  const stem = [
    '【2024 考研数学真题改编】设可微函数 $f(x)$ 在闭区间 $[0, 4]$ 上连续，在开区间 $(0, 4)$ 内二阶可导，且满足边界与中间点条件 $f(0) = 1$、$f(2) = -1$、$f(4) = 3$。已知曲线 $y = f(x)$ 在点 $(1, f(1))$ 处的切线斜率为 $-2$，且其二阶导数在整个区间内满足 $f\'\'(x) = 6x - 6$。请结合导数的几何意义、驻点与极值判定定理、凹凸性拐点分析以及定积分牛顿-莱布尼茨公式，严格按照先后顺序依次完成以下三个递进小问的详细推导、计算与证明：',
    '（1）根据二阶导数 $f\'\'(x) = 6x - 6$ 与切线斜率条件，求出一阶导数 $f\'(x)$ 及原函数 $f(x)$ 的显式表达式，并逐一验证区间端点函数值是否完全一致；',
    '（2）利用第（1）小问得到的一阶导数，求出 $f(x)$ 在闭区间 $[0, 4]$ 上的所有驻点、单调递增区间、单调递减区间以及对应的极大值与极小值；',
    '（3）计算定积分 $\\int_0^4 |f\'(x)|\\,dx$ 的精确数值，并结合第（2）小问的极值点说明该积分对应的几何总路程含义，最后判断方程 $f(x) = m$ 有三个不同实根时实数 $m$ 的取值范围。',
  ].join('\n');
  assert.ok(stem.length >= 538, `Expected stem >= 538 chars, got ${stem.length}`);

  const quizQA = {
    id: 'qa-quiz-1',
    q: '给我真题我来做做',
    blocks: [
      { t: 'text', md: stem },
      { t: 'view', kind: 'draw', title: '区间单调性示意', alt: '0到2递减、2到4递增的曲线' },
      { t: 'view', kind: 'formula', title: '核心积分公式', alt: '绝对值导数积分等于各段位移绝对值之和', tex: '\\int_a^b |f\'(x)|dx' },
      { t: 'view', kind: 'compare', title: '一阶与二阶导对比', alt: '一阶看增减，二阶看凹凸' },
      { t: 'view', kind: 'instance', title: '边界条件清单', alt: '列出 f(0)、f(2)、f(4) 初始值' },
      { t: 'fold', kind: 'quiz', title: '参考答案与解析（点击核对 $f(x)$）', md: '（1）$f\'(x)=3x^2-6x+1$；（2）驻点分析；（3）分段积分求解。' },
      { t: 'fold', kind: 'raw', title: '老师原话字幕', md: '这是一段不应该进入追问上下文的原始字幕内容' },
    ],
  };

  const helpers = loadContextHelpers([quizQA]);

  const txt = helpers.answerText(quizQA);
  assert.ok(txt.includes('（1）'), 'answerText should preserve subquestion (1)');
  assert.ok(txt.includes('（2）'), 'answerText should preserve subquestion (2)');
  assert.ok(txt.includes('（3）'), 'answerText should preserve subquestion (3)');
  assert.ok(txt.includes('参考答案与解析（点击核对 $f(x)$）'), 'answerText should include fold(quiz) title');
  assert.ok(txt.includes('分段积分求解'), 'answerText should include fold(quiz) body');
  assert.ok(!txt.includes('原始字幕内容'), 'answerText must exclude fold(raw) transcript');
  assert.ok(txt.includes('「区间单调性示意」：0到2递减、2到4递增的曲线'), 'answerText should include draw title+alt');
  assert.ok(txt.includes('「核心积分公式」：绝对值导数积分等于各段位移绝对值之和'), 'answerText should include formula title+alt');
  assert.ok(txt.includes('「一阶与二阶导对比」：一阶看增减，二阶看凹凸'), 'answerText should include compare title+alt');
  assert.ok(txt.includes('「边界条件清单」：列出 f(0)、f(2)、f(4) 初始值'), 'answerText should include instance title+alt');

  const gist = helpers.qaGist(quizQA);
  assert.ok(gist.includes('（1）') && gist.includes('（2）') && gist.includes('（3）'), 'qaGist should preserve all 3 subquestions');
  assert.ok(gist.includes('参考答案与解析（点击核对 $f(x)$）'), 'qaGist should preserve fold(quiz) title');
  assert.ok(!gist.includes('原始字幕内容'), 'qaGist must exclude fold(raw)');

  const prompt = helpers.buildPrompt('告诉我怎么做吧 带着我一起算', '', false, null, false);
  assert.ok(prompt.includes('（1）') && prompt.includes('（2）') && prompt.includes('（3）'), 'buildPrompt must retain all subquestions for follow-up');
  assert.ok(prompt.includes('参考答案与解析（点击核对 $f(x)$）'), 'buildPrompt must retain fold(quiz) block');
  assert.ok(prompt.includes('## 真题练习与多小问讲解'), 'buildPrompt must include the updated answer-spec section');
});

test('qaGist 超出预算时按块结构优雅截断：优先保留题干、小问编号与 fold 标题，且最近 5 条总长受控', () => {
  const makeLongQA = (idx) => ({
    id: `qa-${idx}`,
    q: `第 ${idx} 轮提问`,
    blocks: [
      {
        t: 'text',
        md: [
          `这是第 ${idx} 道综合题的背景描述：` + '已知条件与背景说明。'.repeat(18),
          '（1）求基础表达式；',
          '（2）求极值与单调区间；',
          '（3）求参数范围并证明。',
        ].join('\n'),
      },
      {
        t: 'fold',
        kind: 'quiz',
        title: `第 ${idx} 题参考答案`,
        md: '详细推导过程：' + '这里是很长的标准解答与计算步骤。'.repeat(120),
      },
    ],
  });

  const qas = [1, 2, 3, 4, 5, 6].map(makeLongQA);
  const helpers = loadContextHelpers(qas);

  // 单条严格受预算控制，且保留小问编号与 fold 标题
  const tight = helpers.formatGistBody(qas[5], 500);
  assert.ok(tight.length <= 500, `Expected <= 500 chars, got ${tight.length}`);
  assert.ok(tight.includes('（1）') && tight.includes('（2）') && tight.includes('（3）'), 'Tight budget must still preserve subquestion lines');
  assert.ok(tight.includes('【第 6 题参考答案】'), 'Tight budget must still preserve fold title');

  // 最近一条获得优先配额（3000），早先问答受控（1000）
  const olderBody = helpers.formatGistBody(qas[1], helpers.GIST_BUDGET_OLDER);
  const latestBody = helpers.formatGistBody(qas[5], helpers.GIST_BUDGET_LATEST);
  assert.ok(olderBody.length <= helpers.GIST_BUDGET_OLDER);
  assert.ok(latestBody.length <= helpers.GIST_BUDGET_LATEST);
  assert.ok(latestBody.length > olderBody.length, 'Latest QA should get higher priority quota than older QAs');

  // buildPrompt 只取最近 5 条（排除第 1 条），总长度受控
  const prompt = helpers.buildPrompt('带着我一起算', '', false, null, false);
  const recentSection = prompt.split('【这一页最近的问答】\n')[1].split('\n\n【他现在问】')[0];
  assert.ok(!recentSection.includes('第 1 轮提问'), 'Should only include last 5 QAs');
  assert.ok(recentSection.includes('第 6 轮提问'), 'Should include latest QA');
  assert.ok(recentSection.length < 7800, `Recent 5 QAs context should stay bounded, got ${recentSection.length} chars`);
});

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

test('headless Chrome：fold 折叠块标题渲染 LaTeX 公式、转义 HTML 标签并保持展开状态记忆', { skip: !CHROME }, async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-fold-math-'));
  const topicDir = path.join(tmpRoot, 'fold-math');
  fs.mkdirSync(path.join(topicDir, 'data', 'qa'), { recursive: true });
  fs.writeFileSync(path.join(topicDir, 'topic.json'), JSON.stringify({
    slug: 'fold-math',
    title: '折叠块公式渲染测试',
    scope: '验证 fold summary 公式与安全转义',
    learner: '测试',
    starters: ['测试'],
  }));

  const qas = [
    {
      id: 'qa-fold-1',
      at: '2026-12-25T00:00:00Z',
      q: '给我真题我来做做',
      blocks: [
        {
          t: 'text',
          md: '已知质能方程 $E = mc^2$，请完成以下两小问：\n（1）说明 $m$ 与 $c$ 的物理意义；\n（2）计算 $m = 1\\,\\text{kg}$ 对应的能量。',
        },
        {
          t: 'fold',
          kind: 'quiz',
          title: '参考答案：质能方程 $E = mc^2$ 与 <img src=x onerror=window.__xss=1> 安全测试',
          md: '**解答**：\n- （1）$m$ 为质量，$c \\approx 3 \\times 10^8\\,\\text{m/s}$ 为光速。\n- （2）$E \\approx 9 \\times 10^{16}\\,\\text{J}$。',
        },
      ],
    },
  ];

  const baseHtml = renderTopic(topicDir).replaceAll('"/_vendor/', '"' + pathToFileURL(path.join(HERE, 'vendor')).href + '/');
  const probe = `<script>
try { localStorage.setItem('vl-tour-learn', '1'); localStorage.setItem('vl-tour-home', '1'); } catch {}
window.__VL_DATA = ${JSON.stringify({ qa: qas }).replace(/</g, '\\u003c')};
</script>`;
  const htmlFile = path.join(tmpRoot, 'index.html');
  fs.writeFileSync(htmlFile, baseHtml.replace('<div class="app"', () => probe + '\n<div class="app"'));

  const cdpPort = await getFreePort();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-cdp-fold-'));
  const chromeProc = spawn(CHROME, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${userDataDir}`,
    '--window-size=1280,820',
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });

  let chromeExit = null;
  chromeProc.once('exit', (code, signal) => { chromeExit = { code, signal }; });
  let ws = null;
  try {
    const deadline = Date.now() + 30000;
    let wsUrl = null;
    while (Date.now() < deadline) {
      if (chromeExit) throw new Error(`Chrome exited early: ${JSON.stringify(chromeExit)}`);
      try {
        const res = await fetch(`http://127.0.0.1:${cdpPort}/json`, { signal: AbortSignal.timeout(2000) });
        if (res.ok) {
          const tabs = await res.json();
          const page = Array.isArray(tabs) ? tabs.find((t) => t && t.type === 'page' && t.webSocketDebuggerUrl) : null;
          if (page) { wsUrl = page.webSocketDebuggerUrl; break; }
        }
      } catch { /* retry */ }
      await sleep(150);
    }
    assert.ok(wsUrl, 'Failed to connect to Chrome CDP');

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
    const send = (method, params = {}) => new Promise((r) => {
      const i = ++cid;
      pend.set(i, r);
      ws.send(JSON.stringify({ id: i, method, params }));
    });
    const ev = async (expression) => {
      const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r?.exceptionDetails) throw new Error('Browser error: ' + JSON.stringify(r.exceptionDetails));
      return r?.result?.value;
    };

    await send('Page.enable');
    await send('Page.navigate', { url: pathToFileURL(htmlFile).href });
    const waitStart = Date.now();
    while (Date.now() - waitStart < 15000) {
      const ready = await ev('!!(window.katex && document.querySelector("details.fold-quiz > summary"))');
      if (ready) break;
      await sleep(150);
    }

    const state = await ev(`(() => {
      const det = document.querySelector('details.fold-quiz');
      const sum = det && det.querySelector('summary');
      const body = det && det.querySelector('.md');
      const beforeOpen = det ? det.open : null;
      const dataFold = det ? det.getAttribute('data-fold') : '';
      if (sum) sum.click();
      const afterOpen = det ? det.open : null;
      return {
        hasKatex: !!(sum && sum.querySelector('.katex')),
        summaryText: sum ? sum.textContent : '',
        hasInjectedImg: !!(sum && sum.querySelector('img')),
        xssFlag: !!window.__xss,
        dataFold,
        beforeOpen,
        afterOpen,
        bodyHasBold: !!(body && body.querySelector('strong')),
        bodyHasKatex: !!(body && body.querySelector('.katex')),
      };
    })()`);

    assert.equal(state.hasKatex, true, 'fold <summary> must render KaTeX for $E = mc^2$');
    assert.ok(!state.summaryText.includes('$E = mc^2$'), `fold <summary> must not expose raw LaTeX: ${state.summaryText}`);
    assert.ok(state.summaryText.includes('<img src=x onerror=window.__xss=1>'), 'HTML tag in fold title must be escaped as literal text');
    assert.equal(state.hasInjectedImg, false, 'fold <summary> must not inject raw HTML elements');
    assert.equal(state.xssFlag, false, 'fold <summary> must not execute injected event handlers');
    assert.ok(state.dataFold, 'fold element must keep data-fold attribute');
    assert.equal(state.beforeOpen, false, 'fold should start collapsed');
    assert.equal(state.afterOpen, true, 'clicking summary should expand fold');
    assert.equal(state.bodyHasBold, true, 'expanded fold body should render Markdown bold');
    assert.equal(state.bodyHasKatex, true, 'expanded fold body should render KaTeX formulas');
  } finally {
    try { ws?.close(); } catch { /* ignore */ }
    if (chromeProc.exitCode === null && chromeProc.signalCode === null) {
      chromeProc.kill('SIGKILL');
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 2000);
        chromeProc.once('exit', () => { clearTimeout(timer); resolve(); });
      });
    }
    try { fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 }); } catch { /* ignore */ }
    try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 }); } catch { /* ignore */ }
  }
});
