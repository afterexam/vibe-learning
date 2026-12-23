import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  QUALITY_GATES,
  MAX_WORDS_PER_TEXT,
  MAX_TOTAL_WORDS,
  MAX_DATA_SAY_TOTAL_WORDS,
  validateAnswer,
  validateSvgMarkup,
  validateBlocks,
  buildRepairPrompt,
  summarizeTelemetry,
  telemetryFilePath,
} from '../visual-validator.mjs';
import { checkTopic } from '../render.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVE = path.join(REPO, 'serve.mjs');
const CHECK = path.join(REPO, 'check.mjs');

const VALID_SVG =
  '<svg viewBox="0 0 720 220">' +
  '<rect x="30" y="60" width="220" height="80" rx="10" style="fill:var(--accent-soft);stroke:var(--accent)"/>' +
  '<text x="140" y="106" text-anchor="middle" font-size="16">浏览器</text>' +
  '<line x1="250" y1="100" x2="460" y2="100" style="stroke:var(--accent);stroke-width:2"/>' +
  '<rect x="460" y="60" width="220" height="80" rx="10" style="fill:var(--sheet);stroke:var(--ink-3)"/>' +
  '<text x="570" y="106" text-anchor="middle" font-size="16">服务器</text>' +
  '</svg>';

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
  // Single <text> with 50 Chinese characters (25 words > MAX_WORDS_PER_TEXT)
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
    rCjk.errors.some((e) => e.includes(fiftyCjk.slice(0, 12)) && e.includes(`上限 ${MAX_WORDS_PER_TEXT} 词`)),
    `Expected preview and new limit in errors, got: ${rCjk.errors.join('; ')}`,
  );

  // Stacked data-say prose in a steps SVG (each <text> <= 8 words, has connector, but dataSayWords > MAX_DATA_SAY_TOTAL_WORDS)
  const stackedSaySvg =
    '<svg viewBox="0 0 720 320">' +
    '<rect x="30" y="30" width="120" height="50"/>' +
    '<line x1="150" y1="55" x2="260" y2="55"/>' +
    '<rect x="260" y="30" width="120" height="50"/>' +
    [1, 2, 3].map((step) =>
      `<g data-say="${step}">` +
      `<text x="30" y="${120 + step * 50}">step${step} alpha beta gamma delta epsilon</text>` +
      `<text x="30" y="${138 + step * 50}">step${step} zeta eta theta iota kappa</text>` +
      `<text x="30" y="${156 + step * 50}">step${step} lambda mu nu xi omicron</text>` +
      '</g>',
    ).join('') +
    '</svg>';
  const rSay = validateSvgMarkup(stackedSaySvg, {
    steps: [{ say: '第一步' }, { say: '第二步' }, { say: '第三步' }],
  });
  assert.equal(rSay.ok, false);
  assert.equal(rSay.gates.svg_text_density, false);
  assert.ok(rSay.metrics.dataSayWords > MAX_DATA_SAY_TOTAL_WORDS);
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
  assert.ok(rTotal.metrics.totalWords > MAX_TOTAL_WORDS);
  assert.ok(rTotal.metrics.maxTextWords <= MAX_WORDS_PER_TEXT);
  assert.ok(
    rTotal.errors.some((e) => e.includes('总文字量过大') && e.includes(`上限 ${MAX_TOTAL_WORDS} 词`)),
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
    '<text x="450" y="105" text-anchor="middle">输出层</text>' +
    '<text x="450" y="128" text-anchor="middle">分类预测</text>' +
    '</svg>';
  const circleRes = validateSvgMarkup(circleSvg);
  assert.equal(circleRes.ok, true, `Expected circle diagram to pass, got: ${circleRes.errors.join('; ')}`);
  assert.equal(circleRes.metrics.nonRectShapeCount, 2);
  assert.equal(circleRes.metrics.hasStructuralEncoding, true);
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
  assert.ok(prompt.includes('12–15 个汉字'));
  assert.ok(prompt.includes('line/polyline/path'));
  assert.ok(prompt.includes('circle/ellipse/polygon'));
  assert.ok(prompt.includes('嵌套'));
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

// ============================================================================
// 3. Headless Chrome browser SVG geometry tests via check.mjs
// ============================================================================

function runCheckOnSvg(svgMarkup) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-check-svg-'));
  const dir = path.join(tmp, 'svg-test');
  fs.mkdirSync(path.join(dir, 'data', 'qa'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'topic.json'),
    JSON.stringify({ slug: 'svg-test', title: 'SVG 检查测试', learner: '初学者', scope: '测试', brief: '底稿', starters: ['问'] }),
  );
  fs.writeFileSync(
    path.join(dir, 'data', 'qa', 'qa-svg.json'),
    JSON.stringify({
      id: 'qa-svg',
      q: 'SVG 几何检查样例',
      at: '2026-01-01T00:00:00Z',
      blocks: [
        { t: 'text', md: '检查 SVG 边界和文字重叠。' },
        { t: 'view', kind: 'draw', title: '几何样例', alt: '几何样例', svg: svgMarkup },
      ],
    }),
  );
  try {
    const out = execFileSync(process.execPath, [CHECK, dir], { encoding: 'utf8', timeout: 120000 });
    return { exitCode: 0, stdout: out };
  } catch (e) {
    return { exitCode: e.status ?? 1, stdout: String(e.stdout || ''), stderr: String(e.stderr || '') };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// 页面画图时会自动扩开 viewBox（fitSvgViewBox）、把同页重叠的字往下挪（resolveTextCollisions），
// 所以浏览器里不该再看到这两类问题；作者写错的原始 SVG 由上面的 visual-validator 门禁在服务端拦。
test('rendered page auto-fits <text> clipped by viewBox (no clip error after render)', () => {
  const clippedSvg =
    '<svg viewBox="0 0 300 120">' +
    '<rect x="10" y="20" width="280" height="80" rx="8" style="fill:var(--accent-soft);stroke:var(--accent)"/>' +
    '<text x="275" y="66" font-size="18">这段文字明显超出了右侧 viewBox 边界</text>' +
    '</svg>';
  const res = runCheckOnSvg(clippedSvg);
  assert.ok(!res.stdout.includes('SVG 文字超出 viewBox'), `viewBox was not auto-fitted:\n${res.stdout}`);
  assert.ok(!res.stdout.includes('SVG 文字超出图框'), `Clipped text still overflows the figure:\n${res.stdout}`);
  assert.ok(res.stdout.includes('宽屏（1500×900）：没问题'), `Expected wide viewport to pass:\n${res.stdout}`);
});

test('rendered page nudges overlapping sibling <text> apart (no overlap error after render)', () => {
  const overlappingSvg =
    '<svg viewBox="0 0 400 140">' +
    '<rect x="20" y="20" width="360" height="100" rx="8" style="fill:var(--accent-soft);stroke:var(--accent)"/>' +
    '<text x="120" y="70" font-size="18">第一段重叠标签</text>' +
    '<text x="125" y="72" font-size="18">第二段重叠标签</text>' +
    '</svg>';
  const res = runCheckOnSvg(overlappingSvg);
  assert.ok(!res.stdout.includes('SVG 文字重叠'), `Overlapping text was not separated:\n${res.stdout}`);
  assert.ok(res.stdout.includes('宽屏（1500×900）：没问题'), `Expected wide viewport to pass:\n${res.stdout}`);
});

test('check.mjs reports zero SVG geometry errors on valid SVG fixture', () => {
  const res = runCheckOnSvg(VALID_SVG);
  assert.ok(!res.stdout.includes('SVG 文字超出 viewBox'), `Unexpected viewBox clip error:\n${res.stdout}`);
  assert.ok(!res.stdout.includes('SVG 文字超出图框'), `Unexpected container overflow error:\n${res.stdout}`);
  assert.ok(!res.stdout.includes('SVG 文字重叠'), `Unexpected overlap error:\n${res.stdout}`);
  // Desktop viewports should pass cleanly
  assert.ok(res.stdout.includes('宽屏（1500×900）：没问题'), `Expected wide viewport to pass:\n${res.stdout}`);
  assert.ok(res.stdout.includes('中等窗口（1143×1000）：没问题'), `Expected medium viewport to pass:\n${res.stdout}`);
  assert.ok(res.stdout.includes('大屏（2048×1100）：没问题'), `Expected large viewport to pass:\n${res.stdout}`);
});
