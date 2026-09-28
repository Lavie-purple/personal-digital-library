'use strict';

const { TxtReader } = require('./txt-reader');
const { EpubReader } = require('./epub-reader');
const { PdfReader } = require('./pdf-reader');

/** 阅读器工厂（SPEC §16：业务层只依赖 ReaderAdapter，格式实现在这里装配）。 */
function createReader(format) {
  switch (format) {
    case 'txt':
      return new TxtReader();
    case 'epub':
      return new EpubReader();
    case 'pdf':
      return new PdfReader();
    default:
      throw new Error(`暂无 ${format} 阅读适配器（MOBI 随派生渲染一并交付）`);
  }
}

module.exports = { createReader, TxtReader, EpubReader, PdfReader };
