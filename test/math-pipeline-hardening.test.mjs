// 端到端数学公式管线加固与服务端 KaTeX 校验门禁测试：
// 覆盖 5 类线上/复现故障：共享 fixEscapes、服务端 math_syntax 门禁、定向块级修复、
// 前端单遍词法扫描与 SVG 保护（$a$$b$、\$、$100、\t 缩进、\begin{align}、fold 标题、多符号 formula、$0<p<1$、跨 tspan）、
// DOMPurify 安全边界不降级、以及前端 throwOnError 优雅降级与去重 api/telemetry 上报。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  QUALITY_GATES,
  QUALITY_GATE_HINTS,
  LATEX_BFNRT_COMMANDS,
  fixEscapes,
  texFix,
  scanMath,
  stripMathDelims,
  isMixedOrMultiMath,
  protectSvgMathLt,
  validateAnswer,
  validateBlockMath,
  validateSvgMath,
  summarizeTelemetry,
} from '../visual-validator.mjs';
import { repairAnswer, buildBlockRepairPrompt } from '../answer-repair.mjs';
import { HERE } from '../render.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVE = path.join(REPO, 'serve.mjs');
const CHROME = process.env.CHROME || [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].find((p) => fs.existsSync(p));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const GOOD_SVG =
  "<svg viewBox='0 0 720 220'>" +
  "<rect x='30' y='60' width='220' height='80' rx='10' style='fill:var(--accent-soft);stroke:var(--accent)'/>" +
  "<text x='140' y='106' text-anchor='middle' font-size='16'>概率 $0 &lt; p &lt; 1$</text>" +
  "<line x1='250' y1='100' x2='460' y2='100' style='stroke:var(--accent);stroke-width:2'/>" +
  "<rect x='460' y='60' width='220' height='80' rx='10' style='fill:var(--sheet);stroke:var(--ink-3)'/>" +
  "<text x='570' y='106' text-anchor='middle' font-size='16'>熵 $H(p)$</text>" +
  '</svg>';
const GOOD_VIEW = { t: 'view', kind: 'draw', title: '概率与熵', alt: '概率区间与熵', svg: GOOD_SVG };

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

// ============================================================================
// 1. Shared fixEscapes & texFix (single source of truth, zero drift)
// ============================================================================

test('template.html and visual-validator.mjs share single-source vendor/vl-math.js fixEscapes without drift', () => {
  const tpl = fs.readFileSync(path.join(HERE, 'template.html'), 'utf8');
  const home = fs.readFileSync(path.join(HERE, 'home.html'), 'utf8');
  assert.match(tpl, /src="\/_vendor\/vl-math\.js"/, 'template.html must load /_vendor/vl-math.js');
  assert.match(home, /src="\/_vendor\/vl-math\.js"/, 'home.html must load /_vendor/vl-math.js');
  assert.doesNotMatch(tpl, /const LATEX_BFNRT\s*=/, 'template.html must not duplicate LATEX_BFNRT');
  assert.match(tpl, /window\.VLMath\.fixEscapes/, 'template.html must delegate fixEscapes to window.VLMath');

  // All key b/f/n/r/t commands must be protected from JSON.parse control-char corruption
  const requiredCmds = [
    'notin', 'newline', 'neg', 'nexists', 'begin', 'rightarrow',
    'textbf', 'textit', 'bmod', 'bullet', 'rfloor', 'rceil',
    'flat', 'frown', 'triangle', 'frac', 'beta', 'theta', 'tau',
    'times', 'text', 'tilde', 'to', 'top', 'nu', 'neq', 'ne',
    'nabla', 'not', 'rho', 'right', 'rangle', 'rm', 'forall',
  ];
  for (const cmd of requiredCmds) {
    assert.ok(LATEX_BFNRT_COMMANDS.includes(cmd), `LATEX_BFNRT_COMMANDS should include \\${cmd}`);
    const rawJson = `{"md":"$\\${cmd} x$"}`;
    const parsed = JSON.parse(fixEscapes(rawJson));
    assert.equal(parsed.md, `$\\${cmd} x$`, `fixEscapes must preserve \\${cmd} through JSON.parse`);
  }

  // Non-bfnrt commands like \longrightarrow must also survive JSON.parse
  const longArrow = JSON.parse(fixEscapes('{"md":"$A \\longrightarrow B$"}'));
  assert.equal(longArrow.md, '$A \\longrightarrow B$');

  // Matrix / piecewise \\ boundaries & regular JSON \n preservation
  const matrixValid = JSON.parse(fixEscapes('{"md":"$$\\\\begin{cases} x & x \\\\ge 0 \\\\\\\\ -x & x < 0 \\\\end{cases}$$"}'));
  assert.equal(matrixValid.md, '$$\\begin{cases} x & x \\ge 0 \\\\ -x & x < 0 \\end{cases}$$');

  const matrixLetter = JSON.parse(fixEscapes('{"md":"$$\\\\begin{matrix} a \\\\\\\\x \\\\end{matrix}$$"}'));
  assert.equal(matrixLetter.md, '$$\\begin{matrix} a \\\\x \\end{matrix}$$');

  const matrixFiveBs = JSON.parse(fixEscapes('{"md":"$$\\\\begin{cases} a \\\\\\\\\\notin S \\\\end{cases}$$"}'));
  assert.equal(matrixFiveBs.md, '$$\\begin{cases} a \\\\\\notin S \\end{cases}$$');

  const plainNewline = JSON.parse(fixEscapes('{"md":"第一行\\n第二行\\n- 列表"}'));
  assert.equal(plainNewline.md, '第一行\n第二行\n- 列表');
});

