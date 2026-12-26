import test from 'node:test';
import assert from 'node:assert/strict';
import { checkDryRunGate } from '../eval/visual-eval.mjs';
import { CHROME, evalFixture } from '../eval/harness.mjs';

// 合规纯 HTML flow 视图在零排版问题时拿高分（90/100）且不因无 SVG 触发 dry-run 门禁失败
test('E2E dry-run fixture: pure HTML flow is scored accurately', { skip: !CHROME }, async () => {
  const { r, baseline } = await evalFixture('pure-flow', [
    JSON.stringify({ t: 'text', md: '三次握手分为三步，下面用时序流程图展示双方交互。' }),
    JSON.stringify({
      t: 'view',
      kind: 'flow',
      title: 'TCP 三次握手流程',
      alt: '客户端与服务器之间的三次握手步骤',
      actors: [
        { id: 'c', name: '客户端' },
        { id: 's', name: '服务器' },
      ],
      steps: [
        { from: 'c', to: 's', title: '发送 SYN', body: '客户端发起连接请求' },
        { from: 's', to: 'c', title: '回复 SYN+ACK', body: '服务器确认并同步序号' },
        { from: 'c', to: 's', title: '发送 ACK', body: '客户端确认，连接建立' },
      ],
    }),
  ].join('\n'));
  assert.equal(r.answered, true);
  assert.equal(r.views, 1);
  assert.equal(r.layout.figs.length, 1);
  assert.equal(r.layout.figs[0].kind, 'flow');
  assert.equal(r.layout.figs[0].hasDomContent, true);
  assert.ok(r.layout.figs[0].height > 0, `expected positive height for flow figure, got ${r.layout.figs[0].height}`);
  assert.equal(r.layout.emptyHtmlFigs, 0);
  assert.equal(r.layout.fallbackHints, 0);
  assert.equal(r.score, 90, `pure HTML flow view should score 90/100, got ${r.score}`);
  assert.deepEqual(checkDryRunGate([r], baseline), []);
});
