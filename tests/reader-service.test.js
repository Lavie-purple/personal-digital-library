'use strict';

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');

const { AppServices } = require('../src/electron/services');
const { buildEpub, buildMobi, buildPdf } = require('./fixtures/builders');

async function makeServices() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pdl-reader-svc-'));
  const services = new AppServices({ userDataDir: path.join(root, 'userdata') });
  return {
    root,
    services,
    async cleanup() {
      for (const h of [...services.readerHandles.keys()]) {
        try { await services.closeReader(h, {}); } catch { /* 清理句柄 */ }
      }
      try { services.db.close(); } catch { /* 已关闭 */ }
      await fs.rm(root, { recursive: true, force: true });
    },
  };
}

function seedBook(services, dir, { title, format, filename, data }) {
  const bookId = Number(services.db.prepare('INSERT INTO book (title, author) VALUES (?, ?)').run(title, '测试作者').lastInsertRowid);
  const filePath = path.join(dir, filename);
  return fs.writeFile(filePath, data).then(() => {
    services.db
      .prepare("INSERT INTO book_file (book_id, path, filename, format, size, status) VALUES (?, ?, ?, ?, ?, 'AVAILABLE')")
      .run(bookId, filePath, filename, format, data.length);
    services.db.prepare('INSERT INTO reading_progress (book_id) VALUES (?)').run(bookId);
    return { bookId, filePath };
  });
}

test('openReader：返回 bookId/sessionId 与 MOBI 派生文本（渲染层进度重试与标注链路依赖 bookId）', async () => {
  const ctx = await makeServices();
  try {
    const dir = path.join(ctx.root, 'books');
    await fs.mkdir(dir, { recursive: true });
    const mobi = await seedBook(ctx.services, dir, { title: 'MOBI 书', format: 'mobi', filename: 'm.mobi', data: buildMobi({ title: 'MOBI 书' }) });
    const data = await ctx.services.openReader(mobi.bookId);
    assert.equal(data.bookId, mobi.bookId);
    assert.ok(Number.isInteger(data.sessionId));
    assert.equal(data.format, 'mobi');
    assert.ok(typeof data.text === 'string' && data.text.length >= 1, 'MOBI 必须回传派生文本供渲染层直接展示');
    await ctx.services.closeReader(data.handle, { sessionId: data.sessionId });
  } finally {
    await ctx.cleanup();
  }
});

test('openReader：主格式文件损坏时回退到下一个可用格式', async () => {
  const ctx = await makeServices();
  try {
    const dir = path.join(ctx.root, 'books');
    await fs.mkdir(dir, { recursive: true });
    const { bookId } = await seedBook(ctx.services, dir, {
      title: '双格式书', format: 'epub', filename: 'broken.epub', data: Buffer.from([0x00, 0x11, 0x22]),
    });
    const pdfPath = path.join(dir, 'ok.pdf');
    const pdfData = buildPdf({ title: 'Fallback PDF', pages: 2 });
    await fs.writeFile(pdfPath, pdfData);
    ctx.services.db
      .prepare("INSERT INTO book_file (book_id, path, filename, format, size, status) VALUES (?, ?, ?, 'pdf', ?, 'AVAILABLE')")
      .run(bookId, pdfPath, 'ok.pdf', pdfData.length);

    const data = await ctx.services.openReader(bookId);
    assert.equal(data.format, 'pdf', 'EPUB 损坏时应回退打开 PDF');
    assert.equal(data.info.total, 2);
    await ctx.services.closeReader(data.handle, { sessionId: data.sessionId });
  } finally {
    await ctx.cleanup();
  }
});

test('openReader：全部格式都失败时抛出聚合错误并保留每种格式原文', async () => {
  const ctx = await makeServices();
  try {
    const dir = path.join(ctx.root, 'books');
    await fs.mkdir(dir, { recursive: true });
    const { bookId } = await seedBook(ctx.services, dir, {
      title: '全坏书', format: 'epub', filename: 'broken.epub', data: Buffer.from([0x00, 0x11, 0x22]),
    });
    const pdfPath = path.join(dir, 'broken.pdf');
    const badPdf = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x00]);
    await fs.writeFile(pdfPath, badPdf);
    ctx.services.db
      .prepare("INSERT INTO book_file (book_id, path, filename, format, size, status) VALUES (?, ?, ?, 'pdf', ?, 'AVAILABLE')")
      .run(bookId, pdfPath, 'broken.pdf', badPdf.length);

    await assert.rejects(
      () => ctx.services.openReader(bookId),
      (err) => {
        assert.match(err.message, /所有可用文件都无法打开/);
        assert.match(err.message, /EPUB：.*ZIP 解析失败/);
        assert.match(err.message, /PDF：/);
        return true;
      },
    );
  } finally {
    await ctx.cleanup();
  }
});

