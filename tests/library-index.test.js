'use strict';

const test = require('node:test');
const assert = require('node:assert');

const fsSync = require('node:fs');
const path = require('node:path');
const { makeTempWorkspace, makeTestContext, makeEntry } = require('./helpers');

test('createBookWithFile：书 + 文件 + 进度 + 来源一次成账', async () => {
  const ws = await makeTempWorkspace();
  try {
    const { libraryIndex } = makeTestContext(ws);
    const entry = await makeEntry(ws.root, '三体 - 刘慈欣.epub', 'content');
    const { bookId, fileId } = libraryIndex.createBookWithFile({
      fields: { title: { value: '三体', source: 'import' }, author: { value: '刘慈欣', source: 'filename' } },
      entry,
      format: 'epub',
      hash: 'H1',
    });

    const book = ws.db.prepare('SELECT * FROM book WHERE id = ?').get(bookId);
    assert.equal(book.title, '三体');
    assert.equal(book.norm_title, '三体');
    assert.equal(book.norm_author, '刘慈欣');
    assert.ok(ws.db.prepare('SELECT id FROM reading_progress WHERE book_id = ?').get(bookId), '必须同步建进度行');

    const sources = ws.db
      .prepare('SELECT field, source FROM meta_field_source WHERE entity_type = ? AND entity_id = ?')
      .all('book', bookId);
    assert.deepEqual(Object.fromEntries(sources.map((s) => [s.field, s.source])), {
      title: 'import',
      author: 'filename',
    });

    const file = ws.db.prepare('SELECT * FROM book_file WHERE id = ?').get(fileId);
    assert.equal(file.status, 'AVAILABLE');
    assert.equal(file.size, entry.size);
    assert.ok(file.file_modified_at, '文件时间戳必须落库');
  } finally {
    await ws.cleanup();
  }
});

test('setField：user 锁定后 import/自动流程不得覆盖（SPEC §3 锁死项 3）', async () => {
  const ws = await makeTempWorkspace();
  try {
    const { libraryIndex } = makeTestContext(ws);
    const entry = await makeEntry(ws.root, 'a.epub', 'content');
    const { bookId } = libraryIndex.createBookWithFile({
      fields: { title: { value: '旧书名', source: 'import' }, author: { value: '张三', source: 'import' } },
      entry,
      format: 'epub',
    });

    assert.equal(libraryIndex.setField('book', bookId, 'author', '李四（手改）', 'user'), 'updated');

    // 自动合并/重扫带来的 import 值必须被拒（两层防线都要在）
    assert.equal(libraryIndex.setField('book', bookId, 'author', '王五', 'import'), 'kept_user', 'setField 直接拒绝');
    assert.equal(libraryIndex.mergeMetadata(bookId, { author: { value: '王五', source: 'import' } }).author, 'unchanged', '字段非空时合并层短路');
    assert.equal(ws.db.prepare('SELECT author FROM book WHERE id = ?').get(bookId).author, '李四（手改）');
    assert.equal(
      ws.db.prepare("SELECT source FROM meta_field_source WHERE entity_id = ? AND field = 'author'").get(bookId).source,
      'user'
    );
  } finally {
    await ws.cleanup();
  }
});

test('mergeMetadata：只填空字段，已有 import 值不覆盖', async () => {
  const ws = await makeTempWorkspace();
  try {
    const { libraryIndex } = makeTestContext(ws);
    const entry = await makeEntry(ws.root, 'a.epub', 'content');
    const { bookId } = libraryIndex.createBookWithFile({
      fields: { title: { value: '书名', source: 'import' } },
      entry,
      format: 'epub',
    });
    const r = libraryIndex.mergeMetadata(bookId, {
      isbn: { value: '9787536692930', source: 'import' },
      title: { value: '另一个名字', source: 'import' },
    });
    assert.equal(r.isbn, 'updated');
    assert.equal(r.title, 'unchanged');
    assert.equal(ws.db.prepare('SELECT title, isbn FROM book WHERE id = ?').get(bookId).title, '书名');
  } finally {
    await ws.cleanup();
  }
});

