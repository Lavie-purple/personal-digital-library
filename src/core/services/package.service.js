'use strict';

const path = require('node:path');
const fsp = require('node:fs/promises');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { CURRENT_SCHEMA_VERSION } = require('../db/migrations');
const { normalizeText } = require('../util/normalize');

const PACKAGE_FORMAT = 'pdl-library-package';
const PACKAGE_FORMAT_VERSION = 1;
const MODES = new Set(['metadata', 'full']);
const VALID_FORMATS = new Set(['pdf', 'epub', 'mobi', 'txt']);
const VALID_STATUSES = new Set(['UNREAD', 'READING', 'COMPLETED', 'PAUSED', 'ABANDONED']);
const VALID_ANNOTATION_TYPES = new Set(['highlight', 'note', 'bookmark']);

const META_COLUMNS = {
  title: 'title',
  subtitle: 'subtitle',
  author: 'author',
  publisher: 'publisher',
  publicationDate: 'publication_date',
  language: 'language',
  isbn: 'isbn',
  description: 'description',
};

function hashFile(filePath) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const rs = fs.createReadStream(filePath);
    rs.on('data', (chunk) => h.update(chunk));
    rs.on('error', reject);
    rs.on('end', () => resolve(h.digest('hex')));
  });
}

function safeExt(file) {
  const ext = path.extname(file.filename || file.path || '').toLowerCase();
  if (/^\.[a-z0-9]{1,8}$/.test(ext)) return ext;
  return '.' + (VALID_FORMATS.has(file.format) ? file.format : 'bin');
}

function isInsideDir(target, baseDir) {
  const t = path.resolve(target).toLowerCase();
  const b = path.resolve(baseDir).toLowerCase();
  return t === b || t.startsWith(b.endsWith(path.sep) ? b : b + path.sep);
}

/** 包内相对路径解析：拒绝绝对路径、盘符与 `..` 穿越（导入不可信 manifest 的防线）。 */
function safeResolve(baseDir, relPath) {
  if (typeof relPath !== 'string' || !relPath) return null;
  const normalized = relPath.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized) || normalized.split('/').includes('..')) return null;
  const abs = path.resolve(baseDir, normalized);
  return isInsideDir(abs, baseDir) ? abs : null;
}

async function statFile(filePath) {
  try {
    const stat = await fsp.stat(filePath);
    return stat.isFile() ? stat : null;
  } catch {
    return null;
  }
}

function clampProgress(value) {
  const n = Math.round(Number(value) || 0);
  return Math.max(0, Math.min(10000, n));
}

function jsonOrNull(value) {
  if (value == null) return null;
  return typeof value === 'string' ? value : JSON.stringify(value);
}

/**
 * Library Package 导出/导入（SPEC §20 / §23-7）。
 * 包格式：目录内含 manifest.json + covers/ +（full 模式）files/。
 * 两模式：metadata（仅元数据+封面）/ full（Library + Files）。
 * 导入顺序固定：元数据 → 分类/标签/书架 → 文件（hash+path 匹配，缺失进 Needs Review）→ 进度 → 标注。
 */
class PackageService {
  constructor({ db, libraryIndex, coversDir = null, getRoots = null }) {
    this.db = db;
    this.libraryIndex = libraryIndex;
    this.coversDir = coversDir;
    this.getRoots = typeof getRoots === 'function' ? getRoots : () => [];
  }

  // ── Export ──

