// 学习页的生成和检查。服务每次打开一个学习项目，都用这里现场把 topic.json 和回答格式（answer-spec.md）
// 填进 template.html；改了模板，所有项目下次打开就是新的。build.mjs、check.mjs 也用这里。
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SVG_POLICY, validateViewBlock, validateBlockMath } from './visual-validator.mjs';
import { VIEW_KINDS } from './view-schema.mjs';

export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const SLUG = /^[a-z0-9][a-z0-9-]*$/;
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const readJsonAsync = async (f) => { try { return JSON.parse(await fsp.readFile(f, 'utf8')); } catch { return null; } };
const str = (v) => typeof v === 'string' && v.trim();
const arr = (v) => (Array.isArray(v) ? v : []);

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return out;
}

// 嵌进 <script> 里的 JSON：转义 <，避免内容里的 </script> 提前结束脚本
export const embed = (v) => JSON.stringify(v).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
export const escapeHtml = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
export const SCRIPT_SLOT = Symbol.for('vibe-learning.script-nonce-slot');
export const HTML_SEGMENTS = Symbol.for('vibe-learning.html-segments');
const NULL_BUF = Buffer.from('null', 'utf8');

const TEMPLATE_PATH = path.join(HERE, 'template.html');
const SPEC_PATH = path.join(HERE, 'answer-spec.md');
let staticShellCache = null;
let staticShellInflight = null;

function sameStaticVersion(entry, tplSt, specSt) {
  return !!entry &&
    entry.tplMtimeMs === tplSt.mtimeMs &&
    entry.tplSize === tplSt.size &&
    entry.specMtimeMs === specSt.mtimeMs &&
    entry.specSize === specSt.size;
}

function splitScriptSlots(str, atLineStart) {
  const parts = [];
  const re = /^<script>$/gm;
  let last = 0;
  let m;
  while ((m = re.exec(str)) !== null) {
    if (m.index === 0 && !atLineStart) continue;
    if (m.index > last) parts.push(Buffer.from(str.slice(last, m.index), 'utf8'));
    parts.push(SCRIPT_SLOT);
    last = m.index + m[0].length;
  }
  if (last < str.length) parts.push(Buffer.from(str.slice(last), 'utf8'));
  return parts;
}

export function compileShellSegments(shell) {
  if (!shell || shell.p0 === null) return null;
  if (shell.segs) return shell.segs;
  const segs = {
    p0: splitScriptSlots(shell.p0, true),
    p1: splitScriptSlots(shell.p1, false),
    p2: splitScriptSlots(shell.p2, false),
    p3: shell.p3 !== null ? splitScriptSlots(shell.p3, false) : null,
  };
  shell.segs = segs;
  return segs;
}

function buildStaticShell(template, spec) {
  const specJson = embed(spec);
  const svgPolicyJson = embed(SVG_POLICY);
  const withStatic = ('<!DOCTYPE html>\n<html lang="zh-CN">\n' + template + '\n</html>\n')
    .replace('__SPEC_JSON__', () => specJson)
    .replace('__SVG_POLICY_JSON__', () => svgPolicyJson);
  const titleIdx = withStatic.indexOf('__TITLE__');
  const topicIdx = withStatic.indexOf('__TOPIC_JSON__');
  const initIdx = withStatic.indexOf('__INIT_DATA_JSON__');
  if (titleIdx !== -1 && topicIdx !== -1 && titleIdx < topicIdx) {
    if (initIdx !== -1 && topicIdx < initIdx) {
      return {
        p0: withStatic.slice(0, titleIdx),
        p1: withStatic.slice(titleIdx + '__TITLE__'.length, topicIdx),
        p2: withStatic.slice(topicIdx + '__TOPIC_JSON__'.length, initIdx),
        p3: withStatic.slice(initIdx + '__INIT_DATA_JSON__'.length),
        raw: null,
        segs: null,
      };
    }
    return {
      p0: withStatic.slice(0, titleIdx),
      p1: withStatic.slice(titleIdx + '__TITLE__'.length, topicIdx),
      p2: withStatic.slice(topicIdx + '__TOPIC_JSON__'.length),
      p3: null,
      raw: null,
      segs: null,
    };
  }
  return { p0: null, p1: null, p2: null, p3: null, raw: withStatic, segs: null };
}

