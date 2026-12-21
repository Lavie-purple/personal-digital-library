'use strict';

/**
 * UI 冒烟测试入口（AGENTS 发布门禁）：真起 Electron，在 3 档窗口尺寸下体检
 * ① 11 个展示模式 ② 书架网格 / 书架列表 / 详情抽屉 / 阅读器（TXT·EPUB·PDF·MOBI）
 * ③ 知识视角（作者图谱 + 概念聚合 + 书签笔记）④ 数据视角（KPI + 趋势 + 分布 + 目标 + 月报）
 * ⑤ 阅读排版设置 / 书签侧栏 / 目录筛选（真实交互）。
 * 全部用真实几何断言「没有溢出 / 没有错位 / 没有加载失败」。
 *
 * 为什么不用 jsdom：这些界面依赖真实 clientWidth/Height、ResizeObserver、SVG、flex/grid
 * 与 canvas 排版，模拟环境测不出"窗口缩放后没自适应""卡片挤出右边界"这类缺陷。
 *
 * 运行：npm run smoke:ui   （不并入 npm test，单测仍是纯 Node 的秒级反馈）
 * 退出码：0 全绿 / 1 有失败（可直接进 CI 门禁）
 */

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const TIMEOUT_MS = 240000;

/** 阈值集中在这里：改判定不必碰 Electron 与渲染层 */
const RULES = {
  // 展示视角
  expectedModes: 11,
  minNodes: 6,
  minTextLen: 1,
  maxOverflowX: 2,
  maxOverflowY: 2,
  // 主界面
  minCards: 6,
  minCardW: 60,
  minDrawerW: 240,
  minReaderText: 20,
  minReaderH: 200,
  minBarH: 24,
  // 知识视角（种子：13 位作者 / 5 个概念 + 1 个未打标签分组；书签笔记 2 条）
  minAuthors: 12,
  minConcepts: 5,
  minWorks: 10,
  minAnnCards: 12,
  minKnowledgeText: 100,
  minNoteBooks: 1,
  minAids: 2,
  // 数据视角（种子：5 天会话 → Top5 有 5 行、趋势柱有真实高度）
  expectKpis: 6,
  expectTrendCols: 14,
  minBarRows: 3,
  minTopRows: 5,
  minTrendH: 40,
  expectMonthItems: 4,
  expectMonthLines: 3,
  // 阅读器设置 / 书签侧栏 / 目录筛选（真实交互）
  minAnnItems: 2,
  expectVisibleTocAfterFilter: 1,
};

