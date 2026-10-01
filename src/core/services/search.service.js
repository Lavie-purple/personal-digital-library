'use strict';

/**
 * SearchService：两级搜索（元数据 FTS + 全文 FTS）。
 * 数据源：fts_books（书目元数据）+ fts_fulltext（EPUB/TXT 全文）。
 * PDF 全文索引在阅读器打开时异步回填（浏览器端 pdf.js 提取文本）。
 */
class SearchService {
  constructor({ db }) {
    this.db = db;
  }

  /** 元数据搜索（标题/作者/描述） */
  searchBooks(query, { limit = 30 } = {}) {
    if (!query || !query.trim()) return [];
    const safe = query.trim().replace(/["'*()]/g, ' ');
    return this.db.prepare(`
      SELECT b.id, b.title, b.author, b.cover_path, b.reading_status,
             COALESCE(rp.progress, 0) AS progress,
             snippet(fts_books, 2, '<mark>', '</mark>', '…', 12) AS snippet
      FROM fts_books
      JOIN book b ON b.id = fts_books.book_id
      LEFT JOIN reading_progress rp ON rp.book_id = b.id
      WHERE fts_books MATCH ?
      ORDER BY rank
      LIMIT ?
    `).all(safe, limit);
  }

  /** 全文搜索（EPUB/TXT 正文） */
  searchFullText(query, { limit = 20 } = {}) {
    if (!query || !query.trim()) return [];
    const safe = query.trim().replace(/["'*()]/g, ' ');
    try {
      return this.db.prepare(`
        SELECT book_id, file_id,
               snippet(fts_fulltext, 2, '<mark>', '</mark>', '…', 18) AS snippet
        FROM fts_fulltext
        WHERE fts_fulltext MATCH ?
        ORDER BY rank
        LIMIT ?
      `).all(safe, limit);
    } catch { return []; }
  }

  /** 综合搜索：先元数据，再全文，去重后返回 */
  search(query, { limit = 30 } = {}) {
    const bookHits = this.searchBooks(query, { limit });
    const bookIds = new Set(bookHits.map(h => h.id));
    const textHits = this.searchFullText(query, { limit: 20 })
      .filter(h => !bookIds.has(h.book_id));
    return { bookHits, textHits };
  }

  /** 索引一本 EPUB/TXT 的全文（import 时调用） */
  indexFile(bookId, fileId, text) {
    if (!text || !text.trim()) return;
    // 先删旧索引（幂等）
    this.db.prepare('DELETE FROM fts_fulltext WHERE file_id = ?').run(fileId);
    this.db.prepare(
      'INSERT INTO fts_fulltext (book_id, file_id, content) VALUES (?, ?, ?)'
    ).run(bookId, fileId, text);
  }

  /** 更新书的元数据索引（标题/作者/描述变更时调用） */
  reindexBook(bookId) {
    this.db.prepare('DELETE FROM fts_books WHERE book_id = ?').run(bookId);
    const book = this.db.prepare('SELECT id, title, author, description FROM book WHERE id = ?').get(bookId);
    if (book) {
      this.db.prepare(
        'INSERT INTO fts_books (book_id, title, author, description) VALUES (?, ?, ?, ?)'
      ).run(book.id, book.title, book.author || '', book.description || '');
    }
  }

  /** 批量回填 EPUB/TXT 全文索引（已有书但未索引的） */
  backfillFullText(libraryIndex) {
    // 找到 fts_fulltext 中没有的 EPUB/TXT 文件
    const missing = this.db.prepare(`
      SELECT bf.id AS file_id, bf.book_id, bf.path, bf.format
      FROM book_file bf
      LEFT JOIN fts_fulltext ft ON ft.file_id = bf.id
      WHERE bf.format IN ('epub', 'txt') AND bf.status = 'AVAILABLE'
        AND ft.file_id IS NULL
    `).all();
    return missing; // 由调用方异步提取文本并调用 indexFile
  }
}

module.exports = SearchService;