test('阅读进度往返：EPUB/MOBI/PDF 关闭保存 → 重开恢复各自 locator 与进度', async () => {
  const ctx = await makeServices();
  try {
    const dir = path.join(ctx.root, 'books');
    await fs.mkdir(dir, { recursive: true });

    // EPUB：第二章前半段
    const epub = await seedBook(ctx.services, dir, {
      title: 'EPUB 书', format: 'epub', filename: 'b.epub',
      data: buildEpub({
        chapters: [
          { id: 'ch1', title: '第一章', html: '<html><body><p>第一章内容文本较长用于累计进度。</p></body></html>' },
          { id: 'ch2', title: '第二章', html: '<html><body><p>第二章内容文本也较长用于定位恢复验证。</p></body></html>' },
        ],
      }),
    });
    let open = await ctx.services.openReader(epub.bookId);
    assert.equal(open.resume, false);
    const epubSecLen = open.sections[1].textLength;
    await ctx.services.closeReader(open.handle, { sessionId: open.sessionId, payload: { sectionIndex: 1, ratio: 0.5 } });
    const reopened = await ctx.services.openReader(epub.bookId);
    assert.equal(reopened.resume, true);
    assert.equal(reopened.position.kind, 'epub');
    assert.equal(reopened.position.sectionIndex, 1);
    assert.ok(Math.abs(reopened.position.charOffset - Math.round(epubSecLen * 0.5)) <= 1, 'EPUB 章节内偏移应按该章节文本长度换算');
    assert.ok(reopened.progress > 0 && reopened.progress < 10000);
    await ctx.services.closeReader(reopened.handle, { sessionId: reopened.sessionId });

    // MOBI：按全文比例换算 charOffset
    const mobi = await seedBook(ctx.services, dir, { title: 'MOBI 书', format: 'mobi', filename: 'm.mobi', data: buildMobi({ title: 'MOBI 书' }) });
    open = await ctx.services.openReader(mobi.bookId);
    const textLen = open.text.length;
    await ctx.services.saveReaderProgress(open.handle, { ratio: 0.25 });
    await ctx.services.closeReader(open.handle, { sessionId: open.sessionId });
    const mobiReopen = await ctx.services.openReader(mobi.bookId);
    assert.equal(mobiReopen.resume, true);
    assert.equal(mobiReopen.position.kind, 'txt');
    assert.ok(Math.abs(mobiReopen.position.charOffset - Math.round(textLen * 0.25)) <= 1);
    await ctx.services.closeReader(mobiReopen.handle, { sessionId: mobiReopen.sessionId });

    // PDF：页码
    const pdf = await seedBook(ctx.services, dir, { title: 'PDF 书', format: 'pdf', filename: 'p.pdf', data: buildPdf({ pages: 4 }) });
    open = await ctx.services.openReader(pdf.bookId);
    await ctx.services.closeReader(open.handle, { sessionId: open.sessionId, payload: { page: 3 } });
    const pdfReopen = await ctx.services.openReader(pdf.bookId);
    assert.equal(pdfReopen.resume, true);
    assert.equal(pdfReopen.position.page, 3);
    assert.equal(pdfReopen.progress, 7500, 'PDF 进度口径 = 当前页/总页数（3/4）');
    await ctx.services.closeReader(pdfReopen.handle, { sessionId: pdfReopen.sessionId });
  } finally {
    await ctx.cleanup();
  }
});

