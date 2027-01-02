#!/usr/bin/env node
// 真模型出图评测：固定几道题，真的让模型答一遍，用无头 Chrome 打开学习页渲染出来，截图并打几项客观分。
// 走的是和线上一样的路：起一个临时数据目录的 serve.mjs（agent=openai），在学习页的输入框里问，页面自己拼提示词、调 api/ask、渲染。
//
// 用法：
//   node eval/visual-eval.mjs --dry-run [--fixture F]   不用 key：起一个本机假模型，回 eval/fixtures/answer-sample.txt（或 F），走完整条路
//   node eval/visual-eval.mjs [--mode deep|balanced|fast] [--limit N] [--concurrency N] [--timeout-sec S] [--out DIR]
//
// 环境变量（只在 CI 的 live-eval environment 里给，绝不写进仓库）：
//   VL_EVAL_OPENAI_BASE   OpenAI 兼容接口地址，到 /v1 为止（深度模式 deep）
//   VL_EVAL_OPENAI_KEY    这个接口的 key（可以为空，自建反代不要 key 时）
//   VL_EVAL_OPENAI_MODEL  模型名
//   VL_EVAL_WAJO_KEY      均衡模式（balanced，Wajo Fo）的 key，wak_ 开头
//   VL_EVAL_FAST_BASE     快速模式（fast，free-pool）的 OpenAI 兼容接口地址，到 /v1 为止
//   VL_EVAL_FAST_KEY      快速模式（fast，free-pool）的 key
//   VL_EVAL_MODE          不传 --mode 时用；都没有时：有 Wajo key 用 balanced，否则有接口地址用 deep，否则有快速 key 用 fast
//   CHROME                Chrome 路径；不写就找常见位置
// 输出（--out，默认 eval-out/）：results.json、summary.md、screens/*.png、answers/*.txt、serve.log
// 退出码：0 跑完（分数高低都算跑完）；1 dry-run 门禁未通过；2 配置不对；3 服务或浏览器起不来。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { spawn, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const { checkTopic } = await import(path.join(REPO, 'render.mjs'));
const { validateBlocks, GEOMETRIC_PRIMITIVE_TAGS, SVG_POLICY, ALLOWED_DATA_ANIM_SET } = await import(path.join(REPO, 'visual-validator.mjs'));
const { SVG_VIEW_KINDS } = await import(path.join(REPO, 'view-schema.mjs'));

export const EXPECTED_CHECK_VIEWPORTS = Object.freeze(['宽屏', '中等窗口', '窄桌面 1020', '窄桌面 960', '大屏', '手机']);
const PRIMITIVE_SELECTOR = [...GEOMETRIC_PRIMITIVE_TAGS].join(', ');
const SVG_VIEW_KIND_SET = new Set(SVG_VIEW_KINDS);
const ALLOWED_SMIL_TAG_RE = new RegExp(`<(${SVG_POLICY.smilTags.join('|')})\\b`, 'g');
const SVG_OPEN_TAG_RE = /<[a-zA-Z][^>]*>/g;
const DATA_ANIM_ATTR_RE = /\sdata-(?:anim|motion)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;

export function findChrome(envObj = process.env) {
  return envObj.CHROME || [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].find((p) => fs.existsSync(p));
}

// ---------- 打分要用的：页面里量 ----------
export const MEASURE = `(() => {
  const main = document.getElementById('main') || document.body;
  const mw = main ? main.getBoundingClientRect().width : innerWidth;
  const HIDDEN_SEL = 'defs, clipPath, mask, pattern, marker, symbol, .st-off, .st-frame:not(.on)';
  const vis = (el, stop) => {
    if (!el || el.closest(HIDDEN_SEL)) return false;
    for (let e = el; e && e !== stop; e = e.parentElement) {
      const cs = getComputedStyle(e);
      if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) return false;
    }
    return true;
  };
  const countLeakedTokens = (root) => {
    if (!root) return 0;
    let total = 0;
    const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = w.nextNode(); n; n = w.nextNode()) {
      const data = n.data || '';
      if (!data.includes('VLMATHx')) continue;
      const p = n.parentElement;
      if (!p || p.closest('script, style, title, desc, ' + HIDDEN_SEL)) continue;
      if (!vis(p, root.parentElement)) continue;
      const matches = data.match(/VLMATHx\\d+x/g);
      if (matches) total += matches.length;
    }
    return total;
  };
  const nonFallbackTextOf = (root) => {
    let s = '';
    const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = w.nextNode(); n; n = w.nextNode()) {
      const p = n.parentElement;
      if (!p || p.closest('.view-fallback, .math-fallback, .katex-error, script, style, ' + HIDDEN_SEL)) continue;
      if (!vis(p, root)) continue;
      s += n.data || '';
    }
    return s.trim();
  };
  const PRIMS = ${JSON.stringify(PRIMITIVE_SELECTOR)};
  const figs = [...document.querySelectorAll('#main .view-fig')].map((f, i) => {
    const r = f.getBoundingClientRect();
    const kind = ([...f.classList].find((c) => c.startsWith('v-')) || '').slice(2);
    const fallbackHints = [...f.querySelectorAll('.view-fallback')].filter((h) => vis(h, f)).length;
    const mathFallbacks = [...f.querySelectorAll('.math-fallback')].filter((h) => vis(h, f)).length;
    const katexErrors = [...f.querySelectorAll('.katex-error')].filter((h) => vis(h, f)).length;
    const leakedMathTokens = countLeakedTokens(f);
    const figVisible = vis(f, main) && r.width > 0 && r.height > 0;
    let hasDomContent = false;
    if (figVisible) {
      for (const c of f.children) {
        if (c.matches('figcaption, .view-fallback, .math-fallback, .katex-error') || !vis(c, f)) continue;
        const cr = c.getBoundingClientRect();
        if (cr.width <= 0 || cr.height <= 0) continue;
        const nonFallbackText = nonFallbackTextOf(c);
        const hasStructChild = [...c.querySelectorAll('li, td, th, dt, dd, pre, code:not(.math-fallback), span:not(.katex-error), b, div, svg, .katex')]
          .some((el) => !el.closest('.view-fallback, .math-fallback, .katex-error') && vis(el, c));
        if (nonFallbackText.length > 0 || hasStructChild) {
          hasDomContent = true;
          break;
        }
      }
    }
    let dwOverflowPx = 0;
    for (const dw of f.querySelectorAll('.dw')) {
      if (!vis(dw, f) || dw.clientWidth <= 0) continue;
      dwOverflowPx = Math.max(dwOverflowPx, Math.max(0, Math.round(dw.scrollWidth - dw.clientWidth)));
    }
    let svgs = 0, primitives = 0, texts = 0, overlaps = 0, outside = 0, containerOverflow = 0;
    for (const s of f.querySelectorAll('svg')) {
      if (!vis(s, f)) continue;
      const sr = s.getBoundingClientRect();
      if (sr.width < 40 || sr.height < 20) continue; // 图标之类的小 svg 不算
      svgs++;
      for (const p of s.querySelectorAll(PRIMS)) {
        if (p.closest('defs, clipPath, mask, symbol, pattern, marker')) continue;
        if (getComputedStyle(p).display === 'none') continue;
        const pr = p.getBoundingClientRect();
        if (pr.width > 0 || pr.height > 0) primitives++;
      }
      const ts = [...s.querySelectorAll('text, foreignObject.vlm-fo')]
        .filter((t) => {
          if (t.closest('defs, clipPath, mask, pattern, marker, symbol, .st-off')) return false;
          if (t.tagName.toLowerCase() === 'text' && !(t.textContent || '').trim()) return false;
          const target = t.tagName.toLowerCase() === 'foreignobject' ? (t.querySelector('.vlm') || t) : t;
          return vis(target, s);
        })
        .map((t) => (t.tagName.toLowerCase() === 'foreignobject' ? (t.querySelector('.vlm') || t) : t).getBoundingClientRect())
        .filter((b) => b.width > 0 && b.height > 0);
      texts += ts.length;
      for (let a = 0; a < ts.length; a++) {
        const A = ts[a];
        if (A.left < sr.left - 2 || A.right > sr.right + 2 || A.top < sr.top - 2 || A.bottom > sr.bottom + 2) outside++;
        for (let b = a + 1; b < ts.length; b++) {
          const B = ts[b];
          const w = Math.min(A.right, B.right) - Math.max(A.left, B.left), h = Math.min(A.bottom, B.bottom) - Math.max(A.top, B.top);
          if (w > 0 && h > 0 && w * h > 0.2 * Math.min(A.width * A.height, B.width * B.height)) overlaps++;
        }
      }
      // 检测容器 <rect> 内的文本水平右溢（使用 getBBox() 映射到 SVG 根坐标系）
      let invSvgCTM = null;
      try { const c = s.getCTM && s.getCTM(); if (c) invSvgCTM = c.inverse(); } catch { invSvgCTM = null; }
      const mapBox = (el, bb) => {
        if (!bb) return null;
        if (!invSvgCTM || typeof el.getCTM !== 'function') {
          return { left: bb.x, top: bb.y, right: bb.x + bb.width, bottom: bb.y + bb.height, width: bb.width, height: bb.height, rel: null };
        }
        try {
          const ec = el.getCTM();
          if (!ec) return { left: bb.x, top: bb.y, right: bb.x + bb.width, bottom: bb.y + bb.height, width: bb.width, height: bb.height, rel: null };
          const rel = invSvgCTM.multiply(ec);
          const pts = [[bb.x, bb.y], [bb.x + bb.width, bb.y], [bb.x, bb.y + bb.height], [bb.x + bb.width, bb.y + bb.height]];
          let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
          for (const [px, py] of pts) {
            const gx = rel.a * px + rel.c * py + rel.e, gy = rel.b * px + rel.d * py + rel.f;
            if (gx < minX) minX = gx; if (gy < minY) minY = gy; if (gx > maxX) maxX = gx; if (gy > maxY) maxY = gy;
          }
          return Number.isFinite(minX) ? { left: minX, top: minY, right: maxX, bottom: maxY, width: maxX - minX, height: maxY - minY, rel } : null;
        } catch {
          return { left: bb.x, top: bb.y, right: bb.x + bb.width, bottom: bb.y + bb.height, width: bb.width, height: bb.height, rel: null };
        }
      };
      const rectBoxes = [];
      for (const rc of s.querySelectorAll('rect')) {
        if (rc.closest('defs, clipPath, mask, pattern, marker, symbol, .st-off')) continue;
        if (!vis(rc, s)) continue;
        let bb = null;
        try { bb = rc.getBBox(); } catch { bb = null; }
        if (!bb || bb.width <= 0 || bb.height <= 0) continue;
        const mb = mapBox(rc, bb);
        if (mb && mb.width >= 30 && mb.height >= 16) rectBoxes.push({ el: rc, box: mb, area: mb.width * mb.height });
      }
      if (rectBoxes.length) {
        for (const t of s.querySelectorAll('text')) {
          if (t.closest('defs, clipPath, mask, pattern, marker, symbol, .st-off')) continue;
          if (!(t.textContent || '').trim() || !vis(t, s)) continue;
          let bb = null;
          try { bb = t.getBBox(); } catch { bb = null; }
          if (!bb || bb.width <= 0 || bb.height <= 0) continue;
          const tb = mapBox(t, bb);
          if (!tb) continue;
          const rawX = parseFloat(t.getAttribute('x'));
          const rawY = parseFloat(t.getAttribute('y'));
          let ax, ay;
          if (Number.isFinite(rawX) && Number.isFinite(rawY)) {
            ax = tb.rel ? (tb.rel.a * rawX + tb.rel.c * rawY + tb.rel.e) : rawX;
            ay = tb.rel ? (tb.rel.b * rawX + tb.rel.d * rawY + tb.rel.f) : rawY;
          } else {
            const anc = (getComputedStyle(t).textAnchor || 'start').toLowerCase();
            ax = anc === 'middle' ? (tb.left + tb.width / 2) : (anc === 'end' ? tb.right : tb.left);
            ay = tb.top + tb.height / 2;
          }
          let best = null, bestArea = Infinity;
          for (const rb of rectBoxes) {
            if ((rb.el.compareDocumentPosition(t) & Node.DOCUMENT_POSITION_FOLLOWING) === 0) continue;
            if (ax < rb.box.left || ax > rb.box.right || ay < rb.box.top - 4 || ay > rb.box.bottom + 4) continue;
            if (rb.area < bestArea) { bestArea = rb.area; best = rb.box; }
          }
          if (best && tb.right > best.right + 4) containerOverflow++;
        }
      }
    }
    const tooWide = r.width > mw + 2 || (innerWidth >= 900 && dwOverflowPx > 2);
    return {
      i, kind, width: Math.round(r.width), height: Math.round(r.height), dwOverflowPx, tooWide,
      svgs, primitives, fallbackHints, mathFallbacks, katexErrors, leakedMathTokens,
      hasDomContent, texts, overlaps, outside, containerOverflow,
    };
  });
  const mathFallbacks = main ? [...main.querySelectorAll('.math-fallback')].filter((h) => vis(h, main.parentElement)).length : 0;
  const katexErrors = main ? [...main.querySelectorAll('.katex-error')].filter((h) => vis(h, main.parentElement)).length : 0;
  const leakedMathTokens = countLeakedTokens(main);
  return JSON.stringify({
    figs,
    mathFallbacks,
    katexErrors,
    leakedMathTokens,
    mainWidth: Math.round(mw),
    title: document.title,
    status: (document.getElementById('ask-status') || {}).textContent || '',
  });
})()`;

