import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const yml = fs.readFileSync(new URL('../.github/workflows/stitch-auto-merge.yml', import.meta.url), 'utf8');
const script = (() => {
  const lines = yml.slice(yml.indexOf('- name: Check and merge one Stitch PR')).split('\n');
  const start = lines.findIndex((l) => /^\s*script: \|$/.test(l)) + 1;
  const pad = /^ */.exec(lines[start])[0];
  const end = lines.findIndex((l, i) => i > start && l.trim() && !l.startsWith(pad));
  return lines.slice(start, end).map((l) => l.slice(pad.length)).join('\n');
})();
const AsyncFunction = (async () => {}).constructor;

const check = (name, conclusion = 'success') => ({ name, conclusion, status: conclusion ? 'completed' : 'in_progress', app: { slug: 'github-actions' }, id: 1 });
const green = [check('test')];

async function run({ behind = 1, ahead = 1, trialTest = 'success', mainChecks = green, prChecks = green, mainMoves = false, prMoves = false, refuse = false, label = '', dry = false, commented = false, file = 'template.html' } = {}) {
  const calls = { ref: [], dispatch: [], merge: [], comment: [], log: [], out: {}, deleted: 0 };
  let tested = false;
  const pr = () => ({
    number: 7, title: '标题', state: 'open', draft: false, mergeable: true, changed_files: 1,
    user: { id: 315546542, type: 'Bot' }, base: { ref: 'main' },
    head: { sha: tested && prMoves ? 'head2' : 'head1', ref: 'stitch/x', repo: { full_name: 'o/r' } },
    labels: label ? [{ name: label }] : [],
  });
  const lists = {
    checks: ({ ref }) => (ref === 'main1' ? mainChecks : ref === 'trial1' ? (tested = true, [check('test', trialTest)]) : prChecks),
    comments: () => (commented ? [{ user: { login: 'github-actions[bot]' }, body: '<!-- stitch-auto-merge main1 head1 -->' }] : []),
    files: () => [{ filename: file }],
    pulls: () => [pr()],
  };
  const github = {
    paginate: async (name, args) => lists[name](args),
    rest: {
      checks: { listForRef: 'checks' },
      issues: { listComments: 'comments', createComment: async (a) => calls.comment.push(a.body) },
      pulls: { list: 'pulls', listFiles: 'files', get: async () => ({ data: pr() }) },
      repos: {
        getBranch: async () => ({ data: { commit: { sha: tested && mainMoves ? 'main2' : 'main1' } } }),
        compareCommitsWithBasehead: async () => ({ data: { behind_by: behind, ahead_by: ahead } }),
        merge: async (a) => { calls.merge.push(a); return { data: { sha: 'trial1', html_url: 'url' } }; },
      },
      git: {
        createRef: async () => {},
        deleteRef: async () => { calls.deleted++; },
        updateRef: async (a) => { if (refuse) throw Object.assign(new Error('no'), { status: 422 }); calls.ref.push(a); },
      },
      actions: { createWorkflowDispatch: async (a) => calls.dispatch.push(`${a.workflow_id}@${a.ref}`) },
    },
  };
  const core = { info: (s) => calls.log.push(s), setOutput: (k, v) => { calls.out[k] = v; }, summary: { addRaw() {}, write: async () => {} } };
  await new AsyncFunction('github', 'context', 'core', 'process', 'setTimeout', script)(
    github, { repo: { owner: 'o', repo: 'r' } }, core, { env: { DRY_RUN: String(dry) } }, (f) => setImmediate(f));
  return calls;
}

test('自动合：main 快进到测过的那个提交，不在 main 上再跑一遍 ci', async () => {
  const c = await run();
  assert.deepEqual(c.ref, [{ owner: 'o', repo: 'r', ref: 'heads/main', sha: 'trial1', force: false }]);
  assert.deepEqual(c.dispatch, ['ci.yml@auto-merge-test']);
  assert.equal(c.merge[0].commit_message, 'Merge pull request #7 from o/stitch/x\n\n标题');
  assert.equal(c.out.merged, 'true');
  assert.ok(c.deleted >= 1);
});

test('自动合：PR 已经带着最新 main 时，直接快进到它自己的提交，不再测', async () => {
  const c = await run({ behind: 0 });
  assert.equal(c.ref[0].sha, 'head1');
  assert.deepEqual(c.dispatch, []);
});

test('自动合：没测过、测红、main 或 PR 变了、被拒绝时，main 都不动', async () => {
  const cases = {
    测红: { trialTest: 'failure' },
    被取消: { trialTest: 'cancelled' },
    没跑完: { trialTest: null },
    'main 变了': { mainMoves: true },
    'PR 变了': { prMoves: true },
    '不是快进': { refuse: true },
    '已经在 main 里': { behind: 0, ahead: 0 },
    'main 红着': { mainChecks: [check('test', 'failure')] },
    'main 没跑完': { mainChecks: [check('test', null)] },
    'main 没测过': { mainChecks: [] },
    'PR 有一份没跑完': { prChecks: [...green, check('tests 1/5', null)] },
    'PR 有一份红了': { prChecks: [...green, check('tests 1/5', 'failure')] },
    'PR 没有总结果': { prChecks: [check('tests 1/5')] },
    '给 PR 手动跑的评测红了': { prChecks: [...green, check('live-eval', 'failure')] },
    '测红过': { commented: true },
    hold: { label: 'hold' },
    空跑: { dry: true },
  };
  for (const [name, opts] of Object.entries(cases)) {
    const c = await run(opts);
    assert.deepEqual(c.ref, [], name);
    assert.equal(c.out.merged, undefined, name);
  }
  assert.equal((await run({ trialTest: 'failure' })).comment.length, 1);
});

test('自动合：改了检查自己的规则，要人看', async () => {
  for (const file of ['eslint.config.mjs', 'eslint-suppressions.json', 'eval/visual-eval.mjs', 'eval/questions.json']) {
    const c = await run({ file });
    assert.deepEqual(c.ref, [], file);
    assert.match(c.log.join('\n'), /要人看/, file);
  }
});

test('自动合：只等 ci，不等真模型评测', () => {
  assert.match(yml, /workflows: \[ci\]\n/);
  assert.doesNotMatch(yml, /eval-live-visual|'eval'/);
});

test('自动合：合完只启动下一轮，工作流里没有别的地方会动 main', () => {
  assert.match(yml, /- name: Next round\n\s+if: steps\.merge\.outputs\.merged == 'true'/);
  assert.equal(yml.match(/updateRef|pulls\.merge/g).length, 1);
  assert.doesNotMatch(yml, /force: true/);
});
