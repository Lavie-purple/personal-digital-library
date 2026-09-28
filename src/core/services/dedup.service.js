'use strict';

const { normalizeText, diceBigramsScore } = require('../util/normalize');

/** possible_same_book 判定阈值（Dice 百分比）。调整须改 SPEC §13 并补用例。 */
const POSSIBLE_SAME_BOOK_THRESHOLD = 82;
/** 模糊候选上限：前缀索引命中后只对限量候选算相似度，杜绝全表 O(n²)。 */
const FUZZY_CANDIDATE_LIMIT = 100;

/**
 * 四级重复判定（SPEC §13，顺序即优先级）：
 * exact_duplicate（同 hash，不自动删）→ same_book（同 ISBN，自动归并）
 * → likely_same_book（归一化书名+作者精确相等，进 Needs Review）→ possible_same_book（模糊 ≥82，进 Needs Review）。
 */
class DedupService {
  constructor({ db }) {
    this.db = db;
  }

  /** @returns {{type: string, bookId?: number, fileId?: number, score?: number}} */
  findMatch({ hash, isbn, title, author }) {
    if (hash) {
      const same = this.db
        .prepare("SELECT id, book_id FROM book_file WHERE hash = ? AND status != 'DUPLICATE' ORDER BY id LIMIT 1")
        .get(hash);
      if (same) return { type: 'exact_duplicate', bookId: same.book_id, fileId: same.id };
    }

    if (isbn) {
      const byIsbn = this.db.prepare('SELECT id FROM book WHERE isbn = ? ORDER BY id LIMIT 1').get(isbn);
      if (byIsbn) return { type: 'same_book', bookId: byIsbn.id };
    }

    const normTitle = normalizeText(title);
    const normAuthor = normalizeText(author);
    if (normTitle && normAuthor) {
      const byTitleAuthor = this.db
        .prepare('SELECT id FROM book WHERE norm_title = ? AND norm_author = ? ORDER BY id LIMIT 1')
        .get(normTitle, normAuthor);
      if (byTitleAuthor) return { type: 'likely_same_book', bookId: byTitleAuthor.id, score: 100 };
    }

    if (normTitle) {
      // 归一化前缀走索引取候选，再算 Dice——禁止对全库做两两比较
      const prefix = normTitle.slice(0, 4);
      const candidates = this.db
        .prepare('SELECT id, norm_title, norm_author FROM book WHERE norm_title LIKE ? LIMIT ?')
        .all(`${prefix}%`, FUZZY_CANDIDATE_LIMIT);
      let best = null;
      for (const candidate of candidates) {
        // 双方作者都已知且不同 → 即使书名相同也不算可能同书（同名不同作者反例，SPEC §13 反例 2）
        if (normAuthor && candidate.norm_author && normAuthor !== candidate.norm_author) continue;
        const score = diceBigramsScore(normTitle, candidate.norm_title);
        if (score >= POSSIBLE_SAME_BOOK_THRESHOLD && (!best || score > best.score)) {
          best = { type: 'possible_same_book', bookId: candidate.id, score };
        }
      }
      if (best) return best;
    }

    return { type: 'none' };
  }
}

module.exports = DedupService;
module.exports.POSSIBLE_SAME_BOOK_THRESHOLD = POSSIBLE_SAME_BOOK_THRESHOLD;