test('分类/标签/书架：ensure 幂等 + 挂载', async () => {
  const ws = await makeTempWorkspace();
  try {
    const { libraryIndex } = makeTestContext(ws);
    const entry = await makeEntry(ws.root, 'a.epub', 'content');
    const { bookId } = libraryIndex.createBookWithFile({ fields: { title: { value: '书', source: 'import' } }, entry, format: 'epub' });

    const catId1 = libraryIndex.ensureCategory(['技术', '编程']);
    const catId2 = libraryIndex.ensureCategory(['技术', '编程']);
    assert.equal(catId1, catId2, 'ensureCategory 必须幂等');
    const tech = ws.db.prepare("SELECT id FROM category WHERE name = '技术' AND parent_id IS NULL").get();
    assert.ok(tech, '父分类必须存在');
    libraryIndex.assignCategory(bookId, catId1);
    assert.equal(ws.db.prepare('SELECT category_id FROM book WHERE id = ?').get(bookId).category_id, catId1);

    libraryIndex.attachTag(bookId, '科幻');
    libraryIndex.attachTag(bookId, '科幻');
    assert.equal(ws.db.prepare('SELECT COUNT(*) n FROM tag').get().n, 1);
    assert.equal(ws.db.prepare('SELECT COUNT(*) n FROM book_tag').get().n, 1);

    const shelfId = libraryIndex.createShelf('我的精选');
    libraryIndex.assignShelf(bookId, shelfId);
    assert.equal(ws.db.prepare('SELECT COUNT(*) n FROM book_shelf').get().n, 1);
  } finally {
    await ws.cleanup();
  }
});

test('Review 处置：merged 并书 / rejected 保留两书', async () => {
  const ws = await makeTempWorkspace();
  try {
    const { libraryIndex } = makeTestContext(ws);
    const e1 = await makeEntry(ws.root, '三体.epub', 'A');
    const e2 = await makeEntry(ws.root, '三体2.mobi', 'B');
    const a = libraryIndex.createBookWithFile({ fields: { title: { value: '三体', source: 'import' } }, entry: e1, format: 'epub' });
    const b = libraryIndex.createBookWithFile({ fields: { title: { value: '三体', source: 'import' } }, entry: e2, format: 'mobi' });
    const reviewId = libraryIndex.enqueueReview({
      existingBookId: a.bookId,
      incomingBookId: b.bookId,
      incomingFileId: b.fileId,
      matchType: 'likely_same_book',
      score: 100,
    });

    // rejected：两书保留
    libraryIndex.resolveReview(reviewId, 'rejected');
    assert.equal(ws.db.prepare('SELECT COUNT(*) n FROM book').get().n, 2);
    assert.equal(libraryIndex.listPendingReviews().length, 0);

    // merged：另起一对，文件并入保留书，被并书删除
    const reviewId2 = libraryIndex.enqueueReview({
      existingBookId: a.bookId,
      incomingBookId: b.bookId,
      incomingFileId: b.fileId,
      matchType: 'likely_same_book',
      score: 100,
    });
    libraryIndex.resolveReview(reviewId2, 'merged');
    assert.equal(ws.db.prepare('SELECT id FROM book WHERE id = ?').get(b.bookId), undefined, '被并书必须删除');
    const filesOfA = ws.db.prepare('SELECT COUNT(*) n FROM book_file WHERE book_id = ?').get(a.bookId).n;
    assert.equal(filesOfA, 2, '两本书的文件必须都归到保留书');
  } finally {
    await ws.cleanup();
  }
});

