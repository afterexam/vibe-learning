import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import vm from 'node:vm';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  QUALITY_GATES,
  QUALITY_GATE_HINTS,
  createGateMap,
  MAX_WORDS_PER_TEXT,
  MAX_TOTAL_WORDS,
  MAX_LABEL_UNITS,
  MAX_LABEL_TOTAL_UNITS,
  MAX_SAY_UNITS_PER_STEP,
  THEME_COLOR_TOKENS,
  ALLOWED_TEXT_CONTAINER_FILL_TOKENS,
  countTextUnits,
  validateAnswer,
  validateSvgMarkup,
  validateViewBlock,
  validateBlocks,
  parseSvgAttributes,
  buildRepairPrompt,
  appendTelemetry,
  summarizeTelemetry,
  telemetryFilePath,
} from '../visual-validator.mjs';
import { checkTopic, renderTopic } from '../render.mjs';
import { repairAnswer } from '../answer-repair.mjs';
import { checkAnswer } from '../serve.mjs';
import { MEASURE, score, checkDryRunGate, findChrome } from '../eval/visual-eval.mjs';
import { runCheckOnSvg, VALID_SVG } from '../eval/harness.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVE = path.join(REPO, 'serve.mjs');

const VALID_ANSWER = [
  JSON.stringify({ t: 'text', md: '浏览器把请求发给服务器。' }),
  JSON.stringify({ t: 'view', kind: 'draw', title: '请求流向', alt: '两个框和一条连线', svg: VALID_SVG }),
].join('\n');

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

// ============================================================================
// 1. Unit tests for all 8 visual quality gates
// ============================================================================

test('validateAnswer passes all 8 quality gates for a valid draw answer', () => {
  const r = validateAnswer(VALID_ANSWER);
  assert.equal(r.ok, true, `Expected valid answer, got errors: ${r.errors.join('; ')}`);
  assert.equal(r.errors.length, 0);
  for (const g of QUALITY_GATES) {
    assert.equal(r.gates[g], true, `Expected gate ${g} to pass`);
  }
});

test('Gate 1 (json_format): rejects malformed or truncated JSON', () => {
  const r1 = validateAnswer('{"t":"text","md":"hello"');
  assert.equal(r1.ok, false);
  assert.equal(r1.gates.json_format, false);

  const r2 = validateAnswer('plain text without json');
  assert.equal(r2.ok, false);
  assert.equal(r2.gates.json_format, false);
});

test('Gate 2 (view_required): rejects text-only conceptual answers', () => {
  const r = validateAnswer(JSON.stringify({ t: 'text', md: '这是一段纯文字解释，没有配图。' }));
  assert.equal(r.ok, false);
  assert.equal(r.gates.json_format, true);
  assert.equal(r.gates.view_required, false);
});

test('Gate 3 (svg_root_and_viewbox): rejects missing <svg> root or invalid viewBox', () => {
  const noSvg = [
    JSON.stringify({ t: 'text', md: '说明' }),
    JSON.stringify({ t: 'view', kind: 'draw', title: '图', alt: '图', svg: '<div>not svg</div>' }),
  ].join('\n');
  const r1 = validateAnswer(noSvg);
  assert.equal(r1.ok, false);
  assert.equal(r1.gates.svg_root_and_viewbox, false);

  const noVb = [
    JSON.stringify({ t: 'text', md: '说明' }),
    JSON.stringify({ t: 'view', kind: 'draw', title: '图', alt: '图', svg: '<svg><rect x="0" y="0" width="10" height="10"/></svg>' }),
  ].join('\n');
  const r2 = validateAnswer(noVb);
  assert.equal(r2.ok, false);
  assert.equal(r2.gates.svg_root_and_viewbox, false);
});

test('Gate 4 (svg_size_limit): rejects SVG larger than 30 KB', () => {
  const big = '<svg viewBox="0 0 720 200"><rect x="10" y="10" width="100" height="50"/>' + ' '.repeat(31000) + '</svg>';
  const r = validateSvgMarkup(big);
  assert.equal(r.ok, false);
  assert.equal(r.gates.svg_size_limit, false);
});

test('Gate 5 (svg_balanced_tags): rejects unclosed or mismatched SVG tags', () => {
  const unclosed = '<svg viewBox="0 0 720 200"><g><rect x="10" y="10" width="100" height="50"/></svg>';
  const r1 = validateSvgMarkup(unclosed);
  assert.equal(r1.ok, false);
  assert.equal(r1.gates.svg_balanced_tags, false);

  const mismatched = '<svg viewBox="0 0 720 200"><g><text x="10" y="20">hi</g></text></svg>';
  const r2 = validateSvgMarkup(mismatched);
  assert.equal(r2.ok, false);
  assert.equal(r2.gates.svg_balanced_tags, false);
});

test('Gate 6 (svg_forbidden_tags): rejects style, image, foreignObject, a, script, and event handlers', () => {
  for (const snippet of [
    '<style>.a{fill:red}</style>',
    '<image href="https://example.com/a.png" width="10" height="10"/>',
    '<foreignObject x="0" y="0" width="50" height="50"><div>x</div></foreignObject>',
    '<a href="https://example.com"><text x="10" y="20">link</text></a>',
    '<script>alert(1)</script>',
    '<rect x="10" y="10" width="40" height="40" onclick="alert(1)"/>',
  ]) {
    const svg = `<svg viewBox="0 0 400 200"><rect x="10" y="10" width="100" height="50"/>${snippet}</svg>`;
    const r = validateSvgMarkup(svg);
    assert.equal(r.ok, false, `Expected forbidden snippet to fail: ${snippet}`);
    assert.equal(r.gates.svg_forbidden_tags, false, `Expected svg_forbidden_tags=false for: ${snippet}`);
  }
});

test('Gate 7 (svg_step_parity): validates steps array against data-step and data-say indices', () => {
  const validSteps = [
    JSON.stringify({ t: 'text', md: '分步看' }),
    JSON.stringify({
      t: 'view',
      kind: 'steps',
      title: '两步',
      alt: '两步图',
      steps: [{ say: '第一步' }, { say: '第二步' }],
      svg:
        '<svg viewBox="0 0 600 160">' +
        '<rect x="20" y="20" width="120" height="40"/>' +
        '<g data-say="1"><text x="180" y="45">第一步</text></g>' +
        '<g data-step="2"><rect x="20" y="80" width="120" height="40"/></g>' +
        '<g data-say="2"><text x="180" y="105">第二步</text></g>' +
        '</svg>',
    }),
  ].join('\n');
  assert.equal(validateAnswer(validSteps).ok, true);

  // Out-of-range data-step
  const badStepRange = validateSvgMarkup(
    '<svg viewBox="0 0 600 160"><rect x="20" y="20" width="100" height="40"/><g data-step="5"><rect x="20" y="80" width="100" height="40"/></g></svg>',
    { steps: [{ md: '一' }, { md: '二' }] },
  );
  assert.equal(badStepRange.ok, false);
  assert.equal(badStepRange.gates.svg_step_parity, false);

  // Missing data-say index in says mode
  const missingSay = validateSvgMarkup(
    '<svg viewBox="0 0 600 160"><rect x="20" y="20" width="100" height="40"/><g data-say="1"><text x="160" y="40">一</text></g></svg>',
    { steps: [{ say: '一' }, { say: '二' }] },
  );
  assert.equal(missingSay.ok, false);
  assert.equal(missingSay.gates.svg_step_parity, false);
});

test('Gate 7 & 8 regression: static draw and per-step steps[].svg forbid data-step/data-say and do not bypass svg_text_density', () => {
  // 1. 静态 draw 携带 data-say 包裹 4 段超长文本（合计 144 字）+ 2 个平铺矩形：必须同时触发 svg_step_parity 与 svg_text_density
  const saySentence = '这是一段放在静态卡片里的超长说明文字用来验证旁白属性不能绕过字数与结构检查一共三十六个字';
  const drawWithSaySvg =
    '<svg viewBox="0 0 720 320">' +
    '<rect x="20" y="20" width="320" height="260" rx="10" style="fill:var(--sheet);stroke:var(--rule)"/>' +
    '<rect x="380" y="20" width="320" height="260" rx="10" style="fill:var(--sheet);stroke:var(--rule)"/>' +
    `<g data-say="1"><text x="40" y="70" font-size="14">${saySentence}</text></g>` +
    `<g data-say="2"><text x="40" y="130" font-size="14">${saySentence}</text></g>` +
    `<g data-say="3"><text x="400" y="70" font-size="14">${saySentence}</text></g>` +
    `<g data-say="4"><text x="400" y="130" font-size="14">${saySentence}</text></g>` +
    '</svg>';

  const directRes = validateSvgMarkup(drawWithSaySvg);
  assert.equal(directRes.ok, false);
  assert.equal(directRes.gates.svg_step_parity, false);
  assert.equal(directRes.gates.svg_text_density, false);
  assert.equal(directRes.metrics.dataSayWords, 0);
  assert.equal(directRes.metrics.dataSayTextCount, 0);
  assert.ok(directRes.metrics.labelWords > MAX_LABEL_TOTAL_UNITS, `Expected labelWords > ${MAX_LABEL_TOTAL_UNITS}, got ${directRes.metrics.labelWords}`);
  assert.ok(directRes.errors.some((e) => e.includes('data-say') && e.includes('kind: "steps"')), directRes.errors.join('; '));

  const drawSayAnswer = [
    JSON.stringify({ t: 'text', md: '下面是一张静态卡片图。' }),
    JSON.stringify({ t: 'view', kind: 'draw', title: '伪装旁白的卡片', alt: '两张卡片', svg: drawWithSaySvg }),
  ].join('\n');
  const drawSayRes = validateAnswer(drawSayAnswer);
  assert.equal(drawSayRes.ok, false);
  assert.equal(drawSayRes.gates.svg_step_parity, false);
  assert.equal(drawSayRes.gates.svg_text_density, false);

  // 2. 静态 draw 携带 data-step：即使文字很少、有连线，也必须触发 svg_step_parity 失败
  const drawWithStepSvg =
    '<svg viewBox="0 0 720 220">' +
    '<rect x="30" y="60" width="200" height="80" rx="10" style="fill:var(--accent-soft);stroke:var(--accent)"/>' +
    '<text x="130" y="106" text-anchor="middle" font-size="16">浏览器</text>' +
    '<line data-step="2" x1="230" y1="100" x2="460" y2="100" style="stroke:var(--accent);stroke-width:2"/>' +
    '<rect data-step="2" x="460" y="60" width="200" height="80" rx="10" style="fill:var(--sheet);stroke:var(--ink-3)"/>' +
    '<text data-step="2" x="560" y="106" text-anchor="middle" font-size="16">服务器</text>' +
    '</svg>';
  const drawStepRes = validateViewBlock({
    t: 'view',
    kind: 'draw',
    title: '带死属性的 draw',
    alt: '浏览器连服务器',
    svg: drawWithStepSvg,
  });
  assert.equal(drawStepRes.ok, false);
  assert.equal(drawStepRes.gates.svg_step_parity, false);
  assert.equal(drawStepRes.gates.svg_text_density, true);
  assert.ok(drawStepRes.errors.some((e) => e.includes('data-step') && e.includes('kind: "steps"')), drawStepRes.errors.join('; '));

  // 3. 每步独立 s.svg 的 steps 视图携带 data-step / data-say：因为不走 .st-pic 分层翻页，也应被 svg_step_parity 拦截
  const perStepRes = validateViewBlock({
    t: 'view',
    kind: 'steps',
    title: '每步独立 SVG',
    alt: '两步独立图',
    steps: [
      { md: '第一步', svg: VALID_SVG },
      { md: '第二步', svg: drawWithStepSvg },
    ],
  });
  assert.equal(perStepRes.ok, false);
  assert.equal(perStepRes.gates.svg_step_parity, false);

  // 4. 合法的分层 kind: "steps" 视图继续通过（含超过单标签上限但在每页旁白上限内的 data-say）
  const validLayeredSteps = validateViewBlock({
    t: 'view',
    kind: 'steps',
    title: '合法分层翻页图',
    alt: '两步连线',
    steps: [
      { say: '第一步：浏览器发出请求到服务器。' },
      { say: '第二步：服务器处理后把结果返回给浏览器。' },
    ],
    svg:
      '<svg viewBox="0 0 720 240">' +
      '<rect x="30" y="60" width="180" height="70" rx="10" style="fill:var(--accent-soft);stroke:var(--accent)"/>' +
      '<text x="120" y="100" text-anchor="middle" font-size="15">浏览器</text>' +
      '<g data-say="1"><text x="30" y="190" font-size="14">第一步：浏览器先向服务器发起一次请求。</text></g>' +
      '<line data-step="2" x1="210" y1="95" x2="490" y2="95" style="stroke:var(--accent);stroke-width:2"/>' +
      '<rect data-step="2" x="490" y="60" width="180" height="70" rx="10" style="fill:var(--sheet);stroke:var(--ink-3)"/>' +
      '<text data-step="2" x="580" y="100" text-anchor="middle" font-size="15">服务器</text>' +
      '<g data-say="2"><text x="30" y="218" font-size="14">第二步：服务器收到后把结果发回浏览器。</text></g>' +
      '</svg>',
  });
  assert.equal(validLayeredSteps.ok, true, validLayeredSteps.errors.join('; '));
  assert.equal(validLayeredSteps.gates.svg_step_parity, true);
  assert.equal(validLayeredSteps.gates.svg_text_density, true);

  // 5. 门禁提示与修复提示词明确说明静态 draw 禁用 data-step / data-say
  assert.match(QUALITY_GATE_HINTS.svg_step_parity, /静态 draw 视图禁止使用/);
  const repairPrompt = buildRepairPrompt('base', drawSayAnswer, drawSayRes, 1);
  assert.match(repairPrompt, /静态 draw 视图禁止使用/);
});

test('Gate 8 (svg_text_density): rejects text-only slides and overly long <text> nodes', () => {
  // Pure text slide (0 geometric primitives)
  const pureTextSlide =
    '<svg viewBox="0 0 600 240">' +
    '<text x="20" y="40">Point 1</text>' +
    '<text x="20" y="80">Point 2</text>' +
    '<text x="20" y="120">Point 3</text>' +
    '</svg>';
  const r1 = validateSvgMarkup(pureTextSlide);
  assert.equal(r1.ok, false);
  assert.equal(r1.gates.svg_text_density, false);

  // Slide with 1 background box and 6 bullet texts (ratio 1/6 < 0.25)
  const bulletSlide =
    '<svg viewBox="0 0 600 300">' +
    '<rect x="10" y="10" width="580" height="280"/>' +
    Array.from({ length: 6 }, (_, i) => `<text x="30" y="${40 + i * 35}">Bullet item ${i + 1}</text>`).join('') +
    '</svg>';
  const r2 = validateSvgMarkup(bulletSlide);
  assert.equal(r2.ok, false);
  assert.equal(r2.gates.svg_text_density, false);

  // Single <text> node with > 25 English words
  const longText =
    '<svg viewBox="0 0 600 200"><rect x="10" y="10" width="580" height="180"/>' +
    '<text x="20" y="60">' +
    Array.from({ length: 30 }, (_, i) => `word${i}`).join(' ') +
    '</text></svg>';
  const r3 = validateSvgMarkup(longText);
  assert.equal(r3.ok, false);
  assert.equal(r3.gates.svg_text_density, false);
});

test('Gate 8 (svg_text_density): rejects 4-card and 6-card flat rect text slides (400-600 words and short-label flat grids)', () => {
  const buildCardGridSvg = (cardCount, wordsPerCardLine, linesPerCard, withBackdrop = false) => {
    const cols = 2;
    const rows = Math.ceil(cardCount / cols);
    const height = 40 + rows * 180;
    const parts = [`<svg viewBox="0 0 720 ${height}">`];
    if (withBackdrop) {
      parts.push(`<rect x="0" y="0" width="720" height="${height}" style="fill:var(--paper)"/>`);
    }
    for (let i = 0; i < cardCount; i++) {
      const col = i % cols;
      const row = Math.floor(i / cols);
      const x = 20 + col * 350;
      const y = 20 + row * 180;
      parts.push(`<rect x="${x}" y="${y}" width="330" height="160" rx="10" style="fill:var(--sheet);stroke:var(--rule)"/>`);
      for (let l = 0; l < linesPerCard; l++) {
        const lineText = Array.from({ length: wordsPerCardLine }, (_, w) => `card${i}l${l}w${w}`).join(' ');
        parts.push(`<text x="${x + 16}" y="${y + 34 + l * 24}" font-size="14">${lineText}</text>`);
      }
    }
    parts.push('</svg>');
    return parts.join('');
  };

  // 4-card pure-text grid (~400 words)
  const fourCardAnswer = [
    JSON.stringify({ t: 'text', md: '四个核心要点如下。' }),
    JSON.stringify({ t: 'view', kind: 'draw', title: '四张卡片', alt: '四张纯文字卡片', svg: buildCardGridSvg(4, 20, 5) }),
  ].join('\n');
  const r4 = validateAnswer(fourCardAnswer);
  assert.equal(r4.ok, false);
  assert.equal(r4.gates.svg_text_density, false);

  // 6-card pure-text grid (~600 words)
  const sixCardAnswer = [
    JSON.stringify({ t: 'text', md: '六个核心要点如下。' }),
    JSON.stringify({ t: 'view', kind: 'draw', title: '六张卡片', alt: '六张纯文字卡片', svg: buildCardGridSvg(6, 20, 5) }),
  ].join('\n');
  const r6 = validateAnswer(sixCardAnswer);
  assert.equal(r6.ok, false);
  assert.equal(r6.gates.svg_text_density, false);

  // 4-card flat rect grid with short labels (each <= 5 words) and no connectors/nesting
  const shortFlatGrid = buildCardGridSvg(4, 3, 2, false);
  const rFlat = validateSvgMarkup(shortFlatGrid);
  assert.equal(rFlat.ok, false);
  assert.equal(rFlat.gates.svg_text_density, false);
  assert.equal(rFlat.metrics.hasStructuralEncoding, false);
  assert.ok(rFlat.errors.some((e) => e.includes('平铺矩形框') && e.includes('关系连线')));

  // Full-canvas backdrop rect + 4 flat cards must NOT be misclassified as nested containment
  const backdropFlatGrid = buildCardGridSvg(4, 3, 2, true);
  const rBackdrop = validateSvgMarkup(backdropFlatGrid);
  assert.equal(rBackdrop.ok, false);
  assert.equal(rBackdrop.gates.svg_text_density, false);
  assert.equal(rBackdrop.metrics.nestedRectPairs, 0);
});

test('Gate 8 (svg_text_density): rejects 50-CJK single <text>, stacked data-say prose, and high totalWords with >= 4 text nodes', () => {
  // Single <text> with 50 Chinese characters (50 字 > MAX_LABEL_UNITS)
  const fiftyCjk = '这是一段包含五十个汉字的超长说明文字用来验证视觉校验器能够准确拦截超长单节点标签并给出明确上限提示词';
  assert.equal(fiftyCjk.length, 50);
  const cjkSvg =
    '<svg viewBox="0 0 720 200">' +
    '<rect x="20" y="40" width="220" height="80"/>' +
    '<line x1="240" y1="80" x2="420" y2="80"/>' +
    `<text x="30" y="90">${fiftyCjk}</text>` +
    '</svg>';
  const rCjk = validateSvgMarkup(cjkSvg);
  assert.equal(rCjk.ok, false);
  assert.equal(rCjk.gates.svg_text_density, false);
  assert.ok(
    rCjk.errors.some((e) => e.includes(fiftyCjk.slice(0, 12)) && e.includes(`上限 ${MAX_LABEL_UNITS} 字`)),
    `Expected preview and new limit in errors, got: ${rCjk.errors.join('; ')}`,
  );

  // Stacked data-say prose in a steps SVG: each page's <g data-say> is a 3-line paragraph (each line short, has connector, but the page exceeds MAX_SAY_UNITS_PER_STEP)
  const stackedSaySvg =
    '<svg viewBox="0 0 720 320">' +
    '<rect x="30" y="30" width="120" height="50"/>' +
    '<line x1="150" y1="55" x2="260" y2="55"/>' +
    '<rect x="260" y="30" width="120" height="50"/>' +
    [1, 2, 3].map((step) =>
      `<g data-say="${step}">` +
      `<text x="30" y="${120 + step * 50}">step${step} alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi</text>` +
      `<text x="30" y="${138 + step * 50}">step${step} omicron pi rho sigma tau upsilon phi chi psi omega one two three four</text>` +
      `<text x="30" y="${156 + step * 50}">step${step} five six seven eight nine ten eleven twelve thirteen fourteen</text>` +
      '</g>',
    ).join('') +
    '</svg>';
  const rSay = validateSvgMarkup(stackedSaySvg, {
    steps: [{ say: '第一步' }, { say: '第二步' }, { say: '第三步' }],
  });
  assert.equal(rSay.ok, false);
  assert.equal(rSay.gates.svg_text_density, false);
  assert.ok(rSay.metrics.maxDataSayGroupWords > MAX_SAY_UNITS_PER_STEP);
  assert.ok(rSay.errors.some((e) => e.includes('data-say')), `Expected data-say error, got: ${rSay.errors.join('; ')}`);

  // Multi-node SVG (>= 4 texts) with valid connectors exceeding MAX_TOTAL_WORDS (previously unreachable branch)
  const manyNodesSvg =
    '<svg viewBox="0 0 720 500">' +
    Array.from({ length: 20 }, (_, i) =>
      `<rect x="20" y="${10 + i * 24}" width="200" height="20"/>` +
      `<line x1="220" y1="${20 + i * 24}" x2="260" y2="${20 + i * 24}"/>` +
      `<text x="270" y="${24 + i * 24}">n${i} w1 w2 w3 w4 w5 w6</text>`,
    ).join('') +
    '</svg>';
  const rTotal = validateSvgMarkup(manyNodesSvg);
  assert.equal(rTotal.ok, false);
  assert.equal(rTotal.gates.svg_text_density, false);
  assert.ok(rTotal.metrics.textCount >= 4);
  assert.ok(rTotal.metrics.labelWords > MAX_LABEL_TOTAL_UNITS);
  assert.ok(rTotal.metrics.maxTextWords <= MAX_WORDS_PER_TEXT);
  assert.ok(
    rTotal.errors.some((e) => e.includes('总量过大') && e.includes(`上限 ${MAX_LABEL_TOTAL_UNITS} 字`)),
    `Expected total words error, got: ${rTotal.errors.join('; ')}`,
  );
});

