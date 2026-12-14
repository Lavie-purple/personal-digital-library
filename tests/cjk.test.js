'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { cjkSpaced, cjkMatchQuery } = require('../src/core/util/cjk');

test('cjkSpaced：CJK 字间与边界插空格，ASCII 不动', () => {
  assert.equal(cjkSpaced('心理学掌控世界'), '心 理 学 掌 控 世 界');
  assert.equal(cjkSpaced('标记词SYSCHK4 与'), '标 记 词 SYSCHK4 与');
  assert.equal(cjkSpaced('plain ascii'), 'plain ascii');
  assert.equal(cjkSpaced(''), '');
  assert.equal(cjkSpaced(null), 'null'.slice(0, 0) || '');
});

test('cjkMatchQuery：CJK 词变短语，ASCII 原样，多词 AND', () => {
  assert.equal(cjkMatchQuery('心理学'), '"心 理 学"');
  assert.equal(cjkMatchQuery('SYSCHK4'), 'SYSCHK4');
  assert.equal(cjkMatchQuery('心理学 SYSCHK4'), '"心 理 学" SYSCHK4');
  assert.equal(cjkMatchQuery(''), '');
});

test('CJK 搜索端到端：unicode61 下中文部分词从未生效 → 现在命中（红绿证据）', async () => {
  const Database = require('better-sqlite3');
  const SearchService = require('../src/core/services/search.service');
  const { runMigrations } = require('../src/core/db/migrations');
  const db = new Database(':memory:');
  runMigrations(db);
  db.prepare("INSERT INTO book (id, title, author) VALUES (1, '心理学掌控世界', '金圣荣')").run();
  db.prepare('INSERT INTO fts_fulltext (book_id, file_id, content) VALUES (1, 1, cjk_space(?))')
    .run('心智模型决定你看世界的滤镜 心理学入门');
  const svc = new SearchService({ db });
  assert.equal(svc.searchBooks('心理学').length, 1, '中文部分词必须命中（修复前为 0）');
  assert.equal(svc.searchBooks('心理学掌控世界').length, 1);
  assert.equal(svc.searchBooks('金圣荣').length, 1);
  assert.equal(svc.searchBooks('不存在词ZZZ').length, 0);
  assert.equal(svc.searchFullText('滤镜').length, 1, '全文中文部分词必须命中');
  const hit = svc.searchFullText('滤镜')[0];
  assert.equal(hit.title, '心理学掌控世界', '全文命中必须带书名（JOIN book）');
  db.close();
});