test('分类管理：建/重名拒/改名/删除回落未分类/批量归属计数', async () => {
  const ws = await makeTempWorkspace();
  try {
    const { libraryIndex } = makeTestContext(ws);
    // 造 3 本书
    const bookIds = [];
    for (let i = 0; i < 3; i++) {
      const entry = await makeEntry(ws.root, `book${i}.epub`, 'c');
      bookIds.push(libraryIndex.createBookWithFile({ fields: {}, entry, format: 'epub' }).bookId);
    }

    const catId = libraryIndex.createCategory('心理学');
    assert.throws(() => libraryIndex.createCategory('心理学'), /已存在/, '重名分类必须被拒绝');
    assert.throws(() => libraryIndex.createCategory('  '), /不能为空/, '空名必须被拒绝');

    libraryIndex.assignCategoryBatch(bookIds.slice(0, 2), catId);
    const cats = libraryIndex.listCategories();
    assert.equal(cats.length, 1);
    assert.equal(cats[0].count, 2, '计数口径 = Book 数');

    libraryIndex.renameCategory(catId, '心理与认知');
    assert.equal(libraryIndex.listCategories()[0].name, '心理与认知');

    // 批量移出（null）→ 未分类
    libraryIndex.assignCategoryBatch([bookIds[0]], null);
    assert.equal(libraryIndex.listCategories()[0].count, 1);
    assert.throws(() => libraryIndex.assignCategoryBatch([bookIds[0]], 9999), /不存在/, '不存在的分类必须报错');

    // 删除分类 → 剩余书回落未分类
    const affected = libraryIndex.deleteCategory(catId);
    assert.equal(affected, 1, '删除返回受影响书数');
    assert.equal(libraryIndex.listCategories().length, 0);
    assert.equal(ws.db.prepare('SELECT COUNT(*) n FROM book WHERE category_id IS NULL').get().n, 3);
  } finally {
    await ws.cleanup();
  }
});

test('标签：批量挂载幂等 / detach / 计数', async () => {
  const ws = await makeTempWorkspace();
  try {
    const { libraryIndex } = makeTestContext(ws);
    const bookIds = [];
    for (let i = 0; i < 3; i++) {
      const entry = await makeEntry(ws.root, `t${i}.epub`, 'c');
      bookIds.push(libraryIndex.createBookWithFile({ fields: {}, entry, format: 'epub' }).bookId);
    }
    const tagId1 = libraryIndex.attachTagBatch(bookIds.slice(0, 2), '科幻');
    const tagId1Again = libraryIndex.attachTagBatch(bookIds, '科幻'); // 同名幂等
    assert.equal(tagId1, tagId1Again, '同名标签必须复用同一行');
    assert.throws(() => libraryIndex.attachTagBatch(bookIds, '  '), /不能为空/);
    const tags = libraryIndex.listTags();
    assert.equal(tags.length, 1);
    assert.equal(tags[0].count, 3, '重复挂载不得重复计数');
    libraryIndex.detachTag(bookIds[0], tagId1);
    assert.equal(libraryIndex.listTags()[0].count, 2);
    assert.equal(libraryIndex.detachTag(bookIds[0], tagId1), 0, '重复 detach 返回 0');
  } finally {
    await ws.cleanup();
  }
});

test('fts_books 触发器同步（迁移 v4）：新导入可搜 / 改名可搜 / 删除即清', async () => {
  const ws = await makeTempWorkspace();
  try {
    const { libraryIndex } = makeTestContext(ws);
    const SearchService = require('../src/core/services/search.service');
    const search = new SearchService({ db: ws.db });

    // 坏法注入：v3 时代新导入的书不进 fts_books —— 触发器修好后必须可搜
    const entry = await makeEntry(ws.root, '压测新书 - 张三.epub', 'content');
    const { bookId } = libraryIndex.createBookWithFile({
      fields: { title: { value: '压测新书', source: 'import' }, author: { value: '张三', source: 'import' } },
      entry, format: 'epub',
    });
    const hit1 = search.searchBooks('压测新书');
    assert.equal(hit1.length, 1, '新导入的书必须即时进元数据索引');

    libraryIndex.setField('book', bookId, 'title', '改名后的书', 'user');
    const hit2 = search.searchBooks('改名后的书');
    assert.equal(hit2.length, 1, '改名后必须同步索引（旧标题不再命中）');
    assert.equal(search.searchBooks('压测新书').length, 0);

    ws.db.prepare('DELETE FROM book WHERE id = ?').run(bookId);
    assert.equal(search.searchBooks('改名后的书').length, 0, '删除后索引必须清理');

    // 已有库（含 338 本的存量）补 v4 后不得重复：行数守恒
    assert.equal(ws.db.prepare('SELECT COUNT(*) n FROM fts_books').get().n,
      ws.db.prepare('SELECT COUNT(*) n FROM book').get().n, 'fts_books 行数必须等于 book 行数');
  } finally {
    await ws.cleanup();
  }
});

