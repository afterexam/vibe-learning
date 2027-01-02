// 共享的确定性可视化校验器：被 serve.mjs、render.mjs、check.mjs 共用。
// 零外部依赖，负责 JSON 行解析、11 项视觉与数学公式质量门禁校验、定向修复提示词生成与质量遥测记录。
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { VIEW_KINDS, SVG_VIEW_KINDS, WEB_RELATIONS, validateStructuredView } from './view-schema.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

function loadVendorUmd(relPath) {
  const fullPath = path.join(HERE, relPath);
  const code = fs.readFileSync(fullPath, 'utf8');
  const mod = { exports: {} };
  const fn = vm.runInThisContext('(function(module, exports){' + code + '\n})', { filename: fullPath });
  fn(mod, mod.exports);
  return mod.exports;
}

const VLMath = loadVendorUmd(path.join('vendor', 'vl-math.js'));
let cachedServerKatex = null;
function getServerKatex() {
  if (!cachedServerKatex) {
    cachedServerKatex = loadVendorUmd(path.join('vendor', 'katex', 'katex.min.js'));
  }
  return cachedServerKatex;
}

export const {
  LATEX_BFNRT_COMMANDS,
  LATEX_BFNRT_RE,
  DISPLAY_ENV_RE,
  fixEscapes,
  texFix,
  scanMath,
  hasMath,
  stripMathDelims,
  isMixedOrMultiMath,
  hasUnclosedMathDelim,
  protectSvgMathLt,
} = VLMath;

export { VIEW_KINDS, SVG_VIEW_KINDS, WEB_RELATIONS, validateStructuredView };

export const MAX_SVG_BYTES = 30000;
export const CARD_MAX_VIEWBOX_WIDTH = 300;
export const CARD_SOFT_VIEWBOX_HEIGHT = 200; // answer-spec.md：高度尽量不超过 200，201–240 仅记 warning
export const CARD_MAX_VIEWBOX_HEIGHT = 240;  // 留出余量，超过 240 才报错触发修图
// 文字量统一按「字」计（countTextUnits）：每个汉字/假名/谚文算 1，每个拉丁词/数字串算 1，标点不计。
// 与 answer-spec.md 对齐：图内标签是短标签；steps 图「话写在图里」时每页一句短话包在 <g data-say>，不堆段落。
export const MAX_LABEL_UNITS = 16;          // 单个标签 <text>（不在 data-say 内）上限：短术语/短注，约一行
export const MAX_LABEL_TOTAL_UNITS = 120;   // 整图标签（不含 data-say 旁白）合计上限
export const MAX_SAY_UNITS_PER_STEP = 40;   // 每个 <g data-say> 组（一页的话）合计上限：一句短话，最多两句短句
// 兼容旧名（#26 引入）：现在都按「字」计
export const MAX_WORDS_PER_TEXT = MAX_LABEL_UNITS;
export const MAX_TOTAL_WORDS = MAX_LABEL_TOTAL_UNITS;
export const MIN_PRIMITIVE_RATIO = 0.25;
export const MIN_STRUCTURAL_TEXT_COUNT = 4;
export const HIGH_DENSITY_TEXT_WORDS = 40;

// 前后端单一来源的 SVG 安全白名单契约（经 render.mjs / serve.mjs 注入到 template.html 与 home.html）
export const SVG_POLICY = Object.freeze({
  // 禁用标签：包含既有 5 项 + iframe + DOMPurify 剥离或非受控 SMIL/复用标签
  forbidTags: Object.freeze([
    'style', 'image', 'foreignObject', 'a', 'script',
    'iframe', 'use', 'set', 'discard', 'mpath', 'animateMotion', 'animateColor',
  ]),
  // 受控 SMIL 动效标签
  smilTags: Object.freeze(['animate', 'animateTransform']),
  // DOMPurify 3.2.3 svg profile 额外放行标签（animateTransform 已在默认 profile 中）
  addTags: Object.freeze(['animate']),
  // 受控 SMIL 标签允许的属性白名单
  smilAttrs: Object.freeze([
    'attributeName', 'type', 'from', 'to', 'values', 'dur',
    'begin', 'repeatCount', 'keyTimes', 'calcMode', 'fill',
  ]),
  // DOMPurify 3.2.3 默认 SVG 属性集缺失、需要显式 ADD_ATTR 的受控 SMIL 属性
  addAttrs: Object.freeze(['from', 'to', 'calcMode']),
  // 受控 SMIL attributeName 仅允许视觉几何与样式属性，严禁 href/xlink:href/事件/外部请求
  allowedAttributeNames: Object.freeze([
    'opacity', 'fill-opacity', 'stroke-opacity', 'transform',
    'stroke-dashoffset', 'stroke-width',
    'cx', 'cy', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'r', 'rx', 'ry',
    'width', 'height', 'fill', 'stroke', 'd', 'points',
  ]),
  allowedTransformTypes: Object.freeze(['translate', 'scale', 'rotate', 'skewX', 'skewY']),
  allowedSmilFills: Object.freeze(['freeze', 'remove']),
  allowedCalcModes: Object.freeze(['discrete', 'linear', 'paced', 'spline']),
  allowedDataAnims: Object.freeze(['draw', 'slide', 'scale', 'rotate', 'pulse']),
  // 与 DOMPurify 3.2.3 (svg + svgFilters + addTags - forbidTags) 严格对齐的允许标签全集
  allowedTags: Object.freeze([
    'svg', 'g', 'defs', 'symbol', 'title', 'desc', 'metadata', 'switch', 'view',
    'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon',
    'text', 'tspan', 'textPath', 'tref',
    'clipPath', 'mask', 'pattern', 'marker',
    'linearGradient', 'radialGradient', 'stop',
    'filter', 'feBlend', 'feColorMatrix', 'feComponentTransfer', 'feComposite',
    'feConvolveMatrix', 'feDiffuseLighting', 'feDisplacementMap', 'feDistantLight',
    'feDropShadow', 'feFlood', 'feFuncA', 'feFuncB', 'feFuncG', 'feFuncR',
    'feGaussianBlur', 'feImage', 'feMerge', 'feMergeNode', 'feMorphology',
    'feOffset', 'fePointLight', 'feSpecularLighting', 'feSpotLight', 'feTile', 'feTurbulence',
    'altGlyph', 'altGlyphDef', 'altGlyphItem', 'font', 'glyph', 'glyphRef', 'hkern', 'vkern',
    'animate', 'animateTransform',
  ]),
  // 性能与渲染护栏：单张 SVG 最多 20 个 SMIL 动画节点，单次周期不低于 200ms (0.2s)
  maxSmilNodes: 20,
  minSmilDurMs: 200,
});

export const FORBIDDEN_SVG_TAGS = SVG_POLICY.forbidTags;
export const FORBIDDEN_SVG_TAG_SET = new Set(SVG_POLICY.forbidTags.map((t) => t.toLowerCase()));
export const ALLOWED_SVG_TAG_SET = new Set(SVG_POLICY.allowedTags.map((t) => t.toLowerCase()));
export const SMIL_TAG_SET = new Set(SVG_POLICY.smilTags.map((t) => t.toLowerCase()));
export const SMIL_ATTR_SET = new Set(SVG_POLICY.smilAttrs.map((a) => a.toLowerCase()));
export const ALLOWED_SMIL_ATTR_NAME_SET = new Set(SVG_POLICY.allowedAttributeNames.map((a) => a.toLowerCase()));
export const ALLOWED_TRANSFORM_TYPE_SET = new Set(SVG_POLICY.allowedTransformTypes.map((t) => t.toLowerCase()));
export const ALLOWED_SMIL_FILL_SET = new Set(SVG_POLICY.allowedSmilFills.map((f) => f.toLowerCase()));
export const ALLOWED_CALC_MODE_SET = new Set(SVG_POLICY.allowedCalcModes.map((c) => c.toLowerCase()));
export const ALLOWED_DATA_ANIM_SET = new Set(SVG_POLICY.allowedDataAnims.map((a) => a.toLowerCase()));
export const CONNECTOR_PRIMITIVE_TAGS = new Set(['line', 'polyline', 'path']);
export const NON_RECT_SHAPE_TAGS = new Set(['circle', 'ellipse', 'polygon']);
export const RECT_CONTAINER_TAGS = new Set(['rect']);
export const GEOMETRIC_PRIMITIVE_TAGS = new Set([
  ...RECT_CONTAINER_TAGS,
  ...NON_RECT_SHAPE_TAGS,
  ...CONNECTOR_PRIMITIVE_TAGS,
]);

export const QUALITY_GATES = Object.freeze([
  'json_format',
  'view_required',
  'view_schema',
  'svg_root_and_viewbox',
  'svg_size_limit',
  'svg_balanced_tags',
  'svg_forbidden_tags',
  'svg_step_parity',
  'svg_text_density',
  'svg_highlight_contrast',
  'svg_text_alignment',
  'svg_box_overlap',
  'svg_bar_scale',
  'math_syntax',
]);

export const QUALITY_GATE_HINTS = Object.freeze({
  json_format: '确保至少包含有效的 text 或 view JSON 对象。',
  view_required: '补充至少一个合法的 view 块（如 kind: "draw" 或 "steps"），不要退回纯文字回答。',
  view_schema: '检查 view 块的 kind 与对应必填字段（仅 draw/steps 支持 svg 字段）。',
  svg_root_and_viewbox: '补齐完整的 <svg viewBox="0 0 W H">…</svg>（width 与 height 须大于 0）。',
  svg_size_limit: '精简 SVG 体积至 30KB 以内。',
  svg_balanced_tags: '补齐所有未闭合或错配的 SVG 标签（例如 <g>…</g>）。',
  svg_forbidden_tags: '移除禁用标签（如 <style>/<script>/<foreignObject>/<image>/<a>/<iframe>/<use>）、外部引用与 on* 事件属性。',
  svg_step_parity: '确保 steps 至少有 2 步，且每步的 svg 或 data-step/data-say 页码与 steps 长度一致；data-step/data-say 仅允许用于 kind: "steps" 视图，静态 draw 视图禁止使用。前面画好的东西要一直留着，不要翻一页就消失。',
  svg_text_density: '精简图内 <text> 标签字数，避免纯文字矩形卡片网格，并补充连线/箭头或非矩形图元等结构编码。',
  svg_highlight_contrast: '文字容器必须使用合法语义色令牌并通过浅色与暗色双主题 WCAG 对比度（常规文字 ≥ 4.5:1，大号文字 ≥ 3.0:1）：严禁在带文字图形上使用硬编码色值（hex/rgb/rgba）、color-mix(...) 或渐变（url(#...)）；推荐底色为 var(--paper)/var(--sheet)/var(--code-bg)/var(--accent-soft)/var(--ok-soft) 配 var(--ink)，fill:var(--marker) 必须配 style="fill:var(--marker-ink)"，fill:var(--accent) 必须配 style="fill:var(--accent-ink)"，且 var(--marker-ink) 与 var(--accent-ink) 仅限用于对应的实心 --marker/--accent 底框内，严禁用于 --paper/--sheet/其他浅色底框或裸画布文字；--r-causes/--ok/--r-contrast/--err 仅限用于描边、箭头或文字本身，不可作实心文字框底色。',
  svg_text_alignment: '修正 SVG 文本对齐、换行坐标与静态文字重叠：位于 <rect> 等容器中心放置的标签必须显式写 text-anchor="middle"（SVG 默认 start，漏写会明显偏右甚至溢出容器右缘）；多行使用 <tspan dy="..."> 换行时必须显式写 x 与父 <text> 或首行对齐，严禁省略 x；箭头不要从字上穿过去，字挪到线旁边；同一步可见的文本行不要互相重叠，纵向行距建议不低于 1.5 * fontSize，或错开水平位置。',
  svg_box_overlap: '各有各的字的两个框互相压住了：挪开其中一个，中间至少留 8，和它相连的箭头、字一起挪；本来就要画成重叠的，把其中一个改成虚线框或半透明。',
  svg_bar_scale: '条的长短和标的数对不上：同一组的条都从 0 画起，长度按数字成比例；小到看不清的画 4–6 宽，数字标在条外面；没法按比例的，在图里写明「示意，不按比例」。',
  math_syntax: '修正 LaTeX 数学公式语法错误（检查未闭合花括号、未定义命令、公式内未转义 % 改写为 \\%，SVG 数学式内未转义 < 改写为 &lt;，且不要把单个公式拆分在多个 <tspan> 中）。',
});

export const SHAPE_RULE = '框不互相压住（套着的除外）；条长从 0 起按数字成比例，太小的画 4–6 宽，画不成比例就写明「示意，不按比例」。';

const SVG_QUALITY_GATES = Object.freeze(
  QUALITY_GATES.filter((g) => g.startsWith('svg_')),
);
const VIEW_QUALITY_GATES = Object.freeze(
  QUALITY_GATES.filter((g) => g === 'view_schema' || g === 'math_syntax' || g.startsWith('svg_')),
);

export function createGateMap(defaultValue = true, gateList = QUALITY_GATES) {
  const gates = {};
  for (const g of gateList) gates[g] = defaultValue;
  return gates;
}
const str = (v) => typeof v === 'string' && v.trim().length > 0;
const arr = (v) => (Array.isArray(v) ? v : []);
const clipMath = (s, n = 60) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n) + '…' : t;
};

function hasUnescapedPercent(tex) {
  for (let i = 0; i < tex.length; i++) {
    if (tex[i] !== '%') continue;
    let bs = 0;
    for (let k = i - 1; k >= 0 && tex[k] === '\\'; k--) bs++;
    if ((bs & 1) === 0) return true;
  }
  return false;
}

function decodeSvgXmlEntities(s) {
  return String(s == null ? '' : s)
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : _;
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const cp = parseInt(dec, 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : _;
    })
    .replace(/&amp;/gi, '&');
}

// 校验单条纯 LaTeX 数学表达式（不含外层定界符）
export function validateMathExpression(tex, opts = {}) {
  const { displayMode = false, where = '公式' } = opts;
  const src = texFix(String(tex == null ? '' : tex)).trim();
  if (!src) return { ok: true, error: null };
  if (hasUnescapedPercent(src)) {
    return {
      ok: false,
      error: `${where}：数学公式「${clipMath(src)}」包含未转义的 %（LaTeX 中 % 会注释掉后续内容），请改写为 \\%`,
    };
  }
  const effectiveDisplay = Boolean(displayMode) || DISPLAY_ENV_RE.test(src);
  try {
    getServerKatex().renderToString(src, {
      throwOnError: true,
      displayMode: effectiveDisplay,
      output: 'html',
      strict: (code) => (code === 'unicodeTextInMathMode' || code === 'newLineInDisplayMode' ? 'ignore' : 'error'),
    });
    return { ok: true, error: null };
  } catch (err) {
    const detail = String(err && err.message || err).replace(/^KaTeX parse error:\s*/i, '').slice(0, 160);
    return {
      ok: false,
      error: `${where}：LaTeX 公式语法错误「${clipMath(src)}」（${detail}）`,
    };
  }
}

// 校验包含 $...$/$$...$$/\(...\)/\[...\] 的文本字段
export function validateMathText(text, opts = {}) {
  const { where = '文本', preserveCode = true, allowDisplay = true } = opts;
  const raw = String(text == null ? '' : text);
  if (!raw || (raw.indexOf('$') < 0 && raw.indexOf('\\(') < 0 && raw.indexOf('\\[') < 0 && raw.indexOf('\\begin{') < 0)) {
    return { ok: true, errors: [] };
  }
  const errors = [];
  const tokens = scanMath(raw, { preserveCode });
  for (const tk of tokens) {
    if (tk.type !== 'math') continue;
    const r = validateMathExpression(tk.tex, {
      displayMode: allowDisplay && tk.display,
      where,
    });
    if (!r.ok) errors.push(r.error);
  }
  return { ok: errors.length === 0, errors };
}

// 校验 SVG <text>/<tspan> 中的数学公式、未转义 < 与跨 <tspan> 拆分的孤立定界符
export function validateSvgMath(svg, opts = {}) {
  const { where = 'SVG' } = opts;
  const src = String(svg == null ? '' : svg);
  if (!src || (src.indexOf('<text') < 0 && src.indexOf('<TEXT') < 0)) {
    return { ok: true, errors: [] };
  }
  const errors = [];
  const textRe = /<text\b[^>]*>([\s\S]*?)<\/text>/gi;
  let m;
  while ((m = textRe.exec(src)) !== null) {
    const inner = m[1];
    if (!inner || (inner.indexOf('$') < 0 && inner.indexOf('\\(') < 0 && inner.indexOf('\\[') < 0 && inner.indexOf('\\begin{') < 0)) {
      continue;
    }
    // 1. 按 <tspan>/<textPath>/<tref> 切分，保留原始段检测未转义 < 与跨 tspan 拆分
    const parts = inner.split(/(<\/?(?:tspan|textPath|tref)\b[^>]*>)/i);
    const rawTextSegs = [];
    for (let i = 0; i < parts.length; i += 2) {
      if (parts[i]) rawTextSegs.push(parts[i]);
    }
    for (const seg of rawTextSegs) {
      if (seg.indexOf('<') < 0) continue;
      const segTokens = scanMath(seg, { preserveCode: false });
      for (const tk of segTokens) {
        if (tk.type === 'math' && tk.raw.indexOf('<') >= 0) {
          errors.push(`${where}：SVG 数学公式「${clipMath(tk.raw)}」包含未转义的小于号 <，会被 DOMPurify 截断，请改写为 &lt;`);
        }
      }
    }
    const decodedSegs = rawTextSegs.map((seg) => decodeSvgXmlEntities(seg));
    const combined = decodedSegs.join('');
    if (decodedSegs.length > 1 && hasMath(combined, { preserveCode: false })) {
      const hasSplitDelim = decodedSegs.some((seg) => hasUnclosedMathDelim(seg));
      if (hasSplitDelim) {
        errors.push(`${where}：SVG <text> 中的数学公式被拆分在多个 <tspan> 内（含孤立的 $ 定界符），请将完整公式写在同一个 <text> 或单个 <tspan> 中`);
      }
    }
    const mr = validateMathText(combined, { where, preserveCode: false, allowDisplay: false });
    if (!mr.ok) errors.push(...mr.errors);
  }
  return { ok: errors.length === 0, errors };
}

function validateStructuredViewMath(b, where) {
  const errors = [];
  const checkText = (v, field) => {
    if (typeof v !== 'string' || !v) return;
    const r = validateMathText(v, { where: `${where}.${field}`, preserveCode: false, allowDisplay: false });
    if (!r.ok) errors.push(...r.errors);
  };
  if (typeof b.title === 'string') checkText(b.title, 'title');
  const k = b.kind;
  if (k === 'formula') {
    if (typeof b.tex === 'string' && b.tex.trim()) {
      if (isMixedOrMultiMath(b.tex)) {
        const r = validateMathText(b.tex, { where: `${where}.tex`, preserveCode: false, allowDisplay: true });
        if (!r.ok) errors.push(...r.errors);
      } else {
        const r = validateMathExpression(stripMathDelims(b.tex), { displayMode: true, where: `${where}.tex` });
        if (!r.ok) errors.push(r.error);
      }
    }
    for (let i = 0; i < arr(b.parts).length; i++) {
      const p = b.parts[i];
      if (!p || typeof p !== 'object') continue;
      if (typeof p.sym === 'string' && p.sym.trim()) {
        if (isMixedOrMultiMath(p.sym)) {
          const r = validateMathText(p.sym, { where: `${where}.parts[${i}].sym`, preserveCode: false, allowDisplay: false });
          if (!r.ok) errors.push(...r.errors);
        } else {
          const r = validateMathExpression(stripMathDelims(p.sym), { displayMode: false, where: `${where}.parts[${i}].sym` });
          if (!r.ok) errors.push(r.error);
        }
      }
      checkText(p.means, `parts[${i}].means`);
    }
    checkText(b.read, 'read');
  } else if (k === 'tree') {
    const walk = (node, p, depth) => {
      if (!node || typeof node !== 'object' || depth > 12) return;
      checkText(node.name, `${p}.name`);
      checkText(node.note, `${p}.note`);
      arr(node.children).forEach((c, i) => walk(c, `${p}.children[${i}]`, depth + 1));
    };
    walk(b.root, 'root', 0);
  } else if (k === 'web') {
    if (b.center && typeof b.center === 'object') {
      checkText(b.center.name, 'center.name');
      checkText(b.center.note, 'center.note');
    }
    arr(b.links).forEach((l, i) => {
      if (!l || typeof l !== 'object') return;
      checkText(l.name, `links[${i}].name`);
      checkText(l.note, `links[${i}].note`);
    });
  } else if (k === 'flow') {
    arr(b.actors).forEach((a, i) => { if (a && typeof a === 'object') checkText(a.name, `actors[${i}].name`); });
    arr(b.steps).forEach((s, i) => {
      if (!s || typeof s !== 'object') return;
      checkText(s.title, `steps[${i}].title`);
      checkText(s.body, `steps[${i}].body`);
    });
  } else if (k === 'compare') {
    arr(b.items).forEach((it, i) => { if (it && typeof it === 'object') checkText(it.name, `items[${i}].name`); });
    arr(b.rows).forEach((r, i) => {
      if (!r || typeof r !== 'object') return;
      checkText(r.aspect, `rows[${i}].aspect`);
      arr(r.values).forEach((val, j) => checkText(val, `rows[${i}].values[${j}]`));
    });
    checkText(b.bottom, 'bottom');
  } else if (k === 'cause') {
    arr(b.chain).forEach((c, i) => { if (c && typeof c === 'object') checkText(c.text, `chain[${i}].text`); });
    checkText(b.flip, 'flip');
  } else if (k === 'analogy') {
    checkText(b.source, 'source');
    arr(b.pairs).forEach((p, i) => {
      if (!p || typeof p !== 'object') return;
      checkText(p.real, `pairs[${i}].real`);
      checkText(p.like, `pairs[${i}].like`);
    });
    checkText(b.breaks, 'breaks');
  } else if (k === 'layers') {
    checkText(b.label, 'label');
    arr(b.layers).forEach((l, i) => {
      if (!l || typeof l !== 'object') return;
      checkText(l.name, `layers[${i}].name`);
      checkText(l.note, `layers[${i}].note`);
    });
  } else if (k === 'instance') {
    // 注意：v.code 为代码片段，不渲染数学公式，不参与公式校验
    arr(b.marks).forEach((mk, i) => { if (mk && typeof mk === 'object') checkText(mk.note, `marks[${i}].note`); });
    arr(b.rows).forEach((r, i) => {
      if (!r || typeof r !== 'object') return;
      checkText(r.label, `rows[${i}].label`);
      checkText(r.value, `rows[${i}].value`);
    });
  } else if (k === 'timeline') {
    arr(b.events).forEach((ev, i) => {
      if (!ev || typeof ev !== 'object') return;
      checkText(ev.when, `events[${i}].when`);
      checkText(ev.what, `events[${i}].what`);
      checkText(ev.note, `events[${i}].note`);
    });
  } else if (k === 'scale') {
    arr(b.items).forEach((it, i) => {
      if (!it || typeof it !== 'object') return;
      checkText(it.name, `items[${i}].name`);
      checkText(it.label, `items[${i}].label`);
    });
  }
  return { ok: errors.length === 0, errors };
}

// 校验任意单个块（text / fold / view）内的数学公式语法
export function validateBlockMath(b, opts = {}) {
  const { where = '块' } = opts;
  if (!b || typeof b !== 'object') return { ok: true, errors: [] };
  const errors = [];
  if (b.t === 'text') {
    const r = validateMathText(b.md, { where: `${where}(text.md)`, preserveCode: true, allowDisplay: true });
    if (!r.ok) errors.push(...r.errors);
  } else if (b.t === 'fold') {
    const rt = validateMathText(b.title, { where: `${where}(fold.title)`, preserveCode: false, allowDisplay: false });
    if (!rt.ok) errors.push(...rt.errors);
    const rm = validateMathText(b.md, { where: `${where}(fold.md)`, preserveCode: true, allowDisplay: true });
    if (!rm.ok) errors.push(...rm.errors);
  } else if (b.t === 'view') {
    if (b.kind === 'draw') {
      if (typeof b.title === 'string') {
        const rt = validateMathText(b.title, { where: `${where}(draw.title)`, preserveCode: false, allowDisplay: false });
        if (!rt.ok) errors.push(...rt.errors);
      }
      const rs = validateSvgMath(b.svg, { where: `${where}(draw)` });
      if (!rs.ok) errors.push(...rs.errors);
    } else if (b.kind === 'steps') {
      if (typeof b.title === 'string') {
        const rt = validateMathText(b.title, { where: `${where}(steps.title)`, preserveCode: false, allowDisplay: false });
        if (!rt.ok) errors.push(...rt.errors);
      }
      if (typeof b.svg === 'string') {
        const rs = validateSvgMath(b.svg, { where: `${where}(steps)` });
        if (!rs.ok) errors.push(...rs.errors);
      }
      arr(b.steps).forEach((s, i) => {
        if (!s || typeof s !== 'object') return;
        if (typeof s.md === 'string') {
          const rm = validateMathText(s.md, { where: `${where}(steps[${i}].md)`, preserveCode: true, allowDisplay: true });
          if (!rm.ok) errors.push(...rm.errors);
        }
        if (typeof s.svg === 'string') {
          const rs = validateSvgMath(s.svg, { where: `${where}(steps[${i}].svg)` });
          if (!rs.ok) errors.push(...rs.errors);
        }
      });
    } else if (VIEW_KINDS.includes(b.kind)) {
      const rs = validateStructuredViewMath(b, `${where}(${b.kind})`);
      if (!rs.ok) errors.push(...rs.errors);
    }
  }
  return { ok: errors.length === 0, errors };
}

