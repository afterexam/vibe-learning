import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { HERE } from '../render.mjs';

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

test('template.html: .st-pic .st-dim and .st-said:not(.st-off) use semantic text tokens and >= 0.72 shape opacity', () => {
  const themeCss = fs.readFileSync(path.join(HERE, 'vendor', 'vl-theme.css'), 'utf8');
  const tmpl = fs.readFileSync(path.join(HERE, 'template.html'), 'utf8');
  const { light, dark } = parseThemeTokens(themeCss);

  // Must not regress to low-opacity group dimming
  assert.doesNotMatch(tmpl, /\.st-pic\s+\.st-dim\s*\{\s*opacity:\s*0?\.[0-6]/, '.st-dim must not use low opacity < 0.7');
  assert.doesNotMatch(tmpl, /\.st-pic\s+\.st-said:not\(\.st-off\)\s*\{\s*opacity:\s*0?\.[0-6]/, '.st-said must not use low opacity < 0.7');

  // Verify semantic text rules exist
  const dimTextMatch = tmpl.match(/\.st-pic\s+\.st-dim[^{]*:is\(text[^)]*\)\s*\{([^}]*)\}/);
  assert.ok(dimTextMatch, 'Expected .st-pic .st-dim text rule using semantic token');
  assert.match(dimTextMatch[1], /fill:\s*var\(--ink-3\)/);
  assert.match(dimTextMatch[1], /opacity:\s*1/);

  const saidTextMatch = tmpl.match(/\.st-pic\s+\.st-said:not\(\.st-off\)[^{]*:is\(text[^)]*\)\s*\{([^}]*)\}/);
  assert.ok(saidTextMatch, 'Expected .st-pic .st-said:not(.st-off) text rule using semantic token');
  assert.match(saidTextMatch[1], /fill:\s*var\(--ink-2\)/);
  assert.match(saidTextMatch[1], /opacity:\s*1/);

  // Verify shape dimming opacity >= 0.72 and contrast math
  const dimShapeMatch = tmpl.match(/\.st-pic\s+\.st-dim[^{]*:is\(path[^)]*\)\s*\{\s*opacity:\s*([0-9.]+)\s*;\s*\}/);
  assert.ok(dimShapeMatch, 'Expected .st-pic .st-dim non-text shape opacity rule');
  const dimOpacity = parseFloat(dimShapeMatch[1]);
  assert.ok(dimOpacity >= 0.72, `.st-dim non-text opacity (${dimOpacity}) must be >= 0.72`);

  const saidShapeMatch = tmpl.match(/\.st-pic\s+\.st-said:not\(\.st-off\)[^{]*:is\(path[^)]*\)\s*\{\s*opacity:\s*([0-9.]+)\s*;\s*\}/);
  assert.ok(saidShapeMatch, 'Expected .st-pic .st-said:not(.st-off) non-text shape opacity rule');
  const saidOpacity = parseFloat(saidShapeMatch[1]);
  assert.ok(saidOpacity >= 0.72, `.st-said non-text opacity (${saidOpacity}) must be >= 0.72`);

  for (const [mode, t] of [['light', light], ['dark', dark]]) {
    const ink = parseHex(t['--ink']);
    const ink2 = parseHex(t['--ink-2']);
    const ink3 = parseHex(t['--ink-3']);
    for (const [bgName, bg] of [['--sheet', parseHex(t['--sheet'])], ['--paper', parseHex(t['--paper'])]]) {
      const dimTextCr = contrastRatio(ink3, bg);
      assert.ok(dimTextCr >= 4.5, `${mode} .st-dim text (--ink-3) on ${bgName}: ${dimTextCr.toFixed(2)}:1 < 4.5:1`);

      const saidTextCr = contrastRatio(ink2, bg);
      assert.ok(saidTextCr >= 4.5, `${mode} .st-said text (--ink-2) on ${bgName}: ${saidTextCr.toFixed(2)}:1 < 4.5:1`);

      const dimInkBlended = mixSrgb(ink, dimOpacity, bg);
      const dimInkCr = contrastRatio(dimInkBlended, bg);
      assert.ok(dimInkCr >= 4.5, `${mode} .st-dim --ink @ ${dimOpacity} on ${bgName}: ${dimInkCr.toFixed(2)}:1 < 4.5:1`);
    }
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