test('Gate 8 (svg_text_density): passes all 3 canonical answer-spec.md diagrams and non-rect shape diagrams without false positives', () => {
  const spec = fs.readFileSync(path.join(REPO, 'answer-spec.md'), 'utf8');
  const jsonLines = spec
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('{"t":"view"') && l.includes('<svg ') && l.includes('</svg>') && !l.includes('>…</svg>'));
  assert.ok(jsonLines.length >= 3, `Expected >= 3 canonical SVG examples in answer-spec.md, got ${jsonLines.length}`);

  const views = jsonLines.map((line) => JSON.parse(line));
  for (const view of views) {
    const res = validateBlocks([{ t: 'text', md: '简明结论。' }, view]);
    assert.equal(res.ok, true, `Canonical example「${view.title}」should pass, got errors: ${res.errors.join('; ')}`);
    assert.equal(res.gates.svg_text_density, true);
  }

  // Specifically verify layered containment diagram (no connectors, relies on nested <rect> pairs)
  const layered = views.find((v) => v.title.includes('封装'));
  assert.ok(layered, 'Expected layered containment example in answer-spec.md');
  const layeredRes = validateSvgMarkup(layered.svg);
  assert.equal(layeredRes.ok, true);
  assert.equal(layeredRes.metrics.connectorCount, 0);
  assert.ok(layeredRes.metrics.nestedRectPairs >= 2, `Expected >= 2 nested rect pairs, got ${layeredRes.metrics.nestedRectPairs}`);
  assert.equal(layeredRes.metrics.hasStructuralEncoding, true);

  // Diagram using non-rect shape (<circle>) with 4+ short <text> nodes passes
  const circleSvg =
    '<svg viewBox="0 0 600 220">' +
    '<circle cx="150" cy="110" r="60" style="fill:var(--accent-soft);stroke:var(--accent)"/>' +
    '<circle cx="450" cy="110" r="60" style="fill:var(--marker);stroke:var(--r-causes)"/>' +
    '<text x="150" y="105" text-anchor="middle">输入层</text>' +
    '<text x="150" y="128" text-anchor="middle">特征提取</text>' +
    '<text x="450" y="105" text-anchor="middle" style="fill:var(--marker-ink)">输出层</text>' +
    '<text x="450" y="128" text-anchor="middle" style="fill:var(--marker-ink)">分类预测</text>' +
    '</svg>';
  const circleRes = validateSvgMarkup(circleSvg);
  assert.equal(circleRes.ok, true, `Expected circle diagram to pass, got: ${circleRes.errors.join('; ')}`);
  assert.equal(circleRes.metrics.nonRectShapeCount, 2);
  assert.equal(circleRes.metrics.hasStructuralEncoding, true);
});

// answer-spec.md「话写在图里」与 data-say 段落限制的校准：规范示例、主干原版 eval 样例都要过，段落堆叠要拦
test('countTextUnits counts CJK per character, Latin per word, and ignores punctuation', () => {
  assert.equal(countTextUnits('客户端'), 3);
  assert.equal(countTextUnits('第一步：客户端发 SYN，说「我想连你」。'), 13);
  assert.equal(countTextUnits('SYN+ACK 确认并回复'), 6);
  assert.equal(countTextUnits('hello world, <tspan font-weight="bold">TCP</tspan>'), 3);
});

test('countTextUnits normalizes LaTeX formulas in SVG labels while blocking overlong \\text{} paragraphs', () => {
  // 单行梯度公式：剥离 \nabla、\theta、\mathcal、\frac、\sum、\partial 后远低于 16 字上限
  const gradFormula = '$\\nabla_\\theta \\mathcal{L}(\\theta) = \\frac{1}{N} \\sum_{i=1}^{N} \\frac{\\partial \\mathcal{L}_i}{\\partial \\theta}$';
  const gradUnits = countTextUnits(gradFormula);
  assert.ok(gradUnits >= 1 && gradUnits <= MAX_LABEL_UNITS, `gradient formula should be <= ${MAX_LABEL_UNITS} units, got ${gradUnits}`);

  // 单行贝叶斯公式（含展开分母）：剥离 \mid、\frac、\cdot、\sum 后仍低于 16 字上限
  const bayesFormula = '$P(A \\mid B) = \\frac{P(B \\mid A) \\cdot P(A)}{\\sum_{i=1}^{n} P(B \\mid A_i) \\cdot P(A_i)}$';
  const bayesUnits = countTextUnits(bayesFormula);
  assert.ok(bayesUnits >= 1 && bayesUnits <= MAX_LABEL_UNITS, `Bayes formula should be <= ${MAX_LABEL_UNITS} units, got ${bayesUnits}`);

  // 纯希腊字母/符号公式：剥离宏命令后保底计为 1 字，避免被 svg_text_density 跳过
  assert.equal(countTextUnits('$\\alpha + \\beta = \\gamma$'), 1);

  // 中英混排公式：普通文本保持 CJK 逐字、拉丁按词，公式部分归一化后相加
  const mixed = 'Loss 损失 $\\mathcal{L}(\\theta) = \\frac{1}{N} \\sum_{i=1}^{N} (y_i - \\hat{y}_i)^2$';
  // 普通文本 "Loss 损失 " = 1 + 2 = 3；公式部分剩余 11 个单字符/数字 token -> ceil(11/2) = 6；合计 9
  assert.equal(countTextUnits(mixed), 9);

  // 环境包裹 \begin{aligned}...\end{aligned} 正常剥离
  const envFormula = '\\begin{aligned} x_1 + x_2 &= y \\\\ x_1 - x_2 &= z \\end{aligned}';
  const envUnits = countTextUnits(envFormula);
  assert.ok(envUnits >= 1 && envUnits <= MAX_LABEL_UNITS, `aligned env formula should be <= ${MAX_LABEL_UNITS}, got ${envUnits}`);

  // 防止在 \text{...} 中塞入超长中文或英文段落绕过 MAX_LABEL_UNITS
  const overlongZhTex = '$\\text{这里在公式里面塞入一整段非常长的中文说明文字试图绕过单标签字数上限}$';
  assert.ok(countTextUnits(overlongZhTex) > MAX_LABEL_UNITS, `overlong Chinese \\text{} must exceed ${MAX_LABEL_UNITS}`);
  const overlongEnTex = '$\\text{this is an intentionally very long english explanation sentence inside a math block trying to bypass the label limit}$';
  assert.ok(countTextUnits(overlongEnTex) > MAX_LABEL_UNITS, `overlong English \\text{} must exceed ${MAX_LABEL_UNITS}`);

  // svg_text_density 门禁端到端验证：梯度公式、贝叶斯公式与纯希腊字母公式均通过且纯希腊字母公式计入 metrics.textCount
  const passSvg =
    '<svg viewBox="0 0 600 220">' +
    '<rect x="20" y="20" width="560" height="50" rx="8" style="fill:var(--accent-soft);stroke:var(--accent)"/>' +
    `<text x="300" y="50" text-anchor="middle">${gradFormula}</text>` +
    '<rect x="20" y="85" width="560" height="50" rx="8" style="fill:var(--sheet);stroke:var(--rule)"/>' +
    `<text x="300" y="115" text-anchor="middle">${bayesFormula}</text>` +
    '<circle cx="300" cy="180" r="24" style="fill:var(--sheet);stroke:var(--accent)"/>' +
    '<text x="300" y="185" text-anchor="middle">$\\alpha + \\beta = \\gamma$</text>' +
    '<line x1="300" y1="70" x2="300" y2="85" style="stroke:var(--accent)"/>' +
    '</svg>';
  const passRes = validateSvgMarkup(passSvg);
  assert.equal(passRes.gates.svg_text_density, true, `expected SVG with concise LaTeX formulas to pass svg_text_density, got: ${passRes.errors.join('; ')}`);
  assert.equal(passRes.metrics.textCount, 3, 'pure Greek formula must be counted in metrics.textCount');

  // 含超长 \text{...} 段落的 SVG 必须被 svg_text_density 拦截
  const blockedSvg =
    '<svg viewBox="0 0 600 180">' +
    '<rect x="20" y="20" width="560" height="140" rx="8" style="fill:var(--sheet);stroke:var(--rule)"/>' +
    '<circle cx="60" cy="90" r="20" style="fill:var(--accent-soft)"/>' +
    `<text x="300" y="95" text-anchor="middle">${overlongZhTex}</text>` +
    '</svg>';
  const blockedRes = validateSvgMarkup(blockedSvg);
  assert.equal(blockedRes.gates.svg_text_density, false, 'overlong \\text{} paragraph inside SVG formula must fail svg_text_density');
});

test('Gate 8 calibration: all 14 JSON examples in answer-spec.md pass the validator', () => {
  const spec = fs.readFileSync(path.join(REPO, 'answer-spec.md'), 'utf8');
  const objs = [];
  for (const line of spec.split('\n')) {
    const j = line.indexOf('{"t":');
    if (j < 0) continue;
    let raw = line.slice(j).trim();
    raw = raw.slice(0, raw.lastIndexOf('}') + 1);
    let o;
    try { o = JSON.parse(raw); } catch { continue; }
    // 复述一节的两张占位图（svg 写成「……」）不是可渲染示例
    if (o.t === 'view' && typeof o.svg === 'string' && !o.svg.includes('<svg')) continue;
    objs.push(o);
  }
  assert.equal(objs.length, 14, `Expected 14 concrete examples in answer-spec.md, got ${objs.length}`);
  for (const o of objs) {
    const res = validateBlocks([o], { requireView: false });
    assert.equal(res.ok, true, `answer-spec example ${o.t}/${o.kind || ''}「${o.title || ''}」should pass, got: ${res.errors.join('; ')}`);
  }
});

test('Gate 8 calibration: the eval sample with one in-figure data-say sentence per step passes (话写在图里)', () => {
  const sample = fs.readFileSync(path.join(REPO, 'eval', 'fixtures', 'answer-sample.txt'), 'utf8');
  const res = validateAnswer(sample);
  assert.equal(res.ok, true, `eval sample should pass, got: ${res.errors.join('; ')}`);
  const steps = res.objs.find((o) => o.t === 'view' && o.kind === 'steps');
  assert.ok(steps, 'eval sample should contain a steps view');
  const v = validateSvgMarkup(steps.svg, { steps: steps.steps });
  assert.equal(v.ok, true, v.errors.join('; '));
  assert.equal(v.metrics.dataSayGroupCount, 3, 'one <g data-say> per step');
  assert.ok(v.metrics.maxDataSayGroupWords > 0 && v.metrics.maxDataSayGroupWords <= MAX_SAY_UNITS_PER_STEP);
  // 旁白不按标签上限算：单句超过标签上限（16 字）仍通过
  assert.ok(v.metrics.maxDataSayGroupWords > MAX_LABEL_UNITS, 'sample has a say sentence longer than a label; must still pass');
});

test('Gate 8 calibration: a CJK paragraph dumped into one data-say page fails on both validateSvgMarkup and validateAnswer (ask repair + submit 422 defaults)', () => {
  const para = [
    '第二步：服务器收到客户端发来的 SYN 报文以后，',
    '先在内核里为这条连接分配缓冲区和序号，',
    '再回一个 SYN+ACK 报文，告诉客户端自己收到了，',
    '同时也请求建立反方向的连接，这就是半连接队列。',
  ];
  const svg =
    "<svg viewBox='0 0 600 320'>" +
    "<defs><marker id='m' viewBox='0 0 10 10' refX='8' refY='5' markerWidth='6' markerHeight='6' orient='auto'><path d='M0 1L8 5L0 9z'/></marker></defs>" +
    "<rect x='20' y='20' width='120' height='50' rx='8' style='fill:var(--paper);stroke:var(--rule)'/><text x='80' y='50' text-anchor='middle'>客户端</text>" +
    "<rect x='440' y='20' width='120' height='50' rx='8' style='fill:var(--paper);stroke:var(--rule)'/><text x='500' y='50' text-anchor='middle'>服务器</text>" +
    "<line x1='140' y1='45' x2='436' y2='45' marker-end='url(#m)'/>" +
    "<g data-say='1'><text x='20' y='110'>客户端发 SYN，请求建立连接。</text></g>" +
    "<g data-step='2'><line x1='440' y1='60' x2='144' y2='60' marker-end='url(#m)'/></g>" +
    "<g data-say='2'>" + para.map((t, i) => `<text x='20' y='${150 + i * 22}'>${t}</text>`).join('') + '</g>' +
    '</svg>';
  const steps = [{ say: '客户端发 SYN。' }, { say: '服务器回 SYN+ACK。' }];
  const v = validateSvgMarkup(svg, { steps });
  assert.equal(v.ok, false);
  assert.equal(v.gates.svg_text_density, false);
  // 拦它的是「一页旁白」上限（旁白不按单个标签上限算）
  assert.ok(v.metrics.maxDataSayGroupWords > MAX_SAY_UNITS_PER_STEP);
  assert.ok(v.errors.some((e) => e.includes('data-say') && e.includes(`${MAX_SAY_UNITS_PER_STEP} 字`)), v.errors.join('; '));

  // 同一套默认阈值走 validateAnswer（serve.mjs 的 ask 修复与 custom submit 422 都用它）
  const answer = [
    JSON.stringify({ t: 'text', md: '三次握手的第二步。' }),
    JSON.stringify({ t: 'view', kind: 'steps', title: '握手', alt: '两方与箭头', steps, svg }),
  ].join('\n');
  const a = validateAnswer(answer, { requireView: true });
  assert.equal(a.ok, false);
  assert.equal(a.gates.svg_text_density, false);

  // 去掉段落、只留一句，就通过
  const fixed = svg.replace(/<g data-say='2'>[\s\S]*?<\/g>/, "<g data-say='2'><text x='20' y='150'>服务器回 SYN+ACK，也请求反向连接。</text></g>");
  assert.equal(validateSvgMarkup(fixed, { steps }).ok, true);
});

test('Highlight token pairing: rejects omitted fill or --ink/--ink-2/--ink-3 over --marker/--accent rects and accepts proper ink, stroke-only, and nested normal rects', () => {
  // 1. fill:var(--marker) + omitted fill -> rejected with --marker-ink guidance
  const markerOmitted =
    '<svg viewBox="0 0 400 140">' +
    '<rect x="40" y="30" width="160" height="60" rx="8" style="fill:var(--marker)"/>' +
    '<text x="120" y="66" text-anchor="middle" font-size="15">高亮节点</text>' +
    '<line x1="200" y1="60" x2="300" y2="60" style="stroke:var(--ink-2)"/>' +
    '</svg>';
  const r1 = validateSvgMarkup(markerOmitted);
  assert.equal(r1.ok, false);
  assert.equal(r1.metrics.highlightInkMismatches, 1);
  assert.ok(r1.errors.some((e) => e.includes('var(--marker)') && e.includes('var(--marker-ink)')), r1.errors.join('; '));

  // 2. fill:var(--marker) + style="fill:var(--ink)" -> rejected
  const markerInk =
    '<svg viewBox="0 0 400 140">' +
    '<rect x="40" y="30" width="160" height="60" rx="8" style="fill:var(--marker);stroke:var(--r-causes)"/>' +
    '<text x="120" y="66" text-anchor="middle" style="fill:var(--ink)">数据库</text>' +
    '<line x1="200" y1="60" x2="300" y2="60" style="stroke:var(--ink-2)"/>' +
    '</svg>';
  const r2 = validateSvgMarkup(markerInk);
  assert.equal(r2.ok, false);
  assert.equal(r2.metrics.highlightInkMismatches, 1);
  assert.ok(r2.errors.some((e) => e.includes('var(--ink)') && e.includes('var(--marker-ink)')), r2.errors.join('; '));

  // 3. fill="var(--accent)" attribute + omitted fill / var(--ink-2) / var(--ink-3) -> rejected with --accent-ink guidance
  const accentBad =
    '<svg viewBox="0 0 460 140">' +
    '<rect x="20" y="30" width="120" height="60" rx="8" fill="var(--accent)"/>' +
    '<text x="80" y="66" text-anchor="middle">主色一</text>' +
    '<rect x="170" y="30" width="120" height="60" rx="8" style="fill:var(--accent)"/>' +
    '<text x="230" y="66" text-anchor="middle" fill="var(--ink-2)">主色二</text>' +
    '<rect x="320" y="30" width="120" height="60" rx="8" style="fill:var(--accent)"/>' +
    '<text x="380" y="66" text-anchor="middle" style="fill:var(--ink-3)">主色三</text>' +
    '<line x1="140" y1="60" x2="170" y2="60" style="stroke:var(--ink-2)"/>' +
    '</svg>';
  const r3 = validateSvgMarkup(accentBad);
  assert.equal(r3.ok, false);
  assert.equal(r3.metrics.highlightInkMismatches, 3);
  assert.ok(r3.errors.every((e) => e.includes('var(--accent)') && e.includes('var(--accent-ink)')), r3.errors.join('; '));

  // 4. Proper pairing: --marker + --marker-ink and --accent + --accent-ink pass
  const properSvg =
    '<svg viewBox="0 0 460 140">' +
    '<rect x="20" y="30" width="160" height="60" rx="8" style="fill:var(--marker);stroke:var(--r-causes)"/>' +
    '<text x="100" y="66" text-anchor="middle" style="fill:var(--marker-ink)">数据库</text>' +
    '<line x1="180" y1="60" x2="260" y2="60" style="stroke:var(--ink-2)"/>' +
    '<rect x="260" y="30" width="160" height="60" rx="8" fill="var(--accent)"/>' +
    '<text x="340" y="66" text-anchor="middle" fill="var(--accent-ink)">核心节点</text>' +
    '</svg>';
  const r4 = validateSvgMarkup(properSvg);
  assert.equal(r4.ok, true, `Expected proper highlight pairing to pass, got: ${r4.errors.join('; ')}`);
  assert.equal(r4.metrics.highlightInkMismatches, 0);

  // 5. Stroke-only highlight box (fill:none;stroke:var(--marker)) must NOT trigger false positive
  const strokeOnly =
    '<svg viewBox="0 0 400 140">' +
    '<rect x="34" y="24" width="172" height="72" rx="10" style="fill:none;stroke:var(--marker);stroke-width:4"/>' +
    '<rect x="40" y="30" width="160" height="60" rx="8" style="fill:var(--accent-soft);stroke:var(--accent)"/>' +
    '<text x="120" y="66" text-anchor="middle" style="fill:var(--ink)">描边高亮</text>' +
    '<line x1="200" y1="60" x2="300" y2="60" style="stroke:var(--ink-2)"/>' +
    '</svg>';
  const r5 = validateSvgMarkup(strokeOnly);
  assert.equal(r5.ok, true, `Expected stroke-only highlight to pass, got: ${r5.errors.join('; ')}`);
  assert.equal(r5.metrics.highlightInkMismatches, 0);

  // 6. Nested normal inner rect inside a solid --marker container must NOT trigger false positive
  const nestedNormal =
    '<svg viewBox="0 0 400 160">' +
    '<rect x="20" y="20" width="360" height="120" rx="10" style="fill:var(--marker)"/>' +
    '<rect x="40" y="50" width="320" height="70" rx="8" style="fill:var(--sheet);stroke:var(--rule)"/>' +
    '<text x="200" y="90" text-anchor="middle" style="fill:var(--ink)">普通子框文字</text>' +
    '</svg>';
  const r6 = validateSvgMarkup(nestedNormal);
  assert.equal(r6.ok, true, `Expected nested normal inner rect to pass, got: ${r6.errors.join('; ')}`);
  assert.equal(r6.metrics.highlightInkMismatches, 0);
  assert.equal(r6.gates.svg_highlight_contrast, true);
});

test('Gate 9 & 10 (svg_highlight_contrast & view_schema): all 5 failure paths flip gates, surface in buildRepairPrompt, and record fail in summarizeTelemetry', () => {
  assert.equal(QUALITY_GATES.length, 14);
  assert.ok(QUALITY_GATES.includes('svg_highlight_contrast'));
  assert.ok(QUALITY_GATES.includes('svg_text_alignment'));
  assert.ok(QUALITY_GATES.includes('view_schema'));
  assert.ok(QUALITY_GATES.includes('math_syntax'));
  assert.deepEqual(Object.keys(createGateMap(true)), [...QUALITY_GATES]);

  const cases = [
    {
      name: 'highlight_contrast',
      expectedGate: 'svg_highlight_contrast',
      answer: [
        JSON.stringify({ t: 'text', md: '说明' }),
        JSON.stringify({
          t: 'view',
          kind: 'draw',
          title: '高亮对比度失败',
          alt: '高亮矩形',
          svg:
            '<svg viewBox="0 0 400 140">' +
            '<rect x="40" y="30" width="160" height="60" style="fill:var(--marker)"/>' +
            '<text x="120" y="66" text-anchor="middle">深色字</text>' +
            '<line x1="200" y1="60" x2="300" y2="60" style="stroke:var(--ink-2)"/>' +
            '</svg>',
        }),
      ].join('\n'),
    },
    {
      name: 'invalid_kind',
      expectedGate: 'view_schema',
      answer: [
        JSON.stringify({ t: 'text', md: '说明' }),
        JSON.stringify({ t: 'view', kind: 'unknown_kind', title: '非法类型' }),
      ].join('\n'),
    },
    {
      name: 'compare_too_few',
      expectedGate: 'view_schema',
      answer: [
        JSON.stringify({ t: 'text', md: '说明' }),
        JSON.stringify({ t: 'view', kind: 'compare', title: '对比', items: [{ name: 'A' }] }),
      ].join('\n'),
    },
    {
      name: 'formula_missing_tex',
      expectedGate: 'view_schema',
      answer: [
        JSON.stringify({ t: 'text', md: '说明' }),
        JSON.stringify({ t: 'view', kind: 'formula', title: '公式' }),
      ].join('\n'),
    },
    {
      name: 'instance_missing_code_and_rows',
      expectedGate: 'view_schema',
      answer: [
        JSON.stringify({ t: 'text', md: '说明' }),
        JSON.stringify({ t: 'view', kind: 'instance', title: '示例' }),
      ].join('\n'),
    },
  ];

  // Also check non-view block directly via validateViewBlock
  const nonViewRes = validateViewBlock({ t: 'text', md: '不是图' });
  assert.equal(nonViewRes.ok, false);
  assert.equal(nonViewRes.gates.view_schema, false);

  for (const c of cases) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `vl-gate-${c.name}-`));
    try {
      const res = validateAnswer(c.answer);
      assert.equal(res.ok, false, `Expected ${c.name} to fail`);
      assert.equal(res.gates[c.expectedGate], false, `Expected ${c.name} to flip ${c.expectedGate} to false`);

      const prompt = buildRepairPrompt('BASE', c.answer, res, 1);
      assert.ok(prompt.includes(c.expectedGate), `Expected buildRepairPrompt for ${c.name} to include ${c.expectedGate}`);

      appendTelemetry(tmp, {
        endpoint: 'ask',
        mode: 'deep',
        ok: res.ok,
        initialOk: res.ok,
        repairAttempts: 0,
        latencyMs: 120,
        gates: res.gates,
        errors: res.errors,
      });
      const tel = summarizeTelemetry(tmp);
      assert.equal(tel.failed, 1);
      assert.equal(tel.gates[c.expectedGate].fail, 1, `Expected telemetry fail=1 for ${c.expectedGate} in ${c.name}`);
      assert.ok(tel.gates[c.expectedGate].passRate < 1, `Expected passRate < 1 for ${c.expectedGate} in ${c.name}`);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
});

