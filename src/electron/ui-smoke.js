'use strict';

/**
 * UI 冒烟：主进程驱动侧。
 *
 * 只在 PDL_UI_SMOKE=1 时被 main.js 调用（生产路径零影响）。
 * 职责单一——改窗口尺寸、调渲染层钩子取几何事实；判定阈值统一放 scripts/ui-smoke.js，
 * 这样调阈值不必碰 Electron 侧代码。
 */

const SIZES = [
  { w: 1024, h: 646, label: '最小窗口' },
  { w: 1440, h: 800, label: '设计稿' },
  { w: 1920, h: 1026, label: '全高清' },
];

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function runShowcaseSmoke(mainWindow) {
  const out = [];
  for (const size of SIZES) {
    mainWindow.setContentSize(size.w, size.h);
    // 等 ResizeObserver + rAF 重排落地（布局是连续计算的，不是固定延时后一次性刷新）
    await delay(450);
    const rows = await mainWindow.webContents.executeJavaScript('window.__uiSmokeModes()', true);
    out.push({ size: `${size.w}x${size.h}`, label: size.label, rows: rows || [] });
  }
  return out;
}

module.exports = { runShowcaseSmoke, SIZES };
