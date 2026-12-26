export const FAKE_REDUCED_MOTION = `(() => {
  const real = window.matchMedia.bind(window);
  const subs = new Set();
  let on = false;
  const q = { get matches() { return on; }, media: '(prefers-reduced-motion: reduce)', addEventListener: (t, f) => subs.add(f), removeEventListener: (t, f) => subs.delete(f) };
  window.matchMedia = (s) => (/prefers-reduced-motion/.test(s) ? q : real(s));
  window.__reduceMotion = (v) => { on = v; subs.forEach((f) => f({ matches: v })); };
})();`;
