'use strict';

const path = require('node:path');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const { loadConfig } = require('../core/config');
const { openDatabase } = require('../core/db/connection');
const LibraryIndexService = require('../core/services/library-index.service');
const DedupService = require('../core/services/dedup.service');
const ImportService = require('../core/services/import.service');
const ScannerService = require('../core/services/scanner.service');
const { WatcherService } = require('../core/services/watcher.service');
const FileSystemService = require('../core/services/file-system.service');
const ReadingProgressService = require('../core/services/reading-progress.service');
const AnnotationService = require('../core/services/annotation.service');
const { MetadataAiService } = require('../core/services/metadata-ai.service');
const { OrganizerService } = require('../core/services/organizer.service');
const { PackageService } = require('../core/services/package.service');
const { createReader } = require('../core/reader');
const SearchService = require('../core/services/search.service.js');

const OPEN_FORMAT_PRIORITY = ['epub', 'pdf', 'txt', 'mobi']; // 打开顺序偏好（MOBI 适配器就绪前会明确报暂无）

/**
 * 应用服务容器：Electron 主进程唯一的业务装配点。
 * 渲染层一律经 IPC 白名单（ipc.js）访问，禁止直接触碰本对象以外的 fs/db。
 */
class AppServices {
  constructor({ userDataDir }) {
    this.userDataDir = userDataDir;
    const { values: config, configPath } = loadConfig(userDataDir);
    this.config = config;
    this.configPath = configPath;
    this.coversDir = path.join(userDataDir, 'covers');
    this.dbPath = path.join(userDataDir, 'library.db');

    const { db, appliedMigrations } = openDatabase(this.dbPath);
    this.db = db;
    this.libraryIndex = new LibraryIndexService({ db });
    this.dedup = new DedupService({ db });
    this.importService = new ImportService({ db, libraryIndex: this.libraryIndex, dedup: this.dedup, coversDir: this.coversDir });
    this.scanner = new ScannerService({ db, importService: this.importService, batchSize: config.scanBatchSize });
    this.watcher = new WatcherService({
      scanner: this.scanner,
      debounceMs: 500,
      getAutoImport: () => this.config.watchAutoImport !== false,
    });
    this.fileSystem = new FileSystemService({ db, trashAdapter: null }); // trashAdapter 由 main.js 注入 shell.trashItem
    this.readingProgress = new ReadingProgressService({ db });
    this.annotations = new AnnotationService({ db });
    this.search = new SearchService({ db });
    this.metadataAi = new MetadataAiService({ libraryIndex: this.libraryIndex, db, getConfig: () => this.config, coversDir: this.coversDir });
    this.organizer = new OrganizerService({ db, fileSystem: this.fileSystem });
    this.packageService = new PackageService({
      db,
      libraryIndex: this.libraryIndex,
      coversDir: this.coversDir,
      getRoots: () => this.getRoots(),
    });

    this.readerHandles = new Map(); // handle → { adapter }
    this.nextHandle = 1;
    this.appliedMigrations = appliedMigrations;
    this._ftsBackfilled = false;
  }

  injectTrashAdapter(trashAdapter) {
    this.fileSystem.trashAdapter = trashAdapter;
  }

  // ── 库根目录（kv 存储；逻辑分类 ≠ 物理路径，库根只是"允许扫描/移动的范围"）──

  getRoots() {
    const row = this.db.prepare("SELECT value FROM kv WHERE key = 'library.roots'").get();
    return row ? JSON.parse(row.value) : [];
  }

  async startWatcher() {
    try {
      await this.watcher.start(this.getRoots());
      console.log(`[watcher] 已启动：监听 ${this.watcher.roots.length} 个库根`);
    } catch (err) {
      console.error('[watcher] 启动失败:', err && err.message ? err.message : err);
    }
  }

