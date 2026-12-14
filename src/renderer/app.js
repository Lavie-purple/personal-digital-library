import { api, IS_MOCK } from './api.js';
import { escapeHtml, coverSrc, statusChip, closeDialog } from './ui.js';
import { openReaderView as readerOpen } from './reader.js';
import { initDetail, openDetail } from './detail.js';
import { openSettingsModal } from './settings.js';
import { openReviewModal } from './review.js';
import { openScanModal } from './scan.js';
import { openShowcase } from './showcase.js';
import { openDataView } from './qview.js';
import { openKnowledgeView } from './rview.js';

const state = {
  view: 'all',
  query: '',
  sort: 'addedDesc',
  mode: 'grid',
  books: [],
  total: 0,
  offset: 0,
  limit: 60,
  selected: new Set(),
  categoryId: null,
  ftsHits: null,
  loading: false,
  firstChunkPage: 0,
  _gridSeq: 0,
  _gridObservers: [],
  _ftsSeq: 0,
};

const $ = (sel) => document.querySelector(sel);
const content = $('#content');

const VIEWS = [
  ['all', '全部图书'], ['recent', '最近加入'], ['reading', '正在阅读'],
  ['unread', '未开始'], ['completed', '已读'], ['paused', '暂停'], ['abandoned', '弃读'],
  ['favorites', '收藏'],
];

const VIEW_LABELS = {
  all: '全部图书', recent: '最近加入', reading: '正在阅读', unread: '未开始',
  completed: '已读', paused: '暂停', abandoned: '弃读', favorites: '收藏', uncategorized: '未分类',
};

// ── 响应式网格参数（与 styles/app.css 断点一致：6/8/10/12/14 列）──

function gridColumns() {
  const w = window.innerWidth;
  if (w >= 3000) return 14;
  if (w >= 2400) return 12;
  if (w >= 1920) return 10;
  if (w >= 1360) return 8;
  return 6;
}

function pageLimit() {
  if (state.mode === 'list') return 60;
  return gridColumns() * 10;
}

function gridMaxChunks() {
  return Math.max(3, Math.ceil(300 / state.limit));
}

// ── 侧栏导航 ──

function syncNavActive() {
  document.querySelectorAll('#sidebar [data-view]').forEach((btn) => {
    const on = state.categoryId == null && btn.dataset.view === state.view;
    btn.classList.toggle('active', on);
    if (on) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  });
  document.querySelectorAll('#category-nav .cat-row').forEach((row) => {
    const on = state.categoryId === Number(row.dataset.cat);
    row.classList.toggle('active', on);
    if (on) row.setAttribute('aria-current', 'page');
    else row.removeAttribute('aria-current');
  });
}

function renderViewNav() {
  const nav = $('#view-nav');
  if (!nav) return;
  nav.innerHTML = `<div class="group-title">书架</div>` +
    VIEWS.map(([view, label]) =>
      `<button type="button" class="nav-item" data-view="${view}">${escapeHtml(label)} <span class="count" data-count="${view}"></span></button>`
    ).join('');
  syncNavActive();
}

async function setView(view) {
  const target = VIEW_LABELS[view] ? view : 'all';
  state.view = target;
  state.categoryId = null;
  state.offset = 0;
  syncNavActive();
  renderCrumb();
  await renderCategories();
  syncNavActive();
  try {
    await refresh();
  } catch (err) {
    console.error('[nav] 刷新失败', err);
    return;
  }
  renderGrid();
}

function bindSidebar() {
  const sidebar = $('#sidebar');
  if (!sidebar) return;
  sidebar.addEventListener('click', (e) => {
    if (e.target.closest('.cat-act') || e.target.closest('#cat-add')) return;
    const btn = e.target.closest('[data-view]');
    if (!btn) return;
    setView(btn.dataset.view).catch((err) => console.error('[nav] 切换视图失败', err));
  });
}

async function renderCounts() {
  for (const [view] of VIEWS) {
    try {
      const n = await api.countBooks({ view, query: '' });
      const el = document.querySelector(`[data-count="${view}"]`);
      if (el) el.textContent = n;
    } catch (err) {
      console.error('[counts] 统计失败', view, err);
    }
  }
}

// ── 卡片与书架 ──

