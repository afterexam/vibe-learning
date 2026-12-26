// 回归与性能测试：流式 SVG 节流轻量预览、块闭合完整增强衔接、剥离遥测抑制与 motionCtrl.sync 作用域收窄。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { validateAnswer } from '../visual-validator.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const CHROME = process.env.CHROME || [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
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

function buildLargeDrawSvg() {
  const parts = [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 820 520">',
    '<defs><marker id="arr" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M0 0 L10 5 L0 10 z" fill="var(--accent)"/></marker></defs>',
    '<rect x="12" y="12" width="796" height="496" rx="14" fill="var(--sheet)" stroke="var(--line)" stroke-width="1.5"/>',
  ];
  // 24 graphic nodes across a 4x6 grid; keep concise labels (well under 120 units)
  // while using vector geometry (ports, waveforms, connectors) to reach ~9.5 KB.
  for (let i = 0; i < 24; i++) {
    const col = i % 4;
    const row = Math.floor(i / 4);
    const x = 36 + col * 190;
    const y = 34 + row * 76;
    const anim = i % 4 === 0 ? ' data-anim="draw" data-dur="320ms"' : '';
    const fill = i % 2 === 0 ? 'var(--accent-soft)' : 'var(--ok-soft)';
    const stroke = i % 2 === 0 ? 'var(--accent)' : 'var(--ok)';
    const label = i % 5 === 0
      ? `$E_${i} = \\frac{1}{2} m v_${i}^2$`
      : (i < 12 ? `N${i + 1}` : '');
    const inner = label
      ? `<text x="${x + 80}" y="${y + 27}" text-anchor="middle" font-size="12" fill="var(--ink)">${label}</text>`
      : `<path d="M${x + 24} ${y + 26} Q${x + 52} ${y + 10} ${x + 80} ${y + 22} T${x + 136} ${y + 22}" fill="none" stroke="${stroke}" stroke-width="1.5"/>`;
    parts.push(
      `<g class="node-${i}"${anim}>` +
      `<rect x="${x}" y="${y}" width="160" height="44" rx="8" fill="${fill}" stroke="${stroke}" stroke-width="1.4"/>` +
      `<circle cx="${x + 12}" cy="${y + 22}" r="3.5" fill="${stroke}"/>` +
      inner +
      `</g>`
    );
    if (col < 3) {
      parts.push(`<line x1="${x + 160}" y1="${y + 22}" x2="${x + 190}" y2="${y + 22}" stroke="var(--accent)" stroke-width="1.5" marker-end="url(#arr)"/>`);
    }
  }
  parts.push('<circle cx="780" cy="40" r="8" fill="var(--accent)"><animate attributeName="opacity" values="0.3;1;0.3" dur="1.4s" repeatCount="indefinite"/></circle>');
  parts.push('</svg>');
  return parts.join('');
}

function buildLargeStepsSvg() {
  const parts = [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 820 500">',
    '<defs><marker id="sarr" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M0 0 L10 5 L0 10 z" fill="var(--ok)"/></marker></defs>',
    '<rect x="14" y="14" width="792" height="472" rx="14" fill="var(--sheet)" stroke="var(--line)" stroke-width="1.5"/>',
  ];
  for (let step = 1; step <= 5; step++) {
    parts.push(`<g data-step="${step}" data-focus="${step}">`);
    for (let j = 0; j < 5; j++) {
      const x = 36 + j * 150;
      const y = 38 + (step - 1) * 84;
      const pulse = j === 0 ? ' data-anim="pulse"' : '';
      const fill = j % 2 === 0 ? 'var(--ok-soft)' : 'var(--accent-soft)';
      const stroke = j % 2 === 0 ? 'var(--ok)' : 'var(--accent)';
      const inner = j === 2
        ? `<text x="${x + 66}" y="${y + 34}" text-anchor="middle" font-size="12" fill="var(--ink)">$\\Delta_{${step}} = \\sum_{k=1}^{${step}} w_k x_k$</text>`
        : (j === 0
          ? `<text x="${x + 66}" y="${y + 34}" text-anchor="middle" font-size="12" fill="var(--ink)">S${step}</text>`
          : `<path d="M${x + 18} ${y + 36} L${x + 50} ${y + 20} L${x + 82} ${y + 38} L${x + 114} ${y + 24}" fill="none" stroke="${stroke}" stroke-width="1.6"/>`);
      parts.push(
        `<rect x="${x}" y="${y}" width="132" height="58" rx="8" fill="${fill}" stroke="${stroke}" stroke-width="1.4"${pulse}/>` +
        `<circle cx="${x + 12}" cy="${y + 12}" r="3" fill="${stroke}" opacity="0.6"/>` +
        inner
      );
      if (j < 4) {
        parts.push(`<line x1="${x + 132}" y1="${y + 29}" x2="${x + 150}" y2="${y + 29}" stroke="var(--ok)" stroke-width="1.5" marker-end="url(#sarr)"/>`);
      }
    }
    parts.push(`<text data-say="${step}" x="410" y="${468 - (5 - step) * 2}" text-anchor="middle" font-size="12" fill="var(--ink)">步骤 ${step}：激活第 ${step} 层结构</text>`);
    parts.push('</g>');
  }
  parts.push('</svg>');
  return parts.join('');
}

