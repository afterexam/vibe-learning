// 13 类视图的单一权威 Schema 校验模块：被 visual-validator.mjs（在线校验）与 render.mjs（离线校验）共用。
// 零外部依赖，严格对齐 template.html 中 RENDER[v.kind] 实际读取的字段。

export const VIEW_KINDS = Object.freeze([
  'draw', 'steps', 'tree', 'web', 'flow', 'compare', 'cause',
  'analogy', 'layers', 'instance', 'timeline', 'scale', 'formula',
]);

export const SVG_VIEW_KINDS = Object.freeze(['draw', 'steps']);

export const WEB_RELATIONS = Object.freeze([
  'contains', 'partOf', 'isa', 'kind', 'needs', 'usedBy',
  'causes', 'because', 'contrast', 'extends', 'example',
]);

const str = (v) => typeof v === 'string' && v.trim().length > 0;
const arr = (v) => (Array.isArray(v) ? v : []);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const hasText = (v) => str(v) || (typeof v === 'number' && Number.isFinite(v));
const hasValue = (v) => hasText(v) || typeof v === 'boolean';
const isFiniteNumeric = (v) => {
  if (typeof v === 'number') return Number.isFinite(v);
  if (typeof v === 'string' && v.trim().length > 0) return Number.isFinite(Number(v));
  return false;
};

