// Shared vanilla-JS overlay manager for dialogs, menus, focus management, and guided tour.
// Served at /_vendor/vl-overlay.js with Cache-Control: no-cache.
(() => {
  'use strict';

  const SUPPORTS_INERT = typeof HTMLElement !== 'undefined' && 'inert' in HTMLElement.prototype;
  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'LINK', 'TEMPLATE', 'META', 'NOSCRIPT']);
  const FOCUSABLE = [
    'a[href]',
    'area[href]',
    'button:not([disabled])',
    'input:not([disabled]):not([type="hidden"])',
    'select:not([disabled])',
    'textarea:not([disabled])',
    'iframe',
    'video[controls]',
    'audio[controls]',
    '[tabindex]:not([tabindex="-1"])',
    '[contenteditable]:not([contenteditable="false"])',
  ].join(',');

  // LIFO stack of active overlays: { kind: 'dialog'|'menu', el, dialogEl, trapEl, trigger, fallback, onClose, keepActive, itemSelector, activeSelector }
  const stack = [];
  // Tracks elements currently isolated by the modal manager: Map<Element, { hadInert: boolean, prevAriaHidden: string|null }>
  const isolated = new Map();
  let listening = false;

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    if (el.hidden || el.closest('[hidden]') || el.closest('[inert]')) return false;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden') return false;
    return el.getClientRects().length > 0;
  }

  function getFocusable(root) {
    if (!root) return [];
    return [...root.querySelectorAll(FOCUSABLE)].filter((el) => {
      if (el.disabled) return false;
      const ti = el.getAttribute('tabindex');
      if (ti !== null && parseInt(ti, 10) < 0) return false;
      return isVisible(el);
    });
  }

  function focusEl(el, allowProgrammatic) {
    if (!el || !el.isConnected || !isVisible(el)) return false;
    const hadTabIndex = el.hasAttribute('tabindex');
    if (allowProgrammatic && !hadTabIndex && el.tabIndex < 0) {
      el.setAttribute('tabindex', '-1');
    }
    try {
      el.focus({ preventScroll: true });
    } catch {
      try { el.focus(); } catch { return false; }
    }
    return document.activeElement === el;
  }

  function resolveTarget(spec, root) {
    if (!spec) return null;
    if (typeof spec === 'function') {
      try { return spec(); } catch { return null; }
    }
    if (typeof spec === 'string') {
      return (root && root.querySelector(spec)) || document.querySelector(spec);
    }
    if (spec instanceof Element) return spec;
    return null;
  }

  function restoreFocus(trigger, fallback) {
    if (trigger && trigger.isConnected && trigger !== document.body && trigger !== document.documentElement && isVisible(trigger)) {
      if (focusEl(trigger, true)) return true;
    }
    const fb = resolveTarget(fallback);
    if (fb && fb.isConnected && isVisible(fb)) {
      if (focusEl(fb, true)) return true;
    }
    const landmark = document.querySelector('main, [role="main"], header, #app, body');
    if (landmark && landmark !== document.body) {
      return focusEl(landmark, true);
    }
    return false;
  }

  function applyIsolate(el) {
    if (isolated.has(el)) return;
    isolated.set(el, {
      hadInert: SUPPORTS_INERT ? !!el.inert : false,
      prevAriaHidden: el.getAttribute('aria-hidden'),
    });
    if (SUPPORTS_INERT) {
      el.inert = true;
    } else {
      el.setAttribute('aria-hidden', 'true');
    }
  }

  function releaseIsolate(el) {
    const prev = isolated.get(el);
    if (!prev) return;
    isolated.delete(el);
    if (!el.isConnected) return;
    if (SUPPORTS_INERT) {
      el.inert = prev.hadInert;
    } else if (prev.prevAriaHidden === null) {
      el.removeAttribute('aria-hidden');
    } else {
      el.setAttribute('aria-hidden', prev.prevAriaHidden);
    }
  }

  function syncInert() {
    // Find top-most modal dialog in the LIFO stack
    let modalIdx = -1;
    for (let i = stack.length - 1; i >= 0; i--) {
      if (stack[i].kind === 'dialog') { modalIdx = i; break; }
    }
    if (modalIdx === -1) {
      for (const el of [...isolated.keys()]) releaseIsolate(el);
      return;
    }

    // Keep the top-most modal, any overlays above it (e.g. #cpop over #mapview), and any explicitly kept elements active
    const allowed = new Set();
    for (let i = modalIdx; i < stack.length; i++) {
      const entry = stack[i];
      if (entry.el && entry.el.isConnected) allowed.add(entry.el);
      if (entry.dialogEl && entry.dialogEl.isConnected) allowed.add(entry.dialogEl);
      const extra = typeof entry.keepActive === 'function' ? entry.keepActive() : entry.keepActive;
      if (Array.isArray(extra)) {
        for (const n of extra) if (n && n.isConnected) allowed.add(n);
      }
    }

    // Collect ancestors of all allowed elements up to document.body
    const ancestors = new Set([document.body]);
    for (const node of allowed) {
      let p = node.parentElement;
      while (p && p !== document.body && p !== document.documentElement) {
        ancestors.add(p);
        p = p.parentElement;
      }
    }

    const shouldIsolate = new Set();
    const walk = (parent) => {
      for (const child of parent.children) {
        if (SKIP_TAGS.has(child.tagName)) continue;
        if (allowed.has(child)) continue;
        if (ancestors.has(child)) {
          walk(child);
        } else {
          shouldIsolate.add(child);
        }
      }
    };
    if (document.body) walk(document.body);

    // Release elements that no longer need to be isolated
    for (const el of [...isolated.keys()]) {
      if (!shouldIsolate.has(el)) releaseIsolate(el);
    }
    // Apply isolation to new background siblings
    for (const el of shouldIsolate) {
      applyIsolate(el);
    }
  }

  function ensureListeners() {
    if (stack.length && !listening) {
      document.addEventListener('keydown', onKeyDown, true);
      listening = true;
    } else if (!stack.length && listening) {
      document.removeEventListener('keydown', onKeyDown, true);
      listening = false;
    }
  }

  function getMenuItems(entry) {
    const sel = entry.itemSelector || '[role="menuitemradio"], [role="menuitem"], [role="menuitemcheckbox"], button:not([disabled])';
    return [...entry.el.querySelectorAll(sel)].filter((el) => !el.disabled && isVisible(el));
  }

  function setRovingTabIndex(items, activeEl) {
    for (const item of items) {
      item.setAttribute('tabindex', item === activeEl ? '0' : '-1');
    }
  }

  function topModal() {
    for (let i = stack.length - 1; i >= 0; i--) {
      if (stack[i].kind === 'dialog') return stack[i];
    }
    return null;
  }

  function dismissEntry(entry, opts) {
    const idx = stack.indexOf(entry);
    if (idx === -1) return;
    if (entry.closing) return;
    entry.closing = true;
    const wasTop = idx === stack.length - 1;
    stack.splice(idx, 1);
    syncInert();
    ensureListeners();
    if (typeof entry.onClose === 'function') {
      try { entry.onClose(); } catch { /* ignore */ }
    }
    const shouldRestore = (!opts || opts.restoreFocus !== false) && entry.restoreFocus !== false && wasTop;
    if (shouldRestore) {
      restoreFocus(entry.trigger, entry.fallback);
    }
  }

  function onKeyDown(e) {
    if (!stack.length) return;
    const top = stack[stack.length - 1];

    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      dismissEntry(top);
      return;
    }

    if (top.kind === 'menu') {
      const items = getMenuItems(top);
      if (e.key === 'Tab') {
        e.preventDefault();
        e.stopPropagation();
        dismissEntry(top);
        return;
      }
      if (!items.length) return;
      const curIdx = items.indexOf(document.activeElement);
      let nextIdx = -1;
      if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
        nextIdx = curIdx < 0 ? 0 : (curIdx + 1) % items.length;
      } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
        nextIdx = curIdx < 0 ? items.length - 1 : (curIdx - 1 + items.length) % items.length;
      } else if (e.key === 'Home') {
        nextIdx = 0;
      } else if (e.key === 'End') {
        nextIdx = items.length - 1;
      }
      if (nextIdx !== -1) {
        e.preventDefault();
        e.stopPropagation();
        setRovingTabIndex(items, items[nextIdx]);
        focusEl(items[nextIdx], false);
      }
      return;
    }

    if (e.key === 'Tab') {
      const modal = topModal();
      if (!modal) return;
      const trap = modal.trapEl || modal.dialogEl || modal.el;
      const items = getFocusable(trap);
      if (!items.length) {
        e.preventDefault();
        focusEl(trap, true);
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement;
      if (!trap.contains(active)) {
        e.preventDefault();
        focusEl(e.shiftKey ? last : first, false);
      } else if (e.shiftKey) {
        if (active === first || active === trap) {
          e.preventDefault();
          focusEl(last, false);
        }
      } else if (active === last) {
        e.preventDefault();
        focusEl(first, false);
      }
    }
  }

  function openDialog(el, opts = {}) {
    if (!el) return null;
    const existingIdx = stack.findIndex((x) => x.el === el);
    if (existingIdx !== -1) {
      stack.splice(existingIdx, 1);
    }

    const dialogEl = opts.dialogEl || el;
    const trapEl = opts.trapEl || dialogEl;

    // Enforce modal dialog ARIA semantics (WCAG 2.2 SC 4.1.2, ARIA14, ARIA16)
    dialogEl.setAttribute('role', 'dialog');
    dialogEl.setAttribute('aria-modal', 'true');
    if (opts.labelledBy) {
      dialogEl.setAttribute('aria-labelledby', opts.labelledBy);
    } else if (opts.label) {
      dialogEl.setAttribute('aria-label', opts.label);
    } else if (!dialogEl.getAttribute('aria-labelledby') && !dialogEl.getAttribute('aria-label')) {
      dialogEl.setAttribute('aria-label', '对话框');
    }

    const entry = {
      kind: 'dialog',
      el,
      dialogEl,
      trapEl,
      trigger: opts.trigger !== undefined ? opts.trigger : document.activeElement,
      fallback: opts.fallback || null,
      onClose: opts.onClose || null,
      keepActive: opts.keepActive || null,
      restoreFocus: opts.restoreFocus !== false,
      closing: false,
    };

    stack.push(entry);
    syncInert();
    ensureListeners();

    // Move focus inside the dialog
    const target = resolveTarget(opts.initialFocus, trapEl);
    if (!focusEl(target, true)) {
      const focusables = getFocusable(trapEl);
      if (focusables.length) {
        focusEl(focusables[0], false);
      } else {
        focusEl(dialogEl, true);
      }
    }

    return {
      el,
      close: (closeOpts) => closeDialog(el, closeOpts),
    };
  }

  function closeDialog(el, opts) {
    const entry = stack.find((x) => x.el === el && x.kind === 'dialog');
    if (!entry) {
      syncInert();
      ensureListeners();
      return;
    }
    dismissEntry(entry, opts);
  }

  function openMenu(menuEl, opts = {}) {
    if (!menuEl) return null;
    const existingIdx = stack.findIndex((x) => x.el === menuEl);
    if (existingIdx !== -1) {
      stack.splice(existingIdx, 1);
    }

    if (!menuEl.getAttribute('role')) {
      menuEl.setAttribute('role', 'menu');
    }

    const entry = {
      kind: 'menu',
      el: menuEl,
      dialogEl: menuEl,
      trapEl: menuEl,
      trigger: opts.trigger !== undefined ? opts.trigger : document.activeElement,
      fallback: opts.fallback || null,
      onClose: opts.onClose || null,
      itemSelector: opts.itemSelector || '[role="menuitemradio"], [role="menuitem"]',
      activeSelector: opts.activeSelector || '[aria-checked="true"]',
      restoreFocus: opts.restoreFocus !== false,
      closing: false,
    };

    stack.push(entry);
    syncInert();
    ensureListeners();

    const items = getMenuItems(entry);
    if (items.length) {
      const active = (entry.activeSelector && menuEl.querySelector(entry.activeSelector)) || items[0];
      const initial = items.includes(active) ? active : items[0];
      setRovingTabIndex(items, initial);
      focusEl(initial, false);
    } else {
      focusEl(menuEl, true);
    }

    return {
      el: menuEl,
      close: (closeOpts) => closeMenu(menuEl, closeOpts),
    };
  }

  function closeMenu(menuEl, opts) {
    const entry = stack.find((x) => x.el === menuEl && x.kind === 'menu');
    if (!entry) {
      syncInert();
      ensureListeners();
      return;
    }
    dismissEntry(entry, opts);
  }

  function isOpen(el) {
    return stack.some((x) => x.el === el);
  }

  function top() {
    return stack.length ? stack[stack.length - 1] : null;
  }

  // ---------- Consolidated Guided Tour (vlTour / vlTourDone) ----------
  let tourCur = null;

  function stopTour(key) {
    if (!tourCur) return;
    const c = tourCur;
    tourCur = null;
    try { localStorage.setItem(key, '1'); } catch { /* 隐私模式 */ }
    window.removeEventListener('resize', c.place, true);
    window.removeEventListener('scroll', c.place, true);
    document.querySelectorAll('.vt-show').forEach((n) => n.classList.remove('vt-show'));
    closeDialog(c.tip);
    c.nodes.forEach((n) => n.remove());
  }

  // steps: [{ sel, text, show }]，找不到或看不见的那步自动跳过
  function tour(steps, key) {
    if (tourCur) return;
    const trigger = document.activeElement;
    const ok = (el) => el && el.getClientRects().length && !el.closest('[hidden]');
    const list = steps
      .map((s) => Object.assign({}, s, { el: [].concat(s.sel).map((q) => [...document.querySelectorAll(q)].find(ok)).find(Boolean) }))
      .filter((s) => s.el);
    if (!list.length) return;

    const block = document.createElement('div');
    block.className = 'vt-block';
    block.setAttribute('aria-hidden', 'true');
    const hole = document.createElement('div');
    hole.className = 'vt-hole';
    hole.setAttribute('aria-hidden', 'true');
    const tip = document.createElement('div');
    tip.className = 'vt-tip';
    tip.setAttribute('role', 'dialog');
    tip.setAttribute('aria-modal', 'true');
    tip.setAttribute('aria-label', '使用教程');
    tip.setAttribute('aria-describedby', 'vt-desc');
    document.body.append(block, hole, tip);

    let i = 0;
    const place = () => {
      const s = list[i];
      if (!s) return;
      const r = s.el.getBoundingClientRect();
      const pad = 6;
      Object.assign(hole.style, {
        top: r.top - pad + 'px',
        left: r.left - pad + 'px',
        width: r.width + pad * 2 + 'px',
        height: r.height + pad * 2 + 'px',
      });
      const vw = innerWidth, vh = innerHeight, tw = tip.offsetWidth, th = tip.offsetHeight;
      let top = r.bottom + pad + 10;
      if (top + th > vh - 10) top = r.top - pad - 10 - th;
      if (top < 10) top = Math.max(10, Math.min(vh - th - 10, r.top + 20));
      const left = Math.max(12, Math.min(vw - tw - 12, r.left + r.width / 2 - tw / 2));
      tip.style.top = top + 'px';
      tip.style.left = left + 'px';
    };

    const show = () => {
      const s = list[i];
      document.querySelectorAll('.vt-show').forEach((n) => n.classList.remove('vt-show'));
      if (s.show) s.el.classList.add('vt-show');
      const last = i === list.length - 1;
      tip.innerHTML = '<p id="vt-desc"></p><div class="vt-row"><span class="vt-n">' + (i + 1) + ' / ' + list.length + '</span>' +
        (last ? '' : '<button type="button" class="vt-skip">跳过</button>') +
        '<button type="button" class="vt-next">' + (last ? '知道了' : '下一步') + '</button></div>';
      tip.querySelector('#vt-desc').textContent = s.text;
      tip.querySelector('.vt-next').onclick = () => { if (last) stopTour(key); else { i++; show(); } };
      const sk = tip.querySelector('.vt-skip');
      if (sk) sk.onclick = () => stopTour(key);
      s.el.scrollIntoView({ block: 'center', inline: 'nearest' });
      place();
      setTimeout(place, 350);
      tip.querySelector('.vt-next').focus({ preventScroll: true });
    };

    tourCur = { nodes: [block, hole, tip], tip, place };
    window.addEventListener('resize', place, true);
    window.addEventListener('scroll', place, true);

    openDialog(tip, {
      label: '使用教程',
      trigger,
      fallback: '#btn-tour',
      keepActive: [block, hole],
      initialFocus: () => tip.querySelector('.vt-next'),
      onClose: () => stopTour(key),
    });
    show();
  }

  function tourDone(key) {
    try { return localStorage.getItem(key) === '1'; } catch { return true; }
  }

  window.VLOverlay = {
    openDialog,
    closeDialog,
    openMenu,
    closeMenu,
    restoreFocus,
    isOpen,
    top,
    tour,
    tourDone,
  };
  window.vlTour = tour;
  window.vlTourDone = tourDone;
})();