export const MEASURE_DARK_CONTRAST = `(() => {
  const HIDDEN_SEL = 'defs, clipPath, mask, pattern, marker, symbol, title, desc, .st-off, .st-frame:not(.on)';
  const parseCssRgba = (raw) => {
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
    const rgb = /^rgba?\\(\\s*([0-9.]+)\\s*[,\\s]\\s*([0-9.]+)\\s*[,\\s]\\s*([0-9.]+)(?:\\s*[,/]\\s*([0-9.]+%?))?\\s*\\)$/i.exec(s);
    if (rgb) {
      let a = 1;
      if (rgb[4] != null) a = rgb[4].endsWith('%') ? parseFloat(rgb[4]) / 100 : parseFloat(rgb[4]);
      return { r: parseFloat(rgb[1]), g: parseFloat(rgb[2]), b: parseFloat(rgb[3]), a: Math.min(1, Math.max(0, Number.isFinite(a) ? a : 1)) };
    }
    const srgb = /^color\\(\\s*srgb\\s+([0-9.]+)\\s+([0-9.]+)\\s+([0-9.]+)(?:\\s*\\/\\s*([0-9.]+%?))?\\s*\\)$/i.exec(s);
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
  };
  const compositeOver = (fg, alpha, bg) => {
    const a = Math.min(1, Math.max(0, alpha));
    const inv = 1 - a;
    return { r: fg.r * a + bg.r * inv, g: fg.g * a + bg.g * inv, b: fg.b * a + bg.b * inv, a: 1 };
  };
  const relLum = (c) => {
    const lin = (v) => {
      const s = Math.min(255, Math.max(0, v)) / 255;
      return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
  };
  const wcagContrast = (c1, c2) => {
    const l1 = relLum(c1), l2 = relLum(c2);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  };
  const fmtRgb = (c) => 'rgb(' + Math.round(c.r) + ',' + Math.round(c.g) + ',' + Math.round(c.b) + ')';
  const isVisible = (el) => {
    if (!el || el.closest(HIDDEN_SEL)) return false;
    for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
      const cs = getComputedStyle(cur);
      if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) return false;
    }
    return true;
  };
  const effectiveOpacity = (el, stop) => {
    let op = 1;
    for (let cur = el; cur && cur !== stop && cur.nodeType === 1; cur = cur.parentElement) {
      const v = parseFloat(getComputedStyle(cur).opacity);
      if (Number.isFinite(v)) op *= Math.min(1, Math.max(0, v));
      if (op <= 0) return 0;
    }
    return op;
  };
  const resolveGradientStops = (svg, fillStr, visited) => {
    const m = /url\\(\\s*['"]?#([^'")\\s]+)['"]?\\s*\\)/i.exec(String(fillStr || ''));
    if (!m) return null;
    const id = m[1];
    const seen = visited || new Set();
    if (seen.has(id)) return null;
    seen.add(id);
    const grad = (svg && svg.querySelector && typeof CSS !== 'undefined' && CSS.escape ? svg.querySelector('#' + CSS.escape(id)) : null) || document.getElementById(id);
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
    if (href && href.startsWith('#')) return resolveGradientStops(svg, 'url(' + href + ')', seen);
    return null;
  };
  const rootStyle = getComputedStyle(document.documentElement);
  const paperRgb = parseCssRgba(rootStyle.getPropertyValue('--paper')) || { r: 15, g: 20, b: 26, a: 1 };
  const sheetRgb = parseCssRgba(rootStyle.getPropertyValue('--sheet')) || paperRgb;
  const resolveContainerBg = (el) => {
    const layers = [];
    for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
      const bg = parseCssRgba(getComputedStyle(cur).backgroundColor);
      if (bg && bg.a > 0) {
        layers.push(bg);
        if (bg.a >= 0.999) break;
      }
    }
    let acc = sheetRgb;
    for (let i = layers.length - 1; i >= 0; i--) {
      acc = compositeOver(layers[i], layers[i].a, acc);
    }
    return acc;
  };
  const ctmScale = (ctm) => (ctm ? Math.min(Math.hypot(ctm.a, ctm.b), Math.hypot(ctm.c, ctm.d)) : 0);
  const isLargeText = (px, weightRaw) => {
    const w = parseInt(String(weightRaw || '400'), 10);
    const bold = String(weightRaw || '').toLowerCase() === 'bold' || (Number.isFinite(w) && w >= 700);
    return px >= 24 || (bold && px >= 18.66);
  };
  const root = document.getElementById('main') || document.body;
  const pickedTheme = document.documentElement.getAttribute('data-theme');
  const isDark = pickedTheme === 'dark' || (pickedTheme !== 'light' && !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches));
  const issues = [];
  let checked = 0;
  const svgs = root ? [...root.querySelectorAll('svg')] : [];
  for (const svg of svgs) {
    if (!isVisible(svg)) continue;
    const svgRect = svg.getBoundingClientRect();
    if (svgRect.width < 40 || svgRect.height < 20) continue;
    const baseBg = resolveContainerBg(svg);
    if (isDark) {
      const svgBg = parseCssRgba(getComputedStyle(svg).backgroundColor);
      if (svgBg && svgBg.a >= 0.5) {
        const effBg = compositeOver(svgBg, svgBg.a, sheetRgb);
        if (relLum(effBg) > 0.6) {
          issues.push({
            kind: 'svg-root-bg',
            text: '<svg> 根节点暗色白底背景',
            fg: fmtRgb(effBg),
            bg: fmtRgb(sheetRgb),
            ratio: Number(wcagContrast(effBg, sheetRgb).toFixed(2)),
            required: 0,
          });
        }
      }
    }
    const vb = (svg.getAttribute('viewBox') || '').trim().split(/[\\s,]+/).map(Number);
    const fallbackScale = (vb.length === 4 && vb[2] > 0 && vb[3] > 0) ? Math.min(svgRect.width / vb[2], svgRect.height / vb[3]) : 1;
    const svgCTM = svg.getScreenCTM && svg.getScreenCTM();
    const baseScale = ctmScale(svgCTM) || fallbackScale || 1;

    const shapes = [];
    for (const sh of svg.querySelectorAll('rect, circle, ellipse, polygon, path')) {
      if (!isVisible(sh)) continue;
      const cs = getComputedStyle(sh);
      const rawFill = cs.fill;
      if (!rawFill || rawFill === 'none') continue;
      const effOp = effectiveOpacity(sh, svg);
      const fillOp = parseFloat(cs.fillOpacity);
      const effAlpha = effOp * (Number.isFinite(fillOp) ? Math.min(1, Math.max(0, fillOp)) : 1);
      if (effAlpha <= 0) continue;
      let colors = null;
      if (/^url\\(/i.test(rawFill)) {
        colors = resolveGradientStops(svg, rawFill);
      } else {
        const parsed = parseCssRgba(rawFill);
        if (parsed && parsed.a > 0) colors = [parsed];
      }
      if (!colors || !colors.length) continue;
      const rect = sh.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      shapes.push({ el: sh, tag: sh.tagName.toLowerCase(), rect, colors, effAlpha });
    }

    if (isDark) {
      const svgArea = svgRect.width * svgRect.height;
      if (svgArea > 0) {
        const shapeLabels = { rect: '矩形', path: '路径', polygon: '多边形' };
        for (const sh of shapes) {
          if (sh.tag !== 'rect' && sh.tag !== 'path' && sh.tag !== 'polygon') continue;
          const bboxArea = sh.rect.width * sh.rect.height;
          if (bboxArea / svgArea < 0.25) continue;
          let effArea = bboxArea;
          if ((sh.tag === 'path' || sh.tag === 'polygon') && typeof sh.el.isPointInFill === 'function' && typeof DOMPoint === 'function') {
            try {
              const ctm = sh.el.getScreenCTM && sh.el.getScreenCTM();
              if (ctm) {
                const inv = ctm.inverse();
                const gridN = 8;
                let hits = 0;
                const total = gridN * gridN;
                for (let gy = 0; gy < gridN; gy++) {
                  const sy = sh.rect.top + ((gy + 0.5) / gridN) * sh.rect.height;
                  for (let gx = 0; gx < gridN; gx++) {
                    const sx = sh.rect.left + ((gx + 0.5) / gridN) * sh.rect.width;
                    const pt = new DOMPoint(sx, sy).matrixTransform(inv);
                    if (sh.el.isPointInFill(pt)) hits++;
                  }
                }
                effArea = bboxArea * (hits / total);
              }
            } catch { /* fallback to bbox */ }
          }
          const areaRatio = effArea / svgArea;
          if (areaRatio < 0.25) continue;
          let maxLum = 0;
          let worstColor = null;
          for (const c of sh.colors) {
            const a = Math.min(1, Math.max(0, c.a * sh.effAlpha));
            if (a < 0.5) continue;
            const eff = compositeOver(c, a, baseBg);
            const l = relLum(eff);
            if (l > maxLum) { maxLum = l; worstColor = eff; }
          }
          if (worstColor && maxLum > 0.6) {
            const label = shapeLabels[sh.tag] || '图形';
            issues.push({
              kind: 'svg-canvas-bg',
              text: '暗色模式大面积白底' + label + '（' + Math.min(100, Math.round(areaRatio * 100)) + '%）',
              fg: fmtRgb(worstColor),
              bg: fmtRgb(sheetRgb),
              ratio: Number(wcagContrast(worstColor, sheetRgb).toFixed(2)),
              required: 0,
            });
          }
        }
      }
    }

    const sampleBackgrounds = (targetEl, rect) => {
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      let bgs = [baseBg];
      for (let i = 0; i < shapes.length; i++) {
        const sh = shapes[i];
        if ((sh.el.compareDocumentPosition(targetEl) & Node.DOCUMENT_POSITION_FOLLOWING) === 0) continue;
        const r = sh.rect;
        if (cx < r.left || cx > r.right || cy < r.top || cy > r.bottom) continue;
        let hit = true;
        if (sh.tag === 'circle' || sh.tag === 'ellipse') {
          const rx = r.width / 2, ry = r.height / 2;
          const nx = (cx - (r.left + rx)) / rx, ny = (cy - (r.top + ry)) / ry;
          if (nx * nx + ny * ny > 1.05) hit = false;
        } else if (sh.tag === 'path' || sh.tag === 'polygon') {
          try {
            if (typeof sh.el.isPointInFill === 'function' && typeof DOMPoint === 'function') {
              const ctm = sh.el.getScreenCTM && sh.el.getScreenCTM();
              if (ctm) {
                const pt = new DOMPoint(cx, cy).matrixTransform(ctm.inverse());
                hit = sh.el.isPointInFill(pt);
              }
            }
          } catch { /* fallback to bbox */ }
        }
        if (!hit) continue;
        const next = [];
        for (const bg of bgs) {
          for (const c of sh.colors) {
            const a = Math.min(1, Math.max(0, c.a * sh.effAlpha));
            next.push(a <= 0 ? bg : compositeOver(c, a, bg));
          }
        }
        bgs = next.length > 8 ? [next[0], next[next.length - 1]] : next;
      }
      return bgs;
    };

    const evalContrast = (kind, label, fgColor, fgAlpha, bgs, fontPx, fontWeight) => {
      const required = isLargeText(fontPx, fontWeight) ? 3.0 : 4.5;
      let worst = Infinity;
      let worstBg = bgs[0];
      let worstFg = fgColor;
      for (const bg of bgs) {
        const effA = Math.min(1, Math.max(0, fgColor.a * fgAlpha));
        const effFg = effA < 1 ? compositeOver(fgColor, effA, bg) : fgColor;
        const cr = wcagContrast(effFg, bg);
        if (cr < worst) { worst = cr; worstBg = bg; worstFg = effFg; }
      }
      checked++;
      if (worst < required) {
        issues.push({
          kind,
          text: String(label || '').replace(/\\s+/g, ' ').trim().slice(0, 40),
          fg: fmtRgb(worstFg),
          bg: fmtRgb(worstBg),
          ratio: Number(worst.toFixed(2)),
          required,
        });
      }
    };

    for (const el of svg.querySelectorAll('text, tspan')) {
      if (!isVisible(el)) continue;
      const txt = (el.textContent || '').trim();
      if (!txt) continue;
      const tag = el.tagName.toLowerCase();
      if (tag === 'text' && el.querySelector('tspan')) {
        let hasDirect = false;
        for (let n = el.firstChild; n; n = n.nextSibling) {
          if (n.nodeType === 3 && n.data && n.data.trim()) { hasDirect = true; break; }
        }
        if (!hasDirect) continue;
      }
      const cs = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      const elScale = ctmScale(el.getScreenCTM && el.getScreenCTM()) || baseScale;
      const fontPx = (parseFloat(cs.fontSize) || 14) * elScale;
      const required = isLargeText(fontPx, cs.fontWeight) ? 3.0 : 4.5;
      const effOp = effectiveOpacity(el, svg);
      const fillOp = parseFloat(cs.fillOpacity);
      const fgAlpha = effOp * (Number.isFinite(fillOp) ? Math.min(1, Math.max(0, fillOp)) : 1);
      const fillNone = !cs.fill || cs.fill === 'none';
      const fg = fillNone ? null : parseCssRgba(cs.fill);
      if (fillNone || (fg && fg.a <= 0) || fgAlpha <= 0) {
        const bgs = sampleBackgrounds(el, rect);
        checked++;
        issues.push({
          kind: 'svg-text',
          text: String(txt || '').replace(/\\s+/g, ' ').trim().slice(0, 40),
          fg: fillNone ? 'none' : (fg ? fmtRgb(fg) : String(cs.fill)),
          bg: fmtRgb(bgs[0] || baseBg),
          ratio: 0,
          required,
        });
        continue;
      }
      if (!fg) continue;
      const bgs = sampleBackgrounds(el, rect);
      evalContrast('svg-text', txt, fg, fgAlpha, bgs, fontPx, cs.fontWeight);
    }

    for (const fo of svg.querySelectorAll('foreignObject.vlm-fo')) {
      if (!isVisible(fo)) continue;
      const box = fo.querySelector('.vlm') || fo.querySelector('.vlm-box') || fo;
      if (!isVisible(box)) continue;
      const txt = (box.textContent || '').trim();
      if (!txt) continue;
      const rect = box.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      const colorEl = fo.querySelector('.katex') || fo.querySelector('.vlm') || fo.querySelector('.vlm-box') || fo;
      const cs = getComputedStyle(colorEl);
      const fg = parseCssRgba(cs.color);
      if (!fg || fg.a <= 0) continue;
      const fgAlpha = effectiveOpacity(colorEl, svg);
      if (fgAlpha <= 0) continue;
      let bgs = sampleBackgrounds(fo, rect);
      for (const layerEl of [fo.querySelector('.vlm-box'), fo.querySelector('.vlm')]) {
        if (!layerEl) continue;
        const lbg = parseCssRgba(getComputedStyle(layerEl).backgroundColor);
        if (lbg && lbg.a > 0) bgs = bgs.map((bg) => compositeOver(lbg, lbg.a, bg));
      }
      const fontPx = parseFloat(cs.fontSize) || 14;
      evalContrast('svg-katex', txt, fg, fgAlpha, bgs, fontPx, cs.fontWeight);
    }
  }
  return JSON.stringify({
    isDark,
    checked,
    violations: issues.length,
    issues: issues.slice(0, 20),
  });
})()`;

