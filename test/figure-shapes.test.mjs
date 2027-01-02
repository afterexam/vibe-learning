import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { QUALITY_GATE_HINTS, SHAPE_RULE, buildRepairPrompt, validateAnswer, validateViewBlock } from '../visual-validator.mjs';
import { buildBlockRepairPrompt } from '../answer-repair.mjs';

const box = (x, y, w, h, extra = '', style = 'fill:var(--sheet);stroke:var(--ink-3)') => `<rect x='${x}' y='${y}' width='${w}' height='${h}' ${extra} style='${style}'/>`;
const label = (x, y, t, anchor = 'middle', size = 14) => `<text x='${x}' y='${y}' text-anchor='${anchor}' font-size='${size}' style='fill:var(--ink)'>${t}</text>`;
const node = (x, y, w, h, t, extra, style) => box(x, y, w, h, extra, style) + label(x + w / 2, y + h / 2 + 5, t);
const svg = (inner, h = 300) => `<svg viewBox='0 0 720 ${h}'><line x1='10' y1='${h - 6}' x2='30' y2='${h - 6}' style='stroke:var(--rule)'/>${inner}</svg>`;
const draw = (inner, more = {}) => ({ t: 'view', kind: 'draw', title: '图', svg: svg(inner), ...more });
const steps = (inner, n = 3) => ({ t: 'view', kind: 'steps', title: '图', steps: Array.from({ length: n }, () => ({ md: '说明' })), svg: svg(inner) });

const overlap = (b) => { const r = validateViewBlock(b); return { hit: r.gates.svg_box_overlap === false, msg: r.errors.filter((e) => e.includes('互相压住了')).join('\n') }; };
const scale = (b) => { const r = validateViewBlock(b); return { hit: r.gates.svg_bar_scale === false, msg: r.errors.filter((e) => e.includes('长短和数字对不上')).join('\n') }; };
const bars = (list) => list.map(([x, y, w, h, t, tx, ty, anchor]) => box(x, y, w, h) + (t ? label(tx ?? x + w / 2, ty ?? y + h / 2 + 5, t, anchor) : '')).join('');

test('两个有字的框叠在一起：拦下，说清是哪两个、叠了多少、第几页', () => {
  const side = overlap(draw(node(200, 100, 120, 48, '苹果') + node(296, 100, 120, 48, '香蕉')));
  assert.ok(side.hit);
  assert.match(side.msg, /「苹果」和「香蕉」两个框互相压住了（重叠 24×48）/);
  const paged = overlap(steps(`<g data-step='2'>${node(200, 100, 120, 48, '苹果')}</g><g data-step='3'>${node(296, 100, 120, 48, '香蕉')}</g>`));
  assert.match(paged.msg, /第 3 页「苹果」和「香蕉」/);
  assert.ok(overlap(draw(node(200, 100, 120, 48, '苹果') + node(230, 130, 120, 48, '香蕉'))).hit, '斜着压住');
  assert.ok(overlap(draw(node(200, 100, 120, 48, '苹果') + `<g transform='translate(96 0)'>${node(200, 100, 120, 48, '香蕉')}</g>`)).hit, '平移以后才压住');
  assert.ok(overlap(draw(box(40, 40, 300, 150) + label(60, 64, '水果篮', 'start') + node(250, 100, 120, 48, '香蕉'))).hit, '里面的框捅出外框');
  assert.ok(overlap(draw(box(40, 40, 300, 40) + label(60, 64, '水果篮里有什么', 'start') + node(90, 52, 24, 60, '梨'))).hit, '小框压住了下面框的字');
  assert.ok(overlap(draw(node(200, 100, 140, 48, 'Transformer 堆叠') + node(300, 100, 120, 48, '残差叠加'))).hit, '含堆叠/叠加术语仍拦截框压框');
  assert.ok(overlap(draw(node(200, 100, 120, 48, '特征 A') + node(290, 100, 120, 48, '特征 B'), { title: '多头注意力层堆叠示意图' })).hit, '标题含堆叠不豁免框压框');
});

