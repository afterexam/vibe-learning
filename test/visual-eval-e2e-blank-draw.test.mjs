import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { checkDryRunGate } from '../eval/visual-eval.mjs';
import { CHROME, evalFixture } from '../eval/harness.mjs';

const sample = fs.readFileSync(new URL('../eval/fixtures/answer-sample.txt', import.meta.url), 'utf8').trim();

// 正常多图样例 + 末尾空白 draw 视图：第 3 张图被识别为空白图且渲染 .view-fallback，扣分并触发门禁失败
test('E2E dry-run fixture: multi-figure answer with trailing blank draw is scored accurately', { skip: !CHROME }, async () => {
  const blankDrawBlock = JSON.stringify({
    t: 'view',
    kind: 'draw',
    title: '空白尾图',
    alt: '空白的画布',
    svg: '<svg viewBox="0 0 720 200"></svg>',
  });
  const { r, baseline } = await evalFixture('mixed-blank-draw', `${sample}\n${blankDrawBlock}`);
  assert.equal(r.answered, true);
  assert.equal(r.views, 3);
  assert.equal(r.layout.figs.length, 3);
  assert.equal(r.layout.figs[2].kind, 'draw');
  assert.equal(r.layout.figs[2].primitives, 0);
  assert.equal(r.layout.figs[2].fallbackHints, 1);
  assert.equal(r.layout.blankSvgFigs, 1);
  assert.ok(r.score < 95, `multi-figure answer with trailing blank draw should score well below 100, got ${r.score}`);
  const mixedFailures = checkDryRunGate([r], baseline);
  assert.equal(mixedFailures.length, 1);
  assert.match(mixedFailures[0], /存在空白 SVG 图块\(1\)/);
  assert.match(mixedFailures[0], /存在渲染回退提示\(1\)/);
});
