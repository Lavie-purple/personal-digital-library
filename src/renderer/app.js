import { api, IS_MOCK, STATUS_ZH } from './api.js';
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
  scanning: false,
  categoryId: null,
};

const $ = (sel) => document.querySelector(sel);
const content = $('#content');

const VIEWS = [
  ['all', '全部图书'], ['recent', '最近加入'], ['reading', '正在阅读'],
  ['unread', '未开始'], ['completed', '已读'], ['paused', '暂停'], ['abandoned', '弃读'],
  ['favorites', '收藏'],
];

function coverSrc(book) {
  if (!book.cover_path) return null;
  // 真实模式：封面走 pdl-file 白名单协议；mock 模式：已是 data URI
  if (book.cover_path.startsWith('data:')) return book.cover_path;
  return `pdl-file://${encodeURIComponent(book.cover_path)}`;
}

function statusChip(status) {
  const zh = STATUS_ZH[status] || status;
  return `<span class="chip status-${status}">${zh}</span>`;
}

function renderViewNav() {
  $('#view-nav').innerHTML =
    `<div class="group-title">书架</div>` +
    VIEWS.map(([view, label]) =>
      `<button class="nav-item ${state.view === view ? 'active' : ''}" data-view="${view}">${label} <span class="count" data-count="${view}"></span></button>`
    ).join('');
  $('#view-nav').querySelectorAll('[data-view]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.view = btn.dataset.view;
      state.categoryId = null;
      state.offset = 0;
      refresh().then(renderGrid);
    });
  });
}

// ── 标注系统（EPUB 选中文本 → 浮出菜单 → 保存 → 高亮渲染）──

/** 收集根内可见文本节点（已在 mark 内的跳过，防止重复包裹）。 */
function collectTextNodes(root) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => (n.parentElement && n.parentElement.closest('mark')
      ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  return nodes;
}

/**
 * 跨节点文本匹配包裹：把 needle 在 root 文本流中的每处命中（可跨元素边界）包上 <mark>。
 * 流程：拼流定位 → 映射回节点区间 → 同节点区间按起点倒序包裹（拆分不影响更早偏移）。
 * 跨元素命中的后续段带 data-hid 同组标记；返回每处命中的首个 mark（锚点，DOM 顺序）。
 */
function wrapTextMatches(root, needle, { className = 'pdl-hit', caseInsensitive = false, maxHits = 500 } = {}) {
  if (!needle) return [];
  const nodes = collectTextNodes(root);
  const spans = [];
  let stream = '';
  for (const n of nodes) {
    spans.push({ node: n, start: stream.length });
    stream += n.nodeValue;
  }
  const hay = caseInsensitive ? stream.toLowerCase() : stream;
  const ned = caseInsensitive ? needle.toLowerCase() : needle;
  const ranges = [];
  let from = 0;
  while (ranges.length < maxHits) {
    const idx = hay.indexOf(ned, from);
    if (idx < 0) break;
    ranges.push([idx, idx + ned.length]);
    from = idx + ned.length;
  }
  // 每个节点的包裹任务
  const jobs = new Map(); // node → [{s, e, hid}]
  ranges.forEach(([rs, re], hid) => {
    for (const span of spans) {
      const s = Math.max(rs, span.start);
      const e = Math.min(re, span.start + span.node.nodeValue.length);
      if (s >= e) continue;
      if (!jobs.has(span.node)) jobs.set(span.node, []);
      jobs.get(span.node).push({ s: s - span.start, e: e - span.start, hid });
    }
  });
  for (const [node, segs] of jobs) {
    segs.sort((a, b) => b.s - a.s); // 倒序包裹：同一节点先包后面的，前面偏移不失效
    for (const seg of segs) {
      try {
        const r = document.createRange();
        r.setStart(node, seg.s);
        r.setEnd(node, seg.e);
        const m = document.createElement('mark');
        m.className = className;
        m.dataset.hid = seg.hid;
        r.surroundContents(m);
      } catch { /* 包裹失败的段跳过 */ }
    }
  }
  const firstClass = className.split(' ')[0];
  return ranges.map((_, hid) => root.querySelector(`mark.${firstClass}[data-hid="${hid}"]`)).filter(Boolean);
}

/** 把已保存的高亮/笔记标注渲染到正文（支持跨元素选区）；同一文本多处出现时取首处。 */
async function applyAnnotationHighlights(content, bookId) {
  let annotations;
  try { annotations = (await api.listAnnotations(bookId)) || []; } catch { return; }
  const marks = annotations.filter((a) => (a.type === 'highlight' || a.type === 'note') && a.selected_text);
  for (const ann of marks) {
    const anchor = wrapTextMatches(content, ann.selected_text, {
      className: ann.type === 'note' ? 'pdl-hl pdl-hl-note' : 'pdl-hl',
      maxHits: 1,
    })[0];
    if (anchor) {
      anchor.dataset.annId = ann.id;
      if (ann.content) anchor.title = `笔记：${ann.content}`;
    }
  }
}

function setupAnnotationMenu(overlay, content, data) {
  const menu = document.createElement('div');
  menu.id = 'ann-menu';
  menu.style.cssText = 'position:fixed;display:none;z-index:300;background:#1e293b;color:#e2e8f0;border-radius:8px;padding:6px 4px;font-size:11.5px;box-shadow:0 6px 20px rgba(0,0,0,.4);gap:2px;';
  menu.innerHTML = ['复制','高亮','笔记','书签'].map(a =>
    '<span data-a="' + a + '" style="padding:4px 10px;cursor:pointer;border-radius:4px;display:inline-block">' + a + '</span>'
  ).join('');
  document.body.appendChild(menu);

  let selData = null;
  content.addEventListener('mouseup', () => {
    setTimeout(() => {
      const sel = window.getSelection();
      const text = sel.toString().trim();
      if (!text || text.length < 2) { menu.style.display = 'none'; return; }
      const range = sel.getRangeAt(0);
      const rect = range.getBoundingClientRect();
      menu.style.left = Math.max(10, rect.left + rect.width / 2 - 60) + 'px';
      menu.style.top = (rect.top - 42) + 'px';
      menu.style.display = 'flex';
      selData = { text, sectionIndex: getVisibleSection(content) };
    }, 50);
  });
  document.addEventListener('mousedown', (e) => {
    if (!menu.contains(e.target)) menu.style.display = 'none';
  });

  menu.addEventListener('click', async (e) => {
    const act = e.target.dataset.a;
    if (!act || !selData) return;
    const locator = { kind: 'epub', sectionIndex: selData.sectionIndex, charOffset: 0, anchorText: selData.text.slice(0, 32) };
    if (act === '复制') {
      navigator.clipboard.writeText(selData.text);
    } else if (act === '高亮') {
      await api.addAnnotation({ bookId: data.bookId, fileId: data.fileId, type: 'highlight', selectedText: selData.text, locator, color: 'yellow' });
      applyAnnotationHighlights(content, data.bookId);
    } else if (act === '笔记') {
      const note = prompt('笔记内容：');
      if (note) {
        await api.addAnnotation({ bookId: data.bookId, fileId: data.fileId, type: 'note', content: note, selectedText: selData.text, locator });
        applyAnnotationHighlights(content, data.bookId);
      }
    } else if (act === '书签') {
      await api.addAnnotation({ bookId: data.bookId, fileId: data.fileId, type: 'bookmark', locator });
    }
    menu.style.display = 'none';
    window.getSelection().removeAllRanges();
  });
}

renderViewNav();

async function renderCounts() {
  for (const [view] of VIEWS) {
    const n = await api.countBooks({ view, query: '' });
    const el = document.querySelector(`[data-count="${view}"]`);
    if (el) el.textContent = n;
  }
}

