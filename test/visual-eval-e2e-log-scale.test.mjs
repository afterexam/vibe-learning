import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { checkDryRunGate } from '../eval/visual-eval.mjs';
import { CHROME, evalFixture } from '../eval/harness.mjs';

const sample = fs.readFileSync(new URL('../eval/fixtures/answer-sample.txt', import.meta.url), 'utf8').trim();

// 含对数刻度图（渲染 <p class="hint">对数刻度：每长一截是十倍。</p>）的正常回答不应误扣分或触发 dry-run 失败
test('E2E dry-run fixture: log-scale diagram is scored accurately', { skip: !CHROME }, async () => {
  const logScaleBlock = JSON.stringify({
    t: 'view',
    kind: 'scale',
    title: '延迟量级对比',
    alt: '对数刻度柱状对比图',
    log: true,
    unit: 'ms',
    items: [
      { name: '内存读取', value: 0.0001, label: '0.1 μs' },
      { name: '本机回环', value: 0.1, label: '0.1 ms' },
      { name: '跨洋往返', value: 150, label: '150 ms' },
    ],
  });
  const { r, baseline } = await evalFixture('log-scale', `${sample}\n${logScaleBlock}`);
  assert.equal(r.answered, true);
  assert.ok(r.layout.figs.some((f) => f.kind === 'scale'), 'expected a rendered scale figure');
  assert.equal(r.layout.fallbackHints, 0, `log-scale .hint should not be counted as fallbackHints`);
  assert.equal(r.score, 100, `log-scale diagram should not lose points, got ${r.score}`);
  assert.deepEqual(checkDryRunGate([r], baseline), []);
});
