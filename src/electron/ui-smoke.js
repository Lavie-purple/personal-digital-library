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

/** 展示视角：11 个模式逐个体检（钩子在 showcase.js）。 */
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

/** 主界面：书架网格 / 书架列表 / 详情抽屉 / 阅读器三格式（钩子在 smoke-hooks.js）。 */
async function runMainSmoke(mainWindow) {
  const out = [];
  for (const size of SIZES) {
    mainWindow.setContentSize(size.w, size.h);
    // 网格列数随断点变化会触发重渲染，读列表前留足时间
    await delay(600);
    const rows = await mainWindow.webContents.executeJavaScript('window.__uiSmokeMain()', true);
    out.push({ size: `${size.w}x${size.h}`, label: size.label, rows: rows || [] });
  }
  return out;
}

/** 一次跑完两套，返回按尺寸分组的结果。 */
async function runUiSmoke(mainWindow) {
  const showcase = await runShowcaseSmoke(mainWindow);
  const main = await runMainSmoke(mainWindow);
  return SIZES.map((size, i) => ({
    size: showcase[i].size,
    label: size.label,
    showcase: showcase[i].rows,
    main: main[i].rows,
  }));
}

module.exports = { runUiSmoke, runShowcaseSmoke, runMainSmoke, SIZES };
