// 定向修图：回答没过视觉校验时，不整段重答，只把出问题的那一块（或缺的那张图）交给模型重写，再拼回原位。
// 已经写好的文字和合格的图原样留着（学习者一直看得到），整段回答也不会因为一张图坏了就丢掉。
// 被 serve.mjs 用；零外部依赖，纯函数 + 一个可注入模型调用的 repairAnswer，方便用假模型测。
import { fixEscapes, validateViewBlock, validateAnswer, formatViewRulesPrompt } from './visual-validator.mjs';

export const DEFAULT_REPAIR_ATTEMPTS = 2;
export const DEFAULT_FALLBACK_ATTEMPTS = 1;
const NEIGHBOR_CHARS = 600;
const ANSWER_CONTEXT_CHARS = 3000;
const QUESTION_CHARS = 1200;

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

// 按大括号切出回答里的每个对象，记下它在原文里的起止位置（和 visual-validator 的 parseAnswerObjects 同一套切法）。
// 返回 { slots: [{ start, end, raw, obj, normalized, parseError, truncated }] }；最后一个没写完的对象也算一个槽（truncated）
export function scanAnswer(text) {
  const src = String(text ?? '');
  const slots = [];
  let depth = 0, start = -1, inStr = false, escp = false;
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
        const raw = src.slice(start, i + 1);
        const p = parseSegment(raw);
        slots.push({ start, end: i + 1, raw, obj: p.obj, normalized: p.normalized, parseError: p.obj ? null : p.error, truncated: false });
        start = -1;
      }
    }
  }
  if (depth > 0 && start >= 0) slots.push({ start, end: src.length, raw: src.slice(start), obj: null, normalized: false, parseError: '这一块没写完（大括号没闭合），回答可能被截断了', truncated: true });
  return { slots };
}

// 一块能不能照原样（让页面的 DOMPurify 清一遍）显示：根元素、viewBox、标签闭合都对，kind 合法
function renderable(obj) {
  if (!obj || obj.t !== 'view') return false;
  const r = validateViewBlock(obj, { where: '' });
  if (r.ok) return true;
  if (r.errors.some((e) => /kind「|不是 view 块|至少需要 2 步|items 至少两样|缺少 tex|缺少 code/.test(e))) return false;
  return r.gates.svg_root_and_viewbox !== false && r.gates.svg_balanced_tags !== false;
}
const viewCheck = (obj, where) => validateViewBlock(obj, { where });

// 把一块的文字取出来当上下文（text 的 md、fold 的标题和内容、图的标题和 alt）
function slotText(s) {
  const o = s && s.obj;
  if (!o) return '';
  if (o.t === 'text') return String(o.md || '');
  if (o.t === 'fold') return String(o.title || '') + '：' + String(o.md || '');
  if (o.t === 'view') return '［图：' + String(o.title || o.kind || '') + (o.alt ? '——' + o.alt : '') + '］';
  return '';
}

const RULES_VIEW = formatViewRulesPrompt();
const OUTPUT_ONE = '只输出一行 JSON（一个完整的 JSON 对象），不要代码块，不要道歉或解释，不要输出别的块。';

// 修一块（坏图，或解析不了 / 没写完的一块）的提示词：只给这一块的原文、具体的错、问题和前后的话
export function buildBlockRepairPrompt({ question = '', before = '', after = '', blockRaw = '', errors = [], kind = 'view', attempt = 1, ordinal = 1 } = {}) {
  const what = kind === 'view' ? '第 ' + ordinal + ' 张图' : '第 ' + ordinal + ' 块';
  return (
    '你在学习页里给学习者讲解。这一问的回答已经写好、正在显示，其中' + what + '没通过格式与视觉校验（第 ' + attempt + ' 次修正）。\n' +
    '只重写这一块，别的文字和图都不要动，也不要重新回答问题。\n\n' +
    (str(question) ? '【学习者的问题】\n' + clip(question, QUESTION_CHARS) + '\n\n' : '') +
    (str(before) ? '【这一块前面的话】\n' + clipHead(before, NEIGHBOR_CHARS) + '\n\n' : '') +
    (str(after) ? '【这一块后面的话】\n' + clip(after, NEIGHBOR_CHARS) + '\n\n' : '') +
    '【原来这一块的原文】\n' + String(blockRaw) + '\n\n' +
    '【没通过的校验】\n' + (errors.length ? errors.map((e, i) => (i + 1) + '. ' + e).join('\n') : '1. 校验未通过') + '\n\n' +
    '要求：\n- ' + OUTPUT_ONE + '\n' +
    (kind === 'view'
      ? '- 还是 {"t":"view",…} 块，保持原来的 kind、title 和画面意思（图讲的东西不变），只改出问题的地方。\n'
      : '- 原来是什么块就还是什么块（text 还是 text，view 还是 view），内容意思不变，只把 JSON 写对、写完整。\n') +
    RULES_VIEW + '\n'
  );
}