test('saveReaderProgress 越界夹紧；listBooks 的 LIKE 通配符按字面量匹配', async () => {
  const ctx = await makeServices();
  try {
    const dir = path.join(ctx.root, 'books');
    await fs.mkdir(dir, { recursive: true });
    const epub = await seedBook(ctx.services, dir, {
      title: '夹紧书', format: 'epub', filename: 'x.epub',
      data: buildEpub({
        chapters: [
          { id: 'ch1', title: '第一章', html: '<html><body><p>第一章内容。</p></body></html>' },
          { id: 'ch2', title: '第二章', html: '<html><body><p>第二章内容较长用于测试偏移夹紧。</p></body></html>' },
        ],
      }),
    });
    const open = await ctx.services.openReader(epub.bookId);
    assert.equal(open.sections.length, 2);
    assert.equal(open.sections[1].title, '第二章', 'TOC 标题必须映射到对应 chapter');

    // 越界 sectionIndex / 超范围 ratio：夹紧而不是 TypeError
    const high = await ctx.services.saveReaderProgress(open.handle, { sectionIndex: 99, ratio: 5 });
    assert.equal(high.locator.sectionIndex, 1);
    assert.equal(high.locator.charOffset, open.sections[1].textLength);
    const low = await ctx.services.saveReaderProgress(open.handle, { sectionIndex: -5, ratio: -2 });
    assert.equal(low.locator.sectionIndex, 0);
    assert.equal(low.locator.charOffset, 0);
    const empty = await ctx.services.saveReaderProgress(open.handle, null);
    assert.ok(Number.isInteger(empty.progress));
    await ctx.services.closeReader(open.handle, { sessionId: open.sessionId });

    // LIKE 转义：100% / _ 不能当通配符把整库搜出来
    ctx.services.db.prepare("INSERT INTO book (title, author) VALUES ('100%纯棉手册', '甲'), ('1000个为什么', '乙'), ('a_b 命名法', '丙')").run();
    assert.equal(ctx.services.countBooks({ query: '100%' }), 1, '100% 只能命中含字面 100% 的书');
    assert.deepEqual(ctx.services.listBooks({ query: '100%' }).map((b) => b.title), ['100%纯棉手册']);
    assert.equal(ctx.services.countBooks({ query: '_' }), 1, '_ 不能匹配任意单字符');
    assert.deepEqual(ctx.services.listBooks({ query: '_' }).map((b) => b.title), ['a_b 命名法']);
    assert.equal(ctx.services.countBooks({ query: '%' }), 1, '% 不能匹配全部书');
  } finally {
    await ctx.cleanup();
  }
});

test('EPUB 段内 CFI：保存时写入标准 CFI，且 charOffset 失效时能独立还原位置', async () => {
  const ctx = await makeServices();
  try {
    const dir = path.join(ctx.root, 'books');
    await fs.mkdir(dir, { recursive: true });
    // 第二章要足够长，保证 50% 处有实际内容可定位
    const longText = '这句用来撑长第二章节的正文内容。'.repeat(20);
    const epub = await seedBook(ctx.services, dir, {
      title: 'CFI 书', format: 'epub', filename: 'c.epub',
      data: buildEpub({
        chapters: [
          { id: 'ch1', title: '第一章', html: '<html><body><p>第一章很短。</p></body></html>' },
          { id: 'ch2', title: '第二章', html: `<html><body><p>${longText}</p></body></html>` },
        ],
      }),
    });

    const open = await ctx.services.openReader(epub.bookId);
    const adapter = ctx.services.readerHandles.get(open.handle).adapter;
    const secLen = open.sections[1].textLength;
    const target = Math.round(secLen * 0.5);

    const saved = await ctx.services.saveReaderProgress(open.handle, { sectionIndex: 1, ratio: 0.5 });
    assert.match(saved.locator.cfi, /^epubcfi\(\/6\/4!\//, '保存的 locator 应带段内 CFI（第二章 spine 步进 4）');
    assert.equal(saved.locator.sectionIndex, 1);

    // 模拟提取规则变化：charOffset 归零，只剩 cfi
    const row = ctx.services.db.prepare('SELECT position FROM reading_progress WHERE book_id = ?').get(epub.bookId);
    const position = JSON.parse(row.position);
    position.sectionIndex = 1;
    position.charOffset = 0;
    position.anchorText = null;
    ctx.services.db.prepare('UPDATE reading_progress SET position = ? WHERE book_id = ?').run(JSON.stringify(position), epub.bookId);

    const reopened = await ctx.services.openReader(epub.bookId);
    assert.equal(reopened.resume, true);
    assert.equal(reopened.position.sectionIndex, 1);
    assert.ok(
      Math.abs(reopened.position.charOffset - target) <= 2,
      `CFI 未独立还原位置：期望 ≈${target}，实际 ${reopened.position.charOffset}`
    );

    // 直接反解也要正确
    const back = adapter.locatorFromCfi(position.cfi);
    assert.equal(back.sectionIndex, 1);
    assert.ok(Math.abs(back.charOffset - target) <= 2);

    // 非法 CFI 不得抛错（外部数据不可信）
    assert.equal(adapter.locatorFromCfi('epubcfi(/6/999!/1:0)'), null);
    assert.equal(adapter.locatorFromCfi('不是 CFI'), null);

    await ctx.services.closeReader(reopened.handle, { sessionId: reopened.sessionId });
  } finally {
    await ctx.cleanup();
  }
});