function cardHtml(book) {
  const src = coverSrc(book);
  const pctNum = Math.max(0, Math.min(100, (Number(book.progress) || 0) / 100));
  const pct = pctNum.toFixed(1);
  const formats = Array.isArray(book.formats) ? book.formats : [];
  const formatsText = escapeHtml(formats.join(' · ') || '—');
  const cover = src
    ? `<img src="${escapeHtml(src)}" alt="" loading="lazy" />`
    : `<div class="cover-fallback">暂无封面<br/>${formatsText}</div>`;
  const label = `${book.title || ''}${book.author ? '，' + book.author : ''}`;
  const sel = state.selected.has(book.id) ? ' selected' : '';
  const body = `
    <div class="rc-main">
      <div class="title">${escapeHtml(book.title)}</div>
      <div class="author">${escapeHtml(book.author || '佚名')}</div>
      <div class="progress-track"><div class="progress-bar" style="width:${pct}%"></div></div>
      <div class="meta-row">${statusChip(book.reading_status)}<span class="formats">${escapeHtml(formats.join(' / '))}</span></div>
    </div>`;
  if (state.mode === 'list') {
    return `<div class="card row-card${sel}" data-id="${Number(book.id)}" role="button" tabindex="0" aria-label="${escapeHtml(label)}">
      <div class="cover">${cover}</div>${body}<div class="rc-side"><span class="formats">${pct}%</span></div></div>`;
  }
  return `<div class="card${sel}" data-id="${Number(book.id)}" role="button" tabindex="0" aria-label="${escapeHtml(label)}">
    <div class="cover">${cover}</div>
    <div class="title">${escapeHtml(book.title)}</div>
    <div class="author">${escapeHtml(book.author || '佚名')}</div>
    <div class="progress-track"><div class="progress-bar" style="width:${pct}%"></div></div>
    <div class="meta-row">${statusChip(book.reading_status)}<span class="formats">${escapeHtml(formats.join(' / '))}</span></div>
  </div>`;
}

async function refresh() {
  state.total = await api.countBooks({ view: state.view, query: state.query, categoryId: state.categoryId });
}

function formatSnippet(snippet) {
  return escapeHtml(snippet || '')
    .replace(/&lt;mark&gt;/g, '<mark>')
    .replace(/&lt;\/mark&gt;/g, '</mark>');
}

function renderFtsPanel() {
  if (!content) return;
  content.querySelectorAll('.fts-hits').forEach((el) => el.remove());
  const hits = state.ftsHits && Array.isArray(state.ftsHits.textHits) ? state.ftsHits.textHits : [];
  if (!hits.length) return;
  const panel = document.createElement('div');
  panel.className = 'fts-hits';
  const head = document.createElement('div');
  head.className = 'fts-hits-h';
  head.textContent = `全文命中 ${hits.length} 条`;
  panel.appendChild(head);
  for (const hit of hits) {
    const bk = state.books.find((b) => b.id === hit.book_id);
    const title = hit.title || (bk && bk.title) || '未知';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'fts-hit';
    btn.dataset.book = String(hit.book_id);
    const b = document.createElement('b');
    b.textContent = title;
    btn.appendChild(b);
    btn.appendChild(document.createElement('br'));
    const snip = document.createElement('span');
    snip.className = 'fts-snip';
    snip.innerHTML = formatSnippet(hit.snippet);
    btn.appendChild(snip);
    btn.addEventListener('click', () => {
      openDetail(Number(hit.book_id)).catch((err) => alert('打开详情失败：' + (err.message || err)));
    });
    panel.appendChild(btn);
  }
  content.prepend(panel);
}

function syncBatchBar() {
  const grid = $('#grid');
  if (!grid) return;
  let bar = content.querySelector('.batch-bar');
  if (state.selected.size === 0) {
    if (bar) bar.remove();
    return;
  }
  if (!bar) {
    bar = document.createElement('div');
    bar.className = 'batch-bar';
    bar.innerHTML = '<span class="bb-count" aria-live="polite"></span>' +
      '<button type="button" class="bb-act" data-batch="categorize">归类…</button>' +
      '<button type="button" class="bb-act" data-batch="tag">打标签…</button>' +
      '<button type="button" class="bb-act" data-batch="READING">标为在读</button>' +
      '<button type="button" class="bb-act" data-batch="COMPLETED">标为已读</button>' +
      '<button type="button" class="bb-act" data-batch="favorite">加入收藏</button>' +
      '<button type="button" class="bb-act bb-danger" data-batch="delete">批量删除</button>' +
      '<button type="button" class="bb-cancel">取消</button>';
    bar.querySelectorAll('[data-batch]').forEach((btn) => {
      btn.addEventListener('click', () => doBatch(btn.dataset.batch));
    });
    bar.querySelector('.bb-cancel').addEventListener('click', clearSelection);
    content.insertBefore(bar, grid);
  }
  const count = bar.querySelector('.bb-count');
  if (count) count.textContent = `已选 ${state.selected.size} 本`;
}

