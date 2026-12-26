// 登录和访问控制：谁能进这个服务，全在这个文件里。
// 每个请求先过 guard()，过了才轮到 serve.mjs；serve.mjs 自己不开端口（test/access-guard.test.mjs 守着）。
// 改这个文件的 PR 不会自动合并，要人看过（.github/workflows/stitch-auto-merge.yml 的 SENSITIVE）。
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { count, capture, report } from './sentry.mjs';

export const HOST = '127.0.0.1';
// 密码门放行的就是这两类名字（写死在一条里，别的路径照样要登录）
export const UPLOAD_NAME = /^up-[0-9a-f]{24}\.(png|jpg|webp|gif|pdf|docx|xlsx|pptx|doc|xls|ppt|zip|tar\.gz|tgz|7z|txt|md|csv|json|py|ipynb|js|ts|java|c|cpp|h|go|rs|sh|tex)$/;

const LOGIN_CSP = "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";
// Antigravity 2.0 本机 MCP Apps 面板（antigravity/app.html）嵌着学习页：只在非公开、无密码门的本机模式放行受控白名单
const APP_FRAME_ANCESTORS = ['http://127.0.0.1:*', 'http://localhost:*', 'vscode-webview:', 'antigravity:'];
const FRAME_SCHEME = /^(?!https?:$)[a-z][a-z0-9+.-]*:$/i;
const FRAME_ORIGIN = /^https?:\/\/(?:\[[0-9a-f:]+\]|[A-Za-z0-9.-]+)(?::(?:\d+|\*))?$/i;

function parseFrameAncestors(raw) {
  const out = [];
  for (const part of String(raw || '').trim().split(/\s+/)) {
    if (!part) continue;
    if (FRAME_SCHEME.test(part) || FRAME_ORIGIN.test(part)) {
      if (!out.includes(part)) out.push(part);
    }
  }
  return out;
}

function buildPageCsp(nonce, frameAncestors) {
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}'`,
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self' data:",
    "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    "connect-src 'self' https: http:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    `frame-ancestors ${frameAncestors}`,
  ].join('; ');
}

export const COMPRESS_MIN_BYTES = 1024;
const BROTLI_OPTS = { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } };
const GZIP_OPTS = { level: 6 };

// 按 RFC 9110 解析 Accept-Encoding：忽略 q=0，按权重比较，同权重优先 br，其次 gzip
export function pickEncoding(acceptEncoding) {
  if (!acceptEncoding) return '';
  let brQ = null;
  let gzipQ = null;
  let starQ = null;
  for (const raw of String(acceptEncoding).split(',')) {
    const parts = raw.trim().split(';');
    const token = parts[0].trim().toLowerCase();
    if (!token) continue;
    let q = 1;
    let valid = true;
    for (let i = 1; i < parts.length; i++) {
      const m = /^\s*q\s*=\s*([01](?:\.\d+)?|\.\d+)\s*$/i.exec(parts[i]);
      if (m) {
        q = Number(m[1]);
        if (!Number.isFinite(q) || q < 0 || q > 1) valid = false;
        break;
      }
      if (/^\s*q\s*=/i.test(parts[i])) {
        valid = false;
        break;
      }
    }
    if (!valid) continue;
    if (token === 'br') brQ = brQ === null ? q : Math.max(brQ, q);
    else if (token === 'gzip' || token === 'x-gzip') gzipQ = gzipQ === null ? q : Math.max(gzipQ, q);
    else if (token === '*') starQ = starQ === null ? q : Math.max(starQ, q);
  }
  const effBr = brQ !== null ? brQ : (starQ !== null ? starQ : 0);
  const effGzip = gzipQ !== null ? gzipQ : (starQ !== null ? starQ : 0);
  if (effBr <= 0 && effGzip <= 0) return '';
  return effBr >= effGzip ? 'br' : 'gzip';
}

export function compressBuffer(buf, enc) {
  if (enc === 'br') return zlib.brotliCompressSync(buf, BROTLI_OPTS);
  if (enc === 'gzip') return zlib.gzipSync(buf, GZIP_OPTS);
  return buf;
}

export function variantEtag(baseEtag, enc) {
  if (!enc || !baseEtag) return baseEtag;
  return baseEtag.endsWith('"') ? baseEtag.slice(0, -1) + '-' + enc + '"' : baseEtag + '-' + enc;
}

