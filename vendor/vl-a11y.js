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

  // ---------- 共享 SMIL / 脉冲动效控制器：跟随系统「减少动态效果」+ 持续 SMIL 按图暂停/播放（WCAG 2.2 SC 2.2.2） ----------
  const SMIL_SEL = 'animate, animateTransform';
  const PULSE_SEL = '[data-anim="pulse"], [data-motion="pulse"]';
  const PERSISTENT_SMIL_MS = 5000;
  let figureEscapeBound = false;
  const activeMotionControllers = new Set();

  function parseSmilTimeMs(raw, allowZero) {
    const s = String(raw == null ? '' : raw).trim().toLowerCase();
    if (!s) return null;
    if (s === 'indefinite') return Infinity;
    const m = /^(\+?)(\d+(?:\.\d+)?|\.\d+)\s*(ms|s|min|h)?$/.exec(s);
    if (m) {
      const n = parseFloat(m[2]);
      if (!Number.isFinite(n) || (allowZero ? n < 0 : n <= 0)) return null;
      const u = m[3] || 's';
      return u === 'ms' ? n : u === 's' ? n * 1000 : u === 'min' ? n * 60000 : n * 3600000;
    }
    const clk = /^(?:(\d+):)?(\d{1,2}):(\d{1,2}(?:\.\d+)?)$/.exec(s);
    if (clk) {
      const ms = ((clk[1] ? Number(clk[1]) : 0) * 3600 + Number(clk[2]) * 60 + Number(clk[3])) * 1000;
      return Number.isFinite(ms) && (allowZero ? ms >= 0 : ms > 0) ? ms : null;
    }
    return null;
  }

  function parseSmilBeginMaxMs(raw) {
    const s = String(raw == null ? '' : raw).trim();
    if (!s) return { autoStarts: true, maxMs: 0, unknown: false };
    const parts = s.split(';').map((p) => p.trim()).filter(Boolean);
    if (!parts.length) return { autoStarts: true, maxMs: 0, unknown: false };
    let autoStarts = false;
    let maxMs = 0;
    let unknown = false;
    for (const part of parts) {
      if (part.toLowerCase() === 'indefinite') continue;
      const ms = parseSmilTimeMs(part, true);
      if (ms == null) {
        unknown = true;
        autoStarts = true;
      } else if (Number.isFinite(ms)) {
        autoStarts = true;
        if (ms > maxMs) maxMs = ms;
      }
    }
    return { autoStarts, maxMs, unknown };
  }

  function hasPersistentSmil(svg) {
    if (!svg || !svg.querySelectorAll) return false;
    const nodes = svg.querySelectorAll(SMIL_SEL);
    if (!nodes.length) return false;
    for (const node of nodes) {
      const beginInfo = parseSmilBeginMaxMs(node.getAttribute('begin'));
      if (!beginInfo.autoStarts) continue;
      const rcRaw = String(node.getAttribute('repeatCount') || '').trim().toLowerCase();
      if (rcRaw === 'indefinite') return true;
      let repeat = 1;
      if (rcRaw) {
        const parsed = parseFloat(rcRaw);
        if (!Number.isFinite(parsed) || parsed <= 0) return true;
        repeat = parsed;
      }
      const durMs = parseSmilTimeMs(node.getAttribute('dur'), false);
      if (durMs === Infinity || durMs == null) return true;
      if (beginInfo.unknown) return true;
      if (beginInfo.maxMs + durMs * repeat > PERSISTENT_SMIL_MS) return true;
    }
    return false;
  }

  function getFigureTitle(svg, host) {
    const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
    const shown = (el) => {
      if (!el || !el.querySelector || !el.querySelector('.katex-mathml')) return clean(el && el.textContent);
      const copy = el.cloneNode(true);
      copy.querySelectorAll('.katex-mathml').forEach((m) => m.remove());
      return clean(copy.textContent);
    };
    if (host) {
      if (host.classList && host.classList.contains('mw')) {
        const b = host.querySelector('.model b');
        const bt = shown(b);
        if (bt) return bt;
        const link = host.querySelector('a.model');
        const lt = clean(link && link.getAttribute('title'));
        if (lt) return lt;
      }
      const cap = host.querySelector(':scope > .vt');
      const ct = shown(cap);
      if (ct) return ct;
      const aria = clean(host.getAttribute && host.getAttribute('aria-label'));
      if (aria) return aria;
    }
    if (svg) {
      for (const child of svg.children) {
        if (child.tagName && child.tagName.toLowerCase() === 'title') {
          const tt = clean(child.textContent);
          if (tt) return tt;
          break;
        }
      }
    }
    return '示意图';
  }

  function resolveFigureHost(svg) {
    if (!svg || !svg.closest) return null;
    const dw = svg.closest('.dw');
    if (!dw) return null;
    return dw.closest('.mw') || dw.closest('.st-frame') || dw.closest('.view-fig') || dw.parentElement;
  }

  function createFigureMotionButton() {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'vl-fig-motion-btn';
    btn.setAttribute('aria-pressed', 'false');

    const pauseSvg = document.createElementNS(SVG_NS, 'svg');
    pauseSvg.setAttribute('class', 'vl-ico-pause');
    pauseSvg.setAttribute('viewBox', '0 0 24 24');
    pauseSvg.setAttribute('width', '14');
    pauseSvg.setAttribute('height', '14');
    pauseSvg.setAttribute('aria-hidden', 'true');
    const r1 = document.createElementNS(SVG_NS, 'rect');
    r1.setAttribute('x', '6');
    r1.setAttribute('y', '5');
    r1.setAttribute('width', '4');
    r1.setAttribute('height', '14');
    r1.setAttribute('rx', '1');
    r1.setAttribute('fill', 'currentColor');
    const r2 = document.createElementNS(SVG_NS, 'rect');
    r2.setAttribute('x', '14');
    r2.setAttribute('y', '5');
    r2.setAttribute('width', '4');
    r2.setAttribute('height', '14');
    r2.setAttribute('rx', '1');
    r2.setAttribute('fill', 'currentColor');
    pauseSvg.appendChild(r1);
    pauseSvg.appendChild(r2);

    const playSvg = document.createElementNS(SVG_NS, 'svg');
    playSvg.setAttribute('class', 'vl-ico-play');
    playSvg.setAttribute('viewBox', '0 0 24 24');
    playSvg.setAttribute('width', '14');
    playSvg.setAttribute('height', '14');
    playSvg.setAttribute('aria-hidden', 'true');
    const tri = document.createElementNS(SVG_NS, 'polygon');
    tri.setAttribute('points', '8,5 19,12 8,19');
    tri.setAttribute('fill', 'currentColor');
    playSvg.appendChild(tri);

    btn.appendChild(pauseSvg);
    btn.appendChild(playSvg);
    return btn;
  }

  function bindFigureEscapeGlobal() {
    if (figureEscapeBound) return;
    figureEscapeBound = true;
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (window.VLOverlay && window.VLOverlay.top()) return;
      if (tooltipEl && !tooltipEl.hidden) return;
      const active = document.activeElement;
      if (!active || active.nodeType !== 1) return;
      const host = active.closest ? active.closest('.vl-fig-motion-host') : null;
      if (!host) return;
      for (const ctrl of activeMotionControllers) {
        if (ctrl.pauseHostIfPlaying(host)) {
          e.preventDefault();
          return;
        }
      }
    }, false);
  }

  function initMotionControl(options) {
    const opts = options || {};
    const root = opts.root || document;
    const onChange = typeof opts.onChange === 'function' ? opts.onChange : null;
    const rmq = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
    let reduced = !!(rmq && rmq.matches);
    let manualPaused = new WeakMap();
    const svgToBtn = new WeakMap();
    const hostToSvg = new WeakMap();
    // 以前有「暂停动画」按钮，点过的人浏览器里还存着这一条：清掉，不然动画一直停着又没处恢复
    try { localStorage.removeItem('vl-motion-paused'); } catch { /* 隐私模式 */ }

    bindTooltips(document);
    bindFigureEscapeGlobal();

    const isPaused = () => reduced;

    function updateButtonState(btn, svg, host, paused) {
      if (!btn) return;
      const title = getFigureTitle(svg, host);
      setPressed(btn, paused);
      btn.setAttribute('aria-label', paused ? ('播放「' + title + '」动画') : ('暂停「' + title + '」动画'));
      btn.setAttribute('data-tip', paused ? '播放动画' : '暂停动画');
    }

    function applySvgState(svg, paused, resetToZero) {
      if (!svg) return;
      const dw = svg.closest ? svg.closest('.dw') : null;
      const host = resolveFigureHost(svg);
      if (svg.querySelector && svg.querySelector(SMIL_SEL)) {
        try {
          if (paused) {
            if (typeof svg.pauseAnimations === 'function') svg.pauseAnimations();
            if (resetToZero && typeof svg.setCurrentTime === 'function') svg.setCurrentTime(0);
            svg.dataset.smilPaused = '1';
          } else {
            if (svg.dataset.smilPaused === '1' || (typeof svg.animationsPaused === 'function' && svg.animationsPaused())) {
              if (typeof svg.unpauseAnimations === 'function') svg.unpauseAnimations();
            }
            delete svg.dataset.smilPaused;
          }
        } catch { /* 浏览器不支持 SMIL 控制接口时忽略 */ }
      }
      if (dw) {
        dw.classList.toggle('vl-fig-paused', paused);
        dw.querySelectorAll(PULSE_SEL).forEach((el) => {
          if (el.closest('.st, .st-pic')) {
            if (paused) el.classList.remove('st-pulse-on');
          } else {
            el.classList.toggle('st-pulse-on', !paused);
          }
        });
      }
      const btn = svgToBtn.get(svg);
      if (btn) updateButtonState(btn, svg, host, paused);
    }

    function setFigurePaused(svg, paused, announceChange) {
      if (!svg) return;
      manualPaused.set(svg, !!paused);
      applySvgState(svg, !!paused, false);
      if (announceChange) {
        const host = resolveFigureHost(svg);
        const title = getFigureTitle(svg, host);
        announce(paused ? ('已暂停「' + title + '」动画') : ('已恢复播放「' + title + '」动画'), {
          key: 'vl-fig-motion',
          force: true,
        });
      }
    }

    function ensureFigureControl(svg) {
      if (!hasPersistentSmil(svg)) return null;
      const host = resolveFigureHost(svg);
      if (!host) return null;
      host.classList.add('vl-fig-motion-host');
      if (host.classList.contains('view-fig')) {
        host.classList.toggle('vl-fig-no-title', !host.querySelector(':scope > .vt'));
      }
      hostToSvg.set(host, svg);

      let btn = svgToBtn.get(svg);
      if (btn && btn.isConnected && btn.parentElement === host) return btn;

      const existing = host.querySelector(':scope > .vl-fig-motion-btn');
      if (existing) existing.remove();

      btn = createFigureMotionButton();
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const curPaused = manualPaused.has(svg) ? manualPaused.get(svg) : reduced;
        setFigurePaused(svg, !curPaused, true);
      });
      host.appendChild(btn);
      svgToBtn.set(svg, btn);
      return btn;
    }

    function syncSvg(svg) {
      if (!svg || !svg.querySelector) return;
      ensureFigureControl(svg);
      const hasOverride = manualPaused.has(svg);
      const paused = hasOverride ? manualPaused.get(svg) : reduced;
      applySvgState(svg, paused, !hasOverride && reduced);
    }

    function sync(scope) {
      const target = scope || root;
      if (document.documentElement) {
        document.documentElement.classList.toggle('vl-motion-paused', reduced);
      }
      if (target && target.nodeType === 1 && target.tagName && target.tagName.toLowerCase() === 'svg') {
        syncSvg(target);
      } else if (target && target.querySelectorAll) {
        target.querySelectorAll('.dw > svg').forEach((svg) => syncSvg(svg));
        target.querySelectorAll(PULSE_SEL).forEach((el) => {
          if (el.closest('.st, .st-pic')) {
            if (reduced) el.classList.remove('st-pulse-on');
          } else {
            const dw = el.closest('.dw');
            if (dw) {
              const svg = dw.querySelector(':scope > svg');
              const paused = svg && manualPaused.has(svg) ? manualPaused.get(svg) : reduced;
              el.classList.toggle('st-pulse-on', !paused);
            }
          }
        });
      }
      return reduced;
    }

    function pauseHostIfPlaying(host) {
      if (!host) return false;
      const svg = hostToSvg.get(host);
      if (!svg || !svg.isConnected) return false;
      const curPaused = manualPaused.has(svg) ? manualPaused.get(svg) : reduced;
      if (curPaused) return false;
      setFigurePaused(svg, true, true);
      return true;
    }

    const controllerEntry = { pauseHostIfPlaying };
    activeMotionControllers.add(controllerEntry);

    const onRmChange = (e) => {
      const prev = reduced;
      reduced = !!(e ? e.matches : (rmq && rmq.matches));
      manualPaused = new WeakMap();
      sync(root);
      if (prev !== reduced && onChange) {
        try { onChange(reduced); } catch { /* ignore */ }
      }
    };
    if (rmq) {
      if (typeof rmq.addEventListener === 'function') rmq.addEventListener('change', onRmChange);
      else if (typeof rmq.addListener === 'function') rmq.addListener(onRmChange);
    }

    sync(root);

    return { isPaused, sync };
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