function clearSelection() {
  state.selected.clear();
  content.querySelectorAll('.card.selected').forEach((c) => c.classList.remove('selected'));
  syncBatchBar();
}

function renderShell() {
  content.innerHTML = '';
  disconnectGridObservers();
  if (state.total === 0) {
    const isQuery = !!state.query;
    const stat = $('#stat-books');
    if (stat) stat.textContent = '藏书 0 / 0（口径：Book 数，不含重复文件）';
    content.innerHTML = `<div class="empty">
      <div class="empty-title">${isQuery ? '无匹配书籍' : '图书馆还是空的'}</div>
      <div>${isQuery ? '换个关键词，或点下方「清除筛选」。' : '点右上角「导入 / 扫描」，把散落的 PDF / EPUB / MOBI / TXT 收进来。'}</div>
    </div>`;
    if (isQuery) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn';
      btn.id = 'btn-clear-search';
      btn.textContent = '清除筛选';
      btn.addEventListener('click', () => {
        const input = $('#search-input');
        if (input) {
          input.value = '';
          input.dispatchEvent(new Event('input', { bubbles: true }));
        }
      });
      content.querySelector('.empty').appendChild(btn);
    }
    renderFtsPanel();
    return;
  }
  const grid = document.createElement('div');
  grid.className = `grid ${state.mode === 'list' ? 'list-view' : ''}`;
  grid.id = 'grid';
  state.firstChunkPage = 0;
  grid.innerHTML = '<div class="grid-sentinel" id="grid-top-sentinel"></div><div class="grid-sentinel" id="sentinel"></div>';
  content.appendChild(grid);
  syncBatchBar();
  bindCardEvents();
  bindGridWindow();
  renderFtsPanel();
}

function renderGrid() {
  state.books = [];
  state.offset = 0;
  state.loading = false;
  renderCrumb();
  renderShell();
  if (state.total > 0) {
    loadMore().catch((err) => console.error('[grid] 加载失败', err));
  }
}

// ── 书架滑窗虚拟化：DOM 常驻 ≤ gridMaxChunks() 块，上下哨兵按需增删，滚动位置补偿 ──

function makeChunk(pageIndex, page) {
  const div = document.createElement('div');
  div.className = 'grid-page' + (state.mode === 'list' ? ' list-view' : '');
  div.dataset.page = String(pageIndex);
  div.innerHTML = page.map(cardHtml).join('');
  return div;
}

function chunkCount() {
  const grid = $('#grid');
  return grid ? grid.querySelectorAll('.grid-page').length : 0;
}

function trimChunks(fromHead) {
  const grid = $('#grid');
  if (!grid) return;
  const maxChunks = gridMaxChunks();
  while (chunkCount() > maxChunks) {
    const chunks = grid.querySelectorAll('.grid-page');
    if (fromHead) {
      const first = chunks[0];
      const h = first.offsetHeight;
      state.firstChunkPage = Number(first.dataset.page) + 1;
      first.remove();
      content.scrollTop = Math.max(0, content.scrollTop - h);
    } else {
      chunks[chunks.length - 1].remove();
    }
  }
}

async function loadMore() {
  if (state.loading || state.books.length >= state.total) return;
  const gridBefore = $('#grid');
  if (!gridBefore) return;
  const seq = ++state._gridSeq;
  state.loading = seq;
  const pageIndex = Math.floor(state.offset / state.limit);
  const params = {
    view: state.view,
    query: state.query,
    sort: state.sort,
    categoryId: state.categoryId,
    offset: state.offset,
    limit: state.limit,
  };
  try {
    const page = await api.listBooks(params);
    if (state.loading !== seq) return;
    if (!page.length) {
      state.total = state.books.length;
      return;
    }
    state.books.push(...page);
    state.offset += page.length;
    const target = $('#grid');
    if (!target) {
      renderShell();
      return;
    }
    const bottom = target.querySelector('#sentinel');
    const div = makeChunk(pageIndex, page);
    target.insertBefore(div, bottom);
    trimChunks(true);
    const stat = $('#stat-books');
    if (stat) stat.textContent = `藏书 ${state.books.length} / ${state.total}（口径：Book 数，不含重复文件）`;
  } catch (err) {
    console.error('[grid] 加载更多失败', err);
  } finally {
    if (state.loading === seq) state.loading = false;
  }
}

