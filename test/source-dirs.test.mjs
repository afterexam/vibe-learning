import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVE = path.join(REPO, 'serve.mjs');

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

function writeExecutable(filePath, content) {
  fs.writeFileSync(filePath, content, { mode: 0o755 });
}

function createStubClaude(binDir, logFile) {
  const script = `#!/usr/bin/env node
const fs = require('node:fs');
const chunks = [];
process.stdin.on('data', (c) => chunks.push(c));
process.stdin.on('end', () => {
  const input = Buffer.concat(chunks).toString('utf8');
  const argv = process.argv.slice(2);
  let kind = 'ask';
  if (input.includes('【他在首页写的第一句话】')) kind = 'prepare';
  else if (input.includes('出 2 到 3 道选择题')) kind = 'probe';
  fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ bin: 'claude', kind, argv, cwd: process.cwd() }) + '\\n');
  let result = [
    JSON.stringify({ t: 'text', md: 'ok' }),
    JSON.stringify({ t: 'view', kind: 'draw', title: 'ok', alt: 'ok', svg: '<svg viewBox="0 0 400 120"><rect x="20" y="20" width="160" height="60" rx="8" style="fill:var(--paper);stroke:var(--rule)"/><text x="100" y="56" text-anchor="middle">ok</text></svg>' }),
  ].join('\\n');
  if (kind === 'prepare') {
    result = JSON.stringify({
      scope: 'test',
      sources: [{ path: '~/outside_canary_dir', note: 'marker' }],
      brief: 'test',
      starters: ['q'],
    });
  } else if (kind === 'probe') {
    result = JSON.stringify({ questions: [] });
  }
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result }) + '\\n');
});
`;
  const target = path.join(binDir, 'claude');
  writeExecutable(target, script);
  return target;
}

function createStubAgy(binDir, logFile) {
  const script = `#!/usr/bin/env node
const fs = require('node:fs');
const chunks = [];
process.stdin.on('data', (c) => chunks.push(c));
process.stdin.on('end', () => {
  const input = Buffer.concat(chunks).toString('utf8');
  const argv = process.argv.slice(2);
  let kind = 'ask';
  if (input.includes('【他在首页写的第一句话】')) kind = 'prepare';
  else if (input.includes('出 2 到 3 道选择题')) kind = 'probe';
  fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ bin: 'agy', kind, argv, cwd: process.cwd() }) + '\\n');
  let response = [
    JSON.stringify({ t: 'text', md: 'ok' }),
    JSON.stringify({ t: 'view', kind: 'draw', title: 'ok', alt: 'ok', svg: '<svg viewBox="0 0 400 120"><rect x="20" y="20" width="160" height="60" rx="8" style="fill:var(--paper);stroke:var(--rule)"/><text x="100" y="56" text-anchor="middle">ok</text></svg>' }),
  ].join('\\n');
  if (kind === 'prepare') {
    response = JSON.stringify({
      scope: 'test',
      sources: [{ path: '~/outside_canary_dir', note: 'marker' }],
      brief: 'test',
      starters: ['q'],
    });
  } else if (kind === 'probe') {
    response = JSON.stringify({ questions: [] });
  }
  process.stdout.write(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response } }) + '\\n');
});
`;
  const target = path.join(binDir, 'agy');
  writeExecutable(target, script);
  return target;
}

function extractAddDirs(argv) {
  const dirs = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--add-dir' && i + 1 < argv.length) {
      dirs.push(argv[i + 1]);
      i++;
    }
  }
  return dirs;
}

