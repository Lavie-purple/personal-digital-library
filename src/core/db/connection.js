'use strict';

const path = require('node:path');
const fs = require('node:fs');
const Database = require('better-sqlite3');
const { runMigrations, CURRENT_SCHEMA_VERSION } = require('./migrations');
const { cjkSpaced } = require('../util/cjk');

/**
 * 打开（并按需迁移）图书馆数据库。
 * SQLite 策略见 docs/architecture.md：WAL + 外键 + busy_timeout，单写连接跑在主进程。
 * 注册 cjk_space UDF：FTS 触发器用它把 CJK 字间插空格（v7 全文检索修复，触发器内无法跑 JS 变换）。
 * @param {string} filePath 数据库文件路径
 * @returns {{ db: import('better-sqlite3').Database, appliedMigrations: number[] }}
 */
function openDatabase(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const db = new Database(filePath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  db.function('cjk_space', (t) => cjkSpaced(t));
  let appliedMigrations;
  try {
    appliedMigrations = runMigrations(db);
  } catch (err) {
    // 迁移失败（如版本高于程序支持）必须释放连接，否则 WAL 文件被锁、库无法删除/替换
    try {
      db.close();
    } catch {
      // 关闭失败不再掩盖真正的迁移错误
    }
    throw err;
  }
  return { db, appliedMigrations };
}

module.exports = { openDatabase, CURRENT_SCHEMA_VERSION };
