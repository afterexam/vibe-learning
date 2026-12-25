// 学习画像里他自己改过的内容。做梦写 learner-profile.json，他改的另放一个文件 learner-edits.json，做梦从来不写它：
// 所以不管后面怎么整理，他改过的、删掉的都不会被改回去。不起服务、不调模型，读写文件在 serve.mjs。
// 他的改动：{ general: 一条, subjects: { 学科名: 一条 } }，一条是 { text, at }（他写的）或 { off: true, at }（删掉了，不再整理）
const str = (v) => (typeof v === 'string' ? v.trim() : '');
export const TEXT_MAX = { general: 3000, subject: 4000 };

const cleanEdit = (e) => (e && typeof e === 'object' ? (e.off === true ? { off: true, at: str(e.at) } : str(e.text) ? { text: str(e.text), at: str(e.at) } : null) : null);
export function cleanEdits(o) {
  const subjects = {};
  for (const [k, v] of Object.entries(o?.subjects && typeof o.subjects === 'object' ? o.subjects : {})) { const e = cleanEdit(v); if (e) subjects[k] = e; }
  return { general: cleanEdit(o?.general), subjects };
}
const subjectsOf = (p) => (p?.subjects && typeof p.subjects === 'object' && !Array.isArray(p.subjects) ? p.subjects : {});

// 合起来看：每段 { name, text, mine, more }。mine 是他自己写的，more 是他改完以后做梦补充的；没改过的只有 text
export function composeProfile(p, edits) {
  const one = (name, text, e) => (e?.off ? null : e ? { name, text: e.text, mine: true, more: str(text) } : str(text) ? { name, text: str(text), mine: false, more: '' } : null);
  const subs = subjectsOf(p);
  const names = [...new Set([...Object.keys(subs), ...Object.keys(edits.subjects)])];
  return {
    general: one('', p?.general, edits.general),
    subjects: names.map((k) => one(k, subs[k], edits.subjects[k])).filter(Boolean),
    off: { general: !!edits.general?.off, subjects: names.filter((k) => edits.subjects[k]?.off) },
  };
}
// 给导师看的一段：他写的在前，补充的在后
export const sectionText = (s) => (s ? s.text + (s.mine ? '（以上是他自己写的，以它为准）' + (s.more ? '\n后来整理时补充的：' + s.more : '') : '') : '');

// 总梦的材料：他改过的段原样给模型看，只让它写补充
export function editsForDream(edits) {
  const row = (k, name) => (e) => '- ' + k + (name ? '「' + name + '」' : '') + '：' + e.text;
  const mine = [edits.general?.text ? row('general', '')(edits.general) : '', ...Object.entries(edits.subjects).filter(([, e]) => e.text).map(([k, e]) => row('学科', k)(e))].filter(Boolean);
  const off = [edits.general?.off ? 'general' : '', ...Object.entries(edits.subjects).filter(([, e]) => e.off).map(([k]) => '学科「' + k + '」')].filter(Boolean);
  return (mine.length ? '\n\n【他自己改过的】（以他写的为准，会原样保留，不要重写。输出里对应的 general 或学科，用同样的学科名，只写他没写到的、新出现的；和他写的重复、矛盾的都不写，没有就写空字符串）\n' + mine.join('\n') : '') +
    (off.length ? '\n\n【他删掉、不要再整理的】' + off.join('、') + '（不要写，也不要换个名字写）' : '');
}
// 做梦写回之前：他删掉的不写；做梦期间他刚改过的，这次写的补充没看过他的新内容，不要。next 就地改
export function keepEdits(next, edits, startedAt) {
  const drop = (e) => !!e && (e.off || Date.parse(e.at) >= Date.parse(startedAt));
  if (drop(edits.general)) next.general = '';
  for (const [k, e] of Object.entries(edits.subjects)) if (drop(e)) delete next.subjects[k];
  if (next.prev && edits.general?.off) next.prev = { ...next.prev, general: '' };
  if (next.prev) next.prev = { ...next.prev, subjects: Object.fromEntries(Object.entries(subjectsOf(next.prev)).filter(([k]) => !edits.subjects[k]?.off)) };
  return next;
}
