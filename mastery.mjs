// 他到底懂没懂：做梦（serve.mjs）用的纯函数，不起服务、不调模型。
// 两件事：把提问里看得出的信号（选中追问、反复问、复述、赞踩）写成材料里的说明；管每个项目的知识点清单 topic.dream.points。
// 三档：讲过、大概懂、已掌握。平时怎么问，最多说明「大概懂」；「已掌握」要他自己复述讲对过，这一条由代码把关，不只靠提示词。
import fs from 'node:fs';
import path from 'node:path';
import { FEEDBACK_FILE } from './feedback.mjs';

export const LEVELS = ['讲过', '大概懂', '已掌握'];
const RETELLS = ['对', '偏', '没讲完'];
const POINTS_MAX = 80; // 一个项目最多记几个点；满了先扔最早的、没有任何信号的「讲过」
const QA_MAX = 12; // 一个点最多记几个依据

const one = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
const short = (s, n) => { const t = one(s, n + 1); return t.length > n ? t.slice(0, n) + '…' : t; };
const day = (ms) => { const d = new Date(ms); return Number.isFinite(d.getTime()) ? d.toISOString().slice(0, 10) : ''; };

// 这个项目里每个回答最后那一票：问答 id -> { vote, reason, ts }。取消了的不算；原因只跟着它自己那一票
export async function readReactions(root, slug) {
  const out = new Map();
  let text = '';
  try { text = await fs.promises.readFile(path.join(root, FEEDBACK_FILE), 'utf8'); } catch { return out; }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let r = null;
    try { r = JSON.parse(line); } catch { continue; }
    if (!r || r.slug !== slug || typeof r.answerId !== 'string') continue;
    if (r.vote !== 'up' && r.vote !== 'down') { out.delete(r.answerId); continue; }
    const old = out.get(r.answerId);
    out.set(r.answerId, { vote: r.vote, reason: one(r.reason, 200) || (old?.vote === r.vote ? old.reason : ''), ts: Date.parse(r.ts) || 0 });
  }
  return out;
}

// 每个问答是怎么问出来的：问答 id -> { kind, of, ofQ, text, n }。qas 从早到晚：{ id, q, thread, anchor, retell }
// kind：retell 复述页第一句，retold 复述页里后来说的，note 选中一段来问，more 接着追问同一段，空是平常问的。n 是这一页里的第几句
export function askSignals(qas) {
  const byId = new Map(qas.map((q) => [q.id, q]));
  const heads = new Map(); // 页 -> 带 anchor 或 retell 的那个问答
  for (const q of qas) if (q.thread && (q.anchor || q.retell) && !heads.has(q.thread)) heads.set(q.thread, q);
  const count = new Map();
  const out = new Map();
  for (const q of qas) {
    const head = q.thread ? heads.get(q.thread) : null;
    const n = (count.get(q.thread || '') || 0) + 1;
    count.set(q.thread || '', n);
    if (!head) { out.set(q.id, { kind: '', n }); continue; }
    const of = String((head.retell || head.anchor).qa ?? '');
    out.set(q.id, {
      kind: head.retell ? (q.id === head.id ? 'retell' : 'retold') : q.id === head.id ? 'note' : 'more',
      of, ofQ: short(byId.get(of)?.q, 40), text: head.retell ? '' : short(head.anchor.text, 80), point: head.retell ? short(head.retell.name, 40) : '', asked: !!(head.retell && q.asked), reveal: !!(head.retell && q.q === '直接对答案'), n,
    });
  }
  return out;
}
const inRetell = (sig) => sig?.kind === 'retell' || sig?.kind === 'retold';

// 写在材料里问答标题后面的说明
export function signalNote(sig, react) {
  const of = sig?.of ? '问答 ' + sig.of + (sig.ofQ ? '「' + sig.ofQ + '」' : '') : '';
  const out = [];
  if (sig?.kind === 'retell') out.push('他在复述' + (sig.point ? '「' + sig.point + '」' : '') + (of ? '：' + of : ''));
  else if (sig?.kind === 'retold') out.push('在复述页里接着说的，可能又讲了一遍，也可能是在问' + (of ? '：' + of : ''));
  else if (sig?.kind === 'note') out.push('他在' + of + '的回答里选中「' + sig.text + '」来问');
  else if (sig?.kind === 'more') out.push('接着追问选中的「' + sig.text + '」，第 ' + sig.n + ' 次');
  if (sig?.reveal) out.push('他没接着讲，点了「直接对答案」');
  if (sig?.asked) out.push('导师这次只追问，还没对答案');
  if (react) out.push(reactText(react));
  return out.map((x) => '（' + x + '）').join('');
}
const reactText = (r) => '他点了' + (r.vote === 'down' ? '踩' : '赞') + (r.reason ? '，原因：' + r.reason : '');

