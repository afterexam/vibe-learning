// 学习页每两秒问一次 api/rev。断网、取一半断掉以后，下一轮必须补上，不能一直停在旧内容（#110 出过）。
// 直接跑 template.html 里 makeService 那一段，用假的 fetch 当服务端；ETag / 304 照 HTTP 的规矩回，页面用不用都行
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HTML = fs.readFileSync(path.join(REPO, 'template.html'), 'utf8');
const from = HTML.indexOf('  function connectLocal() {');
const to = HTML.indexOf('    async function customSample(', from);
assert.ok(from > 0 && to > from, 'template.html 里找不到 connectLocal / makeService，改了名字的话这里也要改');
// 只要轮询和取文档这部分，后面的提问用不到
const SRC = HTML.slice(from, to) + '\n    return { db };\n  }\n';

const flush = async () => { for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r)); };

async function open() {
  const server = { docs: { a: { id: 'a', v: 1 } }, revs: { 'qa/a': 1 }, broken: '', hits: [] };
  const headersOf = (h) => ({ get: (k) => h[k.toLowerCase()] ?? null });
  const fetch = async (url, init = {}) => {
    server.hits.push(url);
    const u = new URL(url, 'http://x/t1/');
    const op = u.pathname.split('/').pop();
    if (server.broken === op + ':refuse') { server.broken = ''; throw new TypeError('network'); }
    const cut = server.broken === op + ':cut';
    if (cut) server.broken = '';
    const reply = (v, headers = {}) => ({ ok: true, status: 200, headers: headersOf(headers), json: async () => { if (cut) throw new TypeError('network'); return structuredClone(v); } });
    if (op === 'rev') {
      const body = { docs: server.revs, page: 'p', topic: 1, modes: ['deep'], lives: [] };
      const etag = '"' + JSON.stringify(body) + '"';
      const sent = new Headers(init.headers || {}).get('if-none-match');
      if (sent === etag) return { ok: false, status: 304, headers: headersOf({ etag }), json: async () => { throw new SyntaxError('empty'); } };
      return reply(body, { etag });
    }
    if (op === 'col') return reply({ docs: Object.values(server.docs).map((d) => ({ id: d.id, data: d })) });
    if (op === 'doc') return reply({ data: server.docs[u.searchParams.get('path').slice(3)] ?? null });
    throw new Error('没料到的请求 ' + url);
  };
  let tick;
  const noop = () => {};
  const ctx = vm.createContext({
    fetch, URL, console, structuredClone, encodeURIComponent,
    location: { protocol: 'http:' }, window: {}, document: { visibilityState: 'visible', addEventListener: noop },
    setInterval: (fn) => { tick = fn; return 1; }, setTimeout, clearTimeout,
    S: { modes: [], pends: new Map(), lives: [], liveAt: 0 },
    liveChanged: noop, renderAskModes: noop, pageChanged: noop, topicChanged: noop,
  });
  const svc = await vm.runInContext('(() => {' + SRC + '\nreturn connectLocal(); })()', ctx);
  assert.ok(svc && tick, 'connectLocal 没有起来，或者没有定时轮询');
  const page = {};
  svc.db.collection('qa').orderBy('at').onSnapshot((snap) => { page.docs = Object.fromEntries(snap.docs.map((d) => [d.id, d.data().v])); });
  await flush();
  assert.deepEqual(page.docs, { a: 1 });
  return { server, page, poll: async () => { tick(); await flush(); }, change: (id, v) => { server.docs[id] = { id, v }; server.revs = { ...server.revs, ['qa/' + id]: v }; } };
}

test('平常：服务端有改动，下一轮就看到', async () => {
  const s = await open();
  await s.poll();
  s.change('a', 2);
  await s.poll();
  assert.deepEqual(s.page.docs, { a: 2 });
  s.change('b', 1);
  await s.poll();
  assert.deepEqual(s.page.docs, { a: 2, b: 1 });
});

for (const [name, broken] of [
  ['api/rev 连不上', 'rev:refuse'],
  ['api/rev 的内容收到一半断了', 'rev:cut'],
  ['取变了的那一页时连不上', 'doc:refuse'],
  ['取变了的那一页时收到一半断了', 'doc:cut'],
]) {
  test(`断网一次：${name}，网好了要补上`, async () => {
    const s = await open();
    await s.poll();
    s.change('a', 2);
    s.server.broken = broken;
    await s.poll();
    assert.equal(s.server.broken, '', '这一轮应该碰上断网');
    await s.poll();
    await s.poll();
    assert.deepEqual(s.page.docs, { a: 2 }, '页面停在了旧内容');
  });
}
