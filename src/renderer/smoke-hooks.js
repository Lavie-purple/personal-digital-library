/**
 * UI 冒烟钩子（渲染层侧，仅测试通道使用）。
 *
 * 与 showcase.js 的 __uiSmokeModes 同一套路：把「测量事实」暴露成函数，判定阈值全部放在
 * scripts/ui-smoke.js —— 改阈值不必读渲染层代码。
 *
 * 覆盖：书架网格 / 书架列表 / 书目详情抽屉 / 阅读器（TXT、EPUB、PDF、MOBI）
 *      / 知识视角（作者图谱 + 概念聚合 + 书签笔记）/ 数据视角（KPI + 趋势 + 分布 + 目标 + 月报）
 *      / 阅读设置与书签侧栏交互（字号 · 翻页 · 目录筛选 · 书签增删）。
 * 为什么用真实几何：这些界面的缺陷（卡片挤出右边界、抽屉超出视口、正文横向溢出、
 * 聚合卡片把舞台撑出横向滚动条）jsdom 里量不出来，只有真实排版才有 clientWidth/scrollWidth。
 */

import { api } from './api.js';
import { openDetail } from './detail.js';
import { openReaderView, closeReader } from './reader.js';
import { openKnowledgeView, closeKnowledgeView } from './rview.js';
import { openDataView, closeDataView } from './qview.js';
import { closeDialog } from './ui.js';

const settle = (ms = 180) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, { timeout = 8000, step = 50 } = {}) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    let hit = null;
    try { hit = fn(); } catch { hit = null; }
    if (hit) return hit;
    await new Promise((r) => setTimeout(r, step));
  }
  return null;
}

/** 元素是否越出参照容器的左右边界（垂直方向允许滚动，不算缺陷）。 */
function countOutOfBounds(nodes, box) {
  let n = 0;
  for (const node of nodes) {
    const r = node.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) continue;
    if (r.right > box.right + 2 || r.left < box.left - 2) n += 1;
  }
  return n;
}

function bounds(el) {
  const r = el.getBoundingClientRect();
  return {
    w: Math.round(r.width),
    h: Math.round(r.height),
    left: Math.round(r.left),
    right: Math.round(r.right),
    top: Math.round(r.top),
    bottom: Math.round(r.bottom),
  };
}

function measureLibrary(mode) {
  const content = document.querySelector('#content');
  if (!content) return { suite: 'library', mode, missing: true };
  const grid = document.querySelector('#grid');
  const cards = grid ? [...grid.querySelectorAll('.card')] : [];
  const box = content.getBoundingClientRect();
  const widths = cards.map((c) => c.getBoundingClientRect().width).filter((w) => w > 0);
  return {
    suite: 'library',
    mode,
    cards: cards.length,
    chunks: grid ? grid.querySelectorAll('.grid-page').length : 0,
    nodes: content.querySelectorAll('*').length,
    textLen: (content.textContent || '').trim().length,
    empty: !!content.querySelector('.empty'),
    overflowX: Math.max(0, content.scrollWidth - content.clientWidth),
    outOfBounds: countOutOfBounds(cards, box),
    minCardW: widths.length ? Math.round(Math.min(...widths)) : 0,
    maxCardW: widths.length ? Math.round(Math.max(...widths)) : 0,
  };
}

function measureDetail() {
  const root = document.querySelector('#overlay-root');
  const drawer = root && root.querySelector('.drawer');
  if (!drawer) return { suite: 'detail', missing: true };
  const b = bounds(drawer);
  return {
    suite: 'detail',
    drawerW: b.w,
    drawerH: b.h,
    left: b.left,
    top: b.top,
    inViewportX: b.left >= -1 && b.right <= window.innerWidth + 1,
    overflowX: Math.max(0, drawer.scrollWidth - drawer.clientWidth),
    sections: drawer.querySelectorAll('.section-title').length,
    fileRows: drawer.querySelectorAll('.file-row').length,
    actions: drawer.querySelectorAll('.actions .btn').length,
    textLen: (drawer.textContent || '').trim().length,
  };
}

