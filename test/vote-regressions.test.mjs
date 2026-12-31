// 回归：线上几次踩指出、当时没真正修好的毛病。例子都是另编的同类错误
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { validateSvgMarkup } from '../visual-validator.mjs';

const load = (rel) => {
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(new URL('../vendor/' + rel, import.meta.url), 'utf8'), { module, exports: module.exports, console });
  return module.exports;
};
const VLMath = load('vl-math.js');
const katex = load('katex/katex.min.js');
const html = (t) => VLMath.inlineMathHTML(t, { katex });
const svg = (inner, h = 240) => `<svg viewBox='0 0 720 ${h}'><defs><marker id='a' viewBox='0 0 10 10' refX='8' refY='5' markerWidth='6' markerHeight='6' orient='auto'><path d='M0 1L8 5L0 9z' style='fill:var(--ink-2)'/></marker></defs>${inner}</svg>`;
const pressed = (inner) => validateSvgMarkup(svg(inner)).errors.filter((e) => e.includes('箭头压住了文字'));

test('公式里多转义了一次的反斜杠会还原，不再显示成 theta、sim 这样的英文字母', () => {
  assert.equal(html('$Y\\\\sim N(\\\\mu,\\\\sigma^2)$'), html('$Y\\sim N(\\mu,\\sigma^2)$'));
  assert.equal(html('$\\\\frac{a}{b},\\\\ \\\\hat{\\\\beta}_1$'), html('$\\frac{a}{b},\\ \\hat{\\beta}_1$'));
  assert.equal(html('$\\bar{x}+\\\\alpha$'), html('$\\bar{x}+\\alpha$'), '一条公式里只有一处多转义');
  assert.equal(html('$3.1,\\\\ 2.7,\\\\ 4.0$'), html('$3.1,\\ 2.7,\\ 4.0$'), '一串数之间是空格，不是换行');
});

test('正常的 \\\\ 换行不受影响', () => {
  for (const tex of ['\\begin{pmatrix}1&2\\\\3&4\\end{pmatrix}', '\\begin{cases}x\\\\ \\alpha\\\\y\\end{cases}', 'a\\\\b', 'a=1\\\\[4pt]b=2', '\\begin{aligned}a&=\\beta\\\\sum&=1\\end{aligned}']) {
    assert.equal(VLMath.texFix(tex), tex);
  }
  assert.equal(VLMath.texFix('\\\\begin{pmatrix}1\\\\\\\\2\\\\end{pmatrix}'), '\\begin{pmatrix}1\\\\2\\end{pmatrix}', '整个矩阵都多转义了一次');
});

test('「$\\$公式$$」不再露出美元符号；真的金额照旧', () => {
  assert.equal(html('比值 $\\$\\rho_1/\\rho_2$$ 的上限'), html('比值 $\\rho_1/\\rho_2$ 的上限'));
  assert.match(html('一共 $\\$100$ 元'), /\\\$100/);
});

test('箭头从字上穿过会被拦下：marker 箭头、小三角箭头、折线箭头都认', () => {
  const label = "<text x='300' y='125' font-size='14' style='fill:var(--ink)'>每秒八千次</text>";
  assert.equal(pressed(label + "<line x1='560' y1='120' x2='200' y2='120' marker-end='url(#a)' style='stroke:var(--ink-2)'/>").length, 1);
  assert.equal(pressed(label + "<line x1='560' y1='110' x2='214' y2='124' style='stroke:var(--ink-3)'/><polygon points='200,125 214,119 214,129' style='fill:var(--ink-3)'/>").length, 1);
  assert.equal(pressed(label + "<path d='M560 40V120H200' fill='none' marker-end='url(#a)' style='stroke:var(--ink-2)'/>").length, 1);
  assert.equal(validateSvgMarkup(svg(label + "<line x1='560' y1='120' x2='200' y2='120' marker-end='url(#a)' style='stroke:var(--ink-2)'/>")).gates.svg_text_alignment, false);
});

test('没压到字的箭头不误拦：字在线旁边、线藏在底板下、没有箭头的线、不在同一页', () => {
  const arrow = "<line x1='560' y1='120' x2='200' y2='120' marker-end='url(#a)' style='stroke:var(--ink-2)'/>";
  assert.deepEqual(pressed(arrow + "<text x='300' y='110' font-size='14' style='fill:var(--ink)'>每秒八千次</text>"), []);
  assert.deepEqual(pressed(arrow + "<rect x='290' y='106' width='90' height='28' style='fill:var(--sheet)'/><text x='300' y='125' font-size='14' style='fill:var(--ink)'>每秒八千次</text>"), []);
  assert.deepEqual(pressed("<line x1='560' y1='120' x2='200' y2='120' style='stroke:var(--rule)'/><text x='300' y='125' font-size='14' style='fill:var(--ink)'>每秒八千次</text>"), []);
  const steps = [{ md: '一' }, { md: '二' }];
  const apart = svg(`<g data-step='1-1'>${arrow}</g><text data-step='2' x='300' y='125' font-size='14' style='fill:var(--ink)'>每秒八千次</text>`);
  assert.deepEqual(validateSvgMarkup(apart, { steps }).errors.filter((e) => e.includes('箭头')), []);
});

const bars = (range) => `<g data-step='${range}'>${[90, 60, 120, 80].map((h, i) => `<rect x='${60 + i * 50}' y='${200 - h}' width='36' height='${h}' style='fill:var(--accent)'/>`).join('')}</g>`;
const gone = (inner) => validateSvgMarkup(svg(inner), { steps: [{ md: '一' }, { md: '二' }, { md: '三' }] }).errors.filter((e) => e.includes('就没了'));
const mark = "<rect data-step='3' x='156' y='76' width='44' height='128' style='fill:none;stroke:var(--marker)'/>";
const note = "<rect data-step='3' x='500' y='60' width='120' height='40' style='fill:var(--sheet)'/>";

test('上一页画好的图翻一页就凭空消失，会被拦下', () => {
  const errs = gone(bars('2-2') + mark + note);
  assert.equal(errs.length, 1);
  assert.match(errs[0], /第 2 页.*第 3 页.*data-step="2"/);
});

test('一直留着、原地换成另一幅、只是高亮来了又走，都不拦', () => {
  assert.deepEqual(gone(bars('2') + mark + note), []);
  assert.deepEqual(gone(bars('2-2') + "<rect data-step='3' x='50' y='70' width='220' height='130' style='fill:var(--sheet)'/>"), []);
  assert.deepEqual(gone(bars('1') + "<circle data-step='2-2' cx='80' cy='90' r='8' style='fill:var(--marker)'/>" + note), []);
});
