import { api } from './api.js';

const $ = (sel) => document.querySelector(sel);

// ── 阅读统计（口径：reading_session 已结束会话，本地时区）──

export async function renderStats() {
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

// ── 健康盒 ──

export async function renderHealth() {
  const h = await api.getHealth();
  const box = $('#health-box');
  if (box) {
    box.innerHTML = `
      <div class="group-title">馆藏状态</div>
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

// ── 夜间主题（管理视角叠加层，SPEC v1.4；持久化到本机 config）──

export function applyTheme(theme) {
  const night = theme === 'night';
  document.documentElement.dataset.theme = night ? 'night' : '';
  const btn = $('#theme-toggle');
  if (btn) btn.setAttribute('aria-label', night ? '切换到日间主题' : '切换到夜间主题');
}

export function initTheme() {
  api.getConfig().then((cfg) => applyTheme(cfg.uiTheme)).catch((err) => console.error('[theme] 读取配置失败', err));
  $('#theme-toggle')?.addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'night' ? 'light' : 'night';
    applyTheme(next);
    api.setConfig('uiTheme', next).catch((err) => console.error('[theme] 保存配置失败', err));
  });
}
