// 定向修图：回答没过视觉校验时，不整段重答，只把出问题的那一块（或缺的那张图）交给模型重写，再拼回原位。
// 已经写好的文字和合格的图原样留着（学习者一直看得到），整段回答也不会因为一张图坏了就丢掉。
// 被 serve.mjs 用；零外部依赖，纯函数 + 一个可注入模型调用的 repairAnswer，方便用假模型测。
import { fixEscapes, hasNonFenceResidual, validateViewBlock, validateBlockMath, validateAnswer, MAX_LABEL_UNITS, MAX_LABEL_TOTAL_UNITS, MAX_SAY_UNITS_PER_STEP, SHAPE_RULE } from './visual-validator.mjs';

export const DEFAULT_REPAIR_ATTEMPTS = 2;
const OUTER_PROSE_WARN_CHARS = 80;
const NEIGHBOR_CHARS = 600;
const ANSWER_CONTEXT_CHARS = 2800;
const QUESTION_CHARS = 1200;
const ANCHOR_CHARS = 200;
const BRIEF_CHARS = 600;
const VALID_BLOCK_TYPES = new Set(['text', 'view', 'saved', 'fold']);

const str = (v) => typeof v === 'string' && v.trim().length > 0;
const clip = (s, n) => { const t = String(s ?? '').trim(); return t.length > n ? t.slice(0, n) + '…' : t; };
const clipHead = (s, n) => { const t = String(s ?? '').trim(); return t.length > n ? '…' + t.slice(-n) : t; };

// 模型漏了转义、字符串里直接写了 " 的：串里的 " 后面不是 , } ] : 的，当成内容补上反斜杠（和 template.html 的 fixQuotes 一致）
export function fixQuotes(s) {
  let o = '';
  let inStr = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inStr && c === '\\') { o += c + (s[i + 1] || ''); i++; continue; }
    if (c !== '"') { o += c; continue; }
    if (!inStr) { inStr = true; o += c; continue; }
    let j = i + 1;
    while (j < s.length && /\s/.test(s[j])) j++;
    if (j >= s.length || ',}]:'.includes(s[j])) { inStr = false; o += c; } else o += '\\"';
  }
  return o;
}

// 一段 JSON 原文解析成对象：先原样（补 LaTeX 反斜杠），再补没转义的引号。返回 { obj, normalized, error }
function parseSegment(seg) {
  const tries = [() => JSON.parse(fixEscapes(seg)), () => JSON.parse(seg), () => JSON.parse(fixEscapes(fixQuotes(seg))), () => JSON.parse(fixQuotes(seg))];
  let err = null;
  for (let k = 0; k < tries.length; k++) {
    try {
      const o = tries[k]();
      if (o && typeof o === 'object' && !Array.isArray(o)) return { obj: o, normalized: k >= 2, error: null };
      return { obj: null, normalized: false, error: '不是 JSON 对象' };
    } catch (e) { err = e; }
  }
  return { obj: null, normalized: false, error: String(err && err.message || err).slice(0, 80) };
}