test('换行后面跟着 exists、less、mid、parallel、sim：公式外是换行，公式里才是 LaTeX 命令', () => {
  const md = (raw) => JSON.parse(fixEscapes(`{"md":"${raw}"}`)).md;
  for (const w of ['exists', 'less', 'mid', 'parallel', 'sim']) {
    assert.equal(md(`where\\n${w} (select 1)`), `where\n${w} (select 1)`, `正文里的换行 + ${w}`);
    assert.equal(md('```sql\\nwhere\\n' + w + ' x\\n```'), '```sql\nwhere\n' + w + ' x\n```', `代码块里的换行 + ${w}`);
    assert.equal(md(`其中 $x = 1$。\\n${w} $y$`), `其中 $x = 1$。\n${w} $y$`, `前后都有公式的换行 + ${w}`);
    assert.equal(md(`$5 一份\\n${w} than $10`), `$5 一份\n${w} than $10`, `价格后面的换行 + ${w}`);
    assert.equal(md(`$a \\n${w} b$`), `$a \\n${w} b$`, `公式里的 \\n${w}`);
    assert.equal(md(`$$a \\n${w} b$$`), `$$a \\n${w} b$$`, `独立公式里的 \\n${w}`);
    assert.equal(JSON.parse(fixEscapes(`{"kind":"formula", "tex": "a \\n${w} b"}`)).tex, `a \\n${w} b`, `tex 字段里的 \\n${w}`);
  }
});

test('fixEscapes 对全部 LATEX_BFNRT_COMMANDS 启用数学区域门控：非公式文本与代码中的 \\n/\\t 原样保留', () => {
  const md = (raw) => JSON.parse(fixEscapes(`{"md":"${raw}"}`)).md;

  // 选择题选项 \ne)
  assert.equal(md('a) 选项一\\nb) 选项二\\ne) 选项五'), 'a) 选项一\nb) 选项二\ne) 选项五');
  // 英文缩写 \ne.g.
  assert.equal(md('First line\\ne.g. example'), 'First line\ne.g. example');
  // 变量赋值 \ne = 2.718、\nu = 0
  assert.equal(md('x = 1\\ne = 2.718\\nu = 0'), 'x = 1\ne = 2.718\nu = 0');
  // instance JS 代码块 {\ne.preventDefault();
  assert.equal(
    md('```js\\nbtn.onclick = (e) => {\\ne.preventDefault();\\n};\\n```'),
    '```js\nbtn.onclick = (e) => {\ne.preventDefault();\n};\n```',
  );
  // Tab 缩进代码：\to / \text / \top / \tau / \tiny / \rm
  assert.equal(
    md('```js\\n\\to = 1;\\n\\ttext = 2;\\n\\ttop = 3;\\n\\ttau = 4;\\n\\ttiny = 5;\\n```'),
    '```js\n\to = 1;\n\ttext = 2;\n\ttop = 3;\n\ttau = 4;\n\ttiny = 5;\n```',
  );
  assert.equal(
    md('\\to = 1\\n\\ttext = 2\\n\\ttop = 3\\n\\ttau = 4\\n\\ttiny = 5\\n\\rm = 6'),
    '\to = 1\n\ttext = 2\n\ttop = 3\n\ttau = 4\n\ttiny = 5\n\rm = 6',
  );
  // 含 $HOME / $USER 的 Shell 围栏代码块与行内代码：代码里的 $ 不得误开启数学区域
  assert.equal(
    md('```sh\\necho $HOME\\ne.g. $USER\\n\\top = 1\\n```'),
    '```sh\necho $HOME\ne.g. $USER\n\top = 1\n```',
  );
  assert.equal(
    md('路径 `$HOME` 与 `$USER`\\ne.g. `$PATH`\\to'),
    '路径 `$HOME` 与 `$USER`\ne.g. `$PATH`\to',
  );
  assert.equal(
    md('运行 `echo $HOME && printf \\to $USER`\\ne.g. done'),
    '运行 `echo $HOME && printf \to $USER`\ne.g. done',
  );
  // 行内代码中的 $ 与后续真公式共存：代码内跳过，公式内正常修复
  assert.equal(
    md('变量 `$HOME` 满足 $a \\ne b$ 且\\ne.g. 成立'),
    '变量 `$HOME` 满足 $a \\ne b$ 且\ne.g. 成立',
  );
  // 转义反斜杠 \\\( 与 \\\\( 不是数学定界符，内部 \ne.g. 仍为普通换行
  assert.equal(md('\\\\\\(not math\\ne.g.\\\\\\)'), '\\\\(not math\ne.g.\\\\)');
  assert.equal(md('\\\\\\\\(not math\\ne.g.\\\\\\\\)'), '\\\\(not math\ne.g.\\\\)');
});

