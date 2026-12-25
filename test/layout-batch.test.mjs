import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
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

function loadLayoutHarness(env) {
  const html = fs.readFileSync(TEMPLATE_PATH, 'utf8');
  const slice = extractSlice(
    html,
    '// 侧栏卡片对齐到它引用的那段文字',
    '// 还没问出去的空备注，点到别处就不要了'
  );
  const fn = new Function(
    'env',
    `
    const { $, S, document, getComputedStyle, requestAnimationFrame, cancelAnimationFrame, ResizeObserver, CSS } = env;
    ${slice}
    return { GAP, ro, scheduleLayout, buildAnchorMap, layoutInline, layoutRail, activate, getLayoutFrame: () => layoutFrame };
    `
  );
  return fn(env);
}

function createFakeEnv() {
  const events = [];
  let nextRafId = 1;
  const rafQueue = new Map();
  let roCallback = null;

  class FakeResizeObserver {
    constructor(cb) { roCallback = cb; }
    observe() {}
    disconnect() {}
  }

  function makeClassList(initial = []) {
    const set = new Set(initial);
    return {
      add(c) { set.add(c); },
      remove(c) { set.delete(c); },
      contains(c) { return set.has(c); },
      toggle(c, force) {
        events.push(`write:class:${c}`);
        if (force === undefined) {
          if (set.has(c)) { set.delete(c); return false; }
          set.add(c); return true;
        }
        if (force) set.add(c); else set.delete(c);
        return !!force;
      },
    };
  }

  function makeStyle(onWrite) {
    const store = {};
    return new Proxy(store, {
      get(target, prop) { return target[prop] || ''; },
      set(target, prop, value) {
        if (onWrite) onWrite(String(prop), value);
        target[prop] = value;
        return true;
      },
    });
  }

  const env = {
    events,
    rafQueue,
    triggerRO: () => { if (roCallback) roCallback(); },
    flushRaf: () => {
      const pending = [...rafQueue.entries()];
      rafQueue.clear();
      for (const [, cb] of pending) cb();
    },
    S: { active: null },
    CSS: { escape: (s) => String(s) },
    ResizeObserver: FakeResizeObserver,
    requestAnimationFrame(cb) {
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    },
    cancelAnimationFrame(id) {
      rafQueue.delete(id);
    },
    makeClassList,
    makeStyle,
  };
  return env;
}

test('template.html wires non-scroll-critical callers to scheduleLayout() and keeps sync layoutRail() in renderStream/patchQA', () => {
  const html = fs.readFileSync(TEMPLATE_PATH, 'utf8');
  const renderSlice = extractSlice(html, 'ro.disconnect();', '// 单条问答就地更新');
  assert.match(renderSlice, /\blayoutRail\(\);/, 'renderStream should keep sync layoutRail()');

  const patchSlice = extractSlice(html, 'function patchQA(qa) {', 'function patchColor(t) {');
  assert.match(patchSlice, /\blayoutRail\(\);/, 'patchQA should keep sync layoutRail()');

  const activateSlice = extractSlice(html, 'function activate(t) {', '// 还没问出去的空备注');
  assert.match(activateSlice, /\bscheduleLayout\(\);/, 'activate should use scheduleLayout()');
  assert.doesNotMatch(activateSlice, /\blayoutRail\(\);/);

  const showSlice = extractSlice(html, 'function show(opt) {', "window.addEventListener('popstate'");
  const showScheduleCount = (showSlice.match(/\bscheduleLayout\(\);/g) || []).length;
  assert.equal(showScheduleCount, 2, 'show() should call scheduleLayout() in both branches');
  assert.doesNotMatch(showSlice, /\blayoutRail\(\);/);

  const foldSlice = extractSlice(html, "document.addEventListener('toggle'", '// ---------- 点击和输入 ----------');
  assert.match(foldSlice, /\bscheduleLayout\(\);/, 'fold toggle should use scheduleLayout()');

  const fbSlice = extractSlice(html, 'function paintFb(id, focusKey) {', 'function sendFeedback(body) {');
  assert.match(fbSlice, /\bscheduleLayout\(\);/, 'paintFb should use scheduleLayout()');
});

