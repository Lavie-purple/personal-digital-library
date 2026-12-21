import { api } from './api.js';
import { escapeHtml, prepareDialog, trapFocus, openDialog, closeDialog } from './ui.js';
import { enqueueRetry, clearRetry, getRetry, describePayload } from './progress-retry.js';
import { wrapTextMatches } from './reader-highlight.js';
import { bindWheelPager } from './reader-wheel.js';

// ── 阅读排版偏好（字号 / 字体 / 行距 / 边距 / 滚动或翻页 / PDF 缩放），持久化 localStorage ──

const PREFS_KEY = 'pdl.reader.prefs';
const DEFAULT_PREFS = Object.freeze({
  fontSize: 16, fontFamily: 'default', lineHeight: 2, margin: 'normal', mode: 'scroll', pdfZoom: 100,
});
const FONT_STACKS = {
  default: 'inherit',
  serif: '"Songti SC", "SimSun", "Noto Serif CJK SC", "Source Han Serif SC", Georgia, serif',
  sans: '"Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", system-ui, sans-serif',
  kai: '"KaiTi", "STKaiti", "Kaiti SC", "Noto Serif CJK SC", serif',
};
const MARGIN_SPEC = {
  narrow: { pad: 18, factor: 1.18 },
  normal: { pad: 36, factor: 1 },
  wide: { pad: 60, factor: 0.8 },
};
const PDF_ZOOMS = [100, 125, 150, 200];

/** 把任意输入夹到合法范围（localStorage 可能被手改或残留旧值）。 */
export function normalizeReaderPrefs(raw = {}) {
  const p = { ...DEFAULT_PREFS, ...(raw && typeof raw === 'object' ? raw : {}) };
  const clampNum = (v, def, min, max) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : def;
  };
  const fontFamily = Object.prototype.hasOwnProperty.call(FONT_STACKS, p.fontFamily) ? p.fontFamily : DEFAULT_PREFS.fontFamily;
  const margin = Object.prototype.hasOwnProperty.call(MARGIN_SPEC, p.margin) ? p.margin : DEFAULT_PREFS.margin;
  const zoom = clampNum(p.pdfZoom, DEFAULT_PREFS.pdfZoom, 100, 200);
  // 缩放对齐到 25 的档位（面板里只有 100/125/150/200）
  const pdfZoom = [100, 125, 150, 200].reduce((best, z) => (Math.abs(z - zoom) < Math.abs(best - zoom) ? z : best), 100);
  return {
    fontSize: Math.round(clampNum(p.fontSize, DEFAULT_PREFS.fontSize, 14, 28)),
    fontFamily,
    lineHeight: Math.round(clampNum(p.lineHeight, DEFAULT_PREFS.lineHeight, 1.4, 2.6) * 100) / 100,
    margin,
    mode: p.mode === 'page' ? 'page' : 'scroll',
    pdfZoom,
  };
}

