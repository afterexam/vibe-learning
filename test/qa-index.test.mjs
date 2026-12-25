import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const TEMPLATE_PATH = path.join(ROOT, 'template.html');

function extractSlice(html, startMarker, endMarker) {
  const s = html.indexOf(startMarker);
  const e = html.indexOf(endMarker, s);
  assert(s >= 0, `Start marker not found: ${startMarker}`);
  assert(e > s, `End marker not found: ${endMarker}`);
  return html.slice(s, e);
}

const PREAMBLE = `
  const TOPIC = {
    title: '性能优化基准项目',
    titles: {},
    leaves: [],
    course: null,
    tidy: null,
  };
  const S = {
    qas: [],
    page: '',
    draft: null,
    pends: new Map(),
    tocRaw: false,
    tocTime: false,
    chapShut: new Set(),
    tidying: false,
    tidySec: 0,
    archOpen: false,
    fb: {},
    fbOpen: null,
    fbDraft: '',
  };
  const askMode = 'deep';
  const MODE_LABEL = { deep: '深度思考', fast: '快速', balanced: '均衡', custom: '自定义' };
  const UP_RE = /^[\\w.-]+$/;
  const IMG_RE = /\\.(png|jpe?g|gif|webp)$/i;
  const window = {};
  const arr = (x) => (Array.isArray(x) ? x : []);
  const str = (x) => typeof x === 'string' && x.trim().length > 0;
  const esc = (s) => String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
  const blockHTML = (b) => (b && b.t === 'text' ? '<div class="md">' + String(b.md || '') + '</div>' : '');
  const inlineMathHTML = (s) => String(s);
`;

function loadTemplateHarness() {
  const html = fs.readFileSync(TEMPLATE_PATH, 'utf8');
  const querySlice = extractSlice(
    html,
    'const plain = (t) =>',
    '// ---------- 给 Claude 的材料 ----------'
  );
  const qaHtmlSlice = extractSlice(
    html,
    'const ICON_RETELL =',
    '// 一页的问答。课程的开头那一页'
  );
  const tocSlice = extractSlice(
    html,
    'const TITLES = () =>',
    '// 只重画目录（整理中、整理完、切换）'
  );

  const fn = new Function(
    PREAMBLE + '\n' + querySlice + '\n' + qaHtmlSlice + '\n' + tocSlice + '\n' +
    'return { S, TOPIC, invalidateQAIndex, getQAIndex, pageOf, pageQAs, qaById, anchorOf, notesOn, RT, retellOf, retellPages, retellsOf, headOf, colorOf, tagAttr, pageLabel, parentOf, pathTo, qaHTML, tocKids, tocOrder, tidyTree, tocHTML };'
  );
  return fn();
}

