'use strict';

/**
 * 知识视角（R，SPEC v1.12 · 用户拍板 R2 作者图谱 + R3 概念标签组合）。
 * 上半：作者图谱（author 聚合卡片，著作自动归并，点书走统一出口）。
 * 下半：概念聚合（标注按概念标签分组，卡片上可直接打/改标签）。
 */

import { api } from './api.js';
import { escapeHtml, prepareDialog, trapFocus } from './ui.js';

let overlay = null;
let trapCleanup = null;
let triggerEl = null;
let onClosed = null;

const AVATAR_COLORS = ['var(--rv-av-0)', 'var(--rv-av-1)', 'var(--rv-av-2)', 'var(--rv-av-3)', 'var(--rv-av-4)', 'var(--rv-av-5)'];
const PAGE = 200;
const AUTHORS_LIMIT = 24;
const CONCEPTS_LIMIT = 8;
const UNTAGGED_LIMIT = 12;
const AUTHOR_WORKS_LIMIT = 6;
const CONCEPT_ANN_LIMIT = 8;
const NOTE_BOOK_LIMIT = 6;
const NOTE_ITEM_LIMIT = 5;
const NOTE_TYPE_LABEL = { note: '笔记', bookmark: '书签' };

export function closeKnowledgeView() {
  if (!overlay) return;
  if (trapCleanup) {
    try { trapCleanup(); } catch { /* 已清理 */ }
    trapCleanup = null;
  }
  overlay.remove();
  overlay = null;
  if (triggerEl && triggerEl.isConnected) triggerEl.focus({ preventScroll: true });
  triggerEl = null;
  const cb = onClosed;
  onClosed = null;
  if (typeof cb === 'function') cb();
}

async function fetchAllBooks() {
  const all = [];
  let offset = 0;
  for (let guard = 0; guard < 1000; guard += 1) {
    const page = await api.listBooks({ view: 'all', offset, limit: PAGE });
    if (!Array.isArray(page) || !page.length) break;
    all.push(...page);
    offset += page.length;
    if (page.length < PAGE) break;
  }
  return all;
}

function moreNote(shown, total, unit) {
  if (total <= shown) return '';
  return `<div class="rv-note">仅显示前 ${shown} ${unit}，共 ${total} ${unit}（可在搜索框缩小范围查看）</div>`;
}

