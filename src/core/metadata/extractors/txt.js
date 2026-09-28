'use strict';

const fsp = require('node:fs/promises');

/**
 * TXT 提取器：不做书名/作者臆测（来源交给文件名解析），只做编码探测与体积信息。
 */
async function extractTxt(filePath) {
  const buffer = await fsp.readFile(filePath);
  let encoding = 'utf-8';
  let text = buffer.toString('utf8');
  const replacementChars = (text.match(/\uFFFD/g) || []).length;
  if (replacementChars / Math.max(1, text.length) > 0.01) {
    try {
      text = new TextDecoder('gbk').decode(buffer);
      encoding = 'gbk';
    } catch {
      // ICU 缺失时保持 utf-8 判定，不中断导入
    }
  }
  return { fields: {}, cover: null, info: { encoding, bytes: buffer.length } };
}

module.exports = { extractTxt };
