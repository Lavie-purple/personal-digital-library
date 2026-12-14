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
