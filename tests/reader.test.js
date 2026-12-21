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

test('EpubReader：章节 <link rel=stylesheet> 内联为 <style>（不产生外部 404）', async () => {
  const ws = await makeTempWorkspace();
  try {
    const cssText = '@import url("nested.css"); body { line-height: 1.7; } .cal { background: url("img.png") no-repeat; }';
    const nestedCss = '.inner { color: blue; }';
    const chapterHtml = '<html><head><link rel="stylesheet" type="text/css" href="style.css"/></head><body><p>章节正文</p></body></html>';
    const file = path.join(ws.root, 'styled.epub');
    await fs.writeFile(file, buildEpub({
      chapters: [{ id: 'ch1', title: '第一章', html: chapterHtml }],
      extraFiles: [
        { name: 'OEBPS/style.css', data: cssText },
        { name: 'OEBPS/nested.css', data: nestedCss },
        { name: 'OEBPS/img.png', data: Buffer.from([0x89, 0x50, 0x4e, 0x47]) }, // PNG 魔数
      ],
    }));
    const reader = await createReader('epub').open(file);
    const html = reader.sections[0].html;

    assert.ok(!/<link[^>]*stylesheet/i.test(html), '渲染层不得再引用外部样式表（404 根因）');
    assert.ok(html.includes('<style>'), '样式必须内联为 <style>');
    assert.ok(html.includes('#r-content { line-height: 1.7'), 'body 选择器必须改写为 #r-content（防污染应用外壳）');
    assert.ok(html.includes('data:image/png;base64,'), 'url() 资源必须内联为 data URI');
    assert.ok(html.includes('.inner { color: blue; }'), '@import 必须递归内联');
    await reader.close();
  } finally {
    await ws.cleanup();
  }
});

test('EpubReader：恶意章节 HTML 在进入渲染前被清洗（script/事件属性/伪协议不残留）', async () => {
  const ws = await makeTempWorkspace();
  try {
    const evil = [
      '<html><body>',
      '<h1>章标题</h1><p>正文段落</p>',
      '<script src="pdl-file://%2Ftmp%2Fevil.js"></script>',
      '<img src="x" onerror="window.__xss=1">',
      '<a href="javascript:alert(1)">点我</a>',
      '<iframe src="https://evil.example"></iframe>',
      '<style>@import url("https://evil.example/x.css"); p{color:red}</style>',
      '</body></html>',
    ].join('');
    const file = path.join(ws.root, 'evil.epub');
    await fs.writeFile(file, buildEpub({
      chapters: [{ id: 'ch1', title: '第一章', html: evil }],
    }));
    const reader = await createReader('epub').open(file);
    const html = reader.sections[0].html;
    assert.ok(!/<script/i.test(html), '不得残留 <script>');
    assert.ok(!/onerror/i.test(html), '不得残留 on* 事件属性');
    assert.ok(!/javascript:/i.test(html), '不得残留 javascript: 链接');
    assert.ok(!/pdl-file:/i.test(html), '书内 HTML 不得探测本机 pdl-file 协议');
    assert.ok(!/<iframe/i.test(html), '不得残留 iframe');
    assert.ok(!/evil\.example/.test(html), '外链样式必须剥离');
    assert.ok(html.includes('<h1>章标题</h1>') && html.includes('<p>正文段落</p>'), '正常正文必须保留');
    assert.ok(reader.sections[0].text.includes('正文段落'));
    assert.ok(!reader.sections[0].text.includes('__xss'), '脚本/事件内容不得混入正文文本');
    assert.ok(reader.cfiFor(0, 3).startsWith('epubcfi('), '清洗后 CFI 仍可生成');
    await reader.close();
  } finally {
    await ws.cleanup();
  }
});

test('EpubReader：样式表缺失/外链/超限资源降级为删除引用，不抛错', async () => {
  const ws = await makeTempWorkspace();
  try {
    const chapterHtml = '<html><head>'
      + '<link rel="stylesheet" href="missing.css"/>'
      + '<link rel="stylesheet" href="https://cdn.example.com/x.css"/>'
      + '</head><body><p>正文</p></body></html>';
    const file = path.join(ws.root, 'degraded.epub');
    await fs.writeFile(file, buildEpub({
      chapters: [{ id: 'ch1', title: '第一章', html: chapterHtml }],
    }));
    const reader = await createReader('epub').open(file);
    const html = reader.sections[0].html;
    assert.ok(!/<link[^>]*stylesheet/i.test(html), '缺资源与外链都必须删除而不是保留 404');
    assert.ok(html.includes('<p>正文</p>'), '正文不受影响');
    assert.equal(reader.sections[0].text.includes('正文'), true, '文本提取不受样式处理影响');
    await reader.close();
  } finally {
    await ws.cleanup();
  }
});

test('EpubReader：spine href 带 URL 编码（%20）也能解析到 zip 条目（真机回归）', async () => {
  const ws = await makeTempWorkspace();
  try {
    // 坏法注入：OPF 里 href 用 %20 编码，zip 条目用真实空格——解码前必 404
    const file = path.join(ws.root, 'encoded.epub');
    const buf = buildEpub({
      chapters: [{ id: 'ch 1', title: '第一章', html: '<html><body><p>编码章节</p></body></html>' }],
      encodeChapterHrefs: true,
    });
    await fs.writeFile(file, buf);
    const reader = await createReader('epub').open(file);
    assert.ok(reader.sections.length >= 1, 'URL 编码 href 必须能解析到章节');
    assert.ok(reader.sections[0].text.includes('编码章节'));
    await reader.close();
  } finally {
    await ws.cleanup();
  }
});