test('看着像叠、其实没毛病的框：都放行', () => {
  const ok = {
    套在里面: draw(box(40, 30, 300, 200) + label(60, 54, '外层', 'start') + node(80, 80, 200, 60, '里层')),
    共用边: draw([0, 1, 2, 3].map((i) => node(100 + i * 60, 100, 60, 44, String(i))).join('')),
    边框叠一点: draw([0, 1, 2].map((i) => node(100 + i * 57, 100, 60, 44, '格' + i)).join('')),
    空心高亮圈: draw(node(100, 100, 60, 44, '甲') + node(164, 100, 60, 44, '乙') + node(150, 90, 90, 64, '看这里', '', 'fill:none;stroke:var(--marker)')),
    虚线框: draw(node(100, 100, 120, 44, '现在') + node(180, 100, 120, 44, '以后', "stroke-dasharray='5 4'")),
    样式里写的虚线: draw(node(100, 100, 120, 44, '现在') + node(180, 100, 120, 44, '以后', '', 'fill:var(--sheet);stroke:var(--ink-3);stroke-dasharray:5 4')),
    半透明: draw(node(100, 100, 120, 44, '左') + node(180, 100, 120, 44, '右', "opacity='0.6'")),
    不同页: steps(`<g data-step='1-2'>${node(100, 100, 120, 44, '旧')}</g><g data-step='3'>${node(180, 100, 120, 44, '新')}</g>`),
    新值盖住旧值: steps(`<g data-step='1'>${node(100, 100, 96, 34, '旧值')}</g><g data-step='2'>${node(100, 100, 120, 34, '新的值')}</g>`),
    旋转过的: draw(node(100, 100, 120, 44, '甲') + `<g transform='rotate(45 200 120)'>${node(180, 100, 120, 44, '乙')}</g>`),
    会动的: draw(node(100, 100, 120, 44, '甲') + `<g><animateTransform attributeName='transform' type='translate' values='0 0;200 0' dur='2s'/>${node(180, 100, 120, 44, '乙')}</g>`),
    骑在边上的小标签: draw(box(60, 60, 300, 140) + label(80, 110, '服务器', 'start') + node(200, 48, 70, 24, '新')),
    一叠卡片: draw([0, 1, 2].map((i) => box(100 + i * 10, 80 + i * 10, 160, 100)).join('') + label(200, 160, '副本 ×3') + label(110, 94, '', 'start')),
    十字交叉的行和列: draw(box(60, 120, 400, 40) + label(80, 145, '第二行', 'start') + box(240, 60, 60, 160) + label(270, 80, '第三列')),
    没有字的拼图形: draw(box(100, 100, 120, 60) + box(200, 80, 40, 60) + label(300, 100, '卡车')),
    写明是重叠的: draw(node(100, 100, 160, 44, '第一块') + node(230, 100, 160, 44, '第二块') + label(245, 90, '重叠 30 字')),
    标题写明交集: draw(node(100, 100, 160, 44, '第一块') + node(230, 100, 160, 44, '第二块'), { title: '两个集合的交集' }),
    韦恩图: draw(node(100, 100, 160, 44, '集合 A') + node(230, 100, 160, 44, '集合 B'), { title: '韦恩图' }),
    显式有意重叠: draw(node(100, 100, 160, 44, '窗口 A') + node(230, 100, 160, 44, '窗口 B') + label(245, 90, '重叠区域')),
  };
  for (const [name, b] of Object.entries(ok)) assert.equal(overlap(b).msg, '', name);
});

