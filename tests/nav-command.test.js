'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { attachAppCommandNavigation, APP_COMMAND_DIRECTION } = require('../src/electron/nav-command');

function makeWindow() {
  const win = new EventEmitter();
  const sent = [];
  win.webContents = { send: (channel, payload) => sent.push([channel, payload]) };
  let destroyed = false;
  win.isDestroyed = () => destroyed;
  win._destroy = () => { destroyed = true; };
  return { win, sent };
}

test('主进程 app-command：鼠标侧键映射为 nav:command 并拦截默认行为', () => {
  const { win, sent } = makeWindow();
  assert.equal(attachAppCommandNavigation(win), true);
  assert.deepEqual(APP_COMMAND_DIRECTION, { 'browser-backward': 'back', 'browser-forward': 'forward' });

  let prevented = 0;
  const event = { preventDefault: () => { prevented += 1; } };
  win.emit('app-command', event, 'browser-backward');
  win.emit('app-command', event, 'browser-forward');
  assert.equal(prevented, 2);
  assert.deepEqual(sent, [['nav:command', 'back'], ['nav:command', 'forward']]);

  win.emit('app-command', event, 'zoom-in');
  assert.equal(prevented, 2, '无关 app-command 不拦截');
  assert.equal(sent.length, 2);
});

test('主进程 app-command：窗口销毁后不再发送；非法入参安全返回', () => {
  const { win, sent } = makeWindow();
  attachAppCommandNavigation(win);
  let prevented = 0;
  const event = { preventDefault: () => { prevented += 1; } };
  win._destroy();
  win.emit('app-command', event, 'browser-backward');
  assert.equal(prevented, 1);
  assert.equal(sent.length, 0);
  assert.equal(attachAppCommandNavigation(null), false);
  assert.equal(attachAppCommandNavigation({}), false);
});

test('主进程接线：createWindow 创建窗口后必须挂载鼠标侧键导航', () => {
  const mainSrc = fs.readFileSync(path.join(__dirname, '../src/electron/main.js'), 'utf8');
  assert.match(mainSrc, /require\('\.\/nav-command'\)/);
  const createIdx = mainSrc.indexOf('function createWindow()');
  const attachIdx = mainSrc.indexOf('attachAppCommandNavigation(mainWindow)', createIdx);
  const loadIdx = mainSrc.indexOf("mainWindow.loadFile(", createIdx);
  assert.ok(createIdx >= 0 && attachIdx > createIdx && loadIdx > createIdx, '必须在 createWindow 内挂载');
  assert.equal((mainSrc.match(/attachAppCommandNavigation\(mainWindow\)/g) || []).length, 1, '只挂载一次');
});

test('主进程接线：隔离数据目录必须先于单实例锁设置，避免与已安装版本抢锁', () => {
  const mainSrc = fs.readFileSync(path.join(__dirname, '../src/electron/main.js'), 'utf8');
  const setPathIdx = mainSrc.indexOf("app.setPath('userData'");
  const lockIdx = mainSrc.indexOf('app.requestSingleInstanceLock()');
  assert.ok(setPathIdx >= 0 && lockIdx > setPathIdx, 'PDL_USER_DATA_DIR 隔离目录须在请求单实例锁前生效');
});
