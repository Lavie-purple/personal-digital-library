import { api } from './api.js';
import { escapeHtml, openDialog, closeDialog } from './ui.js';

export async function openSettingsModal({ refreshAll } = {}) {
  const [cfg, info, fts] = await Promise.all([api.getConfig(), api.getAppInfo(), api.getBackfillStatus()]);
  let unsubAi = null;
  const { overlay } = openDialog({
    ariaLabel: '设置',
    onClose: () => {
      if (typeof unsubAi === 'function') {
        try { unsubAi(); } catch { /* 已注销 */ }
      }
      unsubAi = null;
    },
    html: `
    <div class="drawer-mask" id="drawer-mask"></div>
    <div class="drawer settings-drawer">
      <h3>设置</h3>
      <div class="section-title">AI 元数据补全</div>
      <label class="set-row"><span>API Key</span><input id="set-key" type="password" autocomplete="off" placeholder="${cfg.hasApiKey ? '已设置（输入新值可更换）' : '未设置，粘贴 OpenRouter Key'}" /></label>
      <label class="set-row"><span>模型</span><input id="set-model" type="text" value="${escapeHtml(cfg.aiModel || '')}" placeholder="留空恢复默认" /></label>
      <label class="set-row"><span>接口地址</span><input id="set-base" type="text" value="${escapeHtml(cfg.aiApiBase || '')}" placeholder="留空恢复默认" /></label>
      <div class="set-note">Key 只存本机 config.json；补全时书名/作者会作为提示词发送到该接口（HTTPS）。模型/接口地址留空 = 恢复默认值。</div>
      <div class="rv-acts"><button type="button" class="btn primary" id="btn-set-save">保存 AI 配置</button></div>
      <div class="section-title">批量 AI 补全</div>
      <div class="set-note">对缺元数据（作者/出版社/简介为空）的书逐本调用 AI 补全，串行执行、失败不中断。本数越多耗时越长（每本约 10–20 秒）。</div>
      <label class="set-row"><span>本次本数</span><input id="set-batch-limit" type="number" value="20" min="1" max="200" /></label>
      <div class="rv-acts"><button type="button" class="btn" id="btn-set-aibatch">开始批量补全</button><span class="set-note" id="ai-batch-progress" aria-live="polite"></span></div>
      <div class="section-title">全文索引</div>
      <div class="set-note">EPUB/TXT 已索引 <b>${fts.indexed}</b> / ${fts.total} 本；PDF 打开时自动回填。点击「立即回填」在后台补齐缺口。</div>
      <div class="rv-acts"><button type="button" class="btn" id="btn-set-reindex">立即回填</button></div>
      <div class="section-title">分类整理引擎（会移动真实文件）</div>
      <label class="set-row"><span>目标库根</span><input id="set-org-root" type="text" placeholder="粘贴目标根目录，如 F:\\转pdf7" /></label>
      <label class="set-row"><span>目录模板</span><select id="set-org-template">
        <option value="{CategoryPath}/{Author}/{Title}">{CategoryPath}/{Author}/{Title}</option>
        <option value="{Author}/{Title}">{Author}/{Title}</option>
        <option value="{Title}">{Title}</option>
      </select></label>
      <div class="set-note">目标文件名固定为 {Title}.{ext}；{CategoryPath} 按分类层级，无分类归入「未分类」；{Series} 暂用副标题。只读预览不会动任何文件，执行前会再次核对书库是否变化。</div>
      <div class="rv-acts"><button type="button" class="btn" id="btn-org-preview">生成预览</button></div>
      <div id="org-preview-box"></div>
      <div class="section-title">Open Library 封面补全</div>
      <div class="set-note">对 ISBN 有效且封面缺失/仍为占位图的书，从 covers.openlibrary.org（免密钥）拉取封面。中文书命中率有限，未命中自动跳过。</div>
      <div class="rv-acts"><button type="button" class="btn" id="btn-ol-covers">开始补全（≤50 本）</button><span class="set-note" id="ol-progress" aria-live="polite"></span></div>
      <div class="section-title">库信息与备份</div>
      <div class="set-note">
        版本 ${escapeHtml(info.version)}<br/>
        数据目录：${escapeHtml(info.userDataDir)}<br/>
        压测入口（项目目录运行）：<code>node scripts/stress-test.js 2000</code> / <code>20000</code>
      </div>
      <div class="rv-acts"><button type="button" class="btn" id="btn-set-backup">备份到…</button></div>
      <div class="rv-acts"><button type="button" class="btn" id="btn-export-ann">导出标注 Markdown</button></div>
      <div class="set-note">把全部标注（高亮/笔记/书签）按书导出为一个 .md 文件，存到自选目录。</div>
      <div class="set-note">备份 = 数据库一致性快照 + 全部封面，打包为 zip 存到自选目录。恢复：关闭应用后用备份内文件覆盖数据目录同名文件。</div>
      <div class="drawer-actions"><button type="button" class="btn" id="btn-set-close">关闭</button></div>
    </div>`,
  });

  overlay.querySelector('#drawer-mask').onclick = closeDialog;
  overlay.querySelector('#btn-set-close').onclick = closeDialog;

  overlay.querySelector('#btn-set-save').onclick = async () => {
    const key = overlay.querySelector('#set-key').value.trim();
    const model = overlay.querySelector('#set-model').value.trim();
    const base = overlay.querySelector('#set-base').value.trim();
    try {
      if (key) await api.setConfig('aiApiKey', key);
      if (model !== (cfg.aiModel || '')) await api.setConfig('aiModel', model);
      if (base !== (cfg.aiApiBase || '')) await api.setConfig('aiApiBase', base);
      alert('AI 配置已保存（只存本机）。留空的模型/接口地址已恢复默认值。');
      closeDialog();
    } catch (err) { alert('保存失败：' + (err.message || err)); }
  };

  overlay.querySelector('#btn-set-reindex').onclick = async () => {
    try {
      await api.reindexFullText();
      alert('已开始后台回填，完成后可在本页刷新查看覆盖数。');
    } catch (err) { alert('触发失败：' + (err.message || err)); }
  };

  const progEl = overlay.querySelector('#ai-batch-progress');
  const batchBtn = overlay.querySelector('#btn-set-aibatch');
  if (api.onAiBatchProgress) {
    unsubAi = api.onAiBatchProgress((p) => {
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
    const limit = Math.max(1, Math.min(200, Number(overlay.querySelector('#set-batch-limit').value) || 20));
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

  overlay.querySelector('#btn-set-backup').onclick = async () => {
    try {
      const dir = await api.pickFolder();
      if (!dir) return;
      const r = await api.createBackup(dir);
      alert(`备份完成：\n${r.file}\n（共 ${r.entries} 个条目：数据库 + 封面）`);
    } catch (err) { alert('备份失败：' + (err.message || err)); }
  };
  overlay.querySelector('#btn-export-ann').onclick = async () => {
    try {
      const dir = await api.pickFolder();
      if (!dir) return;
      const r = await api.exportAnnotations(dir);
      alert(`导出完成：${r.count} 条标注\n${r.file}`);
    } catch (err) { alert('导出失败：' + (err.message || err)); }
  };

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
        <div class="set-note">预览（只读，未动文件）：共 <b>${c.total}</b> 个文件 → 移动 <b>${c.moves}</b>、已就位 ${c.unchanged}、冲突跳过 ${c.conflicts}。指纹 ${escapeHtml(currentPlan.planId)}</div>
        <div class="org-list">${currentPlan.items.filter((it) => it.status === 'move').slice(0, 12).map((it) =>
          `<div class="org-row">${escapeHtml(it.title)}<br/><span>${escapeHtml(it.from)}</span><br/>→ ${escapeHtml(it.to)}</div>`).join('') || '<div class="set-note">没有需要移动的文件。</div>'}</div>
        ${currentPlan.items.filter((it) => it.status === 'move').length > 12 ? `<div class="set-note">…仅显示前 12 条，共 ${c.moves} 条移动。</div>` : ''}
        <div class="rv-acts"><button type="button" class="btn" id="btn-org-more">显示全部</button><button type="button" class="btn primary" id="btn-org-apply">确认执行移动（${c.moves} 项）</button></div>`;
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
          await refreshAll({ keepOverlay: true });
          overlay.querySelector('#btn-org-preview').click();
        } catch (err) {
          alert('执行失败：' + (err.message || err));
          btn.disabled = false;
          btn.textContent = '确认执行移动';
        }
      };
    } catch (err) { alert('预览失败：' + (err.message || err)); }
  };

  const olBtn = overlay.querySelector('#btn-ol-covers');
  const olProg = overlay.querySelector('#ol-progress');
  olBtn.onclick = async () => {
    olBtn.disabled = true;
    olProg.textContent = '请求中…';
    try {
      const r = await api.fetchOpenLibraryCovers(50);
      olProg.textContent = `命中 ${r.hit} / 未命中 ${r.miss} / 失败 ${r.failed}`;
      await refreshAll({ keepOverlay: true });
    } catch (err) { olProg.textContent = `失败：${err.message || err}`; }
    olBtn.disabled = false;
  };
}
