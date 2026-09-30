'use strict';

const { app, BrowserWindow, protocol, ipcMain, net, dialog, shell } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');
const { AppServices } = require('./services');
const { registerIpcHandlers } = require('./ipc');

// 自定义协议要赶在 app ready 前注册为特权协议（封面/书文件经它供给渲染层，且受目录白名单约束）
protocol.registerSchemesAsPrivileged([
  { scheme: 'pdl-file', privileges: { standard: false, secure: true, supportFetchAPI: true, stream: true } },
]);

const gotLock = app.requestSingleInstanceLock();
// SPEC §6：数据目录固定 %APPDATA%/PersonalDigitalLibrary（setName 在部分版本不影响已解析的 userData，显式 setPath 才可靠）
app.setPath('userData', path.join(app.getPath('appData'), 'PersonalDigitalLibrary'));
if (!gotLock) {
  app.quit();
}

let services = null;
let mainWindow = null;

function allowedPath(absPath) {
  // 白名单：数据目录（封面/派生文件）+ 已登记的库根（书文件）。其余一律拒绝。
  const normalized = path.normalize(absPath).toLowerCase();
  const roots = [services.userDataDir, ...services.getRoots()].map((p) => path.normalize(p).toLowerCase());
  return roots.some((root) => normalized === root || normalized.startsWith(root + path.sep));
}

function registerFileProtocol() {
  protocol.handle('pdl-file', async (request) => {
    try {
      // 渲染层编码整条绝对路径：pdl-file://<encodeURIComponent(absPath)>
      const absPath = path.normalize(decodeURIComponent(request.url.slice('pdl-file://'.length)));
      if (!allowedPath(absPath)) {
        return new Response(`路径不在允许范围（数据目录/库根）：${absPath}`, { status: 403 });
      }
      if (!fs.existsSync(absPath)) {
        return new Response(`文件不存在：${absPath}`, { status: 404 });
      }
      return net.fetch(pathToFileURL(absPath).toString());
    } catch (err) {
      return new Response(`pdl-file 协议错误：${err && err.message ? err.message : err}`, { status: 500 });
    }
  });
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: services.config.minWindowWidth,
    minHeight: services.config.minWindowHeight,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false, // ES modules 在 sandbox:true 下不加载——个人工具可接受，后续用打包器后再开
    },
  });
  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.key === 'F12' && input.type === 'keyDown') {
      mainWindow.webContents.toggleDevTools();
    }
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

app.whenReady().then(async () => {
  // 冒烟自检：不开窗口，验证原生模块与服务装配，打印后退出（PDL_SMOKE=1）
  if (process.env.PDL_SMOKE === '1') {
    services = new AppServices({ userDataDir: app.getPath('userData') });
    const result = services.selfCheck();
    console.log(`SMOKE: ${JSON.stringify(result)}`);
    app.exit(result.ok ? 0 : 1);
    return;
  }

  services = new AppServices({ userDataDir: app.getPath('userData') });
  registerFileProtocol();
  registerIpcHandlers(ipcMain, services, {
    dialog,
    shell,
    getWebContents: () => mainWindow && mainWindow.webContents,
  });
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