const SVG_PARSE = (svgs) => `(() => { const P = new DOMParser(); return JSON.stringify(${JSON.stringify(svgs)}.map((s) => { const d = P.parseFromString(s, 'image/svg+xml'); const e = d.querySelector('parsererror'); return e ? (e.textContent || 'parsererror').slice(0, 200) : ''; })); })()`;

// 从磁盘读这一题存下来的问答：页面存 blocks；只有 raw 时自己按行切
export function readQA(dir) {
  let files = [];
  try { files = fs.readdirSync(path.join(dir, 'data', 'qa')).filter((n) => n.endsWith('.json')); } catch { return null; }
  for (const n of files) {
    let qa; try { qa = JSON.parse(fs.readFileSync(path.join(dir, 'data', 'qa', n), 'utf8')); } catch { continue; }
    let blocks = Array.isArray(qa.blocks) ? qa.blocks : null;
    if (!blocks && typeof qa.raw === 'string') blocks = qa.raw.split('\n').map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    return { qa, blocks: blocks || [], hasBlocks: Array.isArray(qa.blocks) };
  }
  return null;
}

export function svgStrings(blocks) {
  const out = [];
  for (const b of blocks || []) {
    if (b?.t !== 'view') continue;
    if (typeof b.svg === 'string') out.push(b.svg);
    if (Array.isArray(b.steps)) for (const s of b.steps) if (typeof s?.svg === 'string') out.push(s.svg);
  }
  return out;
}

