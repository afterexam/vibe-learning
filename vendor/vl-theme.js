(function () {
  'use strict';
  const KEY = 'vl-theme';
  const root = document.documentElement;
  const mql = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  const system = () => (mql && mql.matches ? 'dark' : 'light');
  const valid = (v) => (v === 'dark' || v === 'light' ? v : '');

  function saved() {
    try { return valid(localStorage.getItem(KEY)); } catch { return ''; }
  }
  function save(v) {
    try { if (v) localStorage.setItem(KEY, v); else localStorage.removeItem(KEY); } catch { return false; }
    return true;
  }

  const current = () => valid(root.getAttribute('data-theme')) || system();

  function label() {
    const dark = current() === 'dark';
    const text = dark ? '切换到浅色' : '切换到暗色';
    document.querySelectorAll('[data-theme-toggle]').forEach((b) => {
      b.title = text;
      b.setAttribute('aria-label', text);
      b.setAttribute('aria-pressed', String(dark));
    });
  }

  function apply(choice) {
    const before = current();
    if (choice) root.setAttribute('data-theme', choice);
    else root.removeAttribute('data-theme');
    label();
    if (current() !== before) window.dispatchEvent(new Event('vl-theme-change'));
  }

  function set(theme) {
    const next = valid(theme);
    const choice = next === system() ? '' : next;
    save(choice);
    apply(choice);
  }

  apply(saved());

  if (mql && mql.addEventListener) mql.addEventListener('change', label);
  window.addEventListener('storage', (e) => { if (e.key === KEY || e.key === null) apply(saved()); });
  window.addEventListener('pageshow', (e) => { if (e.persisted) apply(saved()); });
  document.addEventListener('click', (e) => {
    if (e.target.closest && e.target.closest('[data-theme-toggle]')) set(current() === 'dark' ? 'light' : 'dark');
  });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', label);
  else label();

  window.VLTheme = { current, set };
})();