export function loadReaderPrefs(storage) {
  try {
    const store = storage || window.localStorage;
    const raw = JSON.parse(store.getItem(PREFS_KEY) || 'null');
    return normalizeReaderPrefs(raw || {});
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

function saveReaderPrefs(prefs) {
  try {
    window.localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // 存储不可用时仅本次会话生效
  }
}

// ── 标注系统（EPUB 选中文本 → 浮出菜单 → 保存 → 高亮渲染）──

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
  menu.className = 'ann-menu';
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', '标注操作');
  menu.innerHTML = ['复制', '高亮', '笔记', '书签']
    .map((a) => `<button type="button" class="ann-act" role="menuitem" data-a="${a}">${a}</button>`).join('');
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
  const onDocMouseDown = (e) => {
    if (!menu.contains(e.target)) menu.style.display = 'none';
  };
  document.addEventListener('mousedown', onDocMouseDown);

  menu.addEventListener('click', async (e) => {
    const act = e.target.closest('[data-a]')?.dataset.a;
    if (!act || !selData) return;
    // 尽量带出段内 charOffset/ratio：书签/笔记回跳更准，不再只落在节首
    const locator = (() => {
      const secEl = getSectionEls(content)[selData.sectionIndex];
      const secText = secEl ? (secEl.textContent || '') : '';
      const off = Math.max(0, secText.indexOf(selData.text));
      const ratio = secText.length ? Math.min(1, off / secText.length) : 0;
      return { kind: 'epub', sectionIndex: selData.sectionIndex, charOffset: off, ratio, anchorText: selData.text.slice(0, 32) };
    })();
    if (act === '复制') {
      navigator.clipboard.writeText(selData.text);
    } else if (act === '高亮') {
      await api.addAnnotation({ bookId: data.bookId, fileId: data.fileId, type: 'highlight', selectedText: selData.text, locator, color: 'yellow' });
      await applyAnnotationHighlights(content, data.bookId);
      overlay._refreshAnnList?.();
    } else if (act === '笔记') {
      const note = prompt('笔记内容：');
      if (note) {
        await api.addAnnotation({ bookId: data.bookId, fileId: data.fileId, type: 'note', content: note, selectedText: selData.text, locator });
        await applyAnnotationHighlights(content, data.bookId);
        overlay._refreshAnnList?.();
      }
    } else if (act === '书签') {
      await api.addAnnotation({ bookId: data.bookId, fileId: data.fileId, type: 'bookmark', locator });
      overlay._refreshAnnList?.();
    }
    menu.style.display = 'none';
    window.getSelection().removeAllRanges();
  });

  return () => {
    document.removeEventListener('mousedown', onDocMouseDown);
    menu.remove();
  };
}

// ── 阅读器 ──
let readerSession = null;
let readerData = null;
let openSeq = 0;

export function openReaderView(bookId, { onClosed, query, jumpLocator } = {}) {
  const seq = ++openSeq;
  api.openReader(bookId).then((data) => {
    if (seq !== openSeq) {
      api.closeReader(data.handle, data.sessionId, null).catch((err) => {
        console.error('[reader] 释放已取消的阅读会话失败：', (err && err.message) || err);
      });
      return;
    }
    readerSession = { handle: data.handle, sessionId: data.sessionId, format: data.format };
    renderReaderOverlay({ ...data, onClosed, initialQuery: query || null, jumpLocator: jumpLocator || null });
  }).catch((err) => {
    if (seq !== openSeq) return;
    const msg = (err && err.message) || String(err);
    console.error('[reader] 打开阅读器失败：', msg);
    const { overlay: dialogEl } = openDialog({
      ariaLabel: '无法打开这本书',
      onClose: () => { if (typeof onClosed === 'function') onClosed(); },
      html: `
      <div class="modal-mask" id="modal-mask">
        <div class="modal">
          <h3>无法打开这本书</h3>
          <div class="modal-sub">${escapeHtml(msg)}</div>
          <div class="modal-acts"><button type="button" class="btn primary" data-modal-ok>确定</button></div>
        </div>
      </div>`,
    });
    dialogEl.querySelector('[data-modal-ok]')?.addEventListener('click', closeDialog);
  });
}

/** 关闭当前阅读器（含取消尚未完成的异步打开）。 */
export function closeReader() {
  openSeq += 1;
  if (readerData) closeReaderView(readerData);
}

function renderReaderOverlay(data) {
  readerData = data;
  const appNight = document.documentElement.dataset.theme === 'night';
  const dark = data.format === 'pdf' ? true : appNight;
  const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const overlay = document.createElement('div');
  overlay.id = 'reader-overlay';
  overlay.className = `reader-overlay ${dark ? 'r-theme-dark' : 'r-theme-light'}`;
  overlay.tabIndex = -1;
  prepareDialog(overlay, `阅读：${data.title || '未命名'}`);
  overlay.innerHTML = `
    <div class="r-bar">
      <button type="button" class="r-btn" id="r-back">← 返回书架</button>
      <span class="r-title">${escapeHtml(data.title)}</span>
      <div class="r-acts">
        <button type="button" class="r-btn" id="r-search-toggle">搜索</button>
        ${data.toc && data.toc.length ? '<button type="button" class="r-btn" id="r-toc-toggle" aria-expanded="true" aria-controls="r-toc">目录</button>' : ''}
        <button type="button" class="r-btn" id="r-ann-toggle" aria-pressed="false">书签</button>
        <button type="button" class="r-btn" id="r-settings-toggle" aria-expanded="false" aria-controls="r-settings" title="阅读设置" aria-label="阅读设置">Aa</button>
        <button type="button" class="r-btn r-icon-btn" id="r-theme-toggle" aria-label="切换阅读主题"><svg class="ic-moon" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z"/></svg><svg class="ic-sun" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M18.7 5.3l-1.4 1.4M6.7 17.3l-1.4 1.4"/></svg></button>
        <span id="r-pct">${data.progress ? (data.progress / 100).toFixed(1) + '%' : '0%'}</span>
      </div>
    </div>
    <div class="r-settings" id="r-settings" hidden role="group" aria-label="阅读设置">
      <div class="r-set-row"><span>字号</span><div class="r-set-ctl">
        <button type="button" class="r-set-step" data-set="fontSize" data-delta="-1" aria-label="减小字号">A−</button>
        <b id="r-set-fontsize">16</b>
        <button type="button" class="r-set-step" data-set="fontSize" data-delta="1" aria-label="增大字号">A+</button>
      </div></div>
      <label class="r-set-row"><span>字体</span><select id="r-set-font" aria-label="正文字体">
        <option value="default">默认</option><option value="serif">宋体</option><option value="sans">黑体</option><option value="kai">楷体</option>
      </select></label>
      <label class="r-set-row"><span>行距</span><select id="r-set-lineheight" aria-label="行距">
        <option value="1.7">紧凑</option><option value="2">标准</option><option value="2.3">宽松</option>
      </select></label>
      <label class="r-set-row"><span>边距</span><select id="r-set-margin" aria-label="页边距">
        <option value="narrow">窄</option><option value="normal">中</option><option value="wide">宽</option>
      </select></label>
      <div class="r-set-row" id="r-set-mode-row"><span>翻页方式</span><div class="r-set-seg" role="group" aria-label="翻页方式">
        <button type="button" data-set-mode="scroll">滚动</button><button type="button" data-set-mode="page">翻页</button>
      </div></div>
      <label class="r-set-row" id="r-set-zoom-row" hidden><span>PDF 缩放</span><select id="r-set-pdfzoom" aria-label="PDF 缩放">
        <option value="100">适应页面</option><option value="125">125%</option><option value="150">150%</option><option value="200">200%</option>
      </select></label>
    </div>
    <div class="r-retry" id="r-retry" role="status" aria-live="polite" hidden>
      <span class="r-retry-msg" id="r-retry-msg"></span>
      <span class="r-retry-acts" id="r-retry-acts" hidden>
        <button type="button" class="r-btn" id="r-retry-restore">恢复进度</button>
        <button type="button" class="r-btn" id="r-retry-discard">丢弃</button>
      </span>
    </div>
    <div class="r-search" id="r-search">
      <input type="text" placeholder="文内搜索…" aria-label="文内搜索" />
      <span class="rs-count" aria-live="polite"></span>
      <button type="button" class="rs-prev" title="上一处（Shift+Enter）" aria-label="上一处">↑</button>
      <button type="button" class="rs-next" title="下一处（Enter）" aria-label="下一处">↓</button>
      <button type="button" class="rs-close" title="关闭（Esc）" aria-label="关闭搜索">✕</button>
      <div class="rs-list"></div>
    </div>
    <div class="r-body-row">
      <div class="r-ann-panel" id="r-ann-panel" hidden>
        <div class="r-ann-head"><span>书签 · 笔记 <b id="r-ann-count">0</b></span><button type="button" class="r-ann-add" id="r-ann-add" title="为当前位置加书签">＋书签</button></div>
        <div class="r-ann-list" id="r-ann-list"></div>
      </div>
      ${data.toc && data.toc.length ? `<div class="r-toc open" id="r-toc">${data.toc.length > 5 ? '<input type="search" class="r-toc-filter" id="r-toc-filter" placeholder="筛选目录…" aria-label="筛选目录" />' : ''}${data.toc.map((t, i) =>
        `<button type="button" class="r-toc-item" data-sec="${t.locator.sectionIndex ?? ''}" data-page="${t.locator.page ?? ''}" style="padding-left:${8 + t.level * 16}px">${escapeHtml(t.title || '第' + (i + 1) + '节')}</button>`
      ).join('')}${data.toc.length > 5 ? '<div class="r-toc-empty" id="r-toc-empty" hidden>无匹配章节</div>' : ''}</div>` : ''}
      <div class="r-content" id="r-content">
        <div class="r-loading">正在加载…</div>
      </div>
    </div>
    <div class="r-bot">
      <span>${escapeHtml(data.format.toUpperCase())}</span>
      <div class="bar"><i id="r-bar" style="width:${data.progress / 100}%"></i></div>
      <span id="r-loc">${data.resume ? '已恢复 ' + (data.progress / 100).toFixed(1) + '%' : '新读'}</span>
    </div>`;
  document.body.appendChild(overlay);
  overlay._trigger = trigger;
  overlay._onClosed = typeof data.onClosed === 'function' ? data.onClosed : null;

  const content = overlay.querySelector('#r-content');
  const barEl = overlay.querySelector('#r-bar');
  const pctEl = overlay.querySelector('#r-pct');
  const locEl = overlay.querySelector('#r-loc');
  const retryEl = overlay.querySelector('#r-retry');
  const retryMsg = overlay.querySelector('#r-retry-msg');
  const retryActs = overlay.querySelector('#r-retry-acts');
  const retryRestoreBtn = overlay.querySelector('#r-retry-restore');
  const retryDiscardBtn = overlay.querySelector('#r-retry-discard');

  let pendingRestorePayload = null;
  if (data.jumpLocator) pendingRestorePayload = jumpLocatorToPayload(data.jumpLocator, data);

  // ── 排版设置：CSS 变量写在 overlay 上，正文与面板共用；改变立即生效并持久化 ──
  let prefs = loadReaderPrefs();
  overlay._readerPrefs = prefs;

  function baseMaxWidth() {
    const w = window.innerWidth;
    return w >= 2560 ? 1400 : w >= 1920 ? 1100 : w >= 1440 ? 920 : 800;
  }
  function pageWidthPx() {
    const padX = MARGIN_SPEC[prefs.margin].pad;
    return Math.max(240, content.clientWidth - padX * 2);
  }
  function currentPosPayload() {
    if (data.format === 'pdf') return overlay._lastPdfPage ? { page: overlay._lastPdfPage } : null;
    if (data.format === 'epub') {
      const sec = getVisibleSection(content);
      return { sectionIndex: sec, ratio: sectionLocalRatio(content, sec) };
    }
    if (isPageMode(content)) {
      return { ratio: content.scrollLeft / Math.max(1, content.scrollWidth - content.clientWidth) };
    }
    return { ratio: content.scrollTop / Math.max(1, content.scrollHeight - content.clientHeight) };
  }
  function applyReaderPrefs(patch = {}) {
    const prevMode = prefs.mode;
    const before = data.format !== 'pdf' ? currentPosPayload() : null;
    prefs = normalizeReaderPrefs({ ...prefs, ...patch });
    overlay._readerPrefs = prefs;
    saveReaderPrefs(prefs);

    const spec = MARGIN_SPEC[prefs.margin];
    overlay.style.setProperty('--r-font-size', `${prefs.fontSize}px`);
    overlay.style.setProperty('--r-font-family', FONT_STACKS[prefs.fontFamily]);
    overlay.style.setProperty('--r-line-height', String(prefs.lineHeight));
    overlay.style.setProperty('--r-pad-x', `${spec.pad}px`);
    overlay.style.setProperty('--r-max-w', `${Math.round(baseMaxWidth() * spec.factor)}px`);

    if (data.format !== 'pdf') {
      const wantPage = prefs.mode === 'page';
      content.classList.toggle('r-mode-page', wantPage);
      if (wantPage) content.style.setProperty('--r-page-w', `${pageWidthPx()}px`);
      else content.style.removeProperty('--r-page-w');
      // 滚动 ↔ 翻页换了轴（纵向/横向），重排后按新轴把位置放回去
      if (prevMode !== prefs.mode && before) {
        requestAnimationFrame(() => {
          if (!overlay.isConnected) return;
          if (before.sectionIndex != null) applySectionLocator(content, before.sectionIndex, before.ratio ?? 0);
          else if (before.ratio != null) scrollToRatio(before.ratio, content);
        });
      }
      syncPageKeyboard();
    } else if (typeof overlay._pdfRerender === 'function') {
      overlay._pdfRerender();
    }
    syncSettingsUi();
  }
  function syncSettingsUi() {
    const fsVal = overlay.querySelector('#r-set-fontsize');
    if (fsVal) fsVal.textContent = String(prefs.fontSize);
    const pairs = [
      ['#r-set-font', prefs.fontFamily],
      ['#r-set-lineheight', String(prefs.lineHeight)],
      ['#r-set-margin', prefs.margin],
      ['#r-set-pdfzoom', String(prefs.pdfZoom)],
    ];
    for (const [sel, val] of pairs) {
      const el = overlay.querySelector(sel);
      if (el) el.value = val;
    }
    overlay.querySelectorAll('[data-set-mode]').forEach((btn) => {
      const on = btn.dataset.setMode === prefs.mode;
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    const zoomRow = overlay.querySelector('#r-set-zoom-row');
    const modeRow = overlay.querySelector('#r-set-mode-row');
    if (zoomRow) zoomRow.hidden = data.format !== 'pdf';
    if (modeRow) modeRow.hidden = data.format === 'pdf';
  }
  function pageStep(dir) {
    const step = content.clientWidth;
    const max = Math.max(0, content.scrollWidth - content.clientWidth);
    const left = Math.max(0, Math.min(max, content.scrollLeft + dir * step));
    if (typeof content.scrollTo === 'function') content.scrollTo({ left, behavior: 'smooth' });
    else content.scrollLeft = left;
  }
  function syncPageKeyboard() {
    const on = data.format !== 'pdf' && prefs.mode === 'page';
    if (overlay._pageKey) {
      document.removeEventListener('keydown', overlay._pageKey);
      overlay._pageKey = null;
    }
    if (typeof overlay._pageWheelDispose === 'function') {
      overlay._pageWheelDispose();
      overlay._pageWheelDispose = null;
    }
    if (!on) return;
    overlay._pageKey = (e) => {
      if (!overlay.isConnected) return;
      if (overlay._searchState && overlay._searchState.open) return;
      const tag = e.target && e.target.tagName;
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
      if (e.key === 'ArrowRight' || e.key === 'PageDown' || (e.key === ' ' && !e.shiftKey)) {
        e.preventDefault();
        pageStep(1);
      } else if (e.key === 'ArrowLeft' || e.key === 'PageUp' || (e.key === ' ' && e.shiftKey)) {
        e.preventDefault();
        pageStep(-1);
      }
    };
    document.addEventListener('keydown', overlay._pageKey);
    overlay._pageWheelDispose = bindWheelPager(content, { onPrev: () => pageStep(-1), onNext: () => pageStep(1) });
  }

  // 初始排版偏好必须在正文渲染/恢复位置之前落地（字体大小影响行高与定位像素）
  overlay._prefsResize = () => {
    if (data.format !== 'pdf' && isPageMode(content)) content.style.setProperty('--r-page-w', `${pageWidthPx()}px`);
  };
  window.addEventListener('resize', overlay._prefsResize);
  applyReaderPrefs({});

  function showRetryBanner(message, { prompt = false } = {}) {
    retryMsg.textContent = message;
    retryActs.hidden = !prompt;
    retryEl.hidden = false;
    retryEl.dataset.retryState = prompt ? 'prompt' : 'queued';
  }

  function hideRetryBanner() {
    retryEl.hidden = true;
    retryActs.hidden = true;
    delete retryEl.dataset.retryState;
  }

  function updateProgressUi(progress) {
    if (progress == null) return;
    barEl.style.width = (progress / 100) + '%';
    pctEl.textContent = (progress / 100).toFixed(1) + '%';
  }

  function queueProgressFailure(payload, err) {
    const msg = (err && err.message) || String(err || '未知错误');
    enqueueRetry(retryStorage(), { bookId: data.bookId, format: data.format, payload, error: msg });
    showRetryBanner(`进度保存失败，已加入本地重试队列：${msg}`);
    console.error('[reader] 进度保存失败，已入重试队列：', msg);
  }

  function saveProgress(payload) {
    return api.saveReaderProgress(data.handle, payload).then((r) => {
      if (r && r.progress != null) updateProgressUi(r.progress);
      return r;
    }).catch((err) => {
      if (!overlay.isConnected) return null;
      queueProgressFailure(payload, err);
      return null;
    });
  }
  overlay._saveProgress = saveProgress;

  function applyRestoreLocator(payload) {
    if (!payload) return;
    if (typeof overlay._applyLocator === 'function') overlay._applyLocator(payload);
    else pendingRestorePayload = payload;
  }

  const queuedOnOpen = getRetry(retryStorage(), data.bookId);
  if (queuedOnOpen) {
    showRetryBanner(`上次阅读进度保存失败（${describePayload(queuedOnOpen.payload)}），是否恢复？`, { prompt: true });
    console.warn('[reader] 发现上次未保存的阅读进度，等待用户确认恢复：book#' + data.bookId);
  }
  retryRestoreBtn.onclick = async () => {
    const entry = getRetry(retryStorage(), data.bookId) || queuedOnOpen;
    if (!entry) { hideRetryBanner(); return; }
    retryRestoreBtn.disabled = true;
    try {
      const r = await api.saveReaderProgress(data.handle, entry.payload);
      clearRetry(retryStorage(), data.bookId);
      if (r && r.progress != null) updateProgressUi(r.progress);
      applyRestoreLocator(entry.payload);
      hideRetryBanner();
      locEl.textContent = `已恢复失败前进度（${describePayload(entry.payload)}）`;
    } catch (err) {
      const msg = (err && err.message) || String(err || '未知错误');
      enqueueRetry(retryStorage(), { bookId: data.bookId, format: data.format, payload: entry.payload, error: msg });
      showRetryBanner(`恢复进度失败，仍在本地重试队列：${msg}`, { prompt: true });
      locEl.textContent = '进度恢复失败';
      console.error('[reader] 恢复排队进度失败：', msg);
    } finally {
      retryRestoreBtn.disabled = false;
    }
  };
  retryDiscardBtn.onclick = () => {
    clearRetry(retryStorage(), data.bookId);
    hideRetryBanner();
    locEl.textContent = '已丢弃未保存的进度';
  };

  overlay._retryTimer = setInterval(() => {
    if (!overlay.isConnected || retryEl.dataset.retryState === 'prompt') return;
    const queued = getRetry(retryStorage(), data.bookId);
    if (!queued) return;
    api.saveReaderProgress(data.handle, queued.payload).then((r) => {
      clearRetry(retryStorage(), data.bookId);
      if (r && r.progress != null) updateProgressUi(r.progress);
      hideRetryBanner();
      locEl.textContent = '已补存上次失败进度';
    }).catch((err) => {
      const msg = (err && err.message) || String(err || '未知错误');
      enqueueRetry(retryStorage(), { bookId: data.bookId, format: data.format, payload: queued.payload, error: msg });
      showRetryBanner(`进度保存失败，仍在本地重试队列：${msg}`);
      console.error('[reader] 重试保存进度失败：', msg);
    });
  }, 5000);

  if (data.format === 'epub' && data.sections) {
    overlay._annCleanup = setupAnnotationMenu(overlay, content, data);
    content.innerHTML = `<div class="r-inner">${data.sections.map((s, i) => `<section class="r-sec" data-sec="${i}">${s.html}</section>`).join('<hr class="r-sep">')}</div>`;
    applyAnnotationHighlights(content, data.bookId);
    overlay._applyLocator = (payload) => {
      if (payload.sectionIndex != null) {
        applySectionLocator(content, payload.sectionIndex, payload.ratio ?? 0);
      } else if (payload.ratio != null) {
        scrollToRatio(payload.ratio, content);
      }
    };
    if (pendingRestorePayload) {
      const p = pendingRestorePayload;
      pendingRestorePayload = null;
      overlay._applyLocator(p);
    } else if (data.resume && data.position) {
      const sec = data.position.sectionIndex || 0;
      const secLen = (data.sections[sec] && data.sections[sec].textLength) || 1;
      const secRatio = (data.position.charOffset || 0) / secLen;
      requestAnimationFrame(() => applySectionLocator(content, sec, secRatio));
    }
  } else if (data.format === 'txt' || data.format === 'mobi') {
    const isMobi = data.format === 'mobi';
    content.innerHTML = `<div class="r-inner"><pre class="r-pre">${isMobi ? '' : '正在加载文本…'}</pre></div>`;
    const pre = content.querySelector('pre');
    const finalizeText = (text) => {
      if (pre) pre.textContent = text;
      overlay._applyLocator = (payload) => {
        if (payload.ratio != null) scrollToRatio(payload.ratio, content);
      };
      if (pendingRestorePayload) {
        const p = pendingRestorePayload;
        pendingRestorePayload = null;
        overlay._applyLocator(p);
      } else if (data.resume && data.position) {
        scrollToRatio((data.position.charOffset || 0) / ((data.info && data.info.total) || 1), content);
      }
    };
    if (isMobi) {
      finalizeText(data.text || '');
    } else {
      // TXT 文本经 IPC 读取（白名单校验在主进程）
      api.readTextFile(data.filePath).then(finalizeText).catch((err) => {
        if (pre) pre.textContent = `文本加载失败：${err.message || err}\n路径：${data.filePath}`;
      });
    }
  } else if (data.format === 'pdf') {
    content.innerHTML = `<div class="r-loading">正在加载 PDF…</div>`;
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
        content.innerHTML = `<div class="r-inner"><div class="r-error"><div class="msg">PDF 加载失败</div><div class="hint">${escapeHtml(loadErr.message || loadErr)}<br>路径: ${escapeHtml(data.filePath)}<br>URL: ${escapeHtml(url.slice(0, 80))}…</div></div></div>`;
        return;
      }
      const totalPages = pdfDoc.numPages;
      let currentPage = data.resume && data.position ? Math.max(1, Math.min(totalPages, data.position.page || 1)) : 1;
      console.log('[PDF restore] resume:', data.resume, '| position:', JSON.stringify(data.position), '| → page', currentPage, '/', totalPages);

      const dual = window.innerWidth >= 1440;
      content.innerHTML = `
        <div class="pdf-stage">
          <div class="pdf-spread">
            ${dual ? '<canvas id="pdf-canvas2" class="pdf-canvas"></canvas>' : ''}
            <canvas id="pdf-canvas" class="pdf-canvas"></canvas>
          </div>
        </div>
        <div class="pdf-pager">
          <button type="button" class="pdf-nav" id="pdf-prev">← 上一页</button>
          <span id="pdf-page" class="pdf-page"></span>
          <button type="button" class="pdf-nav" id="pdf-next">下一页 →</button>
        </div>`;

      const canvas = content.querySelector('#pdf-canvas');
      const canvas2 = content.querySelector('#pdf-canvas2');
      const pageEl = content.querySelector('#pdf-page');

      const renderTasks = new WeakMap();
      let viewSeq = 0;
      function fitScale(base) {
        const box = content.getBoundingClientRect();
        const availW = dual ? (box.width - 40 - 16) / 2 : box.width - 40;
        const availH = box.height - 10 - 70;
        const zoom = ((overlay._readerPrefs && overlay._readerPrefs.pdfZoom) || 100) / 100;
        const fit = Math.max(0.2, Math.min(availW / base.width, availH / base.height));
        return Math.max(0.2, fit * zoom);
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
        overlay._lastPdfPage = num;
        const seq = ++viewSeq;
        const base = await renderTo(canvas, num, seq);
        if (!base || seq !== viewSeq) return;
        pageEl.textContent = `${num} / ${totalPages}`;
        barEl.style.width = ((num / totalPages) * 100) + '%';
        pctEl.textContent = Math.round((num / totalPages) * 100) + '%';
        if (silent) return;
        if (num === 1 && data.bookId && window.pdl?.saveCover) {
          try {
            const tc = document.createElement('canvas');
            tc.width = 256;
            tc.height = Math.round(256 * base.height / base.width);
            tc.getContext('2d').drawImage(canvas, 0, 0, tc.width, tc.height);
            const b64 = tc.toDataURL('image/jpeg', 0.75);
            window.pdl.saveCover(data.bookId, b64).catch(() => {});
          } catch { /* 封面截取失败不阻断阅读 */ }
        }
        saveProgress({ page: num });
      }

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
          canvas2.width = canvas.width;
          canvas2.height = canvas.height;
          canvas2.style.width = canvas.style.width;
          canvas2.style.height = canvas.style.height;
          canvas2.style.display = '';
          canvas2.style.background = 'var(--surface)';
          canvas2.getContext('2d').clearRect(0, 0, canvas2.width, canvas2.height);
        }
        currentPage = left ?? right;
        overlay._lastPdfPage = currentPage;
        pageEl.textContent = left ? `${left}–${right ?? left} / ${totalPages}` : `${right} / ${totalPages}`;
        const progressPage = right ?? left;
        barEl.style.width = ((progressPage / totalPages) * 100) + '%';
        pctEl.textContent = Math.round((progressPage / totalPages) * 100) + '%';
        if (silent) return;
        if (i === 0 && data.bookId && baseRight && window.pdl?.saveCover) {
          try {
            const tc = document.createElement('canvas');
            tc.width = 256;
            tc.height = Math.round(256 * baseRight.height / baseRight.width);
            tc.getContext('2d').drawImage(canvas, 0, 0, tc.width, tc.height);
            const b64 = tc.toDataURL('image/jpeg', 0.75);
            window.pdl.saveCover(data.bookId, b64).catch(() => {});
          } catch { /* 封面截取失败不阻断阅读 */ }
        }
        saveProgress({ page: currentPage });
      }

      const navPrev = () => (dual ? showSpread(curSpread - 1) : showPage(currentPage - 1));
      const navNext = () => (dual ? showSpread(curSpread + 1) : showPage(currentPage + 1));
      content.querySelector('#pdf-prev').onclick = navPrev;
      content.querySelector('#pdf-next').onclick = navNext;

      overlay._pdfWheelDispose = bindWheelPager(content, { onPrev: navPrev, onNext: navNext });

      overlay._pdfShowPage = (n) => (dual ? showSpread(spreadIndexFor(n)) : showPage(n));
      overlay._pdfRerender = () => {
        if (!overlay.isConnected) return;
        if (dual) showSpread(curSpread, { silent: true });
        else showPage(currentPage, { silent: true });
      };
      overlay._applyLocator = (payload) => {
        if (payload && payload.page != null) return overlay._pdfShowPage(payload.page);
      };
      overlay._pdfKey = (e) => {
        if (e.key === 'ArrowLeft') navPrev();
        if (e.key === 'ArrowRight') navNext();
      };
      document.addEventListener('keydown', overlay._pdfKey);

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

      if (overlay._pdfPendingPage != null) {
        const p = overlay._pdfPendingPage;
        overlay._pdfPendingPage = null;
        pendingRestorePayload = null;
        if (dual) await showSpread(spreadIndexFor(Math.max(1, Math.min(totalPages, p))));
        else await showPage(Math.max(1, Math.min(totalPages, p)));
      } else if (pendingRestorePayload && pendingRestorePayload.page != null) {
        const p = pendingRestorePayload;
        pendingRestorePayload = null;
        if (dual) await showSpread(spreadIndexFor(Math.max(1, Math.min(totalPages, p.page))));
        else await showPage(Math.max(1, Math.min(totalPages, p.page)));
      } else if (dual) {
        await showSpread(curSpread);
      } else {
        await showPage(currentPage);
      }

      indexPdfFullText(data, pdfDoc);
    }).catch((err) => {
      content.innerHTML = `<div class="r-inner"><div class="r-error"><div class="msg">PDF 加载失败</div><div class="hint">${escapeHtml(err.message || err)}</div></div></div>`;
    });
  } else {
    content.innerHTML = `<div class="r-inner"><div class="r-error"><div class="msg">${escapeHtml(data.format.toUpperCase())} 格式暂不支持</div><div class="hint">当前版本支持 TXT · EPUB · PDF · MOBI</div></div></div>`;
  }

  setupReaderSearch(overlay, content, data);
  overlay.querySelector('#r-search-toggle').onclick = () => overlay._searchOpen();
  overlay._searchKey = (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
      e.preventDefault();
      overlay._searchOpen();
    }
  };
  document.addEventListener('keydown', overlay._searchKey);

  let saveTimer = null;
  content.addEventListener('scroll', () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      if (!overlay.isConnected || data.format === 'pdf') return;
      const payload = data.format === 'epub'
        ? (() => { const sec = getVisibleSection(content); return { ratio: sectionLocalRatio(content, sec), sectionIndex: sec }; })()
        : isPageMode(content)
          ? { ratio: content.scrollLeft / Math.max(1, content.scrollWidth - content.clientWidth) }
          : { ratio: content.scrollTop / Math.max(1, content.scrollHeight - content.clientHeight) };
      saveProgress(payload);
    }, 3000);
  });

  overlay.querySelector('#r-back').onclick = () => closeReaderView(data);

  const tocToggle = overlay.querySelector('#r-toc-toggle');
  const tocPanel = overlay.querySelector('#r-toc');
  if (tocToggle && tocPanel) {
    const setTocOpen = (open) => {
      tocPanel.classList.toggle('open', open);
      tocToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    };
    tocToggle.onclick = () => setTocOpen(!tocPanel.classList.contains('open'));
    tocPanel.querySelectorAll('.r-toc-item').forEach((item) => {
      item.onclick = () => {
        const page = item.dataset.page ? Number(item.dataset.page) : null;
        if (page) {
          if (typeof overlay._pdfShowPage === 'function') overlay._pdfShowPage(page);
          else overlay._pdfPendingPage = page;
        } else {
          const sec = Number(item.dataset.sec || 0);
          const target = getSectionEls(content)[sec];
          if (target) target.scrollIntoView({ block: 'start', inline: 'start', behavior: 'smooth' });
        }
        setTocOpen(false);
      };
    });
    // 目录内搜索：章节多时快速过滤（只隐藏不重排）
    const tocFilter = overlay.querySelector('#r-toc-filter');
    if (tocFilter) {
      const items = [...tocPanel.querySelectorAll('.r-toc-item')];
      const emptyEl = overlay.querySelector('#r-toc-empty');
      tocFilter.addEventListener('input', () => {
        const q = tocFilter.value.trim().toLowerCase();
        let shown = 0;
        for (const it of items) {
          const hit = !q || (it.textContent || '').toLowerCase().includes(q);
          it.hidden = !hit;
          if (hit) shown += 1;
        }
        if (emptyEl) emptyEl.hidden = shown > 0;
      });
      tocFilter.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') { tocFilter.value = ''; tocFilter.dispatchEvent(new Event('input')); }
        e.stopPropagation();
      });
    }
  }

  // ── 阅读设置面板（字号/字体/行距/边距/翻页或 PDF 缩放）──
  const settingsToggle = overlay.querySelector('#r-settings-toggle');
  const settingsPanel = overlay.querySelector('#r-settings');
  if (settingsToggle && settingsPanel) {
    settingsToggle.onclick = () => {
      const open = settingsPanel.hidden;
      settingsPanel.hidden = !open;
      settingsToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    };
    settingsPanel.addEventListener('click', (e) => {
      const step = e.target.closest('[data-set="fontSize"]');
      if (step) {
        applyReaderPrefs({ fontSize: prefs.fontSize + (Number(step.dataset.delta) || 0) });
        return;
      }
      const modeBtn = e.target.closest('[data-set-mode]');
      if (modeBtn) applyReaderPrefs({ mode: modeBtn.dataset.setMode });
    });
    settingsPanel.addEventListener('change', (e) => {
      const id = e.target.id;
      if (id === 'r-set-font') applyReaderPrefs({ fontFamily: e.target.value });
      else if (id === 'r-set-lineheight') applyReaderPrefs({ lineHeight: Number(e.target.value) });
      else if (id === 'r-set-margin') applyReaderPrefs({ margin: e.target.value });
      else if (id === 'r-set-pdfzoom') applyReaderPrefs({ pdfZoom: Number(e.target.value) });
    });
  }

  // ── 书签 / 笔记集中入口（所有格式通用）：列表跳转 + 当前位置加书签 + 删除 ──
  const annToggle = overlay.querySelector('#r-ann-toggle');
  const annPanel = overlay.querySelector('#r-ann-panel');
  const annListEl = overlay.querySelector('#r-ann-list');
  const ANN_TYPE_LABEL = { highlight: '高亮', note: '笔记', bookmark: '书签' };
  let annItems = [];

  function currentLocator() {
    if (data.format === 'pdf') return { kind: 'pdf', page: overlay._lastPdfPage || 1 };
    if (data.format === 'epub') {
      const sec = getVisibleSection(content);
      const ratio = sectionLocalRatio(content, sec);
      const secLen = (data.sections[sec] && data.sections[sec].textLength) || 1;
      return { kind: 'epub', sectionIndex: sec, charOffset: Math.round(ratio * secLen), ratio };
    }
    const total = (data.info && data.info.total) || 1;
    const ratio = isPageMode(content)
      ? content.scrollLeft / Math.max(1, content.scrollWidth - content.clientWidth)
      : content.scrollTop / Math.max(1, content.scrollHeight - content.clientHeight);
    return { kind: 'txt', charOffset: Math.round(ratio * total), ratio };
  }

  function jumpToLocator(loc) {
    const payload = jumpLocatorToPayload(loc, data);
    if (!payload) return;
    if (data.format === 'pdf') {
      if (typeof overlay._pdfShowPage === 'function') overlay._pdfShowPage(payload.page);
      else overlay._pdfPendingPage = payload.page;
      return;
    }
    if (data.format === 'epub') {
      applySectionLocator(content, payload.sectionIndex, payload.ratio);
      return;
    }
    scrollToRatio(payload.ratio, content);
  }

  function renderAnnList() {
    if (!annListEl) return;
    const items = annItems.filter((a) => a.type === 'note' || a.type === 'bookmark').slice().reverse();
    const countEl = overlay.querySelector('#r-ann-count');
    if (countEl) countEl.textContent = String(items.length);
    if (!items.length) {
      annListEl.innerHTML = '<div class="r-ann-empty">还没有书签或笔记 —— 点上方「＋书签」记下当前位置；选中正文可加笔记。</div>';
      return;
    }
    annListEl.innerHTML = items.map((a) => `
      <div class="r-ann-item">
        <button type="button" class="r-ann-jump" data-ann-jump="${Number(a.id)}" title="跳到该位置">
          <span class="r-ann-type">${ANN_TYPE_LABEL[a.type] || escapeHtml(a.type)}</span>
          <span class="r-ann-txt">${escapeHtml(a.type === 'note' ? (a.content || a.selected_text || '（空笔记）') : (a.selected_text || a.content || '当前位置书签'))}</span>
          <span class="r-ann-time">${escapeHtml((a.created_at || '').slice(0, 10))}</span>
        </button>
        <button type="button" class="r-ann-del" data-ann-del="${Number(a.id)}" title="删除" aria-label="删除标注">✕</button>
      </div>`).join('');
  }

  async function refreshAnnList() {
    try {
      annItems = (await api.listAnnotations(data.bookId)) || [];
    } catch (err) {
      console.error('[reader] 加载标注失败：', (err && err.message) || err);
      annItems = [];
    }
    renderAnnList();
  }
  overlay._refreshAnnList = refreshAnnList;

  if (annListEl) {
    annListEl.addEventListener('click', async (e) => {
      const del = e.target.closest('[data-ann-del]');
      if (del) {
        e.stopPropagation();
        try {
          await api.deleteAnnotation(Number(del.dataset.annDel));
          await refreshAnnList();
        } catch (err) {
          console.error('[reader] 删除标注失败：', (err && err.message) || err);
        }
        return;
      }
      const jump = e.target.closest('[data-ann-jump]');
      if (!jump) return;
      const ann = annItems.find((a) => a.id === Number(jump.dataset.annJump));
      if (ann) jumpToLocator(ann.locator);
    });
  }
  if (annToggle && annPanel) {
    annToggle.onclick = () => {
      const open = annPanel.hidden;
      annPanel.hidden = !open;
      annToggle.setAttribute('aria-pressed', open ? 'true' : 'false');
      annToggle.classList.toggle('active', open);
      if (open) refreshAnnList();
    };
  }
  const annAddBtn = overlay.querySelector('#r-ann-add');
  if (annAddBtn) {
    annAddBtn.onclick = async () => {
      try {
        await api.addAnnotation({ bookId: data.bookId, fileId: data.fileId, type: 'bookmark', locator: currentLocator() });
        await refreshAnnList();
      } catch (err) {
        console.error('[reader] 添加书签失败：', (err && err.message) || err);
      }
    };
  }
  refreshAnnList();

  const themeToggle = overlay.querySelector('#r-theme-toggle');
  if (themeToggle) {
    themeToggle.onclick = () => {
      overlay.classList.toggle('r-theme-dark');
      overlay.classList.toggle('r-theme-light');
      const isDark = overlay.classList.contains('r-theme-dark');
      themeToggle.setAttribute('aria-label', isDark ? '切换为浅色阅读主题' : '切换为深色阅读主题');
    };
  }

  // 来自全文命中/标注的「打开并定位」：正文就绪后自动打开文内搜索并定位第一处
  if (data.initialQuery) {
    const q0 = data.initialQuery;
    const tryRun = (tries = 0) => {
      if (!overlay.isConnected) return;
      const readyNow = data.format === 'pdf'
        ? typeof overlay._pdfShowPage === 'function'
        : data.format === 'epub'
          ? content.querySelectorAll('.r-sec').length > 0
          : !!content.querySelector('pre');
      if (!readyNow && tries < 60) {
        setTimeout(() => tryRun(tries + 1), 100);
        return;
      }
      overlay._searchOpen();
      Promise.resolve(overlay._searchRun(q0)).catch((err) => console.error('[reader] 初始搜索失败：', (err && err.message) || err));
    };
    setTimeout(() => tryRun(), 150);
  }

  overlay._trapCleanup = trapFocus(overlay, {
    onEscape: () => {
      if (settingsPanel && !settingsPanel.hidden) {
        settingsPanel.hidden = true;
        settingsToggle?.setAttribute('aria-expanded', 'false');
      } else if (overlay._searchState && overlay._searchState.open) overlay._searchClose();
      else closeReaderView(data);
    },
  });
  overlay.focus({ preventScroll: true });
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
        text += tc.items.map((it) => it.str).join(' ') + '\n';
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
            `<button type="button" class="rs-item" data-page="${r.locator.page}"><b>第 ${r.locator.page} 页</b> ${escapeHtml(r.snippet)}</button>`).join('')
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
    e.stopPropagation();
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
  overlay._searchRun = (q) => {
    if (q != null) input.value = q;
    return runSearch();
  };
}

