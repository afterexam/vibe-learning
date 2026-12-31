import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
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

async function startHarness(t, { extraEnv = {} } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-send-video-'));
  const fakeHome = path.join(tmp, 'home');
  const vlHome = path.join(fakeHome, '.vibe-learning');
  fs.mkdirSync(vlHome, { recursive: true });

  const port = await getFreePort();
  const base = `http://127.0.0.1:${port}`;
  const env = {
    ...process.env,
    HOME: fakeHome,
    USERPROFILE: fakeHome,
    VIBE_LEARNING_HOME: vlHome,
    VIBE_LEARNING_PORT: String(port),
    VIBE_LEARNING_DREAM: 'off',
    ...extraEnv,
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

  function writeCourseTopic(slug, videoPath) {
    const projectDir = path.join(vlHome, slug);
    fs.mkdirSync(projectDir, { recursive: true });
    const topic = {
      schema: 2,
      slug,
      title: 'Test Course',
      scope: 'test',
      learner: 'tester',
      brief: 'test',
      starters: ['q'],
      createdAt: '2026-01-01T00:00:00.000Z',
      course: {
        id: 'test-course',
        name: 'Test Course',
        no: 1,
        total: 1,
        teacher: 'Tester',
        duration: '0:01',
        video: videoPath,
      },
    };
    fs.writeFileSync(path.join(projectDir, 'topic.json'), JSON.stringify(topic, null, 2));
    return projectDir;
  }

  return { tmp, fakeHome, vlHome, base, pid: child.pid, child, writeCourseTopic };
}

test('sendVideo rejects non-video files outside project dir and symlink escapes with 404', async (t) => {
  const h = await startHarness(t);

  const outsideDir = path.join(h.tmp, 'outside');
  fs.mkdirSync(outsideDir, { recursive: true });
  const canaryFile = path.join(outsideDir, 'host-secret-canary.txt');
  fs.writeFileSync(canaryFile, 'SECRET_CANARY_CONTENT_12345');

  const outsideMp4 = path.join(outsideDir, 'outside.mp4');
  fs.writeFileSync(outsideMp4, 'OUTSIDE_MP4_BYTES');

  // 1. Non-video canary file outside project directory
  const slug = 'test-course';
  const projectDir = h.writeCourseTopic(slug, canaryFile);

  const resFull = await fetch(`${h.base}/${slug}/video`);
  assert.equal(resFull.status, 404);
  const bodyFull = await resFull.text();
  assert.ok(!bodyFull.includes('SECRET_CANARY_CONTENT_12345'));

  const resRange = await fetch(`${h.base}/${slug}/video`, {
    headers: { Range: 'bytes=0-10' },
  });
  assert.equal(resRange.status, 404);
  const bodyRange = await resRange.text();
  assert.ok(!bodyRange.includes('SECRET_CANARY'));

  // 2. Valid .mp4 outside project directory without allowlist -> 404
  h.writeCourseTopic(slug, outsideMp4);
  const resOutsideMp4 = await fetch(`${h.base}/${slug}/video`);
  assert.equal(resOutsideMp4.status, 404);

  // 3. Sibling-prefix bypass (<slug>-evil/clip.mp4) -> 404
  const siblingDir = path.join(h.vlHome, `${slug}-evil`);
  fs.mkdirSync(siblingDir, { recursive: true });
  const siblingMp4 = path.join(siblingDir, 'clip.mp4');
  fs.writeFileSync(siblingMp4, 'SIBLING_MP4_BYTES');
  h.writeCourseTopic(slug, siblingMp4);
  const resSibling = await fetch(`${h.base}/${slug}/video`);
  assert.equal(resSibling.status, 404);

  // 4. Non-video file inside project directory -> 404
  const inProjectTxt = path.join(projectDir, 'notes.txt');
  fs.writeFileSync(inProjectTxt, 'IN_PROJECT_SECRET');
  h.writeCourseTopic(slug, inProjectTxt);
  const resInProjectTxt = await fetch(`${h.base}/${slug}/video`);
  assert.equal(resInProjectTxt.status, 404);

  // 5. Symlink inside project directory escaping to outside .mp4 -> 404
  const escapeLink = path.join(projectDir, 'escape.mp4');
  fs.symlinkSync(outsideMp4, escapeLink);
  h.writeCourseTopic(slug, escapeLink);
  const resEscapeLink = await fetch(`${h.base}/${slug}/video`);
  assert.equal(resEscapeLink.status, 404);

  // 6. Symlink named .mp4 inside project pointing to in-project .txt -> 404
  const disguisedLink = path.join(projectDir, 'disguised.mp4');
  fs.symlinkSync(inProjectTxt, disguisedLink);
  h.writeCourseTopic(slug, disguisedLink);
  const resDisguised = await fetch(`${h.base}/${slug}/video`);
  assert.equal(resDisguised.status, 404);
});

test('sendVideo serves valid in-project .mp4 and .webm with 200, 206, 416 and nosniff header', async (t) => {
  const h = await startHarness(t);
  const slug = 'valid-course';
  const projectDir = path.join(h.vlHome, slug);
  fs.mkdirSync(projectDir, { recursive: true });

  const mp4Bytes = Buffer.from('0123456789abcdefMP4DATA');
  const mp4File = path.join(projectDir, 'lesson.mp4');
  fs.writeFileSync(mp4File, mp4Bytes);
  h.writeCourseTopic(slug, mp4File);

  // Full 200 response for .mp4
  const res200 = await fetch(`${h.base}/${slug}/video`);
  assert.equal(res200.status, 200);
  assert.equal(res200.headers.get('content-type'), 'video/mp4');
  assert.equal(res200.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res200.headers.get('accept-ranges'), 'bytes');
  assert.deepEqual(Buffer.from(await res200.arrayBuffer()), mp4Bytes);

  // Partial 206 response for .mp4
  const res206 = await fetch(`${h.base}/${slug}/video`, {
    headers: { Range: 'bytes=2-7' },
  });
  assert.equal(res206.status, 206);
  assert.equal(res206.headers.get('content-type'), 'video/mp4');
  assert.equal(res206.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res206.headers.get('content-range'), `bytes 2-7/${mp4Bytes.length}`);
  assert.deepEqual(Buffer.from(await res206.arrayBuffer()), mp4Bytes.subarray(2, 8));

  // Invalid Range -> 416
  const res416 = await fetch(`${h.base}/${slug}/video`, {
    headers: { Range: 'bytes=9999-10000' },
  });
  assert.equal(res416.status, 416);
  assert.equal(res416.headers.get('x-content-type-options'), 'nosniff');

  // Relative path for .webm inside project directory
  const webmBytes = Buffer.from('WEBM_PAYLOAD_BYTES');
  const webmFile = path.join(projectDir, 'media', 'lesson.webm');
  fs.mkdirSync(path.dirname(webmFile), { recursive: true });
  fs.writeFileSync(webmFile, webmBytes);
  h.writeCourseTopic(slug, path.join('media', 'lesson.webm'));

  const resWebm200 = await fetch(`${h.base}/${slug}/video`);
  assert.equal(resWebm200.status, 200);
  assert.equal(resWebm200.headers.get('content-type'), 'video/webm');
  assert.equal(resWebm200.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await resWebm200.arrayBuffer()), webmBytes);

  const resWebm206 = await fetch(`${h.base}/${slug}/video`, {
    headers: { Range: 'bytes=0-3' },
  });
  assert.equal(resWebm206.status, 206);
  assert.equal(resWebm206.headers.get('content-type'), 'video/webm');
  assert.equal(resWebm206.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await resWebm206.arrayBuffer()), Buffer.from('WEBM'));
});

