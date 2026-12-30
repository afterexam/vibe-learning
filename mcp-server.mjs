#!/usr/bin/env node
// Vibe Learning 的 Antigravity 2.0 插件：一个本机的 MCP 服务（stdio，一行一个 JSON-RPC 消息）。
// 它做三件事：
//   1. 提供面板 ui://vibe-learning/app.html（MCP Apps）：2.0 在侧栏或整页里打开它，里面嵌着本机学习页 http://127.0.0.1:4178/
//   2. 面板每隔一会儿调 next_request（只给面板用）取学习页排队的题，用 ui/message 交给 2.0 自己的 agent
//   3. agent 答完调 submit_answer，这里把答案交回学习页（serve.mjs 的 /__app/answer）
// 学习页服务没开就在后台开起来，并让它用 "app" 模式（题目排队等 2.0 来答，不再起 claude 或 agy）。
// 规范：https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/2026-01-26/apps.mdx
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  validateBlocks,
  parseAnswerObjects,
  fixEscapes,
  QUALITY_GATES,
  QUALITY_GATE_HINTS,
  CARD_MAX_VIEWBOX_WIDTH,
  CARD_SOFT_VIEWBOX_HEIGHT,
  CARD_MAX_VIEWBOX_HEIGHT,
} from './visual-validator.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = process.env.VIBE_LEARNING_HOME || path.join(os.homedir(), '.vibe-learning');
const PORT = Number(process.env.VIBE_LEARNING_PORT) || 4178;
const BASE = `http://127.0.0.1:${PORT}`;
const UI_URI = 'ui://vibe-learning/app.html';
const VERSION = '1.0.0';
// 日志：stderr 之外也写进数据目录的 mcp.log，方便查问题
const log = (...a) => {
  const line = new Date().toISOString() + ' ' + a.join(' ') + '\n';
  process.stderr.write('[vibe-learning] ' + line);
  try { fs.mkdirSync(ROOT, { recursive: true }); fs.appendFileSync(path.join(ROOT, 'mcp.log'), line); } catch { /* 写不了就算了 */ }
};