function disconnectGridObservers() {
  if (Array.isArray(state._gridObservers)) {
    for (const io of state._gridObservers) {
      try { io.disconnect(); } catch { /* 已断开 */ }
    }
  }
  state._gridObservers = [];
}

function bindGridWindow() {
  disconnectGridObservers();
  const top = $('#grid-top-sentinel');
  const bottom = $('#sentinel');
  if (!top || !bottom) return;
  const ioBottom = new IntersectionObserver((entries) => {
    if (entries.some((e) => e.isIntersecting)) loadMore();
  }, { root: content, rootMargin: '400px 0px' });
  ioBottom.observe(bottom);
  const ioTop = new IntersectionObserver((entries) => {
    if (!entries.some((e) => e.isIntersecting)) return;
    if (state.loading || !(state.firstChunkPage > 0)) return;
    const start = (state.firstChunkPage - 1) * state.limit;
    const div = makeChunk(state.firstChunkPage - 1, state.books.slice(start, start + state.limit));
    const grid = $('#grid');
    if (!grid) return;
    const topSentinel = grid.querySelector('#grid-top-sentinel');
    grid.insertBefore(div, topSentinel ? topSentinel.nextSibling : grid.firstChild);
    state.firstChunkPage -= 1;
    content.scrollTop += div.offsetHeight;
    trimChunks(false);
  }, { root: content, rootMargin: '200px 0px 0px 0px' });
  ioTop.observe(top);
  state._gridObservers = [ioBottom, ioTop];
}

function bindCardEvents() {
  const grid = $('#grid');
  if (!grid) return;
  const activate = (card, event) => {
    const id = Number(card.dataset.id);
    if (!Number.isFinite(id)) return;
    if (event && (event.ctrlKey || event.metaKey)) {
      if (state.selected.has(id)) state.selected.delete(id);
      else state.selected.add(id);
      card.classList.toggle('selected', state.selected.has(id));
      syncBatchBar();
    } else {
      openDetail(id).catch((err) => alert('打开详情失败：' + (err.message || err)));
    }
  };
  grid.onclick = (event) => {
    const card = event.target.closest('.card');
    if (!card || !grid.contains(card)) return;
    activate(card, event);
  };
  grid.onkeydown = (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const card = event.target.closest && event.target.closest('.card');
    if (!card || card !== event.target) return;
    event.preventDefault();
    activate(card, event);
  };
}

// ── 阅读器 ──

function openReaderView(bookId) {
  readerOpen(bookId, {
    onClosed: () => { refreshAll().catch((err) => console.error('[reader] 刷新失败', err)); },
  });
}

// ── 分类管理 ──

