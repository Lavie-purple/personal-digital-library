'use strict';

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const crypto = require('node:crypto');

const { makeTempWorkspace } = require('./helpers');
const LibraryIndexService = require('../src/core/services/library-index.service');
const AnnotationService = require('../src/core/services/annotation.service');
const ReadingProgressService = require('../src/core/services/reading-progress.service');
const FileSystemService = require('../src/core/services/file-system.service');
const { PackageService, PACKAGE_FORMAT, PACKAGE_FORMAT_VERSION } = require('../src/core/services/package.service');
const { CURRENT_SCHEMA_VERSION } = require('../src/core/db/migrations');

const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function makeServices(ws, { roots, coversDir, userDataDir }) {
  const libraryIndex = new LibraryIndexService({ db: ws.db });
  const annotations = new AnnotationService({ db: ws.db });
  const progress = new ReadingProgressService({ db: ws.db });
  const fileSystem = new FileSystemService({ db: ws.db });
  const pkg = new PackageService({
    db: ws.db,
    libraryIndex,
    coversDir,
    getRoots: () => roots,
  });
  return { libraryIndex, annotations, progress, fileSystem, pkg, userDataDir };
}

async function seedLibrary(ws, { filesDir, coversDir }) {
  const svc = makeServices(ws, { roots: [filesDir], coversDir });
  await fsp.mkdir(filesDir, { recursive: true });
  await fsp.mkdir(coversDir, { recursive: true });

  const seedBook = async ({ title, author, isbn, publisher, filename, content, format = 'txt' }) => {
    const filePath = path.join(filesDir, filename);
    await fsp.writeFile(filePath, content);
    const stat = await fsp.stat(filePath);
    const hash = sha(Buffer.from(content));
    const entry = { path: filePath, filename, size: stat.size, mtimeMs: stat.mtimeMs, birthtimeMs: stat.birthtimeMs };
    const { bookId, fileId } = svc.libraryIndex.createBookWithFile({
      fields: {
        title: { value: title, source: 'import' },
        author: { value: author, source: 'import' },
        publisher: { value: publisher, source: 'import' },
        isbn: { value: isbn, source: 'import' },
      },
      entry,
      format,
      hash,
    });
    const coverPath = path.join(coversDir, `book_${bookId}.jpg`);
    await fsp.writeFile(coverPath, Buffer.from(`fake-cover-${title}`));
    ws.db.prepare('UPDATE book SET cover_path = ?, rating = 5, reading_status = ? WHERE id = ?').run(coverPath, 'READING', bookId);
    return { bookId, fileId, path: filePath, hash, content };
  };

  const b1 = await seedBook({
    title: '三体',
    author: '刘慈欣',
    isbn: '9787536692930',
    publisher: '重庆出版社',
    filename: '三体.txt',
    content: '三体全文内容：给岁月以文明。',
  });
  const b2 = await seedBook({
    title: '活着',
    author: '余华',
    isbn: '9787506365437',
    publisher: '作家出版社',
    filename: '活着.txt',
    content: '活着全文内容：人是为活着本身而活着。',
  });

  const catId = svc.libraryIndex.ensureCategory(['科幻', '硬科幻']);
  svc.libraryIndex.assignCategory(b1.bookId, catId);
  svc.libraryIndex.createCategory('空分类');
  svc.libraryIndex.attachTag(b1.bookId, '经典');
  svc.libraryIndex.ensureTag('未用标签');
  const shelfId = svc.libraryIndex.createShelf('我的书架');
  svc.libraryIndex.assignShelf(b1.bookId, shelfId);

  svc.progress.saveProgress(b1.bookId, { fileId: b1.fileId, locator: { kind: 'txt', charOffset: 120 }, progress: 4200 });
  svc.progress.saveProgress(b2.bookId, { fileId: b2.fileId, locator: { kind: 'txt', charOffset: 30 }, progress: 6500 });
  svc.annotations.addAnnotation({
    bookId: b1.bookId,
    fileId: b1.fileId,
    type: 'highlight',
    selectedText: '黑暗森林',
    locator: { kind: 'txt', charOffset: 10 },
    color: '#ffcc00',
  });
  const annId = svc.annotations.addAnnotation({
    bookId: b1.bookId,
    fileId: b1.fileId,
    type: 'note',
    content: '宇宙社会学笔记',
    locator: { kind: 'txt', charOffset: 20 },
  });
  svc.annotations.setConcepts(annId, ['宇宙社会学', '猜疑链']);
  return { ...svc, b1, b2 };
}