function seedLibrary(userDataDir, booksDir) {
  const { AppServices } = require('../src/electron/services');
  const { buildEpub, buildPdf, buildMobi } = require('../tests/fixtures/builders');
  // AppServices 启动会打印配置来源，冒烟输出里保留表格更重要，这里静音
  const originalLog = console.log;
  console.log = () => {};
  let services;
  try {
    services = new AppServices({ userDataDir });
  } finally {
    console.log = originalLog;
  }
  const db = services.db;
  const titles = ['群岛手记', '书塔纪年', '等距书房', '星图残卷', '陈列馆名录', '藏书阁志'];
  const statuses = ['UNREAD', 'READING', 'COMPLETED', 'PAUSED'];
  db.prepare('DELETE FROM book').run();
  const ins = db.prepare('INSERT INTO book (title, author, publisher, reading_status, rating) VALUES (?, ?, ?, ?, ?)');
  const tx = db.transaction(() => {
    for (let i = 1; i <= 60; i++) {
      ins.run(`${titles[i % titles.length]} 第${i}卷`, `作者${(i % 13) + 1}`, `出版单位${(i % 7) + 1}`, statuses[i % statuses.length], (i % 5) + 1);
    }
  });
  tx();
  // AUTOINCREMENT 下 DELETE 不会重置序号，外键必须取真实 id
  const bookIds = db.prepare('SELECT id FROM book ORDER BY id LIMIT 12').all().map((r) => r.id);

  // 知识视角要有标注才测得出聚合排版：5 个概念 + 1 条未打标签
  const insAnn = db.prepare(
    'INSERT INTO annotation (book_id, type, content, selected_text, locator, concepts) VALUES (?, ?, ?, ?, ?, ?)'
  );
  const conceptSets = [
    ['方法论', '节奏'], ['方法论'], ['叙事'], ['叙事', '结构'], ['语言'],
    ['方法论', '语言'], ['结构'], ['叙事'], ['节奏'], [],
  ];
  for (let i = 0; i < 12; i += 1) {
    const set = conceptSets[i % conceptSets.length];
    insAnn.run(
      bookIds[i % bookIds.length],
      i % 3 === 0 ? 'note' : 'highlight',
      `第 ${i + 1} 条笔记正文，用于检查知识视角的聚合卡片换行与折叠。`,
      `第 ${i + 1} 条原文引文片段`,
      JSON.stringify({ offset: i * 10 }),
      set.length ? JSON.stringify(set) : null
    );
  }
  // 数据视角要有已结束会话：趋势柱高度、Top5 行数才可断言
  const insSession = db.prepare(
    "INSERT INTO reading_session (book_id, started_at, ended_at, duration_ms) VALUES (?, datetime('now', ?), datetime('now', ?), ?)"
  );
  for (let i = 0; i < 5; i += 1) {
    const offset = `-${i} days`;
    insSession.run(bookIds[i % bookIds.length], offset, offset, (i + 1) * 900000);
  }

  // 四本真文件书：阅读器链路必须有用真实文件才能验（TXT / EPUB / PDF / MOBI 各一）
  fs.mkdirSync(booksDir, { recursive: true });
  const paragraph = '这是用于界面冒烟测试的正文段落，用来确认阅读器能正常排版、换行与滚动。';
  const txt = Array.from({ length: 80 }, (_, i) => `第 ${i + 1} 段：${paragraph}`).join('\n\n');
  const epubChapters = [
    { id: 'ch1', title: '第一章', html: '<html><body><h1>第一章</h1><p>第一章正文，用于验证 EPUB 分节渲染与目录。</p></body></html>' },
    { id: 'ch2', title: '第二章', html: `<html><body><h1>第二章</h1><p>${paragraph.repeat(40)}</p></body></html>` },
    { id: 'ch3', title: '第三章', html: '<html><body><h1>第三章</h1><p>第三章正文。</p></body></html>' },
    { id: 'ch4', title: '第四章', html: '<html><body><h1>第四章</h1><p>第四章正文。</p></body></html>' },
    { id: 'ch5', title: '第五章', html: '<html><body><h1>第五章</h1><p>第五章正文，用于目录筛选。</p></body></html>' },
    { id: 'ch6', title: '第六章', html: '<html><body><h1>第六章</h1><p>第六章正文。</p></body></html>' },
  ];
  const mobiText = Array.from({ length: 40 }, (_, i) => `第 ${i + 1} 段：${paragraph}`).join('\n\n');
  const samples = [
    {
      format: 'txt', title: '文本样书', filename: 'sample.txt',
      data: Buffer.from(txt, 'utf8'),
    },
    {
      format: 'epub', title: 'EPUB 样书', filename: 'sample.epub',
      data: buildEpub({ chapters: epubChapters }),
    },
    {
      format: 'pdf', title: 'PDF 样书', filename: 'sample.pdf',
      data: buildPdf({ title: 'PDF 样书', pages: 2 }),
    },
    {
      format: 'mobi', title: 'MOBI 样书', filename: 'sample.mobi',
      data: buildMobi({ title: 'MOBI 样书', author: '样书作者', text: mobiText }),
    },
  ];
  // 注册为库根：阅读器读文件经 IPC 白名单校验（数据目录 / 库根之内才放行）
  db.prepare("INSERT INTO kv (key, value) VALUES ('library.roots', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .run(JSON.stringify([booksDir]));
  const insBook = db.prepare("INSERT INTO book (title, author, reading_status) VALUES (?, ?, 'READING')");
  const insFile = db.prepare("INSERT INTO book_file (book_id, path, filename, format, size, status) VALUES (?, ?, ?, ?, ?, 'AVAILABLE')");
  const sampleIds = {};
  for (const s of samples) {
    const filePath = path.join(booksDir, s.filename);
    fs.writeFileSync(filePath, s.data);
    const id = Number(insBook.run(s.title, '样书作者').lastInsertRowid);
    insFile.run(id, filePath, s.filename, s.format, s.data.length);
    db.prepare('INSERT INTO reading_progress (book_id) VALUES (?)').run(id);
    sampleIds[s.format] = id;
  }
  // 书签 / 笔记集中入口（阅读器侧栏 + 知识视角分区）需要挂在有真实文件的 EPUB 样书上
  insAnn.run(sampleIds.epub, 'bookmark', null, null, JSON.stringify({ kind: 'epub', sectionIndex: 0, charOffset: 0, ratio: 0 }), null);
  insAnn.run(sampleIds.epub, 'note', '冒烟种子笔记：第二章用来校验书签侧栏与回跳。', '第二章正文', JSON.stringify({ kind: 'epub', sectionIndex: 1, charOffset: 0, ratio: 0 }), JSON.stringify(['结构']));
  db.close();
}

function runElectron(env) {
  const electronPath = require('electron');
  return new Promise((resolve, reject) => {
    const child = spawn(electronPath, ['.'], {
      cwd: ROOT,
      env: { ...env, PDL_UI_SMOKE: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`UI 冒烟超时（${TIMEOUT_MS}ms）`));
    }, TIMEOUT_MS);

    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', () => {
      clearTimeout(timer);
      resolve({ stdout, stderr });
    });
  });
}