// Unindexed reference harness matching template.html prior to the single-pass index optimization
function loadUnindexedReferenceHarness() {
  const html = fs.readFileSync(TEMPLATE_PATH, 'utf8');
  const qaHtmlSlice = extractSlice(
    html,
    'const ICON_RETELL =',
    '// 一页的问答。课程的开头那一页'
  );
  const tocSlice = extractSlice(
    html,
    'const TITLES = () =>',
    '// 只重画目录（整理中、整理完、切换）'
  ).replace(
    'const last = getQAIndex().lastTimeByThread;',
    'const last = new Map(); for (const q of S.qas) { const t = pageOf(q); if (q.at && (!last.has(t) || String(q.at) > last.get(t))) last.set(t, String(q.at)); }'
  );

  const unindexedQuery = `
    const plain = (t) => String(t).replace(/\\s+/g, ' ').trim();
    const short = (s, n) => { const t = plain(s); return t.length > n ? t.slice(0, n) + '…' : t; };
    const pageOf = (qa) => qa.thread || '';
    const COURSE = () => (TOPIC.course && typeof TOPIC.course === 'object' ? TOPIC.course : null);
    const isLesson = (qa) => !!(qa && qa.lesson && typeof qa.lesson === 'object');
    const pageQAs = (t) => S.qas.filter((q) => pageOf(q) === t);
    const qaById = (id) => S.qas.find((q) => q.id === id) || null;
    function anchorOf(t) {
      if (!t) return null;
      if (S.draft && S.draft.t === t && S.draft.anchor) return S.draft.anchor;
      const pp = S.pends.get(t);
      if (pp && pp.anchor) return pp.anchor;
      const q = S.qas.find((x) => x.thread === t && x.anchor);
      return q ? q.anchor : null;
    }
    function notesOn(qaId) {
      const seen = new Set();
      const out = [];
      for (const q of S.qas) if (q.anchor && q.anchor.qa === qaId && !seen.has(q.thread)) { seen.add(q.thread); out.push({ t: q.thread, anchor: q.anchor }); }
      if (S.draft && S.draft.anchor && S.draft.anchor.qa === qaId && !seen.has(S.draft.t)) { seen.add(S.draft.t); out.push({ t: S.draft.t, anchor: S.draft.anchor }); }
      for (const p of S.pends.values()) if (p.anchor && p.anchor.qa === qaId && !seen.has(p.t)) { seen.add(p.t); out.push({ t: p.t, anchor: p.anchor }); }
      return out.sort((a, b) => a.anchor.start - b.anchor.start);
    }
    const RT = '~r';
    function retellOf(t) {
      if (!t || t === RT) return null;
      const q = S.qas.find((x) => x.thread === t && x.retell);
      if (q) return q.retell;
      if (S.draft && S.draft.t === t && S.draft.retell) return S.draft.retell;
      const pp = S.pends.get(t);
      return pp && pp.retell ? pp.retell : null;
    }
    function retellPages() {
      const last = {};
      for (const q of S.qas) if (q.thread && (last[q.thread] == null || String(q.at) > last[q.thread])) last[q.thread] = String(q.at);
      const ts = [...new Set(S.qas.filter((q) => q.retell && q.thread).map((q) => q.thread))].sort((a, b) => last[b].localeCompare(last[a]));
      if (S.draft && S.draft.retell && S.draft.t === S.page && !ts.includes(S.draft.t)) ts.unshift(S.draft.t);
      return ts;
    }
    const retellsOf = (qaId) => retellPages().filter((t) => { const r = retellOf(t); return r && r.qa === qaId && pageQAs(t).length; });
    function pageLabel(t) {
      if (!t) return TOPIC.title;
      if (t === RT) return '复述';
      const lf = leafOf(t);
      if (lf) return plain(lf.q);
      const r = retellOf(t);
      if (r) { const src = qaById(r.qa); return src ? plain(src.q) : '原回答找不到了'; }
      const an = anchorOf(t);
      return plain(an ? an.text : '');
    }
    const LEAVES = () => arr(TOPIC.leaves).filter((x) => x && typeof x.t === 'string' && str(x.q));
    const leafOf = (t) => (t ? LEAVES().find((x) => x.t === t) || null : null);
    const isSplit = () => LEAVES().length > 0 && !COURSE();
    function parentOf(t) {
      if (t === RT) return '';
      if (leafOf(t)) return '';
      if (retellOf(t)) return RT;
      const an = anchorOf(t);
      const src = an && qaById(an.qa);
      return src ? pageOf(src) : '';
    }
    function pathTo(t) {
      const out = [];
      for (let x = t, n = 0; x && n < 50; n++) { out.unshift(x); x = parentOf(x); }
      return out;
    }
    const TAGS = [['red', '红'], ['pink', '粉'], ['coral', '珊瑚'], ['orange', '橙'], ['brown', '棕'], ['sand', '沙'], ['lime', '青柠'], ['green', '绿'], ['mint', '薄荷'], ['teal', '青'], ['cyan', '湖蓝'], ['sky', '天蓝'], ['indigo', '靛蓝'], ['violet', '紫罗兰'], ['purple', '紫'], ['magenta', '品红'], ['gray', '灰'], ['slate', '石板']];
    const headOf = (t) => (t ? S.qas.find((x) => x.thread === t && (x.anchor || x.retell)) || null : null);
    const colorOf = (t) => { const h = headOf(t); return h && TAGS.some(([k]) => k === h.color) ? h.color : ''; };
    const tagAttr = (t) => (colorOf(t) ? ' data-tag="' + colorOf(t) + '"' : '');
  `;

  const fn = new Function(
    PREAMBLE + '\n' + unindexedQuery + '\n' + qaHtmlSlice + '\n' + tocSlice + '\n' +
    'return { S, TOPIC, pageOf, pageQAs, qaById, anchorOf, notesOn, RT, retellOf, retellPages, retellsOf, headOf, colorOf, tagAttr, pageLabel, parentOf, pathTo, qaHTML, tocKids, tocOrder, tidyTree, tocHTML };'
  );
  return fn();
}

