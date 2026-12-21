'use strict';

/** 数据库滚动备份：快照可用、间隔跳过、只留 N 份、失败不抛。 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { createDbBackup, runRollingBackup, listBackups } = require('../src/core/util/db-backup');

function makeDb(dir) {
  const db = new Database(path.join(dir, 'library.db'));
  db.pragma('journal_mode = WAL');
  db.exec('CREATE TABLE book (id INTEGER PRIMARY KEY, title TEXT)');
  db.prepare("INSERT INTO book (title) VALUES ('三体')").run();
  return db;
}

test('备份快照可独立打开且含数据，源库继续可写', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pdl-bk-'));
  const db = makeDb(root);
  try {
    const backupsDir = path.join(root, 'backups');
    const r = await createDbBackup(db, { dir: backupsDir, now: new Date(2026, 11, 21, 10, 0, 0) });
    assert.ok(fs.existsSync(r.file), '备份文件应存在');
    assert.match(path.basename(r.file), /^library-20261221-100000\.db$/);

    // 只把备份文件复制到另一目录（不带 -wal/-shm）单独打开，必须能读出数据
    const solo = path.join(root, 'solo.db');
    fs.copyFileSync(r.file, solo);
    const bk = new Database(solo, { readonly: true });
    assert.equal(bk.prepare('SELECT title FROM book').get().title, '三体');
    assert.equal(bk.pragma('journal_mode', { simple: true }).toLowerCase(), 'delete', '快照必须转 DELETE 日志模式');
    bk.close();

    // 源库仍可正常写入
    db.prepare("INSERT INTO book (title) VALUES ('黑暗森林')").run();
    assert.equal(db.prepare('SELECT COUNT(*) n FROM book').get().n, 2);
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('滚动清理：只保留最近 maxFiles 份，最旧的被删', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pdl-bk-'));
  const db = makeDb(root);
  try {
    const dir = path.join(root, 'backups');
    for (let i = 0; i < 4; i += 1) {
      await createDbBackup(db, { dir, maxFiles: 2, now: new Date(2026, 11, 21, 10 + i, 0, 0) });
    }
    const names = listBackups(dir).map((x) => x.name);
    assert.equal(names.length, 2, `应只剩 2 份，实际 ${names.length}`);
    assert.equal(names[0], 'library-20261221-130000.db', '最新一份在前');
    assert.equal(names[1], 'library-20261221-120000.db');
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('启动备份：间隔内跳过、超过间隔补一份', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pdl-bk-'));
  const db = makeDb(root);
  try {
    const dir = path.join(root, 'backups');
    const first = await runRollingBackup(db, { dir, now: new Date(2026, 11, 21, 10, 0, 0) });
    assert.equal(first.ok, true);
    assert.ok(first.file && !first.skipped, '首次应真的备份');

    const soon = await runRollingBackup(db, { dir, now: new Date(2026, 11, 21, 12, 0, 0) });
    assert.equal(soon.skipped, true, '2 小时后的启动应跳过（< 6h）');
    assert.equal(listBackups(dir).length, 1);

    const later = await runRollingBackup(db, { dir, now: new Date(2026, 11, 21, 17, 0, 0) });
    assert.equal(later.skipped, undefined);
    assert.equal(listBackups(dir).length, 2, '超过 6 小时应再备份一份');
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('失败不抛：目录不可用 / 缺 db 时返回 ok=false 并记日志', async () => {
  const warnings = [];
  const logger = { warn: (msg, meta) => warnings.push({ msg, meta }) };
  const r1 = await runRollingBackup(null, { dir: '/tmp/x', logger });
  assert.equal(r1.ok, false);
  assert.match(r1.error, /数据库/);
  // 用同名文件冒充目录，让 mkdir 失败
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pdl-bk-'));
  const db = makeDb(root);
  try {
    const blocked = path.join(root, 'not-a-dir');
    fs.writeFileSync(blocked, 'x');
    const r2 = await runRollingBackup(db, { dir: blocked, logger });
    assert.equal(r2.ok, false, '目录创建失败不得抛出');
    assert.equal(warnings.length, 2, '失败必须留日志');
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
