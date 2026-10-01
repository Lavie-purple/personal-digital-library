const fs = require('fs');

// app.js: batch bar in renderShell + doBatch function
let app = fs.readFileSync('src/renderer/app.js', 'utf8');

// 1) batch bar HTML 在 grid 创建后
if (!app.includes('batch-bar')) {
  const insertAfter = "grid.innerHTML = state.books.map(cardHtml).join('');\n  content.appendChild(grid);";
  const batchBar = `grid.innerHTML = state.books.map(cardHtml).join('');\n  content.appendChild(grid);\n  if (state.selected.size > 0) {\n    const bar = document.createElement('div');\n    bar.className = 'batch-bar';\n    bar.innerHTML = '<span class="bb-count">已选 ' + state.selected.size + ' 本</span>' +\n      '<span class="bb-act" data-batch="READING">标为在读</span>' +\n      '<span class="bb-act" data-batch="COMPLETED">标为已读</span>' +\n      '<span class="bb-act" data-batch="favorite">加入收藏</span>' +\n      '<span class="bb-act bb-danger" data-batch="delete">批量删除</span>' +\n      '<span class="bb-cancel">取消</span>';\n    content.insertBefore(bar, grid);\n    bar.querySelectorAll('[data-batch]').forEach(btn => btn.onclick = () => doBatch(btn.dataset.batch));\n    bar.querySelector('.bb-cancel').onclick = () => { state.selected.clear(); renderShell(); };\n  }`;
  app = app.replace(insertAfter, batchBar);
}

// 2) doBatch 函数
if (!app.includes('async function doBatch(')) {
  app = app.replace(
    '// ── 详情抽屉 ──',
    `async function doBatch(action) {
  const ids = [...state.selected];
  if (!ids.length) return;
  try {
    if (action === 'favorite') {
      await api.batchShelf(ids, '我的收藏');
      state.selected.clear();
      renderShell();
    } else if (action === 'delete') {
      if (!confirm('确认删除选中的 ' + ids.length + ' 本书？\\n（进回收站，可恢复）')) return;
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

// ── 详情抽屉 ──`
  );
}

fs.writeFileSync('src/renderer/app.js', app);
console.log('app.js: batch bar + doBatch added');

// 3) app.css: batch bar 样式
let css = fs.readFileSync('src/renderer/styles/app.css', 'utf8');
if (!css.includes('batch-bar')) {
  css += `
/* ── 批量操作栏 ── */
.batch-bar { display: flex; align-items: center; gap: 14px; padding: 10px 18px; margin-bottom: 14px; background: var(--accent-soft, #eff6ff); border: 1px solid var(--accent, #3b82f6); border-radius: var(--radius-md, 6px); font-size: 12px; }
.batch-bar .bb-count { font-weight: 700; color: var(--accent, #3b82f6); }
.batch-bar .bb-act { cursor: pointer; padding: 5px 14px; border-radius: 5px; border: 1px solid var(--accent, #3b82f6); color: var(--accent, #3b82f6); font-weight: 600; font-size: 11.5px; background: #fff; transition: all var(--dur, 120ms) ease-out; }
.batch-bar .bb-act:hover { background: var(--accent, #3b82f6); color: #fff; }
.batch-bar .bb-act.bb-danger { border-color: var(--danger, #dc2626); color: var(--danger, #dc2626); }
.batch-bar .bb-act.bb-danger:hover { background: var(--danger, #dc2626); color: #fff; }
.batch-bar .bb-cancel { cursor: pointer; color: var(--ink-muted, #64748b); margin-left: auto; font-size: 11px; text-decoration: underline; }
`;
  fs.writeFileSync('src/renderer/styles/app.css', css);
  console.log('css: batch-bar added');
}
console.log('frontend batch done');
