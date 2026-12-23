import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkTopic } from '../render.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const CHECK = path.join(REPO, 'check.mjs');
const EVAL = path.join(REPO, 'eval', 'visual-eval.mjs');

function makeTempTopic(slug, qas = [], topicOverrides = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-gates-test-'));
  const dir = path.join(tmp, slug);
  fs.mkdirSync(path.join(dir, 'data', 'qa'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'topic.json'),
    JSON.stringify({
      slug,
      title: '测试主题',
      learner: '初学者',
      scope: '测试范围',
      brief: '底稿',
      starters: ['第一个问题'],
      ...topicOverrides,
    }),
  );
  for (const qa of qas) {
    fs.writeFileSync(path.join(dir, 'data', 'qa', `${qa.id}.json`), JSON.stringify(qa));
  }
  return { tmp, dir };
}

function runCheck(dir, extraArgs = [], extraEnv = {}) {
  try {
    const stdout = execFileSync(process.execPath, [CHECK, dir, ...extraArgs], {
      encoding: 'utf8',
      timeout: 120000,
      env: { ...process.env, ...extraEnv },
    });
    return { exitCode: 0, stdout, stderr: '' };
  } catch (e) {
    return { exitCode: e.status ?? 1, stdout: String(e.stdout || ''), stderr: String(e.stderr || '') };
  }
}

function runEvalDryRun(fixtureContent, { outPrefix = 'vl-eval-test-' } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), outPrefix));
  const outDir = path.join(tmp, 'out');
  const args = [EVAL, '--dry-run', '--limit', '1', '--out', outDir];
  if (fixtureContent != null) {
    const fixPath = path.join(tmp, 'fixture.txt');
    fs.writeFileSync(fixPath, fixtureContent);
    args.push('--fixture', fixPath);
  }
  try {
    const stdout = execFileSync(process.execPath, args, {
      encoding: 'utf8',
      timeout: 180000,
      env: { ...process.env },
    });
    const results = JSON.parse(fs.readFileSync(path.join(outDir, 'results.json'), 'utf8'));
    const summary = fs.readFileSync(path.join(outDir, 'summary.md'), 'utf8');
    return { exitCode: 0, stdout, results, summary, tmp };
  } catch (e) {
    return { exitCode: e.status ?? 1, stdout: String(e.stdout || ''), stderr: String(e.stderr || ''), tmp };
  }
}