test('fixEscapes 识别 $...$、$$...$$、\\(...\\)、\\[...\\]、tex/sym 与裸 display 环境并修复内部命令', () => {
  const md = (raw) => JSON.parse(fixEscapes(`{"md":"${raw}"}`)).md;

  // $...$ 与 $$...$$
  assert.equal(
    md('$a \\ne b, \\nu \\to 0, \\text{总}, \\top, \\tau, \\tiny, \\rm x$'),
    '$a \\ne b, \\nu \\to 0, \\text{总}, \\top, \\tau, \\tiny, \\rm x$',
  );
  assert.equal(
    md('$$a \\ne b \\quad \\frac{1}{2} \\to \\tau$$'),
    '$$a \\ne b \\quad \\frac{1}{2} \\to \\tau$$',
  );

  // \(...\) 单反斜杠与双反斜杠写法
  assert.equal(md('\\(a \\ne b \\to c\\)'), '\\(a \\ne b \\to c\\)');
  assert.equal(md('\\\\(a \\ne b \\to c\\\\)'), '\\(a \\ne b \\to c\\)');

  // \[...\] 单反斜杠与双反斜杠写法
  assert.equal(md('\\[x \\notin A \\implies \\frac{1}{2}\\]'), '\\[x \\notin A \\implies \\frac{1}{2}\\]');
  assert.equal(md('\\\\[x \\notin A \\implies \\frac{1}{2}\\\\]'), '\\[x \\notin A \\implies \\frac{1}{2}\\]');

  // \(...\) / \[...\] 外部的 \ne 仍保持为换行
  assert.equal(md('\\(a \\ne b\\)\\ne.g. \\[c \\to d\\]\\nu = 0'), '\\(a \\ne b\\)\ne.g. \\[c \\to d\\]\nu = 0');

  // tex 与 sym 字段整串放行
  assert.equal(JSON.parse(fixEscapes('{"kind":"formula","tex":"a \\ne b \\to \\frac{1}{2}"}')).tex, 'a \\ne b \\to \\frac{1}{2}');
  assert.equal(JSON.parse(fixEscapes('{"sym":"\\theta \\to \\tau"}')).sym, '\\theta \\to \\tau');

  // 裸 \begin{align}...\end{align}（单反斜杠与双反斜杠）
  assert.equal(
    md('\\begin{align} a &\\ne b \\\\\\\\ c &\\to d \\end{align}'),
    '\\begin{align} a &\\ne b \\\\ c &\\to d \\end{align}',
  );
  assert.equal(
    md('\\\\begin{align*} a &\\ne b \\\\\\\\ c &\\to d \\\\end{align*}'),
    '\\begin{align*} a &\\ne b \\\\ c &\\to d \\end{align*}',
  );
});

test('texFix restores corrupted LaTeX control chars without corrupting tab indentation in multiline align', () => {
  assert.equal(texFix('\frac{1}{2} + \theta + \beta + \rightarrow'), '\\frac{1}{2} + \\theta + \\beta + \\rightarrow');
  const aligned = '\\begin{align}\n\ta &= b \\\\\n\tc &= d\n\\end{align}';
  assert.equal(texFix(aligned), aligned, 'tab indentation before a/c must not be rewritten to \\t');
  assert.equal(texFix('a\r\nb'), 'a\nb', 'CRLF should normalize to LF, not \\r');
});