function cardHtml(book) {
  const src = coverSrc(book);
  const pct = (book.progress / 100).toFixed(1);
  const cover = src
    ? `<img src="${src}" alt="" loading="lazy" />`
    : `<div class="cover-fallback">暂无封面<br/>${book.formats.join(' · ')}</div>`;
  const body = `
    <div class="rc-main">
      <div class="title">${escapeHtml(book.title)}</div>
      <div class="author">${escapeHtml(book.author || '佚名')}</div>
      <div class="progress-track"><div class="progress-bar" style="width:${(book.progress / 100).toFixed(1)}%"></div></div>
      <div class="meta-row">${statusChip(book.reading_status)}<span class="formats">${book.formats.join(' / ')}</span></div>
    </div>`;
  if (state.mode === 'list') {
    return `<div class="card row-card ${state.selected.has(book.id) ? 'selected' : ''}" data-id="${book.id}">
      <div class="cover">${cover}</div>${body}<div class="rc-side"><span class="formats">${pct}%</span></div></div>`;
  }
  return `<div class="card ${state.selected.has(book.id) ? 'selected' : ''}" data-id="${book.id}">
    <div class="cover">${cover}</div>
    <div class="title">${escapeHtml(book.title)}</div>
    <div class="author">${escapeHtml(book.author || '佚名')}</div>
    <div class="progress-track"><div class="progress-bar" style="width:${pct}%"></div></div>
    <div class="meta-row">${statusChip(book.reading_status)}<span class="formats">${book.formats.join(' / ')}</span></div>
  </div>`;
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

async function refresh() {
  state.total = await api.countBooks({ view: state.view, query: state.query, format: state.format, categoryId: state.categoryId });
}

function renderShell() {
  content.innerHTML = '';
  if (state.total === 0) {
    content.innerHTML = `<div class="empty">
      <div class="empty-title">${state.query ? '无匹配书籍' : '图书馆还是空的'}</div>
      <div>${state.query ? '换个关键词，或点右侧「清除筛选」。' : '点右上角「导入 / 扫描」，把散落的 PDF / EPUB / MOBI / TXT 收进来。'}</div>
    </div>`;
    return;
  }
  // 全文命中片段
  if (state.ftsHits && state.ftsHits.textHits && state.ftsHits.textHits.length) {
    const panel = document.createElement('div');
    panel.className = 'fts-hits';
    panel.innerHTML = `<div class="fts-hits-h">全文命中 ${state.ftsHits.textHits.length} 条</div>` +
      state.ftsHits.textHits.map(h => {
        const bk = state.books.find(b => b.id === h.book_id);
        const title = bk ? bk.title : '未知';
        return `<div class="fts-hit" data-book="${h.book_id}"><b>${escapeHtml(title)}</b><br/><span class="fts-snip">${h.snippet || ''}</span></div>`;
      }).join('');
    content.appendChild(panel);
  }
  const grid = document.createElement('div');
  grid.className = `grid ${state.mode === 'list' ? 'list-view' : ''}`;
  grid.id = 'grid';
  // 滑窗虚拟化（SPEC §7 红线：禁止全量渲染）：DOM 只保留 5 个分页块，双向哨兵增删
  state.firstChunkPage = 0;
  grid.innerHTML = '<div class="grid-sentinel" id="grid-top-sentinel"></div><div class="grid-sentinel" id="sentinel"></div>';
  content.appendChild(grid);
  if (state.selected.size > 0) {
    const bar = document.createElement('div');
    bar.className = 'batch-bar';
    bar.innerHTML = '<span class="bb-count">已选 ' + state.selected.size + ' 本</span>' +
      '<span class="bb-act" data-batch="categorize">归类…</span>' +
      '<span class="bb-act" data-batch="tag">打标签…</span>' +
      '<span class="bb-act" data-batch="READING">标为在读</span>' +
      '<span class="bb-act" data-batch="COMPLETED">标为已读</span>' +
      '<span class="bb-act" data-batch="favorite">加入收藏</span>' +
      '<span class="bb-act bb-danger" data-batch="delete">批量删除</span>' +
      '<span class="bb-cancel">取消</span>';
    content.insertBefore(bar, grid);
    bar.querySelectorAll('[data-batch]').forEach(btn => btn.onclick = () => doBatch(btn.dataset.batch));
    bar.querySelector('.bb-cancel').onclick = () => { state.selected.clear(); renderShell(); };
  }
  bindCardEvents();
  bindGridWindow();
}

/** 全量重绘（数据同时重置）；mode/query 切换走这里。 */
function renderGrid() {
  state.books = [];
  state.offset = 0;
  renderCrumb();
  renderShell();
}

// ── 书架滑窗虚拟化：DOM 常驻 ≤5 块（300 卡），上下哨兵按需增删，滚动位置补偿 ──

const GRID_MAX_CHUNKS = 5;

function makeChunk(pageIndex, page) {
  const div = document.createElement('div');
  div.className = 'grid-page' + (state.mode === 'list' ? ' list-view' : '');
  div.dataset.page = String(pageIndex);
  div.innerHTML = page.map(cardHtml).join('');
  return div;
}

function chunkCount() {
  return $('#grid').querySelectorAll('.grid-page').length;
}

function trimChunks(fromHead) {
  const grid = $('#grid');
  while (chunkCount() > GRID_MAX_CHUNKS) {
    const chunks = grid.querySelectorAll('.grid-page');
    if (fromHead) {
      const first = chunks[0];
      const h = first.offsetHeight;
      state.firstChunkPage = Number(first.dataset.page) + 1;
      first.remove();
      content.scrollTop = Math.max(0, content.scrollTop - h); // 顶部删块后补偿，视口不跳
    } else {
      chunks[chunks.length - 1].remove();
    }
  }
}

async function loadMore() {
  if (state.loading || state.books.length >= state.total) return;
  state.loading = true;
  const pageIndex = Math.floor(state.offset / state.limit);
  const page = await api.listBooks({ view: state.view, query: state.query, sort: state.sort, format: state.format, categoryId: state.categoryId, offset: state.offset, limit: state.limit });
  state.books.push(...page);
  state.offset += page.length;
  const grid = $('#grid');
  if (!grid) {
    renderShell();
  }
  const target = $('#grid');
  if (target) {
    const bottom = target.querySelector('#sentinel');
    const div = makeChunk(pageIndex, page);
    target.insertBefore(div, bottom);
    trimChunks(true);
  }
  $('#stat-books').textContent = `藏书 ${state.books.length} / ${state.total}（口径：Book 数，不含重复文件）`;
  state.loading = false;
}

function bindGridWindow() {
  const top = $('#grid-top-sentinel');
  const bottom = $('#sentinel');
  const ioBottom = new IntersectionObserver((entries) => {
    if (entries.some((e) => e.isIntersecting)) loadMore();
  }, { root: content, rootMargin: '400px 0px' });
  if (bottom) ioBottom.observe(bottom);
  const ioTop = new IntersectionObserver((entries) => {
    if (!entries.some((e) => e.isIntersecting)) return;
    if (state.loading || !(state.firstChunkPage > 0)) return;
    const div = makeChunk(state.firstChunkPage - 1, state.books.slice((state.firstChunkPage - 1) * state.limit, state.firstChunkPage * state.limit));
    const grid = $('#grid');
    const topSentinel = grid.querySelector('#grid-top-sentinel');
    grid.insertBefore(div, topSentinel ? topSentinel.nextSibling : grid.firstChild);
    state.firstChunkPage -= 1;
    content.scrollTop += div.offsetHeight; // 顶部插块后补偿，视口不跳
    trimChunks(false);
  }, { root: content, rootMargin: '200px 0px 0px 0px' });
  if (top) ioTop.observe(top);
}

function bindCardEvents() {
  $('#grid').onclick = (event) => {
    const card = event.target.closest('.card');
    if (!card) return;
    const id = Number(card.dataset.id);
    if (event.ctrlKey || event.metaKey) {
      state.selected.has(id) ? state.selected.delete(id) : state.selected.add(id);
      card.classList.toggle('selected');
    } else {
      openDetail(id);
    }
  };
}

// ── 阅读器 ──
let readerSession = null; // { handle, sessionId, format, saveTimer }

function openReaderView(bookId) {
  api.openReader(bookId).then((data) => {
    readerSession = { handle: data.handle, sessionId: data.sessionId, format: data.format };
    renderReaderOverlay(data);
  }).catch(err => {
    alert(`打开阅读器失败：${err.message || err}`);
  });
}

function renderReaderOverlay(data) {
  const dark = data.format !== 'txt';
  const overlay = document.createElement('div');
  overlay.id = 'reader-overlay';
  overlay.className = `reader-overlay ${dark ? 'r-theme-dark' : 'r-theme-light'}`;
  overlay.innerHTML = `
    <div class="r-bar">
      <span id="r-back">← 返回书架</span>
      <span class="r-title">${escapeHtml(data.title)}</span>
      <div class="r-acts">
        <span id="r-search-toggle">搜索</span>
        ${data.toc && data.toc.length ? '<span id="r-toc-toggle">目录</span>' : ''}
        <span id="r-theme-toggle">${dark ? '☀' : '☾'}</span>
        <span id="r-pct">${data.progress ? (data.progress / 100).toFixed(1) + '%' : '0%'}</span>
      </div>
    </div>
    <div class="r-search" id="r-search">
      <input type="text" placeholder="文内搜索…" />
      <span class="rs-count"></span>
      <span class="rs-prev" title="上一处（Shift+Enter）">↑</span>
      <span class="rs-next" title="下一处（Enter）">↓</span>
      <span class="rs-close" title="关闭（Esc）">✕</span>
      <div class="rs-list"></div>
    </div>
    <div style="display:flex;flex:1;overflow:hidden;">
      ${data.toc && data.toc.length ? `<div class="r-toc" id="r-toc">${data.toc.map((t, i) =>
        `<div class="r-toc-item" data-sec="${t.locator.sectionIndex ?? 0}" style="padding-left:${8 + t.level * 16}px">${escapeHtml(t.title || '第' + (i + 1) + '节')}</div>`
      ).join('')}</div>` : ''}
      <div class="r-content" id="r-content">
        <div class="r-loading">正在加载…</div>
      </div>
    </div>
    <div class="r-bot">
      <span>${data.format.toUpperCase()}</span>
      <div class="bar"><i id="r-bar" style="width:${data.progress / 100}%"></i></div>
      <span id="r-loc">${data.resume ? '已恢复 ' + (data.progress / 100).toFixed(1) + '%' : '新读'}</span>
    </div>`;
  document.body.appendChild(overlay);

  const content = overlay.querySelector('#r-content');
  const barEl = overlay.querySelector('#r-bar');
  const pctEl = overlay.querySelector('#r-pct');
  const locEl = overlay.querySelector('#r-loc');

  // 渲染内容
  if (data.format === 'epub' && data.sections) {
    setupAnnotationMenu(overlay, content, data);
    content.innerHTML = `<div class="r-inner">${data.sections.map(s => s.html).join('<hr style="border:none;border-top:1px solid rgba(128,128,128,.15);margin:32px 0">')}</div>`;
    applyAnnotationHighlights(content, data.bookId);
  } else if (data.format === 'txt') {
    content.innerHTML = `<div class="r-inner"><pre style="white-space:pre-wrap;font-family:inherit;font-size:14px;line-height:2.05;margin:0;${dark ? 'color:#c9c9c9' : 'color:#334155'}">正在加载文本…</pre></div>`;
    // TXT 文本经 IPC 读取
    api.readTextFile(data.filePath).then(text => {
      content.querySelector('pre').textContent = text;
      if (data.resume && data.position) scrollToRatio(data.position.charOffset / (data.position.totalChars || 1));
    });
  } else if (data.format === 'pdf') {
    // PDF 渲染（pdf.js）
    content.innerHTML = `<div style="display:flex;align-items:center;justify-content:center;height:100%;"><div style="text-align:center;"><div style="font-size:14px;opacity:.5;">正在加载 PDF…</div></div></div>`;
    import('./vendor/pdf.mjs').then(async (pdfjsLib) => {
      try {
        const workerUrl = new URL('./vendor/pdf.worker.mjs', window.location.href).href;
        const worker = new Worker(workerUrl, { type: 'module' });
        pdfjsLib.GlobalWorkerOptions.workerPort = worker;
      } catch (wErr) {
        console.warn('Worker setup failed, using main thread:', wErr.message);
      }
      const url = `pdl-file://${encodeURIComponent(data.filePath)}`;
      let pdfDoc;
      try {
        const pdfData = await window.pdl.readPdfFile(data.filePath);
                        pdfDoc = await pdfjsLib.getDocument({ data: new Uint8Array(pdfData) }).promise;
      } catch (loadErr) {
        content.innerHTML = `<div class="r-inner"><div style="color:#f87171;font-size:13px;padding:20px;">PDF 加载失败: ${loadErr.message}<br>路径: ${data.filePath}<br>URL: ${url.slice(0, 80)}…</div></div>`;
        return;
      }
      const totalPages = pdfDoc.numPages;
      let currentPage = data.resume && data.position ? Math.max(1, Math.min(totalPages, data.position.page || 1)) : 1;
      console.log('[PDF restore] resume:', data.resume, '| position:', JSON.stringify(data.position), '| → page', currentPage, '/', totalPages);

      // SPEC §17：视口 ≥1440px 自动双页；单双页在打开时判定。
      // 双页口径 = 印刷拼版：第 1 页独占右位（封面页），此后 (2,3)(4,5)… 左右成对。
      const dual = window.innerWidth >= 1440;
      const canvasShadow = 'box-shadow:0 2px 12px rgba(0,0,0,.3);border-radius:4px;';
      content.innerHTML = `
        <div style="display:flex;flex-direction:column;align-items:center;justify-content:center;padding:10px 20px 70px;min-height:100%;">
          <div style="display:flex;gap:16px;align-items:center;justify-content:center;">
            ${dual ? `<canvas id="pdf-canvas2" style="${canvasShadow}"></canvas>` : ''}
            <canvas id="pdf-canvas" style="${canvasShadow}"></canvas>
          </div>
        </div>
        <div style="position:fixed;bottom:48px;left:0;right:0;display:flex;justify-content:center;align-items:center;gap:20px;z-index:5;padding:6px 0;">
          <span id="pdf-prev" style="cursor:pointer;font-size:12px;">← 上一页</span>
          <span id="pdf-page" style="font-size:12px;color:${dark ? '#94a3b8' : '#64748b'};font-variant-numeric:tabular-nums;"></span>
          <span id="pdf-next" style="cursor:pointer;font-size:12px;">下一页 →</span>
        </div>`;

      const canvas = content.querySelector('#pdf-canvas');
      const canvas2 = content.querySelector('#pdf-canvas2');
      const pageEl = content.querySelector('#pdf-page');

      // 按可用视口（宽与高同时约束）算页面缩放，宽屏/高屏都铺满可视区；DPI 取 2 保证清晰
      // 用 getBoundingClientRect 而非 clientWidth/Height：缩放瞬间旧画布溢出会临时出现滚动条，client* 会偏小
      const renderTasks = new WeakMap();
      let viewSeq = 0;
      function fitScale(base) {
        const box = content.getBoundingClientRect();
        const availW = dual ? (box.width - 40 - 16) / 2 : box.width - 40;
        const availH = box.height - 10 - 70;
        return Math.max(0.2, Math.min(availW / base.width, availH / base.height));
      }

      async function renderTo(cv, pageNum, seq) {
        const page = await pdfDoc.getPage(pageNum);
        if (seq !== undefined && seq !== viewSeq) return null;
        const base = page.getViewport({ scale: 1 });
        const fit = fitScale(base);
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const vp = page.getViewport({ scale: fit * dpr });
        const prevTask = renderTasks.get(cv);
        if (prevTask) { try { prevTask.cancel(); } catch { /* 已结束 */ } }
        cv.width = Math.max(1, Math.round(vp.width));
        cv.height = Math.max(1, Math.round(vp.height));
        cv.style.width = Math.round(base.width * fit) + 'px';
        cv.style.height = Math.round(base.height * fit) + 'px';
        cv.style.display = '';
        const task = page.render({ canvasContext: cv.getContext('2d'), viewport: vp });
        renderTasks.set(cv, task);
        try {
          await task.promise;
        } catch (err) {
          if (err && err.name === 'RenderingCancelledException') return null;
          throw err;
        } finally {
          if (renderTasks.get(cv) === task) renderTasks.delete(cv);
        }
        return base;
      }

      async function showPage(num, { silent = false } = {}) {
        if (num < 1 || num > totalPages) return;
        currentPage = num;
        const seq = ++viewSeq;
        const base = await renderTo(canvas, num, seq);
        if (!base || seq !== viewSeq) return;
        pageEl.textContent = `${num} / ${totalPages}`;
        barEl.style.width = ((num / totalPages) * 100) + '%';
        pctEl.textContent = Math.round((num / totalPages) * 100) + '%';
        if (silent) return;
        // 首页封面截取：PDF 首次打开时自动生成真实封面替换占位图
        if (num === 1 && data.bookId) {
          try {
            const tc = document.createElement('canvas');
            tc.width = 256;
            tc.height = Math.round(256 * base.height / base.width);
            tc.getContext('2d').drawImage(canvas, 0, 0, tc.width, tc.height);
            const b64 = tc.toDataURL('image/jpeg', 0.75);
            window.pdl.saveCover(data.bookId, b64).catch(() => {});
          } catch { /* 封面截取失败不阻断阅读 */ }
        }
        api.saveReaderProgress(data.handle, { page: num }).catch(() => {});
      }

      // 双页：spread 0 = 第 1 页独占右位；spread i≥1 = 左 2i / 右 2i+1
      const spreadCount = 1 + Math.ceil((totalPages - 1) / 2);
      const spreadIndexFor = (p) => (p <= 1 ? 0 : Math.floor(p / 2));
      let curSpread = 0;
      if (data.resume && data.position && data.position.page) {
        curSpread = spreadIndexFor(Math.max(1, Math.min(totalPages, data.position.page)));
      }

      async function showSpread(i, { silent = false } = {}) {
        i = Math.max(0, Math.min(spreadCount - 1, i));
        curSpread = i;
        const left = i === 0 ? null : 2 * i;
        const right = i === 0 ? 1 : (2 * i + 1 <= totalPages ? 2 * i + 1 : null);
        const seq = ++viewSeq;
        let baseRight = null;
        if (right) {
          baseRight = await renderTo(canvas, right, seq);
          if (!baseRight || seq !== viewSeq) return;
        } else {
          canvas.style.display = 'none';
        }
        if (left) {
          const baseLeft = await renderTo(canvas2, left, seq);
          if (!baseLeft || seq !== viewSeq) return;
        } else if (canvas2) {
          // 封面独占右位：左位补一页空白天板（与右页同宽，纸面色）
          canvas2.width = canvas.width;
          canvas2.height = canvas.height;
          canvas2.style.width = canvas.style.width;
          canvas2.style.height = canvas.style.height;
          canvas2.style.display = '';
          canvas2.style.background = '#ffffff';
          canvas2.getContext('2d').clearRect(0, 0, canvas2.width, canvas2.height);
        }
        currentPage = left ?? right;
        pageEl.textContent = left ? `${left}–${right ?? left} / ${totalPages}` : `${right} / ${totalPages}`;
        const progressPage = right ?? left;
        barEl.style.width = ((progressPage / totalPages) * 100) + '%';
        pctEl.textContent = Math.round((progressPage / totalPages) * 100) + '%';
        if (silent) return;
        if (i === 0 && data.bookId && baseRight) {
          try {
            const tc = document.createElement('canvas');
            tc.width = 256;
            tc.height = Math.round(256 * baseRight.height / baseRight.width);
            tc.getContext('2d').drawImage(canvas, 0, 0, tc.width, tc.height);
            const b64 = tc.toDataURL('image/jpeg', 0.75);
            window.pdl.saveCover(data.bookId, b64).catch(() => {});
          } catch { /* 封面截取失败不阻断阅读 */ }
        }
        api.saveReaderProgress(data.handle, { page: currentPage }).catch(() => {});
      }

      const navPrev = () => (dual ? showSpread(curSpread - 1) : showPage(currentPage - 1));
      const navNext = () => (dual ? showSpread(curSpread + 1) : showPage(currentPage + 1));
      content.querySelector('#pdf-prev').onclick = navPrev;
      content.querySelector('#pdf-next').onclick = navNext;
      overlay._pdfShowPage = (n) => (dual ? showSpread(spreadIndexFor(n)) : showPage(n));
      overlay._pdfKey = (e) => {
        if (e.key === 'ArrowLeft') navPrev();
        if (e.key === 'ArrowRight') navNext();
      };
      document.addEventListener('keydown', overlay._pdfKey);

      // 窗口尺寸变化后按新视口重排（只重绘页面，不写进度、不重截封面）
      let resizeTimer = null;
      overlay._resizeHandler = () => {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(() => {
          if (!overlay.isConnected) return;
          if (dual) showSpread(curSpread, { silent: true });
          else showPage(currentPage, { silent: true });
        }, 150);
      };
      window.addEventListener('resize', overlay._resizeHandler);

      // 打开：双页走拼版入口（恢复页 → 所在 spread），单页走原路径
      if (dual) {
        await showSpread(curSpread);
      } else {
        await showPage(currentPage);
      }

      // 全文索引回填：正文首屏之后后台逐页提取（P-41 不阻塞阅读），上限 200 万字符
      indexPdfFullText(data, pdfDoc);
    }).catch(err => {
      content.innerHTML = `<div class="r-inner"><div class="r-error"><div class="msg">PDF 加载失败</div><div class="hint">${err.message}</div></div></div>`;
    });
  } else {
    content.innerHTML = `<div class="r-inner"><div class="r-error"><div class="msg">${data.format.toUpperCase()} 格式暂不支持</div><div class="hint">当前版本支持 TXT · EPUB · PDF</div></div></div>`;
  }

  // 文内搜索（所有格式统一挂接；PDF 跳页用 _pdfShowPage 钩子）
  setupReaderSearch(overlay, content, data);
  overlay.querySelector('#r-search-toggle').onclick = () => overlay._searchOpen();
  overlay._searchKey = (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
      e.preventDefault();
      overlay._searchOpen();
    }
  };
  document.addEventListener('keydown', overlay._searchKey);

  // EPUB 恢复位置
  if (data.format === 'epub' && data.resume && data.position) {
    requestAnimationFrame(() => {
      const sec = data.position.sectionIndex || 0;
      const target = content.querySelectorAll('.r-inner > *')[sec] || content;
      if (target) target.scrollIntoView({ block: 'start' });
    });
  }

  // 滚动 → 节流保存
  let saveTimer = null;
  content.addEventListener('scroll', () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      const ratio = content.scrollTop / Math.max(1, content.scrollHeight - content.clientHeight);
      if (data.format === 'pdf') return; // PDF 用翻页保存（showPage 内），滚动不触发保存
      const payload = data.format === 'epub'
        ? { ratio, sectionIndex: getVisibleSection(content) }
        : { ratio };
      api.saveReaderProgress(data.handle, payload).then(r => {
        if (r && r.progress != null) {
          barEl.style.width = (r.progress / 100) + '%';
          pctEl.textContent = (r.progress / 100).toFixed(1) + '%';
        }
      }).catch(() => {});
    }, 3000);
  });

  // 返回
  overlay.querySelector('#r-back').onclick = () => closeReaderView(data);

  // esc 关闭（搜索框开着时先关搜索框）
  overlay._escHandler = (e) => {
    if (e.key === 'Escape') {
      if (overlay._searchState && overlay._searchState.open) {
        overlay._searchClose();
      } else {
        closeReaderView(data);
      }
    }
  };
  document.addEventListener('keydown', overlay._escHandler);

  // TOC 侧板开关 + 章节跳转
  const tocToggle = overlay.querySelector('#r-toc-toggle');
  const tocPanel = overlay.querySelector('#r-toc');
  if (tocToggle && tocPanel) {
    tocToggle.onclick = () => tocPanel.classList.toggle('open');
    tocPanel.querySelectorAll('.r-toc-item').forEach(item => {
      item.onclick = () => {
        const sec = Number(item.dataset.sec);
        const target = content.querySelectorAll('.r-inner > *')[sec];
        if (target) target.scrollIntoView({ block: 'start', behavior: 'smooth' });
        tocPanel.classList.remove('open');
      };
    });
  }

  // 夜间模式切换
  const themeToggle = overlay.querySelector('#r-theme-toggle');
  if (themeToggle) {
    themeToggle.onclick = () => {
      overlay.classList.toggle('r-theme-dark');
      overlay.classList.toggle('r-theme-light');
      themeToggle.textContent = overlay.classList.contains('r-theme-dark') ? '☀' : '☾';
    };
  }
}