// 以前读过的问答，只列问题：看得出同一个点是不是隔几天又问。最近的优先，按先后排
export function askedBefore(qas, sigs, max = 3000) {
  const out = [];
  let total = 0;
  for (let i = qas.length - 1; i >= 0; i--) {
    const q = qas[i];
    const line = '- ' + q.id + '（' + day(q.at) + '）' + short(q.q, 50) + (inRetell(sigs.get(q.id)) ? '（复述）' : sigs.get(q.id)?.kind ? '（选中「' + short(sigs.get(q.id).text, 20) + '」问的）' : '');
    if (total + line.length > max) break;
    total += line.length + 1;
    out.unshift(line);
  }
  return out.join('\n');
}
// 上次做梦以后，他对以前的回答点的赞踩
export function reactedSince(qas, reacts, since) {
  return qas.filter((q) => reacts.get(q.id)?.ts > since).map((q) => '- 问答 ' + q.id + '「' + short(q.q, 50) + '」：' + reactText(reacts.get(q.id))).join('\n');
}

const keyOf = (name) => one(name, 40).toLowerCase().replace(/[\s「」“”"'`*]/g, '');
// 把模型写的变化并进清单：没提到的原样留着。known 是读过的问答 id 的 Set，sigs 见 askSignals，times 是问答 id -> 时间
// 返回 { points, lowered }：lowered 是写了「已掌握」、但拿不出复述讲对的依据，改成「大概懂」的个数
export function mergePoints(old, changes, { known, sigs, times }) {
  const points = (Array.isArray(old) ? old : []).filter((p) => p && typeof p === 'object' && one(p.name, 40)).map((p) => ({ ...p }));
  let lowered = 0;
  let seq = points.reduce((m, p) => Math.max(m, Number(/^p(\d+)$/.exec(p.id)?.[1]) || 0), 0);
  for (const c of Array.isArray(changes) ? changes : []) {
    if (!c || typeof c !== 'object') continue;
    const name = one(c.name, 40);
    let p = points.find((x) => c.id && x.id === c.id) || (name && points.find((x) => keyOf(x.name) === keyOf(name)));
    if (p?.gone) continue; // 他删掉的，不再写回来
    if (!p) {
      if (!name) continue;
      p = { id: 'p' + ++seq, name, level: LEVELS[0], qa: [] };
      points.push(p);
    }
    const ids = (Array.isArray(c.qa) ? c.qa : []).filter((id) => typeof id === 'string' && known.has(id));
    p.qa = [...new Set([...(Array.isArray(p.qa) ? p.qa : []), ...ids])].sort((a, b) => (times.get(a) || 0) - (times.get(b) || 0));
    // 复述的依据别被挤掉
    while (p.qa.length > QA_MAX) p.qa.splice(Math.max(0, p.qa.findIndex((id) => !inRetell(sigs.get(id)))), 1);
    if (name && !p.mine) p.name = name;
    const retold = p.qa.some((id) => inRetell(sigs.get(id)));
    if (!retold) delete p.retell;
    else if (RETELLS.includes(c.retell)) p.retell = c.retell;
    let level = LEVELS.includes(c.level) ? c.level : p.level;
    // 他自己定过档的不改。只有一种例外：定完以后他又复述，而且讲对了，那是他自己又证明了一次
    if (p.mine) {
      if (level === '已掌握' && c.retell === '对' && ids.some((id) => inRetell(sigs.get(id)) && (times.get(id) || 0) > (Date.parse(p.mine) || 0))) delete p.mine;
      else level = p.level;
    } else if (level === '已掌握' && p.retell !== '对') { level = '大概懂'; lowered++; }
    p.level = level;
    if (typeof c.why === 'string') p.why = one(c.why, 120);
    if (typeof c.stuck === 'string' || level === '已掌握') { const s = p.mine && level === '已掌握' ? '' : one(c.stuck, 120); if (s) p.stuck = s; else delete p.stuck; }
    // 误区：他以为对、其实错的说法。记到他哪次讲对为止
    if (level === '已掌握' || (c.retell === '对' && !one(c.myth, 160))) delete p.myth;
    else if (typeof c.myth === 'string') { const m = one(c.myth, 160); if (m) p.myth = m; else delete p.myth; }
    const signs = new Set(Array.isArray(p.signs) ? p.signs : []);
    if (retold) signs.add('复述');
    if (p.qa.some((id) => ['note', 'more'].includes(sigs.get(id)?.kind))) signs.add('选中追问');
    if (c.again === true && p.qa.length > 1) signs.add('反复问');
    p.signs = [...signs];
    const at = Math.max(0, ...p.qa.map((id) => times.get(id) || 0));
    if (at) p.at = new Date(at).toISOString();
  }
  while (points.filter((p) => !p.gone).length > POINTS_MAX) {
    const plain = points.map((p, i) => ({ p, i })).filter((x) => !x.p.gone).sort((a, b) => (a.p.mine ? 1 : 0) - (b.p.mine ? 1 : 0) || (a.p.signs?.length ? 1 : 0) - (b.p.signs?.length ? 1 : 0) || LEVELS.indexOf(a.p.level) - LEVELS.indexOf(b.p.level) || String(a.p.at || '').localeCompare(String(b.p.at || '')));
    points.splice(plain[0].i, 1);
  }
  return { points, lowered };
}

// 隔几天可以邀请他讲一讲的点：上次讲偏了、没讲完的；或者停在「大概懂」、又反复问过或选中追问过的。
// 没有这些信号的不邀请：没去复述多半是简单或者不要紧。每个点只邀请一次，由页面照问答里的记录去掉邀请过的
const INVITE_AFTER_MS = 3 * 24 * 3600 * 1000;
export function invitesFor(points, now = Date.now()) {
  const off = (p) => (p.retell === '偏' || p.retell === '没讲完' ? 1 : 0);
  return list(points)
    .filter((p) => p.level !== '已掌握' && !p.mine && (off(p) || (p.level === '大概懂' && p.signs?.some((x) => x === '反复问' || x === '选中追问'))))
    .filter((p) => p.qa?.length && now - (Date.parse(p.at) || now) >= INVITE_AFTER_MS)
    .sort((a, b) => off(b) - off(a) || String(b.at).localeCompare(String(a.at)))
    .slice(0, 12)
    .map((p) => ({ p: p.id, name: p.name, qa: p.qa }));
}

const list = (points) => (Array.isArray(points) ? points : []).filter((p) => p && !p.gone && one(p.name, 40) && LEVELS.includes(p.level));
export const livePoints = list;
// 他在画像页上改一个点：定档，或者删掉。返回改过的清单，找不到这个点返回 null
export function editPoint(points, id, { level, gone }, now = new Date().toISOString()) {
  if (!list(points).some((p) => p.id === id)) return null;
  return points.map((p) => {
    if (p?.id !== id) return p;
    if (gone) return { id: p.id, name: p.name, gone: now }; // 留个名字，后面做梦才知道别写回来
    const next = { ...p, level, mine: now };
    if (level === '已掌握') { delete next.stuck; delete next.myth; }
    return next;
  });
}
export const levelCounts = (points) => LEVELS.map((l) => l + ' ' + list(points).filter((p) => p.level === l).length).join('，');
// 给项目梦看的：带 id，让它照 id 改
export function pointsForDream(points) {
  return list(points).map((p) => '- ' + p.id + ' ' + p.name + '：' + p.level + (p.retell ? '（复述' + p.retell + (p.retell === '对' ? '了' : '') + '）' : '') + (p.mine ? '（他自己定的档，别改）' : '') + (p.stuck ? '；卡在：' + p.stuck : '') + (p.myth ? '；误区：' + p.myth : '')).join('\n') + goneNote(points);
}
const goneNote = (points) => { const g = (Array.isArray(points) ? points : []).filter((p) => p?.gone).map((p) => p.name); return g.length ? '\n他删掉的点，别再写：' + g.join('、') : ''; };
// 给总梦看的：一行一档，不带依据
export function pointsForProfile(points) {
  const ps = list(points);
  const row = (name, xs) => (xs.length ? name + '：' + xs.join('、') : '');
  return [
    ...[...LEVELS].reverse().map((l) => row(l, ps.filter((p) => p.level === l).map((p) => p.name))),
    row('卡在', ps.filter((p) => p.stuck).map((p) => p.name + '（' + p.stuck + '）')),
    row('误区', ps.filter((p) => p.myth).map((p) => p.name + '（' + p.myth + '）')),
    row('重点（他专门复述过的）', ps.filter((p) => p.signs?.includes('复述')).map((p) => p.name)),
  ].filter(Boolean).join('；');
}
// 给导师看的：每次提问都带上，所以只写名字，加上卡在哪
export function pointsForTutor(points) {
  const ps = list(points);
  const row = (head, xs) => (xs.length ? '- ' + head + '：' + xs.join('、') : '');
  const rows = [
    row('已掌握（他自己讲对过，或者自己标的；不用再从头讲，直接用）', ps.filter((p) => p.level === '已掌握').map((p) => p.name)),
    row('大概懂（从他怎么问看像是懂了，没有验证过；用到时一句话带过，别整个跳过）', ps.filter((p) => p.level === '大概懂').map((p) => p.name)),
    row('讲过（不知道懂没懂；用到时先用一两句补上）', ps.filter((p) => p.level === '讲过').map((p) => p.name)),
    row('卡过的地方（讲到这里先补）', ps.filter((p) => p.stuck).map((p) => p.name + '：' + p.stuck)),
    row('误区（这次的回答碰到它，先用一句话点明，再往下讲；没碰到就不提）', ps.filter((p) => p.myth).map((p) => p.name + '：' + p.myth)),
    row('重点（他专门开过复述的，讲细一点）', ps.filter((p) => p.signs?.includes('复述') && p.level !== '已掌握').map((p) => p.name)),
  ].filter(Boolean);
  return rows.length ? '【他在这个项目里每个点懂到哪】（和画像、底稿说的不一样时，以这里为准）\n' + rows.join('\n') : '';
}
