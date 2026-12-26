import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { findChrome } from './visual-eval.mjs';

// 几个测试文件共用的东西。不放 test/：node --test 会把那里的每个 .mjs 都当测试跑

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VISUAL_EVAL = path.join(REPO, 'eval', 'visual-eval.mjs');
const CHECK = path.join(REPO, 'check.mjs');
export const CHROME = findChrome(process.env);

export const VALID_SVG =
  '<svg viewBox="0 0 720 220">' +
  '<rect x="30" y="60" width="220" height="80" rx="10" style="fill:var(--accent-soft);stroke:var(--accent)"/>' +
  '<text x="140" y="106" text-anchor="middle" font-size="16">浏览器</text>' +
  '<line x1="250" y1="100" x2="460" y2="100" style="stroke:var(--accent);stroke-width:2"/>' +
  '<rect x="460" y="60" width="220" height="80" rx="10" style="fill:var(--sheet);stroke:var(--ink-3)"/>' +
  '<text x="570" y="106" text-anchor="middle" font-size="16">服务器</text>' +
  '</svg>';

export function makeTextWallBlocks() {
  // 构造触发 visual-validator.mjs svg_text_density 门禁的文字墙卡片 SVG
  const longLines = Array.from({ length: 8 }, (_, i) =>
    `<text x="30" y="${45 + i * 28}" font-size="14">这是一段用来测试文字墙卡片密度的超长说明段落第${i + 1}条包含很多文字内容用来触发密度阈值</text>`
  ).join('');
  return [
    { t: 'text', md: '下面是一张堆满文字的卡片图。' },
    {
      t: 'view',
      kind: 'draw',
      title: '文字墙卡片',
      alt: '全是文字的卡片',
      svg: `<svg viewBox="0 0 720 300"><rect x="10" y="10" width="700" height="280" rx="8" style="fill:var(--sheet);stroke:var(--rule)"/>${longLines}</svg>`,
    },
  ];
}

function runVisualEval(args) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [VISUAL_EVAL, ...args],
      { env: { ...process.env, ...(CHROME ? { CHROME } : {}) }, timeout: 180000, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout, stderr) => {
        resolve({
          exit: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
        });
      }
    );
  });
}

export async function evalFixture(name, text) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-eval-e2e-'));
  try {
    const fixture = path.join(tmp, name + '.txt');
    const out = path.join(tmp, 'out');
    fs.writeFileSync(fixture, text + '\n');
    const run = await runVisualEval(['--dry-run', '--limit', '1', '--fixture', fixture, '--out', out]);
    if (run.exit !== 0) throw new Error(`${name} run failed: ${run.stderr}`);
    const { results, baseline } = JSON.parse(fs.readFileSync(path.join(out, 'results.json'), 'utf8'));
    return { r: results[0], baseline, md: fs.readFileSync(path.join(out, 'summary.md'), 'utf8') };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

export function runCheckOnSvg(svgMarkup, { skipAutofit = false } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-check-svg-'));
  const dir = path.join(tmp, 'svg-test');
  fs.mkdirSync(path.join(dir, 'data', 'qa'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'topic.json'),
    JSON.stringify({ slug: 'svg-test', title: 'SVG 检查测试', learner: '初学者', scope: '测试', brief: '底稿', starters: ['问'] }),
  );
  fs.writeFileSync(
    path.join(dir, 'data', 'qa', 'qa-svg.json'),
    JSON.stringify({
      id: 'qa-svg',
      q: 'SVG 几何检查样例',
      at: '2026-01-01T00:00:00Z',
      blocks: [
        { t: 'text', md: '检查 SVG 边界和文字重叠。' },
        { t: 'view', kind: 'draw', title: '几何样例', alt: '几何样例', svg: svgMarkup },
      ],
    }),
  );
  const env = skipAutofit
    ? { ...process.env, VL_CHECK_SKIP_SVG_AUTOFIT: '1' }
    : { ...process.env, VL_CHECK_SKIP_SVG_AUTOFIT: '' };
  try {
    const out = execFileSync(process.execPath, [CHECK, dir], { encoding: 'utf8', timeout: 120000, env });
    return { exitCode: 0, stdout: out };
  } catch (e) {
    return { exitCode: e.status ?? 1, stdout: String(e.stdout || ''), stderr: String(e.stderr || '') };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
