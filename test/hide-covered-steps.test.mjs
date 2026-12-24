import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { renderTopic, HERE } from '../render.mjs';

const CHROME = process.env.CHROME || [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].find((p) => fs.existsSync(p));

function runStepScenario({ slug, steps, svg, runnerBody }) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-hide-covered-'));
  try {
    const topicDir = path.join(tmpRoot, slug);
    fs.mkdirSync(path.join(topicDir, 'data', 'qa'), { recursive: true });
    fs.writeFileSync(path.join(topicDir, 'topic.json'), JSON.stringify({
      slug,
      title: '分步遮挡回归测试',
      scope: '测试 hideCoveredSteps 过滤与覆盖面积判定',
      learner: '测试学习者',
      starters: ['测试问题'],
    }));
    const qa = {
      id: 'qa-hide-covered',
      at: '2026-12-23T00:00:00Z',
      q: '分步遮挡测试',
      blocks: [{
        t: 'view',
        kind: 'steps',
        title: '分步图层',
        alt: '分步遮挡测试图',
        steps,
        svg,
      }],
    };
    const baseHtml = renderTopic(topicDir).replaceAll('"/_vendor/', '"' + pathToFileURL(path.join(HERE, 'vendor')).href + '/');
    const dataJson = JSON.stringify({ qa: [qa] }).replace(/</g, '\\u003c');
    const probe = `<script>window.__VL_DATA = ${dataJson}; window.__VL_ERRORS = []; window.addEventListener('error', (e) => window.__VL_ERRORS.push(String(e.message || e)));</script>`;
    const runner = `<script>
setTimeout(() => {
  const st = document.querySelector('.st.layer');
  const finish = (res) => {
    res.errors = window.__VL_ERRORS;
    const pre = document.createElement('pre');
    pre.id = 'hide-covered-result';
    pre.textContent = JSON.stringify(res);
    document.body.appendChild(pre);
  };
  ${runnerBody}
}, 1200);
</script>`;
    const file = path.join(tmpRoot, 'index.html');
    fs.writeFileSync(file, baseHtml.replace('<div class="app"', probe + '\n<div class="app"').replace(/<\/html>\s*$/, runner + '\n</html>\n'));
    const dom = execFileSync(CHROME, [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--window-size=1280,900',
      '--virtual-time-budget=6000',
      '--dump-dom',
      pathToFileURL(file).href,
    ], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
    const m = dom.match(/<pre id="hide-covered-result">([\s\S]*?)<\/pre>/);
    assert.ok(m, 'hide-covered-result element should be rendered');
    return JSON.parse(m[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&'));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

test('nested child component added inside outer container does not hide outer container', { skip: !CHROME }, () => {
  const res = runStepScenario({
    slug: 'nested-container',
    steps: [{ md: '第一步：准备画布' }, { md: '第二步：展示外层容器' }, { md: '第三步：容器内新增子组件' }],
    svg: '<svg viewBox="0 0 600 240">' +
      '<rect x="20" y="20" width="80" height="40" rx="8" style="fill:var(--accent-soft)"/>' +
      '<g id="outer-box" data-step="2">' +
        '<rect x="140" y="40" width="300" height="160" rx="12" style="fill:var(--sheet);stroke:var(--accent);stroke-width:2"/>' +
        '<text x="160" y="68" style="fill:var(--ink);font-size:14px">外层容器</text>' +
      '</g>' +
      '<g id="inner-child" data-step="3">' +
        '<rect x="210" y="110" width="160" height="44" rx="8" style="fill:var(--accent-soft);stroke:var(--accent);stroke-width:1.5"/>' +
        '<text x="240" y="137" style="fill:var(--ink);font-size:13px">子组件</text>' +
      '</g>' +
      '</svg>',
    runnerBody: `
      st.querySelector('[data-stmove="1"]').click(); // step 2
      st.querySelector('[data-stmove="1"]').click(); // step 3
      setTimeout(() => {
        const outer = st.querySelector('[id$="outer-box"]');
        const child = st.querySelector('[id$="inner-child"]');
        finish({
          outerFound: !!outer,
          childFound: !!child,
          outerOff: outer ? outer.classList.contains('st-off') : null,
          childOff: child ? child.classList.contains('st-off') : null,
        });
      }, 200);
    `,
  });
  assert.deepEqual(res.errors, []);
  assert.equal(res.outerFound, true);
  assert.equal(res.childFound, true);
  assert.equal(res.outerOff, false, 'outer 300x160 container should stay visible when 160x44 child is added inside');
  assert.equal(res.childOff, false, 'inner 160x44 child should be visible at step 3');
});

test('expired bounded annotation (data-step="3-3") does not ghost-occlude persistent step-2 node at step 4', { skip: !CHROME }, () => {
  const res = runStepScenario({
    slug: 'expired-range',
    steps: [
      { md: '第一步：起点' },
      { md: '第二步：常驻节点' },
      { md: '第三步：临时标注（仅第 3 步）' },
      { md: '第四步：右侧新节点' },
    ],
    svg: '<svg viewBox="0 0 600 220">' +
      '<rect x="20" y="70" width="90" height="60" rx="8" style="fill:var(--accent-soft)"/>' +
      '<g id="persistent-node" data-step="2">' +
        '<rect x="160" y="60" width="140" height="80" rx="10" style="fill:var(--sheet);stroke:var(--accent);stroke-width:2"/>' +
        '<text x="190" y="105" style="fill:var(--ink);font-size:14px">常驻节点</text>' +
      '</g>' +
      '<g id="temp-callout" data-step="3-3">' +
        '<rect x="160" y="60" width="140" height="80" rx="10" style="fill:var(--marker);stroke:var(--accent);stroke-width:2"/>' +
        '<text x="190" y="105" style="fill:var(--ink);font-size:14px">临时标注</text>' +
      '</g>' +
      '<g id="right-node" data-step="4">' +
        '<rect x="380" y="60" width="140" height="80" rx="10" style="fill:var(--accent-soft);stroke:var(--accent);stroke-width:2"/>' +
        '<text x="410" y="105" style="fill:var(--ink);font-size:14px">右侧节点</text>' +
      '</g>' +
      '</svg>',
    runnerBody: `
      st.querySelector('[data-stmove="1"]').click(); // step 2
      st.querySelector('[data-stmove="1"]').click(); // step 3
      st.querySelector('[data-stmove="1"]').click(); // step 4
      setTimeout(() => {
        const persistent = st.querySelector('[id$="persistent-node"]');
        const callout = st.querySelector('[id$="temp-callout"]');
        const right = st.querySelector('[id$="right-node"]');
        finish({
          persistentOff: persistent ? persistent.classList.contains('st-off') : null,
          calloutOff: callout ? callout.classList.contains('st-off') : null,
          rightOff: right ? right.classList.contains('st-off') : null,
        });
      }, 200);
    `,
  });
  assert.deepEqual(res.errors, []);
  assert.equal(res.calloutOff, true, 'expired data-step="3-3" annotation should have st-off at step 4');
  assert.equal(res.persistentOff, false, 'persistent step-2 node should remain visible at step 4');
  assert.equal(res.rightOff, false, 'step-4 right node should be visible at step 4');
});

test('same-position solid replacement card overlapping >50% still hides old card with st-off', { skip: !CHROME }, () => {
  const res = runStepScenario({
    slug: 'same-pos-replace',
    steps: [{ md: '第一步：起点' }, { md: '第二步：旧卡片' }, { md: '第三步：同位置新卡片替换' }],
    svg: '<svg viewBox="0 0 600 220">' +
      '<rect x="20" y="70" width="90" height="60" rx="8" style="fill:var(--accent-soft)"/>' +
      '<g id="old-card" data-step="2">' +
        '<rect x="180" y="50" width="200" height="100" rx="10" style="fill:var(--sheet);stroke:var(--accent);stroke-width:2"/>' +
        '<text x="240" y="105" style="fill:var(--ink);font-size:14px">旧卡片</text>' +
      '</g>' +
      '<g id="new-card" data-step="3">' +
        '<rect x="180" y="50" width="200" height="100" rx="10" style="fill:var(--marker);stroke:var(--accent);stroke-width:2"/>' +
        '<text x="240" y="105" style="fill:var(--ink);font-size:14px">新卡片</text>' +
      '</g>' +
      '</svg>',
    runnerBody: `
      st.querySelector('[data-stmove="1"]').click(); // step 2
      st.querySelector('[data-stmove="1"]').click(); // step 3
      setTimeout(() => {
        const oldCard = st.querySelector('[id$="old-card"]');
        const newCard = st.querySelector('[id$="new-card"]');
        finish({
          oldOff: oldCard ? oldCard.classList.contains('st-off') : null,
          newOff: newCard ? newCard.classList.contains('st-off') : null,
        });
      }, 200);
    `,
  });
  assert.deepEqual(res.errors, []);
  assert.equal(res.oldOff, true, 'old card overlapped >50% at same position should be hidden with st-off');
  assert.equal(res.newOff, false, 'new replacement card should remain visible');
});

test('same-position long text replaced by short text still hides old text with st-off', { skip: !CHROME }, () => {
  const res = runStepScenario({
    slug: 'long-to-short-text',
    steps: [{ md: '第一步：起点' }, { md: '第二步：长文案' }, { md: '第三步：同位置短文案替换' }],
    svg: '<svg viewBox="0 0 600 220">' +
      '<rect x="20" y="70" width="90" height="60" rx="8" style="fill:var(--accent-soft)"/>' +
      '<text id="old-long-text" data-step="2" x="160" y="105" style="fill:var(--ink);font-size:16px">这是一段很长的旧步骤说明文字内容示例</text>' +
      '<text id="new-short-text" data-step="3" x="160" y="105" style="fill:var(--ink);font-size:16px">短文字</text>' +
      '</svg>',
    runnerBody: `
      st.querySelector('[data-stmove="1"]').click(); // step 2
      st.querySelector('[data-stmove="1"]').click(); // step 3
      setTimeout(() => {
        const oldText = st.querySelector('[id$="old-long-text"]');
        const newText = st.querySelector('[id$="new-short-text"]');
        const oldRect = oldText ? oldText.getBoundingClientRect() : null;
        const newRect = newText ? newText.getBoundingClientRect() : null;
        finish({
          oldFound: !!oldText,
          newFound: !!newText,
          oldWidth: oldRect ? oldRect.width : 0,
          newWidth: newRect ? newRect.width : 0,
          oldOff: oldText ? oldText.classList.contains('st-off') : null,
          newOff: newText ? newText.classList.contains('st-off') : null,
        });
      }, 200);
    `,
  });
  assert.deepEqual(res.errors, []);
  assert.equal(res.oldFound, true);
  assert.equal(res.newFound, true);
  assert.ok(res.oldWidth > res.newWidth * 2, 'old text should be more than twice as wide as new text');
  assert.equal(res.oldOff, true, 'old long text should be hidden with st-off when replaced by shorter text at same position');
  assert.equal(res.newOff, false, 'new short text should remain visible at step 3');
});