export function sendCompressed(res, code, headers, rawBuf) {
  const buf = Buffer.isBuffer(rawBuf) ? rawBuf : Buffer.from(String(rawBuf ?? ''), 'utf8');
  const enc = buf.length >= COMPRESS_MIN_BYTES ? pickEncoding(res.req?.headers?.['accept-encoding']) : '';
  const out = enc ? compressBuffer(buf, enc) : buf;
  const isHead = res.req?.method === 'HEAD';
  const h = { ...headers, Vary: 'Accept-Encoding' };
  if (enc) h['Content-Encoding'] = enc;
  if (!isHead) h['Content-Length'] = out.length;
  res.writeHead(code, h);
  res.end(isHead ? undefined : out);
}

function htmlHeaders({ csp, xFrameOptions }) {
  const h = {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': csp,
    Vary: 'Accept-Encoding',
  };
  if (xFrameOptions) h['X-Frame-Options'] = xFrameOptions;
  return h;
}

async function checkPassword(pw, h) {
  const m = /^scrypt\$(\d+)\$(\d+)\$(\d+)\$([A-Za-z0-9+/=]+)\$([A-Za-z0-9+/=]+)$/.exec(h);
  if (!m || typeof pw !== 'string' || !pw || pw.length > 1024) return false;
  const [N, r, p] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const want = Buffer.from(m[5], 'base64');
  if (!want.length) return false;
  try {
    const got = await new Promise((resolve, reject) => {
      crypto.scrypt(pw, Buffer.from(m[4], 'base64'), want.length, { N, r, p, maxmem: 256 * N * r + (1 << 20) }, (err, derivedKey) => {
        if (err) reject(err);
        else resolve(derivedKey);
      });
    });
    return got.length === want.length && crypto.timingSafeEqual(got, want);
  } catch { return false; }
}
function readCookie(req, name) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return '';
}
function readRaw(req, max) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => { size += c.length; if (size <= max) chunks.push(c); });
    req.on('end', () => resolve(size > max ? null : Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => resolve(null));
  });
}
export function validAppToken(got, want) {
  if (typeof want !== 'string' || !want || typeof got !== 'string' || !got) return false;
  const gotHash = crypto.createHash('sha256').update(got, 'utf8').digest();
  const wantHash = crypto.createHash('sha256').update(want, 'utf8').digest();
  return crypto.timingSafeEqual(gotHash, wantHash);
}
export function randomToken() {
  const b = new Uint8Array(24);
  globalThis.crypto.getRandomValues(b);
  return Buffer.from(b).toString('hex');
}
const escHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function loginPage(here, res, code, err, next) {
  const themeCss = fs.readFileSync(path.join(here, 'vendor', 'vl-theme.css'), 'utf8').replace(/<\/style/gi, '<\\/style');
  const body = `<!DOCTYPE html>
<html lang="zh-CN">
<title>Vibe Learning</title>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
${themeCss}
html, body { margin: 0; min-height: 100%; }
*, *::before, *::after { box-sizing: border-box; }
body { background: var(--paper); color: var(--ink); font: 15px/1.6 var(--f-body); -webkit-font-smoothing: antialiased; }
.box { max-width: 380px; margin: 0 auto; padding: 18vh 24px 60px; }
h1 { margin: 0 0 22px; text-align: center; font: 600 30px/1.3 var(--f-display); letter-spacing: .02em; }
form { display: flex; gap: 8px; align-items: center; border: 1px solid var(--rule-ui); border-radius: 18px; background: var(--sheet); padding: 8px 8px 8px 18px; box-shadow: var(--shadow); }
form:focus-within { border-color: var(--accent); outline: 2px solid var(--accent); outline-offset: 2px; }
input { flex: 1; min-width: 0; border: 0; outline: 0; background: transparent; font: inherit; color: inherit; padding: 6px 0; }
input::placeholder { color: var(--ink-3); opacity: 1; }
button { flex: none; display: grid; place-items: center; width: 38px; height: 38px; border: 0; border-radius: 50%; padding: 0; background: var(--accent); color: var(--accent-ink); cursor: pointer; }
button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.err { margin: 12px 0 0; text-align: center; color: var(--err); font-size: 14px; }
</style>
<main class="box">
  <h1>Vibe Learning</h1>
  <form method="post" action="/_login">
    <input type="password" name="password" placeholder="输入密码" aria-label="密码" autocomplete="current-password" required autofocus>
    <input type="hidden" name="next" value="${escHtml(next)}">
    <button type="submit" title="进入" aria-label="进入"><svg viewBox="0 0 24 24" width="19" height="19" aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg></button>
  </form>
  ${err ? `<p class="err" role="alert">${escHtml(err)}</p>` : ''}
</main>
`;
  sendCompressed(res, code, htmlHeaders({ csp: LOGIN_CSP, xFrameOptions: 'DENY' }), Buffer.from(body, 'utf8'));
}

