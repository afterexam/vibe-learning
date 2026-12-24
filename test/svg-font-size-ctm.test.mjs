// 回归：
// 1. check.mjs 内联浏览器脚本模板字符串中的正则转义完整性（viewBox 空格拆分与按钮非空校验）；
// 2. template.html 的 enforceSvgMinWidth 基于 getComputedStyle 与 getScreenCTM 相对缩放计算 minWidth；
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

test('template.html enforceSvgMinWidth uses getComputedStyle and relative getScreenCTM scaling', { skip: !CHROME }, () => {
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
          title: 'case-hidden-and-wrapper',
          alt: 'hidden and wrapper',
          svg: '<svg viewBox="0 0 600 160"><defs><text font-size="4">定义区</text></defs><rect x="10" y="10" width="580" height="140" rx="8" style="fill:var(--sheet);stroke:var(--rule)"/><text x="300" y="60" text-anchor="middle" font-size="5"><tspan font-size="14">仅子元素有字</tspan></text><text x="300" y="95" text-anchor="middle" font-size="4" style="display:none">隐藏一</text><text x="300" y="110" text-anchor="middle" font-size="4" style="visibility:hidden">隐藏二</text><text x="300" y="125" text-anchor="middle" font-size="4" style="opacity:0">隐藏三</text></svg>',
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
      minW: parseFloat(svg.style.minWidth) || 0,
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

    // 0.85em (11.9px): minWidth <= 600px, no .dw horizontal scroll on 1500px desktop
    assert.ok(res.cases['case-em'].minW > 500 && res.cases['case-em'].minW <= 600, `0.85em minWidth should be <= 600, got ${res.cases['case-em'].minW}`);
    assert.ok(res.cases['case-em'].dwScrollW <= res.cases['case-em'].dwClientW + 1, `0.85em should not scroll on desktop: ${JSON.stringify(res.cases['case-em'])}`);

    // 55% (7.7px): Math.ceil(600 * 11 / 7.7) = 858
    assert.equal(res.cases['case-pct'].minW, 858, `55% minWidth should be 858, got ${res.cases['case-pct'].minW}`);

    // 5px & <tspan font-size="5">: clamped by safeFs = Math.max(5, 6) = 6 -> Math.ceil(600 * 11 / 6) = 1100
    assert.equal(res.cases['case-px5'].minW, 1100, `5px minWidth should be 1100, got ${res.cases['case-px5'].minW}`);
    assert.equal(res.cases['case-tspan5'].minW, 1100, `tspan 5px minWidth should be 1100, got ${res.cases['case-tspan5'].minW}`);

    // <g transform="scale(0.5)"><text font-size="14"> (effective 7px): Math.ceil(600 * 11 / 7) = 943
    assert.equal(res.cases['case-scale'].minW, 943, `scale(0.5) minWidth should be 943, got ${res.cases['case-scale'].minW}`);

    // 隐藏节点与仅含 tspan 的父 text 不应把 minWidth 撑大
    assert.ok(res.cases['case-hidden-and-wrapper'].minW <= 600, `hidden/wrapper minWidth should be <= 600, got ${res.cases['case-hidden-and-wrapper'].minW}`);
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
          svg: '<svg viewBox="0 0 600 160"><defs><text x="50" y="50" font-size="4">定义区极小</text></defs><rect x="10" y="10" width="580" height="140" rx="8" style="fill:var(--sheet);stroke:var(--rule)"/><text x="300" y="64" text-anchor="middle" font-size="0.85em">相对单位正常文字</text><text x="300" y="106" text-anchor="middle" font-size="5"><tspan font-size="14">仅子元素可见文字</tspan></text><text x="300" y="130" text-anchor="middle" font-size="4" style="display:none">隐藏极小一</text><text x="300" y="130" text-anchor="middle" font-size="4" style="visibility:hidden">隐藏极小二</text><text x="300" y="130" text-anchor="middle" font-size="4" style="opacity:0">隐藏极小三</text></svg>',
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