test('Library Package 导出：manifest 字段齐全，metadata 模式不携带 files/', async () => {
  const ws = await makeTempWorkspace();
  try {
    const filesDir = path.join(ws.root, 'files');
    const coversDir = path.join(ws.root, 'covers');
    const ctx = await seedLibrary(ws, { filesDir, coversDir });
    const outDir = path.join(ws.root, 'export');
    const r = await ctx.pkg.exportPackage(outDir, { mode: 'metadata' });
    assert.ok(fs.existsSync(r.manifestPath), 'manifest.json 必须生成');
    const manifest = JSON.parse(fs.readFileSync(r.manifestPath, 'utf8'));
    assert.equal(manifest.format, PACKAGE_FORMAT);
    assert.equal(manifest.format_version, PACKAGE_FORMAT_VERSION);
    assert.equal(manifest.schema_version, CURRENT_SCHEMA_VERSION);
    assert.equal(manifest.mode, 'metadata');
    assert.equal(manifest.books.length, 2);
    assert.equal(manifest.files.length, 2);
    assert.equal(manifest.counts.includedFiles, 0);
    assert.ok(manifest.files.every((f) => f.archive_path === null), 'metadata 模式不应携带文件');
    assert.equal(fs.existsSync(path.join(r.dir, 'files')), false, 'metadata 模式不应创建 files/');
    assert.ok(manifest.books.every((b) => b.cover && fs.existsSync(path.join(r.dir, b.cover))), '封面文件必须随包导出');
    assert.deepEqual(manifest.books.find((b) => b.title === '三体').category_path, ['科幻', '硬科幻']);
    assert.deepEqual(manifest.books.find((b) => b.title === '三体').tags, ['经典']);
    assert.ok(manifest.categories.some((c) => JSON.stringify(c.path) === JSON.stringify(['空分类'])));
    assert.ok(manifest.tags.some((t) => t.name === '未用标签'));
    assert.equal(manifest.shelves.find((s) => s.name === '我的书架').book_ids.length, 1);
    assert.equal(manifest.progress.length, 2);
    assert.equal(manifest.annotations.length, 2);
    assert.equal(manifest.notes.length, 1);
    assert.deepEqual(manifest.annotations.find((a) => a.type === 'note').concepts, ['宇宙社会学', '猜疑链']);
  } finally {
    await ws.cleanup();
  }
});

test('Library Package 往返（Metadata Only）：清库后导入恢复书目/分类/标签/书架/进度/标注/封面', async () => {
  const src = await makeTempWorkspace();
  const dst = await makeTempWorkspace();
  try {
    const filesDir = path.join(src.root, 'files');
    const coversDir = path.join(src.root, 'covers');
    const ctx = await seedLibrary(src, { filesDir, coversDir });
    const exported = await ctx.pkg.exportPackage(path.join(src.root, 'export'), { mode: 'metadata' });

    const dstCovers = path.join(dst.root, 'covers');
    const dstSvc = makeServices(dst, { roots: [filesDir], coversDir: dstCovers });
    const r = await dstSvc.pkg.importPackage(exported.dir);
    assert.equal(r.createdBooks, 2);
    assert.equal(r.files, 2);
    assert.equal(r.matchedFiles, 2);
    assert.equal(r.missingFiles, 0);
    assert.equal(r.progress, 2);
    assert.equal(r.annotations, 2);

    const books = dst.db.prepare('SELECT * FROM book ORDER BY id').all();
    assert.equal(books.length, 2);
    const sanTi = books.find((b) => b.title === '三体');
    const huoZhe = books.find((b) => b.title === '活着');
    assert.equal(sanTi.author, '刘慈欣');
    assert.equal(sanTi.isbn, '9787536692930');
    assert.equal(sanTi.publisher, '重庆出版社');
    assert.equal(sanTi.rating, 5);
    assert.equal(sanTi.reading_status, 'READING');
    assert.ok(sanTi.cover_path && fs.existsSync(sanTi.cover_path), '封面必须恢复到 coversDir');

    const sanTiProgress = dst.db.prepare('SELECT * FROM reading_progress WHERE book_id = ?').get(sanTi.id);
    assert.equal(sanTiProgress.progress, 4200);
    assert.deepEqual(JSON.parse(sanTiProgress.position), { kind: 'txt', charOffset: 120 });
    assert.equal(
      dst.db.prepare('SELECT progress FROM reading_progress WHERE book_id = ?').get(huoZhe.id).progress,
      6500
    );

    const anns = dstSvc.annotations.listAnnotations(sanTi.id);
    assert.equal(anns.length, 2);
    const note = anns.find((a) => a.type === 'note');
    assert.equal(note.content, '宇宙社会学笔记');
    assert.deepEqual(note.locator, { kind: 'txt', charOffset: 20 });
    assert.deepEqual(JSON.parse(note.concepts), ['宇宙社会学', '猜疑链']);
    assert.equal(anns.find((a) => a.type === 'highlight').selected_text, '黑暗森林');

    const catRow = dst.db
      .prepare("SELECT c.name AS leaf, p.name AS parent FROM category c JOIN category p ON p.id = c.parent_id WHERE c.name = '硬科幻'")
      .get();
    assert.deepEqual(catRow, { leaf: '硬科幻', parent: '科幻' });
    assert.ok(dst.db.prepare("SELECT id FROM category WHERE name = '空分类'").get(), '空分类也要恢复');
    assert.ok(dst.db.prepare("SELECT id FROM tag WHERE name = '未用标签'").get(), '未用标签也要恢复');
    assert.equal(
      dst.db
        .prepare("SELECT COUNT(*) AS n FROM book_tag bt JOIN tag t ON t.id = bt.tag_id WHERE bt.book_id = ? AND t.name = '经典'")
        .get(sanTi.id).n,
      1
    );
    const shelf = dst.db.prepare("SELECT id FROM shelf WHERE name = '我的书架' AND kind = 'custom'").get();
    assert.ok(shelf);
    assert.ok(dst.db.prepare('SELECT 1 FROM book_shelf WHERE book_id = ? AND shelf_id = ?').get(sanTi.id, shelf.id));
    assert.equal(dst.db.prepare('SELECT COUNT(*) AS n FROM fts_books').get().n, 2, '导入书目必须进 FTS 索引');

    // 二次导入：书目匹配、不重复建书/标注
    const r2 = await dstSvc.pkg.importPackage(exported.dir);
    assert.equal(r2.createdBooks, 0);
    assert.equal(r2.matchedBooks, 2);
    assert.equal(r2.annotations, 0, '重复导入标注必须幂等');
    assert.equal(dst.db.prepare('SELECT COUNT(*) AS n FROM book').get().n, 2);
    assert.equal(dst.db.prepare('SELECT COUNT(*) AS n FROM annotation').get().n, 2);
  } finally {
    await src.cleanup();
    await dst.cleanup();
  }
});