test('scanMath handles adjacent $a$$b$, escaped \\$, currency $100, shell vars, and code blocks in a single pass', () => {
  const adj = scanMath('$a$$b$');
  const adjMath = adj.filter((t) => t.type === 'math');
  assert.equal(adjMath.length, 2);
  assert.deepEqual(adjMath.map((t) => t.tex), ['a', 'b']);

  const escDollar = scanMath('价格 \\$5，解为 $x = 5$');
  const escMath = escDollar.filter((t) => t.type === 'math');
  assert.equal(escMath.length, 1);
  assert.equal(escMath[0].tex, 'x = 5');

  const currency = scanMath('从 $100 到 $200，其中 $x = 1$');
  const curMath = currency.filter((t) => t.type === 'math');
  assert.equal(curMath.length, 1);
  assert.equal(curMath[0].tex, 'x = 1');

  const shell = scanMath('路径 $PATH:$HOME 与参数 $a,$b，公式 $E=mc^2$');
  const shellMath = shell.filter((t) => t.type === 'math');
  assert.equal(shellMath.length, 1);
  assert.equal(shellMath[0].tex, 'E=mc^2');

  const code = scanMath('代码 `$not_math$` 与 ```\n$\\broken{\n``` 还有 $y = 2$');
  const codeMath = code.filter((t) => t.type === 'math');
  assert.equal(codeMath.length, 1);
  assert.equal(codeMath[0].tex, 'y = 2');

  assert.equal(stripMathDelims('$$E = mc^2$$'), 'E = mc^2');
  assert.equal(stripMathDelims('$x$, $y$'), '$x$, $y$');
  assert.equal(isMixedOrMultiMath('$x$, $y$'), true);
  assert.equal(isMixedOrMultiMath('权重 $w_i$'), true);
  assert.equal(isMixedOrMultiMath('$w_i$'), false);
});

// ============================================================================
// 2. Server-side KaTeX math_syntax quality gate
// ============================================================================

test('Server math_syntax gate rejects broken LaTeX, unescaped %, undefined commands, SVG <, and cross-tspan splits', () => {
  assert.ok(QUALITY_GATES.includes('math_syntax'));
  assert.ok(QUALITY_GATE_HINTS.math_syntax);

  const badCases = [
    [
      'unclosed brace in text.md',
      [JSON.stringify({ t: 'text', md: '公式 $\\frac{1}{2$ 少了一个括号。' }), JSON.stringify(GOOD_VIEW)].join('\n'),
    ],
    [
      'unescaped % in text.md',
      [JSON.stringify({ t: 'text', md: '概率为 $50% + 10%$。' }), JSON.stringify(GOOD_VIEW)].join('\n'),
    ],
    [
      'undefined command in fold.title',
      [
        JSON.stringify({ t: 'text', md: '正常正文 $x = 1$。' }),
        JSON.stringify({ t: 'fold', kind: 'quiz', title: '求 $\\notacommand{x}$ 的值', md: '答案是 $1$。' }),
        JSON.stringify(GOOD_VIEW),
      ].join('\n'),
    ],
    [
      'broken LaTeX in formula.tex',
      [
        JSON.stringify({ t: 'text', md: '见公式。' }),
        JSON.stringify({ t: 'view', kind: 'formula', title: '公式', alt: '公式', tex: '\\frac{a}{b', parts: [{ sym: 'a', means: '分子' }] }),
      ].join('\n'),
    ],
    [
      'broken LaTeX in formula.parts[].sym',
      [
        JSON.stringify({ t: 'text', md: '见公式。' }),
        JSON.stringify({ t: 'view', kind: 'formula', title: '公式', alt: '公式', tex: 'E = mc^2', parts: [{ sym: '\\badcmd{E}', means: '能量' }] }),
      ].join('\n'),
    ],
    [
      'unescaped < in SVG math ($0<p<1$)',
      [
        JSON.stringify({ t: 'text', md: '概率范围。' }),
        JSON.stringify({
          t: 'view',
          kind: 'draw',
          title: '概率区间',
          alt: '区间图',
          svg: GOOD_SVG.replace('$0 &lt; p &lt; 1$', '$0<p<1$'),
        }),
      ].join('\n'),
    ],
    [
      'split math across SVG <tspan> elements',
      [
        JSON.stringify({ t: 'text', md: '拆分的公式。' }),
        JSON.stringify({
          t: 'view',
          kind: 'draw',
          title: '拆分图',
          alt: '拆分图',
          svg: GOOD_SVG.replace('概率 $0 &lt; p &lt; 1$', '<tspan x="140">$a + </tspan><tspan dx="4">b$</tspan>'),
        }),
      ].join('\n'),
    ],
  ];

  for (const [label, answer] of badCases) {
    const r = validateAnswer(answer);
    assert.equal(r.ok, false, `Expected [${label}] to fail validateAnswer`);
    assert.equal(r.gates.math_syntax, false, `Expected [${label}] to flip gates.math_syntax=false`);
  }

  // Valid answer with escaped %, escaped SVG &lt;, CJK in \text{}, multiline align, and code blocks must pass
  const validAnswer = [
    JSON.stringify({
      t: 'text',
      md: '集合关系 $x \\notin A$、$\\neg P$、$\\nexists y$，百分比 $50\\%$，中文 $E_{\\text{总}} = \\frac{1}{2}mv^2$，代码 `$\\broken{$` 不校验。',
    }),
    JSON.stringify({
      t: 'text',
      md: '$$\n\\begin{align}\n\ta &= b \\\\\n\tc &= d\n\\end{align}\n$$',
    }),
    JSON.stringify({
      t: 'fold',
      kind: 'quiz',
      title: '当 $0 < p < 1$ 时 $H(p)$ 最大值是多少？',
      md: '当 $p = \\frac{1}{2}$ 时取最大值 $1$。',
    }),
    JSON.stringify(GOOD_VIEW),
  ].join('\n');

  const t0 = performance.now();
  const okRes = validateAnswer(validAnswer);
  const dt = performance.now() - t0;
  assert.equal(okRes.ok, true, `Expected valid math answer to pass, got: ${okRes.errors.join('; ')}`);
  assert.equal(okRes.gates.math_syntax, true);
  assert.ok(dt < 200, `Cached server KaTeX validation should be fast (got ${dt.toFixed(1)}ms)`);
});

