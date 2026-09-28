'use strict';

const fsp = require('node:fs/promises');

/**
 * MOBI 提取器（PalmDB + MOBI 头 + EXTH）。
 * 本阶段只取可靠字段：书名（MOBI fullname / EXTH 503 updated title）、作者（EXTH 100）、出版社（EXTH 101）。
 * 说明：EXTH 字段号表按 MobileRead 常见实现（100=author/101=publisher/503=updated title）；
      其余字段（ISBN/日期等）待对照真实样本后补，禁止凭猜测写死。
 * 纯 PalmDOC（TEXtREAd，无 MOBI 头）返回空字段不抛错。
 */

const EXTH_AUTHOR = 100;
const EXTH_PUBLISHER = 101;
const EXTH_UPDATED_TITLE = 503;

function decodeText(buffer, encoding) {
  // EXTH 记录按 4 字节对齐，data 尾部有补零（真实文件同样如此），必须剥掉
  return buffer
    .toString(encoding === 1252 ? 'latin1' : 'utf8')
    .replace(/[\u0000]+$/, '')
    .trim();
}

function extractMobiFromBuffer(buffer) {
  if (buffer.length < 78) throw new Error(`MOBI 头不完整：仅 ${buffer.length} 字节`);
  const type = buffer.toString('latin1', 60, 68);
  if (type === 'TEXtREAd') return { fields: {}, cover: null, info: { plainPalmdoc: true } };
  if (type !== 'BOOKMOBI') throw new Error(`未知 MOBI 类型标识：${type}`);

  const numRecords = buffer.readUInt16BE(76);
  const record0Offset = buffer.readUInt32BE(78);
  const record1Offset = numRecords > 1 ? buffer.readUInt32BE(86) : buffer.length;
  const record0 = buffer.subarray(record0Offset, record1Offset);
  if (record0.length < 16 || record0.toString('latin1', 16, 20) !== 'MOBI') {
    return { fields: {}, cover: null, info: { plainPalmdoc: true } };
  }
  const mobiHeaderLength = record0.readUInt32BE(20);
  const textEncoding = record0.readUInt32BE(28);

  const fields = {};
  // fullname 指针固定在 MOBI 头 0x54/0x58
  const fullNameOffset = record0.readUInt32BE(0x54);
  const fullNameLength = record0.readUInt32BE(0x58);
  let title = null;
  if (fullNameOffset && fullNameLength && fullNameOffset + fullNameLength <= record0.length) {
    title = decodeText(record0.subarray(fullNameOffset, fullNameOffset + fullNameLength), textEncoding);
  }

  // EXTH 存在于 MOBI 头之后（标志位 0x40，指针在 0x80）
  const exthFlags = mobiHeaderLength > 0x80 ? record0.readUInt32BE(0x80) : 0;
  if (exthFlags & 0x40) {
    const exthStart = 16 + mobiHeaderLength;
    if (record0.toString('latin1', exthStart, exthStart + 4) === 'EXTH') {
      const exthLength = record0.readUInt32BE(exthStart + 4);
      const recordCount = record0.readUInt32BE(exthStart + 8);
      let ptr = exthStart + 12;
      const exthEnd = Math.min(exthStart + exthLength, record0.length);
      for (let i = 0; i < recordCount && ptr + 8 <= exthEnd; i++) {
        const recType = record0.readUInt32BE(ptr);
        const recLength = record0.readUInt32BE(ptr + 4);
        if (recLength < 8 || ptr + recLength > exthEnd) break;
        const data = record0.subarray(ptr + 8, ptr + recLength);
        if (recType === EXTH_AUTHOR) fields.author = decodeText(data, textEncoding);
        else if (recType === EXTH_PUBLISHER) fields.publisher = decodeText(data, textEncoding);
        else if (recType === EXTH_UPDATED_TITLE) title = decodeText(data, textEncoding);
        ptr += recLength;
      }
    }
  }
  if (title) fields.title = title;

  return { fields, cover: null, info: { encoding: textEncoding, records: numRecords } };
}

async function extractMobi(filePath, { maxHeadBytes = 512 * 1024 } = {}) {
  const fh = await fsp.open(filePath, 'r');
  try {
    // 元数据全部位于文件头部（record0/fullname/EXTH），读取头部即可，不整读大文件
    const head = Buffer.alloc(maxHeadBytes);
    const { bytesRead } = await fh.read(head, 0, maxHeadBytes, 0);
    return extractMobiFromBuffer(head.subarray(0, bytesRead));
  } finally {
    await fh.close();
  }
}

module.exports = { extractMobi, extractMobiFromBuffer };
