'use strict';

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const { makeTempWorkspace } = require('./helpers');
const { openDatabase, CURRENT_SCHEMA_VERSION } = require('../src/core/db/connection');

const EXPECTED_TABLES = [
  'schema_version',
  'book',
  'book_file',
  'meta_field_source',
  'category',
  'tag',
  'book_tag',
  'shelf',
  'book_shelf',
  'reading_progress',
  'reading_session',
  'annotation',
  'operation_journal',
  'scan_checkpoint',
  'kv',
];

test('全新库：v1 一次应用、登记版本、建齐全部表', async () => {
  const ws = await makeTempWorkspace();
  try {
    assert.deepEqual(ws.appliedMigrations, [1]);
    assert.equal(
      ws.db.prepare('SELECT MAX(version) AS v FROM schema_version').get().v,
      CURRENT_SCHEMA_VERSION
    );
    const tables = ws.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((r) => r.name);
    for (const t of EXPECTED_TABLES) {
      assert.ok(tables.includes(t), `缺表：${t}`);
    }
  } finally {
    await ws.cleanup();
  }
});

test('重复打开同一库：幂等，不重复执行迁移', async () => {
  const ws = await makeTempWorkspace();
  try {
    const reopened = openDatabase(path.join(ws.root, 'library.db'));
    assert.deepEqual(reopened.appliedMigrations, []);
    reopened.db.close();
  } finally {
    await ws.cleanup();
  }
});

test('外键已启用：book_file 指向不存在的 book 被拒绝', async () => {
  const ws = await makeTempWorkspace();
  try {
    assert.throws(() => {
      ws.db
        .prepare("INSERT INTO book_file (book_id, path, filename, format) VALUES (99999, 'x', 'x.epub', 'epub')")
        .run();
    }, /FOREIGN KEY/);
  } finally {
    await ws.cleanup();
  }
});

test('CHECK 约束：非法 reading_status 与非法文件状态被拒绝', async () => {
  const ws = await makeTempWorkspace();
  try {
    assert.throws(() => {
      ws.db.prepare("INSERT INTO book (title, reading_status) VALUES ('x', 'DONE')").run();
    }, /CHECK/);
    const bookId = ws.db.prepare("INSERT INTO book (title) VALUES ('x') RETURNING id").get().id;
    assert.throws(() => {
      ws.db
        .prepare("INSERT INTO book_file (book_id, path, filename, format, status) VALUES (?, 'p', 'p.epub', 'epub', 'GONE')")
        .run(bookId);
    }, /CHECK/);
  } finally {
    await ws.cleanup();
  }
});

test('禁止降级：库版本高于程序支持版本时拒绝打开', async () => {
  const ws = await makeTempWorkspace();
  const dbPath = path.join(ws.root, 'library.db');
  try {
    ws.db.prepare('UPDATE schema_version SET version = 99').run();
    ws.db.close();
    assert.throws(() => openDatabase(dbPath), /禁止降级/);
  } finally {
    await ws.cleanup();
  }
});

test('系统书架已在 v1 种子：9 个，kind=system', async () => {
  const ws = await makeTempWorkspace();
  try {
    const row = ws.db.prepare("SELECT COUNT(*) AS n FROM shelf WHERE kind = 'system'").get();
    assert.equal(row.n, 9);
  } finally {
    await ws.cleanup();
  }
});
