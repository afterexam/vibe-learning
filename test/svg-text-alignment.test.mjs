import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  QUALITY_GATES,
  QUALITY_GATE_HINTS,
  validateSvgMarkup,
  validateBlocks,
  validateAnswer,
  buildRepairPrompt,
} from '../visual-validator.mjs';
import { MEASURE, score, checkDryRunGate, summaryMd } from '../eval/visual-eval.mjs';
import { renderTopic } from '../render.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VENDOR = path.join(REPO, 'vendor');
const CHROME = process.env.CHROME || [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].find((p) => fs.existsSync(p));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

async function withCdpPage(url, fn) {
  const cdpPort = await getFreePort();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-align-cdp-'));
  const chromeProc = spawn(CHROME, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${userDataDir}`,
    '--window-size=1280,900',
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });

  let chromeStderr = '';
  chromeProc.stderr?.on('data', (chunk) => {
    chromeStderr = (chromeStderr + chunk.toString('utf8')).slice(-4096);
  });
  let chromeExit = null;
  chromeProc.once('exit', (code, signal) => { chromeExit = { code, signal }; });

  let ws = null;
  try {
    const deadline = Date.now() + 30000;
    let wsUrl = null;
    while (Date.now() < deadline) {
      if (chromeExit) throw new Error(`Chrome exited early (${JSON.stringify(chromeExit)}): ${chromeStderr}`);
      try {
        const res = await fetch(`http://127.0.0.1:${cdpPort}/json`, { signal: AbortSignal.timeout(2000) });
        if (res.ok) {
          const tabs = await res.json();
          const page = Array.isArray(tabs)
            ? tabs.find((t) => t && t.type === 'page' && typeof t.webSocketDebuggerUrl === 'string' && t.webSocketDebuggerUrl)
            : null;
          if (page) { wsUrl = page.webSocketDebuggerUrl; break; }
        }
      } catch { /* retry */ }
      await sleep(120);
    }
    if (!wsUrl) throw new Error(`Timed out waiting for Chrome CDP\n${chromeStderr}`);

    ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });

    let seq = 0;
    const pending = new Map();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    });
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
    const evaluate = async (expression) => {
      const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) {
        throw new Error('Page eval error: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
      }
      return r.result?.value;
    };

    await send('Page.enable');
    await send('Runtime.enable');
    await send('Page.navigate', { url });
    await sleep(600);
    return await fn({ evaluate, send });
  } finally {
    try { ws?.close(); } catch { /* ignore */ }
    try { chromeProc.kill('SIGTERM'); } catch { /* ignore */ }
    await new Promise((resolve) => {
      if (chromeExit) return resolve();
      const t = setTimeout(() => { try { chromeProc.kill('SIGKILL'); } catch { /* ignore */ } resolve(); }, 3000);
      chromeProc.once('exit', () => { clearTimeout(t); resolve(); });
    });
    for (let i = 0; i < 5; i++) {
      try { fs.rmSync(userDataDir, { recursive: true, force: true }); break; } catch { await sleep(100); }
    }
  }
}

test('Layer 1: answer-spec.md and answer-repair.mjs document text-anchor="middle" and <tspan dy> x rules', () => {
  const spec = fs.readFileSync(path.join(REPO, 'answer-spec.md'), 'utf8');
  const repair = fs.readFileSync(path.join(REPO, 'answer-repair.mjs'), 'utf8');

  assert.ok(spec.includes('text-anchor="middle"'), 'answer-spec.md must require text-anchor="middle"');
  assert.ok(spec.includes('<tspan dy'), 'answer-spec.md must mention <tspan dy>');
  assert.ok(repair.includes('text-anchor="middle"'), 'answer-repair.mjs must require text-anchor="middle"');
  assert.ok(repair.includes('<tspan dy="...">'), 'answer-repair.mjs must mention <tspan dy="..."> x rule');
});