function getSectionEls(content) {
  return content.querySelectorAll('.r-inner > .r-sec');
}

/** 翻页模式：正文按列横向排布，滚动轴从纵向换成横向。 */
function isPageMode(content) {
  return !!content && content.classList.contains('r-mode-page');
}

function getVisibleSection(content) {
  const children = getSectionEls(content);
  if (!children.length) return 0;
  if (isPageMode(content)) {
    const boxLeft = content.getBoundingClientRect().left;
    // 分栏后每节可能跨多个列片段：取首片段 left，最后一个已开始的节即当前节
    for (let i = children.length - 1; i >= 0; i--) {
      const rects = typeof children[i].getClientRects === 'function' ? children[i].getClientRects() : [];
      const first = rects.length ? rects[0] : children[i].getBoundingClientRect();
      if (first.left <= boxLeft + 4) return i;
    }
    return 0;
  }
  for (let i = children.length - 1; i >= 0; i--) {
    if (children[i].getBoundingClientRect().top < window.innerHeight / 2) return i;
  }
  return 0;
}

/** 节在滚动轴上的起点（纵向 = 顶部偏移；翻页模式 = 沿列的左侧偏移 + 当前横向滚动量）。 */
function sectionOrigin(content, el) {
  const box = content.getBoundingClientRect();
  if (isPageMode(content)) {
    const rects = typeof el.getClientRects === 'function' ? el.getClientRects() : [];
    const first = rects.length ? rects[0] : el.getBoundingClientRect();
    return content.scrollLeft + (first.left - box.left);
  }
  return content.scrollTop + (el.getBoundingClientRect().top - box.top);
}

