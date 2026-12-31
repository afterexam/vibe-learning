import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CHROME } from '../eval/harness.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const yml = fs.readFileSync(path.join(REPO, '.github', 'workflows', 'eval-live-visual.yml'), 'utf8');
const gateJob = yml.slice(yml.indexOf('\n  gate:'), yml.indexOf('\n  live-eval:'));
const liveJob = yml.slice(yml.indexOf('\n  live-eval:'));

function block(section, header) {
  const lines = section.slice(section.indexOf(header)).split('\n').slice(1);
  const pad = /^ */.exec(lines[0])[0];
  const end = lines.findIndex((l) => l.trim() && !l.startsWith(pad));
  return lines.slice(0, end < 0 ? undefined : end).map((l) => l.slice(pad.length)).join('\n');
}

const gateScript = block(gateJob, 'script: |');
const UNUSED = new Function(`${/const UNUSED = \[[\s\S]*?\n\];/.exec(gateScript)[0]}\nreturn UNUSED;`)();
const AsyncFunction = (async () => {}).constructor;

const TREE = {
  'serve.mjs': 'a1', 'template.html': 'a2', 'answer-spec.md': 'a3', 'eval/questions.json': 'a4', 'vendor/vl-svg.js': 'a5',
  '.github/workflows/eval-live-visual.yml': 'a6', 'docs/ci.md': 'b1', 'test/x.test.mjs': 'b2', 'home.html': 'b3',
  '.github/workflows/ci.yml': 'b4', 'package-lock.json': 'b5',
};

async function gate({ event = 'schedule', tree = TREE, artifacts = [], truncated = false } = {}) {
  const out = {};
  const seen = { lookups: 0, summary: '' };
  const github = {
    rest: {
      git: { getTree: async ({ tree_sha }) => {
        assert.equal(tree_sha, 'sha1');
        return { data: { truncated, tree: Object.entries(tree).map(([p, sha]) => ({ path: p, sha, mode: '100644', type: 'blob' })) } };
      } },
      actions: { listArtifactsForRepo: async ({ name }) => {
        seen.lookups++;
        return { data: { artifacts: artifacts.filter((a) => a.name === name) } };
      } },
    },
  };
  const core = { setOutput: (k, v) => { out[k] = v; }, info() {}, summary: { addRaw(s) { seen.summary += s; return this; }, write: async () => {} } };
  const context = { eventName: event, sha: 'sha1', serverUrl: 'https://github.com', repo: { owner: 'o', repo: 'r' } };
  await new AsyncFunction('github', 'context', 'core', 'require', gateScript)(github, context, core, createRequire(import.meta.url));
  return { ...out, ...seen };
}

const artifact = (name, extra = {}) => ({
  name, expired: false, created_at: '2026-12-30T23:58:19Z', workflow_run: { id: 42, repository_id: 1, head_repository_id: 1 }, ...extra,
});

test('评测：只有每天一次和手动两种触发，PR 不会跑', () => {
  const on = yml.slice(yml.indexOf('\non:'), yml.indexOf('\npermissions:'));
  assert.deepEqual([...on.matchAll(/^ {2}(\w+):/gm)].map((m) => m[1]), ['workflow_dispatch', 'schedule']);
  const crons = [...on.matchAll(/cron: "(\S+) (\S+) (\S+) (\S+) (\S+)"/g)];
  assert.equal(crons.length, 1);
  assert.match(crons[0][1], /^\d+$/);
  assert.match(crons[0][2], /^\d+$/);
  assert.match(yml, /cancel-in-progress: false/);
});

test('评测：密钥只在过了 gate 的 live-eval 里', () => {
  assert.doesNotMatch(gateJob, /secrets\.|environment:|actions\/checkout|: write\b/);
  assert.match(liveJob, /^ {4}needs: gate$/m);
  assert.match(liveJob, /^ {4}if: needs\.gate\.outputs\.should_run == 'true'$/m);
  assert.match(liveJob, /^ {4}environment: live-eval$/m);
  for (const [, ref] of yml.matchAll(/uses:\s*(\S+)/g)) assert.match(ref, /@[0-9a-f]{40}$/);
});

test('评测：同样的代码评过了就跳过，并指向上次的结果', async () => {
  const first = await gate();
  assert.equal(first.should_run, 'true');
  const again = await gate({ artifacts: [artifact(first.marker)] });
  assert.equal(again.should_run, 'false');
  assert.match(again.summary, /actions\/runs\/42/);
});

