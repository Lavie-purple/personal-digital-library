'use strict';

const { app, BrowserWindow, Menu, protocol, ipcMain, net, dialog, shell } = require('electron');
const path = require('node:path');
const fsp = require('node:fs/promises');
const { pathToFileURL } = require('node:url');
const { AppServices } = require('./services');
const { registerIpcHandlers } = require('./ipc');
const { attachAppCommandNavigation } = require('./nav-command');

// 自定义协议要赶在 app ready 前注册为特权协议（封面/书文件经它供给渲染层，且受目录白名单约束）
protocol.registerSchemesAsPrivileged([
  { scheme: 'pdl-file', privileges: { standard: false, secure: true, supportFetchAPI: true, stream: true } },
]);

// SPEC §6：数据目录固定 %APPDATA%/PersonalDigitalLibrary（setName 在部分版本不影响已解析的 userData，显式 setPath 才可靠）
// PDL_USER_DATA_DIR 仅测试用：隔离数据目录，避免自动化验证触碰真实书库
// 必须先于单实例锁设置：锁按 userData 目录归属，隔离数据目录才能与已安装版本并行运行
app.setPath('userData', process.env.PDL_USER_DATA_DIR || path.join(app.getPath('appData'), 'PersonalDigitalLibrary'));
const gotLock = app.requestSingleInstanceLock();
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
      // 解析符号链接/联接点后必须仍在白名单内（防止库根内的链接指向库外）
      let realPath;
      try {
        realPath = await fsp.realpath(absPath);
      } catch {
        return new Response(`文件不存在：${absPath}`, { status: 404 });
      }
      if (!allowedPath(realPath)) {
        return new Response(`路径指向允许范围之外（符号链接）：${realPath}`, { status: 403 });
      }
      const stat = await fsp.stat(realPath).catch(() => null);
      if (!stat) return new Response(`文件不存在：${absPath}`, { status: 404 });
      if (!stat.isFile()) return new Response(`不是可读取的文件：${absPath}`, { status: 403 });
      return net.fetch(pathToFileURL(realPath).toString());
    } catch (err) {
      return new Response(`pdl-file 协议错误：${err && err.message ? err.message : err}`, { status: 500 });
    }
  });
}

/** 中文应用菜单：role 保留标准行为与快捷键，仅覆盖显示文案。 */
function setupChineseMenu() {
  const isMac = process.platform === 'darwin';
  const template = [
    ...(isMac ? [{
      label: app.name,
      submenu: [
        { role: 'about', label: '关于' },
        { type: 'separator' },
        { role: 'quit', label: '退出' },
      ],
    }] : []),
    {
      label: '文件',
      submenu: [isMac ? { role: 'close', label: '关闭窗口' } : { role: 'quit', label: '退出' }],
    },
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选' },
      ],
    },
    {
      label: '视图',
      submenu: [
        { role: 'reload', label: '重新加载' },
        { role: 'forceReload', label: '强制重新加载' },
        { type: 'separator' },
        { role: 'resetZoom', label: '重置缩放' },
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '全屏' },
        { role: 'toggleDevTools', label: '开发者工具' },
      ],
    },
    {
      label: '窗口',
      submenu: [
        { role: 'minimize', label: '最小化' },
        { role: 'zoom', label: '最大化' },
        ...(isMac ? [] : [{ role: 'close', label: '关闭窗口' }]),
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function createWindow() {
  // PDL_WINDOW_SIZE 仅测试用：按内容尺寸开指定视口（多断点几何/截图验证），不影响正常启动
  const sizeMatch = /^(\d+)x(\d+)$/.exec(process.env.PDL_WINDOW_SIZE || '');
  mainWindow = new BrowserWindow({
    width: sizeMatch ? Number(sizeMatch[1]) : 1280,
    height: sizeMatch ? Number(sizeMatch[2]) : 800,
    useContentSize: !!sizeMatch,
    minWidth: services.config.minWindowWidth,
    minHeight: services.config.minWindowHeight,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  attachAppCommandNavigation(mainWindow);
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
  setupChineseMenu();
  createWindow();
  services.startWatcher().catch(() => {});

  // 自动化测试钩子：PDL_SHOWCASE_TEST 逐个断言 11 个展示模式；PDL_UI_EVAL 执行指定脚本并回传结果
  if (process.env.PDL_SHOWCASE_TEST || process.env.PDL_UI_EVAL) {
    mainWindow.webContents.on('console-message', (...args) => {
      const d = args[0] && args[0].details ? args[0].details : { level: args[1], message: args[2], lineNumber: args[3], sourceId: args[4] };
      const level = d.level;
      if (level === 'error' || level === 'warning' || (typeof level === 'number' && level >= 2)) {
        console.log(`RENDERER-CONSOLE[${level}]: ${d.message} (${d.sourceId || ''}:${d.lineNumber || ''})`);
      }
    });
  }
  if (process.env.PDL_SHOWCASE_TEST) {
    mainWindow.webContents.on('did-finish-load', async () => {
      try {
        const results = await mainWindow.webContents.executeJavaScript(
          'window.__showcaseTest ? window.__showcaseTest() : [{ mode: "hook", ok: false, err: "no hook" }]', true);
        console.log('SHOWCASE-TEST: ' + JSON.stringify(results));
      } catch (err) {
        console.log('SHOWCASE-TEST: RUN-FAILED ' + err.message);
      } finally {
        app.exit(0);
      }
    });
  } else if (process.env.PDL_UI_EVAL) {
    mainWindow.webContents.on('did-finish-load', async () => {
      try {
        const code = await fsp.readFile(process.env.PDL_UI_EVAL, 'utf8');
        const result = await mainWindow.webContents.executeJavaScript(code, true);
        console.log('UI-EVAL: ' + JSON.stringify(result));
        if (process.env.PDL_SHOT_PATH) {
          try {
            await new Promise((resolve) => setTimeout(resolve, 350));
            const image = await mainWindow.webContents.capturePage();
            await fsp.writeFile(process.env.PDL_SHOT_PATH, image.toPNG());
            console.log('UI-SHOT: ' + process.env.PDL_SHOT_PATH + ' ' + image.getSize().width + 'x' + image.getSize().height);
          } catch (err) {
            console.log('UI-SHOT: FAILED ' + (err && err.message ? err.message : err));
          }
        }
      } catch (err) {
        console.log('UI-EVAL: RUN-FAILED ' + err.message);
      } finally {
        app.exit(0);
      }
    });
  }

  // 启动后 3s 后台回填全文索引（P-41：不抢首屏资源；可恢复、错误可见）
  setTimeout(() => services.backfillFullText().catch(() => {}), 3000);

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

app.on('before-quit', () => {
  if (services && services.watcher) services.watcher.stop().catch(() => {});
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
