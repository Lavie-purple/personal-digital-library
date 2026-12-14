'use strict';

const APP_COMMAND_DIRECTION = {
  'browser-backward': 'back',
  'browser-forward': 'forward',
};

/**
 * Windows/Linux 鼠标侧键（后退/前进）经 Electron app-command 到达主进程；
 * 拦截默认浏览器导航并转发 nav:command 给渲染层走应用内导航历史。
 */
function attachAppCommandNavigation(win) {
  if (!win || typeof win.on !== 'function') return false;
  win.on('app-command', (event, command) => {
    const direction = APP_COMMAND_DIRECTION[command];
    if (!direction) return;
    if (event && typeof event.preventDefault === 'function') event.preventDefault();
    if (typeof win.isDestroyed === 'function' && win.isDestroyed()) return;
    win.webContents.send('nav:command', direction);
  });
  return true;
}

module.exports = { attachAppCommandNavigation, APP_COMMAND_DIRECTION };