// 检查 JSON 块之外的区间是否残留非空白文本（忽略纯空白与可选 Markdown 代码围栏标记）
export function hasNonFenceResidual(segment) {
  if (!segment) return false;
  const cleaned = segment
    .split(/\r?\n/)
    .filter((line) => !/^[ \t]*```[a-zA-Z0-9_-]*[ \t]*$/.test(line))
    .join('')
    .trim();
  return cleaned.length > 0;
}

// 按大括号切出回答里的每个 JSON 对象，并拦截块外非空白残余文本
export function parseAnswerObjects(text) {
  const src = String(text ?? '');
  if (!src.trim()) {
    return { ok: false, objs: [], error: '模型没有回答任何内容', errors: ['模型没有回答任何内容'] };
  }
  const objs = [];
  let depth = 0;
  let start = -1;
  let lastEnd = 0;
  let inStr = false;
  let escp = false;
  let n = 0;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inStr) {
      if (escp) escp = false;
      else if (ch === '\\') escp = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { if (depth > 0) inStr = true; continue; }
    if (ch === '{') {
      if (depth === 0) {
        if (hasNonFenceResidual(src.slice(lastEnd, i))) {
          const msg = 'JSON 块外存在非空白残余文本，回答格式被破坏或混入了普通文本';
          return { ok: false, objs, error: msg, errors: [msg] };
        }
        start = i;
      }
      depth++;
    } else if (ch === '}' && depth > 0) {
      depth--;
      if (depth === 0) {
        n++;
        const seg = src.slice(start, i + 1);
        let o;
        try {
          o = JSON.parse(fixEscapes(seg));
        } catch {
          try {
            o = JSON.parse(seg);
          } catch (e) {
            const msg = `第 ${n} 个 JSON 对象解析不了（${String(e.message).slice(0, 80)}），多半是图里 SVG 的引号没转义`;
            return { ok: false, objs, error: msg, errors: [msg] };
          }
        }
        if (!o || typeof o !== 'object' || Array.isArray(o)) {
          const msg = `第 ${n} 项不是 JSON 对象`;
          return { ok: false, objs, error: msg, errors: [msg] };
        }
        objs.push(o);
        lastEnd = i + 1;
        start = -1;
      }
    }
  }
  if (depth > 0) {
    const msg = '最后一个 JSON 对象没写完（大括号没闭合），回答可能被截断了';
    return { ok: false, objs, error: msg, errors: [msg] };
  }
  if (!objs.length) {
    const msg = '回答里没有一行 JSON（要照回答格式一行一个 JSON 对象）';
    return { ok: false, objs, error: msg, errors: [msg] };
  }
  if (hasNonFenceResidual(src.slice(lastEnd))) {
    const msg = 'JSON 块外存在非空白残余文本，回答格式被破坏或混入了普通文本';
    return { ok: false, objs, error: msg, errors: [msg] };
  }
  return { ok: true, objs, error: null, errors: [] };
}

const SVG_UNESCAPED_LT_MSG = 'SVG 文本包含未转义的小于号 <，会被 DOMPurify 截断，请改写为 &lt;';

const XML_TAG_NAME_RE = /^[A-Za-z_][\w:.-]*/;
const XML_ATTR_NAME_RE = /^[A-Za-z_:][\w:.-]*/;

function isXmlSpace(ch) {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
}

function recoverTagEnd(svg, pos) {
  const nextGt = svg.indexOf('>', pos);
  const nextLt = svg.indexOf('<', pos);
  if (nextGt !== -1 && (nextLt === -1 || nextGt < nextLt)) return nextGt + 1;
  if (nextLt !== -1) return nextLt;
  return svg.length;
}

function hasLtBeforeGt(svg, pos) {
  const nextLt = svg.indexOf('<', pos);
  if (nextLt === -1) return false;
  const nextGt = svg.indexOf('>', pos);
  return nextGt === -1 || nextLt < nextGt;
}

function scanXmlAttrValue(src, valStart, end, quote, tagLabel, attrName) {
  let j = valStart;
  while (j < end && src[j] !== quote && src[j] !== '<') j++;
  if (j >= end) {
    return {
      ok: false,
      message: `SVG ${tagLabel}标签属性 '${attrName}' 引号未闭合`,
      recoverPos: recoverTagEnd(src, valStart),
    };
  }
  if (src[j] === '<') {
    const gtBeforeLt = src.indexOf('>', valStart);
    const hasGtBeforeLt = gtBeforeLt !== -1 && gtBeforeLt < j;
    const nextQ = src.indexOf(quote, j + 1);
    const nextLtAfter = src.indexOf('<', j + 1);
    const nextGtAfter = src.indexOf('>', j + 1);
    const closedAfterLt = !hasGtBeforeLt
      && nextQ !== -1
      && nextQ < end
      && (nextLtAfter === -1 || nextQ < nextLtAfter)
      && (nextGtAfter === -1 || nextQ < nextGtAfter)
      && !src.slice(j + 1, nextQ).includes('=');
    return {
      ok: false,
      message: closedAfterLt
        ? `SVG ${tagLabel}标签属性 '${attrName}' 的值包含非法字符 '<'`
        : `SVG ${tagLabel}标签属性 '${attrName}' 引号未闭合或包含非法字符 '<'`,
      recoverPos: closedAfterLt ? recoverTagEnd(src, nextQ + 1) : recoverTagEnd(src, valStart),
    };
  }
  return { ok: true, value: src.slice(valStart, j), nextIndex: j + 1 };
}

// 按 XML 1.0 词法规则严格扫描属性序列；供 tokenizeSvg 与 parseSvgAttributes 共用
function scanXmlAttributes(src, start, end, { tagName = '', requireLeadingSpace = false, allowTagClose = false } = {}) {
  const attrs = [];
  const seenAttrs = new Set();
  const tagLabel = tagName ? `<${tagName}> ` : '';
  let j = start;
  let needSpace = requireLeadingSpace;

  while (j < end) {
    const wsStart = j;
    while (j < end && isXmlSpace(src[j])) j++;
    const hadSpace = j > wsStart;

    if (j >= end) {
      if (allowTagClose) {
        return { ok: false, kind: 'error', message: `SVG ${tagLabel}标签存在未闭合的尖括号`, recoverPos: end, attrs };
      }
      return { ok: true, attrs, selfClose: false, attrsEnd: wsStart, nextIndex: end };
    }

    const ch = src[j];
    if (allowTagClose && ch === '>') {
      return { ok: true, attrs, selfClose: false, attrsEnd: wsStart, nextIndex: j + 1 };
    }
    if (allowTagClose && ch === '/') {
      if (j + 1 < end && src[j + 1] === '>') {
        return { ok: true, attrs, selfClose: true, attrsEnd: wsStart, nextIndex: j + 2 };
      }
      return {
        ok: false,
        kind: 'error',
        message: `SVG ${tagLabel}标签自闭合写法错误：'/' 后必须紧跟 '>'`,
        recoverPos: recoverTagEnd(src, j),
        attrs,
      };
    }
    if (allowTagClose && ch === '<') {
      if (attrs.length === 0) {
        return { ok: false, kind: 'unescaped_lt', nextIndex: j, attrs };
      }
      return {
        ok: false,
        kind: 'error',
        message: `SVG ${tagLabel}标签未闭合，遇到意外的 '<'`,
        recoverPos: j,
        attrs,
      };
    }

    if (needSpace && !hadSpace) {
      if (allowTagClose && attrs.length === 0 && hasLtBeforeGt(src, j)) {
        return { ok: false, kind: 'unescaped_lt', nextIndex: src.indexOf('<', j), attrs };
      }
      const msg = attrs.length === 0
        ? `SVG ${tagLabel}标签名后出现非法字符 '${ch}'`
        : /^[A-Za-z_:]/.test(ch)
          ? `SVG ${tagLabel}标签属性之间缺少空白分隔`
          : `SVG ${tagLabel}标签属性格式错误：属性值后出现非法字符 '${ch}'（疑似嵌套同类型引号或缺少空白）`;
      return { ok: false, kind: 'error', message: msg, recoverPos: recoverTagEnd(src, j), attrs };
    }

    const nameMatch = XML_ATTR_NAME_RE.exec(src.slice(j, end));
    if (!nameMatch) {
      if (allowTagClose && attrs.length === 0 && hasLtBeforeGt(src, j)) {
        return { ok: false, kind: 'unescaped_lt', nextIndex: src.indexOf('<', j), attrs };
      }
      return {
        ok: false,
        kind: 'error',
        message: `SVG ${tagLabel}标签属性名非法，意外字符 '${ch}'`,
        recoverPos: recoverTagEnd(src, j),
        attrs,
      };
    }
    const attrName = nameMatch[0];
    j += attrName.length;
    if (seenAttrs.has(attrName)) {
      return {
        ok: false,
        kind: 'error',
        message: `SVG ${tagLabel}标签重复声明属性 '${attrName}'`,
        recoverPos: recoverTagEnd(src, j),
        attrs,
      };
    }
    seenAttrs.add(attrName);

    while (j < end && isXmlSpace(src[j])) j++;
    if (j >= end || src[j] !== '=') {
      if (allowTagClose && attrs.length === 0 && hasLtBeforeGt(src, j)) {
        return { ok: false, kind: 'unescaped_lt', nextIndex: src.indexOf('<', j), attrs };
      }
      return {
        ok: false,
        kind: 'error',
        message: `SVG ${tagLabel}标签属性 '${attrName}' 缺少 '='`,
        recoverPos: recoverTagEnd(src, j),
        attrs,
      };
    }
    j++;

    while (j < end && isXmlSpace(src[j])) j++;
    const quote = j < end ? src[j] : '';
    if (quote !== '"' && quote !== "'") {
      if (allowTagClose && attrs.length === 0 && hasLtBeforeGt(src, j)) {
        return { ok: false, kind: 'unescaped_lt', nextIndex: src.indexOf('<', j), attrs };
      }
      return {
        ok: false,
        kind: 'error',
        message: `SVG ${tagLabel}标签属性 '${attrName}' 的值必须使用成对单引号或双引号包裹`,
        recoverPos: recoverTagEnd(src, j),
        attrs,
      };
    }
    const valRes = scanXmlAttrValue(src, j + 1, end, quote, tagLabel, attrName);
    if (!valRes.ok) {
      return { ok: false, kind: 'error', message: valRes.message, recoverPos: valRes.recoverPos, attrs };
    }

    attrs.push({ name: attrName, lower: attrName.toLowerCase(), value: valRes.value });
    j = valRes.nextIndex;
    needSpace = true;
  }

  if (allowTagClose) {
    return { ok: false, kind: 'error', message: `SVG ${tagLabel}标签存在未闭合的尖括号`, recoverPos: end, attrs };
  }
  return { ok: true, attrs, selfClose: false, attrsEnd: end, nextIndex: end };
}

function scanSvgStartTag(svg, lt) {
  const nameMatch = XML_TAG_NAME_RE.exec(svg.slice(lt + 1));
  if (!nameMatch) {
    return {
      kind: 'error',
      message: `SVG 开始标签格式错误：<${svg.slice(lt + 1, lt + 41)}>`,
      nextIndex: recoverTagEnd(svg, lt + 1),
    };
  }
  const tag = nameMatch[0];
  const attrsStart = lt + 1 + tag.length;
  const res = scanXmlAttributes(svg, attrsStart, svg.length, {
    tagName: tag,
    requireLeadingSpace: true,
    allowTagClose: true,
  });
  if (!res.ok) {
    if (res.kind === 'unescaped_lt') {
      return { kind: 'unescaped_lt', nextIndex: res.nextIndex };
    }
    return { kind: 'error', message: res.message, nextIndex: res.recoverPos };
  }
  return {
    kind: 'tag',
    token: {
      type: res.selfClose ? 'self' : 'open',
      tag,
      lower: tag.toLowerCase(),
      attrs: svg.slice(attrsStart, res.attrsEnd),
      parsedAttrs: res.attrs,
      start: lt,
      end: res.nextIndex,
    },
    nextIndex: res.nextIndex,
  };
}

// 解析 SVG 标签流（跳过注释、CDATA、处理指令，按 XML 1.0 严格校验开始标签与属性）
function tokenizeSvg(svg) {
  const tokens = [];
  let i = 0;
  const len = svg.length;
  while (i < len) {
    const lt = svg.indexOf('<', i);
    if (lt === -1) break;
    if (svg.startsWith('<!--', lt)) {
      const end = svg.indexOf('-->', lt + 4);
      if (end === -1) { tokens.push({ type: 'error', message: 'SVG 注释未闭合' }); break; }
      i = end + 3;
      continue;
    }
    if (svg.startsWith('<![CDATA[', lt)) {
      const end = svg.indexOf(']]>', lt + 9);
      if (end === -1) { tokens.push({ type: 'error', message: 'SVG CDATA 未闭合' }); break; }
      i = end + 3;
      continue;
    }
    if (svg.startsWith('<?', lt)) {
      const end = svg.indexOf('?>', lt + 2);
      if (end === -1) { tokens.push({ type: 'error', message: 'XML 声明未闭合' }); break; }
      i = end + 2;
      continue;
    }
    if (svg.startsWith('<!', lt)) {
      const end = svg.indexOf('>', lt + 2);
      if (end === -1) { tokens.push({ type: 'error', message: 'SVG 声明未闭合' }); break; }
      i = end + 1;
      continue;
    }
    // 仅当 '<' 紧跟合法标签名首字符（[A-Za-z_]）或闭合前缀 '/' 时才进入标签扫描；
    // 其余情况（空白、数字、运算符或行尾）按文本未转义小于号隔离，不吞掉后续闭合标签。
    const nextCh = svg[lt + 1] || '';
    if (!nextCh || !/[A-Za-z_/]/.test(nextCh)) {
      tokens.push({ type: 'unescaped_lt', pos: lt, message: SVG_UNESCAPED_LT_MSG });
      i = lt + 1;
      continue;
    }
    if (nextCh === '/') {
      const nextGt = svg.indexOf('>', lt + 2);
      const nextLt = svg.indexOf('<', lt + 2);
      if (nextLt !== -1 && (nextGt === -1 || nextLt < nextGt)) {
        tokens.push({ type: 'unescaped_lt', pos: lt, message: SVG_UNESCAPED_LT_MSG });
        i = nextLt;
        continue;
      }
      if (nextGt === -1) {
        tokens.push({ type: 'error', message: 'SVG 存在未闭合的标签尖括号' });
        break;
      }
      const raw = svg.slice(lt + 1, nextGt).trim();
      i = nextGt + 1;
      const m = /^\/\s*([A-Za-z_][\w:.-]*)\s*$/.exec(raw);
      if (!m) { tokens.push({ type: 'error', message: `SVG 结束标签格式错误：<${raw}>` }); continue; }
      tokens.push({ type: 'close', tag: m[1], lower: m[1].toLowerCase(), start: lt, end: nextGt + 1 });
      continue;
    }
    const scanned = scanSvgStartTag(svg, lt);
    if (scanned.kind === 'unescaped_lt') {
      tokens.push({ type: 'unescaped_lt', pos: lt, message: SVG_UNESCAPED_LT_MSG });
    } else if (scanned.kind === 'error') {
      tokens.push({ type: 'error', message: scanned.message });
    } else {
      tokens.push(scanned.token);
    }
    i = scanned.nextIndex;
  }
  return tokens;
}

// 统计一段 SVG <text> 的词数：英文按词计，中文每 2 个字折算约 1 个词
export function countTextWords(rawText) {
  const plain = String(rawText ?? '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&(?:amp|lt|gt|quot|#39|#\d+|#x[0-9a-f]+);/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!plain) return 0;
  const cjk = (plain.match(/[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]/g) || []).length;
  const withoutCjk = plain.replace(/[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]/g, ' ').trim();
  const latinWords = withoutCjk ? withoutCjk.split(/[\s,.;:!?()[\]{}"'\/\\]+/).filter(Boolean).length : 0;
  return latinWords + Math.ceil(cjk / 2);
}

// 统计一段 SVG <text> 的「字」数：CJK 字符逐字计，拉丁词/数字串按词计，标点（含全角标点）不计；
// 对 $...$ 等 LaTeX 数学片段剥离宏命令与环境包裹后再按实际视觉信息量计字。
const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]/g;

function countPlainTextUnits(text) {
  if (!text) return 0;
  const cjk = (text.match(CJK_CHAR_RE) || []).length;
  const rest = text.replace(CJK_CHAR_RE, ' ');
  const latin = rest.split(/[^\p{L}\p{N}_+#'’.-]+/u).filter((t) => /[\p{L}\p{N}]/u.test(t)).length;
  return cjk + latin;
}

function countMathTextUnits(tex) {
  if (!String(tex ?? '').trim()) return 0;
  const stripped = String(tex)
    .replace(/\\(?:begin|end)\s*\{[^}]*\}/g, ' ')
    .replace(/\\[A-Za-z]+/g, ' ')
    .replace(/\\[^A-Za-z]/g, ' ');
  const cjk = (stripped.match(CJK_CHAR_RE) || []).length;
  const rest = stripped.replace(CJK_CHAR_RE, ' ');
  const tokens = rest.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  let multiWords = 0;
  let shortTokens = 0;
  for (const t of tokens) {
    if (t.length === 1 || /^\p{N}+$/u.test(t)) {
      shortTokens++;
    } else {
      multiWords++;
    }
  }
  return Math.max(1, cjk + multiWords + Math.ceil(shortTokens / 2));
}

export function countTextUnits(rawText) {
  const plain = String(rawText ?? '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&(?:amp|lt|gt|quot|apos|#39|#\d+|#x[0-9a-f]+);/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!plain) return 0;
  const tokens = scanMath(plain, { preserveCode: false });
  let total = 0;
  for (const tok of tokens) {
    total += tok.type === 'math' ? countMathTextUnits(tok.tex) : countPlainTextUnits(tok.raw);
  }
  return total;
}

// 解析 viewBox="minX minY width height"
export function parseViewBox(svg) {
  const m = /<svg\b[^>]*\bviewBox\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(String(svg ?? ''));
  if (!m) return null;
  const raw = (m[1] ?? m[2] ?? '').trim();
  const parts = raw.split(/[\s,]+/).map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return null;
  const [minX, minY, width, height] = parts;
  if (width <= 0 || height <= 0) return null;
  return { minX, minY, width, height };
}

// 去掉 SVG 前的 BOM、XML 声明、注释和 DOCTYPE（与 serve.mjs 的 stripSvgProlog 同步，#7 引入：
// 模型有时会在 <svg> 前带这些，判完整前要先去掉，否则根元素门禁会误判）。
function stripSvgProlog(src) {
  let s = String(src || '').replace(/^\uFEFF/, '');
  for (;;) {
    const next = s.replace(/^\s*(?:<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE(?:\s+[^[>]*\[[\s\S]*?\]|[^>]*)>)\s*/i, '');
    if (next === s) break;
    s = next;
  }
  return s.trim();
}

// 解析 SVG 属性中的数值（支持可选 px 单位、相对 viewBox 的百分比，以及可选 em 单位）
function parseSvgNumberAttr(attrs, name, defaultVal = null, percentBase = null, emBase = null) {
  const re = new RegExp(`(?:^|[\\s/])${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i');
  const m = re.exec(attrs);
  if (!m) return defaultVal;
  const raw = (m[1] ?? m[2] ?? '').trim();
  const pct = /^([+-]?(?:\d+\.?\d*|\.\d+))%$/.exec(raw);
  if (pct && Number.isFinite(percentBase)) {
    const val = (Number(pct[1]) / 100) * percentBase;
    return Number.isFinite(val) ? val : defaultVal;
  }
  const em = /^([+-]?(?:\d+\.?\d*|\.\d+))em$/i.exec(raw);
  if (em && Number.isFinite(emBase)) {
    const val = Number(em[1]) * emBase;
    return Number.isFinite(val) ? val : defaultVal;
  }
  const num = /^([+-]?(?:\d+\.?\d*|\.\d+))(?:px)?$/i.exec(raw);
  if (!num) return defaultVal;
  const val = Number(num[1]);
  return Number.isFinite(val) ? val : defaultVal;
}

// 解析 font-size（用于 <text>/<tspan> 的 em 单位偏移换算，默认 14）
function parseFontSize(attrs, fallback = 14) {
  const styleMatch = /\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
  if (styleMatch) {
    const rawStyle = styleMatch[1] ?? styleMatch[2] ?? '';
    for (const decl of rawStyle.split(';')) {
      const colon = decl.indexOf(':');
      if (colon === -1) continue;
      if (decl.slice(0, colon).trim().toLowerCase() === 'font-size') {
        const m = /^([+-]?(?:\d+\.?\d*|\.\d+))(?:px)?$/i.exec(decl.slice(colon + 1).trim());
        if (m) {
          const val = Number(m[1]);
          if (Number.isFinite(val) && val > 0) return val;
        }
      }
    }
  }
  const attrVal = parseSvgNumberAttr(attrs, 'font-size', null);
  return attrVal != null && attrVal > 0 ? attrVal : fallback;
}

// 解析 font-weight 是否为粗体（bold/bolder 或数值 >= 700，用于 WCAG 大号文字判定）
function parseFontWeightBold(attrs, fallback = false) {
  const checkVal = (raw) => {
    const s = String(raw ?? '').replace(/\s*!important\s*$/i, '').trim().toLowerCase();
    if (!s) return null;
    if (s === 'bold' || s === 'bolder') return true;
    if (s === 'normal' || s === 'lighter') return false;
    const n = Number(s);
    if (Number.isFinite(n)) return n >= 700;
    return null;
  };
  const styleMatch = /\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
  if (styleMatch) {
    const rawStyle = styleMatch[1] ?? styleMatch[2] ?? '';
    for (const decl of rawStyle.split(';')) {
      const colon = decl.indexOf(':');
      if (colon === -1) continue;
      if (decl.slice(0, colon).trim().toLowerCase() === 'font-weight') {
        const res = checkVal(decl.slice(colon + 1));
        if (res !== null) return res;
      }
    }
  }
  const attrMatch = /\bfont-weight\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
  if (attrMatch) {
    const res = checkVal(attrMatch[1] ?? attrMatch[2] ?? '');
    if (res !== null) return res;
  }
  return fallback;
}

const IDENTITY_MATRIX = Object.freeze([1, 0, 0, 1, 0, 0]);

function multiplyMatrix(m1, m2) {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

function applyMatrix(m, x, y) {
  return {
    x: m[0] * x + m[2] * y + m[4],
    y: m[1] * x + m[3] * y + m[5],
  };
}

function invertMatrix(m) {
  const det = m[0] * m[3] - m[1] * m[2];
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return null;
  const invDet = 1 / det;
  return [
    m[3] * invDet,
    -m[1] * invDet,
    -m[2] * invDet,
    m[0] * invDet,
    (m[2] * m[5] - m[3] * m[4]) * invDet,
    (m[1] * m[4] - m[0] * m[5]) * invDet,
  ];
}

// 解析完整 2D SVG transform 属性（支持 translate / matrix / scale / rotate / skewX / skewY）
// 遇到无法静态求值的未知变换函数或语法错误时标记 unparseable: true
function parseSvgTransformMatrix(attrs) {
  const m = /\btransform\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
  if (!m) return { matrix: IDENTITY_MATRIX, unparseable: false };
  const raw = (m[1] ?? m[2] ?? '').trim();
  if (!raw) return { matrix: IDENTITY_MATRIX, unparseable: false };

  let cur = IDENTITY_MATRIX;
  const fnRe = /([a-zA-Z]+)\s*\(([^)]*)\)/g;
  let lastIndex = 0;
  let match;
  let matchedAny = false;
  while ((match = fnRe.exec(raw)) !== null) {
    const gap = raw.slice(lastIndex, match.index).replace(/[\s,]+/g, '');
    if (gap.length > 0) return { matrix: cur, unparseable: true };
    lastIndex = fnRe.lastIndex;
    matchedAny = true;

    const fn = match[1].toLowerCase();
    const argStr = match[2].trim();
    const nums = argStr
      ? (argStr.match(/[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/gi) || []).map(Number)
      : [];
    if (nums.some((n) => !Number.isFinite(n))) return { matrix: cur, unparseable: true };

    let next = null;
    if (fn === 'translate' && (nums.length === 1 || nums.length === 2)) {
      next = [1, 0, 0, 1, nums[0], nums.length === 2 ? nums[1] : 0];
    } else if (fn === 'matrix' && nums.length === 6) {
      next = nums;
    } else if (fn === 'scale' && (nums.length === 1 || nums.length === 2)) {
      next = [nums[0], 0, 0, nums.length === 2 ? nums[1] : nums[0], 0, 0];
    } else if (fn === 'rotate' && (nums.length === 1 || nums.length === 3)) {
      const rad = (nums[0] * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      if (nums.length === 3) {
        const cx = nums[1];
        const cy = nums[2];
        next = [
          cos,
          sin,
          -sin,
          cos,
          cx - cos * cx + sin * cy,
          cy - sin * cx - cos * cy,
        ];
      } else {
        next = [cos, sin, -sin, cos, 0, 0];
      }
    } else if (fn === 'skewx' && nums.length === 1) {
      next = [1, 0, Math.tan((nums[0] * Math.PI) / 180), 1, 0, 0];
    } else if (fn === 'skewy' && nums.length === 1) {
      next = [1, Math.tan((nums[0] * Math.PI) / 180), 0, 1, 0, 0];
    } else {
      return { matrix: cur, unparseable: true };
    }
    cur = multiplyMatrix(cur, next);
  }
  const tail = raw.slice(lastIndex).replace(/[\s,]+/g, '');
  if (!matchedAny || tail.length > 0) return { matrix: cur, unparseable: true };
  return { matrix: cur, unparseable: false };
}

// 导出 2D SVG transform 矩阵解析辅助函数
export function parseTransformMatrix(attrs) {
  return parseSvgTransformMatrix(attrs).matrix;
}

// 解析 transform="translate(tx, ty)" 与 matrix(a, b, c, d, e, f) 平移分量
function parseTranslateOffset(attrs) {
  const parsed = parseSvgTransformMatrix(attrs);
  return {
    dx: Number.isFinite(parsed.matrix[4]) ? parsed.matrix[4] : 0,
    dy: Number.isFinite(parsed.matrix[5]) ? parsed.matrix[5] : 0,
    unparseable: parsed.unparseable,
  };
}

// 解析 <rect> 的坐标、宽高与面积
function parseRectGeometry(attrs, offset, viewBox, applyOwnTransform = true) {
  const x = parseSvgNumberAttr(attrs, 'x', 0, viewBox?.width);
  const y = parseSvgNumberAttr(attrs, 'y', 0, viewBox?.height);
  const width = parseSvgNumberAttr(attrs, 'width', null, viewBox?.width);
  const height = parseSvgNumberAttr(attrs, 'height', null, viewBox?.height);
  if (width == null || height == null || width <= 0 || height <= 0) return null;
  const own = applyOwnTransform ? parseTranslateOffset(attrs) : { dx: 0, dy: 0 };
  const rx = x + offset.dx + own.dx;
  const ry = y + offset.dy + own.dy;
  return { x: rx, y: ry, width, height, area: width * height };
}

// 解析 <circle> 的圆心与半径
function parseCircleGeometry(attrs, offset, viewBox, applyOwnTransform = true) {
  const cx = parseSvgNumberAttr(attrs, 'cx', 0, viewBox?.width);
  const cy = parseSvgNumberAttr(attrs, 'cy', 0, viewBox?.height);
  const rBase = viewBox ? Math.hypot(viewBox.width, viewBox.height) / Math.SQRT2 : null;
  const r = parseSvgNumberAttr(attrs, 'r', null, rBase);
  if (r == null || r <= 0) return null;
  const own = applyOwnTransform ? parseTranslateOffset(attrs) : { dx: 0, dy: 0 };
  return { cx: cx + offset.dx + own.dx, cy: cy + offset.dy + own.dy, r };
}

// 解析 <ellipse> 的圆心与半轴
function parseEllipseGeometry(attrs, offset, viewBox, applyOwnTransform = true) {
  const cx = parseSvgNumberAttr(attrs, 'cx', 0, viewBox?.width);
  const cy = parseSvgNumberAttr(attrs, 'cy', 0, viewBox?.height);
  let rx = parseSvgNumberAttr(attrs, 'rx', null, viewBox?.width);
  let ry = parseSvgNumberAttr(attrs, 'ry', null, viewBox?.height);
  if (rx == null && ry != null) rx = ry;
  if (ry == null && rx != null) ry = rx;
  if (rx == null || ry == null || rx <= 0 || ry <= 0) return null;
  const own = applyOwnTransform ? parseTranslateOffset(attrs) : { dx: 0, dy: 0 };
  return { cx: cx + offset.dx + own.dx, cy: cy + offset.dy + own.dy, rx, ry };
}

// 解析 <polygon> 的 points 顶点列表与包围盒
function parsePolygonGeometry(attrs, offset, applyOwnTransform = true) {
  const m = /\bpoints\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
  if (!m) return null;
  const raw = m[1] ?? m[2] ?? '';
  const nums = raw.match(/[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/gi);
  if (!nums || nums.length < 6) return null;
  const own = applyOwnTransform ? parseTranslateOffset(attrs) : { dx: 0, dy: 0 };
  const dx = offset.dx + own.dx;
  const dy = offset.dy + own.dy;
  const points = [];
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i + 1 < nums.length; i += 2) {
    const px = Number(nums[i]) + dx;
    const py = Number(nums[i + 1]) + dy;
    if (!Number.isFinite(px) || !Number.isFinite(py)) return null;
    points.push({ x: px, y: py });
    if (px < minX) minX = px;
    if (py < minY) minY = py;
    if (px > maxX) maxX = px;
    if (py > maxY) maxY = py;
  }
  if (points.length < 3) return null;
  return { points, minX, minY, maxX, maxY };
}

const PATH_CURVE_SEGMENTS = 8;
const MAX_PATH_POINTS = 512;
const MAX_PATH_COMMANDS = 2048;

function sampleCubicBezier(x0, y0, x1, y1, x2, y2, x3, y3, steps, emit) {
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const mt = 1 - t;
    const x = mt * mt * mt * x0 + 3 * mt * mt * t * x1 + 3 * mt * t * t * x2 + t * t * t * x3;
    const y = mt * mt * mt * y0 + 3 * mt * mt * t * y1 + 3 * mt * t * t * y2 + t * t * t * y3;
    emit(x, y);
  }
}

function sampleQuadBezier(x0, y0, x1, y1, x2, y2, steps, emit) {
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const mt = 1 - t;
    const x = mt * mt * x0 + 2 * mt * t * x1 + t * t * x2;
    const y = mt * mt * y0 + 2 * mt * t * y1 + t * t * y2;
    emit(x, y);
  }
}

function sampleEllipticalArc(x1, y1, rxIn, ryIn, phiDeg, largeArc, sweep, x2, y2, steps, emit) {
  let rx = Math.abs(rxIn);
  let ry = Math.abs(ryIn);
  if (rx < 1e-9 || ry < 1e-9 || (Math.abs(x1 - x2) < 1e-9 && Math.abs(y1 - y2) < 1e-9)) {
    emit(x2, y2);
    return;
  }
  const phi = (phiDeg * Math.PI) / 180;
  const cosPhi = Math.cos(phi);
  const sinPhi = Math.sin(phi);
  const dx2 = (x1 - x2) / 2;
  const dy2 = (y1 - y2) / 2;
  const x1p = cosPhi * dx2 + sinPhi * dy2;
  const y1p = -sinPhi * dx2 + cosPhi * dy2;

  const lambda = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
  if (lambda > 1) {
    const scale = Math.sqrt(lambda);
    rx *= scale;
    ry *= scale;
  }

  const rx2 = rx * rx;
  const ry2 = ry * ry;
  const x1p2 = x1p * x1p;
  const y1p2 = y1p * y1p;
  const num = Math.max(0, rx2 * ry2 - rx2 * y1p2 - ry2 * x1p2);
  const den = rx2 * y1p2 + ry2 * x1p2;
  const coef = (largeArc === sweep ? -1 : 1) * (den > 0 ? Math.sqrt(num / den) : 0);
  const cxp = coef * ((rx * y1p) / ry);
  const cyp = coef * (-(ry * x1p) / rx);

  const cx = cosPhi * cxp - sinPhi * cyp + (x1 + x2) / 2;
  const cy = sinPhi * cxp + cosPhi * cyp + (y1 + y2) / 2;

  const angleBetween = (ux, uy, vx, vy) => {
    const dot = ux * vx + uy * vy;
    const len = Math.hypot(ux, uy) * Math.hypot(vx, vy);
    if (len === 0) return 0;
    const cos = Math.min(1, Math.max(-1, dot / len));
    const sign = ux * vy - uy * vx < 0 ? -1 : 1;
    return sign * Math.acos(cos);
  };

  const vx1 = (x1p - cxp) / rx;
  const vy1 = (y1p - cyp) / ry;
  const vx2 = (-x1p - cxp) / rx;
  const vy2 = (-y1p - cyp) / ry;

  const theta1 = angleBetween(1, 0, vx1, vy1);
  let dTheta = angleBetween(vx1, vy1, vx2, vy2);
  if (!sweep && dTheta > 0) dTheta -= 2 * Math.PI;
  else if (sweep && dTheta < 0) dTheta += 2 * Math.PI;

  for (let i = 1; i <= steps; i++) {
    const angle = theta1 + (dTheta * i) / steps;
    const cosA = Math.cos(angle);
    const sinA = Math.sin(angle);
    const x = cosPhi * (rx * cosA) - sinPhi * (ry * sinA) + cx;
    const y = sinPhi * (rx * cosA) + cosPhi * (ry * sinA) + cy;
    emit(x, y);
  }
}

// 解析闭合 <path> 的 d 属性为多边形子路径轮廓与包围盒（曲线采样式、受点数上限保护）
function parsePathGeometry(attrs, offset, applyOwnTransform = true) {
  const m = /\bd\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
  if (!m) return null;
  const d = m[1] ?? m[2] ?? '';
  if (!d.trim()) return null;

  const own = applyOwnTransform ? parseTranslateOffset(attrs) : { dx: 0, dy: 0 };
  const dx = offset.dx + own.dx;
  const dy = offset.dy + own.dy;

  const len = d.length;
  let pos = 0;
  const skipSep = () => {
    while (pos < len) {
      const ch = d[pos];
      if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === ',') pos++;
      else break;
    }
  };
  const readNumber = () => {
    skipSep();
    if (pos >= len) return null;
    const start = pos;
    if (d[pos] === '+' || d[pos] === '-') pos++;
    let hasDigits = false;
    while (pos < len && d[pos] >= '0' && d[pos] <= '9') { hasDigits = true; pos++; }
    if (pos < len && d[pos] === '.') {
      pos++;
      while (pos < len && d[pos] >= '0' && d[pos] <= '9') { hasDigits = true; pos++; }
    }
    if (!hasDigits) { pos = start; return null; }
    if (pos < len && (d[pos] === 'e' || d[pos] === 'E')) {
      const expStart = pos;
      pos++;
      if (pos < len && (d[pos] === '+' || d[pos] === '-')) pos++;
      let hasExp = false;
      while (pos < len && d[pos] >= '0' && d[pos] <= '9') { hasExp = true; pos++; }
      if (!hasExp) pos = expStart;
    }
    const val = Number(d.slice(start, pos));
    return Number.isFinite(val) ? val : null;
  };
  const readFlag = () => {
    skipSep();
    if (pos >= len) return null;
    const ch = d[pos];
    if (ch === '0' || ch === '1') { pos++; return ch === '1' ? 1 : 0; }
    return null;
  };

  const subpaths = [];
  let totalPoints = 0;
  let curPts = [];
  let inSubpath = false;
  let curX = 0;
  let curY = 0;
  let startX = 0;
  let startY = 0;
  let lastCtrlX = 0;
  let lastCtrlY = 0;
  let lastCmd = '';
  let cmdCount = 0;

  const pushPoint = (px, py, isVertex = false) => {
    if (!Number.isFinite(px) || !Number.isFinite(py)) return;
    if (!isVertex && totalPoints >= MAX_PATH_POINTS) return;
    if (totalPoints >= MAX_PATH_COMMANDS) return;
    const tx = px + dx;
    const ty = py + dy;
    const prev = curPts[curPts.length - 1];
    if (prev && Math.abs(prev.x - tx) < 1e-6 && Math.abs(prev.y - ty) < 1e-6) return;
    curPts.push({ x: tx, y: ty });
    totalPoints++;
  };

  const finalizeSubpath = () => {
    if (!inSubpath) return;
    inSubpath = false;
    const pts = curPts;
    curPts = [];
    if (pts.length >= 2) {
      const first = pts[0];
      const last = pts[pts.length - 1];
      if (Math.abs(first.x - last.x) < 1e-6 && Math.abs(first.y - last.y) < 1e-6) {
        pts.pop();
      }
    }
    if (pts.length < 3) return;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let area2 = 0;
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % pts.length];
      if (a.x < minX) minX = a.x;
      if (a.y < minY) minY = a.y;
      if (a.x > maxX) maxX = a.x;
      if (a.y > maxY) maxY = a.y;
      area2 += a.x * b.y - b.x * a.y;
    }
    if (Math.abs(area2) <= 1e-3) return;
    subpaths.push({ points: pts, minX, minY, maxX, maxY });
  };

  const ensureSubpath = () => {
    if (!inSubpath) {
      inSubpath = true;
      startX = curX;
      startY = curY;
      curPts = [];
      pushPoint(curX, curY);
    }
  };

  const curveSteps = () => (totalPoints + PATH_CURVE_SEGMENTS <= MAX_PATH_POINTS ? PATH_CURVE_SEGMENTS : 1);

  let activeCmd = '';
  while (pos < len && cmdCount < MAX_PATH_COMMANDS) {
    skipSep();
    if (pos >= len) break;
    const ch = d[pos];
    if (/[A-Za-z]/.test(ch)) {
      activeCmd = ch;
      pos++;
    } else if (!activeCmd) {
      break;
    }
    cmdCount++;

    const upper = activeCmd.toUpperCase();
    const rel = activeCmd !== upper;

    if (upper === 'Z') {
      if (inSubpath) {
        curX = startX;
        curY = startY;
        finalizeSubpath(true);
      }
      lastCmd = activeCmd;
      activeCmd = '';
      continue;
    }

    if (upper === 'M') {
      const x = readNumber();
      const y = readNumber();
      if (x == null || y == null) break;
      finalizeSubpath(false);
      curX = rel ? curX + x : x;
      curY = rel ? curY + y : y;
      startX = curX;
      startY = curY;
      inSubpath = true;
      curPts = [];
      pushPoint(curX, curY, true);
      lastCmd = activeCmd;
      activeCmd = rel ? 'l' : 'L';
      continue;
    }

    ensureSubpath();

    if (upper === 'L') {
      const x = readNumber();
      const y = readNumber();
      if (x == null || y == null) break;
      curX = rel ? curX + x : x;
      curY = rel ? curY + y : y;
      pushPoint(curX, curY, true);
      lastCmd = activeCmd;
    } else if (upper === 'H') {
      const x = readNumber();
      if (x == null) break;
      curX = rel ? curX + x : x;
      pushPoint(curX, curY, true);
      lastCmd = activeCmd;
    } else if (upper === 'V') {
      const y = readNumber();
      if (y == null) break;
      curY = rel ? curY + y : y;
      pushPoint(curX, curY, true);
      lastCmd = activeCmd;
    } else if (upper === 'C') {
      const x1 = readNumber();
      const y1 = readNumber();
      const x2 = readNumber();
      const y2 = readNumber();
      const x = readNumber();
      const y = readNumber();
      if (x1 == null || y1 == null || x2 == null || y2 == null || x == null || y == null) break;
      const ax1 = rel ? curX + x1 : x1;
      const ay1 = rel ? curY + y1 : y1;
      const ax2 = rel ? curX + x2 : x2;
      const ay2 = rel ? curY + y2 : y2;
      const ax = rel ? curX + x : x;
      const ay = rel ? curY + y : y;
      sampleCubicBezier(curX, curY, ax1, ay1, ax2, ay2, ax, ay, curveSteps(), pushPoint);
      lastCtrlX = ax2;
      lastCtrlY = ay2;
      curX = ax;
      curY = ay;
      lastCmd = activeCmd;
    } else if (upper === 'S') {
      const x2 = readNumber();
      const y2 = readNumber();
      const x = readNumber();
      const y = readNumber();
      if (x2 == null || y2 == null || x == null || y == null) break;
      const prevUpper = lastCmd.toUpperCase();
      const ax1 = (prevUpper === 'C' || prevUpper === 'S') ? 2 * curX - lastCtrlX : curX;
      const ay1 = (prevUpper === 'C' || prevUpper === 'S') ? 2 * curY - lastCtrlY : curY;
      const ax2 = rel ? curX + x2 : x2;
      const ay2 = rel ? curY + y2 : y2;
      const ax = rel ? curX + x : x;
      const ay = rel ? curY + y : y;
      sampleCubicBezier(curX, curY, ax1, ay1, ax2, ay2, ax, ay, curveSteps(), pushPoint);
      lastCtrlX = ax2;
      lastCtrlY = ay2;
      curX = ax;
      curY = ay;
      lastCmd = activeCmd;
    } else if (upper === 'Q') {
      const x1 = readNumber();
      const y1 = readNumber();
      const x = readNumber();
      const y = readNumber();
      if (x1 == null || y1 == null || x == null || y == null) break;
      const ax1 = rel ? curX + x1 : x1;
      const ay1 = rel ? curY + y1 : y1;
      const ax = rel ? curX + x : x;
      const ay = rel ? curY + y : y;
      sampleQuadBezier(curX, curY, ax1, ay1, ax, ay, curveSteps(), pushPoint);
      lastCtrlX = ax1;
      lastCtrlY = ay1;
      curX = ax;
      curY = ay;
      lastCmd = activeCmd;
    } else if (upper === 'T') {
      const x = readNumber();
      const y = readNumber();
      if (x == null || y == null) break;
      const prevUpper = lastCmd.toUpperCase();
      const ax1 = (prevUpper === 'Q' || prevUpper === 'T') ? 2 * curX - lastCtrlX : curX;
      const ay1 = (prevUpper === 'Q' || prevUpper === 'T') ? 2 * curY - lastCtrlY : curY;
      const ax = rel ? curX + x : x;
      const ay = rel ? curY + y : y;
      sampleQuadBezier(curX, curY, ax1, ay1, ax, ay, curveSteps(), pushPoint);
      lastCtrlX = ax1;
      lastCtrlY = ay1;
      curX = ax;
      curY = ay;
      lastCmd = activeCmd;
    } else if (upper === 'A') {
      const rx = readNumber();
      const ry = readNumber();
      const rot = readNumber();
      const largeArc = readFlag();
      const sweep = readFlag();
      const x = readNumber();
      const y = readNumber();
      if (rx == null || ry == null || rot == null || largeArc == null || sweep == null || x == null || y == null) break;
      const ax = rel ? curX + x : x;
      const ay = rel ? curY + y : y;
      sampleEllipticalArc(curX, curY, rx, ry, rot, largeArc, sweep, ax, ay, curveSteps(), pushPoint);
      curX = ax;
      curY = ay;
      lastCmd = activeCmd;
    } else {
      break;
    }
  }
  finalizeSubpath(false);

  if (!subpaths.length) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const sp of subpaths) {
    if (sp.minX < minX) minX = sp.minX;
    if (sp.minY < minY) minY = sp.minY;
    if (sp.maxX > maxX) maxX = sp.maxX;
    if (sp.maxY > maxY) maxY = sp.maxY;
  }
  return { subpaths, minX, minY, maxX, maxY };
}