// 判断位置 i 的 '{' 是否位于合法 NDJSON 块边界：文本开头、行首（允许前导空白或 Markdown 代码围栏）或紧邻前一个已闭合 JSON 对象之后
function isBlockBoundary(src, i, lastSlotEnd) {
  if (i === 0) return true;
  if (lastSlotEnd >= 0 && /^[ \t\r\n]*$/.test(src.slice(lastSlotEnd, i))) return true;
  const lineStart = src.lastIndexOf('\n', i - 1) + 1;
  const prefix = src.slice(lineStart, i);
  if (/^[ \t]*$/.test(prefix)) return true;
  if (/^[ \t]*```[a-zA-Z0-9_-]*[ \t]*$/.test(prefix)) return true;
  return false;
}

// 合法 JSON 对象键前缀（如 {"t":、{"md":、{"svg":、{"kind": 等带引号键名）或空对象 {}
const JSON_OBJECT_KEY_PREFIX_RE = /^\{\s*"(?:[^"\\\r\n]|\\.)+"\s*:/;
const EMPTY_JSON_OBJECT_RE = /^\{\s*\}/;
function hasJsonKeyPrefix(s) {
  return JSON_OBJECT_KEY_PREFIX_RE.test(String(s ?? ''));
}
function looksLikeJsonObjectStart(src, i) {
  const head = src.slice(i, i + 512);
  return JSON_OBJECT_KEY_PREFIX_RE.test(head) || EMPTY_JSON_OBJECT_RE.test(head);
}

// 按严格 NDJSON 块边界切出回答里的每个对象，记下它在原文里的起止位置。
// 仅当顶层 '{' 位于合法块边界且内部可解析为 JSON 对象或以带引号键名前缀开头时，才切分为槽位；
// 行内 LaTeX 参数与代码大括号不会被误切为槽位或截断槽位。
// 返回 { slots: [{ start, end, raw, obj, normalized, parseError, truncated, atBoundary }] }
export function scanAnswer(text) {
  const src = String(text ?? '');
  const slots = [];
  let depth = 0, start = -1, inStr = false, escp = false, lastSlotEnd = -1;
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
        if (!isBlockBoundary(src, i, lastSlotEnd) || !looksLikeJsonObjectStart(src, i)) continue;
        start = i;
      }
      depth++;
    } else if (ch === '}' && depth > 0) {
      depth--;
      if (depth === 0) {
        const raw = src.slice(start, i + 1);
        const p = parseSegment(raw);
        if (p.obj || hasJsonKeyPrefix(raw)) {
          slots.push({ start, end: i + 1, raw, obj: p.obj, normalized: p.normalized, parseError: p.obj ? null : p.error, truncated: false, atBoundary: true });
          lastSlotEnd = i + 1;
        }
        start = -1;
      }
    }
  }
  if (depth > 0 && start >= 0) {
    const raw = src.slice(start);
    if (hasJsonKeyPrefix(raw)) {
      slots.push({ start, end: src.length, raw, obj: null, normalized: false, parseError: '这一块没写完（大括号没闭合），回答可能被截断了', truncated: true, atBoundary: true });
    }
  }
  return { slots };
}

// 一块能不能照原样（让页面的 DOMPurify 清一遍）显示：只看图本身画不画得出来（不传 card 窄卡约束），
// 这样窄卡里尺寸超限或 steps 翻页图会先尝试修，修不好时照原样保留而不是直接丢掉。
function renderable(obj) {
  if (!obj || obj.t !== 'view') return false;
  const r = validateViewBlock(obj, { where: '' });
  if (r.ok) return true;
  return r.gates.view_schema !== false && r.gates.svg_root_and_viewbox !== false && r.gates.svg_balanced_tags !== false;
}
const viewCheck = (obj, where, opts = {}) => validateViewBlock(obj, { where, card: !!(opts && opts.card === true) });

// 把一块的文字取出来当上下文（text 的 md、fold 的标题和内容、图的标题和 alt）
function slotText(s) {
  const o = s && s.obj;
  if (!o) return '';
  if (o.t === 'text') return String(o.md || '');
  if (o.t === 'fold') return String(o.title || '') + '：' + String(o.md || '');
  if (o.t === 'view') return '［图：' + String(o.title || o.kind || '') + (o.alt ? '——' + o.alt : '') + '］';
  return '';
}

const RULES_VIEW_SCHEMA_WIDE = '- 仅 draw 与 steps 视图使用 svg 字段；其余 11 类结构化视图（tree/web/flow/compare/cause/analogy/layers/instance/timeline/scale/formula）不使用 svg，必须补齐该类型对应的必填结构化字段（若需画自定义 SVG 请改用 kind: "draw"）。';
const RULES_VIEW_SCHEMA_CARD = '- 侧栏备注卡片仅允许 draw 视图使用 svg 字段（禁用 steps 翻页图）；其余 11 类结构化视图（tree/web/flow/compare/cause/analogy/layers/instance/timeline/scale/formula）不使用 svg，必须补齐该类型对应的必填结构化字段（若需画自定义 SVG 请改用 kind: "draw"）。';
const RULES_VIEW_COMMON = [
  '- svg 是完整的 `<svg viewBox=\'0 0 宽 高\'>…</svg>`（写 viewBox，不写 width/height），体积小于 30KB，所有标签严格闭合。',
  '- 不用 `<style>`、`<script>`、`<image>`、`<foreignObject>`、`<a>`、外部链接和 onclick 之类的事件属性；带文字图形必须用语义色变量写在 style 里，严禁硬编码色值（hex/rgb/rgba）、color-mix(...) 或渐变（url(#...)）填充；推荐底色为 var(--paper)/var(--sheet)/var(--code-bg)/var(--accent-soft)/var(--ok-soft) 配 var(--ink)，fill:var(--marker) 必须配 fill:var(--marker-ink)，fill:var(--accent) 必须配 fill:var(--accent-ink)，且 var(--marker-ink) 与 var(--accent-ink) 仅限用于对应的实心 --marker/--accent 底框内，严禁用于 --paper/--sheet/其他浅色底框或裸画布文字；--r-causes/--ok/--r-contrast/--err 仅限描边、箭头或文字本身，不可作实心文字框底色。',
  `- 用位置、包含、箭头和颜色表达结构：不用平铺的文字卡片，补充关系连线（line/polyline/path）、非矩形图元（circle/ellipse/polygon）或清晰的嵌套包含结构；每个标签 \`<text>\` 不超过 ${MAX_LABEL_UNITS} 字（汉字逐字计、英文按词计），整图标签合计不超过 ${MAX_LABEL_TOTAL_UNITS} 字，不写成文字幻灯片。`,
  '- 文字排版：位于 `<rect>` 等容器中心放置的标签必须显式写 `text-anchor="middle"`（默认 `start`，漏写会偏右溢出）；多行使用 `<tspan dy="...">` 换行时必须显式写 `x`，与首行对齐；同一步可见的文本行严禁重叠，行距不低于 `1.5 * fontSize` 或左右错开。',
  '- ' + SHAPE_RULE,
];
const RULES_VIEW_STEPS = [
  `- steps 图的话：写在 steps[].md，或按「话写在图里」每页一句短话包在 \`<g data-say>\` 里（每页不超过 ${MAX_SAY_UNITS_PER_STEP} 字），不堆段落。`,
  '- steps 图：steps 数组 2–7 步，每步有 md（或 say）；data-step 与 data-say 仅允许用于 kind: "steps" 视图（静态 draw 视图禁止使用），svg 里的 data-step 写成「2」或「2-3」，data-say 写正整数页码，页码都在 1 到 steps 步数之间。',
];
const RULES_VIEW_CARD = [
  '- 侧栏备注卡片（300px 窄卡）：使用 kind: "draw" 精简小图，viewBox 宽 300（如 `viewBox=\'0 0 300 180\'`），高度不超过 200，四周留至少 10 安全边距，字号不低于 13，元素不超过 4 样，禁用 steps 翻页图。',
];
const RULES_VIEW_FORMULA = '- 公式写 `$…$`，JSON 里反斜杠写两个（`\\\\`），公式内的 `%` 必须转义为 `\\%`；SVG `<text>` 数学式中的 `<` 必须写成 `&lt;`（如 `$0 &lt; p &lt; 1$`），且不要把单个公式拆分在多个 `<tspan>` 中；`formula` 视图的 `parts[].sym` 仅写纯 LaTeX（需要解释多个符号请分条写）；字符串里的双引号要转义（svg 属性用单引号最省事）。';
const viewRules = (isCard) => (isCard
  ? [RULES_VIEW_SCHEMA_CARD, ...RULES_VIEW_COMMON, ...RULES_VIEW_CARD, RULES_VIEW_FORMULA]
  : [RULES_VIEW_SCHEMA_WIDE, ...RULES_VIEW_COMMON, ...RULES_VIEW_STEPS, RULES_VIEW_FORMULA]).join('\n');
const OUTPUT_ONE = '只输出一行 JSON（一个完整的 JSON 对象），不要代码块，不要道歉或解释，不要输出别的块。';

function formatRepairContext(context) {
  if (!context || typeof context !== 'object') return '';
  const parts = [];
  if (context.card === true) {
    parts.push('【展示场景：侧栏备注卡片（300px 窄卡）】\n必须使用 300px 宽画布（viewBox=\'0 0 300 180\'，高度不超过 200），元素不超过 4 样，禁用 steps 翻页图。');
  }
  const anchorRaw = context.anchor && typeof context.anchor.text === 'string'
    ? context.anchor.text.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()
    : '';
  if (anchorRaw) {
    parts.push('【划词锚点（学习者选中的原文）】\n' + clip(anchorRaw, ANCHOR_CHARS));
  }
  if (context.retell) {
    parts.push('【复述检验场景】\n学习者正在用自己的话复述模型。配图须遵循双图模型对比规范：第一张画他讲的模型（讲错处用红色 var(--r-contrast) 标出，漏掉处画虚线空框），第二张在他那张基础上改出正确模型（改动处用黄色 var(--marker) 或主色 var(--accent) 点出）；若全讲对则只画一张。');
  }
  if (context.detailMode === true && context.card !== true && !context.retell) {
    parts.push('【深度细说模式（图简文详）】\n学习者明确要求细说或展开案例。必须保持 SVG 图内标签与 `<g data-say>` 简短清晰，将原本超长的详细讲解与案例步骤迁移到 `steps[].md`（图外 `.st-frame`），禁止直接删减或丢弃关键案例细节。');
  }
  if (str(context.brief)) {
    parts.push('【主题底稿（画面约定与背景）】\n' + clip(context.brief, BRIEF_CHARS));
  }
  return parts.length ? parts.join('\n\n') + '\n\n' : '';
}

// 从未解析的受损块原文前缀推断预期块类型
export function inferExpectedBlockType(raw) {
  const head = String(raw ?? '').trim().slice(0, 400);
  const m = /"t"\s*:\s*"([a-z]+)"/.exec(head);
  if (m && VALID_BLOCK_TYPES.has(m[1])) return m[1];
  if (/"svg"\s*:\s*"<svg/i.test(head)) return 'view';
  return null;
}

function validateNonViewBlock(cand, where) {
  if (!cand || typeof cand !== 'object' || !str(cand.t) || !VALID_BLOCK_TYPES.has(cand.t)) {
    return [where + '：块类型 ' + JSON.stringify(cand && cand.t != null ? cand.t : null) + ' 不在合法白名单（text/view/saved/fold）内'];
  }
  if (cand.t === 'text') {
    if (!str(cand.md)) return [where + '：text 块缺少非空 md 字段'];
    return validateBlockMath(cand, { where }).errors;
  }
  if (cand.t === 'saved') return str(cand.path) ? [] : [where + '：saved 块缺少非空 path 字段'];
  if (cand.t === 'fold') {
    if (!str(cand.title) || !str(cand.md)) return [where + '：fold 块缺少非空 title 或 md 字段'];
    return validateBlockMath(cand, { where }).errors;
  }
  return [];
}

// 修一块（坏图，或解析不了 / 没写完的一块）的提示词：只给这一块的原文、具体的错、问题和前后的话
export function buildBlockRepairPrompt({ question = '', before = '', after = '', blockRaw = '', errors = [], kind = 'view', attempt = 1, ordinal = 1, context = null } = {}) {
  const isCard = !!(context && context.card === true);
  const isDetail = !!(context && context.detailMode === true && !isCard && !context.retell);
  const ctxBlock = formatRepairContext(context);
  const what = kind === 'view' ? '第 ' + ordinal + ' 张图' : '第 ' + ordinal + ' 块';
  return (
    '你在学习页里给学习者讲解。这一问的回答已经写好、正在显示，其中' + what + '没通过格式与视觉校验（第 ' + attempt + ' 次修正）。\n' +
    '只重写这一块，别的文字和图都不要动，也不要重新回答问题。\n\n' +
    (str(question) ? '【学习者的问题】\n' + clip(question, QUESTION_CHARS) + '\n\n' : '') +
    ctxBlock +
    (str(before) ? '【这一块前面的话】\n' + clipHead(before, NEIGHBOR_CHARS) + '\n\n' : '') +
    (str(after) ? '【这一块后面的话】\n' + clip(after, NEIGHBOR_CHARS) + '\n\n' : '') +
    '【原来这一块的原文】\n' + String(blockRaw) + '\n\n' +
    '【没通过的校验】\n' + (errors.length ? errors.map((e, i) => (i + 1) + '. ' + e).join('\n') : '1. 校验未通过') + '\n\n' +
    '要求：\n- ' + OUTPUT_ONE + '\n' +
    (kind === 'view'
      ? '- 还是 {"t":"view",…} 块，保持原来的 kind、title 和画面意思（图讲的东西不变），只改出问题的地方。\n'
      : '- 原来是什么块就还是什么块（text 还是 text，fold 还是 fold，view 还是 view），内容意思不变，只把 JSON 与 LaTeX 数学公式写对、写完整。\n') +
    (isDetail && kind === 'view'
      ? `- 深度细说修复原则：若因图内标签或 \`data-say\` 旁白超长未通过校验，请精简图内标签与 \`<g data-say>\`（每页 ≤${MAX_SAY_UNITS_PER_STEP} 字），并将详细讲解移至 \`steps[].md\`、保留案例细节，禁止直接删除关键步骤。\n`
      : '') +
    viewRules(isCard) + '\n'
  );
}

// 回答里一张图都没有：只请模型补一张图插进去，不重答
export function buildMissingViewPrompt({ question = '', answerText = '', attempt = 1, errors = [], context = null } = {}) {
  const isCard = !!(context && context.card === true);
  const ctxBlock = formatRepairContext(context);
  const answerBudget = Math.max(1200, ANSWER_CONTEXT_CHARS - ctxBlock.length);
  const formatLine = isCard
    ? '- 格式：{"t":"view","kind":"draw","title":"图题","alt":"画了什么、用了什么比喻","svg":"<svg viewBox=\'0 0 300 180\'>…</svg>"}；侧栏 300px 窄卡高度不超过 200、元素不超过 4 样，禁用 kind "steps" 翻页图。\n'
    : '- 格式：{"t":"view","kind":"draw","title":"图题","alt":"画了什么、用了什么比喻","svg":"<svg viewBox=\'0 0 720 240\'>…</svg>"}；有先后过程或元素多于 4 个时用 kind "steps"（steps 写在 svg 前）。\n';
  return (
    '你在学习页里给学习者讲解。这一问的回答已经写好、正在显示，但里面一张图都没有（第 ' + attempt + ' 次补图）。\n' +
    '每个回答都要有图：照下面已经写好的回答，补画一张图，插在第一段话后面。只补图，不改文字，也不要重新回答问题。\n\n' +
    (str(question) ? '【学习者的问题】\n' + clip(question, QUESTION_CHARS) + '\n\n' : '') +
    ctxBlock +
    '【已经写好的回答】\n' + clip(answerText, answerBudget) + '\n\n' +
    (errors.length ? '【上一次补的图没通过校验】\n' + errors.map((e, i) => (i + 1) + '. ' + e).join('\n') + '\n\n' : '') +
    '要求：\n- ' + OUTPUT_ONE + '\n' +
    formatLine +
    '- 图只画回答里讲到的东西，用回答里的真术语，不复述大段文字。\n' +
    viewRules(isCard) + '\n'
  );
}

// 从修图模型的输出里取出那一块：要图的取第一个 view，要别的取第一个对象
function pickCandidate(out, wantView) {
  const { slots } = scanAnswer(out);
  for (const s of slots) {
    if (!s.obj) continue;
    if (wantView && s.obj.t !== 'view') continue;
    return s.obj;
  }
  return null;
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); } };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

