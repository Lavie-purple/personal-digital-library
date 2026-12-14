'use strict';

/**
 * 展示视角公共壳（SPEC v1.6）。
 * 模式渲染在 showcase-modes.js；本模块只管壳：overlay、模式切换（config 记忆）、
 * 统一出口（pdl-showcase-select 事件 → closeShowcase → pdl-open-book/pdl-open-reader）。
 * 不反向 import app.js（防循环依赖）。
 */

import { api } from './api.js';
import { prepareDialog, trapFocus } from './ui.js';
import { MODES, esc, el } from './showcase-modes.js';

const LOAD_LIMIT = 400; // 展示数据上限（口径：单次取书 ≤400 本）

let overlay = null;
let books = [];
let mode = 'wall';
let keyHandler = null;
let resizeHandler = null;
let stageRO = null;
let rafPending = 0;
let lastStageSize = { w: 0, h: 0 };
let trapCleanup = null;
let triggerEl = null;
let onClosed = null;

/** 需要「按容器尺寸重算 DOM」的模式；纯 CSS 自适应模式（封面巨墙/巨幕/陈列柜/暗房）不重渲染。 */
const LAYOUT_MODES = new Set(['wall', 'gallery', 'carousel', 'starmap', 'skyline', 'isometric', 'archipelago']);

function stageSize() {
  const stage = overlay && overlay.querySelector('#show-stage');
  return stage ? { w: stage.clientWidth, h: stage.clientHeight } : { w: 0, h: 0 };
}

function syncBreakpoint(w) {
  if (!overlay) return;
  overlay.dataset.bp = w < 1100 ? 's' : w < 1600 ? 'm' : w < 2400 ? 'l' : 'xl';
}