async function renderCategories() {
  let cats;
  try { cats = await api.listCategories(); } catch (err) {
    console.error('[categories] 加载失败', err);
    return;
  }
  const box = $('#category-nav');
  if (!box) return;
  box.innerHTML = cats.map((c) =>
    `<div class="nav-item cat-row" role="button" tabindex="0" aria-label="分类 ${escapeHtml(c.name)}，${Number(c.count) || 0} 本" data-cat="${Number(c.id)}">
      <span class="cat-name">${escapeHtml(c.name)}</span>
      <span class="cat-acts"><button type="button" class="cat-act" data-rename="${Number(c.id)}" title="重命名" aria-label="重命名分类 ${escapeHtml(c.name)}">✎</button><button type="button" class="cat-act" data-del="${Number(c.id)}" title="删除分类（书回到未分类）" aria-label="删除分类 ${escapeHtml(c.name)}">✕</button></span>
      <span class="count">${Number(c.count) || 0}</span>
    </div>`).join('');
  const toggle = (row) => {
    const id = Number(row.dataset.cat);
    state.categoryId = state.categoryId === id ? null : id;
    if (state.categoryId != null) state.view = 'all';
    state.offset = 0;
    syncNavActive();
    renderCrumb();
    refresh()
      .then(renderGrid)
      .catch((err) => console.error('[categories] 刷新失败', err));
  };
  box.querySelectorAll('.cat-row').forEach((row) => {
    row.addEventListener('click', (e) => {
      if (e.target.closest('.cat-act')) return;
      toggle(row);
    });
    row.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      if (e.target !== row) return;
      e.preventDefault();
      toggle(row);
    });
  });
  box.querySelectorAll('[data-rename]').forEach((el) => el.addEventListener('click', async (e) => {
    e.stopPropagation();
    const id = Number(el.dataset.rename);
    const cat = cats.find((c) => c.id === id);
    if (!cat) return;
    const name = prompt('重命名分类：', cat.name);
    if (!name || !name.trim() || name.trim() === cat.name) return;
    try { await api.renameCategory(id, name.trim()); } catch (err) { alert(err.message || err); return; }
    await renderCategories();
    renderCrumb();
  }));
  box.querySelectorAll('[data-del]').forEach((el) => el.addEventListener('click', async (e) => {
    e.stopPropagation();
    const id = Number(el.dataset.del);
    const cat = cats.find((c) => c.id === id);
    if (!cat) return;
    if (!confirm(`删除分类「${cat.name}」？\n（${cat.count} 本书将回到未分类，书目本身不删）`)) return;
    try { await api.deleteCategory(id); } catch (err) { alert('删除分类失败：' + (err.message || err)); return; }
    if (state.categoryId === id) { state.categoryId = null; renderCrumb(); }
    await renderCategories();
    syncNavActive();
    refresh()
      .then(renderGrid)
      .catch((err) => console.error('[categories] 刷新失败', err));
  }));
  syncNavActive();
}

/** 归类对话框：序号选已有 / 输入新名建新 / 留空移出。 */
async function chooseCategoryDialog(bookIds) {
  const cats = await api.listCategories();
  const list = cats.map((c, i) => `${i + 1}. ${c.name}（${c.count}）`).join('\n');
  const input = prompt(`把选中的 ${bookIds.length} 本书归类到：\n${list || '（暂无分类，直接输入新名称）'}\n\n输入序号，或输入新分类名；留空 = 移出分类`);
  if (input == null) return;
  const trimmed = input.trim();
  let categoryId = null;
  if (trimmed) {
    const n = Number(trimmed);
    if (cats[n - 1] && String(n) === trimmed) {
      categoryId = cats[n - 1].id;
    } else {
      const existing = cats.find((c) => c.name === trimmed);
      categoryId = existing ? existing.id : await api.createCategory(trimmed);
    }
  }
  try {
    await api.assignCategory(bookIds, categoryId);
    await renderCategories();
    await refreshAll();
  } catch (err) { alert('归类失败：' + (err.message || err)); }
}

function renderCrumb() {
  const el = $('#crumb');
  if (!el) return;
  const catId = state.categoryId;
  if (catId != null) {
    el.textContent = '分类：…';
    api.listCategories().then((cats) => {
      if (state.categoryId !== catId) return;
      const cat = cats.find((c) => c.id === catId);
      el.textContent = `分类：${cat ? cat.name : '未知'}`;
    }).catch((err) => console.error('[crumb] 分类读取失败', err));
  } else {
    el.textContent = VIEW_LABELS[state.view] || '全部图书';
  }
}

// ── 阅读统计（口径：reading_session 已结束会话，本地时区）──

async function renderStats() {
  const el = $('#stats-box');
  if (!el) return;
  let s;
  try { s = await api.libraryStats(); } catch (err) {
    console.error('[stats] 读取失败', err);
    return;
  }
  const fmt = (ms) => (ms >= 3600000 ? (ms / 3600000).toFixed(1) + ' 小时' : Math.round(ms / 60000) + ' 分钟');
  el.innerHTML = `<div class="group-title">阅读统计</div>
    <div class="stat-grid">
      <div class="stat-cell"><b>${fmt(s.todayMs)}</b><span>今日</span></div>
      <div class="stat-cell"><b>${fmt(s.weekMs)}</b><span>本周</span></div>
      <div class="stat-cell"><b>${Number(s.streakDays) || 0}</b><span>连续天数</span></div>
      <div class="stat-cell"><b>${fmt(s.totalMs)}</b><span>累计</span></div>
    </div>`;
}

