'use strict';

/** EPUB 段内 CFI：与 htmlToText 偏移严格对齐、生成/解析往返、容错。 */
const test = require('node:test');
const assert = require('node:assert');

const { buildCfi, resolveCfi, buildIndex, htmlToText } = require('../src/core/reader/epub-cfi');

const CHAPTERS = {
  simple: '<html><body><p>第一章 开始</p></body></html>',
  multi: '<html><body><h1>标题</h1><p>第一段。</p><p>第二段。</p></body></html>',
  inline: '<html><body><p>前文<em>强调的词</em>后文</p></body></html>',
  entity: '<html><body><p>Tom &amp; Jerry &#20013;</p></body></html>',
  script: '<html><body><style>p{color:red}</style><script>var a=1;</script><p>正文只有这句</p></body></html>',
  br: '<html><body><p>上行<br/>下行</p></body></html>',
  nested: '<html><body><div><section><p><span>深层文字</span></p></section></div></body></html>',
  malformed: '<html><body><p>未闭合段落<b>粗体</p></body></html>',
  empty: '<html><body></body></html>',
};

test('归一化文本与 htmlToText 逐字符相等（两套偏移对齐的前提）', () => {
  for (const [name, html] of Object.entries(CHAPTERS)) {
    const index = buildIndex(html);
    assert.equal(index.text, htmlToText(html), `${name} 归一化结果与 htmlToText 不一致`);
  }
});

test('简单章节：任意偏移都能往返到同一点', () => {
  const html = CHAPTERS.simple;
  const total = htmlToText(html).length;
  for (let off = 0; off <= total; off++) {
    const cfi = buildCfi(html, 0, off);
    const back = resolveCfi(html, cfi);
    assert.ok(back, `offset ${off} 无法解析：${cfi}`);
    assert.equal(back.sectionIndex, 0);
    assert.equal(back.charOffset, off, `offset ${off} 往返漂移：${cfi} → ${back.charOffset}`);
  }
});

test('CFI 形态符合标准语法（spine 步进 + 段内路径 + 字符偏移）', () => {
  const cfi = buildCfi(CHAPTERS.multi, 3, 5);
  assert.match(cfi, /^epubcfi\(\/6\/\d+!\/[\d/:]+\)$/, cfi);
  // spine 步进 = (sectionIndex + 1) × 2
  assert.ok(cfi.startsWith('epubcfi(/6/8!'), cfi);
});

test('多段落：跨段偏移落在正确的段落文本节点上', () => {
  const html = CHAPTERS.multi;
  const text = htmlToText(html);
  const secondPara = text.indexOf('第二段');
  assert.ok(secondPara > 0);

  const cfi1 = buildCfi(html, 0, 0);
  const cfi2 = buildCfi(html, 0, secondPara);
  assert.notEqual(cfi1, cfi2, '不同段落生成了同一个 CFI');

  const back = resolveCfi(html, cfi2);
  assert.equal(back.charOffset, secondPara, `第二段定位漂移：${back.charOffset} vs ${secondPara}`);
});

test('内联元素：强调词内部的偏移能精确还原', () => {
  const html = CHAPTERS.inline;
  const text = htmlToText(html);
  const at = text.indexOf('强调') + 1;
  const back = resolveCfi(html, buildCfi(html, 0, at));
  assert.equal(back.charOffset, at);
});

test('实体与数字字符引用：解码后的偏移仍然一致', () => {
  const html = CHAPTERS.entity;
  const text = htmlToText(html);
  assert.ok(text.includes('&'));
  const at = text.indexOf('&') + 1;
  const back = resolveCfi(html, buildCfi(html, 0, at));
  assert.equal(back.charOffset, at, `实体后偏移漂移：${back.charOffset} vs ${at}`);
});

test('script/style 内容不参与定位（与 htmlToText 一致）', () => {
  const html = CHAPTERS.script;
  const text = htmlToText(html);
  assert.equal(text, '正文只有这句');
  const back = resolveCfi(html, buildCfi(html, 0, 2));
  assert.equal(back.charOffset, 2);
  assert.equal(back.sectionIndex, 0);
});

test('自闭合标签与深层嵌套：路径可解析', () => {
  for (const html of [CHAPTERS.br, CHAPTERS.nested]) {
    const total = htmlToText(html).length;
    for (const off of [0, Math.floor(total / 2), total]) {
      const back = resolveCfi(html, buildCfi(html, 1, off));
      assert.ok(back, `偏移 ${off} 解析失败`);
      assert.equal(back.sectionIndex, 1);
      assert.ok(Math.abs(back.charOffset - off) <= 2, `偏移 ${off} 漂移过大：${back.charOffset}`);
    }
  }
});

test('畸形 HTML 不抛错，仍可生成与解析', () => {
  const html = CHAPTERS.malformed;
  const cfi = buildCfi(html, 0, 1);
  assert.match(cfi, /^epubcfi\(/);
  const back = resolveCfi(html, cfi);
  assert.ok(back && Number.isFinite(back.charOffset));
});

test('空章节与越界偏移收敛到合法值', () => {
  assert.equal(htmlToText(CHAPTERS.empty), '');
  const cfi = buildCfi(CHAPTERS.empty, 0, 999);
  assert.match(cfi, /^epubcfi\(/);
  const back = resolveCfi(CHAPTERS.empty, cfi);
  assert.ok(back);
  assert.equal(back.charOffset, 0);

  const outOfRange = resolveCfi(CHAPTERS.simple, buildCfi(CHAPTERS.simple, 0, 9999));
  assert.equal(outOfRange.charOffset, htmlToText(CHAPTERS.simple).length);
});

test('非法 CFI 返回 null（由调用方回退旧字段）', () => {
  for (const bad of ['', 'abc', 'epubcfi()', 'epubcfi(/6/0!/2/1:0)', 'epubcfi(/6/4!/99/1:0)', null, undefined]) {
    assert.equal(resolveCfi(CHAPTERS.simple, bad), null, `${bad} 应判为非法`);
  }
});
