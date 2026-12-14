'use strict';

/**
 * EPUB 标准 CFI（段内）生成与解析。
 *
 * 为什么需要它：现有 locator 是「章节序号 + 纯文本字符偏移」，纯文本偏移由重新提取得出，
 * 换字号/换版本/换提取器都可能漂移，且无法与其他阅读器交换位置。CFI 锚定 XHTML 的 DOM 结构，
 * 是 EPUB 唯一的标准位置标识。
 *
 * 两套偏移必须精确对齐：CFI 的字符偏移落在原始 XHTML 文本上，而 locator.charOffset 落在
 * htmlToText() 归一化后的文本上（标签→空格、空白压缩、trim）。所以本模块先复刻 htmlToText 的
 * 归一化过程，同时记录「归一化字符 → 原始下标」，两套偏移用同一张映射表互转，避免每次打开都漂几行。
 *
 * CFI 路径规则（EPUB CFI 1.1）：
 *   元素步进 = 2 × 该元素在兄弟元素中的 1-based 序号
 *   文本步进 = 2 × 该文本节点在父节点全部子节点中的 1-based 序号 − 1
 *   字符偏移 = 文本步进后的 ":n"
 */

const ENTITIES = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&nbsp;': ' ' };
const VOID_TAGS = new Set(['br', 'hr', 'img', 'input', 'meta', 'link', 'area', 'base', 'col', 'embed', 'source', 'track', 'wbr']);
const RAW_TEXT_TAGS = new Set(['script', 'style']);

/** 与 epub-reader.htmlToText 必须逐字符等价（单测强制校验） */
function htmlToText(html) {
  let s = String(html).replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ');
  s = s.replace(/<[^>]+>/g, ' ');
  for (const [entity, char] of Object.entries(ENTITIES)) s = s.replace(new RegExp(entity, 'g'), char);
  return s.replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code))).replace(/\s{2,}/g, ' ').trim();
}

/** 找到标签结束的 '>'（跳过属性值里的引号内容） */
function findTagEnd(html, from) {
  let quote = null;
  for (let i = from; i < html.length; i++) {
    const ch = html[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i;
    }
  }
  return -1;
}

/**
 * 容错 HTML 解析：返回元素树，节点带原始下标。
 * 不追求完整 HTML5 规范，只求「标签边界与文本边界正确」，畸形标签按文本吞掉。
 */
function parseHtml(html) {
  const root = { type: 'root', name: null, children: [], rawStart: 0, rawEnd: html.length, parent: null };
  const stack = [root];

  const pushText = (text, start, end) => {
    if (!text) return;
    stack[stack.length - 1].children.push({ type: 'text', text, rawStart: start, rawEnd: end, parent: stack[stack.length - 1] });
  };

  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt === -1) {
      pushText(html.slice(i), i, html.length);
      break;
    }
    if (lt > i) pushText(html.slice(i, lt), i, lt);

    // 注释 / CDATA / doctype / 处理指令：整段丢弃（htmlToText 的 <[^>]+> 同样吞掉）
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      i = end === -1 ? html.length : end + 3;
      continue;
    }
    if (html.startsWith('<![CDATA[', lt)) {
      const end = html.indexOf(']]>', lt + 9);
      const content = end === -1 ? '' : html.slice(lt + 9, end);
      if (content) pushText(content, lt + 9, end);
      i = end === -1 ? html.length : end + 3;
      continue;
    }
    if (html.startsWith('<!', lt) || html.startsWith('<?', lt)) {
      const end = html.indexOf('>', lt);
      i = end === -1 ? html.length : end + 1;
      continue;
    }

    // 结束标签
    if (html[lt + 1] === '/') {
      const end = html.indexOf('>', lt);
      if (end === -1) {
        pushText(html.slice(lt), lt, html.length);
        break;
      }
      const name = (/^<\/\s*([a-zA-Z][\w:-]*)/.exec(html.slice(lt, end + 1)) || [])[1];
      const lower = name ? name.toLowerCase() : null;
      for (let d = stack.length - 1; d > 0; d--) {
        if (stack[d].name === lower) {
          stack.length = d;
          break;
        }
      }
      i = end + 1;
      continue;
    }

    const end = findTagEnd(html, lt);
    if (end === -1) {
      pushText(html.slice(lt), lt, html.length);
      break;
    }
    const tagText = html.slice(lt, end + 1);
    const name = (/^<\s*([a-zA-Z][\w:-]*)/.exec(tagText) || [])[1];
    const lower = name ? name.toLowerCase() : null;
    const selfClose = /\/\s*>$/.test(tagText) || VOID_TAGS.has(lower);
    const node = { type: 'element', name: lower, children: [], rawStart: lt, rawEnd: end + 1, parent: stack[stack.length - 1] };
    stack[stack.length - 1].children.push(node);
    i = end + 1;

    if (selfClose) continue;

    // script/style：内容整体视为一个空格（htmlToText 先整段替换），不做结构解析
    if (RAW_TEXT_TAGS.has(lower)) {
      const closeRe = new RegExp(`</${lower}\\s*>`, 'i');
      const match = closeRe.exec(html.slice(i));
      if (match) {
        node.rawEnd = i + match.index + match[0].length;
        i = node.rawEnd;
        continue;
      }
    }
    stack.push(node);
  }
  return root;
}