test('render.mjs checkTopic separates gateErrors from non-blocking warnings and structural errors', () => {
  const { tmp, dir } = makeTempTopic(
    'gate-split',
    [
      {
        id: 'q1',
        q: '测试门禁拆分',
        at: '2026-01-01T00:00:00Z',
        blocks: [
          { t: 'text', md: '正文说明。' },
          {
            t: 'view',
            kind: 'draw',
            title: '含禁用标签的图',
            alt: '含 set 标签',
            svg: '<svg viewBox="0 0 400 120"><rect x="10" y="10" width="120" height="60"/><set attributeName="opacity" to="1"/></svg>',
          },
        ],
      },
    ],
    { scope: '', brief: '' },
  );
  try {
    const res = checkTopic(dir);
    assert.equal(res.errors.length, 0, `Expected no structural errors, got: ${res.errors.join('; ')}`);
    assert.ok(res.warnings.some((w) => w.includes('scope')), `Expected scope warning preserved, got: ${res.warnings.join('; ')}`);
    assert.ok(res.warnings.some((w) => w.includes('brief')), `Expected brief warning preserved, got: ${res.warnings.join('; ')}`);
    assert.ok(!res.warnings.some((w) => w.includes('<set>')), `Gate error should not leak into warnings: ${res.warnings.join('; ')}`);
    assert.ok(res.gateErrors.length > 0, 'Expected gateErrors to contain SVG gate failure');
    assert.ok(res.gateErrors.some((e) => e.includes('set') || e.includes('禁用')), `Unexpected gateErrors: ${res.gateErrors.join('; ')}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('check.mjs detects real QA step-2 text overlap with non-zero exit while empty baseline passes', () => {
  const empty = makeTempTopic('empty-baseline');
  const stepOverlap = makeTempTopic('real-step-overlap', [
    {
      id: 'qa-step2',
      q: '分步图第 2 步重叠测试',
      at: '2026-01-01T00:00:00Z',
      blocks: [
        { t: 'text', md: '展示两步过程。' },
        {
          t: 'view',
          kind: 'steps',
          title: '两步重叠样例',
          alt: '两步图，第 2 步有重叠标签',
          steps: [{ md: '第一步正常' }, { md: '第二步文字重叠' }],
          svg:
            '<svg viewBox="0 0 600 180">' +
            '<rect x="20" y="20" width="180" height="70" rx="8" style="fill:var(--accent-soft);stroke:var(--accent)"/>' +
            '<text x="110" y="60" text-anchor="middle" font-size="15">步骤一节点</text>' +
            '<g data-step="2" transform="scale(0.2)">' +
            '<rect x="1200" y="100" width="900" height="350" rx="40" style="fill:var(--sheet);stroke:var(--ink-3)"/>' +
            '<text x="1650" y="260" text-anchor="middle" font-size="80">二步重叠甲</text>' +
            '<text x="1650" y="268" text-anchor="middle" font-size="80">二步重叠乙</text>' +
            '</g></svg>',
        },
      ],
    },
  ]);
  try {
    const baseRes = runCheck(empty.dir);
    assert.equal(baseRes.exitCode, 0, `Empty baseline should pass:\n${baseRes.stdout}`);

    const overlapRes = runCheck(stepOverlap.dir);
    assert.equal(overlapRes.exitCode, 1, `Expected exitCode 1 for step-2 overlap:\n${overlapRes.stdout}`);
    assert.ok(overlapRes.stdout.includes('真实分步图 qa-step2'), `Expected real step-2 label in stdout:\n${overlapRes.stdout}`);
    assert.ok(overlapRes.stdout.includes('第 2 步'), `Expected step 2 reported in stdout:\n${overlapRes.stdout}`);
    assert.ok(
      overlapRes.stdout.includes('SVG 文字重叠') || overlapRes.stdout.includes('画的图里文字重叠'),
      `Expected overlap error in stdout:\n${overlapRes.stdout}`,
    );
  } finally {
    fs.rmSync(empty.tmp, { recursive: true, force: true });
    fs.rmSync(stepOverlap.tmp, { recursive: true, force: true });
  }
});

test('check.mjs reports visual gate violations as structured stdout issues and enforces strict exit code', () => {
  const gateTopic = makeTempTopic('gate-fail-topic', [
    {
      id: 'qa-gate',
      q: '门禁失败样例',
      at: '2026-01-01T00:00:00Z',
      blocks: [
        { t: 'text', md: '测试门禁。' },
        {
          t: 'view',
          kind: 'draw',
          title: '禁用标签',
          alt: '包含 set 标签',
          svg: '<svg viewBox="0 0 400 120"><rect x="20" y="20" width="160" height="80" rx="8"/><text x="100" y="65" text-anchor="middle">节点</text><set attributeName="opacity" to="1"/></svg>',
        },
      ],
    },
  ]);
  try {
    const strictRes = runCheck(gateTopic.dir);
    assert.equal(strictRes.exitCode, 1, `Expected strict gate check to exit 1:\n${strictRes.stdout}`);
    assert.ok(strictRes.stdout.includes('视觉门禁（data/qa）'), `Expected structured gate header:\n${strictRes.stdout}`);
    assert.ok(strictRes.stdout.includes('- [视觉门禁 qa-gate]'), `Expected structured gate issue line:\n${strictRes.stdout}`);

    const warnRes = runCheck(gateTopic.dir, ['--warn-gates']);
    assert.equal(warnRes.exitCode, 0, `Expected --warn-gates to exit 0 when layout passes:\n${warnRes.stdout}`);
    assert.ok(warnRes.stdout.includes('- [视觉门禁 qa-gate]'), `Expected gate issue still reported:\n${warnRes.stdout}`);
  } finally {
    fs.rmSync(gateTopic.tmp, { recursive: true, force: true });
  }
});

test('eval/visual-eval.mjs --dry-run measures all 3 steps and 5 text nodes on answer-sample.txt', () => {
  const run = runEvalDryRun(null);
  try {
    assert.equal(run.exitCode, 0, `Dry-run failed:\n${run.stdout}\n${run.stderr}`);
    const item = run.results.results[0];
    assert.equal(item.answered, true);
    assert.equal(item.score, 100);
    assert.equal(item.gates.ok, true);
    assert.equal(item.dropped, 0);
    const stepsFig = item.layout.figs[1];
    assert.equal(stepsFig.kind, 'steps');
    assert.equal(stepsFig.texts, 5, `Expected 5 text nodes across 3 steps, got ${stepsFig.texts}`);
    assert.ok(Array.isArray(stepsFig.steps) && stepsFig.steps.length === 3, `Expected 3 step records, got ${JSON.stringify(stepsFig.steps)}`);
    assert.deepEqual(
      stepsFig.steps.map((s) => s.texts),
      [1, 3, 5],
    );
  } finally {
    fs.rmSync(run.tmp, { recursive: true, force: true });
  }
});

test('eval/visual-eval.mjs detects step-2 text & formula foreignObject.vlm-fo overlap and deducts score', () => {
  const fixture = [
    JSON.stringify({ t: 'text', md: '展示含公式的分步图。' }),
    JSON.stringify({
      t: 'view',
      kind: 'steps',
      title: '公式与步骤重叠测试',
      alt: '两步图，第 2 步包含公式与文字重叠',
      steps: [{ md: '第一步：基础框' }, { md: '第二步：质能公式与说明重叠' }],
      svg:
        '<svg viewBox="0 0 600 180">' +
        '<rect x="20" y="20" width="160" height="70" rx="8" style="fill:var(--accent-soft);stroke:var(--accent)"/>' +
        '<text x="100" y="60" text-anchor="middle" font-size="15">起始框</text>' +
        '<g data-step="2" transform="scale(0.2)">' +
        '<rect x="1100" y="100" width="1200" height="400" rx="40" style="fill:var(--sheet);stroke:var(--ink-3)"/>' +
        '<text x="1700" y="260" text-anchor="middle" font-size="80">$E = mc^2$</text>' +
        '<text x="1700" y="268" text-anchor="middle" font-size="80">重叠公式说明</text>' +
        '</g></svg>',
    }),
  ].join('\n');
  const run = runEvalDryRun(fixture);
  try {
    assert.equal(run.exitCode, 0, `Dry-run failed:\n${run.stdout}\n${run.stderr}`);
    const item = run.results.results[0];
    assert.equal(item.answered, true);
    const stepsFig = item.layout.figs[0];
    assert.ok(stepsFig.formulas >= 1, `Expected formula foreignObject.vlm-fo to be measured, got ${JSON.stringify(stepsFig)}`);
    assert.ok(stepsFig.steps.length === 2, `Expected 2 steps measured, got ${JSON.stringify(stepsFig.steps)}`);
    assert.ok(stepsFig.steps[1].overlaps > 0, `Expected step 2 overlap > 0, got ${JSON.stringify(stepsFig.steps)}`);
    assert.ok(item.layout.overlaps > 0, `Expected aggregated layout.overlaps > 0`);
    assert.ok(item.score < 100, `Expected score deduction for step-2 formula overlap, got ${item.score}`);
    assert.ok(run.summary.includes('第 2 步'), `Expected step 2 detail in summary.md:\n${run.summary}`);
  } finally {
    fs.rmSync(run.tmp, { recursive: true, force: true });
  }
});

test('eval/visual-eval.mjs ignores forbidden <set>/<animateMotion> in anim.smil and penalizes gate failures', () => {
  const fixture = [
    JSON.stringify({ t: 'text', md: '用禁用 SMIL 标签测试门禁和动效统计。' }),
    JSON.stringify({
      t: 'view',
      kind: 'draw',
      title: '禁用动效标签',
      alt: '包含 set 和 animateMotion',
      svg:
        '<svg viewBox="0 0 600 180">' +
        '<rect x="20" y="40" width="160" height="80" rx="8" style="fill:var(--accent-soft);stroke:var(--accent)"/>' +
        '<text x="100" y="85" text-anchor="middle" font-size="15">节点一</text>' +
        '<line x1="180" y1="80" x2="360" y2="80" style="stroke:var(--accent);stroke-width:2"/>' +
        '<rect x="360" y="40" width="160" height="80" rx="8" style="fill:var(--sheet);stroke:var(--ink-3)"/>' +
        '<text x="440" y="85" text-anchor="middle" font-size="15">节点二</text>' +
        '<set attributeName="opacity" to="1"/>' +
        '<animateMotion dur="2s" path="M0,0 L10,10"/>' +
        '</svg>',
    }),
  ].join('\n');
  const run = runEvalDryRun(fixture);
  try {
    assert.equal(run.exitCode, 0, `Dry-run failed:\n${run.stdout}\n${run.stderr}`);
    const item = run.results.results[0];
    assert.equal(item.answered, true);
    assert.equal(item.anim.smil, 0, `Forbidden <set>/<animateMotion> must not count as SMIL: ${JSON.stringify(item.anim)}`);
    assert.equal(item.anim.any, false, `Expected anim.any to be false without valid animation`);
    assert.equal(item.gates.ok, false, `Expected gates.ok to be false`);
    assert.ok(item.gates.failed.includes('svg_forbidden_tags'), `Expected svg_forbidden_tags in gates.failed: ${JSON.stringify(item.gates)}`);
    assert.ok(item.score < 90, `Expected score deduction for no valid anim + gate failure, got ${item.score}`);
    assert.ok(run.summary.includes('门禁失败') && run.summary.includes('门禁：'), `Expected gate failure in summary.md:\n${run.summary}`);
  } finally {
    fs.rmSync(run.tmp, { recursive: true, force: true });
  }
});

test('eval/visual-eval.mjs records qa.dropped > 0, deducts score, and shows dropped count in summary.md', () => {
  const fixture = [
    JSON.stringify({ t: 'text', md: '保留正文，但损坏的图块会被修图链路丢弃。' }),
    JSON.stringify({
      t: 'view',
      kind: 'draw',
      title: '缺少 viewBox 的损坏图',
      alt: '损坏图',
      svg: '<svg><rect x="0" y="0" width="100" height="50"></svg>',
    }),
  ].join('\n');
  const run = runEvalDryRun(fixture);
  try {
    assert.equal(run.exitCode, 0, `Dry-run failed:\n${run.stdout}\n${run.stderr}`);
    const item = run.results.results[0];
    assert.equal(item.answered, true);
    assert.ok(item.dropped >= 1, `Expected qa.dropped >= 1, got ${item.dropped}`);
    assert.ok(item.score < 100, `Expected score deduction when blocks are dropped, got ${item.score}`);
    assert.ok(run.summary.includes('丢块') && run.summary.includes('修图丢弃'), `Expected dropped count in summary.md:\n${run.summary}`);
  } finally {
    fs.rmSync(run.tmp, { recursive: true, force: true });
  }
});
