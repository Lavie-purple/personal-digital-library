'use strict';

const path = require('node:path');
const crypto = require('node:crypto');

/**
 * 分类整理引擎（SPEC §规则）：目录模板 × 库根 → 批量重排真实文件。
 *
 * 硬门禁（AGENTS：会动真实文件的操作必须先出预览确认）：
 *   plan()  = 纯只读，产出计划（含 planId 指纹）；
 *   apply() = 必须携带 planId，执行前重算计划比对指纹，不一致即拒绝
 *             （预览与执行之间书库可能变化，TOCTOU 防护）。
 * 模板 token：{CategoryPath} {Author} {Title} {Year} {Series} {ext}。
 * 目标文件名 = {Title}.{ext}；目录段做 Windows 非法字符清洗。
 * {Series} 口径：schema 无 series 列，暂用 subtitle 代替（空 → 未分卷），SPEC 已记录。
 */
const TOKEN_RE = /\{(CategoryPath|Author|Title|Year|Series|ext)\}/g;

class OrganizerService {
  constructor({ db, fileSystem }) {
    this.db = db;
    this.fileSystem = fileSystem;
  }

  #sanitizeSegment(s) {
    return String(s || '')
      .replace(/[\\/:*?"<>|]/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80);
  }

  #categoryChain(categoryId) {
    const parts = [];
    let cur = categoryId;
    let guard = 0;
    while (cur != null && guard++ < 10) {
      const row = this.db.prepare('SELECT id, name, parent_id FROM category WHERE id = ?').get(cur);
      if (!row) break;
      parts.unshift(String(row.name));
      cur = row.parent_id;
    }
    return parts.join('/') || '';
  }

  #fillTemplate(template, book, ext) {
    const series = book.subtitle || '未分卷';
    const replaced = template.replace(TOKEN_RE, (_, token) => {
      switch (token) {
        case 'CategoryPath': return book.categoryPath || '未分类';
        case 'Author': return book.author || '未知作者';
        case 'Title': return book.title || '未命名';
        case 'Year': return String(book.publication_date || '').slice(0, 4) || '未知年份';
        case 'Series': return series;
        case 'ext': return ext;
        default: return '';
      }
    });
    const segs = replaced.split('/').map((s) => this.#sanitizeSegment(s)).filter(Boolean);
    const filename = `${segs.pop() || '未命名'}.${ext}`;
    return { dirs: segs, filename };
  }

  /** 只读预览。返回 {planId, rootDir, template, items, counts}。 */
  plan(rootDir, template) {
    if (!rootDir) throw new Error('必须选择目标库根目录');
    if (!/\{(Title)\}/.test(template)) throw new Error('模板必须包含 {Title}');
    if (template.includes('..')) throw new Error('模板不允许路径上跳（..）');
    const rows = this.db
      .prepare(`SELECT bf.id AS file_id, bf.book_id, bf.path AS src, bf.format, bf.filename,
                       b.title, b.subtitle, b.author, b.publication_date, b.category_id
                FROM book_file bf JOIN book b ON b.id = bf.book_id
                WHERE bf.status = 'AVAILABLE'
                ORDER BY bf.id`)
      .all();
    const items = [];
    const seenTargets = new Map();
    let unchanged = 0, moves = 0, conflicts = 0;
    for (const r of rows) {
      const book = { ...r, categoryPath: this.#categoryChain(r.category_id) };
      const { dirs, filename } = this.#fillTemplate(template, book, r.format);
      const target = path.join(rootDir, ...dirs, filename);
      let status;
      const norm = (p) => path.resolve(p).toLowerCase();
      if (norm(target) === norm(r.src)) {
        status = 'unchanged';
        unchanged++;
      } else if (seenTargets.has(norm(target))) {
        status = 'conflict_duplicate';
        conflicts++;
      } else {
        status = 'move';
        moves++;
      }
      seenTargets.set(norm(target), r.file_id);
      items.push({ file_id: r.file_id, book_id: r.book_id, title: r.title, from: r.src, to: target, status });
    }
    const planId = crypto
      .createHash('sha256')
      .update(items.map((it) => `${it.file_id}:${it.to}:${it.status}`).join('|'))
      .digest('hex')
      .slice(0, 16);
    return {
      planId, rootDir, template, items,
      counts: { total: items.length, unchanged, moves, conflicts },
    };
  }

  /**
   * 按预览执行。硬门禁：重算计划并比对 planId，不一致（书库已变化）即拒绝。
   * 只执行 status='move' 的项；逐项走五步契约（moveTo），单项失败记录不中断。
   */
  async apply(planResult) {
    const fresh = this.plan(planResult.rootDir, planResult.template);
    if (fresh.planId !== planResult.planId) {
      throw new Error('书库在预览后发生了变化，计划已过期 —— 请重新预览再执行（防误移保护）');
    }
    const fsp = require('node:fs/promises');
    const results = { moved: 0, unchanged: 0, failed: 0, errors: [] };
    for (const item of fresh.items) {
      if (item.status === 'unchanged') { results.unchanged++; continue; }
      if (item.status !== 'move') { results.failed++; continue; } // conflict 项跳过（预览已标注）
      try {
        await fsp.mkdir(path.dirname(item.to), { recursive: true });
        await this.fileSystem.moveTo(item.file_id, path.dirname(item.to), path.basename(item.to));
        results.moved++;
      } catch (err) {
        results.failed++;
        results.errors.push(`#${item.file_id} ${item.title} → ${String(err.message || err).slice(0, 120)}`);
      }
    }
    return results;
  }
}

module.exports = { OrganizerService };
