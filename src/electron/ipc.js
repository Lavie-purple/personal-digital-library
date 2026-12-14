'use strict';

/**
 * IPC 白名单（docs/architecture.md §6）：channel 命名 domain:action，全部显式注册；
 * 渲染层经 preload 的 contextBridge 拿到的是固定方法集，不是通用 invoke。
 */

function registerIpcHandlers(ipcMain, services, { dialog, shell, getWebContents }) {
  const handle = (channel, fn) => {
    ipcMain.handle(channel, async (_event, payload) => {
      try {
        return { ok: true, data: await fn(payload || {}) };
      } catch (err) {
        // 错误原文必须回显（AGENTS.md 排障纪律）：message 带底层原因
        return { ok: false, error: err && err.message ? err.message : String(err) };
      }
    });
  };

  handle('dialog:pickFolder', async () => {
    const result = await dialog.showOpenDialog({ properties: ['openDirectory'] });
    if (result.canceled || !result.filePaths.length) return null;
    return result.filePaths[0];
  });

  handle('settings:get', () => ({
    userDataDir: services.userDataDir,
    coversDir: services.coversDir,
    config: services.config,
    configPath: services.configPath,
  }));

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
  handle('fs:deleteFile', ({ fileId, mode }) => services.fileSystem.deleteFile(fileId, { mode }));

  handle('reader:open', ({ bookId }) => services.openReader(bookId));
  handle('reader:saveProgress', ({ handle, payload }) => services.saveReaderProgress(handle, payload));
  handle('reader:close', ({ handle, sessionId, payload }) => services.closeReader(handle, { sessionId, payload }));
  handle('reader:search', ({ handle, query, limit }) => {
    const entry = services.readerHandles.get(handle);
    if (!entry) throw new Error(`阅读句柄不存在或已关闭：handle=${handle}`);
    return entry.adapter.searchInDocument(String(query || ''), { limit: limit || 100 });
  });

  handle('reader:readPdfFile', async ({ filePath }) => {
    const fsp = require('node:fs/promises');
    const buf = await fsp.readFile(filePath);
    return new Uint8Array(buf);
  });

  handle('reader:readTextFile', async ({ filePath }) => {
    const fsp = require('node:fs/promises');
    const { decodeTextBuffer } = require('../core/util/text-decode');
    const buf = await fsp.readFile(filePath);
    return decodeTextBuffer(buf).text;
  });

  // 全文回填改为后台执行（P-41：不阻塞搜索首响）；已在跑则幂等
  handle('search:query', async ({ query, limit }) => {
    if (!services._ftsBackfilled) services.backfillFullText().catch(() => {});
    return services.search.search(query, { limit });
  });

  handle('search:query_legacy', ({ query, limit }) => services.search.search(query, { limit }));

  // PDF 全文回填（渲染层逐页提取后上报；主进程查重 + 入库）
  handle('search:hasFullText', ({ fileId }) => !!services.db.prepare('SELECT 1 FROM fts_fulltext WHERE file_id = ?').get(fileId));
  handle('search:indexFile', ({ bookId, fileId, text }) => services.search.indexFile(bookId, fileId, String(text || '')));

  // AI 元数据补全（SPEC v1.2）：config 受控写入（键白名单）+ 单书补全
  handle('config:set', ({ key, value }) => {
    const ALLOWED = new Set(['aiApiKey', 'aiModel', 'aiApiBase', 'uiTheme', 'uiShowcaseMode']);
    if (!ALLOWED.has(key)) throw new Error(`不允许写入的配置项：${key}`);
    const { saveConfigOverride } = require('../core/config');
    const { values } = saveConfigOverride(services.userDataDir, { [key]: String(value ?? '') });
    services.config = values; // 进程内即时生效
    return { ok: true };
  });
  handle('metadata:aiComplete', ({ bookId }) => services.metadataAi.completeBook(Number(bookId)));
  // 批量 AI 补全：后台串行跑，进度经 webContents 推送（防 invoke 长等待无反馈）
  handle('metadata:aiBatch', ({ limit }) => {
    if (services._aiBatchRunning) return { kicked: false, reason: '已有批次在运行' };
    services._aiBatchRunning = true;
    const send = (payload) => { try { getWebContents?.()?.send('ai-batch-progress', payload); } catch { /* 窗口已关 */ } };
    services.metadataAi.completeBatch(Number(limit) || 20, (p) => send({ type: 'progress', ...p }))
      .then((summary) => send({ type: 'done', summary }))
      .catch((err) => send({ type: 'error', message: String(err.message || err) }))
      .finally(() => { services._aiBatchRunning = false; });
    return { kicked: true };
  });
  // 库备份
  handle('backup:create', ({ dir }) => services.createBackup(dir));
  // 数据视角（Q）+ 标注导出
  handle('stats:daily', ({ days }) => services.readingProgress.dailySeries(Number(days) || 14));
  handle('stats:formats', () => services.readingProgress.formatDistribution());
  handle('annotations:exportMarkdown', ({ dir }) => services.annotations.exportMarkdown(dir));
  handle('annotations:setConcepts', ({ annotationId, concepts }) => services.annotations.setConcepts(Number(annotationId), concepts));
  handle('annotations:listAll', () => services.annotations.listAllWithBook());
  // 分类整理引擎（preview-first：plan 只读；apply 必须带 planId，指纹不符拒绝）
  handle('organizer:plan', ({ rootDir, template }) => services.organizer.plan(rootDir, template));
  handle('organizer:apply', (planResult) => services.organizer.apply(planResult));
  // Open Library 封面补全（免密钥）
  handle('covers:openlibrary', ({ limit }) => services.metadataAi.fetchOpenLibraryCovers(Number(limit) || 50));
  // 设置页：配置读取（密钥只回 whether-set，不回明文）+ 应用信息 + 索引状态
  handle('config:get', () => {
    const c = services.config;
    return { aiApiBase: c.aiApiBase, aiModel: c.aiModel, hasApiKey: !!c.aiApiKey, uiTheme: c.uiTheme === 'night' ? 'night' : 'light', uiShowcaseMode: c.uiShowcaseMode || 'wall' };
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
    const run = services.db.transaction(() => {
      const stmt = services.db.prepare("UPDATE book SET reading_status = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id = ?");
      for (const id of bookIds) stmt.run(status, id);
    });
    run();
    return { updated: bookIds.length };
  });

  handle('library:batchShelf', ({ bookIds, shelfName }) => {
    const shelfId = services.libraryIndex.createShelf(shelfName);
    for (const id of bookIds) services.libraryIndex.assignShelf(id, shelfId);
    return { added: bookIds.length };
  });

  handle('cover:save', async ({ bookId, base64 }) => {
    const fsp = require('node:fs/promises');
    const path = require('node:path');
    const idx = base64.indexOf(',');
    const b64data = idx >= 0 ? base64.substring(idx + 1) : base64;
    const buf = Buffer.from(b64data, 'base64');
    const coverPath = path.join(services.coversDir, 'book_' + bookId + '.jpg');
    await fsp.writeFile(coverPath, buf);
    services.db.prepare('UPDATE book SET cover_path = ? WHERE id = ?').run(coverPath, bookId);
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
