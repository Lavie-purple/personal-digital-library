'use strict';

const path = require('node:path');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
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

const lower = (p) => path.resolve(p).toLowerCase();

function isInside(root, p) {
  const r = lower(root);
  const t = lower(p);
  return t === r || t.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
}

/**
 * 扫描器（SPEC §12 File Discovery + §21 失败分支③ + §11 外部变动状态机）。
 * - 递归枚举目录（权限错误入报告，不中断——分支②）
 * - 文件按路径字典序排序后分批导入：顺序确定，断点续扫才有意义
 * - scan_checkpoint 按根目录记录批次；异常中断标记 aborted，重扫自动从未完成批次续跑
 * - 已完成（done）的根再扫时从 0 重扫（文件可能变化），幂等性由 Import 保证
 * - 外部变动检测先于导入执行（T-06~T-09）：
 *   同根唯一 hash 匹配 → 自动更新路径 + journal；
 *   删除 / 跨根 / hash 歧义 → MISSING（入缺失待定位队列）；
 *   再次扫描发现同 hash → MOVED 待用户确认重连。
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
      reconnected: 0,
      missing: 0,
      moved: 0,
      errors: [],
    };
    const walked = [];
    for (const root of roots) {
      const { entries, errors } = await this.#walkRoot(root);
      walked.push({ root, entries, errors });
      aggregate.discovered += entries.length;
      aggregate.errors.push(...errors);
    }

    // 关键顺序：外部变动检测必须在导入新路径之前，否则「移动后的新路径」会被当成新书入库
    const claimedPaths = await this.#reconcileExternalChanges(walked, aggregate);

    for (const { root, entries: walkedEntries } of walked) {
      const entries = claimedPaths && claimedPaths.size
        ? walkedEntries.filter((e) => !claimedPaths.has(lower(e.path)))
        : walkedEntries;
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

  /** 仅检查外部变动（不改导入新文件）：供 UI「检查外部变动」与手动重连前使用。 */
  async reconcileChanges(roots) {
    const aggregate = { discovered: 0, reconnected: 0, missing: 0, moved: 0, errors: [] };
    const walked = [];
    for (const root of roots) {
      const { entries, errors } = await this.#walkRoot(root);
      walked.push({ root, entries, errors });
      aggregate.discovered += entries.length;
      aggregate.errors.push(...errors);
    }
    await this.#reconcileExternalChanges(walked, aggregate);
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

  /**
   * 外部变动状态机（SPEC §11 / T-06~T-09）。
   * - 旧路径重新出现：MISSING/MOVED → AVAILABLE，结案缺失 review，journal external_restore
   * - 旧路径失效且同根唯一 hash 匹配：自动改路径 + journal external_rename/external_move
   * - 旧路径失效（首次）：AVAILABLE → MISSING，入缺失待定位 review
   * - 已是 MISSING 且发现同 hash：MISSING → MOVED（待用户确认一键重连）
   */
  /**
   * Watcher 增量入口（SPEC §11）：只处理本批变动路径与受影响行，禁止全库重扫。
   * @param {string[]} roots 全部受监控库根
   * @param {string[]} changedPaths Watcher 上报的绝对路径（add/change/unlink 合并去重）
   * @param {{ allowNewImport?: boolean }} [options] 自动导入关闭时新文件计入 pendingImport 留待手动扫描确认
   */
  async syncChangedPaths(roots, changedPaths, { allowNewImport = true } = {}) {
    const aggregate = {
      discovered: 0, scanned: 0, imported: 0, attached: 0, duplicates: 0, review: 0,
      unchanged: 0, skipped: 0, reconnected: 0, missing: 0, moved: 0, pendingImport: 0, errors: [],
    };
    const rootList = [...new Set((roots || []).filter(Boolean).map((r) => path.resolve(r)))];
    if (!rootList.length) return aggregate;
    const changed = [...new Map((changedPaths || [])
      .filter((p) => typeof p === 'string' && p.trim())
      .map((p) => [lower(p), path.resolve(p)])).values()];
    if (!changed.length) return aggregate;
    aggregate.discovered = changed.length;

    const changedKeys = new Set(changed.map(lower));
    const presentEntries = [];
    const presentKeys = new Set();
    for (const p of changed) {
      if (!rootList.some((root) => isInside(root, p))) continue;
      let stat;
      try {
        stat = await fsp.stat(p);
      } catch {
        continue; // 已删除/不可访问：不进入候选，由 db 行对账标 MISSING
      }
      if (!stat.isFile()) continue;
      presentKeys.add(lower(p));
      presentEntries.push({
        path: p,
        filename: path.basename(p),
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        birthtimeMs: stat.birthtimeMs,
      });
    }

    const rows = this.db
      .prepare("SELECT id, book_id, path, filename, size, hash, status FROM book_file WHERE status IN ('AVAILABLE','MISSING','MOVED')")
      .all()
      .filter((r) => rootList.some((root) => isInside(root, r.path)) && (changedKeys.has(lower(r.path)) || r.status === 'MISSING'));
    const allDbPaths = new Set(this.db.prepare('SELECT path FROM book_file').all().map((r) => lower(r.path)));
    const candidateEntries = presentEntries.filter((e) => !allDbPaths.has(lower(e.path)));
    const claimedPaths = rows.length
      ? await this.#reconcileRows(rootList, rows, presentKeys, candidateEntries, aggregate)
      : new Set();

    const fileByPath = this.db.prepare('SELECT 1 FROM book_file WHERE path = ?');
    const pendingEntries = presentEntries.filter((e) =>
      !claimedPaths.has(lower(e.path)) && !fileByPath.get(e.path));
    if (!pendingEntries.length) return aggregate;
    if (!allowNewImport) {
      aggregate.pendingImport = pendingEntries.length;
      return aggregate;
    }
    const report = await this.importService.importFiles(pendingEntries, rootList[0]);
    this.#mergeReport(aggregate, report);
    return aggregate;
  }

  async #reconcileExternalChanges(walked, aggregate) {
    const roots = [...new Set(walked.map((w) => w.root))];
    if (!roots.length) return;
    const diskByLower = new Map();
    for (const w of walked) {
      for (const e of w.entries) diskByLower.set(lower(e.path), e);
    }
    const rows = this.db
      .prepare("SELECT id, book_id, path, filename, size, hash, status FROM book_file WHERE status IN ('AVAILABLE','MISSING','MOVED')")
      .all()
      .filter((r) => roots.some((root) => isInside(root, r.path)));
    if (!rows.length) return new Set();
    const allDbPaths = new Set(this.db.prepare('SELECT path FROM book_file').all().map((r) => lower(r.path)));
    const candidateEntries = [...diskByLower.values()].filter((e) => !allDbPaths.has(lower(e.path)));
    return this.#reconcileRows(roots, rows, new Set(diskByLower.keys()), candidateEntries, aggregate);
  }

  /**
   * 外部变动状态机（SPEC §11 / T-06~T-09）。
   * - 旧路径重新出现：MISSING/MOVED → AVAILABLE，结案缺失 review，journal external_restore
   * - 旧路径失效且同根唯一 hash 匹配：自动改路径 + journal external_rename/external_move
   * - 旧路径失效（首次）：AVAILABLE → MISSING，入缺失待定位 review
   * - 已是 MISSING 且发现同 hash：MISSING → MOVED（待用户确认一键重连）
   */
  async #reconcileRows(roots, rows, presentKeys, candidateEntries, aggregate) {
    const rootOf = (p) => roots.find((root) => isInside(root, p)) || null;
    const missingRows = [];
    const claimedPaths = new Set();
    // 预处理语句外提：对账循环里不再逐行 prepare
    const findPendingReview = this.db.prepare(
      "SELECT id FROM review_queue WHERE incoming_file_id = ? AND match_type = 'missing_file' AND resolved_at IS NULL"
    );
    const updateReview = this.db.prepare('UPDATE review_queue SET detail = ? WHERE id = ?');
    const insertReview = this.db.prepare(
      "INSERT INTO review_queue (existing_book_id, incoming_book_id, incoming_file_id, match_type, detail) VALUES (?, NULL, ?, 'missing_file', ?)"
    );
    const ensureMissingReview = (row, detailJson) => {
      const pending = findPendingReview.get(row.id);
      if (pending) {
        updateReview.run(detailJson, pending.id);
        return;
      }
      insertReview.run(row.book_id, row.id, detailJson);
    };

    for (const row of rows) {
      if (presentKeys.has(lower(row.path))) {
        if (row.status === 'MISSING' || row.status === 'MOVED') {
          const run = this.db.transaction(() => {
            this.db
              .prepare(
                "UPDATE book_file SET status = 'AVAILABLE', status_detail = NULL, last_scanned_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id = ?"
              )
              .run(row.id);
            this.db
              .prepare(
                "UPDATE review_queue SET resolved_at = strftime('%Y-%m-%dT%H:%M:%SZ','now'), resolution = 'relinked' WHERE incoming_file_id = ? AND match_type = 'missing_file' AND resolved_at IS NULL"
              )
              .run(row.id);
            this.#journal('external_restore', row.path, row.path, row.path, 'OK', { hash: row.hash || null });
          });
          run();
          row.status = 'AVAILABLE';
          aggregate.reconnected += 1;
        }
      } else {
        missingRows.push(row);
      }
    }
    if (!missingRows.length) return claimedPaths;

    const neededSizes = new Set(missingRows.filter((r) => r.hash).map((r) => r.size));
    const hashByLower = new Map();
    for (const e of candidateEntries) {
      if (e.size != null && neededSizes.size && !neededSizes.has(e.size)) continue;
      try {
        hashByLower.set(lower(e.path), await hashFile(e.path));
      } catch (err) {
        aggregate.errors.push({ path: e.path, error: `外部变动检测读取失败：${err && err.message ? err.message : err}` });
      }
    }
    const candByHash = new Map();
    for (const e of candidateEntries) {
      const h = hashByLower.get(lower(e.path));
      if (!h) continue;
      if (!candByHash.has(h)) candByHash.set(h, []);
      candByHash.get(h).push(e);
    }
    const rowsByHash = new Map();
    for (const r of missingRows) {
      if (!r.hash) continue;
      if (!rowsByHash.has(r.hash)) rowsByHash.set(r.hash, []);
      rowsByHash.get(r.hash).push(r);
    }

    const usedCandidates = new Set();
    for (const row of missingRows) {
      const cands = ((row.hash && candByHash.get(row.hash)) || []).filter((e) => !usedCandidates.has(lower(e.path)));
      const sameHashRows = (row.hash && rowsByHash.get(row.hash)) || [];
      const oldRoot = rootOf(row.path);

      if (row.status === 'AVAILABLE') {
        const cand = cands.length === 1 ? cands[0] : null;
        const sameRoot = cand && oldRoot && lower(rootOf(cand.path) || '') === lower(oldRoot);
        if (cand && sameHashRows.length === 1 && cands.length === 1 && sameRoot) {
          const isRename = lower(path.dirname(row.path)) === lower(path.dirname(cand.path));
          const stat = await fsp.stat(cand.path).catch(() => null);
          const run = this.db.transaction(() => {
            this.db
              .prepare(
                `UPDATE book_file SET path = ?, filename = ?, size = ?, file_modified_at = ?,
                   last_scanned_at = strftime('%Y-%m-%dT%H:%M:%SZ','now'), status = 'AVAILABLE', status_detail = NULL
                 WHERE id = ?`
              )
              .run(cand.path, path.basename(cand.path), stat ? stat.size : row.size, stat ? stat.mtime.toISOString() : null, row.id);
            this.#journal(isRename ? 'external_rename' : 'external_move', cand.path, row.path, cand.path, 'OK', { hash: row.hash });
          });
          run();
          usedCandidates.add(lower(cand.path));
          claimedPaths.add(lower(cand.path));
          aggregate.reconnected += 1;
          continue;
        }
        const candPaths = cands.map((c) => c.path);
        for (const c of cands) {
          usedCandidates.add(lower(c.path));
          claimedPaths.add(lower(c.path));
        }
        const detailText = candPaths.length
          ? `原路径失效；发现同 hash 文件：${candPaths.join('；')}（${sameRoot ? '存在 hash 歧义' : '位于其他库根'}，再次扫描将标记 MOVED 待用户确认）`
          : `原路径不存在（可能已被外部删除或移动）：${row.path}`;
        const reviewDetail = JSON.stringify({ expectedPath: row.path, reason: candPaths.length ? 'candidate' : 'missing', candidates: candPaths });
        const run = this.db.transaction(() => {
          this.db.prepare("UPDATE book_file SET status = 'MISSING', status_detail = ? WHERE id = ?").run(detailText, row.id);
          ensureMissingReview(row, reviewDetail);
        });
        run();
        aggregate.missing += 1;
        continue;
      }

      if (row.status === 'MISSING') {
        if (cands.length >= 1) {
          const candPaths = cands.map((c) => c.path);
          for (const c of cands) claimedPaths.add(lower(c.path));
          const detailText = `原路径失效，发现同 hash 文件待确认重连：${candPaths.join('；')}`;
          const reviewDetail = JSON.stringify({ expectedPath: row.path, reason: 'moved', candidates: candPaths });
          const run = this.db.transaction(() => {
            this.db.prepare("UPDATE book_file SET status = 'MOVED', status_detail = ? WHERE id = ?").run(detailText, row.id);
            ensureMissingReview(row, reviewDetail);
          });
          run();
          aggregate.moved += 1;
        }
      }
      // 已是 MOVED 的行保持待确认状态；用户点重连走 FileSystemService.relink
    }
    return claimedPaths;
  }

  #journal(action, target, pathFrom, pathTo, result, detail) {
    this.db
      .prepare('INSERT INTO operation_journal (action, target, path_from, path_to, result, detail) VALUES (?, ?, ?, ?, ?, ?)')
      .run(action, target, pathFrom ?? null, pathTo ?? null, result, detail ? JSON.stringify(detail) : null);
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
