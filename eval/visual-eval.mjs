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
//   VL_EVAL_FAST_KEY      快速模式（fast，aibqh.tech/llm 的 free-pool）的 key
//   VL_EVAL_MODE          不传 --mode 时用；都没有时：有 Wajo key 用 balanced，否则有接口地址用 deep，否则有快速 key 用 fast
//   CHROME                Chrome 路径；不写就找常见位置
// 输出（--out，默认 eval-out/）：results.json、summary.md、screens/*.png、answers/*.txt、serve.log
// 退出码：0 跑完（分数高低都算跑完）；2 配置不对；3 服务或浏览器起不来。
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
const { SVG_POLICY, validateBlocks } = await import(path.join(REPO, 'visual-validator.mjs'));
const SMIL_TAG_RE = new RegExp('<(?:' + SVG_POLICY.smilTags.join('|') + ')\\b', 'g');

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
const conf = { base: E('VL_EVAL_OPENAI_BASE').replace(/\/+$/, ''), key: E('VL_EVAL_OPENAI_KEY'), model: E('VL_EVAL_OPENAI_MODEL'), wajo: E('VL_EVAL_WAJO_KEY'), fast: E('VL_EVAL_FAST_KEY') };
let mode = opt('mode', E('VL_EVAL_MODE')) || (conf.wajo ? 'balanced' : conf.base ? 'deep' : conf.fast ? 'fast' : '');
if (DRY) mode = 'deep';
const problems = [];
if (!['deep', 'balanced', 'fast'].includes(mode)) problems.push('没有可用的模式：至少要给 VL_EVAL_WAJO_KEY，或 VL_EVAL_OPENAI_BASE + VL_EVAL_OPENAI_MODEL，或 VL_EVAL_FAST_KEY（mode=' + JSON.stringify(mode) + '）');
if (!DRY && mode === 'deep') { if (!conf.base) problems.push('deep 模式缺 VL_EVAL_OPENAI_BASE'); if (!conf.model) problems.push('deep 模式缺 VL_EVAL_OPENAI_MODEL'); }
if (!DRY && mode === 'balanced' && !conf.wajo) problems.push('balanced 模式缺 VL_EVAL_WAJO_KEY');
if (!DRY && mode === 'fast' && !conf.fast) problems.push('fast 模式缺 VL_EVAL_FAST_KEY');
if (conf.base && !/^https?:\/\//.test(conf.base)) problems.push('VL_EVAL_OPENAI_BASE 要以 http:// 或 https:// 开头');
let qdoc;
try { qdoc = JSON.parse(fs.readFileSync(QFILE, 'utf8')); } catch (e) { problems.push('读不了题目文件 ' + QFILE + '：' + e.message); }
let questions = (qdoc?.questions || []).filter((x) => x && typeof x.q === 'string' && /^[a-z0-9][a-z0-9-]*$/.test(x.id || ''));
if (qdoc && !questions.length) problems.push('题目文件里没有合法的题（每题要有 id 和 q）');
if (LIMIT) questions = questions.slice(0, LIMIT);
const CHROME = env.CHROME || ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find((p) => fs.existsSync(p));
if (!CHROME) problems.push('找不到 Chrome：用环境变量 CHROME 指定');
if (problems.length) { console.error('配置不对：\n' + problems.map((p) => '- ' + p).join('\n')); process.exit(2); }

// 写出去的任何文字都先把 key 和接口地址抹掉
const SECRETS = [conf.key, conf.wajo, conf.fast, conf.base].filter((s) => s && s.length >= 6);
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

// ---------- 打分要用的：页面里量 ----------
const MEASURE_FIG_FN = `const measureFig = (f, i, mw) => {
  const r = f.getBoundingClientRect();
  const kind = ([...f.classList].find((c) => c.startsWith('v-')) || '').slice(2);
  const vis = (el, stop) => {
    if (el.closest('defs, clipPath, mask, pattern, marker, symbol, .st-off')) return false;
    for (let e = el; e && e !== stop; e = e.parentElement) {
      const cs = getComputedStyle(e);
      if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) return false;
    }
    return true;
  };
  let svgs = 0, texts = 0, formulas = 0, overlaps = 0, outside = 0;
  const nodeKeys = [], formulaKeys = [], outsideKeys = [], overlapKeys = [];
  const allSvgs = [...f.querySelectorAll('svg')];
  allSvgs.forEach((s, si) => {
    if (s.closest('.st-frame:not(.on)')) return;
    const sr = s.getBoundingClientRect();
    if (sr.width < 40 || sr.height < 20) return; // 图标之类的小 svg 不算
    svgs++;
    const rawNodes = [...s.querySelectorAll('text, foreignObject.vlm-fo')];
    const ts = [];
    rawNodes.forEach((el, ni) => {
      const isFo = el.tagName.toLowerCase() === 'foreignobject';
      if (!isFo && !(el.textContent || '').trim()) return;
      if (!vis(el, s)) return;
      const b = (isFo ? (el.querySelector('.vlm') || el) : el).getBoundingClientRect();
      if (b.width <= 0 || b.height <= 0) return;
      const key = si + ':' + ni;
      ts.push({ b, key, isFo });
      nodeKeys.push(key);
      if (isFo) { formulas++; formulaKeys.push(key); }
    });
    texts += ts.length;
    for (let a = 0; a < ts.length; a++) {
      const A = ts[a].b;
      if (A.left < sr.left - 2 || A.right > sr.right + 2 || A.top < sr.top - 2 || A.bottom > sr.bottom + 2) {
        outside++;
        outsideKeys.push(ts[a].key);
      }
      for (let b = a + 1; b < ts.length; b++) {
        const B = ts[b].b;
        const w = Math.min(A.right, B.right) - Math.max(A.left, B.left), h = Math.min(A.bottom, B.bottom) - Math.max(A.top, B.top);
        if (w > 0 && h > 0 && w * h > 0.2 * Math.min(A.width * A.height, B.width * B.height)) {
          overlaps++;
          overlapKeys.push(ts[a].key + '|' + ts[b].key);
        }
      }
    }
  });
  return { i, kind, width: Math.round(r.width), tooWide: r.width > mw + 2, svgs, texts, formulas, overlaps, outside, nodeKeys, formulaKeys, outsideKeys, overlapKeys };
};`;
const MEASURE = `(() => {
  const main = document.getElementById('main');
  const mw = main ? main.getBoundingClientRect().width : innerWidth;
  ${MEASURE_FIG_FN}
  const figs = [...document.querySelectorAll('#main .view-fig')].map((f, i) => measureFig(f, i, mw));
  return JSON.stringify({ figs, mainWidth: Math.round(mw), title: document.title, status: (document.getElementById('ask-status') || {}).textContent || '' });
})()`;
const MEASURE_ONE = (k) => `(() => {
  const main = document.getElementById('main');
  const mw = main ? main.getBoundingClientRect().width : innerWidth;
  const f = document.querySelectorAll('#main .view-fig')[${k}];
  if (!f) return 'null';
  ${MEASURE_FIG_FN}
  return JSON.stringify(measureFig(f, ${k}, mw));
})()`;
const SVG_PARSE = (svgs) => `(() => { const P = new DOMParser(); return JSON.stringify(${JSON.stringify(svgs)}.map((s) => { const d = P.parseFromString(s, 'image/svg+xml'); const e = d.querySelector('parsererror'); return e ? (e.textContent || 'parsererror').slice(0, 200) : ''; })); })()`;

// 从磁盘读这一题存下来的问答：页面存 blocks；只有 raw 时自己按行切
function readQA(dir) {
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
function svgStrings(blocks) {
  const out = [];
  for (const b of blocks) {
    if (b?.t !== 'view') continue;
    if (typeof b.svg === 'string') out.push(b.svg);
    if (Array.isArray(b.steps)) for (const s of b.steps) if (typeof s?.svg === 'string') out.push(s.svg);
  }
  return out;
}
function animStats(blocks) {
  let steps = 0, dataStep = 0, dataSay = 0, smil = 0;
  for (const b of blocks) {
    if (b?.t !== 'view') continue;
    if (b.kind === 'steps') steps++;
    for (const s of svgStrings([b])) {
      dataStep += (s.match(/data-step=/g) || []).length;
      dataSay += (s.match(/data-say=/g) || []).length;
      smil += (s.match(SMIL_TAG_RE) || []).length;
    }
  }
  return { stepsViews: steps, dataStep, dataSay, smil, any: steps + dataStep + dataSay + smil > 0 };
}
// check.mjs：仓库自带的排版检查，四种窗口；结果和空项目（只有它自带样例）比，多出来的才算这次回答的
function runCheck(dir) {
  return new Promise((resolve) => {
    execFile(process.execPath, [path.join(REPO, 'check.mjs'), dir], { env: { ...env, CHROME }, timeout: 240000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      const issues = [];
      let size = '';
      for (const line of String(stdout).split('\n')) {
        const m = /^(\S+?)（/.exec(line);
        if (m && !line.startsWith('-')) size = m[1];
        if (line.startsWith('- [')) issues.push(size + ' ' + line.slice(2));
      }
      resolve({ exit: err ? (err.code ?? 1) : 0, issues, stderr: String(stderr).slice(-2000) });
    });
  });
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

function score(r) {
  // 简单的客观分（满分 100），只当趋势看，不是质量的全部：
  // 答出来且格式过 render.mjs 的 checkTopic 30；至少一张图 15；有 SVG 且都能解析 15；字不压字 15（每处重叠扣 3）；
  // 字不出图、图不超宽 10（每处扣 2）；用了一步步翻 / data-step / data-say / 受控 SMIL 动画 10；check.mjs 没有新问题 5；
  // 视觉质量门禁每失败 1 项扣 10（最多扣 30）；修图丢块每块扣 10（最多扣 20）。
  if (!r.answered) return 0;
  let s = 0;
  if (!r.format.errors.length) s += 30;
  if (r.views > 0) s += 15;
  if (r.svg.count > 0 && r.svg.invalid === 0) s += 15;
  s += Math.max(0, 15 - 3 * r.layout.overlaps);
  s += Math.max(0, 10 - 2 * (r.layout.outside + r.layout.tooWide));
  if (r.anim.any) s += 10;
  if (r.check && r.check.newIssues.length === 0) s += 5;
  const gateFailed = r.gates ? Math.max(r.gates.failed?.length || 0, (r.gates.errors?.length || 0) > 0 ? 1 : 0) : 0;
  if (gateFailed > 0) s -= Math.min(30, 10 * gateFailed);
  const dropped = Number(r.dropped) || 0;
  if (dropped > 0) s -= Math.min(20, 10 * dropped);
  return Math.max(0, s);
}

function stripMeasureKeys(f) {
  const { nodeKeys, formulaKeys, outsideKeys, overlapKeys, ...clean } = f;
  return clean;
}

async function evalOne(chrome, serve, item, idx, baseline) {
  const slug = 'eval-' + item.id;
  const dir = makeTopic(slug, item.q, qdoc.learner || '评测用的学习者');
  const r = { id: item.id, q: item.q, expect: item.expect || '', answered: false, seconds: null, status: '', views: 0, kinds: [], format: { errors: [], warnings: [], gateErrors: [] }, gates: { ok: true, failed: [], errors: [], count: 0 }, dropped: 0, svg: { count: 0, invalid: 0, errors: [] }, layout: { overlaps: 0, outside: 0, tooWide: 0, figs: [] }, anim: {}, check: null, pageErrors: [], screens: [] };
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
      r.format = { errors: lint.errors, warnings: lint.warnings, gateErrors: lint.gateErrors || [] };
      const vr = validateBlocks(disk.blocks, { requireView: true });
      const failedGates = Object.entries(vr.gates || {}).filter(([, ok]) => ok === false).map(([k]) => k);
      r.gates = { ok: vr.ok, failed: failedGates, errors: vr.errors || [], count: (vr.errors || []).length };
      r.dropped = Number(disk.qa?.dropped) || 0;
      const views = disk.blocks.filter((b) => b?.t === 'view');
      r.views = views.length;
      r.kinds = [...new Set(views.map((b) => b.kind))];
      const svgs = svgStrings(disk.blocks);
      const parsed = svgs.length ? JSON.parse(await tab.ev(SVG_PARSE(svgs)) || '[]') : [];
      r.svg = { count: svgs.length, invalid: parsed.filter(Boolean).length, errors: parsed.filter(Boolean).slice(0, 5), maxBytes: Math.max(0, ...svgs.map((s) => Buffer.byteLength(s))) };
      r.anim = animStats(disk.blocks);
    }
    const m = JSON.parse(await tab.ev(MEASURE) || '{"figs":[]}');
    const rawFigs = Array.isArray(m.figs) ? m.figs : [];
    const nShot = Math.min(rawFigs.length, 6);
    const measuredFigs = [];
    for (let k = 0; k < rawFigs.length; k++) {
      const f0 = rawFigs[k];
      let rect = null;
      if (k < nShot) {
        rect = JSON.parse(await tab.ev(`(()=>{const f=document.querySelectorAll('#main .view-fig')[${k}];f.scrollIntoView({block:'start'});const b=f.getBoundingClientRect();return JSON.stringify({x:Math.max(0,b.left),y:Math.max(0,b.top),width:Math.min(b.width,innerWidth),height:Math.min(b.height,innerHeight)})})()`) || 'null');
        await sleep(400);
        if (rect && rect.width > 4 && rect.height > 4 && await tab.shot(path.join(OUT, 'screens', `${item.id}-fig${k + 1}.png`), rect)) r.screens.push(`${item.id}-fig${k + 1}.png`);
      }
      const hasStepBar = !!(await tab.ev(`(()=>{const f=document.querySelectorAll('#main .view-fig')[${k}];return !!(f&&f.querySelector('.st-bar [data-stmove="1"]'))})()`));
      if (!hasStepBar) {
        measuredFigs.push(stripMeasureKeys(f0));
        continue;
      }
      // 一步步的图：逐页翻看第 1 至末步（上限 8 步），每页执行几何测量，并截前 6 张图的各步画面，完成后恢复第 1 步
      const stepRecords = [{ step: 1, svgs: f0.svgs, texts: f0.texts, formulas: f0.formulas, overlaps: f0.overlaps, outside: f0.outside, tooWide: f0.tooWide }];
      const seenNodes = new Set(f0.nodeKeys || []);
      const seenFormulas = new Set(f0.formulaKeys || []);
      const seenOutside = new Set(f0.outsideKeys || []);
      const seenOverlaps = new Set(f0.overlapKeys || []);
      let maxSvgs = f0.svgs;
      let maxWidth = f0.width;
      let anyTooWide = f0.tooWide;
      let flipped = false;
      for (let st = 2; st <= 8; st++) {
        const moved = await tab.ev(`(()=>{const b=document.querySelectorAll('#main .view-fig')[${k}]?.querySelector('.st-bar [data-stmove="1"]');if(!b||b.disabled)return 0;b.click();return 1})()`);
        if (!moved) break;
        flipped = true;
        await sleep(700);
        if (k < nShot && rect && rect.width > 4 && rect.height > 4 && await tab.shot(path.join(OUT, 'screens', `${item.id}-fig${k + 1}-step${st}.png`), rect)) {
          r.screens.push(`${item.id}-fig${k + 1}-step${st}.png`);
        }
        const fm = JSON.parse(await tab.ev(MEASURE_ONE(k)) || 'null');
        if (fm) {
          stepRecords.push({ step: st, svgs: fm.svgs, texts: fm.texts, formulas: fm.formulas, overlaps: fm.overlaps, outside: fm.outside, tooWide: fm.tooWide });
          for (const key of fm.nodeKeys || []) seenNodes.add(key);
          for (const key of fm.formulaKeys || []) seenFormulas.add(key);
          for (const key of fm.outsideKeys || []) seenOutside.add(key);
          for (const key of fm.overlapKeys || []) seenOverlaps.add(key);
          if (fm.svgs > maxSvgs) maxSvgs = fm.svgs;
          if (fm.width > maxWidth) maxWidth = fm.width;
          if (fm.tooWide) anyTooWide = true;
        }
      }
      if (flipped) {
        await tab.ev(`(()=>{const f=document.querySelectorAll('#main .view-fig')[${k}];if(!f)return 0;const dot=f.querySelector('.st-bar [data-stgo="0"]');if(dot){dot.click();return 1}for(let i=0;i<8;i++){const b=f.querySelector('.st-bar [data-stmove="-1"]');if(!b||b.disabled)break;b.click()}return 1})()`);
        await sleep(150);
      }
      measuredFigs.push({
        ...stripMeasureKeys(f0),
        width: maxWidth,
        tooWide: anyTooWide,
        svgs: maxSvgs,
        texts: seenNodes.size,
        formulas: seenFormulas.size,
        overlaps: seenOverlaps.size,
        outside: seenOutside.size,
        steps: stepRecords,
      });
    }
    r.layout = {
      overlaps: measuredFigs.reduce((a, f) => a + f.overlaps, 0),
      outside: measuredFigs.reduce((a, f) => a + f.outside, 0),
      tooWide: measuredFigs.filter((f) => f.tooWide).length,
      figs: measuredFigs,
    };
    r.pageErrors = tab.errors.slice(0, 10);
  } catch (e) {
    r.status = '出错：' + e.message;
  } finally { tab.close(); }
  if (r.answered) {
    const c = await runCheck(dir);
    const base = new Set(baseline?.issues || []);
    r.check = { exit: c.exit, issues: c.issues.length, newIssues: c.issues.filter((x) => !base.has(x)).slice(0, 20) };
  }
  r.score = score(r);
  log(`[${item.id}] ${r.answered ? '答完' : '没答完'} ${r.seconds}s 图 ${r.views}（${r.kinds.join('/')}） SVG ${r.svg.count}/坏 ${r.svg.invalid} 重叠 ${r.layout.overlaps} 出界 ${r.layout.outside} 动画 ${r.anim.any ? '有' : '无'} 门禁失败 ${r.gates.count} 丢块 ${r.dropped} 分 ${r.score}`);
  return r;
}

function summaryMd(res) {
  const esc = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
  const avg = res.results.length ? Math.round(res.results.reduce((a, r) => a + r.score, 0) / res.results.length) : 0;
  const L = [];
  L.push(`### Live visual eval ${res.dryRun ? '（dry-run：假模型 + 样例回答，不代表模型质量）' : ''}`);
  L.push('');
  L.push(`- 模式：\`${res.mode}\`${res.model ? ` · 模型：\`${esc(res.model)}\`` : ''} · 提交：\`${res.commit || '?'}\` · ${res.finishedAt}`);
  L.push(`- 平均分：**${avg} / 100** · 答出来 ${res.results.filter((r) => r.answered).length}/${res.results.length} · check.mjs 空项目基线 ${res.baseline ? res.baseline.issues.length + ' 处' : '没跑'}（只算多出来的）`);
  L.push('');
  L.push('| 题 | 答出 | 秒 | 图（种类） | SVG 数/坏 | 字重叠 | 出界/超宽 | 一步步/动画 | 门禁失败 | 丢块 | check 新问题 | 格式错误 | 分 |');
  L.push('|---|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const r of res.results) {
    const anim = r.anim?.any ? `steps ${r.anim.stepsViews} · data-step ${r.anim.dataStep} · data-say ${r.anim.dataSay}${r.anim.smil ? ' · SMIL ' + r.anim.smil : ''}` : '—';
    const gateCount = r.gates ? r.gates.count : 0;
    const dropped = Number(r.dropped) || 0;
    L.push(`| ${esc(r.id)} | ${r.answered ? '✅' : '❌ ' + esc(r.status).slice(0, 60)} | ${r.seconds ?? '—'} | ${r.views}（${esc(r.kinds.join('/'))}） | ${r.svg.count}/${r.svg.invalid} | ${r.layout.overlaps} | ${r.layout.outside}/${r.layout.tooWide} | ${anim} | ${gateCount} | ${dropped} | ${r.check ? r.check.newIssues.length : '—'} | ${r.format.errors.length} | **${r.score}** |`);
  }
  const notes = [];
  for (const r of res.results) {
    for (const e of r.format.errors) notes.push(`- \`${r.id}\` 格式：${esc(e)}`);
    for (const e of (r.gates?.errors || []).slice(0, 8)) notes.push(`- \`${r.id}\` 门禁：${esc(e)}`);
    if (Number(r.dropped) > 0) notes.push(`- \`${r.id}\` 丢块：修图丢弃 ${r.dropped} 块`);
    for (const fig of r.layout?.figs || []) {
      for (const st of fig.steps || []) {
        if (st.overlaps > 0 || st.outside > 0 || st.tooWide) {
          notes.push(`- \`${r.id}\` 图 ${fig.i + 1} 第 ${st.step} 步：重叠 ${st.overlaps}、出界 ${st.outside}${st.tooWide ? '、超宽' : ''}`);
        }
      }
    }
    for (const e of r.svg.errors || []) notes.push(`- \`${r.id}\` SVG 解析：${esc(e)}`);
    for (const e of (r.check?.newIssues || []).slice(0, 8)) notes.push(`- \`${r.id}\` check.mjs：${esc(e)}`);
    for (const e of r.format.warnings.slice(0, 5)) notes.push(`- \`${r.id}\` 提醒：${esc(e)}`);
    for (const e of r.pageErrors.slice(0, 3)) notes.push(`- \`${r.id}\` 页面报错：${esc(e).slice(0, 200)}`);
  }
  if (notes.length) { L.push(''); L.push('<details><summary>细节</summary>'); L.push(''); L.push(...notes.slice(0, 80)); L.push(''); L.push('</details>'); }
  L.push('');
  L.push('截图（每题整页 + 每张图）、回答原文、results.json 在本次运行的 artifact `live-visual-eval` 里。分数是启发式：格式 30 · 有图 15 · SVG 能解析 15 · 字不重叠 15 · 不出界 10 · 一步步/动画 10 · check.mjs 无新问题 5；视觉门禁每项扣 10（上限 30）、修图丢块每块扣 10（上限 20）。');
  return L.join('\n') + '\n';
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
const baseline = await runCheck(bdir);
log(`check.mjs 基线：${baseline.issues.length} 处已有问题`);

const results = new Array(questions.length);
let next = 0;
await Promise.all(Array.from({ length: Math.min(CONC, questions.length) }, async () => {
  for (;;) { const i = next++; if (i >= questions.length) return; results[i] = await evalOne(chrome, serve, questions[i], i, baseline); }
}));
serve.flush();
let commit = E('GITHUB_SHA').slice(0, 7);
if (!commit) commit = await new Promise((r) => execFile('git', ['-C', REPO, 'rev-parse', '--short', 'HEAD'], (e, o) => r(e ? '' : String(o).trim())));
const res = { dryRun: DRY, mode, model: DRY ? 'mock' : (mode === 'deep' ? conf.model : mode === 'balanced' ? 'wajo-fo' : 'free-pool'), commit, startedAt, finishedAt: now(), baseline: { issues: baseline.issues }, mockHits: DRY ? mockHits : undefined, results };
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
  // dry-run 要能证明整条路是通的：每题都答出来、样例里的 SVG 都能解析、用上了一步步翻
  const bad = results.filter((r) => !r.answered || r.svg.count === 0 || r.svg.invalid || !r.anim.any || r.format.errors.length);
  if (bad.length) { console.error('dry-run 没走通：' + bad.map((r) => r.id + '（' + redact(r.status) + '）').join('，')); process.exit(1); }
}
process.exit(0);