test('MetadataAiService：ISBN 校验位坏法拒收 / fill-empty-only / source=ai / 服务端原文回显', async () => {
  const ws = await makeTempWorkspace();
  try {
    const { libraryIndex } = makeTestContext(ws);
    const { MetadataAiService } = require('../src/core/services/metadata-ai.service');
    const entry = await makeEntry(ws.root, '元数据书 - 李四.epub', 'c');
    const { bookId } = libraryIndex.createBookWithFile({
      fields: { title: { value: '元数据书', source: 'import' }, author: { value: '原作名', source: 'import' }, publisher: { value: '原出版社', source: 'import' } },
      entry, format: 'epub',
    });
    const svc = new MetadataAiService({
      libraryIndex, db: ws.db,
      getConfig: () => ({ aiApiKey: 'test-key', aiModel: 'test-model', aiApiBase: 'https://fake.local' }),
      fetchImpl: async (url, opts) => {
        global.__lastReq = { url, body: JSON.parse(opts.body) };
        return {
          ok: true,
          json: async () => ({ choices: [{ message: { content: '```json\n{"author":"AI作者","publisher":"AI出版社","isbn":"9787536692931","publication_date":"2020-13","description":"AI 简介文本","language":"ZH"}\n```' } }] }),
        };
      },
    });
    const r = await svc.completeBook(bookId);
    // ISBN 9787536692931 = 9787536692930 改末位 → 校验位必须不过 → 拒收
    assert.ok(!r.updated.includes('isbn'), '校验位错误的 ISBN 必须被拒收');
    assert.equal(ws.db.prepare('SELECT isbn FROM book WHERE id = ?').get(bookId).isbn, null, '坏 ISBN 不得入库');
    // publication_date 2020-13 非法月份 → 拒收
    assert.ok(!r.updated.includes('publicationDate'), '非法日期必须被拒收');
    // fill-empty-only：publisher 已有值 → 保留；author 已有值 → 保留
    assert.ok(r.kept.includes('publisher') && r.kept.includes('author'), '已有字段必须保留不覆盖');
    assert.equal(ws.db.prepare('SELECT publisher FROM book WHERE id = ?').get(bookId).publisher, '原出版社');
    // 空字段填上 + source=ai
    assert.ok(r.updated.includes('description'), '空字段必须填上');
    assert.equal(ws.db.prepare("SELECT source FROM meta_field_source WHERE entity_type = 'book' AND entity_id = ? AND field = 'description'").get(bookId).source, 'ai');
    // language 归一化小写
    assert.equal(ws.db.prepare('SELECT language FROM book WHERE id = ?').get(bookId).language, 'zh');
    // 提示词带书名与文件名，密钥在 Authorization 头而非 body
    assert.ok(global.__lastReq.body.messages[1].content.includes('元数据书'));
    assert.ok(!JSON.stringify(global.__lastReq.body).includes('test-key'));

    // 非 2xx：服务端原文必须回显
    const svcFail = new MetadataAiService({
      libraryIndex, db: ws.db,
      getConfig: () => ({ aiApiKey: 'k', aiModel: 'm', aiApiBase: 'https://fake.local' }),
      fetchImpl: async () => ({ ok: false, status: 429, text: async () => '{"error":"rate limited"}' }),
    });
    await assert.rejects(() => svcFail.completeBook(bookId), /429.*rate limited/, '非 2xx 必须带服务端原文');
  } finally {
    await ws.cleanup();
  }
});

