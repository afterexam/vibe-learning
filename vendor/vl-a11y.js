// Vibe Learning 共享无障碍脚本：回答模式选择器的 ARIA 状态与键盘交互（首页与学习页共用）
(() => {
  'use strict';

  function initModeSelector(cfg) {
    const { root, button, menu, onSelect, onCustomSetup } = cfg || {};
    if (!root || !button || !menu) return null;

    const options = () => [...menu.querySelectorAll('[role="option"]')].filter((el) => !el.hidden);
    const isOpen = () => !menu.hidden && root.classList.contains('open');

    function focusOption(target) {
      const opts = options();
      if (!opts.length) return;
      let el = null;
      if (target === 'first') el = opts[0];
      else if (target === 'last') el = opts[opts.length - 1];
      else el = opts.find((o) => o.getAttribute('aria-selected') === 'true') || opts[0];
      if (el) el.focus({ preventScroll: true });
    }

    function open(focusTarget) {
      root.classList.add('open');
      menu.hidden = false;
      button.setAttribute('aria-expanded', 'true');
      focusOption(focusTarget);
    }

    function close(restoreFocus) {
      if (!isOpen()) return;
      root.classList.remove('open');
      menu.hidden = true;
      button.setAttribute('aria-expanded', 'false');
      if (restoreFocus && button.isConnected) button.focus({ preventScroll: true });
    }

    function sync(activeMode, visibleModes, label) {
      const list = Array.isArray(visibleModes) ? visibleModes : [];
      menu.querySelectorAll('.modesel-opt[data-mode]').forEach((b) => {
        const on = b.dataset.mode === activeMode;
        b.classList.toggle('on', on);
        b.setAttribute('aria-selected', on ? 'true' : 'false');
        b.hidden = !list.includes(b.dataset.mode);
      });
      if (label != null) button.setAttribute('aria-label', '回答模式：' + label);
      const foot = menu.querySelector('.modesel-foot');
      const su = menu.querySelector('[data-act="custom-setup"]');
      if (foot && su) foot.hidden = !!su.hidden;
    }

    function activateItem(b) {
      if (!b) return;
      if (b.dataset.act === 'custom-setup') {
        close(false);
        if (onCustomSetup) onCustomSetup();
        return;
      }
      if (b.dataset.mode) {
        close(true);
        if (onSelect) onSelect(b.dataset.mode);
      }
    }

    button.addEventListener('click', (e) => {
      e.stopPropagation();
      if (isOpen()) close(false);
      else open('selected');
    });

    button.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (!isOpen()) open('first');
        else focusOption('first');
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (!isOpen()) open('last');
        else focusOption('last');
      }
    });

    menu.addEventListener('click', (e) => {
      const b = e.target.closest('.modesel-opt');
      if (b) activateItem(b);
    });

    menu.addEventListener('keydown', (e) => {
      const opts = options();
      const idx = opts.indexOf(document.activeElement);
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (opts.length) opts[(idx + 1) % opts.length].focus({ preventScroll: true });
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (opts.length) opts[(idx <= 0 ? opts.length : idx) - 1].focus({ preventScroll: true });
      } else if (e.key === 'Home') {
        e.preventDefault();
        if (opts.length) opts[0].focus({ preventScroll: true });
      } else if (e.key === 'End') {
        e.preventDefault();
        if (opts.length) opts[opts.length - 1].focus({ preventScroll: true });
      } else if (e.key === 'Enter' || e.key === ' ') {
        const b = document.activeElement && document.activeElement.closest && document.activeElement.closest('.modesel-opt');
        if (b && menu.contains(b)) {
          e.preventDefault();
          activateItem(b);
        }
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        close(true);
      }
    });

    root.addEventListener('focusout', (e) => {
      if (isOpen() && e.relatedTarget && !root.contains(e.relatedTarget)) close(false);
    });

    document.addEventListener('click', (e) => {
      if (isOpen() && !root.contains(e.target)) close(false);
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !e.defaultPrevented && !(window.VLOverlay && window.VLOverlay.top()) && isOpen()) {
        e.preventDefault();
        close(true);
      }
    });

    return { open, close, isOpen, sync };
  }

  window.VLA11y = { initModeSelector };
})();