test('layoutInline batches reads and writes in two phases, accumulates shared-box margins, and uses Map index without querySelector', () => {
  const env = createFakeEnv();
  const boxes = [];
  const cms = [];
  const qas = [];
  const inlineCards = [];

  // Two paragraphs: p0 shared by 2 cards, p1 used by 1 card
  const makeBox = (id, baseMb, baseBottom) => {
    const box = {
      id,
      baseMb,
      baseBottom,
      dataset: {},
      closest: () => null,
      style: env.makeStyle((prop) => {
        if (prop === 'marginBottom') env.events.push(`write:mb:${id}`);
      }),
      getBoundingClientRect() {
        env.events.push(`read:rect:${id}`);
        // Simulate earlier boxes' marginBottom pushing later boxes down
        let shift = 0;
        for (const b of boxes) {
          if (b === box) break;
          const curMb = parseFloat(b.style.marginBottom) || b.baseMb;
          shift += curMb - b.baseMb;
        }
        return { top: baseBottom - 40 + shift, bottom: baseBottom + shift };
      },
    };
    boxes.push(box);
    return box;
  };

  const p0 = makeBox('p0', 12, 200);
  const p1 = makeBox('p1', 16, 360);

  // Duplicate .cm[data-t="t0"] to verify first-in-document-order precedence
  cms.push({ dataset: { t: 't0' }, closest: () => p0 });
  cms.push({ dataset: { t: 't0' }, closest: () => p1 });
  cms.push({ dataset: { t: 't1' }, closest: () => p0 });
  qas.push({ dataset: { qa: 'qa-fallback' }, closest: () => null, _isQa: true });
  // Make qa-fallback act as box itself
  qas[0].baseMb = 8;
  qas[0].dataset.qa = 'qa-fallback';
  qas[0].style = env.makeStyle((prop) => {
    if (prop === 'marginBottom') env.events.push('write:mb:qa-fallback');
  });
  qas[0].getBoundingClientRect = () => {
    env.events.push('read:rect:qa-fallback');
    let shift = 0;
    for (const b of boxes) {
      const curMb = parseFloat(b.style.marginBottom) || b.baseMb;
      shift += curMb - b.baseMb;
    }
    return { top: 460 + shift, bottom: 520 + shift };
  };

  const makeCard = (t, qa, h) => ({
    dataset: { t, qa },
    get offsetHeight() {
      env.events.push(`read:h:${t}`);
      return h;
    },
    style: env.makeStyle((prop) => {
      if (prop === 'top') env.events.push(`write:top:${t}`);
    }),
  });

  inlineCards.push(makeCard('t0', 'q0', 80));
  inlineCards.push(makeCard('t1', 'q0', 60));
  inlineCards.push(makeCard('t-missing', 'qa-fallback', 100));

  const main = {
    currentCSSZoom: 1.25,
    querySelector() {
      throw new Error('main.querySelector must not be called inside layoutInline');
    },
    querySelectorAll(sel) {
      if (sel === '[data-inline-gap]') return [];
      if (sel === ':scope > .card.inline') return inlineCards;
      if (sel === '.cm[data-t]') return cms;
      if (sel === '.qa[data-qa]') return qas;
      return [];
    },
    getBoundingClientRect() {
      env.events.push('read:rect:main');
      return { top: 100 };
    },
  };

  const rail = {
    querySelectorAll: () => [],
    style: env.makeStyle(),
  };

  env.$ = (id) => (id === 'main' ? main : id === 'rail' ? rail : null);
  env.document = { querySelectorAll: () => [] };
  env.getComputedStyle = (el) => {
    env.events.push(`read:cs:${el.id || el.dataset?.qa}`);
    return { marginBottom: `${el.baseMb || 0}px` };
  };

  const h = loadLayoutHarness(env);
  h.layoutRail();

  // Shared box p0 accumulates both cards: 12 + (80+16) + (60+16) = 184px
  assert.equal(p0.style.marginBottom, '184px');
  assert.equal(p0.dataset.inlineGap, '1');
  // Fallback QA box accumulates: 8 + (100+16) = 124px
  assert.equal(qas[0].style.marginBottom, '124px');
  assert.equal(qas[0].dataset.inlineGap, '1');
  // p1 was NOT used (duplicate t0 kept first match p0)
  assert.equal(p1.style.marginBottom, '');

  // Card tops with zoom=1.25:
  // p0 bottom = 200, mainTop = 100 => round((200 - 100)/1.25 + 8) = 88px
  assert.equal(inlineCards[0].style.top, '88px');
  assert.equal(inlineCards[1].style.top, '88px');
  // qa-fallback bottom = 520 + (184 - 12) = 692 => round((692 - 100)/1.25 + 8) = 482px
  assert.equal(inlineCards[2].style.top, '482px');

  // Verify strict two-phase ordering:
  // Phase 1 reads (read:h / read:cs) < Phase 1 writes (write:mb) < Phase 2 reads (read:rect) < Phase 2 writes (write:top)
  const lastRead1 = Math.max(...env.events.map((e, i) => (e.startsWith('read:h:') || e.startsWith('read:cs:') ? i : -1)));
  const firstWrite1 = env.events.findIndex((e) => e.startsWith('write:mb:'));
  const lastWrite1 = Math.max(...env.events.map((e, i) => (e.startsWith('write:mb:') ? i : -1)));
  const firstRead2 = env.events.findIndex((e) => e.startsWith('read:rect:'));
  const lastRead2 = Math.max(...env.events.map((e, i) => (e.startsWith('read:rect:') ? i : -1)));
  const firstWrite2 = env.events.findIndex((e) => e.startsWith('write:top:'));

  assert(lastRead1 < firstWrite1, `Phase 1 reads must precede writes: ${env.events.join(', ')}`);
  assert(lastWrite1 < firstRead2, `Phase 1 writes must precede Phase 2 reads: ${env.events.join(', ')}`);
  assert(lastRead2 < firstWrite2, `Phase 2 reads must precede Phase 2 writes: ${env.events.join(', ')}`);
});

