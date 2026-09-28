'use strict';

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs/promises');

const { parseFilename } = require('../src/core/metadata/filename-parser');
const { detectByExtension, verifyMagic, readHead } = require('../src/core/metadata/format-detect');
const { extractMetadata } = require('../src/core/metadata');
const { makeTempWorkspace } = require('./helpers');
const { buildEpub, buildMobi, buildPdf, gbkText } = require('./fixtures/builders');

// ── 文件名解析 ──

test('文件名解析：书名 - 作者 / 年份 / 书名号 / 纯书名', () => {
  assert.deepEqual(parseFilename('三体 - 刘慈欣.epub'), { title: '三体', author: '刘慈欣', year: null });
  const withYear = parseFilename('Clean Code (2008).pdf');
  assert.equal(withYear.title, 'Clean Code');
  assert.equal(withYear.year, 2008);
  assert.equal(parseFilename('《三体》.mobi').title, '三体');
  assert.equal(parseFilename('三体.epub').author, null, '解析不出作者必须留空，禁止猜');
  const both = parseFilename('三体 - 刘慈欣 (2008).epub');
  assert.equal(both.author, '刘慈欣');
  assert.equal(both.year, 2008);
});

// ── 格式识别与魔数 ──

test('格式识别：扩展名 + 魔数双层', async () => {
  const ws = await makeTempWorkspace();
  try {
    assert.equal(detectByExtension('三体.EPUB'), 'epub');
    assert.equal(detectByExtension('setup.exe'), null);

    const epub = await fs.writeFile(path.join(ws.root, 'a.epub'), buildEpub());
    const headEpub = await readHead(path.join(ws.root, 'a.epub'));
    assert.equal(verifyMagic(headEpub, 'epub'), true);

    const fakeEpub = path.join(ws.root, 'b.epub');
    await fs.writeFile(fakeEpub, '这不是一个 epub，只是改了扩展名的文本');
    assert.equal(verifyMagic(await readHead(fakeEpub), 'epub'), false, '扩展名 epub 但内容不符必须判假');

    const mobi = path.join(ws.root, 'c.mobi');
    await fs.writeFile(mobi, buildMobi());
    assert.equal(verifyMagic(await readHead(mobi), 'mobi'), true);
  } finally {
    await ws.cleanup();
  }
});

// ── EPUB 提取 ──

test('EPUB 提取：DC 元数据 + ISBN + 封面（epub2 meta + epub3 properties 双路径）', async () => {
  const ws = await makeTempWorkspace();
  try {
    const legacy = path.join(ws.root, 'legacy.epub');
    await fs.writeFile(legacy, buildEpub({ legacyCover: true }));
    const r1 = await extractMetadata(legacy, 'epub');
    assert.equal(r1.fields.title, '三体');
    assert.equal(r1.fields.author, '刘慈欣');
    assert.equal(r1.fields.language, 'zh');
    assert.equal(r1.fields.isbn, '9787536692930');
    assert.equal(r1.fields.publisher, '重庆出版社');
    assert.equal(r1.error, undefined);
    assert.ok(r1.cover && r1.cover.extension === 'jpg' && r1.cover.buffer.length > 0);

    const epub3 = path.join(ws.root, 'v3.epub');
    await fs.writeFile(epub3, buildEpub({ legacyCover: false }));
    const r2 = await extractMetadata(epub3, 'epub');
    assert.ok(r2.cover, 'epub3 properties=cover-image 路径必须同样命中');
  } finally {
    await ws.cleanup();
  }
});

test('EPUB 损坏（PK 头但无 container）：提取降级为空字段 + 错误注记，不抛出', async () => {
  const ws = await makeTempWorkspace();
  try {
    const broken = path.join(ws.root, 'broken.epub');
    await fs.writeFile(broken, Buffer.concat([Buffer.from('PK\x03\x04'), Buffer.from('乱写的')]));
    const r = await extractMetadata(broken, 'epub');
    assert.deepEqual(r.fields, {});
    assert.ok(r.error && r.error.length > 0);
  } finally {
    await ws.cleanup();
  }
});

// ── MOBI 提取 ──

test('MOBI 提取：fullname/EXTH 书名 + 作者 + 出版社', async () => {
  const ws = await makeTempWorkspace();
  try {
    const file = path.join(ws.root, 'a.mobi');
    await fs.writeFile(file, buildMobi());
    const r = await extractMetadata(file, 'mobi');
    assert.equal(r.fields.title, '三体');
    assert.equal(r.fields.author, '刘慈欣');
    assert.equal(r.fields.publisher, '重庆出版社');
    assert.equal(r.error, undefined);
  } finally {
    await ws.cleanup();
  }
});

test('MOBI 纯 PalmDOC（TEXtREAd）：返回空字段不抛出', async () => {
  const ws = await makeTempWorkspace();
  try {
    const file = path.join(ws.root, 'plain.mobi');
    const buf = buildMobi();
    buf.write('TEXtREAd', 60, 'latin1');
    await fs.writeFile(file, buf);
    const r = await extractMetadata(file, 'mobi');
    assert.deepEqual(r.fields, {});
    assert.equal(r.info.plainPalmdoc, true);
  } finally {
    await ws.cleanup();
  }
});

// ── PDF 提取 ──

test('PDF 提取：Info 字典 Title/Author/Subject + 页数', async () => {
  const ws = await makeTempWorkspace();
  try {
    const file = path.join(ws.root, 'a.pdf');
    await fs.writeFile(file, buildPdf());
    const r = await extractMetadata(file, 'pdf');
    assert.equal(r.fields.title, 'San Ti');
    assert.equal(r.fields.author, 'Liu Cixin');
    assert.equal(r.fields.description, 'Science Fiction Fixture');
    assert.equal(r.info.pages, 1);
    assert.equal(r.error, undefined);
  } finally {
    await ws.cleanup();
  }
});

// ── TXT 编码探测 ──

test('TXT 编码探测：GBK 中文正确识别', async () => {
  const ws = await makeTempWorkspace();
  try {
    const file = path.join(ws.root, 'a.txt');
    await fs.writeFile(file, gbkText('三体'));
    const r = await extractMetadata(file, 'txt');
    assert.equal(r.info.encoding, 'gbk');
    const utf = path.join(ws.root, 'b.txt');
    await fs.writeFile(utf, '三体', 'utf8');
    const r2 = await extractMetadata(utf, 'txt');
    assert.equal(r2.info.encoding, 'utf-8');
  } finally {
    await ws.cleanup();
  }
});