test('sendVideo supports explicitly allowlisted videoDirs in settings.json and VIBE_LEARNING_VIDEO_DIRS', async (t) => {
  const envAllowDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-env-video-dir-'));
  t.after(() => fs.rmSync(envAllowDir, { recursive: true, force: true }));

  const envWebm = path.join(envAllowDir, 'env-lesson.webm');
  fs.writeFileSync(envWebm, 'ENV_ALLOWLIST_WEBM');

  const h = await startHarness(t, {
    extraEnv: { VIBE_LEARNING_VIDEO_DIRS: envAllowDir },
  });

  const settingsAllowDir = path.join(h.fakeHome, 'Movies', 'courses');
  fs.mkdirSync(settingsAllowDir, { recursive: true });
  const settingsMp4 = path.join(settingsAllowDir, '01.mp4');
  fs.writeFileSync(settingsMp4, 'SETTINGS_ALLOWLIST_MP4');
  const settingsTxt = path.join(settingsAllowDir, 'secret.txt');
  fs.writeFileSync(settingsTxt, 'NOT_A_VIDEO');

  const outsideFile = path.join(h.tmp, 'outside-secret.mp4');
  fs.writeFileSync(outsideFile, 'OUTSIDE_ESCAPE');
  const escapingLink = path.join(settingsAllowDir, 'escape.mp4');
  fs.symlinkSync(outsideFile, escapingLink);

  fs.writeFileSync(
    path.join(h.vlHome, 'settings.json'),
    JSON.stringify({ videoDirs: ['~/Movies/courses'] }, null, 2),
  );

  const slug = 'allowlisted-course';

  // settings.json videoDirs allows valid .mp4
  h.writeCourseTopic(slug, settingsMp4);
  const resSettings = await fetch(`${h.base}/${slug}/video`);
  assert.equal(resSettings.status, 200);
  assert.equal(resSettings.headers.get('content-type'), 'video/mp4');
  assert.equal(resSettings.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(await resSettings.text(), 'SETTINGS_ALLOWLIST_MP4');

  // settings.json videoDirs still rejects non-video files
  h.writeCourseTopic(slug, settingsTxt);
  const resSettingsTxt = await fetch(`${h.base}/${slug}/video`);
  assert.equal(resSettingsTxt.status, 404);

  // settings.json videoDirs still rejects symlinks escaping outside allowed roots
  h.writeCourseTopic(slug, escapingLink);
  const resEscape = await fetch(`${h.base}/${slug}/video`);
  assert.equal(resEscape.status, 404);

  // VIBE_LEARNING_VIDEO_DIRS allows valid .webm
  h.writeCourseTopic(slug, envWebm);
  const resEnv = await fetch(`${h.base}/${slug}/video`);
  assert.equal(resEnv.status, 200);
  assert.equal(resEnv.headers.get('content-type'), 'video/webm');
  assert.equal(resEnv.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(await resEnv.text(), 'ENV_ALLOWLIST_WEBM');
});

test('sendCaptions serves explicit and auto-detected .vtt captions, exposes hasCaptions/captionsLang, and rejects unsafe paths with 404', async (t) => {
  const h = await startHarness(t);
  const slug = 'captions-course';
  const projectDir = path.join(h.vlHome, slug);
  fs.mkdirSync(projectDir, { recursive: true });

  const mp4File = path.join(projectDir, 'lesson1.mp4');
  fs.writeFileSync(mp4File, 'MP4_DUMMY_BYTES');
  const vttBody = 'WEBVTT\n\n00:00:00.000 --> 00:00:03.000\n你好，欢迎来到本节课程。\n';

  function writeTopic(extraCourse = {}) {
    const topic = {
      schema: 2,
      slug,
      title: 'Captions Course',
      scope: 'test',
      learner: 'tester',
      brief: 'test',
      starters: ['q'],
      createdAt: '2026-01-01T00:00:00.000Z',
      course: {
        id: 'captions-course',
        name: 'Captions Course',
        no: 1,
        total: 1,
        teacher: 'Tester',
        duration: '0:03',
        video: mp4File,
        ...extraCourse,
      },
    };
    fs.writeFileSync(path.join(projectDir, 'topic.json'), JSON.stringify(topic, null, 2));
  }

  // 1. No .vtt present -> hasCaptions: false, /captions returns 404
  writeTopic();
  const topicNoCap = await (await fetch(`${h.base}/${slug}/api/topic`)).json();
  assert.equal(topicNoCap.topic.course.hasCaptions, false);
  assert.equal(topicNoCap.topic.course.captionsLang, 'zh');
  assert.equal((await fetch(`${h.base}/${slug}/captions`)).status, 404);

  // 2. Auto-detect same-basename .zh.vtt -> hasCaptions: true, 200 text/vtt
  const zhVtt = path.join(projectDir, 'lesson1.zh.vtt');
  fs.writeFileSync(zhVtt, vttBody);
  const topicAutoZh = await (await fetch(`${h.base}/${slug}/api/topic`)).json();
  assert.equal(topicAutoZh.topic.course.hasCaptions, true);
  assert.equal(topicAutoZh.topic.course.captionsLang, 'zh');
  const resAutoZh = await fetch(`${h.base}/${slug}/captions`);
  assert.equal(resAutoZh.status, 200);
  assert.equal(resAutoZh.headers.get('content-type'), 'text/vtt; charset=utf-8');
  assert.equal(resAutoZh.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(await resAutoZh.text(), vttBody);

  // 3. Explicit relative course.captions with custom captionsLang
  const customVtt = path.join(projectDir, 'subtitles', 'custom.vtt');
  fs.mkdirSync(path.dirname(customVtt), { recursive: true });
  const enVttBody = 'WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nHello world.\n';
  fs.writeFileSync(customVtt, enVttBody);
  writeTopic({ captions: path.join('subtitles', 'custom.vtt'), captionsLang: 'en' });
  const topicExplicit = await (await fetch(`${h.base}/${slug}/api/topic`)).json();
  assert.equal(topicExplicit.topic.course.hasCaptions, true);
  assert.equal(topicExplicit.topic.course.captionsLang, 'en');
  const resExplicit = await fetch(`${h.base}/${slug}/captions`);
  assert.equal(resExplicit.status, 200);
  assert.equal(await resExplicit.text(), enVttBody);

  // 4. Security: path traversal outside project dir -> 404 & hasCaptions: false
  const outsideDir = path.join(h.tmp, 'outside-cap');
  fs.mkdirSync(outsideDir, { recursive: true });
  const outsideVtt = path.join(outsideDir, 'secret.vtt');
  fs.writeFileSync(outsideVtt, 'WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nSECRET\n');
  writeTopic({ captions: outsideVtt });
  assert.equal((await (await fetch(`${h.base}/${slug}/api/topic`)).json()).topic.course.hasCaptions, false);
  assert.equal((await fetch(`${h.base}/${slug}/captions`)).status, 404);

  // 5. Security: non-.vtt file inside project dir -> 404
  const inProjTxt = path.join(projectDir, 'notes.txt');
  fs.writeFileSync(inProjTxt, 'NOT_VTT');
  writeTopic({ captions: inProjTxt });
  assert.equal((await fetch(`${h.base}/${slug}/captions`)).status, 404);

  // 6. Security: symlink escaping outside project dir -> 404
  const escapeVttLink = path.join(projectDir, 'escape.vtt');
  fs.symlinkSync(outsideVtt, escapeVttLink);
  writeTopic({ captions: escapeVttLink });
  assert.equal((await fetch(`${h.base}/${slug}/captions`)).status, 404);
});

function abortMidStream(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers }, (res) => {
      res.once('data', () => {
        req.destroy();
        resolve(res.statusCode);
      });
      res.once('end', () => resolve(res.statusCode));
    });
    req.on('error', (err) => {
      if (req.destroyed || err.code === 'ECONNRESET') return resolve(null);
      reject(err);
    });
  });
}

