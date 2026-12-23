import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  VIEW_KINDS,
  SVG_VIEW_KINDS,
  WEB_RELATIONS,
  validateStructuredView,
} from '../view-schema.mjs';
import {
  QUALITY_GATES,
  validateViewBlock,
  validateAnswer,
  buildRepairPrompt,
  appendTelemetry,
  summarizeTelemetry,
  telemetryFilePath,
} from '../visual-validator.mjs';
import { checkTopic, codeRev, codeRevAsync, HERE } from '../render.mjs';
import { repairAnswer, scanAnswer } from '../answer-repair.mjs';

const VALID_SVG =
  '<svg viewBox="0 0 720 220">' +
  '<rect x="30" y="60" width="220" height="80" rx="10" style="fill:var(--accent-soft);stroke:var(--accent)"/>' +
  '<text x="140" y="106" text-anchor="middle" font-size="16">客户端</text>' +
  '<line x1="250" y1="100" x2="460" y2="100" style="stroke:var(--accent);stroke-width:2"/>' +
  '<rect x="460" y="60" width="220" height="80" rx="10" style="fill:var(--sheet);stroke:var(--ink-3)"/>' +
  '<text x="570" y="106" text-anchor="middle" font-size="16">服务端</text>' +
  '</svg>';

const VALID_STEPS_SVG =
  '<svg viewBox="0 0 720 220">' +
  '<rect x="30" y="60" width="220" height="80" rx="10" style="fill:var(--accent-soft);stroke:var(--accent)"/>' +
  '<text x="140" y="106" text-anchor="middle" font-size="16">发送请求</text>' +
  '<g data-step="2">' +
  '<line x1="250" y1="100" x2="460" y2="100" style="stroke:var(--accent);stroke-width:2"/>' +
  '<rect x="460" y="60" width="220" height="80" rx="10" style="fill:var(--sheet);stroke:var(--ink-3)"/>' +
  '<text x="570" y="106" text-anchor="middle" font-size="16">返回响应</text>' +
  '</g></svg>';

const VALID_VIEWS = {
  draw: { t: 'view', kind: 'draw', title: '请求流向', alt: '客户端到服务端', svg: VALID_SVG },
  steps: {
    t: 'view',
    kind: 'steps',
    title: '两步交互',
    alt: '发送与响应',
    steps: [{ md: '第 1 步：发出请求。' }, { md: '第 2 步：收到响应。' }],
    svg: VALID_STEPS_SVG,
  },
  tree: {
    t: 'view',
    kind: 'tree',
    title: 'HTTP 方法分类',
    root: { name: 'HTTP', children: [{ name: 'GET' }, { name: 'POST' }] },
  },
  web: {
    t: 'view',
    kind: 'web',
    title: 'DNS 关系网',
    center: { name: 'DNS' },
    links: [
      { rel: 'needs', name: 'UDP 53' },
      { rel: 'usedBy', name: '浏览器' },
    ],
  },
  flow: {
    t: 'view',
    kind: 'flow',
    title: 'TCP 握手',
    actors: [{ id: 'c', name: '客户端' }, { id: 's', name: '服务端' }],
    steps: [
      { title: 'SYN', from: 'c', to: 's', body: '发起连接' },
      { title: 'SYN-ACK', from: 's', to: 'c', body: '确认连接' },
    ],
  },
  compare: {
    t: 'view',
    kind: 'compare',
    title: 'TCP vs UDP',
    items: [{ name: 'TCP' }, { name: 'UDP' }],
    rows: [
      { aspect: '可靠性', values: ['保证送达', '尽力而为'] },
      { aspect: '延迟', values: ['较高', '较低'] },
    ],
  },
  cause: {
    t: 'view',
    kind: 'cause',
    title: '缓存雪崩因果链',
    chain: [{ text: '大量缓存同时过期' }, { text: '请求全部打到数据库' }, { text: '数据库响应超时' }],
  },
  analogy: {
    t: 'view',
    kind: 'analogy',
    title: '索引像目录',
    source: '书本目录',
    pairs: [{ real: 'B+ 树索引', like: '页码目录' }],
    breaks: '书本目录印好就不变，数据库索引会随增删改动态分裂与合并。',
  },
  layers: {
    t: 'view',
    kind: 'layers',
    title: '网络分层',
    layers: [{ name: '应用层' }, { name: '传输层' }, { name: '网络层' }],
  },
  instance: {
    t: 'view',
    kind: 'instance',
    title: 'HTTP 请求头实例',
    code: 'GET /index.html HTTP/1.1\nHost: example.com',
  },
  timeline: {
    t: 'view',
    kind: 'timeline',
    title: 'HTTP 演进',
    events: [
      { when: '1997', what: 'HTTP/1.1' },
      { when: '2015', what: 'HTTP/2' },
    ],
  },
  scale: {
    t: 'view',
    kind: 'scale',
    title: '访问延迟量级',
    unit: 'ns',
    items: [
      { name: 'L1 缓存', value: 1 },
      { name: '内存访问', value: '100' },
    ],
  },
  formula: {
    t: 'view',
    kind: 'formula',
    title: '欧拉公式',
    tex: 'e^{i\\pi} + 1 = 0',
  },
};

