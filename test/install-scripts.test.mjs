import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const INSTALL_SH = path.join(REPO, 'install.sh');
const INSTALL_PS1 = path.join(REPO, 'install.ps1');
const CHECK_SYNTAX_SH = path.join(REPO, 'scripts', 'check-syntax.sh');
const PACKAGE_JSON = path.join(REPO, 'package.json');
const README_MD = path.join(REPO, 'README.md');
const LICENSE_FILE = path.join(REPO, 'LICENSE');
const CI_YML = path.join(REPO, '.github', 'workflows', 'ci.yml');
const RELEASE_YML = path.join(REPO, '.github', 'workflows', 'release.yml');

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function sha256File(filePath) {
  return sha256Buffer(fs.readFileSync(filePath));
}

function makeExecutable(filePath, content) {
  fs.writeFileSync(filePath, content, { encoding: 'utf8', mode: 0o755 });
}

function createTarGz(stageDir, rootName, outPath) {
  execFileSync('tar', ['-czf', outPath, '-C', stageDir, rootName]);
}

function createInstallHarness(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-install-test-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const binDir = path.join(tmp, 'bin');
  const homeDir = path.join(tmp, 'home');
  const installDir = path.join(tmp, 'skill');
  const dataDir = path.join(tmp, 'data');
  const tmpWorkDir = path.join(tmp, 'tmpdir');
  const fixturesDir = path.join(tmp, 'fixtures');
  const curlLog = path.join(tmp, 'curl.log');
  const routesFile = path.join(tmp, 'routes.json');

  for (const d of [binDir, homeDir, dataDir, tmpWorkDir, fixturesDir]) {
    fs.mkdirSync(d, { recursive: true });
  }

  // Build a minimal valid Vibe Learning release tarball
  const appStage = path.join(tmp, 'app-stage');
  const appRoot = path.join(appStage, 'vibe-learning-v1.0.0');
  fs.mkdirSync(appRoot, { recursive: true });
  fs.writeFileSync(path.join(appRoot, 'serve.mjs'), '// stub serve.mjs\n', 'utf8');
  fs.writeFileSync(
    path.join(appRoot, 'setup.mjs'),
    `import fs from 'node:fs';\nimport path from 'node:path';\nfs.writeFileSync(path.join(process.env.VIBE_LEARNING_HOME, 'setup-ran.txt'), 'ok\\n');\n`,
    'utf8',
  );
  const validAppTar = path.join(fixturesDir, 'vibe-learning-v1.0.0.tar.gz');
  createTarGz(appStage, 'vibe-learning-v1.0.0', validAppTar);
  const validAppSha = sha256File(validAppTar);

  const tamperedAppTar = path.join(fixturesDir, 'vibe-learning-v1.0.0-tampered.tar.gz');
  fs.writeFileSync(tamperedAppTar, Buffer.concat([fs.readFileSync(validAppTar), Buffer.from('TAMPERED')]));

  // Build a minimal valid Node.js tarball whose bin/node proxies to real Node
  const nodeStage = path.join(tmp, 'node-stage');
  const nodeRoot = path.join(nodeStage, 'node-v22.99.0-darwin-arm64');
  fs.mkdirSync(path.join(nodeRoot, 'bin'), { recursive: true });
  makeExecutable(
    path.join(nodeRoot, 'bin', 'node'),
    `#!/bin/bash\nexec "${process.execPath}" "$@"\n`,
  );
  const validNodeTar = path.join(fixturesDir, 'node-v22.99.0-darwin-arm64.tar.gz');
  createTarGz(nodeStage, 'node-v22.99.0-darwin-arm64', validNodeTar);
  const validNodeSha = sha256File(validNodeTar);

  const tamperedNodeTar = path.join(fixturesDir, 'node-v22.99.0-darwin-arm64-tampered.tar.gz');
  fs.writeFileSync(tamperedNodeTar, Buffer.from('corrupted-node-archive'));

  // Stub uname -> Darwin / arm64
  makeExecutable(
    path.join(binDir, 'uname'),
    `#!/bin/bash\ncase "\${1:-}" in\n  -s) echo Darwin ;;\n  -m) echo arm64 ;;\n  *) echo Darwin ;;\nesac\n`,
  );

  // Stub claude
  makeExecutable(path.join(binDir, 'claude'), '#!/bin/bash\nexit 0\n');

  // Stub curl backed by routes.json (maps URL -> local file path)
  makeExecutable(
    path.join(binDir, 'curl'),
    `#!/bin/bash
set -euo pipefail
out=""
url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    --retry|--retry-delay|--max-time) shift 2 ;;
    -*) shift ;;
    *) url="$1"; shift ;;
  esac
done
printf '%s\\n' "$url" >> "${curlLog}"
src="$("${process.execPath}" -e '
  const fs = require("node:fs");
  const routes = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  const hit = routes[process.argv[2]];
  if (!hit) process.exit(22);
  process.stdout.write(hit);
' "${routesFile}" "$url")"
if [ -n "$out" ]; then
  cp "$src" "$out"
else
  cat "$src"
fi
`,
  );

  function setRoutes(routes) {
    fs.writeFileSync(routesFile, JSON.stringify(routes, null, 2), 'utf8');
  }

  function runInstall(extraEnv = {}) {
    return spawnSync('bash', [INSTALL_SH], {
      cwd: REPO,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${binDir}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
        HOME: homeDir,
        TMPDIR: tmpWorkDir,
        VIBE_LEARNING_DIR: installDir,
        VIBE_LEARNING_HOME: dataDir,
        VIBE_LEARNING_NO_OPEN: '1',
        ...extraEnv,
      },
    });
  }

  return {
    tmp,
    appRoot,
    installDir,
    dataDir,
    tmpWorkDir,
    fixturesDir,
    curlLog,
    validAppTar,
    validAppSha,
    tamperedAppTar,
    validNodeTar,
    validNodeSha,
    tamperedNodeTar,
    setRoutes,
    runInstall,
  };
}

