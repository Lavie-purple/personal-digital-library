'use strict';
// Electron 主进程入口（壳）。
// 架构约束（docs/architecture.md）：核心业务在 src/core，禁止 require('electron')；
// 主进程只负责窗口、生命周期与 IPC 装配，业务能力经 FileSystemService 等服务暴露。
const { app, BrowserWindow } = require('electron');
const path = require('node:path');
const fs = require('node:fs');

function createWindow() {
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 1024, // SPEC §4 默认值：最小窗口宽度 1024px
    minHeight: 640,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  const rendererIndex = path.join(__dirname, '..', 'renderer', 'index.html');
  if (fs.existsSync(rendererIndex)) {
    win.loadFile(rendererIndex);
  } else {
    win.loadURL(
      'data:text/html;charset=utf-8,' +
        encodeURIComponent(
          '<h1>Personal Digital Library</h1><p>核心层开发中（阶段 1）：UI 未接入。</p>'
        )
    );
  }
}

app.whenReady().then(createWindow);
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
app.on('second-instance', () => {
  // 单实例约定：重复启动聚焦已有窗口（配合 requestSingleInstanceLock 使用，UI 阶段接入）
});