/** PDF 全文回填：逐页 getTextContent 后经 IPC 入 fts_fulltext；已索引/提取中则跳过。 */
const _pdfIndexing = new Set();
async function indexPdfFullText(data, pdfDoc) {
  if (!data.fileId || _pdfIndexing.has(data.fileId)) return;
  _pdfIndexing.add(data.fileId);
  try {
    if (await window.pdl.hasFullText(data.fileId)) return;
    let text = '';
    for (let i = 1; i <= pdfDoc.numPages; i++) {
      try {
        const page = await pdfDoc.getPage(i);
        const tc = await page.getTextContent();
        text += tc.items.map(it => it.str).join(' ') + '\n';
      } catch { /* 单页提取失败跳过 */ }
      if (text.length > 2000000) break;
    }
    if (text.trim()) await window.pdl.indexFullText({ bookId: data.bookId, fileId: data.fileId, text });
  } catch { /* 回填失败不阻断阅读 */ }
  finally { _pdfIndexing.delete(data.fileId); }
}

// ── 阅读器文内搜索（文本格式 DOM 直搜高亮；PDF 走主进程检索 + 页跳转）──

function setupReaderSearch(overlay, content, data) {
  const bar = overlay.querySelector('#r-search');
  if (!bar) return;
  const input = bar.querySelector('input');
  const countEl = bar.querySelector('.rs-count');
  const listEl = bar.querySelector('.rs-list');
  const state2 = { hits: [], idx: -1, open: false };
  const isPdf = data.format === 'pdf';
  overlay._searchState = state2;

  function clearTextHits() {
    content.querySelectorAll('mark.pdl-hit').forEach((m) => {
      const parent = m.parentNode;
      if (!parent) return;
      parent.replaceChild(document.createTextNode(m.textContent), m);
      parent.normalize();
    });
    state2.hits = [];
    state2.idx = -1;
  }

  function focusHit(i) {
    if (!state2.hits.length) return;
    state2.idx = (i + state2.hits.length) % state2.hits.length;
    content.querySelectorAll('mark.pdl-hit.on').forEach((m) => m.classList.remove('on'));
    content.querySelectorAll(`mark.pdl-hit[data-hid="${state2.idx}"]`).forEach((m) => m.classList.add('on'));
    const anchor = state2.hits[state2.idx];
    if (anchor) anchor.scrollIntoView({ block: 'center' });
    countEl.textContent = `${state2.idx + 1} / ${state2.hits.length}`;
  }

  async function runSearch() {
    const q = input.value.trim();
    clearTextHits();
    countEl.textContent = '';
    listEl.innerHTML = '';
    if (!q) return;
    if (isPdf) {
      const results = await api.searchInReader(data.handle, q, 100).catch(() => []);
      countEl.textContent = `${results.length} 处`;
      listEl.innerHTML = results.length
        ? results.slice(0, 20).map((r) =>
            `<div class="rs-item" data-page="${r.locator.page}"><b>第 ${r.locator.page} 页</b> ${escapeHtml(r.snippet)}</div>`).join('')
        : '<div class="rs-item rs-empty">无命中</div>';
      listEl.querySelectorAll('[data-page]').forEach((item) => {
        item.onclick = () => {
          overlay._pdfShowPage?.(Number(item.dataset.page));
          countEl.textContent = `第 ${item.dataset.page} 页`;
        };
      });
    } else {
      state2.hits = wrapTextMatches(content, q, { className: 'pdl-hit', caseInsensitive: true, maxHits: 500 });
      countEl.textContent = state2.hits.length ? `${state2.hits.length} 处` : '无命中';
      if (state2.hits.length) focusHit(0);
    }
  }

  function openSearch() {
    state2.open = true;
    bar.classList.add('open');
    input.focus();
    input.select();
  }

  function closeSearch() {
    state2.open = false;
    bar.classList.remove('open');
    clearTextHits();
    input.value = '';
    countEl.textContent = '';
    listEl.innerHTML = '';
  }

  bar.querySelector('.rs-close').onclick = closeSearch;
  bar.querySelector('.rs-next').onclick = () => state2.hits.length && focusHit(state2.idx + 1);
  bar.querySelector('.rs-prev').onclick = () => state2.hits.length && focusHit(state2.idx - 1);
  input.addEventListener('keydown', (e) => {
    e.stopPropagation(); // Esc/方向键先归搜索框，不透传给阅读器
    if (e.key === 'Escape') closeSearch();
    else if (e.key === 'Enter') {
      if (e.shiftKey) focusHit(state2.idx - 1);
      else if (state2.hits.length) focusHit(state2.idx + 1);
      else runSearch();
    }
  });
  let debounce = null;
  input.addEventListener('input', () => {
    clearTimeout(debounce);
    debounce = setTimeout(runSearch, 350);
  });
  overlay._searchOpen = openSearch;
  overlay._searchClose = closeSearch;
}