function buildDataset(n = 500) {
  const qas = [];
  const tags = ['red', 'teal', 'indigo', 'green', 'orange', 'invalid-tag', ''];
  const baseTs = Date.UTC(2026, 5, 1, 8, 0, 0);
  const iso = (i) => new Date(baseTs + i * 60000).toISOString();

  const rootCount = Math.max(5, Math.floor(n * 0.1));
  for (let i = 0; i < rootCount; i++) {
    qas.push({
      id: `q-root-${i}`,
      at: iso(i),
      q: `根问题 ${i}`,
      blocks: [{ t: 'text', md: `根回答正文 ${i}，包含概念 A、概念 B、概念 C 与更多说明文字。` }],
    });
  }

  const noteThreads = [];
  const retellThreads = [];
  let seq = rootCount;

  while (qas.length < n) {
    const mode = seq % 5;
    if (mode === 0 && noteThreads.length > 0) {
      const t = noteThreads[seq % noteThreads.length];
      qas.push({
        id: `q-fu-${seq}`,
        at: iso(seq),
        q: `追问 ${seq}`,
        thread: t,
        blocks: [{ t: 'text', md: `追问回答 ${seq}` }],
      });
    } else if (mode === 1) {
      if (retellThreads.length > 0 && seq % 10 === 1) {
        const rt = retellThreads[seq % retellThreads.length];
        qas.push({
          id: `q-rt-fu-${seq}`,
          at: iso(seq),
          q: `复述追问 ${seq}`,
          thread: rt,
          blocks: [{ t: 'text', md: `复述追问回答 ${seq}` }],
        });
      } else {
        const target = qas[seq % Math.min(qas.length, rootCount + 20)];
        const rt = `rt-${seq}`;
        retellThreads.push(rt);
        const color = tags[seq % tags.length];
        qas.push({
          id: `q-rt-${seq}`,
          at: iso(seq),
          q: `我来复述 ${target.id}`,
          thread: rt,
          retell: { qa: target.id },
          ...(color ? { color } : {}),
          blocks: [{ t: 'text', md: `复述点评 ${seq}` }],
        });
      }
    } else {
      const parentIdx = seq % 3 === 0 ? (seq % rootCount) : (seq % qas.length);
      const target = qas[parentIdx];
      const t = `t-${seq}`;
      noteThreads.push(t);
      const start = ((seq * 17) % 30);
      const color = tags[seq % tags.length];
      qas.push({
        id: `q-note-${seq}`,
        at: iso(seq),
        q: `备注问题 ${seq}`,
        thread: t,
        anchor: { qa: target.id, start, end: start + 4, text: `片段${seq}` },
        ...(color ? { color } : {}),
        blocks: [{ t: 'text', md: `备注回答 ${seq}，进一步展开细节说明。` }],
      });
    }
    seq++;
  }

  return { qas, noteThreads, retellThreads };
}

function wrapCountingProxy(arr) {
  let accesses = 0;
  const proxy = new Proxy(arr, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && /^\d+$/.test(prop)) accesses++;
      return Reflect.get(target, prop, receiver);
    },
  });
  return {
    proxy,
    getAccesses: () => accesses,
    resetAccesses: () => { accesses = 0; },
  };
}

