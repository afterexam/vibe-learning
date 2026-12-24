#!/usr/bin/env node
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { checkAnswer, stripSvgProlog, repairJson } from './serve.mjs';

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

test('stripSvgProlog strips BOM, XML declaration, DOCTYPE, and comments', () => {
  const raw = '\uFEFF  <?xml version="1.0" encoding="UTF-8"?>\n<!-- first comment -->\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n<!-- second\nmultiline comment -->\n<svg viewBox="0 0 100 100"><rect width="10" height="10"/></svg>';
  const cleaned = stripSvgProlog(raw);
  assert.match(cleaned, /^<svg viewBox="0 0 100 100">/);
  assert.ok(cleaned.endsWith('</svg>'));
});

test('stripSvgProlog leaves non-SVG content non-matching', () => {
  const cleaned = stripSvgProlog('<!-- comment --><div>not svg</div>');
  assert.equal(cleaned, '<div>not svg</div>');
});

test('checkAnswer recovers unescaped quotes in SVG attributes and marks repaired', () => {
  const payload = '{"t":"view","kind":"draw","title":"图","svg":"<svg viewBox="0 0 300 100"><rect x="10" y="10" width="80" height="40"/><text x="50" y="35">Hello</text></svg>"}';
  const r = checkAnswer(payload);
  assert.equal(r.error, undefined);
  assert.equal(r.repaired, true);
  assert.equal(r.objs.length, 1);
  assert.equal(r.objs[0].kind, 'draw');
  assert.match(r.objs[0].svg, /^<svg viewBox="0 0 300 100">/);
});

test('checkAnswer accepts XML prolog and comments before <svg>', () => {
  const payload = JSON.stringify({
    t: 'view',
    kind: 'draw',
    svg: '\uFEFF<?xml version="1.0" encoding="UTF-8"?><!-- note --><svg viewBox="0 0 200 100"><circle cx="50" cy="50" r="20"/></svg>',
  });
  const r = checkAnswer(payload);
  assert.equal(r.error, undefined);
  assert.equal(r.repaired, false);
  assert.equal(r.objs.length, 1);
});

test('checkAnswer recovers bare newlines and LaTeX escapes with repairJson', () => {
  const payload = '{"t":"text","md":"公式 $\\frac{1}{2}$ 和\n换行"}\n{"t":"view","kind":"draw","svg":"<?xml version="1.0"?>\n<svg viewBox="0 0 100 100"><rect x=\"5\" y=\"5\" width=\"20\" height=\"10\"/><text x="10" y="20">\\alpha</text></svg>"}';
  const r = checkAnswer(payload);
  assert.equal(r.error, undefined);
  assert.equal(r.repaired, true);
  assert.equal(r.objs.length, 2);
});

test('checkAnswer rejects unrecoverable JSON and non-SVG svg fields', () => {
  const badJson = checkAnswer('{not valid at all}');
  assert.ok(badJson.error);

  const badSvg = checkAnswer(JSON.stringify({ t: 'view', kind: 'draw', svg: '<!-- comment --><div>oops</div>' }));
  assert.ok(badSvg.error);
});

test('repairJson returns object for unescaped quotes', () => {
  const obj = repairJson('{"t":"view","svg":"<svg width="100"></svg>"}');
  assert.deepEqual(obj, { t: 'view', svg: '<svg width="100"></svg>' });
});

test('customSubmit persists serialized repaired JSON in qa.raw', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-unit-'));
  const slug = 'unit-topic';
  const topicDir = path.join(tmpHome, slug);
  fs.mkdirSync(topicDir, { recursive: true });
  fs.writeFileSync(path.join(topicDir, 'topic.json'), JSON.stringify({
    slug,
    title: 'Unit Topic',
    scope: 'scope',
    learner: 'learner',
    brief: 'brief',
  }));
  const port = await getFreePort();
  const child = spawn(process.execPath, [path.resolve('./serve.mjs'), 'run'], {
    env: { ...process.env, VIBE_LEARNING_HOME: tmpHome, VIBE_LEARNING_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    const base = `http://127.0.0.1:${port}`;
    let ready = false;
    for (let i = 0; i < 40; i++) {
      try {
        const res = await fetch(`${base}/__vl`);
        if (res.ok) { ready = true; break; }
      } catch { /* wait */ }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(ready, true, 'serve.mjs did not start in time');

    const qaId = 'qa-repaired-1';
    const unescapedText = '{"t":"view","kind":"draw","svg":"<?xml version="1.0"?><svg viewBox="0 0 120 60"><rect x="5" y="5" width="110" height="50"/></svg>"}';
    const res = await fetch(`${base}/${slug}/api/submit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify({
        qa: { id: qaId, q: '测试修复保存', at: '2026-12-22T00:00:00Z' },
        text: unescapedText,
      }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.objects, 1);

    const saved = JSON.parse(fs.readFileSync(path.join(topicDir, 'data', 'qa', `${qaId}.json`), 'utf8'));
    assert.equal(typeof saved.raw, 'string');
    // Saved raw must now be valid JSON per line (serialized from repaired r.objs)
    const parsed = JSON.parse(saved.raw);
    assert.equal(parsed.t, 'view');
    assert.equal(parsed.kind, 'draw');
    assert.match(parsed.svg, /<svg viewBox="0 0 120 60">/);
  } finally {
    child.kill('SIGTERM');
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