function fillStaticShell(shell, topic, initData = null) {
  const title = escapeHtml(topic.title || 'Vibe Learning');
  const topicJson = embed(topic);
  const initJson = Buffer.isBuffer(initData?.buf)
    ? initData.buf.toString('utf8')
    : Buffer.isBuffer(initData)
      ? initData.toString('utf8')
      : initData != null
        ? embed(initData)
        : 'null';
  if (shell.p0 !== null) {
    if (shell.p3 !== null) {
      return shell.p0 + title + shell.p1 + topicJson + shell.p2 + initJson + shell.p3;
    }
    return shell.p0 + title + shell.p1 + topicJson + shell.p2;
  }
  return shell.raw
    .replace('__TITLE__', () => title)
    .replace('__TOPIC_JSON__', () => topicJson)
    .replace('__INIT_DATA_JSON__', () => initJson);
}

function fillStaticShellSegments(shell, topic, initData = null) {
  const segs = compileShellSegments(shell);
  if (!segs) return fillStaticShell(shell, topic, initData);
  const titleBuf = Buffer.from(escapeHtml(topic.title || 'Vibe Learning'), 'utf8');
  const topicBuf = Buffer.from(embed(topic), 'utf8');
  const parts = [...segs.p0, titleBuf, ...segs.p1, topicBuf, ...segs.p2];
  if (segs.p3 !== null) {
    const initBuf = Buffer.isBuffer(initData?.buf)
      ? initData.buf
      : Buffer.isBuffer(initData)
        ? initData
        : initData != null
          ? Buffer.from(embed(initData), 'utf8')
          : NULL_BUF;
    parts.push(initBuf, ...segs.p3);
  }
  return { [HTML_SEGMENTS]: true, parts };
}

function getStaticShellSync() {
  const tplSt = fs.statSync(TEMPLATE_PATH);
  const specSt = fs.statSync(SPEC_PATH);
  if (sameStaticVersion(staticShellCache, tplSt, specSt)) {
    return staticShellCache.shell;
  }
  const spec = fs.readFileSync(SPEC_PATH, 'utf8');
  const template = fs.readFileSync(TEMPLATE_PATH, 'utf8');
  const shell = buildStaticShell(template, spec);
  staticShellCache = {
    tplMtimeMs: tplSt.mtimeMs,
    tplSize: tplSt.size,
    specMtimeMs: specSt.mtimeMs,
    specSize: specSt.size,
    shell,
  };
  return shell;
}

async function getStaticShellAsync() {
  const [tplSt, specSt] = await Promise.all([
    fsp.stat(TEMPLATE_PATH),
    fsp.stat(SPEC_PATH),
  ]);
  if (sameStaticVersion(staticShellCache, tplSt, specSt)) {
    return staticShellCache.shell;
  }
  if (sameStaticVersion(staticShellInflight, tplSt, specSt)) {
    return staticShellInflight.promise;
  }
  const entry = {
    tplMtimeMs: tplSt.mtimeMs,
    tplSize: tplSt.size,
    specMtimeMs: specSt.mtimeMs,
    specSize: specSt.size,
    promise: null,
  };
  entry.promise = (async () => {
    const [template, spec] = await Promise.all([
      fsp.readFile(TEMPLATE_PATH, 'utf8'),
      fsp.readFile(SPEC_PATH, 'utf8'),
    ]);
    const shell = buildStaticShell(template, spec);
    staticShellCache = {
      tplMtimeMs: tplSt.mtimeMs,
      tplSize: tplSt.size,
      specMtimeMs: specSt.mtimeMs,
      specSize: specSt.size,
      shell,
    };
    return shell;
  })().finally(() => {
    if (staticShellInflight === entry) staticShellInflight = null;
  });
  staticShellInflight = entry;
  return entry.promise;
}

// 学习页：模板 + 这个项目的 topic.json + 回答格式（可选附带首屏内联集合水合数据）
// serve：给页面之前再加工一下（serve.mjs 用它接上学习画像）；check.mjs 不传，原样
export function renderTopic(dir, serve = (t) => t, initData = null) {
  const topic = serve(readJson(path.join(dir, 'topic.json')));
  if (!topic) return null;
  return fillStaticShell(getStaticShellSync(), topic, initData);
}

