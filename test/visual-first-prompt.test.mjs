import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkTopic } from '../render.mjs';
import { parseViewBox, validateViewBlock } from '../visual-validator.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SPEC_PATH = path.join(REPO, 'answer-spec.md');
const SERVE_PATH = path.join(REPO, 'serve.mjs');

function assertSpecConsistency(spec) {
  const bytes = Buffer.byteLength(spec, 'utf8');
  assert.ok(bytes < 10240, `Expected answer-spec.md < 10 KB (10240 bytes), got ${bytes} bytes`);

  // Structured prohibition: no legacy in-SVG narration or data-say authoring instructions
  const bannedPatterns = [
    { name: 'legacy full-sentence rule', re: /写成完整的句子|字多一点没关系|写完整的话/ },
    { name: 'in-SVG narration rule', re: /图上面不另放说明|话写在图里|画在图里/ },
    { name: 'data-say authoring instruction', re: /<g\b[^>]*\bdata-say\b|\bdata-say\s*=\s*['"]\d|包在[^。\n]*data-say|steps\s*里的\s*say/i },
    { name: 'conflicting 600px viewBox width', re: /viewBox\s*=\s*['"]0\s+0\s+600\b/i },
  ];
  for (const { name, re } of bannedPatterns) {
    assert.ok(!re.test(spec), `answer-spec.md must not include ${name} (matched ${re})`);
  }

  // Narrow 300px canvas exception may only appear inside the 备注卡片 section
  const sections = spec.split(/(?=^## )/m);
  for (const sec of sections) {
    const heading = sec.split('\n')[0];
    if (!heading.includes('备注卡片')) {
      assert.ok(!/viewBox[^。\n]*300|宽\s*300/.test(sec), `300px narrow canvas exception must only appear in 备注卡片, found in: ${heading}`);
    }
  }

  // No duplicated technical spec / palette / security clauses in prose
  const proseLines = spec.split('\n').filter((l) => !l.trim().startsWith('{"t":"view"')).join('\n');
  assert.equal((proseLines.match(/12KB/g) || []).length, 1, '12KB size limit should appear once (no duplicate tech spec)');
  assert.equal((proseLines.match(/--accent-soft/g) || []).length, 1, 'Color palette should appear once (no duplicate palette)');
  assert.equal((proseLines.match(/<foreignObject>/g) || []).length, 1, 'Security restriction clause should appear once');

  // Required rules: concise label budget, steps[].md narration, declarative motion, security restrictions
  assert.match(spec, /2–5 个词/);
  assert.match(spec, /steps\[\]\.md/);
  assert.match(spec, /\.st-frame/);
  assert.match(spec, /data-anim/);
  assert.match(spec, /data-focus/);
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
    const vb = parseViewBox(v.svg);
    assert.ok(vb, 'Canonical SVG must have a valid viewBox');
    assert.equal(vb.width, 720, `Canonical SVG viewBox width must be 720, got ${vb.width} for ${v.title}`);
    assert.ok(vb.height >= 220 && vb.height <= 460, `Canonical SVG viewBox height must be 220–460, got ${vb.height} for ${v.title}`);
    assert.ok(v.svg.includes('var(--'), 'Canonical SVG must use CSS color variables');
    assert.ok(!/<(script|style|image|foreignObject|a)\b/i.test(v.svg), 'Canonical SVG must obey security restrictions');
    assert.ok(!/data-say=/i.test(v.svg), 'Canonical SVG must not stack data-say prose paragraphs');
    const vr = validateViewBlock(v, { where: v.title });
    assert.equal(vr.ok, true, `validateViewBlock failed for ${v.title}: ${vr.errors.join('; ')}`);
  }

  for (const s of steps) {
    assert.ok(Array.isArray(s.steps) && s.steps.length >= 3, 'steps example must have >= 3 steps');
    for (const st of s.steps) {
      assert.ok(typeof st.md === 'string' && st.md.trim().length > 0, 'Each step must use steps[].md');
      assert.equal(st.say, undefined, 'steps example should not use steps[].say');
    }
    assert.match(s.svg, /data-step=/, 'steps SVG must use data-step attributes');
    assert.match(s.svg, /\bdata-(?:anim|motion)=/, 'canonical steps SVG must demonstrate declarative motion (data-anim/data-motion)');
    assert.match(s.svg, /\bdata-focus=/, 'canonical steps SVG must demonstrate data-focus');
  }

  return views;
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

test('answer-spec.md is under 10 KB, contradiction-free, and embeds 3 valid 720px canonical SVG examples with motion', () => {
  const spec = fs.readFileSync(SPEC_PATH, 'utf8');
  const views = assertSpecConsistency(spec);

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

test('answer-spec.md consistency guard rejects legacy data-say, 600px viewBox, duplicate tech spec, and >10KB bloat', () => {
  const spec = fs.readFileSync(SPEC_PATH, 'utf8');
  assert.throws(() => assertSpecConsistency(spec + '\n包在 <g data-say="3"> 里。\n'), /data-say/);
  assert.throws(() => assertSpecConsistency(spec + '\n图上面不另放说明。\n'), /in-SVG narration/);
  assert.throws(() => assertSpecConsistency(spec + '\n宽 600（viewBox="0 0 600 300"）。\n'), /600px viewBox/);
  assert.throws(() => assertSpecConsistency(spec + '\n' + 'x'.repeat(2048)), /10 KB/);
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
