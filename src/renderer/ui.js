import { STATUS_ZH } from './api.js';

export function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function coverSrc(book) {
  if (!book.cover_path) return null;
  if (book.cover_path.startsWith('data:')) return book.cover_path;
  return `pdl-file://${encodeURIComponent(book.cover_path)}`;
}

export function statusChip(status) {
  const zh = STATUS_ZH[status] || status;
  return `<span class="chip status-${status}">${escapeHtml(zh)}</span>`;
}

const FOCUSABLE = [
  'a[href]', 'button:not([disabled])', 'input:not([disabled])', 'select:not([disabled])',
  'textarea:not([disabled])', '[tabindex]:not([tabindex="-1"])',
].join(',');

export function focusableIn(rootEl) {
  return [...rootEl.querySelectorAll(FOCUSABLE)].filter((el) => !el.disabled && el.getClientRects().length > 0);
}

/** 焦点圈闭 + Esc 分发；返回清理函数。rootEl 需已有 tabindex="-1" 或可聚焦子元素。 */
export function trapFocus(rootEl, { onEscape } = {}) {
  const onKeyDown = (e) => {
    if (e.key === 'Escape') {
      if (!onEscape) return;
      e.preventDefault();
      e.stopPropagation();
      onEscape(e);
      return;
    }
    if (e.key !== 'Tab') return;
    const list = focusableIn(rootEl);
    if (!list.length) {
      e.preventDefault();
      rootEl.focus();
      return;
    }
    const first = list[0];
    const last = list[list.length - 1];
    const active = document.activeElement;
    const outside = !rootEl.contains(active) || active === rootEl;
    if (e.shiftKey && (active === first || outside)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && (active === last || outside)) {
      e.preventDefault();
      first.focus();
    }
  };
  document.addEventListener('keydown', onKeyDown, true);
  return () => document.removeEventListener('keydown', onKeyDown, true);
}

export function prepareDialog(rootEl, label) {
  if (!rootEl) return;
  rootEl.setAttribute('role', 'dialog');
  rootEl.setAttribute('aria-modal', 'true');
  rootEl.setAttribute('aria-label', label || '对话框');
  if (!rootEl.hasAttribute('tabindex')) rootEl.setAttribute('tabindex', '-1');
}

let activeDialog = null;

/** 统一弹层：模板写入 #overlay-root；自动 role/aria-modal、Tab 圈闭、Esc 关闭、焦点归还。 */
export function openDialog({ html, ariaLabel = '对话框', initialFocus = null, onClose = null } = {}) {
  closeDialog();
  const overlay = document.getElementById('overlay-root');
  if (!overlay) throw new Error('缺少 #overlay-root');
  const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  overlay.innerHTML = html;
  const rootEl = overlay.querySelector('[data-dialog]')
    || overlay.querySelector('.drawer, .modal')
    || overlay.firstElementChild;
  if (!rootEl) throw new Error('对话框模板为空');
  prepareDialog(rootEl, ariaLabel);
  const cleanupTrap = trapFocus(rootEl, { onEscape: () => closeDialog() });
  activeDialog = { overlay, rootEl, trigger, cleanupTrap, onClose };
  const preferred = (initialFocus && rootEl.querySelector(initialFocus))
    || rootEl.querySelector('[autofocus]')
    || focusableIn(rootEl)[0]
    || rootEl;
  preferred.focus({ preventScroll: true });
  return activeDialog;
}

export function isDialogOpen() {
  return !!activeDialog;
}

export function closeDialog() {
  if (!activeDialog) return;
  const d = activeDialog;
  activeDialog = null;
  d.cleanupTrap();
  try {
    if (typeof d.onClose === 'function') d.onClose();
  } catch (err) {
    console.error('[dialog] onClose 失败', err);
  }
  d.overlay.innerHTML = '';
  if (d.trigger && d.trigger.isConnected) d.trigger.focus({ preventScroll: true });
}
