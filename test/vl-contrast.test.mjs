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

    // SC 1.4.3: Normal text >= 4.5:1
    for (const tok of ['--ink', '--ink-2', '--ink-3', '--accent', '--err', '--ok']) {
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

  const darkMixMatch = tmpl.match(/@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*\[data-tag\]\s*\{\s*--tc:\s*color-mix\(in srgb,\s*var\(--te\)\s*(\d+)%,\s*var\(--sheet\)\);\s*\}\s*\}/);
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