test('Layer 2: visual-validator.mjs svg_text_alignment catches missing text-anchor and <tspan dy> missing x while allowing valid layouts', () => {
  assert.ok(QUALITY_GATES.includes('svg_text_alignment'));
  assert.ok(QUALITY_GATE_HINTS.svg_text_alignment);

  // 1. Repro A: Rect center missing text-anchor="middle" ("57.5万站" right-overflowing card)
  const centerMissingAnchorSvg =
    '<svg viewBox="0 0 720 220">' +
    '<rect x="40" y="30" width="200" height="120" rx="10" style="fill:var(--paper);stroke:var(--rule)"/>' +
    '<text x="140" y="96" font-size="24" font-weight="bold" style="fill:var(--ink)">57.5万站</text>' +
    '<line x1="240" y1="90" x2="360" y2="90" style="stroke:var(--ink-2)"/>' +
    '<circle cx="420" cy="90" r="36" style="fill:var(--accent-soft);stroke:var(--accent)"/>' +
    '<text x="420" y="95" text-anchor="middle" font-size="14" style="fill:var(--ink)">影响范围</text>' +
    '</svg>';
  const rCenter = validateSvgMarkup(centerMissingAnchorSvg);
  assert.equal(rCenter.ok, false, 'Rect center missing text-anchor="middle" must fail');
  assert.equal(rCenter.gates.svg_text_alignment, false);
  assert.ok(rCenter.metrics.alignmentIssues >= 1);
  assert.match(rCenter.errors.join('\n'), /text-anchor="middle"/);

  // Validate full answer + repair prompt guidance
  const rawAns = [
    JSON.stringify({ t: 'text', md: '影响约 57.5 万个站点。' }),
    JSON.stringify({ t: 'view', kind: 'draw', title: '影响规模', alt: '数据卡', svg: centerMissingAnchorSvg }),
  ].join('\n');
  const ansRes = validateAnswer(rawAns);
  assert.equal(ansRes.ok, false);
  assert.equal(ansRes.gates.svg_text_alignment, false);
  const prompt = buildRepairPrompt('原提示词', rawAns, ansRes);
  assert.match(prompt, /svg_text_alignment/);
  assert.match(prompt, /text-anchor="middle"/);

  // 2. Repro B: Multi-line <tspan dy="20"> missing x
  const tspanMissingXSvg =
    '<svg viewBox="0 0 720 220">' +
    '<rect x="40" y="30" width="240" height="120" rx="10" style="fill:var(--paper);stroke:var(--rule)"/>' +
    '<text x="160" y="75" text-anchor="middle" font-size="16" style="fill:var(--ink)">' +
    '<tspan x="160">57.5万站</tspan>' +
    '<tspan dy="24">受此波影响</tspan>' +
    '</text>' +
    '<line x1="280" y1="90" x2="380" y2="90" style="stroke:var(--ink-2)"/>' +
    '</svg>';
  const rTspan = validateSvgMarkup(tspanMissingXSvg);
  assert.equal(rTspan.ok, false, '<tspan dy> missing x must fail');
  assert.equal(rTspan.gates.svg_text_alignment, false);
  assert.match(rTspan.errors.join('\n'), /缺少 x 坐标/);

  // 3. Valid centered text WITH text-anchor="middle" and <tspan x="..." dy="24"> passes
  const validCenteredSvg =
    '<svg viewBox="0 0 720 220">' +
    '<rect x="40" y="30" width="200" height="120" rx="10" style="fill:var(--paper);stroke:var(--rule)"/>' +
    '<text x="140" y="82" text-anchor="middle" font-size="22" font-weight="bold" style="fill:var(--ink)">' +
    '<tspan x="140">57.5万站</tspan>' +
    '<tspan x="140" dy="26" font-size="14" font-weight="normal">受此波影响</tspan>' +
    '</text>' +
    '<line x1="240" y1="90" x2="360" y2="90" style="stroke:var(--ink-2)"/>' +
    '</svg>';
  const rValid = validateSvgMarkup(validCenteredSvg);
  assert.equal(rValid.ok, true, `Valid centered SVG should pass: ${rValid.errors.join('; ')}`);
  assert.equal(rValid.gates.svg_text_alignment, true);
  assert.equal(rValid.metrics.alignmentIssues, 0);

  // 4. Valid left-aligned card title (like answer-spec.md examples) must NOT false-positive
  const validLeftAlignedSvg =
    '<svg viewBox="0 0 720 220">' +
    '<rect x="20" y="16" width="325" height="188" rx="10" style="fill:var(--paper);stroke:var(--rule)"/>' +
    '<text x="38" y="44" font-size="16" font-weight="bold" style="fill:var(--ok)">缓存命中（快）</text>' +
    '<line x1="60" y1="100" x2="220" y2="100" style="stroke:var(--ink-2)"/>' +
    '</svg>';
  const rLeft = validateSvgMarkup(validLeftAlignedSvg);
  assert.equal(rLeft.ok, true, `Left-aligned title should pass: ${rLeft.errors.join('; ')}`);
  assert.equal(rLeft.gates.svg_text_alignment, true);

  // 5. Inherited text-anchor="middle" from parent <g> passes
  const inheritedAnchorSvg =
    '<svg viewBox="0 0 720 220">' +
    '<g text-anchor="middle">' +
    '<rect x="40" y="30" width="200" height="120" rx="10" style="fill:var(--paper);stroke:var(--rule)"/>' +
    '<text x="140" y="96" font-size="24" font-weight="bold" style="fill:var(--ink)">57.5万站</text>' +
    '</g>' +
    '<line x1="240" y1="90" x2="360" y2="90" style="stroke:var(--ink-2)"/>' +
    '</svg>';
  const rInherited = validateSvgMarkup(inheritedAnchorSvg);
  assert.equal(rInherited.ok, true, `Inherited text-anchor="middle" should pass: ${rInherited.errors.join('; ')}`);

  // 6. Inline superscript <tspan dy="-6">2</tspan><tspan dy="6"> 与 </tspan> must NOT trigger Rule A
  const superscriptSvg =
    '<svg viewBox="0 0 720 160">' +
    '<rect x="20" y="20" width="260" height="100" rx="8" style="fill:var(--paper);stroke:var(--rule)"/>' +
    '<text x="40" y="70" font-size="16" style="fill:var(--ink)">x<tspan dy="-6">2</tspan><tspan dy="6"> 增长曲线</tspan></text>' +
    '<line x1="280" y1="70" x2="380" y2="70" style="stroke:var(--ink-2)"/>' +
    '</svg>';
  const rSup = validateSvgMarkup(superscriptSvg);
  assert.equal(rSup.ok, true, `Inline superscript should pass: ${rSup.errors.join('; ')}`);
  assert.equal(rSup.gates.svg_text_alignment, true);
});

