'use strict';

/**
 * 数据库滚动备份（本地数据保护）。
 *
 * 设计约束
 * - 与 app-log 同一套路：纯 Node、失败只上报不抛（备份是旁路，绝不能挡住启动）。
 * - 每次启动最多一份：距最近一份不足 minIntervalMs 时跳过，避免反复开关应用刷满目录。
 * - 快照走 better-sqlite3 的在线 backup API（一致性快照），并转 DELETE 日志模式，
 *   使单文件脱离 -wal/-shm 也能单独打开（与 createBackup 的 zip 同一口径）。
 * - 只保留最近 maxFiles 份，最旧的自动清理。
 */

const fs = require('node:fs');
const path = require('node:path');

const DEFAULTS = {
  dirName: 'backups',
  prefix: 'library',
  maxFiles: 5,
  minIntervalMs: 6 * 60 * 60 * 1000, // 6 小时
};

const pad2 = (n) => String(n).padStart(2, '0');

/** 本地时间戳 YYYYMMDD-HHMMSS（文件名按字典序即时间序）。 */
function stampOf(now = new Date()) {
  return `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}`;
}

function parseStamp(name, prefix) {
  const m = new RegExp(`^${prefix}-(\\d{4})(\\d{2})(\\d{2})-(\\d{2})(\\d{2})(\\d{2})\\.db$`).exec(name);
  if (!m) return null;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])).getTime();
}

/** 列出现有备份，新→旧。目录不存在返回空数组。 */
function listBackups(dir, prefix = DEFAULTS.prefix) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .map((name) => ({ name, at: parseStamp(name, prefix) }))
    .filter((x) => x.at != null)
    .sort((a, b) => b.at - a.at || b.name.localeCompare(a.name))
    .map((x) => ({ name: x.name, file: path.join(dir, x.name), at: x.at }));
}

/** 只保留最新 keep 份，返回被删除的路径列表（不抛错）。 */
function pruneBackups(dir, { keep = DEFAULTS.maxFiles, prefix = DEFAULTS.prefix } = {}) {
  const list = listBackups(dir, prefix);
  const removed = [];
  for (const item of list.slice(Math.max(1, keep))) {
    try {
      fs.unlinkSync(item.file);
      removed.push(item.file);
    } catch {
      // 删不掉就留到下次，不阻断
    }
  }
  return removed;
}

/** 立即做一份一致性快照 → 转 DELETE 日志模式 → 清理旧份。失败会抛（调用方决定是否吞）。 */
async function createDbBackup(db, { dir, prefix = DEFAULTS.prefix, maxFiles = DEFAULTS.maxFiles, now = new Date() } = {}) {
  if (!dir) throw new Error('createDbBackup 需要 dir');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${prefix}-${stampOf(now)}.db`);
  await db.backup(file);
  // 转 DELETE 日志模式：WAL 头的单文件缺 -wal/-shm 时可能打不开（与 services.createBackup 同口径）
  const Database = require('better-sqlite3');
  let bk = null;
  try {
    bk = new Database(file);
    bk.pragma('journal_mode = DELETE');
  } finally {
    if (bk) bk.close();
  }
  const pruned = pruneBackups(dir, { keep: maxFiles, prefix });
  return { file, pruned };
}

/**
 * 启动时调用：距最近一份不足 minIntervalMs 则跳过；任何失败都不抛。
 * @returns {Promise<{ok:boolean, skipped?:boolean, file?:string, pruned?:string[], error?:string}>}
 */
async function runRollingBackup(db, {
  dir,
  prefix = DEFAULTS.prefix,
  maxFiles = DEFAULTS.maxFiles,
  minIntervalMs = DEFAULTS.minIntervalMs,
  now = new Date(),
  logger = null,
} = {}) {
  try {
    if (!db || typeof db.backup !== 'function') throw new Error('缺少可备份的数据库连接');
    if (!dir) throw new Error('缺少备份目录');
    const newest = listBackups(dir, prefix)[0];
    if (newest && now.getTime() - newest.at < minIntervalMs) {
      return { ok: true, skipped: true, file: newest.file };
    }
    const result = await createDbBackup(db, { dir, prefix, maxFiles, now });
    return { ok: true, ...result };
  } catch (err) {
    const message = (err && err.message) || String(err);
    if (logger && typeof logger.warn === 'function') logger.warn('数据库自动备份失败', { dir, error: message });
    return { ok: false, error: message };
  }
}

module.exports = { createDbBackup, runRollingBackup, listBackups, pruneBackups, stampOf, DEFAULTS };