/** 节在滚动轴上的长度（翻页模式下取首尾片段跨度）。 */
function sectionExtent(content, el) {
  if (isPageMode(content)) {
    const rects = typeof el.getClientRects === 'function' ? el.getClientRects() : [];
    if (rects.length >= 2) return Math.max(1, rects[rects.length - 1].right - rects[0].left);
    return Math.max(1, el.scrollWidth || el.offsetWidth || 1);
  }
  return el.scrollHeight || el.offsetHeight || 1;
}

function sectionLocalRatio(content, index) {
  const el = getSectionEls(content)[index];
  if (!el) return 0;
  const pos = isPageMode(content) ? content.scrollLeft : content.scrollTop;
  const start = sectionOrigin(content, el);
  const span = sectionExtent(content, el);
  return Math.max(0, Math.min(1, (pos - start) / span));
}

function applySectionLocator(content, sectionIndex, ratio) {
  const els = getSectionEls(content);
  const el = els[sectionIndex] || els[0];
  if (!el) return;
  const start = sectionOrigin(content, el);
  const span = sectionExtent(content, el);
  const target = Math.max(0, start + Math.max(0, Math.min(1, Number(ratio) || 0)) * span);
  if (isPageMode(content)) content.scrollLeft = target;
  else content.scrollTop = target;
}