// 回答里一张图都没有：只请模型补一张图插进去，不重答
export function buildMissingViewPrompt({ question = '', answerText = '', attempt = 1, errors = [] } = {}) {
  return (
    '你在学习页里给学习者讲解。这一问的回答已经写好、正在显示，但里面一张图都没有（第 ' + attempt + ' 次补图）。\n' +
    '每个回答都要有图：照下面已经写好的回答，补画一张图，插在第一段话后面。只补图，不改文字，也不要重新回答问题。\n\n' +
    (str(question) ? '【学习者的问题】\n' + clip(question, QUESTION_CHARS) + '\n\n' : '') +
    '【已经写好的回答】\n' + clip(answerText, ANSWER_CONTEXT_CHARS) + '\n\n' +
    (errors.length ? '【上一次补的图没通过校验】\n' + errors.map((e, i) => (i + 1) + '. ' + e).join('\n') + '\n\n' : '') +
    '要求：\n- ' + OUTPUT_ONE + '\n' +
    '- 格式：{"t":"view","kind":"draw","title":"图题","alt":"画了什么、用了什么比喻","svg":"<svg viewBox=\'0 0 720 240\'>…</svg>"}；有先后过程或元素多于 4 个时用 kind "steps"（steps 写在 svg 前）。\n' +
    '- 图只画回答里讲到的东西，用回答里的真术语，不复述大段文字。\n' +
    RULES_VIEW + '\n'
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

// 定向修复整段回答。
//   text：模型的原始输出；question：学习者的问题；run(prompt, meta) → Promise<{ text, error }>：调一次模型（不流给页面）。
//   onStatus(s)：告诉页面在修哪张图；maxAttempts：每块最多修几轮（默认 2）。
// 返回 { text, changed, cancelled, repaired, dropped, bestEffort, inserted, fallbackTriggered, calls, rounds, targets, validation, details }
export async function repairAnswer({ text, question = '', run, onStatus = () => {}, maxAttempts = DEFAULT_REPAIR_ATTEMPTS, fallbackAttempts = DEFAULT_FALLBACK_ATTEMPTS, requireView = true, concurrency = 3 } = {}) {
  const src = String(text ?? '');
  const result = { text: src, changed: false, cancelled: false, repaired: 0, dropped: 0, bestEffort: 0, inserted: 0, fallbackTriggered: false, calls: 0, rounds: 0, targets: 0, validation: null, details: [] };
  if (!src.trim()) { result.validation = validateAnswer(src, { requireView }); return result; }

  let { slots } = scanAnswer(src);
  let prose = false;
  // 一行 JSON 都没有、只写了一段话：把这段话当成一个 text 块留着，再补一张图
  if (!slots.length) {
    prose = true;
    const obj = { t: 'text', md: src.trim() };
    slots = [{ start: 0, end: src.length, raw: JSON.stringify(obj), obj, normalized: false, parseError: null, truncated: false, synthetic: true }];
  }

  // 每个出问题的块是一个目标；解析得了但引号没转义的，规范化重写一下就好，不用调模型
  let viewNo = 0;
  const targets = [];
  slots.forEach((s, idx) => {
    if (s.obj && s.obj.t === 'view') viewNo++;
    if (!s.obj) { targets.push({ kind: 'block', idx, ordinal: idx + 1, errors: [s.truncated ? s.parseError : '第 ' + (idx + 1) + ' 个 JSON 对象解析不了（' + s.parseError + '），多半是图里 SVG 的引号没转义'], cur: s.raw, best: null }); return; }
    if (s.normalized) { s.raw = JSON.stringify(s.obj); s.rewritten = true; }
    if (s.obj.t === 'view') {
      const v = viewCheck(s.obj, '第 ' + viewNo + ' 张图');
      if (!v.ok) targets.push({ kind: 'view', idx, ordinal: viewNo, errors: v.errors, cur: JSON.stringify(s.obj), best: { obj: s.obj, errors: v.errors.length, renderable: renderable(s.obj) } });
    }
  });
  const hasView = slots.some((s) => s.obj && s.obj.t === 'view');
  const unparsed = targets.some((t) => t.kind === 'block');
  let missing = requireView && !hasView && !unparsed ? { kind: 'missing', errors: [], best: null, done: false } : null;
  result.targets = targets.length + (missing ? 1 : 0);

  const answerContext = () => slots.filter((s) => !s.dropped).map(slotText).filter(Boolean).join('\n');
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
    const status = open.length
      ? '图有问题，正在修正' + names + '（第 ' + attempt + '/' + maxAttempts + ' 次）'
      : '回答里还没有图，正在补一张图（第 ' + attempt + '/' + maxAttempts + ' 次）';
    onStatus(status);
    const outs = await mapLimit(jobs, concurrency, async (t) => {
      const prompt = t.kind === 'missing'
        ? buildMissingViewPrompt({ question, answerText: answerContext(), attempt, errors: t.lastErrors || [] })
        : buildBlockRepairPrompt({ question, ...neighbors(t.idx), blockRaw: t.cur, errors: t.errors, kind: t.kind === 'view' ? 'view' : 'block', attempt, ordinal: t.ordinal });
      result.calls++;
      let r;
      try { r = await run(prompt, { attempt, target: t.kind, ordinal: t.ordinal || 0, status }); } catch (e) { r = { error: 'upstream_error', message: String(e && e.message || e), text: '' }; }
      return r || { error: 'upstream_error', text: '' };
    });
    if (outs.some((r) => r && r.error === 'cancelled')) { result.cancelled = true; break; }
    jobs.forEach((t, k) => {
      const r = outs[k];
      const wantView = t.kind !== 'block';
      const cand = r && !r.error ? pickCandidate(r.text || '', wantView) : null;
      const where = t.kind === 'missing' ? '补的图' : t.kind === 'view' ? '第 ' + t.ordinal + ' 张图' : '第 ' + t.ordinal + ' 块';
      let errs;
      if (!cand) errs = [r && r.error ? '修图时调模型失败（' + r.error + '）' : where + '：没有输出可解析的 JSON 块'];
      else if (cand.t === 'view') errs = viewCheck(cand, where).errors;
      else errs = str(cand.t) ? [] : [where + '：不是合法的块'];
      if (cand && !errs.length) {
        if (t.kind === 'missing') { t.done = true; t.obj = cand; }
        else { t.fixed = true; t.obj = cand; }
        result.details.push({ target: t.kind, ordinal: t.ordinal || 0, attempt, ok: true });
        return;
      }
      result.details.push({ target: t.kind, ordinal: t.ordinal || 0, attempt, ok: false, errors: errs.slice(0, 5) });
      if (t.kind === 'missing') { t.lastErrors = errs; if (cand && cand.t === 'view' && renderable(cand) && (!t.best || errs.length < t.best.errors)) t.best = { obj: cand, errors: errs.length }; return; }
      // 下一轮接着修这次的输出（如果它至少解析得了），带上它自己的错
      if (cand) {
        t.cur = JSON.stringify(cand);
        t.errors = errs;
        const rr = cand.t === 'view' ? renderable(cand) : str(cand.t);
        if (rr && (!t.best || !t.best.renderable || errs.length < t.best.errors)) t.best = { obj: cand, errors: errs.length, renderable: true };
      } else if (r && !r.error) {
        t.errors = [...errs, ...t.errors].slice(0, 8);
      }
    });
  }

  // 收尾：修好的换上；修不好的，能照原样显示的留着（页面清一遍再画），实在画不了的只去掉这一块
  for (const t of targets) {
    const s = slots[t.idx];
    if (t.fixed) { s.raw = JSON.stringify(t.obj); s.obj = t.obj; s.rewritten = true; result.repaired++; continue; }
    if (t.best && t.best.renderable) {
      s.obj = t.best.obj; s.raw = JSON.stringify(t.best.obj); s.rewritten = true; result.bestEffort++;
      continue;
    }
    s.dropped = true; result.dropped++;
  }
  let insert = null;
  if (missing && (missing.done || missing.best)) {
    insert = missing.done ? missing.obj : missing.best.obj;
    if (missing.done) result.repaired++; else result.bestEffort++;
    result.inserted = 1;
  }

  // 丢块收尾后若剩余有效 view 数为 0（此前因有坏 view 或截断 JSON 跳过了初始 missing 分支），触发受控补图兜底
  const hasRemainingView = slots.some((s) => !s.dropped && s.obj && s.obj.t === 'view');
  const fbMax = Math.max(0, Number(fallbackAttempts) || 0);
  if (requireView && !result.cancelled && !missing && !insert && !hasRemainingView && fbMax > 0) {
    result.fallbackTriggered = true;
    result.targets++;
    const fb = { lastErrors: [], best: null, done: false, obj: null };
    for (let fbAttempt = 1; fbAttempt <= fbMax; fbAttempt++) {
      result.rounds++;
      const status = '修图未通过，正在重新补画一张图（第 ' + fbAttempt + '/' + fbMax + ' 次）';
      onStatus(status);
      const prompt = buildMissingViewPrompt({ question, answerText: answerContext(), attempt: fbAttempt, errors: fb.lastErrors });
      result.calls++;
      let r;
      try { r = await run(prompt, { attempt: fbAttempt, target: 'missing_fallback', ordinal: 0, status }); } catch (e) { r = { error: 'upstream_error', message: String(e && e.message || e), text: '' }; }
      r = r || { error: 'upstream_error', text: '' };
      if (r.error === 'cancelled') { result.cancelled = true; break; }
      const cand = !r.error ? pickCandidate(r.text || '', true) : null;
      const errs = !cand
        ? [r.error ? '修图时调模型失败（' + r.error + '）' : '补的图：没有输出可解析的 JSON 块']
        : viewCheck(cand, '补的图').errors;
      if (cand && !errs.length) {
        fb.done = true;
        fb.obj = cand;
        result.details.push({ target: 'missing_fallback', ordinal: 0, attempt: fbAttempt, ok: true });
        break;
      }
      result.details.push({ target: 'missing_fallback', ordinal: 0, attempt: fbAttempt, ok: false, errors: errs.slice(0, 5) });
      fb.lastErrors = errs;
      if (cand && cand.t === 'view' && renderable(cand) && (!fb.best || errs.length < fb.best.errors)) {
        fb.best = { obj: cand, errors: errs.length };
      }
    }
    if (!result.cancelled && (fb.done || fb.best)) {
      insert = fb.done ? fb.obj : fb.best.obj;
      if (fb.done) result.repaired++; else result.bestEffort++;
      result.inserted = 1;
    }
  }

  const touched = prose ? (insert != null) : (slots.some((s) => s.rewritten || s.dropped) || insert != null);
  if (touched) {
    // 拼回去：没动的块和块之间的原文原样保留，改了的换成新的一行，去掉的留空，补的图插在第一段话后面
    let at = slots.findIndex((s) => !s.dropped && s.obj && (s.obj.t === 'text' || s.obj.t === 'fold'));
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
    result.text = pieces.join('');
    result.changed = result.text !== src;
  }
  result.validation = validateAnswer(result.text, { requireView });
  return result;
}