function getVisibleSection(content) {
  const children = content.querySelectorAll('.r-inner > *');
  for (let i = children.length - 1; i >= 0; i--) {
    if (children[i].getBoundingClientRect().top < window.innerHeight / 2) return i;
  }
  return 0;
}

function scrollToRatio(ratio) {
  const content = document.querySelector('#r-content');
  if (content) content.scrollTop = ratio * (content.scrollHeight - content.clientHeight);
}

function closeReaderView(data) {
  const overlay = document.getElementById('reader-overlay');
  if (!overlay) return;
  const content = overlay.querySelector('#r-content');
  const ratio = content ? content.scrollTop / Math.max(1, content.scrollHeight - content.clientHeight) : 0;
  const payload = data.format === 'pdf' ? null : data.format === 'epub' ? { ratio, sectionIndex: getVisibleSection(content) } : { ratio };
  api.closeReader(data.handle, data.sessionId, payload).catch(() => {});
  document.removeEventListener('keydown', overlay._escHandler);
  document.removeEventListener('keydown', overlay._searchKey);
  if (overlay._pdfKey) document.removeEventListener('keydown', overlay._pdfKey);
  if (overlay._resizeHandler) window.removeEventListener('resize', overlay._resizeHandler);
  overlay.remove();
  readerSession = null;
  refreshAll();
}

