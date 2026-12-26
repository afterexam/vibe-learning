import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  EXPECTED_CHECK_VIEWPORTS,
  MEASURE,
  MEASURE_DARK_CONTRAST,
  animStats,
  analyzeVisual,
  getRenderedStats,
  parseCheckResult,
  runCheck,
  score,
  summaryMd,
  checkDryRunGate,
  findChrome,
} from '../eval/visual-eval.mjs';
import { renderTopic, HERE as RENDER_HERE } from '../render.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const VISUAL_EVAL = path.join(REPO, 'eval', 'visual-eval.mjs');
const CHROME = findChrome(process.env);

function makeHealthyResult(overrides = {}) {
  return {
    id: 'sample-q',
    q: '测试问题',
    answered: true,
    seconds: 5,
    status: '',
    views: 2,
    kinds: ['draw', 'steps'],
    format: { errors: [], warnings: [] },
    visual: {
      ok: true,
      failedGates: [],
      errors: [],
      gates: {
        json_format: true,
        view_required: true,
        svg_root_and_viewbox: true,
        svg_size_limit: true,
        svg_balanced_tags: true,
        svg_forbidden_tags: true,
        svg_step_parity: true,
        svg_text_density: true,
      },
    },
    svg: { count: 2, rendered: 2, primitives: 5, invalid: 0, errors: [] },
    layout: {
      overlaps: 0,
      outside: 0,
      tooWide: 0,
      renderedSvgs: 2,
      primitives: 5,
      fallbackHints: 0,
      figs: [
        { i: 0, kind: 'draw', width: 700, tooWide: false, svgs: 1, primitives: 3, fallbackHints: 0, texts: 4, overlaps: 0, outside: 0 },
        { i: 1, kind: 'steps', width: 700, tooWide: false, svgs: 1, primitives: 2, fallbackHints: 0, texts: 5, overlaps: 0, outside: 0 },
      ],
    },
    anim: { stepsViews: 1, dataStep: 2, dataSay: 3, smil: 0, any: true },
    check: { exit: 0, failed: false, error: '', viewports: [...EXPECTED_CHECK_VIEWPORTS], issues: 0, newIssues: [] },
    pageErrors: [],
    screens: [],
    ...overrides,
  };
}

function makeTextWallBlocks() {
  // 构造触发 visual-validator.mjs svg_text_density 门禁的文字墙卡片 SVG
  const longLines = Array.from({ length: 8 }, (_, i) =>
    `<text x="30" y="${45 + i * 28}" font-size="14">这是一段用来测试文字墙卡片密度的超长说明段落第${i + 1}条包含很多文字内容用来触发密度阈值</text>`
  ).join('');
  return [
    { t: 'text', md: '下面是一张堆满文字的卡片图。' },
    {
      t: 'view',
      kind: 'draw',
      title: '文字墙卡片',
      alt: '全是文字的卡片',
      svg: `<svg viewBox="0 0 720 300"><rect x="10" y="10" width="700" height="280" rx="8" style="fill:var(--sheet);stroke:var(--rule)"/>${longLines}</svg>`,
    },
  ];
}

function runVisualEval(args, envExtra = {}) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [VISUAL_EVAL, ...args],
      { env: { ...process.env, ...(CHROME ? { CHROME } : {}), ...envExtra }, timeout: 180000, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout, stderr) => {
        resolve({
          exit: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
        });
      }
    );
  });
}

test('score(): healthy structured diagram scores 100', () => {
  const r = makeHealthyResult();
  assert.equal(score(r), 100);
  assert.deepEqual(checkDryRunGate([r], { failed: false, issues: [] }), []);
});

test('score(): pure text answer gets 0 for layout and SVG and penalizes view_required', () => {
  const blocks = [{ t: 'text', md: '纯文字回答，没有任何可视化图表。' }];
  const visual = analyzeVisual(blocks);
  assert.equal(visual.ok, false);
  assert.ok(visual.failedGates.includes('view_required'));

  const r = makeHealthyResult({
    views: 0,
    kinds: [],
    visual,
    svg: { count: 0, rendered: 0, primitives: 0, invalid: 0, errors: [] },
    layout: { overlaps: 0, outside: 0, tooWide: 0, renderedSvgs: 0, primitives: 0, fallbackHints: 0, figs: [] },
    anim: { stepsViews: 0, dataStep: 0, dataSay: 0, smil: 0, any: false },
  });
  // 格式分因 view_required 扣 20（剩 10），views/svg/layout/anim 全为 0，check 正常 +5 => 15（远低于旧版 60）
  assert.equal(score(r), 15);
});

test('score(): empty SVG or sanitized-to-empty SVG gets 0 for SVG and layout', () => {
  const emptySvg = makeHealthyResult({
    views: 1,
    kinds: ['draw'],
    svg: { count: 1, rendered: 1, primitives: 0, invalid: 0, errors: [] },
    layout: {
      overlaps: 0,
      outside: 0,
      tooWide: 0,
      renderedSvgs: 1,
      primitives: 0,
      fallbackHints: 0,
      figs: [{ i: 0, kind: 'draw', width: 700, tooWide: false, svgs: 1, primitives: 0, fallbackHints: 0, texts: 0, overlaps: 0, outside: 0 }],
    },
    anim: { stepsViews: 0, dataStep: 0, dataSay: 0, smil: 0, any: false },
  });
  // SVG (15) = 0, Layout (25) = 0 => 30 + 15 + 0 + 0 + 0 + 5 = 50（不再是旧版 90）
  assert.equal(score(emptySvg), 50);

  const sanitizedEmpty = makeHealthyResult({
    views: 1,
    kinds: ['draw'],
    svg: { count: 1, rendered: 0, primitives: 0, invalid: 0, errors: [] },
    layout: {
      overlaps: 0,
      outside: 0,
      tooWide: 0,
      renderedSvgs: 0,
      primitives: 0,
      fallbackHints: 1,
      figs: [{ i: 0, kind: 'draw', width: 700, tooWide: false, svgs: 0, primitives: 0, fallbackHints: 1, texts: 0, overlaps: 0, outside: 0 }],
    },
    anim: { stepsViews: 0, dataStep: 0, dataSay: 0, smil: 0, any: false },
  });
  assert.equal(score(sanitizedEmpty), 50);
});

test('score() & summaryMd(): text-wall card SVG fails svg_text_density gate and deducts score', () => {
  const blocks = makeTextWallBlocks();
  const visual = analyzeVisual(blocks);
  assert.equal(visual.ok, false);
  assert.ok(visual.failedGates.includes('svg_text_density'));

  const r = makeHealthyResult({ visual });
  r.score = score(r);
  assert.equal(r.score, 85); // 100 - 15 (svg_text_density)

  const md = summaryMd({
    dryRun: false,
    mode: 'deep',
    model: 'test',
    commit: 'abc1234',
    finishedAt: '2026-01-01T00:00:00Z',
    baseline: { exit: 0, failed: false, issues: [] },
    results: [r],
  });
  assert.match(md, /❌ svg_text_density/);
  assert.match(md, /视觉门禁（svg_text_density）/);
});