  async exportPackage(dir, { mode = 'metadata' } = {}) {
    if (typeof dir !== 'string' || !dir.trim()) throw new Error('导出目录为空');
    if (!MODES.has(mode)) throw new Error(`未知导出模式：${mode}（仅支持 metadata / full）`);
    await fsp.mkdir(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    let pkgDir = path.join(dir, `pdl-package-${stamp}`);
    let suffix = 1;
    while (fs.existsSync(pkgDir)) pkgDir = path.join(dir, `pdl-package-${stamp}-${++suffix}`);
    await fsp.mkdir(path.join(pkgDir, 'covers'), { recursive: true });
    if (mode === 'full') await fsp.mkdir(path.join(pkgDir, 'files'), { recursive: true });

    const db = this.db;
    const books = db.prepare('SELECT * FROM book ORDER BY id').all();
    const bookIds = new Set(books.map((b) => b.id));

    const catRows = db.prepare('SELECT id, parent_id, name FROM category ORDER BY id').all();
    const catById = new Map(catRows.map((r) => [r.id, r]));
    const catPathOf = (id) => {
      const out = [];
      const seen = new Set();
      let cur = id;
      while (cur != null && catById.has(cur) && !seen.has(cur)) {
        seen.add(cur);
        const row = catById.get(cur);
        out.unshift(row.name);
        cur = row.parent_id;
      }
      return out;
    };

    const tagsByBook = new Map();
    for (const row of db.prepare('SELECT bt.book_id, t.name FROM book_tag bt JOIN tag t ON t.id = bt.tag_id ORDER BY t.name').all()) {
      if (!tagsByBook.has(row.book_id)) tagsByBook.set(row.book_id, []);
      tagsByBook.get(row.book_id).push(row.name);
    }
    const tags = db.prepare('SELECT name FROM tag ORDER BY name').all().map((r) => ({ name: r.name }));

    const shelfRows = db.prepare('SELECT id, name, kind, sort_order FROM shelf ORDER BY id').all();
    const shelfMembers = new Map();
    for (const row of db.prepare('SELECT shelf_id, book_id FROM book_shelf ORDER BY book_id').all()) {
      if (!shelfMembers.has(row.shelf_id)) shelfMembers.set(row.shelf_id, []);
      if (bookIds.has(row.book_id)) shelfMembers.get(row.shelf_id).push(row.book_id);
    }
    const shelves = shelfRows.map((s) => ({
      name: s.name,
      kind: s.kind,
      sort_order: s.sort_order,
      book_ids: shelfMembers.get(s.id) || [],
    }));

    const coverRel = new Map();
    for (const book of books) {
      if (!book.cover_path) continue;
      const srcStat = await statFile(book.cover_path);
      if (!srcStat) continue;
      const ext = /^\.[a-z0-9]{1,8}$/i.test(path.extname(book.cover_path)) ? path.extname(book.cover_path).toLowerCase() : '.jpg';
      const rel = `covers/b${book.id}${ext}`;
      await fsp.copyFile(book.cover_path, path.join(pkgDir, rel));
      coverRel.set(book.id, rel);
    }

    const fileRows = db.prepare("SELECT * FROM book_file WHERE status != 'DUPLICATE' ORDER BY id").all();
    const files = [];
    let includedFiles = 0;
    for (const file of fileRows) {
      if (!bookIds.has(file.book_id)) continue;
      let archivePath = null;
      if (mode === 'full' && file.status === 'AVAILABLE') {
        const srcStat = await statFile(file.path);
        if (srcStat) {
          archivePath = `files/b${file.book_id}_f${file.id}${safeExt(file)}`;
          await fsp.copyFile(file.path, path.join(pkgDir, archivePath));
          includedFiles++;
        }
      }
      files.push({
        id: file.id,
        book_id: file.book_id,
        path: file.path,
        filename: file.filename,
        format: file.format,
        size: file.size,
        hash: file.hash,
        status: file.status,
        file_created_at: file.file_created_at,
        file_modified_at: file.file_modified_at,
        archive_path: archivePath,
      });
    }

    const progress = db
      .prepare('SELECT * FROM reading_progress ORDER BY book_id')
      .all()
      .filter((p) => bookIds.has(p.book_id))
      .map((p) => ({
        book_id: p.book_id,
        file_orig_id: p.file_id,
        progress: p.progress,
        position: p.position ? JSON.parse(p.position) : null,
        last_opened_at: p.last_opened_at,
        total_reading_time_ms: p.total_reading_time_ms,
        last_session_duration_ms: p.last_session_duration_ms,
      }));

    const annotations = db
      .prepare('SELECT * FROM annotation ORDER BY id')
      .all()
      .filter((a) => bookIds.has(a.book_id))
      .map((a) => ({
        book_id: a.book_id,
        file_orig_id: a.file_id,
        type: a.type,
        content: a.content,
        selected_text: a.selected_text,
        locator: JSON.parse(a.locator),
        color: a.color,
        concepts: a.concepts ? JSON.parse(a.concepts) : [],
        created_at: a.created_at,
        updated_at: a.updated_at,
      }));

    const manifest = {
      format: PACKAGE_FORMAT,
      format_version: PACKAGE_FORMAT_VERSION,
      schema_version: CURRENT_SCHEMA_VERSION,
      exported_at: new Date().toISOString(),
      mode,
      counts: {
        books: books.length,
        files: files.length,
        includedFiles,
        progress: progress.length,
        annotations: annotations.length,
        categories: catRows.length,
        tags: tags.length,
        shelves: shelves.length,
      },
      books: books.map((b) => ({
        id: b.id,
        title: b.title,
        subtitle: b.subtitle,
        author: b.author,
        publisher: b.publisher,
        publicationDate: b.publication_date,
        language: b.language,
        isbn: b.isbn,
        description: b.description,
        rating: b.rating,
        reading_status: b.reading_status,
        created_at: b.created_at,
        updated_at: b.updated_at,
        last_read_at: b.last_read_at,
        category_path: b.category_id ? catPathOf(b.category_id) : null,
        tags: tagsByBook.get(b.id) || [],
        cover: coverRel.get(b.id) || null,
      })),
      categories: catRows.map((c) => ({ path: catPathOf(c.id) })),
      tags,
      shelves,
      files,
      progress,
      annotations,
      notes: annotations.filter((a) => a.type === 'note'),
    };
    const manifestPath = path.join(pkgDir, 'manifest.json');
    await fsp.writeFile(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
    return { dir: pkgDir, manifestPath, mode, counts: manifest.counts };
  }

  // ── Import ──

  async importPackage(pkgDir) {
    if (typeof pkgDir !== 'string' || !pkgDir.trim()) throw new Error('导入目录为空');
    const manifestPath = path.join(pkgDir, 'manifest.json');
    let raw;
    try {
      raw = await fsp.readFile(manifestPath, 'utf8');
    } catch (err) {
      throw new Error(`读取 manifest.json 失败：${err.message}`);
    }
    let manifest;
    try {
      manifest = JSON.parse(raw);
    } catch (err) {
      throw new Error(`manifest.json 解析失败：${err.message}`);
    }
    if (!manifest || manifest.format !== PACKAGE_FORMAT) {
      throw new Error(`不是有效的 Library Package（format=${manifest && manifest.format}）`);
    }
    if (Number(manifest.format_version) > PACKAGE_FORMAT_VERSION) {
      throw new Error(`Library Package 格式版本 ${manifest.format_version} 高于当前支持 ${PACKAGE_FORMAT_VERSION}`);
    }
    if (Number(manifest.schema_version) > CURRENT_SCHEMA_VERSION) {
      throw new Error(`Library Package schema_version=${manifest.schema_version} 高于当前支持 ${CURRENT_SCHEMA_VERSION}`);
    }
    if (!Array.isArray(manifest.books)) throw new Error('manifest.json 缺少 books 数组');

    const result = {
      format: manifest.format,
      schemaVersion: manifest.schema_version,
      mode: manifest.mode || 'metadata',
      dir: pkgDir,
      books: manifest.books.length,
      createdBooks: 0,
      matchedBooks: 0,
      files: 0,
      matchedFiles: 0,
      restoredFiles: 0,
      missingFiles: 0,
      reviewQueued: 0,
      progress: 0,
      annotations: 0,
      categories: 0,
      tags: 0,
      shelves: 0,
      covers: 0,
    };

    // 1) 元数据
    const bookIdMap = new Map();
    const db = this.db;
    // 只与导入前已存在的书匹配：包内原本独立的多本书（如待确认副本）不得在本次导入中互相折叠
    const preExistingBookIds = new Set(db.prepare('SELECT id FROM book').all().map((r) => r.id));
    const runBooks = db.transaction(() => {
      for (const b of manifest.books) {
        if (!b || b.id == null) continue;
        const title = b.title != null && String(b.title).trim() ? String(b.title) : '未命名';
        const existingId = this.#findExistingBook(b, preExistingBookIds);
        let bookId;
        if (existingId) {
          bookId = existingId;
          result.matchedBooks++;
          this.libraryIndex.mergeMetadata(bookId, this.#manifestFields(b));
        } else {
          const rating = Number.isInteger(Number(b.rating)) && b.rating != null
            ? Math.max(0, Math.min(5, Number(b.rating)))
            : null;
          const status = VALID_STATUSES.has(b.reading_status) ? b.reading_status : 'UNREAD';
          const info = db
            .prepare(
              `INSERT INTO book (title, subtitle, author, publisher, publication_date, language, isbn, description,
                 rating, reading_status, created_at, updated_at, last_read_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
                 COALESCE(?, strftime('%Y-%m-%dT%H:%M:%SZ','now')),
                 COALESCE(?, strftime('%Y-%m-%dT%H:%M:%SZ','now')), ?)`
            )
            .run(
              title,
              b.subtitle ?? null,
              b.author ?? null,
              b.publisher ?? null,
              b.publicationDate ?? b.publication_date ?? null,
              b.language ?? null,
              b.isbn ?? null,
              b.description ?? null,
              rating,
              status,
              b.created_at ?? null,
              b.updated_at ?? null,
              b.last_read_at ?? null
            );
          bookId = Number(info.lastInsertRowid);
          db.prepare('UPDATE book SET norm_title = ?, norm_author = ? WHERE id = ?').run(
            normalizeText(title),
            normalizeText(b.author ?? null),
            bookId
          );
          const srcStmt = db.prepare(
            `INSERT INTO meta_field_source (entity_type, entity_id, field, source) VALUES ('book', ?, ?, 'import')
             ON CONFLICT(entity_type, entity_id, field) DO UPDATE SET source = excluded.source, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now')`
          );
          for (const [field, value] of Object.entries(this.#manifestFieldValues(b))) {
            if (value != null && value !== '') srcStmt.run(bookId, field);
          }
          result.createdBooks++;
        }
        bookIdMap.set(Number(b.id), bookId);
      }
    });
    runBooks();

    // 封面（异步文件复制）
    if (this.coversDir) {
      await fsp.mkdir(this.coversDir, { recursive: true }).catch(() => {});
      for (const b of manifest.books) {
        if (!b || !b.cover) continue;
        const bookId = bookIdMap.get(Number(b.id));
        const src = safeResolve(pkgDir, b.cover);
        if (!bookId || !src || !(await statFile(src))) continue;
        const current = db.prepare('SELECT cover_path FROM book WHERE id = ?').get(bookId);
        if (current && current.cover_path && fs.existsSync(current.cover_path)) continue;
        const ext = /^\.[a-z0-9]{1,8}$/i.test(path.extname(src)) ? path.extname(src).toLowerCase() : '.jpg';
        const dest = path.join(this.coversDir, `book_${bookId}${ext}`);
        await fsp.copyFile(src, dest);
        db.prepare('UPDATE book SET cover_path = ? WHERE id = ?').run(dest, bookId);
        result.covers++;
      }
    }

    // 2) 分类 / 标签 / 书架
    const runTaxonomy = db.transaction(() => {
      for (const c of manifest.categories || []) {
        if (!c || !Array.isArray(c.path) || !c.path.length) continue;
        this.libraryIndex.ensureCategory(c.path.map(String));
        result.categories++;
      }
      for (const b of manifest.books) {
        const bookId = bookIdMap.get(Number(b.id));
        if (!bookId) continue;
        if (Array.isArray(b.category_path) && b.category_path.length) {
          const catId = this.libraryIndex.ensureCategory(b.category_path.map(String));
          this.libraryIndex.assignCategory(bookId, catId);
        }
        for (const tagName of Array.isArray(b.tags) ? b.tags : []) {
          if (String(tagName || '').trim()) this.libraryIndex.attachTag(bookId, String(tagName).trim());
        }
      }
      for (const t of manifest.tags || []) {
        if (t && String(t.name || '').trim()) {
          this.libraryIndex.ensureTag(String(t.name).trim());
          result.tags++;
        }
      }
      for (const s of manifest.shelves || []) {
        if (!s || !String(s.name || '').trim()) continue;
        const name = String(s.name).trim();
        const kind = s.kind === 'system' ? 'system' : 'custom';
        let shelfRow = db.prepare('SELECT id, kind FROM shelf WHERE name = ?').get(name);
        if (!shelfRow) {
          if (kind === 'system') continue;
          const info = db
            .prepare("INSERT INTO shelf (name, kind, sort_order) VALUES (?, 'custom', ?)")
            .run(name, Number.isFinite(Number(s.sort_order)) ? Number(s.sort_order) : 0);
          shelfRow = { id: Number(info.lastInsertRowid), kind: 'custom' };
        }
        for (const oldBookId of Array.isArray(s.book_ids) ? s.book_ids : []) {
          const bookId = bookIdMap.get(Number(oldBookId));
          if (bookId) db.prepare('INSERT OR IGNORE INTO book_shelf (book_id, shelf_id) VALUES (?, ?)').run(bookId, shelfRow.id);
        }
        result.shelves++;
      }
    });
    runTaxonomy();

    // 3) 文件（hash+path 匹配；缺失进 Needs Review）
    const fileIdMap = new Map();
    const roots = this.getRoots() || [];
    const usablePath = (p) => roots.length > 0 && typeof p === 'string' && path.isAbsolute(p) && roots.some((r) => isInsideDir(p, r));
    const probeDisk = async (p, expectedHash) => {
      const stat = await statFile(p);
      if (!stat) return { status: 'missing' };
      const actualHash = await hashFile(p);
      if (expectedHash && actualHash !== expectedHash) return { status: 'different', hash: actualHash };
      return { status: 'match', hash: actualHash, size: stat.size };
    };

    for (const f of manifest.files || []) {
      if (!f || f.book_id == null) continue;
      const bookId = bookIdMap.get(Number(f.book_id));
      if (!bookId) continue;
      result.files++;
      const format = VALID_FORMATS.has(f.format) ? f.format : 'txt';
      const expectedHash = f.hash || null;
      const origPath = typeof f.path === 'string' && f.path ? f.path : null;
      let resolved = null;

      // 3a. 原路径仍在且内容匹配（metadata 模式下文件未随包携带时）
      if (origPath && usablePath(origPath)) {
        const disk = await probeDisk(origPath, expectedHash);
        if (disk.status === 'match') resolved = { path: origPath, hash: disk.hash, size: disk.size, restored: false };
      }

      // 3b. 包内文件还原（full 模式）
      if (!resolved && f.archive_path) {
        const src = safeResolve(pkgDir, f.archive_path);
        if (src && (await statFile(src))) {
          // 没有登记库根就没有安全落点：绝不能信任 manifest 里的任意绝对路径
          if (!roots.length) {
            throw new Error('导入 Library Package 还原文件前必须先登记库根目录（当前没有可写入的安全目录）');
          }
          const baseName = path.basename(String(origPath || f.filename || '')) || `restored-${f.id}`;
          let target = origPath && usablePath(origPath) ? origPath : path.join(roots[0], baseName);
          let copied = false;
          if (fs.existsSync(target)) {
            const existing = await probeDisk(target, expectedHash);
            if (existing.status !== 'match') {
              const dirName = path.dirname(target);
              const ext = path.extname(target);
              const stem = path.basename(target, ext);
              let i = 1;
              do {
                target = path.join(dirName, `${stem}-restored-${i}${ext}`);
                i++;
              } while (fs.existsSync(target));
            }
          }
          if (!fs.existsSync(target)) {
            await fsp.mkdir(path.dirname(target), { recursive: true });
            await fsp.copyFile(src, target);
            copied = true;
          }
          const actualHash = await hashFile(target);
          const stat = await statFile(target);
          if (expectedHash && actualHash !== expectedHash) {
            if (copied) await fsp.rm(target, { force: true }).catch(() => {});
            const detail = `Library Package 导入：归档文件 hash 不匹配（期望 ${expectedHash}，实际 ${actualHash}）`;
            this.#recordMissing({ bookId, file: f, format, pathValue: origPath || target, detail, fileIdMap, result });
            continue;
          }
          resolved = { path: target, hash: actualHash, size: stat ? stat.size : f.size ?? null, restored: copied };
        }
      }

      // 3c. 按 hash 匹配库内已有记录（同一 hash 的已登记文件）
      let matchedExistingRowId = null;
      if (!resolved && expectedHash) {
        const candidates = db.prepare("SELECT id, path FROM book_file WHERE hash = ? AND status = 'AVAILABLE' ORDER BY id").all(expectedHash);
        for (const row of candidates) {
          const disk = await probeDisk(row.path, expectedHash);
          if (disk.status === 'match') {
            resolved = { path: row.path, hash: disk.hash, size: disk.size, restored: false };
            matchedExistingRowId = row.id;
            break;
          }
        }
      }

      if (!resolved) {
        this.#recordMissing({
          bookId,
          file: f,
          format,
          pathValue: origPath || `${pkgDir}/missing/${f.id || 'file'}-${f.filename || 'unknown'}`,
          detail: 'Library Package 导入：未找到对应文件（hash+path 均未匹配），待重新定位',
          fileIdMap,
          result,
        });
        continue;
      }

      if (matchedExistingRowId != null) {
        fileIdMap.set(Number(f.id), matchedExistingRowId);
        result.matchedFiles++;
        continue;
      }

      const existingRow = db.prepare('SELECT id FROM book_file WHERE path = ?').get(resolved.path);
      let fileId;
      const nowIso = new Date().toISOString();
      if (existingRow) {
        fileId = existingRow.id;
        db.prepare(
          "UPDATE book_file SET status = 'AVAILABLE', status_detail = NULL, size = ?, hash = ?, last_scanned_at = ? WHERE id = ?"
        ).run(resolved.size ?? f.size ?? null, resolved.hash, nowIso, fileId);
      } else {
        const info = db
          .prepare(
            `INSERT INTO book_file (book_id, path, filename, format, size, hash, file_created_at, file_modified_at, last_scanned_at, status, status_detail)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'AVAILABLE', NULL)`
          )
          .run(
            bookId,
            resolved.path,
            path.basename(resolved.path) || f.filename || 'unknown',
            format,
            resolved.size ?? f.size ?? null,
            resolved.hash,
            f.file_created_at ?? null,
            f.file_modified_at ?? null,
            nowIso
          );
        fileId = Number(info.lastInsertRowid);
      }
      fileIdMap.set(Number(f.id), fileId);
      result.matchedFiles++;
      if (resolved.restored) result.restoredFiles++;
    }

    // 4) 进度
    const runProgress = db.transaction(() => {
      for (const p of manifest.progress || []) {
        if (!p) continue;
        const bookId = bookIdMap.get(Number(p.book_id));
        if (!bookId) continue;
        const fileId = p.file_orig_id != null ? fileIdMap.get(Number(p.file_orig_id)) ?? null : null;
        db.prepare(
          `INSERT INTO reading_progress (book_id, file_id, progress, position, last_opened_at, total_reading_time_ms, last_session_duration_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(book_id) DO UPDATE SET
             file_id = excluded.file_id, progress = excluded.progress, position = excluded.position,
             last_opened_at = excluded.last_opened_at, total_reading_time_ms = excluded.total_reading_time_ms,
             last_session_duration_ms = excluded.last_session_duration_ms`
        ).run(
          bookId,
          fileId,
          clampProgress(p.progress),
          jsonOrNull(p.position),
          p.last_opened_at ?? null,
          Number(p.total_reading_time_ms) || 0,
          Number(p.last_session_duration_ms) || 0
        );
        result.progress++;
      }
    });
    runProgress();

    // 5) 标注
    const annotationList = Array.isArray(manifest.annotations) ? manifest.annotations : manifest.notes || [];
    const runAnnotations = db.transaction(() => {
      for (let i = 0; i < annotationList.length; i++) {
        const a = annotationList[i];
        if (!a) continue;
        const bookId = bookIdMap.get(Number(a.book_id));
        if (!bookId) continue;
        if (!a.locator || typeof a.locator !== 'object' || !a.locator.kind) {
          throw new Error(`manifest annotations[${i}] 缺少带 kind 的 locator（回原文依据）`);
        }
        const fileId = a.file_orig_id != null ? fileIdMap.get(Number(a.file_orig_id)) ?? null : null;
        const type = VALID_ANNOTATION_TYPES.has(a.type) ? a.type : 'note';
        const locatorJson = JSON.stringify(a.locator);
        const dup = db
          .prepare(
            `SELECT id FROM annotation WHERE book_id = ? AND type = ?
               AND COALESCE(content, '') = ? AND COALESCE(selected_text, '') = ?
               AND locator = ? AND COALESCE(created_at, '') = COALESCE(?, '')`
          )
          .get(bookId, type, a.content ?? '', a.selected_text ?? '', locatorJson, a.created_at ?? null);
        if (dup) continue;
        const concepts = Array.isArray(a.concepts) && a.concepts.length ? JSON.stringify(a.concepts) : null;
        db.prepare(
          `INSERT INTO annotation (book_id, file_id, type, content, selected_text, locator, color, concepts, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, strftime('%Y-%m-%dT%H:%M:%SZ','now')), COALESCE(?, strftime('%Y-%m-%dT%H:%M:%SZ','now')))`
        ).run(
          bookId,
          fileId,
          type,
          a.content ?? null,
          a.selected_text ?? null,
          locatorJson,
          a.color ?? null,
          concepts,
          a.created_at ?? null,
          a.updated_at ?? null
        );
        result.annotations++;
      }
    });
    runAnnotations();

    return result;
  }

  #recordMissing({ bookId, file, format, pathValue, detail, fileIdMap, result }) {
    const db = this.db;
    let fileId;
    const run = db.transaction(() => {
      const existing = db.prepare('SELECT id FROM book_file WHERE path = ?').get(pathValue);
      if (existing) {
        fileId = existing.id;
        db.prepare("UPDATE book_file SET status = 'MISSING', status_detail = ? WHERE id = ?").run(detail, fileId);
      } else {
        const info = db
          .prepare(
            `INSERT INTO book_file (book_id, path, filename, format, size, hash, file_created_at, file_modified_at,
               last_scanned_at, status, status_detail)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%SZ','now'), 'MISSING', ?)`
          )
          .run(
            bookId,
            pathValue,
            file.filename || path.basename(pathValue),
            format,
            file.size ?? null,
            file.hash ?? null,
            file.file_created_at ?? null,
            file.file_modified_at ?? null,
            detail
          );
        fileId = Number(info.lastInsertRowid);
      }
      const pending = db
        .prepare("SELECT id FROM review_queue WHERE incoming_file_id = ? AND match_type = 'missing_file' AND resolved_at IS NULL")
        .get(fileId);
      if (!pending) {
        this.libraryIndex.enqueueReview({
          existingBookId: bookId,
          incomingBookId: null,
          incomingFileId: fileId,
          matchType: 'missing_file',
          detail: { expectedPath: pathValue, reason: detail },
        });
        result.reviewQueued++;
      }
    });
    run();
    if (fileId != null) fileIdMap.set(Number(file.id), fileId);
    result.missingFiles++;
  }

  #manifestFieldValues(b) {
    const values = {};
    for (const field of Object.keys(META_COLUMNS)) {
      values[field] = field === 'publicationDate' ? b.publicationDate ?? b.publication_date : b[field];
    }
    return values;
  }

  #manifestFields(b) {
    const fields = {};
    for (const [field, value] of Object.entries(this.#manifestFieldValues(b))) {
      if (value != null && value !== '') fields[field] = { value, source: 'import' };
    }
    return fields;
  }

  #findExistingBook(b, allowedIds) {
    if (b.isbn != null && String(b.isbn).trim()) {
      const byIsbn = this.db.prepare('SELECT id FROM book WHERE isbn = ?').get(String(b.isbn).trim());
      if (byIsbn && allowedIds.has(byIsbn.id)) return byIsbn.id;
    }
    const nt = normalizeText(b.title);
    if (!nt) return null;
    const na = normalizeText(b.author) || '';
    const rows = this.db
      .prepare("SELECT id FROM book WHERE norm_title = ? AND COALESCE(norm_author, '') = ?")
      .get(nt, na);
    return rows && allowedIds.has(rows.id) ? rows.id : null;
  }
}

module.exports = { PackageService, PACKAGE_FORMAT, PACKAGE_FORMAT_VERSION };
