// 回归：统一多视图公式渲染管线、SVG 混排节点遍历、.st.layer 分步图重测重置、formula 卡片规范化与 9 类结构化视图行内公式
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { renderTopic, HERE } from '../render.mjs';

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

function buildHtml(tmpRoot, qas, { disableKatex = false } = {}) {
  const topicDir = path.join(tmpRoot, 'unified-math');
  fs.mkdirSync(path.join(topicDir, 'data', 'qa'), { recursive: true });
  fs.writeFileSync(path.join(topicDir, 'topic.json'), JSON.stringify({
    slug: 'unified-math',
    title: '统一公式管线回归测试',
    scope: '验证 SVG 混排、分步重测、公式卡片与 9 类结构化视图',
    learner: '测试',
    starters: ['测试'],
  }));
  let baseHtml = renderTopic(topicDir).replaceAll('"/_vendor/', '"' + pathToFileURL(path.join(HERE, 'vendor')).href + '/');
  if (disableKatex) {
    baseHtml = baseHtml.replace(/<script src="[^"]*katex\.min\.js"><\/script>/, '');
  }
  const probe = `<script>
try { localStorage.setItem('vl-tour-learn', '1'); localStorage.setItem('vl-tour-home', '1'); } catch {}
window.__VL_DATA = ${JSON.stringify({ qa: qas }).replace(/</g, '\\u003c')};
</script>`;
  const file = path.join(tmpRoot, 'index.html');
  fs.writeFileSync(file, baseHtml.replace('<div class="app"', () => probe + '\n<div class="app"'));
  return file;
}

