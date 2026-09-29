'use strict';

const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const { openDatabase } = require('../src/core/db/connection');
const LibraryIndexService = require('../src/core/services/library-index.service');
const DedupService = require('../src/core/services/dedup.service');
const ImportService = require('../src/core/services/import.service');
const ScannerService = require('../src/core/services/scanner.service');

/** 每个用例独立的临时工作区：独立 SQLite + 独立磁盘目录，结束即清理。 */
async function makeTempWorkspace() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pdl-test-'));
  const { db, appliedMigrations } = openDatabase(path.join(root, 'library.db'));
  return {
    root,
    db,
    appliedMigrations,
    async cleanup() {
      try {
        db.close();
      } catch {
        // 已关闭则忽略；随后必须删净临时目录
      }
      await fs.rm(root, { recursive: true, force: true });
    },
  };
}

/**
 * 造一本真实存在的书 + book_file 记录（size/hash 均按真实文件写入）。
 * sizeOverride 仅供校验失败用例人为注入错误记录值。
 */
async function seedBookFile(db, { dir, filename = '三体.epub', content = 'hello 三体', sizeOverride }) {
  const bookResult = db.prepare("INSERT INTO book (title, author) VALUES ('三体', '刘慈欣')").run();
  const bookId = Number(bookResult.lastInsertRowid);

  await fs.mkdir(dir, { recursive: true });
  const filePath = path.join(dir, filename);
  await fs.writeFile(filePath, content, 'utf8');
  const stat = await fs.stat(filePath);
  const hash = crypto.createHash('sha256').update(content).digest('hex');

  const fileResult = db
    .prepare(
      "INSERT INTO book_file (book_id, path, filename, format, size, hash, status) VALUES (?, ?, ?, 'epub', ?, ?, 'AVAILABLE')"
    )
    .run(bookId, filePath, filename, sizeOverride ?? stat.size, hash);
  return {
    bookId,
    fileId: Number(fileResult.lastInsertRowid),
    path: filePath,
    filename,
    content,
    hash,
    size: stat.size,
  };
}

/** 回收站假适配器：把文件移入工作区的 __recycle__ 目录，行为等价于 shell.trashItem 的可观察效果。 */
function makeFakeTrash(root) {
  const recycleDir = path.join(root, '__recycle__');
  const calls = [];
  return {
    recycleDir,
    calls,
    async trash(filePath) {
      calls.push(filePath);
      await fs.mkdir(recycleDir, { recursive: true });
      await fs.rename(filePath, path.join(recycleDir, path.basename(filePath)));
    },
  };
}

function lastJournal(db) {
  return db
    .prepare('SELECT action, target, path_from, path_to, result, detail FROM operation_journal ORDER BY id DESC LIMIT 1')
    .get();
}

/** 组装全套服务（同一 db）。 */
function makeTestContext(ws, { coversDir = null, batchSize = 200 } = {}) {
  const libraryIndex = new LibraryIndexService({ db: ws.db });
  const dedup = new DedupService({ db: ws.db });
  const importService = new ImportService({ db: ws.db, libraryIndex, dedup, coversDir });
  const scanner = new ScannerService({ db: ws.db, importService, batchSize });
  return { libraryIndex, dedup, importService, scanner };
}

/** 写一个真实文件并构造成扫描器产出的 entry 形状。 */
async function makeEntry(root, filename, content) {
  const filePath = path.join(root, filename);
  await fs.writeFile(filePath, content);
  const stat = await fs.stat(filePath);
  return {
    path: filePath,
    filename,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    birthtimeMs: stat.birthtimeMs,
  };
}

module.exports = { makeTempWorkspace, seedBookFile, makeFakeTrash, lastJournal, makeTestContext, makeEntry };
