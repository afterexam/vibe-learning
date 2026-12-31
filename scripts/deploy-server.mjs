#!/usr/bin/env node
// 服务器上的上线脚本：备份数据、换版、检查，不对就退回上一版。装法和用法见 docs/deploy.md。
// CI 用一把只能运行它的钥匙连上来：标准输入是新版的 tar.gz，提交号在 SSH_ORIGINAL_COMMAND。
// 退出码：0 已上线；1 没上线，网站还是上一版；2 上一版也不正常，要人看。
// 输出会进公开的 CI 日志：只写下面这些固定的话，不带项目名、路径和报错原文。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const env = process.env;
const DIR = env.VL_DEPLOY_DIR || path.join(os.homedir(), 'vl-deploy');
const APP = env.VL_DEPLOY_APP || path.join(os.homedir(), 'vibe-learning'); // 指向 releases 里正在用的那一版
const DATA = env.VIBE_LEARNING_HOME || path.join(os.homedir(), '.vibe-learning');
const BASE = `http://127.0.0.1:${env.VIBE_LEARNING_PORT || 4178}`;
const RESTART = env.VL_DEPLOY_RESTART || 'sudo -n systemctl restart vibe-learning.service';
const UP_MS = Number(env.VL_DEPLOY_UP_MS || 60000); // 最多等多久起来
const IDLE_MS = Number(env.VL_DEPLOY_IDLE_MS || 600000); // 有回答在写时最多等多久
const STEADY_MS = Number(env.VL_DEPLOY_STEADY_MS || 5000); // 起来以后再看多久，防止一起来就崩
const BACKUPS = path.join(DIR, 'backups');
const KEEP_BACKUPS = 5;
const SHA = /^[0-9a-f]{40}$/;

process.umask(0o077);
// CI 中途断线时，输出管道会坏：不能因此停在换了一半的地方
process.on('SIGHUP', () => {});
process.stdout.on('error', () => {});
process.stderr.on('error', () => {});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const say = (s) => process.stdout.write(s + '\n');
const stop = (code, s) => { say(s); process.exitCode = code; };
const get = (p, headers = {}) => fetch(BASE + p, { headers, redirect: 'manual', signal: AbortSignal.timeout(15000) });
const status = async () => { try { return await (await get('/__vl')).json(); } catch { return null; } };
// 和 serve.mjs 的 CODE 同一个算法：用来确认跑着的就是这一版，不是没重启成的旧版
const codeOf = (dir) => String(Math.max(...['serve.mjs', 'render.mjs', 'access.mjs', 'permissions.mjs', 'visual-validator.mjs', 'view-schema.mjs', 'answer-repair.mjs', 'mastery.mjs', 'profile.mjs', 'feedback.mjs', 'mcp-read.mjs', 'sentry.mjs'].filter((f) => fs.existsSync(path.join(dir, f))).map((f) => fs.statSync(path.join(dir, f)).mtimeMs)));

// 网站正常就返回空字符串，否则返回哪里不对
async function problem(dir) {
  try {
    const want = codeOf(dir);
    let st = await status();
    for (const end = Date.now() + UP_MS; st?.code !== want && Date.now() < end; st = await status()) await sleep(500);
    if (st?.code !== want) return '服务没起来';
    if ((await get('/_login')).status !== 200) return '登录页打不开';
    if ((await get('/api/home')).status !== 401) return '没登录也能看到内容';
    const auth = { 'x-vl-token': fs.readFileSync(path.join(DATA, '.app-token'), 'utf8').trim(), accept: 'text/html' };
    if ((await get('/', auth)).status !== 200) return '首页打不开';
    const { topics } = await (await get('/api/home', auth)).json();
    if (topics.length && (await get(`/${topics[0].slug}/`, auth)).status !== 200) return '学习页打不开';
    await sleep(STEADY_MS);
    if ((await status())?.pid !== st.pid) return '起来以后又停了';
    return '';
  } catch {
    return '检查时出错';
  }
}

async function use(dir) {
  const next = APP + '.next';
  fs.rmSync(next, { force: true });
  fs.symlinkSync(dir, next);
  fs.renameSync(next, APP);
  spawnSync('/bin/sh', ['-c', RESTART], { stdio: 'ignore', timeout: 90000 });
  return problem(dir);
}

function unpack(dir) {
  const tmp = dir + '.tmp';
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true });
  const ok = spawnSync('tar', ['-xzf', '-', '-C', tmp], { stdio: ['inherit', 'ignore', 'ignore'] }).status === 0;
  if (!ok || !fs.existsSync(path.join(tmp, 'serve.mjs'))) { fs.rmSync(tmp, { recursive: true, force: true }); return false; }
  fs.rmSync(dir, { recursive: true, force: true });
  fs.renameSync(tmp, dir);
  return true;
}

function backup() {
  fs.mkdirSync(BACKUPS, { recursive: true });
  const kb = Number(spawnSync('du', ['-sk', DATA], { encoding: 'utf8' }).stdout.split('\t')[0]);
  const disk = fs.statfsSync(BACKUPS);
  if (!kb || disk.bavail * disk.bsize < kb * 1024 * 2) return false;
  const file = path.join(BACKUPS, new Date().toISOString().replace(/[:.]/g, '-') + '.tar.gz');
  // 1 是「打包时有文件在变」，服务开着，正常
  if (![0, 1].includes(spawnSync('tar', ['-czf', file + '.tmp', '-C', DATA, '.'], { stdio: 'ignore' }).status)) { fs.rmSync(file + '.tmp', { force: true }); return false; }
  fs.renameSync(file + '.tmp', file);
  for (const f of fs.readdirSync(BACKUPS).filter((f) => f.endsWith('.tar.gz')).sort().slice(0, -KEEP_BACKUPS)) fs.rmSync(path.join(BACKUPS, f));
  return true;
}

async function main() {
  const sha = String(env.SSH_ORIGINAL_COMMAND || process.argv[2] || '').trim();
  if (!SHA.test(sha)) return stop(1, '没上线：提交号不对');
  if (!fs.lstatSync(APP, { throwIfNoEntry: false })?.isSymbolicLink()) return stop(1, '没上线：服务器还没按 docs/deploy.md 装好');
  const prev = fs.realpathSync(APP);
  const dir = path.join(fs.realpathSync(DIR), 'releases', sha);
  if (prev === dir) {
    const bad = await problem(dir);
    return bad ? stop(2, `已经是这一版，但网站不正常：${bad}`) : stop(0, '已经是这一版，网站正常');
  }
  if (!unpack(dir)) return stop(1, '没上线：新版的包不完整');
  if (!backup()) return stop(1, '没上线：数据没备份成，可能是磁盘不够');
  say('数据已备份');
  for (const end = Date.now() + IDLE_MS; (await status())?.busy && Date.now() < end;) await sleep(1000);

  say('换上新版');
  const bad = await use(dir).catch(() => '换版时出错');
  if (!bad) {
    const all = path.dirname(dir); // 只留这一版和上一版
    for (const f of fs.readdirSync(all)) if (SHA.test(f) && ![prev, dir].includes(path.join(all, f))) fs.rmSync(path.join(all, f), { recursive: true, force: true });
    return stop(0, '已上线，网站正常');
  }
  say(`新版不正常：${bad}。退回上一版`);
  const still = await use(prev).catch(() => '换回去时出错');
  if (still) return stop(2, `退回以后还是不正常：${still}。要人看`);
  fs.rmSync(dir, { recursive: true, force: true });
  stop(1, '已退回上一版，网站正常');
}
await main().catch(() => stop(2, '上线脚本自己出错了。要人看'));
