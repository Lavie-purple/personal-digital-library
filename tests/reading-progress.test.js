'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { makeTempWorkspace, makeTestContext, makeEntry } = require('./helpers');
const ReadingProgressService = require('../src/core/services/reading-progress.service');
const AnnotationService = require('../src/core/services/annotation.service');

async function seedBook(ws) {
  const { libraryIndex } = makeTestContext(ws);
  const entry = await makeEntry(ws.root, '三体.epub', 'content');
  return libraryIndex.createBookWithFile({
    fields: { title: { value: '三体', source: 'import' } },
    entry,
    format: 'epub',
  });
}

test('进度：首开建会话 + UNREAD→READING；关闭结算时长并累计', async () => {
  const ws = await makeTempWorkspace();
  try {
    const { bookId, fileId } = await seedBook(ws);
    const progress = new ReadingProgressService({ db: ws.db });

    const opened = progress.openBook(bookId);
    assert.equal(opened.resume, false, '首开无恢复点');
    assert.equal(opened.progress, 0);
    assert.ok(ws.db.prepare("SELECT 1 FROM book WHERE id = ? AND reading_status = 'READING'").get(bookId));

    progress.saveProgress(bookId, { fileId, locator: { kind: 'epub', sectionIndex: 0, charOffset: 100 }, progress: 5000 });
    const closed = progress.closeBook(opened.sessionId, { locator: { kind: 'epub', sectionIndex: 0, charOffset: 120 }, progress: 5100 });
    assert.ok(closed.durationMs >= 0);
    assert.ok(closed.durationMs < 5000, '瞬间开合的会话时长必须接近 0（不许按固定值虚报）');

    const row = ws.db.prepare('SELECT * FROM reading_progress WHERE book_id = ?').get(bookId);
    assert.equal(row.progress, 5100);
    assert.deepEqual(JSON.parse(row.position), { kind: 'epub', sectionIndex: 0, charOffset: 120 });
    assert.equal(row.total_reading_time_ms, closed.durationMs);
    assert.equal(ws.db.prepare('SELECT COUNT(*) n FROM reading_session WHERE ended_at IS NOT NULL').get().n, 1);
  } finally {
    await ws.cleanup();
  }
});

test('进度：重开恢复上次位置（resume）', async () => {
  const ws = await makeTempWorkspace();
  try {
    const { bookId } = await seedBook(ws);
    const progress = new ReadingProgressService({ db: ws.db });
    const first = progress.openBook(bookId);
    progress.saveProgress(bookId, { locator: { kind: 'pdf', page: 42 }, progress: 8400 });
    progress.closeBook(first.sessionId, {});

    const second = progress.openBook(bookId);
    assert.equal(second.resume, true);
    assert.deepEqual(second.position, { kind: 'pdf', page: 42 }, '打开必须带回上次定位');
    assert.equal(second.progress, 8400);
  } finally {
    await ws.cleanup();
  }
});

test('自动完成：进度 ≥99% 且 READING → COMPLETED；手动 PAUSED 不被覆盖', async () => {
  const ws = await makeTempWorkspace();
  try {
    const { bookId } = await seedBook(ws);
    const progress = new ReadingProgressService({ db: ws.db });
    const s1 = progress.openBook(bookId);
    progress.closeBook(s1.sessionId, { locator: { kind: 'txt', charOffset: 0 }, progress: 9950 });
    assert.equal(ws.db.prepare('SELECT reading_status FROM book WHERE id = ?').get(bookId).reading_status, 'COMPLETED');

    // 手动改 PAUSED 后再读满 → 必须保持 PAUSED（手动优先）
    ws.db.prepare("UPDATE book SET reading_status = 'PAUSED' WHERE id = ?").run(bookId);
    const s2 = progress.openBook(bookId);
    progress.closeBook(s2.sessionId, { progress: 10000 });
    assert.equal(ws.db.prepare('SELECT reading_status FROM book WHERE id = ?').get(bookId).reading_status, 'PAUSED');
  } finally {
    await ws.cleanup();
  }
});