const FENCE_LINE_RE = /^[ \t]*```[a-zA-Z0-9_-]*[ \t]*$/;

// 检查首槽位前、相邻槽位间与末槽位后是否存在非空白残余文本，并统计被剥离的有效字符数
function inspectOuterResidual(src, slots) {
  if (!slots.length) return { hasResidual: false, residualChars: 0 };
  let hasResidual = false;
  let residualChars = 0;
  let cursor = 0;
  const check = (seg) => {
    if (!hasNonFenceResidual(seg)) return;
    hasResidual = true;
    residualChars += seg.split(/\r?\n/).filter((line) => !FENCE_LINE_RE.test(line)).join('').trim().length;
  };
  for (const s of slots) {
    check(src.slice(cursor, s.start));
    cursor = s.end;
  }
  check(src.slice(cursor));
  return { hasResidual, residualChars };
}

// 拼回最终回答：需要清理块外残余文本时，仅将未丢弃的槽位规范化为单行 JSON 并用换行连接；
// 否则原样保留未改动块与块间文本，仅替换修改块、去掉丢弃块，并将补的图插在第一段话后面。
function assembleAnswer(src, slots, insert, { prose, stripOuterResidual }) {
  const at = slots.findIndex((s) => !s.dropped && s.obj && (s.obj.t === 'text' || s.obj.t === 'fold'));
  if (stripOuterResidual) {
    const lines = [];
    if (insert && at < 0) lines.push(JSON.stringify(insert));
    slots.forEach((s, idx) => {
      if (!s.dropped) lines.push(s.obj ? JSON.stringify(s.obj) : s.raw);
      if (insert && idx === at) lines.push(JSON.stringify(insert));
    });
    return lines.join('\n');
  }
  const pieces = [];
  let cursor = 0;
  if (insert && at < 0) pieces.push(JSON.stringify(insert) + '\n');
  slots.forEach((s, idx) => {
    if (!s.synthetic) pieces.push(src.slice(cursor, s.start));
    cursor = s.end;
    if (!s.dropped) pieces.push(s.raw);
    else { const m = /^[ \t]*\r?\n/.exec(src.slice(s.end)); if (m) cursor += m[0].length; } // 去掉的块连它那一行的换行一起去掉
    if (insert && idx === at) pieces.push('\n' + JSON.stringify(insert));
  });
  if (!prose) pieces.push(src.slice(cursor));
  return pieces.join('');
}

// 定向修复整段回答。
//   text：模型的原始输出；question：学习者的问题；run(prompt, meta) → Promise<{ text, error }>：调一次模型（不流给页面）。
//   onStatus(s)：告诉页面在修哪张图；maxAttempts：每块最多修几轮（默认 2）。
// 返回 { text, changed, cancelled, repaired, dropped, bestEffort, inserted, strippedOuterChars, calls, rounds, targets, validation, details }
export async function repairAnswer({ text, question = '', context = null, run, onStatus = () => {}, maxAttempts = DEFAULT_REPAIR_ATTEMPTS, requireView = true, concurrency = 3 } = {}) {
  const src = String(text ?? '');
  const isCard = !!(context && context.card === true);
  const validateOpts = { card: isCard };
  const result = { text: src, changed: false, cancelled: false, repaired: 0, dropped: 0, bestEffort: 0, inserted: 0, strippedOuterChars: 0, calls: 0, rounds: 0, targets: 0, validation: null, details: [] };
  if (!src.trim()) { result.validation = validateAnswer(src, { requireView, card: isCard }); return result; }

  let { slots } = scanAnswer(src);
  let prose = false;
  // 一行 JSON 都没有、只写了一段话：把这段话当成一个 text 块留着，再补一张图
  if (!slots.length) {
    prose = true;
    const obj = { t: 'text', md: src.trim() };
    slots = [{ start: 0, end: src.length, raw: JSON.stringify(obj), obj, normalized: false, parseError: null, truncated: false, synthetic: true }];
  }
  const outer = prose ? { hasResidual: false, residualChars: 0 } : inspectOuterResidual(src, slots);
  const stripOuterResidual = outer.hasResidual;

  // 每个出问题的块是一个目标；解析得了但引号没转义的，规范化重写一下就好，不用调模型
  let viewNo = 0;
  let validViewCount = 0;
  const targets = [];
  slots.forEach((s, idx) => {
    if (s.obj && s.obj.t === 'view') viewNo++;
    if (!s.obj) {
      const expectedType = inferExpectedBlockType(s.raw);
      targets.push({ kind: 'block', idx, ordinal: idx + 1, expectedType, wantView: false, errors: [s.truncated ? s.parseError : '第 ' + (idx + 1) + ' 个 JSON 对象解析不了（' + s.parseError + '），多半是图里 SVG 的引号没转义'], cur: s.raw, best: null });
      return;
    }
    if (s.normalized) { s.raw = JSON.stringify(s.obj); s.rewritten = true; }
    if (s.obj.t === 'view') {
      const v = viewCheck(s.obj, '第 ' + viewNo + ' 张图', validateOpts);
      if (v.ok) validViewCount++;
      else targets.push({ kind: 'view', idx, ordinal: viewNo, expectedType: 'view', wantView: true, errors: v.errors, cur: JSON.stringify(s.obj), best: { obj: s.obj, errors: v.errors.length, renderable: renderable(s.obj) } });
    } else if (s.obj.t === 'text' || s.obj.t === 'fold') {
      const mr = validateBlockMath(s.obj, { where: '第 ' + (idx + 1) + ' 块' });
      if (!mr.ok) {
        targets.push({ kind: 'block', idx, ordinal: idx + 1, expectedType: s.obj.t, wantView: false, errors: mr.errors, cur: JSON.stringify(s.obj), best: { obj: s.obj, errors: mr.errors.length, renderable: true } });
      }
    }
  });
  for (const t of targets) {
    if (t.kind === 'block' && !t.best) {
      t.wantView = t.expectedType === 'view' || (requireView && validViewCount === 0 && t.expectedType !== 'text' && t.expectedType !== 'fold');
    }
  }
  const hasView = slots.some((s) => s.obj && s.obj.t === 'view');
  const hasUnparsedView = targets.some((t) => t.kind === 'block' && t.wantView);
  let missing = requireView && !hasView && !hasUnparsedView ? { kind: 'missing', wantView: true, errors: [], best: null, done: false } : null;
  result.targets = targets.length + (missing ? 1 : 0);

  const answerContext = () => slots.map(slotText).filter(Boolean).join('\n');
  const neighbors = (idx) => {
    let before = '', after = '';
    for (let k = idx - 1; k >= 0 && !before; k--) before = slotText(slots[k]);
    for (let k = idx + 1; k < slots.length && !after; k++) after = slotText(slots[k]);
    return { before, after };
  };

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const open = targets.filter((t) => !t.fixed);
    const jobs = [...open, ...(missing && !missing.done ? [missing] : [])];
    if (!jobs.length) break;
    result.rounds = attempt;
    const names = open.map((t) => (t.kind === 'view' ? '第 ' + t.ordinal + ' 张图' : '第 ' + t.ordinal + ' 块')).join('、');
    const hasViewTarget = open.some((t) => t.kind === 'view' || t.wantView);
    const status = open.length
      ? (hasViewTarget ? '图有问题，正在修正' : '公式或格式有问题，正在修正') + names + '（第 ' + attempt + '/' + maxAttempts + ' 次）'
      : '回答里还没有图，正在补一张图（第 ' + attempt + '/' + maxAttempts + ' 次）';
    onStatus(status);
    const outs = await mapLimit(jobs, concurrency, async (t) => {
      const prompt = t.kind === 'missing'
        ? buildMissingViewPrompt({ question, answerText: answerContext(), attempt, errors: t.lastErrors || [], context })
        : buildBlockRepairPrompt({ question, ...neighbors(t.idx), blockRaw: t.cur, errors: t.errors, kind: t.wantView ? 'view' : 'block', attempt, ordinal: t.ordinal, context });
      result.calls++;
      let r;
      try { r = await run(prompt, { attempt, target: t.kind, ordinal: t.ordinal || 0, status }); } catch (e) { r = { error: 'upstream_error', message: String(e && e.message || e), text: '' }; }
      return r || { error: 'upstream_error', text: '' };
    });
    if (outs.some((r) => r && r.error === 'cancelled')) { result.cancelled = true; break; }
    jobs.forEach((t, k) => {
      const r = outs[k];
      const wantView = !!t.wantView;
      const cand = r && !r.error ? pickCandidate(r.text || '', wantView) : null;
      const where = t.kind === 'missing' ? '补的图' : t.kind === 'view' ? '第 ' + t.ordinal + ' 张图' : '第 ' + t.ordinal + ' 块';
      let errs;
      if (!cand) {
        errs = [r && r.error
          ? '修图时调模型失败（' + r.error + '）'
          : (wantView ? where + '：没有输出合法的 {"t":"view",…} 图块' : where + '：没有输出可解析的 JSON 块')];
      } else if (wantView) {
        errs = cand.t === 'view' ? viewCheck(cand, where, validateOpts).errors : [where + '：必须输出 {"t":"view",…} 图块'];
      } else if (cand.t === 'view') {
        errs = viewCheck(cand, where, validateOpts).errors;
      } else {
        errs = validateNonViewBlock(cand, where);
      }
      if (cand && !errs.length) {
        if (t.kind === 'missing') { t.done = true; t.obj = cand; }
        else { t.fixed = true; t.obj = cand; }
        result.details.push({ target: t.kind, ordinal: t.ordinal || 0, attempt, ok: true });
        return;
      }
      result.details.push({ target: t.kind, ordinal: t.ordinal || 0, attempt, ok: false, errors: errs.slice(0, 5) });
      if (t.kind === 'missing') { t.lastErrors = errs; if (cand && cand.t === 'view' && renderable(cand) && (!t.best || errs.length < t.best.errors)) t.best = { obj: cand, errors: errs.length }; return; }
      // 下一轮接着修这次的输出（仅当候选块类型合法时才替换 cur，避免非法块覆盖受损原文）
      if (cand && VALID_BLOCK_TYPES.has(cand.t) && (!wantView || cand.t === 'view')) {
        t.cur = JSON.stringify(cand);
        t.errors = errs;
        const rr = cand.t === 'view'
          ? renderable(cand)
          : (cand.t === 'text' && str(cand.md)) || (cand.t === 'fold' && str(cand.title) && str(cand.md));
        if (rr && (!t.best || !t.best.renderable || errs.length < t.best.errors)) t.best = { obj: cand, errors: errs.length, renderable: true };
      } else if (r && !r.error) {
        t.errors = [...errs, ...t.errors].slice(0, 8);
      }
    });
  }

  // 收尾：修好的换上；修不好的，能照原样显示的留着（页面清一遍再画），实在画不了的只去掉合法 NDJSON 块槽位
  for (const t of targets) {
    const s = slots[t.idx];
    const safeBlockSlot = s.synthetic || (s.atBoundary !== false && (s.obj != null || hasJsonKeyPrefix(s.raw)));
    if (t.fixed) {
      if (!safeBlockSlot) continue;
      s.raw = JSON.stringify(t.obj); s.obj = t.obj; s.rewritten = true; result.repaired++; continue;
    }
    if (t.best && t.best.renderable) {
      if (!safeBlockSlot) continue;
      s.obj = t.best.obj; s.raw = JSON.stringify(t.best.obj); s.rewritten = true; result.bestEffort++;
      continue;
    }
    if (!safeBlockSlot) continue;
    s.dropped = true; result.dropped++;
  }
  let insert = null;
  if (missing && (missing.done || missing.best)) {
    insert = missing.done ? missing.obj : missing.best.obj;
    if (missing.done) result.repaired++; else result.bestEffort++;
    result.inserted = 1;
  }

  const touched = slots.some((s) => s.rewritten || s.dropped) || insert != null || stripOuterResidual;
  if (touched) {
    result.text = assembleAnswer(src, slots, insert, { prose, stripOuterResidual });
    result.changed = result.text !== src;
    if (stripOuterResidual) {
      result.strippedOuterChars = outer.residualChars;
      const hasTextSlot = slots.some((s) => !s.dropped && s.obj && (s.obj.t === 'text' || s.obj.t === 'fold'));
      if (!hasTextSlot && outer.residualChars > OUTER_PROSE_WARN_CHARS) {
        result.details.push({ target: 'outer_prose', ok: true, strippedChars: outer.residualChars, noTextSlot: true });
      }
    }
  }
  result.validation = validateAnswer(result.text, { requireView, card: isCard });
  return result;
}
