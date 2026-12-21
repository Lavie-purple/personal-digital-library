'use strict';

const path = require('node:path');
const fsp = require('node:fs/promises');

/**
 * IPC 白名单（docs/architecture.md §6）：channel 命名 domain:action，全部显式注册；
 * 渲染层经 preload 的 contextBridge 拿到的是固定方法集，不是通用 invoke。
 */
function registerIpcHandlers(ipcMain, services, { dialog, shell, getWebContents, logger }) {
  const isInsideAny = (absPath, roots) => {
    const target = path.resolve(absPath).toLowerCase();
    return roots.some((root) => {
      const r = path.resolve(root).toLowerCase();
      return target === r || target.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
    });
  };
  const allowedRoots = () => [services.userDataDir, ...services.getRoots()];
  const positiveInt = (value, label) => {
    const n = Number(value);
    if (!Number.isInteger(n) || n <= 0) throw new Error(`${label} 必须为正整数：${value}`);
    return n;
  };
  const intList = (arr, label) => {
    if (!Array.isArray(arr) || !arr.length) throw new Error(`${label} 必须为非空数组`);
    return arr.map((x) => positiveInt(x, label));
  };
  const resolveReadableFile = async (filePath) => {
    if (typeof filePath !== 'string' || !filePath.trim()) throw new Error('filePath 必须为非空字符串');
    const row = services.db.prepare("SELECT id FROM book_file WHERE path = ? AND status = 'AVAILABLE'").get(filePath);
    if (!row) throw new Error(`文件未登记为可读（book_file AVAILABLE 无匹配）：${filePath}`);
    let real;
    try {
      real = await fsp.realpath(filePath);
    } catch (err) {
      throw new Error(`文件不存在或不可读：${filePath}（${err.message}）`);
    }
    if (!isInsideAny(real, allowedRoots())) throw new Error(`文件真实路径超出允许范围（数据目录/库根）：${real}`);
    const stat = await fsp.stat(real);
    if (!stat.isFile()) throw new Error(`目标不是普通文件：${real}`);
    return real;
  };

  const handle = (channel, fn) => {
    ipcMain.handle(channel, async (_event, payload) => {
      const startedAt = Date.now();
      try {
        const data = await fn(payload || {});
        // 只留 channel/耗时/成败进环形缓冲，不记 payload（可能含文件路径与隐私）
        if (logger) logger.ipc(channel, { ok: true, ms: Date.now() - startedAt });
        return { ok: true, data };
      } catch (err) {
        // 错误原文必须回显（AGENTS.md 排障纪律）：message 带底层原因
        const message = err && err.message ? err.message : String(err);
        console.error(`[ipc] ${channel} 失败: ${message}`);
        if (logger) {
          logger.ipc(channel, { ok: false, ms: Date.now() - startedAt, error: message });
          // 失败必落盘：用户报"某个功能不好使"时，这一行就是唯一的现场证据
          logger.error('ipc 失败', { channel, ms: Date.now() - startedAt, error: message });
        }
        return { ok: false, error: message };
      }
    });
  };

  handle('dialog:pickFolder', async () => {
    const result = await dialog.showOpenDialog({ properties: ['openDirectory'] });
    if (result.canceled || !result.filePaths.length) return null;
    return result.filePaths[0];
  });
  handle('dialog:pickFile', async () => {
    const result = await dialog.showOpenDialog({ properties: ['openFile'] });
    if (result.canceled || !result.filePaths.length) return null;
    return result.filePaths[0];
  });

  handle('settings:get', () => {
    const { aiApiKey, ...safeConfig } = services.config;
    return {
      userDataDir: services.userDataDir,
      coversDir: services.coversDir,
      config: { ...safeConfig, hasApiKey: !!aiApiKey },
      configPath: services.configPath,
    };
  });

  handle('library:listRoots', () => services.getRoots());
  handle('library:addRoot', ({ dir }) => services.addRoot(dir));
  handle('library:removeRoot', ({ dir }) => services.removeRoot(dir));

  handle('scan:start', async ({ roots } = {}) => {
    const targets = roots && roots.length ? roots : services.getRoots();
    if (!targets.length) throw new Error('尚未登记任何图书馆目录，请先添加');
    const sender = getWebContents();
    const report = await services.scanner.scanRoots(targets, {
      onProgress: (progress) => {
        if (sender && !sender.isDestroyed()) sender.send('scan:progress', progress);
      },
    });
    return report;
  });

  handle('scan:reconcile', async ({ roots } = {}) => {
    const targets = roots && roots.length ? roots : services.getRoots();
    if (!targets.length) throw new Error('尚未登记任何图书馆目录，请先添加');
    return services.scanner.reconcileChanges(targets);
  });

  handle('library:listBooks', ({ view, query, sort, format, categoryId, offset, limit }) =>
    services.listBooks({ view, query, sort, format, categoryId, offset, limit }));
  handle('library:countBooks', ({ view, query, format, categoryId }) => services.countBooks({ view, query, format, categoryId }));
  handle('library:getBook', ({ id }) => services.getBook(id));
  handle('library:health', () => services.health());
  handle('category:list', () => services.libraryIndex.listCategories());
  handle('category:create', ({ name }) => services.libraryIndex.createCategory(name));
  handle('category:rename', ({ categoryId, name }) => services.libraryIndex.renameCategory(categoryId, name));
  handle('category:delete', ({ categoryId }) => services.libraryIndex.deleteCategory(categoryId));
  handle('category:assign', ({ bookIds, categoryId }) => services.libraryIndex.assignCategoryBatch(bookIds, categoryId));
  handle('stats:library', () => services.readingProgress.libraryStats());
  handle('tag:list', () => services.libraryIndex.listTags());
  handle('tag:assign', ({ bookIds, name }) => services.libraryIndex.attachTagBatch(bookIds, name));
  handle('tag:detach', ({ bookId, tagId }) => services.libraryIndex.detachTag(bookId, tagId));

  handle('review:list', () => services.listReviews());
  handle('review:resolve', ({ id, resolution }) => services.resolveReview(id, resolution));

  handle('fs:moveFile', async ({ fileId, targetDir }) => {
    const result = await services.fileSystem.move(fileId, targetDir);
    return result;
  });
  handle('fs:renameFile', ({ fileId, newFilename }) => services.fileSystem.rename(fileId, newFilename));
  handle('fs:relinkFile', async ({ fileId, newPath }) => {
    const id = positiveInt(fileId, 'fileId');
    if (typeof newPath !== 'string' || !newPath.trim()) throw new Error('newPath 必须为非空字符串');
    const abs = path.resolve(newPath);
    if (!isInsideAny(abs, allowedRoots())) {
      throw new Error(`重新定位目标超出允许范围（数据目录/库根）：${abs}（请先把所在目录添加为图书馆目录）`);
    }
    return services.fileSystem.relink(id, abs);
  });
  handle('fs:deleteFile', ({ fileId, mode }) => {
    if (mode !== undefined && typeof mode !== 'string') {
      throw new Error(`删除模式必须为字符串 'trash' 或 'permanent'，收到：${typeof mode}`);
    }
    const m = mode === undefined ? 'trash' : mode;
    if (m !== 'trash' && m !== 'permanent') throw new Error(`不支持的删除模式：${m}（仅支持 trash / permanent）`);
    return services.fileSystem.deleteFile(positiveInt(fileId, 'fileId'), { mode: m });
  });

  handle('reader:open', ({ bookId }) => services.openReader(bookId));
  handle('reader:saveProgress', ({ handle, payload }) => services.saveReaderProgress(handle, payload));
  handle('reader:close', ({ handle, sessionId, payload }) => services.closeReader(handle, { sessionId, payload }));
  handle('reader:search', ({ handle, query, limit }) => {
    const entry = services.readerHandles.get(handle);
    if (!entry) throw new Error(`阅读句柄不存在或已关闭：handle=${handle}`);
    return entry.adapter.searchInDocument(String(query || ''), { limit: limit || 100 });
  });

  handle('reader:readPdfFile', async ({ filePath }) => {
    const real = await resolveReadableFile(filePath);
    const buf = await fsp.readFile(real);
    return new Uint8Array(buf);
  });

  handle('reader:readTextFile', async ({ filePath }) => {
    const { decodeTextBuffer } = require('../core/util/text-decode');
    const real = await resolveReadableFile(filePath);
    const buf = await fsp.readFile(real);
    return decodeTextBuffer(buf).text;
  });

  // 全文回填改为后台执行（P-41：不阻塞搜索首响）；已在跑则幂等
  handle('search:query', async ({ query, limit }) => {
    if (!services._ftsBackfilled) services.backfillFullText().catch(() => {});
    return services.search.search(query, { limit });
  });

  // PDF 全文回填（渲染层逐页提取后上报；主进程查重 + 入库）
  handle('search:hasFullText', ({ fileId }) => !!services.db.prepare('SELECT 1 FROM fts_fulltext WHERE file_id = ?').get(positiveInt(fileId, 'fileId')));
  handle('search:indexFile', ({ bookId, fileId, text }) => {
    const bId = positiveInt(bookId, 'bookId');
    const fId = positiveInt(fileId, 'fileId');
    const row = services.db.prepare('SELECT book_id FROM book_file WHERE id = ?').get(fId);
    if (!row || row.book_id !== bId) throw new Error(`fileId=${fId} 不属于 bookId=${bId}`);
    return services.search.indexFile(bId, fId, String(text || ''));
  });

  // AI 元数据补全（SPEC v1.2）：config 受控写入（键白名单）+ 单书补全
  handle('config:set', ({ key, value }) => {
    const ALLOWED = new Set(['aiApiKey', 'aiModel', 'aiApiBase', 'uiTheme', 'uiShowcaseMode', 'watchAutoImport', 'dailyGoalMinutes']);
    if (!ALLOWED.has(key)) throw new Error(`不允许写入的配置项：${key}`);
    const raw = value == null ? '' : String(value).trim();
    if (key === 'aiApiBase' && raw) {
      let parsed;
      try { parsed = new URL(raw); } catch { throw new Error(`aiApiBase 必须为 http(s) URL：${raw}`); }
      const host = parsed.hostname.toLowerCase();
      const isLocal = host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
      // 密钥随请求头发送：明文 HTTP 只允许本机回环地址，其余必须 HTTPS
      if (!(parsed.protocol === 'https:' || (parsed.protocol === 'http:' && isLocal))) {
        throw new Error(`aiApiBase 必须为 https URL（本机地址可用 http）：${raw}`);
      }
    }
    if (key === 'uiTheme' && !['night', 'light', ''].includes(raw)) throw new Error(`uiTheme 只允许 night / light / 留空：${raw}`);
    if (key === 'uiShowcaseMode' && raw && !/^[a-z]{1,32}$/.test(raw)) throw new Error(`uiShowcaseMode 格式非法：${raw}`);
    if (key === 'watchAutoImport' && !['true', 'false'].includes(raw)) throw new Error(`watchAutoImport 只允许 true / false：${raw}`);
    if (key === 'dailyGoalMinutes') {
      const n = Number(raw);
      if (raw === '' || !Number.isInteger(n) || n < 1 || n > 600) throw new Error(`dailyGoalMinutes 必须为 1–600 的整数：${raw}`);
      const { saveConfigOverride } = require('../core/config');
      const { values } = saveConfigOverride(services.userDataDir, { dailyGoalMinutes: n });
      services.config = values;
      return { ok: true, dailyGoalMinutes: n };
    }
    const { saveConfigOverride } = require('../core/config');
    let stored = raw === '' ? undefined : raw; // 留空 = 删除覆盖，回落默认值
    if (key === 'watchAutoImport') stored = raw === 'true';
    const { values } = saveConfigOverride(services.userDataDir, { [key]: stored });
    services.config = values; // 进程内即时生效
    return { ok: true };
  });
  handle('metadata:aiComplete', ({ bookId }) => services.metadataAi.completeBook(positiveInt(bookId, 'bookId')));
  // 批量 AI 补全：后台串行跑，进度经 webContents 推送（防 invoke 长等待无反馈）
  handle('metadata:aiBatch', ({ limit }) => {
    if (services._aiBatchRunning) return { kicked: false, reason: '已有批次在运行' };
    services._aiBatchRunning = true;
    const n = Number(limit);
    const batchLimit = Number.isFinite(n) ? Math.min(200, Math.max(1, Math.floor(n))) : 20;
    const send = (payload) => { try { getWebContents?.()?.send('ai-batch-progress', payload); } catch { /* 窗口已关 */ } };
    services.metadataAi.completeBatch(batchLimit, (p) => send({ type: 'progress', ...p }))
      .then((summary) => send({ type: 'done', summary }))
      .catch((err) => send({ type: 'error', message: String(err.message || err) }))
      .finally(() => { services._aiBatchRunning = false; });
    return { kicked: true };
  });
  // 库备份
  handle('backup:create', ({ dir }) => services.createBackup(dir));
  // Library Package 导出 / 导入（SPEC §20）
  handle('package:export', ({ dir, mode }) => {
    if (typeof dir !== 'string' || !dir.trim()) throw new Error('导出目录为空');
    const m = mode === undefined ? 'metadata' : mode;
    if (m !== 'metadata' && m !== 'full') throw new Error(`未知导出模式：${m}（仅支持 metadata / full）`);
    return services.packageService.exportPackage(dir, { mode: m });
  });
  handle('package:import', ({ dir }) => {
    if (typeof dir !== 'string' || !dir.trim()) throw new Error('导入目录为空');
    return services.packageService.importPackage(dir);
  });
  // 数据视角（Q）+ 标注导出
  handle('stats:daily', ({ days }) => {
    const n = Number(days);
    return services.readingProgress.dailySeries(Number.isFinite(n) ? Math.min(366, Math.max(1, Math.floor(n))) : 14);
  });
  handle('stats:formats', () => services.readingProgress.formatDistribution());
  handle('stats:monthly', () => services.readingProgress.monthlyStats());
  handle('annotations:delete', ({ id }) => services.annotations.deleteAnnotation(positiveInt(id, 'id')));
  handle('annotations:exportMarkdown', ({ dir }) => services.annotations.exportMarkdown(dir));
  handle('annotations:setConcepts', ({ annotationId, concepts }) =>
    services.annotations.setConcepts(positiveInt(annotationId, 'annotationId'), concepts));
  handle('annotations:listAll', () => services.annotations.listAllWithBook());
  // 分类整理引擎（preview-first：plan 只读；apply 必须带 planId，指纹不符拒绝）
  handle('organizer:plan', ({ rootDir, template }) => services.organizer.plan(rootDir, template));
  handle('organizer:apply', (planResult) => services.organizer.apply(planResult));
  // Open Library 封面补全（免密钥）
  handle('covers:openlibrary', ({ limit }) => {
    const n = Number(limit);
    return services.metadataAi.fetchOpenLibraryCovers(Number.isFinite(n) ? Math.min(500, Math.max(1, Math.floor(n))) : 50);
  });
  // 设置页：配置读取（密钥只回 whether-set，不回明文）+ 应用信息 + 索引状态
  handle('config:get', () => {
    const c = services.config;
    return { aiApiBase: c.aiApiBase, aiModel: c.aiModel, hasApiKey: !!c.aiApiKey, uiTheme: c.uiTheme === 'night' ? 'night' : 'light', uiShowcaseMode: c.uiShowcaseMode || 'wall', watchAutoImport: c.watchAutoImport !== false, dailyGoalMinutes: Number(c.dailyGoalMinutes) || 30 };
  });
  handle('app:info', () => {
    const { version } = require('../../package.json');
    return { version, userDataDir: services.userDataDir, dbPath: services.dbPath };
  });
  handle('search:backfillStatus', () => {
    const row = services.db.prepare(`
      SELECT (SELECT COUNT(*) FROM book_file WHERE status = 'AVAILABLE' AND format IN ('epub','txt')) AS total,
             (SELECT COUNT(DISTINCT file_id) FROM fts_fulltext) AS indexed
    `).get();
    return row;
  });
  handle('search:reindex', () => { services._ftsBackfilled = false; services.backfillFullText(); return { kicked: true }; });

  handle('library:batchStatus', ({ bookIds, status }) => {
    const VALID = new Set(['UNREAD', 'READING', 'COMPLETED', 'PAUSED', 'ABANDONED']);
    if (!VALID.has(status)) throw new Error(`无效的阅读状态：${status}（允许 ${[...VALID].join('/')}）`);
    const ids = intList(bookIds, 'bookIds');
    const run = services.db.transaction(() => {
      const stmt = services.db.prepare("UPDATE book SET reading_status = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id = ?");
      for (const id of ids) stmt.run(status, id);
    });
    run();
    return { updated: ids.length };
  });

  handle('library:batchShelf', ({ bookIds, shelfName }) => {
    const ids = intList(bookIds, 'bookIds');
    if (typeof shelfName !== 'string' || !shelfName.trim()) throw new Error('shelfName 必须为非空字符串');
    const shelfId = services.libraryIndex.createShelf(shelfName.trim());
    for (const id of ids) services.libraryIndex.assignShelf(id, shelfId);
    return { added: ids.length };
  });

  handle('cover:save', async ({ bookId, base64 }) => {
    const id = positiveInt(bookId, 'bookId');
    const exists = services.db.prepare('SELECT id FROM book WHERE id = ?').get(id);
    if (!exists) throw new Error(`book 不存在：id=${id}`);
    if (typeof base64 !== 'string' || !/^data:image\/(?:jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(base64)) {
      throw new Error('封面数据必须为 jpeg/png/webp 的 base64 data URI');
    }
    const buf = Buffer.from(base64.slice(base64.indexOf(',') + 1), 'base64');
    if (!buf.length || buf.length > 5 * 1024 * 1024) throw new Error(`封面大小超出范围（1B–5MB）：${buf.length} 字节`);
    await fsp.mkdir(services.coversDir, { recursive: true });
    const coverPath = path.join(services.coversDir, `book_${id}.jpg`);
    await fsp.writeFile(coverPath, buf);
    services.db.prepare('UPDATE book SET cover_path = ? WHERE id = ?').run(coverPath, id);
    return { coverPath };
  });

  handle('annotations:add', (p) => services.annotations.addAnnotation(p));
  handle('annotations:list', ({ bookId }) => services.annotations.listAnnotations(bookId));

  // 回收站适配器注入（SPEC §4 默认值 7）
  if (shell && typeof shell.trashItem === 'function') {
    services.injectTrashAdapter({ trash: (filePath) => shell.trashItem(filePath) });
  }
}

module.exports = { registerIpcHandlers };