// root 数据目录，here 代码目录；json(res, code, 对象) 回一个 JSON；agentKind() 现在用哪个 AI
export function createAccess({ root, port, here, json, agentKind }) {
  const base = `http://${HOST}:${port}`;
  // 放到服务器上给别处访问（比如 InstaBox 公开端口）：VIBE_LEARNING_LISTEN 设监听地址（如 0.0.0.0），
  // VIBE_LEARNING_PUBLIC_HOST 设对外的域名（不带协议）。这时页面走 https，访问控制交给前面的代理（比如带口令的私有端口）
  const LISTEN = process.env.VIBE_LEARNING_LISTEN || HOST;
  const PUBLIC_HOST = String(process.env.VIBE_LEARNING_PUBLIC_HOST || '').trim().toLowerCase();
  const ALLOWED_HOSTS = [`${HOST}:${port}`, `localhost:${port}`, ...(PUBLIC_HOST ? [PUBLIC_HOST] : [])];
  const ALLOWED_ORIGINS = [`http://${HOST}:${port}`, `http://localhost:${port}`, ...(PUBLIC_HOST ? ['https://' + PUBLIC_HOST] : [])];

  // ---------- 插件的口令 ----------
  const APP_TOKEN_FILE = path.join(root, '.app-token');
  let appToken = '';
  function writeAppToken() {
    appToken = randomToken();
    try { fs.mkdirSync(root, { recursive: true }); fs.writeFileSync(APP_TOKEN_FILE, appToken, { mode: 0o600 }); } catch (e) { console.error('写不了口令文件', e.message); capture(e, { tags: { phase: 'startup', error_code: e.code }, fingerprint: ['app-token-write', e.code] }); }
  }

  // ---------- 密码门（可选）----------
  // 放到公网上时用：环境变量 VIBE_LEARNING_PASSWORD_HASH，或数据目录里的 password-hash 文件（随时换，不用重启）。
  // 格式 scrypt$N$r$p$盐(base64)$哈希(base64)，哈希 = crypto.scryptSync(密码, 盐的字节, 哈希长度, { N, r, p })。
  // 都没有就不启用，和原来一样只给本机用。登录后发一个 30 天的签名 cookie，签名密钥在数据目录 session-secret。
  // 插件带 X-VL-Token（数据目录 .app-token 里的口令）的请求不用登录。
  const PW_FILE = path.join(root, 'password-hash');
  const SECRET_FILE = path.join(root, 'session-secret');
  const COOKIE = 'vl_session';
  const SESSION_MS = 30 * 24 * 3600 * 1000;
  const LOGIN_FAILS = new Map(); // ip -> 最近一分钟内登录失败的时间
  let PW_WARNED = 0;
  async function pwHashAsync() {
    const e = String(process.env.VIBE_LEARNING_PASSWORD_HASH || '').trim();
    if (e) return e;
    try { return (await fsp.readFile(PW_FILE, 'utf8')).trim(); } catch (e) {
      // 文件在、却读不了（权限之类）：密码门会悄悄关掉，必须报
      if (e && e.code !== 'ENOENT' && Date.now() - PW_WARNED > 600000) { PW_WARNED = Date.now(); report('password-hash 读不了，密码门没启用', { level: 'error', tags: { phase: 'gate', error_code: e.code }, fingerprint: ['gate-hash-unreadable', e.code] }); }
      return '';
    }
  }
  let SESSION_SECRET = '';
  function sessionSecret() {
    if (SESSION_SECRET) return SESSION_SECRET;
    try { SESSION_SECRET = fs.readFileSync(SECRET_FILE, 'utf8').trim(); } catch { /* 还没有 */ }
    if (SESSION_SECRET.length < 32) {
      SESSION_SECRET = crypto.randomBytes(32).toString('hex');
      fs.mkdirSync(root, { recursive: true });
      fs.writeFileSync(SECRET_FILE, SESSION_SECRET, { mode: 0o600 });
    }
    return SESSION_SECRET;
  }
  // 签名里带上密码哈希的指纹：换了密码，旧 cookie 全部失效
  const sessionSig = (v, h) => crypto.createHmac('sha256', sessionSecret()).update(v + '|' + crypto.createHash('sha256').update(h).digest('hex')).digest('base64url');
  function makeSession(h) {
    const v = (Date.now() + SESSION_MS) + '.' + crypto.randomBytes(9).toString('base64url');
    return v + '.' + sessionSig(v, h);
  }
  function validSession(c, h) {
    const m = /^(\d{10,16})\.([A-Za-z0-9_-]{8,32})\.([A-Za-z0-9_-]{20,64})$/.exec(c || '');
    if (!m || Number(m[1]) < Date.now()) return false;
    const want = Buffer.from(sessionSig(m[1] + '.' + m[2], h));
    const got = Buffer.from(m[3]);
    return got.length === want.length && crypto.timingSafeEqual(got, want);
  }
  // 走 Cloudflare 隧道或 nginx 进来时，真正的来源在 CF-Connecting-IP / X-Forwarded-For
  const clientIp = (req) => String(req.headers['cf-connecting-ip'] || String(req.headers['x-forwarded-for'] || '').split(',')[0] || req.socket.remoteAddress || '').trim();
  function tooManyFails(ip) {
    const now = Date.now();
    const a = (LOGIN_FAILS.get(ip) || []).filter((t) => now - t < 60000);
    if (a.length) LOGIN_FAILS.set(ip, a); else LOGIN_FAILS.delete(ip);
    if (LOGIN_FAILS.size > 5000) LOGIN_FAILS.clear();
    return a.length >= 5;
  }
  const isHttps = (req) => (PUBLIC_HOST && req.headers.host === PUBLIC_HOST) || req.headers['x-forwarded-proto'] === 'https';
  const safeNext = (n) => (typeof n === 'string' && n.startsWith('/') && !n.startsWith('//') && !n.startsWith('/\\') && !n.startsWith('/_login') ? n : '/');
  // 返回 true 表示这个请求已经由密码门回了（登录页、登录、退出、没登录）
  async function gate(req, res) {
    const h = await pwHashAsync();
    if (!h) return false;
    const url = new URL(req.url, base);
    if (url.pathname === '/__vl') return false;
    if (url.pathname === '/_login') {
      if (req.method === 'GET') return loginPage(here, res, 200, '', safeNext(url.searchParams.get('next'))), true;
      if (req.method !== 'POST') return json(res, 405, { error: 'method' }), true;
      if (!ALLOWED_ORIGINS.includes(req.headers.origin)) return json(res, 403, { error: 'origin' }), true;
      const ip = clientIp(req);
      const raw = await readRaw(req, 8192);
      const ct = String(req.headers['content-type'] || '');
      let pw = '', next = '/';
      if (raw != null) {
        if (ct.startsWith('application/json')) { try { const j = JSON.parse(raw); pw = j.password; next = j.next; } catch { /* 当成空密码 */ } }
        else { const f = new URLSearchParams(raw); pw = f.get('password') || ''; next = f.get('next') || '/'; }
      }
      next = safeNext(next);
      if (tooManyFails(ip)) return count('login_rate_limited'), loginPage(here, res, 429, '试得太多了，请一分钟后再试', next), true;
      if (!(await checkPassword(pw, h))) {
        count('login_fail'); // 只计数，不上报事件
        LOGIN_FAILS.set(ip, [...(LOGIN_FAILS.get(ip) || []), Date.now()]);
        console.log(new Date().toISOString(), 'login fail', ip);
        if (!res.writableEnded && !res.destroyed) loginPage(here, res, 401, '密码不对', next);
        return true;
      }
      LOGIN_FAILS.delete(ip);
      if (res.writableEnded || res.destroyed) return true;
      res.writeHead(303, {
        Location: next,
        'Set-Cookie': `${COOKIE}=${makeSession(h)}; Path=/; Max-Age=${SESSION_MS / 1000}; HttpOnly; SameSite=Lax${isHttps(req) ? '; Secure' : ''}`,
        'Cache-Control': 'no-store',
      });
      return res.end(), true;
    }
    if (url.pathname === '/_logout') {
      if (req.method !== 'POST') return json(res, 405, { error: 'method' }), true;
      if (!ALLOWED_ORIGINS.includes(req.headers.origin)) return json(res, 403, { error: 'origin' }), true;
      res.writeHead(303, { Location: '/_login', 'Set-Cookie': `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${isHttps(req) ? '; Secure' : ''}`, 'Cache-Control': 'no-store' });
      return res.end(), true;
    }
    if (validSession(readCookie(req, COOKIE), h)) return false;
    // 问题附的图不用登录：均衡模式把图的公网地址交给 Fo 自己去取。名字是随机的 24 位十六进制，猜不到
    { const m = url.pathname.split('/'); if (req.method === 'GET' && m.length === 4 && m[2] === 'media' && UPLOAD_NAME.test(m[3])) return false; }
    if (validAppToken(req.headers['x-vl-token'], appToken)) return false;
    // 没登录：网页跳去登录页，接口和别的文件回 401
    const wantsPage = req.method === 'GET' && !url.pathname.split('/').includes('api') && !url.pathname.startsWith('/_vendor/') && /text\/html/.test(String(req.headers.accept || ''));
    if (wantsPage) {
      res.writeHead(302, { Location: '/_login' + (url.pathname === '/' && !url.search ? '' : '?next=' + encodeURIComponent(url.pathname + url.search)), 'Cache-Control': 'no-store' });
      return res.end(), true;
    }
    return json(res, 401, { error: 'login' }), true;
  }

  function hasPasswordGate() {
    return Boolean(String(process.env.VIBE_LEARNING_PASSWORD_HASH || '').trim() || fs.existsSync(PW_FILE));
  }

  function framePolicy() {
    // 公网暴露或启用密码门时强制同源防嵌套，不允许通过配置放宽
    if (PUBLIC_HOST || hasPasswordGate()) return { frameAncestors: "'self'", xFrameOptions: 'SAMEORIGIN' };
    const extra = parseFrameAncestors(process.env.VIBE_LEARNING_FRAME_ANCESTORS);
    if (extra.length) return { frameAncestors: ["'self'", ...extra].join(' '), xFrameOptions: null };
    if (agentKind() === 'app') return { frameAncestors: ["'self'", ...APP_FRAME_ANCESTORS].join(' '), xFrameOptions: null };
    return { frameAncestors: "'self'", xFrameOptions: 'SAMEORIGIN' };
  }

  function html(res, body) {
    const nonce = crypto.randomBytes(16).toString('base64');
    const { frameAncestors, xFrameOptions } = framePolicy();
    const content = String(body ?? '').replace(/^<script>$/gm, `<script nonce="${nonce}">`);
    sendCompressed(res, 200, htmlHeaders({ csp: buildPageCsp(nonce, frameAncestors), xFrameOptions }), Buffer.from(content, 'utf8'));
  }

  // 返回 'app'（插件，凭口令）、'page'（页面和接口）；没让进的已经回过了，返回 null
  async function guard(req, res) {
    // 只认本机地址，挡住借别的网站或 DNS 重绑定来调这个服务
    if (!ALLOWED_HOSTS.includes(req.headers.host)) return json(res, 403, { error: 'host' }), null;
    // Antigravity 2.0 插件（mcp-server.mjs）取题、交答案：凭数据目录里的口令，不走页面那套 Origin 检查
    if (req.url.startsWith('/__app/')) {
      if (!validAppToken(req.headers['x-vl-token'], appToken)) return json(res, 403, { error: 'token' }), null;
      return 'app';
    }
    // 密码门（可选）：设了 VIBE_LEARNING_PASSWORD_HASH 或数据目录里有 password-hash 才启用
    if (await gate(req, res)) return null;
    if (req.method !== 'GET') {
      if (!ALLOWED_ORIGINS.includes(req.headers.origin)) return json(res, 403, { error: 'origin' }), null;
      // 附件上传（只有 api/upload）可以是原样字节：application/octet-stream 也要预检，别的网站照样发不过来
      const ct = String(req.headers['content-type'] ?? '');
      const rawUp = req.method === 'POST' && ct.startsWith('application/octet-stream') && /^\/(?:[^/]+\/)?api\/upload$/.test(req.url.split('?')[0]);
      if (req.method !== 'DELETE' && !ct.startsWith('application/json') && !rawUp) return json(res, 415, { error: 'type' }), null;
    }
    return 'page';
  }
  // around(req, res, run)：在外面套一层记录和报错，run() 才真的开始处理
  function createServer({ around, app, page }) {
    return http.createServer((req, res) => around(req, res, async () => {
      const who = await guard(req, res);
      if (who === 'app') return app(req, res);
      if (who === 'page') return page(req, res);
    }));
  }
  const listen = (server, onReady) => server.listen(port, LISTEN, () => { writeAppToken(); onReady(); });

  return { PUBLIC_HOST, createServer, listen, hasPasswordGate, html };
}
