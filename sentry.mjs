// 报错上报（Sentry，可选）：只有设了 SENTRY_DSN 才去加载 Sentry。
// 没设 DSN，或者没装这个包（在 optionalDependencies 里），这里导出的函数全是空操作，服务照常跑。
// 上报本身出任何错都吞掉，绝不影响回答；也不 await 任何上报（发送在 Sentry 自己的后台队列里）。
//
// 上报是给人和 AI（自动诊断）看的，所以尽量带全：阶段（phase）、模式（mode）、模型、接口主机、耗时、第几次重试、
// HTTP 状态、子进程退出码和 stderr 末尾、格式坏掉时模型输出的开头。
// 绝不上报：学习者的问题和提示词原文、附件、任何 key/令牌/密码哈希/cookie、IP 地址。beforeSend 里再兜底刷一遍。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';

let S = null;
let stateFn = null;
const als = new AsyncLocalStorage();
const counters = { login_fail: 0, login_rate_limited: 0, events: 0 };
const startedAt = Date.now();

export const sentryOn = () => !!S;
// 服务把自己当前的运行状态（正在答几题、排队几题……）交给这里，每个事件都带上
export function setStateProvider(fn) { stateFn = fn; }
export function count(name) { counters[name] = (counters[name] || 0) + 1; }