export function animStats(blocks) {
  let steps = 0, dataStep = 0, dataSay = 0, smil = 0, declarative = 0;
  for (const b of blocks || []) {
    if (b?.t !== 'view') continue;
    if (b.kind === 'steps') {
      steps++;
      if (typeof b.svg === 'string') {
        dataStep += (b.svg.match(/data-step=/g) || []).length;
        dataSay += (b.svg.match(/data-say=/g) || []).length;
      }
    }
    for (const s of svgStrings([b])) {
      smil += (s.match(ALLOWED_SMIL_TAG_RE) || []).length;
      for (const tagMatch of s.matchAll(SVG_OPEN_TAG_RE)) {
        for (const m of tagMatch[0].matchAll(DATA_ANIM_ATTR_RE)) {
          const val = (m[1] ?? m[2] ?? '').trim().toLowerCase();
          if (val && ALLOWED_DATA_ANIM_SET.has(val)) declarative++;
        }
      }
    }
  }
  return {
    stepsViews: steps,
    dataStep,
    dataSay,
    smil,
    declarative,
    any: steps + dataStep + dataSay + smil + declarative > 0,
  };
}

export function isAnimRequired(r) {
  return r?.requireAnim !== false;
}

function isStaticAnimExempt(r, healthyFigs) {
  if (isAnimRequired(r)) return false;
  if (!((r?.views || 0) > 0 && healthyFigs > 0)) return false;
  const failedGates = Array.isArray(r?.visual?.failedGates) ? r.visual.failedGates : [];
  if (failedGates.includes('view_required')) return false;
  return r?.visual ? r.visual.ok === true : true;
}

export function analyzeVisual(blocks) {
  const res = validateBlocks(Array.isArray(blocks) ? blocks : [], { requireView: true });
  const failedGates = Object.entries(res.gates || {})
    .filter(([, ok]) => ok === false)
    .map(([gate]) => gate);
  return {
    ok: res.ok,
    failedGates,
    errors: res.errors.slice(0, 20),
    gates: res.gates,
  };
}

export function parseCheckResult({ exit = 0, signal = null, killed = false, stdout = '', stderr = '' } = {}) {
  const issues = [];
  const seenViewports = new Set();
  let size = '';
  for (const line of String(stdout || '').split('\n')) {
    const m = /^(.+?)（\d+×\d+）：/.exec(line);
    if (m && !line.startsWith('-')) {
      size = m[1].trim();
      if (EXPECTED_CHECK_VIEWPORTS.includes(size)) seenViewports.add(size);
    }
    if (line.startsWith('- [')) issues.push(size + ' ' + line.slice(2));
  }
  const viewports = EXPECTED_CHECK_VIEWPORTS.filter((v) => seenViewports.has(v));
  const missingViewports = EXPECTED_CHECK_VIEWPORTS.filter((v) => !seenViewports.has(v));
  const stderrText = String(stderr || '');
  const fatalStderr = stderrText
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !/^提醒：/.test(l) && !/^视觉校验提醒（/.test(l));
  const reasons = [];
  if (killed || signal) reasons.push(`check.mjs 被中断（${signal || 'timeout'}）`);
  if (exit !== 0 && exit !== 1) reasons.push(`check.mjs 异常退出（exit ${exit}）`);
  if (missingViewports.length) reasons.push(`缺少视口结果（${missingViewports.join('、')}）`);
  const failed = reasons.length > 0;
  const error = failed
    ? [...reasons, ...(fatalStderr.length ? [fatalStderr[0]] : [])].join('；').slice(0, 400)
    : '';
  return {
    exit,
    failed,
    error,
    viewports,
    missingViewports,
    issues,
    stderr: stderrText.slice(-2000),
  };
}

// check.mjs：仓库自带的排版检查，6 种窗口；结果和空项目（只有它自带样例）比，多出来的才算这次回答的
export function runCheck(dir, opts = {}) {
  const runEnv = opts.env ? { ...opts.env } : { ...process.env };
  const chrome = opts.chrome ?? findChrome(runEnv);
  if (chrome) runEnv.CHROME = chrome;
  if (opts.skipSvgAutofit === true) runEnv.VL_CHECK_SKIP_SVG_AUTOFIT = '1';
  else if (opts.skipSvgAutofit === false) delete runEnv.VL_CHECK_SKIP_SVG_AUTOFIT;
  const timeout = opts.timeout ?? 240000;
  return new Promise((resolve) => {
    execFile(process.execPath, [path.join(REPO, 'check.mjs'), dir], { env: runEnv, timeout, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      const exit = err ? (typeof err.code === 'number' ? err.code : 2) : 0;
      resolve(parseCheckResult({
        exit,
        signal: err?.signal || null,
        killed: !!err?.killed,
        stdout,
        stderr: stderr || (err && !stderr ? err.message : ''),
      }));
    });
  });
}

export function getRenderedStats(r) {
  const figs = Array.isArray(r?.layout?.figs) ? r.layout.figs : [];
  const renderedSvgs = r?.layout?.renderedSvgs ?? figs.reduce((a, f) => a + (f.svgs || 0), 0);
  const primitives = r?.layout?.primitives ?? figs.reduce((a, f) => a + (f.primitives || 0), 0);
  const fallbackHints = r?.layout?.fallbackHints ?? figs.reduce((a, f) => a + (f.fallbackHints || 0), 0);
  const figMathFallbacks = figs.reduce((a, f) => a + (f.mathFallbacks || 0), 0);
  const figKatexErrors = figs.reduce((a, f) => a + (f.katexErrors || 0), 0);
  const figLeakedMathTokens = figs.reduce((a, f) => a + (f.leakedMathTokens || 0), 0);
  const mathFallbacks = Math.max(r?.layout?.mathFallbacks || 0, figMathFallbacks);
  const katexErrors = Math.max(r?.layout?.katexErrors || 0, figKatexErrors);
  const leakedMathTokens = Math.max(r?.layout?.leakedMathTokens || 0, figLeakedMathTokens);
  const darkContrastViolations = r?.dark?.contrastViolations ?? r?.layout?.darkContrastViolations ?? 0;

  let svgFigs = 0;
  let htmlFigs = 0;
  let healthySvgFigs = 0;
  let blankSvgFigs = 0;
  let healthyHtmlFigs = 0;
  let emptyHtmlFigs = 0;
  let degradedMathFigs = 0;

  for (const f of figs) {
    const kind = String(f?.kind || '');
    const fFallbacks = f?.fallbackHints || 0;
    const fMathIssues = (f?.mathFallbacks || 0) + (f?.katexErrors || 0) + (f?.leakedMathTokens || 0);
    if (SVG_VIEW_KIND_SET.has(kind)) {
      svgFigs++;
      if ((f?.svgs || 0) >= 1 && (f?.primitives || 0) > 0 && fFallbacks === 0) {
        if (fMathIssues === 0) healthySvgFigs++;
        else degradedMathFigs++;
      } else {
        blankSvgFigs++;
      }
    } else {
      htmlFigs++;
      const hasHeight = f?.height == null ? true : f.height > 0;
      const hasDom = f?.hasDomContent == null
        ? ((f?.texts || 0) > 0 || (f?.width || 0) > 0)
        : !!f.hasDomContent;
      if (hasDom && hasHeight && fFallbacks === 0) {
        if (fMathIssues === 0) healthyHtmlFigs++;
        else degradedMathFigs++;
      } else {
        emptyHtmlFigs++;
      }
    }
  }

  const totalFigs = figs.length;
  const declaredViews = Math.max(r?.views || 0, totalFigs);
  const missingFigs = Math.max(0, (r?.views || 0) - totalFigs);
  const healthyFigs = healthySvgFigs + healthyHtmlFigs;
  const unhealthyFigs = blankSvgFigs + emptyHtmlFigs + degradedMathFigs + missingFigs;
  const hasSvgViews = svgFigs > 0 || (r?.kinds || []).some((k) => SVG_VIEW_KIND_SET.has(k)) || (r?.svg?.count || 0) > 0;

  return {
    renderedSvgs,
    primitives,
    fallbackHints,
    mathFallbacks,
    katexErrors,
    leakedMathTokens,
    degradedMathFigs,
    darkContrastViolations,
    totalFigs,
    declaredViews,
    missingFigs,
    svgFigs,
    htmlFigs,
    healthySvgFigs,
    blankSvgFigs,
    healthyHtmlFigs,
    emptyHtmlFigs,
    healthyFigs,
    unhealthyFigs,
    hasSvgViews,
  };
}

export function score(r) {
  // 客观分（满分 100），按视图类型分轨逐图评测（SVG_VIEW_KINDS 校验 SVG/图元，其余 11 类校验可见非空 DOM）：
  // 格式与视觉门禁 30（checkTopic 无错误且 visual-validator 门禁通过；json_format -30、view_required -20、其余每项 -15）；
  // 至少一张图 15；逐图渲染健康分 15（全部声明视图有效渲染、无回退/公式降级且磁盘 SVG 全部能解析得满分，异常按健康率/失败数扣分或清零）；
  // 布局分（字不压字 15 每处扣 3；字不出图/图不超宽/无回退/无空白图 10 每处扣 2）在有图且至少有一张图有效渲染时发放；
  // 用了一步步翻 / data-step / data-say / SMIL / 声明式 data-anim·data-motion 动画（或 requireAnim=false 静态题健康渲染且视觉门禁通过豁免）10；check.mjs 正常跑完 6 视口且没有新问题 5；
  // 页面运行时异常 pageErrors 每条扣 5（最多扣 20）；
  // KaTeX 降级/报错/占位符残留每处扣 8/8/10（最多扣 25）；暗色模式低对比度违例每处扣 5（最多扣 20）。
  if (!r?.answered) return 0;
  let s = 0;
  if (!r.format?.errors?.length) {
    let fmtScore = 30;
    const failedGates = Array.isArray(r.visual?.failedGates)
      ? r.visual.failedGates
      : (r.views > 0 ? [] : ['view_required']);
    for (const gate of failedGates) {
      if (gate === 'json_format') fmtScore -= 30;
      else if (gate === 'view_required') fmtScore -= 20;
      else fmtScore -= 15;
    }
    s += Math.max(0, fmtScore);
  }
  const {
    declaredViews,
    healthyFigs,
    unhealthyFigs,
    fallbackHints,
    mathFallbacks,
    katexErrors,
    leakedMathTokens,
    darkContrastViolations,
  } = getRenderedStats(r);
  const svgInvalid = r.svg?.invalid || 0;
  if (r.views > 0) s += 15;
  if (declaredViews > 0 && healthyFigs > 0) {
    let renderScore = Math.round(15 * (healthyFigs / declaredViews));
    if (svgInvalid > 0) {
      renderScore = svgInvalid >= (r.svg?.count || 0) ? 0 : Math.max(0, renderScore - 5 * svgInvalid);
    }
    if (fallbackHints > 0 && unhealthyFigs === 0) {
      renderScore = Math.max(0, renderScore - 5 * fallbackHints);
    }
    s += renderScore;
  }
  if (r.views > 0 && healthyFigs > 0) {
    s += Math.max(0, 15 - 3 * (r.layout?.overlaps || 0));
    s += Math.max(0, 10 - 2 * ((r.layout?.outside || 0) + (r.layout?.tooWide || 0) + (r.layout?.containerOverflow || 0) + fallbackHints + unhealthyFigs));
  }
  if (r.anim?.any || isStaticAnimExempt(r, healthyFigs)) s += 10;
  if (r.check && !r.check.failed && (r.check.newIssues?.length || 0) === 0) s += 5;
  const pageErrPenalty = Math.min(20, 5 * (r.pageErrors?.length || 0));
  const mathPenalty = Math.min(25, 8 * mathFallbacks + 8 * katexErrors + 10 * leakedMathTokens);
  const darkContrastPenalty = Math.min(20, 5 * darkContrastViolations);
  return Math.max(0, s - pageErrPenalty - mathPenalty - darkContrastPenalty);
}

