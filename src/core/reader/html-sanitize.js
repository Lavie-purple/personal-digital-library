'use strict';

/**
 * 书内 HTML 白名单清洗（EPUB 章节 HTML 会经 innerHTML 进入渲染层 DOM）。
 * 威胁模型：EPUB 是不可信输入（网络下载/第三方来源），章节可携带 <script>、on* 事件属性、
 * javascript: 链接、指向本机 pdl-file:// 的图片探针等。
 * 策略：标签白名单 + 属性过滤 + 危险元素连内容剔除；保留正常阅读所需的排版/表格/图片/样式。
 * 注：CSP 与 main.js 导航护栏是第二、第三道门，这里是第一道门。
 */

const DANGEROUS_TAGS = [
  'script', 'iframe', 'object', 'embed', 'applet', 'noscript', 'template',
  'svg', 'math', 'form', 'textarea', 'select', 'button', 'frameset', 'frame',
  'audio', 'video', 'source', 'track', 'canvas', 'portal', 'xmp', 'plaintext', 'listing',
];

const ALLOWED_TAGS = new Set([
  'html', 'head', 'body', 'title',
  'p', 'div', 'span', 'br', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'blockquote', 'pre', 'code', 'em', 'strong',
  'b', 'i', 'u', 's', 'strike', 'del', 'ins', 'sub', 'sup', 'small', 'big', 'mark',
  'figure', 'figcaption', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'caption', 'col', 'colgroup',
  'img', 'a', 'section', 'article', 'aside', 'header', 'footer', 'nav', 'main', 'style',
  'ruby', 'rt', 'rp', 'wbr', 'q', 'cite', 'abbr', 'time', 'address', 'center', 'font', 'tt',
  'details', 'summary',
]);

const VOID_TAGS = new Set(['br', 'hr', 'img', 'wbr', 'col']);

const URL_ATTRS = new Set(['href', 'src', 'poster', 'background', 'action', 'formaction', 'data', 'cite', 'xlink:href']);

const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  colon: ':', tab: '\t', newline: '\n', sol: '/', period: '.', semi: ';',
};

function decodeEntities(value) {
  return String(value)
    .replace(/&#x([0-9a-f]+);?/gi, (m, hex) => {
      try { return String.fromCodePoint(parseInt(hex, 16)); } catch { return ''; }
    })
    .replace(/&#(\d+);?/g, (m, dec) => {
      try { return String.fromCodePoint(Number(dec)); } catch { return ''; }
    })
    .replace(/&([a-z]+);/gi, (m, name) => {
      const hit = NAMED_ENTITIES[name.toLowerCase()];
      return hit === undefined ? m : hit;
    });
}

/**
 * 属性 URL 安全判定。
 * 浏览器解析 URL 前会解码实体并忽略控制字符，所以先解码、去控制字符/空白再比对协议。
 * 相对路径放行（由页面 CSP 'self' 约束）；协议白名单按用途收窄。
 */
function isSafeUrl(rawValue, { image = false } = {}) {
  const decoded = decodeEntities(String(rawValue ?? '')).replace(/[\u0000-\u0020\u007f]+/g, '');
  const lower = decoded.toLowerCase();
  if (!lower || lower.startsWith('#')) return true;
  const m = /^([a-z][a-z0-9+.-]*):/i.exec(lower);
  if (!m) return true; // 相对路径 / 锚点
  const scheme = m[1];
  if (image) {
    if (scheme === 'http' || scheme === 'https') return true;
    if (scheme === 'data') return /^data:image\/(png|jpe?g|gif|webp|bmp)[;,]/.test(lower);
    return false;
  }
  return scheme === 'http' || scheme === 'https' || scheme === 'mailto' || scheme === 'tel';
}