export function closeShowcase() {
  if (!overlay) return;
  document.removeEventListener('keydown', keyHandler);
  keyHandler = null;
  if (resizeHandler) {
    window.removeEventListener('resize', resizeHandler);
    resizeHandler = null;
  }
  if (stageRO) {
    try { stageRO.disconnect(); } catch { /* 已断开 */ }
    stageRO = null;
  }
  if (rafPending) {
    cancelAnimationFrame(rafPending);
    rafPending = 0;
  }
  if (trapCleanup) {
    try { trapCleanup(); } catch { /* 已清理 */ }
    trapCleanup = null;
  }
  overlay.remove();
  overlay = null;
  books = [];
  if (triggerEl && triggerEl.isConnected) triggerEl.focus({ preventScroll: true });
  triggerEl = null;
  const cb = onClosed;
  onClosed = null;
  if (typeof cb === 'function') cb();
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
function renderMode({ keepScroll = false } = {}) {
  if (!overlay) return;
  const seq = ++renderSeq;
  const stale = () => seq !== renderSeq;
  const stage = overlay.querySelector('#show-stage');
  const prevTop = keepScroll ? stage.scrollTop : 0;
  const prevLeft = keepScroll ? stage.scrollLeft : 0;
  stage.innerHTML = '';
  if (!books.length) {
    stage.innerHTML = '<div class="sc-loading">书库暂无图书，先导入图书再来展示</div>';
    return;
  }
  const def = MODES.find((m) => m.id === mode) || MODES[0];
  Promise.resolve()
    .then(() => def.render(stage, books, { selectBook, openReader: openReaderById, stale }))
    .then(() => {
      if (stale() || !keepScroll) return;
      // 尺寸重排后恢复阅读位置（等一帧让内容高度落定，避免被 clamp 到 0）
      requestAnimationFrame(() => {
        if (stale() || !overlay) return;
        stage.scrollTop = prevTop;
        stage.scrollLeft = prevLeft;
      });
    })
    .catch((err) => { if (stale()) return; stage.innerHTML = `<div class="sc-loading">模式渲染失败：${esc(err.message || err)}</div>`; });
}

function closeModeMenu() {
  if (!overlay) return;
  const menu = overlay.querySelector('#show-mode-menu');
  const btn = overlay.querySelector('#show-mode-btn');
  if (menu) menu.classList.remove('open');
  if (btn) btn.setAttribute('aria-expanded', 'false');
}

function syncModeUI() {
  if (!overlay) return;
  const def = MODES.find((m) => m.id === mode) || MODES[0];
  const btn = overlay.querySelector('#show-mode-btn');
  if (btn) btn.innerHTML = `<span>${esc(def.label)}</span><i aria-hidden="true">▾</i>`;
  overlay.querySelectorAll('.show-mode-opt').forEach((opt) => {
    const on = opt.dataset.mode === def.id;
    opt.classList.toggle('active', on);
    opt.setAttribute('aria-selected', on ? 'true' : 'false');
  });
}

function setMode(next, { persist = true } = {}) {
  const target = MODES.some((m) => m.id === next) ? next : MODES[0].id;
  const changed = target !== mode;
  mode = target;
  syncModeUI();
  closeModeMenu();
  if (!changed) return;
  renderMode();
  if (persist) api.setConfig('uiShowcaseMode', mode).catch((err) => console.error('[showcase] 保存模式失败', err));
}

/** 尺寸自适应：监听舞台容器本身（窗口缩放、全屏、侧栏折叠都能触发），rAF 合并，保留滚动位置。 */
function observeStage() {
  const stage = overlay && overlay.querySelector('#show-stage');
  if (!stage) return;
  lastStageSize = { w: stage.clientWidth, h: stage.clientHeight };
  syncBreakpoint(lastStageSize.w);
  const schedule = () => {
    if (rafPending) cancelAnimationFrame(rafPending);
    rafPending = requestAnimationFrame(() => {
      rafPending = 0;
      if (overlay) renderMode({ keepScroll: true });
    });
  };
  if (typeof ResizeObserver === 'undefined') {
    resizeHandler = () => { if (overlay) schedule(); };
    window.addEventListener('resize', resizeHandler);
    return;
  }
  stageRO = new ResizeObserver(() => {
    const next = stageSize();
    // 阈值 8px：过滤滚动条出现/消失造成的 1~2px 抖动，避免自激重渲染
    if (Math.abs(next.w - lastStageSize.w) < 8 && Math.abs(next.h - lastStageSize.h) < 8) return;
    lastStageSize = next;
    syncBreakpoint(next.w);
    if (!LAYOUT_MODES.has(mode)) return;
    schedule();
  });
  stageRO.observe(stage);
}

function bindChrome() {
  const btn = overlay.querySelector('#show-mode-btn');
  const menu = overlay.querySelector('#show-mode-menu');
  syncModeUI();
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    const open = menu.classList.toggle('open');
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open) {
      const active = menu.querySelector('.show-mode-opt.active') || menu.querySelector('.show-mode-opt');
      if (active) active.focus();
    }
  });
  menu.addEventListener('keydown', (e) => {
    const opts = [...menu.querySelectorAll('.show-mode-opt')];
    if (!opts.length) return;
    const idx = opts.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      opts[(idx + 1 + opts.length) % opts.length].focus();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      opts[(idx - 1 + opts.length) % opts.length].focus();
    } else if (e.key === 'Home') {
      e.preventDefault();
      opts[0].focus();
    } else if (e.key === 'End') {
      e.preventDefault();
      opts[opts.length - 1].focus();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeModeMenu();
      btn.focus();
    }
  });
  menu.addEventListener('click', (e) => {
    const opt = e.target.closest('[data-mode]');
    if (!opt) return;
    e.stopPropagation();
    setMode(opt.dataset.mode);
    btn.focus();
  });
  overlay.addEventListener('click', (e) => {
    if (!e.target.closest('#show-mode-wrap')) closeModeMenu();
  });
  overlay.querySelector('#show-close').addEventListener('click', closeShowcase);
  keyHandler = (e) => {
    if (mode !== 'hero' || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
    // 走缩略条已有的点击出口（heroIdx 由 showcase-modes 持有，这里改本模块变量不会生效）
    const ths = [...overlay.querySelectorAll('.sc-hero-th')];
    if (!ths.length) return;
    const cur = Math.max(0, ths.findIndex((t) => t.classList.contains('on')));
    ths[(cur + (e.key === 'ArrowRight' ? 1 : -1) + ths.length) % ths.length].click();
  };
  document.addEventListener('keydown', keyHandler);
  observeStage();
  // 统一出口：stage 级点击/键盘委派（带 data-id 的元素 = 可选中的书）。
  // 例外：hero 的按钮/缩略条有自己的处理器，按钮区不触发选书。
  const stage = overlay.querySelector('#show-stage');
  const isExcluded = (target) => target.closest('[data-reader]')
    || target.closest('[data-detail]')
    || target.closest('.sc-hero-thumbs')
    || target.closest('[data-prev]')
    || target.closest('[data-next]');
  stage.addEventListener('click', (e) => {
    if (isExcluded(e.target)) return;
    const target = e.target.closest('[data-id]');
    if (!target) return;
    const id = Number(target.dataset.id);
    if (Number.isFinite(id)) selectBook(id);
  });
  stage.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const target = e.target.closest && e.target.closest('[data-id]');
    if (!target || target !== e.target) return;
    if (isExcluded(e.target)) return;
    e.preventDefault();
    const id = Number(target.dataset.id);
    if (Number.isFinite(id)) selectBook(id);
  });
}