// ---------- 学习页服务 ----------
// 和 serve.mjs 里的 CODE 一样：服务自己的代码最后改动的时间。插件更新后，旧版服务要换掉
const CODE = String(Math.max(...['serve.mjs', 'render.mjs', 'access.mjs', 'permissions.mjs', 'visual-validator.mjs', 'view-schema.mjs', 'answer-repair.mjs', 'mastery.mjs', 'profile.mjs', 'feedback.mjs', 'mcp-read.mjs', 'sentry.mjs'].map((f) => fs.statSync(path.join(HERE, f)).mtimeMs)));
async function serverInfo() {
  try {
    const r = await fetch(BASE + '/__vl', { signal: AbortSignal.timeout(800) });
    const j = await r.json();
    return j && j.app === 'vibe-learning' ? j : null;
  } catch { return null; }
}
let checkedCode = false;
async function serverUp() {
  const j = await serverInfo();
  if (!j) return false;
  if (!checkedCode && j.code !== CODE) {
    // 开着的是别处或旧版的服务：关掉，用插件里这份重开
    log('restart server: code', j.code, '->', CODE);
    try { process.kill(j.pid); } catch { /* 已经退出 */ }
    for (let i = 0; i < 30 && (await serverInfo()); i++) await new Promise((r) => setTimeout(r, 100));
    checkedCode = true;
    return false;
  }
  checkedCode = true;
  return true;
}
// 数据目录 settings.json 里写 "agent": "app"，学习页才会把题交给 2.0
function useAppMode() {
  const f = path.join(ROOT, 'settings.json');
  let s = {};
  try { s = JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '')) || {}; } catch { /* 没有或坏了，重写 */ }
  if (s.agent === 'app') return;
  s.agent = 'app';
  fs.mkdirSync(ROOT, { recursive: true });
  fs.writeFileSync(f, JSON.stringify(s, null, 2));
}
let starting = null;
async function ensureServer() {
  useAppMode();
  if (await serverUp()) return BASE;
  if (!starting) {
    starting = (async () => {
      fs.mkdirSync(ROOT, { recursive: true });
      const out = fs.openSync(path.join(ROOT, 'server.log'), 'a');
      // process.execPath：2.0 自带的 Node（mcp_config.json 写的是 "command": "node"）
      spawn(process.execPath, [path.join(HERE, 'serve.mjs'), 'run'], { detached: true, windowsHide: true, stdio: ['ignore', out, out], env: { ...process.env } }).unref();
      for (let i = 0; i < 60; i++) {
        if (await serverUp()) return;
        await new Promise((r) => setTimeout(r, 150));
      }
      throw new Error('学习页服务没能启动，看 ' + path.join(ROOT, 'server.log'));
    })().finally(() => { starting = null; });
  }
  await starting;
  return BASE;
}
function token() {
  try { return fs.readFileSync(path.join(ROOT, '.app-token'), 'utf8').trim(); } catch { return ''; }
}
async function appCall(op, body) {
  await ensureServer();
  const r = await fetch(BASE + '/__app/' + op, {
    method: body ? 'POST' : 'GET',
    headers: { 'X-VL-Token': token(), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || 'HTTP ' + r.status);
  return j;
}

// ---------- 工具 ----------
const TOOLS = [
  {
    name: 'open',
    title: '打开 Vibe Learning',
    description: '打开 Vibe Learning 学习页（问一句，边讲边画一张图）。用户说「打开 Vibe Learning」「我想学 X」时用。q 是用户想学的那句话，可以不填。',
    inputSchema: { type: 'object', properties: { q: { type: 'string', description: '用户想学的一句话（可选）' } } },
    _meta: {
      ui: { resourceUri: UI_URI, visibility: ['model', 'app'] },
      // 只开侧栏（aux_pane）：左边栏整页（global）没有所属对话，宿主不给 ui/message，在那里没法提问
      'com.google.antigravity/ui': { entrypoints: [{ type: 'aux_pane', title: 'Vibe Learning' }] },
    },
  },
  {
    name: 'submit_answer',
    title: '交回 Vibe Learning 的回答',
    description: 'Vibe Learning 学习页发来题目（消息开头写着「Vibe Learning 题目 id=…」）时，照题目里的格式写好完整回答，然后调用这个工具交回去。' +
      '优先用 blocks：回答格式里的每一个 JSON 对象，原样作为 blocks 数组的一项（是对象，不是字符串），顺序不变、不要删减。' +
      '只有在没法用 blocks 时才用 text（回答全文，一行一个 JSON）。交上去以后不要在对话里再写一遍。',
    inputSchema: {
      type: 'object',
      properties: {
        request_id: { type: 'string', description: '题目开头的 id' },
        blocks: { type: 'array', items: { type: 'object' }, description: '回答里的每个 JSON 对象，按顺序' },
        text: { type: 'string', description: '（备用）回答全文，一行一个 JSON' },
      },
      required: ['request_id'],
    },
    _meta: { ui: { visibility: ['model'] } },
  },
  {
    name: 'server_url',
    description: '（面板用）开好学习页服务，返回它的地址。',
    inputSchema: { type: 'object', properties: {} },
    _meta: { ui: { resourceUri: UI_URI, visibility: ['app'] } },
  },
  {
    name: 'next_request',
    description: '（面板用）取一道排队等答的题。',
    inputSchema: { type: 'object', properties: {} },
    _meta: { ui: { resourceUri: UI_URI, visibility: ['app'] } },
  },
  {
    name: 'fail_request',
    description: '（面板用）这道题没能交给 agent。',
    inputSchema: { type: 'object', properties: { request_id: { type: 'string' }, message: { type: 'string' } }, required: ['request_id'] },
    _meta: { ui: { resourceUri: UI_URI, visibility: ['app'] } },
  },
];
const text = (t, structured) => ({ content: [{ type: 'text', text: t }], ...(structured ? { structuredContent: structured } : {}) });
const requestMeta = new Map(); // request_id -> { validate: 'answer' | 'repair' | 'json', card: boolean, rejects: number }
const MAX_REQUEST_META = 500;
const MAX_LOCAL_REJECTS = 2;
function normalizeValidateMode(mode) {
  if (mode === 'answer' || mode === 'repair' || mode === 'json') return mode;
  return 'json';
}
function rememberRequestMeta(id, validate, card = false) {
  if (!id) return;
  if (requestMeta.has(id)) requestMeta.delete(id);
  requestMeta.set(id, { validate: normalizeValidateMode(validate), card: card === true, rejects: 0 });
  while (requestMeta.size > MAX_REQUEST_META) {
    const oldest = requestMeta.keys().next().value;
    requestMeta.delete(oldest);
  }
}

async function callTool(name, args = {}) {
  if (name === 'open') {
    const base = await ensureServer();
    const q = typeof args.q === 'string' ? args.q.trim().slice(0, 2000) : '';
    let url = base + '/';
    if (q) {
      // 和首页一样开一个新项目，面板跳过去自己开始回答这句话
      const r = await fetch(base + '/api/new', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base, 'X-VL-Token': token() }, body: JSON.stringify({ q }) });
      const j = await r.json().catch(() => ({}));
      if (j.slug) url = base + '/' + encodeURIComponent(j.slug) + '/?ask=' + encodeURIComponent(q);
    }
    return text('Vibe Learning 已经在面板里打开' + (q ? '，开始学「' + q + '」' : '') + '。也可以在浏览器打开 ' + base + '/', { url, q });
  }
  if (name === 'server_url') { const url = await ensureServer(); return text(url, { url }); }
  if (name === 'next_request') {
    const j = await appCall('next');
    if (j.request) {
      const validate = normalizeValidateMode(j.request.validate);
      const card = j.request.card === true;
      rememberRequestMeta(j.request.id, validate, card);
      log('next_request picked', j.request.id, j.request.prompt.length + ' 字', 'validate=' + validate, 'card=' + card);
    }
    return text(j.request ? '有一道题' : '没有题', { request: j.request, answering: j.answering || 0 });
  }
  if (name === 'fail_request') {
    const id = String(args.request_id ?? '');
    requestMeta.delete(id);
    log('fail_request', id, String(args.message ?? ''));
    await appCall('fail', { id, message: String(args.message ?? '') });
    return text('好');
  }
  if (name === 'submit_answer') {
    const id = String(args.request_id ?? '').trim();
    const hasBlocks = Array.isArray(args.blocks) && args.blocks.length > 0;
    const rawText = String(args.text ?? '');
    if (!id || (!hasBlocks && !rawText.trim())) {
      return fail(id, 'request_id 要填，blocks 或 text 至少填一个。');
    }
    const meta = requestMeta.get(id);
    const validateMode = meta ? meta.validate : 'json';
    let objs;
    if (hasBlocks) {
      // 结构化交回：字符串项先经 fixEscapes 容错解析为对象
      objs = args.blocks.map(parseBlockItem);
      const badAt = objs.findIndex((o) => !o || typeof o !== 'object' || Array.isArray(o));
      if (badAt >= 0) return fail(id, 'blocks 第 ' + (badAt + 1) + ' 项不是 JSON 对象（数组也不行）。每一项都要是对象，请改好后整份重交。');
    } else {
      const parsed = parseAnswerObjects(rawText);
      if (!parsed.ok) {
        const msg = validateMode === 'json'
          ? parsed.error + '。请修正 JSON 格式后重交（推荐改用 blocks 参数，每个对象一项，无需手工转义）。'
          : formatValidationError({ gates: { json_format: false }, errors: parsed.errors }, { fromText: true });
        return fail(id, msg);
      }
      objs = parsed.objs;
    }
    if (validateMode === 'answer' || validateMode === 'repair') {
      const requireView = validateMode === 'answer';
      const card = meta?.card === true;
      const v = validateBlocks(objs, { requireView, card, askBack: true }); // 这一问让不让追问，交回去以后由 serve.mjs 再看一遍
      if (!v.ok) {
        const rejects = meta ? meta.rejects : 0;
        if (rejects < MAX_LOCAL_REJECTS) {
          if (meta) meta.rejects = rejects + 1;
          return fail(id, formatValidationError(v, { fromText: !hasBlocks, card }));
        }
        log('submit_answer passthrough after', rejects, 'local rejects', id);
      }
    }
    const t = objs.map((o) => JSON.stringify(o)).join('\n') + '\n';
    let r;
    try { r = await appCall('answer', { id, text: t }); } catch (e) {
      if (e.message === 'gone') requestMeta.delete(id);
      return fail(id, e.message === 'gone' ? '这道题已经没人等了（学习页关了或者超时了），不用再交。' : '没交上：' + e.message);
    }
    requestMeta.delete(id);
    log('submit_answer ok', id, t.length + ' 字', 'delivered=' + (r.delivered ?? '?'));
    if (r.delivered === 0) return text('交上了，但学习页那边已经没人在等这道题（点了停止或关了页面），不用重交，也不用在对话里再说一遍。');
    return text('已交回 Vibe Learning，学习页上会显示出来。不用在对话里再说一遍。');
  }
  throw Object.assign(new Error('没有这个工具：' + name), { code: -32602 });
}

