'use strict';

const { extractTxt } = require('./extractors/txt');
const { extractEpub } = require('./extractors/epub');
const { extractMobi } = require('./extractors/mobi');
const { extractPdf } = require('./extractors/pdf');

/**
 * 元数据提取统一分发（SPEC §12 Metadata Extraction）。
 * 契约：**永不抛出**——损坏/不支持的文件返回空字段 + error 注记，由 ImportService 走 ERROR 状态，
 * 绝不让单个坏文件中断整库扫描（SPEC §21 失败分支②）。
 */
async function extractMetadata(filePath, format) {
  try {
    switch (format) {
      case 'txt':
        return await extractTxt(filePath);
      case 'epub':
        return await extractEpub(filePath);
      case 'mobi':
        return await extractMobi(filePath);
      case 'pdf':
        return await extractPdf(filePath);
      default:
        return { fields: {}, cover: null, info: {}, error: `未知格式：${format}` };
    }
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    return { fields: {}, cover: null, info: {}, error: message };
  }
}

module.exports = { extractMetadata };
