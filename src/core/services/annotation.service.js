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

  /** 设置概念标签（R3 知识视角；JSON 数组存储）。 */
  setConcepts(annotationId, concepts) {
    const list = (Array.isArray(concepts) ? concepts : String(concepts).split(/[,，]/))
      .map((c) => String(c).trim()).filter(Boolean);
    const row = this.db.prepare('SELECT id FROM annotation WHERE id = ?').get(annotationId);
    if (!row) throw new Error(`标注不存在：id=${annotationId}`);
    this.db.prepare('UPDATE annotation SET concepts = ? WHERE id = ?')
      .run(list.length ? JSON.stringify(list) : null, annotationId);
    return list;
  }

  /** 全量标注（含书名、概念与定位），知识视角聚合 / 书签笔记集中入口用。 */
  listAllWithBook() {
    return this.db.prepare(
      `SELECT a.id, a.book_id, b.title AS book, a.file_id, a.type, a.content, a.selected_text, a.concepts, a.locator, a.created_at
       FROM annotation a JOIN book b ON b.id = a.book_id ORDER BY a.created_at DESC, a.id DESC`
    ).all().map((r) => ({
      ...r,
      concepts: r.concepts ? JSON.parse(r.concepts) : [],
      locator: r.locator ? JSON.parse(r.locator) : null,
    }));
  }

  /** 导出全部标注为 Markdown（按书分组；PRD 承诺的导出能力）。返回 { file, count }。 */
  async exportMarkdown(dir) {
    const fsp = require('node:fs/promises');
    const path = require('node:path');
    if (!dir) throw new Error('导出目录为空');
    const rows = this.db
      .prepare(`SELECT b.title AS book, a.type, a.content, a.selected_text, a.concepts, a.created_at
                FROM annotation a JOIN book b ON b.id = a.book_id
                ORDER BY b.title COLLATE NOCASE, a.created_at`)
      .all();
    if (!rows.length) throw new Error('当前没有任何标注可导出');
    const TYPE_ZH = { highlight: '高亮', note: '笔记', bookmark: '书签' };
    const byBook = new Map();
    for (const r of rows) {
      if (!byBook.has(r.book)) byBook.set(r.book, []);
      byBook.get(r.book).push(r);
    }
    const day = (iso) => String(iso || '').slice(0, 10);
    const parts = ['# 标注导出', '', '> 导出时间：' + new Date().toISOString().slice(0, 19).replace('T', ' ') + ' · 共 ' + rows.length + ' 条标注 / ' + byBook.size + ' 本书', ''];
    for (const [book, list] of byBook) {
      parts.push('## ' + book, '');
      for (const r of list) {
        const t = TYPE_ZH[r.type] || r.type;
        const concepts = r.concepts ? JSON.parse(r.concepts) : [];
        if (concepts.length) parts.push('  - 概念：' + concepts.map((c) => '#' + c).join(' '));
        parts.push('- **[' + t + ']** ' + day(r.created_at));
        if (r.selected_text) {
          const quoted = r.selected_text.split('\n').map((l) => '> ' + l).join('\n');
          parts.push('', quoted, '');
        }
        if (r.content) parts.push('  - 笔记：' + r.content);
      }
      parts.push('');
    }
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    const out = path.join(dir, '标注导出-' + stamp + '.md');
    await fsp.writeFile(out, parts.join('\n'), 'utf8');
    return { file: out, count: rows.length };
  }
}

module.exports = AnnotationService;