function measureReader(format) {
  const overlay = document.querySelector('#reader-overlay');
  if (!overlay) return { suite: 'reader', format, missing: true };
  const content = overlay.querySelector('#r-content');
  const bar = overlay.querySelector('.r-bar');
  if (!content) return { suite: 'reader', format, missing: true };
  const text = (content.textContent || '').trim();
  const pageEl = content.querySelector('#pdf-page');
  return {
    suite: 'reader',
    format,
    contentW: Math.round(content.getBoundingClientRect().width),
    contentH: Math.round(content.getBoundingClientRect().height),
    overflowX: Math.max(0, content.scrollWidth - content.clientWidth),
    textLen: text.length,
    loading: !!content.querySelector('.r-loading'),
    failed: !!(content.querySelector('.r-error') || /加载失败|文本加载失败/.test(text)),
    canvas: content.querySelectorAll('canvas').length,
    sections: content.querySelectorAll('.r-sec').length,
    tocItems: overlay.querySelectorAll('.r-toc-item').length,
    tocFilter: !!overlay.querySelector('#r-toc-filter'),
    settingsBtn: !!overlay.querySelector('#r-settings-toggle'),
    settingsPanel: !!overlay.querySelector('#r-settings'),
    barH: bar ? Math.round(bar.getBoundingClientRect().height) : 0,
    pageText: pageEl ? (pageEl.textContent || '').trim() : '',
  };
}

/** 等当前格式的正文真正落地（占位符/画布未就绪时不算可判定）。 */function readerReady(format) {
  const content = document.querySelector('#reader-overlay #r-content');
  if (!content) return false;
  if (format === 'pdf') {
    const pageEl = content.querySelector('#pdf-page');
    const canvas = content.querySelector('#pdf-canvas');
    return !!(pageEl && pageEl.textContent.trim() && canvas && canvas.width > 1);
  }
  if (format === 'epub') return content.querySelectorAll('.r-sec').length > 0;
  const pre = content.querySelector('pre.r-pre');
  return !!(pre && pre.textContent && !pre.textContent.includes('正在加载文本'));
}

async function openAndMeasureReader(bookId, format) {
  openReaderView(bookId);
  const ready = await waitFor(() => readerReady(format));
  // 等一帧让排版稳定
  await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
  const row = measureReader(format);
  row.ready = !!ready;
  closeReader();
  // 阅读器关闭会保存进度（异步），留出收尾时间避免影响下一轮
  await waitFor(() => !document.querySelector('#reader-overlay'), { timeout: 3000 });
  await settle();
  return row;
}

