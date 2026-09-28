'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');

/**
 * 流式计算文件 sha256（大文件不整读进内存）。
 * 返回 Promise<string>，64 位小写十六进制。
 */
function hashFile(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

module.exports = { hashFile };