export function checkDryRunGate(results, baseline) {
  const failures = [];
  if (baseline?.failed) failures.push(`baseline（基线 check.mjs 失败：${baseline.error || 'exit ' + baseline.exit}）`);
  for (const r of results || []) {
    const reasons = [];
    const {
      renderedSvgs,
      primitives,
      fallbackHints,
      mathFallbacks,
      katexErrors,
      leakedMathTokens,
      darkContrastViolations,
      missingFigs,
      blankSvgFigs,
      emptyHtmlFigs,
      healthyFigs,
      hasSvgViews,
    } = getRenderedStats(r);
    if (!r.answered) reasons.push(r.status || '未答出');
    if (r.format?.errors?.length) reasons.push(`格式错误(${r.format.errors.length})`);
    if (r.visual && !r.visual.ok) reasons.push(`视觉门禁失败(${(r.visual.failedGates || []).join(',') || 'unknown'})`);
    if ((r.views || 0) === 0) reasons.push('缺少视图(0)');
    if ((r.svg?.invalid || 0) > 0) reasons.push(`SVG 无效(${r.svg?.count || 0}/坏${r.svg?.invalid || 0})`);
    if (hasSvgViews) {
      if ((r.svg?.count || 0) === 0) reasons.push('SVG 无效(0/坏0)');
      if (renderedSvgs === 0 || primitives === 0) reasons.push(`实际渲染 SVG/图元不足(${renderedSvgs}/${primitives})`);
    }
    if (blankSvgFigs > 0) reasons.push(`存在空白 SVG 图块(${blankSvgFigs})`);
    if (emptyHtmlFigs > 0) reasons.push(`存在空白 HTML 图块(${emptyHtmlFigs})`);
    if (missingFigs > 0) reasons.push(`未渲染出全部图块(缺${missingFigs})`);
    if (fallbackHints > 0) reasons.push(`存在渲染回退提示(${fallbackHints})`);
    if (mathFallbacks > 0) reasons.push(`存在 KaTeX 降级(${mathFallbacks})`);
    if (katexErrors > 0) reasons.push(`存在 KaTeX 错误(${katexErrors})`);
    if (leakedMathTokens > 0) reasons.push(`存在未替换公式占位符(${leakedMathTokens})`);
    if (r.dark?.failed) reasons.push(`暗色模式检查失败(${r.dark.error || 'unknown'})`);
    if (darkContrastViolations > 0) reasons.push(`暗色对比度不足(${darkContrastViolations})`);
    if ((r.views || 0) > 0 && healthyFigs === 0 && blankSvgFigs === 0 && emptyHtmlFigs === 0 && missingFigs === 0 && mathFallbacks === 0 && katexErrors === 0 && leakedMathTokens === 0) {
      reasons.push('有效渲染图块不足(0)');
    }
    if (hasSvgViews && isAnimRequired(r) && !r.anim?.any) reasons.push('缺少一步步/动画');
    if ((r.layout?.overlaps || 0) > 0) reasons.push(`字重叠(${r.layout.overlaps})`);
    if ((r.layout?.outside || 0) > 0) reasons.push(`字出界(${r.layout.outside})`);
    if ((r.layout?.tooWide || 0) > 0) reasons.push(`图超宽(${r.layout.tooWide})`);
    if ((r.layout?.containerOverflow || 0) > 0) reasons.push(`容器右溢(${r.layout.containerOverflow})`);
    if ((r.pageErrors?.length || 0) > 0) reasons.push(`页面报错(${r.pageErrors.length})`);
    if (!r.check || r.check.failed) reasons.push(`check.mjs 失败(${r.check?.error || '未运行'})`);
    else if ((r.check.newIssues?.length || 0) > 0) reasons.push(`check.mjs 新增问题(${r.check.newIssues.length})`);
    if (reasons.length) failures.push(`${r.id}（${reasons.join('；')}）`);
  }
  return failures;
}

export function summaryMd(res) {
  const esc = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
  const avg = res.results.length ? Math.round(res.results.reduce((a, r) => a + r.score, 0) / res.results.length) : 0;
  const baseText = res.baseline?.failed
    ? `❌ 失败（${esc(res.baseline.error || 'exit ' + res.baseline.exit)}）`
    : (res.baseline ? `${res.baseline.issues.length} 处（只算多出来的）` : '没跑');
  const L = [];
  L.push(`### Live visual eval ${res.dryRun ? '（dry-run：假模型 + 样例回答，不代表模型质量）' : ''}`);
  L.push('');
  L.push(`- 模式：\`${res.mode}\`${res.model ? ` · 模型：\`${esc(res.model)}\`` : ''} · 提交：\`${res.commit || '?'}\` · ${res.finishedAt}`);
  L.push(`- 平均分：**${avg} / 100** · 答出来 ${res.results.filter((r) => r.answered).length}/${res.results.length} · check.mjs 空项目基线 ${baseText}`);
  L.push('');
  L.push('| 题 | 答出 | 秒 | 图（种类） | 渲染健康（SVG/图元） | 视觉门禁 | 字重叠 | 出界/超宽 | 一步步/动画 | check 新问题 | 页面报错 | 格式错误 | 分 |');
  L.push('|---|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const r of res.results) {
    const {
      renderedSvgs,
      primitives,
      fallbackHints,
      mathFallbacks,
      katexErrors,
      leakedMathTokens,
      darkContrastViolations,
      healthyFigs,
      declaredViews,
      blankSvgFigs,
      emptyHtmlFigs,
      missingFigs,
    } = getRenderedStats(r);
    const anomalies = [];
    if (r.svg?.invalid) anomalies.push(`坏 ${r.svg.invalid}`);
    if (blankSvgFigs) anomalies.push(`空SVG ${blankSvgFigs}`);
    if (emptyHtmlFigs) anomalies.push(`空HTML ${emptyHtmlFigs}`);
    if (missingFigs) anomalies.push(`缺图 ${missingFigs}`);
    if (fallbackHints) anomalies.push(`回退 ${fallbackHints}`);
    if (mathFallbacks) anomalies.push(`公式降级 ${mathFallbacks}`);
    if (katexErrors) anomalies.push(`KaTeX错 ${katexErrors}`);
    if (leakedMathTokens) anomalies.push(`占位符 ${leakedMathTokens}`);
    if (darkContrastViolations) anomalies.push(`暗色对比度 ${darkContrastViolations}`);
    if (r.layout?.containerOverflow) anomalies.push(`容器右溢 ${r.layout.containerOverflow}`);
    const svgPart = (r.svg?.count || renderedSvgs)
      ? `SVG ${renderedSvgs}/${r.svg?.count ?? 0} · ${primitives} 图元`
      : '纯HTML';
    const renderCell = `${healthyFigs}/${declaredViews}（${svgPart}${anomalies.length ? ' · ' + anomalies.join(' · ') : ''}）`;
    const visualCell = !r.visual
      ? '—'
      : (r.visual.ok ? '✅' : `❌ ${esc((r.visual.failedGates || []).join(', ') || '失败')}`);
    const anim = r.anim?.any
      ? `steps ${r.anim.stepsViews} · data-step ${r.anim.dataStep} · data-say ${r.anim.dataSay}${r.anim.smil ? ' · SMIL ' + r.anim.smil : ''}${r.anim.declarative ? ' · CSS动效 ' + r.anim.declarative : ''}`
      : (isStaticAnimExempt(r, healthyFigs) ? '静态豁免' : '—');
    const checkCell = !r.check
      ? '—'
      : (r.check.failed ? `❌ 失败（exit ${r.check.exit ?? '?'}）` : `${r.check.newIssues.length}`);
    const pageErrCount = r.pageErrors?.length ?? 0;
    const pageErrCell = pageErrCount > 0 ? `❌ ${pageErrCount}` : '0';
    L.push(`| ${esc(r.id)} | ${r.answered ? '✅' : '❌ ' + esc(r.status).slice(0, 60)} | ${r.seconds ?? '—'} | ${r.views}（${esc((r.kinds || []).join('/'))}） | ${renderCell} | ${visualCell} | ${r.layout?.overlaps ?? 0} | ${r.layout?.outside ?? 0}/${r.layout?.tooWide ?? 0} | ${anim} | ${checkCell} | ${pageErrCell} | ${r.format?.errors?.length ?? 0} | **${r.score}** |`);
  }
  const notes = [];
  if (res.baseline?.failed) notes.push(`- 基线 check.mjs 失败：${esc(res.baseline.error || 'exit ' + res.baseline.exit)}`);
  for (const r of res.results) {
    const {
      blankSvgFigs,
      emptyHtmlFigs,
      missingFigs,
      fallbackHints,
      mathFallbacks,
      katexErrors,
      leakedMathTokens,
      darkContrastViolations,
    } = getRenderedStats(r);
    if (blankSvgFigs > 0) notes.push(`- \`${r.id}\` 空白 SVG 图块：${blankSvgFigs} 张`);
    if (emptyHtmlFigs > 0) notes.push(`- \`${r.id}\` 空白 HTML 图块：${emptyHtmlFigs} 张`);
    if (missingFigs > 0) notes.push(`- \`${r.id}\` 缺失渲染图块：${missingFigs} 张`);
    if (fallbackHints > 0) notes.push(`- \`${r.id}\` 渲染回退提示：${fallbackHints} 处`);
    if (mathFallbacks > 0) notes.push(`- \`${r.id}\` KaTeX 降级节点：${mathFallbacks} 处`);
    if (katexErrors > 0) notes.push(`- \`${r.id}\` KaTeX 错误节点：${katexErrors} 处`);
    if (leakedMathTokens > 0) notes.push(`- \`${r.id}\` 未替换公式占位符：${leakedMathTokens} 处`);
    if (r.dark?.failed) notes.push(`- \`${r.id}\` 暗色模式检查失败：${esc(r.dark.error || 'unknown')}`);
    if (darkContrastViolations > 0) notes.push(`- \`${r.id}\` 暗色对比度不足：${darkContrastViolations} 处`);
    if ((r.layout?.containerOverflow || 0) > 0) notes.push(`- \`${r.id}\` 容器右溢：${r.layout.containerOverflow} 处`);
    for (const issue of (r.dark?.issues || []).slice(0, 5)) {
      notes.push(`- \`${r.id}\` 暗色对比度（${esc(issue.kind)}）：「${esc(issue.text)}」对比度 ${issue.ratio}:1 < ${issue.required}:1（${esc(issue.fg)} on ${esc(issue.bg)}）`);
    }
    for (const e of r.format?.errors || []) notes.push(`- \`${r.id}\` 格式：${esc(e)}`);
    for (const e of (r.visual?.errors || []).slice(0, 8)) notes.push(`- \`${r.id}\` 视觉门禁（${esc((r.visual.failedGates || []).join(', '))}）：${esc(e)}`);
    for (const e of r.svg?.errors || []) notes.push(`- \`${r.id}\` SVG 解析：${esc(e)}`);
    if (r.check?.failed) notes.push(`- \`${r.id}\` check.mjs 失败：${esc(r.check.error || 'exit ' + r.check.exit)}`);
    for (const e of (r.check?.newIssues || []).slice(0, 8)) notes.push(`- \`${r.id}\` check.mjs：${esc(e)}`);
    for (const e of (r.format?.warnings || []).slice(0, 5)) notes.push(`- \`${r.id}\` 提醒：${esc(e)}`);
    for (const e of (r.pageErrors || []).slice(0, 3)) notes.push(`- \`${r.id}\` 页面报错：${esc(e).slice(0, 200)}`);
  }
  if (notes.length) { L.push(''); L.push('<details><summary>细节</summary>'); L.push(''); L.push(...notes.slice(0, 80)); L.push(''); L.push('</details>'); }
  L.push('');
  L.push(`截图（每题整页 + 暗色整页 + 每张图）、回答原文、results.json 在本次运行的 artifact \`live-visual-eval\` 里。分数是启发式：格式与视觉门禁 30 · 有图 15 · 逐图渲染健康（SVG 含图元且可解析 / 非 SVG 含可见 DOM 且无回退/公式降级）15 · 字不重叠 15（需至少一张有效图） · 不出界/不超宽/无回退/无空白图 10（需至少一张有效图） · 一步步/动画（steps / SMIL / 声明式 data-anim·data-motion，静态题 requireAnim=false 合规豁免）10 · check.mjs ${EXPECTED_CHECK_VIEWPORTS.length} 视口健康且无新问题 5 · 页面报错每条扣 5（封顶 20） · KaTeX 降级/错误/占位符残留扣分（封顶 25） · 暗色对比度不足每处扣 5（封顶 20）。`);
  return L.join('\n') + '\n';
}

