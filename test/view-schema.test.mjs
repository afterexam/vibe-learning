import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

import {
  VIEW_KINDS,
  SVG_VIEW_KINDS,
  WEB_RELATIONS,
  validateStructuredView,
} from '../view-schema.mjs';
import {
  QUALITY_GATES,
  validateViewBlock,
  validateBlocks,
  validateAnswer,
  buildRepairPrompt,
  appendTelemetry,
  summarizeTelemetry,
  telemetryFilePath,
} from '../visual-validator.mjs';
import { checkTopic, codeRev, codeRevAsync, HERE } from '../render.mjs';
import { repairAnswer, scanAnswer } from '../answer-repair.mjs';
import { checkAnswer } from '../serve.mjs';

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
    { t: 'view', kind: 'analogy', title: '空类比', pairs: [] },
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

test('fatal structured view edge cases fail view_schema and checkTopic', () => {
  const cases = [
    {
      name: 'compare missing rows',
      view: { t: 'view', kind: 'compare', items: [{ name: 'A' }, { name: 'B' }], rows: [] },
      expect: /rows/,
    },
    {
      name: 'scale empty items',
      view: { t: 'view', kind: 'scale', items: [] },
      expect: /items/,
    },
    {
      name: 'web all links missing name',
      view: {
        t: 'view',
        kind: 'web',
        center: { name: '核心' },
        links: [{ rel: 'contains', name: '' }],
      },
      expect: /name/,
    },
    {
      name: 'cause all items missing text',
      view: { t: 'view', kind: 'cause', chain: [{ text: '' }, { text: '   ' }] },
      expect: /text/,
    },
    {
      name: 'layers all items missing name',
      view: { t: 'view', kind: 'layers', layers: [{ note: '缺名1' }, { note: '缺名2' }] },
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

test('renderable views with minor defects only emit warnings, never trigger repair, and are preserved even if repair fails', async () => {
  const minorDefectCases = [
    {
      name: 'compare missing one cell in values',
      view: {
        t: 'view',
        kind: 'compare',
        title: 'TCP vs UDP',
        items: [{ name: 'TCP' }, { name: 'UDP' }],
        rows: [{ aspect: '速度', values: ['较慢'] }],
      },
      expect: /values/,
    },
    {
      name: 'web unknown rel',
      view: {
        t: 'view',
        kind: 'web',
        title: '关系网',
        center: { name: '核心' },
        links: [{ rel: 'unknown_rel', name: '节点A' }],
      },
      expect: /rel/,
    },
    {
      name: 'web > 10 links',
      view: {
        t: 'view',
        kind: 'web',
        title: '大关系网',
        center: { name: '核心' },
        links: Array.from({ length: 11 }, (_, i) => ({ rel: 'contains', name: `节点${i}` })),
      },
      expect: /10/,
    },
    {
      name: 'flow unknown actor reference',
      view: {
        t: 'view',
        kind: 'flow',
        title: '流程',
        actors: [{ id: 'a', name: 'A' }],
        steps: [{ title: '发消息', from: 'a', to: 'ghost' }],
      },
      expect: /actors/,
    },
    {
      name: 'analogy missing breaks',
      view: {
        t: 'view',
        kind: 'analogy',
        title: '缺 breaks 类比',
        pairs: [{ real: 'A', like: 'B' }],
      },
      expect: /breaks/,
    },
    {
      name: 'formula with valid tex and redundant svg',
      view: {
        t: 'view',
        kind: 'formula',
        title: '欧拉公式',
        tex: 'e^{i\\pi} + 1 = 0',
        svg: VALID_SVG,
      },
      expect: /svg/,
    },
    {
      name: 'scale non-numeric value with non-empty items',
      view: {
        t: 'view',
        kind: 'scale',
        title: '量级',
        items: [{ name: 'A', value: '' }, { name: 'B', value: 10 }],
      },
      expect: /value/,
    },
    {
      name: 'cause partial empty text',
      view: {
        t: 'view',
        kind: 'cause',
        title: '因果链',
        chain: [{ text: '原因' }, { text: '   ' }],
      },
      expect: /text/,
    },
    {
      name: 'layers partial missing name',
      view: {
        t: 'view',
        kind: 'layers',
        title: '分层',
        layers: [{ name: '上层' }, { note: '缺名' }],
      },
      expect: /name/,
    },
  ];

  const text1 = { t: 'text', md: '先看图解。' };
  const unrenderableTree = { t: 'view', kind: 'tree', title: '空树', nodes: [{ id: 'x' }] };

  for (const c of minorDefectCases) {
    const sr = validateStructuredView(c.view, { where: '图' });
    assert.equal(sr.ok, true, `Expected warning-only ok=true for: ${c.name}, got errors: ${sr.errors.join('; ')}`);
    assert.deepEqual(sr.errors, [], `Expected no fatal errors for: ${c.name}`);
    assert.ok(sr.warnings.some((w) => c.expect.test(w)), `${c.name}: expected ${c.expect} in warnings: ${sr.warnings.join('; ')}`);

    const vb = validateViewBlock(c.view, { where: '图' });
    assert.equal(vb.ok, true, `Expected validateViewBlock ok=true for: ${c.name}`);
    assert.equal(vb.gates.view_schema, true, `Expected view_schema=true for: ${c.name}`);
    assert.ok(vb.warnings.some((w) => c.expect.test(w)), `${c.name}: expected warning propagated to validateViewBlock`);

    const ansText = [JSON.stringify(text1), JSON.stringify(c.view)].join('\n');
    const ans = validateAnswer(ansText);
    assert.equal(ans.ok, true, `Expected validateAnswer ok=true for: ${c.name}`);
    assert.equal(ans.gates.view_schema, true, `Expected answer view_schema=true for: ${c.name}`);
    assert.ok(ans.warnings.some((w) => c.expect.test(w)));

    // 1. Standalone minor-defect view: repairAnswer makes 0 model calls and keeps the view intact
    let calls = 0;
    const r = await repairAnswer({
      text: ansText,
      run: async () => {
        calls++;
        return { text: '修图一直失败' };
      },
    });
    assert.equal(calls, 0, `${c.name}: should not trigger model repair calls`);
    assert.equal(r.calls, 0);
    assert.equal(r.dropped, 0, `${c.name}: must not drop renderable view`);
    assert.deepEqual(scanAnswer(r.text).slots.map((s) => s.obj), [text1, c.view]);

    // 2. Alongside a genuinely unrenderable view whose repair fails twice: minor-defect view is still kept
    const mixedText = [JSON.stringify(text1), JSON.stringify(c.view), JSON.stringify(unrenderableTree)].join('\n');
    const rMixed = await repairAnswer({
      text: mixedText,
      run: async () => ({ text: '修图一直失败' }),
    });
    assert.equal(rMixed.dropped, 1, `${c.name}: only the unrenderable tree should be dropped`);
    assert.deepEqual(scanAnswer(rMixed.text).slots.map((s) => s.obj), [text1, c.view]);

    // 3. Offline checkTopic still surfaces the reminder in warnings
    const topicRes = runCheckTopicWithBlocks([text1, c.view]);
    assert.ok(
      topicRes.warnings.some((w) => c.expect.test(w)),
      `checkTopic should still warn for ${c.name}: ${topicRes.warnings.join('; ')}`,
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

test('malformed structured view sub-items (string shorthands, empty objects, null/non-object elements) are rejected with gates.view_schema === false', () => {
  const malformedCases = [
    {
      name: 'compare string shorthand items',
      view: {
        t: 'view',
        kind: 'compare',
        items: ['TCP', 'UDP'],
        rows: [{ aspect: '可靠性', values: ['高', '低'] }],
      },
      expect: /items\[0\]/,
    },
    {
      name: 'compare null item and missing row aspect',
      view: {
        t: 'view',
        kind: 'compare',
        items: [{ name: 'TCP' }, null],
        rows: [{ aspect: '', values: ['高', '低'] }],
      },
      expect: /items\[1\]/,
    },
    {
      name: 'compare null row',
      view: {
        t: 'view',
        kind: 'compare',
        items: [{ name: 'TCP' }, { name: 'UDP' }],
        rows: [null],
      },
      expect: /rows\[0\]/,
    },
    {
      name: 'flow string shorthand steps',
      view: {
        t: 'view',
        kind: 'flow',
        steps: ['第一步', '第二步'],
      },
      expect: /steps\[0\]/,
    },
    {
      name: 'flow empty object and null step',
      view: {
        t: 'view',
        kind: 'flow',
        steps: [{}, null],
      },
      expect: /steps\[0\]/,
    },
    {
      name: 'web all null links',
      view: {
        t: 'view',
        kind: 'web',
        center: { name: 'DNS' },
        links: [null],
      },
      expect: /links\[0\]/,
    },
    {
      name: 'cause null element leaves fewer than 2 objects in chain',
      view: {
        t: 'view',
        kind: 'cause',
        chain: [{ text: '缓存过期' }, null],
      },
      expect: /chain\[1\]/,
    },
    {
      name: 'analogy empty object pair',
      view: {
        t: 'view',
        kind: 'analogy',
        pairs: [{}],
      },
      expect: /pairs\[0\]\.real/,
    },
    {
      name: 'layers null element leaves fewer than 2 objects in layers',
      view: {
        t: 'view',
        kind: 'layers',
        layers: [{ name: '应用层' }, null],
      },
      expect: /layers\[1\]/,
    },
    {
      name: 'instance rows empty object without code',
      view: {
        t: 'view',
        kind: 'instance',
        rows: [{}],
      },
      expect: /rows\[0\]\.label/,
    },
    {
      name: 'timeline string shorthand events',
      view: {
        t: 'view',
        kind: 'timeline',
        events: ['1997 HTTP/1.1'],
      },
      expect: /events\[0\]/,
    },
    {
      name: 'scale null item and non-numeric items',
      view: {
        t: 'view',
        kind: 'scale',
        items: [null, { name: 'L1', value: 'bad' }],
      },
      expect: /items\[0\]/,
    },
    {
      name: 'formula null part',
      view: {
        t: 'view',
        kind: 'formula',
        tex: 'E = mc^2',
        parts: [null],
      },
      expect: /parts\[0\]/,
    },
    {
      name: 'formula empty object part',
      view: {
        t: 'view',
        kind: 'formula',
        tex: 'E = mc^2',
        parts: [{}],
      },
      expect: /parts\[0\]\.sym/,
    },
    {
      name: 'tree all null children in root.children',
      view: {
        t: 'view',
        kind: 'tree',
        root: { name: 'HTTP', children: [null] },
      },
      expect: /root\.children\[0\]/,
    },
  ];

  for (const c of malformedCases) {
    const sr = validateStructuredView(c.view, { where: '第 1 张图' });
    assert.equal(sr.ok, false, `Expected validateStructuredView to fail for: ${c.name}`);
    assert.ok(sr.errors.some((e) => c.expect.test(e)), `${c.name}: expected ${c.expect} in ${sr.errors.join('; ')}`);

    const ans = validateAnswer([JSON.stringify({ t: 'text', md: '说明' }), JSON.stringify(c.view)].join('\n'));
    assert.equal(ans.ok, false, `Expected validateAnswer to fail for: ${c.name}`);
    assert.equal(ans.gates.view_schema, false, `Expected view_schema=false for: ${c.name}`);

    const topicRes = runCheckTopicWithBlocks([{ t: 'text', md: '说明' }, c.view]);
    assert.ok(
      topicRes.warnings.some((w) => c.expect.test(w)),
      `checkTopic parity failed for ${c.name}: ${topicRes.warnings.join('; ')}`,
    );
  }
});

test('renderable numeric names, partial missing fields, boolean/empty values, and mixed null items pass with ok: true and 0 repair calls', async () => {
  const passCases = [
    {
      name: 'tree numeric node names (BST)',
      view: {
        t: 'view',
        kind: 'tree',
        title: '二叉搜索树',
        root: { name: 5, children: [{ name: 3 }, { name: 7 }] },
      },
      expectWarn: null,
    },
    {
      name: 'compare numeric items[].name',
      view: {
        t: 'view',
        kind: 'compare',
        title: '版本对比',
        items: [{ name: 2024 }, { name: 2025 }],
        rows: [{ aspect: '性能', values: ['1x', '2x'] }],
      },
      expectWarn: null,
    },
    {
      name: 'timeline one event missing when',
      view: {
        t: 'view',
        kind: 'timeline',
        title: 'HTTP 演进',
        events: [{ when: '1997', what: 'HTTP/1.1' }, { what: 'HTTP/2' }],
      },
      expectWarn: /when/,
    },
    {
      name: 'scale one item missing name but has label',
      view: {
        t: 'view',
        kind: 'scale',
        title: '延迟量级',
        items: [{ label: '1 ns', value: 1 }, { name: 'RAM', value: 100 }],
      },
      expectWarn: /name/,
    },
    {
      name: 'compare one row has empty aspect',
      view: {
        t: 'view',
        kind: 'compare',
        title: 'TCP vs UDP',
        items: [{ name: 'TCP' }, { name: 'UDP' }],
        rows: [
          { aspect: '', values: ['面向连接', '无连接'] },
          { aspect: '延迟', values: ['较高', '较低'] },
        ],
      },
      expectWarn: /aspect/,
    },
    {
      name: 'instance rows[].value is boolean true',
      view: {
        t: 'view',
        kind: 'instance',
        title: '配置项',
        rows: [{ label: 'keepAlive', value: true }],
      },
      expectWarn: null,
    },
    {
      name: 'instance rows[].value is empty string',
      view: {
        t: 'view',
        kind: 'instance',
        title: '请求头',
        rows: [{ label: 'X-Custom', value: '' }],
      },
      expectWarn: /value/,
    },
    {
      name: 'formula one part missing means',
      view: {
        t: 'view',
        kind: 'formula',
        title: '质能方程',
        tex: 'E = mc^2',
        parts: [{ sym: 'E', means: '能量' }, { sym: 'c' }],
      },
      expectWarn: /means/,
    },
    {
      name: 'tree mixed null child alongside valid child',
      view: {
        t: 'view',
        kind: 'tree',
        root: { name: 'HTTP', children: [null, { name: 'GET' }] },
      },
      expectWarn: /root\.children\[0\]/,
    },
    {
      name: 'web mixed null link alongside valid link',
      view: {
        t: 'view',
        kind: 'web',
        center: { name: 'DNS' },
        links: [{ rel: 'needs', name: 'UDP 53' }, null],
      },
      expectWarn: /links\[1\]/,
    },
    {
      name: 'compare mixed null item alongside 2 valid items',
      view: {
        t: 'view',
        kind: 'compare',
        items: [{ name: 'TCP' }, { name: 'UDP' }, null],
        rows: [{ aspect: '延迟', values: ['高', '低'] }],
      },
      expectWarn: /items\[2\]/,
    },
    {
      name: 'cause mixed null item alongside 2 valid items',
      view: {
        t: 'view',
        kind: 'cause',
        chain: [{ text: '缓存过期' }, { text: '回源穿透' }, null],
      },
      expectWarn: /chain\[2\]/,
    },
    {
      name: 'layers mixed null item alongside 2 valid layers',
      view: {
        t: 'view',
        kind: 'layers',
        layers: [{ name: '应用层' }, { name: '传输层' }, null],
      },
      expectWarn: /layers\[2\]/,
    },
  ];

  const text1 = { t: 'text', md: '先看图。' };
  for (const c of passCases) {
    const sr = validateStructuredView(c.view, { where: '第 1 张图' });
    assert.equal(sr.ok, true, `Expected ok=true for ${c.name}, got errors: ${sr.errors.join('; ')}`);
    assert.deepEqual(sr.errors, [], `Expected no errors for ${c.name}`);
    if (c.expectWarn) {
      assert.ok(
        sr.warnings.some((w) => c.expectWarn.test(w)),
        `${c.name}: expected ${c.expectWarn} in warnings: ${sr.warnings.join('; ')}`,
      );
    } else {
      assert.deepEqual(sr.warnings, [], `Expected no warnings for ${c.name}: ${sr.warnings.join('; ')}`);
    }

    const ansText = [JSON.stringify(text1), JSON.stringify(c.view)].join('\n');
    const ans = validateAnswer(ansText);
    assert.equal(ans.ok, true, `Expected validateAnswer ok=true for ${c.name}`);
    assert.equal(ans.gates.view_schema, true, `Expected view_schema=true for ${c.name}`);

    let calls = 0;
    const r = await repairAnswer({
      text: ansText,
      run: async () => {
        calls++;
        return { text: '修图失败' };
      },
    });
    assert.equal(calls, 0, `${c.name}: must not call model for repair`);
    assert.equal(r.dropped, 0, `${c.name}: must not drop renderable view`);
    assert.deepEqual(scanAnswer(r.text).slots.map((s) => s.obj), [text1, c.view]);
  }
});

test('template.html RENDER and viewHTML handle null and primitive array elements without TypeError or .view-fallback', () => {
  const html = fs.readFileSync(path.join(HERE, 'template.html'), 'utf8');
  const startMarker = '  // ---------- 图：每种一个画法 ----------';
  const endMarker = '  // 画进页面以后：';
  const startIdx = html.indexOf(startMarker);
  const endIdx = html.indexOf(endMarker);
  assert.ok(startIdx >= 0 && endIdx > startIdx, 'Could not locate RENDER/viewHTML block in template.html');

  const snippet = html.slice(startIdx, endIdx) + '\n;({ RENDER, viewHTML });';
  const warns = [];
  const escFn = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
  const ctx = vm.createContext({
    window: {},
    console: { warn: (...args) => warns.push(args.join(' ')) },
    esc: escFn,
    mathText: escFn,
    renderKatex: () => null,
    arr: (v) => (Array.isArray(v) ? v : []),
    str: (v) => typeof v === 'string' && v.trim().length > 0,
    md: (s) => String(s == null ? '' : s),
    REL: { needs: '需要', usedBy: '被用于' },
    KINDS: Object.fromEntries(VIEW_KINDS.map((k) => [k, k])),
    VLS: null,
    reportSvgStrip: () => {},
  });
  const { viewHTML } = vm.runInContext(snippet, ctx);

  const dirtyViews = [
    { t: 'view', kind: 'compare', items: [null, 'bad', { name: 'TCP' }, { name: 'UDP' }], rows: [null, 42, { aspect: '延迟', values: ['高', '低'] }] },
    { t: 'view', kind: 'flow', steps: [null, 'bad', { title: '发起', body: 'SYN' }] },
    { t: 'view', kind: 'flow', actors: [null, { id: 'c', name: '客户端' }, { id: 's', name: '服务端' }], steps: [null, { title: 'SYN', from: 'c', to: 's' }] },
    { t: 'view', kind: 'web', center: null, links: [null, 'bad', { rel: 'needs', name: 'UDP 53' }] },
    { t: 'view', kind: 'scale', log: true, items: [null, 'bad', { name: 'L1', value: 1 }, { name: 'RAM', value: 100 }] },
    { t: 'view', kind: 'scale', log: true, items: [null, 'bad'] },
    { t: 'view', kind: 'formula', tex: 'E = mc^2', parts: [null, 'bad', { sym: 'E', means: '能量' }] },
    { t: 'view', kind: 'cause', chain: [null, 'bad', { text: '原因' }, { text: '结果' }] },
    { t: 'view', kind: 'analogy', pairs: [null, 'bad', { real: '索引', like: '目录' }] },
    { t: 'view', kind: 'layers', layers: [null, 'bad', { name: '应用层' }, { name: '网络层' }] },
    { t: 'view', kind: 'instance', code: 'line1\nline2', marks: [null, 'bad', { line: 1, note: '首行' }] },
    { t: 'view', kind: 'instance', rows: [null, 'bad', { label: 'Status', value: '200' }] },
    { t: 'view', kind: 'timeline', events: [null, 'bad', { when: '2015', what: 'HTTP/2' }] },
    { t: 'view', kind: 'tree', root: { name: 'HTTP', children: [null, 'bad', [], { name: 'GET' }] } },
  ];

  assert.equal(viewHTML(null, false), '');
  for (const v of dirtyViews) {
    const out = viewHTML(v, false);
    assert.equal(typeof out, 'string');
    assert.ok(!out.includes('view-fallback'), `viewHTML fell back to .view-fallback for ${v.kind}: ${out}`);
  }
  assert.deepEqual(warns, [], `Expected zero render warnings/TypeErrors, got: ${warns.join('; ')}`);
});

test('serve.mjs checkAnswer and validateBlocks agree on valid structured views with empty svg: ""', () => {
  const kindsToCheck = ['compare', 'flow', 'formula', 'tree', 'scale'];
  for (const kind of kindsToCheck) {
    const blocks = [
      { t: 'text', md: `讲解 ${kind}` },
      { ...VALID_VIEWS[kind], svg: '' },
    ];
    const text = blocks.map((b) => JSON.stringify(b)).join('\n');
    const vb = validateBlocks(blocks, { requireView: true });
    const ca = checkAnswer(text);

    assert.equal(vb.ok, true, `validateBlocks failed for ${kind} with svg:""`);
    assert.equal(ca.ok, true, `checkAnswer failed for ${kind} with svg:"": ${ca.errors.join('; ')}`);
    assert.deepEqual(ca.errors, []);
    assert.deepEqual(ca.gates, vb.gates, `checkAnswer gates diverged from validateBlocks for ${kind}`);
    for (const g of QUALITY_GATES) {
      assert.equal(ca.gates[g], true, `gate ${g} should be true for ${kind} with svg:""`);
    }
  }

  // Invalid draw SVG is still rejected with consistent gate breakdown (not all-false)
  const badDrawBlocks = [
    { t: 'text', md: '说明' },
    { t: 'view', kind: 'draw', svg: '' },
  ];
  const badVb = validateBlocks(badDrawBlocks, { requireView: true });
  const badCa = checkAnswer(badDrawBlocks.map((b) => JSON.stringify(b)).join('\n'));
  assert.equal(badCa.ok, false);
  assert.equal(badCa.gates.json_format, true);
  assert.equal(badCa.gates.svg_root_and_viewbox, false);
  assert.deepEqual(badCa.gates, badVb.gates);
});

test('template.html settle() persists card: true for card QAs and omits card for regular QAs', async () => {
  const html = fs.readFileSync(path.join(HERE, 'template.html'), 'utf8');
  const startMarker = '  async function settle(p, blocks, interrupted, dropped) {';
  const endMarker = '\n  // ---------- 邀请他讲一讲 ----------';
  const startIdx = html.indexOf(startMarker);
  const endIdx = html.indexOf(endMarker, startIdx);
  assert.ok(startIdx >= 0 && endIdx > startIdx, 'Could not locate settle() in template.html');

  const saved = [];
  const clean = (o) => JSON.parse(JSON.stringify(o));
  const snippet = html.slice(startIdx, endIdx) + '\n;({ settle });';
  const ctx = vm.createContext({
    window: {},
    S: { pends: new Map(), stepAt: {}, qas: [], draft: null },
    clearPendingPreview: () => {},
    cancelAnimationFrame: () => {},
    newId: () => 'qa-fallback',
    now: () => '2026-01-01T00:00:00Z',
    pickInvite: () => null,
    invalidateQAIndex: () => {},
    settlePendingInPlace: () => false,
    renderStream: () => {},
    saveQA: async (qa) => { saved.push(clean(qa)); return false; },
    autoTitle: () => {},
  });
  const { settle } = vm.runInContext(snippet, ctx);

  await settle(
    { qid: 'qa-card-1', at: '2026-01-01T00:00:00Z', q: '卡片追问', t: 'th-1', card: true },
    [{ t: 'text', md: '简短回答' }],
    false,
    0,
  );
  await settle(
    { qid: 'qa-main-1', at: '2026-01-01T00:00:01Z', q: '主页面提问', t: '', card: false },
    [{ t: 'text', md: '正常回答' }],
    false,
    0,
  );

  assert.equal(saved.length, 2);
  assert.equal(saved[0].id, 'qa-card-1');
  assert.equal(saved[0].card, true, 'card QA must persist card: true');
  assert.equal(saved[1].id, 'qa-main-1');
  assert.equal('card' in saved[1], false, 'regular QA must omit card field after clean()');
});

test('checkTopic() enforces card narrow-SVG warnings when qa.card === true', () => {
  const wideSvg =
    '<svg viewBox="0 0 720 200">' +
    '<rect x="20" y="40" width="240" height="100" rx="10" style="fill:var(--accent-soft);stroke:var(--accent)"/>' +
    '<text x="140" y="96" text-anchor="middle" font-size="16">左框</text>' +
    '<rect x="440" y="40" width="240" height="100" rx="10" style="fill:var(--sheet);stroke:var(--ink-3)"/>' +
    '<text x="560" y="96" text-anchor="middle" font-size="16">右框</text>' +
    '</svg>';
  const blocks = [
    { t: 'text', md: '窄卡示意图。' },
    { t: 'view', kind: 'draw', title: '宽图', alt: '720x200', svg: wideSvg },
  ];

  const runWithQa = (qaObj) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-card-check-'));
    try {
      const dir = path.join(tmp, 'demo');
      fs.mkdirSync(path.join(dir, 'data', 'qa'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'topic.json'),
        JSON.stringify({ slug: 'demo', title: '测试', learner: '初学者', scope: '测试', brief: '底稿', starters: ['问'] }),
      );
      fs.writeFileSync(path.join(dir, 'data', 'qa', `${qaObj.id}.json`), JSON.stringify(qaObj));
      return checkTopic(dir);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  };

  const normalRes = runWithQa({ id: 'q1', q: '主页面图', at: '2026-01-01T00:00:00Z', blocks });
  assert.deepEqual(normalRes.errors, []);
  assert.deepEqual(normalRes.warnings, []);

  const cardRes = runWithQa({ id: 'q2', q: '侧栏卡片图', at: '2026-01-01T00:00:00Z', card: true, blocks });
  assert.deepEqual(cardRes.errors, []);
  assert.ok(
    cardRes.warnings.some((w) => /窄卡|300px|viewBox/.test(w)),
    `Expected narrow-card SVG warning when card: true, got: ${JSON.stringify(cardRes.warnings)}`,
  );
});

test('checkTopic() validates KaTeX syntax across text, fold, structured views, and SVG views without duplicates', () => {
  // 1. Broken LaTeX in text, fold (title & md), formula, compare, and other structured views
  const brokenCases = [
    { label: 'text', block: { t: 'text', md: '推导：$\\frac{1}{2$' } },
    { label: 'fold.title', block: { t: 'fold', kind: 'quiz', title: '求 $\\frac{a}{b$', md: '答案：$x = 1$' } },
    { label: 'fold.md', block: { t: 'fold', kind: 'quiz', title: '自测题', md: '推导：$\\sqrt{x + 1$' } },
    { label: 'formula', block: { t: 'view', kind: 'formula', title: '坏公式', tex: '\\frac{1}{2' } },
    {
      label: 'compare',
      block: {
        t: 'view',
        kind: 'compare',
        title: '对比',
        items: [{ name: 'A' }, { name: 'B' }],
        rows: [{ aspect: '复杂度', values: ['$O(\\log n)$', '$O(\\frac{1}{n$'] }],
      },
    },
    {
      label: 'tree',
      block: {
        t: 'view',
        kind: 'tree',
        title: '分类',
        root: { name: '根', children: [{ name: '子项 $\\frac{1}{2$' }] },
      },
    },
  ];

  for (const { label, block } of brokenCases) {
    const blocks = block.t === 'view' ? [{ t: 'text', md: '说明' }, block] : [block, VALID_VIEWS.formula];
    const res = runCheckTopicWithBlocks(blocks);
    assert.deepEqual(res.errors, [], `Unexpected errors for ${label}: ${res.errors.join('; ')}`);
    const mathWarns = res.warnings.filter((w) => w.includes('LaTeX 公式语法错误'));
    assert.equal(
      mathWarns.length,
      1,
      `Expected exactly 1 LaTeX warning for ${label}, got ${mathWarns.length}: ${JSON.stringify(res.warnings)}`,
    );
  }

  // 2. Broken LaTeX in SVG draw & steps views must be reported once (no double validateBlockMath call)
  const brokenDrawSvg =
    '<svg viewBox="0 0 720 220">' +
    '<rect x="30" y="60" width="220" height="80" rx="10" style="fill:var(--accent-soft);stroke:var(--accent)"/>' +
    '<text x="140" y="106" text-anchor="middle" font-size="16">$\\frac{1}{2$</text>' +
    '</svg>';
  const brokenDrawRes = runCheckTopicWithBlocks([
    { t: 'text', md: '说明' },
    { t: 'view', kind: 'draw', title: '坏公式图', alt: '坏公式', svg: brokenDrawSvg },
  ]);
  const drawMathWarns = brokenDrawRes.warnings.filter((w) => w.includes('LaTeX 公式语法错误'));
  assert.equal(drawMathWarns.length, 1, `SVG draw math error must not be duplicated: ${JSON.stringify(brokenDrawRes.warnings)}`);

  const brokenStepsRes = runCheckTopicWithBlocks([
    { t: 'text', md: '说明' },
    {
      t: 'view',
      kind: 'steps',
      title: '分步坏公式',
      alt: '两步',
      steps: [{ md: '第一步 $\\frac{1}{2$' }, { md: '第二步 $x = 1$' }],
      svg: VALID_STEPS_SVG,
    },
  ]);
  const stepsMathWarns = brokenStepsRes.warnings.filter((w) => w.includes('LaTeX 公式语法错误'));
  assert.equal(stepsMathWarns.length, 1, `SVG steps math error must not be duplicated: ${JSON.stringify(brokenStepsRes.warnings)}`);

  // 3. Valid LaTeX across text, fold, structured views, and SVG produces 0 warnings
  const validMathRes = runCheckTopicWithBlocks([
    { t: 'text', md: '质能方程 $E = mc^2$ 与积分 $$\\int_0^1 x^2 \\, dx = \\frac{1}{3}$$。' },
    { t: 'fold', kind: 'quiz', title: '求 $\\frac{d}{dx} x^2$', md: '答案：$2x$。' },
    { t: 'view', kind: 'formula', title: '欧拉公式', tex: 'e^{i\\pi} + 1 = 0', read: '当 $\\theta = \\pi$ 时成立。' },
    {
      t: 'view',
      kind: 'compare',
      title: '复杂度对比',
      items: [{ name: '二分' }, { name: '遍历' }],
      rows: [{ aspect: '时间', values: ['$O(\\log n)$', '$O(n)$'] }],
    },
    VALID_VIEWS.draw,
  ]);
  assert.deepEqual(validMathRes.errors, []);
  assert.deepEqual(validMathRes.warnings, []);

  // 4. Missing-field text and fold blocks safely keep missing-field warnings without crashing
  const missingRes = runCheckTopicWithBlocks([
    { t: 'text' },
    { t: 'fold', title: '只有标题' },
    { t: 'fold', md: '只有正文' },
    VALID_VIEWS.formula,
  ]);
  assert.deepEqual(missingRes.errors, []);
  assert.ok(missingRes.warnings.some((w) => w.includes('text 缺 md')));
  assert.equal(missingRes.warnings.filter((w) => w.includes('fold 要有 title 和 md')).length, 2);
  assert.equal(missingRes.warnings.filter((w) => w.includes('LaTeX 公式语法错误')).length, 0);
});