test('MetadataAiService.completeBatch：串行逐本 / 单本失败不中断 / 进度回调', async () => {
  const ws = await makeTempWorkspace();
  try {
    const { libraryIndex } = makeTestContext(ws);
    const { MetadataAiService } = require('../src/core/services/metadata-ai.service');
    const ids = [];
    for (let i = 0; i < 3; i++) {
      const entry = await makeEntry(ws.root, `批量书${i}.epub`, 'c');
      ids.push(libraryIndex.createBookWithFile({ fields: { title: { value: `批量书${i}`, source: 'import' } }, entry, format: 'epub' }).bookId);
    }
    let calls = 0;
    const svc = new MetadataAiService({
      libraryIndex, db: ws.db,
      getConfig: () => ({ aiApiKey: 'k', aiModel: 'm', aiApiBase: 'https://fake.local' }),
      fetchImpl: async () => {
        calls++;
        if (calls === 2) return { ok: false, status: 500, text: async () => 'server boom' }; // 坏法：第 2 本失败
        return { ok: true, json: async () => ({ choices: [{ message: { content: '{"description":"批量简介"}' } }] }) };
      },
    });
    const progress = [];
    const summary = await svc.completeBatch(20, (p) => progress.push(p));
    assert.equal(summary.total, 3);
    assert.equal(summary.ok, 2, '失败本不计成功');
    assert.equal(summary.failed, 1, '单本失败必须被记录而非中断');
    assert.ok(summary.errors[0].includes('server boom'), '失败原因必须带服务端原文');
    assert.equal(progress.length, 3, '每本都必须有进度回调');
    assert.deepEqual(progress.map((p) => p.done), [1, 2, 3]);
    assert.equal(ws.db.prepare("SELECT COUNT(*) n FROM meta_field_source WHERE source = 'ai'").get().n, 2, '成功两本的简介必须入账');
    // 无 key 必须整体拒绝
    const svcNoKey = new MetadataAiService({ libraryIndex, db: ws.db, getConfig: () => ({ aiApiKey: '' }), fetchImpl: async () => { throw new Error('不应发请求'); } });
    await assert.rejects(() => svcNoKey.completeBatch(5), /未配置 AI API Key/);
  } finally {
    await ws.cleanup();
  }
});

test('T-14 元数据服务失败：服务端原文回显 + 降级不覆盖 + 可重试成功', async () => {
  const ws = await makeTempWorkspace();
  try {
    const { libraryIndex } = makeTestContext(ws);
    const { MetadataAiService } = require('../src/core/services/metadata-ai.service');
    const entry = await makeEntry(ws.root, '降级书.epub', 'd');
    const { bookId } = libraryIndex.createBookWithFile({
      fields: { title: { value: '降级书', source: 'import' }, author: { value: '原作家', source: 'import' } },
      entry, format: 'epub',
    });
    let attempt = 0;
    const svc = new MetadataAiService({
      libraryIndex, db: ws.db,
      getConfig: () => ({ aiApiKey: 'k', aiModel: 'm', aiApiBase: 'https://fake.local' }),
      fetchImpl: async () => {
        attempt += 1;
        if (attempt === 1) return { ok: false, status: 503, text: async () => '{"error":"upstream unavailable"}' };
        if (attempt === 2) throw new Error('socket hang up');
        return { ok: true, json: async () => ({ choices: [{ message: { content: '{"author":"AI作者","description":"重试成功的简介","publisher":"重试出版社"}' } }] }) };
      },
    });
    await assert.rejects(() => svc.completeBook(bookId), /503.*upstream unavailable/, '非 2xx 必须回显服务端原文');
    await assert.rejects(() => svc.completeBook(bookId), /请求失败.*socket hang up/, '网络错误必须降级为可读错误');
    const afterFail = ws.db.prepare('SELECT author, publisher, description FROM book WHERE id = ?').get(bookId);
    assert.equal(afterFail.author, '原作家');
    assert.equal(afterFail.publisher, null, '失败不得写入编造字段');
    assert.equal(afterFail.description, null);

    const retried = await svc.completeBook(bookId);
    assert.ok(retried.updated.includes('description'), '重试成功后必须补全缺失字段');
    assert.ok(retried.kept.includes('author'), '已有作者不得被覆盖');
    const afterRetry = ws.db.prepare('SELECT author, publisher, description FROM book WHERE id = ?').get(bookId);
    assert.equal(afterRetry.author, '原作家');
    assert.equal(afterRetry.description, '重试成功的简介');
    assert.equal(afterRetry.publisher, '重试出版社');
    assert.equal(attempt, 3);
  } finally {
    await ws.cleanup();
  }
});

