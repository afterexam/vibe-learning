// 回归与性能门禁：跨图批处理分步初始化（applySteps）、共享动效批处理（VLS.applyDrawMotion）
// 与多帧 .st 延迟布局对齐（fixDrawings / enhanceDrawingsBatch）。
// 在无头 Chrome + CDP Performance.getMetrics 下验证：
// 1. M=4/10/16 分步图（.st.layer + 多帧 .st）与 D=4/10/16 独立动效图规模下，
//    applySteps + applyDrawMotion 的 offsetWidth 强制读取次数、rAF 调度次数、VLS.*Batch 调用次数均为 O(1)，
//    且 LayoutCount 保持常数级、大幅低于基线（132 次）；
// 2. fixDrawings 对多帧 .st 跳过文字避让、viewBox 适配与最小宽计算，激活帧在单次 renderStream() 中布局遍数 <= 2（非 3 遍）；
// 3. 点击切换至未显示过的多帧隐藏帧立即完成布局与动效重播，startPlay / replayStep / reduced-motion 切换均与此前等价；
// 4. 首页 home.html 多张思维模型卡片经 VLS.applyDrawMotion 批处理初始化仅触发 <= 1 次 offsetWidth 与 <= 1 次 rAF。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { renderTopic, HERE } from '../render.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVE = path.join(REPO, 'serve.mjs');
const VENDOR = path.join(REPO, 'vendor');
const CHROME = process.env.CHROME || [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].find((p) => fs.existsSync(p));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function withCdpPage(url, { initScript = '' } = {}, fn) {
  const cdpPort = await getFreePort();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-steps-batch-cdp-'));
  const chromeProc = spawn(CHROME, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${userDataDir}`,
    '--window-size=1280,900',
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });

  let chromeStderr = '';
  chromeProc.stderr?.on('data', (chunk) => {
    chromeStderr = (chromeStderr + chunk.toString('utf8')).slice(-4096);
  });
  let chromeExit = null;
  chromeProc.once('exit', (code, signal) => { chromeExit = { code, signal }; });

  let ws = null;
  try {
    const deadline = Date.now() + 30000;
    let wsUrl = null;
    while (Date.now() < deadline) {
      if (chromeExit) throw new Error(`Chrome exited early (${JSON.stringify(chromeExit)}): ${chromeStderr}`);
      try {
        const res = await fetch(`http://127.0.0.1:${cdpPort}/json`, { signal: AbortSignal.timeout(2000) });
        if (res.ok) {
          const tabs = await res.json();
          const page = Array.isArray(tabs)
            ? tabs.find((t) => t && t.type === 'page' && typeof t.webSocketDebuggerUrl === 'string' && t.webSocketDebuggerUrl)
            : null;
          if (page) { wsUrl = page.webSocketDebuggerUrl; break; }
        }
      } catch { /* retry */ }
      await sleep(120);
    }
    if (!wsUrl) throw new Error(`Timed out waiting for Chrome CDP\n${chromeStderr}`);

    ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });

    let seq = 0;
    const pending = new Map();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    });
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
    const evaluate = async (expression) => {
      const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) {
        throw new Error('Page eval error: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
      }
      return r.result?.value;
    };
    const getMetrics = async () => {
      const { metrics } = await send('Performance.getMetrics');
      return Object.fromEntries(metrics.map((m) => [m.name, m.value]));
    };

    await send('Page.enable');
    await send('Runtime.enable');
    await send('Performance.enable');
    const bootScript = `try { localStorage.setItem('vl-tour-home', '1'); localStorage.setItem('vl-tour-learn', '1'); localStorage.removeItem('vl-motion-paused'); } catch {}\n${initScript}`;
    await send('Page.addScriptToEvaluateOnNewDocument', { source: bootScript });
    await send('Page.navigate', { url });
    await sleep(900);

    return await fn({ send, evaluate, getMetrics });
  } finally {
    try { ws?.close(); } catch { /* ignore */ }
    if (!chromeExit) {
      try { chromeProc.kill('SIGKILL'); } catch { /* ignore */ }
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 2000);
        chromeProc.once('exit', () => { clearTimeout(timer); resolve(); });
      });
    }
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
    } catch { /* ignore */ }
  }
}

