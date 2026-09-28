'use strict';

const fsp = require('node:fs/promises');
const path = require('node:path');
const { XMLParser } = require('fast-xml-parser');
const { readZipEntry, listEntries, readEntry } = require('../util/zip');
const { ReaderAdapter } = require('./reader-adapter');

const xmlParser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_' });

function asArray(value) {
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
}

const ENTITIES = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&nbsp;': ' ' };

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
    const resolveHref = (href) => path.posix.join(opfDir === '.' ? '' : opfDir, href);
    this.sections = [];
    for (const idref of spineRefs) {
      const item = byId.get(idref);
      if (!item || !/xhtml|html/i.test(item.mediaType)) continue;
      const entryPath = resolveHref(item.href);
      const html = readZipEntry(this.zip, entryPath).toString('utf8');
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
  }

  getDocumentInfo() {
    return { format: 'epub', totalLabel: 'chars', total: this.totalChars, sectionCount: this.sections.length };
  }

  /** 渲染层取章节 HTML 用（核心层不渲染）。 */
  getSectionHtml(sectionIndex) {
    return this.sections[sectionIndex]?.html ?? null;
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
    const sectionIndex = Math.max(0, Math.min(this.sections.length - 1, Number(locator && locator.sectionIndex) || 0));
    const section = this.sections[sectionIndex];
    let charOffset = Math.max(0, Math.min(section.text.length, Number(locator && locator.charOffset) || 0));
    // 文本锚点纠偏：定位漂移时按锚点重找（书内容被重新排版仍可恢复）
    const anchorText = locator && locator.anchorText;
    if (anchorText && section.text.slice(charOffset, charOffset + anchorText.length) !== anchorText) {
      const found = section.text.indexOf(anchorText);
      if (found >= 0) charOffset = found;
    }
    return { kind: 'epub', sectionIndex, charOffset, anchorText: section.text.slice(charOffset, charOffset + 32) };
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
