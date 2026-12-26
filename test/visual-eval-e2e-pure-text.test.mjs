import test from 'node:test';
import assert from 'node:assert/strict';
import { CHROME, evalFixture } from '../eval/harness.mjs';

// 纯文字回答
test('E2E dry-run fixture: pure text answer is scored accurately', { skip: !CHROME }, async () => {
  const { r } = await evalFixture('pure-text', '{"t":"text","md":"三次握手就是客户端和服务器互相确认能收能发。"}');
  assert.equal(r.answered, true);
  assert.equal(r.views, 0);
  assert.equal(r.svg.rendered, 0);
  assert.equal(r.svg.primitives, 0);
  assert.equal(r.visual.ok, false);
  assert.ok(r.visual.failedGates.includes('view_required'));
  assert.ok(r.score <= 15, `pure text score should be <= 15, got ${r.score}`);
});