// ── 标签 ──

/** 打标签对话框：序号选已有 / 输入新名。 */
async function chooseTagDialog(bookIds) {
  const tags = await api.listTags();
  const list = tags.map((t, i) => `${i + 1}. ${t.name}（${t.count}）`).join('\n');
  const input = prompt(`给选中的 ${bookIds.length} 本书加标签：\n${list || '（暂无标签，直接输入新名称）'}\n\n输入序号，或输入新标签名：`);
  if (input == null) return;
  const trimmed = input.trim();
  if (!trimmed) return;
  try {
    await api.assignTag(bookIds, trimmed);
    await refreshAll();
  } catch (err) { alert('打标签失败：' + (err.message || err)); }
}

$('#cat-add')?.addEventListener('click', async () => {
  const name = prompt('新分类名称：');
  if (!name || !name.trim()) return;
  try { await api.createCategory(name.trim()); } catch (err) { alert(err.message || err); return; }
  await renderCategories();
});

$('#review-entry')?.addEventListener('click', () => openReviewModal({ renderCounts, renderHealth, refreshAll })
  .catch((e) => alert('打开失败：' + (e.message || e))));

// ── 夜间主题（管理视角叠加层，SPEC v1.4；持久化到本机 config）──

function applyTheme(theme) {
  const night = theme === 'night';
  document.documentElement.dataset.theme = night ? 'night' : '';
  const btn = $('#theme-toggle');
  if (btn) {
    btn.textContent = night ? '☀' : '☾';
    btn.setAttribute('aria-label', night ? '切换到日间主题' : '切换到夜间主题');
  }
}

api.getConfig().then((cfg) => applyTheme(cfg.uiTheme)).catch((err) => console.error('[theme] 读取配置失败', err));
$('#theme-toggle')?.addEventListener('click', () => {
  const next = document.documentElement.dataset.theme === 'night' ? 'light' : 'night';
  applyTheme(next);
  api.setConfig('uiTheme', next).catch((err) => console.error('[theme] 保存配置失败', err));
});

async function doBatch(action) {
  const ids = [...state.selected];
  if (!ids.length) return;
  try {
    if (action === 'categorize') {
      await chooseCategoryDialog(ids);
    } else if (action === 'tag') {
      await chooseTagDialog(ids);
    } else if (action === 'favorite') {
      await api.batchShelf(ids, '我的收藏');
      clearSelection();
      await refreshAll();
    } else if (action === 'delete') {
      if (!confirm('确认删除选中的 ' + ids.length + ' 本书？\n（进回收站，可恢复）')) return;
      for (const id of ids) {
        const book = await api.getBook(id);
        for (const f of (book.files || [])) {
          if (f.status === 'AVAILABLE') await api.deleteFile(f.id, 'trash');
        }
      }
      clearSelection();
      await refreshAll();
    } else {
      await api.batchStatus(ids, action);
      clearSelection();
      await refreshAll();
    }
  } catch (err) { alert('批量操作失败：' + (err.message || err)); }
}

// ── 视角入口 ──

$('#btn-showcase')?.addEventListener('click', () => openShowcase().catch((e) => alert('展示视角打开失败：' + (e.message || e))));
$('#btn-qview')?.addEventListener('click', () => openDataView().catch((e) => alert('数据视角打开失败：' + (e.message || e))));
$('#btn-rview')?.addEventListener('click', () => openKnowledgeView().catch((e) => alert('知识视角打开失败：' + (e.message || e))));
$('#btn-settings')?.addEventListener('click', () => openSettingsModal({ refreshAll }).catch((e) => alert('打开失败：' + (e.message || e))));
$('#btn-scan').addEventListener('click', () => openScanModal({ refreshAll }).catch((e) => alert('打开扫描面板失败：' + (e.message || e))));

// 展示视角统一出口：事件接管（showcase.js 不反向 import 本模块）
window.addEventListener('pdl-open-book', (e) => {
  openDetail(Number(e.detail)).catch((err) => alert('打开详情失败：' + (err.message || err)));
});
window.addEventListener('pdl-open-reader', (e) => openReaderView(Number(e.detail)));

initDetail({
  chooseCategoryDialog,
  chooseTagDialog,
  refreshAll,
  openReaderView: (bookId) => openReaderView(bookId),
});