test('Library Package 往返（Library + Files）：原文件丢失时从包内 files/ 还原', async () => {
  const src = await makeTempWorkspace();
  const dst = await makeTempWorkspace();
  try {
    const filesDir = path.join(src.root, 'files');
    const coversDir = path.join(src.root, 'covers');
    const ctx = await seedLibrary(src, { filesDir, coversDir });
    const exported = await ctx.pkg.exportPackage(path.join(src.root, 'export'), { mode: 'full' });
    const manifest = JSON.parse(fs.readFileSync(exported.manifestPath, 'utf8'));
    assert.equal(manifest.mode, 'full');
    assert.equal(manifest.counts.includedFiles, 2);
    assert.ok(manifest.files.every((f) => f.archive_path && fs.existsSync(path.join(exported.dir, f.archive_path))));

    // 模拟换机/原文件丢失：删掉源文件，再用包还原到目标根目录
    await fsp.rm(filesDir, { recursive: true, force: true });
    const restoreRoot = path.join(dst.root, 'restored-root');
    await fsp.mkdir(restoreRoot, { recursive: true });
    const dstCovers = path.join(dst.root, 'covers');
    const dstSvc = makeServices(dst, { roots: [restoreRoot], coversDir: dstCovers });
    const r = await dstSvc.pkg.importPackage(exported.dir);
    assert.equal(r.createdBooks, 2);
    assert.equal(r.files, 2);
    assert.equal(r.matchedFiles, 2);
    assert.equal(r.restoredFiles, 2, '缺失的归档文件必须从 files/ 还原');
    const rows = dst.db.prepare("SELECT path, hash, status FROM book_file ORDER BY id").all();
    assert.equal(rows.length, 2);
    for (const row of rows) {
      assert.equal(row.status, 'AVAILABLE');
      assert.ok(fs.existsSync(row.path), `还原文件必须存在：${row.path}`);
      assert.equal(sha(fs.readFileSync(row.path)), row.hash);
    }
    assert.equal(dst.db.prepare('SELECT COUNT(*) AS n FROM annotation').get().n, 2);
    assert.equal(dst.db.prepare('SELECT COUNT(*) AS n FROM review_queue').get().n, 0);
  } finally {
    await src.cleanup();
    await dst.cleanup();
  }
});

