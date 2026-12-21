'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { sanitizeReaderHtml, isSafeUrl } = require('../src/core/reader/html-sanitize');

test('sanitizeReaderHtml：危险元素连内容剔除，正常排版保留', () => {
  const html = [
    '<html><body>',
    '<h1>标题</h1><p class="lead">正文<strong>重点</strong></p>',
    '<script>window.__xss=1</script>',
    '<script src="pdl-file://%2Ftmp%2Fevil.js"></script>',
    '<iframe src="https://evil.example/x"></iframe>',
    '<object data="x.swf"><p>object 内容</p></object>',
    '<embed src="x">',
    '<svg onload="alert(1)"><script>alert(2)</script><text>向量字</text></svg>',
    '<form action="https://evil.example"><input value="x"><button>提交</button></form>',
    '</body></html>',
  ].join('');
  const out = sanitizeReaderHtml(html);
  assert.ok(out.includes('<h1>标题</h1>'));
  assert.ok(out.includes('<p class="lead">正文<strong>重点</strong></p>'));
  for (const bad of [/<script/i, /<iframe/i, /<object/i, /<embed/i, /<svg/i, /<form/i, /<input/i, /<button/i, /onload/i, /window\.__xss/, /alert\(/, /向量字/]) {
    assert.ok(!bad.test(out), `不得残留危险内容：${bad} → ${out}`);
  }
});

test('sanitizeReaderHtml：事件属性与伪协议（含实体混淆/大小写/控制字符）全部剔除', () => {
  const html = [
    '<p ONCLICK="alert(1)" onmouseover=alert(2)>安全</p>',
    '<img src="data:image/png;base64,iVBORw0KGgo=" onerror="alert(3)" alt="图">',
    '<a href="javascript:alert(1)">链接1</a>',
    '<a href="java&#115;cript:alert(2)">链接2</a>',
    '<a href="JaVa\tScRiPt:alert(3)">链接3</a>',
    '<a href="vbscript:msgbox(1)">链接4</a>',
    '<a href="https://example.com/a?b=1">正常链接</a>',
    '<a href="#note-1">锚点</a>',
    '<img src="pdl-file://%2Fetc%2Fpasswd">',
    '<img src="file:///C:/Windows/win.ini">',
    '<img src="data:image/svg+xml;base64,PHN2Zz4=">',
    '<div style="width:10px" onanimationstart="alert(4)">块</div>',
  ].join('');
  const out = sanitizeReaderHtml(html);
  assert.ok(out.includes('<p>安全</p>'), out);
  assert.ok(out.includes('onerror') === false);
  assert.ok(out.includes('onclick') === false && out.includes('onclick') === false && !/on\w+\s*=/i.test(out), out);
  assert.ok(!/javascript:/i.test(out));
  assert.ok(!/vbscript:/i.test(out));
  assert.ok(!/pdl-file:/i.test(out));
  assert.ok(!/file:\/\//i.test(out));
  assert.ok(!/data:image\/svg\+xml/i.test(out));
  assert.ok(out.includes('<a href="https://example.com/a?b=1">正常链接</a>'), out);
  assert.ok(out.includes('<a href="#note-1">锚点</a>'), out);
  assert.ok(out.includes('src="data:image/png;base64,iVBORw0KGgo="'), '安全的内联图片必须保留');
  assert.ok(out.includes('<div style="width:10px">块</div>'), out);
});

test('sanitizeReaderHtml：style 属性与 <style> 块禁止外联/可执行构造', () => {
  const html = [
    '<style>@import url("https://evil.example/x.css"); p { color: red; background: url(https://evil.example/a.png); }</style>',
    '<p style="color: blue">蓝</p>',
    '<p style="background:url(https://evil.example/p.png)">外联背景</p>',
    '<p style="width: expression(alert(1))">表达式</p>',
    '<p style="background:url(data:image/png;base64,iVBORw0KGgo=)">内联背景</p>',
  ].join('');
  const out = sanitizeReaderHtml(html);
  assert.ok(!/evil\.example/.test(out), out);
  assert.ok(!/expression\(/i.test(out), out);
  assert.ok(out.includes('<p style="color: blue">蓝</p>'));
  assert.ok(out.includes('color: red'), '正常 CSS 规则要保留');
  assert.ok(out.includes('data:image/png;base64'), 'data:image 背景允许保留');
  assert.ok(out.includes('内联背景'));
});

test('sanitizeReaderHtml：未知标签去壳留字，引号内 > 不截断标签，自闭合非空元素补齐', () => {
  assert.equal(sanitizeReaderHtml('<custom-tag>保留文字</custom-tag>'), '保留文字');
  assert.equal(sanitizeReaderHtml('<p title="a>b">正文</p>'), '<p title="a&gt;b">正文</p>');
  assert.equal(sanitizeReaderHtml('<div/>'), '<div></div>');
  assert.equal(sanitizeReaderHtml('<br>'), '<br />');
  assert.equal(sanitizeReaderHtml('<!-- 注释 -->正文'), '正文');
  assert.equal(sanitizeReaderHtml('<!doctype html><p>x</p>'), '<p>x</p>');
});

test('isSafeUrl：协议白名单（图片单独口径）', () => {
  assert.equal(isSafeUrl('https://a.example/x.png', { image: true }), true);
  assert.equal(isSafeUrl('relative/path.png', { image: true }), true);
  assert.equal(isSafeUrl('data:image/png;base64,AAAA', { image: true }), true);
  assert.equal(isSafeUrl('data:image/svg+xml;base64,AAAA', { image: true }), false);
  assert.equal(isSafeUrl('pdl-file://%2Fsecret', { image: true }), false);
  assert.equal(isSafeUrl('javascript:alert(1)', { image: true }), false);
  assert.equal(isSafeUrl('mailto:a@b.c'), true);
  assert.equal(isSafeUrl('data:text/html;base64,AAAA'), false);
  assert.equal(isSafeUrl('file:///C:/x'), false);
});
