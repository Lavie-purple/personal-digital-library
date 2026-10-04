'use strict';

/**
 * 数据视角（Q，SPEC v0.4 多视角架构 · v1.11 落地）。
 * 全屏 overlay：KPI 行 + 近 14 天阅读时长趋势 + 分类分布 + 格式分布 + 最常读 Top5。
 * 数据源：libraryStats / dailySeries / formatDistribution / listCategories / health（全部已有服务）。
 */

import { api, STATUS_ZH } from './api.js';

let overlay = null;
let keyHandler = null;

const fmtMin = (ms) => (ms >= 3600000 ? (ms / 3600000).toFixed(1) + ' 小时' : Math.round(ms / 60000) + ' 分钟');

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function kpi(label, value, warn) {
  return `<div class="qv-kpi${warn ? ' qv-warn' : ''}"><b>${esc(String(value))}</b><span>${esc(label)}</span></div>`;
}

function barRow(label, pct, valueText, color) {
  return `<div class="qv-bar-row">
    <span class="qv-bar-label">${esc(label)}</span>
    <div class="qv-bar-track"><i style="width:${Math.max(2, Math.min(100, pct))}%; background:${color || 'var(--accent)'}"></i></div>
    <span class="qv-bar-val">${esc(valueText)}</span>
  </div>`;
}

export function closeDataView() {
  if (!overlay) return;
  document.removeEventListener('keydown', keyHandler);
  overlay.remove();
  overlay = null;
}

export async function openDataView() {
  if (overlay) return;
  overlay = document.createElement('div');
  overlay.id = 'qview-overlay';
  overlay.innerHTML = `
    <div class="show-topbar">
      <span id="qv-close">← 返回书架</span>
      <span class="show-title">数 据 视 角</span>
      <span style="width:120px"></span>
    </div>
    <div id="qv-stage"><div class="sc-loading">正在汇总…</div></div>`;
  document.body.appendChild(overlay);
  overlay.querySelector('#qv-close').addEventListener('click', closeDataView);
  keyHandler = (e) => { if (e.key === 'Escape') closeDataView(); };
  document.addEventListener('keydown', keyHandler);

  const stage = overlay.querySelector('#qv-stage');
  let stats, daily, formats, cats, health;
  try {
    [stats, daily, formats, cats, health] = await Promise.all([
      api.libraryStats(),
      api.getDailySeries(14),
      api.getFormatDistribution(),
      api.listCategories(),
      api.getHealth(),
    ]);
  } catch (err) {
    stage.innerHTML = `<div class="sc-loading">数据加载失败：${esc(err.message || err)}</div>`;
    return;
  }

  const maxDaily = Math.max(1, ...daily.map((d) => d.ms));
  const trend = daily.map((d) => {
    const h = Math.max(2, Math.round((d.ms / maxDaily) * 120));
    const label = d.date.slice(5);
    return `<div class="qv-trend-col" title="${label} · ${fmtMin(d.ms)}"><div class="qv-trend-bar" style="height:${h}px"></div><span>${label.slice(3)}</span></div>`;
  }).join('');

  const maxCat = Math.max(1, ...cats.map((c) => c.count));
  const catBars = cats.length
    ? cats.slice(0, 8).map((c) => barRow(c.name, (c.count / maxCat) * 100, c.count + ' 本')).join('')
    : '<div class="qv-empty">还没有任何分类 —— 去管理视角归类后这里会展开</div>';

  const fmtColors = { pdf: '#e05252', epub: '#3b82f6', mobi: '#a855f7', txt: '#8a8a8a' };
  const maxFmt = Math.max(1, ...formats.map((f) => f.n));
  const fmtBars = formats.map((f) => barRow(f.format.toUpperCase(), (f.n / maxFmt) * 100, f.n + ' 个文件', fmtColors[f.format] || 'var(--accent)')).join('');

  const top5 = stats.topBooks.length
    ? stats.topBooks.map((b, i) => `<div class="qv-top-row"><span class="qv-top-no">${i + 1}</span><span class="qv-top-t">${esc(b.title)}</span><span>${fmtMin(b.ms)}</span></div>`).join('')
    : '<div class="qv-empty">还没有阅读记录</div>';

  stage.innerHTML = `
    <div class="qv-body">
      <div class="qv-kpis">
        ${kpi('藏书（Book）', health.totalBooks)}
        ${kpi('累计阅读', fmtMin(stats.totalMs))}
        ${kpi('本周', fmtMin(stats.weekMs))}
        ${kpi('连续天数', stats.streakDays + ' 天')}
        ${kpi('待人工确认', health.reviewPending, health.reviewPending > 0)}
        ${kpi('未分类', health.uncategorized, health.uncategorized > 0)}
      </div>
      <div class="qv-grid">
        <section class="qv-card qv-wide">
          <h3>近 14 天阅读时长</h3>
          <div class="qv-trend">${trend}</div>
        </section>
        <section class="qv-card">
          <h3>分类分布</h3>
          ${catBars}
        </section>
        <section class="qv-card">
          <h3>格式分布</h3>
          ${fmtBars}
          <h3 style="margin-top:22px">最常读 Top5</h3>
          ${top5}
        </section>
      </div>
      <div class="qv-foot">口径：阅读时长 = reading_session 已结束会话（本地时区） · 数据只存本机</div>
    </div>`;
}
