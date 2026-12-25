import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkTopic } from '../render.mjs';
import { validateSvgMarkup } from '../visual-validator.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SPEC_PATH = path.join(REPO, 'answer-spec.md');
const SERVE_PATH = path.join(REPO, 'serve.mjs');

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

test('answer-spec.md is under 20 KB, visual-first, and embeds 3 valid canonical SVG examples', () => {
  const spec = fs.readFileSync(SPEC_PATH, 'utf8');
  // 平常提问发给模型的那份不带「复述」一节（template.html 的 SPEC_PLAIN），按它算；复述页多带的那一节另有上限
  const retell = /\n## 复述\n[\s\S]*?(?=\n## |$)/.exec(spec)[0];
  const bytes = Buffer.byteLength(spec, 'utf8') - Buffer.byteLength(retell, 'utf8');
  assert.ok(bytes < 20480, `Expected answer-spec.md without the retell section < 20 KB, got ${bytes} bytes`);
  assert.ok(Buffer.byteLength(retell, 'utf8') < 4096, 'Expected the retell section < 4 KB');

  // No full-sentence diagram rules or permission for dense prose in SVGs
  for (const banned of ['写成完整的句子', '字多一点没关系', '写完整的话', '画在图里，就在这一页新出来的东西']) {
    assert.ok(!spec.includes(banned), `answer-spec.md must not include legacy rule: ${banned}`);
  }

  // Required rules: concise label budget, steps[].md narration, highlight ink pairing, security restrictions
  assert.match(spec, /2–5 个词/);
  assert.match(spec, /steps\[\]\.md/);
  assert.match(spec, /\.st-frame/);
  assert.ok(spec.includes('--marker-ink'), 'answer-spec.md must document --marker-ink');
  assert.ok(spec.includes('--accent-ink'), 'answer-spec.md must document --accent-ink');
  for (const tag of ['<script>', '<style>', '<image>', '<foreignObject>', '<a>', '外部链接']) {
    assert.ok(spec.includes(tag), `answer-spec.md must preserve security restriction for ${tag}`);
  }

  // Extract canonical JSON view examples from answer-spec.md (excluding schema placeholder with '…')
  const jsonLines = spec
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('{"t":"view"') && l.includes('<svg ') && l.includes('</svg>') && !l.includes('>…</svg>'));

  assert.ok(jsonLines.length >= 3, `Expected at least 3 complete SVG JSON examples, found ${jsonLines.length}`);

  const views = jsonLines.map((line) => JSON.parse(line));
  const draws = views.filter((v) => v.kind === 'draw');
  const steps = views.filter((v) => v.kind === 'steps');
  assert.ok(draws.length >= 2, 'Expected at least 2 canonical draw SVG examples (comparison & containment)');
  assert.ok(steps.length >= 1, 'Expected at least 1 canonical steps SVG example');

  for (const v of views) {
    assert.ok(v.title && v.alt, 'Each canonical example must include title and alt');
    assert.match(v.svg, /^<svg\s+viewBox=['"][^'"]+['"][\s\S]*<\/svg>$/);
    assert.ok(!/\bwidth=|\bheight=/i.test(v.svg.slice(0, v.svg.indexOf('>'))), 'Root <svg> must not specify width/height');
    assert.ok(v.svg.includes('var(--'), 'Canonical SVG must use CSS color variables');
    assert.ok(!/<(script|style|image|foreignObject|a)\b/i.test(v.svg), 'Canonical SVG must obey security restrictions');
    assert.ok(!/data-say=/i.test(v.svg), 'Canonical SVG must not stack data-say prose paragraphs');
    assert.ok(!/fill:var\(--marker\)[^>]*><text[^>]*fill:var\(--ink\)/.test(v.svg), `Canonical SVG「${v.title}」must not pair --marker with --ink`);
    const vr = validateSvgMarkup(v.svg, v.kind === 'steps' ? { steps: v.steps } : {});
    assert.equal(vr.ok, true, `Canonical SVG「${v.title}」must pass validateSvgMarkup: ${vr.errors.join('; ')}`);
    assert.equal(vr.metrics.highlightInkMismatches, 0, `Canonical SVG「${v.title}」must have 0 highlight ink mismatches`);
  }

  for (const s of steps) {
    assert.ok(Array.isArray(s.steps) && s.steps.length >= 3, 'steps example must have >= 3 steps');
    for (const st of s.steps) {
      assert.ok(typeof st.md === 'string' && st.md.trim().length > 0, 'Each step must use steps[].md');
      assert.equal(st.say, undefined, 'steps example should not use steps[].say');
    }
    assert.match(s.svg, /data-step=/, 'steps SVG must use data-step attributes');
  }

  // Validate all 3 canonical examples through render.mjs checkTopic()
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-spec-check-'));
  try {
    const slug = 'canonical-examples';
    const dir = path.join(tmp, slug);
    fs.mkdirSync(path.join(dir, 'data', 'qa'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'topic.json'), JSON.stringify({
      slug,
      title: 'Canonical SVG Examples',
      learner: 'Test learner',
      scope: 'Verify canonical SVG examples',
      brief: 'Test brief',
      starters: ['Q1'],
    }));
    views.forEach((v, idx) => {
      const id = `qa-${idx + 1}`;
      fs.writeFileSync(path.join(dir, 'data', 'qa', `${id}.json`), JSON.stringify({
        id,
        q: v.title,
        at: new Date().toISOString(),
        blocks: [{ t: 'text', md: '简明结论。' }, v],
      }));
    });
    const res = checkTopic(dir);
    assert.deepEqual(res.errors, [], `checkTopic errors: ${res.errors.join('; ')}`);
    assert.deepEqual(res.warnings, [], `checkTopic warnings: ${res.warnings.join('; ')}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('serve.mjs DEFAULT_LEARNER and GLOBAL_DREAM_PROMPT remove full-sentence and diagram opt-out rules', () => {
  const src = fs.readFileSync(SERVE_PATH, 'utf8');
  const learnerMatch = src.match(/const DEFAULT_LEARNER = '([^']+)';/);
  assert.ok(learnerMatch, 'DEFAULT_LEARNER must exist');
  const learner = learnerMatch[1];
  assert.ok(!learner.includes('写成完整的话'), 'DEFAULT_LEARNER must not mandate full sentences on diagrams');
  assert.match(learner, /真术语/);
  assert.match(learner, /简短/);

  const globalMatch = src.match(/const GLOBAL_DREAM_PROMPT = `([\s\S]*?)`;/);
  assert.ok(globalMatch, 'GLOBAL_DREAM_PROMPT must exist');
  const globalPrompt = globalMatch[1];
  assert.ok(!globalPrompt.includes('要不要图'), 'GLOBAL_DREAM_PROMPT must not include diagram opt-out question');
  assert.match(globalPrompt, /图示风格/);
  assert.match(globalPrompt, /密度/);
});

test('topicDream preserves diagram kind, title, alt, steps[].md, and SVG label fallback in prompt and persists visual metaphors', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-dream-mem-'));
  const binDir = path.join(tmp, 'bin');
  const vlHome = path.join(tmp, 'vl-home');
  const logFile = path.join(tmp, 'dream-prompts.jsonl');
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(vlHome, { recursive: true });

  // Stub claude CLI that records the prompt and returns a valid topicDream JSON with 画面约定
  const stub = `#!/usr/bin/env node
const fs = require('node:fs');
const chunks = [];
process.stdin.on('data', (c) => chunks.push(c));
process.stdin.on('end', () => {
  const input = Buffer.concat(chunks).toString('utf8');
  fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ prompt: input }) + '\\n');
  const result = JSON.stringify({
    brief: '核心概念已掌握。\\n\\n## 画面约定\\n延续「套娃封装」和「竖向调用栈」比喻。',
    starters: ['下一个问题是什么？'],
    scope: '深入理解网络与内存模型',
    digest: { subject: '计算机基础', text: '已掌握封装与调用栈（qa: qa-1）。' }
  });
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result }) + '\\n');
});
`;
  fs.writeFileSync(path.join(binDir, 'claude'), stub, { mode: 0o755 });

  // Create a topic with 3 QAs covering draw (with alt), steps (with md & alt), and draw (without alt, with SVG <text>)
  const slug = 'net-memory';
  const topicDir = path.join(vlHome, slug);
  fs.mkdirSync(path.join(topicDir, 'data', 'qa'), { recursive: true });
  fs.writeFileSync(path.join(topicDir, 'topic.json'), JSON.stringify({
    slug,
    title: '网络与内存模型',
    learner: '初学者',
    scope: '理解数据包与调用栈',
    brief: '初始底稿',
    starters: ['什么是封装？'],
  }));

  const past = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  fs.writeFileSync(path.join(topicDir, 'data', 'qa', 'qa-1.json'), JSON.stringify({
    id: 'qa-1',
    q: '数据包怎么封装？',
    at: past,
    blocks: [
      { t: 'text', md: '每一层都在外面加一层信封。' },
      {
        t: 'view',
        kind: 'draw',
        title: '数据包逐层封装',
        alt: '套娃式嵌套：IP 包着 TCP 段，TCP 包着 HTTP 报文',
        svg: "<svg viewBox='0 0 720 210'><rect x='10' y='10' width='100' height='50'/><text x='20' y='30'>IP 数据包</text></svg>",
      },
    ],
  }));

  fs.writeFileSync(path.join(topicDir, 'data', 'qa', 'qa-2.json'), JSON.stringify({
    id: 'qa-2',
    q: '函数调用栈怎么工作？',
    at: past,
    blocks: [
      { t: 'text', md: '后进先出。' },
      {
        t: 'view',
        kind: 'steps',
        title: '调用栈压栈与弹栈',
        alt: '竖向栈帧：调用向上压栈，返回后弹出释放',
        steps: [
          { md: '先压入 **main 栈帧**。' },
          { md: '再压入 **double 栈帧**。' },
        ],
        svg: "<svg viewBox='0 0 720 230'><g data-step='2'><text x='10' y='20'>double</text></g></svg>",
      },
    ],
  }));

  fs.writeFileSync(path.join(topicDir, 'data', 'qa', 'qa-3.json'), JSON.stringify({
    id: 'qa-3',
    q: '缓存命中是什么？',
    at: past,
    blocks: [
      { t: 'text', md: '直接从快存储取。' },
      {
        t: 'view',
        kind: 'draw',
        title: '缓存路径',
        svg: "<svg viewBox='0 0 720 200'><text x='10' y='20'>请求</text><text x='80' y='20'>缓存 Cache</text></svg>",
      },
    ],
  }));

  const port = await getFreePort();
  const child = spawn(process.execPath, [SERVE_PATH, 'run'], {
    env: {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH || ''}`,
      VIBE_LEARNING_HOME: vlHome,
      VIBE_LEARNING_PORT: String(port),
      VIBE_LEARNING_AGENT: 'claude',
      VIBE_LEARNING_DREAM_MIN_QA: '1',
      VIBE_LEARNING_DREAM_IDLE_MIN: '0',
      VIBE_LEARNING_DREAM_GAP_H: '0',
      VIBE_LEARNING_DREAM_FIRST_MIN: '0.002',
      VIBE_LEARNING_DREAM_TICK_MIN: '0.02',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  t.after(() => {
    child.kill('SIGTERM');
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // Wait for topicDream to complete and update topic.json
  const deadline = Date.now() + 10000;
  let updatedTopic = null;
  while (Date.now() < deadline) {
    const cur = JSON.parse(fs.readFileSync(path.join(topicDir, 'topic.json'), 'utf8'));
    if (cur.dream?.at) {
      updatedTopic = cur;
      break;
    }
    await new Promise((r) => setTimeout(r, 100));
  }

  assert.ok(updatedTopic, 'Timed out waiting for topicDream to finish');
  assert.ok(updatedTopic.brief.includes('画面约定'), 'Updated brief should persist visual conventions');

  const logs = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(logs.length >= 1, 'Expected at least one dream prompt logged');
  const prompt = logs[0].prompt;

  assert.ok(prompt.includes('画面约定'), 'TOPIC_DREAM_PROMPT should instruct persisting 画面约定');
  assert.ok(!prompt.includes('图都略去了'), 'topicDream prompt must not claim diagrams were omitted');
  assert.ok(prompt.includes('【图(draw)：数据包逐层封装】'), 'Should preserve draw kind and title');
  assert.ok(prompt.includes('画面/比喻：套娃式嵌套：IP 包着 TCP 段，TCP 包着 HTTP 报文'), 'Should preserve alt metaphor');
  assert.ok(prompt.includes('【图(steps)：调用栈压栈与弹栈】'), 'Should preserve steps kind and title');
  assert.ok(prompt.includes('先压入 **main 栈帧**。'), 'Should preserve steps[].md narration');
  assert.ok(prompt.includes('图内标签：请求 / 缓存 Cache'), 'Should extract SVG <text> labels when alt is absent');
  assert.ok(!prompt.includes('<svg'), 'Raw <svg> markup must not be leaked into topicDream prompt');
});