// ---------- 脱敏 ----------
const SENSITIVE_KEY = /^(authorization|cookie|set-cookie|x-api-key|x-vl-token|password|passwd|pw|secret|token|key|api_?key|access_?token|session|vl_session|q|question|prompt|turns|messages|content|images|data|body|ip|ip_address|remote_?addr|x-forwarded-for|cf-connecting-ip)$/i;
const RULES = [
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [scrubbed]'],
  [/\bsk-[A-Za-z0-9_-]{6,}/g, 'sk-[scrubbed]'],
  [/\bwak_[A-Za-z0-9_-]+/g, 'wak_[scrubbed]'],
  [/\bscrypt\$[^\s"'`]+/g, 'scrypt$[scrubbed]'],
  [/\bvl_session=[^;\s"']+/g, 'vl_session=[scrubbed]'],
  [/\b(x-api-key|x-vl-token|api[_-]?key|apikey|access[_-]?token|token|password|passwd|secret|authorization|cookie|key)(\s*["']?\s*[:=]\s*["']?)(?!\[scrubbed\])[^\s"'&,;)}]+/gi, '$1$2[scrubbed]'],
  [/\b[a-f0-9]{48,}\b/gi, '[hex-scrubbed]'],
  [/\b(?!127\.0\.0\.1\b)(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g, '[ip]'],
  [/\b(?:[0-9a-f]{1,4}:){4,7}[0-9a-f]{1,4}\b/gi, '[ip]'],
];
export function scrubStr(s) {
  if (typeof s !== 'string' || !s) return s;
  let o = s;
  for (const [re, to] of RULES) o = o.replace(re, to);
  return o;
}
function scrubAny(v, depth = 0) {
  if (typeof v === 'string') return scrubStr(v);
  if (!v || typeof v !== 'object' || depth > 6) return v;
  if (Array.isArray(v)) return v.map((x) => scrubAny(x, depth + 1));
  const out = {};
  for (const [k, x] of Object.entries(v)) out[k] = SENSITIVE_KEY.test(k) ? '[scrubbed]' : scrubAny(x, depth + 1);
  return out;
}
function scrubEvent(e) {
  delete e.request;
  delete e.user;
  if (e.message) e.message = typeof e.message === 'string' ? scrubStr(e.message) : scrubAny(e.message);
  if (e.logentry) e.logentry = scrubAny(e.logentry);
  for (const ex of e.exception?.values || []) {
    ex.value = scrubStr(ex.value);
    for (const f of ex.stacktrace?.frames || []) delete f.vars; // 局部变量里可能有问题原文
  }
  if (e.extra) e.extra = scrubAny(e.extra);
  if (e.tags) e.tags = scrubAny(e.tags);
  if (e.contexts) for (const k of Object.keys(e.contexts)) if (k !== 'trace') e.contexts[k] = scrubAny(e.contexts[k]);
  if (Array.isArray(e.breadcrumbs)) e.breadcrumbs = e.breadcrumbs.map(scrubCrumb);
  return e;
}
function scrubCrumb(b) {
  if (!b) return b;
  if (b.message) b.message = scrubStr(String(b.message)).slice(0, 600);
  if (b.data) b.data = scrubAny(b.data);
  return b;
}

// ---------- 版本（release）----------
function releaseOf(here) {
  try { const c = fs.readFileSync(path.join(here, '.deployed-commit'), 'utf8').trim(); if (/^[0-9a-f]{7,40}$/i.test(c)) return 'vibe-learning@' + c; } catch { /* 没有 */ }
  try { const c = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: here, timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); if (/^[0-9a-f]{40}$/.test(c)) return 'vibe-learning@' + c; } catch { /* 不是 git 目录 */ }
  try { return 'vibe-learning@' + JSON.parse(fs.readFileSync(path.join(here, 'package.json'), 'utf8')).version; } catch { return undefined; }
}

const mb = (n) => Math.round(n / 1048576 * 10) / 10;
function runtimeContexts() {
  const m = process.memoryUsage();
  const out = { memory: { rss_mb: mb(m.rss), heap_used_mb: mb(m.heapUsed), heap_total_mb: mb(m.heapTotal), external_mb: mb(m.external), array_buffers_mb: mb(m.arrayBuffers), uptime_s: Math.round(process.uptime()) } };
  try { if (stateFn) out.vl_state = { ...stateFn(), ...counters }; else out.vl_state = { ...counters }; } catch { /* 状态取不到就不带 */ }
  return out;
}

export async function initSentry({ here = process.cwd() } = {}) {
  const dsn = String(process.env.SENTRY_DSN || '').trim();
  if (!dsn) return false;
  // 先用不带 OpenTelemetry 的轻量版（@sentry/node-core/light，内存小一半）；没有再退到完整的 @sentry/node
  let mod = await import('@sentry/node-core/light').catch(() => null);
  let flavor = 'node-core/light';
  if (!mod) { mod = await import('@sentry/node').catch(() => null); flavor = 'node'; }
  if (!mod) {
    console.error(new Date().toISOString(), 'SENTRY_DSN 设了，但加载不了 @sentry/node-core（在代码目录 npm install --omit=dev 装一下）；照常运行，不上报');
    return false;
  }
  try {
    const pick = (name, ...a) => { try { return typeof mod[name] === 'function' ? mod[name](...a) : null; } catch { return null; } };
    const integrations = [
      pick('functionToStringIntegration'),
      pick('linkedErrorsIntegration'),
      pick('consoleIntegration'), // console.* 变成面包屑（时间线）
      pick('onUncaughtExceptionIntegration'),
      pick('onUnhandledRejectionIntegration'),
      pick('contextLinesIntegration'), // 出错那几行源码
      pick('nodeContextIntegration'), // 系统、Node 版本、CPU、内存
      pick('childProcessIntegration'),
      pick('consoleLoggingIntegration', { levels: ['warn', 'error'] }), // console.warn/error 也作为日志发过去
    ].filter(Boolean);
    mod.init({
      dsn,
      environment: process.env.SENTRY_ENVIRONMENT || 'production',
      release: process.env.SENTRY_RELEASE || releaseOf(here),
      serverName: os.hostname(),
      sendDefaultPii: false,
      defaultIntegrations: false,
      integrations,
      maxBreadcrumbs: 100,
      maxValueLength: 4000,
      normalizeDepth: 6,
      enableLogs: true,
      initialScope: { tags: { app: 'vibe-learning', sdk_flavor: flavor, node: process.version } },
      beforeBreadcrumb: (b) => { try { return scrubCrumb(b); } catch { return null; } },
      beforeSend: (e) => {
        try {
          e.contexts = { ...(e.contexts || {}), ...runtimeContexts() };
          counters.events++;
          return scrubEvent(e);
        } catch { return null; } // 刷不干净就不发
      },
      beforeSendLog: (l) => {
        try { l.message = scrubStr(String(l.message ?? '')).slice(0, 4000); if (l.attributes) l.attributes = scrubAny(l.attributes); return l; } catch { return null; }
      },
    });
    S = mod;
    console.log(new Date().toISOString(), 'Sentry enabled', flavor, 'release', releaseOf(here) || '-');
    return true;
  } catch (e) {
    console.error(new Date().toISOString(), 'Sentry 初始化失败，照常运行，不上报：', e && e.message || e);
    S = null;
    return false;
  }
}

// ---------- 请求上下文：每个请求一个 request_id 和路由（路径里的项目名换成 :slug），事件自动带上 ----------
export function routeOf(pathname) {
  try {
    const p = String(pathname || '/').split('/').filter(Boolean);
    if (!p.length) return '/';
    if (p[0] === 'api' || p[0].startsWith('_')) return '/' + p.slice(0, 2).join('/');
    return '/:slug' + (p[1] ? '/' + p[1] + (p[2] ? '/' + (p[1] === 'media' ? ':file' : p[2]) : '') : '');
  } catch { return '?'; }
}
export function inRequest(req, fn) {
  if (!S) return fn();
  let st;
  try {
    const ray = String(req.headers['cf-ray'] || '').replace(/[^\w-]/g, '').slice(0, 40);
    st = { rid: ray || crypto.randomBytes(6).toString('hex'), route: routeOf(String(req.url || '').split('?')[0]), method: req.method };
  } catch { return fn(); }
  return als.run(st, fn);
}
export const requestId = () => { try { return als.getStore()?.rid || ''; } catch { return ''; } };

// ---------- 上报 ----------
// o: { level, tags, extra, fingerprint, contexts }；tags 里的值都转成短字符串
function scopeFor(scope, o = {}) {
  if (o.level) scope.setLevel(o.level);
  for (const [k, v] of Object.entries(o.tags || {})) if (v != null && v !== '') scope.setTag(k, String(v).slice(0, 200));
  const st = als.getStore();
  if (st) { scope.setTag('request_id', st.rid); scope.setTag('route', st.route); scope.setTag('method', st.method); }
  const extra = { ...(st ? { request_id: st.rid } : {}), ...(o.extra || {}) };
  for (const [k, v] of Object.entries(extra)) if (v !== undefined) scope.setExtra(k, typeof v === 'string' ? v.slice(0, 4000) : v);
  for (const [k, v] of Object.entries(o.contexts || {})) scope.setContext(k, v);
  if (Array.isArray(o.fingerprint)) scope.setFingerprint(o.fingerprint.map((x) => String(x ?? '-')));
}
// 同一类（同一个 fingerprint）每小时最多报 FP_MAX 条，多的只计数，下一条带上 suppressed_before（比如做梦失败每 10 分钟重试一次）
const FP_MAX = 10;
const FP_WIN = 3600000;
const fpSeen = new Map();
function throttled(o) {
  const k = Array.isArray(o.fingerprint) ? o.fingerprint.join('|') : '';
  if (!k) return false;
  const now = Date.now();
  let r = fpSeen.get(k);
  if (!r || now - r.t > FP_WIN) {
    if (fpSeen.size > 500) fpSeen.clear();
    const dropped = r ? r.dropped : 0;
    r = { t: now, n: 0, dropped: 0 };
    fpSeen.set(k, r);
    if (dropped) o.extra = { ...(o.extra || {}), suppressed_before: dropped };
  }
  if (++r.n > FP_MAX) { r.dropped++; counters.suppressed = (counters.suppressed || 0) + 1; return true; }
  return false;
}
export function capture(err, o = {}) {
  if (!S) return;
  try {
    if (throttled(o)) return;
    const e = err instanceof Error ? err : new Error(String(err && err.message || err));
    S.withScope((scope) => { scopeFor(scope, o); S.captureException(e); });
  } catch { /* 上报失败不影响服务 */ }
}
export function report(message, o = {}) {
  if (!S) return;
  try { if (throttled(o)) return; S.withScope((scope) => { scopeFor(scope, { level: 'error', ...o }); S.captureMessage(String(message).slice(0, 300)); }); } catch { /* 同上 */ }
}
// 回答下的赞 / 踩：每一票都报（不走上面的每小时限额，限速在 feedback.mjs 里做），按票分成两个 issue：
// 「answer feedback: up」（info）和「answer feedback: down」（warning）。补写的原因再报一条，同标题同分组，tag feedback.kind=reason。
// 带回答 id、所在页、问题开头（≤200 字）和原因（≤500 字）；不带任何学习者身份、IP、cookie。
export function reportFeedback(vote, o = {}) {
  if (!S || (vote !== 'up' && vote !== 'down')) return false;
  try {
    const level = vote === 'down' ? 'warning' : 'info';
    const kind = o.kind === 'reason' ? 'reason' : 'vote';
    const mode = o.mode ? String(o.mode).slice(0, 40) : 'unknown';
    const model = o.model ? String(o.model).slice(0, 80) : 'unknown';
    const validation = o.validationOk === true ? 'pass' : o.validationOk === false ? 'fail' : 'unknown';
    const repairAttempts = typeof o.repairAttempts === 'number' && Number.isFinite(o.repairAttempts) ? Math.max(0, Math.round(o.repairAttempts)) : 0;
    const repairedBlocks = typeof o.repairedBlocks === 'number' && Number.isFinite(o.repairedBlocks) ? Math.max(0, Math.round(o.repairedBlocks)) : 0;
    const bestEffortBlocks = typeof o.bestEffortBlocks === 'number' && Number.isFinite(o.bestEffortBlocks) ? Math.max(0, Math.round(o.bestEffortBlocks)) : 0;
    const droppedBlocks = typeof o.droppedBlocks === 'number' && Number.isFinite(o.droppedBlocks) ? Math.max(0, Math.round(o.droppedBlocks)) : 0;
    const insertedBlocks = typeof o.insertedBlocks === 'number' && Number.isFinite(o.insertedBlocks) ? Math.max(0, Math.round(o.insertedBlocks)) : 0;
    const interrupted = o.interrupted === true;
    const repaired = (repairAttempts > 0 || repairedBlocks > 0 || insertedBlocks > 0) ? 'yes' : 'no';
    const degraded = (bestEffortBlocks > 0 || droppedBlocks > 0 || interrupted) ? 'yes' : 'no';
    const viewKinds = Array.isArray(o.viewKinds) ? o.viewKinds.map((x) => String(x || '').slice(0, 32)).filter(Boolean).slice(0, 20) : undefined;
    S.withScope((scope) => {
      scopeFor(scope, {
        level,
        tags: {
          'feedback.vote': vote,
          'feedback.page': (o.slug || '') + (o.page ? '#' + o.page : ''),
          'feedback.kind': kind,
          'feedback.mode': mode,
          'feedback.model': model,
          'feedback.validation': validation,
          'feedback.repaired': repaired,
          'feedback.degraded': degraded,
        },
        extra: {
          answer_id: o.answerId,
          page: o.page || '',
          slug: o.slug,
          question_key: o.questionKey ? String(o.questionKey).slice(0, 200) : undefined,
          reason: o.reason ? String(o.reason).slice(0, 500) : undefined,
          mode,
          model,
          block_count: typeof o.blockCount === 'number' && Number.isFinite(o.blockCount) ? Math.max(0, Math.round(o.blockCount)) : undefined,
          view_kinds: viewKinds,
          validation_ok: typeof o.validationOk === 'boolean' ? o.validationOk : null,
          initial_ok: typeof o.initialOk === 'boolean' ? o.initialOk : null,
          repair_attempts: repairAttempts,
          repaired_blocks: repairedBlocks,
          best_effort_blocks: bestEffortBlocks,
          dropped_blocks: droppedBlocks,
          inserted_blocks: insertedBlocks,
          interrupted,
        },
        fingerprint: ['answer-feedback', vote],
      });
      S.captureMessage('answer feedback: ' + vote, level);
    });
    return true;
  } catch { return false; }
}
// 只给测试用：换上一个假的 Sentry
export function __setSentryForTest(mod) { S = mod || null; }
export function crumb(category, message, data, level = 'info') {
  if (!S) return;
  try { S.addBreadcrumb({ category, message: String(message).slice(0, 300), data, level }); } catch { /* 同上 */ }
}
// 文字的头和尾（只给模型输出和子进程 stderr 用，绝不给问题原文用）
export const head = (s, n = 2000) => { s = String(s ?? ''); return s.length > n ? s.slice(0, n) + ` …（共 ${s.length} 字）` : s; };
export const tail = (s, n = 2000) => { s = String(s ?? ''); return s.length > n ? `…（共 ${s.length} 字）` + s.slice(-n) : s; };
export const hostOf = (u) => { try { return new URL(u).host; } catch { return ''; } };
export const sinceStart = () => Date.now() - startedAt;