test('summarizeTelemetry remains backward-compatible with legacy 8-gate JSONL records', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-legacy-tel-'));
  try {
    const file = telemetryFilePath(tmp);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const legacyRec = {
      at: '2026-01-01T00:00:00Z',
      endpoint: 'ask',
      mode: 'deep',
      ok: true,
      initialOk: true,
      repairAttempts: 0,
      latencyMs: 100,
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
      errors: [],
    };
    const newPassRec = {
      at: '2026-01-02T00:00:00Z',
      endpoint: 'ask',
      mode: 'deep',
      ok: true,
      initialOk: true,
      repairAttempts: 0,
      latencyMs: 200,
      gates: createGateMap(true),
      errors: [],
    };
    fs.writeFileSync(file, [JSON.stringify(legacyRec), JSON.stringify(newPassRec)].join('\n') + '\n', 'utf8');
    const tel = summarizeTelemetry(tmp);
    assert.equal(tel.total, 2);
    assert.equal(tel.passed, 2);
    assert.equal(tel.gates.json_format.pass, 2);
    assert.equal(tel.gates.svg_highlight_contrast.pass, 1);
    assert.equal(tel.gates.svg_highlight_contrast.fail, 0);
    assert.equal(tel.gates.svg_highlight_contrast.passRate, 1);
    assert.equal(tel.gates.view_schema.pass, 1);
    assert.equal(tel.gates.view_schema.fail, 0);
    assert.equal(tel.gates.view_schema.passRate, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Segmented <tspan> fill & coordinate inheritance: accepts safe override, rejects mixed low-contrast tspan, and tracks dx/dy', () => {
  // 1. Safe <tspan style="fill:var(--marker-ink)"> inside <rect style="fill:var(--marker)"> passes
  const safeTspan =
    '<svg viewBox="0 0 400 140">' +
    '<rect x="40" y="30" width="160" height="60" rx="8" style="fill:var(--marker)"/>' +
    '<text x="120" y="66" text-anchor="middle"><tspan style="fill:var(--marker-ink)">高亮</tspan></text>' +
    '<line x1="200" y1="60" x2="300" y2="60" style="stroke:var(--ink-2)"/>' +
    '</svg>';
  const rSafe = validateSvgMarkup(safeTspan);
  assert.equal(rSafe.ok, true, `Expected safe tspan to pass, got: ${rSafe.errors.join('; ')}`);
  assert.equal(rSafe.metrics.highlightInkMismatches, 0);
  assert.equal(rSafe.gates.svg_highlight_contrast, true);

  // 2. Mixed safe + low-contrast <tspan> in same <text> is rejected
  const mixedTspan =
    '<svg viewBox="0 0 400 140">' +
    '<rect x="40" y="30" width="160" height="60" rx="8" style="fill:var(--marker)"/>' +
    '<text x="120" y="66" text-anchor="middle">' +
    '<tspan style="fill:var(--marker-ink)">安全</tspan>' +
    '<tspan style="fill:var(--ink)">危险</tspan>' +
    '</text>' +
    '<line x1="200" y1="60" x2="300" y2="60" style="stroke:var(--ink-2)"/>' +
    '</svg>';
  const rMixed = validateSvgMarkup(mixedTspan);
  assert.equal(rMixed.ok, false);
  assert.equal(rMixed.metrics.highlightInkMismatches, 1);
  assert.equal(rMixed.gates.svg_highlight_contrast, false);
  assert.ok(rMixed.errors.some((e) => e.includes('危险') && e.includes('var(--marker-ink)')), rMixed.errors.join('; '));

  // 3. Ancestor <g> fill inherited by <text>, overridden to low-contrast by <tspan>
  const gOverride =
    '<svg viewBox="0 0 400 140">' +
    '<rect x="40" y="30" width="160" height="60" rx="8" style="fill:var(--marker)"/>' +
    '<g style="fill:var(--marker-ink)">' +
    '<text x="120" y="66" text-anchor="middle">安全前缀<tspan style="fill:var(--ink-2)">暗色后缀</tspan></text>' +
    '</g>' +
    '<line x1="200" y1="60" x2="300" y2="60" style="stroke:var(--ink-2)"/>' +
    '</svg>';
  const rG = validateSvgMarkup(gOverride);
  assert.equal(rG.ok, false);
  assert.equal(rG.metrics.highlightInkMismatches, 1);
  assert.equal(rG.gates.svg_highlight_contrast, false);

  // 4. <tspan> dy shifts second line into highlight rect -> caught; absolute y shifts outside -> passes
  const dyIntoBox =
    '<svg viewBox="0 0 400 180">' +
    '<rect x="40" y="70" width="160" height="60" rx="8" style="fill:var(--accent)"/>' +
    '<text x="120" y="45" text-anchor="middle">' +
    '<tspan style="fill:var(--ink)">标题在框外</tspan>' +
    '<tspan x="120" dy="50" style="fill:var(--ink)">正文掉进框内</tspan>' +
    '</text>' +
    '<line x1="200" y1="100" x2="300" y2="100" style="stroke:var(--ink-2)"/>' +
    '</svg>';
  const rDy = validateSvgMarkup(dyIntoBox);
  assert.equal(rDy.ok, false);
  assert.equal(rDy.metrics.highlightInkMismatches, 1);
  assert.equal(rDy.gates.svg_highlight_contrast, false);
});

test('Generic shape highlight contrast: detects <circle>, <ellipse>, and <polygon> with translate/data-step and allows proper ink, stroke-only, and nested normal shapes', () => {
  // 1. <circle style="fill:var(--marker)"> + default text -> rejected; with --marker-ink -> passes
  const badCircle =
    '<svg viewBox="0 0 400 160">' +
    '<circle cx="120" cy="80" r="45" style="fill:var(--marker)"/>' +
    '<text x="120" y="85" text-anchor="middle">核心圆</text>' +
    '</svg>';
  const rcBad = validateSvgMarkup(badCircle);
  assert.equal(rcBad.ok, false);
  assert.equal(rcBad.gates.svg_highlight_contrast, false);
  assert.equal(rcBad.metrics.highlightInkMismatches, 1);

  const goodCircle = badCircle.replace('<text x="120" y="85" text-anchor="middle">', '<text x="120" y="85" text-anchor="middle" style="fill:var(--marker-ink)">');
  const rcGood = validateSvgMarkup(goodCircle);
  assert.equal(rcGood.ok, true, rcGood.errors.join('; '));
  assert.equal(rcGood.gates.svg_highlight_contrast, true);

  // 2. <ellipse style="fill:var(--accent)"> + --ink-2 text -> rejected; with --accent-ink -> passes
  const badEllipse =
    '<svg viewBox="0 0 400 160">' +
    '<ellipse cx="180" cy="80" rx="80" ry="40" style="fill:var(--accent)"/>' +
    '<text x="180" y="85" text-anchor="middle" style="fill:var(--ink-2)">椭圆节点</text>' +
    '</svg>';
  const reBad = validateSvgMarkup(badEllipse);
  assert.equal(reBad.ok, false);
  assert.equal(reBad.gates.svg_highlight_contrast, false);
  assert.equal(reBad.metrics.highlightInkMismatches, 1);

  const goodEllipse = badEllipse.replace('var(--ink-2)', 'var(--accent-ink)');
  const reGood = validateSvgMarkup(goodEllipse);
  assert.equal(reGood.ok, true, reGood.errors.join('; '));
  assert.equal(reGood.gates.svg_highlight_contrast, true);

  // 3. Diamond <polygon style="fill:var(--accent)"> inside <g transform="translate(100, 20)">
  //    Center (100+60, 20+50) = (160, 70) is inside; corner (100+10, 20+10) = (110, 30) is outside diamond despite being inside bbox
  const badDiamond =
    '<svg viewBox="0 0 400 160">' +
    '<g transform="translate(100, 20)">' +
    '<polygon points="60,0 120,50 60,100 0,50" style="fill:var(--accent)"/>' +
    '<text x="60" y="55" text-anchor="middle" style="fill:var(--ink-3)">条件分支</text>' +
    '<text x="10" y="10" text-anchor="middle" style="fill:var(--ink)">角外标注</text>' +
    '</g>' +
    '</svg>';
  const rpBad = validateSvgMarkup(badDiamond);
  assert.equal(rpBad.ok, false);
  assert.equal(rpBad.gates.svg_highlight_contrast, false);
  assert.equal(rpBad.metrics.highlightInkMismatches, 1);
  assert.ok(rpBad.errors.some((e) => e.includes('条件分支') && !e.includes('角外标注')), rpBad.errors.join('; '));

  const goodDiamond = badDiamond.replace('var(--ink-3)', 'var(--accent-ink)');
  const rpGood = validateSvgMarkup(goodDiamond);
  assert.equal(rpGood.ok, true, rpGood.errors.join('; '));
  assert.equal(rpGood.gates.svg_highlight_contrast, true);

  // 4. Stroke-only highlight circle and nested normal circle inside --marker rect must NOT false-positive
  const safeShapes =
    '<svg viewBox="0 0 400 160">' +
    '<circle cx="90" cy="80" r="45" style="fill:none;stroke:var(--marker);stroke-width:3"/>' +
    '<text x="90" y="85" text-anchor="middle" style="fill:var(--ink)">描边圆</text>' +
    '<rect x="180" y="20" width="180" height="120" rx="10" style="fill:var(--marker)"/>' +
    '<circle cx="270" cy="80" r="45" style="fill:var(--sheet);stroke:var(--rule)"/>' +
    '<text x="270" y="85" text-anchor="middle" style="fill:var(--ink)">嵌套普通圆</text>' +
    '</svg>';
  const rSafeShapes = validateSvgMarkup(safeShapes);
  assert.equal(rSafeShapes.ok, true, rSafeShapes.errors.join('; '));
  assert.equal(rSafeShapes.gates.svg_highlight_contrast, true);
  assert.equal(rSafeShapes.metrics.highlightInkMismatches, 0);
});

test('validateSvgMarkup skips highlight contrast check for semi-transparent shapes (opacity / fill-opacity < 0.5) while still flagging opaque ones', () => {
  // 半透明圆形（style opacity:.15）与半透明矩形（attr fill-opacity / style fill-opacity）及祖先 <g> 复合透明度均应放行
  const translucentSvg =
    '<svg viewBox="0 0 640 240">' +
    '<circle cx="100" cy="80" r="40" style="fill:var(--marker);opacity:.15"/>' +
    '<text x="100" y="85" text-anchor="middle" style="fill:var(--ink)">甲</text>' +
    '<rect x="180" y="40" width="100" height="80" fill="var(--accent)" fill-opacity="0.2"/>' +
    '<text x="230" y="85" text-anchor="middle" style="fill:var(--ink)">乙</text>' +
    '<g opacity="0.3">' +
    '<rect x="310" y="40" width="100" height="80" style="fill:var(--marker)"/>' +
    '</g>' +
    '<text x="360" y="85" text-anchor="middle" style="fill:var(--ink)">丙</text>' +
    '<g style="opacity:0.7"><g fill-opacity="0.6">' +
    '<ellipse cx="480" cy="80" rx="50" ry="30" style="fill:var(--accent)"/>' +
    '</g></g>' +
    '<text x="480" y="85" text-anchor="middle" style="fill:var(--ink)">丁</text>' +
    '<g opacity="0.2">' +
    '<circle cx="100" cy="180" r="35" opacity="1" style="fill:var(--marker)"/>' +
    '</g>' +
    '<text x="100" y="185" text-anchor="middle" style="fill:var(--ink)">戊</text>' +
    '<polygon points="240,145 290,180 240,215 190,180" style="fill:var(--marker);fill-opacity:40%"/>' +
    '<text x="240" y="185" text-anchor="middle" style="fill:var(--ink)">己</text>' +
    '</svg>';
  const rTranslucent = validateSvgMarkup(translucentSvg);
  assert.equal(rTranslucent.ok, true, rTranslucent.errors.join('; '));
  assert.equal(rTranslucent.gates.svg_highlight_contrast, true);
  assert.equal(rTranslucent.metrics.highlightInkMismatches, 0);

  // 不透明的圆形、矩形、以及子元素覆盖继承 fill-opacity 或 style 覆盖属性的情况仍必须报错
  const opaqueSvg =
    '<svg viewBox="0 0 640 200">' +
    '<circle cx="100" cy="80" r="40" style="fill:var(--marker);opacity:0.8"/>' +
    '<text x="100" y="85" text-anchor="middle" style="fill:var(--ink)">不透明圆</text>' +
    '<rect x="180" y="40" width="110" height="80" style="fill:var(--accent)"/>' +
    '<text x="235" y="85" text-anchor="middle" style="fill:var(--ink)">不透明矩</text>' +
    '<g fill-opacity="0.2">' +
    '<rect x="320" y="40" width="110" height="80" fill-opacity="1" style="fill:var(--marker)"/>' +
    '<text x="375" y="85" text-anchor="middle" style="fill:var(--ink)">覆盖实心</text>' +
    '</g>' +
    '<circle cx="520" cy="80" r="40" opacity="0.1" style="fill:var(--accent);opacity:0.9"/>' +
    '<text x="520" y="85" text-anchor="middle" style="fill:var(--ink)">样式优先</text>' +
    '</svg>';
  const rOpaque = validateSvgMarkup(opaqueSvg);
  assert.equal(rOpaque.ok, false);
  assert.equal(rOpaque.gates.svg_highlight_contrast, false);
  assert.equal(rOpaque.metrics.highlightInkMismatches, 4);
});

test('Strict highlight contrast whitelist: catches hardcoded colors, inherited highlight fill, light tokens, and cross-mismatched ink tokens', () => {
  // 1. Hardcoded #fff over --accent: fails and reports literal "#fff" (NOT "var(#fff)")
  const hardcodedHex =
    '<svg viewBox="0 0 400 140">' +
    '<rect x="40" y="30" width="160" height="60" rx="8" style="fill:var(--accent)"/>' +
    '<text x="120" y="66" text-anchor="middle" style="fill:#fff">硬编码白字</text>' +
    '<line x1="200" y1="60" x2="300" y2="60" style="stroke:var(--ink-2)"/>' +
    '</svg>';
  const rHex = validateSvgMarkup(hardcodedHex);
  assert.equal(rHex.ok, false);
  assert.equal(rHex.gates.svg_highlight_contrast, false);
  assert.equal(rHex.metrics.highlightInkMismatches, 1);
  assert.ok(rHex.errors.some((e) => e.includes('#fff') && !e.includes('var(#fff)') && e.includes('var(--accent-ink)')), rHex.errors.join('; '));

  // 2. Parent <g style="fill:var(--accent)"> same-color inheritance onto <text> (1:1 contrast)
  const inheritedBg =
    '<svg viewBox="0 0 400 140">' +
    '<g style="fill:var(--accent)">' +
    '<rect x="40" y="30" width="160" height="60" rx="8"/>' +
    '<text x="120" y="66" text-anchor="middle">同色继承</text>' +
    '</g>' +
    '<line x1="200" y1="60" x2="300" y2="60" style="stroke:var(--ink-2)"/>' +
    '</svg>';
  const rInherit = validateSvgMarkup(inheritedBg);
  assert.equal(rInherit.ok, false);
  assert.equal(rInherit.gates.svg_highlight_contrast, false);
  assert.equal(rInherit.metrics.highlightInkMismatches, 1);
  assert.ok(rInherit.errors.some((e) => e.includes('var(--accent)') && e.includes('var(--accent-ink)')), rInherit.errors.join('; '));

  // 3. Light background token --sheet over --marker
  const sheetToken =
    '<svg viewBox="0 0 400 140">' +
    '<rect x="40" y="30" width="160" height="60" rx="8" style="fill:var(--marker)"/>' +
    '<text x="120" y="66" text-anchor="middle" style="fill:var(--sheet)">浅色令牌</text>' +
    '<line x1="200" y1="60" x2="300" y2="60" style="stroke:var(--ink-2)"/>' +
    '</svg>';
  const rSheet = validateSvgMarkup(sheetToken);
  assert.equal(rSheet.ok, false);
  assert.equal(rSheet.gates.svg_highlight_contrast, false);
  assert.equal(rSheet.metrics.highlightInkMismatches, 1);
  assert.ok(rSheet.errors.some((e) => e.includes('var(--sheet)') && e.includes('var(--marker-ink)')), rSheet.errors.join('; '));

  // 4. Cross-mismatched ink tokens: --marker-ink on --accent and --accent-ink on --marker
  const crossMismatch =
    '<svg viewBox="0 0 460 140">' +
    '<rect x="20" y="30" width="160" height="60" rx="8" style="fill:var(--accent)"/>' +
    '<text x="100" y="66" text-anchor="middle" style="fill:var(--marker-ink)">错配一</text>' +
    '<line x1="180" y1="60" x2="260" y2="60" style="stroke:var(--ink-2)"/>' +
    '<rect x="260" y="30" width="160" height="60" rx="8" style="fill:var(--marker)"/>' +
    '<text x="340" y="66" text-anchor="middle" style="fill:var(--accent-ink)">错配二</text>' +
    '</svg>';
  const rCross = validateSvgMarkup(crossMismatch);
  assert.equal(rCross.ok, false);
  assert.equal(rCross.gates.svg_highlight_contrast, false);
  assert.equal(rCross.metrics.highlightInkMismatches, 2);
  assert.ok(rCross.errors.some((e) => e.includes('错配一') && e.includes('var(--marker-ink)') && e.includes('var(--accent-ink)')), rCross.errors.join('; '));
  assert.ok(rCross.errors.some((e) => e.includes('错配二') && e.includes('var(--accent-ink)') && e.includes('var(--marker-ink)')), rCross.errors.join('; '));
});

test('Highlight contrast step ranges & default text coordinates: data-say isolation, cross-step occlusion subtraction, translate default (0,0), and textPath exemption', () => {
  // 1. data-say="2" overlapping a data-step="1-1" --marker rect: never on screen together -> no false positive
  const dataSayNoOverlap =
    '<svg viewBox="0 0 460 160">' +
    '<rect data-step="1-1" x="40" y="30" width="180" height="70" rx="8" style="fill:var(--marker)"/>' +
    '<line x1="220" y1="65" x2="320" y2="65" style="stroke:var(--ink-2)"/>' +
    '<g data-say="1"><text x="340" y="65" style="fill:var(--ink)">第一步说明</text></g>' +
    '<g data-say="2"><text x="130" y="68" text-anchor="middle" style="fill:var(--ink)">第二步旁白</text></g>' +
    '</svg>';
  const rSayOk = validateSvgMarkup(dataSayNoOverlap, {
    steps: [{ say: '第一步' }, { say: '第二步' }],
  });
  assert.equal(rSayOk.ok, true, rSayOk.errors.join('; '));
  assert.equal(rSayOk.gates.svg_highlight_contrast, true);
  assert.equal(rSayOk.metrics.highlightInkMismatches, 0);

  // 1b. data-say="2" overlapping a data-step="2-2" --marker rect: visible together on step 2 -> caught
  const dataSayOverlap = dataSayNoOverlap.replace('data-step="1-1"', 'data-step="2-2"');
  const rSayBad = validateSvgMarkup(dataSayOverlap, {
    steps: [{ say: '第一步' }, { say: '第二步' }],
  });
  assert.equal(rSayBad.ok, false);
  assert.equal(rSayBad.gates.svg_highlight_contrast, false);
  assert.equal(rSayBad.metrics.highlightInkMismatches, 1);

  // 1c. Same element with contradictory data-step="1-1" and data-say="2" (never visible) -> skipped without false positive
  const neverVisible =
    '<svg viewBox="0 0 400 140">' +
    '<rect x="40" y="30" width="160" height="60" rx="8" style="fill:var(--marker)"/>' +
    '<text data-step="1-1" data-say="2" x="120" y="66" text-anchor="middle" style="fill:var(--ink)">永不可见</text>' +
    '<line x1="200" y1="60" x2="300" y2="60" style="stroke:var(--ink-2)"/>' +
    '<g data-say="1"><text x="320" y="66" style="fill:var(--ink)">第一步</text></g>' +
    '</svg>';
  const rNever = validateSvgMarkup(neverVisible, {
    steps: [{ say: '第一步' }, { say: '第二步' }],
  });
  assert.equal(rNever.ok, true, rNever.errors.join('; '));
  assert.equal(rNever.gates.svg_highlight_contrast, true);

  // 1d. Invalid data-say="0" is ignored by parseStepRange and still caught by svg_step_parity
  const invalidSay =
    '<svg viewBox="0 0 400 140">' +
    '<rect x="40" y="30" width="160" height="60" rx="8" style="fill:var(--sheet)"/>' +
    '<g data-say="0"><text x="120" y="66" style="fill:var(--ink)">非法页码</text></g>' +
    '<line x1="200" y1="60" x2="300" y2="60" style="stroke:var(--ink-2)"/>' +
    '</svg>';
  const rInvalidSay = validateSvgMarkup(invalidSay, {
    steps: [{ say: '第一步' }, { say: '第二步' }],
  });
  assert.equal(rInvalidSay.ok, false);
  assert.equal(rInvalidSay.gates.svg_step_parity, false);

  // 2. Step 2 --sheet covering step 1 --marker: step 1 contrast violation must NOT be masked
  const partialOcclusion =
    '<svg viewBox="0 0 460 160">' +
    '<rect data-step="1" x="40" y="30" width="180" height="70" rx="8" style="fill:var(--marker)"/>' +
    '<rect data-step="2" x="40" y="30" width="180" height="70" rx="8" style="fill:var(--sheet)"/>' +
    '<text x="130" y="68" text-anchor="middle" style="fill:var(--ink)">第1步违例</text>' +
    '<line x1="220" y1="65" x2="320" y2="65" style="stroke:var(--ink-2)"/>' +
    '</svg>';
  const rPartial = validateSvgMarkup(partialOcclusion, {
    steps: [{ md: '第一步' }, { md: '第二步' }],
  });
  assert.equal(rPartial.ok, false);
  assert.equal(rPartial.gates.svg_highlight_contrast, false);
  assert.equal(rPartial.metrics.highlightInkMismatches, 1);

  // 2b. Middle-step --sheet (data-step="2-2") splitting [1, Infinity] still catches step 1 / step 3+ exposure
  const splitOcclusion =
    '<svg viewBox="0 0 460 160">' +
    '<rect data-step="1-3" x="40" y="30" width="180" height="70" rx="8" style="fill:var(--accent)"/>' +
    '<rect data-step="2-2" x="40" y="30" width="180" height="70" rx="8" style="fill:var(--sheet)"/>' +
    '<text x="130" y="68" text-anchor="middle" style="fill:var(--ink)">区间拆分</text>' +
    '<line x1="220" y1="65" x2="320" y2="65" style="stroke:var(--ink-2)"/>' +
    '</svg>';
  const rSplit = validateSvgMarkup(splitOcclusion, {
    steps: [{ md: '第一步' }, { md: '第二步' }, { md: '第三步' }],
  });
  assert.equal(rSplit.ok, false);
  assert.equal(rSplit.gates.svg_highlight_contrast, false);
  assert.equal(rSplit.metrics.highlightInkMismatches, 1);

  // 3. Full-coverage --sheet from step 1 onward properly occludes underlying --marker -> passes
  const fullOcclusion =
    '<svg viewBox="0 0 460 160">' +
    '<rect data-step="1" x="40" y="30" width="180" height="70" rx="8" style="fill:var(--marker)"/>' +
    '<rect data-step="1" x="40" y="30" width="180" height="70" rx="8" style="fill:var(--sheet)"/>' +
    '<text x="130" y="68" text-anchor="middle" style="fill:var(--ink)">全程遮挡</text>' +
    '<line x1="220" y1="65" x2="320" y2="65" style="stroke:var(--ink-2)"/>' +
    '</svg>';
  const rFull = validateSvgMarkup(fullOcclusion, {
    steps: [{ md: '第一步' }, { md: '第二步' }],
  });
  assert.equal(rFull.ok, true, rFull.errors.join('; '));
  assert.equal(rFull.gates.svg_highlight_contrast, true);
  assert.equal(rFull.metrics.highlightInkMismatches, 0);

  // 4. <text> omitting x/y inside <g transform="translate(...)"> defaults to (0, 0) + translate offset
  const translatedDefaultBad =
    '<svg viewBox="0 0 420 160">' +
    '<rect x="60" y="30" width="160" height="70" rx="8" style="fill:var(--marker)"/>' +
    '<g transform="translate(140, 68)">' +
    '<text text-anchor="middle" style="fill:var(--ink)">省略坐标</text>' +
    '</g>' +
    '<line x1="220" y1="65" x2="320" y2="65" style="stroke:var(--ink-2)"/>' +
    '</svg>';
  const rTransBad = validateSvgMarkup(translatedDefaultBad);
  assert.equal(rTransBad.ok, false);
  assert.equal(rTransBad.gates.svg_highlight_contrast, false);
  assert.equal(rTransBad.metrics.highlightInkMismatches, 1);

  const translatedDefaultGood = translatedDefaultBad.replace('style="fill:var(--ink)"', 'style="fill:var(--marker-ink)"');
  const rTransGood = validateSvgMarkup(translatedDefaultGood);
  assert.equal(rTransGood.ok, true, rTransGood.errors.join('; '));
  assert.equal(rTransGood.gates.svg_highlight_contrast, true);

  // 4b. <text><textPath> must NOT be falsely checked at default origin (0, 0) against an origin highlight rect
  const textPathOriginSafe =
    '<svg viewBox="0 0 420 160">' +
    '<defs><path id="arc1" d="M 120 120 Q 220 40 320 120"/></defs>' +
    '<rect x="0" y="0" width="80" height="40" rx="6" style="fill:var(--marker)"/>' +
    '<text style="fill:var(--ink)"><textPath href="#arc1">沿路径文字</textPath></text>' +
    '<line x1="80" y1="20" x2="180" y2="20" style="stroke:var(--ink-2)"/>' +
    '</svg>';
  const rTextPath = validateSvgMarkup(textPathOriginSafe);
  assert.equal(rTextPath.ok, true, rTextPath.errors.join('; '));
  assert.equal(rTextPath.gates.svg_highlight_contrast, true);
  assert.equal(rTextPath.metrics.highlightInkMismatches, 0);
});

test('Closed solid <path> highlight contrast: catches violations on polygon/curved/arc/implicitly-closed paths and avoids false positives on open, stroke-only, translucent, or <defs> paths', () => {
  // 1. Explicit Z straight-line closed path with omitted fill -> rejected with 路径 label; with --marker-ink -> passes
  const badStraightPath =
    '<svg viewBox="0 0 400 160">' +
    '<path d="M 40 30 H 220 V 110 H 40 Z" style="fill:var(--marker)"/>' +
    '<text x="130" y="75" text-anchor="middle">闭合路径</text>' +
    '</svg>';
  const rpBad = validateSvgMarkup(badStraightPath);
  assert.equal(rpBad.ok, false);
  assert.equal(rpBad.gates.svg_highlight_contrast, false);
  assert.equal(rpBad.metrics.highlightInkMismatches, 1);
  assert.equal(rpBad.metrics.connectorCount, 1);
  assert.ok(rpBad.errors.some((e) => e.includes('路径') && e.includes('var(--marker-ink)')), rpBad.errors.join('; '));

  const goodStraightPath = badStraightPath.replace(
    '<text x="130" y="75" text-anchor="middle">',
    '<text x="130" y="75" text-anchor="middle" style="fill:var(--marker-ink)">',
  );
  const rpGood = validateSvgMarkup(goodStraightPath);
  assert.equal(rpGood.ok, true, rpGood.errors.join('; '));
  assert.equal(rpGood.gates.svg_highlight_contrast, true);

  // 2. Rounded-rect / pill <path> using relative arcs (a) + translate + hardcoded #fff -> rejected; with --accent-ink -> passes
  const badArcPath =
    '<svg viewBox="0 0 400 160">' +
    '<g transform="translate(50, 20)">' +
    '<path d="M 20 0 H 180 a20,20 0 0120,20 V 60 a20,20 0 01-20,20 H 20 a20,20 0 01-20-20 V 20 a20,20 0 0120-20 Z" style="fill:var(--accent)"/>' +
    '<text x="100" y="46" text-anchor="middle" style="fill:#fff">圆角徽章</text>' +
    '<text x="3" y="3" text-anchor="middle" style="fill:var(--ink)">圆角外</text>' +
    '</g>' +
    '</svg>';
  const raBad = validateSvgMarkup(badArcPath);
  assert.equal(raBad.ok, false);
  assert.equal(raBad.gates.svg_highlight_contrast, false);
  assert.equal(raBad.metrics.highlightInkMismatches, 1);
  assert.ok(raBad.errors.some((e) => e.includes('圆角徽章') && !e.includes('圆角外')), raBad.errors.join('; '));

  const goodArcPath = badArcPath.replace('style="fill:#fff"', 'style="fill:var(--accent-ink)"');
  const raGood = validateSvgMarkup(goodArcPath);
  assert.equal(raGood.ok, true, raGood.errors.join('; '));

  // 3. Implicitly closed curved <path> (start == end without Z) -> rejected when fill omitted; passes with paired ink
  const badImplicitCurve =
    '<svg viewBox="0 0 400 160">' +
    '<path d="M 60 80 Q 160 10 260 80 Q 160 150 60 80" style="fill:var(--marker)"/>' +
    '<text x="160" y="84" text-anchor="middle">曲线闭合</text>' +
    '</svg>';
  const rcBad = validateSvgMarkup(badImplicitCurve);
  assert.equal(rcBad.ok, false);
  assert.equal(rcBad.gates.svg_highlight_contrast, false);
  assert.equal(rcBad.metrics.highlightInkMismatches, 1);

  const goodImplicitCurve = badImplicitCurve.replace(
    '<text x="160" y="84" text-anchor="middle">',
    '<text x="160" y="84" text-anchor="middle" style="fill:var(--marker-ink)">',
  );
  assert.equal(validateSvgMarkup(goodImplicitCurve).ok, true);

  // 4. Open connector <path> (fill:none), stroke-only closed <path> (fill:none), semi-transparent closed <path>, degenerate collinear <path>, and <defs> <path> must NOT false-positive
  const safePaths =
    '<svg viewBox="0 0 600 180">' +
    '<defs><path id="p1" d="M 0 0 H 600 V 180 H 0 Z" style="fill:var(--marker)"/></defs>' +
    '<path d="M 20 80 Q 120 20 220 80" style="fill:none;stroke:var(--accent);stroke-width:2"/>' +
    '<text x="120" y="60" text-anchor="middle" style="fill:var(--ink)">开放连线</text>' +
    '<path d="M 240 30 H 360 V 110 H 240 Z" style="fill:none;stroke:var(--marker);stroke-width:3"/>' +
    '<text x="300" y="75" text-anchor="middle" style="fill:var(--ink)">描边框</text>' +
    '<path d="M 380 30 H 500 V 110 H 380 Z" style="fill:var(--accent);fill-opacity:0.2"/>' +
    '<text x="440" y="75" text-anchor="middle" style="fill:var(--ink)">半透明底</text>' +
    '<path d="M 20 150 L 80 150 L 140 150" style="fill:var(--marker);stroke:var(--ink-2)"/>' +
    '<text x="80" y="150" text-anchor="middle" style="fill:var(--ink)">退化直线</text>' +
    '</svg>';
  const rSafe = validateSvgMarkup(safePaths);
  assert.equal(rSafe.ok, true, rSafe.errors.join('; '));
  assert.equal(rSafe.gates.svg_highlight_contrast, true);
  assert.equal(rSafe.metrics.highlightInkMismatches, 0);

  // 4b. Non-degenerate unclosed filled <path> (omitting Z) is implicitly closed by SVG browsers and must be rejected
  const unclosedFilledTriangle =
    '<svg viewBox="0 0 400 180">' +
    '<path d="M 20 130 L 140 130 L 140 170" style="fill:var(--marker)"/>' +
    '<text x="100" y="150" text-anchor="middle" style="fill:var(--ink)">未闭合实心折线</text>' +
    '</svg>';
  const rUnclosed = validateSvgMarkup(unclosedFilledTriangle);
  assert.equal(rUnclosed.ok, false);
  assert.equal(rUnclosed.gates.svg_highlight_contrast, false);
  assert.equal(rUnclosed.metrics.highlightInkMismatches, 1);

  // 5. Long curved path stays fast due to point cap
  const segs = Array.from({ length: 120 }, (_, i) => `Q ${40 + i * 2} 20 ${42 + i * 2} 80`).join(' ');
  const longPathSvg =
    `<svg viewBox="0 0 400 160"><path d="M 40 80 ${segs} V 140 H 40 Z" style="fill:var(--marker)"/>` +
    '<text x="100" y="110" text-anchor="middle" style="fill:var(--marker-ink)">长路径</text></svg>';
  const t0 = performance.now();
  const rLong = validateSvgMarkup(longPathSvg);
  const dt = performance.now() - t0;
  assert.equal(rLong.ok, true, rLong.errors.join('; '));
  assert.ok(dt < 200, `Expected bounded <path> sampling to stay fast, took ${dt.toFixed(1)}ms`);

  // Verify QUALITY_GATE_HINTS covers all QUALITY_GATES
  for (const gate of QUALITY_GATES) {
    assert.equal(typeof QUALITY_GATE_HINTS[gate], 'string', `Missing QUALITY_GATE_HINTS for ${gate}`);
    assert.ok(QUALITY_GATE_HINTS[gate].trim().length > 0, `Empty QUALITY_GATE_HINTS for ${gate}`);
  }
});

test('Closed <path> fill-rule (evenodd & nonzero): hollow ring center allows --ink while text on the filled ring is still rejected', () => {
  // Opposite-winding donut (outer CW sweep=1, inner CCW sweep=0)
  const oppositeRingD = 'M150 40 A60 60 0 1 1 149.9 40 Z M150 65 A35 35 0 1 0 150.1 65 Z';
  // Same-winding donut (outer CW sweep=1, inner CW sweep=1)
  const sameWindingRingD = 'M150 40 A60 60 0 1 1 149.9 40 Z M150 65 A35 35 0 1 1 149.9 65 Z';

  // 1. evenodd ring (fill-rule attribute): center --ink text passes; on-ring --ink text fails
  const evenOddAttrCenter =
    `<svg viewBox="0 0 300 200">` +
    `<path fill-rule="evenodd" d="${oppositeRingD}" style="fill:var(--accent)"/>` +
    `<text x="150" y="105" text-anchor="middle" style="fill:var(--ink)">60%</text>` +
    `</svg>`;
  const rEoCenter = validateSvgMarkup(evenOddAttrCenter);
  assert.equal(rEoCenter.ok, true, rEoCenter.errors.join('; '));
  assert.equal(rEoCenter.gates.svg_highlight_contrast, true);
  assert.equal(rEoCenter.metrics.highlightInkMismatches, 0);

  const evenOddAttrOnRing =
    `<svg viewBox="0 0 300 200">` +
    `<path fill-rule="evenodd" d="${oppositeRingD}" style="fill:var(--accent)"/>` +
    `<text x="150" y="52" text-anchor="middle" style="fill:var(--ink)">环上</text>` +
    `</svg>`;
  const rEoRing = validateSvgMarkup(evenOddAttrOnRing);
  assert.equal(rEoRing.ok, false);
  assert.equal(rEoRing.gates.svg_highlight_contrast, false);
  assert.equal(rEoRing.metrics.highlightInkMismatches, 1);
  assert.ok(rEoRing.errors.some((e) => e.includes('环上') && e.includes('var(--accent-ink)')), rEoRing.errors.join('; '));

  // 2. evenodd via inline style (even with same-winding subpaths) & inherited from <g>
  const evenOddStyleSameWinding =
    `<svg viewBox="0 0 300 200">` +
    `<path d="${sameWindingRingD}" style="fill:var(--accent);fill-rule:evenodd"/>` +
    `<text x="150" y="105" text-anchor="middle" style="fill:var(--ink)">60%</text>` +
    `</svg>`;
  assert.equal(validateSvgMarkup(evenOddStyleSameWinding).ok, true);

  const evenOddStyleOverride =
    `<svg viewBox="0 0 300 200">` +
    `<path fill-rule="nonzero" d="${sameWindingRingD}" style="fill:var(--accent);fill-rule:evenodd"/>` +
    `<text x="150" y="105" text-anchor="middle" style="fill:var(--ink)">60%</text>` +
    `</svg>`;
  assert.equal(validateSvgMarkup(evenOddStyleOverride).ok, true);

  const evenOddInherited =
    `<svg viewBox="0 0 300 200">` +
    `<g fill-rule="evenodd">` +
    `<path d="${sameWindingRingD}" style="fill:var(--accent)"/>` +
    `<text x="150" y="105" text-anchor="middle" style="fill:var(--ink)">60%</text>` +
    `</g></svg>`;
  assert.equal(validateSvgMarkup(evenOddInherited).ok, true);

  // 3. Default nonzero ring with opposite-winding subpaths: center --ink passes; on-ring --ink fails
  const nonZeroOppositeCenter =
    `<svg viewBox="0 0 300 200">` +
    `<path d="${oppositeRingD}" style="fill:var(--accent)"/>` +
    `<text x="150" y="105" text-anchor="middle" style="fill:var(--ink)">60%</text>` +
    `</svg>`;
  const rNzCenter = validateSvgMarkup(nonZeroOppositeCenter);
  assert.equal(rNzCenter.ok, true, rNzCenter.errors.join('; '));
  assert.equal(rNzCenter.gates.svg_highlight_contrast, true);
  assert.equal(rNzCenter.metrics.highlightInkMismatches, 0);

  const nonZeroOppositeOnRing =
    `<svg viewBox="0 0 300 200">` +
    `<path d="${oppositeRingD}" style="fill:var(--accent)"/>` +
    `<text x="150" y="52" text-anchor="middle" style="fill:var(--ink)">环上字</text>` +
    `</svg>`;
  const rNzRing = validateSvgMarkup(nonZeroOppositeOnRing);
  assert.equal(rNzRing.ok, false);
  assert.equal(rNzRing.gates.svg_highlight_contrast, false);
  assert.equal(rNzRing.metrics.highlightInkMismatches, 1);

  const nonZeroOppositeOnRingFixed = nonZeroOppositeOnRing.replace('fill:var(--ink)', 'fill:var(--accent-ink)');
  assert.equal(validateSvgMarkup(nonZeroOppositeOnRingFixed).ok, true);

  // 4. Default nonzero (and inline style override to nonzero) with same-winding subpaths: center IS filled -> --ink fails
  const nonZeroSameWindingCenter =
    `<svg viewBox="0 0 300 200">` +
    `<path d="${sameWindingRingD}" style="fill:var(--accent)"/>` +
    `<text x="150" y="105" text-anchor="middle" style="fill:var(--ink)">实心</text>` +
    `</svg>`;
  const rNzSolid = validateSvgMarkup(nonZeroSameWindingCenter);
  assert.equal(rNzSolid.ok, false);
  assert.equal(rNzSolid.gates.svg_highlight_contrast, false);
  assert.equal(rNzSolid.metrics.highlightInkMismatches, 1);

  const nonZeroStyleOverride =
    `<svg viewBox="0 0 300 200">` +
    `<path fill-rule="evenodd" d="${sameWindingRingD}" style="fill:var(--accent);fill-rule:nonzero"/>` +
    `<text x="150" y="105" text-anchor="middle" style="fill:var(--ink)">实心</text>` +
    `</svg>`;
  assert.equal(validateSvgMarkup(nonZeroStyleOverride).gates.svg_highlight_contrast, false);
});

test('THEME_COLOR_TOKENS stays strictly synchronized with vendor/vl-theme.css light and dark color tokens', () => {
  const css = fs.readFileSync(path.join(REPO, 'vendor', 'vl-theme.css'), 'utf8');
  const darkIdx = css.indexOf('@media (prefers-color-scheme: dark)');
  assert.ok(darkIdx > 0, 'vendor/vl-theme.css must define @media (prefers-color-scheme: dark)');
  const extractColorTokens = (block) => {
    const out = {};
    for (const m of block.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)) {
      const val = m[2].trim();
      if (/^#[0-9a-fA-F]{6}$/.test(val) || /^rgba?\(/i.test(val)) {
        out[m[1]] = val;
      }
    }
    return out;
  };
  const cssLight = extractColorTokens(css.slice(0, darkIdx));
  const cssDark = extractColorTokens(css.slice(darkIdx));
  assert.deepEqual(
    Object.keys(THEME_COLOR_TOKENS.light).sort(),
    Object.keys(cssLight).sort(),
    'Light theme color token keys must match vendor/vl-theme.css',
  );
  assert.deepEqual(
    Object.keys(THEME_COLOR_TOKENS.dark).sort(),
    Object.keys(cssDark).sort(),
    'Dark theme color token keys must match vendor/vl-theme.css',
  );
  for (const [k, v] of Object.entries(cssLight)) {
    assert.equal(THEME_COLOR_TOKENS.light[k].toUpperCase(), v.toUpperCase(), `Light token ${k} mismatch`);
  }
  for (const [k, v] of Object.entries(cssDark)) {
    assert.equal(THEME_COLOR_TOKENS.dark[k].toUpperCase(), v.toUpperCase(), `Dark token ${k} mismatch`);
  }
  for (const tok of ALLOWED_TEXT_CONTAINER_FILL_TOKENS) {
    assert.ok(tok in THEME_COLOR_TOKENS.light, `Allowed container token ${tok} must exist in THEME_COLOR_TOKENS`);
  }
});

