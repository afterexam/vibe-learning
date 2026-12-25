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

  // ---------- 共享 SMIL / 脉冲动效控制器（WCAG 2.2 SC 2.2.2） ----------
  const DEFAULT_MOTION_KEY = 'vl-motion-paused';
  const SMIL_SEL = 'animate, animateTransform';
  const PULSE_SEL = '[data-anim="pulse"], [data-motion="pulse"]';
  const ANIM_SEL = '.dw [data-anim]:not([data-anim=""]), .dw [data-motion]:not([data-motion=""]), .st';

  function initMotionControl(options) {
    const opts = options || {};
    const storageKey = opts.storageKey || DEFAULT_MOTION_KEY;
    const root = opts.root || document;
    const autoHide = !!opts.autoHide;
    const labels = Object.assign({ pause: '暂停动画', resume: '恢复动画' }, opts.labels || {});
    const onChange = typeof opts.onChange === 'function' ? opts.onChange : null;

    let memPref = null;
    function readPref() {
      try {
        const v = localStorage.getItem(storageKey);
        if (v === '1') return true;
        if (v === '0') return false;
        return null;
      } catch {
        return memPref;
      }
    }
    function writePref(val) {
      memPref = val;
      try {
        if (val === null) localStorage.removeItem(storageKey);
        else localStorage.setItem(storageKey, val ? '1' : '0');
      } catch { /* 无痕模式或存储受限时降级为内存状态 */ }
    }

    const rmq = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
    let systemReduced = !!(rmq && rmq.matches);
    let userPref = readPref();

    function isPaused() {
      return userPref !== null ? userPref : systemReduced;
    }

    function resolveButton() {
      if (!opts.button) return null;
      if (typeof opts.button === 'string') return document.querySelector(opts.button);
      return opts.button;
    }

    function hasAnimatedSvg(scope) {
      const target = scope || root || document;
      if (!target || !target.querySelectorAll) return false;
      const svgs = target.querySelectorAll('.dw svg');
      for (const svg of svgs) {
        if (svg.querySelector(SMIL_SEL)) return true;
      }
      return !!target.querySelector(ANIM_SEL);
    }

    function updateButton() {
      const btn = resolveButton();
      if (!btn) return;
      const paused = isPaused();
      setPressed(btn, paused);
      btn.classList.toggle('on', paused);
      btn.textContent = paused ? labels.resume : labels.pause;
      if (autoHide) btn.hidden = !hasAnimatedSvg(root || document);
    }

    function syncSvg(svg, paused) {
      if (!svg || !svg.querySelector || !svg.querySelector(SMIL_SEL)) return;
      try {
        if (paused) {
          if (typeof svg.pauseAnimations === 'function') svg.pauseAnimations();
          if (typeof svg.setCurrentTime === 'function') svg.setCurrentTime(0);
          svg.dataset.smilPaused = '1';
        } else {
          if (svg.dataset.smilPaused === '1' || (typeof svg.animationsPaused === 'function' && svg.animationsPaused())) {
            if (typeof svg.unpauseAnimations === 'function') svg.unpauseAnimations();
          }
          delete svg.dataset.smilPaused;
        }
      } catch { /* 浏览器不支持 SMIL 控制接口时忽略 */ }
    }

    function sync(scope) {
      const target = scope || root || document;
      const paused = isPaused();
      if (document.documentElement) {
        document.documentElement.classList.toggle('vl-motion-paused', paused);
      }
      if (target && target.nodeType === 1 && target.tagName && target.tagName.toLowerCase() === 'svg') {
        syncSvg(target, paused);
      } else if (target && target.querySelectorAll) {
        target.querySelectorAll('.dw svg').forEach((svg) => syncSvg(svg, paused));
        target.querySelectorAll(PULSE_SEL).forEach((el) => {
          if (el.closest('.st, .st-pic')) {
            if (paused) el.classList.remove('st-pulse-on');
          } else if (el.closest('.dw')) {
            el.classList.toggle('st-pulse-on', !paused);
          }
        });
      }
      updateButton();
      return paused;
    }

    function setPaused(nextPaused, setOpts) {
      const prev = isPaused();
      const val = !!nextPaused;
      // 恢复到与系统偏好一致的状态时删除本地覆盖，避免后续开启系统「减少动态」被旧的 '0' 覆盖
      const nextPref = val === systemReduced ? null : val;
      userPref = nextPref;
      if (!setOpts || setOpts.persist !== false) writePref(nextPref);
      sync(root || document);
      const cur = isPaused();
      if (prev !== cur && onChange) {
        try { onChange(cur); } catch { /* ignore */ }
      }
      if (!setOpts || setOpts.announce !== false) {
        announce(cur ? '已暂停页面动画' : '已恢复页面动画', { key: 'motion', force: true });
      }
      return cur;
    }

    function toggle() {
      return setPaused(!isPaused());
    }

    const onBtnClick = () => { toggle(); };
    const btn = resolveButton();
    if (btn) btn.addEventListener('click', onBtnClick);

    const onRmChange = (e) => {
      const prev = isPaused();
      systemReduced = !!(e ? e.matches : (rmq && rmq.matches));
      // 系统切换减少动态时清除旧的「强制播放」覆盖，保证系统开启减少动态立即生效且不残留 '0'
      if (userPref === false) {
        userPref = null;
        writePref(null);
      }
      sync(root || document);
      const cur = isPaused();
      if (prev !== cur && onChange) {
        try { onChange(cur); } catch { /* ignore */ }
      }
    };
    if (rmq) {
      if (typeof rmq.addEventListener === 'function') rmq.addEventListener('change', onRmChange);
      else if (typeof rmq.addListener === 'function') rmq.addListener(onRmChange);
    }

    const onStorage = (e) => {
      if (e && e.key !== storageKey) return;
      const prev = isPaused();
      userPref = readPref();
      sync(root || document);
      const cur = isPaused();
      if (prev !== cur && onChange) {
        try { onChange(cur); } catch { /* ignore */ }
      }
    };
    window.addEventListener('storage', onStorage);

    sync(root || document);

    return {
      isPaused,
      setPaused,
      toggle,
      sync,
      hasAnimatedSvg,
      destroy() {
        if (btn) btn.removeEventListener('click', onBtnClick);
        if (rmq) {
          if (typeof rmq.removeEventListener === 'function') rmq.removeEventListener('change', onRmChange);
          else if (typeof rmq.removeListener === 'function') rmq.removeListener(onRmChange);
        }
        window.removeEventListener('storage', onStorage);
      },
    };
  }

  // ---------- 共享无障碍悬浮提示控制器（WCAG 2.2 SC 1.4.13） ----------
  const TOOLTIP_ID = 'vl-tooltip';
  const HIDE_DELAY_MS = 120;
  const boundTooltipRoots = new WeakSet();
  let tooltipEl = null;
  let currentTrigger = null;
  let dismissedTrigger = null;
  let hideTimer = 0;
  let addedDescribedBy = false;
  let tooltipGlobalsBound = false;
  let triggerObserver = null;

  function getTipText(el) {
    return el && el.getAttribute ? String(el.getAttribute('data-tip') || '').trim() : '';
  }

  function needsDescribedBy(el, text) {
    if (!el || !text) return false;
    const ariaLabel = String(el.getAttribute('aria-label') || '').trim();
    const textContent = String(el.textContent || '').replace(/\s+/g, ' ').trim();
    return text !== ariaLabel && text !== textContent;
  }

  function attachDescribedBy(el, id, text) {
    addedDescribedBy = false;
    if (!needsDescribedBy(el, text)) return;
    const existing = String(el.getAttribute('aria-describedby') || '').trim();
    const tokens = existing ? existing.split(/\s+/) : [];
    if (!tokens.includes(id)) {
      tokens.push(id);
      el.setAttribute('aria-describedby', tokens.join(' '));
      addedDescribedBy = true;
    }
  }

  function detachDescribedBy(el, id) {
    if (!el || !addedDescribedBy) { addedDescribedBy = false; return; }
    const existing = String(el.getAttribute('aria-describedby') || '').trim();
    const tokens = existing ? existing.split(/\s+/).filter((t) => t && t !== id) : [];
    if (tokens.length) el.setAttribute('aria-describedby', tokens.join(' '));
    else el.removeAttribute('aria-describedby');
    addedDescribedBy = false;
  }

  function cancelHide() {
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = 0;
    }
  }

  function disconnectTriggerObserver() {
    if (triggerObserver) {
      triggerObserver.disconnect();
      triggerObserver = null;
    }
  }

  function observeTriggerRemoval() {
    disconnectTriggerObserver();
    if (typeof MutationObserver !== 'function' || !document.body) return;
    triggerObserver = new MutationObserver(() => {
      if (!currentTrigger || !currentTrigger.isConnected) {
        if (dismissedTrigger && !dismissedTrigger.isConnected) dismissedTrigger = null;
        hideTooltip();
      }
    });
    triggerObserver.observe(document.body, { childList: true, subtree: true });
  }

  function hideTooltip() {
    cancelHide();
    disconnectTriggerObserver();
    if (currentTrigger) {
      currentTrigger.classList.remove('vl-tip-open');
      if (tooltipEl) detachDescribedBy(currentTrigger, tooltipEl.id);
      currentTrigger = null;
    }
    if (tooltipEl) tooltipEl.hidden = true;
  }

  function scheduleHide() {
    cancelHide();
    hideTimer = setTimeout(() => {
      hideTimer = 0;
      if (currentTrigger && document.activeElement === currentTrigger) return;
      hideTooltip();
    }, HIDE_DELAY_MS);
  }

  function ensureTooltip() {
    if (tooltipEl && tooltipEl.isConnected) return tooltipEl;
    if (!document.body) return null;
    const el = document.createElement('div');
    el.id = TOOLTIP_ID;
    el.className = 'vl-tooltip';
    el.setAttribute('role', 'tooltip');
    el.hidden = true;
    el.addEventListener('pointerenter', () => { cancelHide(); });
    el.addEventListener('pointerleave', (e) => {
      if (e.relatedTarget && currentTrigger && currentTrigger.contains(e.relatedTarget)) return;
      scheduleHide();
    });
    document.body.appendChild(el);
    tooltipEl = el;
    return el;
  }

  function positionTooltip(trigger, tip) {
    if (!trigger || !trigger.isConnected || !tip) { hideTooltip(); return; }
    const r = trigger.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) { hideTooltip(); return; }
    const vw = window.innerWidth || document.documentElement.clientWidth || 0;
    const vh = window.innerHeight || document.documentElement.clientHeight || 0;
    const tw = tip.offsetWidth;
    const th = tip.offsetHeight;
    const gap = 6;
    const pad = 8;

    let top = r.bottom + gap;
    let placement = 'bottom';
    if (top + th > vh - pad && r.top - gap - th >= pad) {
      top = r.top - gap - th;
      placement = 'top';
    }
    top = Math.max(pad, Math.min(Math.max(pad, vh - th - pad), top));

    let left = r.right - tw;
    left = Math.max(pad, Math.min(Math.max(pad, vw - tw - pad), left));

    tip.style.left = Math.round(left) + 'px';
    tip.style.top = Math.round(top) + 'px';
    tip.dataset.placement = placement;
  }

  function showTooltip(trigger) {
    cancelHide();
    if (!trigger || !trigger.isConnected) { hideTooltip(); return; }
    const text = getTipText(trigger);
    if (!text) { hideTooltip(); return; }
    const tip = ensureTooltip();
    if (!tip) return;
    if (currentTrigger && currentTrigger !== trigger) {
      currentTrigger.classList.remove('vl-tip-open');
      detachDescribedBy(currentTrigger, tip.id);
    }
    currentTrigger = trigger;
    currentTrigger.classList.add('vl-tip-open');
    tip.textContent = text;
    tip.hidden = false;
    attachDescribedBy(trigger, tip.id, text);
    positionTooltip(trigger, tip);
    if (currentTrigger === trigger && !tip.hidden) observeTriggerRemoval();
  }

  function bindTooltipGlobals() {
    if (tooltipGlobalsBound) return;
    tooltipGlobalsBound = true;
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (!tooltipEl || tooltipEl.hidden || !currentTrigger) return;
      if (window.VLOverlay && window.VLOverlay.top()) return;
      e.preventDefault();
      dismissedTrigger = currentTrigger;
      hideTooltip();
    }, true);
    const reposition = () => {
      if (!tooltipEl || tooltipEl.hidden || !currentTrigger) return;
      positionTooltip(currentTrigger, tooltipEl);
    };
    window.addEventListener('scroll', reposition, true);
    window.addEventListener('resize', reposition);
  }

  function bindTooltips(root) {
    const scope = root || document;
    if (!scope || boundTooltipRoots.has(scope)) return;
    boundTooltipRoots.add(scope);
    bindTooltipGlobals();

    scope.addEventListener('pointerover', (e) => {
      if (tooltipEl && (e.target === tooltipEl || tooltipEl.contains(e.target))) {
        cancelHide();
        return;
      }
      const trigger = e.target && e.target.closest ? e.target.closest('[data-tip]') : null;
      if (!trigger) return;
      if (trigger === dismissedTrigger) return;
      showTooltip(trigger);
    });

    scope.addEventListener('pointerout', (e) => {
      if (dismissedTrigger && (e.target === dismissedTrigger || dismissedTrigger.contains(e.target))) {
        if (!e.relatedTarget || !dismissedTrigger.contains(e.relatedTarget)) {
          dismissedTrigger = null;
        }
      }
      if (!currentTrigger) return;
      if (e.target === currentTrigger || currentTrigger.contains(e.target)) {
        if (e.relatedTarget && (currentTrigger.contains(e.relatedTarget) || (tooltipEl && tooltipEl.contains(e.relatedTarget)))) {
          return;
        }
        scheduleHide();
      }
    });

    scope.addEventListener('focusin', (e) => {
      const trigger = e.target && e.target.closest ? e.target.closest('[data-tip]') : null;
      if (!trigger) return;
      dismissedTrigger = null;
      showTooltip(trigger);
    });

    scope.addEventListener('focusout', (e) => {
      if (dismissedTrigger && (e.target === dismissedTrigger || dismissedTrigger.contains(e.target))) {
        dismissedTrigger = null;
      }
      if (!currentTrigger) return;
      if (e.target === currentTrigger || currentTrigger.contains(e.target)) {
        hideTooltip();
      }
    });

    scope.addEventListener('click', () => {
      if (!currentTrigger) return;
      const trig = currentTrigger;
      setTimeout(() => {
        if (currentTrigger !== trig) return;
        if (!trig.isConnected) { hideTooltip(); return; }
        const text = getTipText(trig);
        if (!text) { hideTooltip(); return; }
        if (tooltipEl && !tooltipEl.hidden) {
          tooltipEl.textContent = text;
          detachDescribedBy(trig, tooltipEl.id);
          attachDescribedBy(trig, tooltipEl.id, text);
          positionTooltip(trig, tooltipEl);
        }
      }, 0);
    });
  }

  // ---------- 共享焦点保持工具（WCAG 2.2 SC 2.4.3） ----------
  const FOCUSABLE_SEL = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

  function escapeCssIdent(val) {
    const s = String(val);
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
      try { return CSS.escape(s); } catch { /* fallback below */ }
    }
    return s.replace(/([^\w-])/g, '\\$1');
  }

  function escapeAttrVal(val) {
    return String(val)
      .replace(/\\/g, '\\\\')
      .replace(/"/g, '\\"')
      .replace(/\n/g, '\\a ')
      .replace(/\r/g, '\\d ');
  }

  function defaultFocusKey(el) {
    if (!el || el.nodeType !== 1 || !el.getAttribute) return null;
    if (el.id) return '#' + escapeCssIdent(el.id);
    const attrs = ['data-chap', 'data-tidy', 'data-go', 'data-del', 'data-probe'];
    for (const attr of attrs) {
      if (el.hasAttribute(attr)) {
        return '[' + attr + '="' + escapeAttrVal(el.getAttribute(attr)) + '"]';
      }
    }
    if (el.hasAttribute('href')) {
      const tag = el.tagName ? el.tagName.toLowerCase() : '';
      return (tag === 'a' ? 'a' : '') + '[href="' + escapeAttrVal(el.getAttribute('href')) + '"]';
    }
    return null;
  }

  function safeQuery(root, sel) {
    if (!root || !sel || typeof root.querySelector !== 'function') return null;
    try { return root.querySelector(sel); } catch { return null; }
  }

  function safeFocus(el, preventScroll) {
    if (!el || typeof el.focus !== 'function') return false;
    try {
      el.focus({ preventScroll: preventScroll !== false });
      return true;
    } catch {
      try {
        el.focus();
        return true;
      } catch {
        return false;
      }
    }
  }

  function preserveFocus(container, fn, keySelector, options) {
    if (typeof fn !== 'function') return undefined;
    if (!container || container.nodeType !== 1) return fn();
    const active = document.activeElement;
    if (!active || !container.contains(active)) return fn();

    const opts = typeof options === 'string' || typeof options === 'function'
      ? { fallback: options }
      : (options || {});

    let key = null;
    if (typeof keySelector === 'function') {
      try { key = keySelector(active); } catch { key = null; }
    }
    if (!key) key = defaultFocusKey(active);

    let prevIndex = -1;
    try {
      const list = [...container.querySelectorAll(FOCUSABLE_SEL)];
      prevIndex = list.indexOf(active);
    } catch { /* ignore */ }

    const result = fn();

    let target = key ? safeQuery(container, key) : null;
    if (!target && opts.fallback) {
      if (typeof opts.fallback === 'function') {
        try { target = opts.fallback(container); } catch { target = null; }
      } else if (typeof opts.fallback === 'string') {
        target = safeQuery(container, opts.fallback);
      }
    }
    if (!target && prevIndex >= 0) {
      try {
        const nextList = [...container.querySelectorAll(FOCUSABLE_SEL)];
        if (nextList.length) target = nextList[Math.min(prevIndex, nextList.length - 1)];
      } catch { /* ignore */ }
    }
    if (!target && container.isConnected && opts.fallbackToContainer !== false) {
      if (!container.hasAttribute('tabindex')) container.setAttribute('tabindex', '-1');
      target = container;
    }
    if (target) safeFocus(target, opts.preventScroll !== false);
    return result;
  }

  window.VLA11y = {
    announce,
    resetAnnounce,
    labelSvg,
    setPressed,
    setCurrent,
    setBusy,
    bindSkipLinks,
    initMotionControl,
    bindTooltips,
    preserveFocus,
  };
})();
