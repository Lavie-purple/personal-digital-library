'use strict';

const test = require('node:test');
const assert = require('node:assert');
const Database = require('better-sqlite3');
const SearchService = require('../src/core/services/search.service');
const { runMigrations } = require('../src/core/db/migrations');

function setup() {
  const db = new Database(':memory:');
  runMigrations(db);
  return db;
}

test('backfillFullText：只返回未索引的 AVAILABLE EPUB/TXT（排除 pdf/duplicate/error）', () => {
  const db = setup();
  db.prepare("INSERT INTO book (id, title) VALUES (1, 'A')").run();
  const ins = db.prepare("INSERT INTO book_file (id, book_id, path, filename, format, status) VALUES (?, 1, ?, ?, ?, ?)");
  ins.run(1, '/a.epub', 'a.epub', 'epub', 'AVAILABLE');
  ins.run(2, '/b.txt', 'b.txt', 'txt', 'AVAILABLE');
  ins.run(3, '/c.epub', 'c.epub', 'epub', 'AVAILABLE');
  ins.run(4, '/d.pdf', 'd.pdf', 'pdf', 'AVAILABLE');
  ins.run(5, '/e.epub', 'e.epub', 'epub', 'DUPLICATE');
  ins.run(6, '/f.txt', 'f.txt', 'txt', 'ERROR');
  const svc = new SearchService({ db });
  svc.indexFile(1, 2, '已有全文');
  const missing = svc.backfillFullText();
  assert.deepEqual(missing.map((r) => r.file_id), [1, 3]);
  assert.equal(missing[0].book_id, 1);
  assert.equal(missing[0].format, 'epub');
  svc.indexFile(1, 1, '正文一');
  svc.indexFile(1, 3, '正文三');
  assert.deepEqual(svc.backfillFullText(), []);
  db.close();
});

test('backfillFullText：大规模查缺为线性（4000 文件 × 4000 已索引不得退化成 O(n²)）', () => {
  const db = setup();
  db.prepare("INSERT INTO book (id, title) VALUES (1, 'Bulk')").run();
  const insFile = db.prepare("INSERT INTO book_file (id, book_id, path, filename, format, status) VALUES (?, 1, ?, ?, 'txt', 'AVAILABLE')");
  const insFts = db.prepare('INSERT INTO fts_fulltext (book_id, file_id, content) VALUES (1, ?, ?)');
  const N = 4000;
  db.transaction(() => {
    for (let i = 1; i <= N; i++) {
      insFile.run(i, `/f${i}.txt`, `f${i}.txt`);
      insFts.run(i, 'text');
    }
  })();
  const svc = new SearchService({ db });
  const t0 = Date.now();
  const missing = svc.backfillFullText();
  const elapsed = Date.now() - t0;
  assert.equal(missing.length, 0);
  assert.ok(elapsed < 500, `查缺耗时 ${elapsed}ms 超过 500ms（疑似虚表 JOIN 退化）`);
  db.close();
});
