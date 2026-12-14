'use strict';

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs/promises');

const { makeTempWorkspace, makeTestContext, makeEntry } = require('./helpers');
const { buildEpub, buildMobi, buildPdf } = require('./fixtures/builders');

test('Import Pipeline 全链路：新入库/精确重复/同ISBN归并/Review/跳过/损坏一次走通', async () => {
  const ws = await makeTempWorkspace();
  const coversDir = path.join(ws.root, '__covers__');
  try {
    const { importService } = makeTestContext(ws, { coversDir });
    const epubBuf = buildEpub();
    const entries = [
      await makeEntry(ws.root, '三体 - 刘慈欣.epub', epubBuf), // → imported（带封面）
      await makeEntry(ws.root, '三体副本.epub', epubBuf), // → exact_duplicate（同 hash）
      await makeEntry(ws.root, '三体新版.epub', buildEpub({ title: '三体（新版）', isbn: '9787536692930' })), // → same_book attach
      await makeEntry(ws.root, '三体.mobi', buildMobi()), // → likely_same_book → Review
      await makeEntry(ws.root, 'another.pdf', buildPdf()), // → imported
      await makeEntry(ws.root, '损坏.epub', Buffer.concat([Buffer.from('PK\x03\x04'), Buffer.from('乱写的')])), // → ERROR 记录
      await makeEntry(ws.root, 'notes.docx', 'not a book'), // → skipped
    ];

    const report = await importService.importFiles(entries, ws.root);
    assert.deepEqual(
      {
        scanned: report.scanned,
        imported: report.imported,
        duplicates: report.duplicates,
        attached: report.attached,
        review: report.review,
        unchanged: report.unchanged,
        skipped: report.skipped,
      },
      { scanned: 7, imported: 2, duplicates: 1, attached: 1, review: 1, unchanged: 0, skipped: 1 }
    );
    assert.equal(report.errors.length, 1, '损坏文件必须进错误报告且只此一个');
    assert.match(report.errors[0].error, /内容解析失败/, '错误必须带原文（ZIP 解析失败的根因）');

    // 数据库对账：3 本正常书 + 1 本损坏占位书（损坏文件按设计落 ERROR 记录，等待用户修复或移出）
    assert.equal(ws.db.prepare('SELECT COUNT(*) n FROM book').get().n, 4);
    assert.equal(ws.db.prepare('SELECT COUNT(*) n FROM book_file').get().n, 6, '7 个文件减去 1 个不支持的扩展名');

    const dup = ws.db.prepare("SELECT status FROM book_file WHERE filename = '三体副本.epub'").get();
    assert.equal(dup.status, 'DUPLICATE');
    const broken = ws.db.prepare("SELECT status, status_detail FROM book_file WHERE filename = '损坏.epub'").get();
    assert.equal(broken.status, 'ERROR');
    assert.ok(broken.status_detail);

    const sanTi = ws.db.prepare("SELECT id, cover_path FROM book WHERE title = '三体'").get();
    assert.equal(
      ws.db.prepare('SELECT COUNT(*) n FROM book_file WHERE book_id = ? AND status = ?').get(sanTi.id, 'AVAILABLE').n,
      2,
      '原 epub + 同 ISBN 新版必须同归一书'
    );
    assert.ok(sanTi.cover_path && sanTi.cover_path.startsWith(coversDir), 'EPUB 封面必须落盘并回填 cover_path');
    assert.equal(
      (await fs.readdir(coversDir)).length,
      1,
      '封面缓存只应有一份（attach/重复分支不重复存封面）'
    );

    // Review 队列
    const pending = ws.db.prepare('SELECT match_type FROM review_queue WHERE resolved_at IS NULL').all();
    assert.equal(pending.length, 1);
    assert.equal(pending[0].match_type, 'likely_same_book');

    // 来源记账：书名来自 EPUB 文件内元数据（import），而非文件名
    const titleSource = ws.db
      .prepare("SELECT source FROM meta_field_source WHERE entity_id = ? AND field = 'title'")
      .get(sanTi.id);
    assert.equal(titleSource.source, 'import');
  } finally {
    await ws.cleanup();
  }
});