async function startServer(t, vlHome) {
  const port = await getFreePort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [SERVE, 'run'], {
    cwd: REPO,
    env: {
      ...process.env,
      VIBE_LEARNING_HOME: vlHome,
      VIBE_LEARNING_PORT: String(port),
      VIBE_LEARNING_DREAM: 'off',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    child.kill('SIGTERM');
    await new Promise((resolve) => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 2000);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
    });
  });
  let ready = false;
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${base}/__vl`);
      if (r.ok) { ready = true; break; }
    } catch { /* retry */ }
    await sleep(100);
  }
  assert.equal(ready, true, 'serve.mjs did not become ready in time');
  return base;
}

function makeLayerStepBlock(i) {
  return {
    t: 'view',
    kind: 'steps',
    title: `分层分步图 ${i + 1}`,
    alt: `分层分步图 ${i + 1}`,
    steps: [{ md: '第一步：初态' }, { md: '第二步：递推' }, { md: '第三步：汇总' }],
    svg: '<svg viewBox="0 0 460 170">' +
      '<rect x="14" y="16" width="120" height="50" rx="8" style="fill:var(--accent-soft)"/>' +
      '<text x="74" y="45" text-anchor="middle" font-size="14">起点 $x_' + i + '$</text>' +
      '<text x="74" y="48" text-anchor="middle" font-size="13">重叠说明 ' + i + '</text>' +
      '<path data-step="2" data-anim="draw" data-dur="220ms" stroke-dasharray="6 4" d="M134 41 L210 41" style="fill:none;stroke:var(--accent);stroke-width:3"/>' +
      '<g data-step="2" data-anim="slide" data-from="left"><rect x="210" y="16" width="120" height="50" rx="8" style="fill:var(--sheet)"/></g>' +
      '<text data-say="1" x="230" y="130" text-anchor="middle" font-size="13">第 1 步旁白</text>' +
      '<text data-say="2" x="230" y="130" text-anchor="middle" font-size="13">第 2 步覆盖旁白</text>' +
      '<circle data-step="1" data-anim="pulse" cx="400" cy="41" r="10" style="fill:var(--ok)"/>' +
      '</svg>',
  };
}

function makeMultiFrameStepBlock(i) {
  return {
    t: 'view',
    kind: 'steps',
    title: `多帧分步图 ${i + 1}`,
    alt: `多帧分步图 ${i + 1}`,
    steps: [
      {
        md: '第 1 帧',
        svg: '<svg viewBox="0 0 420 140">' +
          '<rect x="12" y="12" width="396" height="116" rx="8" style="fill:var(--paper);stroke:var(--rule)"/>' +
          '<text x="210" y="48" text-anchor="middle" font-size="15">第 1 帧公式 $a_' + i + ' + b$</text>' +
          '<text x="210" y="50" text-anchor="middle" font-size="14">重叠标签 A</text>' +
          '<path data-anim="draw" data-dur="200ms" stroke-dasharray="6 4" d="M24 95 L220 95" style="fill:none;stroke:var(--accent);stroke-width:3"/>' +
          '<circle data-anim="pulse" cx="350" cy="95" r="10" style="fill:var(--ok)"/>' +
          '</svg>',
      },
      {
        md: '第 2 帧（初始隐藏）',
        svg: '<svg viewBox="0 0 320 120">' +
          '<rect x="10" y="10" width="300" height="100" rx="8" style="fill:var(--paper);stroke:var(--rule)"/>' +
          '<text data-role="f2-top" x="160" y="44" text-anchor="middle" font-size="14">隐藏帧顶行</text>' +
          '<text data-role="f2-ov" x="160" y="46" text-anchor="middle" font-size="14">隐藏帧重叠行</text>' +
          '<text x="270" y="92" font-size="14">隐藏帧超出右边界的长文本标注</text>' +
          '<path data-role="f2-draw" data-anim="draw" data-dur="220ms" stroke-dasharray="6 4" d="M20 78 L180 78" style="fill:none;stroke:var(--accent);stroke-width:3"/>' +
          '<g data-role="f2-slide" data-anim="slide" data-from="left"><rect x="190" y="64" width="60" height="26" rx="6" style="fill:var(--accent-soft)"/></g>' +
          '<circle data-role="f2-pulse" data-anim="pulse" cx="280" cy="40" r="9" style="fill:var(--ok)"/>' +
          '</svg>',
      },
    ],
  };
}

function makeStandaloneDrawBlock(i) {
  return {
    t: 'view',
    kind: 'draw',
    title: `独立动效图 ${i + 1}`,
    alt: `独立动效图 ${i + 1}`,
    kept: `2026-12-24T00:${String(i).padStart(2, '0')}:00Z`,
    svg: '<svg viewBox="0 0 400 130">' +
      '<rect x="12" y="12" width="376" height="106" rx="8" style="fill:var(--paper);stroke:var(--rule)"/>' +
      '<path data-anim="draw" data-dur="200ms" stroke-dasharray="6 4" d="M24 44 L210 44" style="fill:none;stroke:var(--accent);stroke-width:3"/>' +
      '<g data-anim="slide" data-from="left"><rect x="24" y="68" width="110" height="32" rx="6" style="fill:var(--accent-soft)"/></g>' +
      '<circle data-anim="pulse" cx="330" cy="54" r="12" style="fill:var(--ok)"/>' +
      '<text x="200" y="100" text-anchor="middle" font-size="14">动效图 #' + i + '</text>' +
      '</svg>',
  };
}

function buildTopicHtml(tmpRoot, slug, qas, { exposeBench = false } = {}) {
  const topicDir = path.join(tmpRoot, slug);
  fs.mkdirSync(path.join(topicDir, 'data', 'qa'), { recursive: true });
  fs.writeFileSync(path.join(topicDir, 'topic.json'), JSON.stringify({
    slug,
    title: '批处理分步与动效回归',
    scope: '验证跨图批处理初始化',
    learner: '测试学习者',
    starters: ['测试'],
  }));
  let baseHtml = renderTopic(topicDir).replaceAll('"/_vendor/', '"' + pathToFileURL(VENDOR).href + '/');
  if (exposeBench) {
    baseHtml = baseHtml.replace(
      'applyDrawMotion(root);\n  }',
      'applyDrawMotion(root);\n  }\n  window.__VL_BENCH = { fixDrawings, applySteps, renderStream };',
    );
  }
  const dataJson = JSON.stringify({ qa: qas }).replace(/</g, '\\u003c');
  const probe = `<script>window.__VL_DATA = ${dataJson}; window.__VL_ERRORS = []; window.addEventListener('error', (e) => window.__VL_ERRORS.push(String(e.message || e)));</script>`;
  const file = path.join(tmpRoot, `${slug}.html`);
  fs.writeFileSync(file, baseHtml.replace('<div class="app"', probe + '\n<div class="app"'));
  return file;
}

test('static wiring: template.html and vendor/vl-svg.js use cross-SVG batching for applySteps, applyDrawMotion, and multi-frame .st skipping', () => {
  const tmpl = fs.readFileSync(path.join(REPO, 'template.html'), 'utf8');
  const svgJs = fs.readFileSync(path.join(VENDOR, 'vl-svg.js'), 'utf8');

  assert.match(tmpl, /isStepLayer:\s*!!svg\.closest\('\.st'\)/, 'fixDrawings should mark all .st containers as deferred step layouts');
  assert.match(svgJs, /!!svg\.closest\('\.st'\)/, 'enhanceDrawingsBatch should default isStepLayer to all .st containers');
  assert.match(svgJs, /function\s+prepMotionInBatch\b/, 'vl-svg.js should provide prepMotionInBatch');
  assert.match(svgJs, /function\s+applyDrawMotion[\s\S]*?prepMotionInBatch\([\s\S]*?replayMotion\(allTargets,\s*\{\s*reflowHost:\s*root,\s*reduced:\s*false\s*\}\)/, 'applyDrawMotion should batch replayMotion across all standalone .dw');
  assert.match(tmpl, /function\s+applySteps\s*\(root\)\s*\{[\s\S]*?prepMotionBatch\([\s\S]*?settleStepSvgs\(entries\)[\s\S]*?void root\.offsetWidth;[\s\S]*?requestAnimationFrame\(/, 'applySteps should batch prepMotion, settleStepSvgs, single offsetWidth, and single rAF');
  assert.match(tmpl, /function\s+hideCoveredInStepsBatch\b/, 'template.html should batch hideCoveredSteps and hideCoveredSays read-then-write');
});

test('CDP benchmark & regression: applySteps + applyDrawMotion keep offsetWidth, rAF, VLS.*Batch calls, and LayoutCount O(1) across M=4/10/16 & D=4/10/16', { skip: !CHROME }, async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-steps-batch-bench-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  const scales = [4, 10, 16];
  const results = {};

  for (const n of scales) {
    const blocks = [];
    for (let i = 0; i < n / 2; i++) blocks.push(makeLayerStepBlock(i));
    for (let i = 0; i < n / 2; i++) blocks.push(makeMultiFrameStepBlock(i));
    for (let i = 0; i < n; i++) blocks.push(makeStandaloneDrawBlock(i));

    const htmlFile = buildTopicHtml(tmpRoot, `scale-${n}`, [{
      id: `qa-scale-${n}`,
      at: '2026-12-25T00:00:00Z',
      q: `规模 M=${n} D=${n} 批处理测试`,
      blocks,
    }], { exposeBench: true });

    // Instrument offsetWidth, rAF, and VLSvg batch methods before page scripts execute
    const initScript = `
      (() => {
        const owDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth');
        window.__M = {
          offsetWidth: 0,
          raf: 0,
          vlsCalls: {},
          multiFrameActivePasses: new Map(),
          phase: 'boot',
        };
        Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
          configurable: true,
          get() {
            if (window.__M.counting) window.__M.offsetWidth++;
            return owDesc.get.call(this);
          },
        });
        const origRaf = window.requestAnimationFrame.bind(window);
        window.requestAnimationFrame = function(cb) {
          if (window.__M.counting) window.__M.raf++;
          return origRaf(cb);
        };
      })();
    `;

    await withCdpPage(pathToFileURL(htmlFile).href, { initScript }, async ({ evaluate, getMetrics }) => {
      // Wait for initial boot to settle, then wrap VLSvg methods and re-run a clean fixDrawings + applySteps cycle
      const runRes = await evaluate(`(async () => {
        await (document.fonts && document.fonts.ready ? document.fonts.ready : Promise.resolve());
        const VLS = window.VLSvg;
        const wrap = (name) => {
          const orig = VLS[name];
          if (typeof orig !== 'function') return;
          VLS[name] = function(...args) {
            if (window.__M.counting) {
              const key = window.__M.phase + ':' + name;
              window.__M.vlsCalls[key] = (window.__M.vlsCalls[key] || 0) + 1;
              if (name === 'resolveTextCollisionsBatch' && Array.isArray(args[0])) {
                for (const svg of args[0]) {
                  if (svg && svg.closest && svg.closest('.st:not(.layer) .st-frame.on')) {
                    window.__M.multiFrameActivePasses.set(svg, (window.__M.multiFrameActivePasses.get(svg) || 0) + 1);
                  }
                }
              }
            }
            return orig.apply(this, args);
          };
        };
        [
          'tightenMathFOsBatch',
          'resetTextNudgesBatch',
          'resolveTextCollisionsBatch',
          'fitSvgViewBoxBatch',
          'enforceSvgMinWidthBatch',
          'prepMotionIn',
          'prepMotionInBatch',
        ].forEach(wrap);

        // Reset data flags so we can measure a fresh renderStream-equivalent fixDrawings + applySteps pass
        const stream = document.getElementById('stream');
        stream.querySelectorAll('.dw > svg').forEach((svg) => { delete svg.dataset.fixed; });
        stream.querySelectorAll('.dw').forEach((dw) => { delete dw.dataset.dwMotionInit; });
        stream.querySelectorAll('[data-st-prep]').forEach((el) => { delete el.dataset.stPrep; });
        stream.querySelectorAll('[data-st-len]').forEach((el) => { delete el.dataset.stLen; });
        void stream.offsetHeight;
        return {
          stCount: stream.querySelectorAll('.st').length,
          multiFrameCount: stream.querySelectorAll('.st:not(.layer)').length,
          dwStandaloneCount: [...stream.querySelectorAll('.dw')].filter((d) => !d.closest('.st')).length,
          errors: window.__VL_ERRORS,
        };
      })()`);

      assert.deepEqual(runRes.errors, []);
      assert.equal(runRes.stCount, n);
      assert.equal(runRes.multiFrameCount, n / 2);
      assert.equal(runRes.dwStandaloneCount, n);

      // Phase A: measure fixDrawings($('stream'))
      const beforeFix = await getMetrics();
      const fixStats = await evaluate(`(() => {
        window.__M.phase = 'fix';
        window.__M.offsetWidth = 0;
        window.__M.raf = 0;
        window.__M.vlsCalls = {};
        window.__M.multiFrameActivePasses = new Map();
        window.__M.counting = true;
        const t0 = performance.now();
        window.__VL_BENCH.fixDrawings(document.getElementById('stream'));
        const ms = +(performance.now() - t0).toFixed(2);
        window.__M.counting = false;
        return { ms, vlsCalls: { ...window.__M.vlsCalls } };
      })()`);
      const afterFix = await getMetrics();

      // Phase B: measure applySteps($('stream')) synchronously
      const beforeApply = await getMetrics();
      const applyStats = await evaluate(`(() => {
        window.__M.phase = 'apply';
        window.__M.offsetWidth = 0;
        window.__M.raf = 0;
        window.__M.counting = true;
        const t0 = performance.now();
        window.__VL_BENCH.applySteps(document.getElementById('stream'));
        const ms = +(performance.now() - t0).toFixed(2);
        const snap = {
          ms,
          offsetWidth: window.__M.offsetWidth,
          raf: window.__M.raf,
          vlsCalls: { ...window.__M.vlsCalls },
        };
        return snap;
      })()`);
      const afterApply = await getMetrics();

      // Wait for next-frame shared rAF callback to finish, then inspect total multi-frame passes
      const afterRaf = await evaluate(`(async () => {
        await new Promise((r) => setTimeout(r, 120));
        window.__M.counting = false;
        const passCounts = [...window.__M.multiFrameActivePasses.values()];
        return {
          maxMultiFramePasses: passCounts.length ? Math.max(...passCounts) : 0,
          minMultiFramePasses: passCounts.length ? Math.min(...passCounts) : 0,
          vlsCallsAfterRaf: { ...window.__M.vlsCalls },
          errors: window.__VL_ERRORS,
        };
      })()`);

      results[n] = {
        fixLayouts: afterFix.LayoutCount - beforeFix.LayoutCount,
        fixMs: fixStats.ms,
        applyLayouts: afterApply.LayoutCount - beforeApply.LayoutCount,
        applyRecalcStyles: afterApply.RecalcStyleCount - beforeApply.RecalcStyleCount,
        applyMs: applyStats.ms,
        applyOffsetWidth: applyStats.offsetWidth,
        applyRaf: applyStats.raf,
        applyVlsCalls: applyStats.vlsCalls,
        maxMultiFramePasses: afterRaf.maxMultiFramePasses,
        minMultiFramePasses: afterRaf.minMultiFramePasses,
        errors: afterRaf.errors,
      };
    });
  }

  t.diagnostic(`CDP benchmark results: ${JSON.stringify(results)}`);
  for (const n of scales) {
    const r = results[n];
    assert.deepEqual(r.errors, [], `M=${n}: runtime errors must be empty`);
    // 1. Constant offsetWidth reads (<= 2: 1 for .st instant flush + 1 for standalone .dw replayMotion)
    assert.ok(r.applyOffsetWidth <= 2, `M=${n}: applySteps offsetWidth reads=${r.applyOffsetWidth} must be <= 2 (${JSON.stringify(results)})`);
    // 2. Constant rAF schedules (<= 2: 1 for .st next-frame settle + 1 for standalone .dw replayMotion)
    assert.ok(r.applyRaf <= 2, `M=${n}: applySteps rAF count=${r.applyRaf} must be <= 2 (${JSON.stringify(results)})`);
    // 3. Constant VLS.*Batch invocation count during synchronous applySteps (1 each, never M)
    assert.equal(r.applyVlsCalls['apply:resolveTextCollisionsBatch'], 1, `M=${n}: resolveTextCollisionsBatch must be called once in sync applySteps`);
    assert.equal(r.applyVlsCalls['apply:fitSvgViewBoxBatch'], 1, `M=${n}: fitSvgViewBoxBatch must be called once in sync applySteps`);
    assert.equal(r.applyVlsCalls['apply:enforceSvgMinWidthBatch'], 1, `M=${n}: enforceSvgMinWidthBatch must be called once in sync applySteps`);
    // 4. LayoutCount dramatically below 132 baseline and O(1)
    assert.ok(r.applyLayouts <= 20, `M=${n}: applySteps LayoutCount=${r.applyLayouts} must be <= 20 (${JSON.stringify(results)})`);
    // 5. Multi-frame .st active frame SVG undergoes <= 2 layout passes (1 sync + 1 rAF), NOT 3
    assert.ok(r.maxMultiFramePasses >= 1 && r.maxMultiFramePasses <= 2, `M=${n}: multi-frame .st active SVG passes=${r.maxMultiFramePasses} must be <= 2 (${JSON.stringify(results)})`);
  }

  // Confirm LayoutCount does not scale linearly with M/D (M=16 vs M=4 delta <= 4)
  assert.ok(
    Math.abs(results[16].applyLayouts - results[4].applyLayouts) <= 4,
    `applySteps LayoutCount must remain O(1) across M=4..16: ${JSON.stringify(results)}`,
  );
  // Confirm offsetWidth and rAF counts are identical across M=4, 10, 16
  assert.equal(results[16].applyOffsetWidth, results[4].applyOffsetWidth, `offsetWidth reads must not grow with M/D: ${JSON.stringify(results)}`);
  assert.equal(results[16].applyRaf, results[4].applyRaf, `rAF schedules must not grow with M/D: ${JSON.stringify(results)}`);
});

test('interactive regression: hidden multi-frame .st frame lays out on step switch, and reduced-motion/startPlay/replayStep preserve behavior', { skip: !CHROME }, async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-steps-batch-interact-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  const htmlFile = buildTopicHtml(tmpRoot, 'interact-reg', [{
    id: 'qa-interact',
    at: '2026-12-25T00:00:00Z',
    q: '交互回归测试',
    blocks: [
      makeLayerStepBlock(0),
      makeMultiFrameStepBlock(0),
      makeStandaloneDrawBlock(0),
      makeStandaloneDrawBlock(1),
    ],
  }]);

  await withCdpPage(pathToFileURL(htmlFile).href, {}, async ({ evaluate }) => {
    const res = await evaluate(`(async () => {
      await (document.fonts && document.fonts.ready ? document.fonts.ready : Promise.resolve());
      const stMulti = document.querySelector('.st:not(.layer)');
      const frames = [...stMulti.querySelectorAll('.st-frame')];
      const f2Svg = frames[1].querySelector('.dw > svg');
      const f2Ov = frames[1].querySelector('[data-role="f2-ov"]');
      const f2Draw = frames[1].querySelector('[data-role="f2-draw"]');
      const f2Pulse = frames[1].querySelector('[data-role="f2-pulse"]');

      // Before switching to hidden frame 2: fixDrawings skipped autofit/minWidth on hidden frame 2
      const beforeSwitch = {
        f2HasMinW: !!f2Svg.style.getPropertyValue('--vl-svg-min-w').trim(),
        f2OvTransform: f2Ov.getAttribute('transform') || '',
        f2VbW: Number((f2Svg.getAttribute('viewBox') || '').trim().split(/[\\s,]+/)[2] || 0),
        f2DrawArmed: f2Draw.classList.contains('st-draw'),
        f2PulseOn: f2Pulse.classList.contains('st-pulse-on'),
      };

      // Click next to reveal previously hidden frame 2
      stMulti.querySelector('[data-stmove="1"]').click();
      const afterSwitch = {
        f2On: frames[1].classList.contains('on'),
        f2HasMinW: !!f2Svg.style.getPropertyValue('--vl-svg-min-w').trim(),
        f2OvTransform: f2Ov.getAttribute('transform') || '',
        f2VbW: Number((f2Svg.getAttribute('viewBox') || '').trim().split(/[\\s,]+/)[2] || 0),
        f2PulseOn: f2Pulse.classList.contains('st-pulse-on'),
      };

      // Replay & autoplay toggle on multi-frame .st
      stMulti.querySelector('[data-streplay]').click();
      const replayArmed = f2Draw.classList.contains('st-draw');
      stMulti.querySelector('[data-stgo="0"]').click();
      const playBtn = stMulti.querySelector('[data-stplay]');
      playBtn.click();
      const playingOn = stMulti.classList.contains('playing');
      playBtn.click();
      const playingOff = !stMulti.classList.contains('playing');

      // Test applyDrawMotion with reduced: true triggers 0 offsetWidth reads & 0 rAF
      const owDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth');
      let reducedOw = 0;
      let reducedRaf = 0;
      Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
        configurable: true,
        get() { reducedOw++; return owDesc.get.call(this); },
      });
      const origRaf = window.requestAnimationFrame.bind(window);
      window.requestAnimationFrame = function(cb) { reducedRaf++; return origRaf(cb); };
      document.querySelectorAll('.dw').forEach((dw) => { delete dw.dataset.dwMotionInit; });
      window.VLSvg.applyDrawMotion(document.getElementById('stream'), { skipSelector: '.st', reduced: true });
      Object.defineProperty(HTMLElement.prototype, 'offsetWidth', owDesc);
      window.requestAnimationFrame = origRaf;

      const standaloneDrawPaths = [...document.querySelectorAll('.dw')].filter((d) => !d.closest('.st')).map((d) => d.querySelector('[data-anim="draw"]'));
      const reducedAllCleared = standaloneDrawPaths.every((p) => p && !p.classList.contains('st-draw'));

      return {
        beforeSwitch,
        afterSwitch,
        replayArmed,
        playingOn,
        playingOff,
        reducedOw,
        reducedRaf,
        reducedAllCleared,
        errors: window.__VL_ERRORS,
      };
    })()`);

    assert.deepEqual(res.errors, []);
    // Hidden frame 2 skipped redundant layout during fixDrawings
    assert.equal(res.beforeSwitch.f2HasMinW, false, 'hidden multi-frame .st frame should skip enforceSvgMinWidth in fixDrawings');
    assert.equal(res.beforeSwitch.f2OvTransform, '', 'hidden multi-frame .st frame should skip text collision nudging in fixDrawings');
    assert.equal(res.beforeSwitch.f2VbW, 320, 'hidden multi-frame .st frame should skip fitSvgViewBox in fixDrawings');
    assert.equal(res.beforeSwitch.f2DrawArmed, true, 'hidden multi-frame .st frame should still have draw armed');
    assert.equal(res.beforeSwitch.f2PulseOn, false, 'hidden multi-frame .st frame should not activate pulse');
    // Switching to frame 2 immediately completes layout & motion
    assert.equal(res.afterSwitch.f2On, true);
    assert.equal(res.afterSwitch.f2HasMinW, true, 'newly revealed frame 2 must compute --vl-svg-min-w');
    assert.match(res.afterSwitch.f2OvTransform, /translate\(0,/, 'newly revealed frame 2 must nudge overlapping text');
    assert.ok(res.afterSwitch.f2VbW > 320, `newly revealed frame 2 must expand viewBox width beyond 320 (got ${res.afterSwitch.f2VbW})`);
    assert.equal(res.afterSwitch.f2PulseOn, true, 'newly revealed frame 2 must activate pulse');
    // Replay & autoplay
    assert.equal(res.replayArmed, true);
    assert.equal(res.playingOn, true);
    assert.equal(res.playingOff, true);
    // Reduced motion batching
    assert.equal(res.reducedOw, 0, 'applyDrawMotion(reduced: true) must trigger 0 offsetWidth reads');
    assert.equal(res.reducedRaf, 0, 'applyDrawMotion(reduced: true) must trigger 0 rAF calls');
    assert.equal(res.reducedAllCleared, true, 'applyDrawMotion(reduced: true) must settle all draw paths to static final state');
  });
});

test('home.html multi-card model list batches VLS.applyDrawMotion into <= 1 offsetWidth read and <= 1 rAF', { skip: !CHROME }, async (t) => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-home-batch-motion-'));
  t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));

  const slug = 'home-batch-models';
  const topicDir = path.join(tmpHome, slug);
  fs.mkdirSync(path.join(topicDir, 'data', 'qa'), { recursive: true });
  fs.writeFileSync(path.join(topicDir, 'topic.json'), JSON.stringify({
    slug,
    title: '首页批处理动效',
    scope: '验证首页多张思维模型卡片的 applyDrawMotion 批处理',
    learner: '测试学习者',
    starters: ['测试'],
  }));

  const blocks = [];
  for (let i = 0; i < 12; i++) blocks.push(makeStandaloneDrawBlock(i));
  fs.writeFileSync(path.join(topicDir, 'data', 'qa', 'qa-models.json'), JSON.stringify({
    id: 'qa-models',
    at: '2026-12-25T00:00:00Z',
    q: '12 张思维模型',
    blocks,
  }));

  const base = await startServer(t, tmpHome);
  await withCdpPage(`${base}/`, {}, async ({ evaluate, getMetrics }) => {
    const before = await getMetrics();
    const res = await evaluate(`(() => {
      const mlist = document.getElementById('mlist');
      const cards = [...mlist.querySelectorAll('.model')];
      mlist.querySelectorAll('.dw').forEach((dw) => { delete dw.dataset.dwMotionInit; });
      mlist.querySelectorAll('[data-st-prep]').forEach((el) => { delete el.dataset.stPrep; });
      mlist.querySelectorAll('[data-st-len]').forEach((el) => { delete el.dataset.stLen; });
      void mlist.offsetHeight;

      const owDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth');
      let owCount = 0;
      let rafCount = 0;
      Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
        configurable: true,
        get() { owCount++; return owDesc.get.call(this); },
      });
      const origRaf = window.requestAnimationFrame.bind(window);
      window.requestAnimationFrame = function(cb) { rafCount++; return origRaf(cb); };

      window.VLSvg.applyDrawMotion(mlist, { reduced: false });

      Object.defineProperty(HTMLElement.prototype, 'offsetWidth', owDesc);
      window.requestAnimationFrame = origRaf;

      const pulseOnCount = mlist.querySelectorAll('[data-anim="pulse"].st-pulse-on').length;
      const lenCount = [...mlist.querySelectorAll('[data-anim="draw"]')].filter((el) => parseFloat(el.style.getPropertyValue('--st-len')) > 100).length;
      return { cardCount: cards.length, owCount, rafCount, pulseOnCount, lenCount };
    })()`);
    const after = await getMetrics();

    assert.equal(res.cardCount, 12);
    assert.equal(res.owCount, 1, `home.html applyDrawMotion for 12 cards must trigger 1 offsetWidth read, got ${res.owCount}`);
    assert.equal(res.rafCount, 1, `home.html applyDrawMotion for 12 cards must trigger 1 rAF, got ${res.rafCount}`);
    assert.equal(res.pulseOnCount, 12);
    assert.equal(res.lenCount, 12);
    assert.ok((after.LayoutCount - before.LayoutCount) <= 4, `home.html applyDrawMotion LayoutCount=${after.LayoutCount - before.LayoutCount} must stay O(1)`);
  });
});