test('幽灵会话封顶：崩溃遗留 2 小时的会话按 30 分钟封顶结算（T-15 兜底）', async () => {
  const ws = await makeTempWorkspace();
  try {
    const { bookId } = await seedBook(ws);
    const progress = new ReadingProgressService({ db: ws.db });
    // 伪造 2 小时前的悬空会话
    const startedAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    ws.db.prepare('INSERT INTO reading_session (book_id, started_at) VALUES (?, ?)').run(bookId, startedAt);

    const opened = progress.openBook(bookId);
    const dangling = ws.db
      .prepare('SELECT ended_at, duration_ms FROM reading_session WHERE id != ?')
      .get(opened.sessionId);
    assert.ok(dangling.ended_at, '幽灵会话必须被收尾');
    assert.ok(
      dangling.duration_ms > 29 * 60 * 1000 && dangling.duration_ms <= 30 * 60 * 1000,
      `封顶应接近 30 分钟（实际 ${dangling.duration_ms}ms）`
    );
    const row = ws.db.prepare('SELECT total_reading_time_ms FROM reading_progress WHERE book_id = ?').get(bookId);
    assert.equal(row.total_reading_time_ms, dangling.duration_ms);
  } finally {
    await ws.cleanup();
  }
});

test('closeBook 幂等 + 进度钳制', async () => {
  const ws = await makeTempWorkspace();
  try {
    const { bookId } = await seedBook(ws);
    const progress = new ReadingProgressService({ db: ws.db });
    progress.saveProgress(bookId, { locator: null, progress: 12000 });
    assert.equal(ws.db.prepare('SELECT progress FROM reading_progress WHERE book_id = ?').get(bookId).progress, 10000, '超界进度钳到 100%');

    const s = progress.openBook(bookId);
    const first = progress.closeBook(s.sessionId, { progress: 10 });
    const second = progress.closeBook(s.sessionId, { progress: 20 });
    assert.equal(second.alreadyClosed, true, '重复关闭必须幂等');
    assert.equal(ws.db.prepare('SELECT COUNT(*) n FROM reading_session WHERE ended_at IS NULL').get().n, 0);
    assert.ok(first.durationMs != null);
  } finally {
    await ws.cleanup();
  }
});

test('阅读统计：会话数/总时长/阅读天数（唯一数据源 = reading_session）', async () => {
  const ws = await makeTempWorkspace();
  try {
    const { bookId } = await seedBook(ws);
    const progress = new ReadingProgressService({ db: ws.db });
    for (let i = 0; i < 3; i++) {
      const s = progress.openBook(bookId);
      progress.closeBook(s.sessionId, { progress: 1000 * (i + 1) });
    }
    const stats = progress.getStats(bookId);
    assert.equal(stats.sessionCount, 3);
    assert.equal(stats.readingDays, 1, '同一测试瞬间的多次会话记 1 天');
    assert.ok(stats.totalReadingTimeMs >= 0);
    assert.equal(progress.listSessions(bookId).length, 3);
  } finally {
    await ws.cleanup();
  }
});

