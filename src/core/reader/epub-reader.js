'use strict';

const fsp = require('node:fs/promises');
const path = require('node:path');
const { XMLParser } = require('fast-xml-parser');
const { readZipEntry, listEntries, readEntry } = require('../util/zip');
const { ReaderAdapter } = require('./reader-adapter');
const { buildCfi, resolveCfi } = require('./epub-cfi');
const { sanitizeReaderHtml } = require('./html-sanitize');

const xmlParser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_' });

function asArray(value) {
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
}

const ENTITIES = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&nbsp;': ' ' };

/** 章节/样式表引用的内部资源 MIME（data URI 内联用） */
const MIME_BY_EXT = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.svg': 'image/svg+xml', '.webp': 'image/webp', '.woff': 'font/woff', '.woff2': 'font/woff2',
  '.ttf': 'font/ttf', '.otf': 'font/otf', '.eot': 'application/vnd.ms-fontobject',
};
const RESOURCE_INLINE_LIMIT = 5 * 1024 * 1024; // 单资源内联上限：超过则丢弃该引用（防止超大字体撑爆 DOM）

/** zip 内相对引用解析（路径口径与 OPF/spine 一致：posix 归一化 + URL 解码） */
function zipResolve(fromEntryPath, ref) {
  let decoded = ref;
  try { decoded = decodeURIComponent(ref); } catch { /* 编码异常按原样解析 */ }
  return path.posix.normalize(path.posix.join(path.posix.dirname(fromEntryPath), decoded));
}

function isExternalRef(ref) {
  return /^(data:|https?:|\/\/)/i.test(ref);
}

/** XHTML → 纯文本（进度/搜索/锚点用；渲染仍用原始 HTML，UI 阶段接入）。 */
function htmlToText(html) {
  let s = html.replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ');
  s = s.replace(/<[^>]+>/g, ' ');
  for (const [entity, char] of Object.entries(ENTITIES)) s = s.replace(new RegExp(entity, 'g'), char);
  return s.replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code))).replace(/\s{2,}/g, ' ').trim();
}

/**
 * EPUB 阅读器：spine 章节模型 + NCX 目录 + 文本锚点定位。
 * 定位口径（SPEC §4 默认值 8）：{ kind:'epub', sectionIndex, charOffset, anchorText }；
 * 标准 EPUB CFI 的生成/解析随渲染层接入，locator JSON 带 kind 版本化，升级不破坏旧数据。
 */
class EpubReader extends ReaderAdapter {
  #cssCache = null;
  #resCache = null;

