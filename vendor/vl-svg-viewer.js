// Vibe Learning 共享原生 SVG 全屏缩放灯箱与横向滚动提示。
// 首页（home.html）和学习页（template.html）共同从 /_vendor/vl-svg-viewer.js 加载。
(() => {
  'use strict';

  const MIN_SCALE = 0.5;
  const MAX_SCALE = 4;
  const ZOOM_STEP = 1.25;
  const TAP_MOVE_LIMIT = 8;
  const DOUBLE_TAP_MS = 300;
  const DOUBLE_TAP_DIST = 28;
  const OVERFLOW_EPS = 2;

  let seq = 0;
  let modalEl = null;
  let dialogEl = null;
  let titleEl = null;
  let stageEl = null;
  let canvasEl = null;
  let pctEl = null;
  let btnOut = null;
  let btnIn = null;
  let btnReset = null;
  let btnClose = null;
  let stepCtrlsEl = null;
  let btnPrevStep = null;
  let stepIndEl = null;
  let btnNextStep = null;
  let capEl = null;
  let capLabelEl = null;
  let btnToggleCap = null;
  let capBodyEl = null;

  let state = null;
  let resizeObs = null;
  let themeBound = false;
  let globalResizeBound = false;
  const observedDws = new WeakSet();
  const dwScrollBound = new WeakSet();
  const dwTapBound = new WeakSet();

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  function rewriteCloneIds(svg, prefix) {
    if (window.VLSvg && typeof window.VLSvg.rewriteSvgIds === 'function') {
      window.VLSvg.rewriteSvgIds(svg, prefix);
      return;
    }
    const map = {};
    svg.querySelectorAll('[id]').forEach((el) => {
      map[el.id] = prefix + el.id;
      el.id = prefix + el.id;
    });
    if (!Object.keys(map).length) return;
    const fix = (v) => v
      .replace(/url\(\s*['"]?#([^'")\s]+)['"]?\s*\)/g, (m, id) => (map[id] ? 'url(#' + map[id] + ')' : m))
      .replace(/^#(.+)$/, (m, id) => (map[id] ? '#' + map[id] : m));
    svg.querySelectorAll('*').forEach((el) => {
      for (const a of [...el.attributes]) {
        const v = fix(a.value);
        if (v !== a.value) el.setAttribute(a.name, v);
      }
    });
  }

  function getSvgTitle(svg) {
    if (!svg) return '查看原图';
    const fig = svg.closest('.view-fig');
    if (fig) {
      const vt = fig.querySelector(':scope > .vt');
      if (vt && vt.textContent.trim()) return vt.textContent.trim();
      const al = fig.getAttribute('aria-label');
      if (al && al.trim()) return al.trim();
    }
    const model = svg.closest('.model');
    if (model) {
      const b = model.querySelector('b');
      if (b && b.textContent.trim()) return b.textContent.trim();
      const ti = model.getAttribute('title');
      if (ti && ti.trim()) return ti.trim();
    }
    const t = svg.querySelector(':scope > title');
    if (t && t.textContent.trim()) return t.textContent.trim();
    const aria = svg.getAttribute('aria-label');
    if (aria && aria.trim()) return aria.trim();
    return '查看原图';
  }

  function parseViewBox(svg) {
    if (window.VLSvg && typeof window.VLSvg.parseViewBox === 'function') {
      return window.VLSvg.parseViewBox(svg);
    }
    const raw = (svg.getAttribute('viewBox') || '').trim().split(/[\s,]+/).map(Number);
    if (raw.length === 4 && raw.every((n) => Number.isFinite(n)) && raw[2] > 0 && raw[3] > 0) return raw;
    return null;
  }

  function updateOverflowFor(dw) {
    if (!dw || !dw.isConnected) return;
    const svg = dw.querySelector(':scope > svg');
    const hint = findHintFor(dw);
    if (!svg || dw.closest('.card:not(.on)')) {
      dw.classList.remove('vl-dw-overflow', 'vl-dw-can-left', 'vl-dw-can-right');
      if (hint) hint.hidden = true;
      return;
    }
    const overflow = dw.scrollWidth - dw.clientWidth > OVERFLOW_EPS;
    const canLeft = overflow && dw.scrollLeft > OVERFLOW_EPS;
    const canRight = overflow && (dw.scrollLeft + dw.clientWidth < dw.scrollWidth - OVERFLOW_EPS);
    dw.classList.toggle('vl-dw-overflow', overflow);
    dw.classList.toggle('vl-dw-can-left', canLeft);
    dw.classList.toggle('vl-dw-can-right', canRight);
    if (hint) hint.hidden = !overflow;
  }

  function findHintFor(dw) {
    const next = dw.nextElementSibling;
    if (next && next.classList.contains('vl-dw-hint')) return next;
    return null;
  }

  function ensureHint(dw) {
    let hint = findHintFor(dw);
    if (hint) return hint;
    hint = document.createElement('div');
    hint.className = 'vl-dw-hint';
    hint.setAttribute('aria-hidden', 'true');
    hint.setAttribute('data-vl-ui', '1');
    hint.hidden = true;
    hint.textContent = '左右滑动看全图';
    dw.insertAdjacentElement('afterend', hint);
    return hint;
  }

  function createZoomButton(svg) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'vl-svg-zoom-btn';
    btn.setAttribute('data-svg-zoom', '1');
    btn.setAttribute('data-vl-ui', '1');
    btn.setAttribute('aria-label', '看大图');
    btn.setAttribute('title', '看大图');
    btn.innerHTML = '<span class="vl-svg-zoom-ico" aria-hidden="true">⤢</span><span>看大图</span>';
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const targetSvg = btn._vlTargetSvg && btn._vlTargetSvg.isConnected ? btn._vlTargetSvg : svg;
      if (targetSvg) open(targetSvg, { trigger: btn });
    });
    btn._vlTargetSvg = svg;
    return btn;
  }

  function bindDwTapToOpen(dw) {
    if (dwTapBound.has(dw)) return;
    if (dw.closest('a.model')) return;
    dwTapBound.add(dw);
    let down = null;
    dw.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      down = { x: e.clientX, y: e.clientY, t: Date.now() };
    });
    dw.addEventListener('click', (e) => {
      if (dw.closest('.card:not(.on)')) return;
      if (e.target.closest('button, a, tspan.hl, tspan.cm')) return;
      const sel = window.getSelection && window.getSelection();
      if (sel && !sel.isCollapsed) return;
      if (down) {
        const dist = Math.hypot(e.clientX - down.x, e.clientY - down.y);
        down = null;
        if (dist > TAP_MOVE_LIMIT) return;
      }
      const svg = dw.querySelector(':scope > svg');
      if (!svg) return;
      const wrap = dw.closest('.vl-dw-wrap');
      const trigger = (wrap && wrap.querySelector(':scope > .vl-svg-zoom-btn')) || svg;
      open(svg, { trigger });
    });
  }

  function ensureControlsFor(dw) {
    const svg = dw.querySelector(':scope > svg');
    if (!svg) return;

    ensureHint(dw);

    const modelLink = dw.closest('a.model');
    if (modelLink) {
      // 首页思维模型卡片：按钮挂在 .mw 下作为 <a> 的兄弟元素，避免 <a> 内嵌套 <button>
      const mw = modelLink.closest('.mw');
      if (mw) {
        mw.classList.add('vl-svg-zoom-host');
        let btn = mw.querySelector(':scope > .vl-svg-zoom-btn');
        if (!btn) {
          btn = createZoomButton(svg);
          mw.appendChild(btn);
        } else {
          btn._vlTargetSvg = svg;
        }
      }
    } else {
      // 学习页图区：在 .dw 外包一层轻量定位壳 .vl-dw-wrap，不改变 .dw > svg 直系关系
      let wrap = dw.parentElement && dw.parentElement.classList.contains('vl-dw-wrap') ? dw.parentElement : null;
      if (!wrap && dw.parentNode) {
        wrap = document.createElement('div');
        wrap.className = 'vl-dw-wrap';
        dw.parentNode.insertBefore(wrap, dw);
        wrap.appendChild(dw);
        const hint = dw.nextElementSibling && dw.nextElementSibling.classList.contains('vl-dw-hint')
          ? dw.nextElementSibling
          : null;
        if (hint) wrap.appendChild(hint);
        else {
          const outsideHint = wrap.nextElementSibling && wrap.nextElementSibling.classList.contains('vl-dw-hint')
            ? wrap.nextElementSibling
            : null;
          if (outsideHint) wrap.appendChild(outsideHint);
        }
      }
      if (wrap) {
        let btn = wrap.querySelector(':scope > .vl-svg-zoom-btn');
        if (!btn) {
          btn = createZoomButton(svg);
          wrap.appendChild(btn);
        } else {
          btn._vlTargetSvg = svg;
        }
      }
      bindDwTapToOpen(dw);
    }

    if (!dwScrollBound.has(dw)) {
      dwScrollBound.add(dw);
      dw.addEventListener('scroll', () => updateOverflowFor(dw), { passive: true });
    }
    if (!observedDws.has(dw) && typeof ResizeObserver === 'function') {
      if (!resizeObs) {
        resizeObs = new ResizeObserver((entries) => {
          for (const entry of entries) {
            if (entry.target && entry.target.classList && entry.target.classList.contains('dw')) {
              updateOverflowFor(entry.target);
            }
          }
        });
      }
      observedDws.add(dw);
      resizeObs.observe(dw);
    }
    updateOverflowFor(dw);
  }

  function ensureGlobalResize() {
    if (globalResizeBound) return;
    globalResizeBound = true;
    window.addEventListener('resize', () => {
      refreshOverflow(document);
      if (state) fitBaseSize();
    }, { passive: true });
  }

  function ensureThemeSync() {
    if (themeBound) return;
    themeBound = true;
    const onTheme = () => {
      if (!state || !state.svg) return;
      if (window.VLSvg && typeof window.VLSvg.guardDarkContrastBatch === 'function') {
        window.VLSvg.guardDarkContrastBatch([state.svg], { recheck: true });
      }
    };
    window.addEventListener('vl-theme-change', onTheme);
    if (window.matchMedia) {
      try {
        const mql = window.matchMedia('(prefers-color-scheme: dark)');
        if (typeof mql.addEventListener === 'function') mql.addEventListener('change', onTheme);
        else if (typeof mql.addListener === 'function') mql.addListener(onTheme);
      } catch { /* ignore */ }
    }
  }

  // ---------- 全屏缩放查看器 DOM 与交互 ----------
  function applyTransform() {
    if (!state || !canvasEl) return;
    canvasEl.style.transform =
      'translate3d(' + state.tx.toFixed(2) + 'px, ' + state.ty.toFixed(2) + 'px, 0) scale(' + state.scale.toFixed(4) + ')';
    const pct = Math.round(state.scale * 100) + '%';
    if (pctEl) pctEl.textContent = pct;
    if (btnOut) btnOut.disabled = state.scale <= MIN_SCALE + 0.001;
    if (btnIn) btnIn.disabled = state.scale >= MAX_SCALE - 0.001;
    if (stageEl) stageEl.classList.toggle('is-zoomed', state.scale > 1.01);
  }

  function fitBaseSize() {
    if (!state || !state.svg || !stageEl) return;
    const rect = stageEl.getBoundingClientRect();
    const padX = 24;
    const padY = 24;
    const availW = Math.max(120, rect.width - padX * 2);
    const availH = Math.max(120, rect.height - padY * 2);
    const vb = parseViewBox(state.svg);
    if (vb) {
      const ratio = vb[2] / vb[3];
      let w = availW;
      let h = w / ratio;
      if (h > availH) {
        h = availH;
        w = h * ratio;
      }
      state.svg.style.width = Math.round(w) + 'px';
      state.svg.style.height = Math.round(h) + 'px';
    } else {
      state.svg.style.width = Math.round(availW) + 'px';
      state.svg.style.height = 'auto';
    }
  }

  function setScaleAround(nextScale, clientX, clientY) {
    if (!state || !stageEl) return;
    const clamped = clamp(nextScale, MIN_SCALE, MAX_SCALE);
    const ratio = clamped / state.scale;
    if (!Number.isFinite(ratio)) return;
    if (typeof clientX === 'number' && typeof clientY === 'number') {
      const rect = stageEl.getBoundingClientRect();
      const cx = clientX - (rect.left + rect.width / 2);
      const cy = clientY - (rect.top + rect.height / 2);
      state.tx = cx - (cx - state.tx) * ratio;
      state.ty = cy - (cy - state.ty) * ratio;
    }
    state.scale = clamped;
    applyTransform();
  }

  function resetView() {
    if (!state) return;
    state.scale = 1;
    state.tx = 0;
    state.ty = 0;
    applyTransform();
  }

  function prepareClone(svg) {
    const clone = svg.cloneNode(true);
    clone.removeAttribute('data-fixed');
    clone.removeAttribute('width');
    clone.removeAttribute('height');
    clone.style.removeProperty('max-width');
    clone.style.removeProperty('min-width');
    clone.style.removeProperty('max-height');
    clone.style.removeProperty('--vl-svg-min-w');
    clone.classList.add('vl-svg-stage-svg');
    const prefix = 'vlv' + (++seq) + '-';
    rewriteCloneIds(clone, prefix);
    return clone;
  }

  function getStepperInfo(st) {
    const frames = [...st.querySelectorAll('.st-frame')];
    const total = frames.length;
    const rawIdx = frames.findIndex((f) => f.classList.contains('on'));
    return {
      st,
      frames,
      total,
      index: rawIdx >= 0 ? rawIdx : 0,
      isLayer: st.classList.contains('layer'),
    };
  }

  function getActiveStepSvg(st) {
    if (!st) return null;
    if (st.classList.contains('layer')) return st.querySelector('.st-pic .dw > svg');
    return st.querySelector('.st-frame.on .dw > svg');
  }

  function cloneCaptionContent(srcCap) {
    const frag = document.createDocumentFragment();
    for (const node of srcCap.childNodes) {
      const clone = node.cloneNode(true);
      if (clone.nodeType === 1) {
        if (clone.hasAttribute('id')) clone.removeAttribute('id');
        clone.querySelectorAll('[id]').forEach((el) => el.removeAttribute('id'));
      }
      frag.appendChild(clone);
    }
    return frag;
  }

  function setCaptionCollapsed(collapsed, opts) {
    if (!capEl || !btnToggleCap) return;
    const isCollapsed = !!collapsed;
    if (state) state.capCollapsed = isCollapsed;
    capEl.classList.toggle('is-collapsed', isCollapsed);
    btnToggleCap.setAttribute('aria-expanded', isCollapsed ? 'false' : 'true');
    btnToggleCap.textContent = isCollapsed ? '展开说明' : '收起说明';
    if (!opts || !opts.skipFit) {
      fitBaseSize();
    }
  }

  function syncStepCaption(opts) {
    if (!capEl || !capBodyEl) return false;
    const wasHidden = capEl.hidden;
    const st = state && (state.stepper || (state.sourceSvg && state.sourceSvg.closest('.st')));
    if (!st || !st.isConnected) {
      capEl.hidden = true;
      capBodyEl.innerHTML = '';
      capBodyEl.scrollTop = 0;
      if (state) {
        state.capFrame = null;
        state.capHtml = '';
      }
      return wasHidden !== capEl.hidden;
    }

    const info = getStepperInfo(st);
    const activeFrame = info.frames[info.index] || st.querySelector('.st-frame.on');
    const srcCap = activeFrame ? activeFrame.querySelector('.st-cap') : null;
    const hasContent = !!(srcCap && (srcCap.textContent.trim() || srcCap.querySelector('svg, img, .katex, math, table, pre')));

    if (!hasContent) {
      capEl.hidden = true;
      capBodyEl.innerHTML = '';
      capBodyEl.scrollTop = 0;
      if (state) {
        state.capFrame = null;
        state.capHtml = '';
      }
      return wasHidden !== capEl.hidden;
    }

    if (capLabelEl) {
      capLabelEl.textContent = info.total > 1
        ? '步骤说明 · ' + (info.index + 1) + ' / ' + info.total
        : '步骤说明';
    }

    const srcHtml = srcCap.innerHTML;
    const changed = !state || state.capFrame !== activeFrame || state.capHtml !== srcHtml;
    if (changed) {
      capBodyEl.innerHTML = '';
      capBodyEl.appendChild(cloneCaptionContent(srcCap));
      if (state) {
        state.capFrame = activeFrame;
        state.capHtml = srcHtml;
      }
    }
    if ((opts && opts.resetScroll) || changed) {
      capBodyEl.scrollTop = 0;
    }
    capEl.hidden = false;
    return wasHidden !== capEl.hidden;
  }

  function syncStepUi() {
    if (!stepCtrlsEl) return;
    if (!state || !state.stepper || !state.stepper.isConnected) {
      stepCtrlsEl.hidden = true;
      return;
    }
    const info = getStepperInfo(state.stepper);
    if (info.total <= 1) {
      stepCtrlsEl.hidden = true;
      return;
    }
    stepCtrlsEl.hidden = false;
    if (stepIndEl) stepIndEl.textContent = (info.index + 1) + ' / ' + info.total;
    const prevOff = info.index <= 0;
    const nextOff = info.index >= info.total - 1;
    if (prevOff && document.activeElement === btnPrevStep && btnNextStep && !nextOff) {
      btnNextStep.focus({ preventScroll: true });
    } else if (nextOff && document.activeElement === btnNextStep && btnPrevStep && !prevOff) {
      btnPrevStep.focus({ preventScroll: true });
    }
    if (btnPrevStep) btnPrevStep.disabled = prevOff;
    if (btnNextStep) btnNextStep.disabled = nextOff;
  }

  function syncStepClassesFromSource(sourceSvg, cloneSvg) {
    if (!sourceSvg || !cloneSvg) return false;
    const sel = '[data-step], [data-say], [data-focus], [data-anim], [data-motion], .st-draw';
    const srcNodes = sourceSvg.querySelectorAll(sel);
    const dstNodes = cloneSvg.querySelectorAll(sel);
    if (srcNodes.length !== dstNodes.length) return false;
    const clsList = ['st-off', 'st-said', 'st-dim', 'st-focus', 'st-pulse-on'];
    for (let i = 0; i < srcNodes.length; i++) {
      for (const c of clsList) {
        dstNodes[i].classList.toggle(c, srcNodes[i].classList.contains(c));
      }
      if (srcNodes[i].hasAttribute('data-st-covered')) {
        dstNodes[i].setAttribute('data-st-covered', srcNodes[i].getAttribute('data-st-covered'));
      } else {
        dstNodes[i].removeAttribute('data-st-covered');
      }
    }
    const nextVb = sourceSvg.getAttribute('viewBox');
    if (nextVb && nextVb !== cloneSvg.getAttribute('viewBox')) {
      cloneSvg.setAttribute('viewBox', nextVb);
      fitBaseSize();
      applyTransform();
    }
    return true;
  }

  function stepInModal(delta) {
    if (!state || !state.stepper || !state.stepper.isConnected) return false;
    const st = state.stepper;
    const dir = delta < 0 ? '-1' : '1';
    const btn = st.querySelector('[data-stmove="' + dir + '"]');
    if (!btn || btn.disabled || btn.getAttribute('aria-disabled') === 'true') {
      syncStepUi();
      return false;
    }
    btn.click();
    syncStepCaption({ resetScroll: true });
    const activeSvg = getActiveStepSvg(st);
    if (activeSvg) {
      const clone = prepareClone(activeSvg);
      canvasEl.innerHTML = '';
      canvasEl.appendChild(clone);
      canvasEl.classList.toggle('st-pic', !!activeSvg.closest('.st-pic'));
      state.svg = clone;
      state.sourceSvg = activeSvg;
      fitBaseSize();
      applyTransform();

      const mySeq = ++state.stepSeq;
      requestAnimationFrame(() => {
        if (!state || state.stepSeq !== mySeq || state.stepper !== st || !st.isConnected) return;
        const capChanged = syncStepCaption({ resetScroll: false });
        const latestSvg = getActiveStepSvg(st);
        if (!latestSvg) {
          if (capChanged) fitBaseSize();
          syncStepUi();
          return;
        }
        if (latestSvg !== state.sourceSvg || !syncStepClassesFromSource(latestSvg, state.svg)) {
          const refreshed = prepareClone(latestSvg);
          canvasEl.innerHTML = '';
          canvasEl.appendChild(refreshed);
          canvasEl.classList.toggle('st-pic', !!latestSvg.closest('.st-pic'));
          state.svg = refreshed;
          state.sourceSvg = latestSvg;
          fitBaseSize();
          applyTransform();
        } else if (capChanged) {
          fitBaseSize();
        }
        syncStepUi();
      });
    }
    syncStepUi();
    return true;
  }

  function ensureModal() {
    if (modalEl) return;
    modalEl = document.createElement('div');
    modalEl.className = 'vl-svg-modal';
    modalEl.id = 'vl-svg-modal';
    modalEl.hidden = true;
    modalEl.innerHTML =
      '<div class="vl-svg-dialog" role="dialog" aria-modal="true" aria-labelledby="vl-svg-modal-title">' +
        '<div class="vl-svg-bar">' +
          '<b class="vl-svg-title" id="vl-svg-modal-title">查看原图</b>' +
          '<div class="vl-svg-ctrls" role="toolbar" aria-label="缩放控制">' +
            '<div class="vl-svg-step-ctrls" data-role="step-ctrls" hidden>' +
              '<button type="button" class="vl-svg-btn" data-act="prev-step" aria-label="上一步">上一步</button>' +
              '<span class="vl-svg-step-ind" data-role="step-ind" aria-live="polite">1 / 1</span>' +
              '<button type="button" class="vl-svg-btn" data-act="next-step" aria-label="下一步">下一步</button>' +
            '</div>' +
            '<button type="button" class="vl-svg-btn" data-act="out" aria-label="缩小">缩小</button>' +
            '<button type="button" class="vl-svg-btn vl-svg-pct" data-act="reset-pct" aria-label="当前缩放比例，点击还原为 100%">100%</button>' +
            '<button type="button" class="vl-svg-btn" data-act="in" aria-label="放大">放大</button>' +
            '<button type="button" class="vl-svg-btn" data-act="reset" aria-label="还原">还原</button>' +
            '<button type="button" class="vl-svg-btn vl-svg-close" data-act="close" aria-label="关闭">关闭</button>' +
          '</div>' +
        '</div>' +
        '<div class="vl-svg-stage" tabindex="0" aria-label="图解预览区，支持双指捏合缩放、拖拽平移和双击还原">' +
          '<div class="vl-svg-stage-canvas"></div>' +
        '</div>' +
        '<section class="vl-svg-cap" data-role="step-cap" aria-label="步骤说明" hidden>' +
          '<div class="vl-svg-cap-head">' +
            '<span class="vl-svg-cap-label" data-role="step-cap-label">步骤说明</span>' +
            '<button type="button" class="vl-svg-btn vl-svg-cap-toggle" data-act="toggle-cap" aria-expanded="true" aria-controls="vl-svg-cap-body">收起说明</button>' +
          '</div>' +
          '<div class="vl-svg-cap-body md" id="vl-svg-cap-body" data-role="step-cap-body" aria-live="polite"></div>' +
        '</section>' +
      '</div>';
    document.body.appendChild(modalEl);

    dialogEl = modalEl.querySelector('.vl-svg-dialog');
    titleEl = modalEl.querySelector('#vl-svg-modal-title');
    stageEl = modalEl.querySelector('.vl-svg-stage');
    canvasEl = modalEl.querySelector('.vl-svg-stage-canvas');
    stepCtrlsEl = modalEl.querySelector('[data-role="step-ctrls"]');
    btnPrevStep = modalEl.querySelector('[data-act="prev-step"]');
    stepIndEl = modalEl.querySelector('[data-role="step-ind"]');
    btnNextStep = modalEl.querySelector('[data-act="next-step"]');
    btnOut = modalEl.querySelector('[data-act="out"]');
    pctEl = modalEl.querySelector('[data-act="reset-pct"]');
    btnIn = modalEl.querySelector('[data-act="in"]');
    btnReset = modalEl.querySelector('[data-act="reset"]');
    btnClose = modalEl.querySelector('[data-act="close"]');
    capEl = modalEl.querySelector('[data-role="step-cap"]');
    capLabelEl = modalEl.querySelector('[data-role="step-cap-label"]');
    btnToggleCap = modalEl.querySelector('[data-act="toggle-cap"]');
    capBodyEl = modalEl.querySelector('[data-role="step-cap-body"]');

    btnPrevStep.addEventListener('click', () => stepInModal(-1));
    btnNextStep.addEventListener('click', () => stepInModal(1));
    btnOut.addEventListener('click', () => state && setScaleAround(state.scale / ZOOM_STEP));
    btnIn.addEventListener('click', () => state && setScaleAround(state.scale * ZOOM_STEP));
    btnReset.addEventListener('click', () => resetView());
    pctEl.addEventListener('click', () => resetView());
    btnClose.addEventListener('click', () => close());
    btnToggleCap.addEventListener('click', () => state && setCaptionCollapsed(!state.capCollapsed));

    modalEl.addEventListener('click', (e) => {
      if (e.target === modalEl) close();
    });

    // 键盘快捷键：+ / - / 0 / 方向键平移 / PageUp·PageDown 切步（Esc 由 VLOverlay 统一处理）
    dialogEl.addEventListener('keydown', (e) => {
      if (!state) return;
      if (e.key === '+' || e.key === '=') {
        e.preventDefault();
        setScaleAround(state.scale * ZOOM_STEP);
      } else if (e.key === '-' || e.key === '_') {
        e.preventDefault();
        setScaleAround(state.scale / ZOOM_STEP);
      } else if (e.key === '0') {
        e.preventDefault();
        resetView();
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        state.tx += 40;
        applyTransform();
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        state.tx -= 40;
        applyTransform();
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        state.ty += 40;
        applyTransform();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        state.ty -= 40;
        applyTransform();
      } else if (e.key === 'PageUp' && state.stepper) {
        e.preventDefault();
        stepInModal(-1);
      } else if (e.key === 'PageDown' && state.stepper) {
        e.preventDefault();
        stepInModal(1);
      }
    });

    // 原生 Pointer Events：单指拖拽平移、双指捏合缩放、双击切换 1x/2x
    const pointers = new Map();
    let dragStart = null;
    let pinchStart = null;
    let lastTap = null;

    function beginPinch() {
      const pts = [...pointers.values()];
      if (pts.length < 2 || !state) return;
      const dx = pts[1].x - pts[0].x;
      const dy = pts[1].y - pts[0].y;
      pinchStart = {
        dist: Math.max(1, Math.hypot(dx, dy)),
        midX: (pts[0].x + pts[1].x) / 2,
        midY: (pts[0].y + pts[1].y) / 2,
        scale: state.scale,
        tx: state.tx,
        ty: state.ty,
      };
      dragStart = null;
    }

    stageEl.addEventListener('pointerdown', (e) => {
      if (!state) return;
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      try { stageEl.setPointerCapture(e.pointerId); } catch { /* ignore */ }
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, startX: e.clientX, startY: e.clientY });
      if (pointers.size === 1) {
        dragStart = { x: e.clientX, y: e.clientY, tx: state.tx, ty: state.ty, moved: false };
        pinchStart = null;
        stageEl.classList.add('is-dragging');
      } else if (pointers.size === 2) {
        stageEl.classList.remove('is-dragging');
        beginPinch();
      }
    });

    stageEl.addEventListener('pointermove', (e) => {
      if (!state || !pointers.has(e.pointerId)) return;
      const pt = pointers.get(e.pointerId);
      pt.x = e.clientX;
      pt.y = e.clientY;

      if (pointers.size >= 2 && pinchStart) {
        const pts = [...pointers.values()];
        const curDist = Math.max(1, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y));
        const curMidX = (pts[0].x + pts[1].x) / 2;
        const curMidY = (pts[0].y + pts[1].y) / 2;
        const nextScale = clamp(pinchStart.scale * (curDist / pinchStart.dist), MIN_SCALE, MAX_SCALE);
        const ratio = nextScale / pinchStart.scale;
        const rect = stageEl.getBoundingClientRect();
        const cx = pinchStart.midX - (rect.left + rect.width / 2);
        const cy = pinchStart.midY - (rect.top + rect.height / 2);
        state.scale = nextScale;
        state.tx = cx - (cx - pinchStart.tx) * ratio + (curMidX - pinchStart.midX);
        state.ty = cy - (cy - pinchStart.ty) * ratio + (curMidY - pinchStart.midY);
        applyTransform();
      } else if (pointers.size === 1 && dragStart) {
        const dx = e.clientX - dragStart.x;
        const dy = e.clientY - dragStart.y;
        if (Math.hypot(dx, dy) > 4) dragStart.moved = true;
        state.tx = dragStart.tx + dx;
        state.ty = dragStart.ty + dy;
        applyTransform();
      }
    });

    function onPointerEnd(e) {
      const ended = pointers.get(e.pointerId);
      const wasSingleClick = pointers.size === 1 && dragStart && !dragStart.moved && ended;
      pointers.delete(e.pointerId);
      if (pointers.size === 0) {
        dragStart = null;
        pinchStart = null;
        stageEl.classList.remove('is-dragging');
        if (wasSingleClick && e.type === 'pointerup' && state) {
          const now = Date.now();
          if (lastTap && (now - lastTap.t) <= DOUBLE_TAP_MS && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) <= DOUBLE_TAP_DIST) {
            lastTap = null;
            if (Math.abs(state.scale - 1) > 0.08) resetView();
            else setScaleAround(2, e.clientX, e.clientY);
          } else {
            lastTap = { t: now, x: e.clientX, y: e.clientY };
          }
        }
      } else if (pointers.size === 1 && state) {
        const [rem] = pointers.values();
        pinchStart = null;
        dragStart = { x: rem.x, y: rem.y, tx: state.tx, ty: state.ty, moved: true };
      }
    }

    stageEl.addEventListener('pointerup', onPointerEnd);
    stageEl.addEventListener('pointercancel', onPointerEnd);

    stageEl.addEventListener('wheel', (e) => {
      if (!state) return;
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
      setScaleAround(state.scale * factor, e.clientX, e.clientY);
    }, { passive: false });
  }

  function finishClose() {
    if (!state) return;
    state = null;
    if (modalEl) modalEl.hidden = true;
    if (canvasEl) {
      canvasEl.innerHTML = '';
      canvasEl.classList.remove('st-pic');
    }
    if (stepCtrlsEl) stepCtrlsEl.hidden = true;
    if (capBodyEl) {
      capBodyEl.innerHTML = '';
      capBodyEl.scrollTop = 0;
    }
    if (capLabelEl) capLabelEl.textContent = '步骤说明';
    if (capEl) {
      capEl.hidden = true;
      capEl.classList.remove('is-collapsed');
    }
    if (btnToggleCap) {
      btnToggleCap.setAttribute('aria-expanded', 'true');
      btnToggleCap.textContent = '收起说明';
    }
    document.documentElement.classList.remove('vl-svg-modal-open');
  }

  function close(opts) {
    if (!state) return;
    if (window.VLOverlay && typeof window.VLOverlay.closeDialog === 'function') {
      window.VLOverlay.closeDialog(modalEl, opts);
    } else {
      const trigger = state.trigger;
      finishClose();
      if ((!opts || opts.restoreFocus !== false) && trigger && trigger.isConnected) {
        try { trigger.focus({ preventScroll: true }); } catch { /* ignore */ }
      }
    }
  }

  function open(svg, opts) {
    if (!svg || !svg.cloneNode) return false;
    const o = opts || {};
    ensureModal();
    ensureGlobalResize();
    ensureThemeSync();

    const clone = prepareClone(svg);
    const inStPic = !!svg.closest('.st-pic');
    const st = svg.closest('.st');
    const hasMultiSteps = !!(st && st.querySelectorAll('.st-frame').length > 1);

    canvasEl.innerHTML = '';
    canvasEl.classList.toggle('st-pic', inStPic);
    canvasEl.appendChild(clone);
    titleEl.textContent = o.title || getSvgTitle(svg);

    state = {
      svg: clone,
      sourceSvg: svg,
      stepper: hasMultiSteps ? st : null,
      stepSeq: 0,
      capCollapsed: false,
      capFrame: null,
      capHtml: '',
      trigger: o.trigger || document.activeElement,
      scale: 1,
      tx: 0,
      ty: 0,
    };

    setCaptionCollapsed(false, { skipFit: true });
    syncStepUi();
    syncStepCaption({ resetScroll: true });
    modalEl.hidden = false;
    document.documentElement.classList.add('vl-svg-modal-open');
    fitBaseSize();
    applyTransform();

    if (window.VLOverlay && typeof window.VLOverlay.openDialog === 'function') {
      window.VLOverlay.openDialog(modalEl, {
        dialogEl,
        labelledBy: 'vl-svg-modal-title',
        trigger: state.trigger,
        initialFocus: btnClose,
        onClose: finishClose,
      });
    } else if (btnClose) {
      btnClose.focus({ preventScroll: true });
    }
    return true;
  }

  function sync(root) {
    ensureGlobalResize();
    const scope = root && root.querySelectorAll ? root : document;
    scope.querySelectorAll('.dw').forEach((dw) => ensureControlsFor(dw));
  }

  function refreshOverflow(root) {
    const scope = root && root.querySelectorAll ? root : document;
    scope.querySelectorAll('.dw').forEach((dw) => updateOverflowFor(dw));
  }

  function getState() {
    if (!state) return null;
    return {
      open: true,
      scale: state.scale,
      tx: state.tx,
      ty: state.ty,
      title: titleEl ? titleEl.textContent : '',
    };
  }

  window.VLSvgViewer = {
    open,
    close,
    sync,
    refreshOverflow,
    getState,
  };
})();