function isPointOnSegment(x, y, x1, y1, x2, y2, eps = 1e-6) {
  const cross = (x - x1) * (y2 - y1) - (y - y1) * (x2 - x1);
  if (Math.abs(cross) > eps * Math.max(1, Math.hypot(x2 - x1, y2 - y1))) return false;
  return (
    x >= Math.min(x1, x2) - eps &&
    x <= Math.max(x1, x2) + eps &&
    y >= Math.min(y1, y2) - eps &&
    y <= Math.max(y1, y2) + eps
  );
}

function isPointInPolygons(x, y, polygons, fillRule = 'nonzero') {
  const isEvenOdd = fillRule === 'evenodd';
  let crossings = 0;
  let winding = 0;
  for (const poly of polygons) {
    if (x < poly.minX || x > poly.maxX || y < poly.minY || y > poly.maxY) continue;
    const pts = poly.points;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const x1 = pts[j].x;
      const y1 = pts[j].y;
      const x2 = pts[i].x;
      const y2 = pts[i].y;
      if (isPointOnSegment(x, y, x1, y1, x2, y2)) return true;
      if (isEvenOdd) {
        if ((y1 > y) !== (y2 > y) && x < ((x2 - x1) * (y - y1)) / (y2 - y1) + x1) {
          crossings++;
        }
      } else {
        if (y1 <= y) {
          if (y2 > y && (x2 - x1) * (y - y1) - (x - x1) * (y2 - y1) > 0) {
            winding++;
          }
        } else if (y2 <= y && (x2 - x1) * (y - y1) - (x - x1) * (y2 - y1) < 0) {
          winding--;
        }
      }
    }
  }
  return isEvenOdd ? (crossings & 1) === 1 : winding !== 0;
}

// 统一几何图形命中测试：支持 rect / circle / ellipse / polygon / 闭合 path（按 fill-rule 计算 evenodd / nonzero）
function isPointInShape(x, y, shape) {
  if (shape.type === 'rect') {
    return x >= shape.x && x <= shape.x + shape.width && y >= shape.y && y <= shape.y + shape.height;
  }
  if (shape.type === 'circle') {
    const dx = x - shape.cx;
    const dy = y - shape.cy;
    return dx * dx + dy * dy <= shape.r * shape.r;
  }
  if (shape.type === 'ellipse') {
    const nx = (x - shape.cx) / shape.rx;
    const ny = (y - shape.cy) / shape.ry;
    return nx * nx + ny * ny <= 1;
  }
  if (shape.type === 'polygon') {
    return isPointInPolygons(x, y, [shape], shape.fillRule);
  }
  if (shape.type === 'path') {
    if (x < shape.minX || x > shape.maxX || y < shape.minY || y > shape.maxY) return false;
    return isPointInPolygons(x, y, shape.subpaths, shape.fillRule);
  }
  return false;
}

function computePolygonArea(points) {
  if (!Array.isArray(points) || points.length < 3) return 0;
  let area2 = 0;
  for (let i = 0; i < points.length; i++) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    area2 += a.x * b.y - b.x * a.y;
  }
  return Math.abs(area2) / 2;
}

function computeShapeLocalArea(shape) {
  if (shape.type === 'rect') {
    return Number.isFinite(shape.area) ? shape.area : (shape.width * shape.height);
  }
  if (shape.type === 'polygon') {
    return computePolygonArea(shape.points);
  }
  if (shape.type === 'path') {
    if (!Array.isArray(shape.subpaths) || shape.subpaths.length === 0) return 0;
    let total = 0;
    for (const sp of shape.subpaths) {
      total += computePolygonArea(sp.points);
    }
    return total;
  }
  return 0;
}

const SHAPE_TYPE_LABELS = Object.freeze({
  rect: '矩形',
  circle: '圆形',
  ellipse: '椭圆',
  polygon: '多边形',
  path: '路径',
});

// 整幅画布背景框（覆盖 >= 95% viewBox 宽高）不视作语义层级容器，避免“全画布底框 + 平铺卡片”被误判为嵌套结构
function isCanvasBackdropRect(rect, viewBox) {
  if (!viewBox) return false;
  return (
    rect.width >= viewBox.width * 0.95 &&
    rect.height >= viewBox.height * 0.95 &&
    rect.x <= viewBox.minX + viewBox.width * 0.03 &&
    rect.y <= viewBox.minY + viewBox.height * 0.03
  );
}

// 识别满足坐标与面积包含关系的嵌套 <rect> 对数（如分层封装图）
function countNestedRectPairs(rects, viewBox) {
  const eps = 1;
  let pairs = 0;
  for (let i = 0; i < rects.length; i++) {
    const outer = rects[i];
    if (isCanvasBackdropRect(outer, viewBox)) continue;
    for (let j = 0; j < rects.length; j++) {
      if (i === j) continue;
      const inner = rects[j];
      // 忽略极细装饰条或微点，避免把卡片顶部的色条误判为嵌套结构
      if (inner.width < 16 || inner.height < 16) continue;
      if (inner.area >= outer.area * 0.92) continue;
      const contained =
        inner.x >= outer.x - eps &&
        inner.y >= outer.y - eps &&
        inner.x + inner.width <= outer.x + outer.width + eps &&
        inner.y + inner.height <= outer.y + outer.height + eps;
      if (contained) pairs++;
    }
  }
  return pairs;
}

// 解析标签属性列表，返回 [{ name, lower, value }]（复用严格 XML 1.0 属性词法扫描）
export function parseSvgAttributes(attrStr) {
  const s = String(attrStr || '');
  return scanXmlAttributes(s, 0, s.length, { requireLeadingSpace: false, allowTagClose: false }).attrs;
}

// 解析 SMIL 时长字符串（如 2s / 500ms / 1.5 / 00:02）为毫秒数；非法返回 null
export function parseSmilDurationMs(raw) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (!s) return null;
  if (s === 'indefinite') return Infinity;
  const m = /^(\d+(?:\.\d+)?|\.\d+)\s*(ms|s|min|h)?$/.exec(s);
  if (m) {
    const n = parseFloat(m[1]);
    if (!Number.isFinite(n) || n <= 0) return null;
    const unit = m[2] || 's';
    if (unit === 'ms') return n;
    if (unit === 's') return n * 1000;
    if (unit === 'min') return n * 60000;
    if (unit === 'h') return n * 3600000;
  }
  // 支持 mm:ss 或 hh:mm:ss(.ms)
  const clk = /^(?:(\d+):)?(\d{1,2}):(\d{1,2}(?:\.\d+)?)$/.exec(s);
  if (clk) {
    const h = clk[1] ? Number(clk[1]) : 0;
    const min = Number(clk[2]);
    const sec = Number(clk[3]);
    const ms = (h * 3600 + min * 60 + sec) * 1000;
    return Number.isFinite(ms) && ms > 0 ? ms : null;
  }
  return null;
}