export async function renderTopicAsync(dir, serve = (t) => t, initData = null, transformShell = null, options = null) {
  const [rawTopic, baseShell, resolvedInit] = await Promise.all([
    readJsonAsync(path.join(dir, 'topic.json')),
    getStaticShellAsync(),
    initData,
  ]);
  const [topic, shell] = await Promise.all([
    serve(rawTopic),
    typeof transformShell === 'function' ? transformShell(baseShell) : baseShell,
  ]);
  if (!topic) return null;
  return options?.segments
    ? fillStaticShellSegments(shell, topic, resolvedInit)
    : fillStaticShell(shell, topic, resolvedInit);
}

// 页面代码最后改动的时间：模板、回答格式或 SVG 白名单契约改了，开着的页面就刷新
export function codeRev() {
  const m = (f) => { try { return fs.statSync(path.join(HERE, f)).mtimeMs; } catch { return 0; } };
  return Math.max(m('template.html'), m('answer-spec.md'), m('home.html'), m('profile.html'), m('vendor/vl-theme.css'), m('vendor/vl-theme.js'), m('vendor/vl-svg.css'), m('vendor/vl-math.js'), m('vendor/vl-svg.js'), m('vendor/vl-a11y.css'), m('vendor/vl-a11y.js'), m('vendor/vl-upload.js'), m('visual-validator.mjs'), m('view-schema.mjs'));
}
const CODE_REV_TTL_MS = 10_000;
let codeRevCache = null; // { value, expiresAt }
let codeRevInflight = null;
export async function codeRevAsync() {
  const now = Date.now();
  if (codeRevCache && codeRevCache.expiresAt > now) return codeRevCache.value;
  if (codeRevInflight) return codeRevInflight;
  const m = async (f) => { try { return (await fsp.stat(path.join(HERE, f))).mtimeMs; } catch { return 0; } };
  codeRevInflight = Promise.all([m('template.html'), m('answer-spec.md'), m('home.html'), m('profile.html'), m('vendor/vl-theme.css'), m('vendor/vl-theme.js'), m('vendor/vl-svg.css'), m('vendor/vl-math.js'), m('vendor/vl-svg.js'), m('vendor/vl-a11y.css'), m('vendor/vl-a11y.js'), m('vendor/vl-upload.js'), m('visual-validator.mjs'), m('view-schema.mjs')])
    .then((rs) => {
      const value = Math.max(...rs);
      codeRevCache = { value, expiresAt: Date.now() + CODE_REV_TTL_MS };
      return value;
    })
    .finally(() => { codeRevInflight = null; });
  return codeRevInflight;
}

