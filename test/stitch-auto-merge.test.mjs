import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKFLOW_PATH = path.join(REPO, '.github', 'workflows', 'stitch-auto-merge.yml');
const DOCS_CI_PATH = path.join(REPO, 'docs', 'ci.md');

const workflowText = fs.readFileSync(WORKFLOW_PATH, 'utf8');
const docsCiText = fs.readFileSync(DOCS_CI_PATH, 'utf8');

function extractStepScript(yml, stepName) {
  const stepMarker = `- name: ${stepName}\n`;
  const start = yml.indexOf(stepMarker);
  assert.notEqual(start, -1, `workflow must define step "${stepName}"`);
  const afterStep = yml.slice(start + stepMarker.length);
  const scriptMatch = /script:\s*\|\n/.exec(afterStep);
  assert.ok(scriptMatch, `step "${stepName}" must contain a script block`);
  const after = afterStep.slice(scriptMatch.index + scriptMatch[0].length);
  const lines = after.split('\n');
  const firstNonEmpty = lines.find((line) => line.trim().length > 0);
  assert.ok(firstNonEmpty, `script block in "${stepName}" must not be empty`);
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

const MAIN_OLD = '86c3d56000000000000000000000000000000001';
const MAIN_NEW = '773364c000000000000000000000000000000002';
const HEAD_A = '16199370d5be1797c89e48882075d9bd21d18e97';
const HEAD_B = '306dd292de12fae3a2a27b5984cd899a82b3c75c';
const HEAD_C = '99999990d5be1797c89e48882075d9bd21d18e99';
const TRIAL_SHA = 'abcdef1234567890abcdef1234567890abcdef12';

function makePr(number, headSha, overrides = {}) {
  return {
    number,
    state: 'open',
    draft: false,
    mergeable: true,
    changed_files: 1,
    user: { id: 315546542, type: 'Bot', login: 'google-labs-stitch[bot]' },
    head: { sha: headSha, repo: { full_name: 'afterexam/vibe-learning' } },
    base: { ref: 'main' },
    labels: [],
    ...overrides,
  };
}

async function runMergeStep({
  dryRun = false,
  forceRetest = false,
  mainSha = MAIN_NEW,
  prs = [],
  commentsByPr = {},
  behindByPr = {},
  trialConclusionByPr = {},
  updateCommentImpl,
} = {}) {
  const script = extractStepScript(workflowText, 'Check and merge one Stitch PR');
  const fn = new AsyncFunction('github', 'context', 'core', 'process', 'setTimeout', script);

  const logs = [];
  const summaryParts = [];
  let summaryWrites = 0;
  const outputs = {};
  const calls = {
    createRef: [],
    deleteRef: [],
    reposMerge: [],
    dispatch: [],
    createComment: [],
    updateComment: [],
    pullsMerge: [],
  };

  const prMap = new Map(prs.map((p) => [p.number, p]));
  const trialOwner = new Map();

  const core = {
    info(msg) { logs.push(msg); },
    warning(msg) { logs.push(`WARN:${msg}`); },
    setOutput(k, v) { outputs[k] = String(v); },
    summary: {
      addRaw(s) {
        summaryParts.push(s);
        return this;
      },
      async write() {
        summaryWrites += 1;
      },
    },
  };

  const listForRef = Symbol('checks.listForRef');
  const listComments = Symbol('issues.listComments');
  const listFiles = Symbol('pulls.listFiles');
  const pullsList = Symbol('pulls.list');

  const github = {
    rest: {
      checks: { listForRef },
      issues: {
        listComments,
        async createComment(params) {
          calls.createComment.push(params);
          return { data: { id: 9000 + calls.createComment.length } };
        },
        async updateComment(params) {
          calls.updateComment.push(params);
          if (updateCommentImpl) return updateCommentImpl(params);
          return { data: { id: params.comment_id } };
        },
      },
      pulls: {
        list: pullsList,
        listFiles,
        async get({ pull_number }) {
          return { data: prMap.get(pull_number) };
        },
        async merge(params) {
          calls.pullsMerge.push(params);
          return { data: { sha: `merged-${params.pull_number}` } };
        },
      },
      repos: {
        async getBranch() {
          return { data: { commit: { sha: mainSha } } };
        },
        async compareCommitsWithBasehead({ basehead }) {
          const head = basehead.split('...')[1];
          const pr = prs.find((p) => p.head.sha === head);
          const behind_by = pr && pr.number in behindByPr ? behindByPr[pr.number] : 1;
          return { data: { behind_by } };
        },
        async merge(params) {
          calls.reposMerge.push(params);
          const pr = prs.find((p) => p.head.sha === params.head);
          const trialSha = `${TRIAL_SHA.slice(0, 36)}${String(pr?.number ?? 0).padStart(4, '0')}`;
          trialOwner.set(trialSha, pr?.number);
          return {
            data: {
              sha: trialSha,
              html_url: `https://github.com/afterexam/vibe-learning/commit/${trialSha}`,
            },
          };
        },
      },
      git: {
        async createRef(params) {
          calls.createRef.push(params);
        },
        async deleteRef(params) {
          calls.deleteRef.push(params);
        },
      },
      actions: {
        async createWorkflowDispatch(params) {
          calls.dispatch.push(params);
        },
      },
    },
    async paginate(endpoint, params) {
      if (endpoint === pullsList) return prs;
      if (endpoint === listFiles) return [{ filename: 'template.html' }];
      if (endpoint === listComments) return commentsByPr[params.issue_number] || [];
      if (endpoint === listForRef) {
        if (params.ref === mainSha) {
          return [{ id: 1, name: 'test', status: 'completed', conclusion: 'success', app: { slug: 'github-actions' } }];
        }
        if (trialOwner.has(params.ref)) {
          const prNum = trialOwner.get(params.ref);
          const conclusion = trialConclusionByPr[prNum] || 'failure';
          return [{ id: 2, name: 'test', status: 'completed', conclusion, app: { slug: 'github-actions' } }];
        }
        return [
          { id: 10, name: 'test', status: 'completed', conclusion: 'success', app: { slug: 'github-actions' } },
          { id: 11, name: 'eval', status: 'completed', conclusion: 'success', app: { slug: 'github-actions' } },
        ];
      }
      throw new Error(`unexpected paginate endpoint: ${String(endpoint)}`);
    },
  };

  const context = { repo: { owner: 'afterexam', repo: 'vibe-learning' } };
  const fakeProcess = {
    env: {
      DRY_RUN: dryRun ? 'true' : 'false',
      FORCE_RETEST: forceRetest ? 'true' : 'false',
    },
  };
  const fastTimeout = (cb) => {
    cb();
    return 0;
  };

  await fn(github, context, core, fakeProcess, fastTimeout);
  return { logs, summary: summaryParts.join(''), summaryWrites, outputs, calls };
}

test('stitch-auto-merge.yml preserves security boundaries, SHA-pinned actions, inputs, and Next round defaults', () => {
  // All actions pinned to 40-char commit SHA
  const usesRefs = [...workflowText.matchAll(/uses:\s*([^\s#]+)/g)].map((m) => m[1]);
  assert.ok(usesRefs.length >= 3);
  for (const ref of usesRefs) {
    assert.match(ref, /@[0-9a-f]{40}$/, `action ${ref} must be pinned to 40-char SHA`);
  }

  // Concurrency and minimal permissions unchanged
  assert.match(workflowText, /group:\s*stitch-auto-merge/);
  assert.match(workflowText, /cancel-in-progress:\s*false/);
  assert.match(workflowText, /contents:\s*write/);
  assert.match(workflowText, /pull-requests:\s*write/);
  assert.match(workflowText, /checks:\s*read/);
  assert.match(workflowText, /actions:\s*write/);
  assert.doesNotMatch(workflowText, /actions\/checkout/);

  // workflow_dispatch defines force_retest with default false
  assert.match(workflowText, /force_retest:\s*\n\s*description:[^\n]*\n\s*type:\s*boolean\s*\n\s*default:\s*false/);

  // Security guardrails preserved
  assert.match(workflowText, /const STITCH_ID = 315546542;/);
  assert.match(workflowText, /pr\.user\?\.id !== STITCH_ID \|\| pr\.user\.type !== 'Bot'/);
  assert.match(workflowText, /const HOLD = 'hold';/);
  assert.match(workflowText, /const SENSITIVE = \[/);

  // All embedded JS scripts parse cleanly
  for (const stepName of ['Check and merge one Stitch PR', 'Dispatch main CI', 'Next round']) {
    const script = extractStepScript(workflowText, stepName);
    assert.doesNotThrow(() => new AsyncFunction('github', 'context', 'core', script), `${stepName} must be valid JS`);
  }

  // Next round explicitly keeps force_retest: 'false'
  const nextRoundScript = extractStepScript(workflowText, 'Next round');
  assert.match(nextRoundScript, /inputs:\s*\{\s*dry_run:\s*'false',\s*force_retest:\s*'false'\s*\}/);
});

test('skips PR with legacy failure comment on same headSha even when mainSha advances, and proceeds to healthy PR', async () => {
  const res = await runMergeStep({
    mainSha: MAIN_NEW,
    prs: [makePr(124, HEAD_A), makePr(126, HEAD_B)],
    commentsByPr: {
      124: [
        {
          id: 8088212918,
          user: { login: 'github-actions[bot]' },
          body: `<!-- stitch-auto-merge ${MAIN_OLD} ${HEAD_A} -->\n和最新的 main（${MAIN_OLD.slice(0, 7)}）合到一起后 \`test\` 没过`,
        },
      ],
      126: [],
    },
    behindByPr: { 124: 2, 126: 1 },
    trialConclusionByPr: { 126: 'success' },
  });

  // PR #124 skipped without running auto-merge-test; PR #126 tested and merged
  assert.equal(res.calls.createRef.length, 1);
  assert.equal(res.calls.reposMerge.length, 1);
  assert.equal(res.calls.reposMerge[0].head, HEAD_B);
  assert.equal(res.calls.pullsMerge.length, 1);
  assert.equal(res.calls.pullsMerge[0].pull_number, 126);
  assert.equal(res.calls.createComment.length, 0);
  assert.equal(res.calls.updateComment.length, 0);
  assert.match(res.summary, new RegExp(`#124.*${HEAD_A.slice(0, 7)}.*${MAIN_OLD.slice(0, 7)}.*跳过`));
  assert.match(res.summary, /#126：已合/);
});

test('skips PR with new-format failure comment on same headSha and ignores spoofed non-bot comments', async () => {
  const res = await runMergeStep({
    mainSha: MAIN_NEW,
    prs: [makePr(201, HEAD_A), makePr(202, HEAD_B)],
    commentsByPr: {
      201: [
        {
          id: 501,
          user: { login: 'github-actions[bot]' },
          body: `<!-- stitch-auto-merge-status -->\n<!-- stitch-auto-merge head=${HEAD_A} main=${MAIN_OLD} -->\n失败`,
        },
      ],
      202: [
        // Spoofed comment by a regular user must NOT cause PR #202 to be skipped
        {
          id: 502,
          user: { login: 'random-user' },
          body: `<!-- stitch-auto-merge-status -->\n<!-- stitch-auto-merge head=${HEAD_B} main=${MAIN_OLD} -->\n伪造失败`,
        },
        {
          id: 503,
          user: { login: 'another-bot[bot]' },
          body: `<!-- stitch-auto-merge ${MAIN_OLD} ${HEAD_B} -->\n伪造旧标记`,
        },
      ],
    },
    behindByPr: { 201: 1, 202: 1 },
    trialConclusionByPr: { 202: 'success' },
  });

  assert.equal(res.calls.reposMerge.length, 1);
  assert.equal(res.calls.reposMerge[0].head, HEAD_B);
  assert.equal(res.calls.pullsMerge.length, 1);
  assert.equal(res.calls.pullsMerge[0].pull_number, 202);
  assert.match(res.summary, new RegExp(`#201.*${HEAD_A.slice(0, 7)}.*${MAIN_OLD.slice(0, 7)}.*跳过`));
});

test('creates single status comment on first failure and updates in-place on subsequent failure after new commit', async () => {
  // First failure on HEAD_A -> creates comment
  const first = await runMergeStep({
    mainSha: MAIN_OLD,
    prs: [makePr(301, HEAD_A)],
    commentsByPr: { 301: [] },
    behindByPr: { 301: 1 },
    trialConclusionByPr: { 301: 'failure' },
  });

  assert.equal(first.calls.createComment.length, 1);
  assert.equal(first.calls.updateComment.length, 0);
  const firstBody = first.calls.createComment[0].body;
  assert.match(firstBody, /<!-- stitch-auto-merge-status -->/);
  assert.match(firstBody, new RegExp(`<!-- stitch-auto-merge head=${HEAD_A} main=${MAIN_OLD} -->`));

  // New commit HEAD_B pushed and fails again -> updates existing bot comment in-place
  const second = await runMergeStep({
    mainSha: MAIN_NEW,
    prs: [makePr(301, HEAD_B)],
    commentsByPr: {
      301: [
        { id: 777, user: { login: 'github-actions[bot]' }, body: firstBody },
      ],
    },
    behindByPr: { 301: 1 },
    trialConclusionByPr: { 301: 'failure' },
  });

  assert.equal(second.calls.createComment.length, 0);
  assert.equal(second.calls.updateComment.length, 1);
  assert.equal(second.calls.updateComment[0].comment_id, 777);
  const secondBody = second.calls.updateComment[0].body;
  assert.match(secondBody, /<!-- stitch-auto-merge-status -->/);
  assert.match(secondBody, new RegExp(`<!-- stitch-auto-merge head=${HEAD_B} main=${MAIN_NEW} -->`));
});

test('upgrades legacy bot comment in-place on new commit failure and falls back to createComment on 404', async () => {
  // Upgrades latest legacy bot comment in-place
  const upgraded = await runMergeStep({
    mainSha: MAIN_NEW,
    prs: [makePr(302, HEAD_B)],
    commentsByPr: {
      302: [
        { id: 801, user: { login: 'github-actions[bot]' }, body: `<!-- stitch-auto-merge ${MAIN_OLD} ${HEAD_A} -->\nold1` },
        { id: 802, user: { login: 'github-actions[bot]' }, body: `<!-- stitch-auto-merge ${MAIN_OLD} ${HEAD_A} -->\nold2` },
      ],
    },
    behindByPr: { 302: 1 },
    trialConclusionByPr: { 302: 'failure' },
  });

  assert.equal(upgraded.calls.createComment.length, 0);
  assert.equal(upgraded.calls.updateComment.length, 1);
  assert.equal(upgraded.calls.updateComment[0].comment_id, 802);

  // If existing comment was deleted mid-run (404), falls back to createComment
  const fallback = await runMergeStep({
    mainSha: MAIN_NEW,
    prs: [makePr(302, HEAD_B)],
    commentsByPr: {
      302: [
        { id: 802, user: { login: 'github-actions[bot]' }, body: `<!-- stitch-auto-merge-status -->\n<!-- stitch-auto-merge head=${HEAD_A} main=${MAIN_OLD} -->` },
      ],
    },
    behindByPr: { 302: 1 },
    trialConclusionByPr: { 302: 'failure' },
    updateCommentImpl: async () => {
      const err = new Error('Not Found');
      err.status = 404;
      throw err;
    },
  });

  assert.equal(fallback.calls.updateComment.length, 1);
  assert.equal(fallback.calls.createComment.length, 1);
});

test('force_retest=true with dry_run=false retests skipped PR without new commits and updates comment or merges', async () => {
  const res = await runMergeStep({
    dryRun: false,
    forceRetest: true,
    mainSha: MAIN_NEW,
    prs: [makePr(401, HEAD_A)],
    commentsByPr: {
      401: [
        {
          id: 901,
          user: { login: 'github-actions[bot]' },
          body: `<!-- stitch-auto-merge-status -->\n<!-- stitch-auto-merge head=${HEAD_A} main=${MAIN_OLD} -->`,
        },
      ],
    },
    behindByPr: { 401: 1 },
    trialConclusionByPr: { 401: 'success' },
  });

  assert.equal(res.calls.reposMerge.length, 1);
  assert.equal(res.calls.pullsMerge.length, 1);
  assert.equal(res.calls.pullsMerge[0].pull_number, 401);
  assert.equal(res.outputs.merged, 'true');
});

test('behind_by === 0 skips auto-merge-test and merges directly', async () => {
  const res = await runMergeStep({
    dryRun: false,
    forceRetest: false,
    mainSha: MAIN_NEW,
    prs: [makePr(402, HEAD_A)],
    commentsByPr: {
      402: [
        {
          id: 902,
          user: { login: 'github-actions[bot]' },
          body: `<!-- stitch-auto-merge-status -->\n<!-- stitch-auto-merge head=${HEAD_A} main=${MAIN_OLD} -->`,
        },
      ],
    },
    behindByPr: { 402: 0 },
  });

  assert.equal(res.calls.createRef.length, 0);
  assert.equal(res.calls.pullsMerge.length, 1);
  assert.equal(res.calls.pullsMerge[0].pull_number, 402);
});

test('dry_run reports skipped failing PRs, up-to-date PRs, and PRs that will run auto-merge-test without mutating state', async () => {
  const res = await runMergeStep({
    dryRun: true,
    forceRetest: true, // must not execute test or merge while dry_run=true
    mainSha: MAIN_NEW,
    prs: [makePr(501, HEAD_A), makePr(502, HEAD_B), makePr(503, HEAD_C)],
    commentsByPr: {
      501: [
        {
          id: 951,
          user: { login: 'github-actions[bot]' },
          body: `<!-- stitch-auto-merge ${MAIN_OLD} ${HEAD_A} -->\nfailed`,
        },
      ],
      502: [],
      503: [],
    },
    behindByPr: { 501: 2, 502: 1, 503: 0 },
  });

  assert.equal(res.calls.createRef.length, 0);
  assert.equal(res.calls.pullsMerge.length, 0);
  assert.equal(res.calls.createComment.length, 0);
  assert.equal(res.calls.updateComment.length, 0);

  assert.match(res.summary, new RegExp(`#501：已因当前 headSha（${HEAD_A.slice(0, 7)}）在 main（${MAIN_OLD.slice(0, 7)}）上失败跳过`));
  assert.match(res.summary, /#502：将执行 auto-merge-test，过了就合/);
  assert.match(res.summary, /#503：已包含最新 main，可直接合/);
});

test('docs/ci.md documents headSha deduplication, in-place comment updates, and force_retest consistently', () => {
  assert.doesNotMatch(docsCiText, /等 `main` 或 PR 有新提交再测/);
  assert.match(docsCiText, /<!-- stitch-auto-merge-status -->/);
  assert.match(docsCiText, /headSha/);
  assert.match(docsCiText, /force_retest/);
  assert.match(docsCiText, /原地更新/);
});
