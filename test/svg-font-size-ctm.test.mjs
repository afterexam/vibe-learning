// 回归：
// 1. check.mjs 内联浏览器脚本模板字符串中的正则转义完整性（viewBox 空格拆分与按钮非空校验）；
// 2. vendor/vl-svg.js 的 enforceSvgMinWidth 基于 getComputedStyle 与 getScreenCTM 相对缩放计算 minWidth（不过滤可见性，保证分步图与淡入动画宽度稳定）；
// 3. check.mjs 的 SVG 最小字号门禁基于 getComputedStyle、tspan 遍历与 getScreenCTM 缩放拦截过小文字并放行合法相对单位。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { renderTopic, HERE } from '../render.mjs';

const CHROME = process.env.CHROME || [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].find((p) => fs.existsSync(p));

const CHECK_MJS = path.join(HERE, 'check.mjs');

function makeTempTopic(prefix, qas) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const topicDir = path.join(tmpRoot, 'svg-fs-test');
  fs.mkdirSync(path.join(topicDir, 'data', 'qa'), { recursive: true });
  fs.writeFileSync(
    path.join(topicDir, 'topic.json'),
    JSON.stringify({
      slug: 'svg-fs-test',
      title: 'SVG 字号与 CTM 回归',
      scope: '测试 SVG 字号计算',
      learner: '测试',
      starters: ['测试问题'],
    }),
  );
  for (const qa of qas) {
    fs.writeFileSync(path.join(topicDir, 'data', 'qa', `${qa.id}.json`), JSON.stringify(qa));
  }
  return { tmpRoot, topicDir };
}

test('check.mjs inline runner template properly double-escapes regexes', () => {
  const src = fs.readFileSync(CHECK_MJS, 'utf8');
  const start = src.indexOf('const runner = `<script>');
  const end = src.indexOf('</script>`;', start);
  assert.ok(start >= 0 && end > start, 'should locate runner template literal in check.mjs');
  const runnerTemplate = src.slice(start, end + '</script>`;'.length);

  // 模板字符串源码中不能再出现被吃掉反斜杠的单反斜杠正则类（\s, \S, \d, \D, \w, \W, \b, \B）
  const unescaped = [];
  const lines = runnerTemplate.split('\n');
  lines.forEach((line, idx) => {
    if (/(?<!\\)\\[sSdDwWbB]/.test(line)) unescaped.push(`${idx + 1}: ${line.trim()}`);
  });
  assert.deepEqual(unescaped, [], `found unescaped regex escapes in check.mjs runner:\n${unescaped.join('\n')}`);

  // 确认关键三处已双转义
  assert.ok(runnerTemplate.includes('split(/[\\\\s,]+/)'), 'viewBox split should be double-escaped');
  assert.ok(runnerTemplate.includes('/\\\\S/.test(ic.textContent)'), 'retell icon check should be double-escaped');
  assert.ok(runnerTemplate.includes('/\\\\S/.test(k.textContent)'), 'keep button check should be double-escaped');

  // 模拟模板求值后注入浏览器的脚本文本，确认输出正确的单反斜杠正则
  const bodyRaw = runnerTemplate.slice(runnerTemplate.indexOf('`') + 1, runnerTemplate.lastIndexOf('`'));
  const injected = bodyRaw.replace(/\$\{[^}]+\}/g, '[]').replace(/\\\\/g, '\\');
  assert.ok(injected.includes('split(/[\\s,]+/)'), 'injected script should contain split(/[\\s,]+/)');
  assert.ok(injected.includes('/\\S/.test(ic.textContent)'), 'injected script should contain /\\S/.test(ic.textContent)');
  assert.ok(injected.includes('/\\S/.test(k.textContent)'), 'injected script should contain /\\S/.test(k.textContent)');

  // 验证 /\S/ 能拦截中文与任意非空白字符（而退化后的 /S/ 会漏检中文）
  assert.equal(/\S/.test('复述'), true);
  assert.equal(/\S/.test('收进'), true);
  assert.equal(/\S/.test('   \t\n '), false);
});

