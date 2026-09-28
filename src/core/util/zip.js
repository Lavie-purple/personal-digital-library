'use strict';

const zlib = require('node:zlib');

/**
 * 最小 ZIP 读写器（EPUB 解包与测试夹具构造用）。
 * 读：EOCD → 中央目录 → 本地头定位数据（STORED / DEFLATE）。
 * 写：仅 STORED（无压缩）——夹具足够；真实 EPUB 压缩内容读取走 deflate 分支。
 * 刻意不引第三方 zip 依赖：EPUB 是本产品的一等公民，解包逻辑必须完全可审计。
 */

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;

function crc32(buffer) {
  if (!crc32.table) {
    crc32.table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crc32.table[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) crc = crc32.table[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * 解析 ZIP 中央目录，返回条目列表（按文件顺序）。
 * @returns {Array<{name: string, method: number, compressedSize: number, size: number, crc: number, localOffset: number}>}
 */
function listEntries(buffer) {
  // 从尾部向前找 EOCD（容忍注释存在）
  let eocd = -1;
  const minPos = Math.max(0, buffer.length - 65557);
  for (let i = buffer.length - 22; i >= minPos; i--) {
    if (buffer.readUInt32LE(i) === EOCD_SIG) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('ZIP 解析失败：找不到 EOCD（不是有效 zip 或已截断）');
  const count = buffer.readUInt16LE(eocd + 10);
  let ptr = buffer.readUInt32LE(eocd + 16);
  const entries = [];
  for (let i = 0; i < count; i++) {
    if (buffer.readUInt32LE(ptr) !== CD_SIG) throw new Error(`ZIP 解析失败：中央目录条目 ${i} 签名错误`);
    const method = buffer.readUInt16LE(ptr + 10);
    const crc = buffer.readUInt32LE(ptr + 16);
    const compressedSize = buffer.readUInt32LE(ptr + 20);
    const size = buffer.readUInt32LE(ptr + 24);
    const nameLen = buffer.readUInt16LE(ptr + 28);
    const extraLen = buffer.readUInt16LE(ptr + 30);
    const commentLen = buffer.readUInt16LE(ptr + 32);
    const localOffset = buffer.readUInt32LE(ptr + 42);
    const name = buffer.toString('utf8', ptr + 46, ptr + 46 + nameLen);
    entries.push({ name, method, compressedSize, size, crc, localOffset });
    ptr += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function readEntry(buffer, entry) {
  const lfh = entry.localOffset;
  if (buffer.readUInt32LE(lfh) !== LFH_SIG) throw new Error(`ZIP 解析失败：本地头签名错误（${entry.name}）`);
  const nameLen = buffer.readUInt16LE(lfh + 26);
  const extraLen = buffer.readUInt16LE(lfh + 28);
  const dataStart = lfh + 30 + nameLen + extraLen;
  const raw = buffer.subarray(dataStart, dataStart + entry.compressedSize);
  if (entry.method === 0) return Buffer.from(raw);
  if (entry.method === 8) return Buffer.from(zlib.inflateRawSync(raw));
  throw new Error(`ZIP 解析失败：不支持的压缩方法 ${entry.method}（${entry.name}）`);
}

/**
 * 读取 zip 内单个文件内容。
 * @param {Buffer} buffer
 * @param {string} name 条目名（区分大小写，EPUB 规范如此）
 */
function readZipEntry(buffer, name) {
  const entry = listEntries(buffer).find((e) => e.name === name);
  if (!entry) throw new Error(`ZIP 中不存在条目：${name}`);
  return readEntry(buffer, entry);
}

/** 枚举 zip 内全部条目名（不解压）。 */
function listZipEntryNames(buffer) {
  return listEntries(buffer).map((e) => e.name);
}

/**
 * 构造 STORED zip（测试夹具）。entries: [{ name: string, data: Buffer|string }]
 */
function buildZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const dataBuf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
    const crc = crc32(dataBuf);
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(LFH_SIG, 0);
    lfh.writeUInt16LE(20, 4); // version needed
    lfh.writeUInt16LE(0x0800, 6); // UTF-8 名称
    lfh.writeUInt16LE(0, 8); // method = STORED
    lfh.writeUInt16LE(0, 10); // time
    lfh.writeUInt16LE(0x21, 12); // date（固定值，保证产物确定性）
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(dataBuf.length, 18);
    lfh.writeUInt32LE(dataBuf.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);
    localParts.push(lfh, nameBuf, dataBuf);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(CD_SIG, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(0x0800, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(0, 10);
    cd.writeUInt16LE(0x21, 12);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(dataBuf.length, 20);
    cd.writeUInt32LE(dataBuf.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);
    centralParts.push(cd, nameBuf);

    offset += 30 + nameBuf.length + dataBuf.length;
  }
  const centralStart = offset;
  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIG, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(centralStart, 16);
  return Buffer.concat([...localParts, centralBuf, eocd]);
}

module.exports = { listZipEntryNames, readZipEntry, listEntries, readEntry, buildZip, crc32 };
