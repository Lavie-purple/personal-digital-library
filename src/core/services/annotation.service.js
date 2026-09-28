'use strict';

const ANNOTATION_TYPES = new Set(['highlight', 'note', 'bookmark']);

/**
 * 标注服务（SPEC §17）：统一模型，locator 必须带 kind（格式专属定位），点笔记回原文的依据。
 */
class AnnotationService {
  constructor({ db }) {
    this.db = db;
  }

  addAnnotation({ bookId, fileId = null, type = 'highlight', content = null, selectedText = null, locator, color = null }) {
    if (!locator || !locator.kind) {
      throw new Error('标注必须携带带 kind 的 locator（回原文依据），拒绝无定位标注');
    }
    if (!ANNOTATION_TYPES.has(type)) {
      throw new Error(`未知标注类型：${type}`);
    }
    const result = this.db
      .prepare(
        'INSERT INTO annotation (book_id, file_id, type, content, selected_text, locator, color) VALUES (?, ?, ?, ?, ?, ?, ?)'
      )
      .run(bookId, fileId, type, content, selectedText, JSON.stringify(locator), color);
    return Number(result.lastInsertRowid);
  }

  listAnnotations(bookId) {
    return this.db
      .prepare('SELECT * FROM annotation WHERE book_id = ? ORDER BY id')
      .all(bookId)
      .map((row) => ({ ...row, locator: JSON.parse(row.locator) }));
  }

  updateAnnotation(id, { content, color } = {}) {
    const row = this.db.prepare('SELECT id FROM annotation WHERE id = ?').get(id);
    if (!row) throw new Error(`标注不存在：id=${id}`);
    this.db
      .prepare(
        "UPDATE annotation SET content = COALESCE(?, content), color = COALESCE(?, color), updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id = ?"
      )
      .run(content ?? null, color ?? null, id);
    return this.getAnnotation(id);
  }

  getAnnotation(id) {
    const row = this.db.prepare('SELECT * FROM annotation WHERE id = ?').get(id);
    return row ? { ...row, locator: JSON.parse(row.locator) } : undefined;
  }

  deleteAnnotation(id) {
    const result = this.db.prepare('DELETE FROM annotation WHERE id = ?').run(id);
    return result.changes > 0;
  }
}

module.exports = AnnotationService;
