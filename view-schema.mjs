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
const isFiniteNumeric = (v) => {
  if (typeof v === 'number') return Number.isFinite(v);
  if (typeof v === 'string' && v.trim().length > 0) return Number.isFinite(Number(v));
  return false;
};

// 校验 11 类非 SVG 结构化视图块（以及非 SVG 视图误带 svg 字段的场景）。
// 分两档返回 { ok: boolean, errors: string[], warnings: string[] }：
// - errors：前端 template.html 真画不出来的致命缺项（缺 root / items / rows / steps / chain / pairs / layers / code|rows / events / tex 等），
//   会让 view_schema 门禁为 false，触发修图并在修图失败后丢弃。
// - warnings：前端 template.html 本来就能兜底渲染的小毛病（对比表单元格数不等、关系图超过 10 条或未知 rel、流程图某步 actor 不在 actors、
//   类比缺 breaks、scale 某项非数值、有效结构化视图顺带 svg 等），只记提醒，不触发修图也不删图。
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
    if (!block.root || typeof block.root !== 'object' || !str(block.root.name)) {
      bad('root.name 必须为非空字符串');
    }
  } else if (k === 'web') {
    if (!block.center || typeof block.center !== 'object' || !str(block.center.name)) {
      bad('center.name 必须为非空字符串');
    }
    const links = arr(block.links);
    if (!links.length) {
      bad('links 不能为空');
    } else {
      const hasNamedLink = links.some((l) => str(l?.name));
      if (!hasNamedLink) {
        bad('links 至少需要一项包含非空 name');
      }
      if (links.length > 10) warn('links 超过 10 个，画不下（页面将只显示前 10 条）');
      links.forEach((l, i) => {
        if (!WEB_RELATIONS.includes(l?.rel)) {
          warn(`links[${i}].rel「${l?.rel}」只能是 ${WEB_RELATIONS.join(' / ')}`);
        }
        if (hasNamedLink && !str(l?.name)) {
          warn(`links[${i}].name 必须为非空字符串`);
        }
      });
    }
  } else if (k === 'flow') {
    const steps = arr(block.steps);
    if (!steps.length) {
      bad('steps 不能为空');
    }
    const actors = new Set(arr(block.actors).filter((a) => a && a.id != null).map((a) => a.id));
    if (actors.size) {
      for (const s of steps) {
        for (const f of ['from', 'to', 'at']) {
          if (s?.[f] != null && !actors.has(s[f])) {
            warn(`步骤「${s?.title ?? ''}」的 ${f}「${s[f]}」不在 actors 里`);
          }
        }
      }
    }
  } else if (k === 'compare') {
    const items = arr(block.items);
    const rows = arr(block.rows);
    if (items.length < 2) bad('items 至少需要 2 项');
    if (!rows.length) {
      bad('rows 不能为空');
    } else {
      rows.forEach((r, i) => {
        const vals = Array.isArray(r?.values) ? r.values : null;
        if (!vals || vals.length !== items.length) {
          warn(`行「${r?.aspect || '#' + (i + 1)}」的 values 数量（${vals ? vals.length : 0}）要和 items 数量（${items.length}）一致`);
        }
      });
    }
  } else if (k === 'cause') {
    const chain = arr(block.chain);
    if (chain.length < 2) {
      bad('chain 至少需要 2 项');
    } else if (!chain.some((c) => str(c?.text))) {
      bad('chain 每项必须包含非空 text');
    } else if (!chain.every((c) => str(c?.text))) {
      warn('chain 每项必须包含非空 text');
    }
  } else if (k === 'analogy') {
    if (!arr(block.pairs).length) bad('pairs 不能为空');
    if (!str(block.breaks)) warn('breaks（哪里不像）必须为非空字符串');
  } else if (k === 'layers') {
    const layers = arr(block.layers);
    if (layers.length < 2) {
      bad('layers 至少需要 2 层');
    } else if (!layers.some((l) => str(l?.name))) {
      bad('layers 每层必须包含非空 name');
    } else if (!layers.every((l) => str(l?.name))) {
      warn('layers 每层必须包含非空 name');
    }
  } else if (k === 'instance') {
    if (!str(block.code) && !arr(block.rows).length) {
      bad('缺少 code 或 rows');
    }
  } else if (k === 'timeline') {
    if (!arr(block.events).length) bad('events 不能为空');
  } else if (k === 'scale') {
    const items = arr(block.items);
    if (!items.length) {
      bad('items 不能为空');
    } else if (!items.every((it) => it != null && isFiniteNumeric(it.value))) {
      warn('items 每项的 value 必须是有限数值');
    }
  } else if (k === 'formula') {
    if (!str(block.tex)) bad('缺少 tex');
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