test('animStats(), score(), and checkDryRunGate(): ignore dead data-step/data-say on static draw while keeping SMIL draw and steps scoring', () => {
  // 1. 静态 draw 携带死属性 data-step / data-say：animStats.any 为 false，不获 10 分动画加分，且被 dry-run 门禁拦截
  const deadAttrDrawBlocks = [
    { t: 'text', md: '静态图。' },
    {
      t: 'view',
      kind: 'draw',
      title: '伪分步静态图',
      alt: '静态图',
      svg:
        '<svg viewBox="0 0 720 220">' +
        '<rect x="30" y="60" width="200" height="80" rx="10"/>' +
        '<line data-step="2" x1="230" y1="100" x2="460" y2="100"/>' +
        '<g data-say="1"><text x="40" y="180">说明</text></g>' +
        '</svg>',
    },
  ];
  const deadAnim = animStats(deadAttrDrawBlocks);
  assert.deepEqual(deadAnim, { stepsViews: 0, dataStep: 0, dataSay: 0, smil: 0, any: false });

  const drawOnlyBase = {
    views: 1,
    kinds: ['draw'],
    svg: { count: 1, rendered: 1, primitives: 3, invalid: 0, errors: [] },
    layout: {
      overlaps: 0,
      outside: 0,
      tooWide: 0,
      renderedSvgs: 1,
      primitives: 3,
      fallbackHints: 0,
      figs: [
        { i: 0, kind: 'draw', width: 700, tooWide: false, svgs: 1, primitives: 3, fallbackHints: 0, texts: 1, overlaps: 0, outside: 0 },
      ],
    },
  };

  const deadVisual = analyzeVisual(deadAttrDrawBlocks);
  assert.equal(deadVisual.ok, false);
  assert.ok(deadVisual.failedGates.includes('svg_step_parity'));

  // 即使单独测试动画分（假设 visual 为 ok），anim.any=false 也不会获得 +10 动画加分（90 而非 100）且触发缺少一步步/动画
  const rDeadAnimOnly = makeHealthyResult({ ...drawOnlyBase, anim: deadAnim });
  assert.equal(score(rDeadAnimOnly), 90);
  const deadAnimFailures = checkDryRunGate([rDeadAnimOnly], { failed: false, issues: [] });
  assert.equal(deadAnimFailures.length, 1);
  assert.match(deadAnimFailures[0], /缺少一步步\/动画/);

  // 结合真实 analyzeVisual，同时扣门禁分并在 dry-run 门禁中同时报视觉门禁失败与缺少一步步/动画
  const rDeadFull = makeHealthyResult({ ...drawOnlyBase, visual: deadVisual, anim: deadAnim });
  assert.ok(score(rDeadFull) < 90, `Expected dead-attr draw score < 90, got ${score(rDeadFull)}`);
  const deadFullFailures = checkDryRunGate([rDeadFull], { failed: false, issues: [] });
  assert.equal(deadFullFailures.length, 1);
  assert.match(deadFullFailures[0], /视觉门禁失败\(.*svg_step_parity.*\)/);
  assert.match(deadFullFailures[0], /缺少一步步\/动画/);

  // 2. 带合法 SMIL 动效的静态 draw 视图：仍计入 smil 并保持 10 分动画加分与 dry-run 通过
  const smilDrawBlocks = [
    { t: 'text', md: '带 SMIL 动效的静态图。' },
    {
      t: 'view',
      kind: 'draw',
      title: 'SMIL 动效图',
      alt: '流动的线',
      svg:
        '<svg viewBox="0 0 720 220">' +
        '<rect x="30" y="60" width="200" height="80" rx="10"/>' +
        '<line x1="230" y1="100" x2="460" y2="100" stroke-dasharray="8 6">' +
        '<animate attributeName="stroke-dashoffset" from="14" to="0" dur="1s" repeatCount="indefinite"/>' +
        '</line>' +
        '<circle cx="500" cy="100" r="30"/>' +
        '</svg>',
    },
  ];
  const smilAnim = animStats(smilDrawBlocks);
  assert.deepEqual(smilAnim, { stepsViews: 0, dataStep: 0, dataSay: 0, smil: 1, any: true });
  const rSmil = makeHealthyResult({ ...drawOnlyBase, visual: analyzeVisual(smilDrawBlocks), anim: smilAnim });
  assert.equal(score(rSmil), 100);
  assert.deepEqual(checkDryRunGate([rSmil], { failed: false, issues: [] }), []);

  // 3. 分层 kind: "steps" 视图：正常统计 stepsViews / dataStep / dataSay，保留 10 分加分与 dry-run 通过
  const layeredStepsBlocks = [
    { t: 'text', md: '分层翻页图。' },
    {
      t: 'view',
      kind: 'steps',
      title: '两步图',
      alt: '两步翻页',
      steps: [{ say: '第一步' }, { say: '第二步' }],
      svg:
        '<svg viewBox="0 0 720 220">' +
        '<rect x="30" y="60" width="200" height="80" rx="10"/>' +
        '<g data-say="1"><text x="30" y="180">第一步</text></g>' +
        '<line data-step="2" x1="230" y1="100" x2="460" y2="100"/>' +
        '<g data-say="2"><text x="30" y="205">第二步</text></g>' +
        '</svg>',
    },
  ];
  const stepsAnim = animStats(layeredStepsBlocks);
  assert.deepEqual(stepsAnim, { stepsViews: 1, dataStep: 1, dataSay: 2, smil: 0, any: true });
  const rSteps = makeHealthyResult({
    views: 1,
    kinds: ['steps'],
    visual: analyzeVisual(layeredStepsBlocks),
    svg: { count: 1, rendered: 1, primitives: 2, invalid: 0, errors: [] },
    layout: {
      overlaps: 0,
      outside: 0,
      tooWide: 0,
      renderedSvgs: 1,
      primitives: 2,
      fallbackHints: 0,
      figs: [
        { i: 0, kind: 'steps', width: 700, tooWide: false, svgs: 1, primitives: 2, fallbackHints: 0, texts: 2, overlaps: 0, outside: 0 },
      ],
    },
    anim: stepsAnim,
  });
  assert.equal(score(rSteps), 100);
  assert.deepEqual(checkDryRunGate([rSteps], { failed: false, issues: [] }), []);

  // 4. 每步独立 steps[].svg：仍计入 stepsViews（不误扣分），但不统计单步 s.svg 中的无效 data-step / data-say
  const perStepBlocks = [
    {
      t: 'view',
      kind: 'steps',
      title: '独立步骤图',
      alt: '两步',
      steps: [
        { md: '第一步', svg: '<svg viewBox="0 0 400 160"><rect x="10" y="10" width="100" height="50"/></svg>' },
        { md: '第二步', svg: '<svg viewBox="0 0 400 160"><rect data-step="2" x="10" y="10" width="100" height="50"/></svg>' },
      ],
    },
  ];
  assert.deepEqual(animStats(perStepBlocks), { stepsViews: 1, dataStep: 0, dataSay: 0, smil: 0, any: true });
});

test('score() & summaryMd(): check.mjs failure withholds +5 bonus and displays failure instead of 0', () => {
  const r = makeHealthyResult({
    check: {
      exit: 2,
      failed: true,
      error: 'check.mjs 异常退出（exit 2）；找不到 Chrome',
      viewports: [],
      issues: 0,
      newIssues: [],
    },
  });
  r.score = score(r);
  assert.equal(r.score, 95); // 不发放 check.mjs +5 分

  const md = summaryMd({
    dryRun: false,
    mode: 'deep',
    model: 'test',
    commit: 'abc1234',
    finishedAt: '2026-01-01T00:00:00Z',
    baseline: { exit: 2, failed: true, error: '找不到 Chrome', issues: [] },
    results: [r],
  });
  assert.match(md, /❌ 失败（exit 2）/);
  assert.match(md, /基线 check\.mjs 失败/);
  assert.doesNotMatch(md, /\| 0 \| 0 \| 0 \| \*\*95\*\* \|/);
});

test('score() & checkDryRunGate(): pageErrors deducts score and fails dry-run gate', () => {
  const r = makeHealthyResult({
    pageErrors: ['TypeError: Cannot read properties of undefined'],
  });
  assert.equal(score(r), 95);

  const rMany = makeHealthyResult({
    pageErrors: ['e1', 'e2', 'e3', 'e4', 'e5'],
  });
  assert.equal(score(rMany), 80); // 封顶扣 20

  const failures = checkDryRunGate([r], { failed: false, issues: [] });
  assert.equal(failures.length, 1);
  assert.match(failures[0], /页面报错\(1\)/);
});