test('Library Package 导入：缺失文件进 Needs Review，重新定位结案并记 journal', async () => {
  const src = await makeTempWorkspace();
  const dst = await makeTempWorkspace();
  try {
    const filesDir = path.join(src.root, 'files');
    const coversDir = path.join(src.root, 'covers');
    const ctx = await seedLibrary(src, { filesDir, coversDir });
    const exported = await ctx.pkg.exportPackage(path.join(src.root, 'export'), { mode: 'metadata' });

    // 只删掉《活着》，metadata 模式无法还原
    await fsp.rm(ctx.b2.path);
    const dstCovers = path.join(dst.root, 'covers');
    const dstSvc = makeServices(dst, { roots: [filesDir], coversDir: dstCovers });
    const r = await dstSvc.pkg.importPackage(exported.dir);
    assert.equal(r.missingFiles, 1);
    assert.equal(r.reviewQueued, 1);
    const missingRow = dst.db.prepare("SELECT * FROM book_file WHERE status = 'MISSING'").get();
    assert.ok(missingRow, '缺失条目必须落 MISSING 而不是静默跳过');
    assert.match(missingRow.status_detail, /未找到对应文件/);
    const pending = dstSvc.libraryIndex.listPendingReviews();
    assert.equal(pending.length, 1);
    assert.equal(pending[0].match_type, 'missing_file');
    assert.equal(pending[0].incoming_file_id, missingRow.id);
    assert.equal(pending[0].existing_title, '活着');
    assert.equal(pending[0].incoming_title, null);

    // 缺失项不支持合并，忽略后仍保持 MISSING
    assert.throws(() => dstSvc.libraryIndex.resolveReview(pending[0].id, 'merged'), /不支持合并/);

    // 重新定位：内容不一致必须拒绝且保持 MISSING
    const wrongFile = path.join(filesDir, 'wrong.txt');
    await fsp.writeFile(wrongFile, 'wrong content');
    await assert.rejects(() => dstSvc.fileSystem.relink(missingRow.id, wrongFile), /hash 不匹配/);
    assert.equal(dst.db.prepare('SELECT status FROM book_file WHERE id = ?').get(missingRow.id).status, 'MISSING');

    // 重新定位到正确内容：AVAILABLE + 路径更新 + journal + review 自动结案
    const rightFile = path.join(filesDir, '活着-重命名.txt');
    await fsp.writeFile(rightFile, ctx.b2.content);
    const rel = await dstSvc.fileSystem.relink(missingRow.id, rightFile);
    assert.equal(rel.to, rightFile);
    const after = dst.db.prepare('SELECT path, filename, status, status_detail FROM book_file WHERE id = ?').get(missingRow.id);
    assert.equal(after.path, rightFile);
    assert.equal(after.filename, '活着-重命名.txt');
    assert.equal(after.status, 'AVAILABLE');
    assert.equal(after.status_detail, null);
    assert.equal(dstSvc.libraryIndex.listPendingReviews().length, 0, '重新定位后 review 必须结案');
    const resolved = dst.db.prepare('SELECT resolution FROM review_queue WHERE id = ?').get(pending[0].id);
    assert.equal(resolved.resolution, 'relinked');
    const journal = dst.db.prepare('SELECT action, result, path_to FROM operation_journal ORDER BY id DESC LIMIT 1').get();
    assert.deepEqual({ action: journal.action, result: journal.result, path_to: journal.path_to }, {
      action: 'relink',
      result: 'OK',
      path_to: rightFile,
    });
    assert.equal(
      dst.db.prepare('SELECT COUNT(*) AS n FROM annotation').get().n,
      2,
      '文件重连后标注仍完整'
    );
  } finally {
    await src.cleanup();
    await dst.cleanup();
  }
});