function pickPayload(stdout) {
  const line = stdout.split(/\r?\n/).find((l) => l.includes('UI-SMOKE: '));
  if (!line) return null;
  const json = line.slice(line.indexOf('UI-SMOKE: ') + 'UI-SMOKE: '.length).trim();
  if (json.startsWith('RUN-FAILED')) throw new Error(json);
  return JSON.parse(json);
}

// ── 判定 ────────────────────────────────────────────────────────────────────

function checkShowcase(size, rows, failures, out) {
  if (!rows || rows.length !== RULES.expectedModes) {
    failures.push(`${size} 展示：模式数异常 ${rows ? rows.length : 0}（期望 ${RULES.expectedModes}）`);
  }
  for (const r of rows || []) {
    out.push({
      size, suite: '展示', name: r.mode,
      geom: `${r.stageW}x${r.stageH}`,
      keys: `DOM=${r.nodes} 溢X=${r.overflowX} 溢Y=${r.overflowY} 文字=${r.textLen}`,
    });
    if (r.missing) { failures.push(`${size} 展示/${r.mode}：舞台节点缺失`); continue; }
    if (r.failed) failures.push(`${size} 展示/${r.mode}：渲染失败`);
    if (r.nodes < RULES.minNodes) failures.push(`${size} 展示/${r.mode}：DOM 过少 ${r.nodes}`);
    if (r.textLen < RULES.minTextLen) failures.push(`${size} 展示/${r.mode}：内容为空`);
    if (r.overflowX > RULES.maxOverflowX) failures.push(`${size} 展示/${r.mode}：横向溢出 ${r.overflowX}px`);
    if (r.overflowY > RULES.maxOverflowY) failures.push(`${size} 展示/${r.mode}：纵向溢出 ${r.overflowY}px`);
  }
}

function checkLibrary(size, r, failures, out) {
  out.push({
    size, suite: '书架', name: r.mode === 'list' ? '列表' : '网格',
    geom: `${r.minCardW}~${r.maxCardW}px`,
    keys: `卡片=${r.cards} 块=${r.chunks} 溢X=${r.overflowX} 越界=${r.outOfBounds} DOM=${r.nodes}`,
  });
  if (r.missing) { failures.push(`${size} 书架/${r.mode}：容器缺失`); return; }
  if (r.empty) failures.push(`${size} 书架/${r.mode}：显示空态（书库有 63 本）`);
  if (r.cards < RULES.minCards) failures.push(`${size} 书架/${r.mode}：卡片过少 ${r.cards}`);
  if (r.textLen < 1) failures.push(`${size} 书架/${r.mode}：内容为空`);
  if (r.overflowX > RULES.maxOverflowX) failures.push(`${size} 书架/${r.mode}：横向溢出 ${r.overflowX}px`);
  if (r.outOfBounds > 0) failures.push(`${size} 书架/${r.mode}：${r.outOfBounds} 张卡片越出内容区左右边界`);
  if (r.minCardW > 0 && r.minCardW < RULES.minCardW) failures.push(`${size} 书架/${r.mode}：卡片过窄 ${r.minCardW}px`);
}

function checkDetail(size, r, failures, out) {
  out.push({
    size, suite: '详情', name: '抽屉',
    geom: `${r.drawerW}x${r.drawerH}`,
    keys: `文件行=${r.fileRows} 小节=${r.sections} 按钮=${r.actions} 溢X=${r.overflowX}`,
  });
  if (r.missing) { failures.push(`${size} 详情：抽屉未打开${r.reason ? '（' + r.reason + '）' : ''}`); return; }
  if (r.drawerW < RULES.minDrawerW) failures.push(`${size} 详情：抽屉过窄 ${r.drawerW}px`);
  if (!r.inViewportX) failures.push(`${size} 详情：抽屉左右越出视口（left=${r.left} w=${r.drawerW}）`);
  if (r.overflowX > RULES.maxOverflowX) failures.push(`${size} 详情：横向溢出 ${r.overflowX}px`);
  if (r.fileRows < 1) failures.push(`${size} 详情：没有渲染文件行（详情核心信息缺失）`);
  if (r.sections < 2) failures.push(`${size} 详情：分节过少 ${r.sections}`);
}

