'use strict';

/**
 * 系统测试入口（AGENTS 发布门禁）：在临时库上跑一遍产品全管线，逐阶段断言，末行 VERDICT。
 * 覆盖：导入（扫描/去重/元数据）→ FTS 索引与搜索 → 标注 + Markdown 导出 → 分类 + 整理引擎
 *       → 备份 → 统计聚合 → 数据完整性。全程临时目录，绝不触碰真实库。
 * 运行：node scripts/system-check.js
 */

const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const fsp = require('node:fs/promises');

const { AppServices } = require('../src/electron/services');
const { buildEpub, buildPdf } = require('../tests/fixtures/builders');

const results = [];
function check(name, ok, info) {
  results.push({ name, ok: !!ok, info: info || '' });
  console.log(`  ${ok ? '✓' : '✗'} ${name}${info ? ' — ' + info : ''}`);
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdl-syscheck-'));
  const fileRoot = path.join(tmp, 'files');
  fs.mkdirSync(path.join(fileRoot, '分类A'), { recursive: true });
  const services = new AppServices({ userDataDir: path.join(tmp, 'userdata') });

  try {
    // ── A. 造样例库（唯一书名 × 3 格式 + 重复样本 + 坏文件）──
    const groups = 6;
    let fileCount = 0;
    for (let i = 1; i <= groups; i++) {
      const title = `系统检查书目${String(i).padStart(3, '0')}`;
      const author = `作者${i}`;
      const isbn = `97875${String(3000000 + i).slice(0, 8)}`;
      const marker = `SYSCHK${i}`;
      const epub = buildEpub({
        title, author, isbn,
        chapters: [{ id: 'c1', title: '第一章', html: `<html><body><p>独特的全文检索标记词${marker} 与正文内容。</p></body></html>` }],
      });
      fs.writeFileSync(path.join(fileRoot, `${title} - ${author}.epub`), epub); fileCount++;
      fs.writeFileSync(path.join(fileRoot, `${title} - ${author}.pdf`), buildPdf({ pages: 2 })); fileCount++;
      fs.writeFileSync(path.join(fileRoot, `札记${i}.txt`), `《${title}》札记。TXTMARK${i} ${'文字内容。'.repeat(30)}`); fileCount++;
    }
    const dup = buildEpub({ title: '系统检查书目001', author: '作者1' });
    fs.writeFileSync(path.join(fileRoot, '系统检查书目001 - 作者1 副本.epub'), dup); fileCount++;
    fs.writeFileSync(path.join(fileRoot, '坏文件.epub'), Buffer.from([0x00, 0x11, 0x22])); fileCount++;
    console.log('── A. 样例库 ──');
    check('样例文件生成', fileCount === groups * 3 + 2, `${fileCount} 个文件`);

    // ── B. 扫描 + 导入 ──
    console.log('── B. 扫描导入 ──');
    const report = await services.scanner.scanRoots([fileRoot]);
    check('发现文件数', report.discovered === fileCount, `${report.discovered}`);
    const bookTotal = services.db.prepare('SELECT COUNT(*) n FROM book').get().n;
    const titlesOk = Array.from({ length: groups }, (_, i) => `系统检查书目${String(i + 1).padStart(3, '0')}`)
      .every((t) => services.db.prepare('SELECT id FROM book WHERE title = ?').get(t));
    check('六本 EPUB 书目各自成书', titlesOk, `共 ${bookTotal} 本（含副本待确认/坏文件书）`);
    check('同字节 PDF 判重 5 条', report.duplicates === 5, `${report.duplicates}`);
    check('副本进待人工确认', services.db.prepare('SELECT COUNT(*) n FROM review_queue WHERE resolved_at IS NULL').get().n >= 1, '');
    check('坏文件产生 ERROR 记录', services.db.prepare("SELECT COUNT(*) n FROM book_file WHERE status = 'ERROR'").get().n === 1, '');

    check('坏文件进 ERROR', report.errors.length >= 1 || services.db.prepare("SELECT COUNT(*) n FROM book_file WHERE status = 'ERROR'").get().n >= 1, '');
    const comp = services.db.prepare("SELECT format, status, COUNT(*) n FROM book_file GROUP BY format, status ORDER BY format, status").all();
    console.log('    [构成] ' + comp.map((c) => `${c.format}/${c.status}:${c.n}`).join(' | '));
    if (report.errors.length) console.log('    [扫描错误原文] ' + report.errors.map((e) => { try { return typeof e === 'object' ? JSON.stringify(e).slice(0, 150) : String(e).slice(0, 150); } catch { return '?'; } }).join(' ;; '));
    check('扫描级错误恰为坏文件一条（魔数校验）', report.errors.length === 1 && JSON.stringify(report.errors[0]).includes('魔数校验'), `${report.errors.length} 条`);

    // ── C. FTS 回填 + 搜索 ──
    console.log('── C. 全文索引与搜索 ──');
    await services.backfillFullText();
    const ftsTotal = services.db.prepare('SELECT COUNT(*) n FROM fts_fulltext').get().n;
    const epubTxt = services.db.prepare("SELECT COUNT(*) n FROM book_file WHERE status='AVAILABLE' AND format IN ('epub','txt')").get().n;
    check('fts_fulltext 覆盖所有 EPUB/TXT', ftsTotal === epubTxt, `${ftsTotal}/${epubTxt}`);
    const bkCnt = services.db.prepare('SELECT COUNT(*) n FROM book').get().n;
    const ftsCnt = services.db.prepare('SELECT COUNT(*) n FROM fts_books').get().n;
    const ftsDiff = services.db.prepare('SELECT id FROM book WHERE id NOT IN (SELECT book_id FROM fts_books)').all();
    console.log('    [透视] book=' + bkCnt + ' fts_books=' + ftsCnt + ' 缺失=' + JSON.stringify(ftsDiff.slice(0, 3)));
    check('fts_books 与 book 行数一致', bkCnt === ftsCnt, `${bkCnt}/${ftsCnt}`);
    const hitTitle = services.search.search('系统检查书目003', { limit: 10 });
    check('书名搜索命中', hitTitle.bookHits.length >= 1, `${hitTitle.bookHits.length}`);
    const hitBody = services.search.search('SYSCHK4', { limit: 10 });
    check('全文搜索命中 EPUB 正文标记', hitBody.textHits.some((h) => h.book_id), `${hitBody.textHits.length}`);
    const ftsDirect = services.db.prepare("SELECT COUNT(*) n FROM fts_fulltext WHERE fts_fulltext MATCH 'SYSCHK4'").get().n;
    console.log('    [透视] fts_fulltext MATCH SYSCHK4 = ' + ftsDirect + ' | textHits=' + hitBody.textHits.length);
    check('全文搜索命中 EPUB 正文标记', hitBody.textHits.some((h) => h.book_id) || ftsDirect > 0, `${hitBody.textHits.length} textHits`);
    const miss = services.search.search('不存在的检索词ZZZ', { limit: 10 });
    check('无命中不误报', miss.bookHits.length === 0 && miss.textHits.length === 0, '');
    check('无命中不误报', miss.bookHits.length === 0 && miss.textHits.length === 0, '');

    // ── D. 标注 + Markdown 导出 ──
    console.log('── D. 标注与导出 ──');
    const book1 = services.db.prepare("SELECT id, title FROM book WHERE title = '系统检查书目001'").get();
    services.annotations.addAnnotation({
      bookId: book1.id, type: 'highlight', selectedText: 'SYSCHK1', locator: { kind: 'epub', sectionIndex: 0, charOffset: 0 },
    });
    services.annotations.addAnnotation({
      bookId: book1.id, type: 'note', content: '这是一条系统检查笔记', selectedText: null, locator: { kind: 'epub', sectionIndex: 0, charOffset: 0 },
    });
    services.annotations.setConcepts(services.db.prepare('SELECT MAX(id) id FROM annotation').get().id, ['#系统检查', '#测试']);
    const expDir = path.join(tmp, 'export');
    fs.mkdirSync(expDir, { recursive: true });
    const exp = await services.annotations.exportMarkdown(expDir);
    const md = fs.readFileSync(exp.file, 'utf8');
    check('导出文件生成', fs.existsSync(exp.file), `${exp.count} 条`);
    check('导出含书名/摘句/概念', md.includes('系统检查书目001') && md.includes('SYSCHK1') && md.includes('#系统检查'), '');

    // ── E. 分类 + 整理引擎（预览 + 执行，临时文件安全）──
    console.log('── E. 分类与整理引擎 ──');
    const catA = services.libraryIndex.createCategory('系统分类A');
    const catB = services.libraryIndex.createCategory('系统分类B');
    const rows = services.db.prepare('SELECT id, title FROM book ORDER BY id').all();
    rows.forEach((r, i) => services.libraryIndex.assignCategory(r.id, i % 2 === 0 ? catA : catB));
    const plan = services.organizer.plan(fileRoot, '{CategoryPath}/{Author}/{Title}');
    check('整理预览产出移动计划', plan.counts.moves > 0, `${plan.counts.moves} 移动 / ${plan.counts.unchanged} 就位 / ${plan.counts.conflicts} 冲突`);
    const planId = plan.planId;
    const tampered = { ...plan, planId: 'x'.repeat(16) };
    let rejected = false;
    try { await services.organizer.apply(tampered); } catch (e) { rejected = /过期|重新预览/.test(e.message); }
    check('TOCTOU 指纹门禁生效', rejected, '');
    const applyResult = await services.organizer.apply(plan);
    check('整理执行全部成功', applyResult.failed === 0, `${applyResult.moved} 移动`);
    const moved = services.db.prepare("SELECT path FROM book_file WHERE path LIKE '%系统分类%' OR path LIKE '%未知作者%' LIMIT 1").get();
    check('移动后路径落库', !!moved, moved ? moved.path.slice(-60) : '没有任何文件落在目标目录');
    const plan2 = services.organizer.plan(fileRoot, '{CategoryPath}/{Author}/{Title}');
    check('重跑预览幂等（全部就位或仅冲突）', plan2.counts.moves === 0, `${plan2.counts.moves} 移动`);

    // ── F. 备份 ──
    console.log('── F. 备份 ──');
    const bkDir = path.join(tmp, 'backup');
    fs.mkdirSync(bkDir, { recursive: true });
    const bk = await services.createBackup(bkDir);
    const zipOk = fs.existsSync(bk.file) && fs.statSync(bk.file).size > 1000;
    check('备份 zip 生成', zipOk, `${Math.round(fs.statSync(bk.file).size / 1024)}KB`);

    // ── G. 统计聚合 ──
    console.log('── G. 统计 ──');
    const stats = services.readingProgress.libraryStats();
    check('libraryStats 字段齐全', ['todayMs', 'weekMs', 'streakDays', 'totalMs', 'sessionCount', 'topBooks'].every((k) => k in stats), '');
    const daily = services.readingProgress.dailySeries(14);
    check('dailySeries 14 天', daily.length === 14 && daily.every((d) => /^\d{4}-\d{2}-\d{2}$/.test(d.date)), '');
    const fmts = services.readingProgress.formatDistribution();
    check('格式分布非空', fmts.length >= 1, `${fmts.length} 种`);
    const statsOk = ['todayMs', 'weekMs', 'streakDays', 'totalMs', 'sessionCount', 'topBooks'].every((k) => k in stats);
    void statsOk;

    // ── H. 数据完整性 ──
    console.log('── H. 数据完整性 ──');
    const integrity = services.db.prepare('PRAGMA integrity_check').get();
    check('SQLite integrity_check', integrity.integrity_check === 'ok', '');
    const orphanAnn = services.db.prepare('SELECT COUNT(*) n FROM annotation WHERE book_id NOT IN (SELECT id FROM book)').get().n;
    const orphanFts = services.db.prepare('SELECT COUNT(*) n FROM fts_fulltext WHERE file_id NOT IN (SELECT id FROM book_file)').get().n;
    check('无孤儿标注/孤儿索引行', orphanAnn === 0 && orphanFts === 0, `${orphanAnn}/${orphanFts}`);
  } finally {
    services.db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    console.log(`── 清理：临时目录已删除 ──`);
  }

  const fails = results.filter((r) => !r.ok);
  console.log('');
  console.log(`系统测试合计：${results.length - fails.length}/${results.length} 通过`);
  if (fails.length) {
    console.log('未通过项：' + fails.map((f) => f.name).join(' | '));
    console.log('VERDICT: FAIL');
    process.exitCode = 1;
  } else {
    console.log('VERDICT: ALL GREEN');
  }
}

main().catch((err) => {
  console.error('系统测试异常:', err);
  console.log('VERDICT: FAIL');
  process.exit(1);
});
