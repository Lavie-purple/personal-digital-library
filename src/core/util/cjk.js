'use strict';

/**
 * CJK 全文检索变换（SPEC v1.13）。
 * 根因：FTS5 unicode61 把连续 CJK 视为单个 token，中文只能整段完全一致命中，
 *       「心理学」永远搜不到「心理学掌控世界」——系统测试（scripts/system-check.js）抓出的最高严重级缺陷。
 * 方案：索引侧把 CJK 字间插空格（单字 token），查询侧对含 CJK 的词做同变换并以短语（"…"）包裹；
 *       CJK 与 ASCII 的边界同样插空格，避免「词SYSCHK4」合并成一个 token。
 * 口径：ASCII 检索行为不变；中文从「整段一致」升级为「连续子串」匹配。
 */

const CJK = /[\u3400-\u4dbf\u4e00-\u9fff]/;
const CJK_G = /([\u3400-\u4dbf\u4e00-\u9fff])(?=[\u3400-\u4dbf\u4e00-\u9fff])/g;

/** 索引侧：CJK 字间插空格（含 CJK↔ASCII 边界）。 */
function cjkSpaced(text) {
  return String(text ?? '')
    .replace(/([\u3400-\u4dbf\u4e00-\u9fff])(?=[\u3400-\u4dbf\u4e00-\u9fff])/g, '$1 ')
    .replace(/([\u3400-\u4dbf\u4e00-\u9fff])(?=[^\s\u3400-\u4dbf\u4e00-\u9fff])/g, '$1 ')
    .replace(/([^\s\u3400-\u4dbf\u4e00-\u9fff])(?=[\u3400-\u4dbf\u4e00-\u9fff])/g, '$1 ');
}

/** FTS5 短语字面量：整词加引号，内部引号双写（杜绝 : - ( ) * OR/AND/NOT 被当成查询语法） */
function ftsPhrase(term) {
  return '"' + String(term).replace(/"/g, '""') + '"';
}

/** 查询侧：所有词一律作为 FTS5 短语字面量；含 CJK 的词先做同变换（字间空格）。 */
function cjkMatchQuery(query) {
  const terms = String(query ?? '')
    .split(/\s+/)
    .filter(Boolean);
  if (!terms.length) return '';
  return terms
    .map((term) => {
      if (!CJK.test(term)) return ftsPhrase(term);
      return ftsPhrase(cjkSpaced(term).trim());
    })
    .join(' ');
}

module.exports = { cjkSpaced, cjkMatchQuery, CJK };