test('幂等（T-11）：同一批文件重复导入 → 全部 unchanged，零新增', async () => {
  const ws = await makeTempWorkspace();
  try {
    const { importService } = makeTestContext(ws);
    const entries = [
      await makeEntry(ws.root, '三体.epub', buildEpub()),
      await makeEntry(ws.root, 'another.pdf', buildPdf()),
      await makeEntry(ws.root, 'notes.docx', 'x'),
    ];
    await importService.importFiles(entries, ws.root);
    const again = await importService.importFiles(entries, ws.root);
    assert.equal(again.imported, 0);
    assert.equal(again.unchanged, 2, '已入库文件必须计 unchanged');
    assert.equal(again.skipped, 1, '不支持格式每次都计 skipped');
    assert.equal(ws.db.prepare('SELECT COUNT(*) n FROM book').get().n, 2, '书数不变');
  } finally {
    await ws.cleanup();
  }
});

test('断点续扫（T-16 前置）：扫描中途断电 → 重扫从未完成批次继续', async () => {
  const ws = await makeTempWorkspace();
  try {
    const root = path.join(ws.root, 'library');
    await fs.mkdir(root, { recursive: true });
    for (let i = 0; i < 10; i++) {
      await fs.writeFile(path.join(root, `book-${String(i).padStart(2, '0')}.txt`), `内容 ${i}`);
    }

    const { importService, scanner } = makeTestContext(ws, { batchSize: 3 });

    // 注入"断电"：第 2 个批次开始时崩溃（此时批次 0 已完成入库）
    const realImport = importService.importFiles.bind(importService);
    let calls = 0;
    const failingImport = async (batch, rootArg) => {
      calls += 1;
      if (calls === 2) throw new Error('模拟断电');
      return realImport(batch, rootArg);
    };
    scanner.importService = { importFiles: failingImport };

    await assert.rejects(scanner.scanRoots([root]), /扫描中断.*模拟断电/);
    const cp1 = ws.db.prepare('SELECT batch_no, status FROM scan_checkpoint WHERE root = ?').get(root);
    assert.equal(cp1.status, 'aborted');
    assert.equal(cp1.batch_no, 1, '已完成批次必须保留在 checkpoint');
    assert.equal(ws.db.prepare('SELECT COUNT(*) n FROM book').get().n, 3, '崩溃前批次的书已在库');

    // 恢复：换回正常导入服务再扫
    scanner.importService = { importFiles: realImport };
    const report = await scanner.scanRoots([root]);
    assert.equal(report.scanned, 7, '只应处理未完成批次的 7 个文件');
    assert.equal(ws.db.prepare('SELECT COUNT(*) n FROM book').get().n, 10, '全部 10 本书入库');
    const cp2 = ws.db.prepare('SELECT batch_no, status FROM scan_checkpoint WHERE root = ?').get(root);
    assert.equal(cp2.status, 'done');
    assert.equal(cp2.batch_no, 4, 'ceil(10/3) = 4 批');
  } finally {
    await ws.cleanup();
  }
});

test('空目录扫描（T-01）：0 发现、0 入库、checkpoint done', async () => {
  const ws = await makeTempWorkspace();
  try {
    const empty = path.join(ws.root, 'empty');
    await fs.mkdir(empty, { recursive: true });
    const { scanner } = makeTestContext(ws);
    const report = await scanner.scanRoots([empty]);
    assert.equal(report.discovered, 0);
    assert.equal(report.imported, 0);
    assert.equal(ws.db.prepare('SELECT COUNT(*) n FROM book').get().n, 0);
    assert.equal(ws.db.prepare('SELECT status FROM scan_checkpoint WHERE root = ?').get(empty).status, 'done');
  } finally {
    await ws.cleanup();
  }
});

