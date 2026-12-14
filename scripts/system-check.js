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
const crypto = require('node:crypto');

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
  let targetA = null;
  let targetB = null;
  let ext = null;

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
    check('fts_fulltext 索引行直接 MATCH 命中', ftsDirect > 0, `${ftsDirect} 行`);
    const miss = services.search.search('不存在的检索词ZZZ', { limit: 10 });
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
    const progressBook = services.db.prepare("SELECT id FROM book WHERE title = '系统检查书目003'").get();
    services.readingProgress.saveProgress(progressBook.id, {
      fileId: null,
      locator: { kind: 'epub', sectionIndex: 0, charOffset: 0 },
      progress: 5500,
    });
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

    // ── I. Library Package 导出/导入（SPEC §20 / §23-7 两种模式各一遍）──
    console.log('── I. Library Package 导出 / 导入 ──');
    const pkgDir = path.join(tmp, 'pkg-export');
    fs.mkdirSync(pkgDir, { recursive: true });
    const srcBooks = services.db.prepare('SELECT COUNT(*) n FROM book').get().n;
    const srcAnns = services.db.prepare('SELECT COUNT(*) n FROM annotation').get().n;
    const srcXml = services.db.prepare("SELECT COUNT(*) n FROM book_file WHERE status != 'DUPLICATE'").get().n;
    const metaPkg = await services.packageService.exportPackage(pkgDir, { mode: 'metadata' });
    const metaManifest = JSON.parse(fs.readFileSync(metaPkg.manifestPath, 'utf8'));
    check(
      'Package 导出（metadata）manifest 完整且不携带 files/',
      metaManifest.format === 'pdl-library-package' &&
        metaManifest.mode === 'metadata' &&
        metaManifest.books.length === srcBooks &&
        metaManifest.counts.includedFiles === 0 &&
        !fs.existsSync(path.join(metaPkg.dir, 'files')),
      `books=${metaManifest.books.length} files=${metaManifest.files.length}`
    );
    const fullPkg = await services.packageService.exportPackage(pkgDir, { mode: 'full' });
    const fullManifest = JSON.parse(fs.readFileSync(fullPkg.manifestPath, 'utf8'));
    check(
      'Package 导出（full）携带 files/ 全部可用文件',
      fullManifest.mode === 'full' &&
        fullManifest.counts.includedFiles > 0 &&
        fullManifest.files.filter((f) => f.archive_path).length === fullManifest.counts.includedFiles &&
        fs.existsSync(path.join(fullPkg.dir, 'files')),
      `含包内文件 ${fullManifest.counts.includedFiles}`
    );

    // Metadata Only 导入到全新库（原文件仍在库根，按 hash+path 匹配）
    targetA = new AppServices({ userDataDir: path.join(tmp, 'userdata-pkg-a') });
    await targetA.addRoot(fileRoot);
    const impA = await targetA.packageService.importPackage(metaPkg.dir);
    const aBooks = targetA.db.prepare('SELECT COUNT(*) n FROM book').get().n;
    const aAnns = targetA.db.prepare('SELECT COUNT(*) n FROM annotation').get().n;
    const aProgress = targetA.db
      .prepare("SELECT progress FROM reading_progress rp JOIN book b ON b.id = rp.book_id WHERE b.title = '系统检查书目003'")
      .get();
    check(
      'Package 导入（Metadata Only）恢复书目/标注/进度',
      impA.createdBooks === srcBooks && aBooks === srcBooks && aAnns === srcAnns && aProgress && aProgress.progress === 5500 && impA.missingFiles === 0,
      `书 ${aBooks} / 标注 ${aAnns} / 进度 ${aProgress ? aProgress.progress : 'null'} / 文件 ${impA.matchedFiles}`
    );

    // Library + Files 导入到全新库：先删掉一个源文件，证明从包内 files/ 还原
    const victim = services.db
      .prepare("SELECT id, path, hash FROM book_file WHERE status = 'AVAILABLE' AND format = 'txt' ORDER BY id LIMIT 1")
      .get();
    fs.rmSync(victim.path, { force: true });
    targetB = new AppServices({ userDataDir: path.join(tmp, 'userdata-pkg-b') });
    await targetB.addRoot(fileRoot);
    const impB = await targetB.packageService.importPackage(fullPkg.dir);
    const restored = targetB.db.prepare('SELECT path, status, hash FROM book_file WHERE hash = ?').get(victim.hash);
    const restoredOk =
      impB.restoredFiles >= 1 &&
      restored &&
      restored.status === 'AVAILABLE' &&
      fs.existsSync(restored.path) &&
      crypto.createHash('sha256').update(fs.readFileSync(restored.path)).digest('hex') === victim.hash;
    check(
      'Package 导入（Library + Files）从包内还原缺失文件',
      restoredOk && impB.createdBooks === srcBooks && targetB.db.prepare('SELECT COUNT(*) n FROM annotation').get().n === srcAnns,
      `还原 ${impB.restoredFiles} / 新建书 ${impB.createdBooks}`
    );

    // ── J. 外部变动 T-06/T-07/T-08/T-09（独立临时库，不干扰主样例）──
    console.log('── J. 外部变动（改名/移动/删除/缺失）──');
    const extA = path.join(tmp, 'extA');
    const extB = path.join(tmp, 'extB');
    fs.mkdirSync(extA, { recursive: true });
    fs.mkdirSync(extB, { recursive: true });
    ext = new AppServices({ userDataDir: path.join(tmp, 'userdata-ext') });
    await ext.addRoot(extA);
    await ext.addRoot(extB);
    const extRenameSrc = path.join(extA, '改名前.txt');
    const extMoveSrc = path.join(extA, '跨根移动.txt');
    const extDeleteSrc = path.join(extA, '待删除.txt');
    fs.writeFileSync(extRenameSrc, 'EXT-RENAME 内容 A');
    fs.writeFileSync(extMoveSrc, 'EXT-MOVE 内容 B');
    fs.writeFileSync(extDeleteSrc, 'EXT-DELETE 内容 C');
    await ext.scanner.scanRoots([extA, extB]);

    // T-08 外部重命名：路径自动更新 + journal
    const renameRow = ext.db.prepare('SELECT id, path FROM book_file WHERE path = ?').get(extRenameSrc);
    const extRenamed = path.join(extA, '改名后.txt');
    fs.renameSync(extRenameSrc, extRenamed);
    const rRename = await ext.scanner.reconcileChanges([extA, extB]);
    const renamedRow = ext.db.prepare('SELECT path, filename, status FROM book_file WHERE id = ?').get(renameRow.id);
    const renameJournal = ext.db.prepare("SELECT action, result, path_from, path_to FROM operation_journal WHERE action = 'external_rename' ORDER BY id DESC LIMIT 1").get();
    check(
      'T-08 外部重命名：路径自动更新 + journal',
      rRename.reconnected === 1 &&
        renamedRow.path === extRenamed &&
        renamedRow.filename === '改名后.txt' &&
        renamedRow.status === 'AVAILABLE' &&
        renameJournal && renameJournal.result === 'OK' && renameJournal.path_from === extRenameSrc && renameJournal.path_to === extRenamed,
      `reconnected=${rRename.reconnected}`
    );

    // T-06 跨库根移动：先 MISSING 再 MOVED 待确认 → 一键重连
    const moveRow = ext.db.prepare('SELECT id, book_id, path FROM book_file WHERE path = ?').get(extMoveSrc);
    const extMoved = path.join(extB, '跨根移动.txt');
    fs.rmSync(extMoveSrc, { force: true });
    fs.writeFileSync(extMoved, 'EXT-MOVE 内容 B');
    const rMove1 = await ext.scanner.reconcileChanges([extA, extB]);
    const afterMove1 = ext.db.prepare('SELECT status, status_detail FROM book_file WHERE id = ?').get(moveRow.id);
    const rMove2 = await ext.scanner.reconcileChanges([extA, extB]);
    const afterMove2 = ext.db.prepare('SELECT status FROM book_file WHERE id = ?').get(moveRow.id);
    const moveReview = ext.db.prepare("SELECT id, detail FROM review_queue WHERE match_type = 'missing_file' AND existing_book_id = ? AND resolved_at IS NULL ORDER BY id DESC LIMIT 1").get(moveRow.book_id);
    const moveDetail = moveReview ? JSON.parse(moveReview.detail || '{}') : {};
    check(
      'T-06 跨根移动：MISSING → MOVED + 候选重连入口',
      (rMove1.missing === 1 || afterMove1.status === 'MOVED') &&
        afterMove1.status !== 'AVAILABLE' &&
        afterMove2.status === 'MOVED' &&
        moveDetail.reason === 'moved' && Array.isArray(moveDetail.candidates) && moveDetail.candidates.includes(extMoved),
      `step1=${afterMove1.status} step2=${afterMove2.status} candidates=${(moveDetail.candidates || []).length}`
    );
    await ext.fileSystem.relink(moveRow.id, extMoved);
    const afterRelink = ext.db.prepare('SELECT path, status FROM book_file WHERE id = ?').get(moveRow.id);
    const relinkedReview = ext.db.prepare("SELECT resolution FROM review_queue WHERE match_type = 'missing_file' AND existing_book_id = ? ORDER BY id DESC LIMIT 1").get(moveRow.book_id);
    const relinkJournal = ext.db.prepare("SELECT action, path_to FROM operation_journal WHERE action = 'relink' AND path_to = ? ORDER BY id DESC LIMIT 1").get(extMoved);
    check(
      'T-06 一键重连：路径更新 AVAILABLE + 审核单已清',
      afterRelink.status === 'AVAILABLE' && afterRelink.path === extMoved && relinkedReview && relinkedReview.resolution === 'relinked' && relinkJournal && relinkJournal.action === 'relink',
      `${afterRelink.status} / review=${relinkedReview ? relinkedReview.resolution : 'null'}`
    );

    // T-07 / T-09 外部删除与路径不存在：MISSING 明示 + 修复入口；文件恢复后自动重连
    const delRow = ext.db.prepare('SELECT id, path, book_id FROM book_file WHERE path = ?').get(extDeleteSrc);
    fs.rmSync(extDeleteSrc, { force: true });
    const rDel = await ext.scanner.reconcileChanges([extA, extB]);
    const afterDel = ext.db.prepare('SELECT status, status_detail FROM book_file WHERE id = ?').get(delRow.id);
    const delReview = ext.db.prepare("SELECT id, detail FROM review_queue WHERE match_type = 'missing_file' AND existing_book_id = ? AND resolved_at IS NULL ORDER BY id DESC LIMIT 1").get(delRow.book_id);
    const healthAfterDel = ext.health();
    check(
      'T-07/T-09 外部删除：MISSING 明示 + 修复入口 + health 计数',
      afterDel.status === 'MISSING' &&
        /原路径不存在|不存在/.test(afterDel.status_detail || '') &&
        delReview &&
        JSON.parse(delReview.detail || '{}').reason === 'missing' &&
        healthAfterDel.missing >= 1,
      `status=${afterDel.status} missing=${healthAfterDel.missing}`
    );
    const rescan = await ext.scanner.scanRoots([extA, extB]);
    const rescanFiles = ext.db.prepare('SELECT COUNT(*) n FROM book_file WHERE book_id = ?').get(delRow.book_id).n;
    check('T-07 缺失后重扫不产生重复文件记录', rescanFiles === 1, `scan.imported=${rescan.imported} files=${rescanFiles}`);
    fs.writeFileSync(extDeleteSrc, 'EXT-DELETE 内容 C');
    const rRestore = await ext.scanner.reconcileChanges([extA, extB]);
    const afterRestore = ext.db.prepare('SELECT status FROM book_file WHERE id = ?').get(delRow.id);
    const restoreReview = ext.db.prepare('SELECT resolution FROM review_queue WHERE id = ?').get(delReview.id);
    const restoreJournal = ext.db.prepare("SELECT action FROM operation_journal WHERE action = 'external_restore' ORDER BY id DESC LIMIT 1").get();
    check(
      'T-07 文件恢复原位：自动回 AVAILABLE + 审核单 relinked + journal',
      rRestore.reconnected >= 1 && afterRestore.status === 'AVAILABLE' && restoreReview && restoreReview.resolution === 'relinked' && restoreJournal && restoreJournal.action === 'external_restore',
      `reconnected=${rRestore.reconnected}`
    );

    // ── K. T-15 进度保存失败重试队列（渲染层纯模块 + 关闭失败回传）──
    console.log('── K. 进度保存失败重试（T-15）──');
    const retrySrc = fs.readFileSync(path.join(__dirname, '../src/renderer/progress-retry.js'), 'utf8');
    const retryMod = await import('data:text/javascript;base64,' + Buffer.from(retrySrc, 'utf8').toString('base64'));
    const mem = new Map();
    const fakeStorage = { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)) };
    const queued = retryMod.enqueueRetry(fakeStorage, {
      bookId: 42, format: 'epub', payload: { ratio: 0.37, sectionIndex: 1 }, error: new Error('IPC 保存超时'), at: 1700000000000,
    });
    const readBack = retryMod.getRetry(fakeStorage, 42);
    check(
      'T-15 保存失败入本地重试队列并可读回',
      queued.attempts === 1 && readBack && readBack.payload.sectionIndex === 1 && /保存超时/.test(readBack.lastError) &&
        retryMod.describePayload(readBack.payload).includes('第 2 节'),
      `queue=${retryMod.readQueue(fakeStorage).length} desc=${retryMod.describePayload(readBack.payload)}`
    );
    retryMod.clearRetry(fakeStorage, 42);
    check('T-15 下次打开提示后可清除队列项', retryMod.getRetry(fakeStorage, 42) === null, '');
    const extTxtRow = ext.db.prepare('SELECT book_id FROM book_file WHERE path = ?').get(extRenamed);
    const openedExt = await ext.openReader(extTxtRow.book_id);
    ext.readingProgress.saveProgress = () => { throw new Error('磁盘只读 EROFS'); };
    let closeErr = '';
    try {
      await ext.closeReader(openedExt.handle, { sessionId: openedExt.sessionId, payload: { ratio: 0.55 } });
    } catch (err) {
      closeErr = err.message || String(err);
    }
    check('T-15 关闭前保存失败必须回传错误（渲染层据此入队）', /关闭前保存阅读进度失败/.test(closeErr) && /磁盘只读 EROFS/.test(closeErr), closeErr.slice(0, 80));

    // ── L. §22 矩阵剩余项：T-10 权限不足 / T-14 元数据服务失败 / T-16 批量移动中途失败 ──
    console.log('── L. 测试矩阵：权限/元数据降级/批量部分失败 ──');
    const deniedPath = path.join(extA, '权限拒绝.txt');
    fs.writeFileSync(deniedPath, 'DENIED-CONTENT');
    fs.writeFileSync(path.join(extA, '权限测试正常.txt'), 'OK-CONTENT');
    const realOpen = fsp.open;
    fsp.open = async (p, ...args) => {
      if (String(p).toLowerCase() === deniedPath.toLowerCase()) {
        const err = new Error(`EACCES: permission denied, open '${deniedPath}'`);
        err.code = 'EACCES';
        throw err;
      }
      return realOpen.call(fsp, p, ...args);
    };
    let t10Report;
    try {
      t10Report = await ext.scanner.scanRoots([extA, extB]);
    } finally {
      fsp.open = realOpen;
    }
    const t10Row = ext.db.prepare('SELECT status, status_detail FROM book_file WHERE path = ?').get(deniedPath);
    check(
      'T-10 权限不足：ERROR 记录 + OS 原文回显，扫描继续',
      t10Row && t10Row.status === 'ERROR' && /EACCES.*permission denied/.test(t10Row.status_detail || '') &&
        t10Report.errors.some((e) => /EACCES.*permission denied/.test(e.error || '')),
      t10Row ? t10Row.status : '无记录'
    );

    const aiBook = ext.db.prepare("SELECT id, author, publisher, description FROM book WHERE author IS NULL OR author = '' ORDER BY id LIMIT 1").get();
    let aiAttempt = 0;
    ext.metadataAi.getConfig = () => ({ aiApiKey: 'syscheck-temp-key', aiModel: 'syscheck-model', aiApiBase: 'https://fake.local' });
    ext.metadataAi.fetchImpl = async () => {
      aiAttempt += 1;
      if (aiAttempt === 1) return { ok: false, status: 503, text: async () => '{"error":"upstream unavailable"}' };
      return { ok: true, json: async () => ({ choices: [{ message: { content: '{"author":"重试作者","description":"重试简介"}' } }] }) };
    };
    let aiErr = '';
    try { await ext.metadataAi.completeBook(aiBook.id); } catch (err) { aiErr = err.message || String(err); }
    const aiAfterFail = ext.db.prepare('SELECT author, description FROM book WHERE id = ?').get(aiBook.id);
    const aiRetry = await ext.metadataAi.completeBook(aiBook.id);
    const aiAfterRetry = ext.db.prepare('SELECT author, description FROM book WHERE id = ?').get(aiBook.id);
    check(
      'T-14 元数据服务失败：降级不覆盖 + 服务端原文回显 + 可重试',
      /503.*upstream unavailable/.test(aiErr) &&
        aiAfterFail.author === aiBook.author && aiAfterFail.description === aiBook.description &&
        aiRetry.updated.includes('author') && aiAfterRetry.author === '重试作者',
      `attempts=${aiAttempt} updated=${aiRetry.updated.join(',')}`
    );

    const orgRoot = path.join(tmp, 'ext-organized');
    fs.mkdirSync(orgRoot, { recursive: true });
    const orgPlan = ext.organizer.plan(orgRoot, '{Author}/{Title}');
    const realMoveTo = ext.fileSystem.moveTo.bind(ext.fileSystem);
    let orgCalls = 0;
    ext.fileSystem.moveTo = async (fileId, dir, name) => {
      orgCalls += 1;
      if (orgCalls === 2) throw new Error('EBUSY: resource busy or locked，目标被占用');
      return realMoveTo(fileId, dir, name);
    };
    const orgPartial = await ext.organizer.apply(orgPlan);
    ext.fileSystem.moveTo = realMoveTo;
    const orgPlan2 = ext.organizer.plan(orgRoot, '{Author}/{Title}');
    const orgRetry = await ext.organizer.apply(orgPlan2);
    const orgRows = ext.db.prepare("SELECT path FROM book_file WHERE status = 'AVAILABLE'").all();
    const orgDiskOk = orgRows.every((r) => fs.existsSync(r.path));
    check(
      'T-16 批量移动中途失败：部分成功报告 + 可重试 + DB/磁盘一致',
      orgPartial.failed === 1 && orgPartial.moved >= 1 &&
        orgPartial.errors.some((e) => /EBUSY.*目标被占用/.test(e)) &&
        orgPartial.moved + orgRetry.moved === orgPlan.counts.moves &&
        orgRetry.failed === 0 && orgDiskOk,
      `partial moved=${orgPartial.moved} failed=${orgPartial.failed} / retry moved=${orgRetry.moved}`
    );

    // ── M. SPEC §11 Watcher 增量对账（只处理变动路径，不重扫全库）──
    console.log('── M. Watcher 增量对账（SPEC §11）──');
    const watchNew = path.join(extA, 'watch-new.txt');
    fs.writeFileSync(watchNew, 'WATCH-IMPORT-CONTENT');
    const wAdd = await ext.scanner.syncChangedPaths([extA, extB], [watchNew]);
    const wRow = ext.db.prepare('SELECT id, path, status FROM book_file WHERE path = ?').get(watchNew);
    check('Watcher 新增文件：仅按变动路径增量导入', wAdd.imported === 1 && wRow && wRow.status === 'AVAILABLE', `imported=${wAdd.imported}`);

    const watchRenamed = path.join(extA, 'watch-renamed.txt');
    fs.renameSync(watchNew, watchRenamed);
    const wRename = await ext.scanner.syncChangedPaths([extA, extB], [watchNew, watchRenamed]);
    const wAfterRename = ext.db.prepare('SELECT path, status FROM book_file WHERE id = ?').get(wRow.id);
    const wJournal = ext.db.prepare('SELECT action FROM operation_journal ORDER BY id DESC LIMIT 1').get();
    check(
      'Watcher 外部重命名：同根唯一 hash 自动重连 + journal',
      wRename.reconnected === 1 && wAfterRename.path === watchRenamed && wAfterRename.status === 'AVAILABLE' && wJournal.action === 'external_rename',
      `reconnected=${wRename.reconnected} journal=${wJournal.action}`
    );

    fs.unlinkSync(watchRenamed);
    const wDelete = await ext.scanner.syncChangedPaths([extA, extB], [watchRenamed]);
    const wAfterDel = ext.db.prepare('SELECT status, status_detail FROM book_file WHERE id = ?').get(wRow.id);
    const wReview = ext.db.prepare("SELECT detail FROM review_queue WHERE incoming_file_id = ? AND match_type = 'missing_file' AND resolved_at IS NULL").get(wRow.id);
    check(
      'Watcher 外部删除：MISSING 明示 + 缺失审核入队',
      wDelete.missing === 1 && wAfterDel.status === 'MISSING' && /原路径不存在/.test(wAfterDel.status_detail || '') && wReview && JSON.parse(wReview.detail).expectedPath === watchRenamed,
      `missing=${wDelete.missing}`
    );

    const watchPending = path.join(extA, 'watch-pending.txt');
    fs.writeFileSync(watchPending, 'WATCH-PENDING-CONTENT');
    const wPending = await ext.scanner.syncChangedPaths([extA, extB], [watchPending], { allowNewImport: false });
    check(
      'Watcher 自动导入关闭：新文件计 pendingImport 且不入库',
      wPending.pendingImport === 1 && !ext.db.prepare('SELECT 1 FROM book_file WHERE path = ?').get(watchPending),
      `pendingImport=${wPending.pendingImport}`
    );
  } finally {
    for (const extra of [targetA, targetB, ext]) {
      if (extra) {
        try { extra.db.close(); } catch { /* 已关闭 */ }
      }
    }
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
