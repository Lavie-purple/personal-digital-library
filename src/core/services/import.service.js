'use strict';

const fsp = require('node:fs/promises');
const path = require('node:path');

const { detectByExtension, verifyMagic, readHead } = require('../metadata/format-detect');
const { extractMetadata } = require('../metadata');
const { parseFilename } = require('../metadata/filename-parser');
const { hashFile } = require('../fs/hash');

const META_FIELD_KEYS = ['title', 'subtitle', 'author', 'publisher', 'publicationDate', 'language', 'isbn', 'description'];

/**
 * Import Pipeline（SPEC §12 固定顺序的落地）：
 * Discovery(Scanner) → Format Detection → Metadata Extraction → Filename Parsing
 * → (External Lookup，Q3 未开) → Duplicate Detection → Book Matching → (Review 入队) → Library Import。
 *
 * 单文件失败不中断整批（SPEC §21 分支②）：坏文件落 ERROR 记录或 errors 报告，带原文。
 * 幂等（T-11）：path 已在 book_file 即计 unchanged，不重复入库。
 */
class ImportService {
  /**
   * @param {object} p
   * @param {import('better-sqlite3').Database} p.db
   * @param {LibraryIndexService} p.libraryIndex
   * @param {DedupService} p.dedup
   * @param {string | null} p.coversDir 封面缓存目录（null = 不落盘封面）
   */
  constructor({ db, libraryIndex, dedup, coversDir = null }) {
    this.db = db;
    this.libraryIndex = libraryIndex;
    this.dedup = dedup;
    this.coversDir = coversDir;
  }

  async importFiles(entries, root) {
    const report = { scanned: 0, imported: 0, attached: 0, duplicates: 0, review: 0, unchanged: 0, skipped: 0, errors: [] };
    for (const entry of entries) {
      report.scanned += 1;
      try {
        await this.#importOne(entry, report);
      } catch (err) {
        report.errors.push({ path: entry.path, error: err && err.message ? err.message : String(err) });
      }
    }
    return report;
  }

  async #importOne(entry, report) {
    const existing = this.db.prepare('SELECT id FROM book_file WHERE path = ?').get(entry.path);
    if (existing) {
      report.unchanged += 1;
      return;
    }

    const format = detectByExtension(entry.filename);
    if (!format) {
      // 扩展名不支持：只进报告（T-13），不入库
      report.skipped += 1;
      return;
    }

    let head;
    try {
      head = await readHead(entry.path, 72);
    } catch (err) {
      // 权限不足/瞬时不可读（T-10）：落 ERROR 记录并回显 OS 原文，扫描继续
      this.#recordFileError(entry, format, report, `读取文件失败：${err && err.message ? err.message : err}`);
      return;
    }
    if (!verifyMagic(head, format)) {
      // 扩展名受支持但内容不符 = 损坏/改名文件（T-12）：落 ERROR 记录，扫描继续
      this.#recordFileError(entry, format, report, '魔数校验失败：文件内容与扩展名不符（损坏或被改名）');
      return;
    }

    let hash;
    try {
      hash = await hashFile(entry.path);
    } catch (err) {
      this.#recordFileError(entry, format, report, `计算文件哈希失败：${err && err.message ? err.message : err}`);
      return;
    }
    const extracted = await extractMetadata(entry.path, format);
    if (extracted.error) {
      // 魔数通过但内容解析失败（T-12 损坏文件）：落 ERROR 记录，扫描继续
      const fields = this.#composeFields({}, parseFilename(entry.filename));
      this.libraryIndex.createBookWithFile({
        fields,
        entry,
        format,
        hash,
        status: 'ERROR',
        statusDetail: `内容解析失败：${extracted.error}`,
      });
      report.errors.push({ path: entry.path, error: `内容解析失败：${extracted.error}` });
      return;
    }
    const fields = this.#composeFields(extracted.fields, parseFilename(entry.filename));
    const match = this.dedup.findMatch({
      hash,
      isbn: extracted.fields.isbn,
      title: fields.title ? fields.title.value : null,
      author: fields.author ? fields.author.value : null,
    });

    if (match.type === 'exact_duplicate') {
      this.libraryIndex.insertFileRow({
        bookId: match.bookId,
        entry,
        format,
        hash,
        status: 'DUPLICATE',
        statusDetail: `内容与 book#${match.bookId} 的 file#${match.fileId} 完全相同（sha256 一致），等待用户清理`,
      });
      report.duplicates += 1;
      return;
    }

    if (match.type === 'same_book') {
      this.libraryIndex.attachFile(match.bookId, { entry, format, hash });
      this.libraryIndex.mergeMetadata(match.bookId, fields);
      report.attached += 1;
      return;
    }

    const coverPath = await this.#saveCover(extracted.cover, hash);
    const { bookId, fileId } = this.libraryIndex.createBookWithFile({
      fields,
      entry,
      format,
      hash,
      coverPath,
    });

    if (match.type === 'likely_same_book' || match.type === 'possible_same_book') {
      this.libraryIndex.enqueueReview({
        existingBookId: match.bookId,
        incomingBookId: bookId,
        incomingFileId: fileId,
        matchType: match.type,
        score: match.score ?? null,
      });
      report.review += 1;
      return;
    }
    report.imported += 1;
  }

  /** 文件不可读/损坏（T-10/T-12）：落 ERROR 记录并汇报原文，不中断整批。 */
  #recordFileError(entry, format, report, detail) {
    const fields = this.#composeFields({}, parseFilename(entry.filename));
    this.libraryIndex.createBookWithFile({
      fields,
      entry,
      format,
      status: 'ERROR',
      statusDetail: detail,
    });
    report.errors.push({ path: entry.path, error: detail });
  }

  /** 字段合成：文件内元数据（import）优先，缺失回退文件名解析（filename）——两级来源逐字段落账。 */
  #composeFields(extractedFields, parsed) {
    const fields = {};
    for (const field of META_FIELD_KEYS) {
      const fromFile = extractedFields[field];
      if (fromFile != null && fromFile !== '') {
        fields[field] = { value: fromFile, source: 'import' };
        continue;
      }
      const fromName = field === 'publicationDate' ? (parsed.year != null ? String(parsed.year) : null) : parsed[field];
      if (fromName != null && fromName !== '') {
        fields[field] = { value: fromName, source: 'filename' };
      }
    }
    return fields;
  }

  async #saveCover(cover, hash) {
    if (!cover || !cover.buffer || !this.coversDir) return null;
    await fsp.mkdir(this.coversDir, { recursive: true });
    const coverPath = path.join(this.coversDir, `${hash}.${cover.extension === 'jpeg' ? 'jpg' : cover.extension}`);
    await fsp.writeFile(coverPath, cover.buffer);
    return coverPath;
  }
}

module.exports = ImportService;
