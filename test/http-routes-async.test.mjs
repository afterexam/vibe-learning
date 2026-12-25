import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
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

async function startServer(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-http-routes-async-'));
  const vlHome = path.join(tmp, 'home');
  fs.mkdirSync(vlHome, { recursive: true });

  const port = await getFreePort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [SERVE, 'run'], {
    cwd: REPO,
    env: {
      ...process.env,
      VIBE_LEARNING_HOME: vlHome,
      VIBE_LEARNING_PORT: String(port),
      VIBE_LEARNING_DREAM: 'off',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });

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

  const jsonHeaders = { 'Content-Type': 'application/json', Origin: base };
  return { tmp, vlHome, base, jsonHeaders, stderr: () => stderr };
}

function seedTopic(vlHome, slug, extra = {}) {
  const dir = path.join(vlHome, slug);
  fs.mkdirSync(path.join(dir, 'data', 'qa'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'media'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'files'), { recursive: true });
  const topic = {
    schema: 2,
    slug,
    title: '异步路由测试',
    scope: 'test',
    learner: '学习者',
    brief: '测试底稿',
    starters: ['问题'],
    createdAt: '2026-01-01T00:00:00.000Z',
    ...extra,
  };
  fs.writeFileSync(path.join(dir, 'topic.json'), JSON.stringify(topic, null, 2) + '\n', 'utf8');
  return dir;
}

test('concurrent PUT /:slug/api/doc and POST /:slug/api/at write atomically without temp-file collisions', async (t) => {
  const h = await startServer(t);
  const slug = 'concurrent-writes';
  const dir = seedTopic(h.vlHome, slug);

  // 24 concurrent PUTs to the same doc path
  const docResults = await Promise.all(
    Array.from({ length: 24 }, (_, i) =>
      fetch(`${h.base}/${slug}/api/doc?path=qa/shared`, {
        method: 'PUT',
        headers: h.jsonHeaders,
        body: JSON.stringify({ seq: i, text: `payload-${i}` }),
      }).then(async (r) => ({ status: r.status, body: await r.json() })),
    ),
  );
  for (const r of docResults) {
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { ok: true });
  }

  const docRes = await fetch(`${h.base}/${slug}/api/doc?path=qa/shared`);
  assert.equal(docRes.status, 200);
  const docJson = await docRes.json();
  assert.equal(typeof docJson.data.seq, 'number');
  assert.ok(docJson.data.seq >= 0 && docJson.data.seq < 24);
  assert.equal(docJson.data.text, `payload-${docJson.data.seq}`);

  // No leftover .tmp files in data/qa
  const qaEntries = fs.readdirSync(path.join(dir, 'data', 'qa'));
  assert.deepEqual(qaEntries, ['shared.json']);

  // 24 concurrent POSTs to /:slug/api/at
  const atResults = await Promise.all(
    Array.from({ length: 24 }, (_, i) =>
      fetch(`${h.base}/${slug}/api/at`, {
        method: 'POST',
        headers: h.jsonHeaders,
        body: JSON.stringify({ t: `page-${i}` }),
      }).then(async (r) => ({ status: r.status, body: await r.json() })),
    ),
  );
  for (const r of atResults) {
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { ok: true });
  }

  const atRes = await fetch(`${h.base}/${slug}/api/at`);
  assert.equal(atRes.status, 200);
  const atJson = await atRes.json();
  assert.match(atJson.t, /^page-\d+$/);
  assert.equal(typeof atJson.at, 'number');

  // No leftover .tmp files in topic dir
  const dirTmp = fs.readdirSync(dir).filter((name) => name.endsWith('.tmp'));
  assert.deepEqual(dirTmp, []);

  // POST /:slug/api/add creates a doc and GET /:slug/api/doc reads it back
  const addRes = await fetch(`${h.base}/${slug}/api/add?col=qa`, {
    method: 'POST',
    headers: h.jsonHeaders,
    body: JSON.stringify({ q: '新增问题', blocks: [] }),
  });
  assert.equal(addRes.status, 200);
  const { id } = await addRes.json();
  assert.ok(id);
  const addedDoc = await (await fetch(`${h.base}/${slug}/api/doc?path=qa/${id}`)).json();
  assert.equal(addedDoc.data.q, '新增问题');
});

test('concurrent DELETE /:slug/api/doc is idempotent under ENOENT race and moves file to _deleted', async (t) => {
  const h = await startServer(t);
  const slug = 'concurrent-delete';
  const dir = seedTopic(h.vlHome, slug);

  const docPath = path.join(dir, 'data', 'qa', 'note1.json');
  fs.writeFileSync(docPath, JSON.stringify({ id: 'note1', q: '待删除备注' }) + '\n', 'utf8');

  // 12 concurrent DELETEs on the same doc
  const delResults = await Promise.all(
    Array.from({ length: 12 }, () =>
      fetch(`${h.base}/${slug}/api/doc?path=qa/note1`, {
        method: 'DELETE',
        headers: { Origin: h.base },
      }).then(async (r) => ({ status: r.status, body: await r.json() })),
    ),
  );
  for (const r of delResults) {
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { ok: true });
  }

  assert.equal(fs.existsSync(docPath), false);
  const deletedPath = path.join(h.vlHome, '_deleted', `${slug}-备注`, 'qa', 'note1.json');
  assert.equal(fs.existsSync(deletedPath), true);
  assert.equal(JSON.parse(fs.readFileSync(deletedPath, 'utf8')).q, '待删除备注');

  // Deleting a non-existent doc is also idempotent 200 { ok: true }
  const missingDel = await fetch(`${h.base}/${slug}/api/doc?path=qa/does-not-exist`, {
    method: 'DELETE',
    headers: { Origin: h.base },
  });
  assert.equal(missingDel.status, 200);
  assert.deepEqual(await missingDel.json(), { ok: true });
});