test('repository URLs are unified to afterexam/vibe-learning while LICENSE keeps original copyright', () => {
  const files = [
    ['install.sh', fs.readFileSync(INSTALL_SH, 'utf8')],
    ['install.ps1', fs.readFileSync(INSTALL_PS1, 'utf8')],
    ['package.json', fs.readFileSync(PACKAGE_JSON, 'utf8')],
    ['docs/install.md', fs.readFileSync(path.join(REPO, 'docs', 'install.md'), 'utf8')],
  ];

  for (const [name, content] of files) {
    assert.ok(
      !content.includes('Tasihi89/vibe-learning'),
      `${name} should not contain old repo Tasihi89/vibe-learning`,
    );
    assert.ok(
      content.includes('afterexam/vibe-learning'),
      `${name} should reference afterexam/vibe-learning`,
    );
  }

  const pkg = JSON.parse(fs.readFileSync(PACKAGE_JSON, 'utf8'));
  assert.equal(pkg.repository?.url, 'https://github.com/afterexam/vibe-learning.git');

  const installSh = fs.readFileSync(INSTALL_SH, 'utf8');
  assert.match(installSh, /REPO="afterexam\/vibe-learning"/);
  assert.match(
    installSh,
    /https:\/\/raw\.githubusercontent\.com\/afterexam\/vibe-learning\/main\/install\.sh/,
  );

  // README 要写明原项目是谁的、链过去；装的命令仍然只指向本仓库
  const readme = fs.readFileSync(README_MD, 'utf8');
  assert.match(readme, /\]\(https:\/\/github\.com\/Tasihi89\/vibe-learning\)/);
  assert.doesNotMatch(readme.replace('](https://github.com/Tasihi89/vibe-learning)', ''), /Tasihi89\/vibe-learning/);
  assert.match(readme, /https:\/\/github\.com\/afterexam\/vibe-learning/);
  assert.match(
    readme,
    /https:\/\/raw\.githubusercontent\.com\/afterexam\/vibe-learning\/main\/install\.sh/,
  );

  const license = fs.readFileSync(LICENSE_FILE, 'utf8');
  assert.match(license, /Copyright \(c\) 2026 Tasihi89/);
});