test('exact behavioral and HTML equivalence with unindexed reference across 500-QA dataset, drafts, pends, and all TOC modes', () => {
  const api = loadTemplateHarness();
  const ref = loadUnindexedReferenceHarness();
  const { qas, noteThreads, retellThreads } = buildDataset(500);

  api.S.qas = qas;
  ref.S.qas = qas;
  api.invalidateQAIndex();

  // 1. Query helpers equivalence across root, note threads, retell threads, and missing IDs
  const sampleThreads = ['', '~r', 'missing-t', ...noteThreads.slice(0, 30), ...retellThreads.slice(0, 20)];
  for (const t of sampleThreads) {
    assert.deepEqual(api.pageQAs(t), ref.pageQAs(t), `pageQAs mismatch for ${t}`);
    assert.deepEqual(api.anchorOf(t), ref.anchorOf(t), `anchorOf mismatch for ${t}`);
    assert.deepEqual(api.retellOf(t), ref.retellOf(t), `retellOf mismatch for ${t}`);
    assert.deepEqual(api.headOf(t), ref.headOf(t), `headOf mismatch for ${t}`);
    assert.equal(api.colorOf(t), ref.colorOf(t), `colorOf mismatch for ${t}`);
    assert.equal(api.tagAttr(t), ref.tagAttr(t), `tagAttr mismatch for ${t}`);
  }

  for (const q of qas.slice(0, 80)) {
    assert.deepEqual(api.qaById(q.id), ref.qaById(q.id), `qaById mismatch for ${q.id}`);
    assert.deepEqual(api.notesOn(q.id), ref.notesOn(q.id), `notesOn mismatch for ${q.id}`);
    assert.deepEqual(api.retellsOf(q.id), ref.retellsOf(q.id), `retellsOf mismatch for ${q.id}`);
  }
  assert.equal(api.qaById('non-existent'), null);
  assert.deepEqual(api.retellPages(), ref.retellPages());
  assert.deepEqual(api.tocOrder(), ref.tocOrder());

  // 2. Byte-for-byte HTML equivalence for tocHTML (structure, time, tidy) and qaHTML
  assert.equal(api.tocHTML(), ref.tocHTML(), 'structure tocHTML mismatch');
  for (const q of api.pageQAs('')) {
    assert.equal(api.qaHTML(q), ref.qaHTML(q), `qaHTML mismatch for ${q.id}`);
  }

  api.S.tocTime = ref.S.tocTime = true;
  assert.equal(api.tocHTML(), ref.tocHTML(), 'time-sorted tocHTML mismatch');
  api.S.tocTime = ref.S.tocTime = false;

  const tidyPlan = {
    chapters: [
      { title: '第一章', items: [{ t: noteThreads[0], kids: [{ t: noteThreads[1], kids: [] }] }] },
    ],
    archive: [{ t: noteThreads[2], dup: noteThreads[0] }],
  };
  api.TOPIC.tidy = ref.TOPIC.tidy = tidyPlan;
  assert.deepEqual(api.tidyTree(), ref.tidyTree(), 'tidyTree mismatch');
  assert.equal(api.tocHTML(), ref.tocHTML(), 'tidy tocHTML mismatch');
  api.TOPIC.tidy = ref.TOPIC.tidy = null;

  // 3. Draft + pend overlay precedence rules
  const rootQa = qas[0];
  const draftAnchor = { t: 'draft-note', anchor: { qa: rootQa.id, start: 2, end: 6, text: '草稿选段' } };
  const pendAnchor1 = { t: 'pend-note', anchor: { qa: rootQa.id, start: 1, end: 4, text: '待答选段' } };
  const pendAnchor2 = { t: noteThreads[0], anchor: { qa: rootQa.id, start: 0, end: 2, text: '覆盖测试' } };
  api.S.draft = ref.S.draft = draftAnchor;
  api.S.pends.set('pend-note', pendAnchor1);
  ref.S.pends.set('pend-note', pendAnchor1);
  api.S.pends.set(noteThreads[0], pendAnchor2);
  ref.S.pends.set(noteThreads[0], pendAnchor2);

  assert.deepEqual(api.anchorOf('draft-note'), ref.anchorOf('draft-note'));
  assert.deepEqual(api.anchorOf('pend-note'), ref.anchorOf('pend-note'));
  assert.deepEqual(api.anchorOf(noteThreads[0]), ref.anchorOf(noteThreads[0]));
  assert.deepEqual(api.notesOn(rootQa.id), ref.notesOn(rootQa.id));

  // Draft retell page unshifted only when S.draft.t === S.page
  const draftRetell = { t: 'draft-rt', retell: { qa: rootQa.id } };
  api.S.draft = ref.S.draft = draftRetell;
  api.S.page = ref.S.page = '';
  assert.deepEqual(api.retellPages(), ref.retellPages());
  assert.deepEqual(api.retellOf('draft-rt'), ref.retellOf('draft-rt'));
  api.S.page = ref.S.page = 'draft-rt';
  assert.deepEqual(api.retellPages(), ref.retellPages());
  assert.equal(api.retellPages()[0], 'draft-rt');
  assert.deepEqual(api.retellsOf(rootQa.id), ref.retellsOf(rootQa.id));
  assert.equal(api.tocHTML(), ref.tocHTML(), 'tocHTML with active draft retell mismatch');

  // Settled retell takes precedence over draft/pend in retellOf
  const settledRt = retellThreads[0];
  api.S.draft = ref.S.draft = { t: settledRt, retell: { qa: 'override-ignored' } };
  assert.deepEqual(api.retellOf(settledRt), ref.retellOf(settledRt));
  assert.notEqual(api.retellOf(settledRt).qa, 'override-ignored');
});

