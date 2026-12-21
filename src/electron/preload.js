'use strict';

const { contextBridge, ipcRenderer } = require('electron');

/**
 * 渲染层唯一入口：固定方法集 = IPC 白名单的镜像。
 * invoke 自动解包 {ok, data/error} → 渲染层拿到的直接是业务数据。
 * 错误统一 throw Error，让调用方用 try-catch 或 .catch 处理。
 */
const invoke = (channel, payload) =>
  ipcRenderer.invoke(channel, payload).then((r) => {
    if (r && r.ok) return r.data;
    throw new Error(r && r.error ? r.error : `IPC ${channel} 未知错误`);
  });

contextBridge.exposeInMainWorld('pdl', {
  appVersion: '0.1.0',
  // dialog
  pickFolder: () => invoke('dialog:pickFolder'),
  pickFile: () => invoke('dialog:pickFile'),
  // settings
  getSettings: () => invoke('settings:get'),
  // library roots
  listRoots: () => invoke('library:listRoots'),
  addRoot: (dir) => invoke('library:addRoot', { dir }),
  removeRoot: (dir) => invoke('library:removeRoot', { dir }),
  // scan
  startScan: (roots) => invoke('scan:start', { roots }),
  reconcileChanges: (roots) => invoke('scan:reconcile', { roots }),
  onScanProgress: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('scan:progress', listener);
    return () => ipcRenderer.removeListener('scan:progress', listener);
  },
  // library
  listBooks: (params) => invoke('library:listBooks', params),
  countBooks: (params) => invoke('library:countBooks', params),
  getBook: (id) => invoke('library:getBook', { id }),
  getHealth: () => invoke('library:health'),
  // review
  listReviews: () => invoke('review:list'),
  resolveReview: (id, resolution) => invoke('review:resolve', { id, resolution }),
  // fs
  moveFile: (fileId, targetDir) => invoke('fs:moveFile', { fileId, targetDir }),
  renameFile: (fileId, newFilename) => invoke('fs:renameFile', { fileId, newFilename }),
  relinkFile: (fileId, newPath) => invoke('fs:relinkFile', { fileId, newPath }),
  deleteFile: (fileId, mode) => invoke('fs:deleteFile', { fileId, mode }),
  // reader
  openReader: (bookId) => invoke('reader:open', { bookId }),
  saveReaderProgress: (handle, payload) => invoke('reader:saveProgress', { handle, payload }),
  closeReader: (handle, sessionId, payload) => invoke('reader:close', { handle, sessionId, payload }),
  searchInReader: (handle, query, limit) => invoke('reader:search', { handle, query, limit }),
  // reader text
  readPdfFile: (filePath) => invoke('reader:readPdfFile', { filePath }),
  readTextFile: (filePath) => invoke('reader:readTextFile', { filePath }),
  // search
  search: (query, limit) => invoke('search:query', { query, limit }),
  hasFullText: (fileId) => invoke('search:hasFullText', { fileId }),
  indexFullText: (payload) => invoke('search:indexFile', payload),
  // batch
  batchStatus: (bookIds, status) => invoke('library:batchStatus', { bookIds, status }),
  batchShelf: (bookIds, shelfName) => invoke('library:batchShelf', { bookIds, shelfName }),
  // categories
  listCategories: () => invoke('category:list'),
  createCategory: (name) => invoke('category:create', { name }),
  renameCategory: (categoryId, name) => invoke('category:rename', { categoryId, name }),
  deleteCategory: (categoryId) => invoke('category:delete', { categoryId }),
  assignCategory: (bookIds, categoryId) => invoke('category:assign', { bookIds, categoryId }),
  // tags
  listTags: () => invoke('tag:list'),
  assignTag: (bookIds, name) => invoke('tag:assign', { bookIds, name }),
  detachTag: (bookId, tagId) => invoke('tag:detach', { bookId, tagId }),
  // stats
  libraryStats: () => invoke('stats:library'),
  // ai metadata
  setConfig: (key, value) => invoke('config:set', { key, value }),
  aiCompleteMetadata: (bookId) => invoke('metadata:aiComplete', { bookId }),
  getConfig: () => invoke('config:get'),
  getAppInfo: () => invoke('app:info'),
  getBackfillStatus: () => invoke('search:backfillStatus'),
  reindexFullText: () => invoke('search:reindex'),
  startAiBatch: (limit) => invoke('metadata:aiBatch', { limit }),
  onAiBatchProgress: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('ai-batch-progress', listener);
    return () => ipcRenderer.removeListener('ai-batch-progress', listener);
  },
  onNavCommand: (callback) => {
    const listener = (_event, direction) => callback(direction);
    ipcRenderer.on('nav:command', listener);
    return () => ipcRenderer.removeListener('nav:command', listener);
  },
  createBackup: (dir) => invoke('backup:create', { dir }),
  exportPackage: (dir, mode) => invoke('package:export', { dir, mode }),
  importPackage: (dir) => invoke('package:import', { dir }),
  getDailySeries: (days) => invoke('stats:daily', { days }),
  getMonthlyStats: () => invoke('stats:monthly'),
  getFormatDistribution: () => invoke('stats:formats'),
  exportAnnotations: (dir) => invoke('annotations:exportMarkdown', { dir }),
  setAnnotationConcepts: (annotationId, concepts) => invoke('annotations:setConcepts', { annotationId, concepts }),
  listAllAnnotations: () => invoke('annotations:listAll'),
  deleteAnnotation: (id) => invoke('annotations:delete', { id }),
  // organizer + open library covers
  organizerPlan: (rootDir, template) => invoke('organizer:plan', { rootDir, template }),
  organizerApply: (planResult) => invoke('organizer:apply', planResult),
  fetchOpenLibraryCovers: (limit) => invoke('covers:openlibrary', { limit }),
  // cover
  saveCover: (bookId, base64) => invoke('cover:save', { bookId, base64 }),
  // annotations
  addAnnotation: (payload) => invoke('annotations:add', payload),
  listAnnotations: (bookId) => invoke('annotations:list', { bookId }),
});