function checkReader(size, r, failures, out) {
  const fmt = String(r.format || '?').toUpperCase();
  out.push({
    size, suite: '阅读器', name: fmt,
    geom: `${r.contentW}x${r.contentH}`,
    keys: `文字=${r.textLen} 节=${r.sections} 画布=${r.canvas} 溢X=${r.overflowX} 顶栏=${r.barH}`,
  });
  if (r.missing) { failures.push(`${size} 阅读器/${fmt}：未打开${r.reason ? '（' + r.reason + '）' : ''}`); return; }
  if (!r.ready) failures.push(`${size} 阅读器/${fmt}：正文未在超时内就绪`);
  if (r.loading) failures.push(`${size} 阅读器/${fmt}：停在加载占位`);
  if (r.failed) failures.push(`${size} 阅读器/${fmt}：渲染报错`);
  if (r.contentH < RULES.minReaderH) failures.push(`${size} 阅读器/${fmt}：正文区过矮 ${r.contentH}px`);
  if (r.barH < RULES.minBarH) failures.push(`${size} 阅读器/${fmt}：顶栏高度异常 ${r.barH}px`);
  if (r.overflowX > RULES.maxOverflowX) failures.push(`${size} 阅读器/${fmt}：正文横向溢出 ${r.overflowX}px`);
  if (!r.settingsBtn || !r.settingsPanel) failures.push(`${size} 阅读器/${fmt}：缺少阅读设置入口（Aa 按钮 / 面板）`);
  if (r.format === 'epub' && r.tocFilter !== true) failures.push(`${size} 阅读器/EPUB：目录超过 5 章应有筛选框`);
  if (r.format === 'pdf') {
    if (r.canvas < 1) failures.push(`${size} 阅读器/PDF：没有渲染画布`);
    if (!/^\d+\s*\/\s*\d+$/.test(r.pageText || '')) failures.push(`${size} 阅读器/PDF：页码异常「${r.pageText}」`);
  } else if (r.format === 'epub') {
    if (r.sections < 1) failures.push(`${size} 阅读器/EPUB：没有分节`);
    if (r.textLen < RULES.minReaderText) failures.push(`${size} 阅读器/EPUB：正文过短 ${r.textLen}`);
  } else if (r.textLen < RULES.minReaderText) {
    failures.push(`${size} 阅读器/${fmt}：正文过短 ${r.textLen}`);
  }
}

function checkReaderPrefs(size, r, failures, out) {
  out.push({
    size, suite: '设置', name: '排版+书签+目录',
    geom: `字号${r.fontBefore}→${r.fontAfter}px`,
    keys: `翻页=${r.pageModeClass} 目录筛后=${r.tocVisibleAfterFilter} 书签${r.annBefore}→+${r.annAfterAdd - r.annBefore}→${r.annAfterDelete} 溢X=${r.overflowX}`,
  });
  if (r.missing) { failures.push(`${size} 阅读设置：未打开${r.reason ? '（' + r.reason + '）' : ''}`); return; }
  if (!r.panelOpened) failures.push(`${size} 阅读设置：点击 Aa 后面板未显示`);
  if (!r.panelInViewport) failures.push(`${size} 阅读设置：设置面板越出视口`);
  if (r.fontDelta !== 2) failures.push(`${size} 阅读设置：连点两次 A+ 字号应 +2px，实际 ${r.fontBefore}→${r.fontAfter}`);
  if (!r.pageModeClass) failures.push(`${size} 阅读设置：切到翻页模式后正文未进入分栏模式`);
  if (!r.pageScrollable) failures.push(`${size} 阅读设置：翻页模式下正文不可横向翻页（scrollWidth=${r.pageScrollWidth} clientWidth=${r.pageClientWidth}）`);
  if (!r.backToScroll) failures.push(`${size} 阅读设置：切回滚动模式失败`);
  if (r.tocVisibleAfterFilter !== RULES.expectVisibleTocAfterFilter) failures.push(`${size} 阅读设置：目录筛选「第五」后可见 ${r.tocVisibleAfterFilter} 项（期望 ${RULES.expectVisibleTocAfterFilter}）`);
  if (r.annBefore < RULES.minAnnItems) failures.push(`${size} 阅读设置：书签侧栏初始条目 ${r.annBefore}（种子应 ≥${RULES.minAnnItems}）`);
  if (r.annAfterAdd !== r.annBefore + 1) failures.push(`${size} 阅读设置：点「＋书签」后条目应 +1（${r.annBefore}→${r.annAfterAdd}）`);
  if (r.annAfterDelete !== r.annBefore) failures.push(`${size} 阅读设置：删除书签后条目应回到 ${r.annBefore}（实际 ${r.annAfterDelete}）`);
  if (r.overflowX > RULES.maxOverflowX) failures.push(`${size} 阅读设置：设置面板横向溢出 ${r.overflowX}px`);
}