// 自动化测试钩子（PDL_SHOWCASE_TEST=1 时由主进程调用）：逐模式切换并断言渲染
if (typeof window !== 'undefined') {
  window.__showcaseTest = async function () {
    const out = [];
    window.addEventListener('unhandledrejection', (e) => {
      window.__lastRej = String((e.reason && e.reason.message) || e.reason).slice(0, 90);
    });
    await openShowcase();
    for (const m of MODES) {
      setMode(m.id, { persist: false });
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
      if (m.id === 'hero' && !failed && books.length) {
        const bg = stage.querySelector('.sc-hero-bg');
        const readerBtn = stage.querySelector('[data-reader]');
        const h2 = stage.querySelector('.sc-hero-info h2');
        const bgOk = bg && (bg.style.backgroundImage.includes('url') || bg.style.background.includes('gradient'));
        if (!bgOk || !readerBtn || !h2 || !h2.textContent) out.push({ mode: 'hero-detail', ok: false, info: 'bg=' + bgOk + ' btn=' + !!readerBtn + ' h2=' + (h2 ? h2.textContent.slice(0, 20) : 'none') });
      }
    }
    closeShowcase();
    return out;
  };

  /**
   * UI 冒烟钩子（scripts/ui-smoke.js 调用）：在当前窗口尺寸下逐个渲染 11 个模式，
   * 只采集几何事实，不判好坏（阈值在 Node 侧统一维护，改阈值不必改渲染层）。
   */
  window.__uiSmokeModes = async function () {
    const rows = [];
    const measure = (id) => {
      const stage = overlay && overlay.querySelector('#show-stage');
      if (!stage) return { mode: id, missing: true };
      const r = stage.getBoundingClientRect();
      const text = (stage.textContent || '').trim();
      return {
        mode: id,
        win: `${window.innerWidth}x${window.innerHeight}`,
        stageW: Math.round(r.width),
        stageH: Math.round(r.height),
        overflowX: Math.max(0, stage.scrollWidth - stage.clientWidth),
        overflowY: Math.max(0, stage.scrollHeight - stage.clientHeight),
        nodes: stage.querySelectorAll('*').length,
        interactive: stage.querySelectorAll('[data-id]').length,
        textLen: text.length,
        failed: text.includes('渲染失败') || text.includes('模式渲染失败'),
      };
    };

    await openShowcase();
    for (const m of MODES) {
      setMode(m.id, { persist: false });
      const t0 = Date.now();
      while (Date.now() - t0 < 5000) {
        const st = overlay.querySelector('#show-stage');
        if (st && (st.children.length > 0 || (st.textContent || '').includes('失败'))) break;
        await new Promise((r) => setTimeout(r, 60));
      }
      // 让 ResizeObserver 的 rAF 重排落地
      await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
      rows.push(measure(m.id));
    }
    closeShowcase();
    return rows;
  };
}

export function openShowcase({ onClose } = {}) {
  if (overlay) return Promise.resolve();
  onClosed = typeof onClose === 'function' ? onClose : null;
  triggerEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  overlay = el('div', 'show-overlay');
  overlay.tabIndex = -1;
  prepareDialog(overlay, '展示视角');
  overlay.innerHTML = `
    <div class="show-topbar">
      <button type="button" class="show-back" id="show-close">← 返回书架</button>
      <span class="show-title">展 示 视 角</span>
      <div class="show-mode-wrap" id="show-mode-wrap">
        <button type="button" id="show-mode-btn" class="show-mode-btn" aria-haspopup="listbox" aria-expanded="false"></button>
        <div class="show-mode-menu" id="show-mode-menu" role="listbox" aria-label="展示模式">
          ${MODES.map((m) => `<button type="button" class="show-mode-opt" role="option" data-mode="${m.id}">${esc(m.label)}</button>`).join('')}
        </div>
      </div>
    </div>
    <div id="show-stage"><div class="sc-loading">正在布展…</div></div>`;
  document.body.appendChild(overlay);
  trapCleanup = trapFocus(overlay, {
    onEscape: () => {
      if (overlay && overlay.querySelector('#show-mode-menu.open')) {
        closeModeMenu();
        const b = overlay.querySelector('#show-mode-btn');
        if (b) b.focus();
        return;
      }
      closeShowcase();
    },
  });
  bindChrome();
  overlay.focus({ preventScroll: true });
  return (async () => {
    let cfg = {};
    try { cfg = await api.getConfig(); } catch { /* 配置读取失败用默认 */ }
    if (!overlay) return;
    if (MODES.some((m) => m.id === cfg.uiShowcaseMode)) {
      mode = cfg.uiShowcaseMode;
      syncModeUI();
    }
    books = await api.listBooks({ view: 'all', offset: 0, limit: LOAD_LIMIT });
    if (!overlay) return;
    renderMode();
  })().catch((err) => {
    if (!overlay) return;
    overlay.querySelector('#show-stage').innerHTML =
      `<div class="sc-loading">书库加载失败：${esc(err.message || err)}</div>`;
  });
}
