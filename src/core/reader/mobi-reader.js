'use strict';

const fsp = require('node:fs/promises');
const { ReaderAdapter } = require('./reader-adapter');
const { decodeTextBuffer } = require('../util/text-decode');

/** PalmDOC LZ77 解压（compression type 2） */
function palmDocDecompress(data) {
  const out = [];
  let i = 0;
  while (i < data.length) {
    const b = data[i++];
    if (b >= 1 && b <= 8) { for (let j = 0; j < b && i < data.length; j++) out.push(data[i++]); }
    else if (b === 0) { out.push(b); }
    else if (b <= 0x7f) { out.push(b); }
    else {
      const pair = (b << 8) | data[i++];
      const dist = (pair >> 3) & 0x7ff;
      const len = (pair & 7) + 3;
      for (let j = 0; j < len; j++) out.push(out[out.length - dist]);
    }
  }
  return Buffer.from(out);
}

/** 剥离 trailing entries（extraDataFlags） */
function stripTrailing(record, extraFlags) {
  if (!extraFlags) return record;
  let end = record.length;
  // 简化处理：处理常见的 multibyte overlap flag (bit 0)
  if (extraFlags & 1) {
    let pos = end - 1;
    while (pos >= 0 && (record[pos] & 0x80)) pos--;
    if (pos >= 0 && (record[pos] & 0x80) === 0) {
      const extraLen = record[pos] & 0x3;
      end = end - extraLen - 1;
    }
  }
  return record.subarray(0, end);
}

/**
 * MobiReader：PalmDOC/MOBI 文本提取 + 派生渲染。
 * 原文件只读不动；文本在内存中展开供阅读器使用。
 */
class MobiReader extends ReaderAdapter {
  async open(filePath) {
    const buf = await fsp.readFile(filePath);
    if (buf.length < 78) throw new Error('MOBI 头不完整');
    const type = buf.toString('latin1', 60, 68);
    if (type !== 'BOOKMOBI') throw new Error(`不支持的 MOBI 类型: ${type}`);

    const numRecords = buf.readUInt16BE(76);
    const offsets = [];
    for (let i = 0; i < numRecords; i++) {
      offsets.push(buf.readUInt32BE(78 + i * 8));
    }
    offsets.push(buf.length);

    const r0off = offsets[0];
    const r0end = offsets[1] || buf.length;
    const r0 = buf.subarray(r0off, r0end);

    if (r0.length < 16 || r0.toString('latin1', 16, 20) !== 'MOBI') {
      throw new Error('不是有效的 MOBI 格式');
    }
    const compression = r0.readUInt16BE(0);
    if (compression > 2) throw new Error(`不支持的压缩类型: ${compression}（HUFF/CDIC 暂不支持）`);
    const textRecordCount = r0.readUInt16BE(8);
    const encoding = r0.readUInt32BE(28) === 1252 ? 'latin1' : 'utf8';

    // extraDataFlags（MOBI header +0xF2）
    const mobiHeaderLen = r0.readUInt32BE(20);
    let extraFlags = 0;
    if (mobiHeaderLen > 0xE4 && 16 + 0xE4 + 2 <= r0.length) {
      extraFlags = r0.readUInt16BE(16 + 0xF2);
    }

    // 解压文本记录（record 1 ~ textRecordCount）
    const parts = [];
    for (let i = 1; i <= textRecordCount && i < numRecords; i++) {
      const start = offsets[i];
      const end = offsets[i + 1] || buf.length;
      let rec = buf.subarray(start, end);
      if (compression === 2) rec = palmDocDecompress(rec);
      rec = stripTrailing(rec, extraFlags);
      parts.push(rec);
    }
    const fullBuf = Buffer.concat(parts);
    const text = fullBuf.toString(encoding === 1252 ? 'latin1' : 'utf8');

    // 清理 HTML 标签（MOBI 内部是简化 HTML）
    this.text = text
      .replace(/<[^>]+>/g, '\n')
      .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"').replace(/&nbsp;/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    this.encoding = encoding;
    this.totalLines = (this.text.match(/\n/g) || []).length + 1;
    return this;
  }

  async close() { /* 无外部资源 */ }

  getDocumentInfo() {
    return { format: 'mobi', totalLabel: 'chars', total: this.text.length, totalLines: this.totalLines };
  }

  getToc() { return []; }

  lineAt(charOffset) {
    if (!this.lineStarts) {
      this.lineStarts = [0];
      for (let i = 0; i < this.text.length; i++) {
        if (this.text[i] === '\n') this.lineStarts.push(i + 1);
      }
    }
    let lo = 0, hi = this.lineStarts.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (this.lineStarts[mid] <= charOffset) lo = mid; else hi = mid - 1; }
    return lo + 1;
  }

  async searchInDocument(query, { limit = 100 } = {}) {
    const results = [];
    const needle = String(query).toLowerCase();
    if (!needle) return results;
    const haystack = this.text.toLowerCase();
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
    const n = this.normalizeLocator(locator);
    if (!this.text.length) return 0;
    return Math.min(10000, Math.round((n.charOffset / this.text.length) * 10000));
  }

  normalizeLocator(locator) {
    const charOffset = Math.max(0, Math.min(this.text.length, Number(locator && locator.charOffset) || 0));
    return { kind: 'txt', charOffset, line: this.lineAt(charOffset) };
  }
}

module.exports = { MobiReader, palmDocDecompress };
