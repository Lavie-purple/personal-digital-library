'use strict';

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs/promises');

const { makeTempWorkspace } = require('./helpers');
const { createReader } = require('../src/core/reader');
const { buildEpub, buildPdf, gbkText } = require('./fixtures/builders');

test('TxtReader：打开/搜索带行号/进度换算/越界收敛/GBK', async () => {
  const ws = await makeTempWorkspace();
  try {
    const file = path.join(ws.root, 'gbk.txt');
    await fs.writeFile(file, gbkText('三体是刘慈欣写的科幻小说') + '\n第二行内容\n第三行 Transformer 出现');
    const reader = await createReader('txt').open(file);

    assert.equal(reader.getDocumentInfo().encoding, 'gbk');

    const hits = await reader.searchInDocument('Transformer');
    assert.equal(hits.length, 1);
    assert.equal(hits[0].locator.line, 3, '命中必须带行号（第三行）');

    const mid = reader.normalizeLocator({ kind: 'txt', charOffset: 10 });
    assert.equal(mid.line, 1);
    const total = reader.getDocumentInfo().total;
    assert.equal(reader.computeProgress({ charOffset: total }), 10000, '偏移=总长时进度必须封顶 100%');
    assert.equal(reader.computeProgress({ charOffset: -5 }), 0, '负偏移收敛到 0');
    const half = reader.normalizeLocator({ charOffset: Math.floor(reader.getDocumentInfo().total / 2) });
    assert.ok(Math.abs(reader.computeProgress(half) - 5000) <= 10);

    await assert.rejects(createReader('txt').open(path.join(ws.root, '不存在.txt')), /ENOENT/);
    assert.throws(() => createReader('azw3'), /暂无/);
  } finally {
    await ws.cleanup();
  }
});

test('EpubReader：章节模型/NCX 目录/文内搜索带锚点/进度跨章累计', async () => {
  const ws = await makeTempWorkspace();
  try {
    const file = path.join(ws.root, 'book.epub');
    await fs.writeFile(
      file,
      buildEpub({
        chapters: [
          { id: 'ch1', title: '第一章 疯狂年代', html: '<html><body><p>第一章讲述历史背景，长段落文本内容。</p></body></html>' },
          { id: 'ch2', title: '第二章 三体问题', html: '<html><body><p>第二章出现关键角色，讨论三体问题。</p></body></html>' },
        ],
      })
    );
    const reader = await createReader('epub').open(file);

    assert.equal(reader.getDocumentInfo().sectionCount, 2);

    const toc = reader.getToc();
    assert.equal(toc.length, 2);
    assert.equal(toc[0].title, '第一章 疯狂年代');
    assert.equal(toc[1].locator.sectionIndex, 1);

    // 搜索跨章节
    const hits = await reader.searchInDocument('三体问题');
    assert.equal(hits.length, 1);
    assert.equal(hits[0].locator.sectionIndex, 1);
    assert.equal(hits[0].locator.anchorText, '三体问题', '搜索命中必须带文本锚点');

    // 进度：第一章开头 ≈ 0；第二章开头 ≈ 50%（两章文本量相近）
    assert.equal(reader.computeProgress({ sectionIndex: 0, charOffset: 0 }), 0);
    const p2 = reader.computeProgress({ sectionIndex: 1, charOffset: 0 });
    assert.ok(p2 > 3000 && p2 < 7000, `第二章起始进度应显著大于 0（实际 ${p2}）`);

    // 锚点纠偏：定位漂移后按锚点重找
    const drifted = reader.normalizeLocator({ sectionIndex: 1, charOffset: 2, anchorText: '三体问题' });
    assert.equal(
      reader.sections[1].text.slice(drifted.charOffset, drifted.charOffset + 4),
      '三体问题',
      '锚点必须把漂移的定位拉回原文'
    );

    // 越界收敛
    const clamped = reader.normalizeLocator({ sectionIndex: 99, charOffset: -3 });
    assert.equal(clamped.sectionIndex, 1);
    assert.equal(clamped.charOffset, 0);
  } finally {
    await ws.cleanup();
  }
});

test('PdfReader：页数/页文本/大纲目录解析到页码/进度', async () => {
  const ws = await makeTempWorkspace();
  try {
    const file = path.join(ws.root, 'book.pdf');
    await fs.writeFile(
      file,
      buildPdf({
        pages: 2,
        outline: [
          { title: 'Chapter One', pageIndex: 0 },
          { title: 'Chapter Two', pageIndex: 1 },
        ],
      })
    );
    const reader = await createReader('pdf').open(file);
    assert.equal(reader.getDocumentInfo().total, 2);

    const hits = await reader.searchInDocument('Page 2');
    assert.equal(hits.length, 1);
    assert.equal(hits[0].locator.page, 2);

    const toc = await reader.getToc();
    assert.equal(toc.length, 2, '两个书签都必须解析出来');
    assert.equal(toc[0].locator.page, 1);
    assert.equal(toc[1].locator.page, 2);
    assert.equal(toc[1].title, 'Chapter Two');

    assert.equal(reader.computeProgress({ page: 1 }), 5000, '口径：当前页/总页数');
    assert.equal(reader.computeProgress({ page: 3 }), 10000, '越界页码收敛到末页后封顶');
    assert.equal(reader.normalizeLocator({ page: 99 }).page, 2);

    await reader.close();
  } finally {
    await ws.cleanup();
  }
});