test('Layer 2b: visual-validator.mjs svg_text_alignment Rule D catches static text overlap while allowing valid spacing, exclusive steps, and guardrails', () => {
  assert.equal(QUALITY_GATES.length, 14, 'QUALITY_GATES must remain 14 gates');
  assert.match(QUALITY_GATE_HINTS.svg_text_alignment, /1\.5 \* fontSize/);

  const wrapView = (svg) => [
    { t: 'text', md: '示例讲解。' },
    { t: 'view', kind: 'draw', title: '示意图', alt: '示意图', svg },
  ];

  // 1. Run 52865556115 git-rebase-merge: 13px font, dy=16px ("搬到 main 末尾重放" vs "历史变成一条直线")
  const rebaseOverlapSvg =
    '<svg viewBox="0 0 720 240">' +
    '<line x1="60" y1="120" x2="640" y2="120" style="stroke:var(--ink-2)"/>' +
    '<circle cx="180" cy="120" r="14" style="fill:var(--accent-soft);stroke:var(--accent)"/>' +
    '<text x="530" y="180" text-anchor="middle" font-size="13" style="fill:var(--ink)">搬到 main 末尾重放</text>' +
    '<text x="530" y="196" text-anchor="middle" font-size="13" style="fill:var(--ink)">历史变成一条直线</text>' +
    '</svg>';
  const rRebaseSvg = validateSvgMarkup(rebaseOverlapSvg);
  assert.equal(rRebaseSvg.ok, false);
  assert.equal(rRebaseSvg.gates.svg_text_alignment, false);
  assert.ok(rRebaseSvg.metrics.alignmentIssues >= 1);
  assert.match(rRebaseSvg.errors.join('\n'), /搬到 main 末尾重放/);
  assert.match(rRebaseSvg.errors.join('\n'), /历史变成一条直线/);
  assert.match(rRebaseSvg.errors.join('\n'), /\(530, 180\)/);
  assert.match(rRebaseSvg.errors.join('\n'), /\(530, 196\)/);
  const rRebaseBlocks = validateBlocks(wrapView(rebaseOverlapSvg));
  assert.equal(rRebaseBlocks.ok, false);
  assert.equal(rRebaseBlocks.gates.svg_text_alignment, false);

  // 2. Run 52865556115 meta-case-detail: 15px font, dy=20px ("拼接" vs "MLP")
  const metaOverlapSvg =
    '<svg viewBox="0 0 720 240">' +
    '<rect x="260" y="90" width="200" height="80" rx="10" style="fill:var(--paper);stroke:var(--rule)"/>' +
    '<line x1="120" y1="130" x2="260" y2="130" style="stroke:var(--ink-2)"/>' +
    '<text x="360" y="120" text-anchor="middle" font-size="15" style="fill:var(--ink)">拼接</text>' +
    '<text x="360" y="140" text-anchor="middle" font-size="15" style="fill:var(--ink)">MLP</text>' +
    '</svg>';
  const rMetaSvg = validateSvgMarkup(metaOverlapSvg);
  assert.equal(rMetaSvg.ok, false);
  assert.equal(rMetaSvg.gates.svg_text_alignment, false);
  assert.match(rMetaSvg.errors.join('\n'), /拼接/);
  assert.match(rMetaSvg.errors.join('\n'), /MLP/);
  const rMetaBlocks = validateBlocks(wrapView(metaOverlapSvg));
  assert.equal(rMetaBlocks.ok, false);
  assert.equal(rMetaBlocks.gates.svg_text_alignment, false);

  // 3. Run 51861866179 git-rebase-merge: "feature 分支" vs "C"
  const featureCOverlapSvg =
    '<svg viewBox="0 0 720 220">' +
    '<line x1="80" y1="140" x2="620" y2="140" style="stroke:var(--ink-2)"/>' +
    '<circle cx="260" cy="140" r="14" style="fill:var(--accent-soft);stroke:var(--accent)"/>' +
    '<text x="260" y="90" text-anchor="middle" font-size="13" style="fill:var(--ink)">feature 分支</text>' +
    '<text x="260" y="106" text-anchor="middle" font-size="13" style="fill:var(--ink)">C</text>' +
    '</svg>';
  const rFeatureSvg = validateSvgMarkup(featureCOverlapSvg);
  assert.equal(rFeatureSvg.ok, false);
  assert.equal(rFeatureSvg.gates.svg_text_alignment, false);
  assert.match(rFeatureSvg.errors.join('\n'), /feature 分支/);
  assert.match(rFeatureSvg.errors.join('\n'), /「C」/);
  const rFeatureBlocks = validateBlocks(wrapView(featureCOverlapSvg));
  assert.equal(rFeatureBlocks.ok, false);
  assert.equal(rFeatureBlocks.gates.svg_text_alignment, false);

  // 4. Normal CJK multi-line spacing (>= 1.45 * fontSize) passes cleanly
  const validSpacingSvg =
    '<svg viewBox="0 0 720 260">' +
    '<rect x="40" y="30" width="280" height="190" rx="10" style="fill:var(--paper);stroke:var(--rule)"/>' +
    '<line x1="320" y1="120" x2="460" y2="120" style="stroke:var(--ink-2)"/>' +
    '<text x="180" y="70" text-anchor="middle" font-size="13" style="fill:var(--ink)">搬到 main 末尾重放</text>' +
    '<text x="180" y="89" text-anchor="middle" font-size="13" style="fill:var(--ink)">历史变成一条直线</text>' +
    '<text x="180" y="130" text-anchor="middle" font-size="15" style="fill:var(--ink)">拼接</text>' +
    '<text x="180" y="152" text-anchor="middle" font-size="15" style="fill:var(--ink)">MLP</text>' +
    '<text x="560" y="100" text-anchor="middle" font-size="16" style="fill:var(--ink)">' +
    '<tspan x="560">正常多行首行</tspan>' +
    '<tspan x="560" dy="24">正常多行次行</tspan>' +
    '</text>' +
    '</svg>';
  const rValidSpacing = validateSvgMarkup(validSpacingSvg);
  assert.equal(rValidSpacing.ok, true, `Valid spacing should pass: ${rValidSpacing.errors.join('; ')}`);
  assert.equal(rValidSpacing.gates.svg_text_alignment, true);
  assert.equal(rValidSpacing.metrics.alignmentIssues, 0);

  // 5. Mutually exclusive data-step ("1-1" vs "2") at identical (x, y) passes (data-say without data-step persists at 0.75 opacity, so place separately)
  const exclusiveStepsSvg =
    '<svg viewBox="0 0 720 220">' +
    '<line x1="80" y1="150" x2="620" y2="150" style="stroke:var(--ink-2)"/>' +
    '<circle cx="240" cy="150" r="14" style="fill:var(--accent-soft);stroke:var(--accent)"/>' +
    '<g data-step="1-1"><text x="240" y="90" text-anchor="middle" font-size="14" style="fill:var(--ink)">第一步旧标签</text></g>' +
    '<g data-step="2"><text x="240" y="90" text-anchor="middle" font-size="14" style="fill:var(--ink)">第二步新标签</text></g>' +
    '<g data-say="1"><text x="200" y="200" text-anchor="middle" font-size="13" style="fill:var(--ink)">第一页说明</text></g>' +
    '<g data-say="2"><text x="520" y="200" text-anchor="middle" font-size="13" style="fill:var(--ink)">第二页说明</text></g>' +
    '</svg>';
  const rExclusiveSteps = validateBlocks([
    { t: 'text', md: '分步演示。' },
    { t: 'view', kind: 'steps', title: '分步替换', alt: '分步替换', steps: [{ md: '第一步' }, { md: '第二步' }], svg: exclusiveStepsSvg },
  ]);
  assert.equal(rExclusiveSteps.ok, true, `Exclusive step windows must pass: ${rExclusiveSteps.errors.join('; ')}`);
  assert.equal(rExclusiveSteps.gates.svg_text_alignment, true);

  // 6. Overlapping data-step windows ("1-2" vs "2") at identical (x, y) fail
  const overlappingStepsSvg = exclusiveStepsSvg.replace('data-step="1-1"', 'data-step="1-2"');
  const rOverlappingSteps = validateBlocks([
    { t: 'text', md: '分步演示。' },
    { t: 'view', kind: 'steps', title: '分步冲突', alt: '分步冲突', steps: [{ md: '第一步' }, { md: '第二步' }], svg: overlappingStepsSvg },
  ]);
  assert.equal(rOverlappingSteps.ok, false);
  assert.equal(rOverlappingSteps.gates.svg_text_alignment, false);
  assert.match(rOverlappingSteps.errors.join('\n'), /第一步旧标签/);

  // 7. Guardrails: rotated text, math placeholder text, and opaque solidShapes occlusion do not false-positive
  const guardrailsSvg =
    '<svg viewBox="0 0 720 220">' +
    '<line x1="80" y1="180" x2="640" y2="180" style="stroke:var(--ink-2)"/>' +
    // Rotated text near another text
    '<text x="120" y="100" font-size="14" transform="rotate(-90 120 100)" style="fill:var(--ink)">纵轴标题</text>' +
    '<text x="120" y="100" font-size="14" style="fill:var(--ink)">基准标签</text>' +
    // Math formula placeholder text
    '<text x="320" y="100" text-anchor="middle" font-size="14" style="fill:var(--ink)">$x^2 + y^2$</text>' +
    '<text x="320" y="114" text-anchor="middle" font-size="14" style="fill:var(--ink)">公式说明</text>' +
    // Opaque solidShape masking lower text
    '<text x="540" y="100" text-anchor="middle" font-size="14" style="fill:var(--ink)">底层文字</text>' +
    '<rect x="460" y="70" width="160" height="56" rx="8" style="fill:var(--sheet);stroke:var(--rule)"/>' +
    '<text x="540" y="104" text-anchor="middle" font-size="14" style="fill:var(--ink)">顶层浮卡文字</text>' +
    '</svg>';
  const rGuard = validateSvgMarkup(guardrailsSvg);
  assert.equal(rGuard.ok, true, `Guardrail cases must not false-positive: ${rGuard.errors.join('; ')}`);
  assert.equal(rGuard.gates.svg_text_alignment, true);

  // 8. Error count remains capped at 5 alignment violations
  const denseOverlapSvg =
    '<svg viewBox="0 0 720 220">' +
    '<line x1="40" y1="180" x2="680" y2="180" style="stroke:var(--ink-2)"/>' +
    '<circle cx="100" cy="180" r="10" style="fill:var(--accent-soft);stroke:var(--accent)"/>' +
    '<text x="200" y="80" text-anchor="middle" font-size="14" style="fill:var(--ink)">重叠一</text>' +
    '<text x="200" y="84" text-anchor="middle" font-size="14" style="fill:var(--ink)">重叠二</text>' +
    '<text x="200" y="88" text-anchor="middle" font-size="14" style="fill:var(--ink)">重叠三</text>' +
    '<text x="200" y="92" text-anchor="middle" font-size="14" style="fill:var(--ink)">重叠四</text>' +
    '<text x="200" y="96" text-anchor="middle" font-size="14" style="fill:var(--ink)">重叠五</text>' +
    '</svg>';
  const rDense = validateSvgMarkup(denseOverlapSvg);
  assert.equal(rDense.ok, false);
  assert.equal(rDense.gates.svg_text_alignment, false);
  assert.ok(rDense.metrics.alignmentIssues > 5);
  assert.equal(rDense.errors.filter((e) => e.includes('静态文字重叠')).length, 5, `Alignment errors must be capped at 5, got ${rDense.errors.length}`);

  // 9. Cross-step data-say captions in the same slot are auto-hidden by template.html collectCoveredSays,
  // while same-step data-say overlaps and data-say-vs-label overlaps must still be flagged.
  const crossStepDataSaySvg =
    '<svg viewBox="0 0 720 220">' +
    '<line x1="80" y1="120" x2="640" y2="120" style="stroke:var(--ink-2)"/>' +
    '<g data-step="1"><circle cx="180" cy="120" r="14" style="fill:var(--accent-soft);stroke:var(--accent)"/><text data-say="1" x="360" y="190" text-anchor="middle" font-size="12" style="fill:var(--ink)">步骤 1：初始化节点</text></g>' +
    '<g data-step="2"><circle cx="360" cy="120" r="14" style="fill:var(--ok-soft);stroke:var(--ok)"/><text data-say="2" x="360" y="192" text-anchor="middle" font-size="12" style="fill:var(--ink)">步骤 2：激活下一层</text></g>' +
    '</svg>';
  const rCrossSay = validateBlocks([
    { t: 'text', md: '分步旁白替换演示。' },
    { t: 'view', kind: 'steps', title: '跨步旁白替换', alt: '跨步旁白替换', steps: [{ md: '第一步' }, { md: '第二步' }], svg: crossStepDataSaySvg },
  ]);
  assert.equal(rCrossSay.ok, true, `Cross-step data-say captions auto-hidden by collectCoveredSays must pass: ${rCrossSay.errors.join('; ')}`);
  assert.equal(rCrossSay.gates.svg_text_alignment, true);

  const sameStepDataSaySvg =
    '<svg viewBox="0 0 720 220">' +
    '<line x1="80" y1="120" x2="640" y2="120" style="stroke:var(--ink-2)"/>' +
    '<g data-step="1"><circle cx="180" cy="120" r="14" style="fill:var(--accent-soft);stroke:var(--accent)"/><text data-say="1" x="360" y="188" text-anchor="middle" font-size="13" style="fill:var(--ink)">同页旁白一</text><text data-say="1" x="360" y="192" text-anchor="middle" font-size="13" style="fill:var(--ink)">同页旁白二</text></g>' +
    '<g data-step="2"><circle cx="360" cy="120" r="14" style="fill:var(--ok-soft);stroke:var(--ok)"/><text data-say="2" x="360" y="192" text-anchor="middle" font-size="13" style="fill:var(--ink)">第二步旁白</text></g>' +
    '</svg>';
  const rSameSay = validateBlocks([
    { t: 'text', md: '同页旁白冲突演示。' },
    { t: 'view', kind: 'steps', title: '同页旁白冲突', alt: '同页旁白冲突', steps: [{ md: '第一步' }, { md: '第二步' }], svg: sameStepDataSaySvg },
  ]);
  assert.equal(rSameSay.ok, false);
  assert.equal(rSameSay.gates.svg_text_alignment, false);
  assert.match(rSameSay.errors.join('\n'), /同页旁白一/);
  assert.match(rSameSay.errors.join('\n'), /同页旁白二/);

  const sayVsLabelSvg =
    '<svg viewBox="0 0 720 220">' +
    '<line x1="80" y1="120" x2="640" y2="120" style="stroke:var(--ink-2)"/>' +
    '<circle cx="360" cy="120" r="14" style="fill:var(--accent-soft);stroke:var(--accent)"/>' +
    '<text x="360" y="190" text-anchor="middle" font-size="13" style="fill:var(--ink)">常驻节点标签</text>' +
    '<g data-step="1"><text data-say="1" x="360" y="192" text-anchor="middle" font-size="13" style="fill:var(--ink)">压住标签的旁白</text></g>' +
    '<g data-step="2"><text data-say="2" x="360" y="60" text-anchor="middle" font-size="13" style="fill:var(--ink)">第二步旁白</text></g>' +
    '</svg>';
  const rSayVsLabel = validateBlocks([
    { t: 'text', md: '旁白与标签冲突演示。' },
    { t: 'view', kind: 'steps', title: '旁白压标签', alt: '旁白压标签', steps: [{ md: '第一步' }, { md: '第二步' }], svg: sayVsLabelSvg },
  ]);
  assert.equal(rSayVsLabel.ok, false);
  assert.equal(rSayVsLabel.gates.svg_text_alignment, false);
  assert.match(rSayVsLabel.errors.join('\n'), /常驻节点标签/);
  assert.match(rSayVsLabel.errors.join('\n'), /压住标签的旁白/);
});

