import { api } from './api.js';
import { escapeHtml, coverSrc, openDialog, closeDialog } from './ui.js';

const MATCH_ZH = { likely_same_book: '高度疑似同一本', possible_same_book: '疑似同一本', missing_file: '缺失文件待重新定位' };

function renderCard(it) {
  if (it.match_type === 'missing_file') {
    const detail = (() => { try { return it.detail ? JSON.parse(it.detail) : null; } catch { return null; } })();
    const candidates = detail && Array.isArray(detail.candidates) ? detail.candidates : [];
    const moved = detail && detail.reason === 'moved';
    return `
          <div class="review-card" data-id="${it.id}">
            <div class="rv-pair">
              <div class="rv-book">
                <div class="rv-cover">${it.existing_cover ? `<img src="${coverSrc({ cover_path: it.existing_cover })}" alt=""/>` : '<div class="cover-fallback">已登记</div>'}</div>
                <div class="rv-info"><b>${escapeHtml(it.existing_title)}</b><span>${escapeHtml(it.existing_author || '佚名')}</span><span class="rv-tag">${moved ? '已移动待确认' : '已有书目'}</span></div>
              </div>
            </div>
            <div class="rv-meta">${moved ? '检测到同 hash 文件，待确认重连：' : '缺失文件：'}${escapeHtml(it.incoming_filename || '')} · ${escapeHtml((it.incoming_format || '').toUpperCase())}${it.incoming_path ? ' · ' + escapeHtml(detail && detail.expectedPath ? detail.expectedPath : it.incoming_path) : ''}</div>
            <div class="rv-acts">
              ${candidates.map((p) => `<button type="button" class="btn primary" data-res="relink-candidate" data-file="${Number(it.incoming_file_id)}" data-candidate="${escapeHtml(p)}">一键重连：${escapeHtml(p)}</button>`).join('')}
              ${it.incoming_file_id ? `<button type="button" class="btn${candidates.length ? '' : ' primary'}" data-res="relink" data-file="${Number(it.incoming_file_id)}">重新定位…</button>` : ''}
              <button type="button" class="btn" data-res="rejected">忽略（保留 ${moved ? 'MOVED' : 'MISSING'}）</button>
            </div>
          </div>`;
  }
  return `
          <div class="review-card" data-id="${it.id}">
            <div class="rv-pair">
              <div class="rv-book">
                <div class="rv-cover">${it.existing_cover ? `<img src="${coverSrc({ cover_path: it.existing_cover })}" alt=""/>` : '<div class="cover-fallback">已有</div>'}</div>
                <div class="rv-info"><b>${escapeHtml(it.existing_title)}</b><span>${escapeHtml(it.existing_author || '佚名')}</span><span class="rv-tag">已有书目</span></div>
              </div>
              <div class="rv-vs">↓</div>
              <div class="rv-book">
                <div class="rv-cover">${it.incoming_cover ? `<img src="${coverSrc({ cover_path: it.incoming_cover })}" alt=""/>` : '<div class="cover-fallback">新到</div>'}</div>
                <div class="rv-info"><b>${escapeHtml(it.incoming_title || '未命名')}</b><span>${escapeHtml(it.incoming_author || '佚名')}</span><span class="rv-tag">新导入</span></div>
              </div>
            </div>
            <div class="rv-meta">${escapeHtml(MATCH_ZH[it.match_type] || it.match_type)}${it.score != null ? ' · ' + escapeHtml(it.score) + ' 分' : ''}${it.incoming_path ? ' · ' + escapeHtml(it.incoming_path) : ''}</div>
            <div class="rv-acts">
              <button type="button" class="btn primary" data-res="merged">合并为一本</button>
              <button type="button" class="btn" data-res="rejected">不是同一本</button>
            </div>
          </div>`;
}

export async function openReviewModal({ renderCounts, renderHealth, refreshAll }) {
  const items = await api.listReviews();
  const { overlay } = openDialog({
    ariaLabel: `待人工确认（${items.length}）`,
    html: `
    <div class="drawer-mask" id="drawer-mask"></div>
    <div class="drawer review-drawer">
      <h3>待人工确认（${items.length}）</h3>
      <div class="sub">导入时发现疑似重复。合并 = 文件与标注并入已有书目；拒绝 = 两本各自独立保留。缺失文件可重新定位或忽略。</div>
      <div class="review-list" id="review-list">
        ${items.length ? items.map(renderCard).join('') : '<div class="sub">待处理确认已清空。</div>'}
      </div>
      <div class="drawer-actions"><button type="button" class="btn" id="btn-review-close">关闭</button></div>
    </div>`,
  });
  overlay.querySelector('#drawer-mask').onclick = closeDialog;
  overlay.querySelector('#btn-review-close').onclick = closeDialog;
  overlay.querySelectorAll('[data-res]').forEach((btn) => btn.addEventListener('click', async () => {
    const card = btn.closest('.review-card');
    const id = Number(card.dataset.id);
    const action = btn.dataset.res;
    try {
      if (action === 'relink' || action === 'relink-candidate') {
        const fileId = Number(btn.dataset.file);
        const newPath = action === 'relink-candidate' ? btn.dataset.candidate : await api.pickFile();
        if (!newPath) return;
        if (action === 'relink-candidate' && !confirm(`重连到检测到的同 hash 文件？\n${newPath}`)) return;
        await api.relinkFile(fileId, newPath);
      } else {
        const merged = action === 'merged';
        if (merged && !confirm('合并后新书的文件与标注并入已有书目，新书条目删除（文件不动）。确认？')) return;
        await api.resolveReview(id, action);
      }
      card.remove();
      const remaining = overlay.querySelectorAll('.review-card').length;
      const h3 = overlay.querySelector('h3');
      if (h3) h3.textContent = `待人工确认（${remaining}）`;
      if (!remaining) overlay.querySelector('#review-list').innerHTML = '<div class="sub">待处理确认已清空。</div>';
      renderCounts().catch(() => {});
      renderHealth().catch(() => {});
      refreshAll({ keepOverlay: true }).catch(() => {});
    } catch (err) { alert('处置失败：' + (err.message || err)); }
  }));
}