test('protectSvgMathLt encodes math < without weakening DOMPurify security on forbidden tags', () => {
  const safeSvg = '<svg viewBox="0 0 200 100"><text x="10" y="20">$0<p<1$</text></svg>';
  assert.equal(
    protectSvgMathLt(safeSvg),
    '<svg viewBox="0 0 200 100"><text x="10" y="20">$0&lt;p&lt;1$</text></svg>',
  );

  // Forbidden tags inside or outside math MUST NOT be encoded so DOMPurify still strips them
  const attackSvg = '<svg viewBox="0 0 200 100"><text x="10" y="20">$<script>alert(1)</script>$</text></svg>';
  assert.match(protectSvgMathLt(attackSvg), /<script>alert\(1\)<\/script>/);
  const imgAttack = '<svg viewBox="0 0 200 100"><text x="10" y="20">$<img src=x onerror=1>$</text></svg>';
  assert.match(protectSvgMathLt(imgAttack), /<img src=x onerror=1>/);

  // validateSvgMath directly catches unescaped <
  const r = validateSvgMath(safeSvg, { where: '测试图' });
  assert.equal(r.ok, false);
  assert.match(r.errors[0], /&lt;/);
});

// ============================================================================
// 3. Targeted block repair for math_syntax failures (text, fold, view)
// ============================================================================

test('repairAnswer targets and repairs math_syntax errors in text, fold, and view blocks without touching valid blocks', async () => {
  const badText = { t: 'text', md: '出错的公式 $\\frac{1}{2$ 需要修复。' };
  const badFold = { t: 'fold', kind: 'quiz', title: '自测：$\\badcmd{x}$ 等于多少？', md: '等于 $1$。' };
  const badSvgView = {
    t: 'view',
    kind: 'draw',
    title: '概率图',
    alt: '概率图',
    svg: GOOD_SVG.replace('$0 &lt; p &lt; 1$', '$0<p<1$'),
  };

  const fixedText = { t: 'text', md: '修复后的公式 $\\frac{1}{2}$ 正确了。' };
  const fixedFold = { t: 'fold', kind: 'quiz', title: '自测：$x^2$ 等于多少？', md: '等于 $1$。' };

  const input = [JSON.stringify(badText), JSON.stringify(badFold), JSON.stringify(badSvgView)].join('\n');
  const prompts = [];
  const res = await repairAnswer({
    text: input,
    question: '解释概率与熵',
    run: async (prompt, meta) => {
      prompts.push({ prompt, meta });
      if (meta.target === 'block' && meta.ordinal === 1) return { text: JSON.stringify(fixedText) };
      if (meta.target === 'block' && meta.ordinal === 2) return { text: JSON.stringify(fixedFold) };
      return { text: JSON.stringify(GOOD_VIEW) };
    },
  });

  assert.equal(res.repaired, 3, 'all 3 broken blocks should be repaired');
  assert.equal(res.dropped, 0);
  assert.equal(res.validation.ok, true, res.validation.errors.join('; '));
  assert.equal(res.validation.gates.math_syntax, true);

  // Repair prompts include formula rules (&lt;, \%, parts[].sym)
  const samplePrompt = buildBlockRepairPrompt({ blockRaw: JSON.stringify(badText), errors: ['公式错误'], kind: 'block' });
  assert.match(samplePrompt, /&lt;/);
  assert.match(samplePrompt, /parts\[\]\.sym/);
  assert.match(samplePrompt, /\\%/);
});

