'use strict';

/**
 * AI 元数据补全（SPEC v1.2）。
 * 信源契约（SPEC §外部接口）：OpenRouter chat/completions；超时 90s 可取消（AbortController）；
 * 失败降级 = 抛错回显服务端原文（不静默）；非 2xx 必须带响应片段。
 * 合并纪律：fill-empty-only —— 只填空字段，绝不覆盖已有值；source='ai' 入 meta_field_source；
 * ISBN 只有通过 13 位校验位才入库（防模型编造）。
 * 隐私边界：书名/作者/文件名作为提示词内容出网（HTTPS），仅本机密钥参与鉴权。
 */
class MetadataAiService {
  constructor({ libraryIndex, db, getConfig, fetchImpl = null, coversDir = null }) {
    this.libraryIndex = libraryIndex;
    this.db = db;
    this.getConfig = getConfig;
    this.coversDir = coversDir;
    this.fetchImpl = fetchImpl || globalThis.fetch.bind(globalThis);
  }

  /** ISBN-13 校验位（能骗过格式正则但校验位错误的坏数必须被拒）。 */
  #isbn13Valid(isbn) {
    if (!/^97[89]\d{10}$/.test(isbn)) return false;
    let sum = 0;
    for (let i = 0; i < 12; i++) sum += Number(isbn[i]) * (i % 2 === 0 ? 1 : 3);
    return (10 - (sum % 10)) % 10 === Number(isbn[12]);
  }

  #sanitize(data) {
    const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
    const out = {
      author: str(data.author, 200),
      publisher: str(data.publisher, 200),
      language: str(data.language, 20).toLowerCase(),
      description: str(data.description, 1000),
      publicationDate: '',
      isbn: '',
    };
    const date = str(data.publication_date, 10);
    if (/^\d{4}(-(?:0[1-9]|1[0-2]))?$/.test(date)) out.publicationDate = date; // 月份 01-12，防 2020-13 混入
    const isbn = str(data.isbn, 20).replace(/[-\s]/g, '');
    if (isbn && this.#isbn13Valid(isbn)) out.isbn = isbn;
    return out;
  }

  #extractJson(content) {
    const text = String(content || '').replace(/```(?:json)?/gi, '').replace(/```/g, '');
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start < 0 || end <= start) throw new Error(`AI 返回中找不到 JSON：${text.slice(0, 200)}`);
    return JSON.parse(text.slice(start, end + 1));
  }

  async completeBook(bookId) {
    const book = this.db.prepare('SELECT id, title, author FROM book WHERE id = ?').get(bookId);
    if (!book) throw new Error(`book 不存在：id=${bookId}`);
    if (!book.title) throw new Error('书名为空，无法补全');
    const cfg = this.getConfig();
    if (!cfg.aiApiKey) throw new Error('未配置 AI API Key（config: aiApiKey）');
    const fileRow = this.db
      .prepare("SELECT filename FROM book_file WHERE book_id = ? AND status != 'DUPLICATE' ORDER BY id LIMIT 1")
      .get(bookId);

    const system = [
      '你是图书元数据助手。根据书名、作者和文件名，返回严格的 JSON（不要任何解释或代码围栏）：',
      '{"author":"","publisher":"","publication_date":"YYYY 或 YYYY-MM","isbn":"","language":"","description":"60-120字内容概述"}',
      '规则：只填你有把握的字段；不确定就返回空字符串；ISBN 只在确定时填写，禁止编造；language 用 ISO 639-1 代码（如 zh）。',
    ].join('\n');
    const user = `书名：${book.title}\n作者：${book.author || '（空）'}\n文件名：${fileRow ? fileRow.filename : '（空）'}`;

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 90000);
    let res;
    try {
      res = await this.fetchImpl(`${cfg.aiApiBase}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${cfg.aiApiKey}`,
        },
        body: JSON.stringify({
          model: cfg.aiModel,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: user },
          ],
          max_tokens: 8000,
          reasoning: { max_tokens: 2000 },
        }),
        signal: ctrl.signal,
      });
    } catch (err) {
      throw new Error(`AI 接口请求失败：${err.name === 'AbortError' ? '超时（90s）' : err.message}`);
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`AI 接口 ${res.status}：${text.slice(0, 300)}`);
    }
    const payload = await res.json();
    const content = payload.choices && payload.choices[0] && payload.choices[0].message
      ? payload.choices[0].message.content : '';
    if (!content) throw new Error('AI 返回空内容（可能推理预算耗尽）');
    const clean = this.#sanitize(this.#extractJson(content));

    // fill-empty-only 合并
    const current = this.db
      .prepare('SELECT author, publisher, publication_date, language, isbn, description FROM book WHERE id = ?')
      .get(bookId);
    const FIELD_MAP = {
      author: 'author', publisher: 'publisher', publicationDate: 'publication_date',
      language: 'language', isbn: 'isbn', description: 'description',
    };
    const result = { updated: [], kept: [], skipped: [], data: clean };
    for (const [field, column] of Object.entries(FIELD_MAP)) {
      const value = clean[field];
      if (!value) { result.skipped.push(field); continue; }
      if (current[column]) { result.kept.push(field); continue; }
      const outcome = this.libraryIndex.setField('book', bookId, field, value, 'ai');
      if (outcome === 'updated') result.updated.push(field);
      else result.kept.push(field);
    }
    return result;
  }

  /**
   * 批量补全缺元数据的书（SPEC 口径：作者或出版社或简介为空即算缺失）。
   * 串行执行（对接口友好）；单本失败记入 errors 不中断；onProgress({done,total,title})。
   */
  async completeBatch(limit = 20, onProgress = null) {
    const cfg = this.getConfig();
    if (!cfg.aiApiKey) throw new Error('未配置 AI API Key（config: aiApiKey）');
    const rows = this.db
      .prepare(`SELECT id, title FROM book
                WHERE author IS NULL OR author = '' OR publisher IS NULL OR publisher = ''
                   OR description IS NULL OR description = ''
                ORDER BY id LIMIT ?`)
      .all(Number(limit) || 20);
    const summary = { total: rows.length, ok: 0, filled: 0, failed: 0, errors: [] };
    for (let i = 0; i < rows.length; i++) {
      try {
        const r = await this.completeBook(rows[i].id);
        summary.ok += 1;
        summary.filled += r.updated.length;
      } catch (err) {
        summary.failed += 1;
        summary.errors.push(`${String(rows[i].title).slice(0, 30)} → ${String(err.message || err).slice(0, 120)}`);
      }
      if (onProgress) onProgress({ done: i + 1, total: rows.length, title: String(rows[i].title).slice(0, 30) });
    }
    return summary;
  }

  /**
   * Open Library 封面补全（免密钥通道，SPEC v1.5）。
   * 范围：ISBN 有效的书且封面缺失/仍为占位图；逐本请求 covers.openlibrary.org（礼貌间隔 300ms）。
   * 判定：HTTP 200 且响应体 > 1000 字节（OL 对无封面返回 404 或极小占位图，均视为未命中）。
   * 返回命中文件路径列表；失败逐条记录不中断。
   */
  async fetchOpenLibraryCovers(limit = 50, onProgress = null) {
    const fsp = require('node:fs/promises');
    const path = require('node:path');
    const rows = this.db
      .prepare(`SELECT b.id, b.title, b.isbn, b.cover_path FROM book b
                JOIN book_file bf ON bf.book_id = b.id AND bf.status = 'AVAILABLE'
                WHERE b.isbn IS NOT NULL AND b.isbn != ''
                  AND (b.cover_path IS NULL OR b.cover_path LIKE '%placeholder%')
                GROUP BY b.id ORDER BY b.id LIMIT ?`)
      .all(Number(limit) || 50);
    const coversDir = this.coversDir;
    const summary = { total: rows.length, hit: 0, miss: 0, failed: 0, errors: [], hits: [] };
    await fsp.mkdir(coversDir, { recursive: true });
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const isbn = String(row.isbn).replace(/[-\s]/g, '');
      try {
        const res = await this.fetchImpl(`https://covers.openlibrary.org/b/isbn/${encodeURIComponent(isbn)}-L.jpg?default=false`, { signal: AbortSignal.timeout(20000) });
        if (!res.ok) {
          summary.miss++;
        } else {
          const buf = Buffer.from(await res.arrayBuffer());
          if (buf.length > 1000) {
            const out = path.join(coversDir, `ol_${row.id}.jpg`);
            await fsp.writeFile(out, buf);
            this.db.prepare('UPDATE book SET cover_path = ? WHERE id = ?').run(out, row.id);
            summary.hit++;
            summary.hits.push(row.title);
          } else {
            summary.miss++;
          }
        }
      } catch (err) {
        summary.failed++;
        summary.errors.push(`${String(row.title).slice(0, 30)} → ${String(err.message || err).slice(0, 100)}`);
      }
      if (onProgress) onProgress({ done: i + 1, total: rows.length, title: String(row.title).slice(0, 30) });
      if (i < rows.length - 1) await new Promise((r) => setTimeout(r, 300)); // 礼貌限速
    }
    return summary;
  }
}

module.exports = { MetadataAiService };
