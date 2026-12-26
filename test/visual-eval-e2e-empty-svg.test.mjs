import test from 'node:test';
import assert from 'node:assert/strict';
import { CHROME, evalFixture } from '../eval/harness.mjs';

// 空 SVG 回答
test('E2E dry-run fixture: empty SVG is scored accurately', { skip: !CHROME }, async () => {
  const { r } = await evalFixture('empty-svg', [
    '{"t":"text","md":"看下面的空图。"}',
    '{"t":"view","kind":"draw","title":"空画布","alt":"空图","svg":"<svg viewBox=\\"0 0 720 200\\"></svg>"}',
  ].join('\n'));
  assert.equal(r.answered, true);
  assert.equal(r.svg.primitives, 0);
  assert.equal(r.layout.primitives, 0);
  assert.ok(r.score <= 50, `empty SVG score should be <= 50 (SVG=0, layout=0), got ${r.score}`);
});
