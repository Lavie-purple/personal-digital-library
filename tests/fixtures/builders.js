'use strict';

const { buildZip } = require('../../src/core/util/zip');

/**
 * 合成测试夹具：按格式规范手工拼字节，不依赖任何外部样例文件。
 * 这些夹具同时验证"我们写入的结构"与"提取器的解析"双向一致。
 */

/** EPUB2（meta name=cover）与 EPUB3（properties=cover-image）两种封面声明；支持多章节 + toc.ncx。 */
function buildEpub({
  title = '三体',
  author = '刘慈欣',
  language = 'zh',
  isbn = '9787536692930',
  publisher = '重庆出版社',
  date = '2008-01',
  description = '地球文明向宇宙发出的第一声啼鸣',
  coverBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]), // JPEG 魔数即够（只验提取不验图像）
  legacyCover = true,
  epub3Cover = true,
  chapters = [{ id: 'ch1', title: '第一章', html: '<html><body><p>第一章内容</p></body></html>' }],
  extraFiles = [],
  encodeChapterHrefs = false,
} = {}) {
  const metaCover = legacyCover ? '<meta name="cover" content="cover-img"/>' : '';
  const chapterManifest = chapters
    // encodeChapterHrefs：模拟真机坏法——OPF href 用 %20 编码，zip 条目名保留真实空格
    .map((c) => `    <item id="${c.id}" href="${encodeChapterHrefs ? c.id.replace(/ /g, '%20') : c.id}.xhtml" media-type="application/xhtml+xml"/>`)
    .join('\n');
  const chapterFiles = chapters.map((c) => ({ name: `OEBPS/${c.id}.xhtml`, data: c.html }));
  const spineRefs = chapters.map((c) => `<itemref idref="${c.id}"/>`).join('');
  const ncxPoints = chapters
    .map((c, i) => `    <navPoint id="np-${i}" playOrder="${i + 1}">
      <navLabel><text>${c.title}</text></navLabel>
      <content src="${c.id}.xhtml"/>
    </navPoint>`)
    .join('\n');
  const opf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" xmlns:dc="http://purl.org/dc/elements/1.1/" unique-identifier="bookid" version="2.0">
  <metadata>
    <dc:title>${title}</dc:title>
    <dc:creator opf:role="aut">${author}</dc:creator>
    <dc:language>${language}</dc:language>
    <dc:identifier id="bookid" opf:scheme="ISBN">${isbn}</dc:identifier>
    <dc:publisher>${publisher}</dc:publisher>
    <dc:date>${date}</dc:date>
    <dc:description>${description}</dc:description>
    ${metaCover}
  </metadata>
  <manifest>
    <item id="cover-img" href="cover.jpg" media-type="image/jpeg"${epub3Cover ? ' properties="cover-image"' : ''}/>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
${chapterManifest}
  </manifest>
  <spine toc="ncx">${spineRefs}</spine>
</package>`;
  const ncx = `<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <head><meta name="dtb:uid" content="${isbn}"/></head>
  <docTitle><text>${title}</text></docTitle>
  <navMap>
${ncxPoints}
  </navMap>
</ncx>`;
  return buildZip([
    { name: 'mimetype', data: 'application/epub+zip' },
    {
      name: 'META-INF/container.xml',
      data: `<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>`,
    },
    { name: 'OEBPS/content.opf', data: opf },
    { name: 'OEBPS/toc.ncx', data: ncx },
    { name: 'OEBPS/cover.jpg', data: coverBytes },
    ...chapterFiles,
    ...extraFiles,
  ]);
}

/** MOBI：PalmDB(78B) + 记录表 + record0（PalmDOC 头 + MOBI 头 + EXTH + fullname）+ 文本记录。 */
function buildMobi({ title = '三体', author = '刘慈欣', publisher = '重庆出版社', text = 'x' } = {}) {
  const titleBuf = Buffer.from(title, 'utf8');
  const authorBuf = Buffer.from(author, 'utf8');
  const publisherBuf = Buffer.from(publisher, 'utf8');
  const textBuf = Buffer.from(text, 'utf8');
  const pad4 = (n) => n + ((4 - (n % 4)) % 4);

  const exthRecords = [
    { type: 100, data: authorBuf },
    { type: 101, data: publisherBuf },
    { type: 503, data: titleBuf },
  ];
  const exthParts = [Buffer.from('EXTH', 'latin1')];
  let bodyLength = 12;
  const recordBodies = exthRecords.map(({ type, data }) => {
    const padded = Buffer.alloc(pad4(data.length));
    data.copy(padded);
    const rec = Buffer.alloc(8 + padded.length);
    rec.writeUInt32BE(type, 0);
    rec.writeUInt32BE(8 + padded.length, 4);
    padded.copy(rec, 8);
    bodyLength += rec.length;
    return rec;
  });
  exthParts.push(Buffer.alloc(8));
  const countIndex = 1;
  // 先占位：EXTH 头 = 魔数(4) + 总长(4) + 记录数(4)
  const exthHeader = Buffer.alloc(12);
  exthHeader.write('EXTH', 0, 'latin1');
  exthHeader.writeUInt32BE(12 + bodyLength - 12, 4);
  exthHeader.writeUInt32BE(exthRecords.length, 8);
  const exth = Buffer.concat([exthHeader, ...recordBodies]);

  const mobiHeaderLength = 248;
  const fullNameOffset = 16 + mobiHeaderLength + exth.length;
  const record0Length = fullNameOffset + titleBuf.length;
  const record0 = Buffer.alloc(record0Length);
  record0.writeUInt16BE(1, 0); // compression = none
  record0.writeUInt32BE(textBuf.length, 4); // text length
  record0.writeUInt16BE(1, 8); // text record count
  record0.writeUInt16BE(4096, 10); // record size
  record0.writeUInt16BE(0, 12); // encryption = none
  record0.write('MOBI', 16, 'latin1');
  record0.writeUInt32BE(mobiHeaderLength, 20);
  record0.writeUInt32BE(2, 24); // mobi type = book
  record0.writeUInt32BE(65001, 28); // encoding = utf8
  record0.writeUInt32BE(1, 32); // unique id
  record0.writeUInt32BE(6, 36); // version
  record0.writeUInt32BE(fullNameOffset, 0x54);
  record0.writeUInt32BE(titleBuf.length, 0x58);
  record0.writeUInt32BE(0x40, 0x80); // EXTH flags = exth present
  exth.copy(record0, 16 + mobiHeaderLength);
  titleBuf.copy(record0, fullNameOffset);

  const textRecord = textBuf;
  const numRecords = 2;
  const recordInfoListOffset = 78;
  const record0Offset = recordInfoListOffset + 8 * numRecords; // 记录数据紧随记录信息表之后
  const record1Offset = record0Offset + record0.length;

  const dbHeader = Buffer.alloc(78);
  dbHeader.write('fixture'.padEnd(32, '\0'), 0, 'latin1');
  dbHeader.write('BOOK', 60, 'latin1');
  dbHeader.write('MOBI', 64, 'latin1');
  dbHeader.writeUInt32BE(1, 68); // unique id seed
  dbHeader.writeUInt32BE(0, 72); // next record list
  dbHeader.writeUInt16BE(numRecords, 76);

  const rec0Info = Buffer.alloc(8);
  rec0Info.writeUInt32BE(record0Offset, 0);
  const rec1Info = Buffer.alloc(8);
  rec1Info.writeUInt32BE(record1Offset, 0);
  return Buffer.concat([dbHeader, rec0Info, rec1Info, record0, textRecord]);
}

/** 最小合法 PDF：目录/页/Info 字典 + xref（偏移程序化计算，保证 xref 精确）；支持多页与书签（大纲）。 */
function buildPdf({ title = 'San Ti', author = 'Liu Cixin', subject = 'Science Fiction Fixture', pages = 1, outline = null } = {}) {
  const escape = (s) => s.replace(/([\\()])/g, '\\$1');
  const bodies = [];
  const ref = (n) => `${n} 0 R`;

  // 对象编号：1 目录、2 页表、页与内容流成对跟随、Info、Outlines 及其条目
  const pageRefs = [];
  const firstPageObj = 3;
  for (let i = 0; i < pages; i++) {
    const pageNum = firstPageObj + i * 2;
    const contentNum = pageNum + 1;
    pageRefs.push(ref(pageNum));
    const content = `BT /F1 12 Tf 72 720 Td (Page ${i + 1}) Tj ET`;
    bodies[pageNum - 1] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${ref(contentNum)} >>`;
    bodies[contentNum - 1] = `<< /Length ${content.length} >>\nstream\n${content}\nendstream`;
  }

  const infoNum = firstPageObj + pages * 2;
  bodies[infoNum - 1] = `<< /Title (${escape(title)}) /Author (${escape(author)}) /Subject (${escape(subject)}) >>`;

  let outlinesNum = null;
  if (outline && outline.length) {
    outlinesNum = infoNum + 1;
    const itemNums = outline.map((_, i) => outlinesNum + 1 + i);
    bodies[outlinesNum - 1] =
      `<< /Type /Outlines /First ${ref(itemNums[0])} /Last ${ref(itemNums[itemNums.length - 1])} /Count ${itemNums.length} >>`;
    outline.forEach((item, i) => {
      const targetPageNum = firstPageObj + item.pageIndex * 2;
      // pdf.js 按 /Next /Prev 链遍历兄弟书签，缺链只会看到第一条
      let node =
        `<< /Title (${escape(item.title)}) /Parent ${ref(outlinesNum)} /Dest [${ref(targetPageNum)} /XYZ null null null]`;
      if (i > 0) node += ` /Prev ${ref(itemNums[i - 1])}`;
      if (i < itemNums.length - 1) node += ` /Next ${ref(itemNums[i + 1])}`;
      node += ' >>';
      bodies[itemNums[i] - 1] = node;
    });
  }

  bodies[0] =
    `<< /Type /Catalog /Pages 2 0 R${outlinesNum ? ` /Outlines ${ref(outlinesNum)} /PageMode /UseOutlines` : ''} >>`;
  bodies[1] = `<< /Type /Pages /Kids [${pageRefs.join(' ')}] /Count ${pages} >>`;

  let body = '%PDF-1.4\n';
  const offsets = [];
  bodies.forEach((obj, i) => {
    offsets.push(body.length);
    body += `${i + 1} 0 obj\n${obj}\nendobj\n`;
  });
  const xrefStart = body.length;
  let xref = `xref\n0 ${bodies.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) xref += `${String(off).padStart(10, '0')} 00000 n \n`;
  const trailer = `trailer\n<< /Size ${bodies.length + 1} /Root 1 0 R /Info ${ref(infoNum)} >>\nstartxref\n${xrefStart}\n%%EOF`;
  return Buffer.from(body + xref + trailer, 'latin1');
}

/** GBK 编码的中文文本字节（"三体"→ C8FD CCE5）。 */
function gbkText(text = '三体') {
  const table = { 三: [0xc8, 0xfd], 体: [0xcc, 0xe5] };
  const out = [];
  for (const ch of text) {
    if (table[ch]) out.push(...table[ch]);
    else out.push(...Buffer.from(ch, 'utf8'));
  }
  return Buffer.from(out);
}

module.exports = { buildEpub, buildMobi, buildPdf, gbkText };
