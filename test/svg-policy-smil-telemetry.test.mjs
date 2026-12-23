import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, execFileSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';

import {
  SVG_POLICY,
  validateSvgMarkup,
  buildRepairPrompt,
  appendSvgStripTelemetry,
  summarizeTelemetry,
  telemetryFilePath,
} from '../visual-validator.mjs';
import { renderTopic, HERE } from '../render.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVE = path.join(REPO, 'serve.mjs');
const CHROME = process.env.CHROME || [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].find((p) => fs.existsSync(p));

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

function makeTempTopic(tmpRoot, slug, qas) {
  const dir = path.join(tmpRoot, slug);
  fs.mkdirSync(path.join(dir, 'data', 'qa'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'topic.json'), JSON.stringify({
    slug,
    title: 'SVG 策略与 SMIL 测试',
    scope: '验证前后端白名单一致、受控 SMIL 动效与剥离遥测',
    learner: '测试学习者',
    brief: '测试底稿',
    starters: ['测试问题'],
  }));
  for (const qa of qas) {
    fs.writeFileSync(path.join(dir, 'data', 'qa', `${qa.id}.json`), JSON.stringify(qa));
  }
  return dir;
}

const VALID_SMIL_SVG =
  '<svg viewBox="0 0 720 220">' +
  '<rect x="24" y="24" width="672" height="172" rx="12" style="fill:var(--paper);stroke:var(--rule)"/>' +
  '<text x="44" y="54" font-size="16" font-weight="bold" style="fill:var(--ink)">信号传播与齿轮转动</text>' +
  '<path data-anim="draw" data-dur="400ms" d="M80 120 L420 120" stroke-width="3" style="fill:none;stroke:var(--accent)"/>' +
  '<circle cx="80" cy="120" r="8" style="fill:var(--accent)">' +
  '<animate attributeName="cx" from="80" to="420" dur="1.8s" calcMode="linear" repeatCount="indefinite"/>' +
  '<animate attributeName="opacity" values="0.4;1;0.4" keyTimes="0;0.5;1" dur="1.8s" begin="0s" repeatCount="indefinite" fill="freeze"/>' +
  '</circle>' +
  '<g transform="translate(560,120)">' +
  '<rect x="-26" y="-26" width="52" height="52" rx="8" style="fill:var(--accent-soft);stroke:var(--accent);stroke-width:2">' +
  '<animateTransform attributeName="transform" type="rotate" from="0 0 0" to="360 0 0" dur="4s" repeatCount="indefinite"/>' +
  '</rect>' +
  '</g>' +
  '<circle data-anim="pulse" cx="420" cy="120" r="10" style="fill:var(--ok)"/>' +
  '<text x="250" y="160" text-anchor="middle" font-size="14" style="fill:var(--ink-2)">连续传播</text>' +
  '<text x="560" y="176" text-anchor="middle" font-size="14" style="fill:var(--ink-2)">同步旋转</text>' +
  '</svg>';

// ============================================================================
// 1. Server-side unified policy & SMIL validation tests
// ============================================================================

