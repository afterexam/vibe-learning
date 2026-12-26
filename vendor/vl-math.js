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

  // 这几个去掉 n 就是普通英文词：JSON 里的 \n 后面跟着 exists、less、mid、parallel、sim 时，多半真是换行（SQL、配置、代码块里常见），
  // 只有写在公式里才当 LaTeX 命令
  const NEWLINE_WORD_RE = /^(?:nexists|nless|nmid|nparallel|nsim)(?![a-zA-Z])/;

  // 必须在 KaTeX displayMode: true 下渲染的环境
  const DISPLAY_ENV_RE = /\\begin\{(?:align\*?|alignat\*?|equation\*?|gather\*?|CD)\}/;
  const BARE_DISPLAY_ENV_RE = /^\\begin\{(align\*?|alignat\*?|equation\*?|gather\*?|CD)\}/;

  // JSON 源文本里 pos 处（在 start 开头的那个字符串里）是不是公式：tex / sym 字段整段都是；别的字段看是不是夹在一对 $ 中间
  function inMathSource(src, start, pos) {
    if (/"(?:tex|sym)"\s*:\s*"$/.test(src.slice(Math.max(0, start - 40), start))) return true;
    let open = -1; // 还没配上对的那个 $ 后面的位置
    let wide = false; // 是 $$
    for (let k = start; k < pos; k++) {
      if (src[k] === '\\') { k++; continue; }
      if (src[k] !== '$') continue;
      const two = src[k + 1] === '$';
      if (open < 0) { open = two ? k + 2 : k + 1; wide = two; if (two) k++; } else { open = -1; if (wide && two) k++; }
    }
    if (open < 0) return false;
    // 价格、shell 变量里单个的 $ 不算：$…$ 里不会有中文和换行
    if (!wide && /[\u3400-\u9fff\uff00-\uffef]|\\n(?![a-zA-Z])/.test(src.slice(open, pos))) return false;
    for (let k = pos + 1; k < src.length && src[k] !== '"'; k++) {
      if (src[k] === '$') return true;
      if (src[k] === '\\' && src[k + 1] !== 'n') k++;
    }
    return false;
  }

  // 模型常把 LaTeX 在 JSON 字符串里只写一个反斜杠：
  // - \alpha、\longrightarrow 等非法 JSON 转义会令 JSON.parse 失败；
  // - \frac、\notin、\neg、\nexists、\begin、\rightarrow、\theta 等会被静默读成控制字符。
  // 逐字符处理反斜杠对，妥善保留合法双反斜杠（如 \\frac、矩阵换行 \\\\ 与 \\\\x），并补齐奇数反斜杠尾巴。
  function fixEscapes(s) {
    const src = String(s == null ? '' : s);
    if (src.indexOf('\\') < 0) return src;
    let o = '';
    let inStr = false;
    let start = 0; // 现在这个字符串从哪开始
    for (let i = 0; i < src.length; i++) {
      const c = src[i];
      if (!inStr) {
        if (c === '"') { inStr = true; start = i + 1; }
        o += c;
        continue;
      }
      if (c === '"') {
        inStr = false;
        o += c;
        continue;
      }
      if (c !== '\\') {
        o += c;
        continue;
      }
      const n = src[i + 1];
      if (n === '\\' || n === '"' || n === '/') {
        o += c + n;
        i++;
        continue;
      }
      if (n === 'u' && /^[0-9a-fA-F]{4}$/.test(src.slice(i + 2, i + 6))) {
        o += c;
        continue;
      }
      const rest = src.slice(i + 1, i + 40);
      if (n && 'bfnrt'.includes(n) && (!LATEX_BFNRT_RE.test(rest) || (NEWLINE_WORD_RE.test(rest) && !inMathSource(src, start, i)))) {
        o += c;
        continue;
      }
      o += '\\\\';
    }
    return o;
  }

  // 仅当控制字符后紧跟白名单 LaTeX 命令后缀时才还原为 \b/\f/\r/\t，避免把多行公式里的制表符缩进误改写为 \t
  const CTRL_TO_LETTER = { '\b': 'b', '\f': 'f', '\r': 'r', '\t': 't' };
  function texFix(t) {
    const s = String(t == null ? '' : t).replace(/\r\n/g, '\n');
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
          const tex = s.slice(i + 1, close);
          const beforeClose = s[close - 1];
          const afterClose = s[close + 1] || '';
          // 闭定界符前不能是空白，后不能紧跟数字（防止 $100 到 $200 误判），且排除 Shell/PHP 变量串
          if (!/\s/.test(beforeClose) && !/^\d/.test(afterClose) && !isShellVarSpan(tex, afterClose)) {
            flushText(i);
            tokens.push({ type: 'math', tex, display: false, delim: '$', raw: s.slice(i, close + 1), start: i, end: close + 1 });
            i = close + 1;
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

  return {
    LATEX_BFNRT_COMMANDS,
    LATEX_BFNRT_RE,
    DISPLAY_ENV_RE,
    fixEscapes,
    texFix,
    isShellVarSpan,
    scanMath,
    hasMath,
    stripMathDelims,
    isMixedOrMultiMath,
    hasUnclosedMathDelim,
    protectSvgMathLt,
  };
});