test('条的长短和标的数差太多：拦下，算出该画多长', () => {
  const split = scale(draw(bars([[40, 100, 600, 26, '甲 98.0'], [642, 100, 40, 26, '乙 0.5', 662, 92]])));
  assert.ok(split.hit);
  assert.match(split.msg, /照「甲 98\.0」画的 600 来算，「乙 0\.5」该长约 3，现在是 40/);
  assert.ok(scale(draw(bars([[120, 60, 400, 24, '100 ms', 530, 77, 'start'], [120, 100, 300, 24, '20 ms', 430, 117, 'start']]))).hit, '横条图');
  assert.ok(scale(draw(bars([[100, 60, 50, 160, '80%', 125, 52], [180, 100, 50, 120, '20%', 205, 92], [260, 190, 50, 30, '15%', 285, 182]]))).hit, '竖条图');
  assert.ok(scale(draw(bars([[100, 60, 50, 80, '+8', 125, 52], [180, 140, 50, 60, '−3', 205, 216]]))).hit, '零线上下的条');
  assert.ok(scale(draw(bars([[100, 40, 120, 160, '90%'], [100, 200, 120, 80, '10%']]))).hit, '竖着分段');
  assert.ok(scale(draw(bars([[40, 100, 500, 40, '99.2%'], [540, 100, 120, 40, '0.8%']]))).hit, '为了放字画宽了几十倍');
  assert.ok(scale(draw(bars([[120, 60, 400, 24, '4 份', 530, 77, 'start'], [120, 100, 300, 24, '2 份', 430, 117, 'start']]) + label(300, 200, '取对数再回归'))).hit, '图里讲到对数，但没说是对数刻度');
  assert.ok(scale(draw(bars([[40, 100, 600, 26, '甲 98.0'], [642, 100, 40, 26, '乙 0.5', 662, 92]]), { title: '占比示意图' })).hit, '标题仅写示意图未写明不按比例');
  assert.ok(scale(draw(bars([[120, 60, 400, 24, '100 ms', 100, 77, 'end'], [220, 100, 300, 24, '20 ms', 200, 117, 'end']]))).hit, '右对齐水平失真条');
  assert.ok(scale(draw(bars([[100, 60, 50, 160, '80%', 125, 236], [180, 60, 50, 120, '20%', 205, 196]]))).hit, '顶对齐向下垂直失真条');
  assert.ok(scale(draw(bars([[100, 60, 300, 24, '3 s', 410, 77, 'start'], [100, 100, 120, 24, '900 ms', 230, 117, 'start']]))).hit, '同量纲时间跨单位失真（3 s / 900 ms）');
  assert.ok(scale(draw(bars([[100, 60, 400, 24, '2 s', 510, 77, 'start'], [100, 100, 200, 24, '50 ms', 310, 117, 'start']]))).hit, '同量纲时间跨量级失真（2 s / 50 ms）');
  assert.ok(scale(draw(bars([[100, 60, 400, 24, '1 GB', 510, 77, 'start'], [100, 100, 200, 24, '100 MB', 310, 117, 'start']]))).hit, '同量纲容量跨量级失真（1 GB / 100 MB）');
  assert.ok(scale(draw(bars([[100, 60, 400, 24, '100GHz', 510, 77, 'start'], [100, 100, 240, 24, '20GHz', 350, 117, 'start']]))).hit, '无空格频率单位失真（100GHz / 20GHz）');
  assert.match(scale(steps(`<g data-step='2'>${bars([[40, 100, 600, 26, '甲 98.0'], [642, 100, 40, 26, '乙 0.5', 662, 92]])}</g>`)).msg, /第 2 页/);
});