test('Library Package 导入校验：非包目录/格式不符/版本过高/路径穿越均被拒绝或忽略', async () => {
  const ws = await makeTempWorkspace();
  try {
    const filesDir = path.join(ws.root, 'files');
    await fsp.mkdir(filesDir, { recursive: true });
    const svc = makeServices(ws, { roots: [filesDir], coversDir: path.join(ws.root, 'covers') });
    const bogus = path.join(ws.root, 'bogus');
    await fsp.mkdir(bogus, { recursive: true });
    await assert.rejects(() => svc.pkg.importPackage(bogus), /manifest\.json/);

    await fsp.writeFile(path.join(bogus, 'manifest.json'), '{not json');
    await assert.rejects(() => svc.pkg.importPackage(bogus), /解析失败/);

    const baseManifest = { format: PACKAGE_FORMAT, format_version: PACKAGE_FORMAT_VERSION, schema_version: CURRENT_SCHEMA_VERSION, books: [] };
    await fsp.writeFile(path.join(bogus, 'manifest.json'), JSON.stringify({ ...baseManifest, format: 'something-else' }));
    await assert.rejects(() => svc.pkg.importPackage(bogus), /不是有效的 Library Package/);

    await fsp.writeFile(path.join(bogus, 'manifest.json'), JSON.stringify({ ...baseManifest, schema_version: CURRENT_SCHEMA_VERSION + 1 }));
    await assert.rejects(() => svc.pkg.importPackage(bogus), /schema_version/);

    await fsp.writeFile(path.join(bogus, 'manifest.json'), JSON.stringify({ ...baseManifest, format_version: PACKAGE_FORMAT_VERSION + 1 }));
    await assert.rejects(() => svc.pkg.importPackage(bogus), /格式版本/);

    // 路径穿越：archive_path 指向包外必须被 safeResolve 拒绝，不会写出包外文件
    const outside = path.join(ws.root, 'evil.txt');
    await fsp.writeFile(outside, 'evil');
    const evilManifest = {
      ...baseManifest,
      books: [{ id: 1, title: '恶意包', author: 'x' }],
      files: [
        {
          id: 1,
          book_id: 1,
          path: path.join(filesDir, 'evil.txt'),
          filename: 'evil.txt',
          format: 'txt',
          hash: sha(Buffer.from('evil')),
          archive_path: '../evil.txt',
        },
      ],
    };
    await fsp.writeFile(path.join(bogus, 'manifest.json'), JSON.stringify(evilManifest));
    const r = await svc.pkg.importPackage(bogus);
    assert.equal(r.missingFiles, 1, '包外引用不得被当作归档文件读取');
    assert.equal(ws.db.prepare("SELECT status FROM book_file WHERE filename = 'evil.txt'").get().status, 'MISSING');
  } finally {
    await ws.cleanup();
  }
});

test('Library Package 导入安全：未登记库根时拒绝还原文件，manifest 路径不得写到包外', async () => {
  const src = await makeTempWorkspace();
  const dst = await makeTempWorkspace();
  const dstNoRoots = await makeTempWorkspace();
  try {
    const filesDir = path.join(src.root, 'files');
    const coversDir = path.join(src.root, 'covers');
    const ctx = await seedLibrary(src, { filesDir, coversDir });
    const exported = await ctx.pkg.exportPackage(path.join(src.root, 'export'), { mode: 'full' });
    await fsp.rm(filesDir, { recursive: true, force: true });

    // 负向控制 1：空库根 + 恶意绝对路径 → 必须拒绝导入，且包外目标文件不得出现
    const manifestPath = path.join(exported.dir, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const outside = path.join(dstNoRoots.root, 'outside', 'pwned.txt');
    const evilManifest = {
      ...manifest,
      files: manifest.files.map((f, i) => (i === 0 ? { ...f, path: outside } : f)),
    };
    await fsp.writeFile(manifestPath, JSON.stringify(evilManifest));
    const emptySvc = makeServices(dstNoRoots, { roots: [], coversDir: path.join(dstNoRoots.root, 'covers') });
    await assert.rejects(() => emptySvc.pkg.importPackage(exported.dir), /库根/);
    assert.equal(fs.existsSync(outside), false, '没有库根时不得向 manifest 指定的任意路径写文件');

    // 负向控制 2：有库根但 manifest 路径在库根外 → 文件必须还原到库根内，绝不写包外
    await fsp.writeFile(manifestPath, JSON.stringify(evilManifest));
    const restoreRoot = path.join(dst.root, 'restored-root');
    await fsp.mkdir(restoreRoot, { recursive: true });
    const fixedSvc = makeServices(dst, { roots: [restoreRoot], coversDir: path.join(dst.root, 'covers') });
    const r = await fixedSvc.pkg.importPackage(exported.dir);
    assert.equal(r.restoredFiles, 2);
    assert.equal(fs.existsSync(outside), false, '库根外的 manifest 路径不得被当作还原目标');
    const restored = dst.db.prepare("SELECT path FROM book_file WHERE status = 'AVAILABLE' ORDER BY id").all();
    assert.equal(restored.length, 2);
    for (const row of restored) {
      assert.ok(path.resolve(row.path).toLowerCase().startsWith(path.resolve(restoreRoot).toLowerCase() + path.sep), `还原文件必须落在库根内：${row.path}`);
    }
  } finally {
    await src.cleanup();
    await dst.cleanup();
    await dstNoRoots.cleanup();
  }
});