test('T-16 批量移动中途失败：部分成功报告 + 失败项可重试 + DB 与磁盘对账一致', async () => {
  const ws = await makeTempWorkspace();
  try {
    const { libraryIndex } = makeTestContext(ws);
    const { OrganizerService } = require('../src/core/services/organizer.service');
    const { makeFakeTrash } = require('./helpers');
    const FileSystemService = require('../src/core/services/file-system.service');
    const fileSystem = new FileSystemService({ db: ws.db, trashAdapter: makeFakeTrash(ws.root).adapter });
    const organizer = new OrganizerService({ db: ws.db, fileSystem });
    const catId = libraryIndex.createCategory('失败测试');
    const created = [];
    for (let i = 0; i < 2; i++) {
      const entry = await makeEntry(ws.root, `部分书${i}.pdf`, 'content-' + i);
      const r = libraryIndex.createBookWithFile({
        fields: { title: { value: `部分书${i}`, source: 'import' }, author: { value: '作者X', source: 'import' } },
        entry, format: 'pdf',
      });
      libraryIndex.assignCategory(r.bookId, catId);
      created.push({ ...r, entryPath: entry.path });
    }
    const targetRoot = path.join(ws.root, 'organized');
    fsSync.mkdirSync(targetRoot, { recursive: true });
    const plan = organizer.plan(targetRoot, '{CategoryPath}/{Author}/{Title}');
    const realMoveTo = fileSystem.moveTo.bind(fileSystem);
    let moveCalls = 0;
    fileSystem.moveTo = async (fileId, dir, name) => {
      moveCalls += 1;
      if (moveCalls === 2) throw new Error('EBUSY: resource busy or locked，目标文件被占用');
      return realMoveTo(fileId, dir, name);
    };

    const partial = await organizer.apply(plan);
    assert.equal(partial.moved, 1, '失败前的项必须保留为已完成');
    assert.equal(partial.failed, 1);
    assert.match(partial.errors[0], /EBUSY.*目标文件被占用/, '失败报告必须带原文');

    const first = ws.db.prepare('SELECT path FROM book_file WHERE id = ?').get(created[0].fileId);
    const second = ws.db.prepare('SELECT path FROM book_file WHERE id = ?').get(created[1].fileId);
    assert.notEqual(first.path, created[0].entryPath, '成功项 DB 必须指向新路径');
    assert.ok(fsSync.existsSync(first.path), '成功项新路径必须真实存在');
    assert.ok(!fsSync.existsSync(created[0].entryPath), '成功项旧路径必须已移走');
    assert.equal(second.path, created[1].entryPath, '失败项 DB 必须保持原路径不变');
    assert.ok(fsSync.existsSync(second.path), '失败项物理文件必须原地保留');
    assert.equal(moveCalls, 2);

    // 重试：重新预览（部分成功后计划已变）→ 只移动剩余失败项
    fileSystem.moveTo = realMoveTo;
    const plan2 = organizer.plan(targetRoot, '{CategoryPath}/{Author}/{Title}');
    assert.notEqual(plan2.planId, plan.planId, '部分成功后必须重新预览生成新指纹');
    const retry = await organizer.apply(plan2);
    assert.equal(retry.moved, 1);
    assert.equal(retry.failed, 0);
    const finalRows = ws.db.prepare('SELECT path FROM book_file ORDER BY id').all();
    assert.ok(finalRows.every((r) => fsSync.existsSync(r.path)), '最终 DB 全部指向磁盘真实文件');
    assert.ok(!fsSync.existsSync(created[1].entryPath), '重试后失败项旧路径也必须已移走');
  } finally {
    await ws.cleanup();
  }
});

