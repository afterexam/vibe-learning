import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { HERE, renderTopic } from '../render.mjs';

const CHROME = process.env.CHROME || [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].find((p) => fs.existsSync(p));

function parseHex(hex) {
  const clean = hex.trim().replace(/^#/, '');
  assert.match(clean, /^[0-9a-fA-F]{6}$/, `Expected 6-digit hex color, got: ${hex}`);
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

function relativeLuminance([r, g, b]) {
  const lin = (v) => {
    const s = v / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function contrastRatio(fg, bg) {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  const [hi, lo] = l1 >= l2 ? [l1, l2] : [l2, l1];
  return (hi + 0.05) / (lo + 0.05);
}

function mixSrgb(c1, w1, c2) {
  const w2 = 1 - w1;
  return [
    c1[0] * w1 + c2[0] * w2,
    c1[1] * w1 + c2[1] * w2,
    c1[2] * w1 + c2[2] * w2,
  ];
}

function parseThemeTokens(css) {
  const darkIdx = css.indexOf('@media (prefers-color-scheme: dark)');
  assert.ok(darkIdx > 0, 'vendor/vl-theme.css must define @media (prefers-color-scheme: dark)');
  const lightBlock = css.slice(0, darkIdx);
  const darkBlock = css.slice(darkIdx);
  const extract = (src) => {
    const out = {};
    for (const m of src.matchAll(/(--[a-z0-9-]+)\s*:\s*(#[0-9a-fA-F]{6})\s*;/g)) {
      out[m[1]] = m[2].toUpperCase();
    }
    return out;
  };
  return { light: extract(lightBlock), dark: extract(darkBlock) };
}

function getCssRuleBody(css, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
  assert.ok(m, `Expected CSS rule for selector: ${selector}`);
  return m[1];
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

function makeScryptHash(password) {
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(password, salt, 32, { N: 16384, r: 8, p: 1 });
  return `scrypt$16384$8$1$${salt.toString('base64')}$${derived.toString('base64')}`;
}

test('vendor/vl-theme.css light & dark tokens satisfy WCAG 2.2 SC 1.4.3 and SC 1.4.11', () => {
  const themeCss = fs.readFileSync(path.join(HERE, 'vendor', 'vl-theme.css'), 'utf8');
  const { light, dark } = parseThemeTokens(themeCss);

  assert.equal(dark['--ink-3'], '#95A0AD', 'Dark mode --ink-3 should be #95A0AD');

  for (const [mode, t] of [['light', light], ['dark', dark]]) {
    const sheet = parseHex(t['--sheet']);
    const paper = parseHex(t['--paper']);
    const codeBg = parseHex(t['--code-bg']);
    const accentSoft = parseHex(t['--accent-soft']);
    const okSoft = parseHex(t['--ok-soft']);

    // SC 1.4.3: Normal text >= 4.5:1
    for (const tok of ['--ink', '--ink-2', '--ink-3', '--accent', '--err', '--ok', '--r-causes', '--r-contrast']) {
      const fg = parseHex(t[tok]);
      for (const [bgName, bg] of [['--sheet', sheet], ['--paper', paper]]) {
        const cr = contrastRatio(fg, bg);
        assert.ok(cr >= 4.5, `${mode} ${tok} (${t[tok]}) on ${bgName} (${t[bgName]}) contrast ${cr.toFixed(2)}:1 < 4.5:1`);
      }
    }

    for (const [bgName, bg] of [['--code-bg', codeBg], ['--accent-soft', accentSoft]]) {
      const cr = contrastRatio(parseHex(t['--ink-3']), bg);
      assert.ok(cr >= 4.5, `${mode} --ink-3 on ${bgName} contrast ${cr.toFixed(2)}:1 < 4.5:1`);
    }

    for (const [bgName, bg] of [['--code-bg', codeBg], ['--accent-soft', accentSoft], ['--ok-soft', okSoft]]) {
      const cr = contrastRatio(parseHex(t['--r-causes']), bg);
      assert.ok(cr >= 4.5, `${mode} --r-causes (${t['--r-causes']}) on ${bgName} (${t[bgName]}) contrast ${cr.toFixed(2)}:1 < 4.5:1`);
    }

    assert.ok(
      contrastRatio(parseHex(t['--accent-ink']), parseHex(t['--accent'])) >= 4.5,
      `${mode} --accent-ink on --accent must be >= 4.5:1`,
    );
    assert.ok(
      contrastRatio(parseHex(t['--marker-ink']), parseHex(t['--marker'])) >= 4.5,
      `${mode} --marker-ink on --marker must be >= 4.5:1`,
    );

    // SC 1.4.11: Non-text UI borders & focus indicators >= 3.0:1
    for (const tok of ['--rule-ui', '--accent']) {
      const fg = parseHex(t[tok]);
      for (const [bgName, bg] of [['--sheet', sheet], ['--paper', paper]]) {
        const cr = contrastRatio(fg, bg);
        assert.ok(cr >= 3.0, `${mode} ${tok} (${t[tok]}) on ${bgName} contrast ${cr.toFixed(2)}:1 < 3.0:1`);
      }
    }

    // SC 1.4.11: Shared interactive hover & active border tokens >= 3.0:1 on --sheet, --paper, and --accent-soft
    for (const tok of ['--border-interactive-hover', '--border-interactive-active']) {
      assert.ok(t[tok], `${mode} must define ${tok} in vendor/vl-theme.css`);
      const fg = parseHex(t[tok]);
      for (const [bgName, bg] of [['--sheet', sheet], ['--paper', paper], ['--accent-soft', accentSoft]]) {
        const cr = contrastRatio(fg, bg);
        assert.ok(cr >= 3.0, `${mode} ${tok} (${t[tok]}) on ${bgName} (${t[bgName]}) contrast ${cr.toFixed(2)}:1 < 3.0:1`);
      }
    }
  }
});

test('vendor/vl-a11y.css uses var(--rule-ui) on .st-dot::before and .mcpick::after and preserves 24x24 targets', () => {
  const a11yCss = fs.readFileSync(path.join(HERE, 'vendor', 'vl-a11y.css'), 'utf8');

  const stDot = getCssRuleBody(a11yCss, '.st-dot');
  assert.match(stDot, /width:\s*24px\s*;/);
  assert.match(stDot, /height:\s*24px\s*;/);

  const stDotBefore = getCssRuleBody(a11yCss, '.st-dot::before');
  assert.match(stDotBefore, /background:\s*var\(--rule-ui\)\s*;/, '.st-dot::before must use var(--rule-ui)');
  assert.doesNotMatch(stDotBefore, /var\(--rule\)/, '.st-dot::before must not regress to var(--rule)');

  const mcpick = getCssRuleBody(a11yCss, '.mcpick');
  assert.match(mcpick, /width:\s*24px\s*;/);
  assert.match(mcpick, /height:\s*24px\s*;/);

  const mcpickAfter = getCssRuleBody(a11yCss, '.mcpick::after');
  assert.match(mcpickAfter, /border:\s*1px\s+solid\s+var\(--rule-ui\)\s*;/, '.mcpick::after must use var(--rule-ui)');
  assert.doesNotMatch(mcpickAfter, /var\(--rule\)/, '.mcpick::after must not regress to var(--rule)');
});

test('template.html: all 18 [data-tag] cards with --ink-3 pass >= 4.5:1 in light and dark modes', () => {
  const themeCss = fs.readFileSync(path.join(HERE, 'vendor', 'vl-theme.css'), 'utf8');
  const tmpl = fs.readFileSync(path.join(HERE, 'template.html'), 'utf8');
  const { light, dark } = parseThemeTokens(themeCss);

  const tags = [...tmpl.matchAll(/\[data-tag="([a-z]+)"\]\s*\{\s*--tc:\s*(#[0-9a-fA-F]{6});\s*--te:\s*(#[0-9a-fA-F]{6});\s*\}/g)];
  assert.equal(tags.length, 18, `Expected 18 [data-tag] definitions, found ${tags.length}`);

  const darkMixMatch = tmpl.match(/@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:root:not\(\[data-theme=\"light\"\]\) \[data-tag\]\s*\{\s*--tc:\s*color-mix\(in srgb,\s*var\(--te\)\s*(\d+)%,\s*var\(--sheet\)\);\s*\}\s*\}/);
  assert.ok(darkMixMatch, 'Expected dark mode [data-tag] color-mix rule in template.html');
  const mixRatio = Number(darkMixMatch[1]) / 100;

  const lightInk3 = parseHex(light['--ink-3']);
  const darkInk3 = parseHex(dark['--ink-3']);
  const darkSheet = parseHex(dark['--sheet']);

  for (const [, name, tcHex, teHex] of tags) {
    const lightCr = contrastRatio(lightInk3, parseHex(tcHex));
    assert.ok(lightCr >= 4.5, `light [data-tag="${name}"] (--ink-3 on ${tcHex}) contrast ${lightCr.toFixed(2)}:1 < 4.5:1`);

    const darkBg = mixSrgb(parseHex(teHex), mixRatio, darkSheet);
    const darkCr = contrastRatio(darkInk3, darkBg);
    assert.ok(darkCr >= 4.5, `dark [data-tag="${name}"] (--ink-3 on ${mixRatio * 100}% ${teHex} + --sheet) contrast ${darkCr.toFixed(2)}:1 < 4.5:1`);
  }
});

test('template.html: .st-pic .st-dim and .st-said:not(.st-off) use accessible group opacity without overriding child opacity attributes', () => {
  const themeCss = fs.readFileSync(path.join(HERE, 'vendor', 'vl-theme.css'), 'utf8');
  const tmpl = fs.readFileSync(path.join(HERE, 'template.html'), 'utf8');
  const { light, dark } = parseThemeTokens(themeCss);

  // Must not regress to low-opacity group dimming (< 0.7)
  assert.doesNotMatch(tmpl, /\.st-pic\s+\.st-dim[^{]*\{\s*opacity:\s*0?\.[0-6]/, '.st-dim must not use low opacity < 0.7');
  assert.doesNotMatch(tmpl, /\.st-pic\s+\.st-said:not\(\.st-off\)[^{]*\{\s*opacity:\s*0?\.[0-6]/, '.st-said must not use low opacity < 0.7');

  // Must not override child shape opacity (e.g. rect opacity="0.2") via descendant selectors
  assert.doesNotMatch(tmpl, /\.st-pic\s+\.st-(?:dim|said)[^{]*:is\(path,\s*rect/, 'Must not override descendant shape opacity');

  // Verify group-level opacity with :not([opacity]) so elements with explicit opacity attributes are not darkened
  const dimMatch = tmpl.match(/\.st-pic\s+\.st-dim:not\(\.st-off\):not\(\[opacity\]\)\s*\{\s*opacity:\s*([0-9.]+)\s*;\s*\}/);
  assert.ok(dimMatch, 'Expected .st-pic .st-dim:not(.st-off):not([opacity]) group opacity rule');
  const dimOpacity = parseFloat(dimMatch[1]);
  assert.ok(dimOpacity >= 0.72 && dimOpacity < 0.9, `.st-dim opacity (${dimOpacity}) must be in [0.72, 0.9)`);

  const saidMatch = tmpl.match(/\.st-pic\s+\.st-said:not\(\.st-off\):not\(\[opacity\]\)\s*\{\s*opacity:\s*([0-9.]+)\s*;\s*\}/);
  assert.ok(saidMatch, 'Expected .st-pic .st-said:not(.st-off):not([opacity]) group opacity rule');
  const saidOpacity = parseFloat(saidMatch[1]);
  assert.ok(saidOpacity >= 0.72 && saidOpacity < 0.9, `.st-said opacity (${saidOpacity}) must be in [0.72, 0.9)`);

  for (const [mode, t] of [['light', light], ['dark', dark]]) {
    const ink = parseHex(t['--ink']);
    const accentSoft = parseHex(t['--accent-soft']);
    const marker = parseHex(t['--marker']);
    const markerInk = parseHex(t['--marker-ink']);
    for (const [bgName, bg] of [['--sheet', parseHex(t['--sheet'])], ['--paper', parseHex(t['--paper'])]]) {
      for (const [label, alpha] of [['.st-dim', dimOpacity], ['.st-said', saidOpacity]]) {
        const inkCr = contrastRatio(mixSrgb(ink, alpha, bg), bg);
        assert.ok(inkCr >= 4.5, `${mode} ${label} --ink @ ${alpha} on ${bgName}: ${inkCr.toFixed(2)}:1 < 4.5:1`);

        // Group-composited text on blue (--accent-soft) and yellow (--marker) boxes
        const blueBoxCr = contrastRatio(mixSrgb(ink, alpha, bg), mixSrgb(accentSoft, alpha, bg));
        assert.ok(blueBoxCr >= 4.5, `${mode} ${label} --ink on --accent-soft @ ${alpha} over ${bgName}: ${blueBoxCr.toFixed(2)}:1 < 4.5:1`);

        const yellowBoxCr = contrastRatio(mixSrgb(markerInk, alpha, bg), mixSrgb(marker, alpha, bg));
        assert.ok(yellowBoxCr >= 4.5, `${mode} ${label} --marker-ink on --marker @ ${alpha} over ${bgName}: ${yellowBoxCr.toFixed(2)}:1 < 4.5:1`);
      }
    }
  }
});

test('headless Chrome verifies dimmed inline-styled text actually fades and opacity="0.2" highlight blocks are not darkened', { skip: !CHROME }, () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-contrast-dim-'));
  try {
    const topicDir = path.join(tmpRoot, 'dim-test');
    fs.mkdirSync(path.join(topicDir, 'data', 'qa'), { recursive: true });
    fs.writeFileSync(path.join(topicDir, 'topic.json'), JSON.stringify({
      slug: 'dim-test',
      title: '淡化回归测试',
      scope: '验证翻页变淡与透明高亮块',
      learner: '测试学习者',
      starters: ['测试问题'],
    }));
    const qa = {
      id: 'qa-dim',
      at: '2026-12-23T00:00:00Z',
      q: '淡化回归测试',
      blocks: [
        {
          t: 'view',
          kind: 'steps',
          title: '边讲边画淡化',
          alt: '验证带行内 style 的 data-say 文字翻页变淡',
          steps: [{ say: '第一页' }, { say: '第二页' }],
          svg: '<svg viewBox="0 0 600 120">'
            + '<g data-say="1"><text x="20" y="30" style="fill:var(--ink)">第一页正文</text><text x="160" y="30" style="fill:var(--accent)">第一页蓝字</text></g>'
            + '<g data-say="2"><text x="20" y="70" style="fill:var(--ink)">第二页正文</text></g>'
            + '</svg>',
        },
        {
          t: 'view',
          kind: 'steps',
          title: '聚焦与淡底色',
          alt: '验证 st-dim 不把 opacity=0.2 高亮块变浓',
          steps: [{ md: '第一步' }, { md: '第二步' }],
          svg: '<svg viewBox="0 0 600 140">'
            + '<g data-focus="1"><rect x="20" y="20" width="160" height="60" rx="8" opacity="0.2" style="fill:var(--marker)"/><text x="100" y="55" text-anchor="middle" style="fill:var(--ink)">黄底字</text></g>'
            + '<rect data-focus="1" x="210" y="20" width="120" height="60" rx="8" opacity="0.2" style="fill:var(--accent)"/>'
            + '<g data-step="2"><rect x="360" y="20" width="140" height="60" rx="8" style="fill:var(--accent-soft)"/><text x="430" y="55" text-anchor="middle" style="fill:var(--ink)">第二步</text></g>'
            + '</svg>',
        },
      ],
    };
    const baseHtml = renderTopic(topicDir).replaceAll('"/_vendor/', '"' + pathToFileURL(path.join(HERE, 'vendor')).href + '/');
    const dataJson = JSON.stringify({ qa: [qa] }).replace(/</g, '\\u003c');
    const probe = `<script>window.__VL_DATA = ${dataJson};</script>`;
    const runner = `<script>
setTimeout(() => {
  const effOpacity = (el, root) => {
    let a = 1;
    for (let cur = el; cur && cur !== root; cur = cur.parentElement) {
      const o = parseFloat(getComputedStyle(cur).opacity);
      if (!Number.isNaN(o)) a *= o;
    }
    return a;
  };
  const saysSt = document.querySelector('.st.says');
  saysSt.classList.add('st-instant');
  const say1Texts = saysSt.querySelectorAll('[data-say="1"] text');
  const say2Text = saysSt.querySelector('[data-say="2"] text');
  const say1Before = effOpacity(say1Texts[0], saysSt);
  saysSt.querySelector('[data-stmove="1"]').click();
  const say1InkAfter = effOpacity(say1Texts[0], saysSt);
  const say1AccAfter = effOpacity(say1Texts[1], saysSt);
  const say2Active = effOpacity(say2Text, saysSt);

  const layerSt = document.querySelector('.st.layer:not(.says)');
  layerSt.classList.add('st-instant');
  layerSt.querySelector('[data-stmove="1"]').click();
  const gF1 = layerSt.querySelector('g[data-focus="1"]');
  const childHl = gF1.querySelector('rect[opacity="0.2"]');
  const childTxt = gF1.querySelector('text');
  const directHl = layerSt.querySelector('rect[data-focus="1"][opacity="0.2"]');
  const gF1Opacity = parseFloat(getComputedStyle(gF1).opacity);
  const childHlOwn = parseFloat(getComputedStyle(childHl).opacity);
  const childHlEff = effOpacity(childHl, layerSt);
  const childTxtEff = effOpacity(childTxt, layerSt);
  const directHlOwn = parseFloat(getComputedStyle(directHl).opacity);

  const pre = document.createElement('pre');
  pre.id = 'dim-result';
  pre.textContent = JSON.stringify({ say1Before, say1InkAfter, say1AccAfter, say2Active, gF1Opacity, childHlOwn, childHlEff, childTxtEff, directHlOwn });
  document.body.appendChild(pre);
}, 1200);
</script>`;
    const file = path.join(tmpRoot, 'index.html');
    fs.writeFileSync(file, baseHtml.replace('<div class="app"', probe + '\n<div class="app"').replace(/<\/html>\s*$/, runner + '\n</html>\n'));
    const dom = execFileSync(CHROME, ['--headless=new', '--no-sandbox', '--disable-gpu', '--window-size=1280,900', '--virtual-time-budget=5000', '--dump-dom', pathToFileURL(file).href], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
    const m = dom.match(/<pre id="dim-result">([\s\S]*?)<\/pre>/);
    assert.ok(m, 'dim-result element should be rendered');
    const res = JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&'));

    // data-say text with inline style="fill:..." must visibly dim when flipped past, while active page stays 1
    assert.equal(res.say1Before, 1);
    assert.ok(res.say1InkAfter >= 0.72 && res.say1InkAfter < 0.9, `say1-ink should dim, got ${res.say1InkAfter}`);
    assert.ok(res.say1AccAfter >= 0.72 && res.say1AccAfter < 0.9, `say1-acc should dim, got ${res.say1AccAfter}`);
    assert.equal(res.say2Active, 1);

    // st-dim group dims to 0.72, child opacity="0.2" stays 0.2 (effective ~0.144), direct opacity="0.2" stays 0.2
    assert.ok(res.gF1Opacity >= 0.72 && res.gF1Opacity < 0.9, `g-f1 should dim, got ${res.gF1Opacity}`);
    assert.ok(Math.abs(res.childHlOwn - 0.2) < 0.01, `child opacity="0.2" must not be raised, got ${res.childHlOwn}`);
    assert.ok(res.childHlEff < 0.2, `child effective opacity should be < 0.2, got ${res.childHlEff}`);
    assert.ok(res.childTxtEff >= 0.72 && res.childTxtEff < 0.9, `child text should dim with group, got ${res.childTxtEff}`);
    assert.ok(Math.abs(res.directHlOwn - 0.2) < 0.01, `direct opacity="0.2" must not be raised, got ${res.directHlOwn}`);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('serve.mjs /_login inlines vendor/vl-theme.css, uses --rule-ui border and --accent focus outlines, and keeps gate() closed', async (t) => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-contrast-login-'));
  const port = await getFreePort();
  const base = `http://127.0.0.1:${port}`;
  const hash = makeScryptHash('test-pass-123');
  const child = spawn(process.execPath, [path.join(HERE, 'serve.mjs'), 'run'], {
    cwd: HERE,
    env: {
      ...process.env,
      VIBE_LEARNING_HOME: tmpHome,
      VIBE_LEARNING_PORT: String(port),
      VIBE_LEARNING_PASSWORD_HASH: hash,
    },
    stdio: 'ignore',
  });

  t.after(async () => {
    child.kill('SIGTERM');
    await new Promise((resolve) => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 2000);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
    });
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  let ready = false;
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${base}/__vl`);
      if (r.ok) { ready = true; break; }
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(ready, 'serve.mjs did not become ready in time');

  const res = await fetch(`${base}/_login`);
  assert.equal(res.status, 200);
  const html = await res.text();

  // Shared theme tokens inlined from vendor/vl-theme.css
  assert.match(html, /--rule-ui:\s*#7C8796;/, '/_login should inline light --rule-ui from vendor/vl-theme.css');
  assert.match(html, /--ink-3:\s*#95A0AD;/, '/_login should inline dark --ink-3 from vendor/vl-theme.css');
  assert.doesNotMatch(html, /--bad:/, '/_login should use shared --err instead of duplicated --bad');
  assert.doesNotMatch(html, /\/_vendor\/vl-theme\.css/, '/_login should inline theme CSS rather than requesting /_vendor/');

  // Form border and focus indicators
  const formRule = getCssRuleBody(html, 'form');
  assert.match(formRule, /border:\s*1px\s+solid\s+var\(--rule-ui\)\s*;/, '/_login form border must use var(--rule-ui)');
  assert.doesNotMatch(formRule, /var\(--rule\)/, '/_login form border must not use var(--rule)');

  const focusWithinRule = getCssRuleBody(html, 'form:focus-within');
  assert.match(focusWithinRule, /border-color:\s*var\(--accent\)\s*;/);
  assert.match(focusWithinRule, /outline:\s*2px\s+solid\s+var\(--accent\)\s*;/);
  assert.match(focusWithinRule, /outline-offset:\s*2px\s*;/);
  assert.doesNotMatch(focusWithinRule, /color-mix/, '/_login form:focus-within must not use low-contrast color-mix');

  const btnFocusRule = getCssRuleBody(html, 'button:focus-visible');
  assert.match(btnFocusRule, /outline:\s*2px\s+solid\s+var\(--accent\)\s*;/);
  assert.match(btnFocusRule, /outline-offset:\s*2px\s*;/);

  // Verify gate() still blocks unauthenticated /_vendor/ requests
  const vendorRes = await fetch(`${base}/_vendor/vl-theme.css`);
  assert.equal(vendorRes.status, 401, 'Unauthenticated /_vendor/vl-theme.css must still be blocked by gate()');
});

function parseCssColor(str) {
  const s = str.trim();
  let m = s.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/);
  if (m) {
    const a = m[4] === undefined ? 1 : Number(m[4]);
    return { rgb: [Number(m[1]), Number(m[2]), Number(m[3])], alpha: a };
  }
  m = s.match(/^color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\)$/);
  if (m) {
    const a = m[4] === undefined ? 1 : Number(m[4]);
    return { rgb: [Number(m[1]) * 255, Number(m[2]) * 255, Number(m[3]) * 255], alpha: a };
  }
  throw new Error(`Unsupported computed color format: ${str}`);
}

function parseThemePercentTokens(css) {
  const darkIdx = css.indexOf('@media (prefers-color-scheme: dark)');
  assert.ok(darkIdx > 0, 'vendor/vl-theme.css must define @media (prefers-color-scheme: dark)');
  const extract = (src) => {
    const out = {};
    for (const m of src.matchAll(/(--[a-z0-9-]+)\s*:\s*(\d+(?:\.\d+)?)%\s*;/g)) {
      out[m[1]] = Number(m[2]) / 100;
    }
    return out;
  };
  return { light: extract(css.slice(0, darkIdx)), dark: extract(css.slice(darkIdx)) };
}

test('shared a11y layer: .in-l.mk code lines and line numbers meet SC 1.4.3 (>= 4.5:1) in light and dark modes', () => {
  const themeCss = fs.readFileSync(path.join(HERE, 'vendor', 'vl-theme.css'), 'utf8');
  const a11yCss = fs.readFileSync(path.join(HERE, 'vendor', 'vl-a11y.css'), 'utf8');
  const tmpl = fs.readFileSync(path.join(HERE, 'template.html'), 'utf8');
  const { light, dark } = parseThemeTokens(themeCss);

  // template.html must not keep the old 55% transparent color-mix rule for .in-l.mk
  assert.doesNotMatch(tmpl, /\.in-l\.mk\s*\{/, 'template.html must delegate .in-l.mk contrast styling to vendor/vl-a11y.css');

  const mkRule = getCssRuleBody(a11yCss, '.in-l.mk');
  assert.match(mkRule, /background:\s*var\(--marker\)\s*;/, '.in-l.mk must use solid var(--marker) background');
  assert.match(mkRule, /color:\s*var\(--marker-ink\)\s*;/, '.in-l.mk must use var(--marker-ink) text color');
  assert.doesNotMatch(mkRule, /color-mix|transparent/, '.in-l.mk must not dilute background with color-mix or transparent');

  const mkLineNumRule = getCssRuleBody(a11yCss, '.in-l.mk i');
  assert.match(mkLineNumRule, /color:\s*var\(--marker-ink\)\s*;/, '.in-l.mk i line number must use var(--marker-ink)');

  for (const [mode, t] of [['light', light], ['dark', dark]]) {
    const cr = contrastRatio(parseHex(t['--marker-ink']), parseHex(t['--marker']));
    assert.ok(cr >= 4.5, `${mode} .in-l.mk / .in-l.mk i (--marker-ink on --marker) contrast ${cr.toFixed(2)}:1 < 4.5:1`);
  }
});

test('shared a11y layer: all 18 .cpop .sw color swatch borders meet SC 1.4.11 (>= 3.0:1) in light and dark modes', () => {
  const themeCss = fs.readFileSync(path.join(HERE, 'vendor', 'vl-theme.css'), 'utf8');
  const a11yCss = fs.readFileSync(path.join(HERE, 'vendor', 'vl-a11y.css'), 'utf8');
  const tmpl = fs.readFileSync(path.join(HERE, 'template.html'), 'utf8');
  const { light, dark } = parseThemeTokens(themeCss);
  const pct = parseThemePercentTokens(themeCss);

  assert.ok(typeof pct.light['--swatch-edge-mix'] === 'number', 'light --swatch-edge-mix must be defined in vendor/vl-theme.css');
  assert.ok(typeof pct.dark['--swatch-edge-mix'] === 'number', 'dark --swatch-edge-mix must be defined in vendor/vl-theme.css');

  // template.html must not keep the old 45% transparent border or conflicting hover/selected rules
  const tmplSw = getCssRuleBody(tmpl, '.cpop .sw');
  assert.doesNotMatch(tmplSw, /border\s*:|color-mix|transparent/, 'template.html .cpop .sw must not keep transparent diluted border');
  assert.doesNotMatch(tmpl, /\.cpop\s+\.sw:hover\s*\{/, 'template.html must delegate .cpop .sw:hover border to vendor/vl-a11y.css');
  assert.doesNotMatch(tmpl, /\.cpop\s+\.sw\.on\s*\{/, 'template.html must delegate .cpop .sw.on ring to vendor/vl-a11y.css');

  const swRule = getCssRuleBody(a11yCss, '.cpop .sw');
  assert.match(swRule, /border:\s*1px\s+solid\s+color-mix\(in srgb,\s*var\(--te\)\s+var\(--swatch-edge-mix,\s*\d+%\),\s*var\(--ink\)\)\s*;/);
  assert.doesNotMatch(swRule, /transparent/, '.cpop .sw border must not mix with transparent');

  const swHoverRule = getCssRuleBody(a11yCss, '.cpop .sw:hover');
  const hoverMixMatch = swHoverRule.match(/border-color:\s*color-mix\(in srgb,\s*var\(--te\)\s+(\d+)%,\s*var\(--ink\)\)\s*;/);
  assert.ok(hoverMixMatch, '.cpop .sw:hover must use solid color-mix with var(--ink)');
  const hoverRatio = Number(hoverMixMatch[1]) / 100;

  const swOnRule = getCssRuleBody(a11yCss, '.cpop .sw.on');
  assert.match(swOnRule, /color-mix\(in srgb,\s*var\(--te\)\s+var\(--swatch-edge-mix,\s*\d+%\),\s*var\(--ink\)\)/);

  const tags = [...tmpl.matchAll(/\[data-tag="([a-z]+)"\]\s*\{\s*--tc:\s*(#[0-9a-fA-F]{6});\s*--te:\s*(#[0-9a-fA-F]{6});\s*\}/g)];
  assert.equal(tags.length, 18, `Expected 18 [data-tag] definitions, found ${tags.length}`);

  for (const [mode, t, edgeMix] of [
    ['light', light, pct.light['--swatch-edge-mix']],
    ['dark', dark, pct.dark['--swatch-edge-mix']],
  ]) {
    const sheet = parseHex(t['--sheet']);
    const ink = parseHex(t['--ink']);
    for (const [, name, , teHex] of tags) {
      const te = parseHex(teHex);
      const borderRgb = mixSrgb(te, edgeMix, ink);
      const cr = contrastRatio(borderRgb, sheet);
      assert.ok(cr >= 3.0, `${mode} .cpop .sw[data-tag="${name}"] border on --sheet contrast ${cr.toFixed(2)}:1 < 3.0:1`);

      const hoverRgb = mixSrgb(te, hoverRatio, ink);
      const hoverCr = contrastRatio(hoverRgb, sheet);
      assert.ok(hoverCr >= 3.0, `${mode} .cpop .sw[data-tag="${name}"]:hover border on --sheet contrast ${hoverCr.toFixed(2)}:1 < 3.0:1`);
    }
  }
});

test('shared a11y layer: .ask-row:focus-within across home.html and template.html meets SC 1.4.11 & SC 2.4.7 (>= 3.0:1)', () => {
  const themeCss = fs.readFileSync(path.join(HERE, 'vendor', 'vl-theme.css'), 'utf8');
  const a11yCss = fs.readFileSync(path.join(HERE, 'vendor', 'vl-a11y.css'), 'utf8');
  const home = fs.readFileSync(path.join(HERE, 'home.html'), 'utf8');
  const tmpl = fs.readFileSync(path.join(HERE, 'template.html'), 'utf8');
  const { light, dark } = parseThemeTokens(themeCss);

  // Both pages must load /_vendor/vl-a11y.css after inline </style>
  for (const [file, src] of [['home.html', home], ['template.html', tmpl]]) {
    const styleEnd = src.indexOf('</style>');
    const a11yLink = src.indexOf('/_vendor/vl-a11y.css');
    assert.ok(styleEnd > 0 && a11yLink > styleEnd, `${file} must load /_vendor/vl-a11y.css after inline </style>`);
  }

  // Local conflicting focus-within border/shadow rules must be removed
  assert.doesNotMatch(home, /\.ask-row:focus-within\s*\{/, 'home.html must delegate .ask-row:focus-within to vendor/vl-a11y.css');
  const tmplFocus = getCssRuleBody(tmpl, '.ask-row:focus-within');
  assert.doesNotMatch(tmplFocus, /border-color|outline|box-shadow|color-mix/, 'template.html .ask-row:focus-within must only set background and not override focus indicator');

  const a11yFocus = getCssRuleBody(a11yCss, '.ask-row:focus-within');
  assert.match(a11yFocus, /border-color:\s*var\(--accent\)\s*;/, '.ask-row:focus-within must use solid var(--accent) border-color');
  assert.match(a11yFocus, /outline:\s*2px\s+solid\s+var\(--accent\)\s*;/, '.ask-row:focus-within must use 2px solid var(--accent) outline');
  assert.match(a11yFocus, /outline-offset:\s*2px\s*;/, '.ask-row:focus-within must set outline-offset: 2px');
  assert.doesNotMatch(a11yFocus, /color-mix/, '.ask-row:focus-within must not use low-contrast color-mix');

  for (const [mode, t] of [['light', light], ['dark', dark]]) {
    const accent = parseHex(t['--accent']);
    for (const bgName of ['--paper', '--sheet']) {
      const cr = contrastRatio(accent, parseHex(t[bgName]));
      assert.ok(cr >= 3.0, `${mode} .ask-row:focus-within (--accent on ${bgName}) contrast ${cr.toFixed(2)}:1 < 3.0:1`);
    }
  }
});

test('template.html: .inv and .inv:hover borders meet WCAG 2.2 SC 1.4.11 (>= 3.0:1) in light and dark modes', () => {
  const themeCss = fs.readFileSync(path.join(HERE, 'vendor', 'vl-theme.css'), 'utf8');
  const tmpl = fs.readFileSync(path.join(HERE, 'template.html'), 'utf8');
  const { light, dark } = parseThemeTokens(themeCss);

  const invRule = getCssRuleBody(tmpl, '.inv');
  assert.match(invRule, /border:\s*1px\s+solid\s+var\(--rule-ui\)\s*;/, '.inv resting border must use var(--rule-ui)');
  assert.doesNotMatch(invRule, /var\(--rule\)|color-mix/, '.inv resting border must not regress to var(--rule) or color-mix');

  const invHoverRule = getCssRuleBody(tmpl, '.inv:hover');
  assert.match(invHoverRule, /border-color:\s*var\(--accent\)\s*;/, '.inv:hover border-color must use solid var(--accent)');
  assert.doesNotMatch(invHoverRule, /color-mix|var\(--rule\)/, '.inv:hover border-color must not use color-mix or var(--rule)');

  for (const [mode, t] of [['light', light], ['dark', dark]]) {
    for (const [label, tok] of [['.inv', '--rule-ui'], ['.inv:hover', '--accent']]) {
      const border = parseHex(t[tok]);
      for (const bgName of ['--paper', '--sheet']) {
        const cr = contrastRatio(border, parseHex(t[bgName]));
        assert.ok(cr >= 3.0, `${mode} ${label} (${tok} ${t[tok]} on ${bgName} ${t[bgName]}) contrast ${cr.toFixed(2)}:1 < 3.0:1`);
      }
    }
  }
});

function findLowContrastInteractiveMixBorders(src, isHtml = false) {
  const cssBlocks = isHtml
    ? [...src.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)].map((m) => m[1])
    : [src];
  const violations = [];
  const interactiveSelRe = /(:hover|\.on\b|\[aria-pressed="true"\]|:active|:focus(?:-visible|-within)?)/;
  const lowContrastMixBorderRe = /border(?:-color)?\s*:[^;]*color-mix\([^;]*var\(--rule(?:\s*,[^)]*)?\)/i;

  for (const rawCss of cssBlocks) {
    const css = rawCss.replace(/\/\*[\s\S]*?\*\//g, '');
    for (const m of css.matchAll(/([^{}@]+)\{([^{}]+)\}/g)) {
      const selector = m[1].trim().replace(/\s+/g, ' ');
      const body = m[2].trim();
      if (!selector || !interactiveSelRe.test(selector)) continue;
      if (lowContrastMixBorderRe.test(body)) {
        violations.push({ selector, body });
      }
    }
  }
  return violations;
}

test('interactive hover & active borders across vl-a11y.css, template.html, and home.html use shared semantic tokens without color-mix(..., var(--rule))', () => {
  const a11yCss = fs.readFileSync(path.join(HERE, 'vendor', 'vl-a11y.css'), 'utf8');
  const tmpl = fs.readFileSync(path.join(HERE, 'template.html'), 'utf8');
  const home = fs.readFileSync(path.join(HERE, 'home.html'), 'utf8');

  // Verify active border rules use var(--border-interactive-active)
  for (const sel of ['.ico.on', '.btn.on']) {
    const body = getCssRuleBody(tmpl, sel);
    assert.match(body, /border-color:\s*var\(--border-interactive-active\)\s*;/, `template.html ${sel} must use var(--border-interactive-active)`);
  }

  // Verify hover border rules use var(--border-interactive-hover)
  for (const sel of ['.modesel-btn:hover', '.card:hover', '.ico:hover', '.rt-card:hover']) {
    const body = getCssRuleBody(tmpl, sel);
    assert.match(body, /border-color:\s*var\(--border-interactive-hover\)\s*;/, `template.html ${sel} must use var(--border-interactive-hover)`);
  }
  for (const sel of ['.modesel-btn:hover', '.proj:hover', '.model:hover', '.starters button:hover']) {
    const body = getCssRuleBody(home, sel);
    assert.match(body, /border-color:\s*var\(--border-interactive-hover\)\s*;/, `home.html ${sel} must use var(--border-interactive-hover)`);
  }

  // Static repository scan: no interactive border-color may use color-mix(..., var(--rule))
  for (const [file, src, isHtml] of [
    ['vendor/vl-a11y.css', a11yCss, false],
    ['template.html', tmpl, true],
    ['home.html', home, true],
  ]) {
    const violations = findLowContrastInteractiveMixBorders(src, isHtml);
    assert.deepEqual(
      violations,
      [],
      `${file} must not use color-mix(..., var(--rule)) on interactive border-color: ${JSON.stringify(violations)}`,
    );
  }

  // Self-check: ensure the static scanner reliably catches a reverted color-mix(..., var(--rule)) rule
  const sampleRegression = '.proj:hover { border-color: color-mix(in srgb, var(--accent) 40%, var(--rule)); }';
  assert.equal(findLowContrastInteractiveMixBorders(sampleRegression, false).length, 1);
  const sampleFallbackRegression = '.btn.on { border-color: color-mix(in srgb, var(--accent, #2E44C6) 50%, var(--rule, #D5DCE4)); }';
  assert.equal(findLowContrastInteractiveMixBorders(sampleFallbackRegression, false).length, 1);
});

async function connectCdp(chromeProc, port) {
  let wsUrl = '';
  for (let i = 0; i < 150; i++) {
    if (chromeProc.exitCode !== null) throw new Error(`Chrome exited early (${chromeProc.exitCode})`);
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json`);
      const tabs = await r.json();
      const page = tabs.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (page) { wsUrl = page.webSocketDebuggerUrl; break; }
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.ok(wsUrl, 'Failed to connect to headless Chrome CDP');
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  let seq = 0;
  const pending = new Map();
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
    }
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evalJs = async (expression) => {
    const res = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.text || 'JS eval error');
    return res.result.value;
  };
  return { ws, send, evalJs };
}

test('headless Chrome verifies computed light & dark contrast for .in-l.mk, all 18 .cpop .sw, and .ask-row:focus-within', { skip: !CHROME }, async (t) => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-contrast-e2e-'));
  const chromeProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-contrast-chrome-'));
  const srvPort = await getFreePort();
  const cdpPort = await getFreePort();
  const base = `http://127.0.0.1:${srvPort}`;

  const topicDir = path.join(tmpHome, 'contrast-topic');
  fs.mkdirSync(path.join(topicDir, 'data', 'qa'), { recursive: true });
  fs.writeFileSync(path.join(topicDir, 'topic.json'), JSON.stringify({
    slug: 'contrast-topic',
    title: '对比度实测主题',
    scope: '验证三类组件双主题对比度',
    learner: '测试学习者',
    starters: ['测试问题'],
  }));
  fs.writeFileSync(path.join(topicDir, 'data', 'qa', 'qa-01.json'), JSON.stringify({
    id: 'qa-01',
    at: '2026-12-24T00:00:00Z',
    q: '展示代码高亮行',
    blocks: [
      {
        t: 'view',
        kind: 'instance',
        title: '高亮代码示例',
        code: 'const a = 1;\nconst b = a + 2;\nreturn b;',
        marks: [{ line: 2, label: '1', note: '关键计算行' }],
      },
    ],
  }));

  const srv = spawn(process.execPath, [path.join(HERE, 'serve.mjs'), 'run'], {
    cwd: HERE,
    env: { ...process.env, VIBE_LEARNING_HOME: tmpHome, VIBE_LEARNING_PORT: String(srvPort), VIBE_LEARNING_DREAM: 'off' },
    stdio: 'ignore',
  });
  const chrome = spawn(CHROME, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--window-size=1280,900',
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${chromeProfile}`,
    'about:blank',
  ], { stdio: 'ignore' });

  let ws;
  t.after(async () => {
    try { ws?.close(); } catch { /* ignore */ }
    for (const proc of [chrome, srv]) {
      if (proc.exitCode === null && proc.signalCode === null) {
        try { proc.kill('SIGTERM'); } catch { /* already exited */ }
        await new Promise((resolve) => {
          const timer = setTimeout(() => {
            try { proc.kill('SIGKILL'); } catch { /* already exited */ }
            resolve();
          }, 2000);
          proc.once('exit', () => { clearTimeout(timer); resolve(); });
        });
      }
    }
    try {
      fs.rmSync(chromeProfile, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
    } catch { /* ignore late Chrome subprocess lock on tmp dir */ }
    try {
      fs.rmSync(tmpHome, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
    } catch { /* ignore late Chrome subprocess lock on tmp dir */ }
  });

  let ready = false;
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${base}/__vl`);
      if (r.ok) { ready = true; break; }
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(ready, 'serve.mjs did not become ready');

  const cdp = await connectCdp(chrome, cdpPort);
  ws = cdp.ws;
  await cdp.send('Page.enable');
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });

  const navigate = async (url) => {
    await cdp.send('Page.navigate', { url });
    for (let i = 0; i < 50; i++) {
      const state = await cdp.evalJs('document.readyState');
      if (state === 'complete') break;
      await new Promise((r) => setTimeout(r, 100));
    }
    await cdp.evalJs(`localStorage.setItem('vl-tour-home', '1'); localStorage.setItem('vl-tour-learn', '1');`);
  };

  for (const mode of ['light', 'dark']) {
    await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: mode }] });

    // 1. Learning page: .in-l.mk, .in-l.mk i, 18 .cpop .sw, and .ask-row:focus-within
    await navigate(`${base}/contrast-topic/`);
    await cdp.evalJs(`new Promise((resolve) => {
      const start = Date.now();
      const poll = () => {
        if (document.querySelector('.in-l.mk') && document.querySelector('#ask-input')) return resolve();
        if (Date.now() - start > 5000) return resolve();
        setTimeout(poll, 50);
      };
      poll();
    })`);

    const learnData = await cdp.evalJs(`(() => {
      const rs = getComputedStyle(document.documentElement);
      const probe = (expr) => {
        const d = document.createElement('div');
        d.style.color = expr;
        document.body.appendChild(d);
        const c = getComputedStyle(d).color;
        d.remove();
        return c;
      };
      const paper = probe('var(--paper)');
      const sheet = probe('var(--sheet)');

      const mk = document.querySelector('.in-l.mk');
      const mkI = mk.querySelector('i');
      const mkCs = getComputedStyle(mk);
      const mkICs = getComputedStyle(mkI);

      // Render a temporary .cpop with all 18 [data-tag] .sw buttons to measure real computed border colors
      const tags = ['red','pink','coral','orange','brown','sand','lime','green','mint','teal','cyan','sky','indigo','violet','purple','magenta','gray','slate'];
      const pop = document.createElement('div');
      pop.className = 'cpop';
      for (const tag of tags) {
        const b = document.createElement('button');
        b.className = 'sw';
        b.dataset.tag = tag;
        pop.appendChild(b);
      }
      document.body.appendChild(pop);
      const swatches = [...pop.querySelectorAll('.sw')].map((b) => ({
        tag: b.dataset.tag,
        borderColor: getComputedStyle(b).borderTopColor,
        borderWidth: getComputedStyle(b).borderTopWidth,
      }));
      pop.remove();

      const askInput = document.querySelector('#ask-input');
      askInput.focus();
      const askRow = document.querySelector('.ask-row');
      const askCs = getComputedStyle(askRow);

      return {
        paper,
        sheet,
        mkBg: mkCs.backgroundColor,
        mkColor: mkCs.color,
        mkIColor: mkICs.color,
        swatches,
        askBorder: askCs.borderTopColor,
        askOutlineColor: askCs.outlineColor,
        askOutlineWidth: askCs.outlineWidth,
        askOutlineStyle: askCs.outlineStyle,
        askOutlineOffset: askCs.outlineOffset,
      };
    })()`);

    const paperRgb = parseCssColor(learnData.paper).rgb;
    const sheetRgb = parseCssColor(learnData.sheet).rgb;

    const mkBg = parseCssColor(learnData.mkBg);
    const mkColor = parseCssColor(learnData.mkColor);
    const mkIColor = parseCssColor(learnData.mkIColor);
    assert.equal(mkBg.alpha, 1, `${mode} .in-l.mk background must be opaque`);
    assert.ok(contrastRatio(mkColor.rgb, mkBg.rgb) >= 4.5, `${mode} computed .in-l.mk text contrast < 4.5:1`);
    assert.ok(contrastRatio(mkIColor.rgb, mkBg.rgb) >= 4.5, `${mode} computed .in-l.mk i line-number contrast < 4.5:1`);

    assert.equal(learnData.swatches.length, 18);
    for (const sw of learnData.swatches) {
      assert.equal(sw.borderWidth, '1px', `${mode} .cpop .sw[data-tag="${sw.tag}"] must have 1px border`);
      const border = parseCssColor(sw.borderColor);
      assert.equal(border.alpha, 1, `${mode} .cpop .sw[data-tag="${sw.tag}"] border must be opaque`);
      const cr = contrastRatio(border.rgb, sheetRgb);
      assert.ok(cr >= 3.0, `${mode} computed .cpop .sw[data-tag="${sw.tag}"] border contrast ${cr.toFixed(2)}:1 < 3.0:1`);
    }

    assert.equal(learnData.askOutlineStyle, 'solid', `${mode} template .ask-row:focus-within must have solid outline`);
    assert.equal(learnData.askOutlineWidth, '2px', `${mode} template .ask-row:focus-within must have 2px outline`);
    assert.equal(learnData.askOutlineOffset, '2px', `${mode} template .ask-row:focus-within must have 2px outline-offset`);
    const learnBorder = parseCssColor(learnData.askBorder);
    const learnOutline = parseCssColor(learnData.askOutlineColor);
    assert.ok(contrastRatio(learnBorder.rgb, sheetRgb) >= 3.0, `${mode} template .ask-row:focus-within border on --sheet < 3.0:1`);
    assert.ok(contrastRatio(learnOutline.rgb, sheetRgb) >= 3.0, `${mode} template .ask-row:focus-within outline on --sheet < 3.0:1`);

    // 2. Home page: .ask-row:focus-within against --paper
    await navigate(`${base}/`);
    const homeData = await cdp.evalJs(`(() => {
      const q = document.querySelector('#q');
      q.focus();
      const row = document.querySelector('.ask-row');
      const cs = getComputedStyle(row);
      return {
        borderColor: cs.borderTopColor,
        outlineColor: cs.outlineColor,
        outlineWidth: cs.outlineWidth,
        outlineStyle: cs.outlineStyle,
        outlineOffset: cs.outlineOffset,
      };
    })()`);
    assert.equal(homeData.outlineStyle, 'solid', `${mode} home .ask-row:focus-within must have solid outline`);
    assert.equal(homeData.outlineWidth, '2px', `${mode} home .ask-row:focus-within must have 2px outline`);
    assert.equal(homeData.outlineOffset, '2px', `${mode} home .ask-row:focus-within must have 2px outline-offset`);
    const homeBorder = parseCssColor(homeData.borderColor);
    const homeOutline = parseCssColor(homeData.outlineColor);
    assert.ok(contrastRatio(homeBorder.rgb, paperRgb) >= 3.0, `${mode} home .ask-row:focus-within border on --paper < 3.0:1`);
    assert.ok(contrastRatio(homeOutline.rgb, paperRgb) >= 3.0, `${mode} home .ask-row:focus-within outline on --paper < 3.0:1`);
  }
});