// 首页用：每个学习项目的标题、问了几个问题、最后问的是什么、什么时候
const topicDirs = (root) => { try { return fs.readdirSync(root).filter((d) => SLUG.test(d) && fs.existsSync(path.join(root, d, 'topic.json'))); } catch { return []; } };
function readQAs(root, slug) {
  try {
    return fs.readdirSync(path.join(root, slug, 'data', 'qa')).filter((n) => n.endsWith('.json'))
      .map((n) => readJson(path.join(root, slug, 'data', 'qa', n))).filter((q) => q && str(q.q));
  } catch { return []; /* 还没有问答 */ }
}
function extractTopicMeta(slug, topic) {
  const raw = topic || {};
  return {
    title: str(raw.title) ? raw.title : slug,
    scope: str(raw.scope) ? raw.scope : '',
    subject: str(raw.dream?.digest?.subject) ? raw.dream.digest.subject : '',
    createdAt: raw.createdAt || '',
    preparing: !!raw.preparing,
    // 课程项目：属于哪门课、第几集。首页把同一门课的几集收成一张卡片，点进去是这门课的页
    course: raw.course && str(raw.course.name)
      ? {
          id: str(raw.course.id) ? raw.course.id : raw.course.name,
          name: raw.course.name,
          no: raw.course.no,
          total: raw.course.total,
          teacher: raw.course.teacher || '',
          duration: raw.course.duration || '',
        }
      : null,
  };
}
function buildTopicSummaryFromMeta(slug, topicMeta, qas) {
  const sorted = [...qas].sort((a, b) => String(a.at ?? '').localeCompare(String(b.at ?? '')));
  // 复述页里说的话不算问题；什么时候用过，复述也算。课程项目里预先放好的笔记（带 lesson）不算问题
  const retold = new Set(sorted.filter((q) => q.retell && q.thread).map((q) => q.thread));
  const asked = sorted.filter((q) => !retold.has(q.thread) && !q.lesson);
  const last = asked[asked.length - 1];
  return {
    slug,
    title: topicMeta.title,
    scope: topicMeta.scope,
    subject: topicMeta.subject,
    count: asked.length,
    last: last ? last.q : '',
    at: sorted[sorted.length - 1]?.at || topicMeta.createdAt || '',
    preparing: topicMeta.preparing,
    course: topicMeta.course,
  };
}
function buildTopicSummary(slug, topic, qas) {
  return buildTopicSummaryFromMeta(slug, extractTopicMeta(slug, topic), qas);
}
function extractQaKeptModels(qa) {
  const out = [];
  arr(qa.blocks).forEach((b, i) => {
    if (b?.t !== 'view' || b.kind !== 'draw' || !str(b.kept) || !str(b.svg)) return;
    out.push({ qa: qa.id, thread: qa.thread || '', i, title: str(b.title) ? b.title : '', alt: str(b.alt) ? b.alt : '', svg: b.svg, at: b.kept });
  });
  return out.length ? out : null;
}
function extractQaMeta(qStat, qa) {
  if (!qa || !str(qa.q)) {
    return { mtimeMs: qStat.mtimeMs, size: qStat.size, valid: false };
  }
  return {
    mtimeMs: qStat.mtimeMs,
    size: qStat.size,
    valid: true,
    id: qa.id,
    at: qa.at ?? '',
    q: qa.q,
    thread: qa.thread || '',
    retell: Boolean(qa.retell),
    lesson: Boolean(qa.lesson),
    models: extractQaKeptModels(qa),
  };
}
function extractTopicModels(slug, topic, qas) {
  const out = [];
  const project = str(topic.title) ? topic.title : slug;
  for (const qa of qas) {
    const kept = extractQaKeptModels(qa);
    if (!kept) continue;
    for (const m of kept) out.push({ slug, project, ...m });
  }
  return out;
}
export function listTopics(root) {
  return topicDirs(root).map((slug) => {
    const topic = readJson(path.join(root, slug, 'topic.json')) ?? {};
    const qas = readQAs(root, slug);
    return buildTopicSummary(slug, topic, qas);
  }).sort((a, b) => String(b.at).localeCompare(String(a.at)));
}

// 首页用：学习者在复述页里收进来的思维模型（图上记着 kept），所有项目的，最近收的在前
export function listModels(root) {
  const out = [];
  for (const slug of topicDirs(root)) {
    const topic = readJson(path.join(root, slug, 'topic.json')) ?? {};
    out.push(...extractTopicModels(slug, topic, readQAs(root, slug)));
  }
  return out.sort((a, b) => String(b.at).localeCompare(String(a.at)));
}