test('install.ps1 verifies Node.js downloads via SHASUMS256.txt and Get-FileHash before Expand-Archive', () => {
  const raw = fs.readFileSync(INSTALL_PS1);
  // Preserve UTF-8 BOM and CRLF for Windows PowerShell 5.1 compatibility
  assert.equal(raw[0], 0xef);
  assert.equal(raw[1], 0xbb);
  assert.equal(raw[2], 0xbf);
  assert.ok(raw.includes(Buffer.from('\r\n')), 'install.ps1 should preserve CRLF line endings');

  const ps1 = raw.toString('utf8');

  // Mirror fallback matching install.sh
  assert.ok(ps1.includes('https://nodejs.org/dist/latest-v$NodeMajor.x'));
  assert.ok(ps1.includes('https://npmmirror.com/mirrors/node/latest-v$NodeMajor.x'));
  assert.ok(!ps1.includes('nodejs.org/dist/index.json'), 'should no longer download unverified index.json');

  // Inspect the Node.js download section ordering
  const nodeSectionStart = ps1.indexOf('# ---------- 2. Node ----------');
  const nodeSectionEnd = ps1.indexOf('# ---------- 3. 程序 ----------');
  assert.ok(nodeSectionStart !== -1 && nodeSectionEnd > nodeSectionStart);
  const nodeSection = ps1.slice(nodeSectionStart, nodeSectionEnd);

  const shasumsIdx = nodeSection.indexOf('SHASUMS256.txt');
  const getFileHashIdx = nodeSection.indexOf('Get-FileHash -Path $zip -Algorithm SHA256');
  const expandIdx = nodeSection.indexOf('Expand-Archive');
  assert.ok(shasumsIdx !== -1, 'Node section must fetch SHASUMS256.txt');
  assert.ok(getFileHashIdx !== -1, 'Node section must call Get-FileHash -Algorithm SHA256');
  assert.ok(expandIdx !== -1, 'Node section must call Expand-Archive');
  assert.ok(shasumsIdx < getFileHashIdx && getFileHashIdx < expandIdx, 'SHASUMS256.txt and Get-FileHash must run before Expand-Archive');

  // Case-insensitive hash comparison + CRLF/LF line splitting + cleanup on mismatch
  assert.ok(nodeSection.includes('.ToLowerInvariant()'), 'must normalize Get-FileHash output to lowercase');
  assert.ok(nodeSection.includes('Remove-Item -Force -ErrorAction SilentlyContinue $zip'), 'must remove mismatched/corrupted zip before switching mirrors');
  assert.ok(nodeSection.includes('Fail \'Node 下载失败'), 'must call Fail when all mirrors fail');
  assert.ok(ps1.includes('-split "\\r?\\n"'), 'manifest parser must handle both LF and CRLF');
});

test('install.ps1 supports VIBE_LEARNING_VERSION and VIBE_LEARNING_SHA256 before Expand-Archive', () => {
  const ps1 = fs.readFileSync(INSTALL_PS1, 'utf8');
  const fnStart = ps1.indexOf('function Get-Source {');
  const fnEnd = ps1.indexOf("if ($Mode -eq 'app') {");
  assert.ok(fnStart !== -1 && fnEnd > fnStart);
  const getSource = ps1.slice(fnStart, fnEnd);

  assert.ok(getSource.includes('VIBE_LEARNING_VERSION'));
  assert.ok(getSource.includes('VIBE_LEARNING_SHA256'));
  assert.ok(getSource.includes('SHA256SUMS.txt'));
  assert.ok(getSource.includes('releases/download/$version'));

  const shaCheckIdx = getSource.indexOf('Assert-FileSha256');
  const expandIdx = getSource.indexOf('Expand-Archive');
  assert.ok(shaCheckIdx !== -1 && expandIdx !== -1 && shaCheckIdx < expandIdx);

  // Assert-FileSha256 must use Get-FileHash -Algorithm SHA256 and remove file before Fail
  const assertFnStart = ps1.indexOf('function Assert-FileSha256(');
  const assertFnEnd = ps1.indexOf('$Repo =', assertFnStart);
  const assertFn = ps1.slice(assertFnStart, assertFnEnd);
  assert.ok(assertFn.includes('Get-FileHash -Path $Path -Algorithm SHA256'));
  assert.ok(assertFn.includes('.ToLowerInvariant()'));
  assert.ok(assertFn.indexOf('Remove-Item') < assertFn.indexOf('Fail '));
});