function checkKnowledge(size, r, failures, out) {
  out.push({
    size, suite: '知识', name: '作者+概念+书签',
    geom: `${r.stageW}x${r.stageH}`,
    keys: `作者=${r.authors} 概念=${r.concepts} 著作=${r.works} 标注卡=${r.anns} 书签笔记=${r.aids} 溢X=${r.overflowX} 越界=${r.outOfBounds}`,
  });
  if (r.missing) { failures.push(`${size} 知识视角：未打开${r.reason ? '（' + r.reason + '）' : ''}`); return; }
  if (r.loading) failures.push(`${size} 知识视角：停在加载占位（未在超时内渲染完）`);
  if (r.failed) failures.push(`${size} 知识视角：数据加载失败`);
  if (r.authors < RULES.minAuthors) failures.push(`${size} 知识视角：作者卡片过少 ${r.authors}（种子 13 位）`);
  if (r.concepts < RULES.minConcepts) failures.push(`${size} 知识视角：概念分组过少 ${r.concepts}（种子 5+1）`);
  if (r.works < RULES.minWorks) failures.push(`${size} 知识视角：著作按钮过少 ${r.works}`);
  if (r.anns < RULES.minAnnCards) failures.push(`${size} 知识视角：标注卡过少 ${r.anns}（种子 12 条，多概念会跨组重复渲染）`);
  if (r.textLen < RULES.minKnowledgeText) failures.push(`${size} 知识视角：内容过短 ${r.textLen}`);
  if (r.overflowX > RULES.maxOverflowX) failures.push(`${size} 知识视角：横向溢出 ${r.overflowX}px`);
  if (r.outOfBounds > 0) failures.push(`${size} 知识视角：${r.outOfBounds} 张作者卡片越出舞台左右边界`);
  if (r.maxCardW > r.stageW) failures.push(`${size} 知识视角：单张作者卡片宽 ${r.maxCardW}px 超过舞台 ${r.stageW}px`);
  if (r.noteBooks < RULES.minNoteBooks) failures.push(`${size} 知识视角：书签与笔记分区没有按书分组卡片（${r.noteBooks}）`);
  if (r.aids < RULES.minAids) failures.push(`${size} 知识视角：书签与笔记卡片过少 ${r.aids}（种子 2 条）`);
  if (r.overflowX > RULES.maxOverflowX) failures.push(`${size} 知识视角：书签笔记分区后横向溢出 ${r.overflowX}px`);
}

