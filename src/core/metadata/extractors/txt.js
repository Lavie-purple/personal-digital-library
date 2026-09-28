'use strict';

const fsp = require('node:fs/promises');
const { decodeTextBuffer } = require('../../util/text-decode');

/**
 * TXT 提取器：不做书名/作者臆测（来源交给文件名解析），只做编码探测与体积信息。
 * 编码探测逻辑与 TXT 阅读器共用 decodeTextBuffer（单口径）。
 */
async function extractTxt(filePath) {
  const buffer = await fsp.readFile(filePath);
  const { text, encoding } = decodeTextBuffer(buffer);
  return { fields: {}, cover: null, info: { encoding, bytes: buffer.length, textLength: text.length } };
}

module.exports = { extractTxt };
