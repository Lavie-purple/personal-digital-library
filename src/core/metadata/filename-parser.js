'use strict';

const path = require('node:path');

/**
 * 文件名解析（SPEC §12，source=filename）。
 * 支持模式（可增量扩充，规则只进不破）：
 *   书名 - 作者.ext
 *   书名（作者）.ext / 书名 (Author).ext
 *   书名 (2008).ext / 书名 - 作者 (2008).ext
 *   《书名》.ext（剥书名号）
 * 解析不出 Author 就留空——禁止猜（AGENTS.md：事实类信息禁止猜测）。
 */

const YEAR_RE = /(1[89]\d{2}|20\d{2})/;
const BRACKET_AUTHOR_RE = /[（(]\s*([^（）()]{1,40})\s*[）)]/;

/** @returns {{ title: string, author: string | null, year: number | null }} */
function parseFilename(filename) {
  let stem = path.basename(filename).replace(/\.[a-z0-9]+$/i, '');
  stem = stem.replace(/《([^》]*)》/g, '$1').trim();

  let year = null;
  const yearMatch = stem.match(YEAR_RE);
  if (yearMatch) {
    year = Number(yearMatch[1]);
  }

  // 括号作者：书名 (作者) —— 括号里是年份时不当作者；无论是否年份，括号一律剥掉（年份已单独捕获）
  let author = null;
  const bracket = stem.match(BRACKET_AUTHOR_RE);
  if (bracket) {
    if (!YEAR_RE.test(bracket[1])) {
      author = bracket[1].trim() || null;
    }
    stem = stem.replace(bracket[0], ' ');
  }

  // 短横线分隔：书名 - 作者
  const dashParts = stem.split(/\s+-\s+/).map((p) => p.trim()).filter(Boolean);
  let title;
  if (dashParts.length >= 2) {
    title = dashParts[0];
    if (!author) author = dashParts[1] || null;
  } else {
    title = stem.replace(YEAR_RE, '').replace(/[（(][^）)]*[）)]/g, ' ').replace(/\s{2,}/g, ' ').trim();
  }

  return { title: title || '未命名', author, year };
}

module.exports = { parseFilename };