test('Strict semantic token whitelist & dual-theme WCAG gate rejects all 9 dark-mode contrast bypass categories', () => {
  const wrap = (body) =>
    `<svg viewBox="0 0 420 160">${body}<line x1="300" y1="80" x2="390" y2="80" style="stroke:var(--ink-2)"/></svg>`;

  const bypassCases = [
    {
      name: '1. Hardcoded hex yellow fill (#FFE07A)',
      svg: wrap(
        '<rect x="40" y="40" width="180" height="60" rx="8" style="fill:#FFE07A"/>' +
        '<text x="130" y="76" text-anchor="middle">价值网络</text>',
      ),
      expectHint: /硬编码色值.*#ffe07a/i,
    },
    {
      name: '2. Hardcoded rgb()/rgba() & named color fill',
      svg: wrap(
        '<rect x="40" y="40" width="180" height="60" rx="8" style="fill:rgba(216, 180, 63, 0.95)"/>' +
        '<text x="130" y="76" text-anchor="middle">价值网络</text>',
      ),
      expectHint: /硬编码色值.*rgba/i,
    },
    {
      name: '3. color-mix(...) container fill',
      svg: wrap(
        '<rect x="40" y="40" width="180" height="60" rx="8" style="fill:color-mix(in srgb, var(--marker) 80%, var(--sheet))"/>' +
        '<text x="130" y="76" text-anchor="middle">价值网络</text>',
      ),
      expectHint: /color-mix/i,
    },
    {
      name: '4. <linearGradient> url(#id) container fill',
      svg: wrap(
        '<defs><linearGradient id="yg"><stop offset="0%" stop-color="#FFE07A"/><stop offset="100%" stop-color="#F0A35E"/></linearGradient></defs>' +
        '<rect x="40" y="40" width="180" height="60" rx="8" style="fill:url(#yg)"/>' +
        '<text x="130" y="76" text-anchor="middle">价值网络</text>',
      ),
      expectHint: /渐变.*url\(#yg\)/i,
    },
    {
      name: '5a. Bright semantic token --r-causes as solid text box',
      svg: wrap(
        '<rect x="40" y="40" width="180" height="60" rx="8" style="fill:var(--r-causes)"/>' +
        '<text x="130" y="76" text-anchor="middle">价值网络</text>',
      ),
      expectHint: /--r-causes.*白名单|描边、箭头或文字/,
    },
    {
      name: '5b. Bright semantic token --ok / --r-contrast / --err as solid text box',
      svg: wrap(
        '<rect x="20" y="20" width="120" height="40" rx="8" style="fill:var(--ok)"/>' +
        '<text x="80" y="45" text-anchor="middle">通过</text>' +
        '<rect x="160" y="20" width="120" height="40" rx="8" style="fill:var(--r-contrast)"/>' +
        '<text x="220" y="45" text-anchor="middle">对比</text>' +
        '<rect x="20" y="80" width="120" height="40" rx="8" style="fill:var(--err)"/>' +
        '<text x="80" y="105" text-anchor="middle">错误</text>',
      ),
      expectHint: /白名单|描边、箭头或文字/,
    },
    {
      name: '6a. Semi-transparent < 0.5 fill failing dark-mode WCAG (--marker @ 0.45 + --ink-2)',
      svg: wrap(
        '<rect x="40" y="40" width="180" height="60" rx="8" style="fill:var(--marker);fill-opacity:0.45"/>' +
        '<text x="130" y="76" text-anchor="middle" style="fill:var(--ink-2)">价值网络</text>',
      ),
      expectHint: /双主题对比度不足.*暗色/,
    },
    {
      name: '6b. Stacked semi-transparent fills (< 0.5 each) failing dark-mode WCAG',
      svg: wrap(
        '<rect x="40" y="40" width="180" height="60" rx="8" style="fill:var(--marker);fill-opacity:0.45"/>' +
        '<rect x="40" y="40" width="180" height="60" rx="8" style="fill:var(--marker);fill-opacity:0.45"/>' +
        '<text x="130" y="76" text-anchor="middle" style="fill:var(--ink)">价值网络</text>',
      ),
      expectHint: /双主题对比度不足.*暗色/,
    },
    {
      name: '7a. matrix() translation transform bypass on container',
      svg: wrap(
        '<g transform="matrix(1, 0, 0, 1, 40, 40)">' +
        '<rect x="0" y="0" width="180" height="60" rx="8" style="fill:var(--marker)"/>' +
        '</g>' +
        '<text x="130" y="76" text-anchor="middle">价值网络</text>',
      ),
      expectHint: /var\(--marker-ink\)/,
    },
    {
      name: '7b. scale() / rotate() / unparseable transform bypass on container',
      svg: wrap(
        '<rect transform="scale(2)" x="20" y="20" width="90" height="30" style="fill:var(--marker)"/>' +
        '<text x="130" y="76" text-anchor="middle">价值网络</text>',
      ),
      expectHint: /var\(--marker-ink\)/,
    },
    {
      name: '7c. Unparseable complex transform on filled shape',
      svg: wrap(
        '<rect transform="matrix3d(1,0,0,0,0,1,0,0,0,0,1,0,40,40,0,1)" x="0" y="0" width="180" height="60" style="fill:var(--marker)"/>' +
        '<text x="130" y="76" text-anchor="middle">价值网络</text>',
      ),
      expectHint: /无法静态求值.*transform/,
    },
    {
      name: '8. Hardcoded text fill inside semantic container',
      svg: wrap(
        '<rect x="40" y="40" width="180" height="60" rx="8" style="fill:var(--paper)"/>' +
        '<text x="130" y="76" text-anchor="middle" style="fill:#ffffff">价值网络</text>',
      ),
      expectHint: /硬编码色值.*#ffffff/i,
    },
    {
      name: '9. Highlight token mismatch (--marker with --ink)',
      svg: wrap(
        '<rect x="40" y="40" width="180" height="60" rx="8" style="fill:var(--marker)"/>' +
        '<text x="130" y="76" text-anchor="middle" style="fill:var(--ink)">价值网络</text>',
      ),
      expectHint: /var\(--marker-ink\)/,
    },
  ];

  for (const tc of bypassCases) {
    const r = validateSvgMarkup(tc.svg);
    assert.equal(r.ok, false, `${tc.name} must fail validateSvgMarkup`);
    assert.equal(r.gates.svg_highlight_contrast, false, `${tc.name} must flip svg_highlight_contrast=false`);
    assert.ok(
      r.errors.some((e) => tc.expectHint.test(e)),
      `${tc.name} error should match ${tc.expectHint}, got: ${r.errors.join(' | ')}`,
    );
  }
});

test('Dual-theme WCAG gate preserves legal semantic token usages and applies 3.0:1 large-text threshold', () => {
  // Legal strokes, arrows, text colors (--r-causes/--ok/--r-contrast), and all whitelisted container fills
  const legalSvg =
    '<svg viewBox="0 0 720 260">' +
    '<defs><marker id="arr" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M0 1L8 5L0 9z" style="fill:var(--r-causes)"/></marker></defs>' +
    '<rect x="16" y="16" width="130" height="50" rx="8" style="fill:var(--paper);stroke:var(--r-causes);stroke-width:2"/>' +
    '<text x="81" y="46" text-anchor="middle" font-size="15" style="fill:var(--ink)">纸底正文</text>' +
    '<rect x="160" y="16" width="130" height="50" rx="8" style="fill:var(--sheet);stroke:var(--ok);stroke-width:2"/>' +
    '<text x="225" y="46" text-anchor="middle" font-size="15" style="fill:var(--r-causes)">橙色文字</text>' +
    '<rect x="304" y="16" width="130" height="50" rx="8" style="fill:var(--code-bg);stroke:var(--rule)"/>' +
    '<text x="369" y="46" text-anchor="middle" font-size="15" style="fill:var(--ok)">绿色文字</text>' +
    '<rect x="448" y="16" width="130" height="50" rx="8" style="fill:var(--accent-soft);stroke:var(--accent)"/>' +
    '<text x="513" y="46" text-anchor="middle" font-size="15" style="fill:var(--ink)">浅蓝底</text>' +
    '<rect x="590" y="16" width="114" height="50" rx="8" style="fill:var(--ok-soft);stroke:var(--ok)"/>' +
    '<text x="647" y="46" text-anchor="middle" font-size="15" style="fill:var(--ink)">浅绿底</text>' +
    '<rect x="16" y="100" width="130" height="50" rx="8" style="fill:var(--marker);stroke:var(--r-causes)"/>' +
    '<text x="81" y="130" text-anchor="middle" font-size="15" style="fill:var(--marker-ink)">高亮黄</text>' +
    '<rect x="160" y="100" width="130" height="50" rx="8" style="fill:var(--accent)"/>' +
    '<text x="225" y="130" text-anchor="middle" font-size="15" style="fill:var(--accent-ink)">主色蓝</text>' +
    '<rect x="304" y="100" width="130" height="50" rx="8" style="fill:none;stroke:var(--r-contrast);stroke-width:2"/>' +
    '<text x="369" y="130" text-anchor="middle" font-size="15" style="fill:var(--r-contrast)">红框红字</text>' +
    '<line x1="146" y1="41" x2="158" y2="41" marker-end="url(#arr)" style="stroke:var(--r-causes);stroke-width:2"/>' +
    '</svg>';
  const rLegal = validateSvgMarkup(legalSvg);
  assert.equal(rLegal.ok, true, rLegal.errors.join('; '));
  assert.equal(rLegal.gates.svg_highlight_contrast, true);

  // Normal-size --r-causes text on --paper now meets WCAG AA 4.5:1 in both light (4.92:1) and dark (8.90:1)
  const orangeOnPaperSvg =
    '<svg viewBox="0 0 360 120">' +
    '<rect x="20" y="20" width="200" height="70" rx="8" style="fill:var(--paper)"/>' +
    '<text x="120" y="60" text-anchor="middle" font-size="15" style="fill:var(--r-causes)">橙色常规字</text>' +
    '<line x1="220" y1="55" x2="320" y2="55" style="stroke:var(--ink-2)"/>' +
    '</svg>';
  const rOrangeOnPaper = validateSvgMarkup(orangeOnPaperSvg);
  assert.equal(rOrangeOnPaper.ok, true, `15px --r-causes text on --paper should pass 4.5:1 threshold: ${rOrangeOnPaper.errors.join('; ')}`);
  assert.equal(rOrangeOnPaper.gates.svg_highlight_contrast, true);

  // Large text threshold: --ink-2 @ fill-opacity=0.75 on --paper has light=3.89:1 (between 3.0 and 4.5) and dark=5.32:1
  const normalSizeSvg =
    '<svg viewBox="0 0 360 120">' +
    '<rect x="20" y="20" width="200" height="70" rx="8" style="fill:var(--paper)"/>' +
    '<text x="120" y="60" text-anchor="middle" font-size="15" style="fill:var(--ink-2);fill-opacity:0.75">常规字号</text>' +
    '<line x1="220" y1="55" x2="320" y2="55" style="stroke:var(--ink-2)"/>' +
    '</svg>';
  const rNormal = validateSvgMarkup(normalSizeSvg);
  assert.equal(rNormal.ok, false, '15px text with 3.89:1 light contrast must fail 4.5:1 threshold');
  assert.equal(rNormal.gates.svg_highlight_contrast, false);

  const large24Svg = normalSizeSvg.replace('font-size="15"', 'font-size="24"');
  const rLarge24 = validateSvgMarkup(large24Svg);
  assert.equal(rLarge24.ok, true, `24px large text with 3.89:1 light contrast should pass 3.0:1 threshold: ${rLarge24.errors.join('; ')}`);

  const largeBold19Svg = normalSizeSvg.replace('font-size="15"', 'font-size="19" font-weight="bold"');
  const rLargeBold19 = validateSvgMarkup(largeBold19Svg);
  assert.equal(rLargeBold19.ok, true, `19px bold large text with 3.89:1 light contrast should pass 3.0:1 threshold: ${rLargeBold19.errors.join('; ')}`);
});

test('buildRepairPrompt includes actionable guidance for removing card grids, shortening labels, and adding structural encoding', () => {
  const prompt = buildRepairPrompt(
    '原始提示词',
    '{"t":"view","kind":"draw","svg":"<svg viewBox=\\"0 0 720 200\\"></svg>"}',
    { errors: ['图内仅有 4 个平铺矩形框'], gates: { svg_text_density: false } },
    1,
  );
  assert.ok(prompt.includes('svg_text_density'));
  assert.ok(prompt.includes('移除纯文字卡片框'));
  assert.ok(prompt.includes(`${MAX_LABEL_UNITS} 字以内`));
  assert.ok(prompt.includes(`每页不超过 ${MAX_SAY_UNITS_PER_STEP} 字`));
  assert.ok(prompt.includes('line/polyline/path'));
  assert.ok(prompt.includes('circle/ellipse/polygon'));
  assert.ok(prompt.includes('嵌套'));
  assert.ok(prompt.includes('var(--marker-ink)'));
  assert.ok(prompt.includes('var(--accent-ink)'));
  assert.ok(prompt.includes('严禁用于 --paper/--sheet'));
});

test('render.mjs checkTopic uses shared validator for SVG warnings without breaking existing checks', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-render-check-'));
  try {
    const dir = path.join(tmp, 'demo');
    fs.mkdirSync(path.join(dir, 'data', 'qa'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'topic.json'),
      JSON.stringify({ slug: 'demo', title: '测试', learner: '初学者', scope: '测试', brief: '底稿', starters: ['问'] }),
    );
    fs.writeFileSync(
      path.join(dir, 'data', 'qa', 'q1.json'),
      JSON.stringify({
        id: 'q1',
        q: '什么是 DNS？',
        at: '2026-01-01T00:00:00Z',
        blocks: [
          { t: 'text', md: 'DNS 负责解析域名。' },
          { t: 'view', kind: 'draw', title: '坏图', alt: '坏图', svg: '<svg viewBox="0 0 400 120"><style>.x{}</style><rect x="10" y="10" width="80" height="40"/></svg>' },
        ],
      }),
    );
    const res = checkTopic(dir);
    assert.equal(res.errors.length, 0);
    assert.ok(res.warnings.some((w) => w.includes('DOMPurify') || w.includes('style')), `Expected forbidden tag warning, got: ${res.warnings.join('; ')}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ============================================================================
// 2. Server integration tests: repair loop, bounded retries, detached, customSubmit, telemetry
// ============================================================================

async function startServerHarness(t, stubScriptBody) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-validator-srv-'));
  const fakeHome = path.join(tmp, 'home');
  const vlHome = path.join(fakeHome, '.vibe-learning');
  const binDir = path.join(tmp, 'bin');
  const stateFile = path.join(tmp, 'state.json');
  fs.mkdirSync(vlHome, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  const topicDir = path.join(vlHome, 'test-topic');
  fs.mkdirSync(path.join(topicDir, 'data', 'qa'), { recursive: true });
  fs.writeFileSync(
    path.join(topicDir, 'topic.json'),
    JSON.stringify({ slug: 'test-topic', title: '测试主题', learner: '初学者', scope: '测试', brief: '底稿', starters: ['问'] }),
  );

  const claudeBin = path.join(binDir, 'claude');
  fs.writeFileSync(claudeBin, `#!/usr/bin/env node\n${stubScriptBody.replaceAll('__STATE_FILE__', JSON.stringify(stateFile))}\n`, { mode: 0o755 });

  const port = await getFreePort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [SERVE, 'run'], {
    cwd: REPO,
    env: {
      ...process.env,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      VIBE_LEARNING_HOME: vlHome,
      VIBE_LEARNING_PORT: String(port),
      VIBE_LEARNING_AGENT: 'claude',
      PATH: `${binDir}${path.delimiter}${process.env.PATH || ''}`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  t.after(async () => {
    child.kill('SIGTERM');
    await new Promise((resolve) => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 2000);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
    });
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(`${base}/__vl`); if (r.ok) break; } catch { /* wait */ }
    await new Promise((r) => setTimeout(r, 100));
  }

  return { base, topicDir, stateFile };
}

test('ask adds only a diagram (no reset, no re-answer) on text-only initial output and logs telemetry', async (t) => {
  const stub = `
const fs = require('node:fs');
const chunks = [];
process.stdin.on('data', (c) => chunks.push(c));
process.stdin.on('end', () => {
  const prompt = Buffer.concat(chunks).toString('utf8');
  let st = { calls: 0, prompts: [] };
  try { st = JSON.parse(fs.readFileSync(__STATE_FILE__, 'utf8')); } catch {}
  st.calls++;
  st.prompts.push(prompt);
  fs.writeFileSync(__STATE_FILE__, JSON.stringify(st));
  const out = st.calls === 1
    ? JSON.stringify({ t: 'text', md: '只有纯文字，没有图' })
    : ${JSON.stringify(VALID_ANSWER)};
  process.stdout.write(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: out } } }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: out }) + '\\n');
});
`;
  const h = await startServerHarness(t, stub);
  const res = await fetch(`${h.base}/test-topic/api/ask`, {
    method: 'POST',
    headers: { Origin: h.base, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      turns: [{ role: 'user', content: '解释一下 TCP 握手' }],
      qa: { id: 'qa-repair-1', q: '解释一下 TCP 握手', at: '2026-01-01T00:00:00Z' },
    }),
  });
  assert.equal(res.status, 200);
  const lines = (await res.text()).split('\n').filter(Boolean).map((l) => JSON.parse(l));
  // 定向修图：不清空页面上已经显示的字，只补一张图
  const resetEvent = lines.find((m) => m.reset === true && typeof m.status === 'string');
  assert.equal(resetEvent, undefined, 'Targeted repair must not reset the visible text');
  const doneEvent = lines[lines.length - 1];
  assert.equal(doneEvent.done, true);
  assert.equal(doneEvent.repairAttempts, 1);
  assert.equal(doneEvent.insertedBlocks, 1);
  assert.ok(doneEvent.text.includes('只有纯文字，没有图'), 'Original text kept');
  assert.equal(validateAnswer(doneEvent.text).ok, true);

  const st = JSON.parse(fs.readFileSync(h.stateFile, 'utf8'));
  assert.equal(st.calls, 2);
  assert.ok(st.prompts[1].includes('补画一张图') && st.prompts[1].includes('view'), 'Repair prompt should ask for just a diagram block');

  // Verify telemetry JSONL and GET /api/telemetry summary
  assert.ok(fs.existsSync(telemetryFilePath(h.topicDir)));
  const telRes = await fetch(`${h.base}/test-topic/api/telemetry`);
  assert.equal(telRes.status, 200);
  const tel = await telRes.json();
  assert.equal(tel.total, 1);
  assert.equal(tel.passed, 1);
  assert.equal(tel.repaired, 1);
  assert.equal(tel.repairAttemptsTotal, 1);
  assert.equal(tel.gates.view_required.pass, 1);
});

test('ask caps diagram repair at 2 attempts and keeps the answer instead of discarding it', async (t) => {
  const stub = `
const fs = require('node:fs');
process.stdin.resume();
process.stdin.on('end', () => {
  let st = { calls: 0 };
  try { st = JSON.parse(fs.readFileSync(__STATE_FILE__, 'utf8')); } catch {}
  st.calls++;
  fs.writeFileSync(__STATE_FILE__, JSON.stringify(st));
  const out = JSON.stringify({ t: 'text', md: '始终只有文字，没有图' });
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: out }) + '\\n');
});
`;
  const h = await startServerHarness(t, stub);
  const res = await fetch(`${h.base}/test-topic/api/ask`, {
    method: 'POST',
    headers: { Origin: h.base, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      turns: [{ role: 'user', content: '解释 DNS' }],
      qa: { id: 'qa-cap-1', q: '解释 DNS', at: '2026-01-01T00:00:00Z' },
    }),
  });
  assert.equal(res.status, 200);
  const lines = (await res.text()).split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const final = lines[lines.length - 1];
  assert.equal(final.done, true, 'Answer is kept even though the diagram could not be added');
  assert.ok(final.text.includes('始终只有文字，没有图'));
  assert.ok(final.validationErrors.some((e) => e.includes('view')), 'Still reports the failed gate');
  assert.equal(final.repairAttempts, 2);

  const st = JSON.parse(fs.readFileSync(h.stateFile, 'utf8'));
  assert.equal(st.calls, 3, 'Expected 1 initial + 2 repair retries = 3 total calls');

  const tel = summarizeTelemetry(h.topicDir);
  assert.equal(tel.total, 1);
  assert.equal(tel.failed, 1);
  assert.equal(tel.repairAttemptsTotal, 2);
});

test('detached ask validates and repairs output before writing data/qa/<id>.json', async (t) => {
  const stub = `
const fs = require('node:fs');
process.stdin.resume();
process.stdin.on('end', () => {
  let st = { calls: 0 };
  try { st = JSON.parse(fs.readFileSync(__STATE_FILE__, 'utf8')); } catch {}
  st.calls++;
  fs.writeFileSync(__STATE_FILE__, JSON.stringify(st));
  const delay = st.calls === 1 ? 2200 : 100;
  setTimeout(() => {
    const out = st.calls === 1
      ? JSON.stringify({ t: 'text', md: '断线前的纯文字输出' })
      : ${JSON.stringify(VALID_ANSWER)};
    process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: out }) + '\\n');
  }, delay);
});
`;
  const h = await startServerHarness(t, stub);
  const url = new URL(`${h.base}/test-topic/api/ask`);
  await new Promise((resolve) => {
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname,
        method: 'POST',
        headers: { Origin: h.base, 'Content-Type': 'application/json' },
      },
      () => {},
    );
    req.on('error', () => resolve());
    req.end(JSON.stringify({
      turns: [{ role: 'user', content: '后台测试' }],
      qa: { id: 'qa-detach-1', q: '后台测试', at: '2026-01-01T00:00:00Z' },
    }));
    setTimeout(() => { req.destroy(); resolve(); }, 200);
  });

  // Poll until detached background repair finishes and writes validated raw answer
  const qaFile = path.join(h.topicDir, 'data', 'qa', 'qa-detach-1.json');
  let saved = null;
  for (let i = 0; i < 60; i++) {
    if (fs.existsSync(qaFile)) {
      const d = JSON.parse(fs.readFileSync(qaFile, 'utf8'));
      if (!d.pending) { saved = d; break; }
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(saved, 'Detached QA file should be saved after background repair');
  assert.ok(saved.raw.includes('断线前的纯文字输出'), 'Detached QA keeps the original text');
  assert.equal(validateAnswer(saved.raw).ok, true, 'Detached QA file should contain the repaired valid answer');

  const telLines = fs.readFileSync(telemetryFilePath(h.topicDir), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(telLines[0].detached, true);
  assert.equal(telLines[0].ok, true);
  assert.equal(telLines[0].repairAttempts, 1);
});

test('customSubmit rejects invalid answers with 422 + actionable errors and accepts valid answers', async (t) => {
  const stub = `process.stdin.resume();`;
  const h = await startServerHarness(t, stub);

  // Reject text-only
  const rBad = await fetch(`${h.base}/test-topic/api/submit`, {
    method: 'POST',
    headers: { Origin: h.base, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      qa: { id: 'qa-custom-bad', q: '问', at: '2026-01-01T00:00:00Z' },
      text: JSON.stringify({ t: 'text', md: '只有文字' }),
    }),
  });
  assert.equal(rBad.status, 422);
  const jBad = await rBad.json();
  assert.equal(jBad.error, 'format');
  assert.equal(jBad.gates.view_required, false);
  assert.ok(Array.isArray(jBad.errors) && jBad.errors.length > 0);

  // Reject forbidden tag
  const rForbid = await fetch(`${h.base}/test-topic/api/submit`, {
    method: 'POST',
    headers: { Origin: h.base, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      qa: { id: 'qa-custom-forbid', q: '问', at: '2026-01-01T00:00:00Z' },
      text: [
        JSON.stringify({ t: 'text', md: '说明' }),
        JSON.stringify({ t: 'view', kind: 'draw', title: '图', alt: '图', svg: '<svg viewBox="0 0 400 120"><rect x="10" y="10" width="80" height="40"/><script>alert(1)</script></svg>' }),
      ].join('\n'),
    }),
  });
  assert.equal(rForbid.status, 422);
  const jForbid = await rForbid.json();
  assert.equal(jForbid.gates.svg_forbidden_tags, false);

  // Accept valid visual answer
  const rOk = await fetch(`${h.base}/test-topic/api/submit`, {
    method: 'POST',
    headers: { Origin: h.base, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      qa: { id: 'qa-custom-ok', q: '问', at: '2026-01-01T00:00:00Z' },
      text: VALID_ANSWER,
    }),
  });
  assert.equal(rOk.status, 200);
  const jOk = await rOk.json();
  assert.equal(jOk.ok, true);
  assert.equal(jOk.gates.svg_text_density, true);

  const tel = summarizeTelemetry(h.topicDir);
  assert.equal(tel.total, 3);
  assert.equal(tel.passed, 1);
  assert.equal(tel.failed, 2);
});