  async addRoot(dir) {
    const stat = await fsp.stat(dir).catch(() => null);
    if (!stat || !stat.isDirectory()) throw new Error(`目录不存在或不可访问：${dir}`);
    const roots = this.getRoots();
    if (!roots.includes(dir)) {
      roots.push(dir);
      this.db
        .prepare("INSERT INTO kv (key, value) VALUES ('library.roots', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .run(JSON.stringify(roots));
      if (this.watcher.running) await this.watcher.setRoots(roots).catch((err) => console.error('[watcher] 更新库根失败:', err.message));
    }
    return roots;
  }

  async removeRoot(dir) {
    const roots = this.getRoots().filter((r) => r !== dir);
    this.db
      .prepare("INSERT INTO kv (key, value) VALUES ('library.roots', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(JSON.stringify(roots));
    if (this.watcher.running) await this.watcher.setRoots(roots).catch((err) => console.error('[watcher] 更新库根失败:', err.message));
    return roots;
  }

  // ── 书架查询 ──

  /** 视图过滤的 WHERE 片段与参数（口径见 SPEC §9：系统书架 = 查询口径不落冗余）。 */
  #viewFilter(view, query, format, categoryId) {
    const clauses = [];
    const params = [];
    switch (view) {
      case 'reading': clauses.push("b.reading_status = 'READING'"); break;
      case 'unread': clauses.push("b.reading_status = 'UNREAD'"); break;
      case 'completed': clauses.push("b.reading_status = 'COMPLETED'"); break;
      case 'paused': clauses.push("b.reading_status = 'PAUSED'"); break;
      case 'abandoned': clauses.push("b.reading_status = 'ABANDONED'"); break;
      case 'favorites': clauses.push('EXISTS (SELECT 1 FROM book_shelf bs JOIN shelf s ON s.id = bs.shelf_id WHERE bs.book_id = b.id AND s.name = ? AND s.kind = ?)'); params.push('收藏', 'system'); break;
      case 'uncategorized': clauses.push('b.category_id IS NULL'); break;
      case 'recent': /* 最近加入：按添加时间排序即可 */ break;
      default: break; // all
    }
    if (categoryId != null) {
      clauses.push('b.category_id = ?');
      params.push(categoryId);
    }
    if (format) {
      clauses.push('EXISTS (SELECT 1 FROM book_file bf WHERE bf.book_id = b.id AND bf.format = ?)');
      params.push(format);
    }
    if (query) {
      // LIKE 通配符转义：% / _ 按字面量匹配，避免用户输入把整库都搜出来
      clauses.push("(b.title LIKE ? ESCAPE '\\' OR b.author LIKE ? ESCAPE '\\')");
      const like = `%${String(query).replace(/[\\%_]/g, (c) => '\\' + c)}%`;
      params.push(like, like);
    }
    return { where: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', params };
  }

  listBooks({ view = 'all', query = '', sort = 'addedDesc', format = '', categoryId = null, offset = 0, limit = 60 } = {}) {
    const { where, params } = this.#viewFilter(view, query, format, categoryId);
    const orderSql =
      sort === 'titleAsc' ? 'b.title COLLATE NOCASE ASC'
      : sort === 'authorAsc' ? "b.author IS NULL, b.author = '', b.author COLLATE NOCASE ASC, b.title COLLATE NOCASE ASC"
      : sort === 'formatAsc' ? "(SELECT MIN(bf.format) FROM book_file bf WHERE bf.book_id = b.id AND bf.status != 'DUPLICATE') ASC, b.title COLLATE NOCASE ASC"
      : sort === 'sizeDesc' ? "(SELECT COALESCE(SUM(bf.size), 0) FROM book_file bf WHERE bf.book_id = b.id AND bf.status != 'DUPLICATE') DESC, b.title COLLATE NOCASE ASC"
      : sort === 'lastReadDesc' ? 'b.last_read_at IS NULL, b.last_read_at DESC'
      : 'b.created_at DESC, b.id DESC';
    const rows = this.db
      .prepare(
        `SELECT b.id, b.title, b.author, b.cover_path, b.reading_status, b.last_read_at, b.created_at, b.category_id,
                COALESCE(rp.progress, 0) AS progress,
                (SELECT GROUP_CONCAT(DISTINCT bf.format) FROM book_file bf WHERE bf.book_id = b.id AND bf.status != 'DUPLICATE') AS formats
         FROM book b
         LEFT JOIN reading_progress rp ON rp.book_id = b.id
         ${where}
         ORDER BY ${orderSql}
         LIMIT ? OFFSET ?`
      )
      .all(...params, limit, offset);
    return rows.map((r) => ({ ...r, formats: r.formats ? r.formats.split(',') : [] }));
  }

  countBooks({ view = 'all', query = '', format = '', categoryId = null } = {}) {
    const { where, params } = this.#viewFilter(view, query, format, categoryId);
    return this.db.prepare(`SELECT COUNT(*) AS n FROM book b ${where}`).get(...params).n;
  }

  getBook(id) {
    const book = this.db.prepare('SELECT * FROM book WHERE id = ?').get(id);
    if (!book) return null;
    const files = this.db
      .prepare("SELECT id, path, filename, format, size, status, status_detail AS statusDetail, file_modified_at FROM book_file WHERE book_id = ? AND status != 'DUPLICATE' ORDER BY id")
      .all(id);
    const progress = this.db.prepare('SELECT progress, position, last_opened_at, total_reading_time_ms FROM reading_progress WHERE book_id = ?').get(id) || null;
    const annotationRows = this.annotations.listAnnotations(id);
    const category = book.category_id ? this.db.prepare('SELECT id, name, parent_id FROM category WHERE id = ?').get(book.category_id) : null;
    const tags = this.db.prepare('SELECT t.id, t.name FROM tag t JOIN book_tag bt ON bt.tag_id = t.id WHERE bt.book_id = ?').all(id);
    return { ...book, files, progress, annotations: annotationRows, category, tags };
  }

  /** 库健康四计数（SPEC §17 Dashboard）。口径：元数据缺失 = 作者或出版社为空。 */
  health() {
    const count = (sql, ...params) => this.db.prepare(sql).get(...params).n;
    return {
      missing: count("SELECT COUNT(*) AS n FROM book_file WHERE status = 'MISSING'"),
      moved: count("SELECT COUNT(*) AS n FROM book_file WHERE status = 'MOVED'"),
      duplicates: count("SELECT COUNT(*) AS n FROM book_file WHERE status = 'DUPLICATE'"),
      errors: count("SELECT COUNT(*) AS n FROM book_file WHERE status = 'ERROR'"),
      uncategorized: count('SELECT COUNT(*) AS n FROM book WHERE category_id IS NULL'),
      metadataMissing: count("SELECT COUNT(*) AS n FROM book WHERE author IS NULL OR author = '' OR publisher IS NULL OR publisher = ''"),
      reviewPending: count('SELECT COUNT(*) AS n FROM review_queue WHERE resolved_at IS NULL'),
      totalBooks: count('SELECT COUNT(*) AS n FROM book'),
      totalFiles: count('SELECT COUNT(*) AS n FROM book_file'),
    };
  }

  listReviews() {
    return this.libraryIndex.listPendingReviews();
  }

  resolveReview(id, resolution) {
    return this.libraryIndex.resolveReview(id, resolution);
  }

  // ── 阅读器句柄管理（locator 数学只在这里做，渲染层只上报比例/页码）──

  async openReader(bookId) {
    const files = this.db
      .prepare("SELECT id, path, format FROM book_file WHERE book_id = ? AND status = 'AVAILABLE' ORDER BY id")
      .all(bookId);
    if (!files.length) throw new Error(`该书没有可打开的可用文件：book#${bookId}`);
    files.sort((a, b) => OPEN_FORMAT_PRIORITY.indexOf(a.format) - OPEN_FORMAT_PRIORITY.indexOf(b.format));

    // 逐格式尝试：主格式文件损坏/打不开时回退到下一个可用格式；全部失败回显每种格式原文
    const failures = [];
    let file = null;
    let adapter = null;
    for (const candidate of files) {
      try {
        const reader = createReader(candidate.format);
        await reader.open(candidate.path);
        file = candidate;
        adapter = reader;
        break;
      } catch (err) {
        const reason = (err && err.message) || String(err);
        failures.push(`${candidate.format.toUpperCase()}：${reason}`);
        console.error(`[reader] 打开文件失败（book#${bookId} file#${candidate.id} ${candidate.format} ${candidate.path}）：${reason}`);
      }
    }
    if (!file) throw new Error(`所有可用文件都无法打开：${failures.join('；')}`);
    const handle = this.nextHandle++;
    this.readerHandles.set(handle, { adapter, bookId, fileId: file.id, format: file.format });

    const session = this.readingProgress.openBook(bookId, file.id);
    const info = adapter.getDocumentInfo();
    const toc = await adapter.getToc();
    const entry = this.readerHandles.get(handle);
    let sections = null;
    if (file.format === 'epub') {
      // 先建 sectionIndex → 标题 Map，避免逐章在 toc 上线性 find（O(n²)）
      const tocTitleBySection = new Map();
      for (const t of Array.isArray(toc) ? toc : []) {
        const idx = t && t.locator ? t.locator.sectionIndex : null;
        if (idx != null && !tocTitleBySection.has(idx)) tocTitleBySection.set(idx, t.title || null);
      }
      sections = entry.adapter.sections.map((s, i) => ({
        index: i,
        bookId,
        title: tocTitleBySection.get(i) || null,
        html: s.html,
        textLength: s.text.length,
        cfi: entry.adapter.cfiFor(i),
      }));
    }
    return {
      handle,
      bookId,
      sessionId: session.sessionId,
      fileId: file.id,
      format: file.format,
      filePath: file.path,
      info,
      toc,
      sections,
      resume: session.resume,
      // 恢复点必须过一遍 normalizeLocator：CFI 优先反解，旧记录再走 charOffset + 文本锚点纠偏
      position: session.position ? adapter.normalizeLocator(session.position) : session.position,
      progress: session.progress,
      title: this.db.prepare('SELECT title FROM book WHERE id = ?').get(bookId).title,
      ...(file.format === 'mobi' ? { text: adapter.text } : {}),
    };
  }

  /** 渲染层上报 { sectionIndex?, page?, ratio? } → 主进程换算 locator 并落库。 */
  async saveReaderProgress(handle, payload) {
    const entry = this.readerHandles.get(handle);
    if (!entry) throw new Error(`阅读句柄不存在或已关闭：handle=${handle}`);
    const { adapter } = entry;
    const p = payload && typeof payload === 'object' ? payload : {};
    let locator;
    if (entry.format === 'pdf') {
      locator = adapter.normalizeLocator({ kind: 'pdf', page: p.page || 1 });
    } else {
      // sectionIndex / ratio 一律夹紧：越界上报不得让主进程 TypeError 或写坏进度
      const sectionIndex = entry.format === 'epub'
        ? Math.max(0, Math.min(adapter.sections.length - 1, Math.floor(Number(p.sectionIndex) || 0)))
        : 0;
      const section = entry.format === 'epub' ? adapter.sections[sectionIndex] : null;
      const textLength = section ? section.text.length : adapter.text.length;
      const ratio = Math.max(0, Math.min(1, Number(p.ratio) || 0));
      const charOffset = Math.max(0, Math.min(textLength, Math.round(ratio * textLength)));
      locator = entry.format === 'epub'
        ? adapter.normalizeLocator({ kind: 'epub', sectionIndex, charOffset, anchorText: section.text.slice(charOffset, charOffset + 32) })
        : adapter.normalizeLocator({ kind: 'txt', charOffset });
    }
    const progress = adapter.computeProgress(locator);
    this.readingProgress.saveProgress(entry.bookId, { fileId: entry.fileId, locator, progress });
    return { progress, locator };
  }

  async closeReader(handle, { sessionId, payload = null }) {
    const entry = this.readerHandles.get(handle);
    let last = null;
    let saveError = null;
    if (entry && payload) {
      try {
        last = await this.saveReaderProgress(handle, payload);
      } catch (err) {
        saveError = err;
      }
    }
    if (entry) {
      try {
        await entry.adapter.close();
      } catch (err) {
        console.error('[reader] 关闭阅读适配器失败:', err);
      }
      this.readerHandles.delete(handle);
    }
    if (sessionId != null) this.readingProgress.closeBook(sessionId, { locator: last ? last.locator : null, progress: last ? last.progress : null });
    if (saveError) throw new Error(`关闭前保存阅读进度失败：${saveError.message || saveError}`);
    return { ok: true };
  }

  /**
   * EPUB/TXT 全文索引回填（SPEC：搜索 P95 预建索引）。
   * 口径：可恢复（查缺补漏，不重排已索引）；同一进程只跑一次；后台执行不阻塞搜索首响（P-41）；
   * 单本失败仅告警不中断，结束时打印剩余数（错误可见，防止再出现"停在 1/51 的静默半成品"）。
   */
  backfillFullText() {
    if (this._ftsBackfillPromise) return this._ftsBackfillPromise;
    this._ftsBackfillPromise = this.#doBackfill()
      .catch((err) => console.error('[fts] 回填异常:', err.message))
      .finally(() => { this._ftsBackfillPromise = null; this._ftsBackfilled = true; });
    return this._ftsBackfillPromise;
  }

  async #doBackfill() {
    const fsp = require('node:fs/promises');
    const { decodeTextBuffer } = require('../core/util/text-decode');
    const { EpubReader } = require('../core/reader');
    let ok = 0;
    const failures = [];
    for (let round = 0; round < 3; round++) { // 最多 3 轮：本轮失败的下一轮不再重复卡死
      const missing = this.search.backfillFullText();
      if (!missing.length) break;
      for (const item of missing) {
        try {
          if (item.format === 'txt') {
            const buf = await fsp.readFile(item.path);
            this.search.indexFile(item.book_id, item.file_id, decodeTextBuffer(buf).text);
          } else if (item.format === 'epub') {
            const reader = new EpubReader();
            await reader.open(item.path);
            const text = reader.sections.map((s) => s.text).join(' ');
            this.search.indexFile(item.book_id, item.file_id, text);
            await reader.close();
          }
          ok++;
        } catch (err) {
          failures.push(`${item.path} → ${err.message}`);
        }
      }
    }
    const remaining = this.search.backfillFullText().length;
    console.log(`[fts] 全文回填完成：本轮成功 ${ok}，剩余未索引 ${remaining}${failures.length ? `，失败 ${failures.length} 条：` : ''}`);
    failures.forEach((f) => console.warn('[fts] 失败:', f));
  }

  /**
   * 库备份（SPEC §安全边界：数据只存本机，备份 = 用户主动导出到自选目录）。
   * 归档 = library.db（better-sqlite3 backup API 在线一致性快照）+ covers/ 全部封面。
   * 恢复口径：关闭应用后用备份覆盖 userData 下的同名文件（写入设置页说明）。
   */
  async createBackup(dir) {
    const fsp = require('node:fs/promises');
    const fs = require('node:fs');
    const path = require('node:path');
    const { buildZip } = require('../core/util/zip');
    if (!dir) throw new Error('备份目录为空');
    await fsp.mkdir(dir, { recursive: true });
    const tmpDb = path.join(this.userDataDir, `backup-tmp-${Date.now()}.db`);
    await this.db.backup(tmpDb);
    // 备份副本转 DELETE 日志模式：WAL 头的单文件在恢复时缺 -wal/-shm 会打不开（roundtrip 演练证伪过）
    const Database = require('better-sqlite3');
    const bk = new Database(tmpDb);
    bk.pragma('journal_mode = DELETE');
    bk.close();
    try {
      const entries = [{ name: 'library.db', data: await fsp.readFile(tmpDb) }];
      const covers = await fsp.readdir(this.coversDir).catch(() => []);
      for (const f of covers) {
        entries.push({ name: `covers/${f}`, data: await fsp.readFile(path.join(this.coversDir, f)) });
      }
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
      const out = path.join(dir, `pdl-backup-${stamp}.zip`);
      fs.writeFileSync(out, buildZip(entries));
      return { file: out, entries: entries.length };
    } finally {
      await fsp.rm(tmpDb, { force: true });
    }
  }

  // ── 冒烟自检（PDL_SMOKE=1：不开窗口，验证原生模块与服务装配，打印后退出）──

  selfCheck() {
    const tables = this.db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table'").get().n;
    const betterSqlite = (() => { try { return require('better-sqlite3/package.json').version; } catch { return 'unknown'; } })();
    return {
      ok: tables >= 15,
      dbPath: this.dbPath,
      appliedMigrations: this.appliedMigrations,
      tables,
      betterSqlite3: betterSqlite,
      services: ['libraryIndex', 'dedup', 'importService', 'scanner', 'fileSystem', 'readingProgress', 'annotations', 'search'].filter((k) => this[k]).length,
      roots: this.getRoots().length,
    };
  }
}

module.exports = { AppServices };