test('parseCheckResult(): handles healthy exit 0, 6-viewport narrow desktop attribution, CI known mobile baseline exit 1, and exit 2 failures', () => {
  assert.deepEqual(EXPECTED_CHECK_VIEWPORTS, ['宽屏', '中等窗口', '窄桌面 1020', '窄桌面 960', '大屏', '手机']);

  const sixOk = [
    '宽屏（1500×900）：没问题。',
    '中等窗口（1143×1000）：没问题。',
    '窄桌面 1020（1020×900）：没问题。',
    '窄桌面 960（960×900）：没问题。',
    '大屏（2048×1100）：没问题。',
    '手机（390×844）：没问题。',
  ].join('\n');
  const okRes = parseCheckResult({ exit: 0, stdout: sixOk, stderr: '' });
  assert.equal(okRes.failed, false);
  assert.equal(okRes.viewports.length, 6);
  assert.deepEqual(okRes.missingViewports, []);
  assert.equal(okRes.issues.length, 0);

  // CI 手机视口已知基线问题 + 窄桌面问题归因（不应误归到中等窗口，非视口含括号提示也不干扰）
  const ciBaselineOut = [
    '宽屏（1500×900）：没问题。',
    '中等窗口（1143×1000）：没问题。',
    '窄桌面 1020（1020×900）：1 处问题',
    '提示（非视口补充说明）：不应覆盖当前视口',
    '- [学习流] 桌面端 SVG 横向溢出：测试 1020',
    '窄桌面 960（960×900）：1 处问题',
    '- [学习流] 桌面端 SVG 横向溢出：测试 960',
    '大屏（2048×1100）：没问题。',
    '手机（390×844）：2 处问题',
    '- [备注] 已知手机端问题 1',
    '- [备注] 已知手机端问题 2',
  ].join('\n');
  const ciRes = parseCheckResult({
    exit: 1,
    stdout: ciBaselineOut,
    stderr: '提醒：没有 scope\n视觉校验提醒（q1）：仅提示',
  });
  assert.equal(ciRes.failed, false);
  assert.equal(ciRes.viewports.length, 6);
  assert.equal(ciRes.issues.length, 4);
  assert.equal(ciRes.issues[0], '窄桌面 1020 [学习流] 桌面端 SVG 横向溢出：测试 1020');
  assert.equal(ciRes.issues[1], '窄桌面 960 [学习流] 桌面端 SVG 横向溢出：测试 960');
  assert.ok(!ciRes.issues.some((i) => i.startsWith('中等窗口 ')), 'narrow desktop issues must not be attributed to 中等窗口');

  // exit 2 检查器故障 -> fail-closed
  const failExit2 = parseCheckResult({
    exit: 2,
    stdout: '',
    stderr: '格式有问题：\n- 缺 learner',
  });
  assert.equal(failExit2.failed, true);
  assert.match(failExit2.error, /exit 2/);
  assert.match(failExit2.error, /格式有问题/);

  // 即使 exit 0/1，缺少窄桌面视口输出也必须判定为失败并列出 missingViewports
  const missingNarrow = parseCheckResult({
    exit: 0,
    stdout: [
      '宽屏（1500×900）：没问题。',
      '中等窗口（1143×1000）：没问题。',
      '大屏（2048×1100）：没问题。',
      '手机（390×844）：没问题。',
    ].join('\n'),
    stderr: '',
  });
  assert.equal(missingNarrow.failed, true);
  assert.deepEqual(missingNarrow.missingViewports, ['窄桌面 1020', '窄桌面 960']);

  // 即使 exit 1，缺少手机视口输出（例如 Chrome 崩溃或缺失 #vl-check）也必须判定为失败
  const missingViewport = parseCheckResult({
    exit: 1,
    stdout: [
      '宽屏（1500×900）：没问题。',
      '中等窗口（1143×1000）：没问题。',
      '窄桌面 1020（1020×900）：没问题。',
      '窄桌面 960（960×900）：没问题。',
      '大屏（2048×1100）：没问题。',
    ].join('\n'),
    stderr: '手机：没拿到检查结果，页面可能没加载完。',
  });
  assert.equal(missingViewport.failed, true);
  assert.deepEqual(missingViewport.missingViewports, ['手机']);

  // 超时被杀 -> fail-closed
  const killedRes = parseCheckResult({ exit: 1, killed: true, signal: 'SIGTERM', stdout: sixOk, stderr: '' });
  assert.equal(killedRes.failed, true);
});