/** 真实交互体检：设置面板 / 字号 / 翻页模式 / 目录筛选 / 书签增删。 */
async function openAndMeasureReaderPrefs(bookId) {
  const row = { suite: 'readerPrefs' };
  const close = async () => {
    try { localStorage.removeItem('pdl.reader.prefs'); } catch { /* ignore */ }
    if (document.querySelector('#reader-overlay')) closeReader();
    await waitFor(() => !document.querySelector('#reader-overlay'), { timeout: 3000 });
    await settle(180);
  };
  try {
    openReaderView(bookId);
    const ready = await waitFor(() => document.querySelector('#reader-overlay #r-content .r-sec'));
    if (!ready) { row.missing = true; row.reason = 'EPUB 正文未就绪'; await close(); return row; }
    await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
    const overlay = document.querySelector('#reader-overlay');
    const content = overlay.querySelector('#r-content');
    const inner = content.querySelector('.r-inner') || content;

    // 1) Aa 设置面板
    const toggle = overlay.querySelector('#r-settings-toggle');
    const panel = overlay.querySelector('#r-settings');
    if (toggle) toggle.click();
    await settle(100);
    row.panelOpened = !!(panel && !panel.hidden && panel.getBoundingClientRect().width > 0);
    if (panel) {
      const b = bounds(panel);
      row.panelInViewport = b.left >= -1 && b.right <= window.innerWidth + 1
        && b.top >= -1 && b.bottom <= window.innerHeight + 1;
    }
    row.overflowX = Math.max(
      0,
      panel ? panel.scrollWidth - panel.clientWidth : 0,
      document.documentElement.scrollWidth - document.documentElement.clientWidth
    );

    // 2) 字号 +2
    row.fontBefore = Math.round(parseFloat(getComputedStyle(inner).fontSize) * 100) / 100;
    const plus = overlay.querySelector('[data-set="fontSize"][data-delta="1"]');
    if (plus) { plus.click(); plus.click(); }
    await settle(80);
    row.fontAfter = Math.round(parseFloat(getComputedStyle(inner).fontSize) * 100) / 100;
    row.fontDelta = Math.round((row.fontAfter - row.fontBefore) * 100) / 100;

    // 3) 翻页模式（正文分栏、可横向翻阅）
    const pageBtn = overlay.querySelector('[data-set-mode="page"]');
    if (pageBtn) pageBtn.click();
    await settle(200);
    row.pageModeClass = content.classList.contains('r-mode-page');
    row.pageScrollWidth = content.scrollWidth;
    row.pageClientWidth = content.clientWidth;
    row.pageScrollable = content.scrollWidth > content.clientWidth + 2;

    const scrollBtn = overlay.querySelector('[data-set-mode="scroll"]');
    if (scrollBtn) scrollBtn.click();
    await settle(200);
    row.backToScroll = !content.classList.contains('r-mode-page');

    // 4) 目录筛选（6 章 → 只留「第五章」）
    const tocFilter = overlay.querySelector('#r-toc-filter');
    if (tocFilter) {
      tocFilter.value = '第五';
      tocFilter.dispatchEvent(new Event('input', { bubbles: true }));
      await settle(50);
      row.tocVisibleAfterFilter = [...overlay.querySelectorAll('.r-toc-item')].filter((it) => !it.hidden).length;
    } else {
      row.tocVisibleAfterFilter = -1;
    }

    // 5) 书签侧栏：种子 2 条 → 加 1 → 删 1
    const annToggle = overlay.querySelector('#r-ann-toggle');
    if (annToggle) annToggle.click();
    await waitFor(() => overlay.querySelectorAll('.r-ann-item').length >= 2, { timeout: 5000 });
    row.annBefore = overlay.querySelectorAll('.r-ann-item').length;

    const addBtn = overlay.querySelector('#r-ann-add');
    if (addBtn) addBtn.click();
    await waitFor(() => overlay.querySelectorAll('.r-ann-item').length === row.annBefore + 1, { timeout: 5000 });
    row.annAfterAdd = overlay.querySelectorAll('.r-ann-item').length;

    const delBtn = overlay.querySelector('.r-ann-item .r-ann-del');
    if (delBtn) delBtn.click();
    await waitFor(() => overlay.querySelectorAll('.r-ann-item').length === row.annBefore, { timeout: 5000 });
    row.annAfterDelete = overlay.querySelectorAll('.r-ann-item').length;

    row.ready = true;
    await close();
    return row;
  } catch (err) {
    row.missing = true;
    row.reason = (err && err.message) || String(err);
    await close();
    return row;
  }
}

function measureKnowledge() {
  const overlay = document.querySelector('#rview-overlay');
  const stage = overlay && overlay.querySelector('#rv-stage');
  if (!stage) return { suite: 'knowledge', missing: true };
  const box = stage.getBoundingClientRect();
  const cards = [...stage.querySelectorAll('.rv-author')];
  const text = (stage.textContent || '').trim();
  const widths = cards.map((c) => c.getBoundingClientRect().width).filter((w) => w > 0);
  return {
    suite: 'knowledge',
    stageW: Math.round(box.width),
    stageH: Math.round(box.height),
    authors: cards.length,
    concepts: stage.querySelectorAll('.rv-concept').length,
    works: stage.querySelectorAll('.rv-work').length,
    anns: stage.querySelectorAll('.rv-ann').length,
    noteBooks: stage.querySelectorAll('.rv-aid-book').length,
    aids: stage.querySelectorAll('.rv-aid').length,
    folds: stage.querySelectorAll('.rv-fold').length,
    emptyBlocks: stage.querySelectorAll('.rv-empty').length,
    textLen: text.length,
    loading: !!stage.querySelector('.sc-loading'),
    failed: /数据加载失败/.test(text),
    overflowX: Math.max(0, stage.scrollWidth - stage.clientWidth),
    outOfBounds: countOutOfBounds(cards, box),
    maxCardW: widths.length ? Math.round(Math.max(...widths)) : 0,
  };
}