// 首页用（异步单遍）：列出候选项目目录、取文件指纹、单遍读取一个项目或整个数据目录
export async function listTopicSlugsAsync(root) {
  try { return (await fsp.readdir(root)).filter((d) => SLUG.test(d)); } catch { return []; }
}
export async function statTopicLightFingerprint(root, slug) {
  const [topicStat, qaDirStat] = await Promise.all([
    fsp.stat(path.join(root, slug, 'topic.json')).catch(() => null),
    fsp.stat(path.join(root, slug, 'data', 'qa')).catch(() => null),
  ]);
  if (!topicStat || !topicStat.isFile()) return null;
  return {
    topic: { mtimeMs: topicStat.mtimeMs, size: topicStat.size },
    qaDirMtimeMs: qaDirStat && qaDirStat.isDirectory() ? qaDirStat.mtimeMs : null,
  };
}
export function sameLightFingerprint(a, b) {
  if (!a || !b) return false;
  return a.topic.mtimeMs === b.topic.mtimeMs
    && a.topic.size === b.topic.size
    && (a.qaDirMtimeMs ?? null) === (b.qaDirMtimeMs ?? null);
}
export async function statTopicFingerprint(root, slug, fileConcurrency = 4) {
  const light = await statTopicLightFingerprint(root, slug);
  if (!light) return null;
  const qaDir = path.join(root, slug, 'data', 'qa');
  let qaNames = [];
  if (light.qaDirMtimeMs !== null) {
    try { qaNames = (await fsp.readdir(qaDir)).filter((n) => n.endsWith('.json')).sort(); } catch { /* 还没有问答 */ }
  }
  const qaStats = (await mapLimit(qaNames, fileConcurrency, async (name) => {
    try {
      const st = await fsp.stat(path.join(qaDir, name));
      return st.isFile() ? { name, mtimeMs: st.mtimeMs, size: st.size } : null;
    } catch { return null; }
  })).filter(Boolean);
  return { topic: light.topic, qaDirMtimeMs: light.qaDirMtimeMs, qas: qaStats };
}
export function sameFingerprint(a, b) {
  if (!a || !b) return false;
  if (a.topic.mtimeMs !== b.topic.mtimeMs || a.topic.size !== b.topic.size) return false;
  if (a.qas.length !== b.qas.length) return false;
  for (let i = 0; i < a.qas.length; i++) {
    if (a.qas[i].name !== b.qas[i].name || a.qas[i].mtimeMs !== b.qas[i].mtimeMs || a.qas[i].size !== b.qas[i].size) return false;
  }
  return true;
}
export async function loadTopicAsync(root, slug, opts = {}) {
  const fileConcurrency = opts.fileConcurrency ?? 4;
  const fp = opts.fp ?? await statTopicFingerprint(root, slug, fileConcurrency);
  if (!fp) return null;
  const prev = opts.prev;
  const sameTopicFile = Boolean(
    prev?.topicMeta
    && prev?.fp?.topic
    && prev.fp.topic.mtimeMs === fp.topic.mtimeMs
    && prev.fp.topic.size === fp.topic.size
  );
  const topicMeta = sameTopicFile
    ? prev.topicMeta
    : extractTopicMeta(slug, (await readJsonAsync(path.join(root, slug, 'topic.json'))) ?? {});
  const qaDir = path.join(root, slug, 'data', 'qa');
  const prevQaMeta = prev?.qaMeta instanceof Map ? prev.qaMeta : null;
  const toRead = [];
  const reused = new Map();
  for (const qStat of fp.qas) {
    const cachedMeta = prevQaMeta?.get(qStat.name);
    if (cachedMeta && cachedMeta.mtimeMs === qStat.mtimeMs && cachedMeta.size === qStat.size) {
      reused.set(qStat.name, cachedMeta);
    } else {
      toRead.push(qStat);
    }
  }
  const freshEntries = await mapLimit(toRead, fileConcurrency, async (qStat) => {
    const qa = await readJsonAsync(path.join(qaDir, qStat.name));
    return [qStat.name, extractQaMeta(qStat, qa)];
  });
  const fresh = new Map(freshEntries);
  const qaMeta = new Map();
  const validQas = [];
  const models = [];
  const project = topicMeta.title;
  for (const qStat of fp.qas) {
    const meta = reused.get(qStat.name) ?? fresh.get(qStat.name);
    if (!meta) continue;
    qaMeta.set(qStat.name, meta);
    if (!meta.valid) continue;
    validQas.push(meta);
    if (meta.models) {
      for (const m of meta.models) models.push({ slug, project, ...m });
    }
  }
  return {
    slug,
    topic: buildTopicSummaryFromMeta(slug, topicMeta, validQas),
    models,
    fp,
    topicMeta,
    qaMeta,
  };
}
export async function loadWorkspaceAsync(root, opts = {}) {
  const topicConcurrency = opts.topicConcurrency ?? 4;
  const slugs = await listTopicSlugsAsync(root);
  const entries = (await mapLimit(slugs, topicConcurrency, (slug) => loadTopicAsync(root, slug, opts))).filter(Boolean);
  const topics = entries.map((e) => e.topic).sort((a, b) => String(b.at).localeCompare(String(a.at)));
  const models = entries.flatMap((e) => e.models).sort((a, b) => String(b.at).localeCompare(String(a.at)));
  return { topics, models };
}

