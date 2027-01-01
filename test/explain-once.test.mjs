// 一次讲清楚：回答说明不再按句数截断；「继续」「没懂」各有各的答法；图的字数按页算，翻页换数字不占别的页
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { validateAnswer, validateSvgMarkup, MAX_LABEL_TOTAL_UNITS } from '../visual-validator.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HTML = fs.readFileSync(path.join(REPO, 'template.html'), 'utf8');
const CHROME = process.env.CHROME || [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].find((p) => fs.existsSync(p));
const SPEC = fs.readFileSync(path.join(REPO, 'answer-spec.md'), 'utf8');

function slice(from, to) {
  const s = HTML.indexOf(from);
  const e = HTML.indexOf(to, s);
  assert.ok(s >= 0 && e > s, `template.html 里找不到 ${from}`);
  return HTML.slice(s, e);
}

function loadPrompt(qas = []) {
  const src = slice('// 回答的字：', 'function anchorOf(t)') + '\n' +
    slice('// ---------- 给 Claude 的材料 ----------', '// 一页是怎么一路长出来的') + '\n' +
    slice('function buildPrompt(', '// ---------- 问 ----------');
  const deps = {
    arr: (v) => (Array.isArray(v) ? v : []),
    str: (v) => typeof v === 'string' && v.trim(),
    KINDS: { draw: '图', steps: '一步步的图' },
    TOPIC: { title: '网络', learner: '大学生', scope: '', brief: '', sources: [] },
    SPEC, SPEC_PLAIN: SPEC,
    pageQAs: () => qas,
    isLesson: () => false,
    chainTo: () => [],
    retellOf: (t) => (t === 'retell' ? { qa: 'q0' } : null),
    pathTo: () => [],
    courseBrief: () => '',
    retellBrief: () => '【这是一页复述】',
    probeBrief: () => '',
    pageLabel: () => '',
    leafOf: () => null,
    LEAVES: () => [],
    askWithSel: (q) => q,
    anchorOf: () => null,
  };
  return new Function(...Object.keys(deps), `${src}\nreturn { buildPrompt, detectNudge };`)(...Object.values(deps));
}

const BEFORE = [{ id: 'q1', q: '为什么要三次握手？', blocks: [{ t: 'text', md: '因为两边都要确认对方收得到。' }] }];

test('分得清他在催「继续」还是「没懂」，具体的问题照平常答', () => {
  const { detectNudge } = loadPrompt();
  for (const q of ['继续', '继续。', '然后呢', '还有吗', '以上都懂了 继续', '然后呢 目前都懂了', '接着讲', '往下讲', 'go on']) assert.equal(detectNudge(q), 'continue', q);
  for (const q of ['没懂', '听不懂', '看不懂', '这一步没看懂 重新说', '还是不明白', '不太理解', '换个例子', '再讲一遍', "I don't get it"]) assert.equal(detectNudge(q), 'confused', q);
  for (const q of ['', '什么是缓存命中', '怎么理解注意力机制？', '这个为什么不校验', '大家都懂了之后，为什么 TCP 连接断开以后还要继续等两个最长报文寿命才能真正关掉？', '懂了，那四次挥手呢']) assert.equal(detectNudge(q), '', q);
});

test('催的时候，提示词里单独交代这次怎么答；没有前文、复述页里不加', () => {
  const { buildPrompt } = loadPrompt(BEFORE);
  const go = buildPrompt('继续', '', false, null, false);
  assert.ok(go.includes('【他要你接着讲】') && !go.includes('【他没懂】'));
  assert.ok(go.indexOf('【他要你接着讲】') > go.indexOf('【这一页最近的问答】'), '要放在问题跟前');
  const lost = buildPrompt('没懂', '', true, null, false);
  assert.ok(lost.includes('【他没懂】') && lost.includes('换一个更日常'));
  assert.ok(!buildPrompt('为什么不是两次？', '', false, null, false).includes('【他要你接着讲】'));
  assert.ok(!buildPrompt('继续', 'retell', false, null, false).includes('【他要你接着讲】'));
  assert.ok(!loadPrompt([]).buildPrompt('继续', '', false, null, false).includes('【他要你接着讲】'));
});

