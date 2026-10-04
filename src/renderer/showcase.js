'use strict';

/**
 * 展示视角（SPEC v0.4 多视角架构 · v1.6 首期落地）。
 * 公共壳：全屏 overlay + 模式切换器（config.uiShowcaseMode 记忆）+ 统一出口。
 * 统一出口纪律：任何模式下选中书 → 关闭展示层 → 派发 window 事件
 *   'pdl-open-book'(bookId) / 'pdl-open-reader'(bookId)，由 app.js 接管渲染
 *   （本模块不反向 import app.js，避免循环依赖）。
 * 首批模式：N12 书架墙 / N2 封面巨墙 / N7 巨幕海报；其余方向按批次补入 MODES。
 */

import { api } from './api.js';

const SPINE_PALETTE = ['#1e3a5f', '#4a2338', '#1f4034', '#3a3a52', '#5f4a1e', '#26314a', '#45222c', '#14343d', '#2d2d1e', '#4a1e3a'];
const MODES = [
  { id: 'wall', label: '书架墙（N12）', render: renderWall },
  { id: 'coverwall', label: '封面巨墙（N2）', render: renderCoverWall },
  { id: 'hero', label: '巨幕海报（N7）', render: renderHero },
];
const LOAD_LIMIT = 400; // 展示数据上限（口径：单次取书 ≤400 本，全量渲染走分块）

let overlay = null;
let books = [];
let mode = 'wall';
let heroIdx = 0;
let keyHandler = null;

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function coverSrc(b) {
  if (!b.cover_path) return null;
  if (b.cover_path.startsWith('data:')) return b.cover_path;
  return `pdl-file://${encodeURIComponent(b.cover_path)}`;
}

function spineColor(b) {
  let h = 0;
  const t = String(b.title || '');
  for (let i = 0; i < t.length; i++) h = (h * 31 + t.charCodeAt(i)) >>> 0;
  return SPINE_PALETTE[h % SPINE_PALETTE.length];
}

function coverBlock(b, cls) {
  const src = coverSrc(b);
  const h = Math.round(100 + (String(b.title || '').length % 5) * 18);
  const body = src
    ? `<img src="${src}" alt="" loading="lazy" style="width:100%;height:${h}%;object-fit:cover"/>`
    : `<div style="width:100%;height:${h}%;background:${spineColor(b)};display:flex;align-items:flex-end;padding:8px 6px;font-size:9px;color:rgba(255,255,255,.75)">${esc(b.title || '')}</div>`;
  return `<div class="${cls}" data-id="${b.id}" title="${esc(b.title)}">${body}</div>`;
}

function el(tag, cls, html) {
  const d = document.createElement(tag);
  if (cls) d.className = cls;
  if (html != null) d.innerHTML = html;
  return d;
}

// ── 模式：N12 书架墙 ──
function renderWall(stage) {
  const wall = el('div', 'sc-wall');
  const perShelf = 14;
  for (let i = 0; i < books.length; i += perShelf) {
    const shelf = el('div', 'sc-shelf');
    for (const b of books.slice(i, i + perShelf)) {
      const spine = el('div', 'sc-spine', `<i>${esc(b.title || '未命名')}</i>`);
      spine.style.background = spineColor(b);
      spine.dataset.id = b.id;
      shelf.appendChild(spine);
    }
    wall.appendChild(shelf);
  }
  stage.appendChild(wall);
}

// ── 模式：N2 封面巨墙 ──
function renderCoverWall(stage) {
  const wall = el('div', 'sc-coverwall');
  wall.innerHTML = books.map((b) => {
    const meta = `<div class="sc-cw-meta"><b>${esc(b.title)}</b><span>${esc(b.author || '佚名')} · ${Math.round((b.progress || 0) / 100)}%</span></div>`;
    return `<div class="sc-cw-cell" data-id="${b.id}">${coverBlock(b, 'sc-cw-im')}${meta}</div>`;
  }).join('');
  stage.appendChild(wall);
}