test('invalidation across settle, delete, undo, setColor, onSnapshot, and cache mutation safety', () => {
  const api = loadTemplateHarness();
  const { qas, noteThreads } = buildDataset(50);
  api.S.qas = qas.slice();
  api.invalidateQAIndex();

  // Mutating returned arrays must not corrupt cached index
  const p0 = api.pageQAs('');
  const origLen = p0.length;
  p0.push({ id: 'injected' });
  assert.equal(api.pageQAs('').length, origLen, 'mutating pageQAs result must not corrupt index');

  const n0 = api.notesOn(qas[0].id);
  const origNotesLen = n0.length;
  n0.push({ t: 'injected', anchor: { qa: qas[0].id, start: 99, end: 100, text: 'x' } });
  assert.equal(api.notesOn(qas[0].id).length, origNotesLen, 'mutating notesOn result must not corrupt index');

  const rts = api.retellPages();
  const origRtLen = rts.length;
  rts.push('injected-rt');
  assert.equal(api.retellPages().length, origRtLen, 'mutating retellPages result must not corrupt index');

  // 1. settle: S.qas.push(qa) (detected by length check even without explicit invalidateQAIndex)
  const newQa = {
    id: 'q-settled-new',
    at: '2026-07-01T00:00:00.000Z',
    q: '新落盘问题',
    thread: 't-new-settled',
    anchor: { qa: qas[0].id, start: 0, end: 3, text: '新锚点' },
    color: 'cyan',
    blocks: [{ t: 'text', md: '回答' }],
  };
  api.S.qas.push(newQa);
  assert.equal(api.qaById('q-settled-new'), newQa);
  assert.equal(api.colorOf('t-new-settled'), 'cyan');
  assert(api.notesOn(qas[0].id).some((n) => n.t === 't-new-settled'));

  // 2. setColor: in-place mutation of head.color + invalidateQAIndex()
  const targetThread = noteThreads[0];
  const head = api.headOf(targetThread);
  assert(head);
  head.color = 'magenta';
  api.invalidateQAIndex();
  assert.equal(api.colorOf(targetThread), 'magenta');
  assert.equal(api.tagAttr(targetThread), ' data-tag="magenta"');
  delete head.color;
  api.invalidateQAIndex();
  assert.equal(api.colorOf(targetThread), '');
  assert.equal(api.tagAttr(targetThread), '');

  // 3. delete / undo / onSnapshot: reassigning S.qas
  api.S.qas = api.S.qas.filter((q) => q.id !== 'q-settled-new');
  api.invalidateQAIndex();
  assert.equal(api.qaById('q-settled-new'), null);
  assert.equal(api.pageQAs('t-new-settled').length, 0);
  assert(!api.notesOn(qas[0].id).some((n) => n.t === 't-new-settled'));
});

