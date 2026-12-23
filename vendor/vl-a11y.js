// Vibe Learning 共享无障碍脚本：节流实时播报（live region）、SVG 语义标签、ARIA 状态同步、跳过链接聚焦。
// 首页（home.html）和学习页（template.html）都从 /_vendor/vl-a11y.js 加载这一份。
(() => {
  'use strict';
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const regions = { polite: null, assertive: null };
  const lastByKey = new Map();
  let lastGlobal = { polite: { msg: '', at: 0 }, assertive: { msg: '', at: 0 } };
  let svgSeq = 0;

  function ensureRegion(politeness) {
    const mode = politeness === 'assertive' ? 'assertive' : 'polite';
    if (regions[mode] && regions[mode].isConnected) return regions[mode];
    if (!document.body) return null;
    const el = document.createElement('div');
    el.className = 'vl-a11y-live';
    el.setAttribute('role', mode === 'assertive' ? 'alert' : 'status');
    el.setAttribute('aria-live', mode);
    el.setAttribute('aria-atomic', 'true');
    el.dataset.vlLive = mode;
    document.body.appendChild(el);
    regions[mode] = el;
    return el;
  }

  // 节流播报状态变化：按 key 去重、按时间窗节流，避免每秒计时刷屏
  function announce(message, opts) {
    const text = String(message || '').replace(/\s+/g, ' ').trim();
    if (!text) return false;
    opts = opts || {};
    const mode = opts.politeness === 'assertive' ? 'assertive' : 'polite';
    const throttleMs = typeof opts.throttleMs === 'number' ? opts.throttleMs : 1200;
    const now = Date.now();
    if (opts.key) {
      const prev = lastByKey.get(opts.key);
      if (prev && prev.msg === text && !opts.force) return false;
      if (prev && throttleMs > 0 && now - prev.at < throttleMs && !opts.force) return false;
      lastByKey.set(opts.key, { msg: text, at: now });
    } else {
      const prev = lastGlobal[mode];
      if (!opts.force && prev.msg === text && now - prev.at < Math.max(throttleMs, 2500)) return false;
      if (!opts.force && throttleMs > 0 && now - prev.at < throttleMs) return false;
      lastGlobal[mode] = { msg: text, at: now };
    }
    const region = ensureRegion(mode);
    if (!region) return false;
    region.textContent = '';
    const commit = () => { region.textContent = text; };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(commit);
    else setTimeout(commit, 16);
    return true;
  }

  function resetAnnounce(key) {
    if (key) lastByKey.delete(key);
    else {
      lastByKey.clear();
      lastGlobal = { polite: { msg: '', at: 0 }, assertive: { msg: '', at: 0 } };
    }
  }

  // 给有信息量的 SVG 补上 role="img"、<title> 和 aria-labelledby
  function labelSvg(svg, titleText, idPrefix) {
    if (!svg || svg.nodeType !== 1) return null;
    const label = String(titleText || '').replace(/\s+/g, ' ').trim() || '示意图';
    svg.setAttribute('role', 'img');
    let title = null;
    for (const child of svg.children) {
      if (child.tagName && child.tagName.toLowerCase() === 'title') { title = child; break; }
    }
    if (!title) {
      title = document.createElementNS(SVG_NS, 'title');
      svg.insertBefore(title, svg.firstChild);
    }
    if (!title.id) title.id = (idPrefix || 'vl-svg-title-') + (++svgSeq);
    title.textContent = label;
    svg.setAttribute('aria-labelledby', title.id);
    return title.id;
  }

  function setPressed(el, pressed) {
    if (!el) return;
    el.setAttribute('aria-pressed', pressed ? 'true' : 'false');
  }

  function setCurrent(el, value) {
    if (!el) return;
    if (value) el.setAttribute('aria-current', value === true ? 'true' : String(value));
    else el.removeAttribute('aria-current');
  }

  function setBusy(el, busy) {
    if (!el) return;
    if (busy) el.setAttribute('aria-busy', 'true');
    else el.removeAttribute('aria-busy');
  }

  function bindSkipLinks(root) {
    const scope = root || document;
    scope.addEventListener('click', (e) => {
      const a = e.target && e.target.closest ? e.target.closest('a.skip-link') : null;
      if (!a) return;
      const href = a.getAttribute('href') || '';
      const target = (href.startsWith('#') && href.length > 1 ? document.getElementById(href.slice(1)) : null) || document.querySelector('main');
      if (!target) return;
      e.preventDefault();
      if (!target.hasAttribute('tabindex')) target.setAttribute('tabindex', '-1');
      target.focus({ preventScroll: false });
      if (typeof target.scrollIntoView === 'function') target.scrollIntoView({ block: 'start' });
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => bindSkipLinks(document), { once: true });
  else bindSkipLinks(document);

  window.VLA11y = {
    announce,
    resetAnnounce,
    labelSvg,
    setPressed,
    setCurrent,
    setBusy,
    bindSkipLinks,
  };
})();
