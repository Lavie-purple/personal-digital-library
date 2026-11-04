'use strict';

/**
 * 展示视角公共壳（SPEC v1.6）。
 * 模式渲染在 showcase-modes.js；本模块只管壳：overlay、模式切换（config 记忆）、
 * 统一出口（pdl-showcase-select 事件 → closeShowcase → pdl-open-book/pdl-open-reader）。
 * 不反向 import app.js（防循环依赖）。
 */

import { api } from './api.js';
import { MODES, esc, el } from './showcase-modes.js';

const LOAD_LIMIT = 400; // 展示数据上限（口径：单次取书 ≤400 本）

let overlay = null;
let books = [];
let mode = 'wall';
let heroIdx = 0;
let keyHandler = null;

function closeShowcase() {
  if (!overlay) return;
  document.removeEventListener('keydown', keyHandler);
  overlay.remove();
  overlay = null;
  books = [];
}

function selectBook(bookId) {
  closeShowcase();
  window.dispatchEvent(new CustomEvent('pdl-open-book', { detail: bookId }));
}

function openReaderById(bookId) {
  closeShowcase();
  window.dispatchEvent(new CustomEvent('pdl-open-reader', { detail: bookId }));
}

let renderSeq = 0;
function renderMode() {
  const seq = ++renderSeq;
  const stage = overlay.querySelector('#show-stage');
  stage.innerHTML = '';
  const def = MODES.find((m) => m.id === mode) || MODES[0];
  Promise.resolve(def.render(stage, books, { selectBook, openReader: openReaderById }))
    .catch((err) => { if (seq !== renderSeq) return; stage.innerHTML = `<div class="sc-loading">模式渲染失败：${esc(err.message || err)}</div>`; });
}

function bindChrome() {
  const sel = overlay.querySelector('#show-mode');
  sel.value = mode;
  sel.addEventListener('change', async () => {
    mode = sel.value;
    renderMode();
    try { await api.setConfig('uiShowcaseMode', mode); } catch { /* 记忆失败不阻断 */ }
  });
  overlay.querySelector('#show-close').addEventListener('click', closeShowcase);
  keyHandler = (e) => {
    if (e.key === 'Escape') closeShowcase();
    if (mode === 'hero' && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
      heroIdx = (heroIdx + (e.key === 'ArrowRight' ? 1 : -1) + books.length) % books.length;
      renderMode();
    }
  };
  document.addEventListener('keydown', keyHandler);
  let resizeTimer = null;
  window.addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(renderMode, 200); });
  // 统一出口：stage 级点击委派（带 data-id 的元素 = 可选中的书）。
  // 例外：hero 模式的按钮/缩略条有自己的处理器，按钮区不触发选书。
  overlay.querySelector('#show-stage').addEventListener('click', (e) => {
    if (e.target.closest('[data-reader]') || e.target.closest('[data-detail]') || e.target.closest('.sc-hero-thumbs')) return;
    const target = e.target.closest('[data-id]');
    if (!target) return;
    selectBook(Number(target.dataset.id));
  });
}

// 自动化测试钩子（PDL_SHOWCASE_TEST=1 时由主进程调用）：逐模式切换并断言渲染
if (typeof window !== 'undefined') {
  window.__showcaseTest = async function () {
    const out = [];
    await openShowcase();
    for (const m of MODES) {
      const sel = overlay.querySelector('#show-mode');
      sel.value = m.id;
      sel.dispatchEvent(new Event('change'));
      // 轮询等待渲染完成（打包环境首次 IPC/渲染较慢；最长 5s）
      const t0 = Date.now();
      while (Date.now() - t0 < 5000) {
        const st = overlay.querySelector('#show-stage');
        if (st && (st.children.length > 0 || (st.textContent || '').includes('失败'))) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      const stage = overlay.querySelector('#show-stage');
      const text = stage.textContent || '';
      const failed = text.includes('失败') || stage.children.length === 0;
      out.push({ mode: m.id, ok: !failed, info: failed ? ('children=' + stage.children.length + ' html=' + stage.innerHTML.slice(0, 70) + ' rej=' + (window.__lastRej || 'none')) : stage.querySelectorAll('[data-id]').length + ' 本可选' });
      if (m.id === 'hero' && !failed) {
        const bg = stage.querySelector('.sc-hero-bg');
        const readerBtn = stage.querySelector('[data-reader]');
        const h2 = stage.querySelector('.sc-hero-info h2');
        const bgOk = bg && (bg.style.backgroundImage.includes('url') || bg.style.background.includes('gradient'));
        if (!bgOk || !readerBtn || !h2 || !h2.textContent) out.push({ mode: 'hero-detail', ok: false, info: 'bg=' + bgOk + ' btn=' + !!readerBtn + ' h2=' + (h2 ? h2.textContent.slice(0, 20) : 'none') });
      }
      window.addEventListener('unhandledrejection', (e) => { window.__lastRej = String(e.reason && e.reason.message || e.reason).slice(0, 90); });
    }
    closeShowcase();
    return out;
  };
}

export function openShowcase() {
  if (overlay) return Promise.resolve();
  overlay = el('div', 'show-overlay');
  overlay.innerHTML = `
    <div class="show-topbar">
      <span id="show-close">← 返回书架</span>
      <span class="show-title">展 示 视 角</span>
      <select id="show-mode" aria-label="展示模式">${MODES.map((m) => `<option value="${m.id}">${esc(m.label)}</option>`).join('')}</select>
    </div>
    <div id="show-stage"><div class="sc-loading">正在布展…</div></div>`;
  document.body.appendChild(overlay);
  bindChrome();
  return (async () => {
    let cfg = {};
    try { cfg = await api.getConfig(); } catch { /* 配置读取失败用默认 */ }
    if (MODES.some((m) => m.id === cfg.uiShowcaseMode)) {
      mode = cfg.uiShowcaseMode;
      overlay.querySelector('#show-mode').value = mode;
    }
    books = await api.listBooks({ view: 'all', offset: 0, limit: LOAD_LIMIT });
    renderMode();
  })().catch((err) => {
    overlay.querySelector('#show-stage').innerHTML =
      `<div class="sc-loading">书库加载失败：${esc(err.message || err)}</div>`;
  });
}
