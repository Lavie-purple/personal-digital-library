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

test('cjkMatchQuery：所有词都是 FTS5 短语字面量（特殊字符不再成为查询语法）', () => {
  assert.equal(cjkMatchQuery('心理学'), '"心 理 学"');
  assert.equal(cjkMatchQuery('SYSCHK4'), '"SYSCHK4"');
  assert.equal(cjkMatchQuery('心理学 SYSCHK4'), '"心 理 学" "SYSCHK4"');
  assert.equal(cjkMatchQuery('a:b'), '"a:b"');
  assert.equal(cjkMatchQuery('hello-world'), '"hello-world"');
  assert.equal(cjkMatchQuery('NOT OR AND'), '"NOT" "OR" "AND"');
  assert.equal(cjkMatchQuery('say "hi"'), '"say" """hi"""');
  assert.equal(cjkMatchQuery(''), '');
  assert.equal(cjkMatchQuery('   '), '');
});

test('搜索特殊字符不再让 FTS 抛语法错误（- : ( ) 引号 OR/AND/NOT 全部安全）', () => {
  const Database = require('better-sqlite3');
  const SearchService = require('../src/core/services/search.service');
  const { runMigrations } = require('../src/core/db/migrations');
  const db = new Database(':memory:');
  runMigrations(db);
  db.prepare("INSERT INTO book (id, title, author, description) VALUES (1, 'Python 入门 2024-01', '作者甲', '含 a:b 与 hello-world')").run();
  const svc = new SearchService({ db });
  svc.reindexBook(1);
  const queries = ['a:b', 'hello-world', 'NOT', 'OR', 'AND', '(', ')', '-', '"', '*', 'foo OR bar', '测试 OR', '2024-01', 'Python 入门'];
  for (const q of queries) {
    assert.doesNotThrow(() => {
      const r = svc.search(q, { limit: 5 });
      assert.ok(Array.isArray(r.bookHits) && Array.isArray(r.textHits));
    }, `查询 ${JSON.stringify(q)} 不得抛错`);
  }
  assert.equal(svc.searchBooks('hello-world').length, 1, '连字符词按短语匹配（hello world）');
  assert.equal(svc.searchBooks('2024-01').length, 1, '带连字符的日期能搜到');
  assert.equal(svc.searchBooks('a:b').length, 1, '带冒号的词走 LIKE 兜底命中');
  assert.equal(svc.searchBooks('---').length, 0, '纯符号查询返回空而不是抛错');
  db.close();
});

test('searchFullText 失败不再静默吞：写日志并返回空数组', () => {
  const SearchService = require('../src/core/services/search.service');
  const svc = new SearchService({ db: { prepare() { throw new Error('fts broken'); } } });
  const logs = [];
  const orig = console.error;
  console.error = (...args) => { logs.push(args.map(String).join(' ')); };
  try {
    const r = svc.searchFullText('心理学');
    assert.deepEqual(r, []);
  } finally {
    console.error = orig;
  }
  assert.ok(logs.some((l) => l.includes('[search] 全文搜索失败') && l.includes('fts broken')));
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