// ── 分类管理 ──

async function renderCategories() {
  let cats;
  try { cats = await api.listCategories(); } catch { return; }
  const box = $('#category-nav');
  if (!box) return;
  box.innerHTML = cats.map((c) =>
    `<div class="nav-item cat-row ${state.categoryId === c.id ? 'active' : ''}" data-cat="${c.id}">
      <span class="cat-name">${escapeHtml(c.name)}</span>
      <span class="cat-acts"><i class="cat-act" data-rename="${c.id}" title="重命名">✎</i><i class="cat-act" data-del="${c.id}" title="删除分类（书回到未分类）">✕</i></span>
      <span class="count">${c.count}</span>
    </div>`).join('');
  box.querySelectorAll('.cat-row').forEach((row) => {
    row.addEventListener('click', (e) => {
      if (e.target.closest('.cat-act')) return;
      state.categoryId = state.categoryId === Number(row.dataset.cat) ? null : Number(row.dataset.cat);
      state.offset = 0;
      renderCategories();
      renderCrumb();
      refresh().then(renderGrid);
    });
  });
  box.querySelectorAll('[data-rename]').forEach((el) => el.addEventListener('click', async (e) => {
    e.stopPropagation();
    const id = Number(el.dataset.rename);
    const cat = cats.find((c) => c.id === id);
    const name = prompt('重命名分类：', cat.name);
    if (!name || !name.trim() || name.trim() === cat.name) return;
    try { await api.renameCategory(id, name.trim()); } catch (err) { alert(err.message || err); return; }
    renderCategories();
    renderCrumb();
  }));
  box.querySelectorAll('[data-del]').forEach((el) => el.addEventListener('click', async (e) => {
    e.stopPropagation();
    const id = Number(el.dataset.del);
    const cat = cats.find((c) => c.id === id);
    if (!confirm(`删除分类「${cat.name}」？\n（${cat.count} 本书将回到未分类，书目本身不删）`)) return;
    await api.deleteCategory(id);
    if (state.categoryId === id) { state.categoryId = null; renderCrumb(); }
    renderCategories();
    refresh().then(renderGrid);
  }));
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
  await api.assignCategory(bookIds, categoryId);
  renderCategories();
  refreshAll();
}

function renderCrumb() {
  const el = $('#crumb');
  if (!el) return;
  if (state.categoryId != null) {
    api.listCategories().then((cats) => {
      const cat = cats.find((c) => c.id === state.categoryId);
      el.textContent = `分类：${cat ? cat.name : '未知'}`;
    });
  } else {
    const found = VIEWS.find(([v]) => v === state.view);
    el.textContent = found ? found[1] : '全部图书';
  }
}

// ── 阅读统计（口径：reading_session 已结束会话，本地时区）──

