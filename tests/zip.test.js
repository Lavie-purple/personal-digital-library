'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { buildZip, readZipEntry, listZipEntryNames, crc32 } = require('../src/core/util/zip');

test('buildZip → readZipEntry：STORED 内容往返一致（含中文名）', () => {
  const zip = buildZip([
    { name: 'mimetype', data: 'application/epub+zip' },
    { name: 'OEBPS/文本.xhtml', data: '<html>三体</html>' },
  ]);
  assert.deepEqual(listZipEntryNames(zip), ['mimetype', 'OEBPS/文本.xhtml']);
  assert.equal(readZipEntry(zip, 'mimetype').toString('utf8'), 'application/epub+zip');
  assert.equal(readZipEntry(zip, 'OEBPS/文本.xhtml').toString('utf8'), '<html>三体</html>');
});

test('crc32：与标准值一致（"hello" → 0x3610a686）', () => {
  assert.equal(crc32(Buffer.from('hello')), 0x3610a686);
});

test('readZipEntry：条目不存在时报错原文', () => {
  const zip = buildZip([{ name: 'a.txt', data: 'x' }]);
  assert.throws(() => readZipEntry(zip, '不存在.txt'), /不存在条目/);
});
