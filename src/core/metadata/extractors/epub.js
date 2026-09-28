'use strict';

const fsp = require('node:fs/promises');
const path = require('node:path');
const { XMLParser } = require('fast-xml-parser');
const { readZipEntry, listEntries } = require('../../util/zip');

const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_' });

function asArray(value) {
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
}

function textContent(value) {
  const items = asArray(value);
  const texts = items
    .map((v) => {
      // fast-xml-parser 会把纯数字文本解析成 number（如 ISBN），必须一并接受
      if (typeof v === 'string' || typeof v === 'number') return String(v);
      return v && typeof v === 'object' ? v['#text'] : null;
    })
    .filter((t) => t != null && String(t).trim() !== '');
  return texts.length ? texts.map((t) => String(t)).join(', ') : null;
}

/**
 * EPUB 提取器：container.xml → OPF → Dublin Core 元数据 + 封面（epub2 meta name=cover / epub3 properties=cover-image 两条路径）。
 * 抛错即视为损坏文件（由 ImportService 降级处理）。
 */
async function extractEpub(filePath) {
  const zip = await fsp.readFile(filePath);
  const container = parser.parse(readZipEntry(zip, 'META-INF/container.xml').toString('utf8'));
  const rootfiles = asArray(container.container?.rootfiles?.rootfile);
  const rootfilePath = rootfiles[0]?.['@_full-path'];
  if (!rootfilePath) throw new Error('container.xml 缺少 rootfile，OPF 路径未知');

  const opf = parser.parse(readZipEntry(zip, rootfilePath).toString('utf8'));
  const metadata = opf.package?.metadata;
  if (!metadata) throw new Error('OPF 缺少 metadata');

  const fields = {};
  const title = textContent(metadata['dc:title']);
  if (title) fields.title = title;
  const author = textContent(metadata['dc:creator']);
  if (author) fields.author = author;
  const language = textContent(metadata['dc:language']);
  if (language) fields.language = language;
  const publisher = textContent(metadata['dc:publisher']);
  if (publisher) fields.publisher = publisher;
  const date = textContent(metadata['dc:date']);
  if (date) fields.publicationDate = date;
  const description = textContent(metadata['dc:description']);
  if (description) fields.description = description;

  // ISBN：优先 opf:scheme=ISBN，否则按 13 位格式识别
  for (const identifier of asArray(metadata['dc:identifier'])) {
    const scheme = identifier && typeof identifier === 'object' ? identifier['@_opf:scheme'] : null;
    const value = textContent(identifier);
    if (!value) continue;
    if ((scheme && /isbn/i.test(scheme)) || /^97[89][-0-9]{9,}[\dXx]$/.test(value)) {
      fields.isbn = value;
      break;
    }
  }

  // 封面
  const opfDir = path.posix.dirname(rootfilePath);
  const manifestItems = asArray(opf.package?.manifest?.item).map((item) => ({
    id: item['@_id'],
    href: item['@_href'],
    properties: item['@_properties'] || '',
  }));
  const byId = new Map(manifestItems.map((i) => [i.id, i]));
  const legacyMeta = asArray(metadata.meta).find((m) => m?.['@_name'] === 'cover');
  let coverItem = manifestItems.find((i) => i.properties.split(/\s+/).includes('cover-image'));
  if (!coverItem && legacyMeta) coverItem = byId.get(legacyMeta['@_content']);

  let cover = null;
  if (coverItem && coverItem.href) {
    const coverPath = path.posix.join(opfDir === '.' ? '' : opfDir, coverItem.href);
    const coverBuffer = readZipEntry(zip, coverPath);
    const extMatch = /\.(jpe?g|png|gif)$/i.exec(coverItem.href);
    cover = { buffer: coverBuffer, extension: extMatch ? extMatch[1].toLowerCase() : 'jpg' };
  }

  return { fields, cover, info: { opf: rootfilePath } };
}

module.exports = { extractEpub };