async function withMockServerAndChrome(mockAgentScript, fn) {
  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-stream-svg-throttle-'));
  const HOME = path.join(TMP, 'home');
  const BIN = path.join(TMP, 'bin');
  const CHROME_PROF = path.join(TMP, 'chrome-prof');
  const SLUG = 'stream-svg-topic';
  const TOPIC_DIR = path.join(HOME, SLUG);
  fs.mkdirSync(path.join(TOPIC_DIR, 'data', 'qa'), { recursive: true });
  fs.mkdirSync(BIN, { recursive: true });
  fs.mkdirSync(CHROME_PROF, { recursive: true });

  fs.writeFileSync(path.join(TOPIC_DIR, 'topic.json'), JSON.stringify({
    title: '流式 SVG 节流预览测试',
    created: '2026-12-25T00:00:00Z',
    outline: '测试流式 SVG 节流预览、块闭合衔接与动效作用域收窄。',
  }));

  const PORT = await getFreePort();
  const BASE = `http://127.0.0.1:${PORT}`;
  fs.writeFileSync(path.join(BIN, 'claude'), mockAgentScript, { mode: 0o755 });

  const server = spawn(process.execPath, [path.join(ROOT, 'serve.mjs'), 'run'], {
    env: {
      ...process.env,
      VIBE_LEARNING_HOME: HOME,
      VIBE_LEARNING_PORT: String(PORT),
      VIBE_LEARNING_AGENT: 'claude',
      PATH: `${BIN}:${process.env.PATH || ''}`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let serverLogs = '';
  server.stdout.on('data', (b) => { serverLogs += b; });
  server.stderr.on('data', (b) => { serverLogs += b; });

  let chromeProc = null;
  let ws = null;
  try {
    for (let i = 0; i < 60; i++) {
      try { if ((await fetch(`${BASE}/__vl`)).ok) break; } catch {}
      await sleep(100);
    }

    const CDP_PORT = await getFreePort();
    chromeProc = spawn(CHROME, [
      '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      `--remote-debugging-port=${CDP_PORT}`,
      `--user-data-dir=${CHROME_PROF}`,
      '--window-size=1280,900',
      'about:blank',
    ], { stdio: ['ignore', 'ignore', 'pipe'] });

    let wsUrl = null;
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json`, { signal: AbortSignal.timeout(2000) });
        if (res.ok) {
          const tabs = await res.json();
          const page = Array.isArray(tabs) ? tabs.find((t) => t && t.type === 'page' && t.webSocketDebuggerUrl) : null;
          if (page) { wsUrl = page.webSocketDebuggerUrl; break; }
        }
      } catch {}
      await sleep(150);
    }
    if (!wsUrl) throw new Error('Timed out waiting for Chrome CDP');

    ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });

    let cid = 0;
    const pend = new Map();
    ws.addEventListener('message', (m) => {
      const o = JSON.parse(m.data);
      if (o.id && pend.has(o.id)) { pend.get(o.id)(o.result); pend.delete(o.id); }
    });
    const send = (method, params = {}) => new Promise((r) => {
      const id = ++cid;
      pend.set(id, r);
      ws.send(JSON.stringify({ id, method, params }));
    });
    const ev = async (expr) => {
      const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
      if (r?.exceptionDetails) throw new Error('Browser error: ' + JSON.stringify(r.exceptionDetails));
      return r?.result?.value;
    };

    await send('Page.enable');
    await send('Runtime.enable');
    await send('Page.navigate', { url: `${BASE}/${SLUG}/` });

    // Wait for page + connectLocal() to be ready
    for (let i = 0; i < 40; i++) {
      await sleep(100);
      const ready = await ev(`(() => {
        const inp = document.getElementById('ask-input');
        const btn = document.getElementById('btn-send');
        return !!(document.readyState === 'complete' && inp && btn && !btn.disabled && window.DOMPurify && window.VLSvg);
      })()`);
      if (ready) break;
    }

    await fn({ BASE, SLUG, send, ev, getServerLogs: () => serverLogs });
  } finally {
    try { ws?.close(); } catch {}
    try { chromeProc?.kill('SIGKILL'); } catch {}
    try { server.kill('SIGTERM'); } catch {}
    await sleep(150);
    try { fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 }); } catch {}
  }
}

test('200-frame streaming benchmark: draw (~9KB) and steps (~9KB) throttle DOMPurify <=20 calls, cut main-thread cost >80%, and settle with full enhancement', async (t) => {
  if (!CHROME) { t.skip('Headless Chrome not found'); return; }

  const drawSvg = buildLargeDrawSvg();
  const stepsSvg = buildLargeStepsSvg();
  assert(drawSvg.length >= 7500, `drawSvg should be ~8-9KB, got ${drawSvg.length}`);
  assert(stepsSvg.length >= 7500, `stepsSvg should be ~8-9KB, got ${stepsSvg.length}`);

  const drawBlock = JSON.stringify({ t: 'view', kind: 'draw', title: '大规模流式 Draw 图', svg: drawSvg }) + '\n';
  const stepsBlock = JSON.stringify({
    t: 'view',
    kind: 'steps',
    title: '大规模 5 步 Steps 图',
    steps: [
      { md: '第一步：初始化输入层' },
      { md: '第二步：特征映射' },
      { md: '第三步：残差汇总' },
      { md: '第四步：归一化' },
      { md: '第五步：输出结果' },
    ],
    svg: stepsSvg,
  }) + '\n';

  // Ensure both sample payloads pass server-side visual validation so targeted repair is not triggered.
  const drawCheck = validateAnswer(drawBlock);
  assert.equal(drawCheck.ok, true, `draw sample must pass validateAnswer: ${JSON.stringify(drawCheck.errors)}`);
  const stepsCheck = validateAnswer(stepsBlock);
  assert.equal(stepsCheck.ok, true, `steps sample must pass validateAnswer: ${JSON.stringify(stepsCheck.errors)}`);

  const mockClaude = `#!/usr/bin/env node
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const delta = (t) => emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: t } } });

const DRAW_BLOCK = ${JSON.stringify(drawBlock)};
const STEPS_BLOCK = ${JSON.stringify(stepsBlock)};

let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { prompt += c; });
process.stdin.on('end', async () => {
  const payload = prompt.includes('BENCH_STEPS') ? STEPS_BLOCK : DRAW_BLOCK;
  const frames = 200;
  const chunkSize = Math.ceil(payload.length / frames);
  for (let i = 0; i < payload.length; i += chunkSize) {
    delta(payload.slice(i, i + chunkSize));
    await sleep(16);
  }
  await sleep(120);
  emit({ type: 'result', subtype: 'success', is_error: false, result: payload });
});
`;

  await withMockServerAndChrome(mockClaude, async ({ BASE, SLUG, send, ev }) => {
    const runScenario = async (question, expectedBaselineMs, shotPrefix) => {
      // Install instrumentation before asking
      await ev(`(() => {
        if (!window.__origPurifySanitize) window.__origPurifySanitize = DOMPurify.sanitize.bind(DOMPurify);
        if (!window.__origRaf) window.__origRaf = window.requestAnimationFrame.bind(window);
        if (!window.__origEnhanceBatch) window.__origEnhanceBatch = VLSvg.enhanceDrawingsBatch.bind(VLSvg);

        window.__bench = {
          streamSvgSanitizeCalls: 0,
          streamSvgSanitizeBytes: 0,
          totalSvgSanitizeCalls: 0,
          previewBatchCalls: 0,
          fullBatchCalls: 0,
          frameDurations: [],
          streamDurations: [],
          closureDurations: [],
          previewSnapshots: [],
          sawPreviewTag: false,
          sawPreviewWithoutKatex: false,
        };

        DOMPurify.sanitize = function(dirty, cfg) {
          if (cfg && cfg.USE_PROFILES && cfg.USE_PROFILES.svg) {
            window.__bench.totalSvgSanitizeCalls++;
            if (document.querySelector('[data-pend]')) {
              window.__bench.streamSvgSanitizeCalls++;
              window.__bench.streamSvgSanitizeBytes += String(dirty || '').length;
            }
          }
          return window.__origPurifySanitize(dirty, cfg);
        };

        VLSvg.enhanceDrawingsBatch = function(items) {
          for (const it of (items || [])) {
            const opts = it && it.nodeType === 1 ? {} : (it && (it.options || it)) || {};
            if (opts.streamingPreview) window.__bench.previewBatchCalls++;
            else window.__bench.fullBatchCalls++;
          }
          return window.__origEnhanceBatch(items);
        };

        window.requestAnimationFrame = function(cb) {
          return window.__origRaf((ts) => {
            const pendBefore = document.querySelector('[data-pend]');
            const doneBefore = pendBefore ? pendBefore.querySelectorAll(':scope > .pend-done > *').length : 0;
            const t0 = performance.now();
            cb(ts);
            const dt = performance.now() - t0;
            const pend = document.querySelector('[data-pend]');
            if (pend) {
              const doneAfter = pend.querySelectorAll(':scope > .pend-done > *').length;
              window.__bench.frameDurations.push(dt);
              if (doneAfter > doneBefore) window.__bench.closureDurations.push(dt);
              else window.__bench.streamDurations.push(dt);
              const tailSvg = pend.querySelector('.pend-tail .dw > svg');
              if (tailSvg) {
                const count = tailSvg.querySelectorAll('rect, line, text, circle, g').length;
                const prev = window.__bench.previewSnapshots[window.__bench.previewSnapshots.length - 1];
                if (prev !== count) window.__bench.previewSnapshots.push(count);
                if (tailSvg.dataset.vlPreview === '1') window.__bench.sawPreviewTag = true;
                if (!tailSvg.querySelector('foreignObject.vlm-fo')) window.__bench.sawPreviewWithoutKatex = true;
              }
            }
          });
        };
      })()`);

      const prevQaCount = await ev(`document.querySelectorAll('#main .qa[data-qa]').length`);
      await ev(`(() => {
        const inp = document.getElementById('ask-input');
        inp.value = ${JSON.stringify(question)};
        inp.dispatchEvent(new Event('input', { bubbles: true }));
        document.getElementById('btn-send').click();
      })()`);

      // Wait until mid-stream preview appears and capture a screenshot
      let capturedMid = false;
      for (let i = 0; i < 160; i++) {
        await sleep(60);
        const st = await ev(`(() => {
          const pend = document.querySelector('[data-pend]');
          const tailSvg = pend && pend.querySelector('.pend-tail .dw > svg');
          const qaCount = document.querySelectorAll('#main .qa[data-qa]').length;
          return {
            hasTailSvg: !!(tailSvg && tailSvg.querySelectorAll('rect').length >= 4),
            settled: !pend && qaCount > ${prevQaCount},
          };
        })()`);
        if (st.hasTailSvg && !capturedMid && shotPrefix) {
          const shot = await send('Page.captureScreenshot', { format: 'png' });
          fs.writeFileSync(`/tmp/${shotPrefix}-mid.png`, Buffer.from(shot.data, 'base64'));
          capturedMid = true;
        }
        if (st.settled) break;
      }

      if (shotPrefix) {
        await sleep(150);
        const shot = await send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(`/tmp/${shotPrefix}-settled.png`, Buffer.from(shot.data, 'base64'));
      }

      const result = await ev(`(() => {
        const qas = [...document.querySelectorAll('#main .qa[data-qa]')];
        const lastQa = qas[qas.length - 1];
        const svg = lastQa && lastQa.querySelector('.dw > svg');
        const durations = window.__bench.frameDurations;
        const streamDurations = window.__bench.streamDurations;
        const closureDurations = window.__bench.closureDurations;
        const totalMs = durations.reduce((a, b) => a + b, 0);
        const streamTotalMs = streamDurations.reduce((a, b) => a + b, 0);
        const sortedStream = streamDurations.slice().sort((a, b) => a - b);
        const medianStreamMs = sortedStream.length ? sortedStream[Math.floor(sortedStream.length / 2)] : 0;
        const p95StreamMs = sortedStream.length ? sortedStream[Math.floor(sortedStream.length * 0.95)] : 0;
        const maxStreamMs = streamDurations.length ? Math.max(...streamDurations) : 0;
        const maxMs = durations.length ? Math.max(...durations) : 0;
        const longTasks50 = streamDurations.filter((d) => d > 50).length;
        return {
          settled: !!lastQa,
          streamSvgSanitizeCalls: window.__bench.streamSvgSanitizeCalls,
          streamSvgSanitizeBytes: window.__bench.streamSvgSanitizeBytes,
          totalSvgSanitizeCalls: window.__bench.totalSvgSanitizeCalls,
          previewBatchCalls: window.__bench.previewBatchCalls,
          fullBatchCalls: window.__bench.fullBatchCalls,
          totalMs: +totalMs.toFixed(2),
          streamTotalMs: +streamTotalMs.toFixed(2),
          medianStreamMs: +medianStreamMs.toFixed(2),
          p95StreamMs: +p95StreamMs.toFixed(2),
          maxStreamMs: +maxStreamMs.toFixed(2),
          closureMs: closureDurations.map((d) => +d.toFixed(2)),
          maxMs: +maxMs.toFixed(2),
          longTasks50,
          frameCount: durations.length,
          streamFrameCount: streamDurations.length,
          previewSnapshots: window.__bench.previewSnapshots,
          sawPreviewTag: window.__bench.sawPreviewTag,
          sawPreviewWithoutKatex: window.__bench.sawPreviewWithoutKatex,
          finalFixed: svg?.dataset.fixed === '1',
          finalIsPreview: svg?.dataset.vlPreview === '1',
          finalKatexCount: svg ? svg.querySelectorAll('foreignObject.vlm-fo .katex').length : 0,
          finalViewBox: svg ? svg.getAttribute('viewBox') : '',
        };
      })()`);

      console.log('[bench-result]', question.slice(0, 12), JSON.stringify(result));
      assert.equal(result.settled, true, `${question}: answer should settle`);
      assert(result.streamSvgSanitizeCalls <= 22, `${question}: expected <= 22 streaming SVG DOMPurify.sanitize calls, got ${result.streamSvgSanitizeCalls}`);
      // 200-frame unthrottled cumulative bytes ≈ 100 * svg.length (~850 KB+); throttled should cut > 80%
      assert(result.streamSvgSanitizeBytes < 220000, `${question}: expected >80% reduction in sanitized bytes, got ${result.streamSvgSanitizeBytes}`);
      assert(result.previewBatchCalls > 0, `${question}: should run lightweight streamingPreview batches`);
      assert(result.fullBatchCalls > 0, `${question}: should run full enhanceDrawingsBatch on closure`);
      assert(result.previewSnapshots.length >= 2, `${question}: should progressively update preview during streaming, got ${JSON.stringify(result.previewSnapshots)}`);
      assert.equal(result.sawPreviewTag, true, `${question}: streaming tail SVG should have vlPreview=1`);
      assert.equal(result.sawPreviewWithoutKatex, true, `${question}: streaming tail SVG should skip heavy KaTeX FO pass`);
      assert.equal(result.finalFixed, true, `${question}: settled SVG should be fixed`);
      assert.equal(result.finalIsPreview, false, `${question}: settled SVG must not remain in preview mode`);
      assert(result.finalKatexCount >= 4, `${question}: settled SVG should have KaTeX formulas rendered, got ${result.finalKatexCount}`);
      assert(result.medianStreamMs < 16.67, `${question}: median streaming frame should be < 16.67ms, got ${result.medianStreamMs}ms`);
      const singleFullRenderMs = result.closureMs.length ? Math.max(...result.closureMs) : 0;
      const maxAllowedStreamMs = Math.max(expectedBaselineMs * 0.25, singleFullRenderMs * 4);
      assert(
        result.streamTotalMs <= maxAllowedStreamMs,
        `${question}: expected streamTotalMs (${result.streamTotalMs}ms) <= ${maxAllowedStreamMs.toFixed(1)}ms (25% of ${expectedBaselineMs}ms baseline or 4x single closure ${singleFullRenderMs}ms)`,
      );
      return result;
    };

    const waitServerIdle = async () => {
      for (let i = 0; i < 60; i++) {
        const rev = await (await fetch(`${BASE}/${SLUG}/api/rev`)).json();
        if (!rev.live && !(rev.lives && rev.lives.length)) break;
        await sleep(50);
      }
    };

    const drawRes = await runScenario('BENCH_DRAW 测试 200 帧流式 draw 图', 1648.3, 'vl-bench-draw');
    await waitServerIdle();
    const stepsRes = await runScenario('BENCH_STEPS 测试 200 帧流式 steps 图', 1958.8, 'vl-bench-steps');
    console.log('[bench-draw]', JSON.stringify(drawRes));
    console.log('[bench-steps]', JSON.stringify(stepsRes));
  });
});

test('steps interactive flip in .pend-tail preserves step index through closure, suppresses partial strip telemetry, and narrows motionCtrl.sync away from historical .pend-done SVGs', async (t) => {
  if (!CHROME) { t.skip('Headless Chrome not found'); return; }

  const histDraw1 = JSON.stringify({
    t: 'view', kind: 'draw', title: '历史图一',
    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 80"><rect x="10" y="10" width="220" height="60" rx="8" fill="var(--accent-soft)" stroke="var(--accent)"/><text x="120" y="45" text-anchor="middle" fill="var(--ink)">历史图一</text></svg>',
  }) + '\n';
  const histDraw2 = JSON.stringify({
    t: 'view', kind: 'draw', title: '历史图二',
    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 80"><rect x="10" y="10" width="220" height="60" rx="8" fill="var(--ok-soft)" stroke="var(--ok)"/><circle cx="210" cy="40" r="8" fill="var(--ok)"><animate attributeName="opacity" values="0.3;1;0.3" dur="1.2s" repeatCount="indefinite"/></circle><text x="110" y="45" text-anchor="middle" fill="var(--ink)">历史图二</text></svg>',
  }) + '\n';
  const liveSteps = JSON.stringify({
    t: 'view',
    kind: 'steps',
    title: '交互分步图',
    steps: [
      { md: '第 1 步说明：基础状态' },
      { md: '第 2 步说明：中间演化' },
      { md: '第 3 步说明：最终稳态' },
    ],
    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 420 140"><rect data-step="1" x="20" y="25" width="110" height="80" rx="8" fill="var(--accent-soft)" stroke="var(--accent)"/><text data-step="1" x="75" y="70" text-anchor="middle" fill="var(--ink)">$x_1$</text><rect data-step="2" x="155" y="25" width="110" height="80" rx="8" fill="var(--ok-soft)" stroke="var(--ok)"/><text data-step="2" x="210" y="70" text-anchor="middle" fill="var(--ink)">$x_2$</text><rect data-step="3" x="290" y="25" width="110" height="80" rx="8" fill="var(--sheet)" stroke="var(--line)"/><text data-step="3" x="345" y="70" text-anchor="middle" fill="var(--ink)">$x_3$</text></svg>',
  }) + '\n';
  const badDraw = JSON.stringify({
    t: 'view',
    kind: 'draw',
    title: '含违规标签测试图',
    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 80"><rect x="10" y="10" width="220" height="60" rx="8" fill="var(--accent-soft)" stroke="var(--accent)"/><text x="120" y="45" text-anchor="middle" fill="var(--ink)">安全内容</text><script>window.__xss=1</script></svg>',
  }) + '\n';

  const interactiveCheck = validateAnswer(histDraw1 + histDraw2 + liveSteps);
  assert.equal(interactiveCheck.ok, true, `interactive sample must pass validateAnswer: ${JSON.stringify(interactiveCheck.errors)}`);

  const mockClaude = `#!/usr/bin/env node
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const delta = (t) => emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: t } } });

