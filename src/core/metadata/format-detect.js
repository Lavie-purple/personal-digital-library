'use strict';

const fsp = require('node:fs/promises');

/**
 * 格式识别（SPEC §12 Format Detection）。
 * 第一层：扩展名（大小写不敏感）；第二层：魔数校验——扩展名支持但内容不符 = 损坏/改名文件（T-12/T-13 分界）。
 * .azw/.azw3 属后续格式扩展，本阶段只认四种。
 */

const SUPPORTED_EXTENSIONS = new Map([
  ['.pdf', 'pdf'],
  ['.epub', 'epub'],
  ['.mobi', 'mobi'],
  ['.txt', 'txt'],
]);

/** @returns {'pdf'|'epub'|'mobi'|'txt'|null} */
function detectByExtension(filename) {
  const dot = filename.lastIndexOf('.');
  if (dot < 0) return null;
  return SUPPORTED_EXTENSIONS.get(filename.slice(dot).toLowerCase()) || null;
}

/**
 * 魔数校验。txt 无魔数（恒过）；其余按头部字节判。
 * @param {Buffer} head 文件头部 ≥72 字节（不足按实有长度判）
 * @returns {boolean}
 */
function verifyMagic(head, format) {
  switch (format) {
    case 'pdf':
      return head.length >= 5 && head.toString('latin1', 0, 5) === '%PDF-';
    case 'epub':
      return head.length >= 4 && head.toString('latin1', 0, 2) === 'PK' && head[2] === 3;
    case 'mobi':
      if (head.length < 68) return false;
      return head.toString('latin1', 60, 68) === 'BOOKMOBI';
    case 'txt':
      return true;
    default:
      return false;
  }
}

/** 读取文件头部 n 字节（不存在/无权限时抛原始错误，由调用方分类）。 */
async function readHead(filePath, n = 72) {
  const fh = await fsp.open(filePath, 'r');
  try {
    const buffer = Buffer.alloc(n);
    const { bytesRead } = await fh.read(buffer, 0, n, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

module.exports = { SUPPORTED_EXTENSIONS, detectByExtension, verifyMagic, readHead };
