import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKFLOW_PATH = path.join(REPO, '.github', 'workflows', 'eval-live-visual.yml');
const AUTO_MERGE_PATH = path.join(REPO, '.github', 'workflows', 'stitch-auto-merge.yml');
const DOCS_CI_PATH = path.join(REPO, 'docs', 'ci.md');

const workflowText = fs.readFileSync(WORKFLOW_PATH, 'utf8');

function sliceJob(yml, jobName, nextJobName) {
  const start = yml.indexOf(`\n  ${jobName}:`);
  assert.notEqual(start, -1, `workflow must define job ${jobName}`);
  const end = nextJobName ? yml.indexOf(`\n  ${nextJobName}:`, start + 1) : yml.length;
  assert.ok(end > start, `job ${nextJobName} must appear after ${jobName}`);
  return yml.slice(start, end);
}

function extractIndentedBlock(section, headerRegex) {
  const match = headerRegex.exec(section);
  assert.ok(match, `expected block matching ${headerRegex}`);
  const after = section.slice(match.index + match[0].length);
  const lines = after.split('\n');
  const firstNonEmpty = lines.find((line) => line.trim().length > 0);
  assert.ok(firstNonEmpty, 'indented block must not be empty');
  const indent = firstNonEmpty.match(/^ */)[0].length;
  const collected = [];
  for (const line of lines) {
    if (line.trim().length === 0) {
      collected.push('');
      continue;
    }
    const lineIndent = line.match(/^ */)[0].length;
    if (lineIndent < indent) break;
    collected.push(line.slice(indent));
  }
  return collected.join('\n');
}

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

async function runGateScript({ eventName, payload = {}, files = [], paginateImpl }) {
  const gateJob = sliceJob(workflowText, 'gate', 'live-eval');
  const script = extractIndentedBlock(gateJob, /script:\s*\|\n/);
  const fn = new AsyncFunction('github', 'context', 'core', script);

  const outputs = {};
  const logs = [];
  const warnings = [];
  let paginateCalls = 0;

  const core = {
    setOutput(k, v) {
      outputs[k] = String(v);
    },
    info(msg) {
      logs.push(msg);
    },
    warning(msg) {
      warnings.push(msg);
    },
  };

  const github = {
    rest: {
      pulls: {
        listFiles: Symbol('pulls.listFiles'),
      },
    },
    async paginate(endpoint, params) {
      paginateCalls += 1;
      assert.equal(endpoint, github.rest.pulls.listFiles);
      if (paginateImpl) return paginateImpl(params);
      return files;
    },
  };

  const context = {
    eventName,
    repo: { owner: 'afterexam', repo: 'vibe-learning' },
    payload,
  };

  await fn(github, context, core);
  return { outputs, logs, warnings, paginateCalls };
}

function makePrPayload({
  login = 'google-labs-stitch[bot]',
  headRef = 'stitch/example-branch',
  headRepo = 'afterexam/vibe-learning',
  action = 'synchronize',
  labels = [],
  label = undefined,
  changedFiles = 1,
  number = 101,
} = {}) {
  return {
    action,
    label,
    pull_request: {
      number,
      changed_files: changedFiles,
      user: { login },
      head: {
        ref: headRef,
        repo: headRepo ? { full_name: headRepo } : null,
      },
      labels: labels.map((name) => ({ name })),
    },
  };
}