test('评测：只改了它用不到的文件也跳过，改了用得到的就再评', async () => {
  const { marker } = await gate();
  const artifacts = [artifact(marker)];
  for (const file of ['docs/ci.md', 'test/x.test.mjs', 'home.html', '.github/workflows/ci.yml', 'package-lock.json', 'test-new.mjs']) {
    assert.equal((await gate({ tree: { ...TREE, [file]: 'new' }, artifacts })).should_run, 'false', file);
  }
  for (const file of ['serve.mjs', 'template.html', 'answer-spec.md', 'eval/questions.json', 'vendor/vl-svg.js', '.github/workflows/eval-live-visual.yml', 'brand-new.mjs']) {
    assert.equal((await gate({ tree: { ...TREE, [file]: 'new' }, artifacts })).should_run, 'true', file);
  }
  const { 'vendor/vl-svg.js': gone, ...without } = TREE;
  assert.ok(gone);
  assert.equal((await gate({ tree: without, artifacts })).should_run, 'true');
});

test('评测：过期的、fork 传上来的记号不算评过', async () => {
  const { marker } = await gate();
  for (const extra of [{ expired: true }, { workflow_run: { id: 42, repository_id: 1, head_repository_id: 2 } }, { workflow_run: null }]) {
    assert.equal((await gate({ artifacts: [artifact(marker, extra)] })).should_run, 'true', JSON.stringify(extra));
  }
});

test('评测：手动触发总会跑，文件列表没取全时不花额度', async () => {
  const { marker } = await gate();
  const manual = await gate({ event: 'workflow_dispatch', artifacts: [artifact(marker)] });
  assert.equal(manual.should_run, 'true');
  assert.equal(manual.marker, marker);
  assert.equal(manual.lookups, 0);
  await assert.rejects(gate({ truncated: true }));
});

test('评测：全部题都答出来才记成评过', () => {
  const script = block(liveJob.slice(liveJob.indexOf('- name: Live eval')), 'run: |');
  const mark = liveJob.slice(liveJob.indexOf('- name: Mark this code as evaluated'));
  assert.match(mark, /^- name: .+\n\s+if: steps\.live\.outputs\.complete == 'true'\n/);
  assert.match(mark, /name: \$\{\{ needs\.gate\.outputs\.marker \}\}/);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-eval-mark-'));
  try {
    fs.writeFileSync(path.join(tmp, 'node'), '#!/bin/sh\necho "$@" > args\nexit "$FAKE_EXIT"\n', { mode: 0o755 });
    const run = (code, mode = '', limit = '') => {
      const output = path.join(tmp, 'output');
      fs.writeFileSync(output, '');
      const r = spawnSync('bash', ['-e', '-c', script], {
        cwd: tmp, encoding: 'utf8',
        env: { PATH: `${tmp}:${process.env.PATH}`, FAKE_EXIT: String(code), INPUT_MODE: mode, INPUT_LIMIT: limit, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: path.join(tmp, 'summary') },
      });
      assert.equal(r.status, code, r.stderr);
      return { complete: /^complete=true$/m.test(fs.readFileSync(output, 'utf8')), args: fs.readFileSync(path.join(tmp, 'args'), 'utf8') };
    };
    assert.equal(run(0).complete, true);
    assert.equal(run(0, 'auto', '0').complete, true);
    for (const code of [1, 2, 3]) assert.equal(run(code).complete, false, `退出码 ${code}`);
    const partial = run(0, 'auto', '1');
    assert.equal(partial.complete, false);
    assert.match(partial.args, /--limit 1/);
    const other = run(0, 'fast', '0');
    assert.equal(other.complete, false);
    assert.match(other.args, /--mode fast/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('评测：去掉名单上的文件，整条路照样走得通', { skip: !CHROME }, async () => {
  const files = execFileSync('git', ['-C', REPO, 'ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean);
  const kept = files.filter((f) => !UNUSED.some((re) => re.test(f)));
  assert.ok(kept.length < files.length);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-eval-used-'));
  try {
    for (const f of kept) {
      const to = path.join(tmp, 'repo', f);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(path.join(REPO, f), to);
    }
    await new Promise((resolve, reject) => {
      execFile(process.execPath, [path.join(tmp, 'repo', 'eval', 'visual-eval.mjs'), '--dry-run', '--limit', '1', '--out', path.join(tmp, 'out')],
        { env: { ...process.env, CHROME, GITHUB_STEP_SUMMARY: '' }, timeout: 240000 },
        (err, stdout, stderr) => (err ? reject(new Error(`${stdout}\n${stderr}`)) : resolve()));
    });
    const { results, mockHits } = JSON.parse(fs.readFileSync(path.join(tmp, 'out', 'results.json'), 'utf8'));
    assert.equal(results[0].answered, true);
    assert.equal(mockHits, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