test('layoutRail batches read-compute-write with zero interleaved clip writes and respects active upward avoidance', () => {
  const env = createFakeEnv();
  const cms = [
    { dataset: { t: 't1' }, getBoundingClientRect: () => { env.events.push('read:anchor:t1'); return { top: 200 }; } },
    { dataset: { t: 't2' }, getBoundingClientRect: () => { env.events.push('read:anchor:t2'); return { top: 220 }; } },
    { dataset: { t: 't3' }, getBoundingClientRect: () => { env.events.push('read:anchor:t3'); return { top: 240 }; } },
  ];

  const makeRailCard = (t, h, overflow) => {
    const body = {
      classList: env.makeClassList(),
      get scrollHeight() { env.events.push(`read:sh:${t}`); return overflow ? 300 : 120; },
      get clientHeight() { env.events.push(`read:ch:${t}`); return 240; },
    };
    return {
      dataset: { t, qa: 'q1' },
      body,
      querySelector: (sel) => (sel === '.card-body' ? body : null),
      get offsetHeight() { env.events.push(`read:h:${t}`); return h; },
      style: env.makeStyle((prop) => {
        if (prop === 'top') env.events.push(`write:top:${t}`);
      }),
    };
  };

  const cards = [
    makeRailCard('t1', 100, true),
    makeRailCard('t2', 100, false),
    makeRailCard('t3', 80, true),
  ];

  const main = {
    querySelector() {
      throw new Error('main.querySelector must not be called inside layoutRail');
    },
    querySelectorAll(sel) {
      if (sel === '.cm[data-t]') return cms;
      return [];
    },
  };
  const rail = {
    currentCSSZoom: 1,
    querySelectorAll: (sel) => (sel === '.card' ? cards : []),
    getBoundingClientRect: () => { env.events.push('read:rect:rail'); return { top: 100 }; },
    style: env.makeStyle((prop) => {
      if (prop === 'minHeight') env.events.push('write:minHeight');
    }),
  };

  env.$ = (id) => (id === 'main' ? main : id === 'rail' ? rail : null);
  env.document = { querySelectorAll: () => [] };
  env.getComputedStyle = () => { env.events.push('read:cs:pos'); return { position: 'absolute' }; };
  env.S.active = 't2';

  const h = loadLayoutHarness(env);
  h.layoutRail();

  // Verify ALL reads happen before ANY write (.clip, top, minHeight)
  const lastRead = Math.max(...env.events.map((e, i) => (e.startsWith('read:') ? i : -1)));
  const firstWrite = env.events.findIndex((e) => e.startsWith('write:'));
  assert(lastRead < firstWrite, `All reads must precede all writes in layoutRail: ${env.events.join(', ')}`);

  // Verify clip states
  assert.equal(cards[0].body.classList.contains('clip'), true);
  assert.equal(cards[1].body.classList.contains('clip'), false);
  assert.equal(cards[2].body.classList.contains('clip'), true);

  // Verify positions with active = t2:
  // want: t1 = 200-100-8 = 92, t2 = 220-100-8 = 112, t3 = 240-100-8 = 132
  // active k=1 (t2=112) => t1 pushed up to min(92, 112 - 100 - 10) = 2
  // forward pass: pos[0]=2, pos[1]=max(112, 2+100+10)=112, pos[2]=max(132, 112+100+10)=222
  assert.equal(cards[0].style.top, '2px');
  assert.equal(cards[1].style.top, '112px');
  assert.equal(cards[2].style.top, '222px');
  assert.equal(rail.style.minHeight, '326px'); // 222 + 80 + 24
});

