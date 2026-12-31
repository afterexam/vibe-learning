// 回答下面的赞 / 踩（可选再写一句原因）：一条一行追加到数据目录的 feedback.jsonl。
// 赞、踩各报一条 Sentry（没设 SENTRY_DSN 时什么也不发），踩的带上回答原文和模式；清掉不报。上报出错绝不影响这次保存。
import fs from 'node:fs';
import path from 'node:path';

export const FEEDBACK_FILE = 'feedback.jsonl';
export const FEEDBACK_MAX_BODY = 4096;
export const REASON_MAX = 500;
const QKEY_MAX = 200;
const ID = /^[A-Za-z0-9_-]{1,80}$/;
const PAGE = /^[\w~:.-]{0,80}$/;
const VOTES = new Set(['up', 'down']);

// 去掉控制字符（换行、制表也换成空格），收成一行再截断
export function cleanText(s, n) {
  return String(s ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
}

// 粗略限速（不按 IP，不记人）：每个项目每分钟最多 PER_TOPIC 次，全服务每分钟最多 GLOBAL 次
const WIN = 60000;
const PER_TOPIC = 40;
const GLOBAL = 300;
const hits = new Map();
export function rateOk(slug, now = Date.now()) {
  const take = (k, max) => {
    let r = hits.get(k);
    if (!r || now - r.t >= WIN) { r = { t: now, n: 0 }; hits.set(k, r); }
    return ++r.n <= max;
  };
  if (hits.size > 2000) hits.clear();
  return take('*', GLOBAL) && take(slug, PER_TOPIC);
}
export function resetRate() { hits.clear(); }

// 这一问用的模式：存提示词时写在第一行（serve.mjs），回答和 topic.json 里都没有当时的
function modeOf(dir, qaId) {
  try { return /^# \S+ mode=(\w+)/.exec(fs.readFileSync(path.join(dir, 'data', 'prompts', qaId + '.txt'), 'utf8'))?.[1]; } catch { return undefined; }
}
// body: { qa, vote: 'up'|'down'|null, reason? }。reason 只跟着 up/down 一起来，是同一票的补充
// 返回 { code, body }；report(vote, info) 是可选的 Sentry 上报
export function recordFeedback({ root, dir, slug, body, report, now = Date.now() }) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { code: 400, body: { error: 'bad' } };
  const qaId = String(body.qa ?? '');
  if (!ID.test(qaId)) return { code: 400, body: { error: 'qa' } };
  const vote = body.vote === null ? null : String(body.vote ?? '');
  if (vote !== null && !VOTES.has(vote)) return { code: 400, body: { error: 'vote' } };
  const hasReason = body.reason != null && body.reason !== '';
  if (hasReason && (typeof body.reason !== 'string' || vote === null)) return { code: 400, body: { error: 'reason' } };
  const reason = hasReason ? cleanText(body.reason, REASON_MAX) : '';
  if (hasReason && !reason) return { code: 400, body: { error: 'reason' } };
  // 问题和所在页从服务端自己存的回答里取，不信页面给的
  let qa;
  try { qa = JSON.parse(fs.readFileSync(path.join(dir, 'data', 'qa', qaId + '.json'), 'utf8')); } catch { qa = null; }
  if (!qa || typeof qa !== 'object') return { code: 404, body: { error: 'not_found' } };
  if (!rateOk(slug, now)) return { code: 429, body: { error: 'rate_limited' } };
  const page = typeof qa.thread === 'string' && PAGE.test(qa.thread) ? qa.thread : '';
  const rec = { ts: new Date(now).toISOString(), slug, page, answerId: qaId, questionKey: cleanText(qa.q, QKEY_MAX), vote, kind: reason ? 'reason' : 'vote' };
  if (reason) rec.reason = reason;
  try {
    fs.mkdirSync(root, { recursive: true });
    fs.appendFileSync(path.join(root, FEEDBACK_FILE), JSON.stringify(rec) + '\n', 'utf8');
  } catch {
    return { code: 500, body: { error: 'write' } };
  }
  if (vote && typeof report === 'function') {
    const down = vote === 'down' ? { answer: JSON.stringify(qa.blocks ?? []), mode: modeOf(dir, qaId) } : {};
    try { report(vote, { kind: rec.kind, slug, page, answerId: qaId, questionKey: rec.questionKey, reason: rec.reason, ...down }); } catch { /* 上报失败不影响保存 */ }
  }
  return { code: 200, body: { ok: true, vote, kind: rec.kind } };
}
