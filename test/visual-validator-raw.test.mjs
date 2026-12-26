import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCheck } from '../eval/visual-eval.mjs';
import { runCheckOnSvg, VALID_SVG } from '../eval/harness.mjs';

test('check.mjs detects clipped <text> outside viewBox with exit code 1 when autofit is disabled', () => {
  const clippedSvg =
    '<svg viewBox="0 0 300 120">' +
    '<rect x="10" y="20" width="280" height="80" rx="8" style="fill:var(--accent-soft);stroke:var(--accent)"/>' +
    '<text x="275" y="66" font-size="18">这段文字明显超出了右侧 viewBox 边界</text>' +
    '</svg>';
  const res = runCheckOnSvg(clippedSvg, { skipAutofit: true });
  assert.equal(res.exitCode, 1, `Expected exitCode 1 for clipped text:\n${res.stdout}`);
  assert.ok(res.stdout.includes('SVG 文字超出 viewBox'), `Expected viewBox clip error in output:\n${res.stdout}`);
  assert.ok(res.stdout.includes('这段文字明显超出了右侧 viewBox 边界'), `Expected clipped text label in output:\n${res.stdout}`);
});

test('check.mjs detects overlapping sibling <text> boxes with exit code 1 when autofit is disabled', () => {
  const overlappingSvg =
    '<svg viewBox="0 0 400 140">' +
    '<rect x="20" y="20" width="360" height="100" rx="8" style="fill:var(--accent-soft);stroke:var(--accent)"/>' +
    '<text x="120" y="70" font-size="18">第一段重叠标签</text>' +
    '<text x="125" y="72" font-size="18">第二段重叠标签</text>' +
    '</svg>';
  const res = runCheckOnSvg(overlappingSvg, { skipAutofit: true });
  assert.equal(res.exitCode, 1, `Expected exitCode 1 for overlapping text:\n${res.stdout}`);
  assert.ok(res.stdout.includes('SVG 文字重叠'), `Expected overlap error in output:\n${res.stdout}`);
  assert.ok(
    res.stdout.includes('第一段重叠标签') && res.stdout.includes('第二段重叠标签'),
    `Expected overlapping text labels in output:\n${res.stdout}`,
  );
});

test('VL_CHECK_SKIP_SVG_AUTOFIT=1 passes on valid SVG and runCheck(skipSvgAutofit: true) catches raw viewBox clip', async () => {
  const validRes = runCheckOnSvg(VALID_SVG, { skipAutofit: true });
  assert.equal(validRes.exitCode, 0, `Expected exitCode 0 on valid SVG with VL_CHECK_SKIP_SVG_AUTOFIT=1:\n${validRes.stdout}`);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-runcheck-raw-'));
  const dir = path.join(tmp, 'raw-clip');
  try {
    fs.mkdirSync(path.join(dir, 'data', 'qa'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'topic.json'),
      JSON.stringify({ slug: 'raw-clip', title: '原始越界检查', learner: '初学者', scope: '测试', brief: '底稿', starters: ['问'] }),
    );
    fs.writeFileSync(
      path.join(dir, 'data', 'qa', 'qa-clip.json'),
      JSON.stringify({
        id: 'qa-clip',
        q: '原始越界测试',
        at: '2026-01-01T00:00:00Z',
        blocks: [
          { t: 'text', md: '测试原始越界。' },
          {
            t: 'view',
            kind: 'draw',
            title: '原始越界图',
            alt: '原始越界图',
            svg: '<svg viewBox="0 0 300 120"><rect x="10" y="20" width="280" height="80" rx="8" style="fill:var(--accent-soft);stroke:var(--accent)"/><text x="275" y="66" font-size="18">这段文字明显超出了右侧 viewBox 边界</text></svg>',
          },
        ],
      }),
    );
    const checkRes = await runCheck(dir, { skipSvgAutofit: true });
    assert.equal(checkRes.failed, false);
    assert.equal(checkRes.exit, 1);
    assert.ok(checkRes.issues.some((i) => i.includes('SVG 文字超出 viewBox')), `Expected raw viewBox clip issue:\n${checkRes.issues.join('\n')}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