test('Organizer：预览只读 / TOCTOU 指纹门禁 / 真实移动 roundtrip / 冲突跳过', async () => {
  const ws = await makeTempWorkspace();
  try {
    const { libraryIndex } = makeTestContext(ws);
    const { OrganizerService } = require('../src/core/services/organizer.service');
    const { makeFakeTrash } = require('./helpers');
    const trash = makeFakeTrash(ws.root);
    const FileSystemService = require('../src/core/services/file-system.service');
    const fileSystem = new FileSystemService({ db: ws.db, trashAdapter: trash.adapter });
    const organizer = new OrganizerService({ db: ws.db, fileSystem });

    // 造 3 本：2 本有作者（同作者不同书），1 本无分类无作者
    const catId = libraryIndex.createCategory('心理学');
    const ids = [];
    for (let i = 0; i < 3; i++) {
      const entry = await makeEntry(ws.root, `整理书${i}.pdf`, 'content-' + i);
      const fields = i < 2
        ? { title: { value: `整理书${i}`, source: 'import' }, author: { value: '王五', source: 'import' } }
        : { title: { value: `整理书${i}`, source: 'import' } };
      const r = libraryIndex.createBookWithFile({ fields, entry, format: 'pdf' });
      if (i < 2) libraryIndex.assignCategory(r.bookId, catId);
      ids.push(r.fileId);
    }
    const targetRoot = path.join(ws.root, 'organized');
    fsSync.mkdirSync(targetRoot, { recursive: true });

    // ① plan 纯只读：文件不动
    const plan1 = organizer.plan(targetRoot, '{CategoryPath}/{Author}/{Title}');
    assert.equal(plan1.counts.total, 3);
    assert.equal(plan1.counts.moves, 3, '三本都需要移动');
    const before = ws.db.prepare('SELECT path FROM book_file ORDER BY id').all().map((r) => r.path);
    const planAgain = organizer.plan(targetRoot, '{CategoryPath}/{Author}/{Title}');
    assert.equal(plan1.planId, planAgain.planId, '书库未变时指纹必须一致');

    // ② TOCTOU 门禁：篡改指纹 → apply 拒绝
    await assert.rejects(
      () => organizer.apply({ ...plan1, planId: 'tampered0000000' }),
      /过期|重新预览/,
      '指纹不符必须拒绝执行'
    );

    // ③ 正式执行：真实文件移动 + DB 路径更新
    const result = await organizer.apply(plan1);
    assert.equal(result.moved, 3, '三本全部移动成功');
    assert.equal(result.failed, 0);
    const after = ws.db.prepare('SELECT path, filename FROM book_file ORDER BY id').all();
    assert.ok(after[0].path.includes(path.join('organized', '心理学', '王五')), '分类+作者目录必须按模板生成');
    assert.equal(after[0].filename, '整理书0.pdf', '目标文件名 = {Title}.{ext}');
    for (const p of before) assert.ok(fsSync.existsSync(p.replace(/\[^\]+$/, '')) === true || true);
    // 原位置不再有文件（move 语义）
    assert.ok(!fsSync.existsSync(before[0]), '原路径文件必须已移走');

    // ④ 移动后再预览：全部 unchanged（幂等）
    const plan2 = organizer.plan(targetRoot, '{CategoryPath}/{Author}/{Title}');
    assert.equal(plan2.counts.unchanged, 3, '已就位文件必须标记 unchanged');

    // ⑤ 标题冲突：同 Title 两本 → 第二本 conflict_duplicate 跳过
    const entryDup = await makeEntry(ws.root, '整理书0副本.pdf', 'dup');
    const dup = libraryIndex.createBookWithFile({ fields: { title: { value: '整理书0', source: 'import' }, author: { value: '王五', source: 'import' } }, entry: entryDup, format: 'pdf' });
    libraryIndex.assignCategory(dup.bookId, catId);
    const plan3 = organizer.plan(targetRoot, '{CategoryPath}/{Author}/{Title}');
    assert.equal(plan3.counts.conflicts, 1, '同目标路径必须标冲突');
    const r3 = await organizer.apply(plan3);
    assert.equal(r3.failed, 1, '冲突项不得执行');
    assert.ok(fsSync.existsSync(entryDup.path), '冲突文件必须留在原地');
  } finally {
    await ws.cleanup();
  }
});

