import { api, STATUS_ZH } from './api.js';
import { escapeHtml, coverSrc, openDialog, closeDialog } from './ui.js';

let deps = {};
let suppressNotify = false;
let activeDetailBookId = null;

export function initDetail(next) {
  deps = next || {};
}

function refreshDetail(bookId) {
  return openDetail(bookId, { refresh: true }).catch((err) => console.error('[detail] 刷新失败', err));
}

export async function openDetail(bookId, { refresh = false, isStale = null } = {}) {
  const book = await api.getBook(bookId);
  if (typeof isStale === 'function' && isStale()) return;
  if (refresh && activeDetailBookId == null) return;
  const missingFile = book.files.find((f) => f.status === 'MISSING' || f.status === 'MOVED' || f.status === 'ERROR');
  const cover = coverSrc(book);
  const dialog = (() => {
    suppressNotify = refresh;
    try {
      return openDialog({
        ariaLabel: `书目详情：${book.title || '未命名'}`,
        onClose: () => {
          activeDetailBookId = null;
          if (!suppressNotify) deps.onDetailClosed?.(bookId);
        },
        html: `
    <div class="drawer-mask" id="drawer-mask"></div>
    <div class="drawer">
      <h3>${escapeHtml(book.title)}</h3>
      <div class="sub">${escapeHtml(book.author || '佚名')}${book.publisher ? ' · ' + escapeHtml(book.publisher) : ''}</div>
      ${cover ? `<img class="cover-lg" src="${cover}" alt="" />` : ''}
      <dl class="kv">
        <dt>阅读状态</dt><dd>${escapeHtml(STATUS_ZH[book.reading_status] || book.reading_status)}</dd>
        <dt>进度</dt><dd>${((book.progress?.progress || 0) / 100).toFixed(1)}%</dd>
        <dt>累计阅读</dt><dd>${Math.round((book.progress?.total_reading_time_ms || 0) / 60000)} 分钟</dd>
        <dt>语言</dt><dd>${escapeHtml(book.language || '—')}</dd>
        <dt>出版日期</dt><dd>${escapeHtml(book.publication_date || '—')}</dd>
        <dt>ISBN</dt><dd>${escapeHtml(book.isbn || '—')}</dd>
        <dt>分类</dt><dd>${book.category ? escapeHtml(book.category.name) : '未分类'} <button type="button" class="dd-link" data-change-cat="${book.id}">更改</button></dd>
        <dt>标签</dt><dd>${book.tags.map((t) => `<span class="tag-chip">${escapeHtml(t.name)}<button type="button" class="tag-x" data-tag-x="${t.id}" data-tag-book="${book.id}" aria-label="移除标签 ${escapeHtml(t.name)}" title="移除该标签">✕</button></span>`).join(' ') || ''}<button type="button" class="dd-link" data-add-tag="${book.id}">＋ 打标签</button></dd>
      </dl>
      ${missingFile ? `<div class="missing-banner">${missingFile.status === 'MOVED' ? '文件疑似被移动到新位置，请到「待人工确认」一键重连或点「重新定位」。' : '有文件丢失或错误——文件仍在原位置时可用「重新定位」修复。'}${missingFile.statusDetail ? `（${escapeHtml(missingFile.statusDetail)}）` : ''}</div>` : ''}
      <div class="section-title">文件（${book.files.length}）</div>
      ${book.files.map((f) => `
        <div class="file-row">
          <div class="f-status st-${f.status}">[${f.status}] ${escapeHtml(f.filename)} · ${escapeHtml(f.format.toUpperCase())} · ${(f.size / 1048576).toFixed(1)} MB</div>
          <div class="f-path">${escapeHtml(f.path)}</div>
          <div class="file-acts">
            ${f.status !== 'AVAILABLE' ? `<button type="button" class="btn small primary" data-act="relink" data-file="${f.id}">重新定位…</button>` : ''}
            <button type="button" class="btn small" data-act="move" data-file="${f.id}">移动到…</button>
            <button type="button" class="btn small" data-act="rename" data-file="${f.id}">重命名</button>
            <button type="button" class="btn small danger" data-act="delete" data-file="${f.id}">删除</button>
          </div>
        </div>`).join('')}
      <div class="section-title">标注（${book.annotations.length}）</div>
      ${book.annotations.map((a) => `<div class="file-row">[${escapeHtml(a.type)}] ${escapeHtml(a.selected_text || '')}<br/>${escapeHtml(a.content || '')}</div>`).join('') || '<div class="sub">暂无标注——阅读时选中文本即可添加。</div>'}
      <div class="actions">
        <button type="button" class="btn primary" id="btn-read">打开阅读</button>
        <button type="button" class="btn" id="btn-ai-meta">AI 补全</button>
        <button type="button" class="btn" id="btn-close-drawer">关闭</button>
      </div>
    </div>`,
      });
    } finally {
      suppressNotify = false;
    }
  })();
  activeDetailBookId = bookId;
  const { overlay } = dialog;

  overlay.querySelector('#drawer-mask').onclick = closeDialog;
  overlay.querySelector('#btn-close-drawer').onclick = closeDialog;

  const aiBtn = overlay.querySelector('#btn-ai-meta');
  aiBtn.onclick = async () => {
    const FIELD_ZH = { author: '作者', publisher: '出版社', publicationDate: '出版日期', language: '语言', isbn: 'ISBN', description: '简介' };
    aiBtn.disabled = true;
    aiBtn.textContent = '补全中…';
    try {
      const r = await api.aiCompleteMetadata(book.id);
      const zh = (list) => list.map((f) => FIELD_ZH[f] || f).join('、') || '无';
      alert(`AI 补全完成：\n新填 ${r.updated.length} 项：${zh(r.updated)}\n保留已有 ${r.kept.length} 项：${zh(r.kept)}\nAI 未提供 ${r.skipped.length} 项：${zh(r.skipped)}`);
      refreshDetail(book.id);
    } catch (err) {
      const msg = String(err.message || err);
      if (/未配置 AI API Key/.test(msg)) {
        const key = prompt('首次使用：粘贴 AI API Key（只存本机 config.json，不上传源码/仓库）：');
        if (key && key.trim()) {
          try {
            await api.setConfig('aiApiKey', key.trim());
            aiBtn.disabled = false;
            aiBtn.textContent = 'AI 补全';
            aiBtn.click();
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
    await deps.chooseCategoryDialog([book.id]);
    closeDialog();
  });
  overlay.querySelectorAll('[data-tag-x]').forEach((el) => el.addEventListener('click', async () => {
    try {
      await api.detachTag(Number(el.dataset.tagBook), Number(el.dataset.tagX));
      refreshDetail(book.id);
    } catch (err) { alert('移除标签失败：' + (err.message || err)); }
  }));
  overlay.querySelector('[data-add-tag]')?.addEventListener('click', async () => {
    await deps.chooseTagDialog([book.id]);
    refreshDetail(book.id);
  });
  overlay.querySelector('#btn-read').onclick = () => {
    closeDialog();
    deps.openReaderView(bookId);
  };
  overlay.querySelectorAll('[data-act]').forEach((btn) => {
    btn.onclick = () => handleFileAction(btn.dataset.act, Number(btn.dataset.file), book);
  });
}

export async function handleFileAction(act, fileId, book) {
  if (act === 'relink') {
    try {
      const newPath = await api.pickFile();
      if (!newPath) return;
      await api.relinkFile(fileId, newPath);
      refreshDetail(book.id);
      deps.refreshAll();
    } catch (err) { alert(`重新定位失败：${err.message}`); }
  } else if (act === 'move') {
    const dir = await api.pickFolder();
    if (!dir) return;
    if (!confirm(`移动真实文件到：\n${dir}\n\n确认执行（先校验 → 移动 → 校验 → 才写数据库）。`)) return;
    try { await api.moveFile(fileId, dir); deps.refreshAll(); }
    catch (err) { alert(`移动失败：${err.message}`); }
  } else if (act === 'rename') {
    const file = book.files.find((f) => f.id === fileId);
    if (!file) return;
    const name = prompt('新文件名：', file.filename);
    if (!name || name === file.filename) return;
    try { await api.renameFile(fileId, name); deps.refreshAll(); }
    catch (err) { alert(`重命名失败：${err.message}`); }
  } else if (act === 'delete') {
    const file = book.files.find((f) => f.id === fileId);
    if (!confirm(`删除文件「${file ? file.filename : fileId}」？\n将移入回收站（可恢复），并从书库记录中移除。`)) return;
    try {
      await api.deleteFile(fileId, 'trash');
      closeDialog();
      deps.refreshAll();
    } catch (err) { alert(`删除失败：${err.message}`); }
  }
}
