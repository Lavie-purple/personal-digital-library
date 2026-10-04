'use strict';

/**
 * 知识视角（R，SPEC v1.12 · 用户拍板 R2 作者图谱 + R3 概念标签组合）。
 * 上半：作者图谱（author 聚合卡片，著作自动归并，点书走统一出口）。
 * 下半：概念聚合（标注按概念标签分组，卡片上可直接打/改标签）。
 */

import { api } from './api.js';

let overlay = null;
let keyHandler = null;

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

const AVATAR_COLORS = ['#1e3a5f', '#4a2338', '#1f4034', '#3a3a52', '#5f4a1e', '#45222c'];

export function closeKnowledgeView() {
  if (!overlay) return;
  document.removeEventListener('keydown', keyHandler);
  overlay.remove();
  overlay = null;
}

export async function openKnowledgeView() {
  if (overlay) return;
  overlay = document.createElement('div');
  overlay.id = 'rview-overlay';
  overlay.innerHTML = `
    <div class="show-topbar">
      <span id="rv-close">← 返回书架</span>
      <span class="show-title">知 识 视 角</span>
      <span style="width:120px"></span>
    </div>
    <div id="rv-stage"><div class="sc-loading">正在编织知识网络…</div></div>`;
  document.body.appendChild(overlay);
  overlay.querySelector('#rv-close').addEventListener('click', closeKnowledgeView);
  keyHandler = (e) => { if (e.key === 'Escape') closeKnowledgeView(); };
  document.addEventListener('keydown', keyHandler);

  const stage = overlay.querySelector('#rv-stage');
  let books, annotations;
  try {
    [books, annotations] = await Promise.all([
      api.listBooks({ view: 'all', offset: 0, limit: 400 }),
      api.listAllAnnotations(),
    ]);
  } catch (err) {
    stage.innerHTML = `<div class="sc-loading">数据加载失败：${esc(err.message || err)}</div>`;
    return;
  }

  // ── 作者图谱 ──
  const byAuthor = new Map();
  for (const b of books) {
    const key = (b.author || '佚名').trim();
    if (!byAuthor.has(key)) byAuthor.set(key, { name: key, books: [] });
    byAuthor.get(key).books.push(b);
  }
  const authors = [...byAuthor.values()].sort((a, b) => b.books.length - a.books.length);

  // ── 概念聚合 ──
  const byConcept = new Map();
  const untagged = [];
  for (const a of annotations) {
    if (a.concepts.length) {
      for (const c of a.concepts) {
        if (!byConcept.has(c)) byConcept.set(c, []);
        byConcept.get(c).push(a);
      }
    } else {
      untagged.push(a);
    }
  }
  const concepts = [...byConcept.entries()].sort((a, b) => b[1].length - a[1].length);

  const authorCards = authors.slice(0, 24).map((a) => {
    const color = AVATAR_COLORS[a.name.length % AVATAR_COLORS.length];
    const works = a.books.map((b) =>
      `<li data-id="${b.id}" title="查看详情"><b>${esc(b.title)}</b> · ${Math.round((b.progress || 0) / 100)}%</li>`).join('');
    return `<div class="rv-author">
      <div class="rv-avatar" style="background:${color}">${esc(a.name.slice(0, 1))}</div>
      <h3>${esc(a.name)}</h3>
      <div class="rv-works">${a.books.length} 本著作</div>
      <ul>${works}</ul>
    </div>`;
  }).join('');

  const conceptSections = concepts.length
    ? concepts.slice(0, 8).map(([concept, list]) => `
        <section class="rv-concept">
          <h3>#${esc(concept)} <span>${list.length} 条</span></h3>
          ${list.map((a) => `
            <div class="rv-ann">
              <div class="rv-ann-q">${esc(a.selected_text || a.content || '')}</div>
              <div class="rv-ann-meta">${esc(a.book)} · ${esc((a.created_at || '').slice(0, 10))}
                <span class="rv-retag" data-ann="${a.id}" data-cur="${esc(a.concepts.join(','))}">改标签</span>
              </div>
            </div>`).join('')}
        </section>`).join('')
    : '<div class="rv-empty">还没有概念标签 —— 在下方给标注打上 #概念，它们会自动聚到这里</div>';

  const untaggedBlock = untagged.length
    ? `<section class="rv-concept"><h3>未打标签 <span>${untagged.length} 条</span></h3>
        ${untagged.slice(0, 12).map((a) => `
          <div class="rv-ann">
            <div class="rv-ann-q">${esc(a.selected_text || a.content || '')}</div>
            <div class="rv-ann-meta">${esc(a.book)} · ${esc((a.created_at || '').slice(0, 10))}
              <span class="rv-retag" data-ann="${a.id}" data-cur="">+ 打标签</span>
            </div>
          </div>`).join('')}
      </section>`
    : '';

  stage.innerHTML = `
    <div class="rv-body">
      <div class="rv-section-title">作 者 图 谱 <span>${authors.length} 位作者 · ${books.length} 本</span></div>
      <div class="rv-authors">${authorCards}</div>
      <div class="rv-section-title" style="margin-top:34px">概 念 聚 合 <span>${concepts.length} 个概念 · 来自 ${annotations.length} 条标注</span></div>
      <div class="rv-concepts">${conceptSections}${untaggedBlock}</div>
    </div>`;

  // 点书 → 统一出口
  stage.querySelectorAll('.rv-author li').forEach((li) => li.addEventListener('click', () => {
    closeKnowledgeView();
    window.dispatchEvent(new CustomEvent('pdl-open-book', { detail: Number(li.dataset.id) }));
  }));
  // 打/改标签
  stage.querySelectorAll('.rv-retag').forEach((s) => s.addEventListener('click', async () => {
    const id = Number(s.dataset.ann);
    const cur = s.dataset.cur || '';
    const input = prompt('概念标签（多个用逗号分隔，留空清除）：', cur);
    if (input == null) return;
    const list = input.split(/[,，]/).map((c) => c.trim()).filter(Boolean);
    try {
      await api.setAnnotationConcepts(id, list);
      await openKnowledgeView(); // 重开刷新
    } catch (err) { alert('保存失败：' + (err.message || err)); }
  }));
}