async function withCdpPage(url, { width = 1280, height = 900, waitForKatex = true } = {}, fn) {
  const cdpPort = await getFreePort();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-cdp-math-'));
  const chromeProc = spawn(CHROME, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${userDataDir}`,
    `--window-size=${width},${height}`,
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
    let lastErr = '';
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
          lastErr = 'no page target';
        }
      } catch (e) { lastErr = e?.message || String(e); }
      await sleep(150);
    }
    if (!wsUrl) throw new Error(`Timed out waiting for Chrome CDP: ${lastErr}\n${chromeStderr}`);

    ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', (err) => reject(new Error(`CDP WS error: ${err?.message || err}`)), { once: true });
    });

    let cid = 0;
    const pend = new Map();
    ws.addEventListener('message', (m) => {
      const o = JSON.parse(m.data);
      if (o.id && pend.has(o.id)) { pend.get(o.id)(o.result); pend.delete(o.id); }
    });
    const send = (method, params = {}) => new Promise((r) => {
      const i = ++cid;
      pend.set(i, r);
      ws.send(JSON.stringify({ id: i, method, params }));
    });
    const ev = async (expr) => {
      const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
      if (r?.exceptionDetails) throw new Error('Browser error: ' + JSON.stringify(r.exceptionDetails));
      return r?.result?.value;
    };

    await send('Page.enable');
    await send('Runtime.enable');
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 500 });
    await send('Page.navigate', { url });

    for (let i = 0; i < 60; i++) {
      const ready = await ev(`(async () => {
        if (document.readyState !== 'complete') return false;
        if (!document.querySelector('.qa')) return false;
        if (${waitForKatex ? 'true' : 'false'} && !document.querySelector('.katex')) return false;
        if (document.fonts && document.fonts.ready) await document.fonts.ready;
        return true;
      })()`);
      if (ready) break;
      await sleep(100);
    }
    await sleep(200);

    return await fn({ send, ev });
  } finally {
    try { ws?.close(); } catch {}
    if (!chromeExit) {
      try { chromeProc.kill('SIGKILL'); } catch {}
      await new Promise((r) => {
        const t = setTimeout(r, 1500);
        chromeProc.once('exit', () => { clearTimeout(t); r(); });
      });
    }
    try { fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
  }
}

test('SVG mixed direct text nodes + positioned tspans and all 4 math delimiters render as foreignObject.vlm-fo', { skip: !CHROME }, async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-svg-mixed-'));
  try {
    const qas = [{
      id: 'qa-svg-mixed',
      at: 'Thu 2026-01-01 8:00 AM CST (UTC+08:00)',
      q: 'SVG 混排与四类定界符',
      blocks: [{
        t: 'view',
        kind: 'draw',
        title: 'SVG 混排公式测试',
        alt: 'SVG 混排公式与四类定界符',
        svg: `<svg viewBox="0 0 720 300">
          <rect x="16" y="16" width="688" height="268" rx="10" style="fill:var(--sheet);stroke:var(--rule)"/>
          <text class="mixed-case" x="360" y="60" text-anchor="middle" font-size="15">
            质能方程 $E = mc^2$
            <tspan x="360" dy="34">勾股定理 $$a^2 + b^2 = c^2$$</tspan>
            <tspan class="plain-keep" x="360" dy="34">普通说明：价格 $100 不算公式</tspan>
            <tspan x="360" dy="34">行内括号 \\(x + y = z\\)</tspan>
          </text>
          <text class="standalone-bracket" x="360" y="210" text-anchor="middle" font-size="15">\\[\\frac{1}{2}mv^2\\]</text>
          <text class="currency-only" x="360" y="250" text-anchor="middle" font-size="14">预算 $100 到 $200</text>
        </svg>`,
      }],
    }];
    const file = buildHtml(tmpRoot, qas);

    await withCdpPage(pathToFileURL(file).href, {}, async ({ ev }) => {
      const res = await ev(`(() => {
        const svg = document.querySelector('.dw > svg');
        const fos = [...svg.querySelectorAll('foreignObject.vlm-fo')].map((fo) => ({
          cls: fo.getAttribute('class') || '',
          y: parseFloat(fo.dataset.vlmY),
          katexCount: fo.querySelectorAll('.katex').length,
          mathmlCount: fo.querySelectorAll('.katex-mathml').length,
          text: fo.textContent || '',
        }));
        const plainTspan = svg.querySelector('tspan.plain-keep');
        const currencyText = svg.querySelector('text.currency-only');
        const rawTextContent = [...svg.querySelectorAll('text')].map((t) => t.textContent || '').join(' ');
        return {
          fos,
          plainTspan: plainTspan ? {
            x: plainTspan.getAttribute('x'),
            y: plainTspan.getAttribute('y'),
            dy: plainTspan.getAttribute('dy'),
            text: plainTspan.textContent,
          } : null,
          currencyText: currencyText ? currencyText.textContent : null,
          rawTextContent,
        };
      })()`);

      assert.equal(res.fos.length, 4, `expected 4 foreignObject.vlm-fo (direct text + 2 math tspans + standalone \\[...\\]), got ${res.fos.length}`);
      for (const fo of res.fos) {
        assert.ok(fo.katexCount >= 1, `foreignObject should render .katex: ${JSON.stringify(fo)}`);
        assert.equal(fo.mathmlCount, 0, 'foreignObject must not contain .katex-mathml');
        assert.doesNotMatch(fo.text, /\$\$|\\\(|\\\[/, `raw LaTeX delimiters should not remain: ${fo.text}`);
      }
      // Verify vertical ordering of mixed segments: 60, 94, 162, 210
      assert.equal(res.fos[0].y, 60, 'direct text node formula placed at y=60');
      assert.equal(res.fos[1].y, 94, 'first math tspan placed at y=94');
      assert.equal(res.fos[2].y, 162, 'second math tspan placed at y=162');
      assert.equal(res.fos[3].y, 210, 'standalone \\[...\\] placed at y=210');

      assert.ok(res.plainTspan, 'non-math tspan should be preserved in <text>');
      assert.equal(res.plainTspan.x, '360', 'preserved tspan keeps absolute x');
      assert.equal(res.plainTspan.y, '128', 'preserved tspan gets computed absolute y=128');
      assert.equal(res.plainTspan.dy, null, 'preserved tspan removes relative dy');
      assert.match(res.plainTspan.text, /\$100/, 'currency $100 stays literal');

      assert.equal(res.currencyText, '预算 $100 到 $200', 'currency-only <text> is not converted to math');
      assert.doesNotMatch(res.rawTextContent, /E = mc\^2|a\^2 \+ b\^2|x \+ y = z|\\frac/, 'no raw LaTeX left in <text> nodes');
    });
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('.st.layer retighten resets text nudges on font shrink and prevents overlap on font grow', { skip: !CHROME }, async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-step-retighten-'));
  try {
    // Same collision geometry in both standalone draw and .st.layer step SVG:
    // formula at y=60 and label at y=74 intentionally collide so resolveTextCollisions nudges the label downward.
    const svgBody = `<svg viewBox="0 0 600 180">
      <rect x="10" y="10" width="580" height="160" rx="8" style="fill:var(--sheet);stroke:var(--rule)"/>
      <text class="top-formula" x="300" y="60" text-anchor="middle" font-size="16">$\\frac{a^2 + b^2}{c + d} = E$</text>
      <text class="below-label" x="300" y="74" text-anchor="middle" font-size="14">下方说明标签</text>
    </svg>`;

    const qas = [
      {
        id: 'qa-draw-ref',
        at: 'Thu 2026-01-01 8:00 AM CST (UTC+08:00)',
        q: '独立 draw 对照图',
        blocks: [{ t: 'view', kind: 'draw', title: '独立图', alt: '独立图', svg: svgBody }],
      },
      {
        id: 'qa-step-layer',
        at: 'Thu 2026-01-01 8:01 AM CST (UTC+08:00)',
        q: '分步 .st.layer 图',
        blocks: [{
          t: 'view',
          kind: 'steps',
          title: '分步图',
          alt: '分步图',
          steps: [{ md: '第一步' }, { md: '第二步' }],
          svg: svgBody,
        }],
      },
    ];
    const file = buildHtml(tmpRoot, qas);

    await withCdpPage(pathToFileURL(file).href, {}, async ({ ev }) => {
      const res = await ev(`(async () => {
        const drawSvg = document.querySelectorAll('.qa')[0].querySelector('.dw > svg');
        const stepSvg = document.querySelectorAll('.qa')[1].querySelector('.st.layer .dw > svg');

        const measure = (svg) => {
          const fo = svg.querySelector('foreignObject.vlm-fo.top-formula');
          const span = fo.querySelector('.vlm');
          const lbl = svg.querySelector('text.below-label');
          const fr = span.getBoundingClientRect();
          const lr = lbl.getBoundingClientRect();
          const overlapY = Math.max(0, Math.min(fr.bottom, lr.bottom) - Math.max(fr.top, lr.top));
          const m = (lbl.getAttribute('transform') || '').match(/translate\\(0,\\s*([\\d.-]+)\\)/);
          return {
            nudgeY: m ? parseFloat(m[1]) : 0,
            overlapY,
            foH: parseFloat(fo.getAttribute('height')),
          };
        };

        const triggerFontRetighten = async (scaleFontPx) => {
          for (const svg of [drawSvg, stepSvg]) {
            const box = svg.querySelector('foreignObject.vlm-fo.top-formula .vlm-box');
            box.style.fontSize = scaleFontPx + 'px';
          }
          document.fonts.dispatchEvent(new Event('loadingdone'));
          await new Promise((r) => setTimeout(r, 80));
        };

        const initial = { draw: measure(drawSvg), step: measure(stepSvg) };

        // 1. Font shrink (e.g. 16px -> 10px): stale nudge must drop back to match standalone draw
        await triggerFontRetighten(10);
        const afterShrink = { draw: measure(drawSvg), step: measure(stepSvg) };

        // 2. Font grow (e.g. 10px -> 28px): must not lose prior nudge or overlap
        await triggerFontRetighten(28);
        const afterGrow = { draw: measure(drawSvg), step: measure(stepSvg) };

        return { initial, afterShrink, afterGrow };
      })()`);

      assert.ok(res.initial.draw.nudgeY > 0, `initial draw should nudge colliding label (got ${res.initial.draw.nudgeY})`);
      assert.ok(Math.abs(res.initial.step.nudgeY - res.initial.draw.nudgeY) <= 0.5, 'initial step and draw nudges match');

      // After font shrink, step nudge must drop back to match standalone draw baseline
      assert.ok(res.afterShrink.step.nudgeY < res.initial.step.nudgeY, `shrink should reduce nudge (${res.afterShrink.step.nudgeY} < ${res.initial.step.nudgeY})`);
      assert.ok(
        Math.abs(res.afterShrink.step.nudgeY - res.afterShrink.draw.nudgeY) <= 0.5,
        `after shrink, .st.layer nudge (${res.afterShrink.step.nudgeY}) must match standalone draw (${res.afterShrink.draw.nudgeY})`,
      );
      assert.equal(res.afterShrink.step.overlapY, 0, 'no overlap after font shrink');

      // After font grow, vertical overlap must be 0 and match standalone draw
      assert.equal(res.afterGrow.step.overlapY, 0, `after font grow, .st.layer vertical overlap must be 0 (got ${res.afterGrow.step.overlapY}px)`);
      assert.equal(res.afterGrow.draw.overlapY, 0, 'standalone draw vertical overlap is 0');
      assert.ok(
        Math.abs(res.afterGrow.step.nudgeY - res.afterGrow.draw.nudgeY) <= 0.5,
        `after grow, .st.layer nudge (${res.afterGrow.step.nudgeY}) must match standalone draw (${res.afterGrow.draw.nudgeY})`,
      );
    });
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('RENDER.formula normalizes delimiters/control chars with output:html and all 9 structured views render inline math safely', { skip: !CHROME }, async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-views-math-'));
  try {
    const qas = [{
      id: 'qa-all-views',
      at: 'Thu 2026-01-01 8:00 AM CST (UTC+08:00)',
      q: '公式卡片与 9 类结构化视图',
      blocks: [
        {
          t: 'view',
          kind: 'formula',
          title: '公式卡片-美元定界符与控制字符',
          alt: '质能与分式',
          // Contains $$...$$ AND raw form-feed \f (from JSON \frac mistake)
          tex: '$$E = \frac{mc^2}{\\sqrt{1 - v^2/c^2}}$$',
          parts: [
            { sym: '\\(E\\)', means: '总能量 $E$' },
            { sym: '\\[\\frac{v}{c}\\]', means: '速度比，预算 $100 不是公式' },
          ],
          read: '当 $v \\to 0$ 时退化为 $$E = mc^2$$。',
        },
        {
          t: 'view',
          kind: 'tree',
          title: '树视图',
          alt: '树',
          root: {
            name: '复杂度 $O(n \\log n)$',
            note: '分治下界 $\\Omega(n \\log n)$',
            children: [{ name: '归并排序 $T(n) = 2T(n/2) + O(n)$', note: '稳定' }],
          },
        },
        {
          t: 'view',
          kind: 'web',
          title: '关系网视图',
          alt: '关系网',
          center: { name: '能量 $E$', note: '单位 $\\text{J}$' },
          links: [{ rel: 'part', name: '质量 $m$', note: '$E = mc^2$' }],
        },
        {
          t: 'view',
          kind: 'compare',
          title: '对比视图',
          alt: '对比',
          items: [{ name: '快排 $O(n\\log n)$' }, { name: '冒泡 $O(n^2)$' }],
          rows: [{ aspect: '最坏时间 $T_{\\max}$', values: ['$O(n^2)$', '$O(n^2)$'] }],
          bottom: '平均来看 $n\\log n \\ll n^2$。',
        },
        {
          t: 'view',
          kind: 'cause',
          title: '因果链视图',
          alt: '因果链',
          chain: [{ text: '步长满足 $\\eta > \\frac{2}{L}$' }, { text: '梯度下降发散 $\\|x_k\\| \\to \\infty$' }],
          flip: '反过来想：若 $0 < \\eta < \\frac{1}{L}$ 则收敛。',
        },
        {
          t: 'view',
          kind: 'analogy',
          title: '类比视图',
          alt: '类比',
          source: '梯度 $\\nabla f$',
          pairs: [{ real: '参数更新 $w_{t+1} = w_t - \\eta g_t$', like: '下山走一步 $\\Delta h < 0$' }],
          breaks: '高维鞍点 $\\det(H) < 0$ 时地形更复杂。',
        },
        {
          t: 'view',
          kind: 'layers',
          title: '层级视图',
          alt: '层级',
          label: '从 $L_1$ 到 $L_2$',
          layers: [{ name: '外层 $f(x)$', note: '复杂度 $O(n)$' }, { name: '内层 $g(x)$', note: '复杂度 $O(1)$' }],
        },
        {
          t: 'view',
          kind: 'instance',
          title: '代码实例视图',
          alt: '代码实例',
          code: 'const price = "$100";\nconst expr = "$E=mc^2$";\nconst total = $a + $b;',
          marks: [{ line: 2, note: '这里计算复杂度为 $O(n\\log n)$' }],
        },
        {
          t: 'view',
          kind: 'instance',
          title: '键值实例视图',
          alt: '键值实例',
          rows: [{ label: '时间复杂度 $T(n)$', value: '$O(n\\log n)$' }],
        },
        {
          t: 'view',
          kind: 'timeline',
          title: '时间线视图',
          alt: '时间线',
          events: [{ when: '$t = 0$', what: '初始化 $x_0$', note: '误差 $\\epsilon_0$' }],
        },
        {
          t: 'view',
          kind: 'scale',
          title: '尺度视图',
          alt: '尺度',
          items: [
            { name: '线性 $O(n)$', value: 100, label: '$10^2$' },
            { name: '平方 $O(n^2)$', value: 10000, label: '$10^4$' },
          ],
        },
      ],
    }];
    const file = buildHtml(tmpRoot, qas);

    await withCdpPage(pathToFileURL(file).href, {}, async ({ ev }) => {
      const res = await ev(`(() => {
        const figs = [...document.querySelectorAll('.view-fig')];
        const summary = figs.map((fig) => {
          const kind = [...fig.classList].find((c) => c.startsWith('v-'))?.slice(2) || '';
          const title = fig.querySelector('.vt')?.textContent || '';
          return {
            kind,
            title,
            katex: fig.querySelectorAll('.katex').length,
            errors: fig.querySelectorAll('.katex-error').length,
            mathml: fig.querySelectorAll('.katex-mathml').length,
            mfrac: fig.querySelectorAll('.mfrac').length,
          };
        });
        const codeFig = figs.find((f) => f.querySelector('.in-code'));
        const codePre = codeFig.querySelector('.in-code pre');
        const codeNotes = codeFig.querySelector('.in-notes');
        const totalMathml = document.querySelectorAll('.katex-mathml').length;
        return {
          summary,
          totalMathml,
          codePreKatex: codePre.querySelectorAll('.katex').length,
          codePreText: codePre.textContent,
          codeNotesKatex: codeNotes.querySelectorAll('.katex').length,
        };
      })()`);

      assert.equal(res.totalMathml, 0, 'no .katex-mathml anywhere on the page');

      // Formula card
      const fm = res.summary.find((s) => s.kind === 'formula');
      assert.ok(fm, 'formula view rendered');
      assert.ok(fm.katex >= 5, `formula view should render main tex + parts + read (got ${fm.katex})`);
      assert.equal(fm.errors, 0, 'formula view must have 0 .katex-error');
      assert.equal(fm.mathml, 0, 'formula view must have 0 .katex-mathml');
      assert.ok(fm.mfrac >= 1, 'formula view must render \\frac fraction structure (.mfrac) after texFix');

      // All 9 non-SVG structured views
      for (const kind of ['tree', 'web', 'compare', 'cause', 'analogy', 'layers', 'timeline', 'scale']) {
        const item = res.summary.find((s) => s.kind === kind);
        assert.ok(item, `${kind} view rendered`);
        assert.ok(item.katex >= 1, `${kind} view must render .katex nodes (got ${item.katex})`);
        assert.equal(item.errors, 0, `${kind} view must have 0 .katex-error`);
        assert.equal(item.mathml, 0, `${kind} view must have 0 .katex-mathml`);
      }

      // Instance rows & code security boundary
      const rowInst = res.summary.find((s) => s.kind === 'instance' && s.title === '键值实例视图');
      assert.ok(rowInst && rowInst.katex >= 2, `instance rows should render .katex (got ${rowInst?.katex})`);

      assert.equal(res.codePreKatex, 0, 'instance v.code block must NOT render any .katex');
      assert.match(res.codePreText, /\$E=mc\^2\$/, 'instance v.code keeps $E=mc^2$ literal');
      assert.match(res.codePreText, /\$100/, 'instance v.code keeps $100 literal');
      assert.ok(res.codeNotesKatex >= 1, 'instance marks[].note should render inline .katex');
    });
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Structured views and formula card safely fall back to esc() when window.katex is unavailable', { skip: !CHROME }, async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-no-katex-'));
  try {
    const qas = [{
      id: 'qa-fallback',
      at: 'Thu 2026-01-01 8:00 AM CST (UTC+08:00)',
      q: '无 KaTeX 回退',
      blocks: [
        { t: 'view', kind: 'formula', title: '公式回退', alt: '公式', tex: '$$E=mc^2$$', parts: [{ sym: '$E$', means: '<img src=x onerror=1> $E$' }], read: '读作 $E=mc^2$' },
        { t: 'view', kind: 'compare', title: '对比回退', alt: '对比', items: [{ name: '<b>$O(n)$</b>' }], rows: [{ aspect: '速度', values: ['$O(n\\log n)$'] }] },
      ],
    }];
    const file = buildHtml(tmpRoot, qas, { disableKatex: true });

    await withCdpPage(pathToFileURL(file).href, { waitForKatex: false }, async ({ ev }) => {
      const res = await ev(`(() => ({
        hasKatex: !!window.katex,
        katexNodes: document.querySelectorAll('.katex').length,
        fmCode: document.querySelector('.v-formula .fm code')?.textContent || '',
        compareText: document.querySelector('.v-compare .cv-grid')?.textContent || '',
        injectedImg: document.querySelectorAll('.v-formula img').length,
      }))()`);

      assert.equal(res.hasKatex, false, 'window.katex is unavailable');
      assert.equal(res.katexNodes, 0, 'no .katex rendered');
      assert.equal(res.fmCode, '$$E=mc^2$$', 'formula card falls back to escaped <code>');
      assert.match(res.compareText, /<b>\$O\(n\)\$<\/b>/, 'compare view safely escapes HTML tags and keeps text');
      assert.equal(res.injectedImg, 0, 'HTML tags in formula parts are escaped, not injected');
    });
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('SVG inline mixed text and tspan segments do not overlap (including middle/end text-anchor)', { skip: !CHROME }, async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-svg-inline-overlap-'));
  try {
    const qas = [{
      id: 'qa-inline-overlap',
      at: 'Thu 2026-01-01 8:00 AM CST (UTC+08:00)',
      q: '同一行混排公式不重叠',
      blocks: [{
        t: 'view',
        kind: 'draw',
        title: '同行混排不重叠验证',
        alt: '同行混排不重叠',
        svg: `<svg viewBox="0 0 640 240">
          <rect x="8" y="8" width="624" height="224" rx="8" style="fill:var(--sheet);stroke:var(--rule)"/>
          <g class="case-1"><text x="20" y="40" font-size="16">x<tspan dy="-6">2</tspan><tspan dy="6"> 与 </tspan>$y$ 有关</text></g>
          <g class="case-2"><text x="20" y="95" font-size="16">速度 <tspan x="100">$v$</tspan> 很快</text></g>
          <g class="case-3"><text x="320" y="150" text-anchor="middle" font-size="16">x<tspan dy="-6">2</tspan><tspan dy="6"> 与 </tspan>$y$ 有关</text></g>
          <g class="case-4"><text x="560" y="205" text-anchor="end" font-size="16">x<tspan dy="-6">2</tspan><tspan dy="6"> 与 </tspan>$y$ 有关</text></g>
        </svg>`,
      }],
    }];
    const file = buildHtml(tmpRoot, qas);

    await withCdpPage(pathToFileURL(file).href, {}, async ({ ev }) => {
      const res = await ev(`(() => {
        const svg = document.querySelector('.dw > svg');
        const measureGroup = (sel) => {
          const g = svg.querySelector(sel);
          const rects = [];
          for (const t of g.querySelectorAll('text')) {
            const tspans = [...t.querySelectorAll('tspan')];
            if (tspans.length) {
              // 文本节点若仍直接挂在 <text> 下，用 Range 取其真实包围盒
              for (const node of [...t.childNodes]) {
                if (node.nodeType === 3 && /\\S/.test(node.data)) {
                  const rng = document.createRange();
                  rng.selectNodeContents(node);
                  const r = rng.getBoundingClientRect();
                  if (r.width > 0 && r.height > 0) {
                    rects.push({ kind: 'text-node', text: node.data.trim(), left: r.left, right: r.right, top: r.top, bottom: r.bottom });
                  }
                } else if (node.nodeType === 1 && node.tagName.toLowerCase() === 'tspan') {
                  const r = node.getBoundingClientRect();
                  if (r.width > 0 && r.height > 0) {
                    rects.push({ kind: 'tspan', text: (node.textContent || '').trim(), left: r.left, right: r.right, top: r.top, bottom: r.bottom });
                  }
                }
              }
            } else {
              const r = t.getBoundingClientRect();
              if (r.width > 0 && r.height > 0) {
                rects.push({ kind: 'text', text: (t.textContent || '').trim(), left: r.left, right: r.right, top: r.top, bottom: r.bottom });
              }
            }
          }
          for (const fo of g.querySelectorAll('foreignObject.vlm-fo')) {
            const span = fo.querySelector('.vlm') || fo;
            const r = span.getBoundingClientRect();
            rects.push({
              kind: 'fo',
              text: (fo.textContent || '').trim(),
              katexCount: fo.querySelectorAll('.katex').length,
              nudged: !!fo.getAttribute('transform'),
              left: r.left,
              right: r.right,
              top: r.top,
              bottom: r.bottom,
            });
          }
          const overlaps = [];
          for (let i = 0; i < rects.length; i++) {
            for (let j = i + 1; j < rects.length; j++) {
              const a = rects[i];
              const b = rects[j];
              const ox = Math.min(a.right, b.right) - Math.max(a.left, b.left);
              const oy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
              if (ox > 1 && oy > 1) {
                overlaps.push({ a: a.text, b: b.text, ox: +ox.toFixed(2), oy: +oy.toFixed(2) });
              }
            }
          }
          return { rects, overlaps };
        };
        return {
          c1: measureGroup('.case-1'),
          c2: measureGroup('.case-2'),
          c3: measureGroup('.case-3'),
          c4: measureGroup('.case-4'),
        };
      })()`);

      for (const [name, g] of Object.entries(res)) {
        assert.ok(g.rects.length >= 3, `${name} should have >= 3 rendered segments, got ${JSON.stringify(g.rects)}`);
        const fos = g.rects.filter((r) => r.kind === 'fo');
        assert.equal(fos.length, 1, `${name} should have 1 math foreignObject`);
        assert.ok(fos[0].katexCount >= 1, `${name} foreignObject should render .katex`);
        assert.equal(fos[0].nudged, false, `${name} foreignObject should stay on the same line without vertical collision nudge`);
        assert.deepEqual(g.overlaps, [], `${name} segments must not overlap: ${JSON.stringify(g)}`);
      }
      // Verify left-to-right ordering on case 2: "速度" < "$v$" < "很快"
      const c2Speed = res.c2.rects.find((r) => r.text.includes('速度'));
      const c2V = res.c2.rects.find((r) => r.kind === 'fo');
      const c2Fast = res.c2.rects.find((r) => r.text.includes('很快'));
      assert.ok(c2Speed && c2V && c2Fast, `case 2 should contain all 3 segments: ${JSON.stringify(res.c2.rects)}`);
      assert.ok(c2Speed.right <= c2V.left + 1, `速度 (${c2Speed.right}) should be left of $v$ (${c2V.left})`);
      assert.ok(c2V.right <= c2Fast.left + 1, `$v$ (${c2V.right}) should be left of 很快 (${c2Fast.left})`);
    });
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Structured views keep shell/PHP $var strings literal ($PATH:$HOME, $a,$b) while rendering real math ($E=mc^2$, $x$)', { skip: !CHROME }, async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-shell-var-math-'));
  try {
    const qas = [{
      id: 'qa-shell-vars',
      at: 'Thu 2026-01-01 8:00 AM CST (UTC+08:00)',
      q: '结构化视图变量与公式边界',
      blocks: [
        {
          t: 'view',
          kind: 'compare',
          title: 'Shell 与公式对比',
          alt: '对比',
          items: [{ name: '环境变量 $PATH:$HOME' }, { name: '参数 $a,$b' }],
          rows: [
            { aspect: '路径拼接', values: ['$PATH:$HOME', '$DIR/$FILE'] },
            { aspect: 'PHP 变量', values: ['$a,$b', '公式 $E=mc^2$ 与 $x$'] },
          ],
          bottom: '保留 $PATH:$HOME 与 $a,$b，照常渲染 $E=mc^2$ 和 $x$。',
        },
        {
          t: 'view',
          kind: 'instance',
          title: '实例视图变量边界',
          alt: '实例',
          rows: [
            { label: 'PATH', value: '$PATH:$HOME' },
            { label: 'PHP', value: '$a,$b' },
            { label: '方程', value: '$E=mc^2$' },
            { label: '单变量', value: '$x$' },
          ],
        },
      ],
    }];
    const file = buildHtml(tmpRoot, qas);

    await withCdpPage(pathToFileURL(file).href, {}, async ({ ev }) => {
      const res = await ev(`(() => {
        const compareCells = [...document.querySelectorAll('.v-compare .cv-grid th, .v-compare .cv-grid td')].map((el) => ({
          text: el.textContent || '',
          katex: el.querySelectorAll('.katex').length,
        }));
        const compareBottom = document.querySelector('.v-compare .v-bottom');
        const instRows = [...document.querySelectorAll('.v-instance .in-rows > div')].map((row) => ({
          label: row.querySelector('dt')?.textContent || '',
          valueText: row.querySelector('dd')?.textContent || '',
          valueKatex: row.querySelector('dd')?.querySelectorAll('.katex').length || 0,
        }));
        return {
          compareCells,
          compareBottom: {
            text: compareBottom?.textContent || '',
            katex: compareBottom?.querySelectorAll('.katex').length || 0,
          },
          instRows,
        };
      })()`);

      // Instance rows: $PATH:$HOME and $a,$b stay literal with 0 .katex; $E=mc^2$ and $x$ render .katex
      const pathRow = res.instRows.find((r) => r.label === 'PATH');
      const phpRow = res.instRows.find((r) => r.label === 'PHP');
      const eqRow = res.instRows.find((r) => r.label === '方程');
      const xRow = res.instRows.find((r) => r.label === '单变量');

      assert.equal(pathRow?.valueText, '$PATH:$HOME', '$PATH:$HOME must stay literal');
      assert.equal(pathRow?.valueKatex, 0, '$PATH:$HOME must not render .katex');
      assert.equal(phpRow?.valueText, '$a,$b', '$a,$b must stay literal');
      assert.equal(phpRow?.valueKatex, 0, '$a,$b must not render .katex');
      assert.equal(eqRow?.valueKatex, 1, '$E=mc^2$ must render .katex');
      assert.equal(xRow?.valueKatex, 1, '$x$ must render .katex');

      // Compare view cells
      const pathCell = res.compareCells.find((c) => c.text === '$PATH:$HOME');
      const dirCell = res.compareCells.find((c) => c.text === '$DIR/$FILE');
      const abCell = res.compareCells.find((c) => c.text === '$a,$b');
      const mathCell = res.compareCells.find((c) => c.text.includes('公式'));
      assert.ok(pathCell && pathCell.katex === 0, 'compare $PATH:$HOME stays literal with 0 .katex');
      assert.ok(dirCell && dirCell.katex === 0, 'compare $DIR/$FILE stays literal with 0 .katex');
      assert.ok(abCell && abCell.katex === 0, 'compare $a,$b stays literal with 0 .katex');
      assert.ok(mathCell && mathCell.katex === 2, `compare real math cell should render 2 .katex ($E=mc^2$ and $x$), got ${mathCell?.katex}`);

      // Mixed bottom note keeps $PATH:$HOME and $a,$b literal while rendering $E=mc^2$ and $x$
      assert.match(res.compareBottom.text, /\$PATH:\$HOME/, 'bottom note preserves $PATH:$HOME');
      assert.match(res.compareBottom.text, /\$a,\$b/, 'bottom note preserves $a,$b');
      assert.equal(res.compareBottom.katex, 2, 'bottom note renders $E=mc^2$ and $x$');
    });
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('SVG multi-line indented <text> computes whitespace-collapsed charOffset matching single-line layout', { skip: !CHROME }, async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-svg-ws-collapse-'));
  try {
    const qas = [{
      id: 'qa-ws-collapse',
      at: 'Thu 2026-01-01 8:00 AM CST (UTC+08:00)',
      q: 'SVG 换行缩进字符序号折叠回归',
      blocks: [{
        t: 'view',
        kind: 'draw',
        title: '多行缩进与单行基线对齐',
        alt: '多行缩进与单行基线对齐',
        svg: `<svg viewBox="0 0 640 300">
          <rect x="8" y="8" width="624" height="284" rx="8" style="fill:var(--sheet);stroke:var(--rule)"/>
          <g class="single-1"><text x="20" y="45" font-size="16">x<tspan dy="-6">2</tspan><tspan dy="6"> 与 </tspan>$y$ 有关</text></g>
          <g class="multi-1">
            <text x="20" y="95" font-size="16">
              x<tspan dy="-6">2</tspan>
              <tspan dy="6"> 与 </tspan>
              $y$ 有关
            </text>
          </g>
          <g class="single-2"><text x="20" y="145" font-size="16">速度 <tspan x="100">$v$</tspan> 很快</text></g>
          <g class="multi-2">
            <text x="20" y="195" font-size="16">
              速度
              <tspan x="100">$v$</tspan>
              很快
            </text>
          </g>
          <g class="single-3"><text x="320" y="235" text-anchor="middle" font-size="16">x<tspan dy="-6">2</tspan><tspan dy="6"> 与 </tspan>$y$ 有关</text></g>
          <g class="multi-3">
            <text x="320" y="275" text-anchor="middle" font-size="16">
              x<tspan dy="-6">2</tspan>
              <tspan dy="6"> 与 </tspan>
              $y$ 有关
            </text>
          </g>
        </svg>`,
      }],
    }];
    const file = buildHtml(tmpRoot, qas);

    await withCdpPage(pathToFileURL(file).href, {}, async ({ ev }) => {
      const res = await ev(`(() => {
        const svg = document.querySelector('.dw > svg');
        const measureGroup = (sel) => {
          const g = svg.querySelector(sel);
          const rects = [];
          for (const t of g.querySelectorAll('text')) {
            const tspans = [...t.querySelectorAll('tspan')];
            if (tspans.length) {
              for (const node of [...t.childNodes]) {
                if (node.nodeType === 3 && /\\S/.test(node.data)) {
                  const rng = document.createRange();
                  rng.selectNodeContents(node);
                  const r = rng.getBoundingClientRect();
                  if (r.width > 0 && r.height > 0) {
                    rects.push({ kind: 'text-node', text: node.data.trim(), left: +r.left.toFixed(2), right: +r.right.toFixed(2), top: +r.top.toFixed(2), bottom: +r.bottom.toFixed(2) });
                  }
                } else if (node.nodeType === 1 && node.tagName.toLowerCase() === 'tspan') {
                  const r = node.getBoundingClientRect();
                  if (r.width > 0 && r.height > 0) {
                    rects.push({ kind: 'tspan', text: (node.textContent || '').trim(), left: +r.left.toFixed(2), right: +r.right.toFixed(2), top: +r.top.toFixed(2), bottom: +r.bottom.toFixed(2) });
                  }
                }
              }
            } else {
              const r = t.getBoundingClientRect();
              if (r.width > 0 && r.height > 0) {
                rects.push({ kind: 'text', text: (t.textContent || '').trim(), left: +r.left.toFixed(2), right: +r.right.toFixed(2), top: +r.top.toFixed(2), bottom: +r.bottom.toFixed(2) });
              }
            }
          }
          const foX = [];
          for (const fo of g.querySelectorAll('foreignObject.vlm-fo')) {
            const span = fo.querySelector('.vlm') || fo;
            const r = span.getBoundingClientRect();
            foX.push(parseFloat(fo.dataset.vlmX));
            rects.push({
              kind: 'fo',
              text: (fo.textContent || '').trim(),
              katexCount: fo.querySelectorAll('.katex').length,
              nudged: !!fo.getAttribute('transform'),
              left: +r.left.toFixed(2),
              right: +r.right.toFixed(2),
              top: +r.top.toFixed(2),
              bottom: +r.bottom.toFixed(2),
            });
          }
          const overlaps = [];
          for (let i = 0; i < rects.length; i++) {
            for (let j = i + 1; j < rects.length; j++) {
              const a = rects[i];
              const b = rects[j];
              const ox = Math.min(a.right, b.right) - Math.max(a.left, b.left);
              const oy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
              if (ox > 1 && oy > 1) {
                overlaps.push({ a: a.text, b: b.text, ox: +ox.toFixed(2), oy: +oy.toFixed(2) });
              }
            }
          }
          return { rects, overlaps, foX };
        };
        return {
          s1: measureGroup('.single-1'),
          m1: measureGroup('.multi-1'),
          s2: measureGroup('.single-2'),
          m2: measureGroup('.multi-2'),
          s3: measureGroup('.single-3'),
          m3: measureGroup('.multi-3'),
        };
      })()`);

      for (const [sKey, mKey] of [['s1', 'm1'], ['s2', 'm2'], ['s3', 'm3']]) {
        const s = res[sKey];
        const m = res[mKey];
        assert.deepEqual(m.overlaps, [], `${mKey} must have no overlaps: ${JSON.stringify(m)}`);
        assert.equal(m.foX.length, 1, `${mKey} should render 1 foreignObject.vlm-fo`);
        assert.ok(
          Math.abs(m.foX[0] - s.foX[0]) <= 1,
          `${mKey} foreignObject x (${m.foX[0]}) should match single-line ${sKey} (${s.foX[0]}) without rightward shift`,
        );
        const sFo = s.rects.find((r) => r.kind === 'fo');
        const mFo = m.rects.find((r) => r.kind === 'fo');
        assert.equal(mFo.nudged, false, `${mKey} foreignObject should not be vertically nudged`);
        assert.ok(Math.abs(mFo.left - sFo.left) <= 2, `${mKey} rendered FO left (${mFo.left}) matches ${sKey} (${sFo.left})`);
      }

      // Case 2: verify "很快" after indented newline aligns with single-line "很快"
      const s2Fast = res.s2.rects.find((r) => r.text.includes('很快'));
      const m2Fast = res.m2.rects.find((r) => r.text.includes('很快'));
      assert.ok(s2Fast && m2Fast, 'both single-2 and multi-2 render 很快');
      assert.ok(
        Math.abs(m2Fast.left - s2Fast.left) <= 2,
        `multi-2 很快 left (${m2Fast.left}) should match single-2 (${s2Fast.left})`,
      );
    });
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