function scrollToRatio(ratio, contentEl) {
  const content = contentEl || document.querySelector('#r-content');
  if (!content) return;
  const r = Math.max(0, Math.min(1, Number(ratio) || 0));
  if (isPageMode(content)) {
    content.scrollLeft = r * Math.max(0, content.scrollWidth - content.clientWidth);
  } else {
    content.scrollTop = r * Math.max(0, content.scrollHeight - content.clientHeight);
  }
}

/** 把标注 locator（epub/txt/pdf）换算成阅读器恢复点 payload（sectionIndex+ratio / ratio / page）。 */
function jumpLocatorToPayload(loc, data) {
  if (!loc || typeof loc !== 'object') return null;
  if (data.format === 'pdf' || loc.kind === 'pdf') {
    return loc.page != null ? { page: Math.max(1, Number(loc.page) || 1) } : null;
  }
  if (data.format === 'epub') {
    const sectionIndex = Math.max(0, Number(loc.sectionIndex) || 0);
    const secLen = (data.sections && data.sections[sectionIndex] && data.sections[sectionIndex].textLength) || 1;
    const ratio = loc.ratio != null ? Number(loc.ratio) : (Number(loc.charOffset) || 0) / secLen;
    return { sectionIndex, ratio: Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 0)) };
  }
  const total = (data.info && data.info.total) || 1;
  const ratio = loc.charOffset != null ? (Number(loc.charOffset) || 0) / total : Number(loc.ratio) || 0;
  return { ratio: Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 0)) };
}