function fail(id, msg) { log('submit_answer rejected', id || '-', msg.split('\n')[0]); return { ...text(msg), isError: true }; }
function parseBlockItem(item) {
  if (typeof item !== 'string') return item;
  try { return JSON.parse(fixEscapes(item)); } catch {
    try { return JSON.parse(item); } catch { return null; }
  }
}
export function formatValidationError(validation, { fromText = false, card = false } = {}) {
  const gates = validation?.gates || {};
  const allFalse = Object.keys(gates).length > 0 && Object.values(gates).every((ok) => ok === false);
  const failedGates = (allFalse && gates.json_format === false)
    ? ['json_format']
    : Object.entries(gates).filter(([, ok]) => ok === false).map(([g]) => g);
  const errs = (Array.isArray(validation?.errors) ? validation.errors : []).slice(0, 5);
  const hints = [];
  for (const gate of QUALITY_GATES) {
    if (!failedGates.includes(gate)) continue;
    if (gate === 'json_format' && fromText) {
      hints.push('确保每行是一个完整合法的 JSON 对象，或改用 blocks 参数（每个对象一项，无需手工转义）重交。');
    } else if (QUALITY_GATE_HINTS[gate]) {
      hints.push(QUALITY_GATE_HINTS[gate]);
    }
    if (card === true && gate === 'svg_root_and_viewbox') {
      hints.push(`侧栏备注卡片（${CARD_MAX_VIEWBOX_WIDTH}px 窄卡）SVG 的 viewBox 须满足宽 ≤ ${CARD_MAX_VIEWBOX_WIDTH}、高 ≤ ${CARD_MAX_VIEWBOX_HEIGHT}（建议高 ≤ ${CARD_SOFT_VIEWBOX_HEIGHT}）。`);
    }
    if (card === true && gate === 'view_schema') {
      hints.push(`侧栏备注卡片（${CARD_MAX_VIEWBOX_WIDTH}px 窄卡）禁用 kind: "steps" 翻页图，请改用精简的 kind: "draw" 单图（viewBox 宽 ≤ ${CARD_MAX_VIEWBOX_WIDTH}、高 ≤ ${CARD_MAX_VIEWBOX_HEIGHT}，建议高 ≤ ${CARD_SOFT_VIEWBOX_HEIGHT}）。`);
    }
  }
  hints.push(fromText
    ? '请在当前对话中直接修正后，用同一个 request_id 重新调用 submit_answer（推荐优先改用 blocks 参数重交）。'
    : '请在当前对话中直接修正后，用同一个 request_id 重新调用 submit_answer。');

  const lines = [
    '回答未通过视觉质量校验' + (failedGates.length ? '（未通过门禁：' + failedGates.join(', ') + '）' : '') + '：',
    ...errs.map((e, i) => `${i + 1}. ${e}`),
    '修复指引：',
    ...hints.map((h) => '- ' + h),
  ];
  return lines.join('\n');
}