test('Layer 3: vendor/vl-svg.js guardTextAlignmentBatch fixes legacy right-shifted SVGs before fitSvgViewBoxBatch', { skip: !CHROME }, async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-align-fe-'));
  try {
    const htmlPath = path.join(tmpDir, 'index.html');
    const vlSvgUrl = pathToFileURL(path.join(VENDOR, 'vl-svg.js')).href;
    const vlThemeUrl = pathToFileURL(path.join(VENDOR, 'vl-theme.css')).href;
    const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<link rel="stylesheet" href="${vlThemeUrl}">
<style>
  body { margin: 0; padding: 16px; background: var(--paper, #f7f6f2); color: var(--ink, #222); font-family: sans-serif; }
  .dw { width: 720px; }
  svg { display: block; width: 100%; height: auto; }
</style>
<script src="${vlSvgUrl}"></script>
</head>
<body>
  <div class="dw">
    <svg id="s-center" viewBox="0 0 300 140">
      <rect id="r-center" x="20" y="20" width="220" height="100" rx="10" style="fill:var(--sheet);stroke:var(--rule)"/>
      <text id="t-center" x="130" y="78" font-size="28" font-weight="bold" style="fill:var(--ink)">57.5万站</text>
    </svg>
  </div>
  <div class="dw">
    <svg id="s-tspan" viewBox="0 0 300 140">
      <rect id="r-tspan" x="20" y="20" width="220" height="100" rx="10" style="fill:var(--sheet);stroke:var(--rule)"/>
      <text id="t-tspan" x="130" y="60" text-anchor="middle" font-size="18" style="fill:var(--ink)">
        <tspan x="130">57.5万站</tspan>
        <tspan id="ts-line2" dy="26">受此波影响</tspan>
      </text>
    </svg>
  </div>
  <div class="dw">
    <svg id="s-explicit" viewBox="0 0 300 140">
      <rect x="20" y="20" width="220" height="100" rx="10" style="fill:var(--sheet);stroke:var(--rule)"/>
      <text id="t-explicit" x="130" y="78" text-anchor="start" font-size="28" font-weight="bold" style="fill:var(--ink)">57.5万站</text>
    </svg>
  </div>
</body>
</html>`;
    fs.writeFileSync(htmlPath, html, 'utf8');

    const result = await withCdpPage(pathToFileURL(htmlPath).href, async ({ evaluate }) => {
      return await evaluate(`(() => {
        const sCenter = document.getElementById('s-center');
        const sTspan = document.getElementById('s-tspan');
        const sExplicit = document.getElementById('s-explicit');
        const beforeCenterBBox = document.getElementById('t-center').getBBox();
        const beforeTspanBBox = document.getElementById('ts-line2').getBBox();
        window.VLSvg.enhanceDrawingsBatch([sCenter, sTspan, sExplicit]);
        // Run guard a second time to verify idempotency
        const secondFixed = window.VLSvg.guardTextAlignmentBatch([sCenter, sTspan, sExplicit]);
        const rCenter = document.getElementById('r-center').getBBox();
        const afterCenterBBox = document.getElementById('t-center').getBBox();
        const afterTspanBBox = document.getElementById('ts-line2').getBBox();
        return {
          beforeCenterRight: beforeCenterBBox.x + beforeCenterBBox.width,
          afterCenterRight: afterCenterBBox.x + afterCenterBBox.width,
          rectRight: rCenter.x + rCenter.width,
          centerAnchor: document.getElementById('t-center').getAttribute('text-anchor'),
          centerFlag: document.getElementById('t-center').getAttribute('data-vl-align-fixed'),
          centerViewBox: sCenter.getAttribute('viewBox'),
          beforeTspanX: beforeTspanBBox.x,
          afterTspanX: afterTspanBBox.x,
          tspanXAttr: document.getElementById('ts-line2').getAttribute('x'),
          tspanFlag: document.getElementById('ts-line2').getAttribute('data-vl-align-fixed'),
          explicitAnchor: document.getElementById('t-explicit').getAttribute('text-anchor'),
          explicitFlag: document.getElementById('t-explicit').getAttribute('data-vl-align-fixed'),
          secondFixed,
        };
      })()`);
    });

    assert.ok(result.beforeCenterRight > result.rectRight - 2, 'Fixture should initially overflow rect right');
    assert.equal(result.centerAnchor, 'middle', 'Center text without text-anchor must be fixed to middle');
    assert.equal(result.centerFlag, '1');
    assert.ok(result.afterCenterRight <= result.rectRight, 'After fix, text must fit inside rect');
    assert.equal(result.centerViewBox, '0 0 300 140', 'fitSvgViewBoxBatch must not widen viewBox after alignment fix');

    assert.equal(result.tspanXAttr, '130', '<tspan dy> missing x must inherit parent x');
    assert.equal(result.tspanFlag, '1');
    assert.ok(result.afterTspanX < result.beforeTspanX, 'Fixed <tspan> must shift left to align under line 1');

    assert.equal(result.explicitAnchor, 'start', 'Explicit text-anchor="start" must NOT be modified');
    assert.equal(result.explicitFlag, null);
    assert.equal(result.secondFixed, 0, 'guardTextAlignmentBatch must be idempotent');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Layer 4: eval/visual-eval.mjs MEASURE, score, checkDryRunGate, and summaryMd detect and penalize containerOverflow', { skip: !CHROME }, async () => {
  // Unit assertions for score(), checkDryRunGate(), and summaryMd()
  const baseResult = {
    id: 'q-overflow',
    answered: true,
    seconds: 2,
    views: 1,
    kinds: ['draw'],
    format: { errors: [], warnings: [] },
    visual: { ok: true, failedGates: [], errors: [] },
    svg: { count: 1, rendered: 1, primitives: 3, invalid: 0, errors: [] },
    anim: { any: true, stepsViews: 0, dataStep: 0, dataSay: 0, smil: 1 },
    check: { failed: false, exit: 0, newIssues: [] },
    pageErrors: [],
    dark: { checked: 2, contrastViolations: 0, issues: [], failed: false, error: '' },
    layout: {
      overlaps: 0,
      outside: 0,
      tooWide: 0,
      containerOverflow: 0,
      renderedSvgs: 1,
      primitives: 3,
      fallbackHints: 0,
      mathFallbacks: 0,
      katexErrors: 0,
      leakedMathTokens: 0,
      darkContrastViolations: 0,
      figs: [{ i: 0, kind: 'draw', width: 700, height: 220, tooWide: false, svgs: 1, primitives: 3, fallbackHints: 0, texts: 2, overlaps: 0, outside: 0, containerOverflow: 0 }],
    },
  };
  const cleanScore = score(baseResult);
  assert.deepEqual(checkDryRunGate([baseResult], { failed: false }), []);

  const overflowResult = {
    ...baseResult,
    layout: {
      ...baseResult.layout,
      containerOverflow: 2,
      figs: [{ ...baseResult.layout.figs[0], containerOverflow: 2 }],
    },
  };
  const overflowScore = score(overflowResult);
  assert.equal(overflowScore, cleanScore - 4, 'Each containerOverflow should deduct 2 points from layout score');
  const gateFailures = checkDryRunGate([overflowResult], { failed: false });
  assert.equal(gateFailures.length, 1);
  assert.match(gateFailures[0], /容器右溢\(2\)/);
  const md = summaryMd({
    dryRun: true,
    mode: 'deep',
    finishedAt: '2026-12-29T00:00:00Z',
    baseline: { failed: false, issues: [] },
    results: [{ ...overflowResult, score: overflowScore }],
  });
  assert.match(md, /容器右溢 2/);

  // Headless Chrome MEASURE verification: normal fixture = 0, right-overflow fixture >= 1
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-eval-overflow-'));
  try {
    const htmlPath = path.join(tmpDir, 'eval.html');
    fs.writeFileSync(htmlPath, `<!doctype html>
<html>
<head><meta charset="utf-8"><style>body{margin:0;padding:16px}#main{width:720px}svg{display:block;width:720px;height:180px}</style></head>
<body>
<div id="main">
  <figure class="view-fig" data-kind="draw"><div class="dw">
    <svg viewBox="0 0 720 180">
      <rect x="40" y="30" width="180" height="100" rx="8" fill="#eee" stroke="#999"/>
      <text x="130" y="88" text-anchor="middle" font-size="24" fill="#111">57.5万站</text>
    </svg>
  </div></figure>
  <figure class="view-fig" data-kind="draw"><div class="dw">
    <svg viewBox="0 0 720 180">
      <rect x="40" y="30" width="180" height="100" rx="8" fill="#eee" stroke="#999"/>
      <text x="130" y="88" text-anchor="start" font-size="28" fill="#111">57.5万站超长标签</text>
    </svg>
  </div></figure>
</div>
</body>
</html>`, 'utf8');

    const measured = await withCdpPage(pathToFileURL(htmlPath).href, async ({ evaluate }) => {
      return JSON.parse(await evaluate(MEASURE));
    });
    assert.equal(measured.figs.length, 2);
    assert.equal(measured.figs[0].containerOverflow, 0, 'Normal centered fixture must have 0 containerOverflow');
    assert.equal(measured.figs[1].containerOverflow, 1, 'Injected right-overflow fixture must report containerOverflow=1');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Layer 5: enhanceDrawingsBatch normalizes math <tspan dy> before svgMathBatch and centers math foreignObject.vlm-fo while respecting guardrails', { skip: !CHROME }, async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-align-math-'));
  try {
    const htmlPath = path.join(tmpDir, 'math.html');
    const vendorUrl = pathToFileURL(VENDOR).href;
    const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<link rel="stylesheet" href="${vendorUrl}/katex/katex.min.css">
<link rel="stylesheet" href="${vendorUrl}/vl-theme.css">
<link rel="stylesheet" href="${vendorUrl}/vl-svg.css">
<style>
  body { margin: 0; padding: 16px; background: var(--paper, #f7f6f2); color: var(--ink, #222); font-family: sans-serif; }
  .dw { width: 720px; }
  svg { display: block; width: 100%; height: auto; }
</style>
<script src="${vendorUrl}/katex/katex.min.js"></script>
<script src="${vendorUrl}/vl-math.js"></script>
<script src="${vendorUrl}/vl-svg.js"></script>
</head>
<body>
  <div class="dw">
    <svg id="s-math-tspan" viewBox="0 0 380 140">
      <rect x="16" y="16" width="348" height="108" rx="10" style="fill:var(--sheet);stroke:var(--rule)"/>
      <text id="t-math-tspan" x="36" y="54" font-size="16" style="fill:var(--ink)">
        <tspan>第一行公式：$E = mc^2$</tspan>
        <tspan dy="28">第二行推导：$p^2 c^2 + m_0^2 c^4$</tspan>
      </text>
    </svg>
  </div>
  <div class="dw">
    <svg id="s-math-center" viewBox="0 0 300 140">
      <rect id="r-math-center" x="30" y="20" width="220" height="100" rx="10" style="fill:var(--sheet);stroke:var(--rule)"/>
      <text x="140" y="76" font-size="18" style="fill:var(--ink)">$E = mc^2 + p^2$</text>
    </svg>
  </div>
  <div class="dw">
    <svg id="s-math-mixed" viewBox="0 0 300 140">
      <rect id="r-math-mixed" x="30" y="20" width="220" height="100" rx="10" style="fill:var(--sheet);stroke:var(--rule)"/>
      <text x="140" y="76" font-size="16" style="fill:var(--ink)">核心公式 <tspan style="fill:var(--accent)">$y = Wx + b$</tspan></text>
    </svg>
  </div>
  <div class="dw">
    <svg id="s-math-guards" viewBox="0 0 360 220">
      <rect x="20" y="16" width="200" height="40" rx="6" style="fill:var(--sheet);stroke:var(--rule)"/>
      <text data-case="explicit-attr" x="120" y="42" text-anchor="start" font-size="16" style="fill:var(--ink)">$E = mc^2 + p^2$</text>
      <rect x="20" y="64" width="200" height="40" rx="6" style="fill:var(--sheet);stroke:var(--rule)"/>
      <text data-case="explicit-style" x="120" y="90" style="fill:var(--ink);text-anchor:start" font-size="16">$E = mc^2 + p^2$</text>
      <rect x="20" y="112" width="200" height="40" rx="6" style="fill:var(--sheet);stroke:var(--rule)"/>
      <text data-case="has-transform" x="120" y="138" transform="translate(2,0)" font-size="16" style="fill:var(--ink)">$E = mc^2 + p^2$</text>
      <rect x="20" y="160" width="200" height="40" rx="6" style="fill:var(--sheet);stroke:var(--rule)"/>
      <text data-case="data-say" data-say="1" x="120" y="186" font-size="16" style="fill:var(--ink)">$E = mc^2 + p^2$</text>
    </svg>
  </div>
</body>
</html>`;
    fs.writeFileSync(htmlPath, html, 'utf8');

    const res = await withCdpPage(pathToFileURL(htmlPath).href, async ({ evaluate }) => {
      return await evaluate(`(async () => {
        await (document.fonts && document.fonts.ready ? document.fonts.ready : Promise.resolve());
        const svgs = [...document.querySelectorAll('.dw > svg')];
        window.VLSvg.enhanceDrawingsBatch(svgs);
        const secondFixed = window.VLSvg.guardTextAlignmentBatch(svgs);

        const tspanFos = [...document.querySelectorAll('#s-math-tspan foreignObject.vlm-fo')];
        const tspanLines = tspanFos.map((fo) => {
          const foR = fo.getBoundingClientRect();
          const spanR = fo.querySelector('.vlm').getBoundingClientRect();
          return {
            vlmX: fo.dataset.vlmX,
            vlmY: fo.dataset.vlmY,
            foLeft: foR.left,
            foTop: foR.top,
            foBottom: foR.bottom,
            spanLeft: spanR.left,
            spanBottom: spanR.bottom,
            clippedBottom: spanR.bottom > foR.bottom + 1,
          };
        });

        const inspectCentered = (svgId, rectId) => {
          const svg = document.getElementById(svgId);
          const rect = document.getElementById(rectId).getBBox();
          const fo = svg.querySelector('foreignObject.vlm-fo');
          const foBox = fo.getBBox();
          return {
            anchor: fo.dataset.vlmAnchor,
            fixed: fo.getAttribute('data-vl-align-fixed'),
            justify: fo.querySelector('.vlm-box')?.style.justifyContent || '',
            foLeft: foBox.x,
            foRight: foBox.x + foBox.width,
            foCenter: foBox.x + foBox.width / 2,
            rectLeft: rect.x,
            rectRight: rect.x + rect.width,
            rectCenter: rect.x + rect.width / 2,
            viewBox: svg.getAttribute('viewBox'),
          };
        };

        const guards = [...document.querySelectorAll('#s-math-guards foreignObject.vlm-fo')].map((fo) => ({
          anchor: fo.dataset.vlmAnchor,
          anchorExplicit: fo.dataset.vlmAnchorExplicit || null,
          hasTransform: fo.dataset.vlmHasTransform || null,
          fixed: fo.getAttribute('data-vl-align-fixed'),
        }));

        return {
          secondFixed,
          tspanLines,
          mathCenter: inspectCentered('s-math-center', 'r-math-center'),
          mathMixed: inspectCentered('s-math-mixed', 'r-math-mixed'),
          guards,
        };
      })()`);
    });

    assert.equal(res.tspanLines.length, 2, 'Multi-line math <tspan dy> without x must split into 2 independent foreignObjects');
    assert.equal(res.tspanLines[0].vlmX, '36');
    assert.equal(res.tspanLines[1].vlmX, '36');
    assert.ok(Math.abs(res.tspanLines[1].spanLeft - res.tspanLines[0].spanLeft) <= 3, 'Line 2 must align vertically with Line 1');
    assert.ok(res.tspanLines[1].foTop > res.tspanLines[0].foTop, 'Line 2 must appear below Line 1');
    assert.equal(res.tspanLines[0].clippedBottom, false, 'Line 1 must not be clipped at bottom');
    assert.equal(res.tspanLines[1].clippedBottom, false, 'Line 2 must not be clipped at bottom');

    for (const [label, info] of [['single math', res.mathCenter], ['mixed math line', res.mathMixed]]) {
      assert.equal(info.anchor, 'middle', `${label}: data-vlm-anchor must be middle`);
      assert.equal(info.fixed, '1', `${label}: data-vl-align-fixed must be 1`);
      assert.equal(info.justify, 'center', `${label}: .vlm-box justifyContent must be center`);
      assert.ok(info.foRight <= info.rectRight, `${label}: centered math FO must not overflow rect right (${info.foRight} > ${info.rectRight})`);
      assert.ok(Math.abs(info.foCenter - info.rectCenter) <= 3, `${label}: math FO must be centered inside rect`);
      assert.equal(info.viewBox, '0 0 300 140', `${label}: fitSvgViewBoxBatch must not widen viewBox`);
    }

    assert.equal(res.guards.length, 4);
    for (const g of res.guards) {
      assert.equal(g.anchor, 'start', 'Guarded math FO must keep anchor=start');
      assert.equal(g.fixed, null, 'Guarded math FO must not be marked fixed');
    }
    assert.equal(res.guards[0].anchorExplicit, '1');
    assert.equal(res.guards[1].anchorExplicit, '1');
    assert.equal(res.guards[2].hasTransform, '1');
    assert.equal(res.secondFixed, 0, 'Repeated guardTextAlignmentBatch must be idempotent');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Layer 6: settleStepSvgs runs guardTextAlignmentBatch when multi-frame and layer steps reveal hidden labels', { skip: !CHROME }, async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-align-steps-'));
  try {
    const slug = 'align-steps-reg';
    const topicDir = path.join(tmpDir, slug);
    fs.mkdirSync(path.join(topicDir, 'data', 'qa'), { recursive: true });
    fs.writeFileSync(path.join(topicDir, 'topic.json'), JSON.stringify({
      slug,
      title: '分步对齐回归',
      scope: '验证多帧与图层分步切页对齐兜底',
      learner: '测试学习者',
      starters: ['测试'],
    }));
    const qas = [{
      id: 'qa-steps-align',
      at: '2026-12-30T00:00:00Z',
      q: '分步图第 2 步对齐检查',
      blocks: [
        {
          t: 'view',
          kind: 'steps',
          title: '多帧分步图',
          alt: '多帧分步图',
          steps: [
            {
              md: '第 1 帧',
              svg: '<svg viewBox="0 0 320 140"><rect x="30" y="20" width="220" height="100" rx="10" style="fill:var(--sheet);stroke:var(--rule)"/><text x="140" y="76" text-anchor="middle" font-size="18" style="fill:var(--ink)">第 1 帧正常居中</text></svg>',
            },
            {
              md: '第 2 帧（初始隐藏）',
              svg: '<svg viewBox="0 0 360 220">' +
                '<rect data-role="mf-r1" x="30" y="16" width="220" height="56" rx="8" style="fill:var(--sheet);stroke:var(--rule)"/>' +
                '<text data-role="mf-plain" x="140" y="50" font-size="22" font-weight="bold" style="fill:var(--ink)">57.5万站受影响</text>' +
                '<rect data-role="mf-r2" x="30" y="84" width="220" height="56" rx="8" style="fill:var(--sheet);stroke:var(--rule)"/>' +
                '<text data-role="mf-math" x="140" y="118" font-size="18" style="fill:var(--ink)">$a^2 + b^2 = c^2 + d^2$</text>' +
                '<rect data-role="mf-r3" x="30" y="152" width="220" height="52" rx="8" style="fill:var(--sheet);stroke:var(--rule)"/>' +
                '<text data-role="mf-explicit" x="140" y="184" text-anchor="start" font-size="16" style="fill:var(--ink)">$x + y = z$</text>' +
                '</svg>',
            },
          ],
        },
        {
          t: 'view',
          kind: 'steps',
          title: '图层分步图',
          alt: '图层分步图',
          steps: [{ md: '第 1 步' }, { md: '第 2 步' }],
          svg: '<svg viewBox="0 0 340 180">' +
            '<rect x="30" y="16" width="220" height="56" rx="8" style="fill:var(--sheet);stroke:var(--rule)"/>' +
            '<text x="140" y="50" text-anchor="middle" font-size="16" style="fill:var(--ink)">第 1 步起点</text>' +
            '<g data-step="2">' +
              '<rect data-role="ly-r1" x="30" y="84" width="220" height="40" rx="8" style="fill:var(--sheet);stroke:var(--rule)"/>' +
              '<text data-role="ly-plain" x="140" y="110" font-size="20" font-weight="bold" style="fill:var(--ink)">第2步核心结论</text>' +
              '<rect data-role="ly-r2" x="30" y="132" width="220" height="40" rx="8" style="fill:var(--sheet);stroke:var(--rule)"/>' +
              '<text data-role="ly-math" x="140" y="158" font-size="16" style="fill:var(--ink)">$F = ma + kx$</text>' +
            '</g>' +
            '</svg>',
        },
      ],
    }];

    const baseHtml = renderTopic(topicDir).replaceAll('"/_vendor/', '"' + pathToFileURL(VENDOR).href + '/');
    const dataJson = JSON.stringify({ qa: qas }).replace(/</g, '\\u003c');
    const probe = `<script>try{localStorage.setItem('vl-tour-home','1');localStorage.setItem('vl-tour-learn','1');}catch{}window.__VL_DATA=${dataJson};</script>`;
    const htmlPath = path.join(tmpDir, 'steps.html');
    fs.writeFileSync(htmlPath, baseHtml.replace('<div class="app"', probe + '\n<div class="app"'), 'utf8');

    const res = await withCdpPage(pathToFileURL(htmlPath).href, async ({ evaluate }) => {
      return await evaluate(`(async () => {
        await (document.fonts && document.fonts.ready ? document.fonts.ready : Promise.resolve());
        await new Promise((r) => setTimeout(r, 150));
        const stMulti = document.querySelector('.st:not(.layer)');
        const stLayer = document.querySelector('.st.layer');
        const f2 = stMulti.querySelectorAll('.st-frame')[1];

        const beforeMultiPlainAnchor = f2.querySelector('[data-role="mf-plain"]').getAttribute('text-anchor');
        const beforeMultiMathAnchor = f2.querySelectorAll('foreignObject.vlm-fo')[0].dataset.vlmAnchor;

        stMulti.querySelector('[data-stmove="1"]').click();
        stLayer.querySelector('[data-stmove="1"]').click();
        await new Promise((r) => setTimeout(r, 120));

        const mfR1 = f2.querySelector('[data-role="mf-r1"]').getBBox();
        const mfPlain = f2.querySelector('[data-role="mf-plain"]');
        const mfPlainBox = mfPlain.getBBox();

        const mfR2 = f2.querySelector('[data-role="mf-r2"]').getBBox();
        const mfFos = [...f2.querySelectorAll('foreignObject.vlm-fo')];
        const mfMathBox = mfFos[0].getBBox();

        const lySvg = stLayer.querySelector('.dw > svg');
        const lyR1 = lySvg.querySelector('[data-role="ly-r1"]').getBBox();
        const lyPlain = lySvg.querySelector('[data-role="ly-plain"]');
        const lyPlainBox = lyPlain.getBBox();
        const lyR2 = lySvg.querySelector('[data-role="ly-r2"]').getBBox();
        const lyFo = lySvg.querySelector('foreignObject.vlm-fo');
        const lyMathBox = lyFo.getBBox();

        return {
          beforeMultiPlainAnchor,
          beforeMultiMathAnchor,
          mfPlainAnchor: mfPlain.getAttribute('text-anchor'),
          mfPlainFixed: mfPlain.getAttribute('data-vl-align-fixed'),
          mfPlainRight: mfPlainBox.x + mfPlainBox.width,
          mfR1Right: mfR1.x + mfR1.width,
          mfMathAnchor: mfFos[0].dataset.vlmAnchor,
          mfMathFixed: mfFos[0].getAttribute('data-vl-align-fixed'),
          mfMathRight: mfMathBox.x + mfMathBox.width,
          mfR2Right: mfR2.x + mfR2.width,
          mfExplicitAnchor: mfFos[1].dataset.vlmAnchor,
          mfExplicitFixed: mfFos[1].getAttribute('data-vl-align-fixed'),
          lyPlainAnchor: lyPlain.getAttribute('text-anchor'),
          lyPlainFixed: lyPlain.getAttribute('data-vl-align-fixed'),
          lyPlainRight: lyPlainBox.x + lyPlainBox.width,
          lyR1Right: lyR1.x + lyR1.width,
          lyMathAnchor: lyFo.dataset.vlmAnchor,
          lyMathFixed: lyFo.getAttribute('data-vl-align-fixed'),
          lyMathRight: lyMathBox.x + lyMathBox.width,
          lyR2Right: lyR2.x + lyR2.width,
        };
      })()`);
    });

    assert.equal(res.beforeMultiPlainAnchor, null, 'Hidden frame 2 plain text should not be fixed before reveal');
    assert.equal(res.beforeMultiMathAnchor, 'start', 'Hidden frame 2 math FO should not be fixed before reveal');

    assert.equal(res.mfPlainAnchor, 'middle', 'Revealed multi-frame plain text must be centered');
    assert.equal(res.mfPlainFixed, '1');
    assert.ok(res.mfPlainRight <= res.mfR1Right, 'Revealed multi-frame plain text must not overflow rect right');

    assert.equal(res.mfMathAnchor, 'middle', 'Revealed multi-frame math FO must be centered');
    assert.equal(res.mfMathFixed, '1');
    assert.ok(res.mfMathRight <= res.mfR2Right, 'Revealed multi-frame math FO must not overflow rect right');

    assert.equal(res.mfExplicitAnchor, 'start', 'Explicit text-anchor="start" in revealed frame 2 must not be modified');
    assert.equal(res.mfExplicitFixed, null);

    assert.equal(res.lyPlainAnchor, 'middle', 'Revealed layer step plain text must be centered');
    assert.equal(res.lyPlainFixed, '1');
    assert.ok(res.lyPlainRight <= res.lyR1Right, 'Revealed layer step plain text must not overflow rect right');

    assert.equal(res.lyMathAnchor, 'middle', 'Revealed layer step math FO must be centered');
    assert.equal(res.lyMathFixed, '1');
    assert.ok(res.lyMathRight <= res.lyR2Right, 'Revealed layer step math FO must not overflow rect right');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