// 检查一个项目的 topic.json 和问答。页面会尽量照样显示，这里只给提醒
export function checkTopic(dir) {
  const errors = [];
  const warnings = [];
  const need = (cond, msg) => { if (!cond) errors.push(msg); };
  const topic = readJson(path.join(dir, 'topic.json'));
  if (!topic) return { errors: [`读不了 ${path.join(dir, 'topic.json')}`], warnings, count: 0 };
  need(SLUG.test(topic.slug ?? ''), 'slug 只能用小写字母、数字和连字符');
  need(path.basename(dir) === topic.slug, `slug「${topic.slug}」要和目录名「${path.basename(dir)}」一样`);
  need(str(topic.title), '缺 title');
  need(str(topic.learner), '缺 learner：学习者是谁、会什么、为什么学');
  if (!str(topic.scope)) warnings.push('没有 scope：这次想弄懂什么，一句话');
  if (topic.sources != null) need(Array.isArray(topic.sources) && topic.sources.every((s) => str(s?.path) || str(s?.url)), 'sources 每一项要有 path 或 url');
  if (!str(topic.brief)) warnings.push('没有 brief（底稿）：网页上的 AI 只能靠自己的知识和现查');
  if (!topic.course && (!Array.isArray(topic.starters) || !topic.starters.length)) warnings.push('没有 starters：2 到 4 个可以从这里问起的问题');

  let files = [];
  try { files = fs.readdirSync(path.join(dir, 'data', 'qa')).filter((n) => n.endsWith('.json')); } catch { /* 还没有问答 */ }
  const ids = new Set(files.map((n) => n.slice(0, -5)));
  for (const n of files) {
    let qa;
    try { qa = JSON.parse(fs.readFileSync(path.join(dir, 'data', 'qa', n), 'utf8')); } catch (e) { errors.push(`问答 ${n}：不是合法 JSON（${e.message}）`); continue; }
    const at = `问答 ${n}`;
    if (!str(qa.id) || qa.id + '.json' !== n) errors.push(`${at}：id 要和文件名一样`);
    if (!str(qa.q)) errors.push(`${at}：缺 q（问题）`);
    if (!str(qa.at)) errors.push(`${at}：缺 at（时间）`);
    if (qa.retell != null && (!str(qa.retell.qa) || !str(qa.thread))) errors.push(`${at}：retell 要有 qa，问答要有 thread`);
    else if (qa.retell && !ids.has(qa.retell.qa)) warnings.push(`${at}：复述的那个回答（${qa.retell.qa}）找不到了`);
    const blocks = Array.isArray(qa.blocks) ? qa.blocks : [];
    if (!blocks.length) errors.push(`${at}：blocks 是空的`);
    if (!blocks.some((b) => b?.t === 'view') && !qa.lesson && !blocks.some((b) => b?.ask === true)) warnings.push(`${at}：没有可视化（view）`);
    const card = qa.card === true;
    blocks.forEach((b, i) => checkBlock(b, `${at} 第 ${i + 1} 块`, warnings, { card }));
  }
  return { errors, warnings, count: files.length };
}

function checkBlock(b, at, warnings, { card = false } = {}) {
  if (!b || !['text', 'view', 'saved', 'img', 'fold'].includes(b.t)) { warnings.push(`${at}：t 只能是 text / view / saved / img / fold`); return; }
  if (b.t === 'text' && !str(b.md)) warnings.push(`${at}：text 缺 md`);
  if (b.t === 'img' && !(Array.isArray(b.items) && b.items.length && b.items.every((it) => str(it?.src)))) warnings.push(`${at}：img 要有 items，每一项要有 src`);
  if (b.t === 'fold' && (!str(b.title) || !str(b.md))) warnings.push(`${at}：fold 要有 title 和 md`);
  if (b.t === 'text' || b.t === 'fold') {
    const mr = validateBlockMath(b, { where: at });
    for (const err of mr.errors) warnings.push(err);
  }
  if (b.t !== 'view') return;
  if (!VIEW_KINDS.includes(b.kind)) { warnings.push(`${at}：kind「${b.kind}」不认识，只能是 ${VIEW_KINDS.join(' / ')}`); return; }
  const vr = validateViewBlock(b, { where: at, card });
  for (const err of vr.errors) warnings.push(err);
  for (const warn of vr.warnings || []) warnings.push(warn);
}
