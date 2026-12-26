import test from 'node:test';
import assert from 'node:assert/strict';
import { CHROME, evalFixture, makeTextWallBlocks } from '../eval/harness.mjs';

// 文字墙卡片 SVG 回答
test('E2E dry-run fixture: text-wall SVG is scored accurately', { skip: !CHROME }, async () => {
  const { r, md } = await evalFixture('text-wall', makeTextWallBlocks().map((b) => JSON.stringify(b)).join('\n'));
  assert.equal(r.answered, true);
  assert.equal(r.visual.ok, false);
  assert.ok(r.visual.failedGates.includes('svg_text_density'));
  assert.ok(r.score < 100, `text-wall SVG score should be < 100, got ${r.score}`);
  assert.match(md, /svg_text_density/);
});