function countOpenFds(pid, targetPaths) {
  const fdDir = `/proc/${pid}/fd`;
  if (!fs.existsSync(fdDir)) return null;
  const targets = new Set(targetPaths.map((p) => fs.realpathSync(p)));
  let count = 0;
  for (const entry of fs.readdirSync(fdDir)) {
    try {
      const target = fs.readlinkSync(path.join(fdDir, entry));
      if (targets.has(target)) count++;
    } catch {
      // FD may close while reading /proc/<pid>/fd
    }
  }
  return count;
}

test('sendVideo, sendMedia, and sendCaptions reclaim FDs on mid-stream client aborts without crashing', async (t) => {
  const h = await startHarness(t);
  const slug = 'stream-lifecycle-course';
  const projectDir = path.join(h.vlHome, slug);
  const mediaDir = path.join(projectDir, 'media');
  fs.mkdirSync(mediaDir, { recursive: true });

  // Use multi-MB files so ReadStream stays open with buffered chunks when client aborts on first data chunk
  const bigSize = 4 * 1024 * 1024;
  const mp4File = path.join(projectDir, 'lesson.mp4');
  fs.writeFileSync(mp4File, Buffer.alloc(bigSize, 0x41));

  const pngFile = path.join(mediaDir, 'frame.png');
  fs.writeFileSync(pngFile, Buffer.alloc(bigSize, 0x42));

  const vttPrefix = Buffer.from('WEBVTT\n\n00:00:00.000 --> 00:00:05.000\n');
  const vttFile = path.join(projectDir, 'lesson.vtt');
  fs.writeFileSync(vttFile, Buffer.concat([vttPrefix, Buffer.alloc(bigSize - vttPrefix.length, 0x43)]));

  h.writeCourseTopic(slug, mp4File);

  const targets = [mp4File, pngFile, vttFile];

  // Abort 5 full 200 video requests, 10 HTTP 206 Range video requests, 10 media requests, and 10 captions requests mid-stream
  for (let i = 0; i < 5; i++) {
    await abortMidStream(`${h.base}/${slug}/video`);
  }
  for (let i = 0; i < 10; i++) {
    await abortMidStream(`${h.base}/${slug}/video`, { Range: `bytes=0-${bigSize - 1}` });
    await abortMidStream(`${h.base}/${slug}/media/frame.png`);
    await abortMidStream(`${h.base}/${slug}/captions`);
  }

  // On Linux, wait briefly for async fs.close and assert zero target FDs remain open
  if (fs.existsSync(`/proc/${h.pid}/fd`)) {
    let remaining = countOpenFds(h.pid, targets);
    for (let i = 0; i < 30 && remaining > 0; i++) {
      await new Promise((r) => setTimeout(r, 50));
      remaining = countOpenFds(h.pid, targets);
    }
    assert.equal(remaining, 0, `expected 0 leaked FDs for media/video/captions, found ${remaining}`);
  }

  // Verify the server process is still healthy and serves normal 200 and 206 requests accurately
  assert.equal(h.child.exitCode, null, 'serve.mjs process should remain alive after client aborts');

  const resVideo206 = await fetch(`${h.base}/${slug}/video`, {
    headers: { Range: 'bytes=0-15' },
  });
  assert.equal(resVideo206.status, 206);
  assert.equal(resVideo206.headers.get('content-type'), 'video/mp4');
  assert.equal(resVideo206.headers.get('content-range'), `bytes 0-15/${bigSize}`);
  assert.equal(resVideo206.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await resVideo206.arrayBuffer()), Buffer.alloc(16, 0x41));

  const resMedia200 = await fetch(`${h.base}/${slug}/media/frame.png`);
  assert.equal(resMedia200.status, 200);
  assert.equal(resMedia200.headers.get('content-type'), 'image/png');
  assert.equal(resMedia200.headers.get('x-content-type-options'), 'nosniff');
  assert.equal((await resMedia200.arrayBuffer()).byteLength, bigSize);

  const resCaptions200 = await fetch(`${h.base}/${slug}/captions`);
  assert.equal(resCaptions200.status, 200);
  assert.equal(resCaptions200.headers.get('content-type'), 'text/vtt; charset=utf-8');
  assert.equal(resCaptions200.headers.get('x-content-type-options'), 'nosniff');
  assert.equal((await resCaptions200.arrayBuffer()).byteLength, bigSize);
});