function measureData() {
  const overlay = document.querySelector('#qview-overlay');
  const stage = overlay && overlay.querySelector('#qv-stage');
  if (!stage) return { suite: 'data', missing: true };
  const box = stage.getBoundingClientRect();
  const cards = [...stage.querySelectorAll('.qv-card')];
  const text = (stage.textContent || '').trim();
  const barHeights = [...stage.querySelectorAll('.qv-trend-bar')]
    .map((el) => Math.round(el.getBoundingClientRect().height));
  return {
    suite: 'data',
    stageW: Math.round(box.width),
    stageH: Math.round(box.height),
    kpis: stage.querySelectorAll('.qv-kpi').length,
    trendCols: stage.querySelectorAll('.qv-trend-col').length,
    barRows: stage.querySelectorAll('.qv-bar-row').length,
    topRows: stage.querySelectorAll('.qv-top-row').length,
    goal: !!stage.querySelector('#qv-goal'),
    goalPct: ((stage.querySelector('#qv-goal-pct') || {}).textContent || '').trim(),
    month: !!stage.querySelector('#qv-month'),
    monthItems: stage.querySelectorAll('.qv-month-item').length,
    monthLines: stage.querySelectorAll('.qv-month-line').length,
    maxTrendH: barHeights.length ? Math.max(...barHeights) : 0,
    textLen: text.length,
    loading: !!stage.querySelector('.sc-loading'),
    failed: /数据加载失败/.test(text),
    overflowX: Math.max(0, stage.scrollWidth - stage.clientWidth),
    outOfBounds: countOutOfBounds(cards, box),
  };
}

/** 打开某个全屏视角 → 等它渲染完 → 量 → 关闭；关闭后确认 overlay 真的卸载了。 */
async function openAndMeasureOverlay({ suite, open, close, measure, ready, selector }) {
  try {
    await open();
  } catch (err) {
    return { suite, missing: true, reason: err.message || String(err) };
  }
  const ok = await waitFor(ready);
  await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
  const row = measure();
  row.ready = !!ok;
  close();
  await waitFor(() => !document.querySelector(selector), { timeout: 3000 });
  await settle(120);
  return row;
}

async function pickBooks() {
  const page = await api.listBooks({ view: 'all', offset: 0, limit: 200 });
  const books = Array.isArray(page) ? page : [];
  const byFormat = {};
  for (const b of books) {
    for (const f of b.formats || []) {
      if (!byFormat[f]) byFormat[f] = b;
    }
  }
  return { books, byFormat };
}

window.__uiSmokeMain = async function () {
  const rows = [];
  const { byFormat } = await pickBooks();

  const toggle = (mode) => {
    const btn = document.querySelector(`#view-toggle [data-mode="${mode}"]`);
    if (btn) btn.click();
  };

  // 1) 书架网格
  toggle('grid');
  await settle(400);
  rows.push(measureLibrary('grid'));

  // 2) 书架列表
  toggle('list');
  await settle(400);
  rows.push(measureLibrary('list'));
  toggle('grid');
  await settle(300);

  // 3) 书目详情抽屉（优先取带真实文件的书写，才有文件行）
  const detailBook = byFormat.txt || byFormat.epub || byFormat.pdf || null;
  if (detailBook) {
    await openDetail(detailBook.id);
    await settle(250);
    rows.push(measureDetail());
    closeDialog();
    await settle(150);
  } else {
    rows.push({ suite: 'detail', missing: true, reason: '无可用书目' });
  }

  // 4) 阅读器四格式
  for (const format of ['txt', 'epub', 'pdf', 'mobi']) {
    const book = byFormat[format];
    if (!book) { rows.push({ suite: 'reader', format, missing: true, reason: '库内无该格式' }); continue; }
    rows.push(await openAndMeasureReader(book.id, format));
  }

  // 4b) 阅读设置 + 书签侧栏 + 目录筛选（真实交互，用带种子标注的 EPUB 样书）
  if (byFormat.epub) rows.push(await openAndMeasureReaderPrefs(byFormat.epub.id));
  else rows.push({ suite: 'readerPrefs', missing: true, reason: '库内无 EPUB 样书' });

  // 5) 知识视角（作者图谱 + 概念聚合）
  rows.push(await openAndMeasureOverlay({
    suite: 'knowledge',
    open: () => openKnowledgeView(),
    close: closeKnowledgeView,
    measure: measureKnowledge,
    ready: () => {
      const stage = document.querySelector('#rview-overlay #rv-stage');
      return !!stage && (stage.querySelector('.rv-author') || stage.querySelector('.sc-loading'));
    },
    selector: '#rview-overlay',
  }));

  // 6) 数据视角（KPI + 趋势 + 分布）
  rows.push(await openAndMeasureOverlay({
    suite: 'data',
    open: () => openDataView(),
    close: closeDataView,
    measure: measureData,
    ready: () => {
      const stage = document.querySelector('#qview-overlay #qv-stage');
      return !!stage && (stage.querySelector('.qv-kpi') || stage.querySelector('.sc-loading'));
    },
    selector: '#qview-overlay',
  }));

  return rows;
};