test('100 本入库（T-02）：报告条数与 DB 对账一致', async () => {
  const ws = await makeTempWorkspace();
  try {
    const root = path.join(ws.root, 'library');
    await fs.mkdir(root, { recursive: true });
    // 100 个彼此二元组不相似的书名（序号型书名会命中 possible 模糊层——那是产品行为，见报告说明）
    const prefixes = ['红', '橙', '黄', '绿', '青', '蓝', '紫', '黑', '白', '灰'];
    const subjects = ['山', '川', '湖', '海', '云', '星', '空', '原', '林', '岛'];
    for (let i = 0; i < 100; i++) {
      const title = `${prefixes[i % 10]}${subjects[Math.floor(i / 10)]}`;
      await fs.writeFile(path.join(root, `${title}.txt`), `${title} 的内容`);
    }
    const { scanner } = makeTestContext(ws, { batchSize: 20 });
    const report = await scanner.scanRoots([root]);
    assert.equal(report.scanned, 100);
    assert.equal(report.imported, 100);
    assert.equal(ws.db.prepare('SELECT COUNT(*) n FROM book').get().n, 100);
    assert.equal(ws.db.prepare('SELECT COUNT(*) n FROM book_file').get().n, 100);
    assert.equal(report.errors.length, 0);
  } finally {
    await ws.cleanup();
  }
});

test('对账 reconcile：外部删除 → missingOnDisk；新增文件 → missingInDb', async () => {
  const ws = await makeTempWorkspace();
  try {
    const root = path.join(ws.root, 'library');
    await fs.mkdir(root, { recursive: true });
    const { scanner } = makeTestContext(ws);
    await scanner.scanRoots([root, root]); // 同根两次也应幂等推进
    const pdfPath = path.join(root, 'another.pdf');
    await fs.writeFile(pdfPath, buildPdf());
    await fs.writeFile(path.join(root, 'b1.txt'), 'txt1');
    await scanner.scanRoots([root]);

    await fs.unlink(pdfPath);
    await fs.writeFile(path.join(root, 'b2.txt'), 'txt2');

    const diff = await scanner.reconcile([root]);
    assert.deepEqual(diff.missingOnDisk, [pdfPath]);
    assert.deepEqual(diff.missingInDb, [path.join(root, 'b2.txt')]);
  } finally {
    await ws.cleanup();
  }
});

test('T-10 权限不足：读取被拒 → ERROR 记录 + OS 原文回显，扫描继续', async () => {
  const ws = await makeTempWorkspace();
  try {
    const root = path.join(ws.root, 'library');
    await fs.mkdir(root, { recursive: true });
    const deniedPath = path.join(root, '无权限.txt');
    await fs.writeFile(deniedPath, 'secret');
    await fs.writeFile(path.join(root, '正常.txt'), '正常内容');
    const { scanner } = makeTestContext(ws);

    const origOpen = fs.open;
    fs.open = async (p, ...args) => {
      if (String(p).toLowerCase() === deniedPath.toLowerCase()) {
        const err = new Error(`EACCES: permission denied, open '${deniedPath}'`);
        err.code = 'EACCES';
        throw err;
      }
      return origOpen.call(fs, p, ...args);
    };
    let report;
    try {
      report = await scanner.scanRoots([root]);
    } finally {
      fs.open = origOpen;
    }

    const deniedRow = ws.db.prepare('SELECT status, status_detail FROM book_file WHERE filename = ?').get('无权限.txt');
    assert.equal(deniedRow.status, 'ERROR', '权限不足必须落 ERROR 记录');
    assert.match(deniedRow.status_detail, /EACCES.*permission denied/, 'status_detail 必须保留 OS 原文');
    assert.ok(report.errors.some((e) => /EACCES.*permission denied/.test(e.error)), '扫描报告必须回显 OS 原文');
    const okRow = ws.db.prepare("SELECT status FROM book_file WHERE filename = '正常.txt'").get();
    assert.equal(okRow.status, 'AVAILABLE', '单个文件权限失败不得中断其余文件入库');
  } finally {
    await ws.cleanup();
  }
});
