import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { codeRev, HERE } from '../render.mjs';

test('codeRev() tracks vendor/vl-a11y.css and vendor/vl-a11y.js', () => {
  const cssPath = path.join(HERE, 'vendor', 'vl-a11y.css');
  const jsPath = path.join(HERE, 'vendor', 'vl-a11y.js');
  assert.ok(fs.existsSync(cssPath), 'vendor/vl-a11y.css should exist');
  assert.ok(fs.existsSync(jsPath), 'vendor/vl-a11y.js should exist');

  const cssMtime = fs.statSync(cssPath).mtimeMs;
  const jsMtime = fs.statSync(jsPath).mtimeMs;
  const rev = codeRev();
  assert.ok(rev >= cssMtime, 'codeRev() should be >= vendor/vl-a11y.css mtime');
  assert.ok(rev >= jsMtime, 'codeRev() should be >= vendor/vl-a11y.js mtime');
});

test('serve.mjs serves /_vendor/vl-a11y.css and /_vendor/vl-a11y.js with HTTP 200 and Cache-Control: no-cache', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-a11y-test-'));
  const port = 4191 + Math.floor(Math.random() * 500);
  const child = spawn(process.execPath, [path.join(HERE, 'serve.mjs'), 'run'], {
    env: { ...process.env, VIBE_LEARNING_HOME: tmpHome, VIBE_LEARNING_PORT: String(port) },
    stdio: 'ignore',
  });
  try {
    let ready = false;
    for (let i = 0; i < 40; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/__vl`);
        if (r.ok) { ready = true; break; }
      } catch { /* wait */ }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(ready, 'serve.mjs did not become ready in time');

    for (const [rel, expectedType] of [
      ['vl-a11y.css', 'text/css'],
      ['vl-a11y.js', 'text/javascript'],
    ]) {
      const r = await fetch(`http://127.0.0.1:${port}/_vendor/${rel}`);
      assert.equal(r.status, 200, `/_vendor/${rel} should return 200`);
      assert.equal(r.headers.get('cache-control'), 'no-cache', `/_vendor/${rel} should have Cache-Control: no-cache`);
      assert.ok((r.headers.get('content-type') || '').includes(expectedType), `/_vendor/${rel} content-type should include ${expectedType}`);
      const body = await r.text();
      assert.ok(body.length > 100, `/_vendor/${rel} should be non-empty`);
    }
  } finally {
    child.kill('SIGTERM');
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('static HTML semantics are preserved across home.html, template.html, and antigravity/app.html', () => {
  const home = fs.readFileSync(path.join(HERE, 'home.html'), 'utf8');
  const tmpl = fs.readFileSync(path.join(HERE, 'template.html'), 'utf8');
  const app = fs.readFileSync(path.join(HERE, 'antigravity', 'app.html'), 'utf8');

  assert.match(home, /href="\/_vendor\/vl-a11y\.css"/);
  assert.match(home, /src="\/_vendor\/vl-a11y\.js"/);
  assert.match(home, /<a class="skip-link" href="#home">/);
  assert.match(home, /<label class="sr-only" for="q">/);
  assert.match(home, /<p class="status" id="status" role="status" aria-live="polite" aria-atomic="true"/);
  assert.match(home, /<h2 class="list-h">我的学习<\/h2>/);
  assert.match(home, /<h2 class="list-h">思维模型<\/h2>/);

  assert.match(tmpl, /href="\/_vendor\/vl-a11y\.css"/);
  assert.match(tmpl, /src="\/_vendor\/vl-a11y\.js"/);
  assert.match(tmpl, /<a class="skip-link" href="#main">/);
  assert.match(tmpl, /<main class="main" id="main" tabindex="-1">/);
  assert.match(tmpl, /<table class="cv-grid">/);
  assert.match(tmpl, /aria-label="' \+ \(count \? '追问这条备注' : '针对选中内容提问'\) \+ '"/);

  assert.doesNotMatch(app, /\/_vendor\//, 'antigravity/app.html must stay standalone without /_vendor/');
  assert.match(app, /<main>/);
  assert.match(app, /id="msg" role="status" aria-live="polite" aria-atomic="true"/);
  assert.match(app, /id="bar" role="status" aria-live="polite" aria-atomic="true"/);
});

test('SVG ID prefixing runs before VLA11y.labelSvg in template.html and home.html without misaligned model labels', () => {
  const tmpl = fs.readFileSync(path.join(HERE, 'template.html'), 'utf8');
  const home = fs.readFileSync(path.join(HERE, 'home.html'), 'utf8');

  const fixDrawingsMatch = tmpl.match(/function fixDrawings\(root\) \{[\s\S]*?\n  \}/);
  assert.ok(fixDrawingsMatch, 'fixDrawings function should exist in template.html');
  const fixDrawingsSrc = fixDrawingsMatch[0];
  const tmplPrefixIdx = fixDrawingsSrc.indexOf("svg.querySelectorAll('[id]')");
  const tmplLabelIdx = fixDrawingsSrc.indexOf('window.VLA11y.labelSvg');
  assert.ok(tmplPrefixIdx > 0 && tmplLabelIdx > tmplPrefixIdx, 'template.html fixDrawings must prefix [id] before calling VLA11y.labelSvg');

  const fixIdsMatch = home.match(/function fixIds\(root, models\) \{[\s\S]*?\n  \}/);
  assert.ok(fixIdsMatch, 'fixIds function should exist in home.html');
  const fixIdsSrc = fixIdsMatch[0];
  assert.match(fixIdsSrc, /root\.querySelectorAll\('\.dw'\)\.forEach\(\(dw, k\) =>/, 'home.html fixIds must iterate .dw containers to stay aligned with models[k]');
  const homePrefixIdx = fixIdsSrc.indexOf("svg.querySelectorAll('[id]')");
  const homeLabelIdx = fixIdsSrc.indexOf('window.VLA11y.labelSvg');
  assert.ok(homePrefixIdx > 0 && homeLabelIdx > homePrefixIdx, 'home.html fixIds must prefix [id] before calling VLA11y.labelSvg');
  assert.doesNotMatch(fixIdsSrc, /if \(!Object\.keys\(map\)\.length\) return;/, 'home.html fixIds must not return early before labeling SVGs without [id]');
});