test('check.mjs integration: checkTopic failure and missing Chrome exit with code 2 and runCheck marks failed=true', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-check-fail-'));
  try {
    // 1. 损坏的 topic.json（触发 checkTopic 报错）
    const badTopic = path.join(tmp, 'bad-topic');
    fs.mkdirSync(badTopic, { recursive: true });
    fs.writeFileSync(path.join(badTopic, 'topic.json'), JSON.stringify({ slug: 'bad-topic' }));

    const resTopic = await runCheck(badTopic);
    assert.equal(resTopic.exit, 2);
    assert.equal(resTopic.failed, true);
    assert.match(resTopic.stderr, /格式有问题/);

    // 2. 合法 topic.json 但 Chrome 不可用
    const okTopic = path.join(tmp, 'ok-topic');
    fs.mkdirSync(path.join(okTopic, 'data', 'qa'), { recursive: true });
    fs.writeFileSync(path.join(okTopic, 'topic.json'), JSON.stringify({
      schema: 2,
      slug: 'ok-topic',
      title: '测试',
      scope: '测试',
      learner: '测试者',
      brief: '测试',
      starters: ['测试'],
      createdAt: '2026-01-01T00:00:00Z',
    }));

    const resNoChrome = await runCheck(okTopic, { chrome: '/nonexistent/chrome-binary-for-test' });
    assert.equal(resNoChrome.exit, 2);
    assert.equal(resNoChrome.failed, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('fallbackHints: template.html separates .view-fallback from log-scale .hint and MEASURE only counts .view-fallback', () => {
  const tpl = fs.readFileSync(path.join(REPO, 'template.html'), 'utf8');
  assert.match(tpl, /<p class="hint view-fallback">这张图没画出来。<\/p>/);
  assert.match(tpl, /<p class="hint">对数刻度：每长一截是十倍。<\/p>/);
  assert.match(MEASURE, /querySelectorAll\('\.view-fallback'\)/);
  assert.doesNotMatch(MEASURE, /querySelectorAll\('\.hint'\)/);

  const rWithFallback = makeHealthyResult({
    layout: {
      overlaps: 0,
      outside: 0,
      tooWide: 0,
      renderedSvgs: 1,
      primitives: 3,
      fallbackHints: 1,
      figs: [
        { i: 0, kind: 'draw', width: 700, tooWide: false, svgs: 1, primitives: 3, fallbackHints: 0, texts: 4, overlaps: 0, outside: 0 },
        { i: 1, kind: 'scale', width: 700, tooWide: false, svgs: 0, primitives: 0, fallbackHints: 1, texts: 0, overlaps: 0, outside: 0 },
      ],
    },
  });
  // 1/2 图块回退：渲染健康分按健康率降为 8（原 15），布局分因 fallbackHints(1)+emptyHtmlFigs(1) 扣 4 => 89
  assert.equal(score(rWithFallback), 89);
  const gateFailures = checkDryRunGate([rWithFallback], { failed: false, issues: [] });
  assert.equal(gateFailures.length, 1);
  assert.match(gateFailures[0], /存在渲染回退提示\(1\)/);
  assert.match(gateFailures[0], /存在空白 HTML 图块\(1\)/);
});

test('score() & checkDryRunGate(): pure HTML flow and compare views score 90 without anim and pass gate', () => {
  const flowBlocks = [
    { t: 'text', md: '下面用流程图说明三次握手。' },
    {
      t: 'view',
      kind: 'flow',
      title: 'TCP 三次握手流程',
      alt: '客户端与服务器的三步交互流程',
      actors: [
        { id: 'c', name: '客户端' },
        { id: 's', name: '服务器' },
      ],
      steps: [
        { from: 'c', to: 's', title: '发送 SYN', body: '请求建立连接' },
        { from: 's', to: 'c', title: '回复 SYN+ACK', body: '确认收到并同步' },
        { from: 'c', to: 's', title: '发送 ACK', body: '双方确认可收可发' },
      ],
    },
  ];
  const flowVisual = analyzeVisual(flowBlocks);
  assert.equal(flowVisual.ok, true);

  const rFlow = makeHealthyResult({
    id: 'pure-flow',
    views: 1,
    kinds: ['flow'],
    visual: flowVisual,
    svg: { count: 0, rendered: 0, primitives: 0, invalid: 0, errors: [] },
    layout: {
      overlaps: 0,
      outside: 0,
      tooWide: 0,
      renderedSvgs: 0,
      primitives: 0,
      fallbackHints: 0,
      figs: [
        { i: 0, kind: 'flow', width: 700, height: 220, tooWide: false, svgs: 0, primitives: 0, fallbackHints: 0, hasDomContent: true, texts: 0, overlaps: 0, outside: 0 },
      ],
    },
    anim: { stepsViews: 0, dataStep: 0, dataSay: 0, smil: 0, any: false },
  });
  assert.equal(score(rFlow), 90);
  assert.deepEqual(checkDryRunGate([rFlow], { failed: false, issues: [] }), []);

  const rCompare = makeHealthyResult({
    id: 'pure-compare',
    views: 1,
    kinds: ['compare'],
    svg: { count: 0, rendered: 0, primitives: 0, invalid: 0, errors: [] },
    layout: {
      overlaps: 0,
      outside: 0,
      tooWide: 0,
      renderedSvgs: 0,
      primitives: 0,
      fallbackHints: 0,
      figs: [
        { i: 0, kind: 'compare', width: 700, height: 260, tooWide: false, svgs: 0, primitives: 0, fallbackHints: 0, hasDomContent: true, texts: 0, overlaps: 0, outside: 0 },
      ],
    },
    anim: { stepsViews: 0, dataStep: 0, dataSay: 0, smil: 0, any: false },
  });
  assert.equal(score(rCompare), 90);
  assert.deepEqual(checkDryRunGate([rCompare], { failed: false, issues: [] }), []);

  // 空 HTML 视图应被识别为 emptyHtmlFigs，失去渲染分和布局分并触发门禁失败
  const rEmptyHtml = makeHealthyResult({
    id: 'empty-flow',
    views: 1,
    kinds: ['flow'],
    svg: { count: 0, rendered: 0, primitives: 0, invalid: 0, errors: [] },
    layout: {
      overlaps: 0,
      outside: 0,
      tooWide: 0,
      renderedSvgs: 0,
      primitives: 0,
      fallbackHints: 0,
      figs: [
        { i: 0, kind: 'flow', width: 700, height: 40, tooWide: false, svgs: 0, primitives: 0, fallbackHints: 0, hasDomContent: false, texts: 0, overlaps: 0, outside: 0 },
      ],
    },
    anim: { stepsViews: 0, dataStep: 0, dataSay: 0, smil: 0, any: false },
  });
  assert.equal(getRenderedStats(rEmptyHtml).emptyHtmlFigs, 1);
  assert.equal(score(rEmptyHtml), 50);
  const emptyFailures = checkDryRunGate([rEmptyHtml], { failed: false, issues: [] });
  assert.equal(emptyFailures.length, 1);
  assert.match(emptyFailures[0], /存在空白 HTML 图块\(1\)/);
});

test('score(), checkDryRunGate() & summaryMd(): multi-figure answer with blank draw SVG is caught per-figure', () => {
  const rMixed = makeHealthyResult({
    id: 'mixed-blank-svg',
    views: 3,
    kinds: ['draw', 'steps'],
    svg: { count: 3, rendered: 2, primitives: 5, invalid: 0, errors: [] },
    layout: {
      overlaps: 0,
      outside: 0,
      tooWide: 0,
      renderedSvgs: 2,
      primitives: 5,
      fallbackHints: 1,
      figs: [
        { i: 0, kind: 'draw', width: 700, height: 240, tooWide: false, svgs: 1, primitives: 3, fallbackHints: 0, hasDomContent: true, texts: 4, overlaps: 0, outside: 0 },
        { i: 1, kind: 'steps', width: 700, height: 280, tooWide: false, svgs: 1, primitives: 2, fallbackHints: 0, hasDomContent: true, texts: 5, overlaps: 0, outside: 0 },
        { i: 2, kind: 'draw', width: 700, height: 70, tooWide: false, svgs: 0, primitives: 0, fallbackHints: 1, hasDomContent: false, texts: 0, overlaps: 0, outside: 0 },
      ],
    },
  });
  const stats = getRenderedStats(rMixed);
  assert.equal(stats.healthyFigs, 2);
  assert.equal(stats.blankSvgFigs, 1);
  assert.equal(stats.fallbackHints, 1);
  rMixed.score = score(rMixed);
  assert.equal(rMixed.score, 91);

  const failures = checkDryRunGate([rMixed], { failed: false, issues: [] });
  assert.equal(failures.length, 1);
  assert.match(failures[0], /存在空白 SVG 图块\(1\)/);
  assert.match(failures[0], /存在渲染回退提示\(1\)/);

  const md = summaryMd({
    dryRun: false,
    mode: 'deep',
    model: 'test',
    commit: 'abc1234',
    finishedAt: '2026-01-01T00:00:00Z',
    baseline: { exit: 0, failed: false, issues: [] },
    results: [rMixed],
  });
  assert.match(md, /2\/3（SVG 2\/3 · 5 图元 · 空SVG 1 · 回退 1）/);
  assert.match(md, /空白 SVG 图块：1 张/);
  assert.match(md, /渲染回退提示：1 处/);
});

test('template.html headless Chrome: non-streaming draw/steps fallback vs streaming silence', { skip: !CHROME }, () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-fallback-chrome-'));
  try {
    const dir = path.join(tmpRoot, 'fallback-topic');
    fs.mkdirSync(path.join(dir, 'data', 'qa'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'topic.json'), JSON.stringify({
      schema: 2,
      slug: 'fallback-topic',
      title: '回退测试',
      scope: '测试非流式回退与流式静默',
      learner: '测试者',
      brief: '测试',
      starters: ['测试'],
      createdAt: '2026-01-01T00:00:00Z',
    }));
    const qas = [{
      id: 'qa-fallback',
      at: '2026-01-01T00:00:00Z',
      q: '测试非法 SVG',
      blocks: [
        { t: 'text', md: '下面测试被 DOMPurify 清空的非法 SVG。' },
        { t: 'view', kind: 'draw', title: '脚本清空', alt: '非法 SVG', svg: '<svg viewBox="0 0 400 160"><script>alert(1)</script></svg>' },
      ],
    }];
    const baseHtml = renderTopic(dir)
      .replaceAll('"/_vendor/', '"' + pathToFileURL(path.join(RENDER_HERE, 'vendor')).href + '/')
      .replace('function viewHTML(v, live) {', 'function viewHTML(v, live) {')
      .replace('const VIEW_FALLBACK_HTML =', 'window.__exposeViewHTML = () => viewHTML; const VIEW_FALLBACK_HTML =');
    const dataJson = JSON.stringify({ qa: qas }).replace(/</g, '\\u003c');
    const probe = `<script>window.__VL_DATA = ${dataJson};</script>`;
    const runner = `<script>
setTimeout(() => {
  const vh = window.__exposeViewHTML();
  const cases = {
    drawEmpty: { t: 'view', kind: 'draw', title: '空串', alt: '空', svg: '' },
    drawNonSvg: { t: 'view', kind: 'draw', title: '非SVG', alt: '非SVG', svg: '<div>not svg</div>' },
    drawSanitized: { t: 'view', kind: 'draw', title: '净化清空', alt: '清空', svg: '<svg viewBox="0 0 200 100">\\u003cscript>alert(1)\\u003c/script></svg>' },
    drawEmptyTag: { t: 'view', kind: 'draw', title: '空标签', alt: '空标签', svg: '<svg viewBox="0 0 200 100"></svg>' },
    stepsLayerEmpty: { t: 'view', kind: 'steps', title: '图层空SVG', alt: '空步骤', steps: [{ say: '第一步' }], svg: '' },
    stepsFrameBad: { t: 'view', kind: 'steps', title: '子帧坏SVG', alt: '坏子帧', steps: [{ md: '第一步', svg: '<svg>\\u003cscript>alert(1)\\u003c/script></svg>' }] },
  };
  const out = { nonLive: {}, live: {} };
  for (const [k, v] of Object.entries(cases)) {
    out.nonLive[k] = vh(v, false);
    out.live[k] = vh(v, true);
  }
  const measured = JSON.parse(${MEASURE});
  out.measured = measured;
  const pre = document.createElement('pre');
  pre.id = 'fallback-result';
  pre.textContent = JSON.stringify(out);
  document.body.appendChild(pre);
}, 800);
</script>`;
    const file = path.join(tmpRoot, 'index.html');
    fs.writeFileSync(file, baseHtml.replace('<div class="app"', probe + '\n<div class="app"').replace(/<\/html>\s*$/, runner + '\n</html>\n'));
    const dom = execFileSync(CHROME, ['--headless=new', '--no-sandbox', '--disable-gpu', '--window-size=1280,900', '--virtual-time-budget=4000', '--dump-dom', pathToFileURL(file).href], {
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const m = dom.match(/<pre id="fallback-result">([\s\S]*?)<\/pre>/);
    assert.ok(m, 'fallback-result should be rendered');
    const res = JSON.parse(m[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&'));

    // 非流式模式下，所有空/非法/净化清空的 draw 与 steps 均输出 .view-fallback
    for (const k of ['drawEmpty', 'drawNonSvg', 'drawSanitized', 'drawEmptyTag', 'stepsLayerEmpty', 'stepsFrameBad']) {
      assert.match(res.nonLive[k], /class="hint view-fallback"/, `non-live ${k} should render .view-fallback`);
    }
    // 流式模式下，所有 draw 返回空串，steps 不输出 .view-fallback
    for (const k of ['drawEmpty', 'drawNonSvg', 'drawSanitized', 'drawEmptyTag']) {
      assert.equal(res.live[k], '', `live ${k} should return empty string`);
    }
    for (const k of ['stepsLayerEmpty', 'stepsFrameBad']) {
      assert.doesNotMatch(res.live[k], /view-fallback/, `live ${k} should not emit .view-fallback`);
    }
    // 页面内被 DOMPurify 清空的非流式 draw 图被 MEASURE 统计为 fallbackHints === 1
    assert.equal(res.measured.figs.length, 1);
    assert.equal(res.measured.figs[0].fallbackHints, 1);
    assert.equal(res.measured.figs[0].svgs, 0);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('MEASURE headless Chrome: counts foreignObject.vlm-fo overlaps and outside while skipping defs and .st-off', { skip: !CHROME }, () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-measure-katex-'));
  try {
    const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  body { margin: 0; padding: 16px; }
  #main { width: 720px; }
  .view-fig { width: 420px; margin: 0; }
  .dw > svg { display: block; width: 400px; height: 200px; overflow: hidden; }
  .vlm { display: inline-block; font-size: 16px; line-height: 20px; white-space: nowrap; }
</style>
</head>
<body>
  <div id="main">
    <figure class="view-fig v-draw">
      <div class="dw">
        <svg viewBox="0 0 400 200" width="400" height="200">
          <defs>
            <foreignObject class="vlm-fo" x="20" y="20" width="120" height="30">
              <div xmlns="http://www.w3.org/1999/xhtml" class="vlm">defs formula</div>
            </foreignObject>
            <text x="20" y="40">defs text</text>
          </defs>
          <rect x="4" y="4" width="392" height="192" fill="none" stroke="#333"/>
          <!-- 两个重叠的 foreignObject.vlm-fo（含 .vlm 容器） -->
          <foreignObject class="vlm-fo" x="20" y="20" width="160" height="40">
            <div xmlns="http://www.w3.org/1999/xhtml" class="vlm" style="width:100px;height:24px;">E = mc^2</div>
          </foreignObject>
          <foreignObject class="vlm-fo" x="30" y="24" width="160" height="40">
            <div xmlns="http://www.w3.org/1999/xhtml" class="vlm" style="width:100px;height:24px;">a^2 + b^2</div>
          </foreignObject>
          <!-- 越界且不含 .vlm 子容器的 foreignObject.vlm-fo（回退读取自身边界框） -->
          <foreignObject class="vlm-fo" x="360" y="120" width="90" height="30">
            <div xmlns="http://www.w3.org/1999/xhtml">overflow</div>
          </foreignObject>
          <!-- 普通可见 text -->
          <text x="20" y="160" font-size="14">正常标签</text>
          <!-- 隐藏的 .st-off 节点，即使坐标与上面重叠且越界也不应计入 -->
          <g class="st-off">
            <foreignObject class="vlm-fo" x="20" y="20" width="500" height="40">
              <div xmlns="http://www.w3.org/1999/xhtml" class="vlm" style="width:480px;height:24px;">hidden step</div>
            </foreignObject>
            <text x="20" y="160" font-size="14">隐藏标签</text>
          </g>
        </svg>
      </div>
    </figure>
  </div>
  <script>
    const pre = document.createElement('pre');
    pre.id = 'measure-result';
    pre.textContent = ${MEASURE};
    document.body.appendChild(pre);
  </script>
</body>
</html>`;
    const file = path.join(tmpRoot, 'index.html');
    fs.writeFileSync(file, html);
    const dom = execFileSync(CHROME, ['--headless=new', '--no-sandbox', '--disable-gpu', '--window-size=1000,800', '--virtual-time-budget=3000', '--dump-dom', pathToFileURL(file).href], {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const m = dom.match(/<pre id="measure-result">([\s\S]*?)<\/pre>/);
    assert.ok(m, 'measure-result should be rendered');
    const measured = JSON.parse(m[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&'));
    assert.equal(measured.figs.length, 1);
    const fig = measured.figs[0];
    assert.equal(fig.svgs, 1);
    // 仅计入 3 个可见 foreignObject.vlm-fo + 1 个可见 text = 4；defs 与 .st-off 中的节点均不计入
    assert.equal(fig.texts, 4);
    assert.equal(fig.overlaps, 1);
    assert.equal(fig.outside, 1);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('E2E dry-run fixtures: pure text, empty SVG, text-wall SVG, and log-scale diagram are scored accurately', { skip: !CHROME }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-eval-e2e-'));
  try {
    // 1. 纯文字回答
    const textFix = path.join(tmp, 'pure-text.txt');
    const textOut = path.join(tmp, 'out-text');
    fs.writeFileSync(textFix, '{"t":"text","md":"三次握手就是客户端和服务器互相确认能收能发。"}\n');
    const textRun = await runVisualEval(['--dry-run', '--limit', '1', '--fixture', textFix, '--out', textOut]);
    assert.equal(textRun.exit, 0, `pure-text run failed: ${textRun.stderr}`);
    const textRes = JSON.parse(fs.readFileSync(path.join(textOut, 'results.json'), 'utf8'));
    const rText = textRes.results[0];
    assert.equal(rText.answered, true);
    assert.equal(rText.views, 0);
    assert.equal(rText.svg.rendered, 0);
    assert.equal(rText.svg.primitives, 0);
    assert.equal(rText.visual.ok, false);
    assert.ok(rText.visual.failedGates.includes('view_required'));
    assert.ok(rText.score <= 15, `pure text score should be <= 15, got ${rText.score}`);

    // 2. 空 SVG 回答
    const emptyFix = path.join(tmp, 'empty-svg.txt');
    const emptyOut = path.join(tmp, 'out-empty');
    fs.writeFileSync(emptyFix, [
      '{"t":"text","md":"看下面的空图。"}',
      '{"t":"view","kind":"draw","title":"空画布","alt":"空图","svg":"<svg viewBox=\\"0 0 720 200\\"></svg>"}',
    ].join('\n') + '\n');
    const emptyRun = await runVisualEval(['--dry-run', '--limit', '1', '--fixture', emptyFix, '--out', emptyOut]);
    assert.equal(emptyRun.exit, 0, `empty-svg run failed: ${emptyRun.stderr}`);
    const emptyRes = JSON.parse(fs.readFileSync(path.join(emptyOut, 'results.json'), 'utf8'));
    const rEmpty = emptyRes.results[0];
    assert.equal(rEmpty.answered, true);
    assert.equal(rEmpty.svg.primitives, 0);
    assert.equal(rEmpty.layout.primitives, 0);
    assert.ok(rEmpty.score <= 50, `empty SVG score should be <= 50 (SVG=0, layout=0), got ${rEmpty.score}`);

    // 3. 文字墙卡片 SVG 回答
    const wallFix = path.join(tmp, 'text-wall.txt');
    const wallOut = path.join(tmp, 'out-wall');
    fs.writeFileSync(wallFix, makeTextWallBlocks().map((b) => JSON.stringify(b)).join('\n') + '\n');
    const wallRun = await runVisualEval(['--dry-run', '--limit', '1', '--fixture', wallFix, '--out', wallOut]);
    assert.equal(wallRun.exit, 0, `text-wall run failed: ${wallRun.stderr}`);
    const wallRes = JSON.parse(fs.readFileSync(path.join(wallOut, 'results.json'), 'utf8'));
    const rWall = wallRes.results[0];
    assert.equal(rWall.answered, true);
    assert.equal(rWall.visual.ok, false);
    assert.ok(rWall.visual.failedGates.includes('svg_text_density'));
    assert.ok(rWall.score < 100, `text-wall SVG score should be < 100, got ${rWall.score}`);
    const wallMd = fs.readFileSync(path.join(wallOut, 'summary.md'), 'utf8');
    assert.match(wallMd, /svg_text_density/);

    // 4. 含对数刻度图（渲染 <p class="hint">对数刻度：每长一截是十倍。</p>）的正常回答不应误扣分或触发 dry-run 失败
    const logFix = path.join(tmp, 'log-scale.txt');
    const logOut = path.join(tmp, 'out-log');
    const sample = fs.readFileSync(path.join(REPO, 'eval', 'fixtures', 'answer-sample.txt'), 'utf8').trim();
    const logScaleBlock = JSON.stringify({
      t: 'view',
      kind: 'scale',
      title: '延迟量级对比',
      alt: '对数刻度柱状对比图',
      log: true,
      unit: 'ms',
      items: [
        { name: '内存读取', value: 0.0001, label: '0.1 μs' },
        { name: '本机回环', value: 0.1, label: '0.1 ms' },
        { name: '跨洋往返', value: 150, label: '150 ms' },
      ],
    });
    fs.writeFileSync(logFix, `${sample}\n${logScaleBlock}\n`);
    const logRun = await runVisualEval(['--dry-run', '--limit', '1', '--fixture', logFix, '--out', logOut]);
    assert.equal(logRun.exit, 0, `log-scale run failed: ${logRun.stderr}`);
    const logRes = JSON.parse(fs.readFileSync(path.join(logOut, 'results.json'), 'utf8'));
    const rLog = logRes.results[0];
    assert.equal(rLog.answered, true);
    assert.ok(rLog.layout.figs.some((f) => f.kind === 'scale'), 'expected a rendered scale figure');
    assert.equal(rLog.layout.fallbackHints, 0, `log-scale .hint should not be counted as fallbackHints`);
    assert.equal(rLog.score, 100, `log-scale diagram should not lose points, got ${rLog.score}`);
    assert.deepEqual(checkDryRunGate([rLog], logRes.baseline), []);

    // 5. 合规纯 HTML flow 视图在零排版问题时拿高分（90/100）且不因无 SVG 触发 dry-run 门禁失败
    const flowFix = path.join(tmp, 'pure-flow.txt');
    const flowOut = path.join(tmp, 'out-flow');
    fs.writeFileSync(flowFix, [
      JSON.stringify({ t: 'text', md: '三次握手分为三步，下面用时序流程图展示双方交互。' }),
      JSON.stringify({
        t: 'view',
        kind: 'flow',
        title: 'TCP 三次握手流程',
        alt: '客户端与服务器之间的三次握手步骤',
        actors: [
          { id: 'c', name: '客户端' },
          { id: 's', name: '服务器' },
        ],
        steps: [
          { from: 'c', to: 's', title: '发送 SYN', body: '客户端发起连接请求' },
          { from: 's', to: 'c', title: '回复 SYN+ACK', body: '服务器确认并同步序号' },
          { from: 'c', to: 's', title: '发送 ACK', body: '客户端确认，连接建立' },
        ],
      }),
    ].join('\n') + '\n');
    const flowRun = await runVisualEval(['--dry-run', '--limit', '1', '--fixture', flowFix, '--out', flowOut]);
    assert.equal(flowRun.exit, 0, `pure-flow run failed: ${flowRun.stderr}`);
    const flowRes = JSON.parse(fs.readFileSync(path.join(flowOut, 'results.json'), 'utf8'));
    const rFlow = flowRes.results[0];
    assert.equal(rFlow.answered, true);
    assert.equal(rFlow.views, 1);
    assert.equal(rFlow.layout.figs.length, 1);
    assert.equal(rFlow.layout.figs[0].kind, 'flow');
    assert.equal(rFlow.layout.figs[0].hasDomContent, true);
    assert.ok(rFlow.layout.figs[0].height > 0, `expected positive height for flow figure, got ${rFlow.layout.figs[0].height}`);
    assert.equal(rFlow.layout.emptyHtmlFigs, 0);
    assert.equal(rFlow.layout.fallbackHints, 0);
    assert.equal(rFlow.score, 90, `pure HTML flow view should score 90/100, got ${rFlow.score}`);
    assert.deepEqual(checkDryRunGate([rFlow], flowRes.baseline), []);

    // 6. 正常多图样例 + 末尾空白 draw 视图：第 3 张图被识别为空白图且渲染 .view-fallback，扣分并触发门禁失败
    const mixedFix = path.join(tmp, 'mixed-blank-draw.txt');
    const mixedOut = path.join(tmp, 'out-mixed');
    const blankDrawBlock = JSON.stringify({
      t: 'view',
      kind: 'draw',
      title: '空白尾图',
      alt: '空白的画布',
      svg: '<svg viewBox="0 0 720 200"></svg>',
    });
    fs.writeFileSync(mixedFix, `${sample}\n${blankDrawBlock}\n`);
    const mixedRun = await runVisualEval(['--dry-run', '--limit', '1', '--fixture', mixedFix, '--out', mixedOut]);
    assert.equal(mixedRun.exit, 0, `mixed-blank-draw run failed: ${mixedRun.stderr}`);
    const mixedRes = JSON.parse(fs.readFileSync(path.join(mixedOut, 'results.json'), 'utf8'));
    const rMixed = mixedRes.results[0];
    assert.equal(rMixed.answered, true);
    assert.equal(rMixed.views, 3);
    assert.equal(rMixed.layout.figs.length, 3);
    assert.equal(rMixed.layout.figs[2].kind, 'draw');
    assert.equal(rMixed.layout.figs[2].primitives, 0);
    assert.equal(rMixed.layout.figs[2].fallbackHints, 1);
    assert.equal(rMixed.layout.blankSvgFigs, 1);
    assert.ok(rMixed.score < 95, `multi-figure answer with trailing blank draw should score well below 100, got ${rMixed.score}`);
    const mixedFailures = checkDryRunGate([rMixed], mixedRes.baseline);
    assert.equal(mixedFailures.length, 1);
    assert.match(mixedFailures[0], /存在空白 SVG 图块\(1\)/);
    assert.match(mixedFailures[0], /存在渲染回退提示\(1\)/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('score(), checkDryRunGate() & summaryMd(): mathFallbacks, katexErrors, leakedMathTokens, and darkContrastViolations deduct score and block gate', () => {
  // 1. 公式图块降级（.math-fallback，且 hasDomContent=false）
  const rMathFig = makeHealthyResult({
    id: 'math-fallback-fig',
    views: 2,
    kinds: ['draw', 'formula'],
    svg: { count: 1, rendered: 1, primitives: 3, invalid: 0, errors: [] },
    layout: {
      overlaps: 0,
      outside: 0,
      tooWide: 0,
      renderedSvgs: 1,
      primitives: 3,
      fallbackHints: 0,
      mathFallbacks: 1,
      katexErrors: 0,
      leakedMathTokens: 0,
      darkContrastViolations: 0,
      figs: [
        { i: 0, kind: 'draw', width: 700, height: 220, tooWide: false, svgs: 1, primitives: 3, fallbackHints: 0, mathFallbacks: 0, katexErrors: 0, leakedMathTokens: 0, hasDomContent: true, texts: 4, overlaps: 0, outside: 0 },
        { i: 1, kind: 'formula', width: 700, height: 80, tooWide: false, svgs: 0, primitives: 0, fallbackHints: 0, mathFallbacks: 1, katexErrors: 0, leakedMathTokens: 0, hasDomContent: false, texts: 0, overlaps: 0, outside: 0 },
      ],
    },
  });
  const statsMathFig = getRenderedStats(rMathFig);
  assert.equal(statsMathFig.mathFallbacks, 1);
  assert.equal(statsMathFig.emptyHtmlFigs, 1);
  assert.equal(statsMathFig.healthyFigs, 1);
  rMathFig.score = score(rMathFig);
  assert.ok(rMathFig.score < 90, `Expected math-fallback figure score < 90, got ${rMathFig.score}`);
  const failMathFig = checkDryRunGate([rMathFig], { failed: false, issues: [] });
  assert.equal(failMathFig.length, 1);
  assert.match(failMathFig[0], /存在 KaTeX 降级\(1\)/);

  // 2. 正文中的 .katex-error 与 VLMATHx0x 残留占位符
  const rProseMath = makeHealthyResult({
    id: 'prose-math-leak',
    layout: {
      ...makeHealthyResult().layout,
      mathFallbacks: 0,
      katexErrors: 1,
      leakedMathTokens: 1,
    },
  });
  rProseMath.score = score(rProseMath);
  assert.equal(rProseMath.score, 82); // 100 - 8 (katexErrors) - 10 (leakedMathTokens)
  const failProse = checkDryRunGate([rProseMath], { failed: false, issues: [] });
  assert.equal(failProse.length, 1);
  assert.match(failProse[0], /存在 KaTeX 错误\(1\)/);
  assert.match(failProse[0], /存在未替换公式占位符\(1\)/);

  // 3. 暗色模式对比度违例
  const rDarkBad = makeHealthyResult({
    id: 'dark-low-contrast',
    dark: {
      checked: 8,
      contrastViolations: 2,
      issues: [
        { kind: 'svg-text', text: '暗灰标签', fg: 'rgb(51,51,51)', bg: 'rgb(22,28,36)', ratio: 1.32, required: 4.5 },
        { kind: 'svg-katex', text: 'E=mc^2', fg: 'rgb(60,60,60)', bg: 'rgb(22,28,36)', ratio: 1.54, required: 4.5 },
      ],
      failed: false,
      error: '',
    },
  });
  rDarkBad.score = score(rDarkBad);
  assert.equal(rDarkBad.score, 90); // 100 - 2 * 5
  const failDark = checkDryRunGate([rDarkBad], { failed: false, issues: [] });
  assert.equal(failDark.length, 1);
  assert.match(failDark[0], /暗色对比度不足\(2\)/);

  // 4. summaryMd 应呈现公式降级、KaTeX 错、占位符与暗色对比度明细
  const md = summaryMd({
    dryRun: false,
    mode: 'deep',
    model: 'test',
    commit: 'abc1234',
    finishedAt: '2026-01-01T00:00:00Z',
    baseline: { exit: 0, failed: false, issues: [] },
    results: [rMathFig, rProseMath, rDarkBad],
  });
  assert.match(md, /公式降级 1/);
  assert.match(md, /KaTeX错 1/);
  assert.match(md, /占位符 1/);
  assert.match(md, /暗色对比度 2/);
  assert.match(md, /暗色对比度（svg-katex）：「E=mc\^2」/);
});

test('MEASURE headless Chrome: excludes .math-fallback from hasDomContent, detects .katex-error and VLMATHx0x, and skips hidden nodes', { skip: !CHROME }, () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-measure-math-'));
  try {
    const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  body { margin: 0; padding: 16px; }
  #main { width: 720px; }
  .view-fig { width: 420px; margin: 0 0 12px 0; }
  .st-off { display: none; }
</style>
</head>
<body>
  <div id="main">
    <p>正文泄漏占位符 VLMATHx0x 和一个可见报错 <span class="katex-error">\\bad</span>。</p>
    <p style="display:none"><code class="math-fallback">hidden fallback</code> VLMATHx99x</p>
    <figure class="view-fig v-formula">
      <div class="fm"><code class="math-fallback">\\unknownmacro{x}</code></div>
      <figcaption>公式降级测试</figcaption>
    </figure>
    <figure class="view-fig v-draw">
      <div class="dw">
        <svg viewBox="0 0 300 120" width="300" height="120">
          <defs>
            <text x="10" y="20">VLMATHx88x</text>
          </defs>
          <rect x="10" y="10" width="280" height="100" fill="#222a4d"/>
          <text x="20" y="60" fill="#e3e8ee">可见占位符 VLMATHx1x</text>
          <g class="st-off">
            <text x="20" y="90" fill="#e3e8ee">隐藏步骤 VLMATHx77x</text>
          </g>
        </svg>
      </div>
    </figure>
  </div>
  <script>
    const pre = document.createElement('pre');
    pre.id = 'measure-result';
    pre.textContent = ${MEASURE};
    document.body.appendChild(pre);
  </script>
</body>
</html>`;
    const file = path.join(tmpRoot, 'index.html');
    fs.writeFileSync(file, html);
    const dom = execFileSync(CHROME, ['--headless=new', '--no-sandbox', '--disable-gpu', '--window-size=1000,800', '--virtual-time-budget=3000', '--dump-dom', pathToFileURL(file).href], {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const m = dom.match(/<pre id="measure-result">([\s\S]*?)<\/pre>/);
    assert.ok(m, 'measure-result should be rendered');
    const measured = JSON.parse(m[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&'));
    assert.equal(measured.figs.length, 2);
    // formula 图块仅含 <code class="math-fallback">：hasDomContent 必须为 false，mathFallbacks 为 1
    assert.equal(measured.figs[0].kind, 'formula');
    assert.equal(measured.figs[0].hasDomContent, false);
    assert.equal(measured.figs[0].mathFallbacks, 1);
    // draw 图块含 1 个可见 VLMATHx1x（跳过 defs 和 .st-off 中的占位符）
    assert.equal(measured.figs[1].leakedMathTokens, 1);
    // #main 汇总：1 个可见 .math-fallback，1 个可见 .katex-error，2 个可见 VLMATHx*x（正文 1 + SVG 1）
    assert.equal(measured.mathFallbacks, 1);
    assert.equal(measured.katexErrors, 1);
    assert.equal(measured.leakedMathTokens, 2);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('MEASURE_DARK_CONTRAST headless Chrome CDP: catches low-contrast dark SVG text & KaTeX while passing compliant/transparent/gradient/hidden nodes', { skip: !CHROME }, async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-dark-contrast-'));
  const profDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-dark-prof-'));
  const port = await new Promise((res, rej) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const { port: p } = s.address(); s.close(() => res(p)); });
    s.on('error', rej);
  });
  const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  :root { --paper: #F2F4F7; --sheet: #FFFFFF; --ink: #16202B; }
  @media (prefers-color-scheme: dark) {
    :root { --paper: #0F141A; --sheet: #161C24; --ink: #E3E8EE; }
  }
  body { margin: 0; background: var(--paper); color: var(--ink); }
  #main { width: 720px; background: var(--sheet); padding: 16px; }
  .st-off { display: none; }
</style>
</head>
<body>
  <div id="main">
    <svg viewBox="0 0 600 320" width="600" height="320">
      <defs>
        <linearGradient id="darkGrad" x1="0" y1="0" x2="1" y2="0">
          <stop offset="0%" stop-color="#141a24"/>
          <stop offset="100%" stop-color="#1e2736"/>
        </linearGradient>
        <text x="20" y="20" fill="#161c24">defs 低对比度应跳过</text>
      </defs>
      <!-- 合规：透明填充下回退到 --sheet (#161C24)，浅色字 #E3E8EE 对比度 > 12:1 -->
      <rect x="10" y="10" width="260" height="50" fill="transparent" stroke="#334"/>
      <text x="24" y="42" font-size="15" fill="#E3E8EE">透明底合规文字</text>
      <!-- 合规：暗色渐变底上的浅色文字 -->
      <rect x="290" y="10" width="290" height="50" fill="url(#darkGrad)"/>
      <text x="304" y="42" font-size="15" fill="#E3E8EE">渐变底合规文字</text>
      <!-- 合规：大号字 24px 对比度 ~3.5:1 (>= 3.0:1 满足大号文本 WCAG AA) -->
      <rect x="10" y="75" width="260" height="50" fill="#161C24"/>
      <text x="24" y="108" font-size="24" fill="#6b7785">大号合规标题</text>
      <!-- 违例 1：常规字 14px 暗灰文字在暗色 --sheet 上 -->
      <rect x="10" y="140" width="260" height="50" fill="#161C24"/>
      <text x="24" y="172" font-size="14" fill="#303844">低对比度文字</text>
      <!-- 违例 2：暗色模式下 foreignObject.vlm-fo 内的低对比度 KaTeX -->
      <rect x="290" y="140" width="290" height="50" fill="#161C24"/>
      <foreignObject class="vlm-fo" x="300" y="150" width="200" height="32">
        <div xmlns="http://www.w3.org/1999/xhtml" class="vlm-box" style="color:#2b3440;font-size:15px;">
          <span class="vlm"><span class="katex">E = mc^2</span></span>
        </div>
      </foreignObject>
      <!-- 隐藏节点：.st-off 与 opacity:0 均应跳过 -->
      <g class="st-off">
        <text x="24" y="240" font-size="14" fill="#161C24">隐藏步骤低对比度</text>
      </g>
      <text x="24" y="270" font-size="14" fill="#161C24" opacity="0">全透明低对比度</text>
    </svg>
  </div>
</body>
</html>`;
  const file = path.join(tmpRoot, 'dark.html');
  fs.writeFileSync(file, html);

  const chrome = spawn(CHROME, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profDir}`,
    '--window-size=1280,820',
    'about:blank',
  ], { stdio: 'ignore' });
  let ws = null;
  t.after(async () => {
    try { ws?.close(); } catch { /* ignore */ }
    if (chrome.exitCode === null && chrome.signalCode === null) {
      try { chrome.kill('SIGTERM'); } catch { /* ignore */ }
      await new Promise((r) => { const tm = setTimeout(() => { try { chrome.kill('SIGKILL'); } catch { /* ignore */ } r(); }, 2000); chrome.once('exit', () => { clearTimeout(tm); r(); }); });
    }
    try { fs.rmSync(profDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }); } catch { /* ignore */ }
    try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }); } catch { /* ignore */ }
  });

  const httpBase = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(`${httpBase}/json/version`)).ok) break; } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  const target = await (await fetch(`${httpBase}/json/new?about:blank`, { method: 'PUT' })).json();
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.addEventListener('open', r, { once: true }); ws.addEventListener('error', j, { once: true }); });
  let seq = 0;
  const pend = new Map();
  ws.addEventListener('message', (ev) => {
    const o = JSON.parse(ev.data);
    if (o.id && pend.has(o.id)) { pend.get(o.id)(o.result); pend.delete(o.id); }
  });
  const send = (method, params = {}) => new Promise((r) => { const id = ++seq; pend.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
  const evalJs = async (expression) => (await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }))?.result?.value;

  await send('Page.enable');
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
  await send('Page.navigate', { url: pathToFileURL(file).href });
  for (let i = 0; i < 40; i++) {
    if (await evalJs(`Boolean(document.querySelector('#main svg'))`)) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  await new Promise((r) => setTimeout(r, 150));

  const res = JSON.parse(await evalJs(MEASURE_DARK_CONTRAST));
  assert.equal(res.isDark, true);
  assert.equal(res.checked, 5); // 3 合规 + 2 违例（跳过 defs、.st-off、opacity:0）
  assert.equal(res.violations, 2);
  assert.ok(res.issues.some((x) => x.kind === 'svg-text' && x.text.includes('低对比度文字')));
  assert.ok(res.issues.some((x) => x.kind === 'svg-katex' && x.text.includes('E = mc^2')));
});

test('check.mjs integration: detects runtime .math-fallback and dark-mode low-contrast SVG text', { skip: !CHROME }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-check-katex-dark-'));
  try {
    const topicDir = path.join(tmp, 'bad-katex-dark');
    fs.mkdirSync(path.join(topicDir, 'data', 'qa'), { recursive: true });
    fs.writeFileSync(path.join(topicDir, 'topic.json'), JSON.stringify({
      schema: 2,
      slug: 'bad-katex-dark',
      title: '回归测试',
      scope: '测试公式降级与暗色对比度',
      learner: '测试者',
      brief: '测试',
      starters: ['测试'],
      createdAt: '2026-01-01T00:00:00Z',
    }));
    fs.writeFileSync(path.join(topicDir, 'data', 'qa', 'q1.json'), JSON.stringify({
      id: 'q1',
      at: '2026-01-01T00:00:01Z',
      q: '坏公式与暗色低对比度图',
      blocks: [
        { t: 'text', md: '坏公式 $\\definitelyUndefinedCommand{x}$ 与泄漏占位符 VLMATHx9x。' },
        {
          t: 'view',
          kind: 'draw',
          title: '暗色低对比度图',
          alt: '文字太透明，页面兜底也救不回来',
          svg: '<svg viewBox="0 0 400 120"><rect x="10" y="10" width="380" height="100" fill="none" stroke="var(--rule)"/><text x="200" y="66" text-anchor="middle" font-size="15" opacity="0.25" style="fill:var(--ink)">暗色不可读标签</text></svg>',
        },
      ],
    }));

    const res = await runCheck(topicDir);
    assert.equal(res.failed, false, `check.mjs should not crash: ${res.error}`);
    assert.equal(res.exit, 1, 'check.mjs must exit 1 on KaTeX fallback and dark contrast violations');
    assert.ok(res.issues.some((i) => i.includes('KaTeX 公式降级')), `expected KaTeX fallback issue, got: ${res.issues.join('\n')}`);
    assert.ok(res.issues.some((i) => i.includes('公式占位符残留') && i.includes('VLMATHx9x')), `expected leaked VLMATH token issue, got: ${res.issues.join('\n')}`);
    assert.ok(res.issues.some((i) => i.includes('暗色宽屏 [暗色对比度]') && i.includes('暗色不可读标签')), `expected dark contrast issue, got: ${res.issues.join('\n')}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('template.html headless Chrome: runtime .math-fallback is detected by MEASURE, excluded from hasDomContent, and rejected by score()/checkDryRunGate()', { skip: !CHROME }, () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-katex-fallback-chrome-'));
  try {
    const dir = path.join(tmpRoot, 'katex-fallback-topic');
    fs.mkdirSync(path.join(dir, 'data', 'qa'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'topic.json'), JSON.stringify({
      schema: 2,
      slug: 'katex-fallback-topic',
      title: 'KaTeX 降级回归',
      scope: '测试公式降级不可绕过评测',
      learner: '测试者',
      brief: '测试',
      starters: ['测试'],
      createdAt: '2026-01-01T00:00:00Z',
    }));
    const qas = [{
      id: 'qa-math-fallback',
      at: '2026-01-01T00:00:00Z',
      q: '测试公式降级',
      blocks: [
        { t: 'text', md: '下面包含一个运行时降级的公式图块。' },
        { t: 'view', kind: 'formula', title: '损坏的公式', alt: '非法 KaTeX 宏', tex: '\\noSuchKatexMacro{x}' },
      ],
    }];
    const baseHtml = renderTopic(dir)
      .replaceAll('"/_vendor/', '"' + pathToFileURL(path.join(RENDER_HERE, 'vendor')).href + '/');
    const dataJson = JSON.stringify({ qa: qas }).replace(/</g, '\\u003c');
    const probe = `<script>window.__VL_DATA = ${dataJson};</script>`;
    const runner = `<script>
setTimeout(() => {
  const pre = document.createElement('pre');
  pre.id = 'math-fallback-result';
  pre.textContent = ${MEASURE};
  document.body.appendChild(pre);
}, 800);
</script>`;
    const file = path.join(tmpRoot, 'index.html');
    fs.writeFileSync(file, baseHtml.replace('<div class="app"', probe + '\n<div class="app"').replace(/<\/html>\s*$/, runner + '\n</html>\n'));
    const dom = execFileSync(CHROME, ['--headless=new', '--no-sandbox', '--disable-gpu', '--window-size=1280,900', '--virtual-time-budget=4000', '--dump-dom', pathToFileURL(file).href], {
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const m = dom.match(/<pre id="math-fallback-result">([\s\S]*?)<\/pre>/);
    assert.ok(m, 'math-fallback-result should be rendered');
    const measured = JSON.parse(m[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&'));
    assert.equal(measured.figs.length, 1);
    assert.equal(measured.figs[0].kind, 'formula');
    assert.equal(measured.figs[0].mathFallbacks, 1);
    assert.equal(measured.figs[0].hasDomContent, false);
    assert.equal(measured.mathFallbacks, 1);

    const r = makeHealthyResult({
      id: 'runtime-math-fallback',
      views: 1,
      kinds: ['formula'],
      svg: { count: 0, rendered: 0, primitives: 0, invalid: 0, errors: [] },
      layout: {
        overlaps: 0,
        outside: 0,
        tooWide: 0,
        renderedSvgs: 0,
        primitives: 0,
        fallbackHints: 0,
        mathFallbacks: measured.mathFallbacks,
        katexErrors: measured.katexErrors,
        leakedMathTokens: measured.leakedMathTokens,
        darkContrastViolations: 0,
        figs: measured.figs,
      },
      anim: { stepsViews: 0, dataStep: 0, dataSay: 0, smil: 0, any: false },
    });
    assert.ok(score(r) < 100, `expected score < 100 for .math-fallback sample, got ${score(r)}`);
    const failures = checkDryRunGate([r], { failed: false, issues: [] });
    assert.equal(failures.length, 1);
    assert.match(failures[0], /存在 KaTeX 降级\(1\)/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('MEASURE_DARK_CONTRAST headless Chrome CDP: catches dark-mode white SVG root background and large white canvas rect', { skip: !CHROME }, async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-dark-canvas-'));
  const profDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-dark-canvas-prof-'));
  const port = await new Promise((res, rej) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const { port: p } = s.address(); s.close(() => res(p)); });
    s.on('error', rej);
  });
  const html = `<!doctype html>
<html data-theme="dark">
<head>
<meta charset="utf-8">
<style>
  :root { --paper: #0F141A; --sheet: #161C24; --ink: #E3E8EE; }
  body { margin: 0; background: var(--paper); color: var(--ink); }
  #main { width: 720px; background: var(--sheet); padding: 16px; }
</style>
</head>
<body>
  <div id="main">
    <svg viewBox="0 0 600 180" width="600" height="180" style="background:white">
      <rect x="40" y="40" width="220" height="80" fill="#161C24"/>
      <text x="150" y="86" text-anchor="middle" font-size="16" fill="#E3E8EE">根白底</text>
    </svg>
    <svg viewBox="0 0 600 180" width="600" height="180">
      <rect width="100%" height="100%" fill="#ffffff"/>
      <rect x="40" y="40" width="220" height="80" fill="#161C24"/>
      <text x="150" y="86" text-anchor="middle" font-size="16" fill="#E3E8EE">全画布白底</text>
    </svg>
    <svg viewBox="0 0 600 180" width="600" height="180">
      <rect x="40" y="40" width="220" height="80" fill="#161C24"/>
      <text x="150" y="86" text-anchor="middle" font-size="16" fill="#E3E8EE">合规暗底</text>
    </svg>
  </div>
</body>
</html>`;
  const file = path.join(tmpRoot, 'dark-canvas.html');
  fs.writeFileSync(file, html);

  const chrome = spawn(CHROME, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profDir}`,
    '--window-size=1280,820',
    'about:blank',
  ], { stdio: 'ignore' });
  let ws = null;
  t.after(async () => {
    try { ws?.close(); } catch { /* ignore */ }
    if (chrome.exitCode === null && chrome.signalCode === null) {
      try { chrome.kill('SIGTERM'); } catch { /* ignore */ }
      await new Promise((r) => { const tm = setTimeout(() => { try { chrome.kill('SIGKILL'); } catch { /* ignore */ } r(); }, 2000); chrome.once('exit', () => { clearTimeout(tm); r(); }); });
    }
    try { fs.rmSync(profDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }); } catch { /* ignore */ }
    try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }); } catch { /* ignore */ }
  });

  const httpBase = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(`${httpBase}/json/version`)).ok) break; } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  const target = await (await fetch(`${httpBase}/json/new?about:blank`, { method: 'PUT' })).json();
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.addEventListener('open', r, { once: true }); ws.addEventListener('error', j, { once: true }); });
  let seq = 0;
  const pend = new Map();
  ws.addEventListener('message', (ev) => {
    const o = JSON.parse(ev.data);
    if (o.id && pend.has(o.id)) { pend.get(o.id)(o.result); pend.delete(o.id); }
  });
  const send = (method, params = {}) => new Promise((r) => { const id = ++seq; pend.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
  const evalJs = async (expression) => (await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }))?.result?.value;

  await send('Page.enable');
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
  await send('Page.navigate', { url: pathToFileURL(file).href });
  for (let i = 0; i < 40; i++) {
    if (await evalJs(`document.querySelectorAll('#main svg').length === 3`)) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  await new Promise((r) => setTimeout(r, 150));

  const res = JSON.parse(await evalJs(MEASURE_DARK_CONTRAST));
  assert.equal(res.isDark, true);
  assert.equal(res.violations, 2);
  assert.ok(res.issues.some((x) => x.kind === 'svg-root-bg'), JSON.stringify(res.issues));
  assert.ok(res.issues.some((x) => x.kind === 'svg-canvas-bg'), JSON.stringify(res.issues));
});

