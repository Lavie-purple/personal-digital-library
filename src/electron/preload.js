'use strict';

const { contextBridge, ipcRenderer } = require('electron');

/**
 * 渲染层唯一入口：固定方法集 = IPC 白名单的镜像（docs/architecture.md §6）。
 * 禁止新增通用 invoke 通道；每个方法对应 ipc.js 中显式注册的 channel。
 */
contextBridge.exposeInMainWorld('pdl', {
  appVersion: '0.1.0-stage4',
  // dialog
  pickFolder: () => ipcRenderer.invoke('dialog:pickFolder'),
  // settings
  getSettings: () => ipcRenderer.invoke('settings:get'),
  // library roots
  listRoots: () => ipcRenderer.invoke('library:listRoots'),
  addRoot: (dir) => ipcRenderer.invoke('library:addRoot', { dir }),
  removeRoot: (dir) => ipcRenderer.invoke('library:removeRoot', { dir }),
  // scan
  startScan: (roots) => ipcRenderer.invoke('scan:start', { roots }),
  onScanProgress: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('scan:progress', listener);
    return () => ipcRenderer.removeListener('scan:progress', listener);
  },
  // library
  listBooks: (params) => ipcRenderer.invoke('library:listBooks', params),
  countBooks: (params) => ipcRenderer.invoke('library:countBooks', params),
  getBook: (id) => ipcRenderer.invoke('library:getBook', { id }),
  getHealth: () => ipcRenderer.invoke('library:health'),
  // review
  listReviews: () => ipcRenderer.invoke('review:list'),
  resolveReview: (id, resolution) => ipcRenderer.invoke('review:resolve', { id, resolution }),
  // fs
  moveFile: (fileId, targetDir) => ipcRenderer.invoke('fs:moveFile', { fileId, targetDir }),
  renameFile: (fileId, newFilename) => ipcRenderer.invoke('fs:renameFile', { fileId, newFilename }),
  deleteFile: (fileId, mode) => ipcRenderer.invoke('fs:deleteFile', { fileId, mode }),
  // reader
  openReader: (bookId) => ipcRenderer.invoke('reader:open', { bookId }),
  saveReaderProgress: (handle, payload) => ipcRenderer.invoke('reader:saveProgress', { handle, payload }),
  closeReader: (handle, sessionId, payload) => ipcRenderer.invoke('reader:close', { handle, sessionId, payload }),
  // reader text
  readTextFile: (filePath) => ipcRenderer.invoke('reader:readTextFile', { filePath }),
  // annotations
  addAnnotation: (payload) => ipcRenderer.invoke('annotations:add', payload),
  listAnnotations: (bookId) => ipcRenderer.invoke('annotations:list', { bookId }),
});