test('vendor/vl-svg.js enforceSvgMinWidth uses getComputedStyle and relative getScreenCTM scaling', { skip: !CHROME }, () => {
  const qas = [
    {
      id: 'qa-enforce',
      at: '2026-01-01T00:00:00Z',
      q: '相对单位与缩放字号测试',
      blocks: [
        {
          t: 'view',
          kind: 'draw',
          title: 'case-em',
          alt: '0.85em',
          svg: '<svg viewBox="0 0 600 160"><rect x="10" y="10" width="580" height="140" rx="8" style="fill:var(--sheet);stroke:var(--rule)"/><text x="300" y="88" text-anchor="middle" font-size="0.85em">相对单位字号</text></svg>',
        },
        {
          t: 'view',
          kind: 'draw',
          title: 'case-pct',
          alt: '55%',
          svg: '<svg viewBox="0 0 600 160"><rect x="10" y="10" width="580" height="140" rx="8" style="fill:var(--sheet);stroke:var(--rule)"/><text x="300" y="88" text-anchor="middle" font-size="55%">百分比字号</text></svg>',
        },
        {
          t: 'view',
          kind: 'draw',
          title: 'case-px5',
          alt: '5px',
          svg: '<svg viewBox="0 0 600 160"><rect x="10" y="10" width="580" height="140" rx="8" style="fill:var(--sheet);stroke:var(--rule)"/><text x="300" y="88" text-anchor="middle" font-size="5">极小字号</text></svg>',
        },
        {
          t: 'view',
          kind: 'draw',
          title: 'case-tspan5',
          alt: 'tspan 5',
          svg: '<svg viewBox="0 0 600 160"><rect x="10" y="10" width="580" height="140" rx="8" style="fill:var(--sheet);stroke:var(--rule)"/><text x="300" y="88" text-anchor="middle" font-size="14"><tspan font-size="14">正常</tspan><tspan font-size="5">极小</tspan></text></svg>',
        },
        {
          t: 'view',
          kind: 'draw',
          title: 'case-scale',
          alt: 'scale 0.5',
          svg: '<svg viewBox="0 0 600 160"><rect x="10" y="10" width="580" height="140" rx="8" style="fill:var(--sheet);stroke:var(--rule)"/><g transform="scale(0.5)"><text x="600" y="176" text-anchor="middle" font-size="14">缩放组文字</text></g></svg>',
        },
        {
          t: 'view',
          kind: 'draw',
          title: 'case-defs-and-wrapper',
          alt: 'defs and wrapper',
          svg: '<svg viewBox="0 0 600 160"><defs><text font-size="4">定义区</text></defs><rect x="10" y="10" width="580" height="140" rx="8" style="fill:var(--sheet);stroke:var(--rule)"/><text x="300" y="88" text-anchor="middle" font-size="5"><tspan font-size="14">仅子元素有字</tspan></text></svg>',
        },
        {
          t: 'view',
          kind: 'draw',
          title: 'case-opacity0-animate',
          alt: 'opacity 0 animate',
          svg: '<svg viewBox="0 0 600 160"><rect x="10" y="10" width="580" height="140" rx="8" style="fill:var(--sheet);stroke:var(--rule)"/><text x="300" y="70" text-anchor="middle" font-size="16">主标题</text><text x="300" y="110" text-anchor="middle" font-size="7" opacity="0">淡入小字<animate attributeName="opacity" from="0" to="1" dur="0.5s" begin="indefinite" fill="freeze"/></text></svg>',
        },
      ],
    },
  ];

  const { tmpRoot, topicDir } = makeTempTopic('vl-enforce-fs-', qas);
  try {
    const baseHtml = renderTopic(topicDir).replaceAll('"/_vendor/', '"' + pathToFileURL(path.join(HERE, 'vendor')).href + '/');
    const probe = `<script>window.__VL_DATA = ${JSON.stringify({ qa: qas }).replace(/</g, '\\u003c')};</script>`;
    const runner = `<script>
setTimeout(() => {
  const box = document.getElementById('stream-scroll');
  const out = { streamOverflow: box.scrollWidth > box.clientWidth + 2, cases: {} };
  for (const fig of document.querySelectorAll('#stream .view-fig')) {
    const title = fig.querySelector('.vt')?.textContent || '';
    const svg = fig.querySelector('.dw > svg');
    if (!svg) continue;
    const dw = svg.parentElement;
    out.cases[title] = {
      minW: parseFloat(svg.style.getPropertyValue('--vl-svg-min-w')) || 0,
      inlineMinW: svg.style.minWidth || '',
      maxW: parseFloat(svg.style.maxWidth) || 0,
      dwClientW: dw.clientWidth,
      dwScrollW: dw.scrollWidth,
    };
  }
  const pre = document.createElement('pre');
  pre.id = 'fs-result';
  pre.textContent = JSON.stringify(out);
  document.body.appendChild(pre);
}, 2200);
</script>`;
    const file = path.join(tmpRoot, 'index.html');
    fs.writeFileSync(file, baseHtml.replace('<div class="app"', probe + '\n<div class="app"').replace(/<\/html>\s*$/, runner + '\n</html>\n'));

    const dom = execFileSync(
      CHROME,
      ['--headless=new', '--no-sandbox', '--disable-gpu', '--window-size=1500,900', '--virtual-time-budget=8000', '--dump-dom', pathToFileURL(file).href],
      { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    const m = dom.match(/<pre id="fs-result">([\s\S]*?)<\/pre>/);
    assert.ok(m, 'fs-result should be rendered');
    const res = JSON.parse(m[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&'));

    assert.equal(res.streamOverflow, false, 'desktop stream should not horizontally overflow');

    // 0.85em (11.9px): --vl-svg-min-w <= 600px, no .dw horizontal scroll on 1500px desktop
    assert.ok(res.cases['case-em'].minW > 500 && res.cases['case-em'].minW <= 600, `0.85em --vl-svg-min-w should be <= 600, got ${res.cases['case-em'].minW}`);
    for (const [name, c] of Object.entries(res.cases)) {
      assert.equal(c.inlineMinW, '', `${name} should not write inline svg.style.minWidth`);
      assert.ok(c.dwScrollW <= c.dwClientW + 2, `${name} should not horizontally overflow on 1500px desktop: ${JSON.stringify(c)}`);
    }

    // 55% (7.7px): Math.ceil(600 * 11 / 7.7) = 858
    assert.equal(res.cases['case-pct'].minW, 858, `55% minWidth should be 858, got ${res.cases['case-pct'].minW}`);

    // 5px & <tspan font-size="5">: clamped by safeFs = Math.max(5, 6) = 6 -> Math.ceil(600 * 11 / 6) = 1100
    assert.equal(res.cases['case-px5'].minW, 1100, `5px minWidth should be 1100, got ${res.cases['case-px5'].minW}`);
    assert.equal(res.cases['case-tspan5'].minW, 1100, `tspan 5px minWidth should be 1100, got ${res.cases['case-tspan5'].minW}`);

    // <g transform="scale(0.5)"><text font-size="14"> (effective 7px): Math.ceil(600 * 11 / 7) = 943
    assert.equal(res.cases['case-scale'].minW, 943, `scale(0.5) minWidth should be 943, got ${res.cases['case-scale'].minW}`);

    // defs 定义区与仅含 tspan 的父 text 不应把 minWidth 撑大
    assert.ok(res.cases['case-defs-and-wrapper'].minW <= 600, `defs/wrapper minWidth should be <= 600, got ${res.cases['case-defs-and-wrapper'].minW}`);

    // 初始 opacity="0"（如靠 <animate> 淡入）的小字应被计入 minWidth：Math.ceil(600 * 11 / 7) = 943
    assert.equal(res.cases['case-opacity0-animate'].minW, 943, `opacity="0" animate text minWidth should be 943, got ${res.cases['case-opacity0-animate'].minW}`);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('enforceSvgMinWidth keeps svg.style.minWidth constant across step navigation when later steps have smaller text', { skip: !CHROME }, () => {
  const qas = [
    {
      id: 'qa-step-stable',
      at: '2026-01-01T00:00:00Z',
      q: '分步图翻页宽度稳定性测试',
      blocks: [
        {
          t: 'view',
          kind: 'steps',
          title: '分步字号稳定图',
          alt: '三步分步图，后面页字更小',
          steps: [
            { md: '第 1 页：大字主框' },
            { md: '第 2 页：中等说明文字' },
            { md: '第 3 页：较小注释文字' },
          ],
          svg: '<svg viewBox="0 0 600 180">'
            + '<rect x="10" y="10" width="580" height="160" rx="8" style="fill:var(--sheet);stroke:var(--rule)"/>'
            + '<g data-step="1"><text x="300" y="55" text-anchor="middle" font-size="16">第一步标题</text></g>'
            + '<g data-step="2"><text x="300" y="98" text-anchor="middle" font-size="13">第二步说明</text></g>'
            + '<g data-step="3"><text x="300" y="140" text-anchor="middle" font-size="9">第三步较小注释</text></g>'
            + '</svg>',
        },
      ],
    },
  ];

  const { tmpRoot, topicDir } = makeTempTopic('vl-step-minw-', qas);
  try {
    const baseHtml = renderTopic(topicDir).replaceAll('"/_vendor/', '"' + pathToFileURL(path.join(HERE, 'vendor')).href + '/');
    const probe = `<script>window.__VL_DATA = ${JSON.stringify({ qa: qas }).replace(/</g, '\\u003c')};</script>`;
    const runner = `<script>
setTimeout(() => {
  const st = document.querySelector('#stream .st.layer');
  const svg = st && st.querySelector('.st-pic .dw > svg');
  const nextBtn = st && st.querySelector('[data-stmove="1"]');
  const prevBtn = st && st.querySelector('[data-stmove="-1"]');
  const curStep = () => [...st.querySelectorAll('.st-frame')].findIndex((f) => f.classList.contains('on'));
  const snapshots = [];
  const record = (label) => snapshots.push({
    label,
    step: curStep(),
    minWidth: svg ? svg.style.getPropertyValue('--vl-svg-min-w').trim() : '',
    computedMinWidth: svg ? getComputedStyle(svg).minWidth : '',
  });
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  (async () => {
    record('init-step-1');
    nextBtn.click();
    await wait(120);
    record('forward-step-2');
    nextBtn.click();
    await wait(120);
    record('forward-step-3');
    prevBtn.click();
    await wait(120);
    record('back-step-2');
    prevBtn.click();
    await wait(120);
    record('back-step-1');
    const pre = document.createElement('pre');
    pre.id = 'step-minw-result';
    pre.textContent = JSON.stringify({ snapshots });
    document.body.appendChild(pre);
  })();
}, 1500);
</script>`;
    const file = path.join(tmpRoot, 'index.html');
    fs.writeFileSync(file, baseHtml.replace('<div class="app"', probe + '\n<div class="app"').replace(/<\/html>\s*$/, runner + '\n</html>\n'));

    const dom = execFileSync(
      CHROME,
      ['--headless=new', '--no-sandbox', '--disable-gpu', '--window-size=390,844', '--virtual-time-budget=8000', '--dump-dom', pathToFileURL(file).href],
      { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    const m = dom.match(/<pre id="step-minw-result">([\s\S]*?)<\/pre>/);
    assert.ok(m, 'step-minw-result should be rendered');
    const res = JSON.parse(m[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&'));

    assert.deepEqual(
      res.snapshots.map((s) => s.step),
      [0, 1, 2, 1, 0],
      `should navigate 1 -> 2 -> 3 -> 2 -> 1, got ${JSON.stringify(res.snapshots)}`,
    );
    // 第三步最小字号 9px：Math.ceil(600 * 11 / 9) = 734px，所有页都应保持 734px 不变（手机端生效为 computed minWidth=734px）
    const expectedMinWidth = '734px';
    for (const snap of res.snapshots) {
      assert.equal(snap.minWidth, expectedMinWidth, `${snap.label} should keep --vl-svg-min-w=${expectedMinWidth}, got ${snap.minWidth}`);
      assert.equal(snap.computedMinWidth, expectedMinWidth, `${snap.label} should keep mobile computed minWidth=${expectedMinWidth}, got ${snap.computedMinWidth}`);
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('check.mjs catches tiny text, percentage, tspan, and CTM-scaled text with non-zero exit', { skip: !CHROME }, () => {
  const qas = [
    {
      id: 'qa-tiny-cases',
      at: '2026-01-01T00:00:00Z',
      q: '过小字号拦截测试',
      blocks: [
        {
          t: 'view',
          kind: 'draw',
          title: '极小字号',
          alt: '极小字号图',
          svg: '<svg viewBox="0 0 600 160"><rect x="10" y="10" width="580" height="140" rx="8" style="fill:var(--sheet);stroke:var(--rule)"/><text x="300" y="88" text-anchor="middle" font-size="5">极小五像素</text></svg>',
        },
        {
          t: 'view',
          kind: 'draw',
          title: '百分比过小',
          alt: '百分比过小图',
          svg: '<svg viewBox="0 0 600 160"><rect x="10" y="10" width="580" height="140" rx="8" style="fill:var(--sheet);stroke:var(--rule)"/><g font-size="10"><text x="300" y="88" text-anchor="middle" font-size="55%">百分比缩字</text></g></svg>',
        },
        {
          t: 'view',
          kind: 'draw',
          title: 'tspan 过小',
          alt: 'tspan 过小图',
          svg: '<svg viewBox="0 0 600 160"><rect x="10" y="10" width="580" height="140" rx="8" style="fill:var(--sheet);stroke:var(--rule)"/><text x="300" y="88" text-anchor="middle" font-size="14"><tspan font-size="14">正常头</tspan><tspan font-size="5">子元素五像素</tspan></text></svg>',
        },
        {
          t: 'view',
          kind: 'draw',
          title: 'scale 缩放过小',
          alt: 'scale 缩放过小图',
          svg: '<svg viewBox="0 0 600 160"><rect x="10" y="10" width="580" height="140" rx="8" style="fill:var(--sheet);stroke:var(--rule)"/><g transform="scale(0.5)"><text x="600" y="176" text-anchor="middle" font-size="11">缩放组缩字</text></g></svg>',
        },
      ],
    },
  ];

  const { tmpRoot, topicDir } = makeTempTopic('vl-check-tiny-', qas);
  try {
    const res = spawnSync(process.execPath, [CHECK_MJS, topicDir], {
      encoding: 'utf8',
      timeout: 180000,
    });
    const output = `${res.stdout || ''}\n${res.stderr || ''}`;
    assert.equal(res.status, 1, `check.mjs should exit 1 on tiny SVG text, got ${res.status}:\n${output}`);
    assert.ok(output.includes('画的图里字号缩得太小：极小五像素'), `should flag 5px text:\n${output}`);
    assert.ok(output.includes('画的图里字号缩得太小：百分比缩字'), `should flag 55% tiny text:\n${output}`);
    assert.ok(output.includes('画的图里字号缩得太小：子元素五像素'), `should flag tspan 5px text:\n${output}`);
    assert.ok(output.includes('画的图里字号缩得太小：缩放组缩字'), `should flag scale(0.5) text:\n${output}`);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('check.mjs passes valid 0.85em text and ignores hidden tiny text nodes', { skip: !CHROME }, () => {
  const qas = [
    {
      id: 'qa-valid-em',
      at: '2026-01-01T00:00:00Z',
      q: '合法相对字号与隐藏节点测试',
      blocks: [
        {
          t: 'view',
          kind: 'draw',
          title: '合法相对字号',
          alt: '0.85em 正常图',
          svg: '<svg viewBox="0 0 600 160"><defs><text x="50" y="50" font-size="4">定义区极小</text></defs><rect x="10" y="10" width="580" height="140" rx="8" style="fill:var(--sheet);stroke:var(--rule)"/><text x="300" y="64" text-anchor="middle" font-size="0.85em">相对单位正常文字</text><text x="300" y="106" text-anchor="middle" font-size="5"><tspan font-size="14">仅子元素可见文字</tspan></text></svg>',
        },
        {
          t: 'view',
          kind: 'draw',
          title: '隐藏极小文字',
          alt: '隐藏节点校验图',
          svg: '<svg viewBox="0 0 300 160"><rect x="10" y="10" width="280" height="140" rx="8" style="fill:var(--sheet);stroke:var(--rule)"/><text x="150" y="70" text-anchor="middle" font-size="14">正常可见文字</text><text x="150" y="110" text-anchor="middle" font-size="4" style="display:none">隐藏极小一</text><text x="150" y="110" text-anchor="middle" font-size="4" style="visibility:hidden">隐藏极小二</text><text x="150" y="110" text-anchor="middle" font-size="4" style="opacity:0">隐藏极小三</text></svg>',
        },
      ],
    },
  ];

  const { tmpRoot, topicDir } = makeTempTopic('vl-check-valid-', qas);
  try {
    const res = spawnSync(process.execPath, [CHECK_MJS, topicDir], {
      encoding: 'utf8',
      timeout: 180000,
    });
    const output = `${res.stdout || ''}\n${res.stderr || ''}`;
    assert.equal(res.status, 0, `check.mjs should pass valid 0.85em and hidden tiny nodes, got ${res.status}:\n${output}`);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
