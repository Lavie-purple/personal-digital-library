const fs = require('fs');

// app.js: format 筛选芯片 + state + 传递
let app = fs.readFileSync('src/renderer/app.js', 'utf8');

// 1) state 加 format
if (!app.includes('format:')) {
  app = app.replace(
    "  scanning: false,",
    "  scanning: false,\n  format: '',"
  );
}

// 2) 格式筛选芯片 HTML（插入 sort-select 前）
if (!app.includes('fmt-chips')) {
  app = app.replace(
    '<span class="spacer"></span>',
    `<span class="fmt-chips">
      <span class="fc on" data-fmt="">全部</span>
      <span class="fc" data-fmt="pdf">PDF</span>
      <span class="fc" data-fmt="epub">EPUB</span>
      <span class="fc" data-fmt="mobi">MOBI</span>
      <span class="fc" data-fmt="txt">TXT</span>
    </span>
    <span class="spacer"></span>`
  );
}

// 3) 芯片事件绑定
if (!app.includes('fmt-chips click')) {
  app = app.replace(
    "// ── 详情抽屉 ──",
    `// ── 格式筛选芯片 ──
document.querySelector('.fmt-chips')?.addEventListener('click', (e) => {
  const chip = e.target.closest('.fc');
  if (!chip) return;
  document.querySelectorAll('.fc').forEach(c => c.classList.remove('on'));
  chip.classList.add('on');
  state.format = chip.dataset.fmt;
  refreshAll();
});

// ── 详情抽屉 ──`
  );
}

// 4) listBooks/countBooks 传 format
app = app.replace(
  "api.listBooks({ view: state.view, query: state.query, sort: state.sort, offset: state.offset, limit: state.limit })",
  "api.listBooks({ view: state.view, query: state.query, sort: state.sort, format: state.format, offset: state.offset, limit: state.limit })"
);
app = app.replace(
  "api.countBooks({ view: state.view, query: state.query })",
  "api.countBooks({ view: state.view, query: state.query, format: state.format })"
);
app = app.replace(
  "api.countBooks({ view: state.view, query: '' })",
  "api.countBooks({ view: state.view, query: '', format: state.format })"
);

fs.writeFileSync('src/renderer/app.js', app);
console.log('app.js: format chips wired');

// 5) CSS
let css = fs.readFileSync('src/renderer/styles/app.css', 'utf8');
if (!css.includes('fmt-chips')) {
  css += `
/* ── 格式筛选芯片 ── */
.fmt-chips { display: flex; gap: 6px; }
.fc { padding: 4px 12px; border-radius: 12px; border: 1px solid var(--line-strong, #cbd5e1); font-size: 11px; cursor: pointer; color: var(--ink-muted, #64748b); transition: all var(--dur, 120ms) ease-out; background: var(--surface, #fff); }
.fc:hover { border-color: var(--accent, #3b82f6); color: var(--accent, #3b82f6); }
.fc.on { background: var(--accent, #3b82f6); color: #fff; border-color: var(--accent, #3b82f6); font-weight: 600; }
`;
  fs.writeFileSync('src/renderer/styles/app.css', css);
  console.log('css: fmt-chips added');
}
console.log('format filter done');