test('SVG_POLICY.addAttrs includes dominant-baseline and vector-effect and matches template.html / home.html fallbacks', () => {
  assert.ok(SVG_POLICY.addAttrs.includes('dominant-baseline'), 'SVG_POLICY.addAttrs must include dominant-baseline');
  assert.ok(SVG_POLICY.addAttrs.includes('vector-effect'), 'SVG_POLICY.addAttrs must include vector-effect');

  const extractFallbackAddAttrs = (filePath) => {
    const src = fs.readFileSync(filePath, 'utf8');
    const m = src.match(/addAttrs:\s*(\[[^\]]+\])/);
    assert.ok(m, `Could not find fallback addAttrs in ${path.basename(filePath)}`);
    return JSON.parse(m[1].replace(/'/g, '"'));
  };

  assert.deepEqual(
    extractFallbackAddAttrs(path.join(REPO, 'template.html')),
    [...SVG_POLICY.addAttrs],
    'template.html fallback SVG_POLICY.addAttrs must match visual-validator.mjs',
  );
  assert.deepEqual(
    extractFallbackAddAttrs(path.join(REPO, 'home.html')),
    [...SVG_POLICY.addAttrs],
    'home.html fallback SVG_POLICY.addAttrs must match visual-validator.mjs',
  );
});

test('validateSvgMarkup accepts controlled SMIL (<animate>, <animateTransform>) and valid data-anim', () => {
  const r = validateSvgMarkup(VALID_SMIL_SVG);
  assert.equal(r.ok, true, `Expected valid SMIL SVG to pass, got: ${r.errors.join('; ')}`);
  assert.equal(r.gates.svg_forbidden_tags, true);
  assert.equal(r.metrics.smilCount, 3);
});

test('validateSvgMarkup rejects disallowed tags, invalid SMIL attributes, limits, and invalid data-anim', () => {
  const cases = [
    ['<use>', '<svg viewBox="0 0 200 100"><defs><rect id="r" width="20" height="20"/></defs><rect x="0" y="0" width="10" height="10"/><use href="#r" x="30" y="30"/></svg>'],
    ['<set>', '<svg viewBox="0 0 200 100"><rect x="10" y="10" width="40" height="40"><set attributeName="opacity" to="0.5" begin="0s"/></rect></svg>'],
    ['<discard>', '<svg viewBox="0 0 200 100"><rect x="10" y="10" width="40" height="40"/><discard begin="1s"/></svg>'],
    ['<mpath>', '<svg viewBox="0 0 200 100"><path id="p" d="M0 0 L100 0"/><circle r="5"><mpath href="#p"/></circle></svg>'],
    ['<iframe>', '<svg viewBox="0 0 200 100"><rect x="10" y="10" width="40" height="40"/><iframe src="https://example.com"/></svg>'],
    ['attributeName=href', '<svg viewBox="0 0 200 100"><rect x="10" y="10" width="40" height="40"><animate attributeName="href" from="#a" to="https://evil.example" dur="1s"/></rect></svg>'],
    ['attributeName=xlink:href', '<svg viewBox="0 0 200 100"><rect x="10" y="10" width="40" height="40"><animate attributeName="xlink:href" to="javascript:alert(1)" dur="1s"/></rect></svg>'],
    ['onbegin event', '<svg viewBox="0 0 200 100"><circle cx="20" cy="20" r="10"><animate attributeName="cx" from="20" to="80" dur="1s" onbegin="alert(1)"/></circle></svg>'],
    ['external url()', '<svg viewBox="0 0 200 100"><rect x="10" y="10" width="40" height="40" style="fill:url(https://evil.example/a.svg#g)"/></svg>'],
    ['external href', '<svg viewBox="0 0 200 100"><rect x="10" y="10" width="40" height="40" href="https://evil.example/x"/></svg>'],
    ['javascript URI', '<svg viewBox="0 0 200 100"><rect x="10" y="10" width="40" height="40"><animate attributeName="fill" to="javascript:alert(1)" dur="1s"/></rect></svg>'],
    ['invalid data-anim', '<svg viewBox="0 0 200 100"><rect data-anim="explode" x="10" y="10" width="40" height="40"/></svg>'],
    ['invalid data-motion', '<svg viewBox="0 0 200 100"><rect data-motion="blink-fast" x="10" y="10" width="40" height="40"/></svg>'],
    ['dur < 200ms', '<svg viewBox="0 0 200 100"><circle cx="20" cy="20" r="10"><animate attributeName="opacity" from="0" to="1" dur="0.05s"/></circle></svg>'],
    ['unsafe begin', '<svg viewBox="0 0 200 100"><circle cx="20" cy="20" r="10"><animate attributeName="opacity" from="0" to="1" dur="1s" begin="click"/></circle></svg>'],
    ['>20 SMIL nodes', '<svg viewBox="0 0 200 100"><circle cx="20" cy="20" r="10">' + '<animate attributeName="opacity" from="0" to="1" dur="1s"/>'.repeat(21) + '</circle></svg>'],
  ];

  for (const [label, svg] of cases) {
    const r = validateSvgMarkup(svg);
    assert.equal(r.ok, false, `Expected case [${label}] to be rejected`);
    assert.equal(r.gates.svg_forbidden_tags, false, `Expected svg_forbidden_tags=false for [${label}]`);
  }
});

test('buildRepairPrompt documents controlled SMIL rules and newly forbidden tags', () => {
  const prompt = buildRepairPrompt('BASE', '{}', { ok: false, errors: ['svg 包含禁用标签'], gates: { svg_forbidden_tags: false } }, 1);
  assert.match(prompt, /<animate>/);
  assert.match(prompt, /<animateTransform>/);
  assert.match(prompt, /<use>/);
  assert.match(prompt, /<set>/);
  assert.match(prompt, /<discard>/);
  assert.match(prompt, /<mpath>/);
});

// ============================================================================
// 2. Frontend-Backend Parity & Security Regression in Real Headless Chrome
// ============================================================================

test('headless Chrome RENDER.draw has 0% unexpected stripping for valid SMIL SVGs and blocks all malicious payloads', { skip: !CHROME }, () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-svg-parity-'));
  try {
    const VALID_ATTRS_MATH_SVG =
      '<svg viewBox="0 0 420 180">' +
      '<rect x="16" y="16" width="388" height="148" rx="10" style="fill:var(--paper);stroke:var(--rule)"/>' +
      '<line x1="40" y1="136" x2="380" y2="136" stroke-width="2" vector-effect="non-scaling-stroke" style="stroke:var(--accent)"/>' +
      '<circle cx="40" cy="136" r="5" style="fill:var(--accent)"/>' +
      '<circle cx="380" cy="136" r="5" style="fill:var(--ok)"/>' +
      '<text x="40" y="54" font-size="14" dominant-baseline="middle" style="fill:var(--ink)">垂直居中标签</text>' +
      '<text x="210" y="96" font-size="14" text-anchor="middle" dominant-baseline="middle" style="fill:var(--ink)">$E = mc^2$</text>' +
      '<text x="40" y="156" font-size="12" style="fill:var(--ink-2)">起点</text>' +
      '<text x="380" y="156" font-size="12" text-anchor="end" style="fill:var(--ink-2)">终点</text>' +
      '</svg>';
    const attrsCheck = validateSvgMarkup(VALID_ATTRS_MATH_SVG);
    assert.equal(attrsCheck.ok, true, `Expected VALID_ATTRS_MATH_SVG to pass validateSvgMarkup, got: ${attrsCheck.errors.join('; ')}`);

    const qas = [
      {
        id: 'qa-valid-smil',
        at: '2026-12-22T00:00:00Z',
        q: '受控 SMIL 独立图测试',
        blocks: [
          { t: 'text', md: '展示受控 SMIL 连续动效与声明式入场动效。' },
          { t: 'view', kind: 'draw', title: '受控 SMIL 样例', alt: '信号点移动与方块旋转', svg: VALID_SMIL_SVG },
        ],
      },
      {
        id: 'qa-valid-attrs-math',
        at: '2026-12-22T00:00:30Z',
        q: '标准表现属性与公式对齐测试',
        blocks: [
          { t: 'text', md: '验证 dominant-baseline、vector-effect 与 makeMathFO 居中对齐。' },
          { t: 'view', kind: 'draw', title: '表现属性与公式样例', alt: '质能方程与等宽描边线', svg: VALID_ATTRS_MATH_SVG },
        ],
      },
      {
        id: 'qa-malicious',
        at: '2026-12-22T00:01:00Z',
        q: '恶意 SVG 回归测试',
        blocks: [
          { t: 'text', md: '恶意载荷应全部被剥离。' },
          {
            t: 'view',
            kind: 'draw',
            title: '恶意载荷样例',
            alt: '恶意载荷',
            svg:
              '<svg viewBox="0 0 400 160">' +
              '<rect x="10" y="10" width="80" height="40" onclick="window.__XSS=1" style="fill:url(https://evil.example/a.svg#g)"/>' +
              '<use href="#x"/>' +
              '<set attributeName="x" to="20"/>' +
              '<discard begin="1s"/>' +
              '<mpath href="#p"/>' +
              '<iframe src="https://evil.example"/>' +
              '<script>window.__XSS=2</script>' +
              '<circle cx="50" cy="80" r="10">' +
              '<animate attributeName="href" to="javascript:window.__XSS=3" dur="1s" onbegin="window.__XSS=4"/>' +
              '</circle>' +
              '</svg>',
          },
        ],
      },
    ];
    const topicDir = makeTempTopic(tmpRoot, 'parity-test', qas);
    const baseHtml = renderTopic(topicDir).replaceAll('"/_vendor/', '"' + pathToFileURL(path.join(HERE, 'vendor')).href + '/');
    const dataJson = JSON.stringify({ qa: qas }).replace(/</g, '\\u003c');
    const probe = `<script>
window.__VL_DATA = ${dataJson};
window.__VL_WARNS = [];
const _origWarn = console.warn.bind(console);
console.warn = (...args) => { window.__VL_WARNS.push(args.map(a => typeof a === 'object' ? JSON.stringify(a) : String(a)).join(' ')); _origWarn(...args); };
</script>`;
    const runner = `<script>
setTimeout(() => {
  const figs = [...document.querySelectorAll('.view-fig.v-draw')];
  const validSvg = figs[0].querySelector('svg');
  const attrsSvg = figs[1].querySelector('svg');
  const malSvg = figs[2].querySelector('svg');
  const validAnimate = validSvg.querySelector('animate[attributeName="cx"]');
  const validTransform = validSvg.querySelector('animateTransform[attributeName="transform"]');
  const drawPath = validSvg.querySelector('path[data-anim="draw"]');
  const pulseDot = validSvg.querySelector('circle[data-anim="pulse"]');
  const baselineText = attrsSvg.querySelector('text[dominant-baseline="middle"]');
  const nonScalingLine = attrsSvg.querySelector('line[vector-effect="non-scaling-stroke"]');
  const mathFo = attrsSvg.querySelector('foreignObject.vlm-fo');
  const mathFoCenterY = mathFo ? parseFloat(mathFo.getAttribute('y')) + parseFloat(mathFo.getAttribute('height')) / 2 : null;
  const res = {
    xss: !!window.__XSS,
    validAnimateKept: !!validAnimate && validAnimate.getAttribute('from') === '80' && validAnimate.getAttribute('to') === '420' && validAnimate.getAttribute('calcMode') === 'linear',
    validTransformKept: !!validTransform && validTransform.getAttribute('from') === '0 0 0' && validTransform.getAttribute('to') === '360 0 0' && validTransform.getAttribute('type') === 'rotate',
    validSmilCount: validSvg.querySelectorAll('animate, animateTransform').length,
    validAnimPaused: typeof validSvg.animationsPaused === 'function' ? validSvg.animationsPaused() : null,
    drawPathLen: parseFloat(drawPath.style.getPropertyValue('--st-len')),
    pulseActive: pulseDot.classList.contains('st-pulse-on'),
    dominantBaselineKept: !!baselineText && baselineText.textContent.includes('垂直居中标签'),
    vectorEffectKept: !!nonScalingLine,
    mathFoRendered: !!mathFo && mathFo.textContent.includes('mc'),
    mathFoCenterY,
    malDangerousTags: malSvg.querySelectorAll('use, set, discard, mpath, iframe, script, animate, animateTransform').length,
    malOnclick: malSvg.querySelectorAll('[onclick],[onbegin]').length,
    malExternalStyle: (malSvg.querySelector('rect')?.getAttribute('style') || '').includes('evil.example'),
    warns: window.__VL_WARNS,
  };
  const pre = document.createElement('pre');
  pre.id = 'parity-result';
  pre.textContent = JSON.stringify(res);
  document.body.appendChild(pre);
}, 1200);
</script>`;
    const file = path.join(tmpRoot, 'index.html');
    fs.writeFileSync(file, baseHtml.replace('<div class="app"', probe + '\n<div class="app"').replace(/<\/html>\s*$/, runner + '\n</html>\n'));
    const dom = execFileSync(CHROME, ['--headless=new', '--no-sandbox', '--disable-gpu', '--window-size=1280,900', '--virtual-time-budget=5000', '--dump-dom', pathToFileURL(file).href], {
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const m = dom.match(/<pre id="parity-result">([\s\S]*?)<\/pre>/);
    assert.ok(m, 'parity-result should be rendered');
    const res = JSON.parse(m[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&'));

    assert.equal(res.xss, false, 'No XSS script should execute');
    assert.equal(res.validAnimateKept, true, 'Controlled <animate> with from/to/calcMode must be preserved');
    assert.equal(res.validTransformKept, true, 'Controlled <animateTransform> with from/to/type must be preserved');
    assert.equal(res.validSmilCount, 3, 'All 3 valid SMIL nodes should survive sanitization');
    assert.equal(res.validAnimPaused, false, 'SMIL animations should play when reduced motion is not active');
    assert.ok(res.drawPathLen >= 300, 'Standalone draw data-anim="draw" should compute stroke length');
    assert.equal(res.pulseActive, true, 'Standalone draw data-anim="pulse" should activate st-pulse-on');

    // Presentation attributes & makeMathFO alignment checks
    assert.equal(res.dominantBaselineKept, true, 'dominant-baseline="middle" must be preserved on <text>');
    assert.equal(res.vectorEffectKept, true, 'vector-effect="non-scaling-stroke" must be preserved on <line>');
    assert.equal(res.mathFoRendered, true, 'KaTeX math text should convert to foreignObject.vlm-fo');
    assert.ok(
      typeof res.mathFoCenterY === 'number' && Math.abs(res.mathFoCenterY - 96) < 0.01,
      `makeMathFO should preserve dominant-baseline="middle" centered at y=96, got centerY=${res.mathFoCenterY}`,
    );

    // Malicious SVG checks
    assert.equal(res.malDangerousTags, 0, 'All forbidden/malicious tags including invalid <animate attributeName="href"> must be stripped');
    assert.equal(res.malOnclick, 0, 'All inline event handlers must be stripped');
    assert.equal(res.malExternalStyle, false, 'External url(...) must be stripped');

    // Only the malicious SVG should have triggered a strip warning (0 warnings for valid SVGs)
    const stripWarns = res.warns.filter((w) => w.includes('SVG 净化剥离'));
    assert.equal(stripWarns.length, 1, `Expected exactly 1 strip warning (malicious SVG only), got: ${JSON.stringify(stripWarns)}`);
    assert.ok(stripWarns[0].includes('use') && stripWarns[0].includes('set'), `Warning should list stripped tags: ${stripWarns[0]}`);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('headless Chrome home.html drawing strips SVG prolog, preserves presentation attributes, and enforces minSmilDurMs', { skip: !CHROME }, () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-home-svg-'));
  try {
    const prologSvg =
      '\uFEFF<?xml version="1.0" encoding="UTF-8"?>\n' +
      '<!-- leading comment before svg -->\n' +
      '<svg viewBox="0 0 320 140">' +
      '<line x1="20" y1="70" x2="300" y2="70" stroke-width="2" vector-effect="non-scaling-stroke" style="stroke:var(--accent)"/>' +
      '<text x="160" y="40" font-size="14" text-anchor="middle" dominant-baseline="middle" style="fill:var(--ink)">首页模型</text>' +
      '<circle cx="40" cy="70" r="8" style="fill:var(--accent)">' +
      '<animate attributeName="opacity" from="0.3" to="1" dur="1.5s" repeatCount="indefinite"/>' +
      '<animate attributeName="cx" from="40" to="280" dur="50ms" repeatCount="indefinite"/>' +
      '</circle>' +
      '</svg>';
    const homeData = {
      topics: [],
      courses: [],
      models: [
        {
          slug: 'demo',
          thread: 'main',
          qa: 'q1',
          i: 0,
          at: '2026-12-22T00:00:00Z',
          title: '带前置声明的模型',
          alt: '前置声明与表现属性测试',
          project: '测试项目',
          svg: prologSvg,
        },
        {
          slug: 'demo',
          thread: 'main',
          qa: 'q2',
          i: 1,
          at: '2026-12-22T00:01:00Z',
          title: '非法非 SVG 输入',
          alt: '非 SVG',
          project: '测试项目',
          svg: '<!-- comment --><div>not svg</div>',
        },
      ],
      svgPolicy: SVG_POLICY,
    };
    const homeTpl = fs.readFileSync(path.join(HERE, 'home.html'), 'utf8')
      .replace('__HOME_JSON__', () => JSON.stringify(homeData).replace(/</g, '\\u003c'))
      .replaceAll('"/_vendor/', '"' + pathToFileURL(path.join(HERE, 'vendor')).href + '/');
    const runner = `<script>
setTimeout(() => {
  const cards = [...document.querySelectorAll('#mlist .model')];
  const svg0 = cards[0] && cards[0].querySelector('.dw svg');
  const svg1 = cards[1] && cards[1].querySelector('.dw svg');
  const animValid = svg0 && svg0.querySelector('animate[attributeName="opacity"]');
  const animFast = svg0 && svg0.querySelector('animate[attributeName="cx"]');
  const res = {
    cardCount: cards.length,
    prologSvgRendered: !!svg0,
    dominantBaselineKept: !!(svg0 && svg0.querySelector('text[dominant-baseline="middle"]')),
    vectorEffectKept: !!(svg0 && svg0.querySelector('line[vector-effect="non-scaling-stroke"]')),
    validDurKept: animValid ? animValid.getAttribute('dur') : null,
    fastDurAttr: animFast ? animFast.getAttribute('dur') : 'missing-node',
    invalidInputSkipped: !svg1 && cards[1] && cards[1].querySelector('.dw').innerHTML.trim() === '',
  };
  const pre = document.createElement('pre');
  pre.id = 'home-svg-result';
  pre.textContent = JSON.stringify(res);
  document.body.appendChild(pre);
}, 800);
</script>`;
    const file = path.join(tmpRoot, 'home.html');
    fs.writeFileSync(file, homeTpl.replace(/<\/html>\s*$/, runner + '\n</html>\n'));
    const dom = execFileSync(CHROME, ['--headless=new', '--no-sandbox', '--disable-gpu', '--window-size=1280,900', '--virtual-time-budget=4000', '--dump-dom', pathToFileURL(file).href], {
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const m = dom.match(/<pre id="home-svg-result">([\s\S]*?)<\/pre>/);
    assert.ok(m, 'home-svg-result should be rendered');
    const res = JSON.parse(m[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&'));

    assert.equal(res.cardCount, 2);
    assert.equal(res.prologSvgRendered, true, 'SVG with BOM, XML declaration, and leading comment must render on home.html');
    assert.equal(res.dominantBaselineKept, true, 'dominant-baseline="middle" must be preserved on home.html');
    assert.equal(res.vectorEffectKept, true, 'vector-effect="non-scaling-stroke" must be preserved on home.html');
    assert.equal(res.validDurKept, '1.5s', 'Valid SMIL dur >= 200ms must be preserved on home.html');
    assert.equal(res.fastDurAttr, null, 'SMIL dur < 200ms (50ms) must be stripped on home.html');
    assert.equal(res.invalidInputSkipped, true, 'Non-SVG input after prolog must be safely skipped as empty');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// ============================================================================
// 3. Reduced-Motion Accessibility Test in Real Headless Chrome
// ============================================================================

test('headless Chrome pauses SMIL animations and keeps static SVG readable when prefers-reduced-motion: reduce is active', { skip: !CHROME }, () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-smil-rm-'));
  try {
    const qas = [{
      id: 'qa-rm',
      at: '2026-12-22T00:00:00Z',
      q: '减弱动态效果测试',
      blocks: [
        { t: 'text', md: '开启减弱动态效果时 SMIL 动画应自动静止。' },
        { t: 'view', kind: 'draw', title: '无障碍静止测试', alt: '信号传播图', svg: VALID_SMIL_SVG },
      ],
    }];
    const topicDir = makeTempTopic(tmpRoot, 'rm-test', qas);
    const baseHtml = renderTopic(topicDir).replaceAll('"/_vendor/', '"' + pathToFileURL(path.join(HERE, 'vendor')).href + '/');
    const dataJson = JSON.stringify({ qa: qas }).replace(/</g, '\\u003c');
    const probe = `<script>window.__VL_DATA = ${dataJson};</script>`;
    const runner = `<script>
setTimeout(() => {
  const svg = document.querySelector('.view-fig.v-draw svg');
  const rect = svg.getBoundingClientRect();
  const res = {
    rmMatches: window.matchMedia('(prefers-reduced-motion: reduce)').matches,
    paused: typeof svg.animationsPaused === 'function' ? svg.animationsPaused() : null,
    datasetPaused: svg.dataset.smilPaused || '',
    visibleWidth: Math.round(rect.width),
    visibleHeight: Math.round(rect.height),
    textCount: svg.querySelectorAll('text').length,
    pulseActive: svg.querySelector('[data-anim="pulse"]').classList.contains('st-pulse-on'),
  };
  const pre = document.createElement('pre');
  pre.id = 'rm-result';
  pre.textContent = JSON.stringify(res);
  document.body.appendChild(pre);
}, 1000);
</script>`;
    const file = path.join(tmpRoot, 'index.html');
    fs.writeFileSync(file, baseHtml.replace('<div class="app"', probe + '\n<div class="app"').replace(/<\/html>\s*$/, runner + '\n</html>\n'));
    const dom = execFileSync(CHROME, ['--headless=new', '--no-sandbox', '--disable-gpu', '--force-prefers-reduced-motion', '--window-size=1280,900', '--virtual-time-budget=4000', '--dump-dom', pathToFileURL(file).href], {
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const m = dom.match(/<pre id="rm-result">([\s\S]*?)<\/pre>/);
    assert.ok(m, 'rm-result should be rendered');
    const res = JSON.parse(m[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&'));

    assert.equal(res.rmMatches, true);
    assert.equal(res.paused, true, 'SMIL animations must be paused under prefers-reduced-motion: reduce');
    assert.equal(res.datasetPaused, '1');
    assert.ok(res.visibleWidth > 200 && res.visibleHeight > 80, 'Static SVG must remain visible and readable');
    assert.equal(res.textCount, 3);
    assert.equal(res.pulseActive, false, 'Pulse animation should not run under reduced motion');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// ============================================================================
// 4. End-to-End Strip Telemetry Reporting via Live serve.mjs + Headless Chrome
// ============================================================================

test('client DOMPurify.removed reports to POST /api/telemetry and aggregates in GET /api/telemetry', { skip: !CHROME }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-strip-tel-'));
  const fakeHome = path.join(tmp, 'home');
  const vlHome = path.join(fakeHome, '.vibe-learning');
  fs.mkdirSync(vlHome, { recursive: true });

  const topicDir = makeTempTopic(vlHome, 'strip-demo', [{
    id: 'qa-strip-1',
    at: '2026-12-22T00:00:00Z',
    q: '剥离遥测样例',
    blocks: [
      { t: 'text', md: '包含会被 DOMPurify 剥离的标签。' },
      {
        t: 'view',
        kind: 'draw',
        title: '剥离告警样例',
        alt: '含禁用标签的图',
        svg: '<svg viewBox="0 0 400 140"><rect x="20" y="20" width="120" height="60"/><use href="#missing"/><set attributeName="x" to="40"/></svg>',
      },
    ],
  }]);

  const port = await getFreePort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [SERVE, 'run'], {
    cwd: REPO,
    env: {
      ...process.env,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      VIBE_LEARNING_HOME: vlHome,
      VIBE_LEARNING_PORT: String(port),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  t.after(async () => {
    child.kill('SIGTERM');
    await new Promise((resolve) => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 2000);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
    });
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(`${base}/__vl`); if (r.ok) break; } catch { /* wait */ }
    await new Promise((r) => setTimeout(r, 100));
  }

  // Open the live topic page in headless Chrome so RENDER.draw runs and POSTs strip telemetry
  execFileSync(CHROME, ['--headless=new', '--no-sandbox', '--disable-gpu', '--window-size=1280,900', '--virtual-time-budget=4000', '--dump-dom', `${base}/strip-demo/`], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'],
  });

  // Poll GET /strip-demo/api/telemetry for recorded strip event
  let tel = null;
  for (let i = 0; i < 20; i++) {
    const res = await fetch(`${base}/strip-demo/api/telemetry`);
    assert.equal(res.status, 200);
    tel = await res.json();
    if (tel.svgStrips && tel.svgStrips.total > 0) break;
    await new Promise((r) => setTimeout(r, 100));
  }

  assert.ok(tel && tel.svgStrips, 'GET telemetry must include svgStrips summary');
  assert.ok(tel.svgStrips.total >= 1, `Expected at least 1 strip event, got ${JSON.stringify(tel.svgStrips)}`);
  assert.ok(tel.svgStrips.byTag.use >= 1, `Expected byTag.use >= 1, got ${JSON.stringify(tel.svgStrips.byTag)}`);
  assert.ok(tel.svgStrips.byTag.set >= 1, `Expected byTag.set >= 1, got ${JSON.stringify(tel.svgStrips.byTag)}`);
  assert.equal(tel.total, 0, 'Strip telemetry must not pollute validation total count');
  assert.ok(fs.existsSync(telemetryFilePath(topicDir)), 'visual-quality.jsonl should exist');
});