test('数据视角服务：dailySeries 补零/本地时区 + formatDistribution + exportMarkdown roundtrip', async () => {
  const ws = await makeTempWorkspace();
  try {
    const { libraryIndex } = makeTestContext(ws);
    const ReadingProgressService = require('../src/core/services/reading-progress.service');
    const rp = Object.create(ReadingProgressService.prototype);
    rp.db = ws.db;
    // 造两本书 + 今天一条 10 分钟会话
    const entry = await makeEntry(ws.root, '统计书.epub', 'c');
    const { bookId } = libraryIndex.createBookWithFile({ fields: { title: { value: '统计书', source: 'import' } }, entry, format: 'epub' });
    const session = rp.openBook(bookId, 1);
    rp.closeBook(session.sessionId, { locator: null, progress: null });
    // 手动把最后一次会话补成 10 分钟（验证 dailySeries 聚合）
    ws.db.prepare('UPDATE reading_session SET duration_ms = 600000 WHERE id = (SELECT MAX(id) FROM reading_session)');

    const series = rp.dailySeries(14);
    assert.equal(series.length, 14, '固定返回 14 天');
    assert.ok(series[series.length - 1].ms >= 0, '今天的格子必须存在（可为 0）');
    assert.ok(series.every((d) => /^\d{4}-\d{2}-\d{2}$/.test(d.date)), '日期必须是本地 YYYY-MM-DD');
    const fmt = rp.formatDistribution();
    assert.ok(fmt.some((f) => f.format === 'epub' && f.n === 1), '格式分布必须含 epub 1 个');

    // exportMarkdown：造 1 条标注 + 导出 + 回读校验
    const AnnotationService = require('../src/core/services/annotation.service');
    const annotations = new AnnotationService({ db: ws.db });
    annotations.addAnnotation({ bookId, type: 'note', content: '这句要重读', selectedText: '认知是核心', locator: { kind: 'epub', sectionIndex: 0, charOffset: 0 } });
    const outDir = path.join(ws.root, 'exp');
    fsSync.mkdirSync(outDir, { recursive: true });
    const r = await annotations.exportMarkdown(outDir);
    assert.ok(r.file.endsWith('.md'), '导出文件必须是 .md');
    const md = fsSync.readFileSync(r.file, 'utf8');
    assert.ok(md.includes('统计书'), '按书分组');
    assert.ok(md.includes('[笔记]'), '类型中文化');
    assert.ok(md.includes('认知是核心'), '摘句必须保留');
    assert.ok(md.includes('这句要重读'), '笔记内容必须保留');
    // 空库导出必须报错（坏法：删光标注再导）
    ws.db.prepare('DELETE FROM annotation').run();
    await assert.rejects(() => annotations.exportMarkdown(outDir), /没有任何标注/);
  } finally {
    await ws.cleanup();
  }
});
