'use strict';

const fsp = require('node:fs/promises');
const { ReaderAdapter } = require('./reader-adapter');

/**
 * PDF 阅读器（pdf.js legacy build，Node/主进程侧）：页级定位 + 页文本搜索 + 大纲目录。
 * 视觉渲染（canvas）在渲染层用同一 pdf.js 完成后接入。
 */
class PdfReader extends ReaderAdapter {
  async open(filePath) {
    const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const data = new Uint8Array(await fsp.readFile(filePath));
    this.doc = await getDocument({ data, verbosity: 0, isEvalSupported: false, useSystemFonts: false }).promise;
    return this;
  }

  async close() {
    // pdfjs v6 无 doc.destroy()，退回 cleanup()
    try {
      if (typeof this.doc?.destroy === 'function') await this.doc.destroy();
      else if (typeof this.doc?.cleanup === 'function') this.doc.cleanup();
    } catch {
      // 释放失败不影响已取得的文档模型
    }
    this.doc = null;
  }

  getDocumentInfo() {
    return { format: 'pdf', totalLabel: 'pages', total: this.doc.numPages };
  }

  /** 大纲（书签）→ [{locator:{page}, title, level}]；目标页解析失败逐项跳过，不中断。 */
  async getToc() {
    const outline = await this.doc.getOutline().catch(() => null);
    if (!outline || !outline.length) return [];
    const result = [];
    const resolveDest = async (dest) => {
      try {
        let explicit = dest;
        if (typeof dest === 'string') explicit = await this.doc.getDestination(dest);
        if (Array.isArray(explicit) && explicit.length) {
          const target = explicit[0];
          if (target && typeof target === 'object' && typeof target.num === 'number') {
            return (await this.doc.getPageIndex(target)) + 1;
          }
          if (typeof target === 'number') return target;
        }
      } catch {
        // 单项目标解析失败只丢弃该项
      }
      return null;
    };
    const walk = async (items, level) => {
      for (const item of items) {
        const page = await resolveDest(item.dest);
        if (page != null) result.push({ locator: { kind: 'pdf', page }, title: String(item.title || ''), level });
        if (item.items && item.items.length) await walk(item.items, level + 1);
      }
    };
    await walk(outline, 0);
    return result;
  }

  async #getPageText(pageNumber) {
    const page = await this.doc.getPage(Math.max(1, Math.min(this.doc.numPages, pageNumber)));
    const content = await page.getTextContent();
    return content.items.map((item) => item.str || '').join(' ');
  }

  async searchInDocument(query, { limit = 100 } = {}) {
    const results = [];
    const needle = String(query).toLowerCase();
    if (!needle) return results;
    for (let page = 1; page <= this.doc.numPages && results.length < limit; page++) {
      const text = await this.#getPageText(page);
      const haystack = text.toLowerCase();
      let from = 0;
      while (results.length < limit) {
        const idx = haystack.indexOf(needle, from);
        if (idx < 0) break;
        results.push({
          locator: { kind: 'pdf', page },
          snippet: text.slice(Math.max(0, idx - 15), idx + needle.length + 15),
        });
        from = idx + needle.length;
      }
    }
    return results;
  }

  computeProgress(locator) {
    // 口径：PDF 进度 = 当前页/总页数（页起始即计入）——末页 = 10000，自动完成规则（≥9900）才可达
    const normalized = this.normalizeLocator(locator);
    return Math.min(10000, Math.round((normalized.page / this.doc.numPages) * 10000));
  }

  normalizeLocator(locator) {
    const page = Math.max(1, Math.min(this.doc.numPages, Number(locator && locator.page) || 1));
    return { kind: 'pdf', page };
  }
}

module.exports = { PdfReader };
