// Vibe Learning 自定义 API：学习者自己的 OpenAI 兼容接口（地址、key、模型名）。
// 配置只存在这个浏览器的 localStorage（vl-custom-api）。回答时浏览器直接连 {地址}/chat/completions，
// key 只放在发给那个地址的 Authorization 头里：不进地址栏、不发给 Vibe Learning 的服务器。
// 首页（home.html）和学习页（template.html）都用这一份。
(() => {
  'use strict';
  const LS = 'vl-custom-api';

  class CustomError extends Error {
    constructor(code, msg) { super(msg); this.code = code; this.userMsg = msg; }
  }

  // 地址：去掉结尾的 /，已经写到 /chat/completions 的也认
  function normBase(s) {
    let b = String(s || '').trim().replace(/\/+$/, '');
    b = b.replace(/\/chat\/completions$/i, '').replace(/\/+$/, '');
    let u;
    try { u = new URL(b); } catch { return ''; }
    if (!/^https?:$/.test(u.protocol) || u.username || u.password) return '';
    return b;
  }
  const isLocalHost = (h) => h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h.endsWith('.localhost');
  // https 的页面连 http:// 的地址：浏览器会直接拦掉（本机的 localhost 有的浏览器放行）
  function mixedContent(base) {
    try { const u = new URL(base); return location.protocol === 'https:' && u.protocol === 'http:' && !isLocalHost(u.hostname); } catch { return false; }
  }

  function get() {
    try {
      const c = JSON.parse(localStorage.getItem(LS) || 'null');
      return c && normBase(c.base) && typeof c.key === 'string' && c.key && typeof c.model === 'string' && c.model ? { base: normBase(c.base), key: c.key, model: c.model } : null;
    } catch { return null; }
  }
  function save(c) {
    const v = { base: normBase(c.base), key: String(c.key || '').trim(), model: String(c.model || '').trim() };
    localStorage.setItem(LS, JSON.stringify(v));
    return v;
  }
  function clear() { try { localStorage.removeItem(LS); } catch { /* 无所谓 */ } }

  // 服务商的报错里偶尔会带上 key 的一截：显示前抹掉
  const scrub = (s, key) => {
    let t = String(s || '');
    if (key) { t = t.split(key).join('***'); if (key.length > 12) t = t.split(key.slice(0, 12)).join('***'); }
    return t.replace(/\s+/g, ' ').trim().slice(0, 160);
  };
  function httpError(status, body, key, hasImages) {
    let m = '';
    try { const j = JSON.parse(body); m = (j && j.error && (j.error.message || j.error)) || (j && j.message) || ''; } catch { m = body; }
    m = scrub(typeof m === 'string' ? m : JSON.stringify(m), key);
    const tail = m ? '：' + m : '';
    if (status === 401 || status === 403) return new CustomError('custom_auth', 'API key 不对，或者这个 key 没有权限（HTTP ' + status + '）。');
    if (status === 429) return new CustomError('custom_rate', '请求太多，或者额度用完了（HTTP 429）。过一会儿再试。');
    if (status === 404) return new CustomError('custom_http', '找不到这个接口或模型（HTTP 404）。看看地址和模型名对不对' + tail);
    if (status === 400 || status === 413 || status === 422) return new CustomError('custom_http', '服务商拒绝了这次请求（HTTP ' + status + '）' + tail + (hasImages ? '。这次带了图，可能这个模型看不了图。' : ''));
    if (status >= 500) return new CustomError('custom_http', '服务商那边出错了（HTTP ' + status + '）' + tail);
    return new CustomError('custom_http', '服务商返回了 HTTP ' + status + tail);
  }
  // fetch 直接抛错：分清是被 CORS 拦了，还是根本连不上
  async function netError(url, signal) {
    if (signal && signal.aborted) return new CustomError('cancelled', '已停止');
    if (mixedContent(url)) return new CustomError('custom_mixed', '这个页面是 https 的，浏览器不让它连 http:// 的地址。换成 https 的地址再试。');
    let host = url;
    try { host = new URL(url).host; } catch { /* 原样 */ }
    try {
      // no-cors 能拿到（看不了内容的）回应，说明连得上，是服务商不允许网页跨域调用
      await fetch(url, { mode: 'no-cors', cache: 'no-store', credentials: 'omit' });
      return new CustomError('custom_cors', '这个服务商不允许浏览器直连（CORS）。换一个支持浏览器直连的服务商，或者自己架一个带 CORS 的转发。');
    } catch {
      return new CustomError('custom_network', '连不上 ' + host + '。看看地址对不对、网络通不通。');
    }
  }

  // 发一次 chat/completions（stream: true），边收边通过 onDelta(delta, text) 吐出增量正文。
  // onProgress({ thought, written })：想了多少字（reasoning_content，不算进回答）、写了多少字
  async function complete(cfg, messages, opts) {
    opts = opts || {};
    const base = normBase(cfg && cfg.base);
    if (!base) throw new CustomError('custom_config', '自定义 API 的地址不对，先在模式菜单里设置一下。');
    const url = base + '/chat/completions';
    const signal = opts.signal;
    let r;
    try {
      r = await fetch(url, {
        method: 'POST', signal, cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + cfg.key },
        body: JSON.stringify({ model: cfg.model, stream: true, messages }),
      });
    } catch { throw await netError(url, signal); }
    if (!r.ok) throw httpError(r.status, await r.text().catch(() => ''), cfg.key, opts.hasImages);
    let text = '';
    let thought = 0;
    let last = 0;
    const emitDelta = (piece) => {
      if (!piece) return;
      text += piece;
      if (typeof opts.onDelta === 'function') opts.onDelta(piece, text);
    };
    const tell = (force) => {
      if (!opts.onProgress) return;
      const t = Date.now();
      if (force || t - last > 400) { last = t; opts.onProgress({ thought, written: text.length }); }
    };
    const ct = String(r.headers.get('content-type') || '');
    try {
      if (!/event-stream/i.test(ct) && /json/i.test(ct)) {
        // 不支持流式的接口直接回一整段 JSON
        const j = await r.json();
        if (j && j.error) throw new CustomError('custom_http', '服务商报错：' + scrub(j.error.message || JSON.stringify(j.error), cfg.key));
        const m = j && j.choices && j.choices[0] && j.choices[0].message;
        const full = m && typeof m.content === 'string' ? m.content : '';
        thought = m && typeof (m.reasoning_content || m.reasoning) === 'string' ? (m.reasoning_content || m.reasoning).length : 0;
        if (full) emitDelta(full);
      } else {
        const reader = r.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        const line1 = (raw) => {
          const line = raw.trim();
          if (!line.startsWith('data:')) return;
          const data = line.slice(5).trim();
          if (!data || data === '[DONE]') return;
          let m;
          try { m = JSON.parse(data); } catch { return; }
          if (m.error) throw new CustomError('custom_http', '服务商报错：' + scrub(m.error.message || JSON.stringify(m.error), cfg.key));
          const d = m.choices && m.choices[0] && (m.choices[0].delta || m.choices[0].message);
          if (!d) return;
          const think = typeof (d.reasoning_content ?? d.reasoning) === 'string' ? (d.reasoning_content ?? d.reasoning) : '';
          if (think) thought += think.length;
          if (typeof d.content === 'string' && d.content) emitDelta(d.content);
          tell(false);
        };
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let i;
          while ((i = buf.indexOf('\n')) >= 0) { line1(buf.slice(0, i)); buf = buf.slice(i + 1); }
        }
        if (buf) line1(buf);
      }
    } catch (e) {
      if (e instanceof CustomError) throw e;
      if (signal && signal.aborted) throw new CustomError('cancelled', '已停止');
      throw new CustomError('custom_network', '和服务商的连接中途断了（已写 ' + text.length + ' 字）。再问一次试试。');
    }
    tell(true);
    if (!text.trim()) throw new CustomError('custom_empty', '模型没有回答任何内容' + (thought ? '（想了 ' + thought + ' 字，没写正文）' : '') + '。');
    return { text, thought };
  }

  // 测试连接：先 GET {地址}/models；不行再发一个只要 1 个字的对话
  async function test(cfg) {
    const base = normBase(cfg.base);
    if (!base) return { ok: false, msg: '地址要以 http:// 或 https:// 开头，比如 https://api.openai.com/v1' };
    if (!cfg.key) return { ok: false, msg: '填一下 API key。' };
    if (!cfg.model) return { ok: false, msg: '填一下模型名。' };
    const auth = { Authorization: 'Bearer ' + cfg.key };
    try {
      const r = await fetch(base + '/models', { headers: auth, cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer' });
      if (r.ok) {
        const j = await r.json().catch(() => null);
        const ids = j && Array.isArray(j.data) ? j.data.map((x) => x && x.id).filter(Boolean) : [];
        if (!ids.length || ids.includes(cfg.model)) return { ok: true, msg: '连上了' + (ids.length ? '，模型「' + cfg.model + '」在列表里。' : '。') };
        // 列表里没有：再用一次真对话确认（有的服务商列表不全）
      } else if (r.status === 401 || r.status === 403) {
        return { ok: false, msg: httpError(r.status, await r.text().catch(() => ''), cfg.key).userMsg };
      }
    } catch { /* models 不通：下面用对话再试 */ }
    try {
      const r = await fetch(base + '/chat/completions', {
        method: 'POST', cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer',
        headers: Object.assign({ 'Content-Type': 'application/json' }, auth),
        body: JSON.stringify({ model: cfg.model, max_tokens: 1, stream: false, messages: [{ role: 'user', content: 'hi' }] }),
      });
      if (r.ok) return { ok: true, msg: '连上了，模型「' + cfg.model + '」能回答。' };
      return { ok: false, msg: httpError(r.status, await r.text().catch(() => ''), cfg.key).userMsg };
    } catch {
      return { ok: false, msg: (await netError(base + '/chat/completions')).userMsg };
    }
  }

  // ---------- 设置框 ----------
  const CSS = `
.vlc-back { position: fixed; inset: 0; z-index: 80; background: rgba(16, 22, 30, .45); display: flex; align-items: center; justify-content: center; padding: 20px; }
.vlc-box { width: min(460px, 100%); background: var(--sheet, #fff); color: var(--ink, #1b2430); border-radius: 14px; box-shadow: 0 12px 40px rgba(0,0,0,.22); padding: 18px 20px 16px; font: inherit; font-size: 14px; }
.vlc-box h2 { margin: 0 0 4px; font-size: 16px; }
.vlc-note { margin: 0 0 12px; color: var(--ink-3, #606A78); font-size: 12.5px; line-height: 1.55; }
.vlc-box label { display: block; margin: 10px 0 4px; font-size: 13px; color: var(--ink-2, #465363); }
.vlc-box input { box-sizing: border-box; width: 100%; padding: 8px 10px; border: 1px solid var(--rule-ui, #7C8796); border-radius: 8px; background: var(--paper, #fff); color: inherit; font: inherit; font-size: 14px; }
.vlc-box input:focus { outline: 2px solid var(--accent, #2E44C6); outline-offset: 1px; border-color: var(--accent, #2E44C6); }
.vlc-msg { min-height: 1.5em; margin: 10px 0 0; font-size: 13px; line-height: 1.5; color: var(--ink-2, #465363); }
.vlc-msg.bad { color: var(--err, #B3261E); } .vlc-msg.good { color: var(--ok, #1C7A51); }
.vlc-act { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 12px; }
.vlc-act button { padding: 7px 14px; border: 1px solid var(--rule-ui, #7C8796); border-radius: 999px; background: var(--sheet, #fff); color: inherit; font: inherit; font-size: 13px; cursor: pointer; }
.vlc-act button:focus-visible { outline: 2px solid var(--accent, #2E44C6); outline-offset: 2px; }
.vlc-act button.main { background: var(--accent, #2E44C6); border-color: var(--accent, #2E44C6); color: var(--accent-ink, #FFFFFF); }
.vlc-act .grow { flex: 1; }
`;
  function openSettings(onChange, opts) {
    if (!document.getElementById('vlc-style')) {
      const st = document.createElement('style');
      st.id = 'vlc-style';
      st.textContent = CSS;
      document.head.appendChild(st);
    }
    const O = window.VLOverlay || null;
    const old = document.querySelector('.vlc-back');
    if (old) {
      if (O) O.closeDialog(old, { restoreFocus: false });
      old.remove();
    }
    const trigger = opts && opts.trigger !== undefined ? opts.trigger : document.activeElement;
    const fallback = (opts && opts.fallback) || (() => document.getElementById('modes-btn') || document.getElementById('ask-modes-btn'));
    const cur = get() || { base: '', key: '', model: '' };
    const back = document.createElement('div');
    back.className = 'vlc-back';
    back.innerHTML = '<div class="vlc-box" role="dialog" aria-modal="true" aria-labelledby="vlc-h"><form autocomplete="off">' +
      '<h2 id="vlc-h">自定义 API</h2>' +
      '<p class="vlc-note">任何 OpenAI 兼容的接口（/v1/chat/completions）。只存在这个浏览器里；回答时浏览器直接连这个地址，key 不经过 Vibe Learning 的服务器。</p>' +
      '<label for="vlc-base">接口地址</label><input id="vlc-base" type="url" placeholder="https://api.openai.com/v1" spellcheck="false">' +
      '<label for="vlc-key">API key</label><input id="vlc-key" type="password" placeholder="sk-…" spellcheck="false" autocomplete="new-password">' +
      '<label for="vlc-model">模型名</label><input id="vlc-model" type="text" placeholder="gpt-4o-mini" spellcheck="false">' +
      '<p class="vlc-msg" id="vlc-msg" role="status"></p>' +
      '<div class="vlc-act"><button type="button" id="vlc-test">测试连接</button><button type="button" id="vlc-clear"' + (get() ? '' : ' hidden') + '>清除</button><span class="grow"></span>' +
      '<button type="button" id="vlc-cancel">取消</button><button type="submit" class="main">保存</button></div></form></div>';
    document.body.appendChild(back);
    const $ = (id) => back.querySelector('#' + id);
    $('vlc-base').value = cur.base;
    $('vlc-key').value = cur.key;
    $('vlc-model').value = cur.model;
    const val = () => ({ base: $('vlc-base').value, key: $('vlc-key').value.trim(), model: $('vlc-model').value.trim() });
    const msg = (t, cls) => { const el = $('vlc-msg'); el.textContent = t; el.className = 'vlc-msg' + (cls ? ' ' + cls : ''); };
    let closed = false;
    const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
    const close = () => {
      if (closed) return;
      closed = true;
      if (O) {
        O.closeDialog(back);
      } else {
        document.removeEventListener('keydown', onKey, true);
      }
      back.remove();
    };
    if (O) {
      O.openDialog(back, {
        dialogEl: back.querySelector('.vlc-box'),
        labelledBy: 'vlc-h',
        trigger,
        fallback,
        initialFocus: () => $(cur.base ? 'vlc-model' : 'vlc-base'),
        onClose: close,
      });
    } else {
      document.addEventListener('keydown', onKey, true);
      setTimeout(() => $(cur.base ? 'vlc-model' : 'vlc-base').focus(), 0);
    }
    back.addEventListener('mousedown', (e) => { if (e.target === back) close(); });
    $('vlc-cancel').addEventListener('click', close);
    $('vlc-clear').addEventListener('click', () => { clear(); close(); if (onChange) onChange(null); });
    $('vlc-test').addEventListener('click', async () => {
      const b = $('vlc-test');
      b.disabled = true;
      msg('正在测试……');
      try { const r = await test(val()); msg(r.msg, r.ok ? 'good' : 'bad'); } finally { b.disabled = false; }
    });
    back.querySelector('form').addEventListener('submit', (e) => {
      e.preventDefault();
      const v = val();
      if (!normBase(v.base)) return msg('地址要以 http:// 或 https:// 开头，比如 https://api.openai.com/v1', 'bad');
      if (!v.key || !v.model) return msg('API key 和模型名都要填。', 'bad');
      if (mixedContent(normBase(v.base))) msg('提醒：这个页面是 https 的，浏览器多半不让它连 http:// 的地址。', 'bad');
      let saved;
      try { saved = save(v); } catch { return msg('这个浏览器存不了设置（可能是隐私模式）。', 'bad'); }
      close();
      if (onChange) onChange(saved);
    });
  }

  window.VLCustom = { get, save, clear, normBase, complete, test, openSettings, CustomError };
})();
