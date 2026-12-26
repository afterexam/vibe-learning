// Vibe Learning 共享 SVG 渲染与净化管线：预处理、基于 SVG_POLICY 的 DOMPurify 钩子（含 SMIL dur 门禁）、
// KaTeX 公式排版、文字避让与 viewBox 自动扩展、ID 前缀重写及字体就绪重算。
// 首页（home.html）和学习页（template.html）都从 /_vendor/vl-svg.js 加载这一份。
(() => {
  'use strict';

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const XHTML_NS = 'http://www.w3.org/1999/xhtml';
  const SVG_DEFS_SEL = 'defs, clipPath, mask, pattern, marker, symbol, linearGradient, radialGradient, filter';
  const SVG_SHAPE_SEL = 'path, rect, circle, ellipse, line, polyline, polygon, text, foreignObject.vlm-fo';
  const SVG_MIN_FONT_PX = 11;
  const VLM_PAD_X = 2;
  const VLM_PAD_Y = 2;
  const SVG_MATH = /(^|[^\\$])\$(?!\s)([^$\n]+?)(?<!\s)\$(?!\d)/;
  const SAFE_SMIL_BEGIN_RE = /^(?:indefinite|\+?\d+(?:\.\d+)?(?:ms|s|min|h)?)(?:\s*;\s*(?:indefinite|\+?\d+(?:\.\d+)?(?:ms|s|min|h)?))*$/i;

  const DEFAULT_SVG_POLICY = {
    forbidTags: ['style', 'image', 'foreignObject', 'a', 'script', 'iframe', 'use', 'set', 'discard', 'mpath', 'animateMotion', 'animateColor'],
    smilTags: ['animate', 'animateTransform'],
    addTags: ['animate'],
    smilAttrs: ['attributeName', 'type', 'from', 'to', 'values', 'dur', 'begin', 'repeatCount', 'keyTimes', 'calcMode', 'fill'],
    addAttrs: ['from', 'to', 'calcMode'],
    allowedAttributeNames: ['opacity', 'fill-opacity', 'stroke-opacity', 'transform', 'stroke-dashoffset', 'stroke-width', 'cx', 'cy', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'r', 'rx', 'ry', 'width', 'height', 'fill', 'stroke', 'd', 'points'],
    allowedTransformTypes: ['translate', 'scale', 'rotate', 'skewX', 'skewY'],
    allowedSmilFills: ['freeze', 'remove'],
    allowedCalcModes: ['discrete', 'linear', 'paced', 'spline'],
    allowedDataAnims: ['draw', 'slide', 'scale', 'rotate', 'pulse'],
    maxSmilNodes: 20,
    minSmilDurMs: 200,
  };

  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

  let SVG_POLICY = DEFAULT_SVG_POLICY;
  let SMIL_TAG_SET = new Set();
  let SMIL_ATTR_SET = new Set();
  let ALLOWED_SMIL_ATTR_NAME_SET = new Set();
  let ALLOWED_TRANSFORM_TYPE_SET = new Set();
  let ALLOWED_SMIL_FILL_SET = new Set();
  let ALLOWED_CALC_MODE_SET = new Set();
  let ALLOWED_DATA_ANIM_SET = new Set();
  let hooksRegistered = false;
  let mathErrorHandler = null;
  const sanitizeState = { smilCount: 0, extraRemoved: [] };

  function applyPolicy(policy) {
    SVG_POLICY = policy && typeof policy === 'object' ? policy : DEFAULT_SVG_POLICY;
    SMIL_TAG_SET = new Set((SVG_POLICY.smilTags || []).map((t) => String(t).toLowerCase()));
    SMIL_ATTR_SET = new Set((SVG_POLICY.smilAttrs || []).map((a) => String(a).toLowerCase()));
    ALLOWED_SMIL_ATTR_NAME_SET = new Set((SVG_POLICY.allowedAttributeNames || []).map((a) => String(a).toLowerCase()));
    ALLOWED_TRANSFORM_TYPE_SET = new Set((SVG_POLICY.allowedTransformTypes || []).map((t) => String(t).toLowerCase()));
    ALLOWED_SMIL_FILL_SET = new Set((SVG_POLICY.allowedSmilFills || []).map((f) => String(f).toLowerCase()));
    ALLOWED_CALC_MODE_SET = new Set((SVG_POLICY.allowedCalcModes || []).map((c) => String(c).toLowerCase()));
    ALLOWED_DATA_ANIM_SET = new Set((SVG_POLICY.allowedDataAnims || []).map((a) => String(a).toLowerCase()));
  }

  function stripSvgProlog(src) {
    let s = String(src || '').replace(/^\uFEFF/, '');
    for (;;) {
      const next = s.replace(/^\s*(?:<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE(?:\s+[^[>]*\[[\s\S]*?\]|[^>]*)>)\s*/i, '');
      if (next === s) break;
      s = next;
    }
    return s.trim();
  }

  function parseSmilDurMs(raw) {
    const s = String(raw == null ? '' : raw).trim().toLowerCase();
    if (!s) return null;
    if (s === 'indefinite') return Infinity;
    const m = /^(\d+(?:\.\d+)?|\.\d+)\s*(ms|s|min|h)?$/.exec(s);
    if (m) {
      const n = parseFloat(m[1]);
      if (!Number.isFinite(n) || n <= 0) return null;
      const u = m[2] || 's';
      return u === 'ms' ? n : u === 's' ? n * 1000 : u === 'min' ? n * 60000 : n * 3600000;
    }
    const clk = /^(?:(\d+):)?(\d{1,2}):(\d{1,2}(?:\.\d+)?)$/.exec(s);
    if (clk) {
      const ms = ((clk[1] ? Number(clk[1]) : 0) * 3600 + Number(clk[2]) * 60 + Number(clk[3])) * 1000;
      return Number.isFinite(ms) && ms > 0 ? ms : null;
    }
    return null;
  }

  function registerPurifyHooks() {
    if (hooksRegistered || !window.DOMPurify) return;
    hooksRegistered = true;
    DOMPurify.addHook('afterSanitizeAttributes', (el) => {
      if (el.namespaceURI === SVG_NS && SMIL_TAG_SET.has(el.tagName.toLowerCase())) {
        const attrName = (el.getAttribute('attributeName') || '').trim().toLowerCase();
        if (!attrName || !ALLOWED_SMIL_ATTR_NAME_SET.has(attrName) || ++sanitizeState.smilCount > (SVG_POLICY.maxSmilNodes || 20)) {
          sanitizeState.extraRemoved.push({ tag: el.tagName });
          el.remove();
        }
      }
    });
    // 与服务端 visual-validator.mjs 共享同一 SVG 安全契约：限制非 # 链接、外部 url()、非法 data-anim 与受控 SMIL 属性（含 dur 最小时长门禁）
    DOMPurify.addHook('uponSanitizeAttribute', (node, data) => {
      if (node.namespaceURI !== SVG_NS) return;
      const attrLower = String(data.attrName || '').toLowerCase();
      const v = String(data.attrValue || '').trim();
      if ((attrLower === 'href' || attrLower === 'xlink:href') && !v.startsWith('#')) { data.keepAttr = false; return; }
      if (/url\(\s*['"]?(?!#)/i.test(v) || /\bjavascript\s*:/i.test(v)) { data.keepAttr = false; return; }
      if ((attrLower === 'data-anim' || attrLower === 'data-motion') && (!v || !ALLOWED_DATA_ANIM_SET.has(v.toLowerCase()))) { data.keepAttr = false; return; }
      const tagLower = String(node.tagName || '').toLowerCase();
      if (SMIL_TAG_SET.has(tagLower)) {
        if (!SMIL_ATTR_SET.has(attrLower)) { data.keepAttr = false; return; }
        const vl = v.toLowerCase();
        if (attrLower === 'attributename' && !ALLOWED_SMIL_ATTR_NAME_SET.has(vl)) { data.keepAttr = false; return; }
        if (attrLower === 'type' && tagLower === 'animatetransform' && !ALLOWED_TRANSFORM_TYPE_SET.has(vl)) { data.keepAttr = false; return; }
        if (attrLower === 'dur') {
          const ms = parseSmilDurMs(v);
          if (ms == null || ms < (SVG_POLICY.minSmilDurMs || 200)) { data.keepAttr = false; return; }
        }
        if (attrLower === 'begin' && v && !SAFE_SMIL_BEGIN_RE.test(v)) { data.keepAttr = false; return; }
        if (attrLower === 'fill' && v && !ALLOWED_SMIL_FILL_SET.has(vl)) { data.keepAttr = false; return; }
        if (attrLower === 'calcmode' && v && !ALLOWED_CALC_MODE_SET.has(vl)) { data.keepAttr = false; return; }
      }
    });
  }

  function init(options) {
    const opts = options || {};
    if (opts.policy) applyPolicy(opts.policy);
    if (typeof opts.onMathError === 'function') mathErrorHandler = opts.onMathError;
    registerPurifyHooks();
    return SVG_POLICY;
  }

  function sanitizeSvg(raw, options) {
    const opts = options || {};
    const text = String(raw || '');
    if (!text.trim() || !window.DOMPurify) return '';
    registerPurifyHooks();
    const src = protectSvgMathLt(stripSvgProlog(text));
    if (!/^<svg[\s>]/i.test(src)) {
      if (typeof opts.onInvalid === 'function') opts.onInvalid(text);
      return '';
    }
    sanitizeState.smilCount = 0;
    sanitizeState.extraRemoved = [];
    const svg = DOMPurify.sanitize(src, {
      USE_PROFILES: { svg: true, svgFilters: true },
      ADD_TAGS: SVG_POLICY.addTags,
      ADD_ATTR: SVG_POLICY.addAttrs,
      FORBID_TAGS: SVG_POLICY.forbidTags,
    });
    const removedRaw = Array.isArray(DOMPurify.removed) ? DOMPurify.removed : [];
    const removedTags = [];
    const removedAttrs = [];
    for (const item of removedRaw) {
      if (item && item.element) {
        // DOMPurify 在纯 SVG profile 下会把内部临时 XHTML <body> 包装节点记入 removed，需过滤
        if (item.element.tagName === 'BODY' && item.element.namespaceURI === XHTML_NS) continue;
        removedTags.push(String(item.element.tagName || '').toLowerCase());
      } else if (item && item.attribute) {
        const fromTag = item.from && item.from.tagName ? String(item.from.tagName).toLowerCase() + '@' : '';
        removedAttrs.push(fromTag + String(item.attribute.name || '').toLowerCase());
      }
    }
    for (const ex of sanitizeState.extraRemoved) {
      if (ex && ex.tag) removedTags.push(String(ex.tag).toLowerCase());
    }
    const removedCount = removedTags.length + removedAttrs.length;
    if (removedCount > 0 && typeof opts.onStrip === 'function') {
      opts.onStrip({
        removedCount,
        removedTags: [...new Set(removedTags)],
        removedAttrs: [...new Set(removedAttrs)],
      });
    }
    if (!svg.trim()) {
      if (typeof opts.onEmpty === 'function') opts.onEmpty(text);
      return '';
    }
    return svg;
  }

  // ---------- KaTeX 公式排版 ----------
  // 优先复用共享 vendor/vl-math.js（window.VLMath），缺失时提供最小安全回退
  const VLM = () => (typeof window !== 'undefined' && window.VLMath) || null;
  const FALLBACK_DISPLAY_ENV_RE = /\\begin\{(?:align\*?|alignat\*?|equation\*?|gather\*?|CD)\}/;

  const texFix = (t) => {
    const m = VLM();
    if (m && typeof m.texFix === 'function') return m.texFix(t);
    return String(t == null ? '' : t).replace(/\r\n/g, '\n');
  };

  function stripMathDelims(t) {
    const m = VLM();
    if (m && typeof m.stripMathDelims === 'function') return m.stripMathDelims(t);
    const s = String(t == null ? '' : t).trim();
    if (/^\$\$[\s\S]*\$\$$/.test(s) && s.length >= 4) return s.slice(2, -2).trim();
    if (/^\\\[[\s\S]*\\\]$/.test(s) && s.length >= 4) return s.slice(2, -2).trim();
    if (/^\\\([\s\S]*\\\)$/.test(s) && s.length >= 4) return s.slice(2, -2).trim();
    if (/^\$[\s\S]*\$$/.test(s) && s.length >= 2) return s.slice(1, -1).trim();
    return s;
  }

  function isMixedOrMultiMath(t) {
    const m = VLM();
    return m && typeof m.isMixedOrMultiMath === 'function' ? m.isMixedOrMultiMath(t) : false;
  }

  function hasUnclosedMathDelim(t) {
    const m = VLM();
    return m && typeof m.hasUnclosedMathDelim === 'function' ? m.hasUnclosedMathDelim(t) : false;
  }

  function protectSvgMathLt(svg) {
    const m = VLM();
    return m && typeof m.protectSvgMathLt === 'function' ? m.protectSvgMathLt(svg) : String(svg == null ? '' : svg);
  }

  const MATH_RULES = [
    { re: /\$\$([\s\S]+?)\$\$/g, disp: true, pre: false, singleDollar: false },
    { re: /\\\[([\s\S]+?)\\\]/g, disp: true, pre: false, singleDollar: false },
    { re: /\\\(([\s\S]+?)\\\)/g, disp: false, pre: false, singleDollar: false },
    { re: /(^|[^\\$])\$(?!\s)([^$\n]+?)(?<!\s)\$(?!\d)/g, disp: false, pre: true, singleDollar: true },
  ];

  // Shell / PHP 等变量串（如 $PATH:$HOME、$a,$b、$DIR/$FILE）：单个 $...$ 内仅含变量名加末尾分隔符，且结尾 $ 紧跟字母或下划线时不当公式
  const isShellVarSpan = (tex, nextChar) => {
    const m = VLM();
    if (m && typeof m.isShellVarSpan === 'function') return m.isShellVarSpan(tex, nextChar);
    return /^[A-Za-z0-9_]+[:,/;.|-]*$/.test(tex) && /^[A-Za-z_]/.test(nextChar || '');
  };

  function scanMath(text, opts) {
    const m = VLM();
    if (m && typeof m.scanMath === 'function') return m.scanMath(text, opts);
    return [{ type: 'text', raw: String(text == null ? '' : text), start: 0, end: String(text == null ? '' : text).length }];
  }

  function renderKatex(tex, { displayMode = false, stripDelims = false, context = '' } = {}) {
    if (!window.katex) return null;
    const src = texFix(stripDelims ? stripMathDelims(tex) : String(tex == null ? '' : tex)).trim();
    if (!src) return null;
    const m = VLM();
    const dispRe = (m && m.DISPLAY_ENV_RE) || FALLBACK_DISPLAY_ENV_RE;
    const effectiveDisplay = Boolean(displayMode) || dispRe.test(src);
    try {
      return window.katex.renderToString(src, {
        throwOnError: true,
        displayMode: effectiveDisplay,
        output: 'html', /* 不带 MathML：选中、备注取到的字就是看到的字 */
        strict: 'ignore',
      });
    } catch (err) {
      if (typeof mathErrorHandler === 'function') {
        try {
          mathErrorHandler({
            event: 'katex_error',
            tex: src.slice(0, 300),
            error: String(err && err.message || err).slice(0, 300),
            displayMode: effectiveDisplay,
            context: String(context || '').slice(0, 64) || 'render',
          });
        } catch { /* 遥测容错 */ }
      }
      return null;
    }
  }

  function hasMath(t) {
    const m = VLM();
    if (m && typeof m.hasMath === 'function') return m.hasMath(t, { preserveCode: false });
    const s = String(t == null ? '' : t);
    for (const { re, pre, singleDollar } of MATH_RULES) {
      re.lastIndex = 0;
      for (let match; (match = re.exec(s));) {
        if (singleDollar && isShellVarSpan(pre ? match[2] : match[1], s[match.index + match[0].length])) continue;
        return true;
      }
    }
    return false;
  }

  function mathOut(text, { preserveCode = true, allowDisplay = true, context = 'text' } = {}) {
    const box = [];
    const src = String(text == null ? '' : text);
    if (!window.katex) return { text: src, box };
    const tokens = scanMath(src, { preserveCode });
    if (!tokens.some((tk) => tk.type === 'math')) return { text: src, box };
    let out = '';
    for (let i = 0; i < tokens.length; i++) {
      const tk = tokens[i];
      if (tk.type !== 'math') {
        out += tk.raw;
        continue;
      }
      const h = renderKatex(tk.tex, { displayMode: allowDisplay && tk.display, context });
      // 解析失败时降级为等宽代码片段，绝不输出红色 .katex-error 或泄漏 VLMATHx0x 占位符
      const html = h != null ? h : ('<code class="math-fallback">' + esc(texFix(tk.tex).trim() || tk.raw) + '</code>');
      box.push(html);
      out += 'VLMATHx' + (box.length - 1) + 'x';
    }
    return { text: out, box };
  }

  function mathIn(html, box) {
    return box && box.length ? String(html).replace(/VLMATHx(\d+)x/g, (m, i) => box[+i] ?? m) : String(html);
  }

  function inlineMathHTML(t, context = 'inline') {
    const raw = String(t == null ? '' : t);
    if (!window.katex) return esc(raw);
    const { text, box } = mathOut(raw, { preserveCode: false, allowDisplay: false, context });
    return mathIn(esc(text), box);
  }

  function parseSvgLen(val, fs, rootFs) {
    if (val == null || val === '') return 0;
    const s = String(val).trim();
    const n = parseFloat(s);
    if (!Number.isFinite(n)) return 0;
    if (/em$/i.test(s) && !/rem$/i.test(s)) return n * fs;
    if (/rem$/i.test(s)) return n * (rootFs || parseFloat(getComputedStyle(document.documentElement).fontSize) || 16);
    return n;
  }

  function extractFillExpr(node) {
    if (!node) return '';
    const inline = node.style && node.style.getPropertyValue('fill');
    if (inline && inline.trim() && inline.trim().toLowerCase() !== 'inherit') return inline.trim();
    const attr = node.getAttribute && node.getAttribute('fill');
    if (attr && attr.trim() && attr.trim().toLowerCase() !== 'inherit') return attr.trim();
    return '';
  }

  function buildFillRuleIndex() {
    const index = [];
    const visitRules = (rules) => {
      for (const rule of rules) {
        if (rule.type === 1) {
          const v = rule.style && rule.style.getPropertyValue('fill');
          if (!v || !v.trim() || v.trim().toLowerCase() === 'inherit') continue;
          index.push({ selector: rule.selectorText, fill: v.trim() });
        } else if (rule.type === 4 && rule.cssRules) {
          try {
            if (!rule.conditionText || (window.matchMedia && window.matchMedia(rule.conditionText).matches)) visitRules(rule.cssRules);
          } catch { /* 忽略 */ }
        }
      }
    };
    const sheets = document.styleSheets;
    for (let i = 0; i < sheets.length; i++) {
      try { if (sheets[i].cssRules) visitRules(sheets[i].cssRules); } catch { /* 跨域样式表 */ }
    }
    return index;
  }

  function findRuleFill(node, ruleIndex) {
    const rules = Array.isArray(ruleIndex) ? ruleIndex : buildFillRuleIndex();
    let matched = '';
    for (let i = 0; i < rules.length; i++) {
      const { selector, fill } = rules[i];
      try { if (node.matches(selector)) matched = fill; } catch { /* 忽略不支持的选择器 */ }
    }
    return matched;
  }

  function extractSvgMathColor(el, parentText, svg, cs, ctx) {
    const normalize = (v) => {
      if (!v) return '';
      const s = v.trim();
      if (!s || /^none$/i.test(s) || /^url\s*\(/i.test(s)) return 'inherit';
      return s;
    };
    // 沿 tspan -> text -> SVG 祖先 <g> 链优先读取显式 style.fill / fill 属性及匹配 CSS 规则，保留 var(...) 与 currentColor
    for (let cur = el; cur && cur !== svg; cur = cur.parentElement) {
      const explicit = extractFillExpr(cur);
      if (explicit) return normalize(explicit);
      const ruled = findRuleFill(cur, ctx && ctx.getRuleIndex ? ctx.getRuleIndex() : undefined);
      if (ruled) return normalize(ruled);
    }
    const svgExplicit = extractFillExpr(svg);
    if (svgExplicit) return normalize(svgExplicit);
    // 未显式覆写填充色时默认跟随 .dw > svg 的 color: var(--ink) 实时继承链
    const svgFill = ctx && ctx.getSvgFill ? ctx.getSvgFill(svg) : (svg ? getComputedStyle(svg).fill : '');
    if (cs.fill && cs.fill !== svgFill && cs.fill !== 'none' && !/^url/i.test(cs.fill)) return cs.fill;
    return 'inherit';
  }

  function calcMathFOTop(y, boxH, fs, base) {
    if (/middle|central/.test(base)) return y - boxH / 2;
    if (/hanging|text-before-edge/.test(base)) return y - boxH / 2 + 0.45 * fs;
    return y - (boxH / 2 + 0.35 * fs);
  }

  function makeMathFO(el, parentText, txt, x, y, W, svg, anchorOverride, ctx) {
    const cs = getComputedStyle(el);
    const fs = parseFloat(cs.fontSize) || parseFloat(getComputedStyle(parentText).fontSize) || 14;
    const anchor = anchorOverride || cs.textAnchor || el.getAttribute('text-anchor') || parentText.getAttribute('text-anchor') || 'start';
    const base = cs.dominantBaseline || el.getAttribute('dominant-baseline') || parentText.getAttribute('dominant-baseline') || 'auto';
    const H = fs * 4;
    const fo = document.createElementNS(SVG_NS, 'foreignObject');
    const left = anchor === 'middle' ? x - W / 2 : anchor === 'end' ? x - W : x;
    const top = calcMathFOTop(y, H, fs, base);
    fo.setAttribute('x', left);
    fo.setAttribute('y', top);
    fo.setAttribute('width', W);
    fo.setAttribute('height', H);
    fo.dataset.vlmX = String(x);
    fo.dataset.vlmY = String(y);
    fo.dataset.vlmFs = String(fs);
    fo.dataset.vlmAnchor = anchor;
    fo.dataset.vlmBase = base;
    const cls = [parentText.getAttribute('class') || '', el !== parentText ? el.getAttribute('class') || '' : '', 'vlm-fo'].filter(Boolean).join(' ').trim();
    fo.setAttribute('class', cls);
    for (const a of ['data-step', 'data-say', 'data-anim', 'data-motion', 'data-from', 'data-delay', 'data-dur', 'data-focus', 'transform', 'opacity']) {
      if (el.hasAttribute(a)) fo.setAttribute(a, el.getAttribute(a));
      else if (parentText.hasAttribute(a)) fo.setAttribute(a, parentText.getAttribute(a));
    }
    const elColor = (el.style && el.style.getPropertyValue('color')) || el.getAttribute('color') ||
      (parentText !== el && ((parentText.style && parentText.style.getPropertyValue('color')) || parentText.getAttribute('color'))) || '';
    if (elColor && elColor.trim()) fo.style.color = elColor.trim();
    const div = document.createElement('div');
    div.className = 'vlm-box';
    const justify = anchor === 'middle' ? 'center' : anchor === 'end' ? 'flex-end' : 'flex-start';
    div.style.cssText = 'width:' + W + 'px;height:' + H + 'px;justify-content:' + justify +
      ';font-size:' + fs + 'px;font-weight:' + cs.fontWeight + ';font-style:' + cs.fontStyle + ';font-family:' + cs.fontFamily;
    div.style.color = extractSvgMathColor(el, parentText, svg || parentText.ownerSVGElement, cs, ctx);
    const span = document.createElement('span');
    span.className = 'vlm';
    span.innerHTML = inlineMathHTML(txt, 'svg');
    div.appendChild(span);
    fo.appendChild(div);
    return fo;
  }

  // 按 KaTeX 渲染后的真实公式包围盒跨 SVG 分阶段批量紧缩 foreignObject，使 transform-origin: center 天然落在公式自身几何中心
  function tightenMathFOsBatch(svgs, force = false) {
    const changedSvgs = new Set();
    if (!svgs || !svgs.length) return changedSvgs;
    const plans = [];
    // 读阶段：集中检查可见性并读取所有待紧缩公式的 offsetWidth/offsetHeight
    for (const svg of svgs) {
      if (!svg || !svg.isConnected) continue;
      const fos = [...svg.querySelectorAll('foreignObject.vlm-fo')];
      if (!fos.length) continue;
      if (!svgVisible(svg)) continue;
      for (const fo of fos) {
        if (!force && fo.dataset.vlmTight === '1') continue;
        if (fo.dataset.vlmX === undefined) continue;
        if (fo.closest(SVG_DEFS_SEL)) continue;
        const box = fo.querySelector('.vlm-box');
        const span = fo.querySelector('.vlm');
        if (!box || !span) continue;
        const w = span.offsetWidth;
        const h = span.offsetHeight;
        if (!(w > 0 && h > 0)) continue;
        plans.push({ svg, fo, box, w, h });
      }
    }
    if (!plans.length) return changedSvgs;
    // 写阶段：集中回写所有 foreignObject 与 .vlm-box 尺寸
    for (const { svg, fo, box, w, h } of plans) {
      const x = parseFloat(fo.dataset.vlmX);
      const y = parseFloat(fo.dataset.vlmY);
      const fs = parseFloat(fo.dataset.vlmFs) || 14;
      const anchor = fo.dataset.vlmAnchor || 'start';
      const base = fo.dataset.vlmBase || 'auto';
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      const boxW = Math.ceil(w) + VLM_PAD_X * 2;
      const boxH = Math.ceil(h) + VLM_PAD_Y * 2;
      const left = anchor === 'middle' ? x - boxW / 2 : anchor === 'end' ? x - w - VLM_PAD_X : x - VLM_PAD_X;
      const top = calcMathFOTop(y, boxH, fs, base);
      const sx = String(+left.toFixed(2));
      const sy = String(+top.toFixed(2));
      const sw = String(boxW);
      const sh = String(boxH);
      if (fo.getAttribute('x') !== sx || fo.getAttribute('y') !== sy || fo.getAttribute('width') !== sw || fo.getAttribute('height') !== sh) {
        fo.setAttribute('x', sx);
        fo.setAttribute('y', sy);
        fo.setAttribute('width', sw);
        fo.setAttribute('height', sh);
        box.style.width = sw + 'px';
        box.style.height = sh + 'px';
        box.style.justifyContent = 'center';
        changedSvgs.add(svg);
      }
      fo.dataset.vlmTight = '1';
    }
    return changedSvgs;
  }

  function tightenMathFOs(svg, force = false) {
    if (!svg) return false;
    return tightenMathFOsBatch([svg], force).has(svg);
  }

  function svgMathBatch(svgs, options) {
    const mountedSvgs = [];
    if (!window.katex || !svgs || !svgs.length) return mountedSvgs;
    const opts = options || {};
    const tighten = opts.tighten !== false;
    let ruleIndex = null;
    let rootFs = 0;
    const svgFillCache = new WeakMap();
    const ctx = {
      getRuleIndex: () => (ruleIndex || (ruleIndex = buildFillRuleIndex())),
      getSvgFill: (svg) => {
        if (!svg) return '';
        if (svgFillCache.has(svg)) return svgFillCache.get(svg);
        const f = getComputedStyle(svg).fill;
        svgFillCache.set(svg, f);
        return f;
      },
    };
    const getRootFs = () => (rootFs || (rootFs = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16));

    // 读阶段：在不修改活 DOM 的前提下，跨全部 SVG 集中完成样式/位置读取与离屏 foreignObject 构建
    const mutations = [];
    const mountedSet = new Set();
    for (const svg of svgs) {
      if (!svg) continue;
      const vb = (svg.getAttribute('viewBox') || '').trim().split(/[\s,]+/).map(Number);
      const W = Math.max(400, (vb.length === 4 && vb[2] > 0 ? vb[2] : 600) * 2);
      for (const t of [...svg.querySelectorAll('text')]) {
        const txt = t.textContent || '';
        if (!hasMath(txt)) continue;
        const tspans = [...t.querySelectorAll('tspan')];
        const hasPositioned = tspans.some((s) => s.hasAttribute('x') || s.hasAttribute('y') || s.hasAttribute('dx') || s.hasAttribute('dy'));
        const x0 = parseFloat(t.getAttribute('x')) || 0;
        const y0 = parseFloat(t.getAttribute('y')) || 0;
        if (!hasPositioned) {
          const fo = makeMathFO(t, t, txt, x0, y0, W, svg, null, ctx);
          mutations.push({ type: 'replace', svg, t, fo });
          mountedSet.add(svg);
          continue;
        }
        // 一个 <text> 里有几段（直接文本节点与带 x/y/dx/dy 的 tspan 混排）：
        // 替换任何节点前先按 childNodes 文档顺序收集各段，用 getStartPositionOfChar 取真实起点，避免同行混排重叠
        const tcs = getComputedStyle(t);
        const tfs = parseFloat(tcs.fontSize) || 14;
        const tAnchor = tcs.textAnchor || t.getAttribute('text-anchor') || 'start';
        const totalChars = typeof t.getNumberOfChars === 'function' ? (() => { try { return t.getNumberOfChars(); } catch { return 0; } })() : 0;
        const readStartPos = (charIdx) => {
          if (!(totalChars > 0) || charIdx < 0 || charIdx >= totalChars) return null;
          try {
            const pt = t.getStartPositionOfChar(charIdx);
            if (pt && Number.isFinite(pt.x) && Number.isFinite(pt.y)) return { x: pt.x, y: pt.y };
          } catch { /* 隐藏或未布局时回退 curX/curY */ }
          return null;
        };
        let curX = x0;
        let curY = y0;
        let charOffset = 0;
        const segs = [];
        for (const node of [...t.childNodes]) {
          if (node.nodeType === 3) {
            const raw = node.data || '';
            const wsLead = raw.search(/\S/);
            const startOffset = charOffset;
            charOffset += raw.length;
            if (wsLead < 0) continue;
            const stxt = raw.trim();
            segs.push({
              node,
              el: t,
              isText: true,
              hasExplicitX: false,
              hasExplicitY: false,
              curX,
              curY,
              raw,
              txt: stxt,
              hasMath: hasMath(stxt),
              measureIdx: startOffset + wsLead,
              rawMeasureIdx: startOffset + wsLead,
            });
          } else if (node.nodeType === 1 && node.tagName.toLowerCase() === 'tspan') {
            const raw = node.textContent || '';
            const startOffset = charOffset;
            charOffset += raw.length;
            const sfs = parseFloat(getComputedStyle(node).fontSize) || tfs;
            const hasExplicitX = node.hasAttribute('x');
            const hasExplicitY = node.hasAttribute('y');
            if (hasExplicitX) { const nx = parseFloat(node.getAttribute('x')); if (Number.isFinite(nx)) curX = nx; }
            if (node.hasAttribute('dx')) {
              const dxVal = node.getAttribute('dx');
              curX += parseSvgLen(dxVal, sfs, /rem$/i.test(String(dxVal)) ? getRootFs() : 0);
            }
            if (hasExplicitY) { const ny = parseFloat(node.getAttribute('y')); if (Number.isFinite(ny)) curY = ny; }
            if (node.hasAttribute('dy')) {
              const dyVal = node.getAttribute('dy');
              curY += parseSvgLen(dyVal, sfs, /rem$/i.test(String(dyVal)) ? getRootFs() : 0);
            }
            const wsLead = raw.search(/\S/);
            const stxt = raw.trim();
            segs.push({
              node,
              el: node,
              isText: false,
              hasExplicitX,
              hasExplicitY,
              curX,
              curY,
              raw,
              txt: stxt || raw,
              hasMath: hasMath(raw),
              measureIdx: wsLead >= 0 ? startOffset + wsLead : startOffset,
              rawMeasureIdx: startOffset,
            });
          } else {
            charOffset += (node.textContent || '').length;
          }
        }
        // 合并跨 <tspan> 拆分的公式段（例如 <tspan>$a + </tspan><tspan>b$</tspan>），以起始段位置锚定渲染
        const mergedSegs = [];
        for (let si = 0; si < segs.length; si++) {
          const cur = segs[si];
          if (hasUnclosedMathDelim(cur.raw)) {
            let combinedRaw = cur.raw;
            let endIdx = si;
            let closed = false;
            for (let sj = si + 1; sj < segs.length; sj++) {
              combinedRaw += segs[sj].raw;
              endIdx = sj;
              if (hasMath(combinedRaw) && !hasUnclosedMathDelim(combinedRaw)) {
                closed = true;
                break;
              }
            }
            if (closed) {
              mergedSegs.push({
                ...cur,
                raw: combinedRaw,
                txt: combinedRaw.trim() || combinedRaw,
                hasMath: true,
              });
              si = endIdx;
              continue;
            }
          }
          mergedSegs.push(cur);
        }
        if (!mergedSegs.some((l) => l.hasMath)) continue;

        // 独占一个 text chunk（自身起新 chunk 且下一段也起新 chunk 或已是末段）时沿用声明的 x/y 与原 text-anchor；
        // 否则用 getStartPositionOfChar 取真实左边缘起点，并将锚点固定为 'start'，避免 middle/end 时偏移或同行叠字
        const lines = mergedSegs.map((seg, i) => {
          const startsChunk = i === 0 || seg.hasExplicitX;
          const nextStartsChunk = i === mergedSegs.length - 1 || mergedSegs[i + 1].hasExplicitX;
          if (startsChunk && nextStartsChunk) {
            return { ...seg, x: seg.curX, y: seg.curY, anchorOverride: null, useMeasured: false };
          }
          const idx = (!seg.isText && !seg.hasMath) ? seg.rawMeasureIdx : seg.measureIdx;
          const pos = readStartPos(idx);
          if (pos) {
            return {
              ...seg,
              x: +pos.x.toFixed(2),
              y: +pos.y.toFixed(2),
              anchorOverride: 'start',
              useMeasured: true,
            };
          }
          return { ...seg, x: seg.curX, y: seg.curY, anchorOverride: null, useMeasured: false };
        });

        // 仍在 DOM 中时先为所有公式段创建 foreignObject 并读取 tspan 计算样式，避免摘除节点后 getComputedStyle 丢失继承样式
        for (const l of lines) {
          if (l.hasMath) {
            l.fo = makeMathFO(l.el, t, l.txt, l.x, l.y, W, svg, l.anchorOverride, ctx);
          } else if (!l.isText && l.anchorOverride) {
            l.elAnchor = getComputedStyle(l.node).textAnchor || l.node.getAttribute('text-anchor') || tAnchor;
          }
        }
        mutations.push({ type: 'split', svg, t, tAnchor, lines });
        mountedSet.add(svg);
      }
    }

    // 写阶段：集中应用所有公式节点的 DOM 替换
    for (const m of mutations) {
      if (m.type === 'replace') {
        m.t.replaceWith(m.fo);
        continue;
      }
      const { t, tAnchor, lines } = m;
      // 按文档顺序输出：连续的非公式段留在同一个 <text> 里，遇到公式段则输出 foreignObject，
      // 其后若还有非公式段则克隆一个新的兄弟 <text> 承载，避免单个 <text> 的包围盒横跨公式导致碰撞避让误触发
      const outNodes = [];
      let curText = t;
      let curHasContent = false;
      let seenMath = false;
      while (t.firstChild) t.firstChild.remove();

      const ensureTextBucket = (l) => {
        if (!seenMath) return curText;
        if (!curText || curText === t) {
          const clone = t.cloneNode(false);
          clone.removeAttribute('id');
          clone.setAttribute('x', l.x);
          clone.setAttribute('y', l.y);
          if (l.anchorOverride) clone.setAttribute('text-anchor', l.anchorOverride);
          outNodes.push(clone);
          curText = clone;
        }
        return curText;
      };

      for (const l of lines) {
        if (l.hasMath) {
          outNodes.push(l.fo);
          seenMath = true;
          curText = null;
        } else if (l.isText) {
          const bucket = ensureTextBucket(l);
          if (bucket === t) curHasContent = true;
          const bx = parseFloat(bucket.getAttribute('x')) || 0;
          const by = parseFloat(bucket.getAttribute('y')) || 0;
          const bAnchor = bucket.getAttribute('text-anchor') || tAnchor;
          if ((l.useMeasured && bucket === t) || l.x !== bx || l.y !== by || (l.anchorOverride && bAnchor !== l.anchorOverride)) {
            const sp = document.createElementNS(SVG_NS, 'tspan');
            sp.setAttribute('x', l.x);
            sp.setAttribute('y', l.y);
            if (l.anchorOverride && bAnchor !== l.anchorOverride) sp.setAttribute('text-anchor', l.anchorOverride);
            sp.textContent = l.useMeasured ? l.txt : l.raw;
            bucket.appendChild(sp);
          } else {
            bucket.appendChild(document.createTextNode(l.useMeasured ? l.txt : l.raw));
          }
        } else {
          const bucket = ensureTextBucket(l);
          if (bucket === t) curHasContent = true;
          l.node.setAttribute('x', l.x);
          l.node.setAttribute('y', l.y);
          if (l.anchorOverride && l.elAnchor !== l.anchorOverride) {
            l.node.setAttribute('text-anchor', l.anchorOverride);
          }
          l.node.removeAttribute('dx');
          l.node.removeAttribute('dy');
          bucket.appendChild(l.node);
        }
      }
      let anchorNode = t;
      for (const n of outNodes) { anchorNode.after(n); anchorNode = n; }
      if (!curHasContent) t.remove();
    }

    for (const svg of mountedSet) mountedSvgs.push(svg);
    if (tighten && mountedSvgs.length) tightenMathFOsBatch(mountedSvgs);
    return mountedSvgs;
  }

  function svgMath(svg) {
    if (!window.katex || !svg) return;
    svgMathBatch([svg], { tighten: true });
  }

  // ---------- 自适应布局：文字避让、viewBox 扩框与可选最小可读宽 ----------
  const shapeRect = (el) => (el.tagName.toLowerCase() === 'foreignobject' ? (el.querySelector('.vlm') || el).getBoundingClientRect() : el.getBoundingClientRect());

  function parseViewBox(svg) {
    const vb = (svg.getAttribute('viewBox') || '').trim().split(/[\s,]+/).map(Number);
    return vb.length === 4 && vb.every(Number.isFinite) && vb[2] > 0 && vb[3] > 0 ? vb : null;
  }

  function svgVisible(svg) {
    if (!svg || !svg.isConnected) return false;
    const r = svg.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  function svgElHidden(el) {
    if (el.closest(SVG_DEFS_SEL) || el.closest('.st-off')) return true;
    // 公式外框里 KaTeX 自己的小 svg（根号、向量箭头）：它的 path 画得极宽、靠外层裁掉，不是这张图的东西；公式按外框里那行字量（shapeRect）
    if (el.tagName.toLowerCase() !== 'foreignobject' && el.parentElement && el.parentElement.closest('foreignObject')) return true;
    const cs = getComputedStyle(el);
    if (cs.display === 'none') return true;
    if (el.getAttribute('visibility') === 'hidden' || el.style.visibility === 'hidden') return true;
    return false;
  }

  function makeSvgMapperFromRect(sr, vb) {
    if (!(sr.width > 0 && sr.height > 0)) return null;
    const scale = Math.min(sr.width / vb[2], sr.height / vb[3]);
    if (!(scale > 0)) return null;
    const ox = sr.left + (sr.width - vb[2] * scale) / 2 - vb[0] * scale;
    const oy = sr.top + (sr.height - vb[3] * scale) / 2 - vb[1] * scale;
    return (r) => ({
      left: (r.left - ox) / scale,
      top: (r.top - oy) / scale,
      right: (r.right - ox) / scale,
      bottom: (r.bottom - oy) / scale,
      width: r.width / scale,
      height: r.height / scale,
    });
  }

  function makeSvgMapper(svg, vb) {
    return makeSvgMapperFromRect(svg.getBoundingClientRect(), vb);
  }

  function resetTextNudges(svg) {
    if (!svg) return;
    svg.querySelectorAll('[data-orig-transform]').forEach((el) => {
      const orig = el.dataset.origTransform;
      if (orig) el.setAttribute('transform', orig);
      else el.removeAttribute('transform');
    });
  }

  function resetTextNudgesBatch(svgs) {
    if (!svgs || !svgs.length) return;
    for (const svg of svgs) resetTextNudges(svg);
  }

  // 同一页或静态图里文字重叠时，跨 SVG 分阶段把下面的字沿 y 轴往下挪开
  function resolveTextCollisionsBatch(svgs, options) {
    const movedSvgs = new Set();
    if (!svgs || !svgs.length) return movedSvgs;
    const opts = options || {};
    if (!opts.skipTighten) tightenMathFOsBatch(svgs);
    const GAP = 4;
    const writePlans = [];
    // 读阶段：集中读取所有 SVG 与文字节点的包围盒并计算避让位移
    for (const svg of svgs) {
      if (!svg || !svg.isConnected) continue;
      const vb = parseViewBox(svg);
      if (!vb) continue;
      const sr = svg.getBoundingClientRect();
      const toSvg = makeSvgMapperFromRect(sr, vb);
      if (!toSvg) continue;
      const items = [];
      svg.querySelectorAll('text, foreignObject.vlm-fo').forEach((el, idx) => {
        if (svgElHidden(el)) return;
        if (el.tagName.toLowerCase() === 'text' && !(el.textContent || '').trim()) return;
        const er = shapeRect(el);
        if (er.width < 1 || er.height < 1) return;
        const b = toSvg(er);
        items.push({ el, idx, left: b.left, top: b.top, right: b.right, bottom: b.bottom, dy: 0 });
      });
      if (items.length < 2) continue;
      items.sort((a, b) => (Math.abs(a.top - b.top) > 1 ? a.top - b.top : a.left - b.left) || a.idx - b.idx);
      let moved = false;
      for (let i = 1; i < items.length; i++) {
        const cur = items[i];
        for (let pass = 0; pass < 10; pass++) {
          let shift = 0;
          for (let j = 0; j < i; j++) {
            const prev = items[j];
            const ox = Math.min(prev.right, cur.right) - Math.max(prev.left, cur.left);
            const oy = Math.min(prev.bottom, cur.bottom) - Math.max(prev.top, cur.top);
            if (ox > 2 && oy > 2) shift = Math.max(shift, prev.bottom - cur.top + GAP);
          }
          if (!(shift > 0)) break;
          cur.top += shift;
          cur.bottom += shift;
          cur.dy += shift;
          moved = true;
        }
      }
      if (moved) {
        let svgCTM = null;
        try {
          svgCTM = typeof svg.getScreenCTM === 'function' ? svg.getScreenCTM() : null;
        } catch {
          svgCTM = null;
        }
        const moves = [];
        for (const it of items) {
          if (!(it.dy > 0)) continue;
          let localDx = 0;
          let localDy = it.dy;
          if (svgCTM) {
            let parentEl = it.el.parentElement;
            while (parentEl && parentEl !== svg && typeof parentEl.getScreenCTM !== 'function') {
              parentEl = parentEl.parentElement;
            }
            if (parentEl && parentEl !== svg && typeof parentEl.getScreenCTM === 'function') {
              let parentCTM = null;
              try {
                parentCTM = parentEl.getScreenCTM();
              } catch {
                parentCTM = null;
              }
              if (parentCTM) {
                let invRel = null;
                try {
                  invRel = parentCTM.inverse().multiply(svgCTM);
                } catch {
                  invRel = null;
                }
                if (!invRel) continue;
                const dx = invRel.c * it.dy;
                const dy = invRel.d * it.dy;
                if (!Number.isFinite(dx) || !Number.isFinite(dy)) continue;
                localDx = dx;
                localDy = dy;
              }
            }
          }
          moves.push({ el: it.el, tx: +localDx.toFixed(2) || 0, ty: +localDy.toFixed(2) || 0 });
        }
        if (moves.length) writePlans.push({ svg, moves });
      }
    }
    // 写阶段：集中写回所有需要避让的 transform
    for (const { svg, moves } of writePlans) {
      for (const { el, tx, ty } of moves) {
        if (el.dataset.origTransform === undefined) el.dataset.origTransform = el.getAttribute('transform') || '';
        const orig = el.dataset.origTransform;
        el.setAttribute('transform', ('translate(' + tx + ',' + ty + ') ' + orig).trim());
      }
      movedSvgs.add(svg);
    }
    return movedSvgs;
  }

  function resolveTextCollisions(svg) {
    if (!svg) return false;
    return resolveTextCollisionsBatch([svg], { skipTighten: false }).has(svg);
  }

  // 图形或公式超出声明的 viewBox 时，跨 SVG 分阶段自动加一点留白扩开 viewBox，不让边界把图切掉
  function fitSvgViewBoxBatch(svgs, options) {
    if (!svgs || !svgs.length) return;
    const opts = options || {};
    if (!opts.skipTighten) tightenMathFOsBatch(svgs);
    const PAD = 8;
    const writePlans = [];
    // 读阶段：集中读取所有 SVG 及其图形元素的包围盒
    for (const svg of svgs) {
      if (!svg || !svg.isConnected) continue;
      const vb = parseViewBox(svg);
      if (!vb) continue;
      const sr = svg.getBoundingClientRect();
      const toSvg = makeSvgMapperFromRect(sr, vb);
      if (!toSvg) continue;
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      svg.querySelectorAll(SVG_SHAPE_SEL).forEach((el) => {
        if (svgElHidden(el)) return;
        if (el.tagName.toLowerCase() === 'text' && !(el.textContent || '').trim()) return;
        const er = shapeRect(el);
        if (er.width === 0 && er.height === 0) return;
        const b = toSvg(er);
        if (!Number.isFinite(b.left) || !Number.isFinite(b.top)) return;
        if (b.left < minX) minX = b.left;
        if (b.top < minY) minY = b.top;
        if (b.right > maxX) maxX = b.right;
        if (b.bottom > maxY) maxY = b.bottom;
      });
      if (!Number.isFinite(minX)) continue;
      const vx = vb[0], vy = vb[1], vx2 = vb[0] + vb[2], vy2 = vb[1] + vb[3];
      if (minX >= vx - 0.5 && minY >= vy - 0.5 && maxX <= vx2 + 0.5 && maxY <= vy2 + 0.5) continue;
      const nx1 = minX < vx - 0.5 ? Math.floor(minX - PAD) : vx;
      const ny1 = minY < vy - 0.5 ? Math.floor(minY - PAD) : vy;
      const nx2 = maxX > vx2 + 0.5 ? Math.ceil(maxX + PAD) : vx2;
      const ny2 = maxY > vy2 + 0.5 ? Math.ceil(maxY + PAD) : vy2;
      const nw = nx2 - nx1;
      const nh = ny2 - ny1;
      if (nw > 0 && nh > 0) {
        writePlans.push({ svg, viewBox: nx1 + ' ' + ny1 + ' ' + nw + ' ' + nh, maxWidth: nw + 'px' });
      }
    }
    // 写阶段：集中写回 viewBox 与 maxWidth
    for (const { svg, viewBox, maxWidth } of writePlans) {
      svg.setAttribute('viewBox', viewBox);
      svg.style.maxWidth = maxWidth;
    }
  }

  function fitSvgViewBox(svg) {
    if (!svg) return;
    fitSvgViewBoxBatch([svg], { skipTighten: false });
  }

  // 按图里最小的字跨 SVG 分阶段算一个最小显示宽度，窄屏上至少保持 11px 可读，超宽时在 .dw 里横向滚动
  function enforceSvgMinWidthBatch(svgs) {
    if (!svgs || !svgs.length) return;
    const writePlans = [];
    // 读阶段：集中读取 getScreenCTM 与 getComputedStyle(el).fontSize
    for (const svg of svgs) {
      if (!svg) continue;
      const vb = parseViewBox(svg);
      if (!vb) continue;
      let invSvgCTM = null;
      try {
        const svgCTM = svg.getScreenCTM && svg.getScreenCTM();
        if (svgCTM) invSvgCTM = svgCTM.inverse();
      } catch {
        invSvgCTM = null;
      }
      let minFs = Infinity;
      svg.querySelectorAll('text, tspan, .vlm-box').forEach((el) => {
        if (el.closest(SVG_DEFS_SEL)) return;
        if (el.querySelector('tspan')) {
          const hasDirectText = [...el.childNodes].some((n) => n.nodeType === 3 && /\S/.test(n.data));
          if (!hasDirectText) return;
        } else if (!(el.textContent || '').trim()) {
          return;
        }
        const computedFs = parseFloat(getComputedStyle(el).fontSize);
        if (!(computedFs > 0)) return;
        let localScale = 1;
        if (invSvgCTM) {
          const ctmEl = typeof el.getScreenCTM === 'function' ? el : el.closest('foreignObject');
          const elCTM = ctmEl && typeof ctmEl.getScreenCTM === 'function' ? ctmEl.getScreenCTM() : null;
          if (elCTM) {
            const rel = invSvgCTM.multiply(elCTM);
            const s = Math.min(Math.hypot(rel.a, rel.b), Math.hypot(rel.c, rel.d));
            if (s > 0 && Number.isFinite(s)) localScale = s;
          }
        }
        const effectiveFs = computedFs * localScale;
        if (effectiveFs > 0 && effectiveFs < minFs) minFs = effectiveFs;
      });
      if (!Number.isFinite(minFs)) {
        writePlans.push({ svg, minWidth: null, maxWidth: vb[2] + 'px' });
        continue;
      }
      const safeFs = Math.max(minFs, 6);
      const minW = Math.ceil(vb[2] * (SVG_MIN_FONT_PX / safeFs));
      writePlans.push({ svg, minWidth: minW + 'px', maxWidth: Math.max(vb[2], minW) + 'px' });
    }
    // 写阶段：集中写回 --vl-svg-min-w 与 maxWidth
    for (const { svg, minWidth, maxWidth } of writePlans) {
      if (minWidth !== null) {
        svg.style.setProperty('--vl-svg-min-w', minWidth);
      } else {
        svg.style.removeProperty('--vl-svg-min-w');
      }
      svg.style.removeProperty('min-width');
      svg.style.maxWidth = maxWidth;
    }
  }

  function enforceSvgMinWidth(svg) {
    if (!svg) return;
    enforceSvgMinWidthBatch([svg]);
  }

  function fitSvgLayoutBatch(entries, options) {
    if (!entries || !entries.length) return;
    const opts = options || {};
    const allSvgs = [];
    const enforceMinSvgs = [];
    for (const entry of entries) {
      if (!entry) continue;
      const svg = entry.nodeType === 1 ? entry : entry.svg;
      if (!svg) continue;
      const enforceMin = entry.nodeType === 1
        ? svg.dataset.vlNoMinWidth !== '1'
        : (entry.enforceMinWidth !== undefined ? !!entry.enforceMinWidth : svg.dataset.vlNoMinWidth !== '1');
      allSvgs.push(svg);
      if (enforceMin) enforceMinSvgs.push(svg);
    }
    if (!allSvgs.length) return;
    if (!opts.alreadyTightened) tightenMathFOsBatch(allSvgs);
    if (!window.__VL_SKIP_SVG_AUTOFIT) {
      resetTextNudgesBatch(allSvgs);
      resolveTextCollisionsBatch(allSvgs, { skipTighten: true });
      fitSvgViewBoxBatch(allSvgs, { skipTighten: true });
    }
    if (enforceMinSvgs.length) enforceSvgMinWidthBatch(enforceMinSvgs);
  }

  function fitSvgLayout(svg, options) {
    if (!svg) return;
    const opts = options || {};
    const enforceMin = opts.enforceMinWidth !== undefined ? !!opts.enforceMinWidth : svg.dataset.vlNoMinWidth !== '1';
    fitSvgLayoutBatch([{ svg, enforceMinWidth: enforceMin }], { alreadyTightened: !!opts.alreadyTightened });
  }

  function rewriteSvgIds(svg, prefix) {
    if (!svg || !prefix) return;
    const map = {};
    svg.querySelectorAll('[id]').forEach((el) => {
      map[el.id] = prefix + el.id;
      el.id = prefix + el.id;
    });
    if (!Object.keys(map).length) return;
    const fix = (v) => v
      .replace(/url\(\s*['"]?#([^'")\s]+)['"]?\s*\)/g, (m, id) => (map[id] ? 'url(#' + map[id] + ')' : m))
      .replace(/^#(.+)$/, (m, id) => (map[id] ? '#' + map[id] : m));
    svg.querySelectorAll('*').forEach((el) => {
      for (const a of [...el.attributes]) {
        const v = fix(a.value);
        if (v !== a.value) el.setAttribute(a.name, v);
      }
    });
  }

  function labelDrawing(svg, label, titleIdPrefix) {
    const text = label || '示意图';
    if (window.VLA11y && typeof window.VLA11y.labelSvg === 'function') {
      window.VLA11y.labelSvg(svg, text, titleIdPrefix || 'vl-svg-title-');
      return;
    }
    svg.setAttribute('role', 'img');
    const t = document.createElementNS(SVG_NS, 'title');
    t.id = (titleIdPrefix || 'vl-svg-title-').replace(/-$/, '');
    t.textContent = text;
    svg.insertBefore(t, svg.firstChild);
    svg.setAttribute('aria-labelledby', t.id);
  }

  function enhanceDrawingsBatch(items) {
    if (!items || !items.length) return 0;
    const entries = [];
    // 1. 准备阶段（纯 DOM 写）：标记 fixed、设置初始 maxWidth、移除 width/height、无障碍标签与 ID 前缀重写
    for (const item of items) {
      if (!item) continue;
      const svg = item.nodeType === 1 ? item : item.svg;
      if (!svg || svg.dataset.fixed) continue;
      const opts = item.nodeType === 1 ? {} : (item.options || item);
      const streamingPreview = !!opts.streamingPreview;
      const enforceMin = opts.enforceMinWidth !== false;
      svg.dataset.fixed = '1';
      if (streamingPreview) svg.dataset.vlPreview = '1';
      if (!enforceMin) svg.dataset.vlNoMinWidth = '1';
      const vb = parseViewBox(svg);
      if (vb) svg.style.maxWidth = vb[2] + 'px';
      svg.removeAttribute('width');
      svg.removeAttribute('height');
      labelDrawing(svg, opts.label, opts.titleIdPrefix);
      if (opts.idPrefix) rewriteSvgIds(svg, opts.idPrefix);
      const isStepLayer = opts.isStepLayer !== undefined ? !!opts.isStepLayer : !!svg.closest('.st');
      entries.push({ svg, enforceMin, isStepLayer, streamingPreview });
    }
    if (!entries.length) return 0;

    // 轻量流式预览模式仅保留准备阶段，跳过公式排版、文字避让、边界扩框与最小可读宽计算
    const fullEntries = entries.filter((e) => !e.streamingPreview);
    if (fullEntries.length < entries.length && isDarkColorScheme()) adaptTones(entries.filter((e) => e.streamingPreview).map((e) => e.svg));
    if (!fullEntries.length) return entries.length;

    const allSvgs = fullEntries.map((e) => e.svg);
    const autofitSvgs = [];
    const enforceMinSvgs = [];
    for (const e of fullEntries) {
      if (!e.isStepLayer) {
        autofitSvgs.push(e.svg);
        if (e.enforceMin) enforceMinSvgs.push(e.svg);
      }
    }

    // 2. 公式替换阶段（跨图读后写，批次内一次性预索引样式表 fill 规则）
    svgMathBatch(allSvgs, { tighten: false });
    // 3. 公式紧缩阶段（跨图读后写，每张图仅执行一次有效紧缩）
    tightenMathFOsBatch(allSvgs);
    // 4 & 5. 文字避让与边界扩框阶段（仅非多步图层且未跳过 autofit）
    if (autofitSvgs.length && !window.__VL_SKIP_SVG_AUTOFIT) {
      resetTextNudgesBatch(autofitSvgs);
      resolveTextCollisionsBatch(autofitSvgs, { skipTighten: true });
      fitSvgViewBoxBatch(autofitSvgs, { skipTighten: true });
    }
    // 6. 最小可读宽阶段（跨图读后写）
    if (enforceMinSvgs.length) enforceSvgMinWidthBatch(enforceMinSvgs);
    // 7. 暗色模式轻量级对比度兜底（幂等、跨图先读后写，避免强制同步回流）
    guardDarkContrastBatch(allSvgs);
    return entries.length;
  }

  // ---------- 暗色模式轻量级对比度兜底（幂等、跨图先读后写） ----------
  function parseCssRgba(raw) {
    const s = String(raw || '').trim();
    if (!s || s === 'none' || s === 'transparent') return { r: 0, g: 0, b: 0, a: 0 };
    const hex = /^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(s);
    if (hex) {
      const h = hex[1];
      if (h.length <= 4) {
        return {
          r: parseInt(h[0] + h[0], 16),
          g: parseInt(h[1] + h[1], 16),
          b: parseInt(h[2] + h[2], 16),
          a: h.length === 4 ? parseInt(h[3] + h[3], 16) / 255 : 1,
        };
      }
      return {
        r: parseInt(h.slice(0, 2), 16),
        g: parseInt(h.slice(2, 4), 16),
        b: parseInt(h.slice(4, 6), 16),
        a: h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1,
      };
    }
    const rgb = /^rgba?\(\s*([0-9.]+)\s*[,\s]\s*([0-9.]+)\s*[,\s]\s*([0-9.]+)(?:\s*[,/]\s*([0-9.]+%?))?\s*\)$/i.exec(s);
    if (rgb) {
      let a = 1;
      if (rgb[4] != null) a = rgb[4].endsWith('%') ? parseFloat(rgb[4]) / 100 : parseFloat(rgb[4]);
      return { r: parseFloat(rgb[1]), g: parseFloat(rgb[2]), b: parseFloat(rgb[3]), a: Math.min(1, Math.max(0, Number.isFinite(a) ? a : 1)) };
    }
    const srgb = /^color\(\s*srgb\s+([0-9.]+)\s+([0-9.]+)\s+([0-9.]+)(?:\s*\/\s*([0-9.]+%?))?\s*\)$/i.exec(s);
    if (srgb) {
      let a = 1;
      if (srgb[4] != null) a = srgb[4].endsWith('%') ? parseFloat(srgb[4]) / 100 : parseFloat(srgb[4]);
      return {
        r: parseFloat(srgb[1]) * 255,
        g: parseFloat(srgb[2]) * 255,
        b: parseFloat(srgb[3]) * 255,
        a: Math.min(1, Math.max(0, Number.isFinite(a) ? a : 1)),
      };
    }
    return null;
  }

  function compositeRgbaOver(fg, alpha, bg) {
    const a = Math.min(1, Math.max(0, alpha));
    const inv = 1 - a;
    return { r: fg.r * a + bg.r * inv, g: fg.g * a + bg.g * inv, b: fg.b * a + bg.b * inv, a: 1 };
  }

  function relLum(c) {
    const lin = (v) => {
      const s = Math.min(255, Math.max(0, v)) / 255;
      return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
  }

  function wcagContrast(c1, c2) {
    const l1 = relLum(c1);
    const l2 = relLum(c2);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  }

  function isDarkColorScheme() {
    const picked = document.documentElement.getAttribute('data-theme');
    if (picked === 'dark' || picked === 'light') return picked === 'dark';
    return !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
  }

  function restoreContrastGuards(svgs) {
    let restored = 0;
    for (const svg of svgs) {
      if (!svg || !svg.querySelectorAll) continue;
      svg.querySelectorAll('[data-vl-contrast-guard]').forEach((el) => {
        if (el.hasAttribute('data-vl-orig-color')) {
          const origColor = el.getAttribute('data-vl-orig-color');
          const colorPrio = el.getAttribute('data-vl-orig-color-prio') || '';
          if (origColor) el.style.setProperty('color', origColor, colorPrio);
          else el.style.removeProperty('color');
          el.removeAttribute('data-vl-orig-color');
          el.removeAttribute('data-vl-orig-color-prio');
        }
        if (el.hasAttribute('data-vl-orig-fill')) {
          const origFill = el.getAttribute('data-vl-orig-fill');
          const fillPrio = el.getAttribute('data-vl-orig-fill-prio') || '';
          if (origFill) el.style.setProperty('fill', origFill, fillPrio);
          else el.style.removeProperty('fill');
          el.removeAttribute('data-vl-orig-fill');
          el.removeAttribute('data-vl-orig-fill-prio');
        }
        el.removeAttribute('data-vl-contrast-guard');
        restored++;
      });
    }
    return restored;
  }

  function resolveBrowserGradientStops(svg, fillStr, visited) {
    const m = /url\(\s*['"]?#([^'")\s]+)['"]?\s*\)/i.exec(String(fillStr || ''));
    if (!m) return null;
    const id = m[1];
    const seen = visited || new Set();
    if (seen.has(id)) return null;
    seen.add(id);
    const grad = (svg && svg.querySelector && (typeof CSS !== 'undefined' && CSS.escape ? svg.querySelector('#' + CSS.escape(id)) : null)) || document.getElementById(id);
    if (!grad) return null;
    const stops = grad.querySelectorAll('stop');
    if (stops.length) {
      const out = [];
      stops.forEach((st) => {
        const cs = getComputedStyle(st);
        const c = parseCssRgba(cs.stopColor || st.getAttribute('stop-color') || '#000000');
        const op = parseFloat(cs.stopOpacity);
        if (c) out.push({ r: c.r, g: c.g, b: c.b, a: c.a * (Number.isFinite(op) ? op : 1) });
      });
      return out.length ? out : null;
    }
    const href = grad.getAttribute('href') || grad.getAttribute('xlink:href');
    if (href && href.startsWith('#')) {
      return resolveBrowserGradientStops(svg, 'url(' + href + ')', seen);
    }
    return null;
  }

  function effectiveElementOpacity(el, svg) {
    let op = 1;
    for (let cur = el; cur && cur !== svg; cur = cur.parentElement) {
      const v = parseFloat(getComputedStyle(cur).opacity);
      if (Number.isFinite(v)) op *= Math.min(1, Math.max(0, v));
      if (op <= 0) return 0;
    }
    return op;
  }

  // ---------- 暗色下改写写死的颜色 ----------
  const TONE_CURVE = [[0, 0.95], [0.24, 0.93], [0.44, 0.76], [0.57, 0.75], [0.62, 0.66], [0.75, 0.5], [0.85, 0.36], [0.905, 0.305], [0.942, 0.292], [0.966, 0.24], [1, 0.224]];
  const DEEP_TOKEN_RE = /var\(\s*--(?:accent|ink|ink-2|ink-3|marker-ink|ok|err|rule-ui|border-interactive-\w+|r-[a-z]+)\s*[,)]/i;
  const TONE_SHAPES = 'rect, circle, ellipse, polygon, polyline, path, line';
  const clamp01 = (v) => Math.min(1, Math.max(0, v));

  function rgbToLch(c) {
    const lin = (v) => { const s = clamp01(v / 255); return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); };
    const r = lin(c.r); const g = lin(c.g); const b = lin(c.b);
    const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
    const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
    const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
    const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
    const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
    return { L: 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, C: Math.hypot(A, B), h: Math.atan2(B, A) };
  }

  function lchToRgb(L, C, h, a) {
    const toLinear = (chroma) => {
      const A = chroma * Math.cos(h); const B = chroma * Math.sin(h);
      const l = Math.pow(L + 0.3963377774 * A + 0.2158037573 * B, 3);
      const m = Math.pow(L - 0.1055613458 * A - 0.0638541728 * B, 3);
      const s = Math.pow(L - 0.0894841775 * A - 1.291485548 * B, 3);
      return [
        4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
        -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
        -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
      ];
    };
    let rgb = toLinear(C);
    for (let i = 0; i < 24 && rgb.some((v) => v < -0.0005 || v > 1.0005); i++) { C *= 0.88; rgb = toLinear(C); }
    const enc = (v) => { const x = clamp01(v); return Math.round(255 * (x <= 0.0031308 ? 12.92 * x : 1.055 * Math.pow(x, 1 / 2.4) - 0.055)); };
    return { r: enc(rgb[0]), g: enc(rgb[1]), b: enc(rgb[2]), a };
  }

  const rgbCss = (c) => (c.a >= 1 ? 'rgb(' + c.r + ', ' + c.g + ', ' + c.b + ')' : 'rgba(' + c.r + ', ' + c.g + ', ' + c.b + ', ' + +c.a.toFixed(3) + ')');

  function flipTone(c) {
    const o = rgbToLch(c);
    let L = 0.95;
    for (let i = 1; i < TONE_CURVE.length; i++) {
      const [x0, y0] = TONE_CURVE[i - 1]; const [x1, y1] = TONE_CURVE[i];
      if (o.L <= x1 || i === TONE_CURVE.length - 1) { L = y0 + (y1 - y0) * clamp01((o.L - x0) / (x1 - x0)); break; }
    }
    if (o.C < 0.01) return lchToRgb(L, 0.017, 4.5, c.a);
    const C = o.L > 0.85 && o.C < 0.07 ? Math.min(0.07, o.C * 2.2) : o.C;
    return lchToRgb(L, C, o.h, c.a);
  }

  function withLightness(c, L) {
    const o = rgbToLch(c);
    return lchToRgb(L, o.C, o.h, c.a);
  }

  function isHardColor(value, rootStyle) {
    let s = String(value || '').toLowerCase().replace(/url\([^)]*\)/g, ' ');
    for (let i = 0; i < 6 && s.includes('var('); i++) {
      s = s.replace(/var\(\s*(--[\w-]+)\s*(?:,((?:[^()]|\([^()]*\))*))?\)/g, (m, name, fallback) => (rootStyle.getPropertyValue(name).trim() ? ' ' : ' ' + (fallback || '') + ' '));
    }
    s = s.replace(/color-mix\(\s*in\s+[\w-]+|[\d.]+%|\b(?:transparent|none|currentcolor|inherit|initial|unset|context-fill|context-stroke)\b/g, ' ');
    return /[a-z#]/.test(s);
  }

  function declaredColor(el, svg, prop) {
    for (let cur = el; cur; cur = cur.parentElement) {
      const inline = cur.style && cur.style.getPropertyValue(prop).trim();
      const attr = cur === svg && prop !== 'stroke' ? '' : (cur.getAttribute(prop) || '').trim();
      const v = inline || attr;
      if (v && v.toLowerCase() !== 'inherit') return v.toLowerCase() === 'currentcolor' && prop !== 'color' ? declaredColor(cur, svg, 'color') : v;
      if (cur === svg) break;
    }
    return '';
  }

  function declaredOpacity(el, svg) {
    let op = 1;
    for (let cur = el; cur && cur !== svg; cur = cur.parentElement) {
      const v = parseFloat((cur.style && cur.style.getPropertyValue('opacity')) || cur.getAttribute('opacity'));
      if (Number.isFinite(v)) op *= clamp01(v);
    }
    return op;
  }

  function setToned(el, name, value, isAttr) {
    const store = el.dataset.vlTone ? JSON.parse(el.dataset.vlTone) : [];
    if (!store.some((s) => s[0] === name)) {
      store.push(isAttr ? [name, el.getAttribute(name)] : [name, el.style.getPropertyValue(name), el.style.getPropertyPriority(name) || 'style']);
      el.dataset.vlTone = JSON.stringify(store);
    }
    if (isAttr) el.setAttribute(name, value);
    else el.style.setProperty(name, value, el.style.getPropertyPriority(name));
  }

  function restoreTones(svgs) {
    for (const svg of svgs) {
      if (!svg.dataset.vlToned) continue;
      delete svg.dataset.vlToned;
      for (const el of [svg, ...svg.querySelectorAll('[data-vl-tone]')]) {
        if (!el.dataset.vlTone) continue;
        for (const [name, value, prio] of JSON.parse(el.dataset.vlTone)) {
          if (prio === undefined) el.setAttribute(name, value);
          else if (value) el.style.setProperty(name, value, prio === 'style' ? '' : prio);
          else el.style.removeProperty(name);
        }
        delete el.dataset.vlTone;
      }
    }
  }

  function usesHardColors(svg, isHard) {
    for (const el of [svg, ...svg.querySelectorAll('[style], [fill], [stroke], [stop-color], [color], animate')]) {
      if (el.tagName.toLowerCase() === 'animate') {
        if (/^(?:fill|stroke)$/i.test(el.getAttribute('attributeName') || '')) return true;
        continue;
      }
      if (el.closest('.vlm')) continue;
      for (const p of ['fill', 'stroke', 'stop-color', 'color']) {
        if (isHard(el.style.getPropertyValue(p)) || isHard(el.getAttribute(p))) return true;
      }
      if (el === svg && isHard(el.style.getPropertyValue('background-color') || el.style.getPropertyValue('background'))) return true;
    }
    return false;
  }

  function planTones(svg, isHard, sheet) {
    const hard = (el, prop) => isHard(declaredColor(el, svg, prop));
    const writes = [];
    const box = svg.getBoundingClientRect();
    const area = box.width * box.height;
    const stops = new Map();
    svg.querySelectorAll('stop').forEach((st) => {
      if (!hard(st, 'stop-color')) return;
      const c = parseCssRgba(getComputedStyle(st).stopColor);
      if (!c) return;
      const next = rgbToLch(c).L > 0.72 ? flipTone(c) : c;
      stops.set(st, { from: c, to: next });
      if (next !== c) writes.push([st, 'stop-color', rgbCss(next)]);
    });

    const items = [];
    svg.querySelectorAll(TONE_SHAPES + ', text, tspan, .vlm-box').forEach((el) => {
      if (el.closest('clipPath, mask') || (el.closest('foreignObject') && !el.classList.contains('vlm-box'))) return;
      const r = el.getBoundingClientRect();
      const tag = el.tagName.toLowerCase();
      items.push({
        el, tag, r, x: r.left + r.width / 2, y: r.top + r.height / 2,
        text: tag === 'text' || tag === 'tspan' || tag === 'div',
        placed: !el.closest('defs, marker, pattern, symbol') && (r.width > 0 || r.height > 0),
      });
    });

    const inside = (it, sh) => {
      const { r } = sh;
      if (it.x < r.left || it.x > r.right || it.y < r.top || it.y > r.bottom) return false;
      if (sh.tag !== 'circle' && sh.tag !== 'ellipse') return true;
      const nx = (it.x - sh.x) / (r.width / 2); const ny = (it.y - sh.y) / (r.height / 2);
      return nx * nx + ny * ny <= 1.05;
    };

    let canvas = { flipped: true, rgb: sheet };
    const bgCss = getComputedStyle(svg).backgroundColor;
    const bg = parseCssRgba(bgCss);
    if (bg && bg.a > 0) {
      const bgDeclared = svg.style.getPropertyValue('background-color') || svg.style.getPropertyValue('background');
      const lit = rgbToLch(bg).L > 0.72;
      if (isHard(bgDeclared)) {
        const next = lit ? flipTone(bg) : bg;
        if (lit) writes.push([svg, 'background-color', rgbCss(next)]);
        if (bg.a >= 0.5) canvas = { flipped: lit, rgb: compositeRgbaOver(next, next.a, sheet) };
      } else canvas = { flipped: !DEEP_TOKEN_RE.test(bgDeclared), rgb: compositeRgbaOver(bg, bg.a, sheet) };
    }

    const painted = [];
    const surfaceUnder = (it) => {
      let s = canvas;
      if (it.placed) for (const p of painted) if (inside(it, p.it)) s = { flipped: p.alpha >= 0.5 ? p.flipped : s.flipped, rgb: compositeRgbaOver(p.rgb, p.alpha, s.rgb) };
      return s;
    };

    items.forEach((it, i) => {
      const cs = getComputedStyle(it.el);
      const under = surfaceUnder(it);
      if (it.text) {
        const prop = it.tag === 'div' ? 'color' : 'fill';
        if (it.tag === 'tspan' && !it.el.style.getPropertyValue('fill') && !it.el.getAttribute('fill')) return;
        if (it.tag === 'div' ? !isHard(it.el.style.getPropertyValue('color')) : !hard(it.el, prop)) return;
        const c = parseCssRgba(cs[prop]);
        if (!c || c.a <= 0) return;
        const ratio = (x) => wcagContrast(compositeRgbaOver(x, x.a, under.rgb), under.rgb);
        let flipped = flipTone(c);
        if (relLum(under.rgb) < 0.18) {
          for (let L = rgbToLch(flipped).L; ratio(flipped) < 4.6 && L < 0.95; L += 0.03) flipped = withLightness(flipped, L);
        }
        const [first, second] = under.flipped ? [flipped, c] : [c, flipped];
        const pick = ratio(first) >= 4.5 || ratio(first) >= ratio(second) ? first : second;
        if (pick !== c) writes.push([it.el, prop, rgbCss(pick)]);
        return;
      }

      const fillOpacity = parseFloat(cs.fillOpacity);
      const fillAlpha = declaredOpacity(it.el, svg) * (Number.isFinite(fillOpacity) ? clamp01(fillOpacity) : 1);
      const share = area > 0 ? (it.r.width * it.r.height) / area : 0;
      let fill = it.tag === 'line' ? null : parseCssRgba(cs.fill);
      const grad = /url\(\s*['"]?#([^'")\s]+)/i.exec(cs.fill || '');
      if (it.tag !== 'line' && grad) {
        const g = svg.querySelector('#' + CSS.escape(grad[1]));
        const list = g ? [...g.querySelectorAll('stop')].map((st) => stops.get(st)).filter(Boolean) : [];
        if (list.length) {
          const avg = (key) => ['r', 'g', 'b', 'a'].reduce((o, k) => { o[k] = list.reduce((n, s) => n + s[key][k], 0) / list.length; return o; }, {});
          const to = avg('to');
          painted.push({ it, rgb: to, alpha: fillAlpha * to.a, flipped: rgbToLch(avg('from')).L > 0.72 });
        }
        fill = null;
      }
      if (fill && fill.a > 0) {
        const alpha = fillAlpha * fill.a;
        let flipped = !DEEP_TOKEN_RE.test(declaredColor(it.el, svg, 'fill') || 'var(--ink)');
        let next = fill;
        if (hard(it.el, 'fill')) {
          const { L, C } = rgbToLch(fill);
          const surface = it.placed && (share >= 0.08 || items.some((o, k) => k > i && o.placed && inside(o, it)));
          flipped = false;
          if (alpha < 0.5 && L < 0.45 && C < 0.05) next = fill;
          else if (!surface) next = under.flipped ? flipTone(fill) : fill;
          else if (L > 0.72 && C < 0.1) {
            flipped = true;
            next = flipTone(fill);
            if (!under.flipped && rgbToLch(next).L < 0.34) next = withLightness(next, 0.34);
          } else if (L > 0.78) next = withLightness(fill, 0.78);
          else if (L < 0.32 && under.flipped && share < 0.7) next = withLightness(fill, 0.32);
          if (next !== fill) writes.push([it.el, 'fill', rgbCss(next)]);
        }
        if (it.placed) painted.push({ it, rgb: next, alpha: fillAlpha * next.a, flipped });
      }
      if (cs.stroke && cs.stroke !== 'none' && under.flipped && hard(it.el, 'stroke')) {
        const c = parseCssRgba(cs.stroke);
        if (c && c.a > 0) writes.push([it.el, 'stroke', rgbCss(flipTone(c))]);
      }
    });

    svg.querySelectorAll('animate').forEach((el) => {
      if (!/^(?:fill|stroke)$/i.test(el.getAttribute('attributeName') || '')) return;
      for (const name of ['from', 'to', 'values']) {
        const raw = el.getAttribute(name);
        if (!isHard(raw)) continue;
        const next = raw.split(';').map((v) => {
          const named = { white: '#ffffff', black: '#000000' }[v.trim().toLowerCase()];
          const c = parseCssRgba(named || v);
          return c && c.a > 0 ? rgbCss(flipTone(c)) : v;
        }).join(';');
        if (next !== raw) writes.push([el, name, next, true]);
      }
    });
    return writes;
  }

  function adaptTones(svgs) {
    const rootStyle = getComputedStyle(document.documentElement);
    const sheet = parseCssRgba(rootStyle.getPropertyValue('--sheet')) || { r: 22, g: 28, b: 36, a: 1 };
    const cache = new Map();
    const isHard = (v) => {
      if (!v) return false;
      if (!cache.has(v)) cache.set(v, isHardColor(v, rootStyle));
      return cache.get(v);
    };
    const visible = (svg) => { const r = svg.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    const rough = svgs.filter((svg) => svg.dataset.vlToned === 'rough' && visible(svg));
    if (rough.length) restoreTones(rough);
    const plans = [];
    for (const svg of svgs) {
      if (!svg.isConnected || svg.dataset.vlToned || !usesHardColors(svg, isHard)) continue;
      plans.push([svg, visible(svg) ? 'full' : 'rough', planTones(svg, isHard, sheet)]);
    }
    for (const [svg, state, writes] of plans) {
      svg.dataset.vlToned = state;
      for (const [el, name, value, isAttr] of writes) setToned(el, name, value, isAttr);
    }
  }

  function guardDarkContrastBatch(items, opts) {
    if (!items || !items.length) return 0;
    const svgs = [];
    for (const it of items) {
      const svg = it && it.nodeType === 1 ? it : it && it.svg;
      if (svg && svg.nodeType === 1) svgs.push(svg);
    }
    if (!svgs.length) return 0;

    if (!isDarkColorScheme()) {
      restoreContrastGuards(svgs);
      restoreTones(svgs);
      return 0;
    }

    if (opts && opts.recheck) {
      restoreContrastGuards(svgs);
    }
    adaptTones(svgs);

    // 1. 纯读阶段：跨所有 SVG 读取主题令牌、可见图形与文本边界框和计算样式
    const rootStyle = getComputedStyle(document.documentElement);
    const sheetRgb = parseCssRgba(rootStyle.getPropertyValue('--sheet')) || { r: 22, g: 28, b: 36, a: 1 };
    const inkRgb = parseCssRgba(rootStyle.getPropertyValue('--ink')) || { r: 227, g: 232, b: 238, a: 1 };
    const markerInkRgb = parseCssRgba(rootStyle.getPropertyValue('--marker-ink')) || { r: 23, g: 18, b: 0, a: 1 };

    const writes = [];
    for (const svg of svgs) {
      if (!svg.isConnected) continue;
      const svgRect = svg.getBoundingClientRect();
      if (svgRect.width <= 0 || svgRect.height <= 0) continue;

      const shapes = [];
      svg.querySelectorAll('rect, circle, ellipse, polygon, path').forEach((sh) => {
        if (sh.closest('defs, marker, clipPath, mask, foreignObject, .st-off')) return;
        const cs = getComputedStyle(sh);
        if (cs.display === 'none' || cs.visibility === 'hidden') return;
        const rawFill = cs.fill;
        if (!rawFill || rawFill === 'none') return;
        const effOp = effectiveElementOpacity(sh, svg);
        const fillOp = parseFloat(cs.fillOpacity);
        const effAlpha = effOp * (Number.isFinite(fillOp) ? Math.min(1, Math.max(0, fillOp)) : 1);
        if (effAlpha <= 0) return;

        let colors = null;
        if (/^url\(/i.test(rawFill)) {
          colors = resolveBrowserGradientStops(svg, rawFill);
        } else {
          const parsed = parseCssRgba(rawFill);
          if (parsed && parsed.a > 0) colors = [parsed];
        }
        if (!colors || !colors.length) return;
        const rect = sh.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return;
        shapes.push({ el: sh, tag: sh.tagName.toLowerCase(), rect, colors, effAlpha });
      });

      const textTargets = [];
      svg.querySelectorAll('text, tspan').forEach((el) => {
        if (el.closest('defs, marker, clipPath, mask, title, desc, foreignObject, .st-off')) return;
        if (!el.textContent || !el.textContent.trim()) return;
        const tag = el.tagName.toLowerCase();
        if (tag === 'text' && el.querySelector('tspan')) {
          let hasDirectText = false;
          for (let n = el.firstChild; n; n = n.nextSibling) {
            if (n.nodeType === 3 && n.data && n.data.trim()) { hasDirectText = true; break; }
          }
          if (!hasDirectText) return;
        }
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden' || cs.fill === 'none') return;
        const effOp = effectiveElementOpacity(el, svg);
        const fillOp = parseFloat(cs.fillOpacity);
        const effAlpha = effOp * (Number.isFinite(fillOp) ? Math.min(1, Math.max(0, fillOp)) : 1);
        if (effAlpha <= 0) return;
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return;
        const fg = parseCssRgba(cs.fill);
        if (!fg || fg.a <= 0) return;
        textTargets.push({ el, rect, fg, effAlpha, prop: 'fill' });
      });

      svg.querySelectorAll('foreignObject.vlm-fo .vlm-box').forEach((el) => {
        if (el.closest('defs, marker, clipPath, mask, title, desc, .st-off')) return;
        if (!el.textContent || !el.textContent.trim()) return;
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden') return;
        const effOp = effectiveElementOpacity(el, svg);
        if (effOp <= 0) return;
        const vlm = el.querySelector('.vlm');
        let rect = vlm ? vlm.getBoundingClientRect() : el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return;
        const fg = parseCssRgba(cs.color);
        if (!fg || fg.a <= 0) return;
        textTargets.push({ el, rect, fg, effAlpha: effOp, prop: 'color' });
      });

      for (const t of textTargets) {
        const cx = t.rect.left + t.rect.width / 2;
        const cy = t.rect.top + t.rect.height / 2;
        let bgCandidates = [sheetRgb];

        for (let i = 0; i < shapes.length; i++) {
          const sh = shapes[i];
          if ((sh.el.compareDocumentPosition(t.el) & Node.DOCUMENT_POSITION_FOLLOWING) === 0) continue;
          const r = sh.rect;
          if (cx < r.left || cx > r.right || cy < r.top || cy > r.bottom) continue;
          if (sh.tag === 'circle' || sh.tag === 'ellipse') {
            const rx = r.width / 2;
            const ry = r.height / 2;
            const nx = (cx - (r.left + rx)) / rx;
            const ny = (cy - (r.top + ry)) / ry;
            if (nx * nx + ny * ny > 1.05) continue;
          }
          const next = [];
          for (const bg of bgCandidates) {
            for (const c of sh.colors) {
              const a = Math.min(1, Math.max(0, c.a * sh.effAlpha));
              next.push(a <= 0 ? bg : compositeRgbaOver(c, a, bg));
            }
          }
          bgCandidates = next.length > 8 ? [next[0], next[next.length - 1]] : next;
        }

        const worstCr = (fgColor, alphaMult) => {
          let m = Infinity;
          for (const bg of bgCandidates) {
            const a = Math.min(1, Math.max(0, fgColor.a * alphaMult));
            const effFg = a < 1 ? compositeRgbaOver(fgColor, a, bg) : fgColor;
            const cr = wcagContrast(effFg, bg);
            if (cr < m) m = cr;
          }
          return m;
        };

        const curCr = worstCr(t.fg, t.effAlpha);
        if (curCr >= 4.5) continue;

        const markerCr = worstCr(markerInkRgb, t.effAlpha);
        const inkCr = worstCr(inkRgb, t.effAlpha);
        const chosenToken = markerCr >= inkCr ? 'var(--marker-ink)' : 'var(--ink)';
        const bestCr = Math.max(markerCr, inkCr);
        if (bestCr > curCr + 0.1) {
          writes.push({ el: t.el, prop: t.prop, token: chosenToken });
        }
      }
    }

    // 2. 纯写阶段：记录原始 inline fill / color 并应用高对比度令牌
    for (let i = 0; i < writes.length; i++) {
      const { el, prop, token } = writes[i];
      if (prop === 'color') {
        if (!el.hasAttribute('data-vl-contrast-guard')) {
          el.setAttribute('data-vl-orig-color', el.style.getPropertyValue('color') || '');
          el.setAttribute('data-vl-orig-color-prio', el.style.getPropertyPriority('color') || '');
        }
        el.setAttribute('data-vl-contrast-guard', token);
        el.style.setProperty('color', token);
      } else {
        if (!el.hasAttribute('data-vl-contrast-guard')) {
          el.setAttribute('data-vl-orig-fill', el.style.getPropertyValue('fill') || '');
          el.setAttribute('data-vl-orig-fill-prio', el.style.getPropertyPriority('fill') || '');
        }
        el.setAttribute('data-vl-contrast-guard', token);
        el.style.setProperty('fill', token);
      }
    }
    return writes.length;
  }

  function guardDarkContrast(svg, opts) {
    if (!svg) return 0;
    return guardDarkContrastBatch([svg], opts);
  }

  function enhanceDrawing(svg, options) {
    if (!svg || svg.dataset.fixed) return false;
    return enhanceDrawingsBatch([{ svg, options }]) > 0;
  }

  function retightenAllMathFOs() {
    document.querySelectorAll('.dw > svg foreignObject.vlm-fo').forEach((fo) => {
      delete fo.dataset.vlmTight;
    });
    const svgs = [...document.querySelectorAll('.dw > svg')].filter((svg) => svg.querySelector('foreignObject.vlm-fo'));
    if (!svgs.length) return;
    const changedSvgs = tightenMathFOsBatch(svgs, true);
    if (!changedSvgs.size) return;
    const changedEntries = [];
    for (const svg of svgs) {
      if (!changedSvgs.has(svg)) continue;
      changedEntries.push({ svg, enforceMinWidth: svg.dataset.vlNoMinWidth !== '1' });
    }
    fitSvgLayoutBatch(changedEntries, { alreadyTightened: true });
  }

  // ---------- 共享声明式 SVG 动效引擎（data-anim / data-motion / data-from / data-delay / data-dur） ----------
  const stDrawCleanup = new WeakMap();

  function parseTimeMs(raw, minMs, maxMs) {
    const s = String(raw || '').trim().toLowerCase();
    if (!s) return null;
    const m = /^(\d+(?:\.\d+)?)\s*(ms|s)?$/.exec(s);
    if (!m) return null;
    const n = parseFloat(m[1]);
    const ms = m[2] === 'ms' ? n : m[2] === 's' ? n * 1000 : (n > 10 ? n : n * 1000);
    return Math.max(minMs, Math.min(maxMs, Math.round(ms)));
  }

  function isReducedMotion(reduced) {
    if (typeof reduced === 'boolean') return reduced;
    if (document.documentElement && document.documentElement.classList.contains('vl-motion-paused')) return true;
    return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  }

  function drawGeomsIn(root) {
    if (!root) return [];
    const out = [];
    if (root.matches && root.matches('[data-st-len]')) out.push(root);
    if (root.querySelectorAll) out.push(...root.querySelectorAll('[data-st-len]'));
    return out;
  }

  function cancelDrawCleanup(g) {
    const rec = stDrawCleanup.get(g);
    if (!rec) return;
    if (rec.timer != null) clearTimeout(rec.timer);
    if (rec.onEnd) g.removeEventListener('transitionend', rec.onEnd);
    stDrawCleanup.delete(g);
  }

  function isDrawHidden(g) {
    return !!(g && g.closest && g.closest('.st-off, .st-replay-reset, .st-frame:not(.on)'));
  }

  function drawTimingMs(g) {
    const delayEl = g.closest('[data-delay]');
    const durEl = g.closest('[data-dur]');
    const delayMs = (delayEl && parseTimeMs(delayEl.getAttribute('data-delay'), 0, 5000)) || 0;
    const durMs = (durEl && parseTimeMs(durEl.getAttribute('data-dur'), 50, 5000)) || 550;
    return delayMs + durMs;
  }

  // 按绘制生命周期管理 .st-draw：隐藏或重播复位时挂上 .st-draw，绘制完成后移除以恢复原始虚线 stroke-dasharray
  function syncDrawGeom(g, immediate, opts) {
    if (!g || !g.dataset || !g.dataset.stLen) return;
    if (isDrawHidden(g)) {
      cancelDrawCleanup(g);
      g.classList.add('st-draw');
      return;
    }
    const reduced = opts && typeof opts.reduced === 'boolean' ? opts.reduced : isReducedMotion();
    if (immediate || reduced) {
      cancelDrawCleanup(g);
      g.classList.remove('st-draw');
      return;
    }
    if (!g.classList.contains('st-draw')) {
      cancelDrawCleanup(g);
      return;
    }
    if (stDrawCleanup.has(g)) return;
    const finish = () => {
      cancelDrawCleanup(g);
      if (g.isConnected && !isDrawHidden(g)) g.classList.remove('st-draw');
    };
    const onEnd = (e) => {
      if (e.target !== g || e.propertyName !== 'stroke-dashoffset') return;
      finish();
    };
    const timer = setTimeout(finish, drawTimingMs(g) + 80);
    g.addEventListener('transitionend', onEnd);
    stDrawCleanup.set(g, { timer, onEnd });
  }

  function syncDrawIn(root, immediate, opts) {
    for (const g of drawGeomsIn(root)) syncDrawGeom(g, immediate, opts);
  }

  function onNextFrame(fn) {
    let done = false;
    let tid = null;
    const run = () => {
      if (done) return;
      done = true;
      if (tid != null) { clearTimeout(tid); tid = null; }
      fn();
    };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
    tid = setTimeout(run, 60);
  }

  function prepMotionInBatch(containers) {
    if (!containers || !containers.length) return;
    const stylePlans = [];
    const drawPlans = [];
    const seenDraw = new Set();
    // 阶段一（集中读）：跨容器收集待写参数并统一读取所有未测量几何路径的 getTotalLength()
    for (const container of containers) {
      if (!container || !container.querySelectorAll) continue;
      container.querySelectorAll('[data-anim], [data-motion], [data-delay], [data-dur]').forEach((el) => {
        const kind = (el.getAttribute('data-anim') || el.getAttribute('data-motion') || '').trim().toLowerCase();
        if (!el.dataset.stPrep) {
          const delayMs = parseTimeMs(el.getAttribute('data-delay'), 0, 5000);
          const durMs = parseTimeMs(el.getAttribute('data-dur'), 50, 5000);
          const from = (el.getAttribute('data-from') || '').trim().toLowerCase();
          stylePlans.push({ el, kind, delayMs, durMs, from });
        }
        if (kind === 'draw') {
          const geoms = typeof el.getTotalLength === 'function' ? [el] : [...el.querySelectorAll('path, line, polyline, polygon, circle, ellipse, rect')];
          for (const g of geoms) {
            if (g.dataset.stLen || seenDraw.has(g)) continue;
            seenDraw.add(g);
            try {
              const len = Math.ceil(g.getTotalLength());
              if (len > 0 && Number.isFinite(len)) drawPlans.push({ g, len });
            } catch { /* 非几何元素或尚未布局 */ }
          }
        }
      });
    }
    // 阶段二（集中写）：统一写入 CSS 自定义属性、data-st-prep 与 .st-draw
    for (const { el, kind, delayMs, durMs, from } of stylePlans) {
      if (delayMs != null) el.style.setProperty('--st-delay', delayMs + 'ms');
      if (durMs != null) el.style.setProperty('--st-dur', durMs + 'ms');
      if (kind === 'slide') {
        let dx = 0, dy = 18;
        if (from === 'left') { dx = -24; dy = 0; }
        else if (from === 'right') { dx = 24; dy = 0; }
        else if (from === 'up' || from === 'top') { dx = 0; dy = -20; }
        else if (from === 'down' || from === 'bottom') { dx = 0; dy = 20; }
        else if (/^-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?$/.test(from)) {
          const p = from.split(',').map((v) => Math.max(-160, Math.min(160, parseFloat(v))));
          dx = p[0]; dy = p[1];
        }
        el.style.setProperty('--st-dx', dx + 'px');
        el.style.setProperty('--st-dy', dy + 'px');
      } else if (kind === 'scale' && from) {
        const sc = parseFloat(from);
        if (Number.isFinite(sc)) el.style.setProperty('--st-scale', String(Math.max(0.1, Math.min(2, sc))));
      } else if (kind === 'rotate' && from) {
        const deg = parseFloat(from);
        if (Number.isFinite(deg)) el.style.setProperty('--st-rot', Math.max(-360, Math.min(360, deg)) + 'deg');
      }
      el.dataset.stPrep = '1';
    }
    for (const { g, len } of drawPlans) {
      g.dataset.stLen = String(len);
      g.style.setProperty('--st-len', String(len));
      g.classList.add('st-draw');
    }
  }

  function prepMotionIn(container) {
    if (!container || !container.querySelectorAll) return;
    prepMotionInBatch([container]);
  }

  function getMotionTargets(container, opts) {
    if (!container || !container.querySelectorAll) return [];
    const includePulse = !!(opts && opts.includePulse);
    return [...container.querySelectorAll('[data-anim], [data-motion]')].filter((el) => {
      const k = (el.getAttribute('data-anim') || el.getAttribute('data-motion') || '').trim().toLowerCase();
      return k && (includePulse || k !== 'pulse');
    });
  }

  function replayMotion(targets, opts) {
    const list = Array.isArray(targets) ? targets.filter(Boolean) : (targets ? [targets] : []);
    if (!list.length) return false;
    const o = opts || {};
    const reduced = isReducedMotion(o.reduced);
    if (reduced) {
      list.forEach((el) => {
        el.classList.remove('st-replay-reset');
        syncDrawIn(el, true, { reduced: true });
      });
      return false;
    }
    list.forEach((el) => el.classList.add('st-replay-reset'));
    list.forEach((el) => syncDrawIn(el, false, { reduced: false }));
    const host = o.reflowHost || list[0];
    if (host) void host.offsetWidth;
    onNextFrame(() => {
      const nowReduced = isReducedMotion();
      list.forEach((el) => el.classList.remove('st-replay-reset'));
      list.forEach((el) => syncDrawIn(el, nowReduced, { reduced: nowReduced }));
    });
    return true;
  }

  function clearMotionReset(root) {
    if (!root) return;
    if (root.classList && root.classList.contains('st-replay-reset')) root.classList.remove('st-replay-reset');
    if (root.querySelectorAll) {
      root.querySelectorAll('.st-replay-reset').forEach((el) => el.classList.remove('st-replay-reset'));
    }
  }

  function applyDrawMotion(root, opts) {
    if (!root || !root.querySelectorAll) return;
    const o = opts || {};
    const skipSelector = o.skipSelector === undefined ? '.st' : o.skipSelector;
    const reduced = isReducedMotion(o.reduced);
    const syncSmil = typeof o.syncSmil === 'function' ? o.syncSmil : null;
    const eligibleDws = [];
    // 阶段一：同步 SMIL 并筛选未跳过的独立 .dw，跨图批量准备动效参数并汇总目标节点
    root.querySelectorAll('.dw').forEach((dw) => {
      const svg = dw.querySelector(':scope > svg');
      if (svg && syncSmil) syncSmil(svg);
      if (skipSelector && dw.closest(skipSelector)) return;
      eligibleDws.push(dw);
    });
    if (!eligibleDws.length) return;
    prepMotionInBatch(eligibleDws);
    const reducedDws = [];
    const allTargets = [];
    for (const dw of eligibleDws) {
      dw.querySelectorAll('[data-anim="pulse"], [data-motion="pulse"]').forEach((el) => {
        el.classList.toggle('st-pulse-on', !reduced);
      });
      if (dw.dataset.dwMotionInit) continue;
      dw.dataset.dwMotionInit = '1';
      if (reduced) {
        reducedDws.push(dw);
        continue;
      }
      const targets = getMotionTargets(dw, { includePulse: false });
      if (targets.length) allTargets.push(...targets);
    }
    // 阶段二：对 reduced 场景统一落定静态终态；对非 reduced 场景合并为单次回流与单次下一帧重播
    if (reduced) {
      for (const dw of reducedDws) syncDrawIn(dw, true, { reduced: true });
      return;
    }
    if (allTargets.length) {
      replayMotion(allTargets, { reflowHost: root, reduced: false });
    }
  }

  function maxMotionEndMs(container, opts) {
    if (!container || !container.querySelectorAll) return 0;
    const o = opts || {};
    const selector = o.selector || '[data-anim], [data-motion], [data-delay], [data-dur]';
    const filter = typeof o.filter === 'function' ? o.filter : null;
    let maxEnd = 0;
    container.querySelectorAll(selector).forEach((el) => {
      if (filter && !filter(el)) return;
      const d = parseTimeMs(el.getAttribute('data-delay'), 0, 5000) || 0;
      const kind = (el.getAttribute('data-anim') || el.getAttribute('data-motion') || '').trim().toLowerCase();
      const dur = parseTimeMs(el.getAttribute('data-dur'), 50, 5000) || (kind === 'draw' ? 550 : 380);
      if (d + dur > maxEnd) maxEnd = d + dur;
    });
    return maxEnd;
  }

  // 默认按内建策略初始化并注册 DOMPurify 钩子；页面加载后可用 VLSvg.init({ policy }) 注入服务端策略
  applyPolicy(DEFAULT_SVG_POLICY);
  registerPurifyHooks();

  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(retightenAllMathFOs).catch(() => {});
    if (typeof document.fonts.addEventListener === 'function') {
      document.fonts.addEventListener('loadingdone', retightenAllMathFOs);
    }
  }

  // 监听系统浅/暗色主题切换，自动重新评估暗色对比度保护并在切回浅色时无损还原
  if (window.matchMedia) {
    try {
      const darkMql = window.matchMedia('(prefers-color-scheme: dark)');
      const onSchemeChange = () => {
        const svgs = [...document.querySelectorAll('.dw > svg')];
        if (svgs.length) guardDarkContrastBatch(svgs, { recheck: true });
      };
      if (typeof darkMql.addEventListener === 'function') darkMql.addEventListener('change', onSchemeChange);
      else if (typeof darkMql.addListener === 'function') darkMql.addListener(onSchemeChange);
      window.addEventListener('vl-theme-change', onSchemeChange);
    } catch { /* 忽略不支持的环境 */ }
  }

  window.VLSvg = {
    SVG_NS,
    DEFAULT_SVG_POLICY,
    SVG_MATH,
    MATH_RULES,
    init,
    getPolicy: () => SVG_POLICY,
    stripSvgProlog,
    parseSmilDurMs,
    sanitizeSvg,
    texFix,
    stripMathDelims,
    isMixedOrMultiMath,
    hasUnclosedMathDelim,
    protectSvgMathLt,
    scanMath,
    renderKatex,
    hasMath,
    mathOut,
    mathIn,
    inlineMathHTML,
    makeMathFO,
    tightenMathFOs,
    tightenMathFOsBatch,
    svgMath,
    svgMathBatch,
    shapeRect,
    parseViewBox,
    svgVisible,
    resetTextNudges,
    resetTextNudgesBatch,
    resolveTextCollisions,
    resolveTextCollisionsBatch,
    fitSvgViewBox,
    fitSvgViewBoxBatch,
    enforceSvgMinWidth,
    enforceSvgMinWidthBatch,
    fitSvgLayout,
    fitSvgLayoutBatch,
    rewriteSvgIds,
    enhanceDrawing,
    enhanceDrawingsBatch,
    guardDarkContrast,
    guardDarkContrastBatch,
    retightenAllMathFOs,
    parseTimeMs,
    isReducedMotion,
    prepMotionIn,
    prepMotionInBatch,
    syncDrawIn,
    onNextFrame,
    getMotionTargets,
    replayMotion,
    clearMotionReset,
    applyDrawMotion,
    maxMotionEndMs,
  };
})();