const SAFE_SMIL_BEGIN_RE = /^(?:indefinite|\+?\d+(?:\.\d+)?(?:ms|s|min|h)?)(?:\s*;\s*(?:indefinite|\+?\d+(?:\.\d+)?(?:ms|s|min|h)?))*$/i;
const EXTERNAL_URL_RE = /url\(\s*['"]?(?!#)/i;
const JS_URI_RE = /\bjavascript\s*:/i;
// 与 vendor/vl-theme.css:L2-L68 严格同步的全量语义色令牌表（浅色 / 暗色双主题，由单测保障一致性）
export const THEME_COLOR_TOKENS = Object.freeze({
  light: Object.freeze({
    '--paper': '#F2F4F7',
    '--sheet': '#FFFFFF',
    '--ink': '#16202B',
    '--ink-2': '#465363',
    '--ink-3': '#606A78',
    '--rule': '#DCE1E7',
    '--rule-ui': '#7C8796',
    '--border-interactive-hover': '#596AD2',
    '--border-interactive-active': '#3B51CC',
    '--accent': '#2E44C6',
    '--accent-ink': '#FFFFFF',
    '--accent-soft': '#E8EBFB',
    '--marker': '#FFE07A',
    '--marker-ink': '#352A00',
    '--sel': 'rgba(46, 68, 198, .18)',
    '--ok': '#1C7A51',
    '--ok-soft': '#DDF1E6',
    '--err': '#B3261E',
    '--code-bg': '#EDF0F4',
    '--r-contains': '#2E44C6',
    '--r-isa': '#6B4FBB',
    '--r-needs': '#0F7B8A',
    '--r-causes': '#A85208',
    '--r-contrast': '#B3261E',
    '--r-extends': '#1C7A51',
    '--r-example': '#606A78',
  }),
  dark: Object.freeze({
    '--paper': '#0F141A',
    '--sheet': '#161C24',
    '--ink': '#E3E8EE',
    '--ink-2': '#A8B2BE',
    '--ink-3': '#95A0AD',
    '--rule': '#27303B',
    '--rule-ui': '#687584',
    '--border-interactive-hover': '#7586EB',
    '--border-interactive-active': '#8D9CFF',
    '--accent': '#8D9CFF',
    '--accent-ink': '#0F141A',
    '--accent-soft': '#222A4D',
    '--marker': '#D8B43F',
    '--marker-ink': '#171200',
    '--sel': 'rgba(141, 156, 255, .32)',
    '--ok': '#5BC693',
    '--ok-soft': '#163126',
    '--err': '#F2867C',
    '--code-bg': '#1C242E',
    '--r-contains': '#8D9CFF',
    '--r-isa': '#B9A4F5',
    '--r-needs': '#5CC3D1',
    '--r-causes': '#F0A35E',
    '--r-contrast': '#F2867C',
    '--r-extends': '#5BC693',
    '--r-example': '#9AA4B0',
  }),
});

export const THEME_TOKEN_COLORS = THEME_COLOR_TOKENS;

const CSS_NAMED_COLORS = Object.freeze({
  black: '#000000', white: '#FFFFFF', red: '#FF0000', green: '#008000', blue: '#0000FF',
  yellow: '#FFFF00', orange: '#FFA500', gold: '#FFD700', amber: '#FFBF00',
  cyan: '#00FFFF', aqua: '#00FFFF', magenta: '#FF00FF', fuchsia: '#FF00FF',
  lime: '#00FF00', navy: '#000080', teal: '#008080', purple: '#800080',
  maroon: '#800000', olive: '#808000', silver: '#C0C0C0', gray: '#808080', grey: '#808080',
  lightgray: '#D3D3D3', lightgrey: '#D3D3D3', darkgray: '#A9A9A9', darkgrey: '#A9A9A9',
  dimgray: '#696969', dimgrey: '#696969', slategray: '#708090', slategrey: '#708090',
  pink: '#FFC0CB', lightpink: '#FFB6C1', hotpink: '#FF69B4', coral: '#FF7F50',
  tomato: '#FF6347', salmon: '#FA8072', lightsalmon: '#FFA07A', darkorange: '#FF8C00',
  orangered: '#FF4500', khaki: '#F0E68C', darkkhaki: '#BDB76B', lightyellow: '#FFFFE0',
  lemonchiffon: '#FFFACD', lightgoldenrodyellow: '#FAFAD2', papayawhip: '#FFEFD5',
  moccasin: '#FFE4B5', peachpuff: '#FFDAB9', palegoldenrod: '#EEE8AA', wheat: '#F5DEB3',
  beige: '#F5F5DC', ivory: '#FFFFF0', cornsilk: '#FFF8DC', bisque: '#FFE4C4',
  goldenrod: '#DAA520', darkgoldenrod: '#B8860B', peru: '#CD853F', tan: '#D2B48C',
  brown: '#A52A2A', sienna: '#A0522D', chocolate: '#D2691E', crimson: '#DC143C',
  firebrick: '#B22222', darkred: '#8B0000', indigo: '#4B0082', violet: '#EE82EE',
  plum: '#DDA0DD', orchid: '#DA70D6', lavender: '#E6E6FA', thistle: '#D8BFD8',
  skyblue: '#87CEEB', lightskyblue: '#87CEFA', deepskyblue: '#00BFFF', lightblue: '#ADD8E6',
  steelblue: '#4682B4', royalblue: '#4169E1', dodgerblue: '#1E90FF', cornflowerblue: '#6495ED',
  darkblue: '#00008B', midnightblue: '#191970', turquoise: '#40E0D0', lightgreen: '#90EE90',
  palegreen: '#98FB98', springgreen: '#00FF7F', mediumseagreen: '#3CB371', seagreen: '#2E8B57',
  forestgreen: '#228B22', darkgreen: '#006400', yellowgreen: '#9ACD32', chartreuse: '#7FFF00',
  mintcream: '#F5FFFA', honeydew: '#F0FFF0', aliceblue: '#F0F8FF', whitesmoke: '#F5F5F5',
  ghostwhite: '#F8F8FF', snow: '#FFFAFA', seashell: '#FFF5EE', linen: '#FAF0E6',
  oldlace: '#FDF5E6', floralwhite: '#FFFAF0', antiquewhite: '#FAEBD7',
});

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const clamp255 = (v) => (v < 0 ? 0 : v > 255 ? 255 : v);

function splitTopLevelCommas(str) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === '(') depth++;
    else if (ch === ')' && depth > 0) depth--;
    else if (ch === ',' && depth === 0) {
      parts.push(str.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = str.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function parseHexColor(s) {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(s);
  if (!m) return null;
  const h = m[1];
  if (h.length === 3 || h.length === 4) {
    const r = parseInt(h[0] + h[0], 16);
    const g = parseInt(h[1] + h[1], 16);
    const b = parseInt(h[2] + h[2], 16);
    const a = h.length === 4 ? parseInt(h[3] + h[3], 16) / 255 : 1;
    return { r, g, b, a };
  }
  const r = parseInt(h.slice(0, 2), 16);
  const g = parseInt(h.slice(2, 4), 16);
  const b = parseInt(h.slice(4, 6), 16);
  const a = h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1;
  return { r, g, b, a };
}

function parseRgbChannel(tok) {
  const pct = /^([+-]?(?:\d+\.?\d*|\.\d+))%$/.exec(tok);
  if (pct) return clamp255((Number(pct[1]) / 100) * 255);
  const num = /^([+-]?(?:\d+\.?\d*|\.\d+))$/.exec(tok);
  if (num) return clamp255(Number(num[1]));
  return null;
}

function parseRgbFunc(s) {
  const m = /^rgba?\(\s*([^)]+)\s*\)$/i.exec(s);
  if (!m) return null;
  const body = m[1].trim();
  let rgbPart = body;
  let alphaPart = null;
  const slashIdx = body.indexOf('/');
  if (slashIdx !== -1) {
    rgbPart = body.slice(0, slashIdx).trim();
    alphaPart = body.slice(slashIdx + 1).trim();
  }
  const tokens = rgbPart.includes(',')
    ? rgbPart.split(',').map((t) => t.trim()).filter(Boolean)
    : rgbPart.split(/\s+/).filter(Boolean);
  if (tokens.length < 3) return null;
  const r = parseRgbChannel(tokens[0]);
  const g = parseRgbChannel(tokens[1]);
  const b = parseRgbChannel(tokens[2]);
  if (r == null || g == null || b == null) return null;
  let a = 1;
  const rawAlpha = alphaPart ?? (tokens.length >= 4 ? tokens[3] : null);
  if (rawAlpha != null) {
    const parsedA = parseOpacityValue(rawAlpha);
    if (parsedA == null) return null;
    a = parsedA;
  }
  return { r, g, b, a };
}

function parseColorMixArg(part) {
  const trimmed = part.trim();
  const tailPct = /^(.*?)\s+([+-]?(?:\d+\.?\d*|\.\d+))%$/.exec(trimmed);
  if (tailPct && tailPct[1].trim()) {
    const p = Number(tailPct[2]);
    if (Number.isFinite(p) && p >= 0 && p <= 100) {
      return { colorExpr: tailPct[1].trim(), pct: p };
    }
  }
  const headPct = /^([+-]?(?:\d+\.?\d*|\.\d+))%\s+(.*)$/.exec(trimmed);
  if (headPct && headPct[2].trim()) {
    const p = Number(headPct[1]);
    if (Number.isFinite(p) && p >= 0 && p <= 100) {
      return { colorExpr: headPct[2].trim(), pct: p };
    }
  }
  return { colorExpr: trimmed, pct: null };
}

// 解析单色表达式为 { r, g, b, a }（支持语义令牌、#hex、rgb/rgba、命名色、color-mix(in srgb, ...)）
export function resolveSvgColor(raw, theme = 'dark', depth = 0) {
  if (depth > 8 || raw == null) return null;
  const s = String(raw).replace(/\s*!important\s*$/i, '').trim();
  if (!s) return null;
  const lower = s.toLowerCase();
  if (lower === 'none' || lower === 'transparent') return { r: 0, g: 0, b: 0, a: 0 };
  const palette = THEME_TOKEN_COLORS[theme] || THEME_TOKEN_COLORS.dark;
  if (lower === 'currentcolor') return resolveSvgColor(palette['--ink'], theme, depth + 1);

  if (lower.startsWith('--')) {
    const tokVal = palette[lower];
    return tokVal ? resolveSvgColor(tokVal, theme, depth + 1) : null;
  }

  if (/^var\(/i.test(s) && s.endsWith(')')) {
    const inner = s.slice(4, -1).trim();
    const parts = splitTopLevelCommas(inner);
    if (!parts.length) return null;
    const tokName = parts[0].trim().toLowerCase();
    if (palette[tokName]) return resolveSvgColor(palette[tokName], theme, depth + 1);
    if (parts.length >= 2) return resolveSvgColor(parts.slice(1).join(','), theme, depth + 1);
    return null;
  }

  if (s.startsWith('#')) return parseHexColor(s);
  if (/^rgba?\(/i.test(s)) return parseRgbFunc(s);
  if (CSS_NAMED_COLORS[lower]) return parseHexColor(CSS_NAMED_COLORS[lower]);

  if (/^color-mix\(/i.test(s) && s.endsWith(')')) {
    const inner = s.slice(10, -1).trim();
    const parts = splitTopLevelCommas(inner);
    if (parts.length !== 3) return null;
    if (!/^in\s+srgb(?:-linear)?$/i.test(parts[0].trim())) return null;
    const a1 = parseColorMixArg(parts[1]);
    const a2 = parseColorMixArg(parts[2]);
    const c1 = resolveSvgColor(a1.colorExpr, theme, depth + 1);
    const c2 = resolveSvgColor(a2.colorExpr, theme, depth + 1);
    if (!c1 || !c2) return null;
    let p1 = a1.pct;
    let p2 = a2.pct;
    if (p1 == null && p2 == null) { p1 = 50; p2 = 50; }
    else if (p1 == null) p1 = Math.max(0, 100 - p2);
    else if (p2 == null) p2 = Math.max(0, 100 - p1);
    const sum = p1 + p2;
    if (sum <= 0) return null;
    const alphaMult = sum < 100 ? sum / 100 : 1;
    const w1 = p1 / sum;
    const w2 = p2 / sum;
    const aMix = w1 * c1.a + w2 * c2.a;
    if (aMix <= 1e-9) return { r: 0, g: 0, b: 0, a: 0 };
    return {
      r: (w1 * c1.a * c1.r + w2 * c2.a * c2.r) / aMix,
      g: (w1 * c1.a * c1.g + w2 * c2.a * c2.g) / aMix,
      b: (w1 * c1.a * c1.b + w2 * c2.a * c2.b) / aMix,
      a: clamp01(aMix * alphaMult),
    };
  }

  return null;
}

// Porter-Duff source-over Alpha 合成（假定底色 bg 不透明）
export function compositeOver(fg, alpha, bg) {
  const a = clamp01(alpha);
  const inv = 1 - a;
  return {
    r: fg.r * a + bg.r * inv,
    g: fg.g * a + bg.g * inv,
    b: fg.b * a + bg.b * inv,
    a: 1,
  };
}

// 允许作为实心文字容器底色的语义令牌白名单
export const ALLOWED_TEXT_CONTAINER_FILL_TOKENS = Object.freeze(new Set([
  '--paper',
  '--sheet',
  '--code-bg',
  '--accent-soft',
  '--ok-soft',
  '--marker',
  '--accent',
  '--rule',
  '--sel',
]));

const HIGHLIGHT_BG_TO_INK = Object.freeze({
  '--marker': '--marker-ink',
  '--accent': '--accent-ink',
});
const MIN_SOLID_FILL_OPACITY = 0.5;
const WCAG_NORMAL_TEXT_RATIO = 4.5;
const WCAG_LARGE_TEXT_RATIO = 3.0;
const WHITELIST_CONTAINER_GUIDANCE =
  '请改用白名单底色（var(--paper)/var(--sheet)/var(--code-bg)/var(--accent-soft)/var(--ok-soft) 配 var(--ink)，或 var(--marker) 配 var(--marker-ink)、var(--accent) 配 var(--accent-ink)；var(--marker-ink) 与 var(--accent-ink) 仅限用于对应的实心 --marker/--accent 底框内，严禁用于 --paper/--sheet/其他浅色底框或裸画布文字）';

function parseCssColorRgba(raw) {
  const s = String(raw ?? '').trim();
  const hex6 = /^#([0-9a-f]{6})$/i.exec(s);
  if (hex6) {
    const h = hex6[1];
    return [
      parseInt(h.slice(0, 2), 16),
      parseInt(h.slice(2, 4), 16),
      parseInt(h.slice(4, 6), 16),
      1,
    ];
  }
  const rgba = /^rgba?\(\s*([+-]?(?:\d+\.?\d*|\.\d+))\s*,\s*([+-]?(?:\d+\.?\d*|\.\d+))\s*,\s*([+-]?(?:\d+\.?\d*|\.\d+))(?:\s*,\s*([+-]?(?:\d+\.?\d*|\.\d+)))?\s*\)$/i.exec(s);
  if (rgba) {
    const r = Number(rgba[1]);
    const g = Number(rgba[2]);
    const b = Number(rgba[3]);
    const a = rgba[4] !== undefined ? Number(rgba[4]) : 1;
    if ([r, g, b, a].every(Number.isFinite)) {
      return [
        Math.min(255, Math.max(0, r)),
        Math.min(255, Math.max(0, g)),
        Math.min(255, Math.max(0, b)),
        Math.min(1, Math.max(0, a)),
      ];
    }
  }
  return null;
}

const PARSED_THEME_COLORS = Object.freeze({
  light: Object.freeze(Object.fromEntries(
    Object.entries(THEME_COLOR_TOKENS.light).map(([k, v]) => [k, Object.freeze(parseCssColorRgba(v))]),
  )),
  dark: Object.freeze(Object.fromEntries(
    Object.entries(THEME_COLOR_TOKENS.dark).map(([k, v]) => [k, Object.freeze(parseCssColorRgba(v))]),
  )),
});

function compositeSrgbOver(fgRgba, bgRgb, extraAlpha = 1) {
  const a = Math.min(1, Math.max(0, fgRgba[3] * extraAlpha));
  const inv = 1 - a;
  return [
    fgRgba[0] * a + bgRgb[0] * inv,
    fgRgba[1] * a + bgRgb[1] * inv,
    fgRgba[2] * a + bgRgb[2] * inv,
  ];
}

function relativeLuminanceSrgb([r, g, b]) {
  const lin = (v) => {
    const s = v / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

export function wcagContrastRatio(rgb1, rgb2) {
  const c1 = Array.isArray(rgb1) ? rgb1 : [rgb1.r, rgb1.g, rgb1.b];
  const c2 = Array.isArray(rgb2) ? rgb2 : [rgb2.r, rgb2.g, rgb2.b];
  const l1 = relativeLuminanceSrgb(c1);
  const l2 = relativeLuminanceSrgb(c2);
  const [hi, lo] = l1 >= l2 ? [l1, l2] : [l2, l1];
  return (hi + 0.05) / (lo + 0.05);
}

// WCAG 2.2 SC 1.4.3 大号文字：>= 24px (18pt) 或 >= 18.66px (14pt) 且粗体
function isWcagLargeText(fontSize, isBold) {
  const sz = Number(fontSize);
  if (!Number.isFinite(sz)) return false;
  return sz >= 24 || (isBold && sz >= 18.66);
}

const LIGHT_NAMED_COLORS = Object.freeze({
  white: [255, 255, 255, 1],
  snow: [255, 250, 250, 1],
  ivory: [255, 255, 240, 1],
  ghostwhite: [248, 248, 255, 1],
  whitesmoke: [245, 245, 245, 1],
  floralwhite: [255, 250, 240, 1],
  aliceblue: [240, 248, 255, 1],
  mintcream: [245, 255, 250, 1],
  azure: [240, 255, 255, 1],
  seashell: [255, 245, 238, 1],
  oldlace: [253, 245, 230, 1],
  linen: [250, 240, 230, 1],
  cornsilk: [255, 248, 220, 1],
  beige: [245, 245, 220, 1],
  antiquewhite: [250, 235, 215, 1],
  lavenderblush: [255, 240, 245, 1],
  honeydew: [240, 255, 240, 1],
  lightcyan: [224, 255, 255, 1],
  lightyellow: [255, 255, 224, 1],
  papayawhip: [255, 239, 213, 1],
  lavender: [230, 230, 250, 1],
  gainsboro: [220, 220, 220, 1],
  lightgray: [211, 211, 211, 1],
  lightgrey: [211, 211, 211, 1],
  silver: [192, 192, 192, 1],
});

function parseHardcodedColorRgba(raw) {
  const s = String(raw ?? '').replace(/\s*!important\s*$/i, '').trim().toLowerCase();
  if (!s) return null;
  if (Object.prototype.hasOwnProperty.call(LIGHT_NAMED_COLORS, s)) return LIGHT_NAMED_COLORS[s];
  if (Object.prototype.hasOwnProperty.call(CSS_NAMED_COLORS, s)) return parseHardcodedColorRgba(CSS_NAMED_COLORS[s]);
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(s);
  if (hex) {
    const h = hex[1];
    if (h.length <= 4) {
      return [
        parseInt(h[0] + h[0], 16),
        parseInt(h[1] + h[1], 16),
        parseInt(h[2] + h[2], 16),
        h.length === 4 ? parseInt(h[3] + h[3], 16) / 255 : 1,
      ];
    }
    return [
      parseInt(h.slice(0, 2), 16),
      parseInt(h.slice(2, 4), 16),
      parseInt(h.slice(4, 6), 16),
      h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1,
    ];
  }
  const rgba = /^rgba?\(\s*([+-]?(?:\d+\.?\d*|\.\d+))\s*[,\s]\s*([+-]?(?:\d+\.?\d*|\.\d+))\s*[,\s]\s*([+-]?(?:\d+\.?\d*|\.\d+))(?:\s*[,/]\s*([+-]?(?:\d+\.?\d*|\.\d+)%?))?\s*\)$/i.exec(s);
  if (rgba) {
    const r = Number(rgba[1]);
    const g = Number(rgba[2]);
    const b = Number(rgba[3]);
    let a = 1;
    if (rgba[4] !== undefined) {
      a = rgba[4].endsWith('%') ? Number(rgba[4].slice(0, -1)) / 100 : Number(rgba[4]);
    }
    if ([r, g, b, a].every(Number.isFinite)) {
      return [
        Math.min(255, Math.max(0, r)),
        Math.min(255, Math.max(0, g)),
        Math.min(255, Math.max(0, b)),
        Math.min(1, Math.max(0, a)),
      ];
    }
  }
  return null;
}

function parseRootBackgroundDecls(attrs) {
  const out = [];
  for (const a of attrs) {
    if (a.lower !== 'style') continue;
    for (const decl of String(a.value || '').split(';')) {
      const colon = decl.indexOf(':');
      if (colon === -1) continue;
      const prop = decl.slice(0, colon).trim().toLowerCase();
      if (prop !== 'background' && prop !== 'background-color') continue;
      const rawVal = decl.slice(colon + 1).replace(/\s*!important\s*$/i, '').trim();
      const lowerVal = rawVal.toLowerCase();
      if (!lowerVal || lowerVal === 'none' || lowerVal === 'transparent' || lowerVal === 'inherit' || lowerVal === 'initial' || lowerVal === 'unset') {
        continue;
      }
      out.push({ prop, value: rawVal });
    }
  }
  return out;
}

function classifyForbiddenFill(fill) {
  if (!fill) return null;
  if (String(fill).toLowerCase() === 'currentcolor') return null;
  if (/^url\s*\(/i.test(fill)) return `渐变或图案引用 ${fill}`;
  if (/^color-mix\s*\(/i.test(fill)) return `color-mix 表达式 ${fill}`;
  if (fill.startsWith('--')) {
    return Object.prototype.hasOwnProperty.call(THEME_COLOR_TOKENS.light, fill)
      ? null
      : `未定义语义令牌 var(${fill})`;
  }
  return `硬编码色值 ${fill}`;
}

function isKnownThemeToken(token) {
  return typeof token === 'string' && Object.prototype.hasOwnProperty.call(THEME_COLOR_TOKENS.light, token);
}

function isShapeOpaqueInBothThemes(shape) {
  if (shape.fillAlpha < 1) return false;
  if (!isKnownThemeToken(shape.fill)) return true;
  return PARSED_THEME_COLORS.light[shape.fill][3] >= 1 && PARSED_THEME_COLORS.dark[shape.fill][3] >= 1;
}

function isPointInTransformedShape(gx, gy, shape) {
  if (!shape.invMatrix) return false;
  const local = applyMatrix(shape.invMatrix, gx, gy);
  return isPointInShape(local.x, local.y, shape);
}

function computeDualThemeContrast(visibleStack, textToken, textAlpha = 1) {
  const alpha = Math.min(1, Math.max(0, Number.isFinite(textAlpha) ? textAlpha : 1));
  const normToken = (tok) => (String(tok || '').toLowerCase() === 'currentcolor' ? '--ink' : tok);
  const resolvedTextToken = normToken(textToken);
  const out = {};
  for (const mode of ['light', 'dark']) {
    const palette = PARSED_THEME_COLORS[mode];
    let bg = palette['--sheet'];
    for (const sh of visibleStack) {
      const c = palette[normToken(sh.fill)];
      if (!c) return null;
      bg = compositeSrgbOver(c, bg, sh.fillAlpha);
    }
    const fgRgba = palette[resolvedTextToken];
    if (!fgRgba) return null;
    const effectiveAlpha = fgRgba[3] * alpha;
    const fg = effectiveAlpha < 1 ? compositeSrgbOver(fgRgba, bg, alpha) : fgRgba;
    out[mode] = wcagContrastRatio(fg, bg);
  }
  return out;
}

function parseOpacityValue(raw) {
  const s = String(raw ?? '').replace(/\s*!important\s*$/i, '').trim();
  if (!s) return null;
  const pct = /^([+-]?(?:\d+\.?\d*|\.\d+))%$/.exec(s);
  if (pct) {
    const val = Number(pct[1]) / 100;
    return Number.isFinite(val) ? Math.min(1, Math.max(0, val)) : null;
  }
  const num = /^([+-]?(?:\d+\.?\d*|\.\d+))$/.exec(s);
  if (!num) return null;
  const val = Number(num[1]);
  return Number.isFinite(val) ? Math.min(1, Math.max(0, val)) : null;
}

// 从标签属性解析 opacity 与 fill-opacity（内联 style 优先于同名属性）
function parseOpacityProps(attrs) {
  let styleOpacity = null;
  let attrOpacity = null;
  let styleFillOpacity = null;
  let attrFillOpacity = null;
  for (const a of attrs) {
    if (a.lower === 'style') {
      for (const decl of String(a.value || '').split(';')) {
        const colon = decl.indexOf(':');
        if (colon === -1) continue;
        const prop = decl.slice(0, colon).trim().toLowerCase();
        if (prop === 'opacity') {
          const val = parseOpacityValue(decl.slice(colon + 1));
          if (val !== null) styleOpacity = val;
        } else if (prop === 'fill-opacity') {
          const val = parseOpacityValue(decl.slice(colon + 1));
          if (val !== null) styleFillOpacity = val;
        }
      }
    } else if (a.lower === 'opacity') {
      const val = parseOpacityValue(a.value);
      if (val !== null) attrOpacity = val;
    } else if (a.lower === 'fill-opacity') {
      const val = parseOpacityValue(a.value);
      if (val !== null) attrFillOpacity = val;
    }
  }
  return {
    opacity: styleOpacity ?? attrOpacity,
    fillOpacity: styleFillOpacity ?? attrFillOpacity,
  };
}

function normalizeFillValue(raw) {
  const s = String(raw ?? '').replace(/\s*!important\s*$/i, '').trim();
  if (!s) return null;
  const lower = s.toLowerCase();
  if (lower === 'none' || lower === 'transparent') return 'none';
  if (lower === 'currentcolor') return '--ink';
  const vm = /^var\(\s*(--[a-z0-9-]+)(?:\s*,[^)]+)?\s*\)$/i.exec(s);
  if (vm) return vm[1].toLowerCase();
  return lower;
}

// 从标签属性解析 fill 令牌（内联 style 优先于 fill 属性；仅匹配 fill，不匹配 fill-opacity）
function parseFillToken(attrs) {
  let styleFill = null;
  let attrFill = null;
  for (const a of attrs) {
    if (a.lower === 'style') {
      for (const decl of String(a.value || '').split(';')) {
        const colon = decl.indexOf(':');
        if (colon === -1) continue;
        const prop = decl.slice(0, colon).trim().toLowerCase();
        if (prop === 'fill') {
          const norm = normalizeFillValue(decl.slice(colon + 1));
          if (norm !== null) styleFill = norm;
        }
      }
    } else if (a.lower === 'fill') {
      const norm = normalizeFillValue(a.value);
      if (norm !== null) attrFill = norm;
    }
  }
  return styleFill ?? attrFill;
}

function normalizeFillRule(raw) {
  const s = String(raw ?? '').replace(/\s*!important\s*$/i, '').trim().toLowerCase();
  if (s === 'evenodd' || s === 'nonzero') return s;
  return null;
}

// 从标签属性解析 fill-rule（内联 style 优先于 fill-rule 属性）
function parseFillRule(attrs) {
  let styleRule = null;
  let attrRule = null;
  for (const a of attrs) {
    if (a.lower === 'style') {
      for (const decl of String(a.value || '').split(';')) {
        const colon = decl.indexOf(':');
        if (colon === -1) continue;
        const prop = decl.slice(0, colon).trim().toLowerCase();
        if (prop === 'fill-rule') {
          const norm = normalizeFillRule(decl.slice(colon + 1));
          if (norm !== null) styleRule = norm;
        }
      }
    } else if (a.lower === 'fill-rule') {
      const norm = normalizeFillRule(a.value);
      if (norm !== null) attrRule = norm;
    }
  }
  return styleRule ?? attrRule;
}

function normalizeTextAnchor(raw) {
  const s = String(raw ?? '').replace(/\s*!important\s*$/i, '').trim().toLowerCase();
  if (s === 'start' || s === 'middle' || s === 'end') return s;
  return null;
}

// 从标签属性解析 text-anchor（内联 style 优先于 text-anchor 属性）
function parseTextAnchor(attrs) {
  let styleAnchor = null;
  let attrAnchor = null;
  for (const a of attrs) {
    if (a.lower === 'style') {
      for (const decl of String(a.value || '').split(';')) {
        const colon = decl.indexOf(':');
        if (colon === -1) continue;
        const prop = decl.slice(0, colon).trim().toLowerCase();
        if (prop === 'text-anchor') {
          const norm = normalizeTextAnchor(decl.slice(colon + 1));
          if (norm !== null) styleAnchor = norm;
        }
      }
    } else if (a.lower === 'text-anchor') {
      const norm = normalizeTextAnchor(a.value);
      if (norm !== null) attrAnchor = norm;
    }
  }
  return styleAnchor ?? attrAnchor;
}

function decodeBasicXmlEntities(text) {
  return String(text ?? '')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, '&');
}

// 按字符类别保守估算混排文本在 SVG 用户坐标系中的渲染宽度
function estimateSvgTextWidth(text, fontSize = 14, isBold = false) {
  const s = decodeBasicXmlEntities(text);
  const fs = Number.isFinite(fontSize) && fontSize > 0 ? fontSize : 14;
  let units = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0);
    if (/\s/.test(ch)) {
      units += 0.3;
    } else if (
      (cp >= 0x2E80 && cp <= 0x9FFF) ||
      (cp >= 0xF900 && cp <= 0xFAFF) ||
      (cp >= 0xFE30 && cp <= 0xFE4F) ||
      (cp >= 0xFF00 && cp <= 0xFFEF) ||
      (cp >= 0x20000 && cp <= 0x2FA1F)
    ) {
      units += 1.0;
    } else if ('.,:;!|\'`ilI1()[]'.includes(ch)) {
      units += 0.38;
    } else if ((cp >= 65 && cp <= 90) || '%@#&'.includes(ch)) {
      units += 0.66;
    } else {
      units += 0.56;
    }
  }
  return units * fs * (isBold ? 1.05 : 1.0);
}

// 同一个 <text> 里没换行的几段合成一行，带上估算的宽
function mergeTextLines(entry, segments) {
  const lines = [];
  for (const seg of segments) {
    if (!seg.text || seg.stepStart > seg.stepEnd || seg.x == null || seg.y == null) continue;
    const segW = estimateSvgTextWidth(seg.text, seg.fontSize, seg.isBold);
    const segHasMath = /\$[^$]+\$/.test(seg.text);
    const prev = lines.length ? lines[lines.length - 1] : null;
    if (prev && !seg.explicitX && Math.abs(seg.y - prev.y) <= 0.5) {
      prev.text += seg.text;
      prev.estWidth += segW;
      if (segHasMath) prev.hasMath = true;
    } else {
      lines.push({
        text: seg.text,
        x: seg.x,
        y: seg.y,
        textAnchor: seg.textAnchor ?? entry.textAnchor ?? null,
        estWidth: segW,
        hasMath: segHasMath,
        fontSize: seg.fontSize,
        explicitX: !!seg.explicitX,
        stepStart: seg.stepStart,
        stepEnd: seg.stepEnd,
      });
    }
  }
  return lines;
}

// 带箭头的线：用了 marker-start / marker-end，或者线头上贴着一个小三角。
// 没有箭头的不查：坐标轴、曲线、划掉的线本来就会穿过字
const ARROW_HEAD_MAX = 24;
const ARROW_MARKER_RE = /\bmarker-(?:start|end)\s*[=:]\s*["']?\s*url\(/i;

// 线、折线、路径走过的点，一段连续的线一个数组。只有直线的路径 parsePathGeometry 会当成没有面积丢掉，这里自己读
function parseConnectorLines(tag, attrs) {
  if (tag === 'line') {
    const [x1, y1, x2, y2] = ['x1', 'y1', 'x2', 'y2'].map((k) => parseSvgNumberAttr(attrs, k, 0));
    return [[{ x: x1, y: y1 }, { x: x2, y: y2 }]];
  }
  const nums = (t) => (t.match(/[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/gi) || []).map(Number);
  const pairs = (list) => list.flatMap((_, i) => (i % 2 || i + 1 >= list.length ? [] : [{ x: list[i], y: list[i + 1] }]));
  if (tag === 'polyline') {
    const m = /\bpoints\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
    return m ? [pairs(nums(m[1] ?? m[2] ?? ''))] : [];
  }
  const d = /(?:^|\s)d\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
  const src = d ? d[1] ?? d[2] ?? '' : '';
  if (/^[\sMLHV\d.,+-]*$/.test(src)) {
    const lines = [];
    for (const [, cmd, args] of src.matchAll(/([MLHV])([^MLHV]*)/g)) {
      const cur = lines[lines.length - 1];
      const last = cur && cur[cur.length - 1];
      if (cmd === 'M') lines.push(pairs(nums(args)));
      else if (!last) return [];
      else if (cmd === 'L') cur.push(...pairs(nums(args)));
      else for (const v of nums(args)) cur.push(cmd === 'H' ? { x: v, y: cur[cur.length - 1].y } : { x: cur[cur.length - 1].x, y: v });
    }
    return lines;
  }
  const geom = parsePathGeometry(attrs, { dx: 0, dy: 0 }, false);
  return geom ? geom.subpaths.map((sp) => sp.points) : [];
}

// 线段落在框里的长度（Liang–Barsky 裁剪）
function clippedLength(a, b, box) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  let t0 = 0;
  let t1 = 1;
  for (const [p, q] of [[-dx, a.x - box.left], [dx, box.right - a.x], [-dy, a.y - box.top], [dy, box.bottom - a.y]]) {
    if (p === 0) { if (q < 0) return 0; continue; }
    const r = q / p;
    if (p < 0) t0 = Math.max(t0, r); else t1 = Math.min(t1, r);
    if (t0 >= t1) return 0;
  }
  return Math.hypot(dx, dy) * (t1 - t0);
}

// 规则 C：箭头压在字上。只看字的笔画那一块（框往里收一圈），穿过去至少半个字才算；
// 线和字中间隔着一块不透明的底，说明线藏在底下，看不见，不算
function arrowsOverText(connectors, textEntries, solidShapes) {
  const hits = [];
  const heads = solidShapes.filter((sh) => sh.type === 'polygon' && sh.points.length === 3).map(shapeBox)
    .filter((h) => h.right - h.left <= ARROW_HEAD_MAX && h.bottom - h.top <= ARROW_HEAD_MAX);
  const atHead = (p) => p && heads.some((h) => p.x >= h.left - 3 && p.x <= h.right + 3 && p.y >= h.top - 3 && p.y <= h.bottom + 3);
  const arrows = connectors.filter((c) => c.hasMarker || c.lines.some((pts) => atHead(pts[0]) || atHead(pts[pts.length - 1])));
  for (const entry of textEntries) {
    const [a, b] = entry.matrix || IDENTITY_MATRIX;
    if (entry.unparseableTransform || !arrows.length || !(a > 0) || Math.abs(b) > 0.01) continue; // 转过的字不估
    for (const line of mergeTextLines(entry, entry.segments || [])) {
      const fs = line.fontSize * a;
      const w = line.estWidth * a;
      if (line.hasMath || !(w > 0) || !(fs > 0)) continue;
      const anchor = line.textAnchor || 'start';
      const left = line.x - (anchor === 'middle' ? w / 2 : anchor === 'end' ? w : 0);
      const box = { left: left + fs * 0.15, right: left + w - fs * 0.15, top: line.y - fs * 0.68, bottom: line.y - fs * 0.08 };
      const hit = arrows.some((ar) => {
        if (ar.stepStart > line.stepEnd || line.stepStart > ar.stepEnd) return false;
        let inside = 0;
        for (const pts of ar.lines) for (let i = 1; i < pts.length; i++) inside += clippedLength(pts[i - 1], pts[i], box);
        if (inside < fs * 0.5) return false;
        return !solidShapes.some((sh) => sh.fillAlpha >= MIN_SOLID_FILL_OPACITY && sh.order > ar.order && sh.order < entry.order
          && isPointInTransformedShape((box.left + box.right) / 2, (box.top + box.bottom) / 2, sh));
      });
      if (hit) hits.push(line.text.slice(0, 20));
    }
  }
  return hits;
}

// 规则 D：同页可见静态文本行包围盒重叠。按 CJK/拉丁混排字体的实际行盒（上行部 1.08em + 下行部 0.36em = 1.44em）
// 估算根坐标系包围盒：检出 13px/dy=16 与 15px/dy=20 等真实碰撞，同时放行基线纵距 >= 1.45 * fontSize 的正常多行排版。
const TEXT_BOX_ASCENT_RATIO = 1.08;
const TEXT_BOX_DESCENT_RATIO = 0.36;
const TEXT_OVERLAP_MIN_X = 2;
const TEXT_OVERLAP_MIN_Y = 1;

const plainMath = (t) => t.replace(/\\[A-Za-z]+/g, 'x').replace(/[\\${}^_]/g, '');

function textLineBoxes(textEntries, keepMath = false) {
  const boxes = [];
  for (const entry of textEntries) {
    if (entry.unparseableTransform || entry.fillAlpha === 0) continue;
    const [a, b, c, d] = entry.matrix || IDENTITY_MATRIX;
    if (!(a > 0) || !(d > 0) || Math.abs(b) > 0.01 || Math.abs(c) > 0.01) continue;
    const segments = Array.isArray(entry.segments) && entry.segments.length
      ? entry.segments
      : [{
          text: String(entry.raw || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(),
          x: entry.x,
          y: entry.y,
          fontSize: entry.fontSize ?? 14,
          isBold: !!entry.isBold,
          textAnchor: entry.textAnchor ?? null,
          explicitX: true,
          stepStart: entry.stepStart,
          stepEnd: entry.stepEnd,
        }];
    for (const line of mergeTextLines(entry, segments)) {
      if (!line.text || (line.hasMath && !keepMath) || line.stepStart > line.stepEnd) continue;
      const w = a * (line.hasMath ? estimateSvgTextWidth(plainMath(line.text), line.fontSize) : line.estWidth);
      const fsY = line.fontSize * d;
      if (!(w > 0) || !(fsY > 0)) continue;
      const anchor = line.textAnchor || 'start';
      const left = line.x - (anchor === 'middle' ? w / 2 : anchor === 'end' ? w : 0);
      boxes.push({
        text: line.text,
        x: line.x,
        y: line.y,
        left,
        right: left + w,
        top: line.y - fsY * TEXT_BOX_ASCENT_RATIO,
        bottom: line.y + fsY * TEXT_BOX_DESCENT_RATIO,
        stepStart: line.stepStart,
        stepEnd: line.stepEnd,
        order: entry.order,
        entry,
        explicitX: !!line.explicitX,
        inDataSay: !!entry.inDataSay,
        sayStep: entry.sayStep || 0,
      });
    }
  }
  return boxes;
}

function overlappingTextLines(textEntries, solidShapes) {
  const boxes = textLineBoxes(textEntries);
  const hits = [];
  for (let i = 0; i < boxes.length; i++) {
    const ba = boxes[i];
    for (let j = i + 1; j < boxes.length; j++) {
      const bb = boxes[j];
      if (ba.entry === bb.entry && (!ba.explicitX || !bb.explicitX)) continue;
      if (ba.stepStart > bb.stepEnd || bb.stepStart > ba.stepEnd) continue;
      const interLeft = Math.max(ba.left, bb.left);
      const interRight = Math.min(ba.right, bb.right);
      const ox = interRight - interLeft;
      if (ox <= TEXT_OVERLAP_MIN_X) continue;
      const interTop = Math.max(ba.top, bb.top);
      const interBottom = Math.min(ba.bottom, bb.bottom);
      const oy = interBottom - interTop;
      if (oy <= TEXT_OVERLAP_MIN_Y) continue;
      // template.html 的 collectCoveredSays 会在不同步 data-say 旁白纵向重叠超 30% 时自动藏掉旧旁白，同位置只留最新一句
      if (ba.inDataSay && bb.inDataSay && ba.sayStep > 0 && bb.sayStep > 0 && ba.sayStep !== bb.sayStep) {
        const minH = Math.min(ba.bottom - ba.top, bb.bottom - bb.top);
        if (oy > minH * 0.3) continue;
      }
      const loOrder = Math.min(ba.order, bb.order);
      const hiOrder = Math.max(ba.order, bb.order);
      const overlapStart = Math.max(ba.stepStart, bb.stepStart);
      const overlapEnd = Math.min(ba.stepEnd, bb.stepEnd);
      const cx = (interLeft + interRight) / 2;
      const cy = (interTop + interBottom) / 2;
      const masked = solidShapes.some(
        (sh) => sh.fillAlpha >= MIN_SOLID_FILL_OPACITY && !sh.unparseableTransform
          && sh.order > loOrder && sh.order < hiOrder
          && sh.stepStart <= overlapStart && sh.stepEnd >= overlapEnd
          && isPointInTransformedShape(cx, cy, sh),
      );
      if (masked) continue;
      hits.push({ a: ba, b: bb });
    }
  }
  return hits;
}

// 画出来的东西在页面坐标里占的框
function shapeBox(sh) {
  const local = sh.type === 'rect' ? [sh.x, sh.y, sh.x + sh.width, sh.y + sh.height]
    : sh.type === 'circle' ? [sh.cx - sh.r, sh.cy - sh.r, sh.cx + sh.r, sh.cy + sh.r]
      : sh.type === 'ellipse' ? [sh.cx - sh.rx, sh.cy - sh.ry, sh.cx + sh.rx, sh.cy + sh.ry]
        : [sh.minX, sh.minY, sh.maxX, sh.maxY];
  const m = sh.matrix || IDENTITY_MATRIX;
  const pts = [[0, 1], [2, 1], [0, 3], [2, 3]].map(([i, j]) => applyMatrix(m, local[i], local[j]));
  return { left: Math.min(...pts.map((p) => p.x)), right: Math.max(...pts.map((p) => p.x)), top: Math.min(...pts.map((p) => p.y)), bottom: Math.max(...pts.map((p) => p.y)) };
}

const MOVING_ATTRS = new Set(['x', 'y', 'width', 'height', 'transform']);
const isMoving = (motion) => !!motion && (motion.moving || isMoving(motion.parent));

function parseDashed(attrs) {
  let raw = null;
  for (const a of attrs) {
    if (a.lower === 'stroke-dasharray' && raw == null) raw = a.value;
    else if (a.lower === 'style') raw = /(?:^|;)\s*stroke-dasharray\s*:\s*([^;]+)/i.exec(String(a.value || ''))?.[1] ?? raw;
  }
  return raw == null ? null : /[1-9]/.test(raw);
}

const MAX_CHECKED_BOXES = 200;
const BOX_OVERLAP_MIN = 4;
const BOX_OVERLAP_MIN_ALPHA = 0.8;
const TAG_MAX_SIDE = 30;
const TAG_MAX_AREA_RATIO = 0.25;
const DECK_MIN_COVER = 0.5;
const OVERLAP_ON_PURPOSE_RE = /韦恩图|文氏图|\bvenn\b|(?:有意|故意|允许)重叠|重叠区域|重叠\s*\d+|两个集合的交集|\boverlap\s+on\s+purpose\b/i;
const SCALE_FREE_RE = /(?:不|未|没|非)(?:有)?(?:完全)?(?:按|成)?比例|非等比|对数(?:刻度|坐标|轴|尺)|\blog\s*(?:刻度|坐标|轴|scale)|截断|断轴|\bnot to scale\b/i;

const spanX = (b) => b.right - b.left;
const spanY = (b) => b.bottom - b.top;
const centerX = (b) => (b.left + b.right) / 2;
const centerY = (b) => (b.top + b.bottom) / 2;
const overlapX = (a, b) => Math.min(a.right, b.right) - Math.max(a.left, b.left);
const overlapY = (a, b) => Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
const holdsCenter = (b, t) => centerX(t) >= b.left && centerX(t) <= b.right && centerY(t) >= b.top && centerY(t) <= b.bottom;
const isOnPage = (it, page) => it.stepStart <= page && it.stepEnd >= page;
const quoteLabel = (t) => `「${t.trim().slice(0, 16)}」`;

function labelsByBox(boxes, lines) {
  const owned = new Map(boxes.map((b) => [b, []]));
  for (const line of lines) {
    let best = null;
    for (const b of boxes) {
      if (b.order < line.order && holdsCenter(b, line) && (!best || spanX(b) * spanY(b) < spanX(best) * spanY(best))) best = b;
    }
    if (best) owned.get(best).push(line);
  }
  return owned;
}

function boxesCollide(a, b, owned) {
  const ox = overlapX(a, b);
  const oy = overlapY(a, b);
  if (ox <= BOX_OVERLAP_MIN || oy <= BOX_OVERLAP_MIN) return false;
  if ([a, b].some((s) => ox >= spanX(s) - BOX_OVERLAP_MIN && oy >= spanY(s) - BOX_OVERLAP_MIN)) return false;
  const [under, over] = a.order < b.order ? [a, b] : [b, a];
  if (owned.get(under).some((t) => overlapX(t, over) > BOX_OVERLAP_MIN && overlapY(t, over) > BOX_OVERLAP_MIN)) return true;
  const areaA = spanX(a) * spanY(a);
  const areaB = spanX(b) * spanY(b);
  const [small, smallArea, bigArea] = areaA < areaB ? [a, areaA, areaB] : [b, areaB, areaA];
  if (Math.min(spanX(small), spanY(small)) <= TAG_MAX_SIDE && smallArea <= bigArea * TAG_MAX_AREA_RATIO) return false;
  if (smallArea >= bigArea * 0.7 && (ox * oy) / smallArea >= DECK_MIN_COVER) return false;
  const crosses = (p, q) => p.top < q.top - 1 && p.bottom > q.bottom + 1 && q.left < p.left - 1 && q.right > p.right + 1;
  return !crosses(a, b) && !crosses(b, a);
}

const NUMBER_RE = /[+\-−]?\d+(?:,\d{3})*(?:\.\d+)?/g;
const UNIT_RE = /^\s*(%|％|tokens?\b|bits?\b|bytes?\b|(?:[KMGT]i?)?B(?:\/s)?\b|(?:[kKMGT])?Hz\b|ms\b|[μµun]s\b|s\b|min\b|h\b|[KkMGT]\b|x\b|×|分钟|小时|毫秒|微秒|纳秒|秒|字节|万亿|[天位次个条字元倍万亿千页块份人])/;
const FIELD_WIDTH_UNIT_RE = /^(?:位|bits?|字节|bytes?)$/;
const UNIT_SCALE = new Map([
  ['ns', ['time', 1e-9]], ['纳秒', ['time', 1e-9]],
  ['μs', ['time', 1e-6]], ['µs', ['time', 1e-6]], ['us', ['time', 1e-6]], ['微秒', ['time', 1e-6]],
  ['ms', ['time', 1e-3]], ['毫秒', ['time', 1e-3]],
  ['s', ['time', 1]], ['秒', ['time', 1]],
  ['min', ['time', 60]], ['分钟', ['time', 60]],
  ['h', ['time', 3600]], ['小时', ['time', 3600]],
  ['B', ['bytes', 1]], ['byte', ['bytes', 1]], ['bytes', ['bytes', 1]], ['字节', ['bytes', 1]],
  ['KB', ['bytes', 1e3]], ['MB', ['bytes', 1e6]], ['GB', ['bytes', 1e9]], ['TB', ['bytes', 1e12]],
  ['KiB', ['bytes', 1024]], ['MiB', ['bytes', 1024 ** 2]], ['GiB', ['bytes', 1024 ** 3]], ['TiB', ['bytes', 1024 ** 4]],
  ['B/s', ['bandwidth', 1]],
  ['KB/s', ['bandwidth', 1e3]], ['MB/s', ['bandwidth', 1e6]], ['GB/s', ['bandwidth', 1e9]], ['TB/s', ['bandwidth', 1e12]],
  ['KiB/s', ['bandwidth', 1024]], ['MiB/s', ['bandwidth', 1024 ** 2]], ['GiB/s', ['bandwidth', 1024 ** 3]], ['TiB/s', ['bandwidth', 1024 ** 4]],
  ['Hz', ['freq', 1]], ['kHz', ['freq', 1e3]], ['KHz', ['freq', 1e3]], ['MHz', ['freq', 1e6]], ['GHz', ['freq', 1e9]], ['THz', ['freq', 1e12]],
  ['', ['count', 1]],
  ['k', ['count', 1e3]], ['K', ['count', 1e3]], ['千', ['count', 1e3]],
  ['万', ['count', 1e4]],
  ['M', ['count', 1e6]],
  ['亿', ['count', 1e8]],
  ['G', ['count', 1e9]],
  ['T', ['count', 1e12]], ['万亿', ['count', 1e12]],
]);
const unitScale = (unit) => UNIT_SCALE.get(unit) ?? [unit, 1];

function readLabelNumber(text) {
  const t = plainMath(text).trim();
  const found = [...t.matchAll(NUMBER_RE)];
  if (found.length !== 1 || /[<>≤≥^/×*÷⁰¹²³⁴⁵⁶⁷⁸⁹:：]\s*[+\-−]?\d|\d\s*[+*÷/^:：⁰¹²³⁴⁵⁶⁷⁸⁹]/.test(t)) return null;
  const [raw] = found[0];
  const before = t.slice(0, found[0].index);
  const after = t.slice(found[0].index + raw.length);
  if (/[A-Za-z\u0370-\u03ff_.#]$|第\s*$/.test(before) || (/^[+\-−]/.test(raw) && /[A-Za-z\u0370-\u03ff0-9)）]\s*$/.test(before))) return null;
  const unit = UNIT_RE.exec(after)?.[1] ?? '';
  if (!unit && /^(?:[A-Za-z_]|\s*(?:年|月|日|号|步|层|级|章|轮|点|时|期|维))/.test(after)) return null;
  const value = Math.abs(Number(raw.replace(/,/g, '').replace('−', '-')));
  return value > 0 ? { value, unit: unit.replace('％', '%'), signed: /^[+\-−]/.test(raw), name: before.trim() } : null;
}

const looksLikeIndexes = (nums) => {
  if (nums.some((n) => n.unit || n.signed || !Number.isInteger(n.value))) return false;
  const sorted = nums.map((n) => n.value).sort((a, b) => a - b);
  return sorted.every((v, i) => !i || v - sorted[i - 1] === 1) || (!!nums[0].name && nums.every((n) => n.name === nums[0].name));
};

const alongX = (b) => ({ ...b, from: b.left, to: b.right, near: b.top, far: b.bottom, len: spanX(b), thick: spanY(b) });
const alongY = (b) => ({ ...b, from: -b.bottom, to: -b.top, near: b.left, far: b.right, len: spanY(b), thick: spanX(b) });
const close = (a, b) => Math.abs(a - b) <= 1.5;
const BAR_JOIN_GAP = 4;
const BAR_LABEL_GAP = 24;
const BAR_SIDE_LABEL_GAP = 60;

function joinedBars(bars) {
  const runs = [];
  for (const bar of [...bars].sort((a, b) => a.near - b.near || a.from - b.from)) {
    const run = runs.find((r) => {
      const last = r[r.length - 1];
      return close(last.near, bar.near) && close(last.far, bar.far) && bar.from - last.to >= -1.5 && bar.from - last.to <= BAR_JOIN_GAP;
    });
    if (run) run.push(bar); else runs.push([bar]);
  }
  return runs.filter((r) => r.length > 1);
}

function baselineBars(bars) {
  const groups = [];
  const used = new Set();
  for (const first of bars) {
    if (used.has(first)) continue;
    const same = bars.filter((b) => !used.has(b) && close(b.thick, first.thick));
    let best = null;
    for (const axis of [first.from, first.to]) {
      const group = same.filter((b) => close(b.from, axis) || close(b.to, axis)).sort((a, b) => a.near - b.near);
      if (group.length < 2 || group.some((b, i) => i && b.near < group[i - 1].far - 1.5)) continue;
      if (!best || group.length > best.group.length) best = { axis, group };
    }
    if (!best) continue;
    best.group.forEach((b) => used.add(b));
    groups.push(best.group.map((b) => (close(b.from, best.axis) ? b : { ...b, from: -b.to, to: -b.from, flipped: true })));
  }
  return groups;
}

function barLabel(bar, lines, joined) {
  const at = (t) => {
    const p = alongX(t);
    const q = alongY(t);
    const along = bar.vertical ? q : p;
    const flip = bar.flipped ? [-along.to, -along.from] : [along.from, along.to];
    return { from: flip[0], to: flip[1], mid: (flip[0] + flip[1]) / 2, near: along.near, far: along.far, cross: (along.near + along.far) / 2 };
  };
  const sameBand = (p) => p.cross >= bar.near - 6 && p.cross <= bar.far + 6;
  const beside = (p, gap) => p.mid >= bar.from - 12 && p.mid <= bar.to + 12
    && ((p.far <= bar.near + 3 && bar.near - p.far <= gap) || (p.near >= bar.far - 3 && p.near - bar.far <= gap));
  const inside = (p) => p.mid >= bar.from && p.mid <= bar.to && p.cross >= bar.near && p.cross <= bar.far;
  const atEnd = (p) => sameBand(p) && p.from >= bar.to - 6 && p.from - bar.to <= (bar.vertical ? BAR_LABEL_GAP : BAR_SIDE_LABEL_GAP);
  const atStart = (p) => sameBand(p) && p.to <= bar.from + 6 && bar.from - p.to <= (bar.vertical ? BAR_LABEL_GAP : BAR_SIDE_LABEL_GAP);
  const gap = bar.vertical ? BAR_SIDE_LABEL_GAP : 12;
  const tiers = joined ? [inside, (p) => beside(p, gap)] : [inside, atEnd, (p) => beside(p, gap), atStart];
  for (const tier of tiers) {
    const hits = lines.filter((t) => tier(at(t)));
    if (hits.length > 1) return null;
    if (hits.length) return { t: hits[0], num: hits[0].num, inside: tier === inside };
  }
  return null;
}

function wrongBars(group, lines, joined) {
  const read = group.map((bar) => ({ bar, label: barLabel(bar, lines, joined) }));
  if (read.some((r) => !r.label) || new Set(read.map((r) => r.label.t)).size < read.length) return null;
  const nums = read.map((r) => r.label.num);
  if (looksLikeIndexes(nums)) return null;
  const scaled = read.map((r) => {
    const [dim, factor] = unitScale(r.label.num.unit);
    return { ...r, dim, val: r.label.num.value * factor };
  });
  if (scaled.some((r) => r.dim !== scaled[0].dim)) return null;
  if (joined && nums.every((n) => FIELD_WIDTH_UNIT_RE.test(n.unit))) return null;
  const sizedToText = (r, pad) => r.label.inside && r.bar.len <= (r.bar.vertical ? spanY(r.label.t) : spanX(r.label.t)) + pad;
  if (!joined && scaled.every((r) => sizedToText(r, r.bar.vertical ? 32 : 80))) return null;
  const lens = group.map((b) => b.len);
  if (Math.max(...lens) < Math.min(...lens) * 1.1) return null;
  let agree = 0;
  let pairs = 0;
  scaled.forEach((r, i) => scaled.slice(i + 1).forEach((q) => {
    const dv = r.val - q.val;
    if (!dv) return;
    pairs++;
    if ((r.bar.len - q.bar.len) * dv > 0) agree++;
  }));
  if (agree * 3 < pairs * 2) return null;
  const top = scaled.reduce((m, r) => (r.val > m.val ? r : m));
  const wrong = [];
  for (const r of scaled) {
    const want = (r.val / top.val) * top.bar.len;
    const ratio = r.bar.len / want;
    if (Math.abs(r.bar.len - want) <= 8 || (ratio >= 0.75 && ratio <= 1.33)) continue;
    if (ratio > 1 && ratio < 4 && sizedToText(r, r.bar.vertical ? 16 : 32)) continue;
    wrong.push({ ...r, want });
  }
  return wrong.length ? { top, wrong } : null;
}

function mismatchedBars(shapes, lines) {
  const out = [];
  for (const vertical of [false, true]) {
    const all = shapes.map((b) => ({ ...(vertical ? alongY(b) : alongX(b)), vertical, box: b }));
    const bars = all.filter((b) => !all.some((o) => o !== b && close(o.near, b.near) && close(o.far, b.far)
      && o.from >= b.from - 1.5 && o.to <= b.to + 1.5 && o.len < b.len - 1.5));
    const runs = joinedBars(bars);
    const inRun = new Set(runs.flat());
    for (const [groups, joined] of [[runs, true], [baselineBars(bars.filter((b) => !inRun.has(b))), false]]) {
      for (const g of groups) {
        const bad = wrongBars(g, lines, joined);
        if (bad) out.push(bad);
      }
    }
  }
  return out;
}

function checkFigureShapes(solidShapes, textEntries, { title, alt, pages }) {
  const boxes = solidShapes
    .filter((sh) => sh.type === 'rect' && !sh.unparseableTransform && !sh.dashed && !sh.inDataSay && !isMoving(sh.motion)
      && Math.abs(sh.matrix[1]) < 0.01 && Math.abs(sh.matrix[2]) < 0.01)
    .map((sh) => ({ ...shapeBox(sh), order: sh.order, alpha: sh.fillAlpha, stepStart: sh.stepStart, stepEnd: sh.stepEnd }));
  const overlaps = new Map();
  const bars = new Map();
  if (boxes.length < 2 || boxes.length > MAX_CHECKED_BOXES) return { overlaps: [], bars: [] };
  const allLines = textLineBoxes(textEntries, true);
  const said = [title, ...allLines.map((t) => t.text)].join('\n');
  const lines = allLines.filter((t) => !t.inDataSay).map((t) => ({ ...t, num: readLabelNumber(t.text) }));
  const checkOverlap = !OVERLAP_ON_PURPOSE_RE.test(`${said}\n${alt || ''}`);
  const checkScale = !SCALE_FREE_RE.test(said);
  for (let page = 1; page <= pages; page++) {
    const on = pages > 1 ? `第 ${page} 页` : '';
    const seenBoxes = boxes.filter((b) => isOnPage(b, page));
    const seenLines = lines.filter((t) => isOnPage(t, page));
    if (checkOverlap) {
      const solid = seenBoxes.filter((b) => b.alpha >= BOX_OVERLAP_MIN_ALPHA);
      const owned = labelsByBox(solid, seenLines);
      const named = solid.filter((b) => owned.get(b).length);
      named.forEach((a, i) => named.slice(i + 1).forEach((b) => {
        const key = `${a.order}-${b.order}`;
        if (overlaps.has(key) || !boxesCollide(a, b, owned)) return;
        overlaps.set(key, `${on}${quoteLabel(owned.get(a)[0].text)}和${quoteLabel(owned.get(b)[0].text)}两个框互相压住了（重叠 ${Math.round(overlapX(a, b))}×${Math.round(overlapY(a, b))}）；挪开其中一个，中间至少留 8，和它相连的箭头、字一起挪；本来就要画成重叠的，把其中一个改成虚线框或半透明`);
      }));
    }
    if (checkScale) {
      for (const { top, wrong } of mismatchedBars(seenBoxes, seenLines.filter((t) => t.num))) {
        const key = wrong.map((w) => w.bar.box.order).join('-');
        if (bars.has(key)) continue;
        const list = wrong.slice(0, 3).map((w) => `${quoteLabel(w.label.t.text)}该长约 ${Math.max(1, Math.round(w.want))}，现在是 ${Math.round(w.bar.len)}`).join('；');
        bars.set(key, `${on}条的长短和数字对不上：照${quoteLabel(top.label.t.text)}画的 ${Math.round(top.bar.len)} 来算，${list}；同一组的条从 0 起按数字成比例，太小的画 4–6 宽、数字标在条外面，没法按比例就在图里写明「示意，不按比例」`);
      }
    }
  }
  return { overlaps: [...overlaps.values()], bars: [...bars.values()] };
}

const boxOf = (boxes) => ({
  left: Math.min(...boxes.map((b) => b.left)), right: Math.max(...boxes.map((b) => b.right)),
  top: Math.min(...boxes.map((b) => b.top)), bottom: Math.max(...boxes.map((b) => b.bottom)),
});
// b 有多大一部分被 n 盖住
function coveredBy(b, n) {
  const w = Math.min(b.right, n.right) - Math.max(b.left, n.left);
  const h = Math.min(b.bottom, n.bottom) - Math.max(b.top, n.top);
  return w > 0 && h > 0 ? (w * h) / ((b.right - b.left) * (b.bottom - b.top) || 1) : 0;
}

// 翻到下一页，上一页画好的东西凭空没了：至少 3 样实心图形消失，原地没有新东西顶替。
// 换成同一块地方的另一幅画不算；高亮框、一两个会动的点本来就该来了又走，也不算
const MIN_VANISHED_SHAPES = 3;
function vanishedPages(solidShapes, rects, lastStep) {
  const out = [];
  const shapes = solidShapes.filter((sh) => !sh.unparseableTransform);
  const outlines = rects.map((r) => ({ ...r, type: 'rect' }));
  for (let page = 1; page < lastStep; page++) {
    const gone = shapes.filter((sh) => sh.stepEnd === page && sh.stepStart <= page && sh.fillAlpha >= 0.3).map(shapeBox);
    if (gone.length < MIN_VANISHED_SHAPES) continue;
    const fresh = shapes.filter((sh) => sh.stepStart === page + 1).map(shapeBox);
    if (fresh.length && coveredBy(boxOf(gone), boxOf(fresh)) >= 0.3) continue;
    const marks = [...fresh, ...outlines.filter((r) => r.stepStart === page + 1).map(shapeBox)];
    const lost = gone.filter((b) => !marks.some((n) => coveredBy(b, n) >= 0.3));
    if (lost.length >= MIN_VANISHED_SHAPES) out.push({ page, count: lost.length });
  }
  return out;
}

function parseStepRange(attrs) {
  let stepRange = null;
  let sayStart = null;
  for (const a of attrs) {
    if (a.lower === 'data-step') {
      const m = /^\s*(\d+)\s*(?:-\s*(\d+)\s*)?$/.exec(String(a.value || ''));
      if (m) {
        const start = Number(m[1]);
        const end = m[2] != null ? Number(m[2]) : Infinity;
        stepRange = [start, end];
      }
    } else if (a.lower === 'data-say') {
      const m = /^\s*(\d+)\s*$/.exec(String(a.value || ''));
      if (m) {
        const n = Number(m[1]);
        if (n >= 1) sayStart = n;
      }
    }
  }
  if (stepRange && sayStart != null) {
    return [Math.max(stepRange[0], sayStart), stepRange[1]];
  }
  if (stepRange) return stepRange;
  if (sayStart != null) return [sayStart, Infinity];
  return null;
}

function subtractStepRange(intervals, cutStart, cutEnd) {
  const next = [];
  for (const [start, end] of intervals) {
    if (cutEnd < start || cutStart > end) {
      next.push([start, end]);
      continue;
    }
    if (cutStart > start) {
      next.push([start, cutStart - 1]);
    }
    if (cutEnd < end) {
      next.push([cutEnd + 1, end]);
    }
  }
  return next;
}

// 校验单张 SVG 的结构、大小、标签平衡、禁用标签、步骤一致性和文字密度
export function validateSvgMarkup(svg, opts = {}) {
  const {
    where = '',
    steps = null,
    card = false,
    maxBytes = MAX_SVG_BYTES,
    maxWordsPerText = MAX_LABEL_UNITS,
    maxTotalWords = MAX_LABEL_TOTAL_UNITS,
    maxSayUnitsPerStep = MAX_SAY_UNITS_PER_STEP,
    minPrimitiveRatio = MIN_PRIMITIVE_RATIO,
    minStructuralTextCount = MIN_STRUCTURAL_TEXT_COUNT,
    highDensityTextWords = HIGH_DENSITY_TEXT_WORDS,
    checkDensity = true,
    title = '',
    alt = '',
    _suppressUnescapedLt = false,
  } = opts;
  const prefix = where ? `${where}：` : '';
  const errors = [];
  const warnings = [];
  const gates = createGateMap(true, SVG_QUALITY_GATES);
  const metrics = {
    bytes: 0,
    viewBox: null,
    textCount: 0,
    maxTextWords: 0,
    totalWords: 0,
    labelTextCount: 0,
    labelWords: 0,
    dataSayTextCount: 0,
    dataSayWords: 0,
    dataSayGroupCount: 0,
    maxDataSayGroupWords: 0,
    primitiveCount: 0,
    connectorCount: 0,
    nonRectShapeCount: 0,
    rectCount: 0,
    nestedRectPairs: 0,
    hasStructuralEncoding: false,
    highlightInkMismatches: 0,
    alignmentIssues: 0,
    boxOverlaps: 0,
    barScaleMismatches: 0,
    dataSteps: [],
    dataSays: [],
  };

  const src = stripSvgProlog(typeof svg === 'string' ? svg : '');
  metrics.bytes = Buffer.byteLength(src, 'utf8');

  // Gate: svg_root_and_viewbox
  if (!/^\s*<svg[\s>][\s\S]*<\/svg>\s*$/i.test(src)) {
    gates.svg_root_and_viewbox = false;
    errors.push(`${prefix}svg 必须是完整的 <svg>…</svg> 根元素`);
  } else {
    const vb = parseViewBox(src);
    metrics.viewBox = vb;
    if (!vb) {
      gates.svg_root_and_viewbox = false;
      errors.push(`${prefix}svg 缺少合法的 viewBox（需要 4 个数字且宽高大于 0）`);
    } else if (card === true && (vb.width > CARD_MAX_VIEWBOX_WIDTH || vb.height > CARD_MAX_VIEWBOX_HEIGHT)) {
      gates.svg_root_and_viewbox = false;
      errors.push(`${prefix}侧栏备注卡片（300px 窄卡）svg 的 viewBox 尺寸超限（当前 ${vb.width}×${vb.height}，上限宽 ≤ ${CARD_MAX_VIEWBOX_WIDTH}、高 ≤ ${CARD_MAX_VIEWBOX_HEIGHT}，建议高 ≤ ${CARD_SOFT_VIEWBOX_HEIGHT}）`);
    } else if (card === true && vb.height > CARD_SOFT_VIEWBOX_HEIGHT) {
      warnings.push(`${prefix}侧栏备注卡片（300px 窄卡）svg 的 viewBox 高度偏高（当前 ${vb.width}×${vb.height}，建议高 ≤ ${CARD_SOFT_VIEWBOX_HEIGHT}、上限 ≤ ${CARD_MAX_VIEWBOX_HEIGHT}）`);
    }
  }

  // Gate: svg_size_limit
  if (metrics.bytes > maxBytes) {
    gates.svg_size_limit = false;
    errors.push(`${prefix}svg 体积过大（${metrics.bytes} 字节，上限 ${maxBytes} 字节）`);
  }

  // Tokenize for balanced tags, forbidden tags, SMIL/attribute policy, categorized primitives, rect geometry, and text spans
  const tokens = tokenizeSvg(src);
  const stack = [];
  const forbiddenFound = new Set();
  const disallowedFound = new Set();
  const invalidDataAnims = new Set();
  const smilViolations = [];
  let eventHandlerFound = false;
  let jsUriFound = false;
  let externalRefFound = false;
  let smilCount = 0;
  let unescapedLtCount = 0;
  let paintOrder = 0;
  const rects = [];
  const solidShapes = [];
  const connectors = [];
  const rootBgDecls = [];
  const textEntries = [];
  let activeText = null;
  let saySeq = 0;
  const DEFS_CONTAINERS = new Set(['defs', 'marker', 'clippath', 'mask']);
  const TEXT_NON_RENDER_TAGS = new Set(['title', 'desc', 'metadata']);
  const flushActiveTextSegment = (endPos) => {
    if (!activeText || activeText.ignoredDepth > 0 || endPos <= activeText.cursorPos) return;
    const rawSlice = src.slice(activeText.cursorPos, endPos);
    const plain = rawSlice.replace(/\s+/g, ' ').trim();
    if (!plain) return;
    const spanFrame = activeText.spanStack[activeText.spanStack.length - 1];
    const inTextPath = activeText.textPathDepth > 0;
    const gPt = inTextPath ? { x: null, y: null } : applyMatrix(activeText.matrix, activeText.curX, activeText.curY);
    activeText.segments.push({
      text: plain,
      x: gPt.x,
      y: gPt.y,
      fill: spanFrame ? spanFrame.fill : activeText.fill,
      fillAlpha: spanFrame ? spanFrame.fillAlpha : activeText.fillAlpha,
      fontSize: spanFrame ? spanFrame.fontSize : activeText.fontSize,
      isBold: spanFrame ? spanFrame.isBold : activeText.isBold,
      textAnchor: spanFrame ? spanFrame.textAnchor : activeText.textAnchor,
      explicitX: !!activeText.segExplicitX,
      missingXWithDy: spanFrame ? !!spanFrame.missingXWithDy : false,
      unparseableTransform: activeText.unparseableTransform,
      stepStart: spanFrame ? spanFrame.stepStart : activeText.stepStart,
      stepEnd: spanFrame ? spanFrame.stepEnd : activeText.stepEnd,
    });
    activeText.segExplicitX = false;
    if (spanFrame && spanFrame.missingXWithDy) spanFrame.missingXWithDy = false;
  };

  for (const tok of tokens) {
    if (tok.type === 'unescaped_lt') {
      unescapedLtCount++;
      continue;
    }
    if (tok.type === 'error') {
      gates.svg_balanced_tags = false;
      errors.push(`${prefix}${tok.message}`);
      continue;
    }
    const parentFrame = stack.length ? stack[stack.length - 1] : null;
    const curDefsDepth = parentFrame ? parentFrame.defsDepth : 0;
    const curDataSayDepth = parentFrame ? parentFrame.dataSayDepth : 0;
    const curSayId = parentFrame ? parentFrame.sayId : 0;
    const curSayStep = parentFrame ? parentFrame.sayStep : 0;
    const curOffset = parentFrame ? { dx: parentFrame.dx, dy: parentFrame.dy } : { dx: 0, dy: 0 };
    const curMatrix = parentFrame ? parentFrame.matrix : IDENTITY_MATRIX;
    const curUnparseableTransform = parentFrame ? parentFrame.unparseableTransform : false;
    const curFill = parentFrame ? parentFrame.fill : null;
    const curFillRule = parentFrame ? parentFrame.fillRule : 'nonzero';
    const curOpacity = parentFrame ? parentFrame.opacity : 1;
    const curFillOpacity = parentFrame ? parentFrame.fillOpacity : 1;
    const curFontWeightBold = parentFrame ? parentFrame.isBold : false;
    const curTextAnchor = parentFrame ? parentFrame.textAnchor : null;
    const curStepStart = parentFrame ? parentFrame.stepStart : 1;
    const curStepEnd = parentFrame ? parentFrame.stepEnd : Infinity;
    const curDashed = parentFrame ? parentFrame.dashed : false;
    const motion = { moving: false, parent: parentFrame ? parentFrame.motion : null };

    if (tok.type === 'open' || tok.type === 'self') {
      if (FORBIDDEN_SVG_TAG_SET.has(tok.lower)) {
        forbiddenFound.add(tok.tag);
      } else if (!ALLOWED_SVG_TAG_SET.has(tok.lower)) {
        disallowedFound.add(tok.tag);
      }
      const attrs = tok.parsedAttrs ?? parseSvgAttributes(tok.attrs);
      if (tok.lower === 'svg' && stack.length === 0) {
        rootBgDecls.push(...parseRootBackgroundDecls(attrs));
      }
      const ownFill = parseFillToken(attrs);
      const effectiveFill = ownFill ?? curFill;
      const ownFillRule = parseFillRule(attrs);
      const effectiveFillRule = ownFillRule ?? curFillRule;
      const ownOpacity = parseOpacityProps(attrs);
      const effectiveOpacity = curOpacity * (ownOpacity.opacity ?? 1);
      const effectiveFillOpacity = ownOpacity.fillOpacity ?? curFillOpacity;
      const effectiveFillAlpha = effectiveOpacity * effectiveFillOpacity;
      const effectiveFontWeightBold = parseFontWeightBold(tok.attrs, curFontWeightBold);
      const ownTextAnchor = parseTextAnchor(attrs);
      const effectiveTextAnchor = ownTextAnchor ?? curTextAnchor;
      const ownTransform = parseSvgTransformMatrix(tok.attrs);
      const effectiveMatrix = multiplyMatrix(curMatrix, ownTransform.matrix);
      const effectiveUnparseableTransform = curUnparseableTransform || ownTransform.unparseable;
      const ownStepRange = parseStepRange(attrs);
      const effectiveStepStart = ownStepRange ? Math.max(curStepStart, ownStepRange[0]) : curStepStart;
      const effectiveStepEnd = ownStepRange ? Math.min(curStepEnd, ownStepRange[1]) : curStepEnd;
      const effectiveDashed = parseDashed(attrs) ?? curDashed;
      const isSmil = SMIL_TAG_SET.has(tok.lower);
      if (isSmil) smilCount++;
      let smilAttrName = null;

      for (const a of attrs) {
        const val = String(a.value || '').trim();
        if (/^on[a-z]+$/i.test(a.lower)) {
          eventHandlerFound = true;
          continue;
        }
        if (a.lower === 'href' || a.lower === 'xlink:href') {
          if (JS_URI_RE.test(val)) jsUriFound = true;
          else if (!val.startsWith('#')) externalRefFound = true;
        }
        if (EXTERNAL_URL_RE.test(val)) {
          externalRefFound = true;
        }
        if (JS_URI_RE.test(val)) {
          jsUriFound = true;
        }
        if (a.lower === 'data-anim' || a.lower === 'data-motion') {
          if (!val || !ALLOWED_DATA_ANIM_SET.has(val.toLowerCase())) {
            invalidDataAnims.add(`${a.name}="${val}"`);
          }
        }
        if (isSmil) {
          if (!SMIL_ATTR_SET.has(a.lower)) {
            smilViolations.push(`<${tok.tag}> 包含非白名单属性 ${a.name}`);
            continue;
          }
          if (a.lower === 'attributename') {
            smilAttrName = val;
            if (parentFrame && MOVING_ATTRS.has(val.toLowerCase())) parentFrame.motion.moving = true;
            if (!ALLOWED_SMIL_ATTR_NAME_SET.has(val.toLowerCase())) {
              smilViolations.push(`<${tok.tag}> 的 attributeName="${val}" 不在安全视觉属性白名单中`);
            }
          } else if (a.lower === 'type' && tok.lower === 'animatetransform') {
            if (!ALLOWED_TRANSFORM_TYPE_SET.has(val.toLowerCase())) {
              smilViolations.push(`<${tok.tag}> 的 type="${val}" 不合法`);
            }
          } else if (a.lower === 'dur') {
            const ms = parseSmilDurationMs(val);
            if (ms == null || ms < SVG_POLICY.minSmilDurMs) {
              smilViolations.push(`<${tok.tag}> 的 dur="${val}" 非法或低于最小周期 ${SVG_POLICY.minSmilDurMs}ms`);
            }
          } else if (a.lower === 'begin' && val) {
            if (!SAFE_SMIL_BEGIN_RE.test(val)) {
              smilViolations.push(`<${tok.tag}> 的 begin="${val}" 仅允许安全时钟值（如 0s/0.5s/200ms/indefinite）`);
            }
          } else if (a.lower === 'fill' && val) {
            if (!ALLOWED_SMIL_FILL_SET.has(val.toLowerCase())) {
              smilViolations.push(`<${tok.tag}> 的 fill="${val}" 仅允许 freeze 或 remove`);
            }
          } else if (a.lower === 'calcmode' && val) {
            if (!ALLOWED_CALC_MODE_SET.has(val.toLowerCase())) {
              smilViolations.push(`<${tok.tag}> 的 calcMode="${val}" 不合法`);
            }
          }
        }
      }
      if (isSmil && !smilAttrName) {
        smilViolations.push(`<${tok.tag}> 缺少合法的 attributeName 属性`);
      }
      if (curDefsDepth === 0) {
        // 对齐 vendor/vl-svg.css 中 .dw > svg 的默认 fill: var(--ink) 继承行为：
        // 未显式声明 fill（且未继承 fill="none"）的图形在浏览器中默认以 var(--ink) 实心填充
        const resolvedShapeFill = effectiveFill ?? '--ink';
        const shapeFillImplicit = effectiveFill == null;
        const isVisibleFill = resolvedShapeFill !== 'none' && effectiveFillAlpha > 0;
        const zeroOffset = { dx: 0, dy: 0 };
        if (CONNECTOR_PRIMITIVE_TAGS.has(tok.lower)) {
          metrics.connectorCount++;
          metrics.primitiveCount++;
          if (!effectiveUnparseableTransform) {
            connectors.push({
              hasMarker: ARROW_MARKER_RE.test(tok.attrs),
              lines: parseConnectorLines(tok.lower, tok.attrs).map((pts) => pts.map((p) => applyMatrix(effectiveMatrix, p.x, p.y))),
              order: paintOrder + 0.5, // 夹在前后两个图形之间：path 自己的填充另占一个序号
              stepStart: effectiveStepStart,
              stepEnd: effectiveStepEnd,
            });
          }
          if (tok.lower === 'path' && isVisibleFill) {
            const geom = parsePathGeometry(tok.attrs, zeroOffset, false);
            if (geom) {
              solidShapes.push({
                type: 'path',
                ...geom,
                fill: resolvedShapeFill,
                fillImplicit: shapeFillImplicit,
                fillAlpha: effectiveFillAlpha,
                fillRule: effectiveFillRule,
                matrix: effectiveMatrix,
                invMatrix: invertMatrix(effectiveMatrix),
                unparseableTransform: effectiveUnparseableTransform,
                order: ++paintOrder,
                stepStart: effectiveStepStart,
                stepEnd: effectiveStepEnd,
              });
            }
          }
        } else if (NON_RECT_SHAPE_TAGS.has(tok.lower)) {
          metrics.nonRectShapeCount++;
          metrics.primitiveCount++;
          let geom = null;
          if (tok.lower === 'circle') geom = parseCircleGeometry(tok.attrs, zeroOffset, metrics.viewBox, false);
          else if (tok.lower === 'ellipse') geom = parseEllipseGeometry(tok.attrs, zeroOffset, metrics.viewBox, false);
          else if (tok.lower === 'polygon') geom = parsePolygonGeometry(tok.attrs, zeroOffset, false);
          if (geom && isVisibleFill) {
            solidShapes.push({
              type: tok.lower,
              ...geom,
              fill: resolvedShapeFill,
              fillImplicit: shapeFillImplicit,
              fillAlpha: effectiveFillAlpha,
              fillRule: effectiveFillRule,
              matrix: effectiveMatrix,
              invMatrix: invertMatrix(effectiveMatrix),
              unparseableTransform: effectiveUnparseableTransform,
              order: ++paintOrder,
              stepStart: effectiveStepStart,
              stepEnd: effectiveStepEnd,
            });
          }
        } else if (RECT_CONTAINER_TAGS.has(tok.lower)) {
          metrics.rectCount++;
          metrics.primitiveCount++;
          const geom = parseRectGeometry(tok.attrs, curOffset, metrics.viewBox);
          if (geom) {
            const rectOrder = ++paintOrder;
            const rectRec = {
              ...geom,
              fill: resolvedShapeFill,
              order: rectOrder,
              stepStart: effectiveStepStart,
              stepEnd: effectiveStepEnd,
            };
            rects.push(rectRec);
            if (isVisibleFill) {
              const localGeom = parseRectGeometry(tok.attrs, zeroOffset, metrics.viewBox, false);
              if (localGeom) {
                solidShapes.push({
                  type: 'rect',
                  ...localGeom,
                  dashed: effectiveDashed,
                  motion,
                  inDataSay: curDataSayDepth > 0,
                  fill: resolvedShapeFill,
                  fillImplicit: shapeFillImplicit,
                  fillAlpha: effectiveFillAlpha,
                  matrix: effectiveMatrix,
                  invMatrix: invertMatrix(effectiveMatrix),
                  unparseableTransform: effectiveUnparseableTransform,
                  order: rectOrder,
                  stepStart: effectiveStepStart,
                  stepEnd: effectiveStepEnd,
                });
              }
            }
          }
        }
      }
      const hasDataSay = /\bdata-say\s*=/i.test(tok.attrs);
      if (tok.type === 'self' && activeText && curDefsDepth === 0) {
        flushActiveTextSegment(tok.start);
        if (tok.lower === 'tspan') {
          const spanFontSize = parseFontSize(tok.attrs, activeText.spanStack[activeText.spanStack.length - 1]?.fontSize || 14);
          const tx = parseSvgNumberAttr(tok.attrs, 'x', null, metrics.viewBox?.width, spanFontSize);
          const ty = parseSvgNumberAttr(tok.attrs, 'y', null, metrics.viewBox?.height, spanFontSize);
          const tdx = parseSvgNumberAttr(tok.attrs, 'dx', null, metrics.viewBox?.width, spanFontSize);
          const tdy = parseSvgNumberAttr(tok.attrs, 'dy', null, metrics.viewBox?.height, spanFontSize);
          if (tx != null) activeText.curX = tx;
          if (ty != null) activeText.curY = ty;
          if (tdx != null && activeText.curX != null) activeText.curX += tdx;
          if (tdy != null && activeText.curY != null) activeText.curY += tdy;
          if (activeText.x == null && activeText.curX != null) activeText.x = activeText.curX;
          if (activeText.y == null && activeText.curY != null) activeText.y = activeText.curY;
        }
        activeText.cursorPos = tok.end;
      }
      if (tok.type === 'open') {
        const ownShift = parseTranslateOffset(tok.attrs);
        const nextDefsDepth = curDefsDepth + (DEFS_CONTAINERS.has(tok.lower) ? 1 : 0);
        const nextDataSayDepth = curDataSayDepth + (hasDataSay ? 1 : 0);
        // 最外层 data-say 组定一页的话；嵌套的 data-say 归入外层组一起计数
        const nextSayId = curSayId || (hasDataSay ? ++saySeq : 0);
        const ownSayAttr = hasDataSay ? attrs.find((a) => a.lower === 'data-say') : null;
        const ownSayNum = ownSayAttr ? Number(/^\s*(\d+)\s*$/.exec(String(ownSayAttr.value || ''))?.[1]) : 0;
        const nextSayStep = ownSayNum >= 1 ? ownSayNum : curSayStep;
        stack.push({
          lower: tok.lower,
          defsDepth: nextDefsDepth,
          dataSayDepth: nextDataSayDepth,
          sayId: nextSayId,
          sayStep: nextSayStep,
          dx: curOffset.dx + ownShift.dx,
          dy: curOffset.dy + ownShift.dy,
          matrix: effectiveMatrix,
          dashed: effectiveDashed,
          motion,
          unparseableTransform: effectiveUnparseableTransform,
          fill: effectiveFill,
          fillRule: effectiveFillRule,
          opacity: effectiveOpacity,
          fillOpacity: effectiveFillOpacity,
          isBold: effectiveFontWeightBold,
          textAnchor: effectiveTextAnchor,
          stepStart: effectiveStepStart,
          stepEnd: effectiveStepEnd,
        });
        if (curDefsDepth === 0 && tok.lower === 'text' && !activeText) {
          const textFontSize = parseFontSize(tok.attrs, 14);
          const rawX = parseSvgNumberAttr(tok.attrs, 'x', 0, metrics.viewBox?.width, textFontSize);
          const rawY = parseSvgNumberAttr(tok.attrs, 'y', 0, metrics.viewBox?.height, textFontSize);
          const rawDx = parseSvgNumberAttr(tok.attrs, 'dx', null, metrics.viewBox?.width, textFontSize);
          const rawDy = parseSvgNumberAttr(tok.attrs, 'dy', null, metrics.viewBox?.height, textFontSize);
          const initX = rawX + (rawDx ?? 0);
          const initY = rawY + (rawDy ?? 0);
          activeText = {
            contentStart: tok.end,
            cursorPos: tok.end,
            inDataSay: nextDataSayDepth > 0,
            sayId: nextSayId,
            sayStep: nextSayStep,
            x: initX,
            y: initY,
            curX: initX,
            curY: initY,
            matrix: effectiveMatrix,
            unparseableTransform: effectiveUnparseableTransform,
            fill: effectiveFill,
            fillAlpha: effectiveFillAlpha,
            fontSize: textFontSize,
            isBold: effectiveFontWeightBold,
            textAnchor: effectiveTextAnchor,
            segExplicitX: true,
            order: ++paintOrder,
            stepStart: effectiveStepStart,
            stepEnd: effectiveStepEnd,
            ignoredDepth: 0,
            textPathDepth: 0,
            spanStack: [{
              fill: effectiveFill,
              fillAlpha: effectiveFillAlpha,
              stepStart: effectiveStepStart,
              stepEnd: effectiveStepEnd,
              fontSize: textFontSize,
              isBold: effectiveFontWeightBold,
              textAnchor: effectiveTextAnchor,
              missingXWithDy: false,
            }],
            segments: [],
          };
        } else if (curDefsDepth === 0 && activeText) {
          flushActiveTextSegment(tok.start);
          if (tok.lower === 'tspan') {
            const parentSpan = activeText.spanStack[activeText.spanStack.length - 1];
            const spanFontSize = parseFontSize(tok.attrs, parentSpan?.fontSize || 14);
            const spanIsBold = parseFontWeightBold(tok.attrs, parentSpan?.isBold ?? effectiveFontWeightBold);
            const spanTextAnchor = ownTextAnchor ?? (parentSpan ? parentSpan.textAnchor : activeText.textAnchor);
            const tx = parseSvgNumberAttr(tok.attrs, 'x', null, metrics.viewBox?.width, spanFontSize);
            const ty = parseSvgNumberAttr(tok.attrs, 'y', null, metrics.viewBox?.height, spanFontSize);
            const tdx = parseSvgNumberAttr(tok.attrs, 'dx', null, metrics.viewBox?.width, spanFontSize);
            const tdy = parseSvgNumberAttr(tok.attrs, 'dy', null, metrics.viewBox?.height, spanFontSize);
            const baseFontSize = parentSpan?.fontSize || activeText.fontSize || 14;
            const isLineBreakDy = tdy != null && tdy >= Math.max(8, baseFontSize * 0.7);
            const missingXWithDy = isLineBreakDy && tx == null && activeText.segments.length > 0;
            if (tx != null) {
              activeText.curX = tx;
              activeText.segExplicitX = true;
            }
            if (ty != null) activeText.curY = ty;
            if (tdx != null && activeText.curX != null) activeText.curX += tdx;
            if (tdy != null && activeText.curY != null) activeText.curY += tdy;
            if (activeText.x == null && activeText.curX != null) activeText.x = activeText.curX;
            if (activeText.y == null && activeText.curY != null) activeText.y = activeText.curY;
            activeText.spanStack.push({
              fill: effectiveFill,
              fillAlpha: effectiveFillAlpha,
              stepStart: effectiveStepStart,
              stepEnd: effectiveStepEnd,
              fontSize: spanFontSize,
              isBold: spanIsBold,
              textAnchor: spanTextAnchor,
              missingXWithDy,
            });
          } else if (tok.lower === 'textpath') {
            activeText.textPathDepth++;
          } else if (TEXT_NON_RENDER_TAGS.has(tok.lower)) {
            activeText.ignoredDepth++;
          }
          activeText.cursorPos = tok.end;
        }
      }
    } else if (tok.type === 'close') {
      if (tok.lower === 'text' && activeText) {
        flushActiveTextSegment(tok.start);
        const rootPt = applyMatrix(activeText.matrix, activeText.x, activeText.y);
        textEntries.push({
          raw: src.slice(activeText.contentStart, tok.start),
          inDataSay: activeText.inDataSay,
          sayId: activeText.sayId,
          sayStep: activeText.sayStep,
          x: rootPt.x,
          y: rootPt.y,
          fill: activeText.fill,
          fillAlpha: activeText.fillAlpha,
          fontSize: activeText.fontSize,
          isBold: activeText.isBold,
          textAnchor: activeText.textAnchor,
          unparseableTransform: activeText.unparseableTransform,
          matrix: activeText.matrix,
          order: activeText.order,
          stepStart: activeText.stepStart,
          stepEnd: activeText.stepEnd,
          segments: activeText.segments,
        });
        activeText = null;
      } else if (activeText) {
        flushActiveTextSegment(tok.start);
        if (tok.lower === 'tspan' && activeText.spanStack.length > 1) {
          activeText.spanStack.pop();
        } else if (tok.lower === 'textpath' && activeText.textPathDepth > 0) {
          activeText.textPathDepth--;
        } else if (TEXT_NON_RENDER_TAGS.has(tok.lower) && activeText.ignoredDepth > 0) {
          activeText.ignoredDepth--;
        }
        activeText.cursorPos = tok.end;
      }
      if (!stack.length) {
        gates.svg_balanced_tags = false;
        errors.push(`${prefix}SVG 多出未匹配的结束标签 </${tok.tag}>`);
      } else {
        const top = stack[stack.length - 1];
        if (top.lower !== tok.lower) {
          gates.svg_balanced_tags = false;
          errors.push(`${prefix}SVG 标签不匹配：期望 </${top.lower}>，实际遇到 </${tok.tag}>`);
          let idx = -1;
          for (let k = stack.length - 1; k >= 0; k--) {
            if (stack[k].lower === tok.lower) { idx = k; break; }
          }
          if (idx >= 0) stack.splice(idx);
        } else {
          stack.pop();
        }
      }
    }
  }
  if (stack.length) {
    gates.svg_balanced_tags = false;
    errors.push(`${prefix}SVG 存在未闭合标签：<${stack.map((f) => f.lower).join('>, <')}>`);
  }
  if (unescapedLtCount > 0 && !_suppressUnescapedLt) {
    gates.svg_balanced_tags = false;
    errors.push(`${prefix}${SVG_UNESCAPED_LT_MSG}`);
  }
  if (smilCount > SVG_POLICY.maxSmilNodes) {
    smilViolations.push(`SMIL 动画节点数量过多（${smilCount} 个，上限 ${SVG_POLICY.maxSmilNodes} 个）`);
  }
  metrics.smilCount = smilCount;

  // Gate: svg_forbidden_tags
  if (
    forbiddenFound.size ||
    disallowedFound.size ||
    eventHandlerFound ||
    jsUriFound ||
    externalRefFound ||
    invalidDataAnims.size ||
    smilViolations.length
  ) {
    gates.svg_forbidden_tags = false;
    if (forbiddenFound.size) {
      errors.push(`${prefix}svg 包含被 DOMPurify 清除的禁用标签：${[...forbiddenFound].join(', ')}`);
    }
    if (disallowedFound.size) {
      errors.push(`${prefix}svg 包含不在白名单中的标签（会被 DOMPurify 清除）：${[...disallowedFound].join(', ')}`);
    }
    if (eventHandlerFound) {
      errors.push(`${prefix}svg 包含禁用的内联事件属性（如 onclick/onload/onbegin）`);
    }
    if (jsUriFound) {
      errors.push(`${prefix}svg 包含禁用的 javascript: 链接或表达式`);
    }
    if (externalRefFound) {
      errors.push(`${prefix}svg 包含外部 href/xlink:href 或外部 url(...) 引用（仅允许文档内 #id 引用）`);
    }
    if (invalidDataAnims.size) {
      errors.push(`${prefix}svg 包含非法的声明式动效属性：${[...invalidDataAnims].join(', ')}（仅允许 ${SVG_POLICY.allowedDataAnims.join('/')}）`);
    }
    for (const v of smilViolations.slice(0, 5)) {
      errors.push(`${prefix}${v}`);
    }
  }

  // Gate: svg_step_parity
  const stepMarks = [...src.matchAll(/\bdata-step\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)].map((m) => m[1] ?? m[2]);
  const sayMarks = [...src.matchAll(/\bdata-say\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)].map((m) => m[1] ?? m[2]);
  metrics.dataSteps = stepMarks;
  metrics.dataSays = sayMarks;

  if (Array.isArray(steps)) {
    const n = steps.length;
    if (n < 2) {
      gates.svg_step_parity = false;
      errors.push(`${prefix}steps 至少需要 2 步`);
    } else {
      steps.forEach((s, i) => {
        if (!str(s?.md) && !str(s?.say)) {
          gates.svg_step_parity = false;
          errors.push(`${prefix}第 ${i + 1} 步缺 say 或 md 说明`);
        }
      });
      if (!stepMarks.length && !sayMarks.length) {
        gates.svg_step_parity = false;
        errors.push(`${prefix}steps 图里没有标 data-step 或 data-say，翻页时图不会变化`);
      }
      for (const v of stepMarks) {
        const m = /^\s*(\d+)\s*(?:-\s*(\d+)\s*)?$/.exec(v);
        if (!m) {
          gates.svg_step_parity = false;
          errors.push(`${prefix}data-step「${v}」格式不对，只能写成「2」或「2-3」`);
        } else {
          const a = Number(m[1]);
          const b = m[2] != null ? Number(m[2]) : a;
          if (a < 1 || a > n || b < a || b > n) {
            gates.svg_step_parity = false;
            errors.push(`${prefix}data-step「${v}」超出了 1 到 ${n} 页`);
          }
        }
      }
      const sayIndices = new Set();
      for (const v of sayMarks) {
        const m = /^\s*(\d+)\s*$/.exec(v);
        if (!m) {
          gates.svg_step_parity = false;
          errors.push(`${prefix}data-say「${v}」格式不对，只能写成正整数页码`);
        } else {
          const idx = Number(m[1]);
          if (idx < 1 || idx > n) {
            gates.svg_step_parity = false;
            errors.push(`${prefix}data-say「${v}」超出了 1 到 ${n} 页`);
          } else {
            sayIndices.add(idx);
          }
        }
      }
      for (const { page, count } of vanishedPages(solidShapes, rects, n)) {
        gates.svg_step_parity = false;
        errors.push(`${prefix}第 ${page} 页画的 ${count} 样东西翻到第 ${page + 1} 页就没了，也没有新东西顶替；后面还要对着它讲的，去掉结束页，写成 data-step="${page}" 让它一直留着，只有高亮框这类临时标记才写「${page}-${page}」`);
      }
      // 「边讲边画」模式（每步用 say、不用 md）或图里用了 data-say 时，要求 1..n 页均有对应 data-say
      const isSaysMode = steps.every((s) => !str(s?.md) && str(s?.say));
      if (isSaysMode || sayMarks.length > 0) {
        const missing = [];
        for (let k = 1; k <= n; k++) if (!sayIndices.has(k)) missing.push(k);
        if (missing.length) {
          gates.svg_step_parity = false;
          errors.push(`${prefix}data-say 与 steps 页数不一致，缺少第 ${missing.join('、')} 页的 data-say`);
        }
      }
    }
  } else if (stepMarks.length > 0 || sayMarks.length > 0) {
    // 非 steps 视图（如静态 draw 或每步独立 s.svg）不会渲染翻页控件，禁止使用 data-step / data-say
    gates.svg_step_parity = false;
    const found = [];
    if (stepMarks.length > 0) found.push(`data-step（${stepMarks.length} 处）`);
    if (sayMarks.length > 0) found.push(`data-say（${sayMarks.length} 处）`);
    errors.push(`${prefix}非 steps 视图禁止使用 ${found.join('、')}（不会触发翻页）；请移除这些属性，或改用带 steps 数组的 kind: "steps" 视图`);
  }

  // Gate: svg_text_density
  // 两类文字分开计（单位都是「字」，见 countTextUnits）：
  //  - 标签：不在 data-say 里的 <text>，单个 ≤ maxWordsPerText，整图合计 ≤ maxTotalWords；
  //  - 旁白：<g data-say> 里的话，按页（最外层 data-say 组）合计 ≤ maxSayUnitsPerStep。
  //    answer-spec.md「话写在图里」允许每页一句短话，所以旁白不受标签的单节点/总量上限约束，
  //    也不计入「卡片幻灯片」结构判断；一页里堆成段落才拦。
  if (checkDensity && gates.svg_root_and_viewbox) {
    const overlong = [];
    const sayGroups = new Map();
    for (const entry of textEntries) {
      const words = countTextUnits(entry.raw);
      if (words === 0) continue;
      metrics.textCount++;
      metrics.totalWords += words;
      if (Array.isArray(steps) && entry.inDataSay) {
        metrics.dataSayTextCount++;
        metrics.dataSayWords += words;
        const g = sayGroups.get(entry.sayId) || { words: 0, preview: '' };
        g.words += words;
        if (!g.preview) g.preview = entry.raw.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 24);
        sayGroups.set(entry.sayId, g);
        continue;
      }
      metrics.labelTextCount++;
      metrics.labelWords += words;
      if (words > metrics.maxTextWords) metrics.maxTextWords = words;
      if (words > maxWordsPerText) {
        const preview = entry.raw.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 24);
        overlong.push(`「${preview}…」（${words} 字）`);
      }
    }
    metrics.dataSayGroupCount = sayGroups.size;
    const longSays = [];
    for (const g of sayGroups.values()) {
      if (g.words > metrics.maxDataSayGroupWords) metrics.maxDataSayGroupWords = g.words;
      if (g.words > maxSayUnitsPerStep) longSays.push(`「${g.preview}…」（${g.words} 字）`);
    }

    metrics.nestedRectPairs = countNestedRectPairs(rects, metrics.viewBox);
    metrics.hasStructuralEncoding =
      metrics.connectorCount > 0 ||
      metrics.nonRectShapeCount > 0 ||
      metrics.nestedRectPairs > 0;

    // 1. 单个标签 <text> 字数上限
    if (overlong.length) {
      gates.svg_text_density = false;
      errors.push(`${prefix}单个标签 <text> 字数过多（上限 ${maxWordsPerText} 字，汉字逐字计、英文按词计）：${overlong.slice(0, 3).join('、')}`);
    }

    // 2. 整图标签总量上限（不含 data-say 旁白）
    if (metrics.labelWords > maxTotalWords) {
      gates.svg_text_density = false;
      errors.push(`${prefix}图内标签文字总量过大（${metrics.labelWords} 字，上限 ${maxTotalWords} 字），请精简标签并用视觉结构表达`);
    }

    // 3. 每页旁白（一个 <g data-say> 组）上限：一句短话，不堆段落
    if (longSays.length) {
      gates.svg_text_density = false;
      errors.push(`${prefix}data-say 旁白一页写成了段落（每页上限 ${maxSayUnitsPerStep} 字，一句短话）：${longSays.slice(0, 3).join('、')}，请每页只留一句，其余删掉或交给箭头/框上的短标签`);
    }

    // 4. 几何图元存在性与比例校验（按标签计，旁白不要求配图形）
    if (metrics.textCount > 0 && metrics.primitiveCount === 0) {
      gates.svg_text_density = false;
      errors.push(`${prefix}图里只有文字没有几何图形（rect/circle/line/path 等），不能用纯文字幻灯片代替示意图`);
    } else if (metrics.labelTextCount >= 4) {
      const minNeeded = Math.ceil(metrics.labelTextCount * minPrimitiveRatio);
      if (metrics.primitiveCount < minNeeded) {
        gates.svg_text_density = false;
        errors.push(`${prefix}图里文字过多而几何图形过少（${metrics.labelTextCount} 个标签 <text>，仅 ${metrics.primitiveCount} 个图形，至少需要 ${minNeeded} 个），疑似文字幻灯片`);
      }
    }

    // 5. 结构编码存在性校验：拦截仅由平铺 <rect> + <text> 组成的卡片网格（按标签计）
    if (
      metrics.primitiveCount > 0 &&
      (metrics.labelTextCount >= minStructuralTextCount || metrics.labelWords >= highDensityTextWords) &&
      !metrics.hasStructuralEncoding
    ) {
      gates.svg_text_density = false;
      errors.push(
        `${prefix}图内仅有 ${metrics.rectCount} 个平铺矩形框与 ${metrics.labelTextCount} 段标签文字，缺少关系连线（line/polyline/path）、非矩形图元（circle/ellipse/polygon）或层级嵌套包含结构，疑似纯文字矩形卡片幻灯片`,
      );
    }
  }

  // Gate: svg_highlight_contrast
  // 严格语义色令牌白名单与浅色/暗色双主题 WCAG 2.2 SC 1.4.3 对比度校验
  if (gates.svg_root_and_viewbox && (textEntries.length > 0 || rootBgDecls.length > 0 || solidShapes.length > 0)) {
    const highlightViolations = [];
    // 0a. 检查 <svg> 根节点禁止内联 background / background-color（透明除外）
    for (const bgDecl of rootBgDecls) {
      metrics.highlightInkMismatches++;
      highlightViolations.push(
        `${prefix}画布背景不合规：<svg> 根节点禁止设置 ${bgDecl.prop}: ${bgDecl.value}，暗色模式下会产生刺眼白底或色差；请保持 <svg> 画布透明（移除根元素 background / background-color 样式），让图形自然融入页面语义底色`,
      );
    }
    // 0b. 独立于不透明子卡片切片逻辑，检查全画布及无直属文字的大面积硬编码白底/浅色 rect/path/polygon
    const vbArea = metrics.viewBox ? metrics.viewBox.width * metrics.viewBox.height : 0;
    if (vbArea > 0) {
      for (const shape of solidShapes) {
        if ((shape.type !== 'rect' && shape.type !== 'path' && shape.type !== 'polygon') || shape.fillImplicit) continue;
        const forbidden = classifyForbiddenFill(shape.fill);
        if (!forbidden) continue;
        if (shape.fillAlpha < MIN_SOLID_FILL_OPACITY) continue;
        let det = 1;
        if (shape.matrix != null) {
          if (!Array.isArray(shape.matrix) || shape.matrix.length < 4) continue;
          det = Math.abs(shape.matrix[0] * shape.matrix[3] - shape.matrix[1] * shape.matrix[2]);
          if (!Number.isFinite(det) || det <= 0) continue;
        }
        const localArea = computeShapeLocalArea(shape);
        if (!Number.isFinite(localArea) || localArea <= 0) continue;
        const effArea = localArea * det;
        const areaRatio = effArea / vbArea;
        if (areaRatio < 0.2) continue;
        const parsed = parseHardcodedColorRgba(shape.fill);
        const effAlpha = parsed ? parsed[3] * shape.fillAlpha : shape.fillAlpha;
        if (effAlpha < MIN_SOLID_FILL_OPACITY) continue;
        const lum = parsed ? relativeLuminanceSrgb(parsed) : null;
        const isLargeWhiteRect = lum !== null && lum >= 0.75 && areaRatio >= 0.2;
        const isCanvasLightRect = lum !== null && lum >= 0.65 && areaRatio >= 0.5;
        const isCanvasForbiddenRect = lum === null && areaRatio >= 0.6;
        if (isLargeWhiteRect || isCanvasLightRect || isCanvasForbiddenRect) {
          metrics.highlightInkMismatches++;
          const shapeLabel = SHAPE_TYPE_LABELS[shape.type] || '图形';
          const pct = Math.min(100, Math.round(areaRatio * 100));
          highlightViolations.push(
            `${prefix}画布背景不合规：检测到占画布 ${pct}% 面积的硬编码浅色/白色${shapeLabel}（${forbidden}），暗色模式下会产生刺眼白底块；请移除铺底白底${shapeLabel}（保持画布透明），或改用页面语义色令牌（如 style="fill:var(--sheet)" / style="fill:var(--paper)"）`,
          );
        }
      }
    }
    // 若填充图形使用了无法静态求值的复杂 transform 变换，直接拒绝以防止变换绕过
    for (const shape of solidShapes) {
      if (shape.unparseableTransform) {
        metrics.highlightInkMismatches++;
        const shapeLabel = SHAPE_TYPE_LABELS[shape.type] || '图形';
        highlightViolations.push(
          `${prefix}文字容器变换不合规：${shapeLabel}使用了无法静态求值的复杂 transform 变换，无法验证双主题文字对比度，请改用标准 translate()/matrix() 或直接写明坐标`,
        );
      }
    }
    for (const entry of textEntries) {
      const segments = Array.isArray(entry.segments) && entry.segments.length
        ? entry.segments
        : [{
            text: String(entry.raw || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(),
            x: entry.x,
            y: entry.y,
            fill: entry.fill,
            fillAlpha: entry.fillAlpha ?? 1,
            fontSize: entry.fontSize ?? 14,
            isBold: !!entry.isBold,
            unparseableTransform: !!entry.unparseableTransform,
            stepStart: entry.stepStart,
            stepEnd: entry.stepEnd,
          }];
      for (const seg of segments) {
        if (!seg.text || seg.stepStart > seg.stepEnd) continue;
        const preview = seg.text.slice(0, 20);
        if (seg.unparseableTransform) {
          metrics.highlightInkMismatches++;
          highlightViolations.push(
            `${prefix}文字变换不合规：文字「${preview}」所在节点使用了无法静态求值的复杂 transform 变换，无法验证双主题对比度，请改用标准 translate()/matrix() 或直接写明坐标`,
          );
          continue;
        }
        if (seg.x == null || seg.y == null) continue;
        const segFillAlpha = Number.isFinite(seg.fillAlpha) ? Math.min(1, Math.max(0, seg.fillAlpha)) : 1;
        if (seg.fill === 'none' || segFillAlpha <= 0) {
          metrics.highlightInkMismatches++;
          const invisibleReason = seg.fill === 'none'
            ? '填充为 none（可能继承自父级 <g fill="none">）'
            : '有效透明度为 0';
          highlightViolations.push(
            `${prefix}文字不可见：文字「${preview}」${invisibleReason}，渲染后完全不可见，请为文字显式设置语义令牌（如 style="fill:var(--ink)"，高亮底色请配 var(--marker-ink)/var(--accent-ink)）`,
          );
          continue;
        }

        // 找出覆盖该文字且在其下方绘制的所有可见填充图形（按绘制顺序升序）
        const covering = [];
        for (const shape of solidShapes) {
          if (shape.order >= entry.order) continue;
          if (shape.stepStart > shape.stepEnd) continue;
          if (shape.stepStart > seg.stepEnd || seg.stepStart > shape.stepEnd) continue;
          if (!isPointInTransformedShape(seg.x, seg.y, shape)) continue;
          covering.push(shape);
        }

        // 按步序切片：确保同一子区间内可见图形集合恒定（无覆盖图形时以 --sheet 画布作为唯一底色）
        const cuts = new Set([seg.stepStart]);
        if (Number.isFinite(seg.stepEnd)) cuts.add(seg.stepEnd + 1);
        for (const sh of covering) {
          if (sh.stepStart > seg.stepStart) cuts.add(sh.stepStart);
          if (Number.isFinite(sh.stepEnd) && sh.stepEnd < seg.stepEnd) cuts.add(sh.stepEnd + 1);
        }
        const sortedCuts = [...cuts].sort((a, b) => a - b);
        const subIntervals = [];
        for (let ci = 0; ci < sortedCuts.length; ci++) {
          const s = sortedCuts[ci];
          const e = ci + 1 < sortedCuts.length ? sortedCuts[ci + 1] - 1 : seg.stepEnd;
          if (s <= e && s >= seg.stepStart && e <= seg.stepEnd) subIntervals.push([s, e]);
        }

        const actualDesc = !seg.fill
          ? '未指定（默认继承 var(--ink)）'
          : seg.fill.startsWith('--')
            ? `var(${seg.fill})`
            : seg.fill;
        const textAlphaNote = segFillAlpha < 1
          ? `，有效透明度 ${Number(segFillAlpha.toFixed(2))}`
          : '';
        const requiredRatio = isWcagLargeText(seg.fontSize, seg.isBold)
          ? WCAG_LARGE_TEXT_RATIO
          : WCAG_NORMAL_TEXT_RATIO;

        for (const [subStart, subEnd] of subIntervals) {
          const active = covering.filter((sh) => sh.stepStart <= subEnd && subStart <= sh.stepEnd);
          let visibleStack = [];
          let topShape = null;
          let topShapeLabel = '';
          if (active.length) {
            // 从最顶层完全不透明图形起算（其下方已被完全遮挡）
            let baseIdx = 0;
            for (let ai = active.length - 1; ai >= 0; ai--) {
              if (isShapeOpaqueInBothThemes(active[ai])) {
                baseIdx = ai;
                break;
              }
            }
            visibleStack = active.slice(baseIdx);
            topShape = visibleStack[visibleStack.length - 1];
            topShapeLabel = SHAPE_TYPE_LABELS[topShape.type] || '图形';
          }

          // 1. 拒绝容器使用非语义色令牌（硬编码 hex/rgb/rgba、color-mix、渐变 url(#...) 或未知令牌）
          if (visibleStack.length) {
            const forbiddenShape = visibleStack.find((sh) => classifyForbiddenFill(sh.fill) !== null);
            if (forbiddenShape) {
              metrics.highlightInkMismatches++;
              const reason = classifyForbiddenFill(forbiddenShape.fill);
              const shLabel = SHAPE_TYPE_LABELS[forbiddenShape.type] || '图形';
              highlightViolations.push(
                `${prefix}文字容器底色不合规：文字「${preview}」落在含${reason}的${shLabel}内，暗色模式下易失真或对比度不足；${WHITELIST_CONTAINER_GUIDANCE}`,
              );
              break;
            }
          }

          // 2. 高亮实心容器（--marker / --accent）严格强制配对 --marker-ink / --accent-ink
          const topExpectedInk = topShape && topShape.fillAlpha >= MIN_SOLID_FILL_OPACITY
            ? HIGHLIGHT_BG_TO_INK[topShape.fill]
            : null;
          if (topExpectedInk && seg.fill !== topExpectedInk) {
            metrics.highlightInkMismatches++;
            highlightViolations.push(
              `${prefix}高亮配色不匹配：文字「${preview}」落在 fill:var(${topShape.fill}) ${topShapeLabel}内，但文字颜色为 ${actualDesc}（浅色或深色模式下对比度不足），请改用 style="fill:var(${topExpectedInk})"`,
            );
            break;
          }

          // 3. 拒绝文字本身使用非语义色令牌（硬编码色值、color-mix、渐变或未知令牌）
          if (seg.fill) {
            const forbiddenText = classifyForbiddenFill(seg.fill);
            if (forbiddenText) {
              metrics.highlightInkMismatches++;
              if (topShape) {
                highlightViolations.push(
                  `${prefix}文字颜色不合规：文字「${preview}」落在 fill:var(${topShape.fill}) ${topShapeLabel}内，但文字使用了${forbiddenText}，请改用语义令牌（如 style="fill:var(--ink)"，高亮底色请配 var(--marker-ink)/var(--accent-ink)）`,
                );
              } else {
                highlightViolations.push(
                  `${prefix}文字颜色不合规：画布文字「${preview}」直接绘制在 var(--sheet) 画布上，但文字使用了${forbiddenText}，请改用语义令牌（如 style="fill:var(--ink)" 或 var(--ink-2)）`,
                );
              }
              break;
            }
          }

          // 4. 拒绝非白名单亮色/语义令牌作为实心文字框底色（含省略 fill 默认继承 var(--ink) 的图形）
          if (topShape && topShape.fillAlpha >= MIN_SOLID_FILL_OPACITY && !ALLOWED_TEXT_CONTAINER_FILL_TOKENS.has(topShape.fill)) {
            metrics.highlightInkMismatches++;
            const resolvedTextToken = seg.fill || '--ink';
            const ratios = computeDualThemeContrast(visibleStack, resolvedTextToken, segFillAlpha);
            const ratioNote = ratios
              ? `（浅色 ${ratios.light.toFixed(2)}:1、暗色 ${ratios.dark.toFixed(2)}:1）`
              : '';
            if (topShape.fillImplicit) {
              highlightViolations.push(
                `${prefix}图形省略 fill 属性导致文字不可见：文字「${preview}」落在未声明 fill 的${topShapeLabel}内（默认继承 var(--ink) 实心填充${ratioNote}）；若仅需描边请显式声明 fill="none"，若作文字容器${WHITELIST_CONTAINER_GUIDANCE}`,
              );
            } else {
              highlightViolations.push(
                `${prefix}文字容器底色不在白名单：文字「${preview}」落在实心 fill:var(${topShape.fill}) ${topShapeLabel}内${ratioNote}，var(${topShape.fill}) 仅限用于描边、箭头或文字本身，不可作实心文字框底色；${WHITELIST_CONTAINER_GUIDANCE}`,
              );
            }
            break;
          }

          // 5. 对所有语义令牌容器/裸画布与文字组合（含半透明/叠色与文字透明度）执行浅色与暗色双主题 WCAG 对比度检验
          const resolvedTextToken = seg.fill || '--ink';
          const ratios = computeDualThemeContrast(visibleStack, resolvedTextToken, segFillAlpha);
          if (!ratios || ratios.light < requiredRatio || ratios.dark < requiredRatio) {
            metrics.highlightInkMismatches++;
            const ratioNote = ratios
              ? `浅色 ${ratios.light.toFixed(2)}:1、暗色 ${ratios.dark.toFixed(2)}:1，均需 ≥ ${requiredRatio.toFixed(1)}:1`
              : '无法解析双主题对比度';
            if (topShape) {
              const alphaNote = topShape.fillAlpha < 1
                ? `（透明度 ${Number(topShape.fillAlpha.toFixed(2))} 叠色于 var(--sheet)）`
                : '';
              const shapeDesc = topShape.fillImplicit
                ? `未声明 fill（默认继承 var(--ink)）${alphaNote}`
                : `fill:var(${topShape.fill})${alphaNote}`;
              const fixHint = topShape.fillImplicit
                ? `若仅需描边请显式声明 fill="none"，若作文字容器${WHITELIST_CONTAINER_GUIDANCE}`
                : WHITELIST_CONTAINER_GUIDANCE;
              highlightViolations.push(
                `${prefix}双主题对比度不足：文字「${preview}」（${actualDesc}${textAlphaNote}）落在 ${shapeDesc} ${topShapeLabel}内，${ratioNote}；${fixHint}`,
              );
            } else {
              highlightViolations.push(
                `${prefix}双主题对比度不足：画布文字「${preview}」（${actualDesc}${textAlphaNote}）直接绘制在 var(--sheet) 画布上，${ratioNote}；请改用高对比度语义令牌（如 style="fill:var(--ink)" 或 var(--ink-2)）并避免过低透明度`,
              );
            }
            break;
          }
        }
      }
    }
    if (metrics.highlightInkMismatches > 0) {
      gates.svg_highlight_contrast = false;
    }
    for (const msg of highlightViolations.slice(0, 5)) {
      errors.push(msg);
    }
  }

  // Gate: svg_text_alignment
  // 规则 A：多行 <tspan dy="..."> 换行省略 x；规则 B：<rect> 容器中心放置文本漏写 text-anchor="middle" 导致右溢或明显右偏；规则 C：箭头压在字上；规则 D：同页静态文本行包围盒重叠
  if (gates.svg_root_and_viewbox && textEntries.length > 0) {
    const alignmentViolations = [];
    const rectContainers = solidShapes.filter(
      (sh) => sh.type === 'rect' && sh.width >= 30 && sh.height >= 16 && !sh.unparseableTransform && sh.invMatrix,
    );
    for (const entry of textEntries) {
      if (entry.unparseableTransform) continue;
      const segments = Array.isArray(entry.segments) && entry.segments.length
        ? entry.segments
        : [{
            text: String(entry.raw || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(),
            x: entry.x,
            y: entry.y,
            fontSize: entry.fontSize ?? 14,
            isBold: !!entry.isBold,
            textAnchor: entry.textAnchor ?? null,
            explicitX: true,
            missingXWithDy: false,
            stepStart: entry.stepStart,
            stepEnd: entry.stepEnd,
          }];

      // 规则 A：同一 <text> 内带换行 dy 的 <tspan> 省略 x
      for (const seg of segments) {
        if (!seg.text || seg.stepStart > seg.stepEnd) continue;
        if (seg.missingXWithDy) {
          metrics.alignmentIssues++;
          const preview = seg.text.slice(0, 20);
          alignmentViolations.push(
            `${prefix}多行文本换行缺少 x 坐标：「${preview}」使用了带 dy 的 <tspan> 但未显式指定 x，会承接上一行末尾横坐标导致偏右；请为该 <tspan> 补充与父 <text> 一致的 x 属性`,
          );
        }
      }

      // 规则 B：容器中心放置的标签漏写 text-anchor="middle"（跳过 data-say 旁白与含 $...$ 公式的文本）
      if (entry.inDataSay || rectContainers.length === 0) continue;
      const lines = mergeTextLines(entry, segments);

      for (const line of lines) {
        if (!line.text || line.hasMath || line.estWidth <= 0) continue;
        const effAnchor = line.textAnchor || 'start';
        if (effAnchor !== 'start') continue;
        // 找到最内层（面积最小）覆盖该行锚点且绘制在其下方的 <rect> 容器
        let bestRect = null;
        let bestArea = Infinity;
        for (const sh of rectContainers) {
          if (sh.order >= entry.order) continue;
          if (sh.stepStart > sh.stepEnd) continue;
          if (sh.stepStart > line.stepEnd || line.stepStart > sh.stepEnd) continue;
          if (!isPointInTransformedShape(line.x, line.y, sh)) continue;
          const area = sh.width * sh.height;
          if (area < bestArea) {
            bestArea = area;
            bestRect = sh;
          }
        }
        if (!bestRect) continue;
        const local = applyMatrix(bestRect.invMatrix, line.x, line.y);
        const scaleX = bestRect.matrix ? Math.hypot(bestRect.matrix.a, bestRect.matrix.b) : 1;
        const estWidthLocal = line.estWidth / (Number.isFinite(scaleX) && scaleX > 0 ? scaleX : 1);
        const rectCenterX = bestRect.x + bestRect.width / 2;
        const rectRight = bestRect.x + bestRect.width;
        if (Math.abs(local.x - rectCenterX) > bestRect.width * 0.15) continue;
        const estRight = local.x + estWidthLocal;
        const leftGap = local.x - bestRect.x;
        const rightGap = rectRight - estRight;
        const overflowsRight = estRight > rectRight - 4;
        const stronglyRightBiased =
          line.textAnchor == null &&
          bestRect.width <= 360 &&
          estWidthLocal >= bestRect.width * 0.25 &&
          leftGap >= bestRect.width * 0.35 &&
          rightGap <= Math.max(16, bestRect.width * 0.2);
        if (overflowsRight || stronglyRightBiased) {
          metrics.alignmentIssues++;
          const preview = line.text.slice(0, 20);
          alignmentViolations.push(
            `${prefix}容器内居中文本缺少 text-anchor="middle"：「${preview}」锚点位于矩形水平中心附近但默认左对齐（text-anchor="start"），估算右缘${overflowsRight ? '超出矩形右边界' : '明显向右偏移'}；请显式补充 text-anchor="middle" 或左移 x 坐标`,
          );
        }
      }
    }
    // 规则 C：箭头压在字上
    for (const text of arrowsOverText(connectors, textEntries, solidShapes)) {
      metrics.alignmentIssues++;
      alignmentViolations.push(`${prefix}箭头压住了文字「${text}」，字看不清；请把字挪到线的旁边（至少隔 6），或让箭头绕开、停在字的前面`);
    }
    // 规则 D：同页可见静态文本行包围盒重叠
    for (const { a, b } of overlappingTextLines(textEntries, solidShapes)) {
      metrics.alignmentIssues++;
      const previewA = a.text.slice(0, 20);
      const previewB = b.text.slice(0, 20);
      const coordA = `(${Math.round(a.x)}, ${Math.round(a.y)})`;
      const coordB = `(${Math.round(b.x)}, ${Math.round(b.y)})`;
      alignmentViolations.push(
        `${prefix}静态文字重叠：「${previewA}」${coordA} 与「${previewB}」${coordB} 包围盒相撞；请增大纵向行距（建议不低于 1.5 * fontSize）或错开水平位置`,
      );
    }
    if (metrics.alignmentIssues > 0) {
      gates.svg_text_alignment = false;
    }
    for (const msg of alignmentViolations.slice(0, 5)) {
      errors.push(msg);
    }
  }

  if (gates.svg_root_and_viewbox && textEntries.length > 0) {
    const found = checkFigureShapes(solidShapes, textEntries, { title, alt, pages: Array.isArray(steps) ? steps.length : 1 });
    metrics.boxOverlaps = found.overlaps.length;
    metrics.barScaleMismatches = found.bars.length;
    if (found.overlaps.length) gates.svg_box_overlap = false;
    if (found.bars.length) gates.svg_bar_scale = false;
    for (const msg of [...found.overlaps.slice(0, 5), ...found.bars.slice(0, 3)]) errors.push(prefix + msg);
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    gates,
    metrics,
  };
}

// 校验单个 view 块
export function validateViewBlock(b, opts = {}) {
  const { where = 'view 块', card = false } = opts;
  const errors = [];
  const warnings = [];
  const gates = createGateMap(true, VIEW_QUALITY_GATES);
  const svgOpts = { ...opts, title: b?.title, alt: b?.alt };
  const mergeSvg = (r) => {
    for (const k of Object.keys(r.gates)) if (r.gates[k] === false) gates[k] = false;
    errors.push(...r.errors);
    if (r.warnings?.length) warnings.push(...r.warnings);
  };

  if (!b || b.t !== 'view') {
    gates.view_schema = false;
    return { ok: false, errors: [`${where}不是 view 块`], warnings, gates };
  }
  if (!VIEW_KINDS.includes(b.kind)) {
    gates.view_schema = false;
    return { ok: false, errors: [`${where}的 kind「${b.kind}」不合法，只能是 ${VIEW_KINDS.join(' / ')}`], warnings, gates };
  }
  const mr = validateBlockMath(b, { where });
  const hasSvgMathUnescapedLt = (targetPrefix) => mr.errors.some(
    (e) => e.startsWith(targetPrefix) && e.includes('SVG 数学公式') && e.includes('未转义的小于号 <'),
  );
  if (b.kind === 'draw') {
    mergeSvg(validateSvgMarkup(b.svg, {
      ...svgOpts,
      where: `${where}(draw)`,
      _suppressUnescapedLt: hasSvgMathUnescapedLt(`${where}(draw)：`),
    }));
  } else if (b.kind === 'steps') {
    if (card === true) {
      gates.view_schema = false;
      errors.push(`${where}(steps)：侧栏备注卡片（300px 窄卡）禁用 kind 为 steps 的翻页图，请改用 kind 为 draw 的精简小图（viewBox 宽 ≤ ${CARD_MAX_VIEWBOX_WIDTH}、建议高 ≤ ${CARD_SOFT_VIEWBOX_HEIGHT}）`);
    } else {
      const steps = arr(b.steps);
      if (steps.length < 2) {
        gates.view_schema = false;
        gates.svg_step_parity = false;
        errors.push(`${where}(steps)：steps 至少需要 2 步`);
      } else if (typeof b.svg === 'string') {
        mergeSvg(validateSvgMarkup(b.svg, {
          ...svgOpts,
          where: `${where}(steps)`,
          steps,
          _suppressUnescapedLt: hasSvgMathUnescapedLt(`${where}(steps)：`),
        }));
      } else {
        steps.forEach((s, i) => {
          mergeSvg(validateSvgMarkup(s?.svg, {
            ...svgOpts,
            where: `${where}(steps 第 ${i + 1} 步)`,
            _suppressUnescapedLt: hasSvgMathUnescapedLt(`${where}(steps[${i}].svg)：`),
          }));
        });
      }
    }
  } else {
    const sr = validateStructuredView(b, { where });
    if (sr.warnings?.length) warnings.push(...sr.warnings);
    if (!sr.ok) {
      gates.view_schema = false;
      errors.push(...sr.errors);
    }
  }

  if (!mr.ok) {
    gates.math_syntax = false;
    errors.push(...mr.errors);
  }

  return { ok: errors.length === 0, errors, warnings, gates };
}

// 复述时的追问：只有字、其中一块标着 ask，没有图。对答案时才画图
export const isAskBack = (blocks) => arr(blocks).some((o) => o && o.t === 'text' && o.ask === true && str(o.md)) && !arr(blocks).some((o) => o && o.t === 'view');

// 校验已解析的 blocks 数组。askBack：这次允许只追问一句，追问不要求有图
export function validateBlocks(blocks, opts = {}) {
  const list = arr(blocks);
  const requireView = opts.requireView !== false && !(opts.askBack === true && isAskBack(list));
  const errors = [];
  const warnings = [];
  const gates = createGateMap(true);

  const usable = list.filter(
    (o) => o && (
      (o.t === 'text' && str(o.md)) ||
      (o.t === 'view' && str(o.kind)) ||
      (o.t === 'saved' && str(o.path)) ||
      (o.t === 'img' && arr(o.items).length > 0) ||
      (o.t === 'fold' && str(o.title) && str(o.md))
    )
  );
  if (!usable.length) {
    gates.json_format = false;
    errors.push('回答里没有有效的 text 或 view 对象');
  }

  const views = list.filter((o) => o && o.t === 'view');
  if (requireView && !views.length) {
    gates.view_required = false;
    errors.push('概念性回答必须包含至少一个可视化 view 块（不能只用纯文字回答）');
  }

  views.forEach((v, idx) => {
    const r = validateViewBlock(v, { ...opts, where: `第 ${idx + 1} 张图` });
    for (const k of Object.keys(r.gates)) if (r.gates[k] === false) gates[k] = false;
    errors.push(...r.errors);
    if (r.warnings?.length) warnings.push(...r.warnings);
  });

  // 校验非 view 块（text / fold）中的数学公式语法
  list.forEach((b, idx) => {
    if (!b || (b.t !== 'text' && b.t !== 'fold')) return;
    const r = validateBlockMath(b, { where: `第 ${idx + 1} 块` });
    if (!r.ok) {
      gates.math_syntax = false;
      errors.push(...r.errors);
    }
  });

  return { ok: errors.length === 0, errors, warnings, gates, viewCount: views.length };
}

// 校验完整的模型原始文本输出（覆盖全部视觉质量门禁）
export function validateAnswer(text, opts = {}) {
  const parsed = parseAnswerObjects(text);
  if (!parsed.ok) {
    return {
      ok: false,
      objs: parsed.objs,
      error: parsed.error,
      errors: parsed.errors,
      warnings: [],
      gates: createGateMap(false),
      viewCount: 0,
    };
  }
  const res = validateBlocks(parsed.objs, opts);
  return {
    ok: res.ok,
    objs: parsed.objs,
    error: res.errors[0] || null,
    errors: res.errors,
    warnings: res.warnings,
    gates: res.gates,
    viewCount: res.viewCount,
  };
}

// 整段重答用的修复提示词。api/ask 已改成只修出问题的块（answer-repair.mjs），这个留给要整段重答的调用方
export function buildRepairPrompt(basePrompt, failedOutput, validation, attempt = 1) {
  const errs = arr(validation?.errors);
  const failedGates = Object.entries(validation?.gates || {})
    .filter(([, ok]) => ok === false)
    .map(([g]) => g);
  const snippet = String(failedOutput ?? '').slice(0, 4000);
  return (
    basePrompt +
    '\n\n【格式与视觉质量校验未通过 — 请修正后重新输出完整回答（第 ' + attempt + ' 次修正）】\n' +
    '你上一次的输出未通过以下校验门禁' + (failedGates.length ? `（${failedGates.join(', ')}）` : '') + '：\n' +
    errs.map((e, i) => `${i + 1}. ${e}`).join('\n') +
    '\n\n严格要求：\n' +
    '- 只输出完整的 JSON 行（每行一个 JSON 对象），不要代码块，不要道歉或解释。\n' +
    '- 必须包含至少一个合法的 view 块（如 draw 或 steps），严禁退回纯文字回答。\n' +
    '- 仅 draw 与 steps 视图支持 svg 字段；其余 11 类结构化视图（tree/web/flow/compare/cause/analogy/layers/instance/timeline/scale/formula）不使用 svg，必须补齐对应类型的必填结构化字段（若需自定义 SVG 请改为 kind: "draw"）。\n' +
    '- SVG 必须有完整 <svg viewBox="...">…</svg>、体积小于 30KB、标签严格闭合；严禁使用 <use>/<set>/<discard>/<mpath>/<style>/<image>/<foreignObject>/<a>/<script>/<iframe>、外部 href/url(...) 引用或任何 on* 内联事件属性。\n' +
    '- 连续动效仅允许受控 SMIL 标签 <animate> 与 <animateTransform>（单图 ≤ 20 个、dur ≥ 0.2s），仅使用安全属性（attributeName/type/from/to/values/dur/begin/repeatCount/keyTimes/calcMode/fill），且 attributeName 仅限视觉几何与样式属性（如 opacity/transform/stroke-dashoffset/cx/cy/x/y/r/width/height/fill/stroke），严禁修改 href/xlink:href。\n' +
    '- 声明式动效 data-anim / data-motion 仅允许 draw/slide/scale/rotate/pulse。\n' +
    '- data-step / data-say 仅允许用于带 steps 数组的 kind: "steps" 视图，静态 draw 视图禁止使用；steps 图的 data-step / data-say 页码必须与 steps 数组长度严格对应，话写在图里时每页只写一句短话包在 <g data-say> 里（每页不超过 ' + MAX_SAY_UNITS_PER_STEP + ' 字），不要堆成段落。\n' +
    '- 严禁使用平铺的纯文字矩形卡片框做文字幻灯片：请移除纯文字卡片框，每个标签 <text> 缩短到 ' + MAX_LABEL_UNITS + ' 字以内（汉字逐字计、英文按词计），整图标签合计不超过 ' + MAX_LABEL_TOTAL_UNITS + ' 字。\n' +
    '- 必须补充有效的视觉结构编码：至少包含关系连线/箭头（line/polyline/path）、非矩形图元（circle/ellipse/polygon）或清晰的层级嵌套 <rect> 包含结构。\n' +
    '- 文字容器必须严格使用语义色白名单并满足浅色/暗色双主题 WCAG 对比度（≥ 4.5:1）：带文字图形严禁使用硬编码色值（hex/rgb/rgba）、color-mix(...) 或渐变（url(#...)）；推荐底色为 var(--paper)/var(--sheet)/var(--code-bg)/var(--accent-soft)/var(--ok-soft) 配 var(--ink)，fill:var(--marker) 必须配 style="fill:var(--marker-ink)"，fill:var(--accent) 必须配 style="fill:var(--accent-ink)"，且 var(--marker-ink) 与 var(--accent-ink) 仅限用于对应的实心 --marker/--accent 底框内，严禁用于 --paper/--sheet/其他浅色底框或裸画布文字；--r-causes/--ok/--r-contrast/--err 仅限用于描边、箭头或文字本身，不可作实心文字框底色。\n' +
    '- ' + SHAPE_RULE + '\n' +
    '- 数学公式必须符合 KaTeX 语法：花括号严格配对，JSON 中反斜杠写两个（\\\\），公式里的 % 必须转义为 \\%；SVG <text> 数学式里的小于号 < 必须写成 &lt;（如 $0 &lt; p &lt; 1$），且不要把同一个公式拆分在多个 <tspan> 中；formula 视图的 parts[].sym 仅写纯 LaTeX。\n' +
    (snippet ? `\n【你上一次的无效输出（供参考定位问题）】\n${snippet}` : '')
  );
}

// ---------- 结构化质量遥测（每个项目写 data/telemetry/visual-quality.jsonl）----------
export function telemetryFilePath(dir) {
  return path.join(dir, 'data', 'telemetry', 'visual-quality.jsonl');
}

export function appendTelemetry(dir, entry) {
  if (!dir) return null;
  const record = {
    at: new Date().toISOString(),
    endpoint: entry.endpoint || 'ask',
    qaId: entry.qaId || null,
    mode: entry.mode || 'unknown',
    ok: !!entry.ok,
    initialOk: !!entry.initialOk,
    repairAttempts: Number(entry.repairAttempts || 0),
    latencyMs: Math.max(0, Math.round(Number(entry.latencyMs || 0))),
    gates: entry.gates || {},
    errors: arr(entry.errors).slice(0, 10),
    detached: !!entry.detached,
  };
  // 定向修图（answer-repair.mjs）的统计：有才写，老记录没有这些字段
  for (const k of ['repairTargets', 'repairCalls', 'repairedBlocks', 'bestEffortBlocks', 'droppedBlocks', 'insertedBlocks']) {
    if (entry[k] != null) record[k] = Math.max(0, Number(entry[k]) || 0);
  }
  if (entry.kept != null) record.kept = !!entry.kept;
  try {
    const file = telemetryFilePath(dir);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify(record) + '\n', 'utf8');
  } catch { /* 写遥测失败不影响主流程 */ }
  return record;
}

export function appendSvgStripTelemetry(dir, entry) {
  if (!dir) return null;
  const cleanList = (v) => arr(v).map((x) => String(x || '').trim().slice(0, 64)).filter(Boolean).slice(0, 32);
  const removedTags = cleanList(entry?.removedTags);
  const removedAttrs = cleanList(entry?.removedAttrs);
  const removedCount = Math.max(
    removedTags.length + removedAttrs.length,
    Math.min(500, Math.max(0, Math.round(Number(entry?.removedCount || 0)))),
  );
  if (!removedCount) return null;
  const record = {
    at: new Date().toISOString(),
    event: 'svg_strip',
    endpoint: 'client_render',
    viewKind: String(entry?.viewKind || 'draw').slice(0, 32),
    title: String(entry?.title || '').slice(0, 120),
    removedCount,
    removedTags,
    removedAttrs,
  };
  try {
    const file = telemetryFilePath(dir);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify(record) + '\n', 'utf8');
  } catch { /* 写遥测失败不影响主流程 */ }
  return record;
}

export function appendMathErrorTelemetry(dir, entry) {
  if (!dir) return null;
  const error = String(entry?.error || '').trim().slice(0, 300);
  const tex = String(entry?.tex || '').trim().slice(0, 300);
  if (!error && !tex) return null;
  const record = {
    at: new Date().toISOString(),
    event: 'katex_error',
    endpoint: 'client_render',
    context: String(entry?.context || 'unknown').trim().slice(0, 64) || 'unknown',
    displayMode: !!entry?.displayMode,
    error,
    tex,
  };
  try {
    const file = telemetryFilePath(dir);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify(record) + '\n', 'utf8');
  } catch { /* 写遥测失败不影响主流程 */ }
  return record;
}

export function summarizeTelemetry(dir) {
  const file = telemetryFilePath(dir);
  const gates = {};
  for (const g of QUALITY_GATES) gates[g] = { pass: 0, fail: 0, passRate: 1 };
  const svgStrips = {
    total: 0,
    removedNodesTotal: 0,
    byTag: {},
    byAttr: {},
    recent: [],
  };
  const mathErrors = {
    total: 0,
    byContext: {},
    recent: [],
  };
  const summary = {
    total: 0,
    passed: 0,
    failed: 0,
    initialPassed: 0,
    repaired: 0,
    repairAttemptsTotal: 0,
    repairCallsTotal: 0,
    repairedBlocksTotal: 0,
    droppedBlocksTotal: 0,
    insertedBlocksTotal: 0,
    avgLatencyMs: 0,
    gates,
    byMode: {},
    svgStrips,
    mathErrors,
  };
  if (!dir || !fs.existsSync(file)) return summary;
  let latencySum = 0;
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  for (const line of lines) {
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    if (rec.event === 'svg_strip') {
      svgStrips.total++;
      svgStrips.removedNodesTotal += Number(rec.removedCount || 0);
      for (const t of arr(rec.removedTags)) {
        svgStrips.byTag[t] = (svgStrips.byTag[t] || 0) + 1;
      }
      for (const a of arr(rec.removedAttrs)) {
        svgStrips.byAttr[a] = (svgStrips.byAttr[a] || 0) + 1;
      }
      svgStrips.recent.push({
        at: rec.at,
        viewKind: rec.viewKind || 'draw',
        title: rec.title || '',
        removedCount: Number(rec.removedCount || 0),
        removedTags: arr(rec.removedTags),
        removedAttrs: arr(rec.removedAttrs),
      });
      if (svgStrips.recent.length > 10) svgStrips.recent.shift();
      continue;
    }
    if (rec.event === 'katex_error') {
      mathErrors.total++;
      const ctx = rec.context || 'unknown';
      mathErrors.byContext[ctx] = (mathErrors.byContext[ctx] || 0) + 1;
      mathErrors.recent.push({
        at: rec.at,
        context: ctx,
        error: rec.error || '',
        tex: rec.tex || '',
        displayMode: !!rec.displayMode,
      });
      if (mathErrors.recent.length > 10) mathErrors.recent.shift();
      continue;
    }
    summary.total++;
    if (rec.ok) summary.passed++;
    else summary.failed++;
    if (rec.initialOk) summary.initialPassed++;
    if (rec.ok && !rec.initialOk && rec.repairAttempts > 0) summary.repaired++;
    summary.repairAttemptsTotal += Number(rec.repairAttempts || 0);
    summary.repairCallsTotal += Number(rec.repairCalls || 0);
    summary.repairedBlocksTotal += Number(rec.repairedBlocks || 0);
    summary.droppedBlocksTotal += Number(rec.droppedBlocks || 0);
    summary.insertedBlocksTotal += Number(rec.insertedBlocks || 0);
    latencySum += Number(rec.latencyMs || 0);
    const m = rec.mode || 'unknown';
    if (!summary.byMode[m]) summary.byMode[m] = { total: 0, passed: 0, failed: 0, repaired: 0 };
    summary.byMode[m].total++;
    if (rec.ok) summary.byMode[m].passed++;
    else summary.byMode[m].failed++;
    if (rec.ok && !rec.initialOk && rec.repairAttempts > 0) summary.byMode[m].repaired++;
    for (const g of QUALITY_GATES) {
      if (rec.gates && rec.gates[g] === true) gates[g].pass++;
      else if (rec.gates && rec.gates[g] === false) gates[g].fail++;
    }
  }
  summary.avgLatencyMs = summary.total ? Math.round(latencySum / summary.total) : 0;
  for (const g of QUALITY_GATES) {
    const t = gates[g].pass + gates[g].fail;
    gates[g].passRate = t ? Number((gates[g].pass / t).toFixed(4)) : 1;
  }
  return summary;
}
