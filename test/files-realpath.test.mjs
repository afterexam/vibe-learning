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
const CANARY = 'VIBE_LEARNING_SYMLINK_ESCAPE_CANARY_9f8e7d6c';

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

async function startServer(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-files-realpath-'));
  const vlHome = path.join(tmp, 'data');
  const outsideDir = path.join(tmp, 'outside');
  fs.mkdirSync(vlHome, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  const outsideFile = path.join(outsideDir, 'secret.txt');
  fs.writeFileSync(outsideFile, `${CANARY}\n`, 'utf8');

  const port = await getFreePort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [SERVE, 'run'], {
    cwd: REPO,
    env: {
      ...process.env,
      VIBE_LEARNING_HOME: vlHome,
      VIBE_LEARNING_PORT: String(port),
    },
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

  async function get(urlPath) {
    const res = await fetch(`${base}${urlPath}`);
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* ignore */ }
    return { status: res.status, text, json };
  }

  return { tmp, vlHome, outsideDir, outsideFile, base, get };
}

function createTopic(vlHome, slug, { createFilesDir = true } = {}) {
  const topicDir = path.join(vlHome, slug);
  fs.mkdirSync(topicDir, { recursive: true });
  fs.writeFileSync(path.join(topicDir, 'topic.json'), JSON.stringify({ title: slug, nodes: [] }) + '\n', 'utf8');
  if (createFilesDir) {
    fs.mkdirSync(path.join(topicDir, 'files'), { recursive: true });
  }
  return topicDir;
}

test('normal files and nested subdirectories in files/ return 200 while symlinks escaping files/ return 404', async (t) => {
  const h = await startServer(t);
  const topicDir = createTopic(h.vlHome, 'demo');
  const filesDir = path.join(topicDir, 'files');

  // Normal top-level and nested files
  fs.writeFileSync(path.join(filesDir, 'note.txt'), 'hello world\n', 'utf8');
  fs.mkdirSync(path.join(filesDir, 'nested', 'sub'), { recursive: true });
  fs.writeFileSync(path.join(filesDir, 'nested', 'sub', 'deep.md'), '# Deep Note\n', 'utf8');

  // Symlink inside files/ pointing to outside file
  fs.symlinkSync(h.outsideFile, path.join(filesDir, 'marker-link.txt'));
  // Symlink inside files/ pointing to topic.json (inside project dir, outside files/)
  fs.symlinkSync(path.join(topicDir, 'topic.json'), path.join(filesDir, 'topic-link.json'));
  // Symlinked subdirectory inside files/ pointing to outside directory
  fs.symlinkSync(h.outsideDir, path.join(filesDir, 'escape-dir'));
  // Dangling symlink inside files/
  fs.symlinkSync(path.join(h.outsideDir, 'does-not-exist.txt'), path.join(filesDir, 'dangling-link.txt'));

  // GET /demo/api/files lists only real files inside files/
  const listRes = await h.get('/demo/api/files');
  assert.equal(listRes.status, 200);
  const listedNames = listRes.json.files.map((f) => f.name).sort();
  assert.deepEqual(listedNames, ['nested/sub/deep.md', 'note.txt']);

  // Normal top-level file -> 200
  const noteRes = await h.get('/demo/api/file?name=note.txt');
  assert.equal(noteRes.status, 200);
  assert.equal(noteRes.json.text, 'hello world\n');

  // Normal nested file -> 200
  const deepRes = await h.get('/demo/api/file?name=nested/sub/deep.md');
  assert.equal(deepRes.status, 200);
  assert.equal(deepRes.json.text, '# Deep Note\n');

  // Symlink to outside file -> 404 and canary absent
  const escapeFileRes = await h.get('/demo/api/file?name=marker-link.txt');
  assert.equal(escapeFileRes.status, 404);
  assert.ok(!escapeFileRes.text.includes(CANARY));

  // Symlink to topic.json outside files/ -> 404
  const topicLinkRes = await h.get('/demo/api/file?name=topic-link.json');
  assert.equal(topicLinkRes.status, 404);

  // File accessed via symlinked subdirectory pointing outside -> 404 and canary absent
  const escapeDirRes = await h.get('/demo/api/file?name=escape-dir/secret.txt');
  assert.equal(escapeDirRes.status, 404);
  assert.ok(!escapeDirRes.text.includes(CANARY));

  // Dangling symlink -> 404 cleanly
  const danglingRes = await h.get('/demo/api/file?name=dangling-link.txt');
  assert.equal(danglingRes.status, 404);
});

test('symlinked files/ root pointing outside project directory returns empty list and 404 on file reads', async (t) => {
  const h = await startServer(t);
  const topicDir = createTopic(h.vlHome, 'symlink-root', { createFilesDir: false });
  fs.symlinkSync(h.outsideDir, path.join(topicDir, 'files'));

  const listRes = await h.get('/symlink-root/api/files');
  assert.equal(listRes.status, 200);
  assert.deepEqual(listRes.json.files, []);

  const fileRes = await h.get('/symlink-root/api/file?name=secret.txt');
  assert.equal(fileRes.status, 404);
  assert.ok(!fileRes.text.includes(CANARY));

  const revRes = await h.get('/symlink-root/api/rev');
  assert.equal(revRes.status, 200);
  assert.equal(revRes.json.files, '0:0');
});

test('missing files/ directory returns empty list, 404 on file reads, and does not crash rev()', async (t) => {
  const h = await startServer(t);
  createTopic(h.vlHome, 'no-files', { createFilesDir: false });

  const listRes = await h.get('/no-files/api/files');
  assert.equal(listRes.status, 200);
  assert.deepEqual(listRes.json.files, []);

  const fileRes = await h.get('/no-files/api/file?name=anything.txt');
  assert.equal(fileRes.status, 404);

  const revRes = await h.get('/no-files/api/rev');
  assert.equal(revRes.status, 200);
  assert.equal(revRes.json.files, '0:0');
});