async function renderKnowledgeView(stage) {
  let books, annotations;
  try {
    [books, annotations] = await Promise.all([fetchAllBooks(), api.listAllAnnotations()]);
  } catch (err) {
    stage.innerHTML = `<div class="sc-loading">数据加载失败：${escapeHtml(err.message || err)}</div>`;
    return;
  }
  if (!Array.isArray(annotations)) annotations = [];

  // ── 作者图谱 ──
  const byAuthor = new Map();
  for (const b of books) {
    const key = (b.author || '佚名').trim() || '佚名';
    if (!byAuthor.has(key)) byAuthor.set(key, { name: key, books: [] });
    byAuthor.get(key).books.push(b);
  }
  const authors = [...byAuthor.values()].sort((a, b) => b.books.length - a.books.length);

  // ── 概念聚合 ──
  const byConcept = new Map();
  const untagged = [];
  for (const a of annotations) {
    const cons = Array.isArray(a.concepts) ? a.concepts : [];
    if (cons.length) {
      for (const c of cons) {
        if (!byConcept.has(c)) byConcept.set(c, []);
        byConcept.get(c).push(a);
      }
    } else {
      untagged.push(a);
    }
  }
  const concepts = [...byConcept.entries()].sort((a, b) => b[1].length - a[1].length);

  const foldBlock = (items, limit, summary, renderItem) => {
    const head = items.slice(0, limit).map(renderItem).join('');
    const rest = items.slice(limit);
    if (!rest.length) return head;
    return `${head}<details class="rv-fold"><summary>${summary(rest.length)}</summary>${rest.map(renderItem).join('')}</details>`;
  };

  // ── 书签与笔记（按书分组，最新在前）：没有概念标签也能集中回看 / 回跳 ──
  const noteBooks = (() => {
    const map = new Map();
    for (const a of annotations) {
      if (a.type !== 'note' && a.type !== 'bookmark') continue;
      const key = Number(a.book_id);
      if (!map.has(key)) map.set(key, { bookId: key, book: a.book || '未知', items: [] });
      map.get(key).items.push(a);
    }
    return [...map.values()];
  })();
  const noteTotal = noteBooks.reduce((n, g) => n + g.items.length, 0);
  const renderAid = (a) => `
    <button type="button" class="rv-aid" data-aid-book="${Number(a.book_id)}" data-aid-ann="${Number(a.id)}" title="打开阅读器并跳到该位置">
      <span class="rv-aid-type">${NOTE_TYPE_LABEL[a.type] || escapeHtml(a.type)}</span>
      <span class="rv-aid-txt">${escapeHtml(a.type === 'note' ? (a.content || a.selected_text || '（空笔记）') : (a.selected_text || a.content || '位置书签'))}</span>
      <span class="rv-aid-time">${escapeHtml((a.created_at || '').slice(0, 10))}</span>
    </button>`;
  const noteSections = noteBooks.slice(0, NOTE_BOOK_LIMIT).map((g) => `
    <section class="rv-aid-book">
      <h3>${escapeHtml(g.book)} <span>${g.items.length} 条</span></h3>
      ${foldBlock(g.items, NOTE_ITEM_LIMIT, (n) => `展开其余 ${n} 条`, renderAid)}
    </section>`).join('');

  const renderWork = (b) =>
    `<li><button type="button" class="rv-work" data-id="${Number(b.id)}" title="查看详情"><b>${escapeHtml(b.title)}</b> · ${Math.round((b.progress || 0) / 100)}%</button></li>`;
  const renderAnn = (a, label) => `
    <div class="rv-ann">
      <div class="rv-ann-q">${escapeHtml(a.selected_text || a.content || '')}</div>
      <div class="rv-ann-meta">${escapeHtml(a.book)} · ${escapeHtml((a.created_at || '').slice(0, 10))}
        <button type="button" class="rv-retag" data-ann="${Number(a.id)}" data-cur="${escapeHtml((Array.isArray(a.concepts) ? a.concepts : []).join(','))}">${label}</button>
      </div>
    </div>`;

  const authorCards = authors.slice(0, AUTHORS_LIMIT).map((a) => {
    const color = AVATAR_COLORS[a.name.length % AVATAR_COLORS.length];
    const works = a.books.slice(0, AUTHOR_WORKS_LIMIT).map(renderWork).join('');
    const restWorks = a.books.slice(AUTHOR_WORKS_LIMIT);
    const fold = restWorks.length
      ? `<details class="rv-fold"><summary>展开其余 ${restWorks.length} 本著作</summary><ul>${restWorks.map(renderWork).join('')}</ul></details>`
      : '';
    return `<div class="rv-author">
      <div class="rv-avatar" style="background:${color}">${escapeHtml(a.name.slice(0, 1))}</div>
      <h3>${escapeHtml(a.name)}</h3>
      <div class="rv-works">${a.books.length} 本著作</div>
      <ul>${works}</ul>${fold}
    </div>`;
  }).join('');

  const conceptSections = concepts.length
    ? concepts.slice(0, CONCEPTS_LIMIT).map(([concept, list]) => `
        <section class="rv-concept">
          <h3>#${escapeHtml(concept)} <span>${list.length} 条</span></h3>
          ${foldBlock(list, CONCEPT_ANN_LIMIT, (n) => `展开其余 ${n} 条标注`, (a) => renderAnn(a, '改标签'))}
        </section>`).join('')
    : '<div class="rv-empty">还没有概念标签 —— 在下方给标注打上 #概念，它们会自动聚到这里</div>';

  const untaggedBlock = untagged.length
    ? `<section class="rv-concept"><h3>未打标签 <span>${untagged.length} 条</span></h3>
        ${foldBlock(untagged, UNTAGGED_LIMIT, (n) => `展开其余 ${n} 条`, (a) => renderAnn(a, '+ 打标签'))}
      </section>`
    : '';

  stage.innerHTML = `
    <div class="rv-body">
      <div class="rv-section-title">作 者 图 谱 <span>${authors.length} 位作者 · ${books.length} 本</span></div>
      <div class="rv-authors">${authorCards}</div>
      ${moreNote(AUTHORS_LIMIT, authors.length, '位作者')}
      <div class="rv-section-title" style="margin-top:34px">概 念 聚 合 <span>${concepts.length} 个概念 · 来自 ${annotations.length} 条标注</span></div>
      <div class="rv-concepts">${conceptSections}${untaggedBlock}</div>
      ${moreNote(CONCEPTS_LIMIT, concepts.length, '个概念')}
      <div class="rv-section-title" style="margin-top:34px">书 签 与 笔 记 <span>${noteTotal} 条 · 来自 ${noteBooks.length} 本书</span></div>
      <div class="rv-notes">${noteSections || '<div class="rv-empty">还没有书签或笔记 —— 在阅读器里选中正文加笔记，或点「＋书签」记下当前位置</div>'}</div>
      ${moreNote(NOTE_BOOK_LIMIT, noteBooks.length, '本书')}
    </div>`;

  // 点书 → 统一出口
  stage.querySelectorAll('.rv-work').forEach((btn) => btn.addEventListener('click', () => {
    const bookId = Number(btn.dataset.id);
    closeKnowledgeView();
    window.dispatchEvent(new CustomEvent('pdl-open-book', { detail: bookId }));
  }));
  // 书签/笔记 → 打开阅读器并跳到标注位置
  stage.querySelectorAll('.rv-aid').forEach((btn) => btn.addEventListener('click', () => {
    const bookId = Number(btn.dataset.aidBook);
    const ann = annotations.find((a) => Number(a.id) === Number(btn.dataset.aidAnn));
    closeKnowledgeView();
    window.dispatchEvent(new CustomEvent('pdl-open-reader', {
      detail: { bookId, jumpLocator: (ann && ann.locator) || null },
    }));
  }));
  // 打/改标签
  stage.querySelectorAll('.rv-retag').forEach((btn) => btn.addEventListener('click', async () => {
    const id = Number(btn.dataset.ann);
    const cur = btn.dataset.cur || '';
    const input = prompt('概念标签（多个用逗号分隔，留空清除）：', cur);
    if (input == null) return;
    const list = input.split(/[,，]/).map((c) => c.trim()).filter(Boolean);
    try {
      await api.setAnnotationConcepts(id, list);
      await renderKnowledgeView(stage);
    } catch (err) { alert('保存失败：' + (err.message || err)); }
  }));
}

export async function openKnowledgeView({ onClose } = {}) {
  if (overlay) return;
  onClosed = typeof onClose === 'function' ? onClose : null;
  triggerEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  overlay = document.createElement('div');
  overlay.id = 'rview-overlay';
  overlay.tabIndex = -1;
  prepareDialog(overlay, '知识视角');
  overlay.innerHTML = `
    <div class="show-topbar">
      <button type="button" class="show-back" id="rv-close">← 返回书架</button>
      <span class="show-title">知 识 视 角</span>
      <span class="show-topbar-spacer"></span>
    </div>
    <div id="rv-stage"><div class="sc-loading">正在编织知识网络…</div></div>`;
  document.body.appendChild(overlay);
  overlay.querySelector('#rv-close').addEventListener('click', closeKnowledgeView);
  trapCleanup = trapFocus(overlay, { onEscape: closeKnowledgeView });
  overlay.focus({ preventScroll: true });
  const stage = overlay.querySelector('#rv-stage');
  await renderKnowledgeView(stage);
}