test('标注：CRUD + locator 校验 + 笔记回原文锚点', async () => {
  const ws = await makeTempWorkspace();
  try {
    const { bookId, fileId } = await seedBook(ws);
    const annotations = new AnnotationService({ db: ws.db });
    const locator = { kind: 'epub', sectionIndex: 1, charOffset: 88, anchorText: '三体问题' };

    const hlId = annotations.addAnnotation({
      bookId,
      fileId,
      type: 'highlight',
      selectedText: '三体问题',
      locator,
      color: 'yellow',
    });
    const noteId = annotations.addAnnotation({
      bookId,
      fileId,
      type: 'note',
      content: '智子锁死科学从这里开始',
      selectedText: '三体问题',
      locator,
    });

    const list = annotations.listAnnotations(bookId);
    assert.equal(list.length, 2);
    assert.deepEqual(list[0].locator, locator, 'locator 必须原样可解析（点笔记回原文的依据）');
    assert.equal(list[1].type, 'note');
    assert.equal(list[1].content, '智子锁死科学从这里开始');

    annotations.updateAnnotation(noteId, { content: '改后的笔记' });
    assert.equal(annotations.getAnnotation(noteId).content, '改后的笔记');

    assert.equal(annotations.deleteAnnotation(hlId), true);
    assert.equal(annotations.listAnnotations(bookId).length, 1);

    assert.throws(() => annotations.addAnnotation({ bookId, type: 'highlight', locator: null }), /locator/);
    assert.throws(() => annotations.addAnnotation({ bookId, type: '划线', locator }), /未知标注类型/);

    // 知识视角 / 书签笔记入口需要 locator 与 file_id 原样带出
    const all = annotations.listAllWithBook();
    assert.equal(all.length, 1);
    assert.equal(all[0].type, 'note');
    assert.deepEqual(all[0].locator, locator);
    assert.equal(all[0].file_id, fileId);
    assert.equal(all[0].book, '三体');
  } finally {
    await ws.cleanup();
  }
});

test('月度报告：本月聚合 + 上月环比 + 最常读/最活跃日（只计已结束会话）', async () => {
  const ws = await makeTempWorkspace();
  try {
    const a = await seedBook(ws);
    const bId = Number(ws.db.prepare("INSERT INTO book (title, author) VALUES ('黑暗森林', '刘慈欣')").run().lastInsertRowid);
    const ins = ws.db.prepare('INSERT INTO reading_session (book_id, started_at, ended_at, duration_ms) VALUES (?, ?, ?, ?)');
    const iso = (y, m, d, h, min) => new Date(y, m - 1, d, h, min, 0).toISOString();
    // 本月 12-05 两场（30 + 10 分钟，同一天）、12-20 一场 20 分钟（另一本）；一场未结束必须排除
    ins.run(a.bookId, iso(2026, 12, 5, 9, 0), iso(2026, 12, 5, 9, 30), 30 * 60000);
    ins.run(a.bookId, iso(2026, 12, 5, 21, 0), iso(2026, 12, 5, 21, 10), 10 * 60000);
    ins.run(bId, iso(2026, 12, 20, 8, 0), iso(2026, 12, 20, 8, 20), 20 * 60000);
    ins.run(a.bookId, iso(2026, 12, 21, 10, 0), null, null);
    // 上月 11-15 一场 60 分钟（环比基数，不计入本月）
    ins.run(a.bookId, iso(2026, 11, 15, 20, 0), iso(2026, 11, 15, 21, 0), 60 * 60000);

    const progress = new ReadingProgressService({ db: ws.db });
    const r = progress.monthlyStats(new Date(2026, 11, 21, 12, 0, 0));
    assert.equal(r.month, '2026-12');
    assert.equal(r.totalMs, 60 * 60000, '本月总时长 = 30+10+20 分钟');
    assert.equal(r.sessions, 3, '未结束会话不计');
    assert.equal(r.readDays, 2);
    assert.equal(r.avgPerDayMs, 30 * 60000, '日均 = 60 分钟 / 2 天');
    assert.equal(r.prevMonth, '2026-11');
    assert.equal(r.prevTotalMs, 60 * 60000);
    assert.equal(r.topBook.title, '三体');
    assert.equal(r.topBook.ms, 40 * 60000);
    assert.deepEqual(r.bestDay, { date: '2026-12-05', ms: 40 * 60000 });
    assert.equal(r.daysInMonth, 31);

    // 空库 / 无会话月份：全 0，不抛
    const ws2 = await makeTempWorkspace();
    try {
      const empty = new ReadingProgressService({ db: ws2.db });
      const e = empty.monthlyStats(new Date(2026, 11, 1));
      assert.equal(e.totalMs, 0);
      assert.equal(e.topBook, null);
      assert.equal(e.bestDay, null);
    } finally {
      await ws2.cleanup();
    }
  } finally {
    await ws.cleanup();
  }
});