/** 在一维字符流里做 htmlToText 的空白压缩与 trim，同时保留原始下标 */
function normalize(chars) {
  const out = [];
  let i = 0;
  while (i < chars.length) {
    const c = chars[i];
    if (/\s/.test(c.ch)) {
      let j = i;
      while (j < chars.length && /\s/.test(chars[j].ch)) j++;
      out.push(j - i >= 2 ? { ch: ' ', raw: c.raw, node: c.node, nodeOffset: c.nodeOffset } : c);
      i = j;
    } else {
      out.push(c);
      i++;
    }
  }
  while (out.length && /\s/.test(out[0].ch)) out.shift();
  while (out.length && /\s/.test(out[out.length - 1].ch)) out.pop();
  return out;
}

/** 文本 → 字符（含实体解码），每个字符记录它在原始 HTML 中的下标与所属文本节点 */
function textToChars(text, rawStart, node) {
  const chars = [];
  let i = 0;
  while (i < text.length) {
    if (text[i] === '&') {
      let matched = false;
      for (const [entity, char] of Object.entries(ENTITIES)) {
        if (text.startsWith(entity, i) && rawStart + i >= 0) {
          for (let k = 0; k < char.length; k++) chars.push({ ch: char[k], raw: rawStart + i, node, nodeOffset: chars.length });
          i += entity.length;
          matched = true;
          break;
        }
      }
      if (matched) continue;
      const num = /^&#(\d+);/.exec(text.slice(i));
      if (num) {
        const char = String.fromCharCode(Number(num[1]));
        for (let k = 0; k < char.length; k++) chars.push({ ch: char[k], raw: rawStart + i, node, nodeOffset: chars.length });
        i += num[0].length;
        continue;
      }
    }
    chars.push({ ch: text[i], raw: rawStart + i, node, nodeOffset: chars.length });
    i++;
  }
  return chars;
}

/** 计算文本节点在父节点全部子节点中的 1-based 序号 → CFI 文本步进（奇数） */
function textStep(node) {
  const siblings = node.parent ? node.parent.children : [];
  return siblings.indexOf(node) * 2 + 1;
}

/** 元素在父元素「元素子集」中的 1-based 序号 → CFI 元素步进（偶数） */
function elementStep(node) {
  const siblings = node.parent ? node.parent.children.filter((n) => n.type === 'element') : [];
  return (siblings.indexOf(node) + 1) * 2;
}

function elementPath(node, stopAt) {
  const steps = [];
  let cur = node;
  while (cur && cur !== stopAt && cur.type === 'element') {
    steps.unshift(elementStep(cur));
    cur = cur.parent;
  }
  return steps;
}

/**
 * 解析 XHTML，产出归一化文本索引。
 * 每个文本节点在解析期就打上 cfiSteps（元素步进 + 文本步进），解析时按路径匹配，
 * 不去重建 DOM 索引——重建会因为空文本节点被丢弃而与生成端错位。
 * @returns {{ chars: Array, text: string, textNodes: Array, body: object|null, root: object }}
 */