// 校验 11 类非 SVG 结构化视图块（以及非 SVG 视图误带 svg 字段的场景）。
// 分两档返回 { ok: boolean, errors: string[], warnings: string[] }：
// - errors：前端 template.html 真画不出来的致命缺项或整组畸形子项（缺 root / items / rows / steps / chain / pairs / layers / code|rows / events / tex，
//   或全部子项缺失核心字段 / 有效对象不足导致空白骨架），会让 view_schema 门禁为 false，触发修图并在修图失败后丢弃。
// - warnings：前端 template.html 本来就能兜底渲染的小毛病（对比表单元格数不等、关系图超过 10 条或未知 rel、流程图某步 actor 不在 actors、
//   类比缺 breaks、scale 某项非数值、单个子项缺字段或数组混入个别 null/非对象但其余项仍可渲染、有效结构化视图顺带 svg 等），只记提醒，不触发修图也不删图。
export function validateStructuredView(block, opts = {}) {
  const { where = 'view 块' } = opts;
  const errors = [];
  const warnings = [];

  if (!block || typeof block !== 'object' || block.t !== 'view') {
    return { ok: false, errors: [`${where}不是 view 块`], warnings };
  }
  const k = block.kind;
  if (!VIEW_KINDS.includes(k)) {
    return { ok: false, errors: [`${where}的 kind「${k}」不合法，只能是 ${VIEW_KINDS.join(' / ')}`], warnings };
  }
  if (SVG_VIEW_KINDS.includes(k)) {
    return { ok: true, errors, warnings };
  }

  const prefix = `${where}(${k})：`;
  const bad = (msg) => errors.push(`${prefix}${msg}`);
  const warn = (msg) => warnings.push(`${prefix}${msg}`);

  if (k === 'tree') {
    const checkTreeChildren = (node, nodePath, depth) => {
      if (node.children == null || depth > 10) return;
      if (!Array.isArray(node.children)) {
        warn(`${nodePath}.children 必须是数组`);
        return;
      }
      if (!node.children.length) return;
      const validKids = node.children.filter((c) => isObj(c) && hasText(c.name));
      const emit = validKids.length > 0 ? warn : bad;
      node.children.forEach((child, i) => {
        const childPath = `${nodePath}.children[${i}]`;
        if (!isObj(child)) {
          emit(`${childPath} 必须是对象`);
        } else {
          if (!hasText(child.name)) emit(`${childPath}.name 必须为非空文本`);
          checkTreeChildren(child, childPath, depth + 1);
        }
      });
    };
    if (!isObj(block.root) || !hasText(block.root.name)) {
      bad('root.name 必须为非空字符串');
    } else {
      checkTreeChildren(block.root, 'root', 0);
    }
  } else if (k === 'web') {
    if (!isObj(block.center) || !hasText(block.center.name)) {
      bad('center.name 必须为非空字符串');
    }
    const links = arr(block.links);
    if (!links.length) {
      bad('links 不能为空');
    } else {
      const hasNamedLink = links.some((l) => isObj(l) && hasText(l.name));
      if (!hasNamedLink) {
        links.forEach((l, i) => {
          if (!isObj(l)) bad(`links[${i}] 必须是对象`);
        });
        bad('links 至少需要一项包含非空 name');
      } else {
        if (links.length > 10) warn('links 超过 10 个，画不下（页面将只显示前 10 条）');
        links.forEach((l, i) => {
          if (!isObj(l)) {
            warn(`links[${i}] 必须是对象`);
            return;
          }
          if (!WEB_RELATIONS.includes(l.rel)) {
            warn(`links[${i}].rel「${l.rel}」只能是 ${WEB_RELATIONS.join(' / ')}`);
          }
          if (!hasText(l.name)) {
            warn(`links[${i}].name 必须为非空文本`);
          }
        });
      }
    }
  } else if (k === 'flow') {
    const steps = arr(block.steps);
    if (!steps.length) {
      bad('steps 不能为空');
    } else {
      const hasRenderableStep = steps.some((s) => isObj(s) && (hasText(s.title) || hasText(s.body)));
      const emit = hasRenderableStep ? warn : bad;
      steps.forEach((s, i) => {
        if (!isObj(s)) {
          emit(`steps[${i}] 必须是对象`);
        } else if (!hasText(s.title) && !hasText(s.body)) {
          emit(`steps[${i}] 必须包含非空 title 或 body`);
        }
      });
    }
    const actors = new Set(arr(block.actors).filter((a) => isObj(a) && a.id != null).map((a) => a.id));
    if (actors.size) {
      for (const s of steps) {
        if (!isObj(s)) continue;
        for (const f of ['from', 'to', 'at']) {
          if (s[f] != null && !actors.has(s[f])) {
            warn(`步骤「${s.title ?? ''}」的 ${f}「${s[f]}」不在 actors 里`);
          }
        }
      }
    }
  } else if (k === 'compare') {
    const items = arr(block.items);
    const rows = arr(block.rows);
    const validItemObjs = items.filter(isObj);
    if (items.length < 2) {
      bad('items 至少需要 2 项');
    } else if (validItemObjs.length < 2) {
      items.forEach((it, i) => {
        if (!isObj(it)) bad(`items[${i}] 必须是对象`);
      });
      bad('items 至少需要 2 个有效对象');
    } else if (!validItemObjs.some((it) => hasText(it.name))) {
      bad('items 至少需要一项包含非空 name');
    } else {
      items.forEach((it, i) => {
        if (!isObj(it)) {
          warn(`items[${i}] 必须是对象`);
        } else if (!hasText(it.name)) {
          warn(`items[${i}].name 必须为非空文本`);
        }
      });
    }
    const validRowObjs = rows.filter(isObj);
    const hasRenderableRow = validRowObjs.some(
      (r) => hasText(r.aspect) || (Array.isArray(r.values) && r.values.some(hasValue)),
    );
    if (!rows.length) {
      bad('rows 不能为空');
    } else if (!validRowObjs.length) {
      rows.forEach((r, i) => {
        if (!isObj(r)) bad(`rows[${i}] 必须是对象`);
      });
    } else if (!hasRenderableRow) {
      bad('rows 至少需要一行包含非空 aspect 或 values');
    } else {
      const itemCount = validItemObjs.length || items.length;
      rows.forEach((r, i) => {
        if (!isObj(r)) {
          warn(`rows[${i}] 必须是对象`);
          return;
        }
        if (!hasText(r.aspect)) {
          warn(`rows[${i}].aspect 建议为非空文本`);
        }
        const vals = Array.isArray(r.values) ? r.values : null;
        if (!vals || vals.length !== itemCount) {
          warn(`行「${r.aspect || '#' + (i + 1)}」的 values 数量（${vals ? vals.length : 0}）要和 items 数量（${itemCount}）一致`);
        }
      });
    }
  } else if (k === 'cause') {
    const chain = arr(block.chain);
    const validObjs = chain.filter(isObj);
    const hasTextItem = validObjs.some((c) => hasText(c.text));
    if (chain.length < 2) {
      bad('chain 至少需要 2 项');
    } else if (validObjs.length < 2) {
      chain.forEach((c, i) => {
        if (!isObj(c)) bad(`chain[${i}] 必须是对象`);
      });
      if (!hasTextItem) bad('chain 每项必须包含非空 text');
    } else if (!hasTextItem) {
      bad('chain 每项必须包含非空 text');
    } else {
      chain.forEach((c, i) => {
        if (!isObj(c)) warn(`chain[${i}] 必须是对象`);
      });
      if (!validObjs.every((c) => hasText(c.text))) {
        warn('chain 每项必须包含非空 text');
      }
    }
  } else if (k === 'analogy') {
    const pairs = arr(block.pairs);
    if (!pairs.length) {
      bad('pairs 不能为空');
    } else {
      const hasRenderablePair = pairs.some((p) => isObj(p) && (hasText(p.real) || hasText(p.like)));
      const emit = hasRenderablePair ? warn : bad;
      pairs.forEach((p, i) => {
        if (!isObj(p)) {
          emit(`pairs[${i}] 必须是对象`);
        } else {
          if (!hasText(p.real)) emit(`pairs[${i}].real 必须为非空文本`);
          if (!hasText(p.like)) emit(`pairs[${i}].like 必须为非空文本`);
        }
      });
    }
    if (!hasText(block.breaks)) warn('breaks（哪里不像）必须为非空字符串');
  } else if (k === 'layers') {
    const layers = arr(block.layers);
    const validObjs = layers.filter(isObj);
    const hasNamedLayer = validObjs.some((l) => hasText(l.name));
    if (layers.length < 2) {
      bad('layers 至少需要 2 层');
    } else if (validObjs.length < 2) {
      layers.forEach((l, i) => {
        if (!isObj(l)) bad(`layers[${i}] 必须是对象`);
      });
      if (!hasNamedLayer) bad('layers 每层必须包含非空 name');
    } else if (!hasNamedLayer) {
      bad('layers 每层必须包含非空 name');
    } else {
      layers.forEach((l, i) => {
        if (!isObj(l)) warn(`layers[${i}] 必须是对象`);
      });
      if (!validObjs.every((l) => hasText(l.name))) {
        warn('layers 每层必须包含非空 name');
      }
    }
  } else if (k === 'instance') {
    const hasCode = str(block.code);
    const rows = arr(block.rows);
    if (!hasCode && !rows.length) {
      bad('缺少 code 或 rows');
    } else if (!hasCode) {
      const hasRenderableRow = rows.some((r) => isObj(r) && (hasText(r.label) || hasValue(r.value)));
      const emit = hasRenderableRow ? warn : bad;
      rows.forEach((r, i) => {
        if (!isObj(r)) {
          emit(`rows[${i}] 必须是对象`);
        } else {
          if (!hasText(r.label)) emit(`rows[${i}].label 必须为非空文本`);
          if (!hasValue(r.value)) emit(`rows[${i}].value 建议为非空值`);
        }
      });
    }
  } else if (k === 'timeline') {
    const events = arr(block.events);
    if (!events.length) {
      bad('events 不能为空');
    } else {
      const hasRenderableEvent = events.some((e) => isObj(e) && (hasText(e.when) || hasText(e.what)));
      const emit = hasRenderableEvent ? warn : bad;
      events.forEach((e, i) => {
        if (!isObj(e)) {
          emit(`events[${i}] 必须是对象`);
        } else {
          if (!hasText(e.when)) emit(`events[${i}].when 建议为非空文本`);
          if (!hasText(e.what)) emit(`events[${i}].what 必须为非空文本`);
        }
      });
    }
  } else if (k === 'scale') {
    const items = arr(block.items);
    if (!items.length) {
      bad('items 不能为空');
    } else {
      const validObjs = items.filter(isObj);
      const hasFiniteVal = validObjs.some((it) => isFiniteNumeric(it.value));
      const hasNamedItem = validObjs.some((it) => hasText(it.name) || hasText(it.label));
      if (!validObjs.length) {
        items.forEach((it, i) => {
          if (!isObj(it)) bad(`items[${i}] 必须是对象`);
        });
      } else if (!hasFiniteVal || !hasNamedItem) {
        items.forEach((it, i) => {
          if (!isObj(it)) bad(`items[${i}] 必须是对象`);
        });
        if (!hasFiniteVal) bad('items 至少需要一项包含有限数值 value');
        if (!hasNamedItem) bad('items 至少需要一项包含非空 name 或 label');
      } else {
        items.forEach((it, i) => {
          if (!isObj(it)) {
            warn(`items[${i}] 必须是对象`);
          } else if (!hasText(it.name) && !hasText(it.label)) {
            warn(`items[${i}].name 必须为非空文本`);
          } else if (!hasText(it.name)) {
            warn(`items[${i}].name 建议填写非空文本`);
          }
        });
        if (!validObjs.every((it) => isFiniteNumeric(it.value))) {
          warn('items 每项的 value 必须是有限数值');
        }
      }
    }
  } else if (k === 'formula') {
    if (!str(block.tex)) bad('缺少 tex');
    if (block.parts != null) {
      if (!Array.isArray(block.parts)) {
        warn('parts 必须是数组');
      } else if (block.parts.length > 0) {
        const hasRenderablePart = block.parts.some((p) => isObj(p) && (hasText(p.sym) || hasText(p.means)));
        const emit = hasRenderablePart ? warn : bad;
        block.parts.forEach((p, i) => {
          if (!isObj(p)) {
            emit(`parts[${i}] 必须是对象`);
          } else {
            if (!hasText(p.sym)) emit(`parts[${i}].sym 必须为非空文本`);
            if (!hasText(p.means)) emit(`parts[${i}].means 建议为非空文本`);
          }
        });
      }
    }
  }

  if (str(block.svg)) {
    if (errors.length > 0) {
      bad(`非 SVG 视图不支持 svg 字段（前端渲染器会忽略 v.svg）；若要画自定义 SVG 请改为 kind: "draw"，否则请移除 svg 并补齐 ${k} 所需的结构化字段`);
    } else {
      warn(`非 SVG 视图不支持 svg 字段（前端渲染器会忽略 v.svg，已按 ${k} 结构化字段渲染）；建议移除多余的 svg 字段`);
    }
  }

  return { ok: errors.length === 0, errors, warnings };
}