test('回答说明和提示词里没有会把讲解截断的句数上限', () => {
  for (const s of [SPEC, HTML]) assert.doesNotMatch(s, /≤ ?4 句|一两句话就答完/);
  for (const part of ['**是什么**', '**为什么**', '**一步步怎么发生**', '**例子**']) assert.ok(SPEC.includes(part), part);
});

test('上一个回答写得长，「继续」时也看得到它讲到了哪', () => {
  const tail = '最后讲到了重传计时器。';
  const long = [{ id: 'q1', q: '讲讲可靠传输', blocks: [{ t: 'text', md: '每个字节都有编号。'.repeat(200) + tail }] }];
  assert.ok(loadPrompt(long).buildPrompt('继续', '', false, null, false).includes(tail));
});

test('图的标签字数按同一页看得见的算：翻页换掉的数字不累加，真堆在一页还是拦', () => {
  const page = (mark, y) => `<g ${mark}>` + Array.from({ length: 6 }, (_, i) =>
    `<line x1="20" y1="${y + i * 30}" x2="60" y2="${y + i * 30}"/><text x="70" y="${y + i * 30}" font-size="14">这一行写着当前的状态值</text>`).join('') + '</g>';
  const svg = (marks) => `<svg viewBox="0 0 600 460"><rect x="10" y="10" width="40" height="20"/><circle cx="560" cy="30" r="8"/>${marks.map((m, i) => page(m, 60 + (i % 2) * 200)).join('')}</svg>`;
  const steps = [{ md: '一' }, { md: '二' }, { md: '三' }];
  const swapped = validateSvgMarkup(svg(['data-step="1-1"', 'data-step="2-2"', 'data-step="3-3"']), { steps });
  assert.ok(swapped.metrics.labelWords > MAX_LABEL_TOTAL_UNITS, '三页加起来要超过上限，才试得出来');
  assert.ok(!swapped.errors.some((e) => e.includes('总量过大')), swapped.errors.join('；'));
  const piled = validateSvgMarkup(svg(['data-step="1"', 'data-step="2"', 'data-step="3"']), { steps });
  assert.ok(piled.errors.some((e) => e.includes('总量过大') && e.includes('第 3 页')), piled.errors.join('；'));
});

test('说明里那个完整回答的示例，自己过得了检查，也真的讲全了', () => {
  const from = SPEC.indexOf('**一个完整的回答**');
  const lines = SPEC.slice(from).split('\n').filter((l) => l.startsWith('{"t":')).slice(0, 4);
  const r = validateAnswer(lines.join('\n'), { requireView: true });
  assert.equal(r.ok, true, r.errors.join('；'));
  const objs = lines.map((l) => JSON.parse(l));
  assert.deepEqual(objs.map((o) => o.t), ['text', 'view', 'text', 'fold']);
  const words = objs.filter((o) => o.t === 'text').map((o) => o.md).join('') + objs[1].steps.map((s) => s.md).join('');
  assert.ok(words.length >= 300 && words.length <= 600, `示例 ${words.length} 字，要和说明里写的长度一致`);
});

test('手机上只差一点点的图缩到放得下，差得多的才左右滑', { skip: !CHROME }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-fit-'));
  try {
    const fig = (min) => `<div class="dw" style="width:328px;overflow-x:auto"><svg viewBox="0 0 400 100" style="--vl-svg-min-w:${min}px"></svg></div>`;
    const file = path.join(tmp, 'fit.html');
    fs.writeFileSync(file, `<!doctype html><meta name="viewport" content="width=device-width"><style>${fs.readFileSync(path.join(REPO, 'vendor/vl-svg.css'), 'utf8')}</style>${[300, 339, 600].map(fig).join('')}<pre id="out"></pre><script>document.getElementById('out').textContent = JSON.stringify([...document.querySelectorAll('.dw > svg')].map((s) => Math.round(s.getBoundingClientRect().width)))</script>`);
    const dom = execFileSync(CHROME, ['--headless=new', '--disable-gpu', '--no-first-run', '--window-size=600,800', '--dump-dom', 'file://' + file], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 60000 });
    assert.deepEqual(JSON.parse(dom.match(/<pre id="out">([^<]*)</)[1]), [328, 328, 600]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