function loadTemplateParserContext() {
  const html = fs.readFileSync(path.join(REPO, 'template.html'), 'utf8');
  const mathJs = fs.readFileSync(path.join(REPO, 'vendor', 'vl-math.js'), 'utf8');
  const sIdx = html.indexOf('const fixEscapes =');
  const eIdx = html.indexOf('function toBlocks(objs, raw)');
  assert.ok(sIdx >= 0 && eIdx > sIdx, 'Parser functions not found in template.html');
  let brace = 0;
  let endPos = -1;
  for (let i = html.indexOf('{', eIdx); i < html.length; i++) {
    if (html[i] === '{') brace++;
    else if (html[i] === '}') {
      brace--;
      if (brace === 0) { endPos = i + 1; break; }
    }
  }
  assert.ok(endPos > eIdx, 'Could not find end of toBlocks in template.html');
  const ctx = vm.createContext({
    window: {},
    JSON,
    console: { warn() {} },
    str: (x) => typeof x === 'string' && x.trim().length > 0,
    RENDER: { draw: () => '', steps: () => '', formula: () => '' },
  });
  ctx.globalThis = ctx.window;
  vm.runInContext(mathJs, ctx);
  vm.runInContext(html.slice(sIdx, endPos), ctx);
  return ctx;
}