test('scheduleLayout coalesces same-frame requests and sync layoutRail cancels queued frame', () => {
  const env = createFakeEnv();
  let layoutRuns = 0;

  const main = {
    querySelectorAll: () => [],
  };
  const rail = {
    querySelectorAll: () => { layoutRuns++; return []; },
    style: env.makeStyle(),
  };
  env.$ = (id) => (id === 'main' ? main : id === 'rail' ? rail : null);
  env.document = { querySelectorAll: () => [] };
  env.getComputedStyle = () => ({ position: 'absolute' });

  const h = loadLayoutHarness(env);

  // Multiple triggers in the same frame coalesce to 1 rAF
  h.activate('t1');
  env.triggerRO();
  h.scheduleLayout();
  h.activate('t2');
  assert.equal(layoutRuns, 0, 'scheduleLayout should defer execution to rAF');
  assert.equal(env.rafQueue.size, 1, 'only 1 rAF callback should be queued');

  env.flushRaf();
  assert.equal(layoutRuns, 1, 'coalesced rAF should execute layoutRail exactly once');
  assert.equal(h.getLayoutFrame(), 0);

  // Queued rAF is cancelled when sync layoutRail() runs (e.g. renderStream / patchQA)
  h.scheduleLayout();
  assert.equal(env.rafQueue.size, 1);
  h.layoutRail();
  assert.equal(layoutRuns, 2);
  assert.equal(env.rafQueue.size, 0, 'sync layoutRail should cancel pending rAF');
  assert.equal(h.getLayoutFrame(), 0);

  env.flushRaf();
  assert.equal(layoutRuns, 2, 'cancelled rAF must not trigger duplicate layout');
});