// ---------- 面板 ----------
function appHtml() {
  return fs.readFileSync(path.join(HERE, 'antigravity', 'app.html'), 'utf8').replace('__VL_BASE__', BASE);
}
const RESOURCE = () => ({
  uri: UI_URI,
  name: 'vibe-learning',
  title: 'Vibe Learning',
  mimeType: 'text/html;profile=mcp-app',
  _meta: { ui: { csp: { frameDomains: [BASE, `http://localhost:${PORT}`] }, prefersBorder: false } },
});

// ---------- JSON-RPC over stdio ----------
const send = (m) => process.stdout.write(JSON.stringify(m) + '\n');
async function onMessage(m) {
  if (!m || m.jsonrpc !== '2.0' || !m.method) return;
  const reply = (result) => { if (m.id !== undefined) send({ jsonrpc: '2.0', id: m.id, result }); };
  const error = (code, message) => { if (m.id !== undefined) send({ jsonrpc: '2.0', id: m.id, error: { code, message } }); };
  try {
    switch (m.method) {
      case 'initialize':
        return reply({
          protocolVersion: m.params?.protocolVersion || '2025-06-18',
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: 'vibe-learning', title: 'Vibe Learning', version: VERSION },
        });
      case 'ping': return reply({});
      case 'tools/list': return reply({ tools: TOOLS });
      case 'tools/call': return reply(await callTool(m.params?.name, m.params?.arguments || {}));
      case 'resources/list': return reply({ resources: [RESOURCE()] });
      case 'resources/templates/list': return reply({ resourceTemplates: [] });
      case 'resources/read': {
        if (m.params?.uri !== UI_URI) return error(-32002, 'Resource not found');
        const r = RESOURCE();
        return reply({ contents: [{ uri: r.uri, mimeType: r.mimeType, text: appHtml(), _meta: r._meta }] });
      }
      default:
        if (m.method.startsWith('notifications/')) return;
        return error(-32601, 'Method not found: ' + m.method);
    }
  } catch (e) {
    log(m.method, e.stack || e.message);
    if (m.method === 'tools/call') return reply({ ...text('出错了：' + e.message), isError: true });
    return error(e.code || -32603, e.message);
  }
}
const isMainEntry = (() => {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
})();

if (isMainEntry) {
  readline.createInterface({ input: process.stdin }).on('line', (line) => {
    if (!line.trim()) return;
    let m;
    try { m = JSON.parse(line); } catch { return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
    onMessage(m);
  });
}
