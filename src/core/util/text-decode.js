'use strict';

/** 共享文本解码：UTF-8 优先，替换符占比超阈值 → GBK 重解码（元数据提取与 TXT 阅读器共用，单口径）。 */
function decodeTextBuffer(buffer) {
  let encoding = 'utf-8';
  let text = buffer.toString('utf8');
  const replacementChars = (text.match(/\uFFFD/g) || []).length;
  if (replacementChars / Math.max(1, text.length) > 0.01) {
    try {
      const gbk = new TextDecoder('gbk').decode(buffer);
      if ((gbk.match(/\uFFFD/g) || []).length < replacementChars) {
        text = gbk;
        encoding = 'gbk';
      }
    } catch {
      // ICU 缺失时保持 utf-8 判定
    }
  }
  return { text, encoding };
}

module.exports = { decodeTextBuffer };