function readLog(logFile) {
  if (!fs.existsSync(logFile)) return [];
  return fs
    .readFileSync(logFile, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

async function startHarness(t, { agent = 'claude' } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-source-dirs-'));
  const fakeHome = path.join(tmp, 'home');
  const vlHome = path.join(fakeHome, '.vibe-learning');
  const binDir = path.join(tmp, 'bin');
  const logFile = path.join(tmp, 'invocations.jsonl');

  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(vlHome, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  // Create canary and sensitive directories inside fakeHome
  const canaryDir = path.join(fakeHome, 'outside_canary_dir');
  fs.mkdirSync(canaryDir, { recursive: true });

  createStubClaude(binDir, logFile);
  const agyBin = createStubAgy(binDir, logFile);

  const port = await getFreePort();
  const base = `http://127.0.0.1:${port}`;
  const env = {
    ...process.env,
    HOME: fakeHome,
    USERPROFILE: fakeHome,
    VIBE_LEARNING_HOME: vlHome,
    VIBE_LEARNING_PORT: String(port),
    VIBE_LEARNING_AGENT: agent,
    VIBE_LEARNING_AGY: agyBin,
    PATH: `${binDir}${path.delimiter}${process.env.PATH || ''}`,
  };

  const child = spawn(process.execPath, [SERVE, 'run'], {
    cwd: REPO,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  t.after(async () => {
    child.kill('SIGTERM');
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        resolve();
      }, 2000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // Wait for server to respond on /__vl
  let ready = false;
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`${base}/__vl`);
      if (res.ok) {
        ready = true;
        break;
      }
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(ready, true, 'serve.mjs did not become ready in time');

  async function postJson(urlPath, body) {
    const res = await fetch(`${base}${urlPath}`, {
      method: 'POST',
      headers: {
        Origin: base,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, text };
  }

  async function getJson(urlPath) {
    const res = await fetch(`${base}${urlPath}`);
    return { status: res.status, json: await res.json() };
  }

  async function waitTopicReady(slug) {
    for (let i = 0; i < 60; i++) {
      const { json } = await getJson(`/${slug}/api/topic`);
      if (json?.topic && !json.topic.preparing) return json.topic;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('Timed out waiting for prepareTopic to finish');
  }

  return { tmp, fakeHome, vlHome, canaryDir, logFile, base, postJson, getJson, waitTopicReady };
}

test('startClaude does not pass unapproved LLM-generated topic.sources[].path via --add-dir', async (t) => {
  const h = await startHarness(t, { agent: 'claude' });

  const created = await h.postJson('/api/new', { q: 'Explain this topic' });
  assert.equal(created.status, 200);
  const { slug } = JSON.parse(created.text);
  assert.ok(slug);

  const topic = await h.waitTopicReady(slug);
  // Display metadata in topic.sources is preserved
  assert.deepEqual(topic.sources, [{ path: '~/outside_canary_dir', note: 'marker' }]);

  const askRes = await h.postJson(`/${slug}/api/ask`, {
    turns: [{ role: 'user', content: 'Follow up' }],
  });
  assert.equal(askRes.status, 200);

  const logs = readLog(h.logFile);
  const askCalls = logs.filter((x) => x.bin === 'claude' && x.kind === 'ask');
  assert.equal(askCalls.length, 1);
  const addDirs = extractAddDirs(askCalls[0].argv);
  assert.deepEqual(addDirs, []);
  assert.ok(!addDirs.includes(h.canaryDir));
});

test('startAgy does not pass unapproved LLM-generated topic.sources[].path via --add-dir', async (t) => {
  const h = await startHarness(t, { agent: 'agy' });

  const created = await h.postJson('/api/new', { q: 'Explain this topic' });
  assert.equal(created.status, 200);
  const { slug } = JSON.parse(created.text);
  assert.ok(slug);

  const topic = await h.waitTopicReady(slug);
  assert.deepEqual(topic.sources, [{ path: '~/outside_canary_dir', note: 'marker' }]);

  const askRes = await h.postJson(`/${slug}/api/ask`, {
    turns: [{ role: 'user', content: 'Follow up' }],
  });
  assert.equal(askRes.status, 200);

  const logs = readLog(h.logFile);
  const askCalls = logs.filter((x) => x.bin === 'agy' && x.kind === 'ask');
  assert.equal(askCalls.length, 1);
  const addDirs = extractAddDirs(askCalls[0].argv);
  assert.deepEqual(addDirs, []);
});

test('approved non-sensitive directories are canonicalized with realpathSync and sensitive/symlink-escape paths are rejected', async (t) => {
  const h = await startHarness(t, { agent: 'claude' });

  // Create safe directories, a safe file, and a symlink to a safe directory
  const safeTopicDir = path.join(h.fakeHome, 'projects', 'demo');
  const safeSettingsDir = path.join(h.fakeHome, 'notes');
  const safeFile = path.join(safeTopicDir, 'readme.md');
  const safeSymlink = path.join(h.fakeHome, 'safe-link');
  fs.mkdirSync(safeTopicDir, { recursive: true });
  fs.mkdirSync(safeSettingsDir, { recursive: true });
  fs.writeFileSync(safeFile, 'hello');
  fs.symlinkSync(safeSettingsDir, safeSymlink);

  // Create sensitive directories and symlinks pointing into them
  const sshDir = path.join(h.fakeHome, '.ssh');
  const awsDir = path.join(h.fakeHome, '.aws');
  const gnupgDir = path.join(h.fakeHome, '.gnupg');
  fs.mkdirSync(sshDir, { recursive: true });
  fs.mkdirSync(awsDir, { recursive: true });
  fs.mkdirSync(gnupgDir, { recursive: true });
  fs.writeFileSync(path.join(sshDir, 'id_rsa'), 'secret');

  const symlinkToRoot = path.join(h.fakeHome, 'escape-root');
  const symlinkToSsh = path.join(h.fakeHome, 'escape-ssh');
  const symlinkToSshFile = path.join(h.fakeHome, 'escape-ssh-key');
  fs.symlinkSync(h.vlHome, symlinkToRoot);
  fs.symlinkSync(sshDir, symlinkToSsh);
  fs.symlinkSync(path.join(sshDir, 'id_rsa'), symlinkToSshFile);

  const created = await h.postJson('/api/new', { q: 'Check approved dirs' });
  const { slug } = JSON.parse(created.text);
  await h.waitTopicReady(slug);

  // Manually approve both safe and sensitive paths in topic.json and settings.json
  const topicPath = path.join(h.vlHome, slug, 'topic.json');
  const topic = JSON.parse(fs.readFileSync(topicPath, 'utf8'));
  topic.approvedSourceDirs = [
    safeFile,
    h.vlHome,
    '~/.ssh',
    '~/.aws',
    '~/.gnupg',
    '~',
    '/',
    symlinkToRoot,
    symlinkToSsh,
    symlinkToSshFile,
  ];
  fs.writeFileSync(topicPath, JSON.stringify(topic, null, 2));

  fs.writeFileSync(
    path.join(h.vlHome, 'settings.json'),
    JSON.stringify({ approvedSourceDirs: [safeSymlink] }, null, 2),
  );

  const askRes = await h.postJson(`/${slug}/api/ask`, {
    turns: [{ role: 'user', content: 'Question with approved dirs' }],
  });
  assert.equal(askRes.status, 200);

  const askCalls = readLog(h.logFile).filter((x) => x.bin === 'claude' && x.kind === 'ask');
  assert.equal(askCalls.length, 1);
  const addDirs = extractAddDirs(askCalls[0].argv);

  assert.deepEqual(addDirs, [
    fs.realpathSync(safeTopicDir),
    fs.realpathSync(safeSettingsDir),
  ]);
});

test('readAnywhere: true allows approved sensitive directories while still ignoring unapproved topic.sources', async (t) => {
  const h = await startHarness(t, { agent: 'claude' });

  const sshDir = path.join(h.fakeHome, '.ssh');
  fs.mkdirSync(sshDir, { recursive: true });

  const created = await h.postJson('/api/new', { q: 'Check readAnywhere' });
  const { slug } = JSON.parse(created.text);
  await h.waitTopicReady(slug);

  const topicPath = path.join(h.vlHome, slug, 'topic.json');
  const topic = JSON.parse(fs.readFileSync(topicPath, 'utf8'));
  topic.approvedSourceDirs = ['~/.ssh'];
  fs.writeFileSync(topicPath, JSON.stringify(topic, null, 2));

  fs.writeFileSync(
    path.join(h.vlHome, 'settings.json'),
    JSON.stringify({ readAnywhere: true }, null, 2),
  );

  const askRes = await h.postJson(`/${slug}/api/ask`, {
    turns: [{ role: 'user', content: 'Question with readAnywhere' }],
  });
  assert.equal(askRes.status, 200);

  const askCalls = readLog(h.logFile).filter((x) => x.bin === 'claude' && x.kind === 'ask');
  assert.equal(askCalls.length, 1);
  const addDirs = extractAddDirs(askCalls[0].argv);

  assert.deepEqual(addDirs, [fs.realpathSync(sshDir)]);
  assert.ok(!addDirs.includes(fs.realpathSync(h.canaryDir)));
});