function retryStorage() {
  try { return window.localStorage; } catch { return null; }
}

function closeReaderView(data) {
  const overlay = document.getElementById('reader-overlay');
  if (!overlay) {
    if (data === readerData) readerData = null;
    return;
  }
  const content = overlay.querySelector('#r-content');
  const payload = data.format === 'pdf'
    ? (overlay._lastPdfPage ? { page: overlay._lastPdfPage } : null)
    : data.format === 'epub'
      ? (() => { const sec = getVisibleSection(content); return { ratio: sectionLocalRatio(content, sec), sectionIndex: sec }; })()
      : isPageMode(content)
        ? { ratio: content.scrollLeft / Math.max(1, content.scrollWidth - content.clientWidth) }
        : { ratio: content.scrollTop / Math.max(1, content.scrollHeight - content.clientHeight) };
  api.closeReader(data.handle, data.sessionId, payload).catch((err) => {
    const msg = (err && err.message) || String(err || '未知错误');
    if (payload) enqueueRetry(retryStorage(), { bookId: data.bookId, format: data.format, payload, error: msg });
    console.error('[reader] 关闭阅读器失败：', msg);
  });
  clearInterval(overlay._retryTimer);
  document.removeEventListener('keydown', overlay._searchKey);
  if (overlay._pdfKey) document.removeEventListener('keydown', overlay._pdfKey);
  if (overlay._pageKey) document.removeEventListener('keydown', overlay._pageKey);
  if (typeof overlay._pdfWheelDispose === 'function') overlay._pdfWheelDispose();
  if (typeof overlay._pageWheelDispose === 'function') overlay._pageWheelDispose();
  if (overlay._resizeHandler) window.removeEventListener('resize', overlay._resizeHandler);
  if (overlay._prefsResize) window.removeEventListener('resize', overlay._prefsResize);
  if (typeof overlay._trapCleanup === 'function') overlay._trapCleanup();
  if (typeof overlay._annCleanup === 'function') overlay._annCleanup();
  const trigger = overlay._trigger;
  const onClosed = overlay._onClosed;
  overlay.remove();
  readerSession = null;
  if (readerData === data) readerData = null;
  if (trigger && trigger.isConnected) trigger.focus({ preventScroll: true });
  if (typeof onClosed === 'function') onClosed();
}