async function renderStats() {
  const el = $('#stats-box');
  if (!el) return;
  let s;
  try { s = await api.libraryStats(); } catch { return; }
  const fmt = (ms) => (ms >= 3600000 ? (ms / 3600000).toFixed(1) + ' 小时' : Math.round(ms / 60000) + ' 分钟');
  el.innerHTML = `<div class="group-title">阅读统计</div>
    <div class="stat-grid">
      <div class="stat-cell"><b>${fmt(s.todayMs)}</b><span>今日</span></div>
      <div class="stat-cell"><b>${fmt(s.weekMs)}</b><span>本周</span></div>
      <div class="stat-cell"><b>${s.streakDays}</b><span>连续天数</span></div>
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
  await api.assignTag(bookIds, trimmed);
  refreshAll();
}

$('#cat-add')?.addEventListener('click', async () => {
  const name = prompt('新分类名称：');
  if (!name || !name.trim()) return;
  try { await api.createCategory(name.trim()); } catch (err) { alert(err.message || err); return; }
  renderCategories();
});

// ── 待人工确认（Review 队列：去重疑似项的合并/拒绝闭环）──

const MATCH_ZH = { likely_same_book: '高度疑似同一本', possible_same_book: '疑似同一本' };

async function openReviewModal() {
  const overlay = $('#overlay-root');
  const items = await api.listReviews();
  overlay.innerHTML = `
    <div class="drawer-mask" id="drawer-mask"></div>
    <div class="drawer review-drawer">
      <h3>待人工确认（${items.length}）</h3>
      <div class="sub">导入时发现疑似重复。合并 = 文件与标注并入已有书目；拒绝 = 两本各自独立保留。</div>
      <div class="review-list" id="review-list">
        ${items.length ? items.map((it) => `
          <div class="review-card" data-id="${it.id}">
            <div class="rv-pair">
              <div class="rv-book">
                <div class="rv-cover">${it.existing_cover ? `<img src="${coverSrc({ cover_path: it.existing_cover })}" alt=""/>` : '<div class="cover-fallback">已有</div>'}</div>
                <div class="rv-info"><b>${escapeHtml(it.existing_title)}</b><span>${escapeHtml(it.existing_author || '佚名')}</span><span class="rv-tag">已有书目</span></div>
              </div>
              <div class="rv-vs">↓</div>
              <div class="rv-book">
                <div class="rv-cover">${it.incoming_cover ? `<img src="${coverSrc({ cover_path: it.incoming_cover })}" alt=""/>` : '<div class="cover-fallback">新到</div>'}</div>
                <div class="rv-info"><b>${escapeHtml(it.incoming_title)}</b><span>${escapeHtml(it.incoming_author || '佚名')}</span><span class="rv-tag">新导入</span></div>
              </div>
            </div>
            <div class="rv-meta">${MATCH_ZH[it.match_type] || it.match_type}${it.score != null ? ' · ' + it.score + ' 分' : ''}${it.incoming_path ? ' · ' + escapeHtml(it.incoming_path) : ''}</div>
            <div class="rv-acts">
              <button class="btn primary" data-res="merged">合并为一本</button>
              <button class="btn" data-res="rejected">不是同一本</button>
            </div>
          </div>`).join('') : '<div class="sub">待处理确认已清空。</div>'}
      </div>
      <div class="drawer-actions"><button class="btn" id="btn-review-close">关闭</button></div>
    </div>`;
  $('#drawer-mask').onclick = closeDrawer;
  $('#btn-review-close').onclick = closeDrawer;
  overlay.querySelectorAll('[data-res]').forEach((btn) => btn.addEventListener('click', async () => {
    const card = btn.closest('.review-card');
    const id = Number(card.dataset.id);
    const merged = btn.dataset.res === 'merged';
    if (merged && !confirm('合并后新书的文件与标注并入已有书目，新书条目删除（文件不动）。确认？')) return;
    try {
      await api.resolveReview(id, btn.dataset.res);
      card.remove();
      const remaining = overlay.querySelectorAll('.review-card').length;
      const h3 = overlay.querySelector('h3');
      if (h3) h3.textContent = `待人工确认（${remaining}）`;
      if (!remaining) overlay.querySelector('#review-list').innerHTML = '<div class="sub">待处理确认已清空。</div>';
      renderCounts();
      renderHealth();
      if (merged) refreshAll(); // 合并影响了书目列表
    } catch (err) { alert('处置失败：' + (err.message || err)); }
  }));
}

$('#review-entry')?.addEventListener('click', () => openReviewModal().catch((e) => alert('打开失败：' + (e.message || e))));

// ── 设置页（AI 配置 / 全文索引 / 库信息）──

async function openSettingsModal() {
  const overlay = $('#overlay-root');
  const [cfg, info, fts] = await Promise.all([api.getConfig(), api.getAppInfo(), api.getBackfillStatus()]);
  overlay.innerHTML = `
    <div class="drawer-mask" id="drawer-mask"></div>
    <div class="drawer settings-drawer">
      <h3>设置</h3>
      <div class="section-title">AI 元数据补全</div>
      <label class="set-row"><span>API Key</span><input id="set-key" type="password" placeholder="${cfg.hasApiKey ? '已设置（输入新值可更换）' : '未设置，粘贴 OpenRouter Key'}" /></label>
      <label class="set-row"><span>模型</span><input id="set-model" type="text" value="${escapeHtml(cfg.aiModel || '')}" /></label>
      <label class="set-row"><span>接口地址</span><input id="set-base" type="text" value="${escapeHtml(cfg.aiApiBase || '')}" /></label>
      <div class="set-note">Key 只存本机 config.json；补全时书名/作者会作为提示词发送到该接口（HTTPS）。</div>
      <div class="rv-acts"><button class="btn primary" id="btn-set-save">保存 AI 配置</button></div>
      <div class="section-title">批量 AI 补全</div>
      <div class="set-note">对缺元数据（作者/出版社/简介为空）的书逐本调用 AI 补全，串行执行、失败不中断。本数越多耗时越长（每本约 10–20 秒）。</div>
      <div class="set-row"><span>本次本数</span><input id="set-batch-limit" type="number" value="20" min="1" max="500" /></div>
      <div class="rv-acts"><button class="btn" id="btn-set-aibatch">开始批量补全</button><span class="set-note" id="ai-batch-progress"></span></div>
      <div class="section-title">全文索引</div>
      <div class="set-note">EPUB/TXT 已索引 <b>${fts.indexed}</b> / ${fts.total} 本；PDF 打开时自动回填。点击「立即回填」在后台补齐缺口。</div>
      <div class="rv-acts"><button class="btn" id="btn-set-reindex">立即回填</button></div>
      <div class="section-title">分类整理引擎（会移动真实文件）</div>
      <label class="set-row"><span>目标库根</span><input id="set-org-root" type="text" placeholder="粘贴目标根目录，如 F:\\转pdf7" /></label>
      <label class="set-row"><span>目录模板</span><select id="set-org-template">
        <option value="{CategoryPath}/{Author}/{Title}">{CategoryPath}/{Author}/{Title}</option>
        <option value="{Author}/{Title}">{Author}/{Title}</option>
        <option value="{Title}">{Title}</option>
      </select></label>
      <div class="set-note">目标文件名固定为 {Title}.{ext}；{CategoryPath} 按分类层级，无分类归入「未分类」；{Series} 暂用副标题。只读预览不会动任何文件，执行前会再次核对书库是否变化。</div>
      <div class="rv-acts"><button class="btn" id="btn-org-preview">生成预览</button></div>
      <div id="org-preview-box"></div>
      <div class="section-title">Open Library 封面补全</div>
      <div class="set-note">对 ISBN 有效且封面缺失/仍为占位图的书，从 covers.openlibrary.org（免密钥）拉取封面。中文书命中率有限，未命中自动跳过。</div>
      <div class="rv-acts"><button class="btn" id="btn-ol-covers">开始补全（≤50 本）</button><span class="set-note" id="ol-progress"></span></div>
      <div class="section-title">库信息与备份</div>
      <div class="set-note">
        版本 ${escapeHtml(info.version)}<br/>
        数据目录：${escapeHtml(info.userDataDir)}<br/>
        压测入口（项目目录运行）：<code>node scripts/stress-test.js 2000</code> / <code>20000</code>
      </div>
      <div class="rv-acts"><button class="btn" id="btn-set-backup">备份到…</button></div>
      <div class="rv-acts"><button class="btn" id="btn-export-ann">导出标注 Markdown</button></div>
      <div class="set-note">把全部标注（高亮/笔记/书签）按书导出为一个 .md 文件，存到自选目录。</div>
      <div class="set-note">备份 = 数据库一致性快照 + 全部封面，打包为 zip 存到自选目录。恢复：关闭应用后用备份内文件覆盖数据目录同名文件。</div>
      <div class="drawer-actions"><button class="btn" id="btn-set-close">关闭</button></div>
    </div>`;
  $('#drawer-mask').onclick = closeDrawer;
  $('#btn-set-close').onclick = closeDrawer;
  $('#btn-set-save').onclick = async () => {
    const key = $('#set-key').value.trim();
    const model = $('#set-model').value.trim();
    const base = $('#set-base').value.trim();
    try {
      if (key) await api.setConfig('aiApiKey', key);
      if (model && model !== cfg.aiModel) await api.setConfig('aiModel', model);
      if (base && base !== cfg.aiApiBase) await api.setConfig('aiApiBase', base);
      alert('AI 配置已保存（只存本机）。');
      closeDrawer();
    } catch (err) { alert('保存失败：' + (err.message || err)); }
  };
  $('#btn-set-reindex').onclick = async () => {
    try {
      await api.reindexFullText();
      alert('已开始后台回填，完成后可在本页刷新查看覆盖数。');
    } catch (err) { alert('触发失败：' + (err.message || err)); }
  };
  // 批量 AI 补全：进度经主进程推送（防长任务无反馈）
  const progEl = overlay.querySelector('#ai-batch-progress');
  const batchBtn = overlay.querySelector('#btn-set-aibatch');
  if (api.onAiBatchProgress) {
    api.onAiBatchProgress((p) => {
      if (!progEl || !progEl.isConnected) return;
      if (p.type === 'progress') progEl.textContent = `进度 ${p.done}/${p.total}：${p.title}…`;
      if (p.type === 'done') {
        progEl.textContent = `完成：成功 ${p.summary.ok}/${p.summary.total}，新填字段 ${p.summary.filled} 项`;
        if (p.summary.failed) progEl.textContent += `，失败 ${p.summary.failed}（详见主进程日志）`;
        batchBtn.disabled = false;
      }
      if (p.type === 'error') { progEl.textContent = `失败：${p.message}`; batchBtn.disabled = false; }
    });
  }
  batchBtn.onclick = async () => {
    const limit = Math.max(1, Math.min(500, Number($('#set-batch-limit').value) || 20));
    if (!cfg.hasApiKey) { alert('请先保存 AI API Key。'); return; }
    batchBtn.disabled = true;
    progEl.textContent = '启动中…';
    try {
      const r = await api.startAiBatch(limit);
      if (!r.kicked) { progEl.textContent = `未启动：${r.reason}`; batchBtn.disabled = false; }
    } catch (err) {
      progEl.textContent = `失败：${err.message || err}`;
      batchBtn.disabled = false;
    }
  };
  // 库备份
  $('#btn-set-backup').onclick = async () => {
    try {
      const dir = await api.pickFolder();
      if (!dir) return;
      const r = await api.createBackup(dir);
      alert(`备份完成：\n${r.file}\n（共 ${r.entries} 个条目：数据库 + 封面）`);
    } catch (err) { alert('备份失败：' + (err.message || err)); }
  };
  $('#btn-export-ann').onclick = async () => {
    try {
      const dir = await api.pickFolder();
      if (!dir) return;
      const r = await api.exportAnnotations(dir);
      alert(`导出完成：${r.count} 条标注
${r.file}`);
    } catch (err) { alert('导出失败：' + (err.message || err)); }
  };
  // 分类整理引擎：预览 → 确认执行（preview-first 硬门禁）
  const orgBox = overlay.querySelector('#org-preview-box');
  let currentPlan = null;
  overlay.querySelector('#btn-org-preview').onclick = async () => {
    const rootDir = overlay.querySelector('#set-org-root').value.trim();
    const template = overlay.querySelector('#set-org-template').value;
    if (!rootDir) { alert('请先填写目标库根目录。'); return; }
    try {
      currentPlan = await api.organizerPlan(rootDir, template);
      const c = currentPlan.counts;
      orgBox.innerHTML = `
        <div class="set-note">预览（只读，未动文件）：共 <b>${c.total}</b> 个文件 → 移动 <b>${c.moves}</b>、已就位 ${c.unchanged}、冲突跳过 ${c.conflicts}。指纹 ${currentPlan.planId}</div>
        <div class="org-list">${currentPlan.items.filter((it) => it.status === 'move').slice(0, 12).map((it) =>
          `<div class="org-row">${escapeHtml(it.title)}<br/><span>${escapeHtml(it.from)}</span><br/>→ ${escapeHtml(it.to)}</div>`).join('') || '<div class="set-note">没有需要移动的文件。</div>'}</div>
        ${currentPlan.items.filter((it) => it.status === 'move').length > 12 ? `<div class="set-note">…仅显示前 12 条，共 ${c.moves} 条移动。</div>` : ''}
        <div class="rv-acts"><button class="btn" id="btn-org-more">显示全部</button><button class="btn primary" id="btn-org-apply">确认执行移动（${c.moves} 项）</button></div>`;
      orgBox.querySelector('#btn-org-more').onclick = () => {
        orgBox.querySelector('.org-list').innerHTML = currentPlan.items.filter((it) => it.status === 'move').map((it) =>
          `<div class="org-row">${escapeHtml(it.title)}<br/><span>${escapeHtml(it.from)}</span><br/>→ ${escapeHtml(it.to)}</div>`).join('');
      };
      orgBox.querySelector('#btn-org-apply').onclick = async () => {
        if (!confirm(`即将真实移动 ${currentPlan.counts.moves} 个文件（五步契约逐项校验+日志）。\n执行前请确认预览清单无误。继续？`)) return;
        const btn = orgBox.querySelector('#btn-org-apply');
        btn.disabled = true;
        btn.textContent = '执行中…';
        try {
          const r = await api.organizerApply(currentPlan);
          alert(`整理完成：移动 ${r.moved}，未动 ${r.unchanged}，失败 ${r.failed}${r.errors.length ? '\n' + r.errors.slice(0, 5).join('\n') : ''}`);
          orgBox.querySelector('#btn-org-preview').click(); // 重新预览（书库已变化）
          refreshAll();
        } catch (err) { alert('执行失败：' + (err.message || err)); btn.disabled = false; btn.textContent = '确认执行移动'; }
      };
    } catch (err) { alert('预览失败：' + (err.message || err)); }
  };
  // Open Library 封面补全
  const olBtn = overlay.querySelector('#btn-ol-covers');
  const olProg = overlay.querySelector('#ol-progress');
  if (api.onAiBatchProgress) api.onAiBatchProgress(() => {}); // 占位：批量进度与 OL 互不影响
  olBtn.onclick = async () => {
    olBtn.disabled = true;
    olProg.textContent = '请求中…';
    try {
      const r = await api.fetchOpenLibraryCovers(50);
      olProg.textContent = `命中 ${r.hit} / 未命中 ${r.miss} / 失败 ${r.failed}`;
      refreshAll();
    } catch (err) { olProg.textContent = `失败：${err.message || err}`; }
    olBtn.disabled = false;
  };
}

$('#btn-showcase')?.addEventListener('click', () => openShowcase().catch((e) => alert('展示视角打开失败：' + (e.message || e))));
$('#btn-qview')?.addEventListener('click', () => openDataView().catch((e) => alert('数据视角打开失败：' + (e.message || e))));
$('#btn-rview')?.addEventListener('click', () => openKnowledgeView().catch((e) => alert('知识视角打开失败：' + (e.message || e))));

// 展示视角统一出口：事件接管（showcase.js 不反向 import 本模块）
window.addEventListener('pdl-open-book', (e) => openDetail(Number(e.detail)));
window.addEventListener('pdl-open-reader', (e) => openReaderView(Number(e.detail)));

$('#btn-settings')?.addEventListener('click', () => openSettingsModal().catch((e) => alert('打开失败：' + (e.message || e))));

// ── 夜间主题（管理视角叠加层，SPEC v1.4；持久化到本机 config）──

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme === 'night' ? 'night' : '';
  const btn = $('#theme-toggle');
  if (btn) btn.textContent = theme === 'night' ? '☀' : '☾';
}

api.getConfig().then((cfg) => applyTheme(cfg.uiTheme)).catch(() => {});
$('#theme-toggle')?.addEventListener('click', () => {
  const next = document.documentElement.dataset.theme === 'night' ? 'light' : 'night';
  applyTheme(next);
  api.setConfig('uiTheme', next).catch(() => {});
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
      state.selected.clear();
      renderShell();
    } else if (action === 'delete') {
      if (!confirm('确认删除选中的 ' + ids.length + ' 本书？\n（进回收站，可恢复）')) return;
      for (const id of ids) {
        const book = await api.getBook(id);
        for (const f of (book.files || [])) {
          if (f.status === 'AVAILABLE') await api.deleteFile(f.id, { mode: 'trash' });
        }
      }
      state.selected.clear();
      refreshAll();
    } else {
      await api.batchStatus(ids, action);
      state.selected.clear();
      refreshAll();
    }
  } catch (err) { alert('批量操作失败: ' + err.message); }
}

// ── 格式筛选芯片 ──
document.querySelector('.fmt-chips')?.addEventListener('click', (e) => {
  const chip = e.target.closest('.fc');
  if (!chip) return;
  document.querySelectorAll('.fc').forEach(c => c.classList.remove('on'));
  chip.classList.add('on');
  state.format = chip.dataset.fmt;
  refreshAll();
});

// ── 详情抽屉 ──

async function openDetail(bookId) {
  const book = await api.getBook(bookId);
  const missingFile = book.files.find((f) => f.status === 'MISSING' || f.status === 'ERROR');
  const overlay = $('#overlay-root');
  const cover = coverSrc(book);
  overlay.innerHTML = `
    <div class="drawer-mask" id="drawer-mask"></div>
    <div class="drawer">
      <h3>${escapeHtml(book.title)}</h3>
      <div class="sub">${escapeHtml(book.author || '佚名')}${book.publisher ? ' · ' + escapeHtml(book.publisher) : ''}</div>
      ${cover ? `<img class="cover-lg" src="${cover}" alt="" />` : ''}
      <dl class="kv">
        <dt>阅读状态</dt><dd>${STATUS_ZH[book.reading_status] || book.reading_status}</dd>
        <dt>进度</dt><dd>${((book.progress?.progress || 0) / 100).toFixed(1)}%</dd>
        <dt>累计阅读</dt><dd>${Math.round((book.progress?.total_reading_time_ms || 0) / 60000)} 分钟</dd>
        <dt>语言</dt><dd>${escapeHtml(book.language || '—')}</dd>
        <dt>出版日期</dt><dd>${escapeHtml(book.publication_date || '—')}</dd>
        <dt>ISBN</dt><dd>${escapeHtml(book.isbn || '—')}</dd>
        <dt>分类</dt><dd>${book.category ? escapeHtml(book.category.name) : '未分类'} <a href="javascript:void 0" class="dd-link" data-change-cat="${book.id}">更改</a></dd>
        <dt>标签</dt><dd>${book.tags.map((t) => `<span class="tag-chip">${escapeHtml(t.name)}<i class="tag-x" data-tag-x="${t.id}" data-tag-book="${book.id}" title="移除该标签">✕</i></span>`).join(' ') || ''}<a href="javascript:void 0" class="dd-link" data-add-tag="${book.id}">＋ 打标签</a></dd>
      </dl>
      ${missingFile ? '<div class="missing-banner">有文件丢失或错误——文件仍在原位置时可用「重新定位」修复。</div>' : ''}
      <div class="section-title">文件（${book.files.length}）</div>
      ${book.files.map((f) => `
        <div class="file-row">
          <div class="f-status st-${f.status}">[${f.status}] ${escapeHtml(f.filename)} · ${f.format.toUpperCase()} · ${(f.size / 1048576).toFixed(1)} MB</div>
          <div class="f-path">${escapeHtml(f.path)}</div>
          <div style="margin-top:6px; display:flex; gap:6px;">
            <button class="btn small" data-act="move" data-file="${f.id}">移动到…</button>
            <button class="btn small" data-act="rename" data-file="${f.id}">重命名</button>
            <button class="btn small danger" data-act="delete" data-file="${f.id}">删除</button>
          </div>
        </div>`).join('')}
      <div class="section-title">标注（${book.annotations.length}）</div>
      ${book.annotations.map((a) => `<div class="file-row">[${a.type}] ${escapeHtml(a.selected_text || '')}<br/>${escapeHtml(a.content || '')}</div>`).join('') || '<div class="sub">暂无标注——阅读时选中文本即可添加。</div>'}
      <div class="actions">
        <button class="btn primary" id="btn-read">打开阅读</button>
        <button class="btn" id="btn-ai-meta">AI 补全</button>
        <button class="btn" id="btn-close-drawer">关闭</button>
      </div>
    </div>`;
  $('#drawer-mask').onclick = closeDrawer;
  $('#btn-close-drawer').onclick = closeDrawer;
  // AI 补全（异步四态：默认/进行中/成功/失败；无 key 引导录入）
  const aiBtn = $('#btn-ai-meta');
  aiBtn.onclick = async () => {
    const FIELD_ZH = { author: '作者', publisher: '出版社', publicationDate: '出版日期', language: '语言', isbn: 'ISBN', description: '简介' };
    aiBtn.disabled = true;
    aiBtn.textContent = '补全中…';
    try {
      const r = await api.aiCompleteMetadata(book.id);
      const zh = (list) => list.map((f) => FIELD_ZH[f] || f).join('、') || '无';
      alert(`AI 补全完成：\n新填 ${r.updated.length} 项：${zh(r.updated)}\n保留已有 ${r.kept.length} 项：${zh(r.kept)}\nAI 未提供 ${r.skipped.length} 项：${zh(r.skipped)}`);
      openDetail(book.id); // 重开抽屉刷新字段
    } catch (err) {
      const msg = String(err.message || err);
      if (/未配置 AI API Key/.test(msg)) {
        const key = prompt('首次使用：粘贴 AI API Key（只存本机 config.json，不上传源码/仓库）：');
        if (key && key.trim()) {
          try {
            await api.setConfig('aiApiKey', key.trim());
            aiBtn.disabled = false;
            aiBtn.click(); // 配好即重试
            return;
          } catch (e2) { alert('保存 Key 失败：' + (e2.message || e2)); }
        }
      } else {
        alert('AI 补全失败：' + msg);
      }
      aiBtn.disabled = false;
      aiBtn.textContent = 'AI 补全';
    }
  };
  overlay.querySelector('[data-change-cat]')?.addEventListener('click', async () => {
    await chooseCategoryDialog([book.id]);
    closeDrawer();
  });
  overlay.querySelectorAll('[data-tag-x]').forEach((el) => el.addEventListener('click', async () => {
    await api.detachTag(Number(el.dataset.tagBook), Number(el.dataset.tagX));
    openDetail(book.id); // 重开抽屉刷新标签
  }));
  overlay.querySelector('[data-add-tag]')?.addEventListener('click', async () => {
    await chooseTagDialog([book.id]);
    openDetail(book.id);
  });
  $('#btn-read').onclick = () => {
    closeDrawer();
    openReaderView(bookId);
  };
  overlay.querySelectorAll('[data-act]').forEach((btn) => {
    btn.onclick = () => handleFileAction(btn.dataset.act, Number(btn.dataset.file), book);
  });
}

function closeDrawer() {
  $('#overlay-root').innerHTML = '';
}

async function handleFileAction(act, fileId, book) {
    if (act === 'move') {
    const dir = await api.pickFolder();
    if (!dir) return;
    if (!confirm(`移动真实文件到：\n${dir}\n\n确认执行（先校验 → 移动 → 校验 → 才写数据库）。`)) return;
    try { await api.moveFile(fileId, dir); refreshAll(); }
    catch (err) { alert(`移动失败：${err.message}`); }
  } else if (act === 'rename') {
    const file = book.files.find((f) => f.id === fileId);
    const name = prompt('新文件名：', file.filename);
    if (!name || name === file.filename) return;
    try { await api.renameFile(fileId, name); refreshAll(); }
    catch (err) { alert(`重命名失败：${err.message}`); }
  } else if (act === 'delete') {
    const mode = confirm('「确定」= 移出库并删文件（进回收站，可恢复）\n「取消」= 仅移出库，文件不动') ? 'trash' : 'library-only';
    if (mode === 'library-only') {
      alert('仅移出库：文件保留（该操作在阶段 4 后半接入完整实现）');
      return;
    }
    try { await api.deleteFile(fileId, { mode }); closeDrawer(); refreshAll(); }
    catch (err) { alert(`删除失败：${err.message}`); }
  }
}

async function refreshAll() {
  closeDrawer();
  await Promise.all([renderCounts(), refresh(), renderCategories(), renderStats()]);
  renderGrid();
  renderHealth();
}

// ── 健康盒 ──

async function renderHealth() {
  const h = await api.getHealth();
  $('#health-box').innerHTML = `
    <div class="h-row"><span>藏书</span><span>${h.totalBooks}</span></div>
    <div class="h-row"><span>文件丢失</span><span class="${h.missing ? 'h-danger' : ''}">${h.missing}</span></div>
    <div class="h-row"><span>疑似重复</span><span class="${h.duplicates ? 'h-warn' : ''}">${h.duplicates}</span></div>
    <div class="h-row"><span>待人工确认</span><span class="${h.reviewPending ? 'h-warn' : ''}">${h.reviewPending}</span></div>
    <div class="h-row"><span>未分类</span><span>${h.uncategorized}</span></div>
    <div class="h-row"><span>元数据缺失</span><span>${h.metadataMissing}</span></div>`;
  $('#count-uncategorized').textContent = h.uncategorized;
  const reviewCount = $('#count-review');
  if (reviewCount) reviewCount.textContent = h.reviewPending || '';
}

// ── 扫描弹层 ──

async function openScanModal() {
  const roots = await api.listRoots();
  const overlay = $('#overlay-root');
  overlay.innerHTML = `
    <div class="modal-mask" id="modal-mask">
      <div class="modal">
        <h3>导入 / 扫描</h3>
        <div class="sub" style="color:var(--ink-muted); font-size:12px;">登记图书馆目录（主图书馆 + 外部目录都可），扫描只读文件、绝不移动。</div>
        <button class="btn" id="btn-add-root">＋ 添加文件夹…</button>
        <div class="roots-list" id="roots-list"></div>
        <div class="progress-track"><div class="progress-bar" id="scan-bar" style="width:0%"></div></div>
        <div class="scan-log" id="scan-log"></div>
        <div style="display:flex; gap:8px; margin-top:12px;">
          <button class="btn primary" id="btn-start-scan">开始扫描</button>
          <button class="btn" id="btn-scan-close">关闭</button>
        </div>
      </div>
    </div>`;
  const renderRoots = (list) => {
    $('#roots-list').innerHTML = list.length
      ? list.map((r) => `<div class="r-item"><span>${escapeHtml(r)}</span><button class="btn small" data-rm="${escapeHtml(r)}">移除</button></div>`).join('')
      : '<div class="r-item" style="color:var(--ink-muted)">尚未登记目录——先「添加文件夹」</div>';
    $('#roots-list').querySelectorAll('[data-rm]').forEach((b) => {
      b.onclick = async () => { renderRoots(await api.removeRoot(b.dataset.rm)); };
    });
  };
  renderRoots(roots);
  $('#modal-mask').onclick = (e) => { if (e.target.id === 'modal-mask') overlay.innerHTML = ''; };
  $('#btn-scan-close').onclick = () => { overlay.innerHTML = ''; refreshAll(); };
  $('#btn-add-root').onclick = async () => {
    const dir = await api.pickFolder();
    if (dir) renderRoots(await api.addRoot(dir));
  };
  $('#btn-start-scan').onclick = async () => {
    const current = await api.listRoots();
    if (!current.length) { alert('先添加至少一个文件夹'); return; }
    $('#btn-start-scan').disabled = true;
    $('#scan-log').textContent = '';
    state.scanning = true;
    setScanBusy(true);
    try {
      const report = await api.startScan(current);
      $('#scan-log').textContent =
        `发现 ${report.discovered} · 新入库 ${report.imported} · 归并 ${report.attached} · 重复 ${report.duplicates} · 待确认 ${report.review} · 无变化 ${report.unchanged} · 跳过 ${report.skipped} · 错误 ${report.errors.length}` +
        (report.errors.length ? `\n${report.errors.slice(0, 5).map((e) => `${e.path}: ${e.error}`).join('\n')}` : '');
      setTimeout(() => { overlay.innerHTML = ''; refreshAll(); }, 1500);
      await refreshAll();
    } catch (err) {
      $('#scan-log').textContent = `扫描失败：${err.message}`;
    } finally {
      state.scanning = false;
      setScanBusy(false);
      $('#btn-start-scan').disabled = false;
    }
  };
  if (!IS_MOCK) {
    api.onScanProgress(({ root, batchDone, of }) => {
      $('#scan-bar').style.width = `${Math.round((batchDone / Math.max(1, of)) * 100)}%`;
      $('#scan-log').textContent = `扫描中：${root}\n批次 ${batchDone} / ${of}`;
    });
  }
}

function setScanBusy(busy) {
  $('#scan-dot').classList.toggle('busy', busy);
  $('#scan-status').textContent = busy ? '扫描任务：进行中…' : '扫描任务：空闲';
}

// ── 启动 ──

$('#search-input').addEventListener('input', (e) => {
  state.query = e.target.value.trim();
  refreshAll();
  // FTS 全文命中（防抖 500ms）
  clearTimeout(state._ftsTimer);
  state._ftsTimer = setTimeout(async () => {
    if (!state.query || state.query.length < 2) { delete state.ftsHits; return; }
    try { const r = await api.search(state.query); state.ftsHits = r; } catch { state.ftsHits = null; }
  }, 500);
});
$('#sort-select').addEventListener('change', (e) => {
  state.sort = e.target.value;
  refreshAll();
});
$('#view-toggle').addEventListener('click', (e) => {
  const btn = e.target.closest('button');
  if (!btn) return;
  state.mode = btn.dataset.mode;
  $('#view-toggle').querySelectorAll('button').forEach((b) => b.classList.toggle('active', b === btn));
  renderGrid();
});
$('#btn-scan').addEventListener('click', openScanModal);

if (IS_MOCK) {
  const banner = document.createElement('div');
  banner.className = 'mock-banner';
  banner.textContent = '视觉样张 · mock 预览数据（真实数据流在 Electron 内运行）';
  document.body.appendChild(banner);
  $('#stat-mock').style.display = '';
}

renderViewNav();
renderCategories();
refreshAll();
