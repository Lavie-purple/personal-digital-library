'use strict';

/**
 * SearchService：两级搜索（元数据 FTS + 全文 FTS）。
 * 数据源：fts_books（书目元数据）+ fts_fulltext（EPUB/TXT 全文）。
 * PDF 全文索引在阅读器打开时异步回填（浏览器端 pdf.js 提取文本）。
 *
 * CJK 口径（SPEC v1.13，系统测试抓出的缺陷修复）：
 *   FTS5 unicode61 把连续中文当整段 token → 中文部分词检索从未生效。
 *   索引侧：内容经 cjkSpaced 把 CJK 字间插空格；查询侧：cjkMatchQuery 同变换 + 短语包裹。
 *   元数据搜索另加 LIKE 兜底（title/author 子串，2 万本量级 <10ms，红线 300ms）。
 */

const { cjkSpaced, cjkMatchQuery } = require('../util/cjk');

class SearchService {
  constructor({ db }) {
    this.db = db;
  }

  /** 元数据搜索：FTS（精确/整段）∪ LIKE（中文子串兜底），按 id 去重 */
  searchBooks(query, { limit = 30 } = {}) {
    if (!query || !String(query).trim()) return [];
    const raw = String(query).trim();
    const match = cjkMatchQuery(raw);
    const like = `%${raw.replace(/[\\%_]/g, (c) => '\\' + c)}%`;
    if (!match) {
      // 纯符号查询（如仅 "-" / 引号）：FTS 无法表达，只走 LIKE 兜底，不抛语法错误
      return this.db.prepare(`
        SELECT b.id, b.title, b.author, b.cover_path, b.reading_status,
               COALESCE(rp.progress, 0) AS progress,
               NULL AS snippet,
               1 AS _like
        FROM book b
        LEFT JOIN reading_progress rp ON rp.book_id = b.id
        WHERE b.title LIKE ? ESCAPE '\\' OR b.author LIKE ? ESCAPE '\\' OR b.description LIKE ? ESCAPE '\\'
        LIMIT ?
      `).all(like, like, like, limit);
    }
    const rows = this.db.prepare(`
      SELECT b.id, b.title, b.author, b.cover_path, b.reading_status,
             COALESCE(rp.progress, 0) AS progress,
             snippet(fts_books, 2, '<mark>', '</mark>', '…', 12) AS snippet,
             0 AS _like
      FROM fts_books
      JOIN book b ON b.id = fts_books.book_id
      LEFT JOIN reading_progress rp ON rp.book_id = b.id
      WHERE fts_books MATCH ?
      UNION ALL
      SELECT b.id, b.title, b.author, b.cover_path, b.reading_status,
             COALESCE(rp.progress, 0) AS progress,
             NULL AS snippet,
             1 AS _like
      FROM book b
      LEFT JOIN reading_progress rp ON rp.book_id = b.id
      WHERE (b.title LIKE ? ESCAPE '\\' OR b.author LIKE ? ESCAPE '\\' OR b.description LIKE ? ESCAPE '\\')
        AND b.id NOT IN (SELECT book_id FROM fts_books WHERE fts_books MATCH ?)
      LIMIT ?
    `).all(match, like, like, like, match, limit);
    return rows;
  }

  /** 全文搜索（EPUB/TXT 正文） */
  searchFullText(query, { limit = 20 } = {}) {
    if (!query || !String(query).trim()) return [];
    const match = cjkMatchQuery(String(query).trim());
    if (!match) return [];
    try {
      return this.db.prepare(`
        SELECT fts_fulltext.book_id, fts_fulltext.file_id, b.title,
               snippet(fts_fulltext, 2, '<mark>', '</mark>', '…', 18) AS snippet
        FROM fts_fulltext
        JOIN book b ON b.id = fts_fulltext.book_id
        WHERE fts_fulltext MATCH ?
        ORDER BY rank
        LIMIT ?
      `).all(match, limit);
    } catch (err) {
      // 不静默吞：保留日志便于定位（查询侧已全词转义，正常输入不应走到这里）
      console.error('[search] 全文搜索失败:', (err && err.message) || String(err));
      return [];
    }
  }

  /** 综合搜索：先元数据，再全文，去重后返回 */
  search(query, { limit = 30 } = {}) {
    const bookHits = this.searchBooks(query, { limit });
    const bookIds = new Set(bookHits.map(h => h.id));
    const textHits = this.searchFullText(query, { limit: 20 })
      .filter(h => !bookIds.has(h.book_id));
    return { bookHits, textHits };
  }

  /** 索引一本 EPUB/TXT 的全文（import/回填时调用；CJK 空格化） */
  indexFile(bookId, fileId, text) {
    if (!text || !text.trim()) return;
    // 先删旧索引（幂等）
    this.db.prepare('DELETE FROM fts_fulltext WHERE file_id = ?').run(fileId);
    this.db.prepare(
      'INSERT INTO fts_fulltext (book_id, file_id, content) VALUES (?, ?, ?)'
    ).run(bookId, fileId, cjkSpaced(text));
  }

  /** 更新书的元数据索引（标题/作者/描述变更时调用；CJK 空格化） */
  reindexBook(bookId) {
    this.db.prepare('DELETE FROM fts_books WHERE book_id = ?').run(bookId);
    const book = this.db.prepare('SELECT id, title, author, description FROM book WHERE id = ?').get(bookId);
    if (book) {
      this.db.prepare(
        'INSERT INTO fts_books (book_id, title, author, description) VALUES (?, ?, ?, ?)'
      ).run(book.id, cjkSpaced(book.title || ''), cjkSpaced(book.author || ''), cjkSpaced(book.description || ''));
    }
  }

  /** 批量回填 EPUB/TXT 全文索引（已有书但未索引的） */
  backfillFullText(libraryIndex) {
    // fts_fulltext 是 FTS5 虚表，file_id 无索引；LEFT JOIN 会退化成 O(n²) 全表配对（2 万档压测卡死）。
    // 口径：可用文件与已索引 file_id 各取一次，在内存里做差集（万级内存可忽略）。
    const available = this.db.prepare(`
      SELECT bf.id AS file_id, bf.book_id, bf.path, bf.format
      FROM book_file bf
      WHERE bf.format IN ('epub', 'txt') AND bf.status = 'AVAILABLE'
    `).all();
    if (!available.length) return [];
    const indexed = new Set(
      this.db.prepare('SELECT DISTINCT file_id FROM fts_fulltext WHERE file_id IS NOT NULL').all().map((r) => r.file_id)
    );
    return available.filter((r) => !indexed.has(r.file_id)); // 由调用方异步提取文本并调用 indexFile
  }
}

module.exports = SearchService;
