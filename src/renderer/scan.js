import { api, IS_MOCK } from './api.js';
import { escapeHtml, openDialog, closeDialog } from './ui.js';

function setScanBusy(busy) {
  document.querySelector('#scan-dot')?.classList.toggle('busy', busy);
  const status = document.querySelector('#scan-status');
  if (status) status.textContent = busy ? '扫描任务：进行中…' : '扫描任务：空闲';
}

export async function openScanModal({ refreshAll } = {}) {
  const roots = await api.listRoots();
  let unsubScan = null;
  const { overlay } = openDialog({
    ariaLabel: '导入 / 扫描',
    onClose: () => {
      if (typeof unsubScan === 'function') {
        try { unsubScan(); } catch { /* 已注销 */ }
      }
      unsubScan = null;
    },
    html: `
    <div class="modal-mask" id="modal-mask">
      <div class="modal">
        <h3>导入 / 扫描</h3>
        <div class="sub modal-sub">登记图书馆目录（主图书馆 + 外部目录都可），扫描只读文件、绝不移动。</div>
        <button type="button" class="btn" id="btn-add-root">＋ 添加文件夹…</button>
        <div class="roots-list" id="roots-list"></div>
        <div class="progress-track"><div class="progress-bar" id="scan-bar" style="width:0%"></div></div>
        <div class="scan-log" id="scan-log" aria-live="polite"></div>
        <div class="modal-acts">
          <button type="button" class="btn" id="btn-reconcile">检查外部变动</button>
          <button type="button" class="btn primary" id="btn-start-scan">开始扫描</button>
          <button type="button" class="btn" id="btn-scan-close">关闭</button>
        </div>
      </div>
    </div>`,
  });
  const el = (sel) => overlay.querySelector(sel);

  const renderRoots = (list) => {
    const box = el('#roots-list');
    if (!box) return;
    box.innerHTML = list.length
      ? list.map((r) => `<div class="r-item"><span>${escapeHtml(r)}</span><button type="button" class="btn small" data-rm="${escapeHtml(r)}">移除</button></div>`).join('')
      : '<div class="r-item r-item-empty">尚未登记目录——先「添加文件夹」</div>';
    box.querySelectorAll('[data-rm]').forEach((b) => {
      b.onclick = async () => { renderRoots(await api.removeRoot(b.dataset.rm)); };
    });
  };
  renderRoots(roots);

  el('#modal-mask').onclick = (e) => { if (e.target.id === 'modal-mask') closeDialog(); };
  el('#btn-scan-close').onclick = () => {
    closeDialog();
    refreshAll();
  };
  el('#btn-add-root').onclick = async () => {
    const dir = await api.pickFolder();
    if (dir) renderRoots(await api.addRoot(dir));
  };
  el('#btn-reconcile').onclick = async () => {
    const current = await api.listRoots();
    if (!current.length) { alert('先添加至少一个文件夹'); return; }
    const btn = el('#btn-reconcile');
    if (btn) btn.disabled = true;
    try {
      const r = await api.reconcileChanges(current);
      const l = el('#scan-log');
      if (l) {
        l.textContent =
          `检查完成：自动重连 ${r.reconnected} · 缺失 ${r.missing} · 待确认移动 ${r.moved}` +
          (r.errors && r.errors.length ? `\n${r.errors.slice(0, 5).map((e) => `${e.path}: ${e.error}`).join('\n')}` : '');
      }
      await refreshAll({ keepOverlay: true });
    } catch (err) {
      const l = el('#scan-log');
      if (l) l.textContent = `检查失败：${err.message || err}`;
    } finally {
      if (btn) btn.disabled = false;
    }
  };
  el('#btn-start-scan').onclick = async () => {
    const current = await api.listRoots();
    if (!current.length) { alert('先添加至少一个文件夹'); return; }
    const startBtn = el('#btn-start-scan');
    if (startBtn) startBtn.disabled = true;
    const logEl = el('#scan-log');
    if (logEl) logEl.textContent = '';
    setScanBusy(true);
    try {
      const report = await api.startScan(current);
      const l = el('#scan-log');
      if (l) {
        l.textContent =
          `发现 ${report.discovered} · 新入库 ${report.imported} · 归并 ${report.attached} · 重复 ${report.duplicates} · 待确认 ${report.review} · 无变化 ${report.unchanged} · 跳过 ${report.skipped} · 错误 ${report.errors.length}` +
          `\n外部变动：自动重连 ${report.reconnected || 0} · 缺失 ${report.missing || 0} · 待确认移动 ${report.moved || 0}` +
          (report.errors.length ? `\n${report.errors.slice(0, 5).map((e) => `${e.path}: ${e.error}`).join('\n')}` : '');
      }
      await refreshAll({ keepOverlay: true });
    } catch (err) {
      const l = el('#scan-log');
      if (l) l.textContent = `扫描失败：${err.message || err}`;
    } finally {
      setScanBusy(false);
      const b = el('#btn-start-scan');
      if (b) b.disabled = false;
    }
  };
  if (!IS_MOCK) {
    unsubScan = api.onScanProgress(({ root, batchDone, of }) => {
      const bar = el('#scan-bar');
      const log = el('#scan-log');
      if (bar) bar.style.width = `${Math.round((batchDone / Math.max(1, of)) * 100)}%`;
      if (log) log.textContent = `扫描中：${root}\n批次 ${batchDone} / ${of}`;
    });
  }
}