test('repairAnswer keeps text block as best-effort when math repair exhausts attempts (never drops prose)', async () => {
  const badText = { t: 'text', md: '无法修好的公式 $\\unknownop{x}$。' };
  const input = [JSON.stringify(badText), JSON.stringify(GOOD_VIEW)].join('\n');
  let calls = 0;
  const res = await repairAnswer({
    text: input,
    run: async () => {
      calls++;
      return { text: JSON.stringify(badText) };
    },
  });
  assert.equal(calls, 2, 'bounded at DEFAULT_REPAIR_ATTEMPTS=2');
  assert.equal(res.dropped, 0, 'text block with math error must not be dropped');
  assert.equal(res.bestEffort, 1);
  assert.equal(res.validation.gates.math_syntax, false);
});

// ============================================================================
// 4. Headless Chrome E2E: all 5 classes + fallback + deduplicated telemetry
// ============================================================================

async function waitForServer(baseUrl, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/__vl`, { signal: AbortSignal.timeout(1000) });
      if (res.ok) return;
    } catch { /* retry */ }
    await sleep(100);
  }
  throw new Error('Timed out waiting for serve.mjs');
}

async function withCdpPage(url, { width = 1280, height = 1000 } = {}, fn) {
  const cdpPort = await getFreePort();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-cdp-harden-'));
  const chromeProc = spawn(CHROME, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${userDataDir}`,
    `--window-size=${width},${height}`,
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });

  let chromeStderr = '';
  chromeProc.stderr?.on('data', (chunk) => { chromeStderr = (chromeStderr + chunk.toString('utf8')).slice(-4096); });
  let chromeExit = null;
  chromeProc.once('exit', (code, signal) => { chromeExit = { code, signal }; });

  let ws = null;
  try {
    const deadline = Date.now() + 30000;
    let wsUrl = null;
    while (Date.now() < deadline) {
      if (chromeExit) throw new Error(`Chrome exited early: ${chromeStderr}`);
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
    if (!wsUrl) throw new Error(`Timed out waiting for Chrome CDP\n${chromeStderr}`);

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
    const ev = async (expr) => {
      const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
      if (r?.exceptionDetails) throw new Error('Browser error: ' + JSON.stringify(r.exceptionDetails));
      return r?.result?.value;
    };

    await send('Page.enable');
    await send('Runtime.enable');
    await send('Page.addScriptToEvaluateOnNewDocument', {
      source: "try { localStorage.setItem('vl-tour-learn', '1'); localStorage.setItem('vl-tour-home', '1'); } catch {}",
    });
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await send('Page.navigate', { url });

    for (let i = 0; i < 60; i++) {
      const ready = await ev(`(async () => {
        if (document.readyState !== 'complete') return false;
        if (!document.querySelector('.qa')) return false;
        if (!document.querySelector('.katex')) return false;
        if (document.fonts && document.fonts.ready) await document.fonts.ready;
        return true;
      })()`);
      if (ready) break;
      await sleep(100);
    }
    await sleep(300);

    return await fn({ send, ev });
  } finally {
    try { ws?.close(); } catch {}
    if (!chromeExit) {
      try { chromeProc.kill('SIGKILL'); } catch {}
      await new Promise((r) => {
        const t = setTimeout(r, 1500);
        chromeProc.once('exit', () => { clearTimeout(t); r(); });
      });
    }
    try { fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
  }
}

test('Headless Chrome E2E: renders all hardened math scenarios with zero .katex-error/VLMATHx0x and reports deduplicated katex_error telemetry', { skip: !CHROME }, async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-math-e2e-'));
  const slug = 'math-hardening';
  const topicDir = path.join(tmpHome, slug);
  fs.mkdirSync(path.join(topicDir, 'data', 'qa'), { recursive: true });
  fs.writeFileSync(path.join(topicDir, 'topic.json'), JSON.stringify({
    slug,
    title: '数学公式管线加固验证',
    scope: '验证相邻公式、转义、货币、制表符 align、fold 标题、多符号 formula、SVG 不等式与跨 tspan、以及错误降级遥测',
    learner: '测试学习者',
    starters: ['测试'],
  }));

  const qa = {
    id: 'qa-math-all',
    at: 'Thu 2026-01-01 8:00 AM CST (UTC+08:00)',
    q: '展示各类复杂数学公式与极端容错',
    blocks: [
      {
        t: 'text',
        md: [
          '相邻公式：$a$$b$；转义美元：价格 \\$5 且 $x = 5$；货币：从 $100 到 $200 且 $y = 2$；Shell 变量：$PATH:$HOME 与 $a,$b。',
          '',
          '$$\n\\begin{align}\n\ta &= b + 1 \\\\\n\tc &= d + 2\n\\end{align}\n$$',
          '',
          '故意损坏的公式（触发降级与去重遥测）：$\\badcmd{1}$ 重复一次 $\\badcmd{1}$。',
        ].join('\n'),
      },
      {
        t: 'fold',
        kind: 'quiz',
        title: '自测：若 $x \\notin A$ 且 $\\neg P$，则 $\\nexists y \\in A$？',
        md: '是的，当 $A = \\emptyset$ 时成立。',
      },
      {
        t: 'view',
        kind: 'formula',
        title: '多符号与混排公式卡片',
        alt: '公式卡片',
        tex: 'H(p) = -p \\log_2 p - (1 - p)\\log_2(1 - p)',
        parts: [
          { sym: '$x$, $y$', means: '两个输入变量' },
          { sym: '权重 $w_i$', means: '第 $i$ 项的权重' },
          { sym: '\\broken_sym{z}', means: '触发优雅代码降级' },
        ],
        read: '当 $0 < p < 1$ 时信息熵为正。',
      },
      {
        t: 'view',
        kind: 'draw',
        title: 'SVG 不等式与跨 tspan 公式',
        alt: 'SVG 数学与安全测试',
        svg: `<svg viewBox="0 0 720 220">
          <rect x="20" y="20" width="680" height="180" rx="10" style="fill:var(--sheet);stroke:var(--rule)"/>
          <text class="svg-ineq" x="360" y="75" text-anchor="middle" font-size="16">概率范围 $0<p<1$</text>
          <text class="svg-split" x="360" y="130" text-anchor="middle" font-size="16"><tspan x="360">$a + </tspan><tspan dx="2">b = c$</tspan></text>
          <text class="svg-xss" x="360" y="175" text-anchor="middle" font-size="14">安全检查 $<script>window.__XSS=1</script>$</text>
        </svg>`,
      },
    ],
  };
  fs.writeFileSync(path.join(topicDir, 'data', 'qa', `${qa.id}.json`), JSON.stringify(qa));

  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const serverProc = spawn(process.execPath, [SERVE, 'run'], {
    env: {
      ...process.env,
      VIBE_LEARNING_HOME: tmpHome,
      VIBE_LEARNING_PORT: String(port),
      VIBE_LEARNING_DREAM: 'off',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    await waitForServer(baseUrl);
    await withCdpPage(`${baseUrl}/${slug}/`, {}, async ({ send, ev }) => {
      // Wait briefly for telemetry POST to complete
      await sleep(400);

      const res = await ev(`(() => {
        const bodyText = document.body.textContent || '';
        const katexErrors = document.querySelectorAll('.katex-error').length;
        const redErrors = [...document.querySelectorAll('[style*="#cc0000"], [style*="rgb(204, 0, 0)"]')].length;
        const fallbacks = [...document.querySelectorAll('code.math-fallback')].map((el) => el.textContent);
        const foldSummary = document.querySelector('details.fold > summary');
        const fmParts = [...document.querySelectorAll('.v-formula .fm-parts dt')].map((dt) => ({
          text: dt.textContent || '',
          katex: dt.querySelectorAll('.katex').length,
          fallback: dt.querySelectorAll('code.math-fallback').length,
        }));
        const svg = document.querySelector('.dw > svg');
        const svgFos = [...svg.querySelectorAll('foreignObject.vlm-fo')].map((fo) => ({
          cls: fo.getAttribute('class') || '',
          katex: fo.querySelectorAll('.katex').length,
          text: fo.textContent || '',
        }));
        const scriptsInSvg = svg.querySelectorAll('script').length;
        return {
          hasPlaceholderLeak: /VLMATHx\d+x/.test(bodyText),
          katexErrors,
          redErrors,
          fallbacks,
          xssFlag: Boolean(window.__XSS),
          scriptsInSvg,
          foldKatex: foldSummary ? foldSummary.querySelectorAll('.katex').length : 0,
          foldText: foldSummary ? foldSummary.textContent : '',
          fmParts,
          svgFos,
          hasCurrency: bodyText.includes('$100') && bodyText.includes('$200'),
          hasShellVars: bodyText.includes('$PATH:$HOME') && bodyText.includes('$a,$b'),
          totalKatex: document.querySelectorAll('.katex').length,
        };
      })()`);

      assert.equal(res.hasPlaceholderLeak, false, 'must not leak VLMATHx0x placeholders');
      assert.equal(res.katexErrors, 0, 'DOM must have 0 .katex-error nodes');
      assert.equal(res.redErrors, 0, 'DOM must have 0 #cc0000 red error nodes');
      assert.equal(res.xssFlag, false, 'DOMPurify must block <script> inside SVG math');
      assert.equal(res.scriptsInSvg, 0, 'SVG must contain 0 <script> elements');
      assert.ok(res.fallbacks.length >= 2, `broken formulas must degrade to code.math-fallback (got ${JSON.stringify(res.fallbacks)})`);
      assert.ok(res.foldKatex >= 3, `fold <summary> must render KaTeX formulas (got ${res.foldKatex})`);
      assert.equal(res.fmParts[0].katex, 2, 'multi-symbol "$x$, $y$" renders 2 .katex nodes');
      assert.equal(res.fmParts[1].katex, 1, 'mixed CJK "权重 $w_i$" renders 1 .katex node');
      assert.equal(res.fmParts[2].fallback, 1, 'broken formula.parts[].sym degrades to code.math-fallback');
      assert.ok(res.svgFos.some((fo) => fo.cls.includes('svg-ineq') && fo.katex >= 1 && fo.text.includes('0') && fo.text.includes('p') && fo.text.includes('1')), `SVG $0<p<1$ should render completely: ${JSON.stringify(res.svgFos)}`);
      assert.ok(res.svgFos.some((fo) => fo.cls.includes('svg-split') && fo.katex >= 1 && fo.text.includes('a') && fo.text.includes('b') && fo.text.includes('c')), `SVG cross-tspan formula should merge and render: ${JSON.stringify(res.svgFos)}`);
      assert.equal(res.hasCurrency, true, 'currency $100 / $200 preserved');
      assert.equal(res.hasShellVars, true, 'shell vars $PATH:$HOME / $a,$b preserved');

      if (process.env.VL_SAVE_MATH_SCREENSHOT) {
        const shot = await send('Page.captureScreenshot', { format: 'png' });
        if (shot && shot.data) {
          fs.writeFileSync(process.env.VL_SAVE_MATH_SCREENSHOT, Buffer.from(shot.data, 'base64'));
        }
      }
    });

    // Verify deduplicated katex_error telemetry arrived at POST /api/telemetry and aggregated in GET /api/telemetry
    const telRes = await fetch(`${baseUrl}/${slug}/api/telemetry`);
    assert.equal(telRes.status, 200);
    const tel = await telRes.json();
    assert.ok(tel.mathErrors && tel.mathErrors.total >= 2, `Expected deduplicated katex_error telemetry (got ${JSON.stringify(tel.mathErrors)})`);
    // Duplicate \badcmd{1} in prose should only be reported once, plus \broken_sym{z} in formula.sym -> 2 total (not 3)
    const badCmdReports = tel.mathErrors.recent.filter((r) => r.tex.includes('\\badcmd{1}'));
    assert.equal(badCmdReports.length, 1, 'identical katex_error should be deduplicated on client');

    // summarizeTelemetry directly from disk matches
    const diskTel = summarizeTelemetry(topicDir);
    assert.equal(diskTel.mathErrors.total, tel.mathErrors.total);
    assert.equal(diskTel.total, 0, 'katex_error telemetry must not pollute answer total count');
  } finally {
    try { serverProc.kill('SIGTERM'); } catch {}
    await new Promise((r) => {
      const t = setTimeout(r, 2000);
      serverProc.once('exit', () => { clearTimeout(t); r(); });
    });
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