function runCheckTopicWithBlocks(blocks) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-schema-check-'));
  try {
    const dir = path.join(tmp, 'demo');
    fs.mkdirSync(path.join(dir, 'data', 'qa'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'topic.json'),
      JSON.stringify({ slug: 'demo', title: '测试', learner: '初学者', scope: '测试', brief: '底稿', starters: ['问'] }),
    );
    fs.writeFileSync(
      path.join(dir, 'data', 'qa', 'q1.json'),
      JSON.stringify({ id: 'q1', q: '测试问题', at: '2026-01-01T00:00:00Z', blocks }),
    );
    return checkTopic(dir);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

test('view-schema.mjs exports authoritative 13 VIEW_KINDS, 2 SVG_VIEW_KINDS, and 11 WEB_RELATIONS', () => {
  assert.equal(VIEW_KINDS.length, 13);
  assert.deepEqual([...SVG_VIEW_KINDS], ['draw', 'steps']);
  assert.equal(WEB_RELATIONS.length, 11);
  assert.ok(QUALITY_GATES.includes('view_schema'));
});

test('all 13 valid view kinds pass validateViewBlock, validateAnswer, and render.mjs checkTopic', () => {
  assert.deepEqual(Object.keys(VALID_VIEWS).sort(), [...VIEW_KINDS].sort());
  for (const kind of VIEW_KINDS) {
    const view = VALID_VIEWS[kind];
    const vb = validateViewBlock(view, { where: `sample(${kind})` });
    assert.equal(vb.ok, true, `validateViewBlock failed for ${kind}: ${vb.errors.join('; ')}`);
    assert.equal(vb.gates.view_schema, true, `view_schema gate should pass for ${kind}`);

    const text = [JSON.stringify({ t: 'text', md: `说明 ${kind}` }), JSON.stringify(view)].join('\n');
    const ans = validateAnswer(text);
    assert.equal(ans.ok, true, `validateAnswer failed for ${kind}: ${ans.errors.join('; ')}`);
    for (const g of QUALITY_GATES) {
      assert.equal(ans.gates[g], true, `gate ${g} should pass for ${kind}`);
    }

    const topicRes = runCheckTopicWithBlocks([{ t: 'text', md: `说明 ${kind}` }, view]);
    assert.deepEqual(topicRes.errors, [], `checkTopic errors for ${kind}: ${topicRes.errors.join('; ')}`);
    assert.deepEqual(topicRes.warnings, [], `checkTopic warnings for ${kind}: ${topicRes.warnings.join('; ')}`);
  }
});

test('all 8 previously unchecked empty/hallucinated structured views are rejected with gates.view_schema === false', () => {
  const brokenViews = [
    { t: 'view', kind: 'tree', title: '幻觉树', nodes: [{ id: 1 }], edges: [] },
    { t: 'view', kind: 'web', title: '空关系网' },
    { t: 'view', kind: 'flow', title: '空流程图', steps: [] },
    { t: 'view', kind: 'cause', title: '空因果链', chain: [] },
    { t: 'view', kind: 'analogy', title: '缺 breaks 类比', pairs: [{ real: 'A', like: 'B' }] },
    { t: 'view', kind: 'layers', title: '单层', layers: [{ name: '仅一层' }] },
    { t: 'view', kind: 'timeline', title: '空时间线', events: [] },
    { t: 'view', kind: 'scale', title: '空刻度尺', items: [] },
  ];

  for (const view of brokenViews) {
    const r = validateViewBlock(view, { where: '第 1 张图' });
    assert.equal(r.ok, false, `Expected ${view.kind} to fail validation`);
    assert.equal(r.gates.view_schema, false, `Expected view_schema=false for ${view.kind}`);
    assert.ok(r.errors.length > 0);

    const ans = validateAnswer([JSON.stringify({ t: 'text', md: '说明' }), JSON.stringify(view)].join('\n'));
    assert.equal(ans.ok, false);
    assert.equal(ans.gates.view_schema, false);

    const topicRes = runCheckTopicWithBlocks([{ t: 'text', md: '说明' }, view]);
    assert.ok(topicRes.warnings.length > 0, `Expected checkTopic warning for broken ${view.kind}`);
  }
});

test('5 non-SVG views shielded with valid svg are rejected instead of short-circuited', () => {
  const shielded = [
    { t: 'view', kind: 'compare', title: '带 svg 的 compare', svg: VALID_SVG },
    { t: 'view', kind: 'formula', title: '带 svg 的 formula', svg: VALID_SVG },
    { t: 'view', kind: 'instance', title: '带 svg 的 instance', svg: VALID_SVG },
    { t: 'view', kind: 'flow', title: '带 svg 的 flow', svg: VALID_SVG },
    { t: 'view', kind: 'tree', title: '带 svg 的 tree', svg: VALID_SVG },
  ];

  for (const view of shielded) {
    const r = validateViewBlock(view, { where: '第 1 张图' });
    assert.equal(r.ok, false, `Expected svg-shielded ${view.kind} to fail`);
    assert.equal(r.gates.view_schema, false, `Expected view_schema=false for svg-shielded ${view.kind}`);
    assert.ok(
      r.errors.some((e) => e.includes('draw') && e.includes('svg')),
      `Expected actionable svg/draw guidance for ${view.kind}, got: ${r.errors.join('; ')}`,
    );

    const topicRes = runCheckTopicWithBlocks([{ t: 'text', md: '说明' }, view]);
    assert.ok(
      topicRes.warnings.some((w) => w.includes('draw') && w.includes('svg')),
      `Expected checkTopic parity for svg-shielded ${view.kind}, got: ${topicRes.warnings.join('; ')}`,
    );
  }
});

test('detailed structured view edge cases: compare rows/column parity, scale numeric values, web links, flow actors, cause/layers text', () => {
  const cases = [
    {
      name: 'compare missing rows',
      view: { t: 'view', kind: 'compare', items: [{ name: 'A' }, { name: 'B' }], rows: [] },
      expect: /rows/,
    },
    {
      name: 'compare mismatched values length',
      view: {
        t: 'view',
        kind: 'compare',
        items: [{ name: 'A' }, { name: 'B' }],
        rows: [{ aspect: '速度', values: ['快'] }],
      },
      expect: /values/,
    },
    {
      name: 'scale empty items',
      view: { t: 'view', kind: 'scale', items: [] },
      expect: /items/,
    },
    {
      name: 'scale non-numeric or empty string value',
      view: { t: 'view', kind: 'scale', items: [{ name: 'A', value: '' }, { name: 'B', value: 10 }] },
      expect: /value/,
    },
    {
      name: 'web > 10 links',
      view: {
        t: 'view',
        kind: 'web',
        center: { name: '核心' },
        links: Array.from({ length: 11 }, (_, i) => ({ rel: 'contains', name: `节点${i}` })),
      },
      expect: /10/,
    },
    {
      name: 'web invalid rel and empty name',
      view: {
        t: 'view',
        kind: 'web',
        center: { name: '核心' },
        links: [{ rel: 'unknown_rel', name: '' }],
      },
      expect: /rel/,
    },
    {
      name: 'flow unknown actor reference',
      view: {
        t: 'view',
        kind: 'flow',
        actors: [{ id: 'a', name: 'A' }],
        steps: [{ title: '发消息', from: 'a', to: 'ghost' }],
      },
      expect: /actors/,
    },
    {
      name: 'cause item missing text',
      view: { t: 'view', kind: 'cause', chain: [{ text: '原因' }, { text: '   ' }] },
      expect: /text/,
    },
    {
      name: 'layers item missing name',
      view: { t: 'view', kind: 'layers', layers: [{ name: '上层' }, { note: '缺名' }] },
      expect: /name/,
    },
  ];

  for (const c of cases) {
    const sr = validateStructuredView(c.view, { where: '图' });
    assert.equal(sr.ok, false, `Expected failure for: ${c.name}`);
    assert.ok(sr.errors.some((e) => c.expect.test(e)), `${c.name}: expected ${c.expect} in ${sr.errors.join('; ')}`);

    const vb = validateViewBlock(c.view, { where: '图' });
    assert.equal(vb.ok, false, `Expected validateViewBlock failure for: ${c.name}`);
    assert.equal(vb.gates.view_schema, false, `Expected view_schema=false for: ${c.name}`);

    const topicRes = runCheckTopicWithBlocks([{ t: 'text', md: '说明' }, c.view]);
    assert.ok(
      topicRes.warnings.some((w) => c.expect.test(w)),
      `checkTopic parity failed for ${c.name}: ${topicRes.warnings.join('; ')}`,
    );
  }
});

test('targeted repair fixes empty tree and svg-shielded compare, and drops unrenderable structured views on exhaustion', async () => {
  const text1 = { t: 'text', md: '先看概念结构。' };
  const emptyTree = { t: 'view', kind: 'tree', title: '概念树', nodes: [{ id: 'a' }] };
  const shieldedCompare = { t: 'view', kind: 'compare', title: '对比图', svg: VALID_SVG };

  // 1. Empty tree triggers targeted repair and succeeds
  const prompts1 = [];
  const r1 = await repairAnswer({
    text: [JSON.stringify(text1), JSON.stringify(emptyTree)].join('\n'),
    question: '梳理概念树',
    run: async (p) => {
      prompts1.push(p);
      return { text: JSON.stringify(VALID_VIEWS.tree) };
    },
  });
  assert.equal(r1.calls, 1);
  assert.equal(r1.repaired, 1);
  assert.equal(r1.dropped, 0);
  assert.equal(r1.validation.ok, true);
  assert.ok(prompts1[0].includes('root.name'));

  // 2. svg-shielded empty compare triggers targeted repair with non-SVG guidance
  const prompts2 = [];
  const r2 = await repairAnswer({
    text: [JSON.stringify(text1), JSON.stringify(shieldedCompare)].join('\n'),
    question: '对比 TCP 和 UDP',
    run: async (p) => {
      prompts2.push(p);
      return { text: JSON.stringify(VALID_VIEWS.compare) };
    },
  });
  assert.equal(r2.calls, 1);
  assert.equal(r2.repaired, 1);
  assert.equal(r2.validation.ok, true);
  assert.ok(prompts2[0].includes('draw') && prompts2[0].includes('结构化视图'));

  // 3. Exhausted repair on empty tree or svg-shielded compare drops the unrenderable block (not kept as best-effort)
  const r3 = await repairAnswer({
    text: [JSON.stringify(text1), JSON.stringify(emptyTree), JSON.stringify(shieldedCompare)].join('\n'),
    run: async () => ({ text: JSON.stringify(emptyTree) }),
  });
  assert.equal(r3.dropped, 2, 'both unrenderable structured views should be dropped');
  assert.equal(r3.bestEffort, 0, 'broken structured views must not be kept as best-effort');
  const remaining = scanAnswer(r3.text).slots.map((s) => s.obj);
  assert.deepEqual(remaining, [text1]);
});

test('buildRepairPrompt includes non-SVG structured view guidance and codeRev tracks view-schema.mjs', async () => {
  const v = validateViewBlock({ t: 'view', kind: 'tree', nodes: [] });
  const prompt = buildRepairPrompt('基础提示', '{}', v, 1);
  assert.ok(prompt.includes('view_schema'));
  assert.ok(prompt.includes('结构化视图'));

  const schemaMtime = fs.statSync(path.join(HERE, 'view-schema.mjs')).mtimeMs;
  assert.ok(codeRev() >= schemaMtime);
  assert.ok((await codeRevAsync()) >= schemaMtime);
});

test('summarizeTelemetry tracks view_schema and remains backward-compatible with legacy records', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-tel-schema-'));
  try {
    const file = telemetryFilePath(tmp);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // Legacy record without view_schema gate
    fs.writeFileSync(
      file,
      JSON.stringify({
        at: '2026-01-01T00:00:00Z',
        endpoint: 'ask',
        ok: true,
        initialOk: true,
        repairAttempts: 0,
        latencyMs: 100,
        gates: { json_format: true, view_required: true },
        errors: [],
      }) + '\n',
      'utf8',
    );
    // New record with view_schema: false
    appendTelemetry(tmp, {
      endpoint: 'ask',
      ok: false,
      initialOk: false,
      repairAttempts: 2,
      latencyMs: 200,
      gates: { json_format: true, view_required: true, view_schema: false },
      errors: ['第 1 张图(tree)：root.name 必须为非空字符串'],
    });
    const summary = summarizeTelemetry(tmp);
    assert.equal(summary.total, 2);
    assert.equal(summary.gates.view_schema.pass, 0);
    assert.equal(summary.gates.view_schema.fail, 1);
    assert.equal(summary.gates.view_schema.passRate, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
