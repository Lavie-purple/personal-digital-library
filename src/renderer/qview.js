'use strict';

/**
 * 数据视角（Q，SPEC v0.4 多视角架构 · v1.11 落地）。
 * 全屏 overlay：KPI 行 + 近 14 天阅读时长趋势 + 分类分布 + 格式分布 + 最常读 Top5。
 * 数据源：libraryStats / dailySeries / formatDistribution / listCategories / health（全部已有服务）。
 */

import { api } from './api.js';
import { escapeHtml, prepareDialog, trapFocus } from './ui.js';

let overlay = null;
let trapCleanup = null;
let triggerEl = null;
let onClosed = null;

const fmtMin = (ms) => (ms >= 3600000 ? (ms / 3600000).toFixed(1) + ' 小时' : Math.round(ms / 60000) + ' 分钟');

function kpi(label, value, warn) {
  return `<div class="qv-kpi${warn ? ' qv-warn' : ''}"><b>${escapeHtml(String(value))}</b><span>${escapeHtml(label)}</span></div>`;
}

function barRow(label, pct, valueText, color) {
  return `<div class="qv-bar-row">
    <span class="qv-bar-label">${escapeHtml(label)}</span>
    <div class="qv-bar-track"><i style="width:${Math.max(2, Math.min(100, pct))}%; background:${color || 'var(--dk-accent)'}"></i></div>
    <span class="qv-bar-val">${escapeHtml(valueText)}</span>
  </div>`;
}

export function closeDataView() {
  if (!overlay) return;
  if (trapCleanup) {
    try { trapCleanup(); } catch { /* 已清理 */ }
    trapCleanup = null;
  }
  overlay.remove();
  overlay = null;
  if (triggerEl && triggerEl.isConnected) triggerEl.focus({ preventScroll: true });
  triggerEl = null;
  const cb = onClosed;
  onClosed = null;
  if (typeof cb === 'function') cb();
}

