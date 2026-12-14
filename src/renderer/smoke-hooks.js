/**
 * UI 冒烟钩子（渲染层侧，仅测试通道使用）。
 *
 * 与 showcase.js 的 __uiSmokeModes 同一套路：把「测量事实」暴露成函数，判定阈值全部放在
 * scripts/ui-smoke.js —— 改阈值不必读渲染层代码。
 *
 * 覆盖：书架网格 / 书架列表 / 书目详情抽屉 / 阅读器（TXT、EPUB、PDF）。
 * 为什么用真实几何：这些界面的缺陷（卡片挤出右边界、抽屉超出视口、正文横向溢出）
 * jsdom 里量不出来，只有真实排版才有 clientWidth/scrollWidth。
 */

import { api } from './api.js';
import { openDetail } from './detail.js';
import { openReaderView, closeReader } from './reader.js';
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
    barH: bar ? Math.round(bar.getBoundingClientRect().height) : 0,
    pageText: pageEl ? (pageEl.textContent || '').trim() : '',
  };
}

/** 等当前格式的正文真正落地（占位符/画布未就绪时不算可判定）。 */
function readerReady(format) {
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

  // 4) 阅读器三格式
  for (const format of ['txt', 'epub', 'pdf']) {
    const book = byFormat[format];
    if (!book) { rows.push({ suite: 'reader', format, missing: true, reason: '库内无该格式' }); continue; }
    rows.push(await openAndMeasureReader(book.id, format));
  }

  return rows;
};
