// 文件和工具权限：AI 能用哪些工具、能读写哪些文件，网页能从哪些目录取文件，全在这个文件里。
// serve.mjs 要起 AI 只能走这里的 spawnClaude / spawnAgy（test/access-guard.test.mjs 守着）。
// 改这个文件的 PR 不会自动合并，要人看过（.github/workflows/stitch-auto-merge.yml 的 SENSITIVE）。
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';

// 每种是 [能用的工具, 不用问就允许的]；没列进第二项的，--permission-mode dontAsk 下一律拒绝。
// 工作目录和 --add-dir 的目录里本来就能读、能搜，不用列；写文件归 Edit(…) 管（也管 Write）
const CLAUDE_TOOLS = {
  learn: ['Read,Grep,Glob,WebSearch,WebFetch,Write,Edit', 'WebSearch,WebFetch,Edit(./files/**)'],
  research: ['Read,Grep,Glob,WebSearch,WebFetch', 'WebSearch,WebFetch'],
};
const READ_ANYWHERE = 'Read,Grep,Glob';
const NARROW = '\n\n这台电脑上，你只读得到这个学习项目的文件夹，和材料里列出的资料路径，别处的文件读不到。学习者想让你读他电脑上别的文件，可以在 Claude Code 里说「让 Vibe Learning 能读我电脑上的文件」。';
// 每个阶段最多能用哪一档；没写的一律不给工具。serve.mjs 要多了也按这里的来
const PHASE_TOOLS = { open_topic: 'research', dream_topic: 'research', answer: 'learn', leaf: 'learn' };
export const grantTools = (phase, asked) => (asked && PHASE_TOOLS[phase] === asked ? asked : 'none');
// 不能按次限制工具的两个 AI（agy、Antigravity 2.0），在提示词里写明
const agyRule = (tools) => (CLAUDE_TOOLS[tools] ? '\n（你只该往这个项目的 files/ 里写东西，别处不要写；不要运行命令。）' : '\n（这次不要读写文件、不要运行命令。）');
export const appRule = (tools, cwd) => (tools === 'none'
  ? '这次只用你已经知道的回答，不要读写文件、不要上网、不要运行命令。'
  : '这个学习项目的文件夹是 ' + cwd + '。材料里说的 files/ 就是 ' + path.join(cwd, 'files') + '，只能往那里写；别处只读不写，不要运行命令。');
// 从 Claude Code 里启动时会带上这些，传给子进程会让它以为自己是嵌套会话
const SESSION_ENV = ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_SESSION_ATTENDED', 'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_CODE_EXECPATH', 'CLAUDE_PID', 'CLAUDE_EFFORT'];

const CASE_INSENSITIVE_FS = process.platform === 'win32' || process.platform === 'darwin';
function normPath(p) {
  const resolved = path.resolve(p);
  return CASE_INSENSITIVE_FS ? resolved.toLowerCase() : resolved;
}
function isSameOrSubpath(child, parent) {
  const rel = path.relative(normPath(parent), normPath(child));
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}
function safeRealpath(p) {
  try { return fs.realpathSync(p); } catch { return path.resolve(p); }
}
// 项目 files/ 里的一个文件；名字绕出去、符号链接指到外面的都不给
export function topicFile(dir, name) {
  if (!name) return null;
  const base = path.resolve(dir, 'files');
  const f = path.resolve(base, String(name));
  if (!f.startsWith(base + path.sep)) return null;
  try {
    const realDir = fs.realpathSync(dir);
    const realBase = fs.realpathSync(base);
    if (!realBase.startsWith(realDir + path.sep)) return null;
    const realFile = fs.realpathSync(f);
    if (!realFile.startsWith(realBase + path.sep)) return null;
    return realFile;
  } catch {
    return null;
  }
}
export function isPathInsideDir(filePath, dirPath) {
  const normFile = normPath(filePath);
  const normDir = normPath(dirPath);
  const prefix = normDir.endsWith(path.sep) ? normDir : normDir + path.sep;
  return normFile.startsWith(prefix);
}