/** 行内 style 属性：禁止可执行/外联构造（expression、javascript:、外部 url() 等）。 */
function sanitizeStyleValue(value) {
  const s = String(value);
  if (/expression\s*\(|javascript\s*:|vbscript\s*:|-moz-binding|behavior\s*:|@import/i.test(s)) return null;
  let unsafeUrl = false;
  s.replace(/url\(([^)]*)\)/gi, (m, body) => {
    const ref = String(body).trim().replace(/^['"]|['"]$/g, '');
    if (!/^data:image\//i.test(ref)) unsafeUrl = true; // 只允许 data:image 内联图；外链 http/pdl-file/file 拒绝
    return m;
  });
  return unsafeUrl ? null : s;
}

function sanitizeCssText(css) {
  return String(css)
    .replace(/@import[^;{}]*;?/gi, '')
    .replace(/expression\s*\(/gi, '(')
    .replace(/url\(([^)]*)\)/gi, (m, body) => {
      const ref = String(body).trim().replace(/^['"]|['"]$/g, '');
      return /^data:image\//i.test(ref) ? m : 'none';
    })
    .replace(/behavior\s*:[^;}]*/gi, '')
    .replace(/-moz-binding\s*:[^;}]*/gi, '')
    .replace(/<\/(style)/gi, '<\\/$1');
}

function escapeAttr(value) {
  return String(value)
    .replace(/&(?!#\d+;|#x[0-9a-f]+;|[a-z][a-z0-9]*;)/gi, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** 逐标签扫描（引号内的 `>` 不当作标签结束）。 */
function transformTags(html, handler) {
  let out = '';
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt < 0) { out += html.slice(i); break; }
    out += html.slice(i, lt);
    let j = lt + 1;
    let quote = null;
    while (j < html.length) {
      const ch = html[j];
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        break;
      }
      j++;
    }
    if (j >= html.length) { out += html.slice(lt); break; }
    out += handler(html.slice(lt, j + 1));
    i = j + 1;
  }
  return out;
}

function cleanTag(token) {
  if (/^<[!?]/.test(token)) return ''; // doctype / 处理指令
  const m = /^<\s*(\/?)\s*([a-zA-Z][a-zA-Z0-9:-]*)/.exec(token);
  if (!m) return '';
  const closing = m[1] === '/';
  const tag = m[2].toLowerCase();
  if (!ALLOWED_TAGS.has(tag)) return '';
  if (closing) return `</${tag}>`;

  let inner = token.slice(m[0].length, token.length - 1);
  const selfClosing = /\/\s*$/.test(inner);
  if (selfClosing) inner = inner.replace(/\/\s*$/, '');

  const attrs = [];
  const attrRe = /([^\s"'<>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let am;
  while ((am = attrRe.exec(inner))) {
    const name = am[1].toLowerCase();
    if (!/^[a-z][a-z0-9:_-]*$/.test(name)) continue;
    if (name.startsWith('on')) continue; // on* 事件属性一律剔除
    if (name === 'srcdoc' || name === 'formaction' || name === 'ping' || name === 'srcset') continue;
    const hasValue = am[2] !== undefined || am[3] !== undefined || am[4] !== undefined;
    if (!hasValue) { attrs.push(name); continue; }
    let value = am[2] !== undefined ? am[2] : am[3] !== undefined ? am[3] : am[4];
    if (name === 'style') {
      value = sanitizeStyleValue(value);
      if (value == null) continue;
    } else if (URL_ATTRS.has(name)) {
      if (!isSafeUrl(value, { image: tag === 'img' && name === 'src' })) continue;
    }
    attrs.push(`${name}="${escapeAttr(value)}"`);
  }
  const open = `<${tag}${attrs.length ? ' ' + attrs.join(' ') : ''}${VOID_TAGS.has(tag) ? ' />' : '>'}`;
  if (selfClosing && !VOID_TAGS.has(tag)) return open + `</${tag}>`;
  return open;
}

function sanitizeReaderHtml(html) {
  let out = String(html ?? '');
  // 1) 注释 / 条件注释
  out = out.replace(/<!--[\s\S]*?-->/g, '');
  // 2) 危险元素：连内容一起剔除（先成对，再清理残余单标签）
  const dropNames = DANGEROUS_TAGS.join('|');
  out = out.replace(new RegExp(`<(${dropNames})\\b[^>]*>[\\s\\S]*?<\\/\\1\\s*>`, 'gi'), '');
  out = out.replace(new RegExp(`<\\/?(?:${dropNames})\\b[^>]*>`, 'gi'), '');
  // 3) 白名单标签 + 属性过滤
  out = transformTags(out, cleanTag);
  // 4) <style> 块内容二次收紧（外联 @import / expression / 非 data:image 的 url）
  out = out.replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style\s*>)/gi, (m, open, css, close) => open + sanitizeCssText(css) + close);
  return out;
}

module.exports = { sanitizeReaderHtml, isSafeUrl };