test('release workflow gates on reusable ci.yml, isolates read-only build from publish, and attests release artifacts', () => {
  const ciYml = fs.readFileSync(CI_YML, 'utf8');
  assert.match(ciYml, /^on:\s*\n[\s\S]*?^\s{2}pull_request:/m);
  assert.match(ciYml, /^on:\s*\n[\s\S]*?^\s{2}push:/m);
  assert.match(ciYml, /^on:\s*\n[\s\S]*?^\s{2}workflow_dispatch:/m);
  assert.match(ciYml, /^on:\s*\n[\s\S]*?^\s{2}workflow_call:/m);

  const yml = fs.readFileSync(RELEASE_YML, 'utf8');
  assert.match(yml, /tags:\s*\n\s*-\s*'v\*'/);
  assert.match(yml, /^permissions:\s*\n\s*contents:\s*read/m);

  const verifyStart = yml.indexOf('\n  verify:');
  const buildStart = yml.indexOf('\n  build:');
  const publishStart = yml.indexOf('\n  publish:');
  assert.ok(verifyStart !== -1, 'release.yml must define verify job');
  assert.ok(buildStart > verifyStart, 'release.yml must define build job after verify');
  assert.ok(publishStart > buildStart, 'release.yml must define publish job after build');

  const verifyJob = yml.slice(verifyStart, buildStart);
  const buildJob = yml.slice(buildStart, publishStart);
  const publishJob = yml.slice(publishStart);

  // verify reuses offline ci.yml with read-only permissions
  assert.match(verifyJob, /uses:\s*\.\/\.github\/workflows\/ci\.yml/);
  assert.doesNotMatch(verifyJob, /\b(contents|id-token|attestations):\s*write\b/);

  // build depends on verify, stays read-only, packages archives + SHA256SUMS.txt, and uploads artifact
  assert.match(buildJob, /^\s{4}needs:\s*verify\b/m);
  assert.doesNotMatch(buildJob, /\b(contents|id-token|attestations):\s*write\b/);
  assert.match(buildJob, /persist-credentials:\s*false/);
  assert.ok(buildJob.includes('vibe-learning-${TAG}.tar.gz'));
  assert.ok(buildJob.includes('vibe-learning-${TAG}.zip'));
  assert.ok(buildJob.includes('SHA256SUMS.txt'));
  assert.ok(buildJob.includes('sha256sum'));
  assert.match(buildJob, /uses:\s*actions\/upload-artifact@[0-9a-f]{40}\b/);
  assert.match(buildJob, /name:\s*release-archives-\$\{\{\s*github\.ref_name\s*\}\}/);

  // publish depends on build, holds minimal write + attestation permissions, downloads artifact, releases, and attests
  assert.match(publishJob, /^\s{4}needs:\s*build\b/m);
  assert.match(publishJob, /permissions:\s*\n[\s\S]*?\bcontents:\s*write\b/);
  assert.match(publishJob, /permissions:\s*\n[\s\S]*?\bid-token:\s*write\b/);
  assert.match(publishJob, /permissions:\s*\n[\s\S]*?\battestations:\s*write\b/);
  assert.match(publishJob, /uses:\s*actions\/download-artifact@[0-9a-f]{40}\b/);
  assert.match(publishJob, /GH_REPO:\s*\$\{\{\s*github\.repository\s*\}\}/);
  assert.ok(publishJob.includes('gh release upload'));
  assert.ok(publishJob.includes('gh release create'));
  assert.match(publishJob, /uses:\s*actions\/attest-build-provenance@[0-9a-f]{40}\b/);
  assert.ok(publishJob.includes('dist-release/vibe-learning-${{ github.ref_name }}.tar.gz'));
  assert.ok(publishJob.includes('dist-release/vibe-learning-${{ github.ref_name }}.zip'));
  assert.ok(publishJob.includes('dist-release/SHA256SUMS.txt'));

  // Every third-party action reference in release.yml must be pinned to a full 40-char commit SHA
  for (const [, ref] of yml.matchAll(/uses:\s*([^\s#]+)/g)) {
    if (ref.startsWith('./')) continue;
    assert.match(ref, /@[0-9a-f]{40}$/, `action ${ref} must be pinned to a full commit SHA`);
  }
});

test('install.sh has valid bash syntax', () => {
  const res = spawnSync('bash', ['-n', INSTALL_SH], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
});

test('install.ps1 has valid PowerShell syntax', (t) => {
  const probe = spawnSync('pwsh', ['--version'], { encoding: 'utf8' });
  const isCI = Boolean(process.env.CI && process.env.CI !== 'false' && process.env.CI !== '0');
  if (probe.error?.code === 'ENOENT') {
    if (isCI) {
      assert.fail('pwsh is required in CI to validate install.ps1 syntax');
    }
    t.skip('pwsh is not installed locally');
    return;
  }

  const res = spawnSync(
    'pwsh',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      [
        '$ErrorActionPreference = "Stop"',
        '$tokens = $null',
        '$errors = $null',
        '[void][System.Management.Automation.Language.Parser]::ParseFile($env:VL_PS1_FILE, [ref]$tokens, [ref]$errors)',
        'if ($errors -and $errors.Count -gt 0) {',
        '  foreach ($err in $errors) { [Console]::Error.WriteLine($err.ToString()) }',
        '  exit 1',
        '}',
      ].join('\n'),
    ],
    {
      encoding: 'utf8',
      env: { ...process.env, VL_PS1_FILE: INSTALL_PS1 },
    },
  );
  assert.equal(res.status, 0, res.stderr || res.stdout);
});

test('scripts/check-syntax.sh passes on the repository and covers first-party JS and JSON manifests', () => {
  const res = spawnSync('bash', [CHECK_SYNTAX_SH], { cwd: REPO, encoding: 'utf8' });
  assert.equal(res.status, 0, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
  assert.match(res.stdout, /node --check scripts\/unique-test-ports\.mjs/);
  assert.match(res.stdout, /node --check vendor\/vl-a11y\.js/);
  assert.match(res.stdout, /node --check vendor\/vl-overlay\.js/);
  assert.match(res.stdout, /node --check vendor\/vl-custom-api\.js/);
  assert.doesNotMatch(res.stdout, /vendor\/marked\.min\.js/);
  assert.doesNotMatch(res.stdout, /vendor\/purify\.min\.js/);
  assert.match(res.stdout, /json parse package\.json/);
  assert.match(res.stdout, /json parse plugin\.json/);
  assert.match(res.stdout, /json parse mcp_config\.json/);
  assert.match(res.stdout, /json parse eval\/questions\.json/);
});

test('scripts/check-syntax.sh rejects broken JS, JSON, and PowerShell syntax and enforces pwsh in CI', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-syntax-check-test-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  function resolveCmd(name) {
    return execFileSync('bash', ['-c', 'command -v "$1"', '_', name], { encoding: 'utf8' }).trim();
  }

  // Minimal PATH without pwsh so missing-pwsh behavior is testable even on CI runners with pwsh
  const noPwshBin = path.join(tmp, 'no-pwsh-bin');
  fs.mkdirSync(noPwshBin, { recursive: true });
  fs.symlinkSync(process.execPath, path.join(noPwshBin, 'node'));
  fs.symlinkSync(resolveCmd('bash'), path.join(noPwshBin, 'bash'));
  fs.symlinkSync(resolveCmd('dirname'), path.join(noPwshBin, 'dirname'));

  function makeFixtureRepo(name, files) {
    const dir = path.join(tmp, name);
    fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
    fs.copyFileSync(CHECK_SYNTAX_SH, path.join(dir, 'scripts', 'check-syntax.sh'));
    for (const [rel, content] of Object.entries(files)) {
      const target = path.join(dir, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content, 'utf8');
    }
    return dir;
  }

  // 1. Broken first-party vendor/vl-*.js
  const badJsRepo = makeFixtureRepo('bad-js', {
    'vendor/vl-broken.js': 'function broken( {\n',
  });
  const badJsRes = spawnSync('bash', [path.join(badJsRepo, 'scripts', 'check-syntax.sh')], {
    encoding: 'utf8',
    env: { ...process.env, PATH: noPwshBin, CI: '' },
  });
  assert.notEqual(badJsRes.status, 0, 'broken vendor/vl-*.js must fail check-syntax.sh');

  // 1b. Broken scripts/*.mjs
  const badScriptMjsRepo = makeFixtureRepo('bad-script-mjs', {
    'scripts/broken.mjs': 'export function broken( {\n',
  });
  const badScriptMjsRes = spawnSync('bash', [path.join(badScriptMjsRepo, 'scripts', 'check-syntax.sh')], {
    encoding: 'utf8',
    env: { ...process.env, PATH: noPwshBin, CI: '' },
  });
  assert.notEqual(badScriptMjsRes.status, 0, 'broken scripts/*.mjs must fail check-syntax.sh');

  // 2. Broken JSON manifest
  const badJsonRepo = makeFixtureRepo('bad-json', {
    'plugin.json': '{ "broken": }\n',
  });
  const badJsonRes = spawnSync('bash', [path.join(badJsonRepo, 'scripts', 'check-syntax.sh')], {
    encoding: 'utf8',
    env: { ...process.env, PATH: noPwshBin, CI: '' },
  });
  assert.notEqual(badJsonRes.status, 0, 'broken JSON manifest must fail check-syntax.sh');

  // 3. Broken PowerShell script
  const badPs1Repo = makeFixtureRepo('bad-ps1', {
    'install.ps1': 'function Broken {\n',
  });
  const hasRealPwsh = spawnSync('pwsh', ['--version'], { encoding: 'utf8' }).error?.code !== 'ENOENT';
  if (hasRealPwsh) {
    const badPs1Res = spawnSync('bash', [path.join(badPs1Repo, 'scripts', 'check-syntax.sh')], {
      encoding: 'utf8',
    });
    assert.notEqual(badPs1Res.status, 0, 'broken install.ps1 must fail check-syntax.sh under pwsh');
  } else {
    const stubPwshBin = path.join(tmp, 'stub-pwsh-bin');
    fs.mkdirSync(stubPwshBin, { recursive: true });
    fs.symlinkSync(process.execPath, path.join(stubPwshBin, 'node'));
    fs.symlinkSync(resolveCmd('bash'), path.join(stubPwshBin, 'bash'));
    fs.symlinkSync(resolveCmd('dirname'), path.join(stubPwshBin, 'dirname'));
    makeExecutable(
      path.join(stubPwshBin, 'pwsh'),
      `#!/usr/bin/env bash
if [ -z "\${VL_PS1_FILE:-}" ] || [ ! -f "$VL_PS1_FILE" ]; then
  echo "missing VL_PS1_FILE" >&2
  exit 2
fi
echo "Missing closing '}' in statement block" >&2
exit 1
`,
    );
    const badPs1Res = spawnSync('bash', [path.join(badPs1Repo, 'scripts', 'check-syntax.sh')], {
      encoding: 'utf8',
      env: { ...process.env, PATH: stubPwshBin, CI: '' },
    });
    assert.notEqual(badPs1Res.status, 0, 'pwsh parse failure must fail check-syntax.sh');
    assert.match(badPs1Res.stderr, /Missing closing/);
  }

  // 4. Missing pwsh in CI must fail
  const ciNoPwshRes = spawnSync('bash', [path.join(badPs1Repo, 'scripts', 'check-syntax.sh')], {
    encoding: 'utf8',
    env: { ...process.env, PATH: noPwshBin, CI: 'true' },
  });
  assert.notEqual(ciNoPwshRes.status, 0, 'missing pwsh must fail when CI=true');
  assert.match(ciNoPwshRes.stderr, /pwsh/i);

  // 5. Missing pwsh locally warns and skips
  const localNoPwshRes = spawnSync('bash', [path.join(badPs1Repo, 'scripts', 'check-syntax.sh')], {
    encoding: 'utf8',
    env: { ...process.env, PATH: noPwshBin, CI: '' },
  });
  assert.equal(localNoPwshRes.status, 0, `stdout:\n${localNoPwshRes.stdout}\nstderr:\n${localNoPwshRes.stderr}`);
  assert.match(localNoPwshRes.stderr, /warning:.*pwsh/i);
});

test('install.sh installs versioned release archive after verifying SHA256SUMS.txt', (t) => {
  const h = createInstallHarness(t);
  const sumsFile = path.join(h.fixturesDir, 'SHA256SUMS.txt');
  // Include CRLF and binary '*' marker to verify parser robustness
  fs.writeFileSync(sumsFile, `${h.validAppSha.toUpperCase()} *vibe-learning-v1.0.0.tar.gz\r\n`, 'utf8');

  const releaseBase = 'https://github.com/afterexam/vibe-learning/releases/download/v1.0.0';
  h.setRoutes({
    [`${releaseBase}/SHA256SUMS.txt`]: sumsFile,
    [`${releaseBase}/vibe-learning-v1.0.0.tar.gz`]: h.validAppTar,
  });

  const res = h.runInstall({ VIBE_LEARNING_VERSION: 'v1.0.0' });
  assert.equal(res.status, 0, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
  assert.ok(fs.existsSync(path.join(h.installDir, 'serve.mjs')));
  assert.equal(fs.readFileSync(path.join(h.dataDir, 'setup-ran.txt'), 'utf8').trim(), 'ok');
  assert.deepEqual(fs.readdirSync(h.tmpWorkDir), [], 'temp directory should be clean after install');

  const urls = fs.readFileSync(h.curlLog, 'utf8').trim().split('\n');
  assert.deepEqual(urls, [
    `${releaseBase}/SHA256SUMS.txt`,
    `${releaseBase}/vibe-learning-v1.0.0.tar.gz`,
  ]);
});

test('install.sh rejects tampered versioned archive and cleans up temporary files', (t) => {
  const h = createInstallHarness(t);
  const sumsFile = path.join(h.fixturesDir, 'SHA256SUMS.txt');
  fs.writeFileSync(sumsFile, `${h.validAppSha}  vibe-learning-v1.0.0.tar.gz\n`, 'utf8');

  const releaseBase = 'https://github.com/afterexam/vibe-learning/releases/download/v1.0.0';
  h.setRoutes({
    [`${releaseBase}/SHA256SUMS.txt`]: sumsFile,
    [`${releaseBase}/vibe-learning-v1.0.0.tar.gz`]: h.tamperedAppTar,
  });

  const res = h.runInstall({ VIBE_LEARNING_VERSION: 'v1.0.0' });
  assert.notEqual(res.status, 0, 'tampered archive must fail installation');
  assert.match(res.stderr, /校验失败/);
  assert.ok(!fs.existsSync(path.join(h.installDir, 'serve.mjs')), 'tampered archive must not be extracted');
  assert.deepEqual(fs.readdirSync(h.tmpWorkDir), [], 'temp archive and directory must be cleaned up on failure');
});

test('install.sh supports explicit VIBE_LEARNING_SHA256 (case-insensitive) and rejects mismatch', (t) => {
  const h = createInstallHarness(t);
  const releaseBase = 'https://github.com/afterexam/vibe-learning/releases/download/v1.0.0';
  h.setRoutes({
    [`${releaseBase}/vibe-learning-v1.0.0.tar.gz`]: h.validAppTar,
  });

  // Uppercase SHA-256 should succeed without fetching SHA256SUMS.txt
  const okRes = h.runInstall({
    VIBE_LEARNING_VERSION: 'v1.0.0',
    VIBE_LEARNING_SHA256: h.validAppSha.toUpperCase(),
  });
  assert.equal(okRes.status, 0, `stdout:\n${okRes.stdout}\nstderr:\n${okRes.stderr}`);
  assert.ok(fs.existsSync(path.join(h.installDir, 'serve.mjs')));

  // Wrong SHA-256 should fail and clean up
  const badRes = h.runInstall({
    VIBE_LEARNING_VERSION: 'v1.0.0',
    VIBE_LEARNING_SHA256: '0'.repeat(64),
  });
  assert.notEqual(badRes.status, 0);
  assert.match(badRes.stderr, /校验失败/);
  assert.deepEqual(fs.readdirSync(h.tmpWorkDir), []);
});

test('install.sh falls back to mirror when primary Node.js archive fails SHA-256 verification', (t) => {
  const h = createInstallHarness(t);
  const shasums = path.join(h.fixturesDir, 'SHASUMS256.txt');
  fs.writeFileSync(shasums, `${h.validNodeSha}  node-v22.99.0-darwin-arm64.tar.gz\r\n`, 'utf8');

  h.setRoutes({
    'https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt': shasums,
    'https://nodejs.org/dist/latest-v22.x/node-v22.99.0-darwin-arm64.tar.gz': h.tamperedNodeTar,
    'https://npmmirror.com/mirrors/node/latest-v22.x/SHASUMS256.txt': shasums,
    'https://npmmirror.com/mirrors/node/latest-v22.x/node-v22.99.0-darwin-arm64.tar.gz': h.validNodeTar,
  });

  const res = h.runInstall({
    VIBE_LEARNING_SOURCE: h.appRoot,
    VIBE_LEARNING_NODE_DOWNLOAD: '1',
  });
  assert.equal(res.status, 0, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
  assert.match(res.stdout, /校验码对不上，换一个源/);
  assert.ok(fs.existsSync(path.join(h.dataDir, '_node', 'bin', 'node')));
  assert.deepEqual(fs.readdirSync(h.tmpWorkDir), [], 'temp Node download directory should be cleaned up');
});

test('install.sh fails and cleans up when all Node.js mirrors fail SHA-256 verification', (t) => {
  const h = createInstallHarness(t);
  const shasums = path.join(h.fixturesDir, 'SHASUMS256.txt');
  fs.writeFileSync(shasums, `${h.validNodeSha}  node-v22.99.0-darwin-arm64.tar.gz\n`, 'utf8');

  h.setRoutes({
    'https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt': shasums,
    'https://nodejs.org/dist/latest-v22.x/node-v22.99.0-darwin-arm64.tar.gz': h.tamperedNodeTar,
    'https://npmmirror.com/mirrors/node/latest-v22.x/SHASUMS256.txt': shasums,
    'https://npmmirror.com/mirrors/node/latest-v22.x/node-v22.99.0-darwin-arm64.tar.gz': h.tamperedNodeTar,
  });

  const res = h.runInstall({
    VIBE_LEARNING_SOURCE: h.appRoot,
    VIBE_LEARNING_NODE_DOWNLOAD: '1',
  });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /Node 下载失败/);
  assert.ok(!fs.existsSync(path.join(h.dataDir, '_node', 'bin', 'node')));
  assert.deepEqual(fs.readdirSync(h.tmpWorkDir), [], 'all temp files must be cleaned up when mirrors fail');
});

test('install.sh preserves offline VIBE_LEARNING_SOURCE installation without network calls', (t) => {
  const h = createInstallHarness(t);
  h.setRoutes({});

  const res = h.runInstall({ VIBE_LEARNING_SOURCE: h.appRoot });
  assert.equal(res.status, 0, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
  assert.ok(fs.existsSync(path.join(h.installDir, 'serve.mjs')));
  assert.ok(!fs.existsSync(h.curlLog), 'offline install should not invoke curl');
});
