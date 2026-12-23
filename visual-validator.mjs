// 共享的确定性可视化校验器：被 serve.mjs、render.mjs、check.mjs 共用。
// 零外部依赖，负责 JSON 行解析、8 项视觉质量门禁校验、定向修复提示词生成与质量遥测记录。
import fs from 'node:fs';
import path from 'node:path';

export const MAX_SVG_BYTES = 30000;
export const MAX_WORDS_PER_TEXT = 25;
export const MIN_PRIMITIVE_RATIO = 0.25;
export const FORBIDDEN_SVG_TAGS = Object.freeze(['style', 'image', 'foreignObject', 'a', 'script']);
export const FORBIDDEN_SVG_TAG_SET = new Set(FORBIDDEN_SVG_TAGS.map((t) => t.toLowerCase()));
export const GEOMETRIC_PRIMITIVE_TAGS = new Set(['rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'path']);

export const QUALITY_GATES = Object.freeze([
  'json_format',
  'view_required',
  'svg_root_and_viewbox',
  'svg_size_limit',
  'svg_balanced_tags',
  'svg_forbidden_tags',
  'svg_step_parity',
  'svg_text_density',
]);

export const VIEW_KINDS = Object.freeze([
  'draw', 'steps', 'tree', 'web', 'flow', 'compare', 'cause',
  'analogy', 'layers', 'instance', 'timeline', 'scale', 'formula',
]);

const str = (v) => typeof v === 'string' && v.trim().length > 0;
const arr = (v) => (Array.isArray(v) ? v : []);

// 模型常把 LaTeX 的反斜杠只写一个：先按原样解析，失败时补成两个反斜杠再试一次
export function fixEscapes(s) {
  let o = '';
  let inStr = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (!inStr) { if (c === '"') inStr = true; o += c; continue; }
    if (c === '"') { inStr = false; o += c; continue; }
    if (c !== '\\') { o += c; continue; }
    const n = s[i + 1];
    if (n === '\\' || n === '"' || n === '/') { o += c + n; i++; continue; }
    if (n === 'u' && /^[0-9a-fA-F]{4}$/.test(s.slice(i + 2, i + 6))) { o += c; continue; }
    if (n && 'bfnrt'.includes(n) && !/^(?:frac|beta|bar|binom|big|boldsymbol|bf|theta|tau|times|text|tilde|to|top|nu|neq|ne|nabla|not|rho|right|rangle|rm|forall)(?![a-zA-Z])/.test(s.slice(i + 1))) { o += c; continue; }
    o += '\\\\';
  }
  return o;
}

export function stripSvgProlog(src) {
  let s = String(src || '').replace(/^\uFEFF/, '');
  for (;;) {
    const next = s.replace(/^\s*(?:<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE(?:\s+[^[>]*\[[\s\S]*?\]|[^>]*)>)\s*/i, '');
    if (next === s) break;
    s = next;
  }
  return s.trim();
}

export function repairJson(t) {
  const m = /\{\s*"/.exec(t);
  if (!m) return null;
  const next = (j) => { while (j < t.length && /\s/.test(t[j])) j++; return j; };
  let o = '';
  let depth = 0;
  let inStr = false;
  for (let j = m.index; j < t.length; j++) {
    const c = t[j];
    if (inStr) {
      if (c === '\\') { o += c + (t[j + 1] ?? ''); j++; continue; }
      if (c === '"') {
        const k = next(j + 1);
        const n = t[k];
        if (n === undefined || n === ':' || n === '}' || n === ']' || (n === ',' && /["{[\d-]/.test(t[next(k + 1)] ?? ''))) { inStr = false; o += c; } else o += '\\"';
        continue;
      }
      o += c === '\n' ? '\\n' : c === '\r' ? '' : c === '\t' ? '\\t' : c < ' ' ? ' ' : c;
      continue;
    }
    if (c === '"') { inStr = true; o += c; continue; }
    if (c === '{' || c === '[') { depth++; o += c; continue; }
    if (c === '}' || c === ']') {
      if (depth === 1 && c === '}' && t[next(j + 1)] === ',') continue;
      o = o.replace(/,\s*$/, '') + c;
      if (--depth === 0) break;
      continue;
    }
    o += c;
  }
  try { const v = JSON.parse(o); return v && typeof v === 'object' && !Array.isArray(v) ? v : null; } catch { return null; }
}

// 按大括号切出回答里的每个 JSON 对象（与前端 template.html 保持一致）
export function parseAnswerObjects(text, { allowRepair = false } = {}) {
  const src = String(text ?? '');
  if (!src.trim()) {
    return { ok: false, objs: [], repaired: false, error: '模型没有回答任何内容', errors: ['模型没有回答任何内容'] };
  }
  const objs = [];
  let depth = 0;
  let start = -1;
  let inStr = false;
  let escp = false;
  let n = 0;
  let repaired = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inStr) {
      if (escp) escp = false;
      else if (ch === '\\') escp = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { if (depth > 0) inStr = true; continue; }
    if (ch === '{') { if (depth === 0) start = i; depth++; }
    else if (ch === '}' && depth > 0) {
      depth--;
      if (depth === 0) {
        n++;
        const seg = src.slice(start, i + 1);
        let o, err;
        try {
          o = JSON.parse(fixEscapes(seg));
        } catch {
          try {
            o = JSON.parse(seg);
          } catch (e) {
            err = e;
          }
        }
        if (!o) {
          if (allowRepair) {
            o = repairJson(fixEscapes(seg)) || repairJson(seg);
            if (o) repaired = true;
          }
          if (!o) {
            const msg = `第 ${n} 个 JSON 对象解析不了（${String(err?.message || '').slice(0, 80)}），多半是图里 SVG 的引号没转义`;
            return { ok: false, objs, repaired, error: msg, errors: [msg] };
          }
        }
        if (!o || typeof o !== 'object' || Array.isArray(o)) {
          const msg = `第 ${n} 项不是 JSON 对象`;
          return { ok: false, objs, repaired, error: msg, errors: [msg] };
        }
        objs.push(o);
        start = -1;
      }
    }
  }
  if (depth > 0) {
    const msg = '最后一个 JSON 对象没写完（大括号没闭合），回答可能被截断了';
    return { ok: false, objs, repaired, error: msg, errors: [msg] };
  }
  if (!objs.length) {
    const msg = '回答里没有一行 JSON（要照回答格式一行一个 JSON 对象）';
    return { ok: false, objs, repaired, error: msg, errors: [msg] };
  }
  return { ok: true, objs, repaired, error: null, errors: [] };
}

// 解析 SVG 标签流（跳过注释、CDATA、处理指令，尊重引号内属性）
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
    // 查找标签结束的 '>'，忽略引号内部的 '>'
    let j = lt + 1;
    let quote = '';
    while (j < len) {
      const ch = svg[j];
      if (quote) {
        if (ch === quote) quote = '';
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        break;
      }
      j++;
    }
    if (j >= len) {
      tokens.push({ type: 'error', message: 'SVG 存在未闭合的标签尖括号' });
      break;
    }
    const raw = svg.slice(lt + 1, j).trim();
    i = j + 1;
    if (!raw) continue;
    if (raw.startsWith('/')) {
      const m = /^\/\s*([A-Za-z_][\w:.-]*)\s*$/.exec(raw);
      if (!m) { tokens.push({ type: 'error', message: `SVG 结束标签格式错误：<${raw}>` }); continue; }
      tokens.push({ type: 'close', tag: m[1], lower: m[1].toLowerCase() });
    } else {
      const selfClose = raw.endsWith('/');
      const body = selfClose ? raw.slice(0, -1).trim() : raw;
      const m = /^([A-Za-z_][\w:.-]*)([\s\S]*)$/.exec(body);
      if (!m) { tokens.push({ type: 'error', message: `SVG 开始标签格式错误：<${raw.slice(0, 40)}>` }); continue; }
      tokens.push({
        type: selfClose ? 'self' : 'open',
        tag: m[1],
        lower: m[1].toLowerCase(),
        attrs: m[2] || '',
      });
    }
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

// 校验单张 SVG 的结构、大小、标签平衡、禁用标签、步骤一致性和文字密度
export function validateSvgMarkup(svg, opts = {}) {
  const {
    where = '',
    steps = null,
    maxBytes = MAX_SVG_BYTES,
    maxWordsPerText = MAX_WORDS_PER_TEXT,
    minPrimitiveRatio = MIN_PRIMITIVE_RATIO,
    checkDensity = true,
  } = opts;
  const prefix = where ? `${where}：` : '';
  const errors = [];
  const gates = {
    svg_root_and_viewbox: true,
    svg_size_limit: true,
    svg_balanced_tags: true,
    svg_forbidden_tags: true,
    svg_step_parity: true,
    svg_text_density: true,
  };
  const metrics = {
    bytes: 0,
    viewBox: null,
    textCount: 0,
    maxTextWords: 0,
    totalWords: 0,
    primitiveCount: 0,
    dataSteps: [],
    dataSays: [],
  };

  const rawSrc = typeof svg === 'string' ? svg : '';
  metrics.bytes = Buffer.byteLength(rawSrc, 'utf8');
  const src = stripSvgProlog(rawSrc);

  // Gate: svg_root_and_viewbox
  if (!/^<svg[\s>][\s\S]*<\/svg>$/i.test(src)) {
    gates.svg_root_and_viewbox = false;
    errors.push(`${prefix}svg 必须是完整的 <svg>…</svg> 根元素`);
  } else {
    const vb = parseViewBox(src);
    metrics.viewBox = vb;
    if (!vb) {
      gates.svg_root_and_viewbox = false;
      errors.push(`${prefix}svg 缺少合法的 viewBox（需要 4 个数字且宽高大于 0）`);
    }
  }

  // Gate: svg_size_limit
  if (metrics.bytes > maxBytes) {
    gates.svg_size_limit = false;
    errors.push(`${prefix}svg 体积过大（${metrics.bytes} 字节，上限 ${maxBytes} 字节）`);
  }

  // Tokenize for balanced tags, forbidden tags, and primitive counts
  const tokens = tokenizeSvg(src);
  const stack = [];
  const forbiddenFound = new Set();
  let eventHandlerFound = false;
  let jsUriFound = false;
  let defsDepth = 0;

  for (const tok of tokens) {
    if (tok.type === 'error') {
      gates.svg_balanced_tags = false;
      errors.push(`${prefix}${tok.message}`);
      continue;
    }
    if (tok.type === 'open' || tok.type === 'self') {
      if (FORBIDDEN_SVG_TAG_SET.has(tok.lower)) {
        forbiddenFound.add(tok.tag);
      }
      if (/\son[a-z]+\s*=/i.test(tok.attrs)) {
        eventHandlerFound = true;
      }
      if (/(?:href|xlink:href)\s*=\s*(?:"\s*javascript:|'\s*javascript:)/i.test(tok.attrs)) {
        jsUriFound = true;
      }
      if (defsDepth === 0 && GEOMETRIC_PRIMITIVE_TAGS.has(tok.lower)) {
        metrics.primitiveCount++;
      }
      if (tok.type === 'open') {
        stack.push(tok.lower);
        if (tok.lower === 'defs' || tok.lower === 'marker') defsDepth++;
      }
    } else if (tok.type === 'close') {
      if (tok.lower === 'defs' || tok.lower === 'marker') defsDepth = Math.max(0, defsDepth - 1);
      if (!stack.length) {
        gates.svg_balanced_tags = false;
        errors.push(`${prefix}SVG 多出未匹配的结束标签 </${tok.tag}>`);
      } else {
        const top = stack[stack.length - 1];
        if (top !== tok.lower) {
          gates.svg_balanced_tags = false;
          errors.push(`${prefix}SVG 标签不匹配：期望 </${top}>，实际遇到 </${tok.tag}>`);
          const idx = stack.lastIndexOf(tok.lower);
          if (idx >= 0) stack.splice(idx);
        } else {
          stack.pop();
        }
      }
    }
  }
  if (stack.length) {
    gates.svg_balanced_tags = false;
    errors.push(`${prefix}SVG 存在未闭合标签：<${stack.join('>, <')}>`);
  }

  // Gate: svg_forbidden_tags
  if (forbiddenFound.size || eventHandlerFound || jsUriFound) {
    gates.svg_forbidden_tags = false;
    if (forbiddenFound.size) {
      errors.push(`${prefix}svg 包含被 DOMPurify 清除的禁用标签：${[...forbiddenFound].join(', ')}`);
    }
    if (eventHandlerFound) {
      errors.push(`${prefix}svg 包含禁用的内联事件属性（如 onclick/onload）`);
    }
    if (jsUriFound) {
      errors.push(`${prefix}svg 包含禁用的 javascript: 链接`);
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
  } else {
    // 非 steps 图如果写了 data-step / data-say，检查格式是否合法
    for (const v of stepMarks) {
      if (!/^\s*(\d+)\s*(?:-\s*(\d+)\s*)?$/.test(v)) {
        gates.svg_step_parity = false;
        errors.push(`${prefix}data-step「${v}」格式不对`);
      }
    }
    for (const v of sayMarks) {
      if (!/^\s*\d+\s*$/.test(v)) {
        gates.svg_step_parity = false;
        errors.push(`${prefix}data-say「${v}」格式不对`);
      }
    }
  }

  // Gate: svg_text_density
  if (checkDensity && gates.svg_root_and_viewbox) {
    const textMatches = [...src.matchAll(/<text\b[^>]*>([\s\S]*?)<\/text>/gi)];
    const overlong = [];
    for (const m of textMatches) {
      const words = countTextWords(m[1]);
      if (words === 0) continue;
      metrics.textCount++;
      metrics.totalWords += words;
      if (words > metrics.maxTextWords) metrics.maxTextWords = words;
      if (words > maxWordsPerText) {
        const preview = m[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 24);
        overlong.push(`「${preview}…」（${words} 词）`);
      }
    }
    if (overlong.length) {
      gates.svg_text_density = false;
      errors.push(`${prefix}单个 <text> 节点字数过多（上限 ${maxWordsPerText} 词）：${overlong.slice(0, 3).join('、')}`);
    }
    if (metrics.textCount > 0 && metrics.primitiveCount === 0) {
      gates.svg_text_density = false;
      errors.push(`${prefix}图里只有文字没有几何图形（rect/circle/line/path 等），不能用纯文字幻灯片代替示意图`);
    } else if (metrics.textCount >= 4) {
      const minNeeded = Math.ceil(metrics.textCount * minPrimitiveRatio);
      if (metrics.primitiveCount < minNeeded) {
        gates.svg_text_density = false;
        errors.push(`${prefix}图里文字过多而几何图形过少（${metrics.textCount} 个 <text>，仅 ${metrics.primitiveCount} 个图形，至少需要 ${minNeeded} 个），疑似文字幻灯片`);
      }
    } else if (metrics.totalWords > 180 && metrics.primitiveCount < 3) {
      gates.svg_text_density = false;
      errors.push(`${prefix}图内总文字量过大（${metrics.totalWords} 词）且图形元素不足（${metrics.primitiveCount} 个），请用视觉结构而非大段文字表达`);
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    gates,
    metrics,
  };
}

// 校验单个 view 块
export function validateViewBlock(b, opts = {}) {
  const { where = 'view 块' } = opts;
  const errors = [];
  const gates = {
    svg_root_and_viewbox: true,
    svg_size_limit: true,
    svg_balanced_tags: true,
    svg_forbidden_tags: true,
    svg_step_parity: true,
    svg_text_density: true,
  };
  const mergeSvg = (r) => {
    for (const k of Object.keys(gates)) if (r.gates[k] === false) gates[k] = false;
    errors.push(...r.errors);
  };

  if (!b || b.t !== 'view') {
    return { ok: false, errors: [`${where}不是 view 块`], gates };
  }
  if (!VIEW_KINDS.includes(b.kind)) {
    return { ok: false, errors: [`${where}的 kind「${b.kind}」不合法`], gates };
  }
  if (b.kind === 'draw') {
    mergeSvg(validateSvgMarkup(b.svg, { ...opts, where: `${where}(draw)` }));
  } else if (b.kind === 'steps') {
    const steps = arr(b.steps);
    if (steps.length < 2) {
      gates.svg_step_parity = false;
      errors.push(`${where}(steps)：steps 至少需要 2 步`);
    } else if (typeof b.svg === 'string') {
      mergeSvg(validateSvgMarkup(b.svg, { ...opts, where: `${where}(steps)`, steps }));
    } else {
      steps.forEach((s, i) => {
        mergeSvg(validateSvgMarkup(s?.svg, { ...opts, where: `${where}(steps 第 ${i + 1} 步)` }));
      });
    }
  } else if (typeof b.svg === 'string') {
    mergeSvg(validateSvgMarkup(b.svg, { ...opts, where: `${where}(${b.kind})` }));
  } else if (b.kind === 'compare') {
    const n = arr(b.items).length;
    if (n < 2) errors.push(`${where}(compare)：items 至少两样`);
  } else if (b.kind === 'formula') {
    if (!str(b.tex)) errors.push(`${where}(formula)：缺少 tex`);
  } else if (b.kind === 'instance') {
    if (!str(b.code) && !arr(b.rows).length) errors.push(`${where}(instance)：缺少 code 或 rows`);
  }

  return { ok: errors.length === 0, errors, gates };
}

// 校验已解析的 blocks 数组
export function validateBlocks(blocks, opts = {}) {
  const { requireView = true } = opts;
  const list = arr(blocks);
  const errors = [];
  const gates = {
    json_format: true,
    view_required: true,
    svg_root_and_viewbox: true,
    svg_size_limit: true,
    svg_balanced_tags: true,
    svg_forbidden_tags: true,
    svg_step_parity: true,
    svg_text_density: true,
  };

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
  });

  return { ok: errors.length === 0, errors, gates, viewCount: views.length };
}

// 校验完整的模型原始文本输出（覆盖全部 8 项视觉质量门禁）
export function validateAnswer(text, opts = {}) {
  const parsed = parseAnswerObjects(text, { allowRepair: Boolean(opts.allowRepair) });
  if (!parsed.ok) {
    return {
      ok: false,
      objs: parsed.objs,
      error: parsed.error,
      errors: parsed.errors,
      gates: {
        json_format: false,
        view_required: false,
        svg_root_and_viewbox: false,
        svg_size_limit: false,
        svg_balanced_tags: false,
        svg_forbidden_tags: false,
        svg_step_parity: false,
        svg_text_density: false,
      },
      viewCount: 0,
    };
  }
  const res = validateBlocks(parsed.objs, opts);
  return {
    ok: res.ok,
    objs: parsed.objs,
    repaired: Boolean(parsed.repaired),
    error: res.errors[0] || null,
    errors: res.errors,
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
    '- SVG 必须有完整 <svg viewBox="...">…</svg>、体积小于 30KB、标签严格闭合、不使用 <style>/<image>/<foreignObject>/<a>/<script> 或事件属性。\n' +
    '- steps 图的 data-step / data-say 页码必须与 steps 数组长度严格对应。\n' +
    '- 图内用清晰的几何图形与短标签表达结构，不要写成大段纯文字幻灯片。\n' +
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

export function summarizeTelemetry(dir) {
  const file = telemetryFilePath(dir);
  const gates = {};
  for (const g of QUALITY_GATES) gates[g] = { pass: 0, fail: 0, passRate: 1 };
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
  };
  if (!dir || !fs.existsSync(file)) return summary;
  let latencySum = 0;
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  for (const line of lines) {
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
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
