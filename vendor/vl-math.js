// Vibe Learning 前后端共享数学公式基础模块（零 DOM 依赖）：
// 1. JSON 转义规范化（fixEscapes）与统一 b/f/n/r/t 开头 LaTeX 命令白名单；
// 2. 控制字符安全还原（texFix，不破坏多行公式制表符缩进）；
// 3. 单遍词法扫描器（scanMath / hasMath / stripMathDelims / isMixedOrMultiMath / hasUnclosedMathDelim）；
// 4. SVG <text> 数学式内未转义 < 保护（protectSvgMathLt，不放宽 DOMPurify 安全边界）。
// 浏览器经 /_vendor/vl-math.js 挂载到 window.VLMath；服务端 visual-validator.mjs 通过 vm 单次加载复用同一份实现。
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module && module.exports) {
    module.exports = api;
  }
  if (root && typeof root === 'object') {
    root.VLMath = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : typeof window !== 'undefined' ? window : this, function () {
  'use strict';

  // 所有以 b/f/n/r/t 开头、在 JSON 中单反斜杠会被 JSON.parse 破坏为控制字符（\b \f \n \r \t）的常用 KaTeX 命令
  const LATEX_BFNRT_COMMANDS = Object.freeze([
    // b*
    'begin', 'beta', 'bar', 'binom', 'big', 'bigg', 'bigl', 'bigr', 'bigm',
    'biggl', 'biggr', 'biggm', 'bigcap', 'bigcup', 'bigoplus', 'bigotimes',
    'bigodot', 'bigsqcup', 'bigvee', 'bigwedge', 'boldsymbol', 'bf', 'bm',
    'bmod', 'bullet', 'bot', 'boxed', 'backslash', 'because', 'between', 'breve',
    // f*
    'frac', 'forall', 'flat', 'frown',
    // n*
    'nu', 'neq', 'ne', 'nabla', 'not', 'notin', 'newline', 'neg', 'nexists',
    'nleq', 'ngeq', 'nless', 'ngtr', 'nmid', 'nparallel', 'nsim', 'ncong',
    'nsubseteq', 'nsupseteq', 'nleftarrow', 'nrightarrow', 'nleftrightarrow',
    'nLeftarrow', 'nRightarrow', 'nLeftrightarrow', 'nearrow', 'nwarrow',
    'nolimits', 'natural',
    // r*
    'rho', 'right', 'rightarrow', 'Rightarrow', 'rightleftharpoons',
    'rightarrowtail', 'rightharpoondown', 'rightharpoonup', 'rightleftarrows',
    'rangle', 'rbrace', 'rbrack', 'rceil', 'rfloor', 'rm', 'rtimes', 'rvert', 'rVert',
    // t*
    'theta', 'Theta', 'tau', 'times', 'text', 'textbf', 'textit', 'textrm',
    'textsf', 'texttt', 'textnormal', 'tfrac', 'tbinom', 'tilde', 'to', 'top',
    'triangle', 'triangledown', 'triangleleft', 'triangleright', 'triangleq',
    'therefore', 'thicksim', 'thickapprox', 'thinspace', 'tiny',
  ]);

  const LATEX_BFNRT_RE = new RegExp('^(?:' + LATEX_BFNRT_COMMANDS.join('|') + ')(?![a-zA-Z])');

  // 必须在 KaTeX displayMode: true 下渲染的环境
  const DISPLAY_ENV_RE = /\\begin\{(?:align\*?|alignat\*?|equation\*?|gather\*?|CD)\}/;
  const BARE_DISPLAY_ENV_RE = /^\\begin\{(align\*?|alignat\*?|equation\*?|gather\*?|CD)\}/;

  // \text{中文} 等 KaTeX 文本命令：行内 $...$ 校验中文时先剥离，避免把含中文标签的合法公式误判为普通文本
  const MATH_TEXT_CMD_RE = /\\{1,2}(?:text(?:bf|it|rm|sf|tt|normal)?|mathrm|operatorname|hbox)\{[^{}]*\}/g;

  // 定位 start 开始的 JSON 字符串闭合引号位置（未闭合则退回到 src.length）
  function findJsonStringEnd(src, start) {
    let k = start;
    while (k < src.length) {
      if (src[k] === '\\') { k += 2; continue; }
      if (src[k] === '"') return k;
      k++;
    }
    return src.length;
  }

  // tex / sym 字段整串都是公式源文本
  function isWholeMathField(src, start) {
    return /"(?:tex|sym)"\s*:\s*"$/.test(src.slice(Math.max(0, start - 40), start));
  }

  // 在 JSON 字符串源文本中，n 个连续反斜杠经 fixEscapes + JSON.parse 后变成 ceil(n/2) 个反斜杠；
  // 若其为奇数，则紧随字符处于有效 LaTeX 转义/定界状态（兼容单反斜杠 \(/\[/\$ 与双反斜杠 \\(/\\[/\\$，排除 \\\( 与 \\\\(）。
  function isDecodedEscaped(bsCount) {
    return bsCount > 0 && (Math.ceil(bsCount / 2) & 1) === 1;
  }

  // 扫描单个 JSON 字符串（src[start..end)）内的全部有效闭合数学区间 [[rStart, rEnd], ...]，
  // 先跳过 Markdown 围栏代码块与行内代码，再识别 $$...$$、$...$、\(...\)、\[...\] 与裸 display 环境。
  function scanMathSourceRanges(src, start) {
    const end = findJsonStringEnd(src, start);
    const ranges = [];
    let i = start;

    while (i < end) {
      const ch = src[i];

      // 1. 跳过 Markdown 围栏代码块（>=3 反引号）与行内代码（匹配反引号数且不跨未转义换行）
      if (ch === '`') {
        let tickCount = 1;
        while (i + tickCount < end && src[i + tickCount] === '`') tickCount++;
        if (tickCount >= 3) {
          const fence = src.slice(i, i + tickCount);
          const closeIdx = src.indexOf(fence, i + tickCount);
          if (closeIdx !== -1 && closeIdx < end) {
            let closeEnd = closeIdx + tickCount;
            while (closeEnd < end && src[closeEnd] === '`') closeEnd++;
            i = closeEnd;
            continue;
          }
          i = end;
          continue;
        }
        let j = i + tickCount;
        let found = -1;
        while (j < end) {
          const cj = src[j];
          if (cj === '\n' || cj === '\r') break;
          if (cj === '\\') {
            let cEnd = j + 1;
            while (cEnd < end && src[cEnd] === '\\') cEnd++;
            const cCount = cEnd - j;
            if ((cCount & 1) === 1 && cEnd < end && (src[cEnd] === 'n' || src[cEnd] === 'r')) {
              break;
            }
            j = cEnd;
            continue;
          }
          if (cj === '`') {
            let k = j;
            while (k < end && src[k] === '`') k++;
            if (k - j === tickCount) {
              found = k;
              break;
            }
            j = k;
            continue;
          }
          j++;
        }
        if (found !== -1 && found > i + tickCount * 2) {
          i = found;
          continue;
        }
        i += tickCount;
        continue;
      }

      // 2. 反斜杠序列：\$、\[...\]、\(...\) 与裸 \begin{align}...\end{align}（兼容单/双反斜杠）
      if (ch === '\\') {
        let bsEnd = i + 1;
        while (bsEnd < end && src[bsEnd] === '\\') bsEnd++;
        const bsCount = bsEnd - i;
        const next = bsEnd < end ? src[bsEnd] : '';
        const active = isDecodedEscaped(bsCount);

        if (active && next === '$') {
          // 转义的 \$ / \\$ 绝不当作公式定界符
          i = bsEnd + 1;
          continue;
        }

        if (active && (next === '[' || next === '(')) {
          const closeCh = next === '[' ? ']' : ')';
          const contentStart = bsEnd + 1;
          let j = contentStart;
          let closeEnd = -1;
          let contentEnd = -1;
          while (j < end) {
            if (src[j] === '\\') {
              let cEnd = j + 1;
              while (cEnd < end && src[cEnd] === '\\') cEnd++;
              if (cEnd < end && src[cEnd] === closeCh && isDecodedEscaped(cEnd - j)) {
                contentEnd = j;
                closeEnd = cEnd + 1;
                break;
              }
              j = cEnd;
              continue;
            }
            j++;
          }
          if (closeEnd !== -1 && src.slice(contentStart, contentEnd).trim()) {
            ranges.push([i, closeEnd]);
            i = closeEnd;
            continue;
          }
          i = bsEnd + 1;
          continue;
        }

        if (active && next === 'b' && src.startsWith('begin{', bsEnd)) {
          const m = BARE_DISPLAY_ENV_RE.exec('\\' + src.slice(bsEnd, Math.min(end, bsEnd + 30)));
          if (m) {
            const envName = m[1];
            const endSuffix = 'end{' + envName + '}';
            let idx = src.indexOf(endSuffix, bsEnd + m[0].length - 1);
            let matchedEnd = -1;
            while (idx !== -1 && idx < end) {
              let bStart = idx;
              while (bStart > bsEnd && src[bStart - 1] === '\\') bStart--;
              if (isDecodedEscaped(idx - bStart)) {
                matchedEnd = idx + endSuffix.length;
                break;
              }
              idx = src.indexOf(endSuffix, idx + 1);
            }
            if (matchedEnd !== -1 && matchedEnd <= end) {
              ranges.push([i, matchedEnd]);
              i = matchedEnd;
              continue;
            }
          }
        }

        i = bsEnd;
        continue;
      }

      // 3. $$...$$ 与 $...$
      if (ch === '$') {
        // 3a. Display math: $$...$$
        if (i + 1 < end && src[i + 1] === '$') {
          let j = i + 2;
          let close = -1;
          while (j < end - 1) {
            if (src[j] === '\\') {
              let cEnd = j + 1;
              while (cEnd < end && src[cEnd] === '\\') cEnd++;
              if (cEnd < end && src[cEnd] === '$' && isDecodedEscaped(cEnd - j)) {
                j = cEnd + 1;
                continue;
              }
              j = cEnd;
              continue;
            }
            if (src[j] === '$' && src[j + 1] === '$') {
              close = j;
              break;
            }
            j++;
          }
          if (close !== -1 && src.slice(i + 2, close).trim()) {
            ranges.push([i, close + 2]);
            i = close + 2;
            continue;
          }
          i += 2;
          continue;
        }

        // 3b. Inline math: $...$
        const afterOpen = i + 1 < end ? src[i + 1] : '';
        if (!afterOpen || /\s/.test(afterOpen)) {
          i++;
          continue;
        }
        let j = i + 1;
        let close = -1;
        while (j < end) {
          const cj = src[j];
          if (cj === '\n' || cj === '\r') break;
          if (cj === '\\') {
            let cEnd = j + 1;
            while (cEnd < end && src[cEnd] === '\\') cEnd++;
            const cCount = cEnd - j;
            if (cEnd < end && src[cEnd] === '$' && isDecodedEscaped(cCount)) {
              j = cEnd + 1;
              continue;
            }
            if ((cCount & 1) === 1 && cEnd < end && (src[cEnd] === 'n' || src[cEnd] === 'r')) {
              // 非白名单 LaTeX 命令的 \n / \r 是 JSON 换行，行内 $...$ 不跨换行
              if (!LATEX_BFNRT_RE.test(src.slice(cEnd, Math.min(end, cEnd + 40)))) break;
              j = cEnd + 1;
              continue;
            }
            j = cEnd;
            continue;
          }
          if (cj === '$') {
            close = j;
            break;
          }
          j++;
        }
        if (close !== -1 && close > i + 1) {
          const tex = src.slice(i + 1, close);
          const beforeClose = src[close - 1];
          const afterClose = close + 1 < end ? src[close + 1] : '';
          if (isValidInlineDollarMath(tex, beforeClose, afterClose)) {
            ranges.push([i, close + 1]);
            i = close + 1;
            continue;
          }
        }
        i++;
        continue;
      }

      i++;
    }

    return ranges;
  }

  function posInRanges(ranges, pos) {
    let lo = 0;
    let hi = ranges.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const r = ranges[mid];
      if (pos < r[0]) hi = mid - 1;
      else if (pos >= r[1]) lo = mid + 1;
      else return true;
    }
    return false;
  }

  // JSON 源文本里 pos 处（在 start 开头的那个字符串里）是不是处于有效数学公式区域：
  // tex / sym 字段整段放行；其他字段跳过 Markdown 代码区域后识别 $$...$$、$...$、\(...\)、\[...\] 与裸 display 环境。
  function inMathSource(src, start, pos, cache) {
    if (cache && cache.start === start) {
      return cache.whole || posInRanges(cache.ranges, pos);
    }
    const whole = isWholeMathField(src, start);
    const ranges = whole ? null : scanMathSourceRanges(src, start);
    if (cache) {
      cache.start = start;
      cache.whole = whole;
      cache.ranges = ranges;
    }
    return whole || posInRanges(ranges, pos);
  }

  // 模型常把 LaTeX 在 JSON 字符串里只写一个反斜杠：
  // - \alpha、\longrightarrow 等非法 JSON 转义会令 JSON.parse 失败；
  // - \frac、\notin、\neg、\nexists、\begin、\rightarrow、\theta 等在公式内会被静默读成控制字符。
  // 逐字符处理反斜杠对，妥善保留合法双反斜杠（如 \\frac、矩阵换行 \\\\ 与 \\\\x），
  // 并对所有 b/f/n/r/t 开头白名单命令统一启用数学区域门控，避免破坏普通文本与代码中的 \n / \t。
  function fixEscapes(s) {
    const src = String(s == null ? '' : s);
    if (src.indexOf('\\') < 0) return src;
    let out = null;
    let lastCopy = 0;
    let inStr = false;
    let start = 0; // 现在这个字符串从哪开始
    const mathCache = { start: -1, whole: false, ranges: null };
    for (let i = 0; i < src.length; i++) {
      const c = src[i];
      if (!inStr) {
        if (c === '"') { inStr = true; start = i + 1; }
        continue;
      }
      if (c === '"') {
        inStr = false;
        continue;
      }
      if (c !== '\\') continue;
      const n = src[i + 1];
      if (n === '\\' || n === '"' || n === '/') {
        i++;
        continue;
      }
      if (n === 'u' && /^[0-9a-fA-F]{4}$/.test(src.slice(i + 2, i + 6))) {
        continue;
      }
      const rest = src.slice(i + 1, i + 40);
      if (n && 'bfnrt'.includes(n) && (!LATEX_BFNRT_RE.test(rest) || !inMathSource(src, start, i, mathCache))) {
        continue;
      }
      if (out === null) out = src.slice(0, i) + '\\\\';
      else out += src.slice(lastCopy, i) + '\\\\';
      lastCopy = i + 1;
    }
    if (out === null) return src;
    return lastCopy < src.length ? out + src.slice(lastCopy) : out;
  }

  // 模型有时把反斜杠多转义一次：\\theta 会被 KaTeX 读成「换行 + 字母 theta」，不报错，但显示成一串英文字母。
  // 只认写全了的常用命令名，正常的 \\ 换行（后面是空格、数字、单个字母、或再跟一个反斜杠）不动
  const DOUBLED_COMMANDS = new Set([...LATEX_BFNRT_COMMANDS,
    'alpha', 'gamma', 'delta', 'epsilon', 'varepsilon', 'zeta', 'eta', 'iota', 'kappa', 'lambda', 'mu', 'xi', 'pi', 'sigma',
    'phi', 'varphi', 'chi', 'psi', 'omega', 'Gamma', 'Delta', 'Lambda', 'Xi', 'Pi', 'Sigma', 'Phi', 'Psi', 'Omega',
    'hat', 'widehat', 'widetilde', 'overline', 'underline', 'vec', 'dot', 'ddot', 'sqrt', 'dfrac', 'cfrac',
    'sum', 'prod', 'int', 'iint', 'oint', 'lim', 'max', 'min', 'sup', 'inf', 'log', 'ln', 'exp', 'sin', 'cos', 'tan', 'det', 'arg', 'Pr',
    'sim', 'simeq', 'approx', 'equiv', 'le', 'leq', 'ge', 'geq', 'll', 'gg', 'pm', 'mp', 'div', 'cdot', 'cdots', 'ldots', 'dots', 'vdots',
    'infty', 'partial', 'in', 'subset', 'subseteq', 'supset', 'cup', 'cap', 'emptyset', 'exists', 'mid', 'perp', 'parallel', 'propto',
    'quad', 'qquad', 'mathbb', 'mathbf', 'mathcal', 'mathrm', 'mathit', 'operatorname', 'left', 'leftarrow', 'Leftarrow', 'leftrightarrow',
    'mapsto', 'implies', 'iff', 'langle', 'lvert', 'lceil', 'lfloor', 'overset', 'underset', 'underbrace', 'overbrace', 'circ', 'oplus', 'otimes', 'end',
  ]);
  function undoubleCommands(s) {
    if (s.indexOf('\\\\') < 0) return s;
    const doubled = (bs, name) => bs.length % 2 === 0 && DOUBLED_COMMANDS.has(name);
    // 整条公式的反斜杠全是成对的：整条都多转义了一次，连 \\, 和 \\{ 一起还原
    const allPaired = s.match(/\\+/g).every((bs) => bs.length % 2 === 0);
    if (allPaired && [...s.matchAll(/(\\+)([a-zA-Z]+)/g)].some((m) => doubled(m[1], m[2]))) return s.replace(/\\\\/g, '\\');
    if (/\\(?:begin|substack)\b/.test(s)) return s; // 多行环境里的 \\ 是换行
    return s
      .replace(/(\\+)([a-zA-Z]+)/g, (m, bs, name) => (bs.length === 2 && doubled(bs, name) ? '\\' + name : m))
      .replace(/,\\\\ (?=[^\s\\])/g, ',\\ '); // 一串数「0.9,\\ 0.5」：逗号后面要的是空一格，不是换行
  }

  // 仅当控制字符后紧跟白名单 LaTeX 命令后缀时才还原为 \b/\f/\r/\t，避免把多行公式里的制表符缩进误改写为 \t
  const CTRL_TO_LETTER = { '\b': 'b', '\f': 'f', '\r': 'r', '\t': 't' };
  function texFix(t) {
    const s = undoubleCommands(String(t == null ? '' : t).replace(/\r\n/g, '\n'));
    if (!/[\b\f\r\t]/.test(s)) return s;
    let out = '';
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      const letter = CTRL_TO_LETTER[c];
      if (letter && LATEX_BFNRT_RE.test(letter + s.slice(i + 1))) {
        out += '\\' + letter;
      } else {
        out += c;
      }
    }
    return out;
  }

  // Shell / PHP 等变量串（如 $PATH:$HOME、$a,$b、$DIR/$FILE）：单个 $...$ 内仅含变量名加末尾分隔符，且结尾 $ 紧跟字母或下划线时不当公式
  function isShellVarSpan(tex, nextChar) {
    return /^[A-Za-z0-9_]+[:,/;.|-]*$/.test(tex) && /^[A-Za-z_]/.test(nextChar || '');
  }

  // 共享单 $ 行内公式合法性判定（由 scanMathSourceRanges 与 scanMath 共用）：
  // 闭定界符前不能是空白、后不能紧跟数字（防止 $100 到 $200 误判）、排除 Shell/PHP 变量串，
  // 且剥离 \text{...} 等文本命令后不得包含中文字符（防止「成本$100，利润$x$」吞并中文正文）。
  function isValidInlineDollarMath(tex, beforeClose, afterClose) {
    if (!tex || /\s/.test(beforeClose) || /^\d/.test(afterClose || '') || isShellVarSpan(tex, afterClose)) {
      return false;
    }
    const strippedForCjk = tex.replace(MATH_TEXT_CMD_RE, '');
    return !/[\u3400-\u9fff\uff00-\uffef]/.test(strippedForCjk);
  }

  // 仅将非代码纯文本中未被前导反斜杠抵消的 \$（奇数个连续反斜杠紧跟 $）还原为 $，
  // 保留 \\$ 等偶数反斜杠序列不变。
  function unescapeDollarText(s) {
    const str = String(s == null ? '' : s);
    if (str.indexOf('\\$') < 0) return str;
    return str.replace(/(\\+)\$/g, (m, bs) => ((bs.length & 1) === 1 ? bs.slice(0, -1) + '$' : m));
  }

  // 判断索引 pos 处的字符是否被奇数个反斜杠转义
  function isEscaped(s, pos) {
    let bs = 0;
    for (let k = pos - 1; k >= 0 && s[k] === '\\'; k--) bs++;
    return (bs & 1) === 1;
  }

  // 单遍词法扫描器：返回 token 数组，每项为
  //   { type: 'text', raw, start, end }
  //   { type: 'code', raw, start, end }
  //   { type: 'math', tex, display, delim, raw, start, end }
  function scanMath(input, options) {
    const s = String(input == null ? '' : input);
    const opts = options || {};
    const preserveCode = opts.preserveCode !== false;
    const tokens = [];
    const len = s.length;
    let i = 0;
    let textStart = 0;

    const flushText = (end) => {
      if (end > textStart) {
        tokens.push({ type: 'text', raw: s.slice(textStart, end), start: textStart, end });
      }
    };

    while (i < len) {
      const ch = s[i];

      // 1. 代码块与行内代码保护（仅 preserveCode 为 true 时）
      if (preserveCode && ch === '`') {
        let tickCount = 1;
        while (i + tickCount < len && s[i + tickCount] === '`') tickCount++;
        if (tickCount >= 3) {
          const fence = s.slice(i, i + tickCount);
          const closeIdx = s.indexOf(fence, i + tickCount);
          if (closeIdx !== -1) {
            let end = closeIdx + tickCount;
            while (end < len && s[end] === '`') end++;
            flushText(i);
            tokens.push({ type: 'code', raw: s.slice(i, end), start: i, end });
            i = end;
            textStart = i;
            continue;
          }
        } else {
          const ticks = s.slice(i, i + tickCount);
          let j = i + tickCount;
          let found = -1;
          while (j < len) {
            if (s[j] === '\n') break;
            if (s[j] === '`') {
              let k = j;
              while (k < len && s[k] === '`') k++;
              if (k - j === tickCount) {
                found = k;
                break;
              }
              j = k;
              continue;
            }
            j++;
          }
          if (found !== -1 && found > i + tickCount * 2) {
            flushText(i);
            tokens.push({ type: 'code', raw: s.slice(i, found), start: i, end: found });
            i = found;
            textStart = i;
            continue;
          }
          // 跳过连续反引号，避免拆分
          i += tickCount;
          continue;
        }
      }

      // 2. 反斜杠序列：\$（转义美元）、\[...\]、\(...\)、裸 \begin{align}...
      if (ch === '\\') {
        const next = s[i + 1];
        if (next === '$') {
          // 跳过转义的 \$，绝不当作公式定界符
          i += 2;
          continue;
        }
        if (next === '[') {
          let j = i + 2;
          let close = -1;
          while (j < len - 1) {
            if (s[j] === '\\' && s[j + 1] === ']' && !isEscaped(s, j)) {
              close = j;
              break;
            }
            j++;
          }
          if (close !== -1) {
            const tex = s.slice(i + 2, close);
            if (tex.trim()) {
              flushText(i);
              tokens.push({ type: 'math', tex, display: true, delim: '\\[', raw: s.slice(i, close + 2), start: i, end: close + 2 });
              i = close + 2;
              textStart = i;
              continue;
            }
          }
        }
        if (next === '(') {
          let j = i + 2;
          let close = -1;
          while (j < len - 1) {
            if (s[j] === '\\' && s[j + 1] === ')' && !isEscaped(s, j)) {
              close = j;
              break;
            }
            j++;
          }
          if (close !== -1) {
            const tex = s.slice(i + 2, close);
            if (tex.trim()) {
              flushText(i);
              tokens.push({ type: 'math', tex, display: false, delim: '\\(', raw: s.slice(i, close + 2), start: i, end: close + 2 });
              i = close + 2;
              textStart = i;
              continue;
            }
          }
        }
        // 裸 display 环境（如未包 $$ 的 \begin{align}...\end{align}）
        if (next === 'b' && s.startsWith('\\begin{', i)) {
          const m = BARE_DISPLAY_ENV_RE.exec(s.slice(i));
          if (m) {
            const envName = m[1];
            const endTag = '\\end{' + envName + '}';
            const endIdx = s.indexOf(endTag, i + m[0].length);
            if (endIdx !== -1) {
              const end = endIdx + endTag.length;
              const tex = s.slice(i, end);
              flushText(i);
              tokens.push({ type: 'math', tex, display: true, delim: 'env', raw: tex, start: i, end });
              i = end;
              textStart = i;
              continue;
            }
          }
        }
        i++;
        continue;
      }

      // 3. $$...$$ 与 $...$
      if (ch === '$') {
        if (isEscaped(s, i)) {
          i++;
          continue;
        }
        // 3a. Display math: $$...$$
        if (s[i + 1] === '$') {
          let j = i + 2;
          let close = -1;
          while (j < len - 1) {
            if (s[j] === '$' && s[j + 1] === '$' && !isEscaped(s, j)) {
              close = j;
              break;
            }
            j++;
          }
          if (close !== -1) {
            const tex = s.slice(i + 2, close);
            if (tex.trim()) {
              flushText(i);
              tokens.push({ type: 'math', tex, display: true, delim: '$$', raw: s.slice(i, close + 2), start: i, end: close + 2 });
              i = close + 2;
              textStart = i;
              continue;
            }
          }
          i += 2;
          continue;
        }

        // 3b. Inline math: $...$
        // 开定界符后不能紧跟空白或换行
        const afterOpen = s[i + 1];
        if (!afterOpen || /\s/.test(afterOpen)) {
          i++;
          continue;
        }
        // 扫描同行内下一个未转义的 $（单 $ 公式不跨换行，也不允许内嵌未转义 $）
        let j = i + 1;
        let close = -1;
        while (j < len) {
          if (s[j] === '\n') break;
          if (s[j] === '$' && !isEscaped(s, j)) {
            close = j;
            break;
          }
          j++;
        }
        if (close !== -1 && close > i + 1) {
          let tex = s.slice(i + 1, close);
          let end = close + 1;
          const beforeClose = s[close - 1];
          const afterClose = s[close + 1] || '';
          if (isValidInlineDollarMath(tex, beforeClose, afterClose)) {
            // 「$\$公式$$」：想写 $$ 却把第二个 $ 转义了。里面真是公式才去掉多余的两个 $，「$\$100$」这种金额不动
            if (tex.startsWith('\\$') && afterClose === '$' && s[close + 2] !== '$' && /\\[a-zA-Z]|[_^]/.test(tex.slice(2))) {
              tex = tex.slice(2);
              end = close + 2;
            }
            flushText(i);
            tokens.push({ type: 'math', tex, display: false, delim: '$', raw: s.slice(i, end), start: i, end });
            i = end;
            textStart = i;
            continue;
          }
        }
        i++;
        continue;
      }

      i++;
    }

    flushText(len);
    return tokens;
  }

  function hasMath(t, opts) {
    const tokens = scanMath(t, opts);
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i].type === 'math') return true;
    }
    return false;
  }

  // 仅当整个字符串（去首尾空白后）是单个定界符包裹的数学公式时才剥离外层定界符；
  // 多符号（如 "$x$, $y$"）或中英混排（如 "权重 $w_i$"）保持原样，避免错剥定界符。
  function stripMathDelims(t) {
    const s = String(t == null ? '' : t).trim();
    if (!s) return '';
    const tokens = scanMath(s, { preserveCode: false });
    if (tokens.length === 1 && tokens[0].type === 'math' && tokens[0].delim !== 'env') {
      return tokens[0].tex.trim();
    }
    return s;
  }

  // 判断字符串是否包含定界符公式且并非单个整串公式（例如 "$x$, $y$" 或 "权重 $w_i$"）
  function isMixedOrMultiMath(t) {
    const s = String(t == null ? '' : t).trim();
    if (!s) return false;
    const tokens = scanMath(s, { preserveCode: false });
    const mathCount = tokens.filter((tk) => tk.type === 'math').length;
    if (mathCount === 0) return false;
    if (tokens.length === 1 && mathCount === 1) return false;
    return true;
  }

  // 检查一段文本（例如单个 SVG <tspan>）是否携带未闭合的数学定界符（孤立的 $ / $$ / \( / \[）
  function hasUnclosedMathDelim(t) {
    const s = String(t == null ? '' : t);
    if (!s || (s.indexOf('$') < 0 && s.indexOf('\\(') < 0 && s.indexOf('\\[') < 0)) return false;
    const tokens = scanMath(s, { preserveCode: false });
    for (let k = 0; k < tokens.length; k++) {
      if (tokens[k].type !== 'text') continue;
      const raw = tokens[k].raw;
      if (/\\\(|\\\[/.test(raw)) return true;
      for (let i = 0; i < raw.length; i++) {
        if (raw[i] === '$' && !isEscaped(raw, i)) {
          // 排除明显的货币金额（如 $100、$9.99，后面是数字且整段文本里没有反斜杠公式命令）
          if (raw[i + 1] !== '$' && /^\d/.test(raw.slice(i + 1)) && !/\\[a-zA-Z]/.test(raw)) {
            continue;
          }
          // 排除 Shell 变量（如 $PATH）
          if (raw[i + 1] !== '$' && /^[A-Z_][A-Z0-9_]{1,}(?![a-zA-Z0-9_])/.test(raw.slice(i + 1))) {
            continue;
          }
          return true;
        }
      }
    }
    return false;
  }

  // 绝不编码的标签前缀（保留给 DOMPurify 正常净化与遥测，绝不放宽任何安全规则）
  const UNSAFE_OR_STRUCT_TAG_RE = /^<(?:\/|!|\?|(?:script|style|iframe|image|img|foreignobject|svg|a|use|set|discard|mpath|animate|animatetransform|animatemotion|animatecolor|tspan|textpath|tref|object|embed|link|meta|base|form|input|button|video|audio|source)(?=[\s/>]|$))/i;

  function encodeMathLtSegment(seg) {
    if (!seg || seg.indexOf('<') < 0 || (seg.indexOf('$') < 0 && seg.indexOf('\\(') < 0 && seg.indexOf('\\[') < 0)) {
      return seg;
    }
    const tokens = scanMath(seg, { preserveCode: false });
    let changed = false;
    const out = tokens.map((tk) => {
      if (tk.type !== 'math' || tk.raw.indexOf('<') < 0) return tk.raw;
      let res = '';
      for (let i = 0; i < tk.raw.length; i++) {
        if (tk.raw[i] === '<' && !UNSAFE_OR_STRUCT_TAG_RE.test(tk.raw.slice(i))) {
          res += '&lt;';
          changed = true;
        } else {
          res += tk.raw[i];
        }
      }
      return res;
    });
    return changed ? out.join('') : seg;
  }

  // 在 DOMPurify.sanitize 之前，仅对 SVG <text>...</text> 内部安全数学公式中的裸 < 进行 &lt; 编码（如 $0<p<1$），
  // 跳过所有真实/禁用 SVG/HTML 标签，确保 DOMPurify 对禁用标签与属性的过滤能力零降级。
  function protectSvgMathLt(svg) {
    const src = String(svg == null ? '' : svg);
    if (src.indexOf('<text') < 0 && src.indexOf('<TEXT') < 0) return src;
    return src.replace(/(<text\b[^>]*>)([\s\S]*?)(<\/text>)/gi, (full, openTag, inner, closeTag) => {
      if (inner.indexOf('<') < 0 || (inner.indexOf('$') < 0 && inner.indexOf('\\(') < 0 && inner.indexOf('\\[') < 0)) {
        return full;
      }
      // 仅按安全结构/禁用标签切分，保留 <tspan ...>、</tspan> 以及待 DOMPurify 清理的危险标签原样不动
      const parts = inner.split(/(<\/?(?:tspan|textPath|tref|script|style|iframe|image|img|foreignObject|svg|a|use|set|discard|mpath|animate|animateTransform|animateMotion|animateColor|object|embed|link|meta|base|form|input|button|video|audio|source)\b[^>]*>)/i);
      for (let k = 0; k < parts.length; k += 2) {
        parts[k] = encodeMathLtSegment(parts[k]);
      }
      return openTag + parts.join('') + closeTag;
    });
  }

  function escHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    })[c]);
  }

  function resolveKatex(opts) {
    if (opts && opts.katex && typeof opts.katex.renderToString === 'function') return opts.katex;
    if (typeof window !== 'undefined' && window && window.katex && typeof window.katex.renderToString === 'function') return window.katex;
    if (typeof globalThis !== 'undefined' && globalThis && globalThis.katex && typeof globalThis.katex.renderToString === 'function') return globalThis.katex;
    return null;
  }

  // 安全渲染行内 KaTeX 公式：所有非公式文本严格 HTML 转义并还原非代码中的 \$，默认保护反引号行内代码；
  // 普通公式维持 displayMode: false，仅 align/equation/gather 等强制 display 环境提升为 displayMode: true；
  // 缺少 KaTeX 时回退为转义纯文本，单个公式解析失败时降级为 <code class="math-fallback">。
  function inlineMathHTML(text, opts) {
    const raw = String(text == null ? '' : text);
    if (!raw) return '';
    const katex = resolveKatex(opts);
    if (!katex) return escHtml(raw);
    const preserveCode = !(opts && opts.preserveCode === false);
    const tokens = scanMath(raw, { preserveCode });
    if (!tokens.some((tk) => tk.type === 'math')) {
      if (raw.indexOf('\\$') < 0) return escHtml(raw);
      return tokens.map((tk) => escHtml(tk.type === 'text' ? unescapeDollarText(tk.raw) : tk.raw)).join('');
    }
    let out = '';
    for (let i = 0; i < tokens.length; i++) {
      const tk = tokens[i];
      if (tk.type !== 'math') {
        out += escHtml(tk.type === 'text' ? unescapeDollarText(tk.raw) : tk.raw);
        continue;
      }
      const src = texFix(tk.tex).trim();
      if (!src) {
        out += '<code class="math-fallback">' + escHtml(tk.raw) + '</code>';
        continue;
      }
      try {
        out += katex.renderToString(src, {
          throwOnError: true,
          displayMode: DISPLAY_ENV_RE.test(src),
          output: 'htmlAndMathml',
          strict: 'ignore',
        });
      } catch {
        out += '<code class="math-fallback">' + escHtml(src || tk.raw) + '</code>';
      }
    }
    return out;
  }

  // 基于 scanMath 的公式安全截断：当截断点落入数学公式 token 内部时，回退到该公式起始位置前截断，
  // 避免切出未闭合的 $...$ / $$...$$ / \(...\) / \[...\] 定界符；若首个公式本身超长，则保留完整公式。
  function truncateMath(s, n) {
    const str = String(s == null ? '' : s);
    const limit = Number(n);
    if (!str || !Number.isFinite(limit) || limit < 0 || str.length <= limit) return str;
    if (limit === 0) return '…';
    if (str.indexOf('$') < 0 && str.indexOf('\\(') < 0 && str.indexOf('\\[') < 0 && str.indexOf('\\begin{') < 0) {
      return str.slice(0, limit) + '…';
    }
    const tokens = scanMath(str, { preserveCode: false });
    for (let i = 0; i < tokens.length; i++) {
      const tk = tokens[i];
      if (tk.type === 'math' && tk.start < limit && limit < tk.end) {
        const before = str.slice(0, tk.start).trimEnd();
        if (before) return before + '…';
        return str.slice(0, tk.end) + (tk.end < str.length ? '…' : '');
      }
      if (tk.end >= limit) break;
    }
    return str.slice(0, limit) + '…';
  }

  return {
    LATEX_BFNRT_COMMANDS,
    LATEX_BFNRT_RE,
    DISPLAY_ENV_RE,
    fixEscapes,
    texFix,
    isShellVarSpan,
    isValidInlineDollarMath,
    unescapeDollarText,
    scanMath,
    hasMath,
    stripMathDelims,
    isMixedOrMultiMath,
    hasUnclosedMathDelim,
    protectSvgMathLt,
    inlineMathHTML,
    truncateMath,
  };
});