// ── 模式：N7 巨幕海报 ──
function renderHero(stage) {
  heroIdx = Math.max(0, Math.min(books.length - 1, heroIdx));
  const b = books[heroIdx];
  const src = coverSrc(b);
  const pct = Math.round((b.progress || 0) / 100);
  const bg = src ? `url("${src}")` : 'none';
  stage.innerHTML = `
    <div class="sc-hero-bg" style="background-image:${bg}"></div>
    <div class="sc-hero-shade"></div>
    <div class="sc-hero-info">
      <div class="sc-hero-k">展 示 · ${heroIdx + 1} / ${books.length}</div>
      <h2>${esc(b.title)}</h2>
      <div class="sc-hero-meta">${esc(b.author || '佚名')} · ${esc(STATUS_ZH_LABEL(b))} · 已读 ${pct}%</div>
      <div class="sc-hero-acts"><span class="pri" data-open-reader="${b.id}">打开阅读</span><span data-open-book="${b.id}">查看详情</span></div>
    </div>
    <div class="sc-hero-thumbs">${books.slice(0, 60).map((t, i) => coverBlock(t, `sc-hero-th${i === heroIdx ? ' on' : ''}`)).join('')}</div>`;
  stage.querySelector('[data-open-reader]').addEventListener('click', () => openReader(b.id));
  stage.querySelectorAll('.sc-hero-th').forEach((th) => th.addEventListener('click', () => {
    heroIdx = Number(th.dataset.id);
    renderHero(stage);
  }));
  stage.querySelectorAll('[data-open-book]').forEach((s) => s.addEventListener('click', () => openBook(b.id)));
}

function STATUS_ZH_LABEL(b) {
  return { READING: '在读', UNREAD: '未开始', COMPLETED: '已读', PAUSED: '暂停', ABANDONED: '弃读' }[b.reading_status] || b.reading_status || '';
}

// ── 统一出口 ──
function openBook(bookId) {
  closeShowcase();
  window.dispatchEvent(new CustomEvent('pdl-open-book', { detail: bookId }));
}

function openReader(bookId) {
  closeShowcase();
  window.dispatchEvent(new CustomEvent('pdl-open-reader', { detail: bookId }));
}

// ── 公共壳 ──
function renderMode() {
  const stage = overlay.querySelector('#show-stage');
  stage.innerHTML = '';
  const def = MODES.find((m) => m.id === mode) || MODES[0];
  def.render(stage);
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
      const stage = overlay.querySelector('#show-stage');
      if (stage) renderHero(stage);
    }
  };
  document.addEventListener('keydown', keyHandler);
  // 统一出口：点书（除 hero 自带按钮外）
  overlay.querySelector('#show-stage').addEventListener('click', (e) => {
    const target = e.target.closest('[data-id]');
    if (!target) return;
    if (e.target.closest('[data-open-reader]') || e.target.closest('[data-open-book]')) return;
    openBook(Number(target.dataset.id));
  });
}

export function closeShowcase() {
  if (!overlay) return;
  document.removeEventListener('keydown', keyHandler);
  overlay.remove();
  overlay = null;
  books = [];
}

export async function openShowcase() {
  if (overlay) return;
  let cfg = {};
  try { cfg = await api.getConfig(); } catch { /* 配置读取失败用默认 */ }
  mode = MODES.some((m) => m.id === cfg.uiShowcaseMode) ? cfg.uiShowcaseMode : 'wall';
  overlay = el('div', 'show-overlay');
  overlay.innerHTML = `
    <div class="show-topbar">
      <span id="show-close">← 返回书架</span>
      <span class="show-title">展 示 视 角</span>
      <select id="show-mode" aria-label="展示模式">${MODES.map((m) => `<option value="${m.id}">${esc(m.label)}</option>`).join('')}</select>
    </div>
    <div id="show-stage"><div class="sc-loading">正在布展…</div></div>`;
  document.body.appendChild(overlay);
  try {
    books = await api.listBooks({ view: 'all', offset: 0, limit: LOAD_LIMIT });
  } catch (err) {
    overlay.querySelector('#show-stage').innerHTML = `<div class="sc-loading">书库加载失败：${esc(err.message || err)}</div>`;
    return;
  }
  bindChrome();
  renderMode();
}
