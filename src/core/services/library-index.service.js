'use strict';

const { normalizeText } = require('../util/normalize');

/** 可带元数据来源（meta_field_source）的书级字段 → 数据库列白名单（杜绝列名拼接注入）。 */
const META_FIELDS = {
  title: 'title',
  subtitle: 'subtitle',
  author: 'author',
  publisher: 'publisher',
  publicationDate: 'publication_date',
  language: 'language',
  isbn: 'isbn',
  description: 'description',
};

/**
 * Library Index：Book/BookFile/元数据来源/分类/标签/书架/Review 队列的唯一读写入口（SPEC §3）。
 * 铁律：source=user 的字段任何自动流程不得覆盖（setField 强制执行）。
 */
class LibraryIndexService {
  constructor({ db }) {
    this.db = db;
  }

  /**
   * 建 Book + 首个 BookFile + 进度行 + 元数据来源记录（单事务）。
   * @param {object} p
   * @param {Record<string, {value: unknown, source: string}>} p.fields 字段→{值,来源}
   * @returns {{bookId: number, fileId: number}}
   */
  createBookWithFile({ fields = {}, entry, format, hash = null, status = 'AVAILABLE', statusDetail = null, coverPath = null }) {
    const fallbackTitle = entry.filename.replace(/\.[a-z0-9]+$/i, '').trim() || '未命名';
    const title = fields.title && fields.title.value != null && fields.title.value !== '' ? fields.title.value : fallbackTitle;
    const author = fields.author ? fields.author.value : null;

    const run = this.db.transaction(() => {
      const bookResult = this.db
        .prepare(
          `INSERT INTO book (title, subtitle, author, publisher, publication_date, language, isbn, description, cover_path)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          title,
          fields.subtitle ? fields.subtitle.value : null,
          author,
          fields.publisher ? fields.publisher.value : null,
          fields.publicationDate ? fields.publicationDate.value : null,
          fields.language ? fields.language.value : null,
          fields.isbn ? fields.isbn.value : null,
          fields.description ? fields.description.value : null,
          coverPath
        );
      const bookId = Number(bookResult.lastInsertRowid);
      this.db.prepare('UPDATE book SET norm_title = ?, norm_author = ? WHERE id = ?').run(normalizeText(title), normalizeText(author), bookId);

      for (const [field, spec] of Object.entries(fields)) {
        if (spec && spec.value != null && spec.value !== '' && META_FIELDS[field]) {
          this.#upsertSource('book', bookId, field, spec.source);
        }
      }
      this.db.prepare('INSERT INTO reading_progress (book_id) VALUES (?)').run(bookId);
      const fileId = this.insertFileRow({ bookId, entry, format, hash, status, statusDetail });
      return { bookId, fileId };
    });
    return run();
  }

  /** 追加 BookFile 行（attach/重复标记共用）。返回 fileId。 */
  insertFileRow({ bookId, entry, format, hash = null, status = 'AVAILABLE', statusDetail = null }) {
    const now = new Date().toISOString();
    const result = this.db
      .prepare(
        `INSERT INTO book_file
           (book_id, path, filename, format, size, hash, file_created_at, file_modified_at, last_scanned_at, status, status_detail)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        bookId,
        entry.path,
        entry.filename,
        format,
        entry.size ?? null,
        hash,
        entry.birthtimeMs ? new Date(entry.birthtimeMs).toISOString() : null,
        entry.mtimeMs ? new Date(entry.mtimeMs).toISOString() : null,
        now,
        status,
        statusDetail
      );
    return Number(result.lastInsertRowid);
  }

  /** attachFile：把新格式挂到既有 Book（same_book 归并）。 */
  attachFile(bookId, { entry, format, hash = null }) {
    return this.insertFileRow({ bookId, entry, format, hash, status: 'AVAILABLE' });
  }

  /**
   * 写入字段值（唯一合法入口）。
   * @returns {'updated'|'kept_user'|'unchanged'}
   */
  setField(entityType, entityId, field, value, source) {
    const column = META_FIELDS[field];
    if (!column) throw new Error(`未知元数据字段：${field}`);
    const existingSource = this.db
      .prepare('SELECT source FROM meta_field_source WHERE entity_type = ? AND entity_id = ? AND field = ?')
      .get(entityType, entityId, field);
    if (existingSource && existingSource.source === 'user') return 'kept_user';

    const current = this.db.prepare(`SELECT ${column} AS v FROM book WHERE id = ?`).get(entityId);
    if (!current) throw new Error(`book 记录不存在：id=${entityId}`);
    if (current.v === value) return 'unchanged';

    const run = this.db.transaction(() => {
      this.db
        .prepare(`UPDATE book SET ${column} = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id = ?`)
        .run(value, entityId);
      if (field === 'title' || field === 'author') {
        const row = this.db.prepare('SELECT title, author FROM book WHERE id = ?').get(entityId);
        this.db.prepare('UPDATE book SET norm_title = ?, norm_author = ? WHERE id = ?').run(normalizeText(row.title), normalizeText(row.author), entityId);
      }
      this.#upsertSource(entityType, entityId, field, source);
    });
    run();
    return 'updated';
  }

  /** 导入时的元数据合并：只填空字段，永不覆盖已有值（user/import 均不动）。 */
  mergeMetadata(bookId, fields) {
    const results = {};
    for (const [field, spec] of Object.entries(fields)) {
      if (!META_FIELDS[field] || !spec || spec.value == null || spec.value === '') continue;
      const column = META_FIELDS[field];
      const current = this.db.prepare(`SELECT ${column} AS v FROM book WHERE id = ?`).get(bookId).v;
      if (current == null || current === '') {
        results[field] = this.setField('book', bookId, field, spec.value, spec.source);
      } else {
        results[field] = 'unchanged';
      }
    }
    return results;
  }

  /** Needs Review 入队（likely/possible 不自动合并，等用户确认；missing_file 用于缺失文件待重新定位——SPEC §20/§11）。 */
  enqueueReview({ existingBookId, incomingBookId = null, incomingFileId = null, matchType, score = null, detail = null }) {
    const result = this.db
      .prepare(
        'INSERT INTO review_queue (existing_book_id, incoming_book_id, incoming_file_id, match_type, score, detail) VALUES (?, ?, ?, ?, ?, ?)'
      )
      .run(
        existingBookId,
        incomingBookId,
        incomingFileId,
        matchType,
        score,
        detail == null ? null : typeof detail === 'string' ? detail : JSON.stringify(detail)
      );
    return Number(result.lastInsertRowid);
  }

  listPendingReviews() {
    return this.db
      .prepare(
        `SELECT rq.id, rq.match_type, rq.score, rq.detail,
                rq.existing_book_id, rq.incoming_book_id, rq.incoming_file_id,
                eb.title AS existing_title, eb.author AS existing_author, eb.cover_path AS existing_cover,
                ib.title AS incoming_title, ib.author AS incoming_author, ib.cover_path AS incoming_cover,
                bf.path AS incoming_path, bf.filename AS incoming_filename, bf.format AS incoming_format,
                bf.size AS incoming_size, bf.status AS incoming_status
         FROM review_queue rq
         JOIN book eb ON eb.id = rq.existing_book_id
         LEFT JOIN book ib ON ib.id = rq.incoming_book_id
         LEFT JOIN book_file bf ON bf.id = rq.incoming_file_id
         WHERE rq.resolved_at IS NULL
         ORDER BY rq.score DESC, rq.id`
      )
      .all();
  }

  /**
   * 处置 Review 项。
   * resolution='merged'：把 incoming 书的所有文件/标注并入 existing 书后删除 incoming；
   * resolution='rejected'：仅结案，两本书保持独立。
   */
  resolveReview(reviewId, resolution) {
    if (resolution !== 'merged' && resolution !== 'rejected') {
      throw new Error(`未知处置：${resolution}`);
    }
    const review = this.db
      .prepare('SELECT existing_book_id, incoming_book_id, match_type FROM review_queue WHERE id = ? AND resolved_at IS NULL')
      .get(reviewId);
    if (!review) throw new Error(`review 项不存在或已处置：id=${reviewId}`);
    if (review.match_type === 'missing_file' && resolution === 'merged') {
      throw new Error('缺失文件项不支持合并；请重新定位文件或忽略');
    }

    const run = this.db.transaction(() => {
      // 先落处置状态再合并：合并会级联删除涉及被并书的 review 行，顺序反了处置记录会丢
      this.db
        .prepare("UPDATE review_queue SET resolved_at = strftime('%Y-%m-%dT%H:%M:%SZ','now'), resolution = ? WHERE id = ?")
        .run(resolution, reviewId);
      if (resolution === 'merged') {
        this.mergeBooks(review.existing_book_id, review.incoming_book_id);
      }
    });
    run();
    return resolution;
  }

  /** 合并两本书：文件与标注并入保留书；阅读时长累加；被并书删除（文件路径不动）。 */
  mergeBooks(keepBookId, mergeBookId) {
    const run = this.db.transaction(() => {
      this.db.prepare('UPDATE book_file SET book_id = ? WHERE book_id = ?').run(keepBookId, mergeBookId);
      this.db.prepare('UPDATE annotation SET book_id = ? WHERE book_id = ?').run(keepBookId, mergeBookId);
      this.db.prepare('UPDATE or IGNORE book_tag SET book_id = ? WHERE book_id = ?').run(keepBookId, mergeBookId);
      this.db.prepare('UPDATE or IGNORE book_shelf SET book_id = ? WHERE book_id = ?').run(keepBookId, mergeBookId);
      this.db
        .prepare(
          `UPDATE reading_progress SET total_reading_time_ms = COALESCE(total_reading_time_ms,0) +
             (SELECT COALESCE(total_reading_time_ms,0) FROM reading_progress WHERE book_id = ?) WHERE book_id = ?`
        )
        .run(mergeBookId, keepBookId);
      this.db.prepare('DELETE FROM reading_progress WHERE book_id = ?').run(mergeBookId);
      this.db.prepare('DELETE FROM book WHERE id = ?').run(mergeBookId);
      // fts_fulltext 是虚拟表无外键：清掉被并书的全文行（其文件已并入保留书，回填会以新 book_id 重建）
      this.db.prepare('DELETE FROM fts_fulltext WHERE book_id = ?').run(mergeBookId);
    });
    run();
  }

  // ── 分类 / 标签 / 书架 ──

  /** 按路径建/取层级分类（ensure 幂等）。返回叶子分类 id。 */
  ensureCategory(pathNames) {
    let parentId = null;
    for (const name of pathNames) {
      const row = parentId == null
        ? this.db.prepare('SELECT id FROM category WHERE name = ? AND parent_id IS NULL').get(name)
        : this.db.prepare('SELECT id FROM category WHERE name = ? AND parent_id = ?').get(name, parentId);
      if (row) {
        parentId = row.id;
      } else {
        const result = this.db.prepare('INSERT INTO category (parent_id, name) VALUES (?, ?)').run(parentId, name);
        parentId = Number(result.lastInsertRowid);
      }
    }
    return parentId;
  }

  assignCategory(bookId, categoryId) {
    this.db.prepare('UPDATE book SET category_id = ? WHERE id = ?').run(categoryId, bookId);
  }

  /** 批量归类；categoryId=null 表示移出分类。返回实际更新数。 */
  assignCategoryBatch(bookIds, categoryId) {
    if (categoryId != null) {
      const exists = this.db.prepare('SELECT 1 FROM category WHERE id = ?').get(categoryId);
      if (!exists) throw new Error(`分类不存在：id=${categoryId}`);
    }
    const run = this.db.transaction(() => {
      const stmt = this.db.prepare('UPDATE book SET category_id = ? WHERE id = ?');
      let n = 0;
      for (const id of bookIds) n += stmt.run(categoryId, id).changes;
      return n;
    });
    return run();
  }

  createCategory(name) {
    const trimmed = String(name || '').trim();
    if (!trimmed) throw new Error('分类名不能为空');
    const dup = this.db.prepare('SELECT id FROM category WHERE name = ? AND parent_id IS NULL').get(trimmed);
    if (dup) throw new Error(`分类已存在：${trimmed}`);
    return Number(this.db.prepare('INSERT INTO category (parent_id, name) VALUES (NULL, ?)').run(trimmed).lastInsertRowid);
  }

  renameCategory(categoryId, name) {
    const trimmed = String(name || '').trim();
    if (!trimmed) throw new Error('分类名不能为空');
    const dup = this.db.prepare('SELECT id FROM category WHERE name = ? AND parent_id IS NULL AND id != ?').get(trimmed, categoryId);
    if (dup) throw new Error(`分类已存在：${trimmed}`);
    const result = this.db.prepare('UPDATE category SET name = ? WHERE id = ?').run(trimmed, categoryId);
    if (!result.changes) throw new Error(`分类不存在：id=${categoryId}`);
  }

  /** 删除分类（书回落到未分类，FK ON DELETE SET NULL）。返回影响的书数。 */
  deleteCategory(categoryId) {
    const affected = this.db.prepare('SELECT COUNT(*) AS n FROM book WHERE category_id = ?').get(categoryId).n;
    this.db.prepare('DELETE FROM category WHERE id = ?').run(categoryId);
    return affected;
  }

  /** 分类列表 + 藏书计数（口径：Book 数）。 */
  listCategories() {
    return this.db
      .prepare(`SELECT c.id, c.name, COUNT(b.id) AS count
                FROM category c LEFT JOIN book b ON b.category_id = c.id
                GROUP BY c.id ORDER BY c.name COLLATE NOCASE ASC`)
      .all();
  }

  ensureTag(name) {
    const row = this.db.prepare('SELECT id FROM tag WHERE name = ?').get(name);
    if (row) return row.id;
    return Number(this.db.prepare('INSERT INTO tag (name) VALUES (?)').run(name).lastInsertRowid);
  }

  attachTag(bookId, tagName) {
    const tagId = this.ensureTag(tagName);
    this.db.prepare('INSERT OR IGNORE INTO book_tag (book_id, tag_id) VALUES (?, ?)').run(bookId, tagId);
    return tagId;
  }

  /** 批量打标签（按名建/取一次，事务内逐本挂）。返回 tagId。 */
  attachTagBatch(bookIds, tagName) {
    const trimmed = String(tagName || '').trim();
    if (!trimmed) throw new Error('标签名不能为空');
    const tagId = this.ensureTag(trimmed);
    const run = this.db.transaction(() => {
      const stmt = this.db.prepare('INSERT OR IGNORE INTO book_tag (book_id, tag_id) VALUES (?, ?)');
      for (const id of bookIds) stmt.run(id, tagId);
    });
    run();
    return tagId;
  }

  detachTag(bookId, tagId) {
    return this.db.prepare('DELETE FROM book_tag WHERE book_id = ? AND tag_id = ?').run(bookId, tagId).changes;
  }

  /** 标签列表 + 挂载数（口径：Book 数）。 */
  listTags() {
    return this.db
      .prepare(`SELECT t.id, t.name, COUNT(bt.book_id) AS count
                FROM tag t LEFT JOIN book_tag bt ON bt.tag_id = t.id
                GROUP BY t.id ORDER BY t.name COLLATE NOCASE ASC`)
      .all();
  }

  createShelf(name) {
    return Number(this.db.prepare("INSERT INTO shelf (name, kind, sort_order) VALUES (?, 'custom', 0)").run(name).lastInsertRowid);
  }

  assignShelf(bookId, shelfId) {
    this.db.prepare('INSERT OR IGNORE INTO book_shelf (book_id, shelf_id) VALUES (?, ?)').run(bookId, shelfId);
  }

  #upsertSource(entityType, entityId, field, source) {
    this.db
      .prepare(
        `INSERT INTO meta_field_source (entity_type, entity_id, field, source) VALUES (?, ?, ?, ?)
         ON CONFLICT(entity_type, entity_id, field) DO UPDATE SET source = excluded.source, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now')`
      )
      .run(entityType, entityId, field, source);
  }
}

module.exports = LibraryIndexService;