// root 数据目录；readJson / readJsonAsync 读不了返回 null
export function createPermissions({ root, readJson, readJsonAsync }) {
  // 数据目录下的 settings.json：{ "readAnywhere": true } 让页面上的 AI 能读整台电脑的文件
  function settings() {
    const s = readJson(path.join(root, 'settings.json'));
    return s && typeof s === 'object' ? s : {};
  }
  async function settingsAsync() {
    const s = await readJsonAsync(path.join(root, 'settings.json'));
    return s && typeof s === 'object' ? s : {};
  }
  function isSensitiveSourceDir(dir) {
    const realDir = safeRealpath(dir);
    if (path.parse(realDir).root === realDir) return true;
    const home = os.homedir();
    const realHome = safeRealpath(home);
    if (isSameOrSubpath(realHome, realDir)) return true;
    const sensitive = [
      root,
      path.join(home, '.ssh'),
      path.join(home, '.aws'),
      path.join(home, '.gnupg'),
      path.join(home, '.kube'),
      path.join(home, '.docker'),
      path.join(home, '.config', 'gcloud'),
      path.join(home, '.azure'),
      path.join(home, '.claude'),
      path.join(home, '.gemini'),
    ];
    if (process.platform !== 'win32') {
      sensitive.push('/etc', '/private/etc', '/var/run', '/private/var/run', '/proc', '/sys', '/dev');
      if (!isSameOrSubpath(realHome, '/root')) sensitive.push('/root');
    }
    for (const s of sensitive) {
      for (const candidate of new Set([path.resolve(s), safeRealpath(s)])) {
        if (isSameOrSubpath(realDir, candidate) || isSameOrSubpath(candidate, realDir)) return true;
      }
    }
    return false;
  }
  // 只读取用户明确批准的目录（topic.json 或 settings.json 的 approvedSourceDirs），不采信模型写的 topic.sources；
  // 解析真实路径（防符号链接越权），除非 readAnywhere 为 true，否则拒绝敏感目录和文件系统根目录
  function sourceDirs(cwd) {
    const cfg = settings();
    const topic = readJson(path.join(cwd, 'topic.json'));
    const approved = [
      ...(Array.isArray(topic?.approvedSourceDirs) ? topic.approvedSourceDirs : []),
      ...(Array.isArray(cfg.approvedSourceDirs) ? cfg.approvedSourceDirs : []),
    ];
    if (!approved.length) return [];
    const wide = cfg.readAnywhere === true;
    const out = new Set();
    for (const raw of approved) {
      if (typeof raw !== 'string') continue;
      const p = raw.trim().replace(/^~(?=[\\/]|$)/, os.homedir());
      if (!p || !path.isAbsolute(p)) continue;
      try {
        const real = fs.realpathSync(p);
        const dir = fs.statSync(real).isDirectory() ? real : path.dirname(real);
        if (!wide && isSensitiveSourceDir(dir)) continue;
        out.add(dir);
      } catch { /* 不在了 */ }
    }
    return [...out].slice(0, 8);
  }
  // 课程视频和字幕能从哪些目录取：项目自己的文件夹，加上用户在 settings.json 的 videoDirs 或环境变量里写的
  function allowedVideoRoots(realDir) {
    const roots = [realDir];
    const cfg = settings();
    const envRaw = String(process.env.VIBE_LEARNING_VIDEO_DIRS || '').trim();
    const configured = [
      ...(Array.isArray(cfg.videoDirs) ? cfg.videoDirs : []),
      ...(envRaw ? envRaw.split(path.delimiter) : []),
    ];
    for (const raw of configured) {
      if (typeof raw !== 'string') continue;
      const p = raw.trim().replace(/^~(?=[\\/]|$)/, os.homedir());
      if (!p || !path.isAbsolute(p)) continue;
      try {
        const realRoot = fs.realpathSync(p);
        if (fs.statSync(realRoot).isDirectory() && !roots.includes(realRoot)) roots.push(realRoot);
      } catch { /* 不在了 */ }
    }
    return roots;
  }
  async function allowedVideoRootsAsync(realDir) {
    const roots = [realDir];
    const cfg = await settingsAsync();
    const envRaw = String(process.env.VIBE_LEARNING_VIDEO_DIRS || '').trim();
    const configured = [
      ...(Array.isArray(cfg.videoDirs) ? cfg.videoDirs : []),
      ...(envRaw ? envRaw.split(path.delimiter) : []),
    ];
    for (const raw of configured) {
      if (typeof raw !== 'string') continue;
      const p = raw.trim().replace(/^~(?=[\\/]|$)/, os.homedir());
      if (!p || !path.isAbsolute(p)) continue;
      try {
        const realRoot = await fsp.realpath(p);
        if ((await fsp.stat(realRoot)).isDirectory() && !roots.includes(realRoot)) roots.push(realRoot);
      } catch { /* 不在了 */ }
    }
    return roots;
  }

  function spawnClaude({ cwd, tools, model, effort, system }) {
    const env = { ...process.env };
    for (const k of SESSION_ENV) delete env[k];
    const t = CLAUDE_TOOLS[tools];
    const wide = t && settings().readAnywhere === true;
    const access = !t ? [] : ['--allowedTools', wide ? READ_ANYWHERE + ',' + t[1] : t[1], ...sourceDirs(cwd).flatMap((d) => ['--add-dir', d]), '--permission-mode', 'dontAsk'];
    return spawn('claude', [
      '-p', '--safe-mode', '--tools', t ? t[0] : '', ...access,
      '--strict-mcp-config', '--no-session-persistence',
      '--model', model, '--effort', effort, '--system-prompt', system + (t && !wide ? NARROW : ''),
      '--output-format', 'stream-json', '--include-partial-messages', '--verbose',
    ], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
  }
  // 权限：agy 没有按次给工具白名单的参数，只能用 --mode 和 ~/.gemini/antigravity-cli/settings.json 的 permissions。
  //   · 一律 --mode accept-edits：工作目录（这个项目的文件夹）里的读写自动放行；命令要审批，无头模式下没人批，就被拒（不能运行命令）。
  //   · 上网（read_url）默认也要审批，会被拒。想让它能上网查，在 agy 的 settings.json 的 permissions.allow 里加 "read_url(*)"（install.ps1 -AllowWeb 会加）。
  //   · 和 Claude 版的区别：agy 能写整个项目文件夹，不只是 files/；readAnywhere 要在 agy 设置里开 allowNonWorkspaceAccess。回答格式里仍要求只写 files/。
  function spawnAgy({ bin, cwd, tools }) {
    const args = ['--input-format', 'stream-json', '--output-format', 'stream-json', '--mode', 'accept-edits', '--disable-slash-commands'];
    if (CLAUDE_TOOLS[tools]) for (const d of sourceDirs(cwd)) args.push('--add-dir', d);
    if (process.env.VIBE_LEARNING_AGY_MODEL) args.push('--model', process.env.VIBE_LEARNING_AGY_MODEL);
    if (process.env.VIBE_LEARNING_AGY_EFFORT) args.push('--effort', process.env.VIBE_LEARNING_AGY_EFFORT);
    // .cmd/.bat 只能经过 shell 起；参数都是上面固定的字面量和本机路径，加引号
    const viaShell = /\.(cmd|bat)$/i.test(bin);
    const q = (a) => (viaShell && /[\s"&|<>^]/.test(a) ? '"' + a.replace(/"/g, '""') + '"' : a);
    const child = spawn(viaShell ? '"' + bin + '"' : bin, viaShell ? args.map(q) : args, { cwd, env: { ...process.env }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: viaShell });
    return { child, rule: agyRule(tools) };
  }

  return { settings, settingsAsync, sourceDirs, allowedVideoRoots, allowedVideoRootsAsync, spawnClaude, spawnAgy };
}