function buildIndex(html) {
  const root = parseHtml(String(html));
  const body = (function find(node) {
    for (const child of node.children) {
      if (child.type === 'element' && child.name === 'body') return child;
      if (child.type === 'element') {
        const hit = find(child);
        if (hit) return hit;
      }
    }
    return null;
  })(root);

  const context = body || root;
  const chars = [];
  const textNodes = [];

  // 与 htmlToText 对齐：每个标签替换为 1 个空格；script/style 整段 1 个空格
  const walk = (node, steps) => {
    for (const child of node.children) {
      if (child.type === 'text') {
        child.cfiSteps = [...steps, textStep(child)];
        textNodes.push(child);
        chars.push(...textToChars(child.text, child.rawStart, child));
      } else if (child.type === 'element') {
        const childSteps = [...steps, elementStep(child)];
        chars.push({ ch: ' ', raw: child.rawStart, node: null, nodeOffset: 0 });
        if (!RAW_TEXT_TAGS.has(child.name)) walk(child, childSteps);
        chars.push({ ch: ' ', raw: child.rawEnd - 1, node: null, nodeOffset: 0 });
      }
    }
  };
  walk(context, []);

  const normalized = normalize(chars);
  return { chars: normalized, text: normalized.map((c) => c.ch).join(''), textNodes, body, root, html };
}

/**
 * 归一化偏移 → 标准 CFI。
 * @param {string} html 章节原始 XHTML
 * @param {number} sectionIndex spine 序号
 * @param {number} normOffset 归一化文本偏移（与 locator.charOffset 同口径）
 */
function buildCfi(html, sectionIndex, normOffset) {
  const index = buildIndex(html);
  const spineStep = (Math.max(0, Math.floor(Number(sectionIndex) || 0)) + 1) * 2;
  const offset = Math.max(0, Math.min(index.text.length, Math.round(Number(normOffset) || 0)));

  // 末尾位置：用最后一个可定位字符的「其后」偏移；落在标签/压缩空白上则收敛到前一个字符
  const atEnd = offset >= index.chars.length;
  let idx = atEnd ? index.chars.length - 1 : offset;
  let hit = index.chars[idx];
  if (!hit || !hit.node) {
    for (let k = idx - 1; k >= 0; k--) {
      if (index.chars[k] && index.chars[k].node) {
        hit = index.chars[k];
        idx = k;
        break;
      }
    }
  }
  if (!hit || !hit.node || !hit.node.cfiSteps) {
    return `epubcfi(/6/${spineStep}!/1:${offset})`;
  }
  const local = hit.nodeOffset + (atEnd ? 1 : 0);
  return `epubcfi(/6/${spineStep}!/${hit.node.cfiSteps.join('/')}:${local})`;
}

/**
 * 标准 CFI → { sectionIndex, charOffset }（charOffset 为归一化口径）。
 * 解析失败返回 null，由调用方回退到旧字段。
 */
function resolveCfi(html, cfi) {
  const text = String(cfi || '').trim();
  const match = /^epubcfi\(\/6\/(\d+)(?:\.\d+)?(?:\[[^\]]*\])?!(\/.*)\)$/.exec(text);
  if (!match) return null;
  const spineStep = Number(match[1]);
  if (!Number.isFinite(spineStep) || spineStep < 2) return null;
  const sectionIndex = spineStep / 2 - 1;

  let body = match[2];
  let localOffset = 0;
  const offsetMatch = /:(\d+)$/.exec(body);
  if (offsetMatch) {
    localOffset = Number(offsetMatch[1]);
    body = body.slice(0, offsetMatch.index);
  }
  const steps = body
    .replace(/\[[^\]]*\]/g, '')
    .split('/')
    .filter(Boolean)
    .map(Number);
  if (!steps.length || steps.some((n) => !Number.isFinite(n) || n <= 0)) return null;

  const index = buildIndex(html);
  const want = steps.join('/');
  const node = index.textNodes.find((n) => n.cfiSteps && n.cfiSteps.join('/') === want);
  if (!node) {
    // 空章节（无任何文本节点）：合法收敛到章节开头
    if (!index.textNodes.length) return { sectionIndex, charOffset: 0 };
    return null;
  }

  // 在该文本节点内找到第 localOffset 个字符在归一化流里的位置
  let seen = 0;
  for (let c = 0; c < index.chars.length; c++) {
    if (index.chars[c].node === node) {
      if (seen >= localOffset) return { sectionIndex, charOffset: c };
      seen++;
    }
  }
  return { sectionIndex, charOffset: index.text.length };
}

module.exports = { buildCfi, resolveCfi, buildIndex, htmlToText, parseHtml };
