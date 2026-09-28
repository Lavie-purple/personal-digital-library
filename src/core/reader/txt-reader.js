'use strict';

const fsp = require('node:fs/promises');
const { ReaderAdapter } = require('./reader-adapter');
const { decodeTextBuffer } = require('../util/text-decode');

/**
 * TXT 阅读器：整本书一个文本块；定位 = 字符偏移 + 行号；进度 = 偏移/总长。
 */
class TxtReader extends ReaderAdapter {
  async open(filePath) {
    const buffer = await fsp.readFile(filePath);
    const { text, encoding } = decodeTextBuffer(buffer);
    this.text = text;
    this.encoding = encoding;
    this.totalLines = (text.match(/\n/g) || []).length + 1;
    return this;
  }

  getDocumentInfo() {
    return { format: 'txt', totalLabel: 'chars', total: this.text.length, encoding: this.encoding, totalLines: this.totalLines };
  }

  getToc() {
    return [];
  }

  /** 行首偏移表：搜索与行号换算共用（一次构建）。 */
  #getLineStarts() {
    if (!this.lineStarts) {
      this.lineStarts = [0];
      for (let i = 0; i < this.text.length; i++) {
        if (this.text[i] === '\n') this.lineStarts.push(i + 1);
      }
    }
    return this.lineStarts;
  }

  lineAt(charOffset) {
    const starts = this.#getLineStarts();
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= charOffset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1; // 1-based 行号（口径：第一行 = 1）
  }

  async searchInDocument(query, { limit = 100 } = {}) {
    const results = [];
    if (!query) return results;
    const haystack = this.text.toLowerCase();
    const needle = String(query).toLowerCase();
    let from = 0;
    while (results.length < limit) {
      const idx = haystack.indexOf(needle, from);
      if (idx < 0) break;
      results.push({
        locator: { kind: 'txt', charOffset: idx, line: this.lineAt(idx) },
        snippet: this.text.slice(Math.max(0, idx - 15), idx + needle.length + 15),
      });
      from = idx + needle.length;
    }
    return results;
  }

  computeProgress(locator) {
    const normalized = this.normalizeLocator(locator);
    if (!this.text.length) return 0;
    return Math.min(10000, Math.round((normalized.charOffset / this.text.length) * 10000));
  }

  normalizeLocator(locator) {
    const charOffset = Math.max(0, Math.min(this.text.length, Number(locator && locator.charOffset) || 0));
    return { kind: 'txt', charOffset, line: this.lineAt(charOffset) };
  }
}

module.exports = { TxtReader };