async function refreshAll({ keepOverlay = false } = {}) {
  if (!keepOverlay) closeDialog();
  await Promise.all([
    renderCounts(),
    refresh().catch((err) => console.error('[refresh] 计数失败', err)),
    renderCategories(),
    renderStats(),
  ]);
  renderCrumb();
  renderGrid();
  renderHealth().catch((err) => console.error('[health] 读取失败', err));
}

// ── 健康盒 ──

async function renderHealth() {
  const h = await api.getHealth();
  const box = $('#health-box');
  if (box) {
    box.innerHTML = `
      <div class="h-row"><span>藏书</span><span>${Number(h.totalBooks) || 0}</span></div>
      <div class="h-row"><span>文件丢失</span><span class="${h.missing ? 'h-danger' : ''}">${Number(h.missing) || 0}</span></div>
      <div class="h-row"><span>移动待确认</span><span class="${h.moved ? 'h-warn' : ''}">${Number(h.moved) || 0}</span></div>
      <div class="h-row"><span>疑似重复</span><span class="${h.duplicates ? 'h-warn' : ''}">${Number(h.duplicates) || 0}</span></div>
      <div class="h-row"><span>待人工确认</span><span class="${h.reviewPending ? 'h-warn' : ''}">${Number(h.reviewPending) || 0}</span></div>
      <div class="h-row"><span>未分类</span><span>${Number(h.uncategorized) || 0}</span></div>
      <div class="h-row"><span>元数据缺失</span><span>${Number(h.metadataMissing) || 0}</span></div>`;
  }
  const unc = $('#count-uncategorized');
  if (unc) unc.textContent = h.uncategorized;
  const reviewCount = $('#count-review');
  if (reviewCount) reviewCount.textContent = h.reviewPending || '';
}

// ── 启动 ──

$('#search-input').addEventListener('input', (e) => {
  state.query = e.target.value.trim();
  state.ftsHits = null;
  state.offset = 0;
  clearTimeout(state._ftsTimer);
  const seq = ++state._ftsSeq;
  const query = state.query;
  refresh()
    .then(renderGrid)
    .catch((err) => console.error('[search] 刷新失败', err));
  renderFtsPanel();
  if (query.length < 2) return;
  state._ftsTimer = setTimeout(async () => {
    if (seq !== state._ftsSeq || query !== state.query) return;
    try {
      const r = await api.search(query);
      if (seq !== state._ftsSeq || query !== state.query) return;
      state.ftsHits = r;
      renderFtsPanel();
    } catch (err) {
      console.error('[search] 全文检索失败', err);
      if (seq === state._ftsSeq) { state.ftsHits = null; renderFtsPanel(); }
    }
  }, 500);
});

$('#sort-select').addEventListener('change', (e) => {
  state.sort = e.target.value;
  state.offset = 0;
  refreshAll().catch((err) => console.error('[sort] 刷新失败', err));
});

$('#view-toggle').addEventListener('click', (e) => {
  const btn = e.target.closest('button');
  if (!btn) return;
  state.mode = btn.dataset.mode === 'list' ? 'list' : 'grid';
  state.limit = pageLimit();
  state.offset = 0;
  state.selected.clear();
  $('#view-toggle').querySelectorAll('button').forEach((b) => {
    const on = b === btn;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
  renderGrid();
});

let lastCols = gridColumns();
window.addEventListener('resize', () => {
  const cols = gridColumns();
  if (cols === lastCols) return;
  lastCols = cols;
  if (state.mode !== 'grid') return;
  state.limit = pageLimit();
  state.offset = 0;
  renderGrid();
});

if (IS_MOCK) {
  const banner = document.createElement('div');
  banner.className = 'mock-banner';
  banner.textContent = '视觉样张 · mock 预览数据（真实数据流在 Electron 内运行）';
  document.body.appendChild(banner);
  const statMock = $('#stat-mock');
  if (statMock) statMock.style.display = '';
}

state.limit = pageLimit();
lastCols = gridColumns();
$('#view-toggle').querySelectorAll('button').forEach((b) => {
  b.setAttribute('aria-pressed', b.classList.contains('active') ? 'true' : 'false');
});
renderViewNav();
bindSidebar();
renderCategories();
refreshAll().catch((err) => console.error('[startup] 初始化失败', err));