test('eval-live-visual.yml enforces secret-less gate, isolated live-eval, eval summary, and SHA-pinned actions', () => {
  const gateJob = sliceJob(workflowText, 'gate', 'live-eval');
  const liveEvalJob = sliceJob(workflowText, 'live-eval', 'eval');
  const evalJob = sliceJob(workflowText, 'eval', null);

  // Every third-party action must be pinned to a full 40-char commit SHA
  const usesRefs = [...workflowText.matchAll(/uses:\s*([^\s#]+)/g)].map((m) => m[1]);
  assert.ok(usesRefs.length >= 5, 'workflow should reference pinned actions');
  for (const ref of usesRefs) {
    assert.match(ref, /@[0-9a-f]{40}$/, `action ${ref} must be pinned to a full 40-char commit SHA`);
  }

  // gate: no environment, no checkout, read-only contents & pull-requests
  assert.doesNotMatch(gateJob, /^\s*environment:/m, 'gate must not declare environment');
  assert.doesNotMatch(gateJob, /actions\/checkout/, 'gate must not checkout PR code');
  assert.match(gateJob, /contents:\s*read/);
  assert.match(gateJob, /pull-requests:\s*read/);
  assert.doesNotMatch(gateJob, /:\s*write\b/, 'gate must not request write permissions');

  // live-eval: depends on gate, gated on should_run, owns environment: live-eval and pull-requests: write
  assert.match(liveEvalJob, /^\s{4}needs:\s*gate\b/m);
  assert.match(liveEvalJob, /^\s{4}if:\s*needs\.gate\.outputs\.should_run == 'true'/m);
  assert.match(liveEvalJob, /^\s{4}environment:\s*live-eval\b/m);
  assert.match(liveEvalJob, /pull-requests:\s*write/);

  // eval: summary job, depends on [gate, live-eval], exact always() condition, no environment, no checkout
  assert.match(evalJob, /^\s{4}needs:\s*\[gate,\s*live-eval\]/m);
  assert.match(
    evalJob,
    /^\s{4}if:\s*always\(\)\s*&&\s*\(needs\.gate\.result != 'success'\s*\|\|\s*needs\.gate\.outputs\.eligible == 'true'\)/m,
  );
  assert.doesNotMatch(evalJob, /^\s*environment:/m, 'eval summary job must not declare environment');
  assert.doesNotMatch(evalJob, /actions\/checkout/, 'eval summary job must not checkout PR code');
  assert.doesNotMatch(evalJob, /:\s*write\b/, 'eval summary job must not request write permissions');
});

test('gate allows workflow_dispatch and schedule without calling pulls.listFiles', async () => {
  for (const eventName of ['workflow_dispatch', 'schedule']) {
    const res = await runGateScript({ eventName });
    assert.equal(res.outputs.eligible, 'true');
    assert.equal(res.outputs.should_run, 'true');
    assert.equal(res.outputs.reason, eventName);
    assert.equal(res.paginateCalls, 0);
  }
});

test('gate skips non-visual Stitch PRs with eligible=true and should_run=false', async () => {
  const nonVisualFiles = [
    '.github/workflows/ci.yml',
    '.github/workflows/release.yml',
    '.github/workflows/stitch-auto-merge.yml',
    '.githooks/pre-commit',
    'docs/ci.md',
    'scripts/check-syntax.sh',
    'install.sh',
    'install.ps1',
    'setup.mjs',
    'mac/make-app.mjs',
    'test/install-scripts.test.mjs',
    'test-harden.mjs',
    'antigravity/app.html',
    'mcp-server.mjs',
    'AGENTS.md',
    'README.md',
    'sentry.mjs',
    'feedback.mjs',
  ];

  const res = await runGateScript({
    eventName: 'pull_request',
    payload: makePrPayload({ changedFiles: nonVisualFiles.length }),
    files: nonVisualFiles.map((filename) => ({ filename })),
  });

  assert.equal(res.outputs.eligible, 'true');
  assert.equal(res.outputs.should_run, 'false');
  assert.equal(res.outputs.reason, 'non-visual-paths-only');
  assert.equal(res.outputs.changed_count, String(nonVisualFiles.length));
  assert.equal(res.paginateCalls, 1);
});

test('gate triggers live-eval for every whitelisted visual/eval path and renamed previous_filename', async () => {
  const visualFiles = [
    'template.html',
    'home.html',
    'answer-spec.md',
    'topic-spec.md',
    'schema.md',
    'render.mjs',
    'answer-repair.mjs',
    'view-schema.mjs',
    'visual-validator.mjs',
    'check.mjs',
    'serve.mjs',
    'vendor/vl-svg.js',
    'assets/logo.svg',
    'eval/visual-eval.mjs',
    'package.json',
    'package-lock.json',
    '.github/workflows/eval-live-visual.yml',
  ];

  for (const file of visualFiles) {
    const res = await runGateScript({
      eventName: 'pull_request',
      payload: makePrPayload({ changedFiles: 2 }),
      files: [{ filename: 'docs/ci.md' }, { filename: file }],
    });
    assert.equal(res.outputs.eligible, 'true', file);
    assert.equal(res.outputs.should_run, 'true', `${file} must trigger live-eval`);
    assert.equal(res.outputs.reason, 'visual-path-match', file);
  }

  // Renamed from visual path to non-visual path must still trigger live-eval
  const renamed = await runGateScript({
    eventName: 'pull_request',
    payload: makePrPayload({ changedFiles: 1 }),
    files: [{ filename: 'docs/archived-render.txt', previous_filename: 'render.mjs' }],
  });
  assert.equal(renamed.outputs.eligible, 'true');
  assert.equal(renamed.outputs.should_run, 'true');
  assert.equal(renamed.outputs.reason, 'visual-path-match');
});

test('gate fails open when PR file list is incomplete', async () => {
  const res = await runGateScript({
    eventName: 'pull_request',
    payload: makePrPayload({ changedFiles: 3500 }),
    files: [{ filename: 'docs/ci.md' }],
  });
  assert.equal(res.outputs.eligible, 'true');
  assert.equal(res.outputs.should_run, 'true');
  assert.equal(res.outputs.reason, 'incomplete-file-list');
  assert.equal(res.warnings.length, 1);
});

test('gate honors live-eval label override and skips non-eligible or fork PRs', async () => {
  // Human PR with live-eval label added -> bypasses path filter
  const labeled = await runGateScript({
    eventName: 'pull_request',
    payload: makePrPayload({
      login: 'maintainer',
      headRef: 'feat/docs-only',
      action: 'labeled',
      labels: ['live-eval'],
      label: { name: 'live-eval' },
      changedFiles: 1,
    }),
  });
  assert.equal(labeled.outputs.eligible, 'true');
  assert.equal(labeled.outputs.should_run, 'true');
  assert.equal(labeled.outputs.reason, 'live-eval-label');
  assert.equal(labeled.paginateCalls, 0);

  // Unrelated label added on Stitch PR -> not eligible
  const unrelatedLabel = await runGateScript({
    eventName: 'pull_request',
    payload: makePrPayload({
      action: 'labeled',
      labels: ['hold'],
      label: { name: 'hold' },
    }),
  });
  assert.equal(unrelatedLabel.outputs.eligible, 'false');
  assert.equal(unrelatedLabel.outputs.should_run, 'false');
  assert.equal(unrelatedLabel.paginateCalls, 0);

  // Ordinary human PR without live-eval label -> not eligible
  const humanPr = await runGateScript({
    eventName: 'pull_request',
    payload: makePrPayload({
      login: 'contributor',
      headRef: 'fix/typo',
      action: 'opened',
      labels: [],
    }),
  });
  assert.equal(humanPr.outputs.eligible, 'false');
  assert.equal(humanPr.outputs.should_run, 'false');
  assert.equal(humanPr.paginateCalls, 0);

  // Fork PR with live-eval label or Stitch login -> not eligible
  const forkPr = await runGateScript({
    eventName: 'pull_request',
    payload: makePrPayload({
      headRepo: 'external-user/vibe-learning',
      labels: ['live-eval'],
      action: 'synchronize',
    }),
  });
  assert.equal(forkPr.outputs.eligible, 'false');
  assert.equal(forkPr.outputs.should_run, 'false');
  assert.equal(forkPr.paginateCalls, 0);
});

test('eval summary job exits with expected status and writes Job Summary', (t) => {
  const evalJob = sliceJob(workflowText, 'eval', null);
  const runScript = extractIndentedBlock(evalJob, /run:\s*\|\n/);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-eval-summary-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const execSummary = (env) => {
    const summaryFile = path.join(tmpDir, `summary-${Math.random().toString(36).slice(2)}.md`);
    const res = spawnSync('bash', ['-euo', 'pipefail', '-c', runScript], {
      encoding: 'utf8',
      env: { ...process.env, GITHUB_STEP_SUMMARY: summaryFile, ...env },
    });
    const summary = fs.existsSync(summaryFile) ? fs.readFileSync(summaryFile, 'utf8') : '';
    return { status: res.status, stderr: res.stderr, summary };
  };

  // Non-visual skipped -> exit 0 + skip reason + changed count + live-eval label hint
  const skipped = execSummary({
    GATE_RESULT: 'success',
    LIVE_RESULT: 'skipped',
    SHOULD_RUN: 'false',
    GATE_REASON: 'non-visual-paths-only',
    CHANGED_COUNT: '3',
  });
  assert.equal(skipped.status, 0, skipped.stderr);
  assert.match(skipped.summary, /已跳过/);
  assert.match(skipped.summary, /变更文件数：3/);
  assert.match(skipped.summary, /`live-eval`/);

  // Visual passed -> exit 0
  const passed = execSummary({
    GATE_RESULT: 'success',
    LIVE_RESULT: 'success',
    SHOULD_RUN: 'true',
    GATE_REASON: 'visual-path-match',
    CHANGED_COUNT: '2',
  });
  assert.equal(passed.status, 0, passed.stderr);
  assert.match(passed.summary, /已通过/);

  // Visual failed -> exit 1
  const failed = execSummary({
    GATE_RESULT: 'success',
    LIVE_RESULT: 'failure',
    SHOULD_RUN: 'true',
    GATE_REASON: 'visual-path-match',
    CHANGED_COUNT: '2',
  });
  assert.equal(failed.status, 1);
  assert.match(failed.summary, /失败/);

  // Gate failed -> exit 1
  const gateFailed = execSummary({
    GATE_RESULT: 'failure',
    LIVE_RESULT: 'skipped',
    SHOULD_RUN: '',
    GATE_REASON: '',
    CHANGED_COUNT: '',
  });
  assert.equal(gateFailed.status, 1);
  assert.match(gateFailed.summary, /前置门禁失败/);
});

test('stitch-auto-merge.yml remains compatible with gate/live-eval/eval check statuses and docs/ci.md is consistent', () => {
  const autoMerge = fs.readFileSync(AUTO_MERGE_PATH, 'utf8');
  assert.match(autoMerge, /checks\(pr\.head\.sha,\s*\['test',\s*'eval'\]\)/);
  assert.match(autoMerge, /const OK = new Set\(\['success',\s*'skipped',\s*'neutral'\]\)/);

  const docsCi = fs.readFileSync(DOCS_CI_PATH, 'utf8');
  assert.doesNotMatch(docsCi, /Review deployments\s*→\s*Approve/);
  assert.doesNotMatch(docsCi, /每次都要人批准/);
  assert.match(docsCi, /google-labs-stitch\[bot\]/);
  assert.match(docsCi, /gate/);
  assert.match(docsCi, /live-eval/);
});
