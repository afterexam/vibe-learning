// 复述更轻：一两句话就算；隔几天又问到、讲偏过或反复问过的点，在回答下面邀请一次，不调模型
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as mastery from '../mastery.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = fs.readFileSync(path.join(REPO, 'template.html'), 'utf8');
const slice = (a, b) => {
  const s = html.indexOf(a);
  const e = html.indexOf(b, s);
  assert.ok(s >= 0 && e > s, a);
  return html.slice(s, e);
};
const DAY = 24 * 3600 * 1000;
const iso = (ago) => new Date(Date.now() - ago).toISOString();

test('只邀请讲偏过、没讲完、反复问过或选中追问过的点，隔满 3 天，讲对过的不邀', () => {
  const p = (id, o) => ({ id, name: id, level: '大概懂', qa: ['q1'], at: iso(5 * DAY), ...o });
  const got = mastery.invitesFor([
    p('plain', {}),
    p('told', { level: '讲过', signs: ['选中追问'] }),
    p('right', { level: '已掌握', retell: '对', signs: ['复述', '反复问'] }),
    p('again', { signs: ['反复问'] }),
    p('picked', { signs: ['选中追问'], at: iso(4 * DAY) }),
    p('recent', { signs: ['反复问'], at: iso(DAY) }),
    p('off', { level: '讲过', retell: '偏', signs: ['复述'], at: iso(9 * DAY) }),
    p('half', { retell: '没讲完', signs: ['复述'], at: iso(8 * DAY) }),
    p('noqa', { signs: ['反复问'], qa: [] }),
  ]);
  assert.deepEqual(got.map((x) => x.p), ['half', 'off', 'picked', 'again']);
  assert.deepEqual(Object.keys(got[0]).sort(), ['name', 'p', 'qa']);
  assert.deepEqual(mastery.invitesFor(undefined), []);
});

// 页面里挑不挑、显示不显示：取模板里的那几个函数来跑
function page(qas, invites) {
  const S = { qas };
  const src = slice('const INVITE_GAP', '// ---------- 存储（本机服务');
  const pageOf = (q) => q.thread || '';
  return new Function('S', 'TOPIC', 'arr', 'str', 'esc', 'short', 'pageOf', 'qaById', 'pageQAs', 'retellOf', 'isLesson', 'answerText', 'now', 'ICON_RETELL', src + '\nreturn { pickInvite, inviteHTML };')(
    S, { invites }, (x) => (Array.isArray(x) ? x : []), (x) => typeof x === 'string' && x.trim().length > 0, (s) => String(s).replace(/</g, '&lt;'), (s, n) => String(s).slice(0, n),
    pageOf, (id) => S.qas.find((q) => q.id === id) || null, (t) => S.qas.filter((q) => pageOf(q) === t),
    (t) => (S.qas.find((q) => q.retell && pageOf(q) === t) || {}).retell || null, (q) => !!q?.lesson, (q) => (q.blocks || []).map((b) => b.md || '').join(' '), () => new Date().toISOString(), '',
  );
}
const qa = (id, q, o = {}) => ({ id, q, at: iso(0), blocks: [{ t: 'text', md: '答' }], ...o });
const LIMIT = { p: 'p1', name: '函数极限（limit）', qa: ['q1', 'r1'] };

test('问到相关内容才邀请；要复述的是原来讲它的那个回答，不是复述页', () => {
  const old = [qa('q1', '极限是什么'), qa('r1', '极限就是靠近', { thread: 'rt', retell: { qa: 'q1' } })];
  const off = qa('n', '什么是矩阵');
  assert.equal(page([...old, off], [LIMIT]).pickInvite(off), null);
  const hit = qa('n', '这题怎么做', { blocks: [{ t: 'text', md: '先求**函数 极限**，再代入' }] });
  const v = page([...old, hit], [LIMIT]).pickInvite(hit);
  assert.deepEqual([v.p, v.name, v.qa], ['p1', '函数极限（limit）', 'q1']);
  const en = qa('n', 'what is Limit');
  assert.ok(page([...old, en], [LIMIT]).pickInvite(en));
  assert.equal(page([en], [LIMIT]).pickInvite(en), null, '原来的回答都没了就不邀请');
  assert.equal(page([...old, en], undefined).pickInvite(en), null, '没做过梦的项目照常');
  const inRt = qa('r2', '函数极限', { thread: 'rt' });
  assert.equal(page([...old, inRt], [LIMIT]).pickInvite(inRt), null, '复述页里不再邀请');
});

test('一天最多一次，同一个点只邀请一次', () => {
  const old = (at, p) => qa('q1', '极限是什么', { invite: { p, name: 'x', qa: 'q1', at } });
  const n = qa('n', '函数极限');
  assert.equal(page([old(iso(3600000), 'p9'), n], [LIMIT]).pickInvite(n), null);
  assert.equal(page([old(iso(30 * DAY), 'p1'), n], [LIMIT]).pickInvite(n), null);
  assert.ok(page([old(iso(2 * DAY), 'p9'), n], [LIMIT]).pickInvite(n));
});

test('接着问下去、或者讲过了，邀请就不再显示', () => {
  const inv = qa('n', '函数极限', { invite: { p: 'p1', name: '极限<b>', qa: 'q1', at: iso(0) } });
  const q1 = qa('q1', '极限');
  assert.match(page([q1, inv]).inviteHTML(inv), /用一两句话讲讲「极限&lt;b>」/);
  assert.equal(page([q1, inv, qa('m', '别的')]).inviteHTML(inv), '');
  assert.equal(page([q1, inv, qa('r', '就是靠近', { thread: 'x', retell: { qa: 'q1', p: 'p1' } })]).inviteHTML(inv), '');
  assert.equal(page([inv]).inviteHTML(inv), '');
});

test('回答格式：一两句讲对核心意思就算对，不催着讲全；从邀请进来的只看那一个点', () => {
  const spec = fs.readFileSync(path.join(REPO, 'answer-spec.md'), 'utf8');
  assert.match(spec, /核心意思对了就是讲对了/);
  assert.match(slice('function retellBrief', 'function lessonFor'), /只看这个点讲对没有/);
  const sigs = mastery.askSignals([{ id: 'q1', q: '极限' }, { id: 'r1', q: '靠近', thread: 't', retell: { qa: 'q1', name: '极限' } }]);
  assert.equal(mastery.signalNote(sigs.get('r1')), '（他在复述「极限」：问答 q1「极限」）', '做梦看得到他讲的是哪个点');
});