  async open(filePath) {
    this.zip = await fsp.readFile(filePath);
    const container = xmlParser.parse(readZipEntry(this.zip, 'META-INF/container.xml').toString('utf8'));
    const rootfiles = asArray(container.container?.rootfiles?.rootfile);
    const rootfilePath = rootfiles[0]?.['@_full-path'];
    if (!rootfilePath) throw new Error('container.xml 缺少 rootfile');

    const opf = xmlParser.parse(readZipEntry(this.zip, rootfilePath).toString('utf8'));
    const opfDir = path.posix.dirname(rootfilePath);
    const manifestItems = asArray(opf.package?.manifest?.item).map((item) => ({
      id: item['@_id'],
      href: item['@_href'],
      mediaType: item['@_media-type'] || '',
      properties: item['@_properties'] || '',
    }));
    const byId = new Map(manifestItems.map((i) => [i.id, i]));

    // spine → 章节顺序
    const spineRefs = asArray(opf.package?.spine?.itemref).map((r) => r['@_idref']);
    // href 可能带 URL 编码（如 %20）；zip 条目名是解码后的字面名，解析前必须还原
    const decodeRef = (ref) => { try { return decodeURIComponent(ref); } catch { return ref; } };
    const resolveHref = (href) => path.posix.join(opfDir === '.' ? '' : opfDir, decodeRef(href));
    this.sections = [];
    for (const idref of spineRefs) {
      const item = byId.get(idref);
      if (!item || !/xhtml|html/i.test(item.mediaType)) continue;
      const entryPath = resolveHref(item.href);
      const rawHtml = readZipEntry(this.zip, entryPath).toString('utf8');
      // 顺序：先内联样式/CSS 资源，再做白名单清洗（书内 HTML 视为不可信输入）
      const html = sanitizeReaderHtml(this.#inlineSectionStyles(rawHtml, entryPath));
      this.sections.push({ id: idref, href: item.href, html, text: htmlToText(html) });
    }
    if (!this.sections.length) throw new Error('EPUB spine 中没有可读章节');
    this.cumulative = [];
    let acc = 0;
    for (const section of this.sections) {
      this.cumulative.push(acc);
      acc += section.text.length;
    }
    this.totalChars = acc;

    // 目录：优先 NCX（epub2），忽略 fragment（锚点定位由 locator 冗余保证）
    this.toc = [];
    const ncxItem = manifestItems.find((i) => i.mediaType === 'application/x-dtbncx+xml');
    if (ncxItem) {
      const ncxPath = resolveHref(ncxItem.href);
      const ncx = xmlParser.parse(readZipEntry(this.zip, ncxPath).toString('utf8'));
      const hrefToIndex = new Map(this.sections.map((s, i) => [path.posix.normalize(s.href), i]));
      const walk = (points, level) => {
        for (const point of points) {
          const title = point.navLabel ? String(point.navLabel.text ?? '') : '';
          const src = point.content ? String(point.content['@_src'] ?? '') : '';
          const sectionIndex = hrefToIndex.get(path.posix.normalize(path.posix.join(path.posix.dirname(ncxItem.href), src.split('#')[0])));
          if (sectionIndex != null) {
            this.toc.push({ locator: { kind: 'epub', sectionIndex, charOffset: 0 }, title, level });
          }
          walk(asArray(point.navPoint), level + 1);
        }
      };
      walk(asArray(ncx.ncx?.navMap?.navPoint), 0);
    }
    return this;
  }

  async close() {
    this.zip = null;
    this.#cssCache = null;
    this.#resCache = null;
  }

  getDocumentInfo() {
    return { format: 'epub', totalLabel: 'chars', total: this.totalChars, sectionCount: this.sections.length };
  }

  /** 渲染层取章节 HTML 用（核心层不渲染）。 */
  getSectionHtml(sectionIndex) {
    return this.sections[sectionIndex]?.html ?? null;
  }

  /**
   * 标准 CFI：段间 + 段内（SPEC §4）。
   * 不给 charOffset 时只到章节级 epubcfi(/6/{spine 步进}!)；
   * 给了 charOffset 则生成段内 CFI（epubcfi(/6/{spine}!/{元素路径}/{文本步进}:{偏移})），
   * 可被其他阅读器解析，也不随提取器/字号变化而漂移。
   */
  cfiFor(sectionIndex, charOffset) {
    const idx = Math.max(0, Math.min(this.sections.length - 1, Number(sectionIndex) || 0));
    if (charOffset == null) return `epubcfi(/6/${(idx + 1) * 2}!)`;
    const section = this.sections[idx];
    if (!section || !section.html) return `epubcfi(/6/${(idx + 1) * 2}!)`;
    return buildCfi(section.html, idx, charOffset);
  }

  /** CFI → 归一化 locator；解析失败返回 null（调用方回退旧字段） */
  locatorFromCfi(cfi) {
    for (let i = 0; i < this.sections.length; i++) {
      const section = this.sections[i];
      if (!section || !section.html) continue;
      // spine 步进直接编码了章节号，先按它筛，避免逐章全量解析
      const spineStep = (i + 1) * 2;
      if (!String(cfi).includes(`/6/${spineStep}!`)) continue;
      const hit = resolveCfi(section.html, cfi);
      if (hit && hit.sectionIndex === i) {
        return { kind: 'epub', sectionIndex: i, charOffset: hit.charOffset, cfi: String(cfi) };
      }
    }
    return null;
  }

  getToc() {
    return this.toc;
  }

  async searchInDocument(query, { limit = 100 } = {}) {
    const results = [];
    const needle = String(query).toLowerCase();
    if (!needle) return results;
    for (let i = 0; i < this.sections.length && results.length < limit; i++) {
      const haystack = this.sections[i].text.toLowerCase();
      let from = 0;
      while (results.length < limit) {
        const idx = haystack.indexOf(needle, from);
        if (idx < 0) break;
        results.push({
          locator: {
            kind: 'epub',
            sectionIndex: i,
            charOffset: idx,
            anchorText: this.sections[i].text.slice(idx, idx + needle.length),
          },
          snippet: this.sections[i].text.slice(Math.max(0, idx - 15), idx + needle.length + 15),
        });
        from = idx + needle.length;
      }
    }
    return results;
  }

  computeProgress(locator) {
    const normalized = this.normalizeLocator(locator);
    if (!this.totalChars) return 0;
    const absolute = this.cumulative[normalized.sectionIndex] + Math.min(normalized.charOffset, this.sections[normalized.sectionIndex].text.length);
    return Math.min(10000, Math.round((absolute / this.totalChars) * 10000));
  }

  normalizeLocator(locator) {
    // CFI 优先：它是结构锚，不受文本提取规则变化影响；旧记录没有 cfi 时走原路径
    if (locator && typeof locator.cfi === 'string' && locator.cfi.startsWith('epubcfi(')) {
      const fromCfi = this.locatorFromCfi(locator.cfi);
      if (fromCfi) {
        const anchorText = this.sections[fromCfi.sectionIndex].text.slice(fromCfi.charOffset, fromCfi.charOffset + 32);
        return { ...fromCfi, anchorText: locator.anchorText || anchorText };
      }
    }
    const sectionIndex = Math.max(0, Math.min(this.sections.length - 1, Number(locator && locator.sectionIndex) || 0));
    const section = this.sections[sectionIndex];
    let charOffset = Math.max(0, Math.min(section.text.length, Number(locator && locator.charOffset) || 0));
    // 文本锚点纠偏：定位漂移时按锚点重找（书内容被重新排版仍可恢复）
    const anchorText = locator && locator.anchorText;
    if (anchorText && section.text.slice(charOffset, charOffset + anchorText.length) !== anchorText) {
      const found = section.text.indexOf(anchorText);
      if (found >= 0) charOffset = found;
    }
    const result = { kind: 'epub', sectionIndex, charOffset, anchorText: section.text.slice(charOffset, charOffset + 32) };
    // 顺带补上 cfi，新记录即可跨版本稳定定位
    const cfi = this.cfiFor(sectionIndex, charOffset);
    if (cfi.startsWith('epubcfi(') && cfi.includes(':')) result.cfi = cfi;
    return result;
  }

  /** 章节 <link rel=stylesheet> 内联为 <style>；缺资源降级为删除该标签（渲染不 404）。 */
  #inlineSectionStyles(html, entryPath) {
    this.#cssCache = this.#cssCache || new Map();
    this.#resCache = this.#resCache || new Map();
    // 章节自带的 <style> 同样过 CSS 预处理：@import 递归内联、url() 转 data URI、外链剥离
    const withInlineStyles = html.replace(/<style\b([^>]*)>([\s\S]*?)<\/style\s*>/gi, (_m, attrs, css) => {
      return `<style${attrs}>${this.#processCss(css, entryPath, 0)}</style>`;
    });
    return withInlineStyles.replace(/<link\b[^>]*>/gi, (tag) => {
      if (!/stylesheet/i.test(tag)) return tag;
      const hrefMatch = tag.match(/href\s*=\s*["']?([^"'\s>]+)/i);
      if (!hrefMatch) return '';
      const ref = hrefMatch[1].split('#')[0];
      if (!ref || isExternalRef(ref)) return '';
      const cssPath = zipResolve(entryPath, ref);
      if (!this.#cssCache.has(cssPath)) {
        try {
          const raw = readZipEntry(this.zip, cssPath).toString('utf8');
          this.#cssCache.set(cssPath, this.#processCss(raw, cssPath, 0));
        } catch {
          this.#cssCache.set(cssPath, null);
        }
      }
      const css = this.#cssCache.get(cssPath);
      return css ? `<style>${css}</style>` : '';
    });
  }

  /** CSS 预处理：@import 递归内联（深度≤3）→ url() 转 data URI → body/html 选择器改写 #r-content。 */
  #processCss(cssText, cssEntryPath, depth) {
    let out = cssText.replace(/@import\s+(?:url\(\s*(['"]?)([^'")]+)\1\s*\)|(['"])([^'"]+)\3)[^;{}]*;?/gi,
      (m, _q1, u1, _q2, u2) => {
        const ref = (u1 || u2 || '').split('#')[0];
        if (!ref || isExternalRef(ref) || depth >= 3) return '';
        try {
          const subPath = zipResolve(cssEntryPath, ref);
          const raw = readZipEntry(this.zip, subPath).toString('utf8');
          return this.#processCss(raw, subPath, depth + 1);
        } catch {
          return '';
        }
      });
    out = out.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (m, _q, ref) => {
      const clean = ref.split('#')[0];
      if (!clean || isExternalRef(clean)) return m;
      const uri = this.#resourceDataUri(zipResolve(cssEntryPath, clean));
      return uri ? `url("${uri}")` : 'none';
    });
    // 书籍样式只作用于阅读正文容器，不许污染应用外壳与夜间主题
    return out.replace(/\b(html|body)\b/gi, '#r-content').replace(/<\/(style)/gi, '<\\/$1');
  }

  #resourceDataUri(entryPath) {
    if (this.#resCache.has(entryPath)) return this.#resCache.get(entryPath);
    let uri = null;
    try {
      const data = readZipEntry(this.zip, entryPath);
      const mime = MIME_BY_EXT[path.posix.extname(entryPath).toLowerCase()];
      if (mime && data.length <= RESOURCE_INLINE_LIMIT) {
        uri = `data:${mime};base64,${data.toString('base64')}`;
      }
    } catch { /* 缺资源降级 */ }
    this.#resCache.set(entryPath, uri);
    return uri;
  }

  /** 枚举 zip 条目（供子类/工具使用） */
  static entriesOf(buffer) {
    return listEntries(buffer).map((e) => e.name);
  }

  static readEntryOf(buffer, name) {
    return readEntry(buffer, name);
  }
}

module.exports = { EpubReader, htmlToText };
