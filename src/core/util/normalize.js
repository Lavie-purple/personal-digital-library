'use strict';

/**
 * 文本归一化（去重匹配的基础）：NFKC 折叠 → 小写 → 去空白/标点/符号。
 * 《三体》 / 三体 / "San Ti"？——中文不做音译，仅做同形归一（空格与标点差异视为相同）。
 * @param {string | null | undefined} text
 * @returns {string | null}
 */
function normalizeText(text) {
  if (text == null) return null;
  const s = String(text).normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
  return s === '' ? null : s;
}

/** Dice 二元组相似度：0–100 整数分（possible_same_book 阈值在 DedupService 声明）。 */
function diceBigramsScore(a, b) {
  const x = normalizeText(a);
  const y = normalizeText(b);
  if (!x || !y) return 0;
  if (x === y) return 100;
  if (x.length < 2 || y.length < 2) return x === y ? 100 : 0;
  const grams = new Map();
  for (let i = 0; i < x.length - 1; i++) {
    const g = x.slice(i, i + 2);
    grams.set(g, (grams.get(g) || 0) + 1);
  }
  let hits = 0;
  for (let i = 0; i < y.length - 1; i++) {
    const g = y.slice(i, i + 2);
    const c = grams.get(g) || 0;
    if (c > 0) {
      hits++;
      grams.set(g, c - 1);
    }
  }
  return Math.round((2 * hits * 100) / (x.length - 1 + y.length - 1));
}

module.exports = { normalizeText, diceBigramsScore };