function extractBraceBlock(src, marker) {
  const start = src.indexOf(marker);
  assert.ok(start >= 0, `Could not find ${marker} in template.html`);
  const open = src.indexOf('{', start);
  assert.ok(open >= 0, `Could not find opening brace for ${marker}`);
  let depth = 0;
  let inStr = false;
  let strCh = '';
  let escp = false;
  for (let i = open; i < src.length; i++) {
    const ch = src[i];
    if (inStr) {
      if (escp) escp = false;
      else if (ch === '\\') escp = true;
      else if (ch === strCh) inStr = false;
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') { inStr = true; strCh = ch; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  assert.fail(`Unclosed brace block for ${marker}`);
}

test('customSubmit normalizes multi-line JSON and bare-newline SVG in HTTP 200 response and on disk', async (t) => {
  const stub = `process.stdin.resume();`;
  const h = await startServerHarness(t, stub);

  const textObj = { t: 'text', md: '浏览器把请求发给服务器。' };
  const viewObj = { t: 'view', kind: 'draw', title: '请求流向', alt: '两个框和一条连线', svg: VALID_SVG };

  // 1. Multi-line pretty-printed JSON (not repaired, still must be normalized to single-line JSONL)
  const prettyPayload = JSON.stringify(textObj, null, 2) + '\n\n' + JSON.stringify(viewObj, null, 2);
  const rPretty = await fetch(`${h.base}/test-topic/api/submit`, {
    method: 'POST',
    headers: { Origin: h.base, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      qa: { id: 'qa-custom-multiline', q: '多行 JSON', at: '2026-01-01T00:00:00Z' },
      text: prettyPayload,
    }),
  });
  assert.equal(rPretty.status, 200);
  const jPretty = await rPretty.json();
  assert.equal(jPretty.ok, true);
  assert.equal(jPretty.id, 'qa-custom-multiline');
  assert.equal(jPretty.objects, 2);
  assert.equal(jPretty.repaired, false);
  assert.equal(jPretty.gates.view_required, true);
  assert.equal(typeof jPretty.text, 'string');
  assert.equal(jPretty.text, jPretty.raw);
  assert.equal(jPretty.text.split('\n').length, 2, 'Normalized text must be single-line JSONL (2 lines)');
  assert.ok(Array.isArray(jPretty.blocks) && jPretty.blocks.length === 2);
  assert.equal(jPretty.blocks[0].t, 'text');
  assert.equal(jPretty.blocks[1].t, 'view');

  const diskPretty = JSON.parse(fs.readFileSync(path.join(h.topicDir, 'data', 'qa', 'qa-custom-multiline.json'), 'utf8'));
  assert.equal(diskPretty.raw, jPretty.text, 'Disk raw must match single-line normalized JSONL');
  assert.equal(diskPretty.raw.split('\n').length, 2);
  assert.deepEqual(diskPretty.raw.split('\n').map((l) => JSON.parse(l)), [textObj, viewObj]);

  // 2. Bare newline inside SVG string (repaired by checkAnswer/repairJson)
  const svgWithBareNl = VALID_SVG.replace('><rect ', '>\n<rect ').replace('</svg>', '\n</svg>');
  const bareNlViewLine =
    '{"t":"view","kind":"draw","title":"请求流向","alt":"两个框和一条连线","svg":"' +
    svgWithBareNl.replace(/\\/g, '\\\\').replace(/"/g, '\\"') +
    '"}';
  const bareNlPayload = JSON.stringify(textObj) + '\n' + bareNlViewLine;
  const rBare = await fetch(`${h.base}/test-topic/api/submit`, {
    method: 'POST',
    headers: { Origin: h.base, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      qa: { id: 'qa-custom-bare-nl', q: '裸换行 SVG', at: '2026-01-01T00:01:00Z' },
      text: bareNlPayload,
    }),
  });
  assert.equal(rBare.status, 200);
  const jBare = await rBare.json();
  assert.equal(jBare.ok, true);
  assert.equal(jBare.id, 'qa-custom-bare-nl');
  assert.equal(jBare.objects, 2);
  assert.equal(jBare.repaired, true);
  assert.equal(jBare.gates.view_required, true);
  assert.equal(jBare.text, jBare.raw);
  assert.equal(jBare.text.split('\n').length, 2, 'Repaired text must be single-line JSONL (2 lines)');
  assert.ok(Array.isArray(jBare.blocks) && jBare.blocks.length === 2);
  assert.equal(jBare.blocks[1].t, 'view');
  assert.ok(jBare.blocks[1].svg.includes('<svg'), 'Repaired view block must preserve SVG');

  const diskBare = JSON.parse(fs.readFileSync(path.join(h.topicDir, 'data', 'qa', 'qa-custom-bare-nl.json'), 'utf8'));
  assert.equal(diskBare.raw, jBare.text, 'Disk raw must match repaired single-line JSONL');
  assert.equal(diskBare.raw.split('\n').length, 2);
  assert.equal(JSON.parse(diskBare.raw.split('\n')[1]).t, 'view');
});

test('template.html parseObjects handles multi-line JSON and bare-newline SVG while isolating broken lines', () => {
  const ctx = loadTemplateParserContext();
  const textObj = { t: 'text', md: '浏览器把请求发给服务器。' };
  const viewObj = { t: 'view', kind: 'draw', title: '请求流向', alt: '两个框和一条连线', svg: VALID_SVG };

  // 1. Multi-line pretty-printed JSON
  const pretty = JSON.stringify(textObj, null, 2) + '\n\n' + JSON.stringify(viewObj, null, 2);
  const prettyObjs = JSON.parse(JSON.stringify(ctx.parseObjects(pretty)));
  assert.equal(prettyObjs.length, 2);
  assert.deepEqual(prettyObjs, [textObj, viewObj]);
  assert.equal(ctx.toBlocks(prettyObjs, '').length, 2);

  // 2. Bare newlines inside SVG string
  const svgWithBareNl = VALID_SVG.replace('><rect ', '>\n<rect ').replace('</svg>', '\n</svg>');
  const bareNlPayload =
    JSON.stringify(textObj) + '\n' +
    '{"t":"view","kind":"draw","title":"请求流向","alt":"两个框和一条连线","svg":"' +
    svgWithBareNl.replace(/\\/g, '\\\\').replace(/"/g, '\\"') +
    '"}';
  const bareObjs = JSON.parse(JSON.stringify(ctx.parseObjects(bareNlPayload)));
  assert.equal(bareObjs.length, 2);
  assert.equal(bareObjs[0].t, 'text');
  assert.equal(bareObjs[1].t, 'view');
  assert.ok(bareObjs[1].svg.includes('<svg'));

  // 3. Unrepairable broken single-line JSON (balanced braces) must not swallow subsequent valid objects
  const brokenBalanced = [
    JSON.stringify(textObj),
    '{"t":"text","md": NOT_VALID_JSON }',
    JSON.stringify(viewObj),
  ].join('\n');
  const balancedObjs = JSON.parse(JSON.stringify(ctx.parseObjects(brokenBalanced)));
  assert.equal(balancedObjs.length, 2);
  assert.deepEqual(balancedObjs, [textObj, viewObj]);

  // 4. Unrepairable broken single-line JSON (unclosed quote) must not swallow subsequent single-line or multi-line objects
  const brokenUnclosed = [
    JSON.stringify(textObj),
    '{"t":"text","md":"坏掉的一行，引号没有闭合',
    JSON.stringify(viewObj),
    JSON.stringify({ t: 'text', md: '收尾说明' }, null, 2),
  ].join('\n');
  const unclosedObjs = JSON.parse(JSON.stringify(ctx.parseObjects(brokenUnclosed)));
  assert.equal(unclosedObjs.length, 3);
  assert.equal(unclosedObjs[0].t, 'text');
  assert.equal(unclosedObjs[1].t, 'view');
  assert.equal(unclosedObjs[2].md, '收尾说明');
});

test('template.html customSample consumes server normalized response and settle blocks degraded disk overwrites', async (t) => {
  const stub = `process.stdin.resume();`;
  const h = await startServerHarness(t, stub);

  const html = fs.readFileSync(path.join(REPO, 'template.html'), 'utf8');
  const customSampleSrc = extractBraceBlock(html, 'async function customSample(turns, opts)');
  const settleSrc = extractBraceBlock(html, 'async function settle(p, blocks, interrupted, dropped, meta)');

  const textObj = { t: 'text', md: '浏览器把请求发给服务器。' };
  const svgWithBareNl = VALID_SVG.replace('><rect ', '>\n<rect ').replace('</svg>', '\n</svg>');
  const rawBareNl =
    JSON.stringify(textObj) + '\n' +
    '{"t":"view","kind":"draw","title":"请求流向","alt":"两个框和一条连线","svg":"' +
    svgWithBareNl.replace(/\\/g, '\\\\').replace(/"/g, '\\"') +
    '"}';

  // Run real customSample against live test server's api/submit
  const sampleCtx = vm.createContext({
    VLC: {
      get: () => ({ base: 'http://fake', key: 'k', model: 'm' }),
      complete: async () => ({ text: rawBareNl }),
    },
    call: async (url) => {
      if (url === 'api/prompt') return { messages: [{ role: 'user', content: 'hi' }], images: 0 };
      throw new Error('Unexpected call: ' + url);
    },
    body: (method, data) => ({
      method,
      headers: { Origin: h.base, 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    }),
    fetch: (url, init) => fetch(`${h.base}/test-topic/${url}`, init),
    fail: (code, extra) => Object.assign(new Error(code), { code }, extra),
    ERR: { upstream_error: 'err' },
    now: () => '2026-01-01T00:02:00Z',
    localStorage: { setItem() {} },
    Object,
    Array,
    Number,
  });
  vm.runInContext(customSampleSrc, sampleCtx);

  const sampleRes = await sampleCtx.customSample([{ role: 'user', content: 'hi' }], {
    qa: { id: 'qa-e2e-custom', q: '问', at: '2026-01-01T00:02:00Z' },
  });
  assert.equal(sampleRes.repaired, true);
  assert.equal(sampleRes.serverSaved, true);
  assert.equal(sampleRes.objects, 2);
  assert.equal(sampleRes.text.split('\n').length, 2, 'customSample must return normalized single-line JSONL');
  assert.notEqual(sampleRes.text, rawBareNl, 'customSample must not return raw unrepaired out.text');
  assert.ok(Array.isArray(sampleRes.blocks) && sampleRes.blocks.length === 2);

  // Verify settle() saves when full authoritative blocks are present, and blocks saveQA when degraded
  const saveCalls = [];
  const settleCtx = vm.createContext({
    clearPendingPreview() {},
    cancelAnimationFrame() {},
    S: { pends: new Map(), stepAt: {}, qas: [], draft: null },
    newId: () => 'gen-id',
    now: () => '2026-01-01T00:02:00Z',
    pickInvite: () => null,
    invalidateQAIndex() {},
    settlePendingInPlace: () => false,
    renderStream() {},
    window: {},
    saveQA: async (qa) => { saveCalls.push(qa); return true; },
    autoTitle() {},
    Object,
    Number,
  });
  vm.runInContext(settleSrc, settleCtx);

  // Degraded case 1: parsedCount (1) < serverObjects (2) -> must NOT call saveQA
  await settleCtx.settle(
    { qid: 'qa-e2e-custom', at: '2026-01-01T00:02:00Z', q: '问', t: '' },
    [{ t: 'text', md: '仅剩文字' }],
    false,
    0,
    { serverSaved: true, serverObjects: 2, parsedCount: 1 }
  );
  assert.equal(saveCalls.length, 0, 'settle must skip saveQA when parsedCount < serverObjects');

  // Degraded case 2: parsedCount === 0 (raw-text fallback block) -> must NOT call saveQA
  await settleCtx.settle(
    { qid: 'qa-e2e-custom', at: '2026-01-01T00:02:00Z', q: '问', t: '' },
    [{ t: 'text', md: rawBareNl }],
    false,
    0,
    { serverSaved: true, serverObjects: 2, parsedCount: 0 }
  );
  assert.equal(saveCalls.length, 0, 'settle must skip saveQA when parsedCount === 0');

  // Disk file written by api/submit must remain untouched with normalized single-line JSONL
  const diskAfterDegraded = JSON.parse(fs.readFileSync(path.join(h.topicDir, 'data', 'qa', 'qa-e2e-custom.json'), 'utf8'));
  assert.equal(diskAfterDegraded.raw, sampleRes.text);
  assert.equal(diskAfterDegraded.blocks, undefined);

  // Healthy case: full authoritative blocks (parsedCount === 2 === serverObjects) -> saveQA proceeds
  await settleCtx.settle(
    { qid: 'qa-e2e-custom', at: '2026-01-01T00:02:00Z', q: '问', t: '' },
    sampleRes.blocks,
    false,
    0,
    { serverSaved: true, serverObjects: sampleRes.objects, parsedCount: sampleRes.blocks.length }
  );
  assert.equal(saveCalls.length, 1, 'settle should call saveQA when all server objects are preserved');
  assert.equal(saveCalls[0].blocks.length, 2);
});

test('ask triggers repair and records telemetry when initial output is a flat 4-card pure-text SVG', async (t) => {
  const flatCardSvg =
    '<svg viewBox="0 0 720 380">' +
    '<rect x="20" y="20" width="330" height="150" rx="8"/><text x="36" y="60">卡片一：平铺文字说明框</text>' +
    '<rect x="370" y="20" width="330" height="150" rx="8"/><text x="386" y="60">卡片二：平铺文字说明框</text>' +
    '<rect x="20" y="200" width="330" height="150" rx="8"/><text x="36" y="240">卡片三：平铺文字说明框</text>' +
    '<rect x="370" y="200" width="330" height="150" rx="8"/><text x="386" y="240">卡片四：平铺文字说明框</text>' +
    '</svg>';
  const badAnswer = [
    JSON.stringify({ t: 'text', md: '浏览器把请求发给服务器。' }),
    JSON.stringify({ t: 'view', kind: 'draw', title: '请求流向', alt: '四张平铺卡片', svg: flatCardSvg }),
  ].join('\n');
  const repairedView = JSON.stringify({ t: 'view', kind: 'draw', title: '请求流向', alt: '两个框和一条连线', svg: VALID_SVG });
  const stub = `
const fs = require('node:fs');
const chunks = [];
process.stdin.on('data', (c) => chunks.push(c));
process.stdin.on('end', () => {
  const prompt = Buffer.concat(chunks).toString('utf8');
  let st = { calls: 0, prompts: [] };
  try { st = JSON.parse(fs.readFileSync(__STATE_FILE__, 'utf8')); } catch {}
  st.calls++;
  st.prompts.push(prompt);
  fs.writeFileSync(__STATE_FILE__, JSON.stringify(st));
  const out = st.calls === 1 ? ${JSON.stringify(badAnswer)} : ${JSON.stringify(repairedView)};
  process.stdout.write(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: out } } }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: out }) + '\\n');
});
`;
  const h = await startServerHarness(t, stub);
  const res = await fetch(`${h.base}/test-topic/api/ask`, {
    method: 'POST',
    headers: { Origin: h.base, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      turns: [{ role: 'user', content: '解释浏览器和服务器如何通信' }],
      qa: { id: 'qa-card-repair', q: '解释浏览器和服务器如何通信', at: '2026-01-01T00:00:00Z' },
    }),
  });
  assert.equal(res.status, 200);
  const lines = (await res.text()).split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const doneEvent = lines[lines.length - 1];
  assert.equal(doneEvent.done, true);
  assert.equal(doneEvent.repairAttempts, 1);
  assert.equal(doneEvent.repairedBlocks, 1);
  assert.equal(validateAnswer(doneEvent.text).ok, true);

  const st = JSON.parse(fs.readFileSync(h.stateFile, 'utf8'));
  assert.equal(st.calls, 2);
  assert.ok(st.prompts[1].includes('平铺矩形框'), 'Repair prompt should report flat card grid failure');

  const telLines = fs.readFileSync(telemetryFilePath(h.topicDir), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(telLines.length, 1);
  assert.equal(telLines[0].initialOk, false);
  assert.equal(telLines[0].ok, true);
  assert.equal(telLines[0].repairAttempts, 1);
  assert.equal(telLines[0].repairedBlocks, 1);
});

test('Narrow card gate (card: true): rejects steps and oversized viewBox across validateSvgMarkup, validateViewBlock, validateBlocks, validateAnswer, and checkAnswer', () => {
  const validCardSvg =
    '<svg viewBox="0 0 300 180">' +
    '<rect x="16" y="45" width="90" height="60" rx="8" style="fill:var(--accent-soft);stroke:var(--accent)"/>' +
    '<text x="61" y="80" text-anchor="middle" font-size="14">cwnd</text>' +
    '<line x1="106" y1="75" x2="184" y2="75" style="stroke:var(--accent);stroke-width:2"/>' +
    '<circle cx="220" cy="75" r="26" style="fill:var(--sheet);stroke:var(--ink-3)"/>' +
    '<text x="220" y="80" text-anchor="middle" font-size="14">发送</text>' +
    '</svg>';
  const exactBoundCardSvg = validCardSvg.replace('0 0 300 180', '0 0 300 200');
  const softTallCardSvg = validCardSvg.replace('0 0 300 180', '0 0 300 210');
  const softMaxCardSvg = validCardSvg.replace('0 0 300 180', '0 0 300 240');
  const oversizedDrawSvg = validCardSvg.replace('0 0 300 180', '0 0 360 220');
  const wideOnlySvg = validCardSvg.replace('0 0 300 180', '0 0 301 180');
  const tallOnlySvg = validCardSvg.replace('0 0 300 180', '0 0 300 241');
  const wideStepsSvg =
    '<svg viewBox="0 0 720 340">' +
    '<rect x="30" y="60" width="200" height="80" rx="10" style="fill:var(--accent-soft);stroke:var(--accent)"/>' +
    '<text x="130" y="106" text-anchor="middle" font-size="16">发送端</text>' +
    '<line data-step="2" x1="230" y1="100" x2="460" y2="100" style="stroke:var(--accent);stroke-width:2"/>' +
    '<rect data-step="2" x="460" y="60" width="200" height="80" rx="10" style="fill:var(--sheet);stroke:var(--ink-3)"/>' +
    '<text data-step="2" x="560" y="106" text-anchor="middle" font-size="16">接收端</text>' +
    '</svg>';

  const textBlock = { t: 'text', md: 'cwnd 控制一次能发出去的在途字节数。' };
  const validCardView = { t: 'view', kind: 'draw', title: 'cwnd 示意图', alt: '窄卡小图', svg: validCardSvg };
  const softTallCardView = { t: 'view', kind: 'draw', title: '稍高小图', alt: '300x210', svg: softTallCardSvg };
  const oversizedDrawView = { t: 'view', kind: 'draw', title: '超宽图', alt: '360x220', svg: oversizedDrawSvg };
  const wideStepsView = {
    t: 'view',
    kind: 'steps',
    title: '拥塞窗口演变',
    alt: '两步翻页图',
    steps: [{ md: '第一步：发送端初始化' }, { md: '第二步：发往接收端' }],
    svg: wideStepsSvg,
  };

  // 1. 合法 300x180 与推荐边界 300x200 均无警告通过
  const rValid = validateSvgMarkup(validCardSvg, { card: true });
  assert.equal(rValid.ok, true);
  assert.equal(rValid.warnings.length, 0);
  const rExact = validateSvgMarkup(exactBoundCardSvg, { card: true });
  assert.equal(rExact.ok, true);
  assert.equal(rExact.warnings.length, 0);
  assert.equal(validateViewBlock(validCardView, { card: true }).ok, true);
  assert.equal(validateBlocks([textBlock, validCardView], { card: true }).ok, true);
  const validCardAnswer = [JSON.stringify(textBlock), JSON.stringify(validCardView)].join('\n');
  assert.equal(validateAnswer(validCardAnswer, { card: true }).ok, true);
  assert.equal(checkAnswer(validCardAnswer, { card: true }).ok, true);

  // 1b. 高度在 201–240（如 300x210、300x240）时通过校验但记录 warnings，不报错也不触发修图
  for (const [svg, dim] of [[softTallCardSvg, '300×210'], [softMaxCardSvg, '300×240']]) {
    const r = validateSvgMarkup(svg, { card: true });
    assert.equal(r.ok, true, `Expected ${dim} to pass with warning, got errors: ${r.errors.join('; ')}`);
    assert.equal(r.gates.svg_root_and_viewbox, true);
    assert.equal(r.errors.length, 0);
    assert.ok(r.warnings.some((w) => w.includes(dim) && w.includes('200') && w.includes('240')), r.warnings.join('; '));
  }
  const softTallAnswer = [JSON.stringify(textBlock), JSON.stringify(softTallCardView)].join('\n');
  for (const res of [
    validateViewBlock(softTallCardView, { card: true }),
    validateBlocks([textBlock, softTallCardView], { card: true }),
    validateAnswer(softTallAnswer, { card: true }),
    checkAnswer(softTallAnswer, { card: true }),
  ]) {
    assert.equal(res.ok, true);
    assert.equal(res.gates.svg_root_and_viewbox, true);
    assert.ok(res.warnings.some((w) => w.includes('300×210')), (res.warnings || []).join('; '));
  }

  // 2. 360x220 / 301x180 / 300x241 在 card: true 下触发 svg_root_and_viewbox 门禁失败，且报错含实际宽高与上限
  for (const [svg, dim] of [[oversizedDrawSvg, '360×220'], [wideOnlySvg, '301×180'], [tallOnlySvg, '300×241']]) {
    const r = validateSvgMarkup(svg, { card: true });
    assert.equal(r.ok, false);
    assert.equal(r.gates.svg_root_and_viewbox, false);
    assert.ok(r.errors.some((e) => e.includes(dim) && e.includes('300') && e.includes('240')), r.errors.join('; '));
  }
  const oversizedAnswer = [JSON.stringify(textBlock), JSON.stringify(oversizedDrawView)].join('\n');
  for (const res of [
    validateViewBlock(oversizedDrawView, { card: true }),
    validateBlocks([textBlock, oversizedDrawView], { card: true }),
    validateAnswer(oversizedAnswer, { card: true }),
    checkAnswer(oversizedAnswer, { card: true }),
  ]) {
    assert.equal(res.ok, false);
    assert.equal(res.gates.svg_root_and_viewbox, false);
    assert.ok(res.errors.some((e) => e.includes('360×220') && e.includes('300') && e.includes('240')), res.errors.join('; '));
  }

  // 3. 720x340 steps 图在 card: true 下触发 view_schema 门禁失败，并给出中文报错
  const stepsAnswer = [JSON.stringify(textBlock), JSON.stringify(wideStepsView)].join('\n');
  for (const res of [
    validateViewBlock(wideStepsView, { card: true }),
    validateBlocks([textBlock, wideStepsView], { card: true }),
    validateAnswer(stepsAnswer, { card: true }),
    checkAnswer(stepsAnswer, { card: true }),
  ]) {
    assert.equal(res.ok, false);
    assert.equal(res.gates.view_schema, false);
    assert.ok(res.errors.some((e) => e.includes('steps') && e.includes('窄卡')), res.errors.join('; '));
  }

  // 4. card 未传或为 false 时保持既有宽页行为不变
  assert.equal(validateViewBlock(wideStepsView).ok, true);
  assert.equal(validateViewBlock(wideStepsView, { card: false }).ok, true);
  assert.equal(validateAnswer(stepsAnswer).ok, true);
  assert.equal(checkAnswer(stepsAnswer, { card: false }).ok, true);
  assert.equal(validateAnswer(oversizedAnswer).ok, true);
  assert.equal(checkAnswer(oversizedAnswer).ok, true);
});

test('customSubmit enforces narrow-card gates when qa.card is true', async (t) => {
  const h = await startServerHarness(t, '');
  const textBlock = { t: 'text', md: 'cwnd 表示拥塞窗口。' };
  const validCardSvg =
    '<svg viewBox="0 0 300 180">' +
    '<rect x="16" y="45" width="90" height="60" rx="8" style="fill:var(--accent-soft);stroke:var(--accent)"/>' +
    '<text x="61" y="80" text-anchor="middle" font-size="14">cwnd</text>' +
    '<line x1="106" y1="75" x2="184" y2="75" style="stroke:var(--accent);stroke-width:2"/>' +
    '<circle cx="220" cy="75" r="26" style="fill:var(--sheet);stroke:var(--ink-3)"/>' +
    '<text x="220" y="80" text-anchor="middle" font-size="14">发送</text>' +
    '</svg>';
  const stepsAnswer = [
    JSON.stringify(textBlock),
    JSON.stringify({
      t: 'view',
      kind: 'steps',
      title: '翻页图',
      alt: '翻页图',
      steps: [{ md: '第一步' }, { md: '第二步' }],
      svg: '<svg viewBox="0 0 720 340"><rect x="30" y="60" width="200" height="80"/><text x="130" y="106">A</text><line data-step="2" x1="230" y1="100" x2="460" y2="100"/><circle data-step="2" cx="500" cy="100" r="30"/><text data-step="2" x="500" y="106">B</text></svg>',
    }),
  ].join('\n');
  const oversizedAnswer = [
    JSON.stringify(textBlock),
    JSON.stringify({ t: 'view', kind: 'draw', title: '大图', alt: '大图', svg: validCardSvg.replace('0 0 300 180', '0 0 360 220') }),
  ].join('\n');
  const validCardAnswer = [
    JSON.stringify(textBlock),
    JSON.stringify({ t: 'view', kind: 'draw', title: '小图', alt: '小图', svg: validCardSvg }),
  ].join('\n');

  const rSteps = await fetch(`${h.base}/test-topic/api/submit`, {
    method: 'POST',
    headers: { Origin: h.base, 'Content-Type': 'application/json' },
    body: JSON.stringify({ qa: { id: 'qa-card-steps', q: '问', card: true, at: '2026-01-01T00:00:00Z' }, text: stepsAnswer }),
  });
  assert.equal(rSteps.status, 422);
  const jSteps = await rSteps.json();
  assert.equal(jSteps.gates.view_schema, false);

  const rBig = await fetch(`${h.base}/test-topic/api/submit`, {
    method: 'POST',
    headers: { Origin: h.base, 'Content-Type': 'application/json' },
    body: JSON.stringify({ qa: { id: 'qa-card-big', q: '问', card: true, at: '2026-01-01T00:00:00Z' }, text: oversizedAnswer }),
  });
  assert.equal(rBig.status, 422);
  const jBig = await rBig.json();
  assert.equal(jBig.gates.svg_root_and_viewbox, false);

  const rOk = await fetch(`${h.base}/test-topic/api/submit`, {
    method: 'POST',
    headers: { Origin: h.base, 'Content-Type': 'application/json' },
    body: JSON.stringify({ qa: { id: 'qa-card-ok', q: '问', card: true, at: '2026-01-01T00:00:00Z' }, text: validCardAnswer }),
  });
  assert.equal(rOk.status, 200);
  const jOk = await rOk.json();
  assert.equal(jOk.ok, true);
});

// ============================================================================
// 3. Headless Chrome browser SVG geometry tests via check.mjs
// ============================================================================

test('check.mjs reports zero SVG geometry errors on valid SVG fixture', () => {
  const res = runCheckOnSvg(VALID_SVG);
  assert.equal(res.exitCode, 0, `Expected exitCode 0 on valid SVG fixture:\n${res.stdout}`);
  assert.ok(!res.stdout.includes('SVG 文字超出 viewBox'), `Unexpected viewBox clip error:\n${res.stdout}`);
  assert.ok(!res.stdout.includes('SVG 文字超出图框'), `Unexpected container overflow error:\n${res.stdout}`);
  assert.ok(!res.stdout.includes('SVG 文字重叠'), `Unexpected overlap error:\n${res.stdout}`);
  // All 6 viewports (5 desktop + 1 mobile) should pass cleanly
  assert.ok(res.stdout.includes('宽屏（1500×900）：没问题'), `Expected wide viewport to pass:\n${res.stdout}`);
  assert.ok(res.stdout.includes('中等窗口（1143×1000）：没问题'), `Expected medium viewport to pass:\n${res.stdout}`);
  assert.ok(res.stdout.includes('窄桌面 1020（1020×900）：没问题'), `Expected narrow desktop 1020 viewport to pass:\n${res.stdout}`);
  assert.ok(res.stdout.includes('窄桌面 960（960×900）：没问题'), `Expected narrow desktop 960 viewport to pass:\n${res.stdout}`);
  assert.ok(res.stdout.includes('大屏（2048×1100）：没问题'), `Expected large viewport to pass:\n${res.stdout}`);
  assert.ok(res.stdout.includes('手机（390×844）：没问题'), `Expected mobile viewport to pass:\n${res.stdout}`);
});

const WIDE_DESKTOP_SVG =
  '<svg viewBox="0 0 1300 200">' +
  '<rect x="20" y="30" width="380" height="140" rx="10" style="fill:var(--accent-soft);stroke:var(--accent)"/>' +
  '<text x="210" y="106" text-anchor="middle" font-size="14">左侧节点</text>' +
  '<line x1="400" y1="100" x2="880" y2="100" style="stroke:var(--accent);stroke-width:2"/>' +
  '<rect x="880" y="30" width="380" height="140" rx="10" style="fill:var(--sheet);stroke:var(--ink-3)"/>' +
  '<text x="1070" y="106" text-anchor="middle" font-size="14">右侧超宽节点</text>' +
  '</svg>';

test('check.mjs clamps 1300x200 wide SVG on desktop (zero overflow, flags tiny scaled text) while keeping mobile scroll exemption', () => {
  const res = runCheckOnSvg(WIDE_DESKTOP_SVG);
  assert.equal(res.exitCode, 1, `Expected exitCode 1 for 1300x200 desktop SVG scaled font check:\n${res.stdout}`);

  const sections = {};
  let current = '';
  for (const line of res.stdout.split('\n')) {
    const m = /^(宽屏|中等窗口|窄桌面 1020|窄桌面 960|大屏|手机)（/.exec(line);
    if (m) {
      current = m[1];
      sections[current] = [line];
    } else if (current) {
      sections[current].push(line);
    }
  }
  for (const vp of ['宽屏', '中等窗口', '窄桌面 1020', '窄桌面 960', '大屏']) {
    const text = (sections[vp] || []).join('\n');
    assert.ok(!text.includes('桌面端 SVG 横向溢出'), `Desktop SVG should be clamped without horizontal overflow in ${vp}:\n${res.stdout}`);
    assert.ok(text.includes('画的图里字号缩得太小'), `Expected scaled tiny text error in ${vp}:\n${res.stdout}`);
  }
  const mobileText = (sections['手机'] || []).join('\n');
  assert.ok(mobileText.includes('手机（390×844）：没问题'), `Expected mobile viewport to keep scroll exemption:\n${res.stdout}`);
});

test('eval/visual-eval.mjs MEASURE detects desktop .dw overflow as tooWide and triggers score() penalty and checkDryRunGate() failure', () => {
  const chrome = findChrome(process.env);
  assert.ok(chrome, 'Chrome binary is required for MEASURE browser test');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-measure-wide-'));
  const dir = path.join(tmp, 'wide-svg-test');
  try {
    fs.mkdirSync(path.join(dir, 'data', 'qa'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'topic.json'),
      JSON.stringify({ slug: 'wide-svg-test', title: '超宽 SVG 评测', learner: '初学者', scope: '测试', brief: '底稿', starters: ['问'] }),
    );
    const qa = {
      id: 'qa-wide',
      q: '超宽图评测样例',
      at: '2026-01-01T00:00:00Z',
      blocks: [
        { t: 'text', md: '展示一张 1300x200 的超宽 SVG 图表。' },
        { t: 'view', kind: 'draw', title: '超宽流程图', alt: '超宽流程图', svg: WIDE_DESKTOP_SVG },
      ],
    };
    fs.writeFileSync(path.join(dir, 'data', 'qa', 'qa-wide.json'), JSON.stringify(qa));

    const pageHtml = renderTopic(dir).replaceAll('"/_vendor/', '"' + pathToFileURL(path.join(REPO, 'vendor')).href + '/');
    const dataScript = `<script>window.__VL_DATA = ${JSON.stringify({ qa: [qa] }).replace(/</g, '\\u003c')};</script>`;
    const measureScript = `<script>setTimeout(() => { const svg = document.querySelector('#stream .dw > svg'); if (svg) svg.style.minWidth = '1022px'; const pre = document.createElement('pre'); pre.id = 'vl-measure-out'; pre.textContent = ${MEASURE}; document.body.appendChild(pre); }, 1500);</script>`;
    const htmlFile = path.join(tmp, 'index.html');
    fs.writeFileSync(
      htmlFile,
      pageHtml.replace('<div class="app"', dataScript + '\n<div class="app"').replace(/<\/html>\s*$/, measureScript + '\n</html>\n'),
    );

    const dom = execFileSync(
      chrome,
      ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--window-size=1500,950', '--virtual-time-budget=6000', '--dump-dom', 'file://' + htmlFile],
      { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'], timeout: 60000 },
    );
    const m = dom.match(/<pre id="vl-measure-out">([\s\S]*?)<\/pre>/);
    assert.ok(m, 'Expected MEASURE output in DOM');
    const measured = JSON.parse(m[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&'));
    assert.equal(measured.figs.length, 1);
    const fig = measured.figs[0];
    assert.equal(fig.tooWide, true, `Expected tooWide=true for 1300x200 SVG, got ${JSON.stringify(fig)}`);
    assert.ok(fig.dwOverflowPx > 0, `Expected dwOverflowPx > 0, got ${JSON.stringify(fig)}`);

    const evalResult = {
      id: 'wide-svg',
      answered: true,
      views: 1,
      format: { errors: [], warnings: [] },
      visual: { ok: true, failedGates: [] },
      svg: { count: 1, rendered: fig.svgs, primitives: fig.primitives, invalid: 0 },
      layout: {
        overlaps: fig.overlaps,
        outside: fig.outside,
        tooWide: measured.figs.filter((f) => f.tooWide).length,
        renderedSvgs: fig.svgs,
        primitives: fig.primitives,
        fallbackHints: fig.fallbackHints,
        figs: measured.figs,
      },
      anim: { any: true },
      check: { exit: 0, failed: false, viewports: ['宽屏', '中等窗口', '大屏', '手机'], issues: 0, newIssues: [] },
      pageErrors: [],
    };
    assert.equal(score(evalResult), 98, `Expected score() to deduct 2 points for tooWide=1, got ${score(evalResult)}`);
    const gateFailures = checkDryRunGate([evalResult], { failed: false, issues: [] });
    assert.equal(gateFailures.length, 1);
    assert.match(gateFailures[0], /图超宽\(1\)/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('validateViewBlock: rejects root SVG background styles, full-canvas white rect under opaque card, and large textless white rect while passing semantic SVGs', () => {
  const wrap = (svg) => ({ t: 'view', kind: 'draw', title: '架构对比', alt: '左右架构对比', svg });

  const whiteBgCases = [
    [
      'root style background:white',
      '<svg viewBox="0 0 720 220" style="background:white"><rect x="40" y="40" width="200" height="80" style="fill:var(--sheet);stroke:var(--rule)"/><text x="140" y="85" text-anchor="middle" font-size="16" style="fill:var(--ink)">标题</text></svg>',
      /根节点禁止设置 background/,
    ],
    [
      'root style background-color:#fff',
      '<svg viewBox="0 0 720 220" style="background-color:#fff"><rect x="40" y="40" width="200" height="80" style="fill:var(--sheet);stroke:var(--rule)"/><text x="140" y="85" text-anchor="middle" font-size="16" style="fill:var(--ink)">标题</text></svg>',
      /根节点禁止设置 background-color/,
    ],
    [
      'full-canvas white rect under opaque semantic card',
      '<svg viewBox="0 0 720 220"><rect width="100%" height="100%" fill="#ffffff"/><rect x="40" y="40" width="200" height="80" style="fill:var(--sheet);stroke:var(--rule)"/><text x="140" y="85" text-anchor="middle" font-size="16" style="fill:var(--ink)">标题</text></svg>',
      /硬编码浅色\/白色矩形/,
    ],
    [
      'large textless white rect',
      '<svg viewBox="0 0 720 220"><rect x="10" y="10" width="700" height="200" fill="white"/><rect x="40" y="40" width="200" height="80" style="fill:var(--paper);stroke:var(--rule)"/><text x="140" y="85" text-anchor="middle" font-size="16" style="fill:var(--ink)">标题</text></svg>',
      /硬编码浅色\/白色矩形/,
    ],
  ];

  for (const [name, svg, expectedRe] of whiteBgCases) {
    const res = validateViewBlock(wrap(svg));
    assert.equal(res.ok, false, `${name} should fail validateViewBlock`);
    assert.equal(res.gates.svg_highlight_contrast, false, `${name} should fail svg_highlight_contrast`);
    assert.ok(res.errors.some((e) => expectedRe.test(e)), `${name} expected ${expectedRe}, got: ${res.errors.join('; ')}`);
  }

  const validSemantic = '<svg viewBox="0 0 720 220" style="background:transparent"><rect x="20" y="20" width="680" height="180" rx="10" style="fill:var(--paper);stroke:var(--rule)"/><rect x="40" y="40" width="200" height="80" rx="8" style="fill:var(--sheet);stroke:var(--accent)"/><text x="140" y="85" text-anchor="middle" font-size="16" style="fill:var(--ink)">标题</text><line x1="240" y1="80" x2="400" y2="80" style="stroke:var(--ink-2)"/></svg>';
  const okRes = validateViewBlock(wrap(validSemantic));
  assert.equal(okRes.ok, true, okRes.errors.join('; '));
  assert.equal(okRes.gates.svg_highlight_contrast, true);
});

test('tokenizeSvg tightens tag boundaries for unescaped < in SVG math and deduplicates errors in validateViewBlock / repairAnswer', async () => {
  const makeSvg = (firstLabel) =>
    '<svg viewBox="0 0 720 220">' +
    '<!-- 注释保留 --><rect x="30" y="50" width="240" height="90" rx="10" style="fill:var(--sheet);stroke:var(--accent)"/>' +
    `<text x="150" y="100" text-anchor="middle" font-size="16" style="fill:var(--ink)">${firstLabel}</text>` +
    '<line x1="270" y1="95" x2="430" y2="95" style="stroke:var(--accent);stroke-width:2"/>' +
    '<rect x="430" y="50" width="240" height="90" rx="10" style="fill:var(--sheet);stroke:var(--rule)"/>' +
    '<text x="550" y="100" text-anchor="middle" font-size="16" style="fill:var(--ink)">信息熵 <tspan dx="2">最大点</tspan></text>' +
    '</svg>';

  const wrapAnswer = (svg) => [
    JSON.stringify({ t: 'text', md: '观察概率区间与熵的关系。' }),
    JSON.stringify({ t: 'view', kind: 'draw', title: '概率与熵', alt: '概率区间与熵的关系图', svg }),
  ].join('\n');

  // 1. 对照组（正确转义 &lt;）全量通过
  const controlSvg = makeSvg('概率 $0 &lt; p &lt; 1$');
  const controlMarkup = validateSvgMarkup(controlSvg);
  assert.equal(controlMarkup.ok, true, controlMarkup.errors.join('; '));
  assert.equal(controlMarkup.metrics.textCount, 2);
  const controlAnswer = validateAnswer(wrapAnswer(controlSvg));
  assert.equal(controlAnswer.ok, true, controlAnswer.errors.join('; '));

  // 2. 带空格不等式：$0 < p < 1$
  const spacedSvg = makeSvg('概率 $0 < p < 1$');
  const spacedMarkup = validateSvgMarkup(spacedSvg);
  assert.equal(spacedMarkup.gates.svg_forbidden_tags, true);
  assert.equal(spacedMarkup.gates.svg_text_density, true);
  assert.equal(spacedMarkup.metrics.textCount, controlMarkup.metrics.textCount);
  assert.equal(spacedMarkup.metrics.maxTextWords, controlMarkup.metrics.maxTextWords);
  assert.equal(spacedMarkup.errors.length, 1);
  assert.match(spacedMarkup.errors[0], /未转义的小于号 <.*&lt;/);

  const spacedAnswer = validateAnswer(wrapAnswer(spacedSvg));
  assert.equal(spacedAnswer.ok, false);
  assert.equal(spacedAnswer.gates.math_syntax, false);
  assert.equal(spacedAnswer.gates.svg_balanced_tags, true);
  assert.equal(spacedAnswer.gates.svg_forbidden_tags, true);
  assert.equal(spacedAnswer.gates.svg_text_density, true);
  assert.equal(spacedAnswer.errors.length, 1, `Expected single deduplicated math error, got: ${spacedAnswer.errors.join(' | ')}`);
  assert.match(spacedAnswer.errors[0], /SVG 数学公式.*未转义的小于号 <.*&lt;/);
  assert.doesNotMatch(spacedAnswer.errors[0], /<\/p>|白名单中的标签/);

  // 3. 紧凑不等式：$a<b$（不吞掉 </text>，不压入伪造 b 标签）
  const compactControl = validateSvgMarkup(makeSvg('比较 $a &lt; b$'));
  const compactSvg = makeSvg('比较 $a<b$');
  const compactMarkup = validateSvgMarkup(compactSvg);
  assert.equal(compactMarkup.gates.svg_forbidden_tags, true);
  assert.equal(compactMarkup.gates.svg_text_density, true);
  assert.equal(compactMarkup.metrics.textCount, compactControl.metrics.textCount);
  assert.equal(compactMarkup.metrics.maxTextWords, compactControl.metrics.maxTextWords);

  const compactAnswer = validateAnswer(wrapAnswer(compactSvg));
  assert.equal(compactAnswer.ok, false);
  assert.equal(compactAnswer.gates.math_syntax, false);
  assert.equal(compactAnswer.gates.svg_balanced_tags, true);
  assert.equal(compactAnswer.gates.svg_forbidden_tags, true);
  assert.equal(compactAnswer.gates.svg_text_density, true);
  assert.equal(compactAnswer.errors.length, 1, `Expected single error for $a<b$, got: ${compactAnswer.errors.join(' | ')}`);

  // 4. 连续多不等式（带空格 & 紧凑）以及 CDATA 共存
  for (const multiLabel of ['范围 $0 < a < b < 1$', '链式 $a<b<c$']) {
    const multiSvg = makeSvg(multiLabel).replace('<!-- 注释保留 -->', '<![CDATA[ok]]>');
    const multiMarkup = validateSvgMarkup(multiSvg);
    assert.equal(multiMarkup.gates.svg_forbidden_tags, true, multiLabel);
    assert.equal(multiMarkup.metrics.textCount, 2, multiLabel);
    assert.equal(multiMarkup.errors.length, 1, `${multiLabel} should deduplicate unescaped < errors`);
    const multiAnswer = validateAnswer(wrapAnswer(multiSvg));
    assert.equal(multiAnswer.gates.math_syntax, false, multiLabel);
    assert.equal(multiAnswer.gates.svg_balanced_tags, true, multiLabel);
    assert.equal(multiAnswer.gates.svg_forbidden_tags, true, multiLabel);
    assert.equal(multiAnswer.errors.length, 1, multiLabel);
  }

  // 5. 非公式文本中的未转义 <（validateSvgMath 不处理，由 validateSvgMarkup 兜底报告，不伪造标签）
  for (const plainLabel of ['阈值 score < 60', '关系 a<b']) {
    const plainSvg = makeSvg(plainLabel);
    const plainRes = validateAnswer(wrapAnswer(plainSvg));
    assert.equal(plainRes.ok, false, plainLabel);
    assert.equal(plainRes.gates.svg_balanced_tags, false, plainLabel);
    assert.equal(plainRes.gates.svg_forbidden_tags, true, plainLabel);
    assert.equal(plainRes.gates.math_syntax, true, plainLabel);
    assert.equal(plainRes.errors.length, 1, plainLabel);
    assert.match(plainRes.errors[0], /SVG 文本包含未转义的小于号 <.*&lt;/);
  }

  // 6. 真实非法标签与真实标签失衡依然严格拦截（含与公式未转义 < 共存场景）
  const realForbiddenSvg = makeSvg('<p>hi</p>');
  const realForbiddenRes = validateAnswer(wrapAnswer(realForbiddenSvg));
  assert.equal(realForbiddenRes.ok, false);
  assert.equal(realForbiddenRes.gates.svg_forbidden_tags, false);
  assert.ok(realForbiddenRes.errors.some((e) => e.includes('不在白名单中的标签') && e.includes('p')));

  const unclosedGroupSvg = makeSvg('正常').replace('<line ', '<g><line ');
  const unclosedGroupRes = validateAnswer(wrapAnswer(unclosedGroupSvg));
  assert.equal(unclosedGroupRes.ok, false);
  assert.equal(unclosedGroupRes.gates.svg_balanced_tags, false);
  assert.ok(unclosedGroupRes.errors.some((e) => e.includes('</g>')), `Expected </g> error, got: ${unclosedGroupRes.errors.join(' | ')}`);

  const mixedMathAndUnclosedSvg = spacedSvg.replace('<line ', '<g><line ');
  const mixedRes = validateAnswer(wrapAnswer(mixedMathAndUnclosedSvg));
  assert.equal(mixedRes.ok, false);
  assert.equal(mixedRes.gates.math_syntax, false);
  assert.equal(mixedRes.gates.svg_balanced_tags, false);
  assert.ok(mixedRes.errors.some((e) => e.includes('</g>')), `Expected </g> error, got: ${mixedRes.errors.join(' | ')}`);
  assert.ok(mixedRes.errors.some((e) => e.includes('SVG 数学公式') && e.includes('&lt;')));
  assert.ok(!mixedRes.errors.some((e) => e.includes('SVG 文本包含未转义的小于号 <')));

  // 7. repairAnswer 透传验证：【没通过的校验】仅含精准 &lt; 提示，无伪造 </p> 或白名单标签 p 报错
  const capturedPrompts = [];
  const fixedView = { t: 'view', kind: 'draw', title: '概率与熵', alt: '概率区间与熵的关系图', svg: controlSvg };
  const repairRes = await repairAnswer({
    text: wrapAnswer(spacedSvg),
    question: '为什么 0 < p < 1 时熵最大？',
    run: async (prompt) => {
      capturedPrompts.push(prompt);
      return { text: JSON.stringify(fixedView) };
    },
  });
  assert.equal(repairRes.repaired, 1);
  assert.equal(repairRes.validation.ok, true, repairRes.validation.errors.join('; '));
  assert.equal(capturedPrompts.length, 1);
  const failedChecksSection = capturedPrompts[0].split('【没通过的校验】')[1].split('要求：')[0];
  assert.match(failedChecksSection, /1\.\s.*SVG 数学公式.*未转义的小于号 <.*&lt;/);
  assert.doesNotMatch(failedChecksSection, /\n2\./, `Expected only 1 error item in repair prompt, got:\n${failedChecksSection}`);
  assert.doesNotMatch(failedChecksSection, /<\/p>|不在白名单中的标签|标签不匹配/);
});

test('validateViewBlock Gate 0b: handles affine matrix determinant scaling, path/polygon backdrops, thin paths, and CSS named colors', () => {
  const wrap = (svg) => ({ t: 'view', kind: 'draw', title: '暗色画布回归', alt: '暗色画布门禁回归测试', svg });

  const rejectCases = [
    [
      'scale(3) white rect covering full canvas (local area 11.2% -> scaled 100%)',
      '<svg viewBox="0 0 720 220"><rect transform="scale(3)" x="0" y="0" width="240" height="74" fill="#ffffff"/><rect x="40" y="40" width="200" height="80" style="fill:var(--sheet);stroke:var(--rule)"/><text x="140" y="85" text-anchor="middle" font-size="16" style="fill:var(--ink)">标题</text><line x1="240" y1="80" x2="400" y2="80" style="stroke:var(--ink-2)"/></svg>',
      /硬编码浅色\/白色矩形/,
    ],
    [
      'full-canvas white <path> backdrop',
      '<svg viewBox="0 0 720 220"><path d="M0 0 H720 V220 H0 Z" fill="#ffffff"/><rect x="40" y="40" width="200" height="80" style="fill:var(--sheet);stroke:var(--rule)"/><text x="140" y="85" text-anchor="middle" font-size="16" style="fill:var(--ink)">标题</text></svg>',
      /硬编码浅色\/白色路径/,
    ],
    [
      'full-canvas white <polygon> backdrop',
      '<svg viewBox="0 0 720 220"><polygon points="0,0 720,0 720,220 0,220" fill="#ffffff"/><rect x="40" y="40" width="200" height="80" style="fill:var(--sheet);stroke:var(--rule)"/><text x="140" y="85" text-anchor="middle" font-size="16" style="fill:var(--ink)">标题</text></svg>',
      /硬编码浅色\/白色多边形/,
    ],
    [
      'wheat rect covering 55% of canvas (20%-59% range via CSS_NAMED_COLORS)',
      '<svg viewBox="0 0 720 220"><rect x="300" y="1" width="400" height="218" fill="wheat"/><rect x="40" y="40" width="200" height="80" style="fill:var(--sheet);stroke:var(--rule)"/><text x="140" y="85" text-anchor="middle" font-size="16" style="fill:var(--ink)">标题</text><line x1="240" y1="80" x2="290" y2="80" style="stroke:var(--ink-2)"/></svg>',
      /硬编码浅色\/白色矩形.*wheat/,
    ],
    [
      'lemonchiffon rect covering 37% of canvas (20%-59% range via CSS_NAMED_COLORS)',
      '<svg viewBox="0 0 720 220"><rect x="420" y="1" width="270" height="218" fill="lemonchiffon"/><rect x="40" y="40" width="200" height="80" style="fill:var(--sheet);stroke:var(--rule)"/><text x="140" y="85" text-anchor="middle" font-size="16" style="fill:var(--ink)">标题</text><line x1="240" y1="80" x2="400" y2="80" style="stroke:var(--ink-2)"/></svg>',
      /硬编码浅色\/白色矩形.*lemonchiffon/,
    ],
  ];

  for (const [name, svg, expectedRe] of rejectCases) {
    const res = validateViewBlock(wrap(svg));
    assert.equal(res.ok, false, `${name} should fail validateViewBlock`);
    assert.equal(res.gates.svg_highlight_contrast, false, `${name} should fail svg_highlight_contrast`);
    assert.ok(res.errors.some((e) => expectedRe.test(e)), `${name} expected ${expectedRe}, got: ${res.errors.join('; ')}`);
  }

  const allowCases = [
    [
      'scale(0.1) white rect shrunk to 1% area should not be falsely flagged',
      '<svg viewBox="0 0 720 220"><rect transform="scale(0.1)" x="0" y="0" width="720" height="220" fill="#ffffff"/><rect x="120" y="60" width="200" height="80" style="fill:var(--sheet);stroke:var(--rule)"/><text x="220" y="105" text-anchor="middle" font-size="16" style="fill:var(--ink)">标题</text><line x1="320" y1="100" x2="480" y2="100" style="stroke:var(--ink-2)"/></svg>',
    ],
    [
      'degenerate scale(0) white rect has 0 effective area and must not fall back to det=1',
      '<svg viewBox="0 0 720 220"><rect transform="scale(0)" x="0" y="0" width="720" height="220" fill="#ffffff"/><rect x="120" y="60" width="200" height="80" style="fill:var(--sheet);stroke:var(--rule)"/><text x="220" y="105" text-anchor="middle" font-size="16" style="fill:var(--ink)">标题</text><line x1="320" y1="100" x2="480" y2="100" style="stroke:var(--ink-2)"/></svg>',
    ],
    [
      'thin diagonal white <path> with 100% bbox but < 5% shoelace area should not be falsely flagged',
      '<svg viewBox="0 0 720 220"><path d="M0 0 L720 210 L720 220 L0 10 Z" fill="#ffffff"/><rect x="40" y="110" width="200" height="80" style="fill:var(--sheet);stroke:var(--rule)"/><text x="140" y="155" text-anchor="middle" font-size="16" style="fill:var(--ink)">标题</text></svg>',
    ],
    [
      'full-canvas white <path> with low fill-opacity (< 0.5) should remain allowed',
      '<svg viewBox="0 0 720 220"><path d="M0 0 H720 V220 H0 Z" fill="#ffffff" fill-opacity="0.2"/><rect x="40" y="40" width="200" height="80" style="fill:var(--sheet);stroke:var(--rule)"/><text x="140" y="85" text-anchor="middle" font-size="16" style="fill:var(--ink)">标题</text></svg>',
    ],
    [
      'full-canvas <polygon> with fill="none" should remain allowed',
      '<svg viewBox="0 0 720 220"><polygon points="0,0 720,0 720,220 0,220" fill="none" style="stroke:var(--rule)"/><rect x="40" y="40" width="200" height="80" style="fill:var(--sheet);stroke:var(--rule)"/><text x="140" y="85" text-anchor="middle" font-size="16" style="fill:var(--ink)">标题</text></svg>',
    ],
  ];

  for (const [name, svg] of allowCases) {
    const res = validateViewBlock(wrap(svg));
    assert.equal(res.ok, true, `${name} should pass, got: ${res.errors.join('; ')}`);
    assert.equal(res.gates.svg_highlight_contrast, true, `${name} should pass svg_highlight_contrast`);
  }
});

test('tokenizeSvg enforces strict XML 1.0 start-tag and attribute validation with non-swallowing recovery', async () => {
  const wrapAnswer = (svg) => [
    JSON.stringify({ t: 'text', md: '对比 rebase 与 merge 的提交历史结构。' }),
    JSON.stringify({ t: 'view', kind: 'draw', title: 'Rebase vs Merge', alt: '分支提交历史对比图', svg }),
  ].join('\n');

  const validSvg =
    '<svg viewBox="0 0 720 220" xmlns:xlink="http://www.w3.org/1999/xlink">' +
    '<defs><marker id="arr" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M0 0 L10 5 L0 10 Z" style="fill:var(--accent)"/></marker><path id="arc" d="M40 195 Q360 185 680 195"/></defs>' +
    '<rect x="30" y="50" width="220" height="90" rx="10" data-node="main" style="fill:var(--sheet);stroke:var(--accent)"/>' +
    '<text x="140" y="100" text-anchor="middle" font-size="16" font-family="\'JetBrains Mono\', sans-serif" style="fill:var(--ink)">主干提交</text>' +
    '<line x1="250" y1="95" x2="430" y2="95" stroke-dasharray="5 4" marker-end="url(#arr)" style="stroke:var(--accent);stroke-width:2"/>' +
    '<circle cx="480" cy="95" r="24" style=\'fill:var(--sheet);stroke:var(--accent);stroke-dasharray:5 4\'/>' +
    '<text x="480" y="145" text-anchor="middle" font-size="15" font-family=\'"JetBrains Mono", sans-serif\' data-expr="a > b" data-label="a &lt; b &amp; c" style="fill:var(--ink)">特性分支</text>' +
    '<text font-size="12" style="fill:var(--ink-2)"><textPath xlink:href="#arc">提交演进</textPath></text>' +
    '</svg>';

  // 1. 合法混合引号、命名空间属性、连字符属性、实体及属性内 '>' 全部通过
  const validMarkup = validateSvgMarkup(validSvg);
  assert.equal(validMarkup.ok, true, validMarkup.errors.join('; '));
  assert.equal(validMarkup.gates.svg_balanced_tags, true);
  assert.equal(validMarkup.gates.svg_forbidden_tags, true);

  // 2. 复现 git-rebase-merge 嵌套单引号畸形属性：validateSvgMarkup / validateAnswer 拦截且 repairAnswer 触发修图
  const nestedQuoteSvg = validSvg.replace(
    '<circle cx="480" cy="95" r="24" style=\'fill:var(--sheet);stroke:var(--accent);stroke-dasharray:5 4\'/>',
    '<circle cx="480" cy="95" r="24" style=\'fill:var(--sheet);stroke:var(--accent);stroke-dasharray=\'5 4\'/>',
  );
  const nestedMarkup = validateSvgMarkup(nestedQuoteSvg);
  assert.equal(nestedMarkup.ok, false);
  assert.equal(nestedMarkup.gates.svg_balanced_tags, false);
  assert.ok(nestedMarkup.errors.some((e) => e.includes('<circle>') && /引号|属性/.test(e)), nestedMarkup.errors.join(' | '));

  const nestedAnswer = validateAnswer(wrapAnswer(nestedQuoteSvg));
  assert.equal(nestedAnswer.ok, false);
  assert.equal(nestedAnswer.gates.svg_balanced_tags, false);

  const repairPrompts = [];
  const repairRes = await repairAnswer({
    text: wrapAnswer(nestedQuoteSvg),
    question: 'git rebase 和 merge 有什么区别？',
    run: async (prompt) => {
      repairPrompts.push(prompt);
      return { text: JSON.stringify({ t: 'view', kind: 'draw', title: 'Rebase vs Merge', alt: '分支提交历史对比图', svg: validSvg }) };
    },
  });
  assert.equal(repairRes.repaired, 1);
  assert.equal(repairRes.validation.ok, true, repairRes.validation.errors.join('; '));
  assert.equal(repairPrompts.length, 1);
  assert.match(repairPrompts[0], /<circle>/);

  // 3. 两个同类畸形标签夹带 <text>、<rect> 与 <script></script>：不吞没后续标签，同时触发 svg_balanced_tags=false 与 svg_forbidden_tags=false
  const sandwichedSvg =
    '<svg viewBox="0 0 720 220">' +
    '<circle cx="100" cy="95" r="20" style=\'fill:none;stroke-dasharray=\'5 4\'/>' +
    '<rect x="180" y="55" width="200" height="80" rx="8" style="fill:var(--sheet);stroke:var(--accent)"/>' +
    '<text x="280" y="100" text-anchor="middle" font-size="16" style="fill:var(--ink)">中间节点</text>' +
    '<script></script>' +
    '<circle cx="520" cy="95" r="20" style=\'fill:none;stroke-dasharray=\'5 4\'/>' +
    '<text x="520" y="145" text-anchor="middle" font-size="15" style="fill:var(--ink)">尾节点</text>' +
    '</svg>';
  const sandwichedRes = validateSvgMarkup(sandwichedSvg);
  assert.equal(sandwichedRes.ok, false);
  assert.equal(sandwichedRes.gates.svg_balanced_tags, false);
  assert.equal(sandwichedRes.gates.svg_forbidden_tags, false);
  assert.equal(sandwichedRes.metrics.textCount, 2, 'intermediate <text> must not be swallowed');
  assert.ok(sandwichedRes.metrics.primitiveCount >= 1, 'intermediate <rect> primitive must not be swallowed');

  // 4. 悬空未闭合引号（带 /> 与不带 />）：不吞没后续 <text> 与 <script>
  const unclosedQuoteCases = [
    '<svg viewBox="0 0 720 220"><circle cx="100" cy="95" r="20" style="fill:none/><text x="260" y="100" font-size="16" style="fill:var(--ink)">可见文本</text><script></script></svg>',
    '<svg viewBox="0 0 720 220"><circle cx="100" cy="95" r="20" style="fill:none<text x="260" y="100" font-size="16" style="fill:var(--ink)">可见文本</text><script></script></svg>',
  ];
  for (const svg of unclosedQuoteCases) {
    const res = validateSvgMarkup(svg);
    assert.equal(res.ok, false, svg);
    assert.equal(res.gates.svg_balanced_tags, false, svg);
    assert.equal(res.gates.svg_forbidden_tags, false, `must still detect <script> after unclosed quote: ${svg}`);
    assert.equal(res.metrics.textCount, 1, `must not swallow <text> after unclosed quote: ${svg}`);
  }

  // 5. 其余 XML 1.0 畸形属性写法全部严格拦截
  const malformedCases = [
    ['unquoted attribute value', '<rect x=30 y="50" width="220" height="90" style="fill:var(--sheet);stroke:var(--accent)"/>', /引号/],
    ['bare attribute token without =', '<rect disabled x="30" y="50" width="220" height="90" style="fill:var(--sheet);stroke:var(--accent)"/>', /缺少 '='/],
    ['missing whitespace between attributes', '<rect x="30"y="50" width="220" height="90" style="fill:var(--sheet);stroke:var(--accent)"/>', /缺少空白/],
    ['duplicate attribute name', '<rect x="30" x="40" y="50" width="220" height="90" style="fill:var(--sheet);stroke:var(--accent)"/>', /重复声明属性 'x'/],
    ['bare < inside attribute value', '<rect x="30" y="50" width="220" height="90" data-label="a<b" style="fill:var(--sheet);stroke:var(--accent)"/>', /包含非法字符 '<'/],
    ['malformed self-closing slash with space', '<rect x="30" y="50" width="220" height="90" style="fill:var(--sheet);stroke:var(--accent)" / >', /自闭合写法错误/],
    ['malformed self-closing slash with trailing char', '<rect x="30" y="50" width="220" height="90" style="fill:var(--sheet);stroke:var(--accent)" /x>', /自闭合写法错误/],
  ];
  for (const [name, badRect, expectedRe] of malformedCases) {
    const svg =
      '<svg viewBox="0 0 720 220">' +
      badRect +
      '<text x="140" y="100" text-anchor="middle" font-size="16" style="fill:var(--ink)">标题</text>' +
      '<line x1="250" y1="95" x2="430" y2="95" style="stroke:var(--accent)"/>' +
      '</svg>';
    const res = validateSvgMarkup(svg);
    assert.equal(res.ok, false, `${name} should fail validateSvgMarkup`);
    assert.equal(res.gates.svg_balanced_tags, false, `${name} should fail svg_balanced_tags`);
    assert.ok(res.errors.some((e) => e.includes('<rect>') && expectedRe.test(e)), `${name}: expected ${expectedRe}, got: ${res.errors.join(' | ')}`);
  }

  // 6. parseSvgAttributes 与严格 XML 属性解析对齐
  const parsedValid = parseSvgAttributes(' x = "10" y=\'20\' xlink:href="#arr" font-family="\'JetBrains Mono\', sans-serif" data-step="1-2" ');
  assert.deepEqual(parsedValid, [
    { name: 'x', lower: 'x', value: '10' },
    { name: 'y', lower: 'y', value: '20' },
    { name: 'xlink:href', lower: 'xlink:href', value: '#arr' },
    { name: 'font-family', lower: 'font-family', value: "'JetBrains Mono', sans-serif" },
    { name: 'data-step', lower: 'data-step', value: '1-2' },
  ]);
  const parsedMalformed = parseSvgAttributes('x="10" style=\'fill:none;stroke-dasharray=\'5 4\'');
  assert.deepEqual(parsedMalformed, [
    { name: 'x', lower: 'x', value: '10' },
    { name: 'style', lower: 'style', value: 'fill:none;stroke-dasharray=' },
  ]);
  assert.deepEqual(parseSvgAttributes('x=10 disabled'), []);
});