async function main() {
  // ---------- 参数 ----------
  const argv = process.argv.slice(2);
  const flag = (n) => argv.includes('--' + n);
  const opt = (n, d) => { const i = argv.indexOf('--' + n); return i >= 0 && argv[i + 1] != null ? argv[i + 1] : d; };
  const DRY = flag('dry-run');
  const OUT = path.resolve(opt('out', 'eval-out'));
  const LIMIT = Number(opt('limit', '0')) || 0;
  const CONC = Math.max(1, Number(opt('concurrency', '3')) || 3);
  const TIMEOUT = (Number(opt('timeout-sec', DRY ? '90' : '420')) || 420) * 1000;
  const FIXTURE = path.resolve(opt('fixture', path.join(HERE, 'fixtures', 'answer-sample.txt')));
  const QFILE = path.resolve(opt('questions', path.join(HERE, 'questions.json')));
  const env = process.env;
  const E = (k) => String(env[k] || '').trim();

  // ---------- 配置检查（只说缺哪个名字，从不打印值）----------
  const conf = { base: E('VL_EVAL_OPENAI_BASE').replace(/\/+$/, ''), key: E('VL_EVAL_OPENAI_KEY'), model: E('VL_EVAL_OPENAI_MODEL'), wajo: E('VL_EVAL_WAJO_KEY'), fast: E('VL_EVAL_FAST_KEY'), fastBase: E('VL_EVAL_FAST_BASE').replace(/\/+$/, '') };
  let mode = opt('mode', E('VL_EVAL_MODE')) || (conf.wajo ? 'balanced' : conf.base ? 'deep' : (conf.fast && conf.fastBase) ? 'fast' : '');
  if (DRY) mode = 'deep';
  const problems = [];
  if (!['deep', 'balanced', 'fast'].includes(mode)) problems.push('没有可用的模式：至少要给 VL_EVAL_WAJO_KEY，或 VL_EVAL_OPENAI_BASE + VL_EVAL_OPENAI_MODEL，或 VL_EVAL_FAST_BASE + VL_EVAL_FAST_KEY（mode=' + JSON.stringify(mode) + '）');
  if (!DRY && mode === 'deep') { if (!conf.base) problems.push('deep 模式缺 VL_EVAL_OPENAI_BASE'); if (!conf.model) problems.push('deep 模式缺 VL_EVAL_OPENAI_MODEL'); }
  if (!DRY && mode === 'balanced' && !conf.wajo) problems.push('balanced 模式缺 VL_EVAL_WAJO_KEY');
  if (!DRY && mode === 'fast') { if (!conf.fast) problems.push('fast 模式缺 VL_EVAL_FAST_KEY'); if (!conf.fastBase) problems.push('fast 模式缺 VL_EVAL_FAST_BASE'); }
  if (conf.base && !/^https?:\/\//.test(conf.base)) problems.push('VL_EVAL_OPENAI_BASE 要以 http:// 或 https:// 开头');
  if (conf.fastBase && !/^https?:\/\//.test(conf.fastBase)) problems.push('VL_EVAL_FAST_BASE 要以 http:// 或 https:// 开头');
  let qdoc;
  try { qdoc = JSON.parse(fs.readFileSync(QFILE, 'utf8')); } catch (e) { problems.push('读不了题目文件 ' + QFILE + '：' + e.message); }
  let questions = (qdoc?.questions || []).filter((x) => x && typeof x.q === 'string' && /^[a-z0-9][a-z0-9-]*$/.test(x.id || ''));
  if (qdoc && !questions.length) problems.push('题目文件里没有合法的题（每题要有 id 和 q）');
  if (LIMIT) questions = questions.slice(0, LIMIT);
  const CHROME = findChrome(env);
  if (!CHROME) problems.push('找不到 Chrome：用环境变量 CHROME 指定');
  if (problems.length) { console.error('配置不对：\n' + problems.map((p) => '- ' + p).join('\n')); process.exit(2); }

  // 写出去的任何文字都先把 key 和接口地址抹掉
  const SECRETS = [conf.key, conf.wajo, conf.fast, conf.base, conf.fastBase].filter((s) => s && s.length >= 6);
  const redact = (s) => SECRETS.reduce((t, k) => t.split(k).join('***'), String(s));
  const write = (f, s) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, typeof s === 'string' ? redact(s) : s); };

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); }); s.on('error', rej); });
  const now = () => new Date().toISOString();
  const log = (...a) => console.log(redact(a.join(' ')));

  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(path.join(OUT, 'screens'), { recursive: true });
  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-eval-'));
  const ROOT = path.join(TMP, 'home');
  fs.mkdirSync(ROOT, { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'settings.json'), JSON.stringify({ agent: 'openai' }));
  const children = [];
  const cleanup = () => { for (const c of children) try { c.kill('SIGTERM'); } catch { /* 已经退了 */ } };
  process.on('exit', cleanup);
  process.on('SIGINT', () => { cleanup(); process.exit(130); });

  // ---------- 假模型（--dry-run）：OpenAI 兼容的 /v1/chat/completions，流式回 fixture ----------
  let mockHits = 0;
  async function startMock() {
    const answer = fs.readFileSync(FIXTURE, 'utf8');
    const port = await freePort();
    const srv = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', async () => {
        if (!/\/chat\/completions$/.test(req.url)) { res.writeHead(404); return res.end(); }
        mockHits++;
        let j = {};
        try { j = JSON.parse(body); } catch { /* 照样回 */ }
        const user = JSON.stringify(j.messages || []);
        // 起标题之类的小请求回一句短话，回答请求回样例
        const text = /回答格式|JSON 行/.test(user) ? answer : '样例标题';
        if (!j.stream) { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: text } }] })); }
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        for (let i = 0; i < text.length; i += 400) { res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: text.slice(i, i + 400) } }] }) + '\n\n'); await sleep(30); }
        res.write('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
        res.end();
      });
    });
    await new Promise((r) => srv.listen(port, '127.0.0.1', r));
    return { srv, base: 'http://127.0.0.1:' + port + '/v1' };
  }

  // ---------- 本机服务 ----------
  async function startServe(llm) {
    const port = await freePort();
    const childEnv = { ...env, VIBE_LEARNING_HOME: ROOT, VIBE_LEARNING_PORT: String(port), VIBE_LEARNING_AGENT: 'openai', VIBE_LEARNING_DREAM: 'off' };
    for (const k of Object.keys(childEnv)) if (/^(VL_EVAL_|SENTRY_|VIBE_LEARNING_(PASSWORD_HASH|PUBLIC_HOST|LISTEN|OPENAI_|WAJO_|FAST_))/.test(k)) delete childEnv[k];
    if (llm.base) childEnv.VIBE_LEARNING_OPENAI_BASE = llm.base;
    if (llm.model) childEnv.VIBE_LEARNING_OPENAI_MODEL = llm.model;
    if (llm.key) childEnv.VIBE_LEARNING_OPENAI_KEY = llm.key;
    if (llm.wajo) childEnv.VIBE_LEARNING_WAJO_KEY = llm.wajo;
    if (llm.fast) childEnv.VIBE_LEARNING_FAST_KEY = llm.fast;
    if (llm.fastBase) childEnv.VIBE_LEARNING_FAST_BASE = llm.fastBase;
    const logFile = path.join(OUT, 'serve.log');
    const chunks = [];
    const p = spawn(process.execPath, [path.join(REPO, 'serve.mjs'), 'run'], { env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(p);
    p.stdout.on('data', (c) => chunks.push(c));
    p.stderr.on('data', (c) => chunks.push(c));
    const flush = () => write(logFile, Buffer.concat(chunks).toString('utf8'));
    const base = 'http://127.0.0.1:' + port;
    for (let i = 0; i < 100; i++) {
      try { const r = await fetch(base + '/__vl'); if (r.ok) return { base, flush, p }; } catch { /* 还没起来 */ }
      if (p.exitCode != null) break;
      await sleep(200);
    }
    flush();
    throw new Error('serve.mjs 没起来，见 serve.log');
  }

  // ---------- 无头 Chrome（调试协议，和 e2e.mjs 一样不装额外的包）----------
  async function startChrome() {
    const port = await freePort();
    const prof = fs.mkdtempSync(path.join(TMP, 'prof-'));
    const args = ['--headless=new', '--remote-debugging-port=' + port, '--user-data-dir=' + prof, '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--hide-scrollbars', '--window-size=1500,950', 'about:blank'];
    if (env.CI || process.getuid?.() === 0) args.unshift('--no-sandbox');
    const p = spawn(CHROME, args, { stdio: 'ignore' });
    children.push(p);
    const http0 = 'http://127.0.0.1:' + port;
    for (let i = 0; i < 100; i++) { try { const r = await fetch(http0 + '/json/version'); if (r.ok) return { http0, p }; } catch { /* 还没起来 */ } await sleep(200); }
    throw new Error('Chrome 没起来：' + CHROME);
  }

  async function openTab(chrome) {
    const t = await (await fetch(chrome.http0 + '/json/new?about:blank', { method: 'PUT' })).json();
    const ws = new WebSocket(t.webSocketDebuggerUrl);
    await new Promise((r, j) => { ws.addEventListener('open', r); ws.addEventListener('error', j); });
    let id = 0;
    const pend = new Map();
    const errors = [];
    ws.addEventListener('message', (m) => {
      const o = JSON.parse(m.data);
      if (o.id && pend.has(o.id)) { pend.get(o.id)(o.result ?? { __error: o.error }); pend.delete(o.id); }
      if (o.method === 'Runtime.exceptionThrown') errors.push(String(o.params?.exceptionDetails?.exception?.description || o.params?.exceptionDetails?.text || '').slice(0, 300));
    });
    const send = (method, params = {}) => new Promise((r) => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
    const ev = async (expr) => (await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }))?.result?.value;
    const shot = async (file, clip) => {
      const r = await send('Page.captureScreenshot', { format: 'png', ...(clip ? { clip: { ...clip, scale: 1 } } : {}) });
      if (r?.data) write(file, Buffer.from(r.data, 'base64'));
      return !!r?.data;
    };
    await send('Page.enable');
    await send('Runtime.enable');
    // 教程气泡第一次答完会自己弹出来、压暗整页：评测时当作已经看过
    await send('Page.addScriptToEvaluateOnNewDocument', { source: "try{localStorage.setItem('vl-tour-learn','1');localStorage.setItem('vl-tour-home','1')}catch(e){}" });
    // 记下页面发的 api/ask：用来确认问出去了，失败时留下服务回的错误
    await send('Page.addScriptToEvaluateOnNewDocument', { source: `(()=>{window.__evalAsk=[];const f=window.fetch;window.fetch=async function(u,o){const isAsk=/(^|\\/)api\\/(ask|submit)(\\?|$)/.test(String(u&&u.url||u));const rec=isAsk?{url:String(u&&u.url||u),at:Date.now()}:null;if(rec)window.__evalAsk.push(rec);try{const r=await f.apply(this,arguments);if(rec){rec.status=r.status;r.clone().text().then((t)=>{rec.done=1;if(!r.ok)rec.body=t.slice(0,400);for(const l of t.split('\\n')){try{const o=JSON.parse(l);if(o&&o.error)rec.body=(o.error+' '+(o.message||'')).slice(0,400)}catch(e){}}}).catch(()=>{})}return r}catch(e){if(rec)rec.error=String(e).slice(0,200);throw e}}})()` });
    return { send, ev, shot, errors, close: () => { try { ws.close(); } catch { /* 关了 */ } fetch(chrome.http0 + '/json/close/' + t.id).catch(() => {}); } };
  }

  function makeTopic(slug, q, learner) {
    const dir = path.join(ROOT, slug);
    fs.mkdirSync(path.join(dir, 'data', 'qa'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'topic.json'), JSON.stringify({
      schema: 2, slug, title: q, scope: q, learner, mode,
      brief: '评测用的项目，没有底稿。', starters: [q], createdAt: new Date().toISOString(),
    }, null, 2));
    return dir;
  }

  async function evalOne(chrome, serve, item, idx, baseline) {
    const slug = 'eval-' + item.id;
    const dir = makeTopic(slug, item.q, qdoc.learner || '评测用的学习者');
    const r = {
      id: item.id, q: item.q, expect: item.expect || '', requireAnim: item.requireAnim !== false, answered: false, seconds: null, status: '',
      views: 0, kinds: [],
      format: { errors: [], warnings: [] },
      visual: { ok: false, failedGates: [], errors: [], gates: {} },
      svg: { count: 0, rendered: 0, primitives: 0, invalid: 0, errors: [] },
      layout: {
        overlaps: 0,
        outside: 0,
        tooWide: 0,
        containerOverflow: 0,
        renderedSvgs: 0,
        primitives: 0,
        fallbackHints: 0,
        mathFallbacks: 0,
        katexErrors: 0,
        leakedMathTokens: 0,
        darkContrastViolations: 0,
        figs: [],
      },
      dark: { checked: 0, contrastViolations: 0, issues: [], failed: false, error: '' },
      anim: {}, check: null, pageErrors: [], screens: [],
    };
    const tab = await openTab(chrome);
    try {
      await tab.send('Page.navigate', { url: serve.base + '/' + slug + '/' });
      // 等页面连上本机服务（发送按钮能点）再问；问出去以后看有没有开始答（#pending 或输入框清空），没有就再点一次，最多 3 次
      let ready = false;
      for (let i = 0; i < 60 && !ready; i++) {
        await sleep(500);
        ready = !!(await tab.ev(`(()=>{const t=document.getElementById('ask-input'),b=document.getElementById('btn-send'),s=document.getElementById('ask-status');return !!(t&&b&&!t.disabled&&!b.disabled&&!/正在连接/.test(s?s.textContent:''))})()`));
      }
      if (!ready) throw new Error('学习页 30 秒内没连上本机服务（输入框或发送按钮不可用）');
      let asked = false;
      for (let attempt = 0; attempt < 3 && !asked; attempt++) {
        await tab.ev(`(()=>{const t=document.getElementById('ask-input');t.value=${JSON.stringify(item.q)};t.dispatchEvent(new Event('input',{bubbles:true}));document.getElementById('ask-form').requestSubmit();return 1})()`);
        for (let i = 0; i < 20 && !asked; i++) {
          await sleep(500);
          asked = !!(await tab.ev(`(()=>(window.__evalAsk||[]).length>0||!!document.getElementById('pending')||document.querySelectorAll('#main .qa').length>0)()`));
        }
      }
      if (!asked) throw new Error('问不出去：点了 3 次发送，页面都没开始回答');
      const t0 = Date.now();
      log(`[${item.id}] 问了，等回答（最多 ${TIMEOUT / 1000}s）`);
      for (;;) {
        await sleep(3000);
        const st = JSON.parse(await tab.ev(`JSON.stringify({pending:!!document.getElementById('pending'),qa:document.querySelectorAll('#main .qa').length,status:(document.getElementById('ask-status')||{}).textContent||''})`) || '{}');
        const disk = readQA(dir);
        r.status = st.status || '';
        if (!st.pending && st.qa > 0 && disk && disk.blocks.length) { r.answered = true; break; }
        // 服务回了错（比如模型接口 401、连不上）：页面不会再答，不用等到超时
        const calls = JSON.parse(await tab.ev(`JSON.stringify(window.__evalAsk||[])`) || '[]');
        const failed = calls.find((c) => c.error || (c.status && c.status >= 400) || (c.done && c.body));
        if (failed && !st.pending && Date.now() - t0 > 6000) { r.status = 'api/ask 失败：' + (failed.error || (failed.status >= 400 ? 'HTTP ' + failed.status + ' ' : '') + (failed.body || '')) + (st.status ? ' · ' + st.status : ''); break; }
        if (Date.now() - t0 > TIMEOUT) {
          const seen = await tab.ev(`(()=>{const m=document.getElementById('main');return (m?m.innerText:'').replace(/\\s+/g,' ').slice(-300)})()`);
          r.status = '超时：' + (r.status || '') + (seen ? ' 页面末尾：' + seen : '');
          break;
        }
      }
      r.seconds = Math.round((Date.now() - t0) / 1000);
      // 页面存 blocks 可能晚一点；最多再等 15 秒
      for (let i = 0; i < 5 && r.answered && !readQA(dir)?.hasBlocks; i++) await sleep(3000);
      await sleep(2500);
      await tab.ev(`(()=>{const q=document.querySelector('#main .qa');if(q)q.scrollIntoView({block:'start'});return 1})()`);
      await sleep(400);
      await tab.shot(path.join(OUT, 'screens', item.id + '-page.png')) && r.screens.push(item.id + '-page.png');
      const disk = readQA(dir);
      if (disk) {
        write(path.join(OUT, 'answers', item.id + '.json'), JSON.stringify(disk.qa, null, 2));
        const lint = checkTopic(dir);
        r.format = { errors: lint.errors, warnings: lint.warnings };
        r.visual = analyzeVisual(disk.blocks);
        const views = disk.blocks.filter((b) => b?.t === 'view');
        r.views = views.length;
        r.kinds = [...new Set(views.map((b) => b.kind))];
        const svgs = svgStrings(disk.blocks);
        const parsed = svgs.length ? JSON.parse(await tab.ev(SVG_PARSE(svgs)) || '[]') : [];
        r.svg = { count: svgs.length, rendered: 0, primitives: 0, invalid: parsed.filter(Boolean).length, errors: parsed.filter(Boolean).slice(0, 5), maxBytes: Math.max(0, ...svgs.map((s) => Buffer.byteLength(s))) };
        r.anim = animStats(disk.blocks);
      }
      const m = JSON.parse(await tab.ev(MEASURE) || '{"figs":[]}');
      const renderedSvgs = m.figs.reduce((a, f) => a + (f.svgs || 0), 0);
      const primitives = m.figs.reduce((a, f) => a + (f.primitives || 0), 0);
      const fallbackHints = m.figs.reduce((a, f) => a + (f.fallbackHints || 0), 0);
      const mathFallbacks = Math.max(m.mathFallbacks || 0, m.figs.reduce((a, f) => a + (f.mathFallbacks || 0), 0));
      const katexErrors = Math.max(m.katexErrors || 0, m.figs.reduce((a, f) => a + (f.katexErrors || 0), 0));
      const leakedMathTokens = Math.max(m.leakedMathTokens || 0, m.figs.reduce((a, f) => a + (f.leakedMathTokens || 0), 0));
      r.svg.rendered = renderedSvgs;
      r.svg.primitives = primitives;
      r.layout = {
        overlaps: m.figs.reduce((a, f) => a + f.overlaps, 0),
        outside: m.figs.reduce((a, f) => a + f.outside, 0),
        tooWide: m.figs.filter((f) => f.tooWide).length,
        containerOverflow: m.figs.reduce((a, f) => a + (f.containerOverflow || 0), 0),
        renderedSvgs,
        primitives,
        fallbackHints,
        mathFallbacks,
        katexErrors,
        leakedMathTokens,
        darkContrastViolations: 0,
        figs: m.figs,
      };
      // 复用当前 CDP 标签页模拟 prefers-color-scheme: dark，等待主题样式与 data-vl-contrast-guard 生效后采样暗色对比度与截图，再恢复浅色
      try {
        await tab.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
        await sleep(250);
        const darkRaw = await tab.ev(MEASURE_DARK_CONTRAST);
        const darkMeasured = JSON.parse(darkRaw || '{}');
        r.dark = {
          checked: darkMeasured.checked || 0,
          contrastViolations: darkMeasured.violations || 0,
          issues: Array.isArray(darkMeasured.issues) ? darkMeasured.issues : [],
          failed: darkMeasured.isDark === false,
          error: darkMeasured.isDark === false ? 'prefers-color-scheme: dark 未生效' : '',
        };
        r.layout.darkContrastViolations = r.dark.contrastViolations;
        if (await tab.shot(path.join(OUT, 'screens', item.id + '-page-dark.png'))) {
          r.screens.push(item.id + '-page-dark.png');
        }
      } catch (darkErr) {
        r.dark = {
          checked: 0,
          contrastViolations: 0,
          issues: [],
          failed: true,
          error: String(darkErr?.message || darkErr).slice(0, 200),
        };
      } finally {
        try {
          await tab.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
          await sleep(150);
        } catch { /* ignore */ }
      }
      const figStats = getRenderedStats(r);
      r.layout.healthyFigs = figStats.healthyFigs;
      r.layout.blankSvgFigs = figStats.blankSvgFigs;
      r.layout.emptyHtmlFigs = figStats.emptyHtmlFigs;
      // 每张图单独截一张
      const nfig = Math.min(m.figs.length, 6);
      for (let k = 0; k < nfig; k++) {
        const rect = JSON.parse(await tab.ev(`(()=>{const f=document.querySelectorAll('#main .view-fig')[${k}];f.scrollIntoView({block:'start'});const b=f.getBoundingClientRect();return JSON.stringify({x:Math.max(0,b.left),y:Math.max(0,b.top),width:Math.min(b.width,innerWidth),height:Math.min(b.height,innerHeight)})})()`) || 'null');
        await sleep(400);
        if (rect && rect.width > 4 && rect.height > 4 && await tab.shot(path.join(OUT, 'screens', `${item.id}-fig${k + 1}.png`), rect)) r.screens.push(`${item.id}-fig${k + 1}.png`);
        // 一步步的图：点「下一步」一页页截下来（最多 8 页），看翻页时图怎么变
        for (let st = 2; st <= 8; st++) {
          const moved = await tab.ev(`(()=>{const b=document.querySelectorAll('#main .view-fig')[${k}].querySelector('.st-bar [data-stmove="1"]');if(!b||b.disabled)return 0;b.click();return 1})()`);
          if (!moved) break;
          await sleep(700);
          if (await tab.shot(path.join(OUT, 'screens', `${item.id}-fig${k + 1}-step${st}.png`), rect)) r.screens.push(`${item.id}-fig${k + 1}-step${st}.png`);
        }
      }
      r.pageErrors = tab.errors.slice(0, 10);
    } catch (e) {
      r.status = '出错：' + e.message;
    } finally { tab.close(); }
    if (r.answered) {
      const c = await runCheck(dir, { chrome: CHROME, env, skipSvgAutofit: env.VL_CHECK_SKIP_SVG_AUTOFIT !== '0' });
      const base = new Set(baseline?.issues || []);
      const failed = !!(baseline?.failed || c.failed);
      const failReason = c.failed
        ? c.error
        : (baseline?.failed ? `基线 check.mjs 失败：${baseline.error || 'exit ' + baseline.exit}` : '');
      r.check = {
        exit: c.exit,
        failed,
        error: failReason,
        viewports: c.viewports,
        issues: c.issues.length,
        newIssues: failed ? [] : c.issues.filter((x) => !base.has(x)).slice(0, 20),
        stderr: c.stderr,
      };
    }
    r.score = score(r);
    log(`[${item.id}] ${r.answered ? '答完' : '没答完'} ${r.seconds}s 图 ${r.views}（${r.kinds.join('/')}） 渲染SVG ${r.svg.rendered}/${r.svg.count}（图元 ${r.svg.primitives} 坏 ${r.svg.invalid}） 视觉门禁 ${r.visual.ok ? '通过' : '失败:' + r.visual.failedGates.join(',')} 重叠 ${r.layout.overlaps} 出界 ${r.layout.outside} 报错 ${r.pageErrors.length} check ${r.check ? (r.check.failed ? '失败' : r.check.newIssues.length) : '—'} 分 ${r.score}`);
    return r;
  }

  // ---------- 主流程 ----------
  let mock = null;
  const llm = { model: conf.model, key: conf.key, base: conf.base, wajo: conf.wajo, fast: conf.fast };
  const startedAt = now();
  let serve, chrome;
  try {
    if (DRY) { mock = await startMock(); Object.assign(llm, { base: mock.base, model: 'mock', key: '', wajo: '', fast: '' }); }
    serve = await startServe(llm);
    chrome = await startChrome();
  } catch (e) { console.error(redact(e.message)); serve?.flush(); process.exit(3); }
  log(`服务 ${serve.base} · 模式 ${mode}${DRY ? '（dry-run）' : ''} · ${questions.length} 题 · 并发 ${CONC}`);

  // 基线：一个空项目跑 check.mjs，看它自带的样例本来就有哪些问题
  const bdir = makeTopic('eval-baseline', '（基线）', '基线');
  const baseline = await runCheck(bdir, { chrome: CHROME, env, skipSvgAutofit: env.VL_CHECK_SKIP_SVG_AUTOFIT !== '0' });
  log(baseline.failed
    ? `check.mjs 基线失败：${baseline.error || 'exit ' + baseline.exit}`
    : `check.mjs 基线：${baseline.issues.length} 处已有问题（视口 ${baseline.viewports.length}/${EXPECTED_CHECK_VIEWPORTS.length}）`);

  const results = new Array(questions.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(CONC, questions.length) }, async () => {
    for (;;) { const i = next++; if (i >= questions.length) return; results[i] = await evalOne(chrome, serve, questions[i], i, baseline); }
  }));
  serve.flush();
  let commit = E('GITHUB_SHA').slice(0, 7);
  if (!commit) commit = await new Promise((r) => execFile('git', ['-C', REPO, 'rev-parse', '--short', 'HEAD'], (e, o) => r(e ? '' : String(o).trim())));
  const res = {
    dryRun: DRY,
    mode,
    model: DRY ? 'mock' : (mode === 'deep' ? conf.model : mode === 'balanced' ? 'wajo-fo' : 'free-pool'),
    commit,
    startedAt,
    finishedAt: now(),
    baseline: {
      exit: baseline.exit,
      failed: baseline.failed,
      error: baseline.error,
      viewports: baseline.viewports,
      issues: baseline.issues,
    },
    mockHits: DRY ? mockHits : undefined,
    results,
  };
  write(path.join(OUT, 'results.json'), JSON.stringify(res, null, 2));
  const md = summaryMd(res);
  write(path.join(OUT, 'summary.md'), md);
  if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, redact(md));
  log('写好了：' + OUT);
  cleanup();
  mock?.srv.close();
  // Chrome 收到 SIGTERM 后还会往 profile 里写一会儿；等子进程真退了再删，删不掉也不算失败
  await Promise.all(children.map((c) => (c.exitCode !== null || c.signalCode !== null) ? null
    : new Promise((r) => { c.once('exit', r); setTimeout(() => { try { c.kill('SIGKILL'); } catch { /* 已经退了 */ } r(); }, 5000); })));
  try { fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch (e) { log('临时目录没删干净（不影响结果）：' + e.code); }
  if (DRY && !flag('fixture')) {
    // dry-run 要能证明整条路是通的：实际渲染 SVG 与几何图元、视觉门禁、零报错、零重叠/出界/超宽、check.mjs 6 视口健康
    const bad = checkDryRunGate(results, baseline);
    if (bad.length) { console.error('dry-run 没走通：' + redact(bad.join('，'))); process.exit(1); }
  }
  // 有题没答出来就是没测全，不能算通过：自动合并认这个结果
  const missed = results.filter((r) => !r.answered).map((r) => r.id);
  if (!DRY && missed.length) { console.error('没答出来：' + missed.join('，')); process.exit(1); }
  process.exit(0);
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  await main();
}