export async function openDataView({ onClose } = {}) {
  if (overlay) return;
  onClosed = typeof onClose === 'function' ? onClose : null;
  triggerEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  overlay = document.createElement('div');
  overlay.id = 'qview-overlay';
  overlay.tabIndex = -1;
  prepareDialog(overlay, '数据视角');
  overlay.innerHTML = `
    <div class="show-topbar">
      <button type="button" class="show-back" id="qv-close">← 返回书架</button>
      <span class="show-title">数 据 视 角</span>
      <span class="show-topbar-spacer"></span>
    </div>
    <div id="qv-stage"><div class="sc-loading">正在汇总…</div></div>`;
  document.body.appendChild(overlay);
  overlay.querySelector('#qv-close').addEventListener('click', closeDataView);
  trapCleanup = trapFocus(overlay, { onEscape: closeDataView });
  overlay.focus({ preventScroll: true });

  const stage = overlay.querySelector('#qv-stage');
  let stats, daily, formats, cats, health, monthly, cfg;
  try {
    [stats, daily, formats, cats, health, monthly, cfg] = await Promise.all([
      api.libraryStats(),
      api.getDailySeries(14),
      api.getFormatDistribution(),
      api.listCategories(),
      api.getHealth(),
      api.getMonthlyStats(),
      api.getConfig(),
    ]);
  } catch (err) {
    stage.innerHTML = `<div class="sc-loading">数据加载失败：${escapeHtml(err.message || err)}</div>`;
    return;
  }

  const maxDaily = Math.max(1, ...daily.map((d) => d.ms));
  const trend = daily.map((d) => {
    const h = Math.max(2, Math.round((d.ms / maxDaily) * 120));
    const label = String(d.date || '').slice(5);
    return `<div class="qv-trend-col" title="${escapeHtml(label)} · ${escapeHtml(fmtMin(d.ms))}"><div class="qv-trend-bar" style="height:${h}px"></div><span>${escapeHtml(label.slice(3))}</span></div>`;
  }).join('');

  const maxCat = Math.max(1, ...cats.map((c) => c.count));
  const catBars = cats.length
    ? cats.slice(0, 8).map((c) => barRow(c.name, (c.count / maxCat) * 100, c.count + ' 本')).join('')
    : '<div class="qv-empty">还没有任何分类 —— 去管理视角归类后这里会展开</div>';

  const fmtColors = { pdf: 'var(--dk-format-pdf)', epub: 'var(--dk-format-epub)', mobi: 'var(--dk-format-mobi)', txt: 'var(--dk-format-txt)' };
  const maxFmt = Math.max(1, ...formats.map((f) => f.n));
  const fmtBars = formats.map((f) => barRow(String(f.format || '').toUpperCase(), (f.n / maxFmt) * 100, f.n + ' 个文件', fmtColors[f.format] || 'var(--dk-accent)')).join('');

  const top5 = stats.topBooks.length
    ? stats.topBooks.map((b, i) => `<div class="qv-top-row"><span class="qv-top-no">${i + 1}</span><span class="qv-top-t">${escapeHtml(b.title)}</span><span>${escapeHtml(fmtMin(b.ms))}</span></div>`).join('')
    : '<div class="qv-empty">还没有阅读记录</div>';

  // ── 今日阅读目标（可 ±5 分钟调整，存 config.json）──
  let goalMin = Math.max(1, Math.min(600, Math.round(Number(cfg && cfg.dailyGoalMinutes) || 30)));
  const goalPct = () => Math.max(0, Math.min(100, Math.round((stats.todayMs / (goalMin * 60000)) * 100)));
  const goalCard = `
    <section class="qv-card qv-goal" id="qv-goal">
      <h3>今日阅读目标</h3>
      <div class="qv-goal-num"><b id="qv-goal-pct">${goalPct()}%</b><span id="qv-goal-text">${escapeHtml(fmtMin(stats.todayMs))} / ${goalMin} 分钟</span></div>
      <div class="qv-goal-track"><i id="qv-goal-bar" style="width:${goalPct()}%"></i></div>
      <div class="qv-goal-acts">
        <button type="button" class="qv-goal-step" data-goal-delta="-5" aria-label="目标减 5 分钟">−5</button>
        <span class="qv-goal-target">每日目标 <b id="qv-goal-val">${goalMin}</b> 分钟</span>
        <button type="button" class="qv-goal-step" data-goal-delta="5" aria-label="目标加 5 分钟">+5</button>
      </div>
    </section>`;

  // ── 本月报告（对比上月）──
  const m = monthly || {};
  let compareText = '上月无记录';
  if (m.prevTotalMs > 0) {
    const delta = Math.round(((m.totalMs - m.prevTotalMs) / m.prevTotalMs) * 100);
    compareText = `${delta >= 0 ? '较上月 +' : '较上月 '}${delta}%（上月 ${fmtMin(m.prevTotalMs)}）`;
  } else if (m.totalMs > 0) {
    compareText = `上月无记录（本月 ${fmtMin(m.totalMs)}）`;
  }
  const monthCard = `
    <section class="qv-card qv-month" id="qv-month">
      <h3>${escapeHtml(m.month || '')} 本月报告</h3>
      <div class="qv-month-grid">
        <div class="qv-month-item"><b>${fmtMin(m.totalMs || 0)}</b><span>本月阅读</span></div>
        <div class="qv-month-item"><b>${Number(m.readDays) || 0} 天</b><span>阅读天数</span></div>
        <div class="qv-month-item"><b>${Number(m.sessions) || 0} 场</b><span>阅读场次</span></div>
        <div class="qv-month-item"><b>${fmtMin(m.avgPerDayMs || 0)}</b><span>日均（阅读日）</span></div>
      </div>
      <div class="qv-month-lines">
        <div class="qv-month-line"><span>本月最常读</span><b>${m.topBook ? escapeHtml(m.topBook.title) + ' · ' + escapeHtml(fmtMin(m.topBook.ms)) : '—'}</b></div>
        <div class="qv-month-line"><span>最活跃一天</span><b>${m.bestDay ? escapeHtml(m.bestDay.date) + ' · ' + escapeHtml(fmtMin(m.bestDay.ms)) : '—'}</b></div>
        <div class="qv-month-line"><span>月度对比</span><b>${escapeHtml(compareText)}</b></div>
      </div>
    </section>`;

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
      <div class="qv-grid qv-grid-extra">
        ${goalCard}
        ${monthCard}
      </div>
      <div class="qv-foot">口径：阅读时长 = reading_session 已结束会话（本地时区） · 数据只存本机</div>
    </div>`;

  // 目标调整：落 config.json 后原地刷新数字，不整页重绘
  const refreshGoalUi = () => {
    const pctEl = stage.querySelector('#qv-goal-pct');
    const txtEl = stage.querySelector('#qv-goal-text');
    const barEl = stage.querySelector('#qv-goal-bar');
    const valEl = stage.querySelector('#qv-goal-val');
    const pct = goalPct();
    if (pctEl) pctEl.textContent = `${pct}%`;
    if (txtEl) txtEl.textContent = `${fmtMin(stats.todayMs)} / ${goalMin} 分钟`;
    if (barEl) barEl.style.width = `${pct}%`;
    if (valEl) valEl.textContent = String(goalMin);
  };
  stage.querySelectorAll('.qv-goal-step').forEach((btn) => btn.addEventListener('click', async () => {
    const delta = Number(btn.dataset.goalDelta) || 0;
    const next = Math.max(5, Math.min(600, goalMin + delta));
    if (next === goalMin) return;
    try {
      await api.setConfig('dailyGoalMinutes', String(next));
      goalMin = next;
      refreshGoalUi();
    } catch (err) {
      console.error('[qview] 保存阅读目标失败：', (err && err.message) || err);
    }
  }));
}