const H1 = ${JSON.stringify(histDraw1)};
const H2 = ${JSON.stringify(histDraw2)};
const ST = ${JSON.stringify(liveSteps)};
const BAD = ${JSON.stringify(badDraw)};

let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { prompt += c; });
process.stdin.on('end', async () => {
  if (prompt.includes('TELEMETRY_STRIP_TEST')) {
    const idx = BAD.indexOf('<script>');
    // Stream up to and including <script> while still unclosed JSON (streaming preview)
    delta(BAD.slice(0, idx + 28));
    await sleep(1500);
    // Now close the JSON block so it moves to .pend-done and reports real strip telemetry
    delta(BAD.slice(idx + 28));
    await sleep(300);
    emit({ type: 'result', subtype: 'success', is_error: false, result: BAD });
    return;
  }
  delta(H1);
  await sleep(120);
  delta(H2);
  await sleep(120);
  // Send steps metadata + first half of SVG so user can interact with .pend-tail
  const svgStart = ST.indexOf('<svg');
  delta(ST.slice(0, svgStart + 140));
  await sleep(500);
  // Stream remaining SVG slowly over ~2.8s so test can click Next and instrument historical SVGs even under CI load
  const rest = ST.slice(svgStart + 140);
  const stepSize = Math.ceil(rest.length / 16);
  for (let i = 0; i < rest.length; i += stepSize) {
    delta(rest.slice(i, i + stepSize));
    await sleep(170);
  }
  await sleep(150);
  emit({ type: 'result', subtype: 'success', is_error: false, result: H1 + H2 + ST });
});
`;

  await withMockServerAndChrome(mockClaude, async ({ BASE, SLUG, ev }) => {
    await ev(`(() => {
      const inp = document.getElementById('ask-input');
      inp.value = '请展示历史图和交互分步图';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('btn-send').click();
    })()`);

    // Wait until 2 historical SVGs are in .pend-done AND steps view is live in .pend-tail
    let ready = false;
    for (let i = 0; i < 60; i++) {
      await sleep(60);
      ready = await ev(`(() => {
        const p = document.querySelector('[data-pend]');
        if (!p) return false;
        const doneSvgs = p.querySelectorAll(':scope > .pend-done .dw > svg');
        const tailSt = p.querySelector(':scope > .pend-tail .st');
        return doneSvgs.length === 2 && !!tailSt && tailSt.querySelectorAll('.st-frame').length === 3;
      })()`);
      if (ready) break;
    }
    assert.equal(ready, true, 'Expected 2 historical SVGs in .pend-done and live steps in .pend-tail');

    // Instrument historical .dw > svg nodes in .pend-done AND click Next twice in .pend-tail
    await ev(`(() => {
      window.__histSvgScanCount = 0;
      const doneSvgs = document.querySelectorAll('[data-pend] > .pend-done .dw > svg');
      doneSvgs.forEach((svg) => {
        const orig = svg.querySelector.bind(svg);
        svg.querySelector = function(sel) {
          if (String(sel || '').includes('animate')) window.__histSvgScanCount++;
          return orig(sel);
        };
      });
      const tailSt = document.querySelector('[data-pend] > .pend-tail .st');
      tailSt.querySelector('[data-stmove="1"]').click();
      tailSt.querySelector('[data-stmove="1"]').click();
    })()`);

    // Wait mid-stream for throttled tail updates to occur while still streaming
    await sleep(550);
    const midState = await ev(`(() => {
      const p = document.querySelector('[data-pend]');
      const tailSt = p && p.querySelector(':scope > .pend-tail .st');
      return {
        stillPending: !!p,
        tailStepIdx: tailSt ? [...tailSt.querySelectorAll('.st-frame')].findIndex((f) => f.classList.contains('on')) : -1,
        histSvgScanCount: window.__histSvgScanCount,
      };
    })()`);

    assert.equal(midState.stillPending, true, 'Should still be streaming while checking mid-stream state');
    assert.equal(midState.tailStepIdx, 2, 'User-selected step index 2 must survive throttled .pend-tail updates');
    assert.equal(midState.histSvgScanCount, 0, 'Streaming tail updates must NOT traverse historical .dw svg nodes in .pend-done');

    // Wait for answer to settle
    for (let i = 0; i < 80; i++) {
      await sleep(80);
      const settled = await ev(`!document.querySelector('[data-pend]') && document.querySelectorAll('#main .qa[data-qa]').length === 1`);
      if (settled) break;
    }

    const finalState = await ev(`(() => {
      const qa = document.querySelector('#main .qa[data-qa]');
      const st = qa && qa.querySelector('.st');
      const stepSvg = st && st.querySelector('.dw > svg');
      return {
        settled: !!qa,
        activeStepIdx: st ? [...st.querySelectorAll('.st-frame')].findIndex((f) => f.classList.contains('on')) : -1,
        stepKatexCount: stepSvg ? stepSvg.querySelectorAll('foreignObject.vlm-fo .katex').length : 0,
        histSvgScanCount: window.__histSvgScanCount,
      };
    })()`);

    assert.equal(finalState.settled, true, 'Answer should settle');
    assert.equal(finalState.activeStepIdx, 2, 'Step index 2 chosen during streaming must be preserved after closure and settle');
    assert.equal(finalState.stepKatexCount, 3, 'Closed steps SVG should have all 3 KaTeX formulas rendered');
    assert.equal(finalState.histSvgScanCount, 0, 'Historical SVGs in .pend-done must never have been rescanned during streaming');

    // Wait for composer button to re-enable AND server branch lock to release before sending next question
    for (let i = 0; i < 60; i++) {
      const enabled = await ev(`!document.getElementById('btn-send').disabled`);
      const rev = await (await fetch(`${BASE}/${SLUG}/api/rev`)).json();
      if (enabled && !rev.live && !(rev.lives && rev.lives.length)) break;
      await sleep(50);
    }
    await ev(`(() => {
      const inp = document.getElementById('ask-input');
      inp.value = 'TELEMETRY_STRIP_TEST 验证剥离遥测仅在块闭合时上报';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('btn-send').click();
    })()`);

    // Wait until .pend-tail has rendered the preview SVG (which contains stripped <script>)
    let sawTailBadSvg = false;
    for (let i = 0; i < 40; i++) {
      await sleep(40);
      sawTailBadSvg = await ev(`!!document.querySelector('[data-pend] > .pend-tail .dw > svg')`);
      if (sawTailBadSvg) break;
    }
    assert.equal(sawTailBadSvg, true, 'Streaming preview of SVG with <script> should render sanitized preview');
    const midTelemetry = await (await fetch(`${BASE}/${SLUG}/api/telemetry`)).json();
    assert.equal(midTelemetry.svgStrips?.total || 0, 0, 'Streaming preview must not report partial strip telemetry');

    // Wait for block closure into .pend-done (and POST /api/telemetry)
    let finalTelemetry = null;
    for (let i = 0; i < 40; i++) {
      finalTelemetry = await (await fetch(`${BASE}/${SLUG}/api/telemetry`)).json();
      if ((finalTelemetry.svgStrips?.total || 0) > 0) break;
      await sleep(80);
    }
    assert((finalTelemetry.svgStrips?.total || 0) >= 1, `Closed block with <script> must report real svgStrips telemetry, got ${JSON.stringify(finalTelemetry)}`);
    const xssCheck = await ev(`!window.__xss && !document.querySelector('svg script')`);
    assert.equal(xssCheck, true, 'Disallowed <script> must be stripped in both preview and closed SVG');
  });
});
