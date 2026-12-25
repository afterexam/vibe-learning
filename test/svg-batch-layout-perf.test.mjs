// 回归与性能门禁：跨 SVG 分阶段读写批处理与样式表 fill 规则预索引。
// 在无头 Chrome + CDP Performance.getMetrics 下验证：
// 1. N = 10 / 20 / 40 张 SVG 批量初始化（enhanceDrawingsBatch）的 LayoutCount 保持 O(1)（<= 8），不随 N 线性增长；
// 2. N = 40 张 SVG 字体就绪重排（retightenAllMathFOs）的 LayoutCount <= 6；
// 3. 单批次内 document.styleSheets 扫描次数 <= 1，且跨批次动态插入 <style> 仍能生效；
// 4. 批量管线与逐图 enhanceDrawing 的 DOM/几何输出完全等价；
// 5. template.html（fixDrawings、settleStepSvgs）与 home.html（fixIds）均已接入批量接口。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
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

async function withCdpPage(url, fn) {
  const cdpPort = await getFreePort();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-svg-batch-cdp-'));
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
    await send('Page.navigate', { url });
    await sleep(600);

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

function buildBenchHtml() {
  const vendorUrl = pathToFileURL(VENDOR).href;
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <link rel="stylesheet" href="${vendorUrl}/katex/katex.min.css">
  <link rel="stylesheet" href="${vendorUrl}/vl-theme.css">
  <link rel="stylesheet" href="${vendorUrl}/vl-svg.css">
  <style>
    body { margin: 0; padding: 16px; background: var(--bg); color: var(--ink); font-family: sans-serif; }
    .dw { margin: 12px 0; max-width: 720px; overflow-x: auto; }
    .accent-label { fill: var(--accent); }
  </style>
  <script src="${vendorUrl}/katex/katex.min.js"></script>
  <script src="${vendorUrl}/vl-svg.js"></script>
</head>
<body>
  <div id="stage"></div>
  <script>
    window.__makeSvgMarkup = function(i) {
      return '<div class="dw"><svg viewBox="0 0 420 140">' +
        '<defs><linearGradient id="g"><stop offset="0%" stop-color="#3b82f6"/></linearGradient></defs>' +
        '<rect x="10" y="10" width="400" height="120" rx="8" fill="url(#g)" opacity="0.1"/>' +
        '<g class="grp"><text x="210" y="46" text-anchor="middle" font-size="15">公式 ' + i + '：$E = mc^2 + \\\\sqrt{x^2+y^2}$</text></g>' +
        '<text class="accent-label" x="210" y="50" text-anchor="middle" font-size="14">重叠说明 $\\\\frac{a}{b}$</text>' +
        '<text x="360" y="110" font-size="13">超出右边界的长标注文本 ' + i + '</text>' +
      '</svg></div>';
    };
    window.__installStyleSheetCounter = function() {
      const desc = Object.getOwnPropertyDescriptor(Document.prototype, 'styleSheets');
      window.__styleSheetScans = 0;
      Object.defineProperty(document, 'styleSheets', {
        configurable: true,
        get() {
          window.__styleSheetScans++;
          return desc.get.call(this);
        },
      });
    };
  </script>
</body>
</html>`;
}

test('template.html and home.html wire fixDrawings, settleStepSvgs, and fixIds to batched VLSvg APIs', () => {
  const tmpl = fs.readFileSync(path.join(REPO, 'template.html'), 'utf8');
  const home = fs.readFileSync(path.join(REPO, 'home.html'), 'utf8');
  const svgJs = fs.readFileSync(path.join(VENDOR, 'vl-svg.js'), 'utf8');

  assert.match(svgJs, /function\s+enhanceDrawingsBatch\b/);
  assert.match(svgJs, /function\s+buildFillRuleIndex\b/);
  assert.match(tmpl, /function\s+fixDrawings[\s\S]*?VLS\.enhanceDrawingsBatch\(/);
  assert.match(tmpl, /settleStepSvgs[\s\S]*?VLS\.tightenMathFOsBatch\([\s\S]*?VLS\.resolveTextCollisionsBatch\([\s\S]*?VLS\.fitSvgViewBoxBatch\([\s\S]*?VLS\.enforceSvgMinWidthBatch\(/);
  assert.match(home, /function\s+fixIds[\s\S]*?VLS\.enhanceDrawingsBatch\(/);
});

test('CDP benchmark: enhanceDrawingsBatch and retightenAllMathFOs keep LayoutCount O(1) and styleSheets scan count at 1', { skip: !CHROME }, async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-svg-batch-html-'));
  const htmlFile = path.join(tmpDir, 'bench.html');
  fs.writeFileSync(htmlFile, buildBenchHtml());

  try {
    await withCdpPage(pathToFileURL(htmlFile).href, async ({ evaluate, getMetrics }) => {
      await evaluate('window.__installStyleSheetCounter(); document.fonts.ready');

      const results = {};
      for (const n of [10, 20, 40]) {
        await evaluate(`(() => {
          const stage = document.getElementById('stage');
          let html = '';
          for (let i = 0; i < ${n}; i++) html += window.__makeSvgMarkup(i);
          stage.innerHTML = html;
          void stage.offsetHeight;
          window.__styleSheetScans = 0;
        })()`);

        const beforeInit = await getMetrics();
        const initInfo = await evaluate(`(() => {
          const svgs = [...document.querySelectorAll('#stage .dw > svg')];
          const items = svgs.map((svg, i) => ({
            svg,
            options: { label: '图 ' + i, idPrefix: 'b' + i + '-', titleIdPrefix: 'b' + i + '-t-', enforceMinWidth: true },
          }));
          const t0 = performance.now();
          const count = window.VLSvg.enhanceDrawingsBatch(items);
          const ms = performance.now() - t0;
          return {
            count,
            ms: +ms.toFixed(2),
            styleSheetScans: window.__styleSheetScans,
            foCount: document.querySelectorAll('#stage foreignObject.vlm-fo').length,
          };
        })()`);
        const afterInit = await getMetrics();

        // 模拟字体加载后公式尺寸变化，确保 retightenAllMathFOs 触发全量 40 张图重排
        await evaluate(`(() => {
          document.querySelectorAll('#stage .vlm-box').forEach((box) => {
            box.style.fontSize = '18px';
          });
          void document.getElementById('stage').offsetHeight;
        })()`);

        const beforeRetighten = await getMetrics();
        const retightenMs = await evaluate(`(() => {
          const t0 = performance.now();
          window.VLSvg.retightenAllMathFOs();
          return +(performance.now() - t0).toFixed(2);
        })()`);
        const afterRetighten = await getMetrics();

        results[n] = {
          initLayouts: afterInit.LayoutCount - beforeInit.LayoutCount,
          initRecalcStyles: afterInit.RecalcStyleCount - beforeInit.RecalcStyleCount,
          initMs: initInfo.ms,
          styleSheetScans: initInfo.styleSheetScans,
          foCount: initInfo.foCount,
          retightenLayouts: afterRetighten.LayoutCount - beforeRetighten.LayoutCount,
          retightenMs,
        };
      }

      for (const n of [10, 20, 40]) {
        const r = results[n];
        assert.equal(r.foCount, n * 2, `N=${n}: expected ${n * 2} rendered math foreignObjects`);
        assert.ok(r.initLayouts <= 8, `N=${n}: enhanceDrawingsBatch LayoutCount=${r.initLayouts} must be <= 8 (results=${JSON.stringify(results)})`);
        assert.ok(r.retightenLayouts <= 6, `N=${n}: retightenAllMathFOs LayoutCount=${r.retightenLayouts} must be <= 6 (results=${JSON.stringify(results)})`);
        assert.equal(r.styleSheetScans, 1, `N=${n}: document.styleSheets should be scanned exactly once per batch, got ${r.styleSheetScans}`);
      }
      // 确认 LayoutCount 不随 N 线性增长（N=40 与 N=10 差值 <= 2）
      assert.ok(
        Math.abs(results[40].initLayouts - results[10].initLayouts) <= 2,
        `LayoutCount must remain O(1) across N=10..40: ${JSON.stringify(results)}`,
      );
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('enhanceDrawingsBatch matches single-SVG enhanceDrawing output and picks up dynamically inserted <style>', { skip: !CHROME }, async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-svg-batch-parity-'));
  const htmlFile = path.join(tmpDir, 'parity.html');
  fs.writeFileSync(htmlFile, buildBenchHtml());

  try {
    await withCdpPage(pathToFileURL(htmlFile).href, async ({ evaluate }) => {
      const parity = await evaluate(`(() => {
        const mixedSvg = '<div class="dw"><svg viewBox="0 0 420 150">' +
          '<rect x="10" y="10" width="400" height="130" rx="8" fill="none" stroke="#999"/>' +
          '<text x="210" y="45" text-anchor="middle" font-size="15">前缀 <tspan dx="4" class="accent-label">$x^2 + y^2$</tspan> 后缀</text>' +
          '<text x="210" y="48" text-anchor="middle" font-size="14">重叠文字</text>' +
          '<text x="370" y="120" font-size="13">超出右边界的长标注</text>' +
        '</svg></div>';
        const makeBatch = (id) => {
          const wrap = document.createElement('div');
          wrap.id = id;
          wrap.innerHTML = window.__makeSvgMarkup(0) + mixedSvg;
          document.getElementById('stage').appendChild(wrap);
          return [...wrap.querySelectorAll('.dw > svg')];
        };

        const batchSvgs = makeBatch('batch-wrap');
        const singleSvgs = makeBatch('single-wrap');

        window.VLSvg.enhanceDrawingsBatch(batchSvgs.map((svg, i) => ({
          svg,
          options: { label: '对比 ' + i, idPrefix: 'p' + i + '-', titleIdPrefix: 'p' + i + '-t-', enforceMinWidth: true },
        })));
        singleSvgs.forEach((svg, i) => {
          window.VLSvg.enhanceDrawing(svg, {
            label: '对比 ' + i, idPrefix: 'p' + i + '-', titleIdPrefix: 'p' + i + '-t-', enforceMinWidth: true,
          });
        });

        const snapshot = (svgs) => svgs.map((svg) => ({
          viewBox: svg.getAttribute('viewBox'),
          minWidth: svg.style.minWidth,
          vlSvgMinW: svg.style.getPropertyValue('--vl-svg-min-w'),
          maxWidth: svg.style.maxWidth,
          fos: [...svg.querySelectorAll('foreignObject.vlm-fo')].map((fo) => ({
            x: fo.getAttribute('x'),
            y: fo.getAttribute('y'),
            w: fo.getAttribute('width'),
            h: fo.getAttribute('height'),
            transform: fo.getAttribute('transform') || '',
            color: fo.querySelector('.vlm-box')?.style.color || '',
          })),
          texts: [...svg.querySelectorAll('text')].map((t) => ({
            text: t.textContent,
            transform: t.getAttribute('transform') || '',
          })),
        }));

        // 动态插入新 <style> 后发起下一批次，验证 fill 规则索引不会过期
        const dynStyle = document.createElement('style');
        dynStyle.textContent = '.dyn-fill { fill: rgb(12, 134, 88); }';
        document.head.appendChild(dynStyle);
        const dynWrap = document.createElement('div');
        dynWrap.innerHTML = '<div class="dw"><svg viewBox="0 0 300 100"><text class="dyn-fill" x="150" y="50" text-anchor="middle" font-size="16">$a + b$</text></svg></div>';
        document.getElementById('stage').appendChild(dynWrap);
        const dynSvg = dynWrap.querySelector('svg');
        window.VLSvg.enhanceDrawingsBatch([{ svg: dynSvg, options: { label: '动态样式', enforceMinWidth: false } }]);
        const dynColor = dynSvg.querySelector('.vlm-box')?.style.color || '';

        return {
          batch: snapshot(batchSvgs),
          single: snapshot(singleSvgs),
          dynColor,
        };
      })()`);

      assert.deepEqual(parity.batch, parity.single, 'Batch pipeline output must match single-SVG pipeline');
      assert.equal(parity.dynColor, 'rgb(12, 134, 88)', 'Dynamically inserted <style> fill rule must be picked up by subsequent batch');
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