test('complexity and performance regression: O(N) S.qas element accesses and >90% CPU reduction at N=500', () => {
  const api = loadTemplateHarness();
  const ref = loadUnindexedReferenceHarness();
  const { qas, noteThreads } = buildDataset(500);

  // Count exact element accesses on S.qas via Proxy
  const countedIdx = wrapCountingProxy(qas);
  api.S.qas = countedIdx.proxy;
  api.S.page = '';
  api.invalidateQAIndex();
  countedIdx.resetAccesses();

  api.tocHTML();
  for (const q of api.pageQAs(api.S.page)) {
    api.qaHTML(q);
    api.notesOn(q.id);
  }
  const coldIndexedAccesses = countedIdx.getAccesses();
  assert.equal(
    coldIndexedAccesses,
    qas.length,
    `Expected single-pass O(N) accesses (${qas.length}), got ${coldIndexedAccesses}`
  );

  // Subsequent page switch & TOC mode switch without S.qas mutation must perform 0 scans
  countedIdx.resetAccesses();
  api.S.page = noteThreads[0];
  api.tocHTML();
  for (const q of api.pageQAs(api.S.page)) {
    api.qaHTML(q);
    api.notesOn(q.id);
  }
  api.S.tocTime = true;
  api.tocHTML();
  api.S.tocTime = false;
  assert.equal(countedIdx.getAccesses(), 0, 'Cached index must serve page switches and TOC mode toggles with 0 S.qas scans');

  // Verify unindexed baseline is indeed quadratic (>1,000,000 accesses at N=500)
  const countedRef = wrapCountingProxy(qas);
  ref.S.qas = countedRef.proxy;
  ref.S.page = '';
  ref.tocHTML();
  for (const q of ref.pageQAs(ref.S.page)) {
    ref.qaHTML(q);
    ref.notesOn(q.id);
  }
  const unindexedAccesses = countedRef.getAccesses();
  assert(unindexedAccesses > 1_000_000, `Expected unindexed reference to be quadratic (>1M accesses), got ${unindexedAccesses}`);

  // Apples-to-apples median latency benchmark (15 runs, cold index rebuild each run)
  api.S.qas = qas;
  ref.S.qas = qas;
  api.S.page = ref.S.page = '';
  const median = (xs) => { const s = xs.slice().sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };

  // Warmup JIT
  for (let w = 0; w < 3; w++) {
    api.invalidateQAIndex();
    api.tocHTML();
    ref.tocHTML();
  }

  const refTimes = [];
  const idxColdTimes = [];
  const idxWarmTimes = [];
  for (let i = 0; i < 15; i++) {
    let t0 = performance.now();
    ref.tocHTML();
    for (const q of ref.pageQAs('')) { ref.qaHTML(q); ref.notesOn(q.id); }
    refTimes.push(performance.now() - t0);

    api.invalidateQAIndex();
    t0 = performance.now();
    api.tocHTML();
    for (const q of api.pageQAs('')) { api.qaHTML(q); api.notesOn(q.id); }
    idxColdTimes.push(performance.now() - t0);

    t0 = performance.now();
    api.tocHTML();
    for (const q of api.pageQAs('')) { api.qaHTML(q); api.notesOn(q.id); }
    idxWarmTimes.push(performance.now() - t0);
  }

  const refMed = median(refTimes);
  const coldMed = median(idxColdTimes);
  const warmMed = median(idxWarmTimes);
  const coldSpeedup = refMed / Math.max(coldMed, 0.001);
  const warmSpeedup = refMed / Math.max(warmMed, 0.001);
  console.log(
    `[qa-index bench N=500] unindexed=${refMed.toFixed(3)}ms (${unindexedAccesses} accesses) | ` +
    `indexed-cold=${coldMed.toFixed(3)}ms (${coldIndexedAccesses} accesses, ${coldSpeedup.toFixed(1)}x) | ` +
    `indexed-warm=${warmMed.toFixed(3)}ms (0 accesses, ${warmSpeedup.toFixed(1)}x)`
  );
  assert(
    coldSpeedup >= 10,
    `Expected >=10x (>90% CPU reduction) speedup at N=500, got ${coldSpeedup.toFixed(1)}x (unindexed=${refMed.toFixed(3)}ms, indexed-cold=${coldMed.toFixed(3)}ms)`
  );
});
