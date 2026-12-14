'use strict';

const path = require('node:path');
const fsp = require('node:fs/promises');
const fs = require('node:fs');
const crypto = require('node:crypto');

function hashFile(filePath) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const rs = fs.createReadStream(filePath);
    rs.on('data', (chunk) => h.update(chunk));
    rs.on('error', reject);
    rs.on('end', () => resolve(h.digest('hex')));
  });
}

const WINDOWS_ILLEGAL_FILENAME = /[<>:"/\\|?*\u0000-\u001F]/;

/**
 * 文件操作错误。code 机器可读；message 必须携带原始错误文本（AGENTS.md 排障纪律：回显原文）。
 */
class FileOpError extends Error {
  constructor(code, message, cause) {
    super(message);
    this.name = 'FileOpError';
    this.code = code;
    if (cause !== undefined) this.cause = cause;
  }
}

function toErrText(err) {
  return err && err.message ? String(err.message) : String(err);
}

/**
 * 文件系统服务：所有真实文件操作的唯一入口（SPEC §10 五步契约）。
 *
 * Validate（源存在/目标目录存在/无重名）→ Perform（rename，跨盘回退复制+校验+删源）
 * → Verify（存在 + 大小对账，失败则尽力回滚物理状态）→ Update DB（事务：路径更新与 OK 日志同提交）
 * → 返回。任一步失败：数据库不提交、journal 记 ERROR（含原文）、异常向外抛（禁止假成功）。
 */
class FileSystemService {
  /**
   * @param {object} options
   * @param {import('better-sqlite3').Database} options.db
   * @param {{ trash(filePath: string): Promise<void> } | null} [options.trashAdapter]
   *        回收站适配器由 Electron 层提供（shell.trashItem）。缺失时拒绝 trash 删除，
   *        绝不静默降级为永久删除（SPEC §4 默认值 7）。
   */
  constructor({ db, trashAdapter = null }) {
    this.db = db;
    this.trashAdapter = trashAdapter;
  }

  /** 移动 book_file 指向的真实文件到 targetDir（保留原文件名）。 */
  async move(fileId, targetDir) {
    const row = this.#getBookFile(fileId);
    const source = row.path;
    const target = path.join(targetDir, row.filename);
    try {
      this.#validateFilename(row.filename);
      await this.#validateSourceExists(source);
      await this.#validateTargetDir(targetDir);
      if (await this.#exists(target)) {
        throw new FileOpError('NAME_CONFLICT', `目标已存在同名文件：${target}`);
      }

      await this.#performMove(source, target, row.size);
      const stat = await fsp.stat(target).catch(() => null);
      if (!stat || (row.size != null && stat.size !== row.size)) {
        throw new FileOpError(
          'VERIFY_FAILED',
          `移动后校验失败：${stat ? `目标大小 ${stat.size}B ≠ 记录 ${row.size}B` : `目标不存在：${target}`}`
        );
      }

      const run = this.db.transaction(() => {
        this.db
          .prepare('UPDATE book_file SET path = ?, file_modified_at = ?, status = ? WHERE id = ?')
          .run(target, stat.mtime.toISOString(), 'AVAILABLE', fileId);
        this.#journal('move', target, source, target, 'OK', null);
      });
      run();
      return { from: source, to: target };
    } catch (err) {
      await this.#bestEffortMoveBack(target, source);
      this.#journal('move', target, source, target, 'ERROR', { error: toErrText(err) });
      throw err;
    }
  }

  /** 移动 + 重命名一步到位（整理引擎用）：同一五步契约（校验→执行→校验→落账→journal）。 */
  async moveTo(fileId, targetDir, newFilename) {
    const row = this.#getBookFile(fileId);
    const source = row.path;
    const target = path.join(targetDir, newFilename);
    try {
      this.#validateFilename(newFilename);
      await this.#validateSourceExists(source);
      await this.#validateTargetDir(targetDir);
      if (path.resolve(target).toLowerCase() === path.resolve(source).toLowerCase()) {
        return { from: source, to: target, unchanged: true };
      }
      if (await this.#exists(target)) {
        throw new FileOpError('NAME_CONFLICT', `目标已存在同名文件：${target}`);
      }
      await this.#performMove(source, target, row.size);
      const stat = await fsp.stat(target).catch(() => null);
      if (!stat || (row.size != null && stat.size !== row.size)) {
        throw new FileOpError('VERIFY_FAILED', `移动后校验失败：目标 ${stat ? stat.size + 'B' : '不存在'} ≠ 记录 ${row.size}B`);
      }
      const run = this.db.transaction(() => {
        this.db
          .prepare('UPDATE book_file SET path = ?, filename = ?, file_modified_at = ?, status = ? WHERE id = ?')
          .run(target, newFilename, stat.mtime.toISOString(), 'AVAILABLE', fileId);
        this.#journal('move', target, source, target, 'OK', null);
      });
      run();
      return { from: source, to: target };
    } catch (err) {
      await this.#bestEffortMoveBack(target, source);
      this.#journal('move', target, source, target, 'ERROR', { error: toErrText(err) });
      throw err;
    }
  }

  /** 重命名 book_file 指向的真实文件。 */
  async rename(fileId, newFilename) {
    const row = this.#getBookFile(fileId);
    const source = row.path;
    const target = path.join(path.dirname(source), newFilename);
    try {
      this.#validateFilename(newFilename);
      await this.#validateSourceExists(source);
      if (target !== source && (await this.#exists(target))) {
        throw new FileOpError('NAME_CONFLICT', `同名文件已存在：${target}`);
      }

      await fsp.rename(source, target);
      const stat = await fsp.stat(target).catch(() => null);
      if (!stat) {
        throw new FileOpError('VERIFY_FAILED', `重命名后目标不存在：${target}`);
      }

      const run = this.db.transaction(() => {
        this.db
          .prepare(
            'UPDATE book_file SET path = ?, filename = ?, file_modified_at = ?, status = ? WHERE id = ?'
          )
          .run(target, newFilename, stat.mtime.toISOString(), 'AVAILABLE', fileId);
        this.#journal('rename', target, source, target, 'OK', null);
      });
      run();
      return { from: source, to: target };
    } catch (err) {
      await this.#bestEffortMoveBack(target, source);
      this.#journal('rename', target, source, target, 'ERROR', { error: toErrText(err) });
      throw err;
    }
  }

  /**
   * 删除文件并移除 book_file 记录。
   * mode='trash'（默认）：经回收站适配器删除，可恢复；mode='permanent'：真删（UI 层必须二次确认）。
   */
  async deleteFile(fileId, { mode = 'trash' } = {}) {
    const row = this.#getBookFile(fileId);
    const source = row.path;
    const action = mode === 'permanent' ? 'delete_permanent' : 'delete_trash';
    try {
      if (mode !== 'trash' && mode !== 'permanent') {
        throw new FileOpError('MODE_INVALID', `未知删除模式：${mode}`);
      }
      if (mode === 'trash' && !this.trashAdapter) {
        throw new FileOpError('NO_TRASH_ADAPTER', '未提供回收站适配器，拒绝执行删除（不静默降级为永久删除）');
      }
      await this.#validateSourceExists(source);

      if (mode === 'permanent') {
        await fsp.unlink(source);
      } else {
        await this.trashAdapter.trash(source);
      }
      if (await this.#exists(source)) {
        throw new FileOpError('VERIFY_FAILED', `删除后文件仍存在：${source}`);
      }

      const run = this.db.transaction(() => {
        this.db.prepare('DELETE FROM book_file WHERE id = ?').run(fileId);
        this.db.prepare('DELETE FROM fts_fulltext WHERE file_id = ?').run(fileId); // 虚拟表无外键，手动清
        this.#journal(action, source, source, null, 'OK', null);
      });
      run();
      return { deleted: source, mode };
    } catch (err) {
      this.#journal(action, source, source, null, 'ERROR', { error: toErrText(err) });
      throw err;
    }
  }

  /**
   * 重新定位（T-06/T-09）：把 book_file 指向用户选定的新路径。
   * hash 必须与原记录一致；更新路径与状态 AVAILABLE、journal 记 relink，并自动结案 missing_file review。
   */
  async relink(fileId, newPath) {
    const row = this.#getBookFile(fileId);
    const source = row.path;
    try {
      if (typeof newPath !== 'string' || !newPath.trim()) {
        throw new FileOpError('PATH_INVALID', '新路径必须为非空字符串');
      }
      const stat = await fsp.stat(newPath).catch(() => null);
      if (!stat || !stat.isFile()) {
        throw new FileOpError('SOURCE_MISSING', `目标文件不存在：${newPath}`);
      }
      const conflict = this.db.prepare('SELECT id FROM book_file WHERE path = ? AND id != ?').get(newPath, fileId);
      if (conflict) {
        throw new FileOpError('NAME_CONFLICT', `该路径已登记在另一条文件记录：${newPath}`);
      }
      const actualHash = await hashFile(newPath);
      if (row.hash && actualHash !== row.hash) {
        throw new FileOpError(
          'HASH_MISMATCH',
          `文件内容与原记录不一致（hash 不匹配）：期望 ${row.hash}，实际 ${actualHash}`
        );
      }
      const run = this.db.transaction(() => {
        this.db
          .prepare(
            `UPDATE book_file SET path = ?, filename = ?, size = ?, hash = ?, file_modified_at = ?,
               last_scanned_at = strftime('%Y-%m-%dT%H:%M:%SZ','now'), status = 'AVAILABLE', status_detail = NULL
             WHERE id = ?`
          )
          .run(newPath, path.basename(newPath), stat.size, actualHash, stat.mtime.toISOString(), fileId);
        this.db
          .prepare(
            "UPDATE review_queue SET resolved_at = strftime('%Y-%m-%dT%H:%M:%SZ','now'), resolution = 'relinked' WHERE incoming_file_id = ? AND match_type = 'missing_file' AND resolved_at IS NULL"
          )
          .run(fileId);
        this.#journal('relink', newPath, source, newPath, 'OK', { hash: actualHash });
      });
      run();
      return { from: source, to: newPath, hash: actualHash };
    } catch (err) {
      this.#journal('relink', newPath, source, newPath, 'ERROR', { error: toErrText(err) });
      throw err;
    }
  }

  /** 新建目录（父目录允许连带创建；目录本身必须不存在）。 */  async mkdir(dirPath) {
    try {
      if (await this.#exists(dirPath)) {
        throw new FileOpError('ALREADY_EXISTS', `目录已存在：${dirPath}`);
      }
      await fsp.mkdir(dirPath, { recursive: true });
      if (!(await this.#exists(dirPath))) {
        throw new FileOpError('VERIFY_FAILED', `目录创建后不存在：${dirPath}`);
      }
      this.#journal('mkdir', dirPath, null, dirPath, 'OK', null);
      return dirPath;
    } catch (err) {
      this.#journal('mkdir', dirPath, null, dirPath, 'ERROR', { error: toErrText(err) });
      throw err;
    }
  }

  /** 同盘 rename；跨盘（EXDEV）回退为 复制 → 校验大小 → 删源，任何失败清理副本保持原状。 */
  async #performMove(source, target, expectedSize) {
    try {
      await fsp.rename(source, target);
    } catch (err) {
      if (err && err.code === 'EXDEV') {
        await fsp.copyFile(source, target);
        const stat = await fsp.stat(target);
        if (expectedSize != null && stat.size !== expectedSize) {
          await this.#bestEffortUnlink(target);
          throw new FileOpError(
            'COPY_VERIFY_FAILED',
            `跨盘复制校验失败：源 ${expectedSize}B，目标 ${stat.size}B`
          );
        }
        await fsp.unlink(source);
        return;
      }
      throw err;
    }
  }

  // 回滚尽力而为：失败不掩盖原始错误，物理现场以 journal ERROR 为准
  async #bestEffortMoveBack(target, source) {
    try {
      if (target !== source && (await this.#exists(target)) && !(await this.#exists(source))) {
        await fsp.rename(target, source);
      }
    } catch {
      // 忽略回滚失败本身；原始错误随后照常抛出
    }
  }

  async #bestEffortUnlink(target) {
    try {
      await fsp.unlink(target);
    } catch {
      // 同上：清理失败不影响原始错误上抛
    }
  }

  #getBookFile(fileId) {
    const row = this.db.prepare('SELECT * FROM book_file WHERE id = ?').get(fileId);
    if (!row) {
      throw new FileOpError('FILE_RECORD_NOT_FOUND', `book_file 记录不存在：id=${fileId}`);
    }
    return row;
  }

  #validateFilename(name) {
    if (
      !name ||
      name === '.' ||
      name === '..' ||
      WINDOWS_ILLEGAL_FILENAME.test(name) ||
      name.endsWith('.') ||
      name.endsWith(' ')
    ) {
      throw new FileOpError('FILENAME_INVALID', `非法文件名：${JSON.stringify(name)}`);
    }
  }

  async #exists(p) {
    try {
      await fsp.stat(p);
      return true;
    } catch {
      return false;
    }
  }

  async #validateSourceExists(p) {
    if (!(await this.#exists(p))) {
      throw new FileOpError('SOURCE_MISSING', `源文件不存在：${p}`);
    }
  }

  async #validateTargetDir(dir) {
    const stat = await fsp.stat(dir).catch(() => null);
    if (!stat) {
      throw new FileOpError('TARGET_DIR_MISSING', `目标目录不存在：${dir}`);
    }
    if (!stat.isDirectory()) {
      throw new FileOpError('TARGET_NOT_DIRECTORY', `目标路径不是目录：${dir}`);
    }
  }

  #journal(action, target, pathFrom, pathTo, result, detail) {
    this.db
      .prepare(
        'INSERT INTO operation_journal (action, target, path_from, path_to, result, detail) VALUES (?, ?, ?, ?, ?, ?)'
      )
      .run(action, target, pathFrom ?? null, pathTo ?? null, result, detail ? JSON.stringify(detail) : null);
  }
}

module.exports = FileSystemService;
module.exports.FileOpError = FileOpError;
