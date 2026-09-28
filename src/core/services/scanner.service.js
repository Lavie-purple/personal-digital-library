'use strict';

const path = require('node:path');
const fsp = require('node:fs/promises');

/**
 * 扫描器（SPEC §12 File Discovery + §21 失败分支③）。
 * - 递归枚举目录（权限错误入报告，不中断——分支②）
 * - 文件按路径字典序排序后分批导入：顺序确定，断点续扫才有意义
 * - scan_checkpoint 按根目录记录批次；异常中断标记 aborted，重扫自动从未完成批次续跑
 * - 已完成（done）的根再扫时从 0 重扫（文件可能变化），幂等性由 Import 保证
 */
class ScannerService {
  /**
   * @param {object} p
   * @param {import('better-sqlite3').Database} p.db
   * @param {{ importFiles(entries: Array, root: string): Promise<object> }} p.importService
   */
  constructor({ db, importService, batchSize = 200 }) {
    this.db = db;
    this.importService = importService;
    this.batchSize = batchSize;
  }

  async scanRoots(roots, { onProgress = null } = {}) {
    const aggregate = {
      discovered: 0,
      scanned: 0,
      imported: 0,
      attached: 0,
      duplicates: 0,
      review: 0,
      unchanged: 0,
      skipped: 0,
      errors: [],
    };
    for (const root of roots) {
      const { entries, errors } = await this.#walkRoot(root);
      aggregate.discovered += entries.length;
      aggregate.errors.push(...errors);

      const checkpoint = this.#getOrCreateCheckpoint(root);
      const startBatch = checkpoint.status === 'done' ? 0 : checkpoint.batch_no;
      this.#setCheckpoint(root, startBatch, 'running');
      try {
        for (let batchIndex = startBatch; batchIndex * this.batchSize < entries.length; batchIndex++) {
          const batch = entries.slice(batchIndex * this.batchSize, (batchIndex + 1) * this.batchSize);
          const report = await this.importService.importFiles(batch, root);
          this.#mergeReport(aggregate, report);
          this.#setCheckpoint(root, batchIndex + 1, 'running');
          if (onProgress) onProgress({ root, batchDone: batchIndex + 1, of: Math.ceil(entries.length / this.batchSize) });
        }
        this.#setCheckpoint(root, Math.ceil(entries.length / this.batchSize), 'done');
      } catch (err) {
        // 保留 batch_no（已完成批次不回退），标记 aborted 等待续扫
        this.#setCheckpoint(root, this.#getOrCreateCheckpoint(root).batch_no, 'aborted');
        err.message = `扫描中断（root=${root}，已完成批次 ${this.#getOrCreateCheckpoint(root).batch_no}）：${err.message}`;
        throw err;
      }
    }
    return aggregate;
  }

  /**
   * 对账（SPEC §23 验收断言 1 的磁盘侧）：磁盘 vs book_file。
   * @returns {{missingOnDisk: string[], missingInDb: string[]}}
   */
  async reconcile(roots) {
    const diskPaths = new Set();
    const walkErrors = [];
    for (const root of roots) {
      const { entries, errors } = await this.#walkRoot(root);
      walkErrors.push(...errors);
      for (const entry of entries) diskPaths.add(entry.path);
    }
    const dbRows = this.db.prepare('SELECT path FROM book_file').all().map((r) => r.path);
    const dbSet = new Set(dbRows);
    return {
      missingOnDisk: dbRows.filter((p) => !diskPaths.has(p)),
      missingInDb: [...diskPaths].filter((p) => !dbSet.has(p)),
      walkErrors,
    };
  }

  async #walkRoot(root) {
    const files = [];
    const errors = [];
    const walk = async (dir) => {
      let dirents;
      try {
        dirents = await fsp.readdir(dir, { withFileTypes: true });
      } catch (err) {
        errors.push({ path: dir, error: err && err.message ? err.message : String(err) });
        return;
      }
      for (const dirent of dirents) {
        const full = path.join(dir, dirent.name);
        if (dirent.isDirectory()) await walk(full);
        else if (dirent.isFile()) files.push(full);
      }
    };
    await walk(root);
    // 字典序（码元序）：跨平台确定性，断点续扫依赖此顺序稳定
    files.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const entries = [];
    for (const filePath of files) {
      try {
        const stat = await fsp.stat(filePath);
        entries.push({
          path: filePath,
          filename: path.basename(filePath),
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          birthtimeMs: stat.birthtimeMs,
        });
      } catch (err) {
        errors.push({ path: filePath, error: err && err.message ? err.message : String(err) });
      }
    }
    return { entries, errors };
  }

  #getOrCreateCheckpoint(root) {
    let row = this.db.prepare('SELECT * FROM scan_checkpoint WHERE root = ?').get(root);
    if (!row) {
      this.db.prepare("INSERT INTO scan_checkpoint (root, batch_no, status) VALUES (?, 0, 'running')").run(root);
      row = this.db.prepare('SELECT * FROM scan_checkpoint WHERE root = ?').get(root);
    }
    return row;
  }

  #setCheckpoint(root, batchNo, status) {
    this.db
      .prepare(
        "UPDATE scan_checkpoint SET batch_no = ?, status = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE root = ?"
      )
      .run(batchNo, status, root);
  }

  #mergeReport(aggregate, report) {
    for (const key of ['scanned', 'imported', 'attached', 'duplicates', 'review', 'unchanged', 'skipped']) {
      aggregate[key] += report[key] || 0;
    }
    if (report.errors) aggregate.errors.push(...report.errors);
  }
}

module.exports = ScannerService;