test('比例画对的、没把握的、写明不按比例的：都放行', () => {
  const wrong = [[40, 100, 600, 26, '甲 98.0'], [642, 100, 40, 26, '乙 0.5', 662, 92]];
  const ok = {
    比例对: draw(bars([[120, 60, 400, 24, '100 ms', 530, 77, 'start'], [120, 100, 80, 24, '20 ms', 210, 117, 'start']])),
    右对齐比例对: draw(bars([[120, 60, 400, 24, '100 ms', 100, 77, 'end'], [440, 100, 80, 24, '20 ms', 420, 117, 'end']])),
    顶对齐向下比例对: draw(bars([[100, 60, 50, 160, '80%', 125, 236], [180, 60, 50, 40, '20%', 205, 116]])),
    跨单位时间比例对: draw(bars([[100, 60, 300, 24, '3 s', 410, 77, 'start'], [100, 100, 90, 24, '900 ms', 200, 117, 'start']])),
    跨单位容量比例对: draw(bars([[100, 60, 400, 24, '1 GB', 510, 77, 'start'], [100, 100, 40, 24, '100 MB', 150, 117, 'start']])),
    二进制容量比例对: draw(bars([[100, 60, 400, 24, '1 GiB', 510, 77, 'start'], [100, 100, 200, 24, '512 MiB', 310, 117, 'start']])),
    无空格频率比例对: draw(bars([[100, 60, 400, 24, '100GHz', 510, 77, 'start'], [100, 100, 80, 24, '20GHz', 190, 117, 'start']])),
    差一点点: draw(bars([[120, 60, 400, 24, '100 ms', 530, 77, 'start'], [120, 100, 96, 24, '20 ms', 226, 117, 'start']])),
    小到只画一条细线: draw(bars([[40, 100, 600, 26, '甲 98.0'], [642, 100, 6, 26, '乙 0.5', 650, 92]])),
    零线上下画对: draw(bars([[100, 60, 50, 80, '+8', 125, 52], [180, 140, 50, 30, '−3', 205, 186]])),
    写明示意: draw(bars(wrong) + label(300, 200, '示意，不按比例')),
    写明对数刻度: draw(bars(wrong) + label(300, 200, '对数刻度')),
    写明非等比: draw(bars(wrong), { title: '占比（非等比）' }),
    一样宽的格子: draw([4, 8, 15, 16].map((v, i) => node(100 + i * 60, 100, 60, 44, String(v))).join('')),
    编号: draw(bars([[100, 60, 80, 30, '任务 1'], [100, 100, 200, 30, '任务 2'], [100, 140, 300, 30, '任务 9']])),
    第几步: draw(bars([[100, 60, 80, 30, '第 1 步'], [100, 100, 300, 30, '第 5 步']])),
    不同量纲: draw(bars([[100, 60, 300, 24, '3 s', 410, 77, 'start'], [100, 100, 120, 24, '900 MB', 230, 117, 'start']])),
    报文字段: draw(bars([[40, 100, 90, 40, '版本 4 位'], [130, 100, 110, 40, '长度 8 位'], [240, 100, 200, 40, '总长 32 位']])),
    按字数撑开的框: draw(bars([[100, 60, 80, 32, 'a = 5'], [100, 100, 130, 32, 'total = 40']])),
    有一条没标数: draw(bars([[100, 60, 300, 24, '90', 410, 77, 'start'], [100, 100, 200, 24, '其他', 310, 117, 'start'], [100, 140, 200, 24, '10', 310, 157, 'start']])),
    一条旁边两个数: draw(bars([[100, 60, 300, 24, '90', 410, 77, 'start'], [100, 100, 200, 24, '10', 310, 117, 'start']]) + label(335, 117, '20', 'start')),
    范围和算式: draw(bars([[100, 60, 300, 24, '3–9', 410, 77, 'start'], [100, 100, 200, 24, '2×4', 310, 117, 'start']])),
    型号: draw(bars([[100, 60, 300, 24, 'L2', 410, 77, 'start'], [100, 100, 200, 24, 'A100', 310, 117, 'start']])),
    长短和数字反着来: draw(bars([[100, 60, 100, 24, '90', 210, 77, 'start'], [100, 100, 300, 24, '10', 410, 117, 'start']])),
    正在变长的条: draw(`<rect x='100' y='60' width='300' height='24' style='fill:var(--accent)'><animate attributeName='width' from='0' to='300' dur='1s'/></rect>${label(410, 77, '90', 'start')}` + bars([[100, 100, 200, 24, '10', 310, 117, 'start']])),
  };
  for (const [name, b] of Object.entries(ok)) assert.equal(scale(b).msg, '', name);
});

test('画图说明里的示例图都过得了这两道检查', () => {
  const spec = fs.readFileSync(new URL('../answer-spec.md', import.meta.url), 'utf8');
  const views = spec.split('\n').filter((l) => l.startsWith('{"t":"view"') && l.includes('<svg viewBox=') && !l.includes('…</svg>')).map((l) => JSON.parse(l));
  assert.ok(views.length >= 3);
  for (const v of views) assert.deepEqual([overlap(v).msg, scale(v).msg], ['', ''], v.title);
});

test('AI 事先知道这条规矩，画错了也知道怎么改', () => {
  assert.ok(fs.readFileSync(new URL('../answer-spec.md', import.meta.url), 'utf8').includes(SHAPE_RULE));
  assert.ok(QUALITY_GATE_HINTS.svg_box_overlap && QUALITY_GATE_HINTS.svg_bar_scale);
  const bad = draw(node(200, 100, 120, 48, '苹果') + node(296, 100, 120, 48, '香蕉'));
  const check = validateAnswer([{ t: 'text', md: '说明' }, bad].map((o) => JSON.stringify(o)).join('\n'));
  assert.equal(check.gates.svg_box_overlap, false);
  assert.match(buildRepairPrompt('', '', check), /svg_box_overlap[\s\S]*挪开其中一个/);
  const prompt = buildBlockRepairPrompt({ blockRaw: JSON.stringify(bad), errors: check.errors });
  assert.ok(prompt.includes(SHAPE_RULE) && prompt.includes('两个框互相压住了'));
});
