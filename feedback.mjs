// 回答下面的赞 / 踩（可选再写一句原因）：一条一行追加到数据目录的 feedback.jsonl。
// 赞、踩各报一条 Sentry（没设 SENTRY_DSN 时什么也不发）；清掉不报。上报出错绝不影响这次保存。
import fs from 'node:fs';
import path from 'node:path';
import { telemetryFilePath, parseAnswerObjects } from './visual-validator.mjs';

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

function nonNegInt(...vals) {
  for (const v of vals) {
    if (typeof v === 'number' && Number.isFinite(v)) return Math.max(0, Math.round(v));
  }
  return 0;
}

function summarizeBlocks(qa) {
  let blocks = Array.isArray(qa.blocks) ? qa.blocks : null;
  if (!blocks && typeof qa.raw === 'string' && qa.raw.trim()) {
    try { blocks = parseAnswerObjects(qa.raw).objs; } catch { blocks = []; }
  }
  if (!Array.isArray(blocks)) return { blockCount: 0, viewKinds: [] };
  const viewKinds = [];
  const seen = new Set();
  for (const b of blocks) {
    if (!b || typeof b !== 'object') continue;
    if (b.t === 'view' && typeof b.kind === 'string') {
      const k = cleanText(b.kind, 32);
      if (k && !seen.has(k) && viewKinds.length < 20) {
        seen.add(k);
        viewKinds.push(k);
      }
    }
  }
  return { blockCount: blocks.length, viewKinds };
}

function findLatestTelemetry(dir, qaId) {
  try {
    const file = telemetryFilePath(dir);
    if (!file || !fs.existsSync(file)) return null;
    const raw = fs.readFileSync(file, 'utf8');
    if (!raw) return null;
    const lines = raw.split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (!line || !line.includes(qaId)) continue;
      let rec;
      try { rec = JSON.parse(line); } catch { continue; }
      if (!rec || typeof rec !== 'object' || rec.event === 'svg_strip') continue;
      if (rec.qaId === qaId) return rec;
    }
  } catch { /* 查遥测失败绝不影响反馈保存 */ }
  return null;
}

function inferValidationOk(qa, tel) {
  if (tel && typeof tel.ok === 'boolean') return tel.ok;
  if (Array.isArray(qa.validationErrors) && qa.validationErrors.length > 0) return false;
  if (qa.gates && typeof qa.gates === 'object' && !Array.isArray(qa.gates)) {
    const vals = Object.values(qa.gates).filter((v) => typeof v === 'boolean');
    if (vals.length > 0) return vals.every(Boolean);
  }
  return null;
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
  const { blockCount, viewKinds } = summarizeBlocks(qa);
  const tel = findLatestTelemetry(dir, qaId);
  const mode = cleanText(tel?.mode, 40) || 'unknown';
  const model = cleanText(tel?.model || qa.model, 120) || 'unknown';
  const validationOk = inferValidationOk(qa, tel);
  const initialOk = tel && typeof tel.initialOk === 'boolean' ? tel.initialOk : null;
  const repairAttempts = nonNegInt(tel?.repairAttempts, qa.repairAttempts);
  const repairedBlocks = nonNegInt(tel?.repairedBlocks, qa.repairedBlocks);
  const bestEffortBlocks = nonNegInt(tel?.bestEffortBlocks, qa.bestEffortBlocks);
  const droppedBlocks = nonNegInt(tel?.droppedBlocks, qa.droppedBlocks, qa.dropped);
  const insertedBlocks = nonNegInt(tel?.insertedBlocks, qa.insertedBlocks);
  const interrupted = !!qa.interrupted;

  const rec = {
    ts: new Date(now).toISOString(),
    slug,
    page,
    answerId: qaId,
    questionKey: cleanText(qa.q, QKEY_MAX),
    vote,
    kind: reason ? 'reason' : 'vote',
    mode,
    model,
    blockCount,
    viewKinds,
    validationOk,
    initialOk,
    repairAttempts,
    repairedBlocks,
    bestEffortBlocks,
    droppedBlocks,
    insertedBlocks,
    interrupted,
  };
  if (reason) rec.reason = reason;
  try {
    fs.mkdirSync(root, { recursive: true });
    fs.appendFileSync(path.join(root, FEEDBACK_FILE), JSON.stringify(rec) + '\n', 'utf8');
  } catch {
    return { code: 500, body: { error: 'write' } };
  }
  if (vote && typeof report === 'function') {
    try {
      report(vote, {
        kind: rec.kind,
        slug,
        page,
        answerId: qaId,
        questionKey: rec.questionKey,
        reason: rec.reason,
        mode: rec.mode,
        model: rec.model,
        blockCount: rec.blockCount,
        viewKinds: rec.viewKinds,
        validationOk: rec.validationOk,
        initialOk: rec.initialOk,
        repairAttempts: rec.repairAttempts,
        repairedBlocks: rec.repairedBlocks,
        bestEffortBlocks: rec.bestEffortBlocks,
        droppedBlocks: rec.droppedBlocks,
        insertedBlocks: rec.insertedBlocks,
        interrupted: rec.interrupted,
      });
    } catch { /* 上报失败不影响保存 */ }
  }
  return { code: 200, body: { ok: true, vote, kind: rec.kind } };
}
