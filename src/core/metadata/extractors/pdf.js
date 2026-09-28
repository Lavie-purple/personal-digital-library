'use strict';

const fsp = require('node:fs/promises');

/**
 * PDF 提取器：pdf.js（legacy build，Node 环境）读取 Info 字典。
 * 只取 Title/Author/Subject；页数记入 info（页数字段口径 = PDF 物理页数）。
 */
async function extractPdf(filePath) {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const data = new Uint8Array(await fsp.readFile(filePath));
  const doc = await getDocument({
    data,
    verbosity: 0,
    isEvalSupported: false,
    useSystemFonts: false,
  }).promise;
  try {
    const { info } = await doc.getMetadata();
    const fields = {};
    if (info && info.Title) fields.title = String(info.Title);
    if (info && info.Author) fields.author = String(info.Author);
    if (info && info.Subject) fields.description = String(info.Subject);
    return { fields, cover: null, info: { pages: doc.numPages, pdfVersion: info ? info.PDFFormatVersion : null } };
  } finally {
    // pdfjs v6 无 doc.destroy()，退回 cleanup()；释放尽力而为，不掩盖提取结果
    try {
      if (typeof doc.destroy === 'function') await doc.destroy();
      else if (typeof doc.cleanup === 'function') doc.cleanup();
    } catch {
      // 资源释放失败不影响已取得的元数据
    }
  }
}

module.exports = { extractPdf };