function checkData(size, r, failures, out) {
  out.push({
    size, suite: '数据', name: 'KPI+趋势+目标+月报',
    geom: `${r.stageW}x${r.stageH}`,
    keys: `KPI=${r.kpis} 柱=${r.trendCols} 条=${r.barRows} Top=${r.topRows} 峰高=${r.maxTrendH} 目标=${r.goal} 月报项=${r.monthItems}/${r.monthLines} 溢X=${r.overflowX} 越界=${r.outOfBounds}`,
  });
  if (r.missing) { failures.push(`${size} 数据视角：未打开${r.reason ? '（' + r.reason + '）' : ''}`); return; }
  if (r.loading) failures.push(`${size} 数据视角：停在加载占位（未在超时内汇总完）`);
  if (r.failed) failures.push(`${size} 数据视角：数据加载失败`);
  if (r.kpis !== RULES.expectKpis) failures.push(`${size} 数据视角：KPI 卡 ${r.kpis} 个（期望 ${RULES.expectKpis}）`);
  if (r.trendCols !== RULES.expectTrendCols) failures.push(`${size} 数据视角：趋势柱 ${r.trendCols} 根（期望 ${RULES.expectTrendCols}）`);
  if (r.barRows < RULES.minBarRows) failures.push(`${size} 数据视角：分布条过少 ${r.barRows}`);
  if (r.topRows < RULES.minTopRows) failures.push(`${size} 数据视角：Top5 只有 ${r.topRows} 行（种子 5 本）`);
  if (r.maxTrendH < RULES.minTrendH) failures.push(`${size} 数据视角：趋势峰高仅 ${r.maxTrendH}px（有会话数据应为实高）`);
  if (r.textLen < 60) failures.push(`${size} 数据视角：内容过短 ${r.textLen}`);
  if (r.overflowX > RULES.maxOverflowX) failures.push(`${size} 数据视角：横向溢出 ${r.overflowX}px`);
  if (r.outOfBounds > 0) failures.push(`${size} 数据视角：${r.outOfBounds} 张卡片越出舞台左右边界`);
  if (!r.goal) failures.push(`${size} 数据视角：缺少今日阅读目标卡片`);
  if (!/%$/.test(r.goalPct || '')) failures.push(`${size} 数据视角：目标完成度文本异常「${r.goalPct}」`);
  if (!r.month) failures.push(`${size} 数据视角：缺少本月报告卡片`);
  if (r.monthItems !== RULES.expectMonthItems) failures.push(`${size} 数据视角：月报数字项 ${r.monthItems}（期望 ${RULES.expectMonthItems}）`);
  if (r.monthLines !== RULES.expectMonthLines) failures.push(`${size} 数据视角：月报明细行 ${r.monthLines}（期望 ${RULES.expectMonthLines}）`);
}

function evaluate(payload) {
  const failures = [];
  const out = [];
  for (const group of payload) {
    checkShowcase(group.size, group.showcase, failures, out);
    for (const r of group.main || []) {
      if (r.suite === 'library') checkLibrary(group.size, r, failures, out);
      else if (r.suite === 'detail') checkDetail(group.size, r, failures, out);
      else if (r.suite === 'reader') checkReader(group.size, r, failures, out);
      else if (r.suite === 'readerPrefs') checkReaderPrefs(group.size, r, failures, out);
      else if (r.suite === 'knowledge') checkKnowledge(group.size, r, failures, out);
      else if (r.suite === 'data') checkData(group.size, r, failures, out);
      else failures.push(`${group.size} 未知场景 ${JSON.stringify(r)}`);
    }
  }
  return { failures, out };
}

function printTable(out) {
  let size = '';
  for (const r of out) {
    if (r.size !== size) {
      size = r.size;
      console.log(`\n── ${size} ${'─'.repeat(46)}`);
    }
    const name = String(r.name || '').padEnd(11);
    console.log(`  ${r.suite.padEnd(4)} ${name} ${String(r.geom).padEnd(12)} ${r.keys}`);
  }
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdl-ui-smoke-'));
  const userDataDir = path.join(tmp, 'userdata');
  const booksDir = path.join(tmp, 'books');
  try {
    console.log('准备合成书库（60 本占位 + TXT/EPUB/PDF 各一本真实文件，不触碰真实库）…');
    seedLibrary(userDataDir, booksDir);

    const { stdout, stderr } = await runElectron({
      ...process.env,
      ELECTRON_RUN_AS_NODE: undefined,
      PDL_USER_DATA_DIR: userDataDir,
    });

    const payload = pickPayload(stdout);
    if (!payload) {
      console.error('未拿到 UI-SMOKE 结果。stdout 尾部：');
      console.error(stdout.split('\n').slice(-15).join('\n'));
      if (stderr) console.error('stderr：' + stderr.split('\n').slice(-10).join('\n'));
      return 1;
    }

    const { failures, out } = evaluate(payload);
    printTable(out);

    const cells = out.length;
    console.log('');
    if (failures.length) {
      console.log(`UI 冒烟：${failures.length} 项未通过（共 ${cells} 格）`);
      for (const f of failures.slice(0, 30)) console.log('  ✗ ' + f);
      console.log('VERDICT: FAILED');
      return 1;
    }
    console.log(`UI 冒烟：${cells} 格全通过（${payload.length} 档尺寸）`);
    console.log('VERDICT: ALL GREEN');
    return 0;
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ }
  }
}

main().then((code) => process.exit(code)).catch((err) => {
  console.error('UI 冒烟运行失败：' + ((err && err.message) || err));
  process.exit(1);
});