test('async GET /:slug/api/topic, media attachment, video Range, captions, and file 404/413 boundaries', async (t) => {
  const h = await startServer(t);
  const slug = 'media-and-files';
  const dir = seedTopic(h.vlHome, slug, {
    course: { id: 'c1', name: '课程', no: 1, total: 1, video: 'lesson.mp4' },
    dream: { digest: { subject: '数学', text: '小结' } },
  });

  // Learner profile for servedTopicAsync
  fs.writeFileSync(
    path.join(h.vlHome, 'learner-profile.json'),
    JSON.stringify({ v: 2, at: '2026-01-02T00:00:00.000Z', general: '偏好图示', subjects: { 数学: '基础扎实' } }),
    'utf8',
  );

  // Video + VTT captions
  const mp4Bytes = Buffer.from('0123456789abcdefVIDEO_DATA');
  fs.writeFileSync(path.join(dir, 'lesson.mp4'), mp4Bytes);
  const vttText = 'WEBVTT\n\n00:00:00.000 --> 00:00:02.000\n第一句字幕\n';
  fs.writeFileSync(path.join(dir, 'lesson.zh.vtt'), vttText, 'utf8');

  // Course image & uploaded attachment with .meta
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  fs.writeFileSync(path.join(dir, 'media', 'shot.png'), pngBytes);
  const attachName = 'up-0123456789abcdef01234567.pdf';
  const pdfBytes = Buffer.from('%PDF-1.4\nfake-pdf-body\n');
  fs.writeFileSync(path.join(dir, 'media', attachName), pdfBytes);
  fs.writeFileSync(path.join(dir, 'media', `${attachName}.meta`), JSON.stringify({ name: '习题讲解.pdf' }), 'utf8');

  // Normal file & oversized file (> 512 KiB)
  fs.writeFileSync(path.join(dir, 'files', 'ok.txt'), 'hello async file\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'files', 'huge.txt'), 'x'.repeat(512 * 1024 + 16), 'utf8');

  // 1. GET /:slug/api/topic uses servedTopicAsync (profile + hasCaptions)
  const topicRes = await fetch(`${h.base}/${slug}/api/topic`);
  assert.equal(topicRes.status, 200);
  const { topic } = await topicRes.json();
  assert.equal(topic.course.hasCaptions, true);
  assert.equal(topic.course.captionsLang, 'zh');
  assert.match(topic.learner, /偏好图示/);
  assert.match(topic.learner, /基础扎实/);

  // 2. GET /:slug/media/shot.png
  const imgRes = await fetch(`${h.base}/${slug}/media/shot.png`);
  assert.equal(imgRes.status, 200);
  assert.equal(imgRes.headers.get('content-type'), 'image/png');
  assert.equal(imgRes.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await imgRes.arrayBuffer()), pngBytes);

  // 3. GET /:slug/media/<attachment> with RFC 5987 Content-Disposition and sandbox CSP
  const attRes = await fetch(`${h.base}/${slug}/media/${attachName}`);
  assert.equal(attRes.status, 200);
  assert.equal(attRes.headers.get('content-type'), 'application/pdf');
  assert.equal(attRes.headers.get('content-security-policy'), "default-src 'none'; sandbox");
  assert.match(
    attRes.headers.get('content-disposition') || '',
    new RegExp(`attachment; filename="${attachName}"; filename\\*=UTF-8''${encodeURIComponent('习题讲解.pdf')}`),
  );
  assert.deepEqual(Buffer.from(await attRes.arrayBuffer()), pdfBytes);

  // 4. GET /:slug/video with Range 206 and invalid Range 416
  const rangeRes = await fetch(`${h.base}/${slug}/video`, { headers: { Range: 'bytes=4-11' } });
  assert.equal(rangeRes.status, 206);
  assert.equal(rangeRes.headers.get('content-range'), `bytes 4-11/${mp4Bytes.length}`);
  assert.deepEqual(Buffer.from(await rangeRes.arrayBuffer()), mp4Bytes.subarray(4, 12));

  const badRangeRes = await fetch(`${h.base}/${slug}/video`, { headers: { Range: 'bytes=999-1000' } });
  assert.equal(badRangeRes.status, 416);

  // 5. GET /:slug/captions
  const capRes = await fetch(`${h.base}/${slug}/captions`);
  assert.equal(capRes.status, 200);
  assert.equal(capRes.headers.get('content-type'), 'text/vtt; charset=utf-8');
  assert.equal(await capRes.text(), vttText);

  // 6. GET /:slug/api/file: 200, 404, 413
  const fileOk = await fetch(`${h.base}/${slug}/api/file?name=ok.txt`);
  assert.equal(fileOk.status, 200);
  const fileOkJson = await fileOk.json();
  assert.equal(fileOkJson.name, 'ok.txt');
  assert.equal(fileOkJson.text, 'hello async file\n');
  assert.equal(typeof fileOkJson.mtime, 'number');

  const fileMissing = await fetch(`${h.base}/${slug}/api/file?name=missing.txt`);
  assert.equal(fileMissing.status, 404);

  const fileHuge = await fetch(`${h.base}/${slug}/api/file?name=huge.txt`);
  assert.equal(fileHuge.status, 413);
  assert.deepEqual(await fileHuge.json(), { error: 'too_large' });
});
