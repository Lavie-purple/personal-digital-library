'use strict';

/** 断电/崩溃遗留会话的计时封顶：防止幽灵会话无限烧表（SPEC §21 失败分支③的兜底）。 */
const ORPHAN_SESSION_CAP_MS = 30 * 60 * 1000;

const clampProgress = (value) => Math.max(0, Math.min(10000, Math.round(Number(value) || 0)));

/**
 * 阅读进度服务（SPEC §16 / §9）。
 * - openBook：封顶收尾幽灵会话 → 建新 session → UNREAD→READING → 返回恢复点
 * - saveProgress：节流保存（节流在 UI 层做，核心层只负责落库）
 * - closeBook：结算时长、更新进度；自动规则仅两条：打开→READING、进度≥9900 且 READING→COMPLETED（手动状态优先）
 */
class ReadingProgressService {
  constructor({ db }) {
    this.db = db;
  }

  openBook(bookId, fileId = null) {
    const now = Date.now();
    const nowIso = new Date(now).toISOString();

    // 幽灵会话收尾（封顶计入总时长，不假装没发生）
    const dangling = this.db
      .prepare('SELECT id, started_at FROM reading_session WHERE book_id = ? AND ended_at IS NULL ORDER BY id')
      .all(bookId);
    if (dangling.length) {
      const closeDangling = this.db.transaction(() => {
        for (const session of dangling) {
          const elapsed = Math.min(Math.max(0, now - Date.parse(session.started_at)), ORPHAN_SESSION_CAP_MS);
          this.db
            .prepare('UPDATE reading_session SET ended_at = ?, duration_ms = ? WHERE id = ?')
            .run(nowIso, elapsed, session.id);
          this.db
            .prepare('UPDATE reading_progress SET total_reading_time_ms = COALESCE(total_reading_time_ms,0) + ? WHERE book_id = ?')
            .run(elapsed, bookId);
        }
      });
      closeDangling();
    }

    const progressRow = this.db.prepare('SELECT * FROM reading_progress WHERE book_id = ?').get(bookId);
    const position = progressRow && progressRow.position ? JSON.parse(progressRow.position) : null;
    const effectiveFileId = fileId ?? (progressRow ? progressRow.file_id : null);

    const run = this.db.transaction(() => {
      const sessionResult = this.db
        .prepare('INSERT INTO reading_session (book_id, file_id, started_at) VALUES (?, ?, ?)')
        .run(bookId, effectiveFileId, nowIso);
      this.db.prepare("UPDATE book SET reading_status = 'READING' WHERE id = ? AND reading_status = 'UNREAD'").run(bookId);
      this.db.prepare('UPDATE book SET last_read_at = ? WHERE id = ?').run(nowIso, bookId);
      this.db
        .prepare('UPDATE reading_progress SET last_opened_at = ?, last_session_duration_ms = 0, file_id = COALESCE(?, file_id) WHERE book_id = ?')
        .run(nowIso, effectiveFileId, bookId);
      return Number(sessionResult.lastInsertRowid);
    });
    const sessionId = run();

    return {
      sessionId,
      resume: position != null,
      position,
      progress: progressRow ? progressRow.progress : 0,
      fileId: effectiveFileId,
    };
  }

  saveProgress(bookId, { fileId = null, locator, progress }) {
    const p = clampProgress(progress);
    const nowIso = new Date().toISOString();
    const run = this.db.transaction(() => {
      this.db
        .prepare(
          'UPDATE reading_progress SET file_id = COALESCE(?, file_id), position = ?, progress = ?, last_opened_at = ? WHERE book_id = ?'
        )
        .run(fileId, locator ? JSON.stringify(locator) : null, p, nowIso, bookId);
      this.db.prepare('UPDATE book SET last_read_at = ? WHERE id = ?').run(nowIso, bookId);
    });
    run();
    return { progress: p, position: locator };
  }

  closeBook(sessionId, { locator = null, progress = null } = {}) {
    const session = this.db.prepare('SELECT * FROM reading_session WHERE id = ?').get(sessionId);
    if (!session) throw new Error(`阅读会话不存在：id=${sessionId}`);
    if (session.ended_at) return { alreadyClosed: true, durationMs: session.duration_ms };

    const now = Date.now();
    const durationMs = Math.max(0, now - Date.parse(session.started_at));
    const bookId = session.book_id;
    const existing = this.db
      .prepare('SELECT position, progress FROM reading_progress WHERE book_id = ?')
      .get(bookId);
    const newProgress = progress != null ? clampProgress(progress) : existing ? existing.progress : 0;
    const newPosition = locator ? JSON.stringify(locator) : existing ? existing.position : null;

    const run = this.db.transaction(() => {
      this.db
        .prepare('UPDATE reading_session SET ended_at = ?, duration_ms = ? WHERE id = ?')
        .run(new Date(now).toISOString(), durationMs, sessionId);
      this.db
        .prepare(
          'UPDATE reading_progress SET total_reading_time_ms = COALESCE(total_reading_time_ms,0) + ?, last_session_duration_ms = ?, position = ?, progress = ?, last_opened_at = ? WHERE book_id = ?'
        )
        .run(durationMs, durationMs, newPosition, newProgress, new Date(now).toISOString(), bookId);
      // 自动规则：≥99% 且处于 READING → COMPLETED；PAUSED/ABANDONED/COMPLETED 等手动/终态一律不覆盖
      if (newProgress >= 9900) {
        this.db.prepare("UPDATE book SET reading_status = 'COMPLETED' WHERE id = ? AND reading_status = 'READING'").run(bookId);
      }
      this.db.prepare('UPDATE book SET last_read_at = ? WHERE id = ?').run(new Date(now).toISOString(), bookId);
    });
    run();
    return { durationMs, progress: newProgress };
  }

  /** 阅读历史（Book Detail 的历史列表数据源）。 */
  listSessions(bookId, { limit = 50 } = {}) {
    return this.db
      .prepare(
        'SELECT id, file_id, started_at, ended_at, duration_ms FROM reading_session WHERE book_id = ? ORDER BY id DESC LIMIT ?'
      )
      .all(bookId, limit);
  }

  /** 阅读统计（SPEC 口径：时长唯一数据源 = reading_session）。 */
  getStats(bookId) {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS sessionCount,
                COALESCE(SUM(duration_ms), 0) AS totalReadingTimeMs,
                COUNT(DISTINCT DATE(started_at)) AS readingDays
         FROM reading_session WHERE ended_at IS NOT NULL AND book_id = ?`
      )
      .get(bookId);
    return row;
  }

  /**
   * 全库阅读统计。口径：只计已结束会话；"今日/本周/连续"按本地时区的开始日期
   * （DATE(started_at, 'localtime')）；连续天数 = 从今天（今天还没读则从昨天）往回的连续有阅读日。
   */
  libraryStats() {
    const one = (sql, ...params) => this.db.prepare(sql).get(...params);
    const todayMs = one(
      `SELECT COALESCE(SUM(duration_ms), 0) AS v FROM reading_session
       WHERE ended_at IS NOT NULL AND DATE(started_at, 'localtime') = DATE('now', 'localtime')`
    ).v;
    const weekMs = one(
      `SELECT COALESCE(SUM(duration_ms), 0) AS v FROM reading_session
       WHERE ended_at IS NOT NULL
         AND DATE(started_at, 'localtime') >= DATE('now', 'localtime', '-6 days')`
    ).v;
    const total = one(
      `SELECT COALESCE(SUM(duration_ms), 0) AS v, COUNT(*) AS n FROM reading_session WHERE ended_at IS NOT NULL`
    );
    const dates = this.db
      .prepare(`SELECT DISTINCT DATE(started_at, 'localtime') AS d FROM reading_session WHERE ended_at IS NOT NULL ORDER BY d DESC`)
      .all()
      .map((r) => r.d);
    let streak = 0;
    const dayMs = 24 * 60 * 60 * 1000;
    const localDate = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const cursor = new Date();
    if (!dates.includes(localDate(cursor))) cursor.setTime(cursor.getTime() - dayMs);
    while (dates.includes(localDate(cursor))) {
      streak += 1;
      cursor.setTime(cursor.getTime() - dayMs);
    }
    const topBooks = this.db
      .prepare(`SELECT b.id, b.title, COALESCE(SUM(rs.duration_ms), 0) AS ms
                FROM reading_session rs JOIN book b ON b.id = rs.book_id
                WHERE rs.ended_at IS NOT NULL
                GROUP BY rs.book_id ORDER BY ms DESC LIMIT 5`)
      .all();
    return { todayMs, weekMs, totalMs: total.v, sessionCount: total.n, streakDays: streak, topBooks };
  }


  /** 近 N 天每日阅读时长（本地时区；缺数据的天补 0）。返回 [{date: YYYY-MM-DD, ms}]。 */
  dailySeries(days = 14) {
    const localDate = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const rows = this.db.prepare(
      `SELECT DATE(started_at, 'localtime') AS d, SUM(duration_ms) AS ms FROM reading_session
       WHERE ended_at IS NOT NULL GROUP BY d`
    ).all();
    const map = new Map(rows.map((r) => [r.d, r.ms]));
    const series = [];
    const now = new Date();
    for (let i = days - 1; i >= 0; i--) {
      const d = new Date(now.getTime() - i * 86400000);
      const key = localDate(d);
      series.push({ date: key, ms: map.get(key) || 0 });
    }
    return series;
  }

  /**
   * 本月阅读报告（数据视角进阶）：本月总时长 / 阅读天数 / 场次 / 日均 / 最常读 / 最活跃一天，
   * 以及上月总时长用于环比。口径与 libraryStats 一致：只计已结束会话，按本地时区归属月份。
   */
  monthlyStats(now = new Date()) {
    const ymOf = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    const month = ymOf(now);
    const prevDate = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const prevMonth = ymOf(prevDate);
    const agg = (m) =>
      this.db
        .prepare(
          `SELECT COALESCE(SUM(duration_ms), 0) AS ms, COUNT(*) AS sessions,
                  COUNT(DISTINCT DATE(started_at, 'localtime')) AS days
           FROM reading_session
           WHERE ended_at IS NOT NULL AND strftime('%Y-%m', started_at, 'localtime') = ?`
        )
        .get(m);
    const cur = agg(month);
    const prev = agg(prevMonth);
    const topBook =
      this.db
        .prepare(
          `SELECT b.id, b.title, COALESCE(SUM(rs.duration_ms), 0) AS ms
           FROM reading_session rs JOIN book b ON b.id = rs.book_id
           WHERE rs.ended_at IS NOT NULL AND strftime('%Y-%m', rs.started_at, 'localtime') = ?
           GROUP BY rs.book_id ORDER BY ms DESC, b.id ASC LIMIT 1`
        )
        .get(month) || null;
    const bestDay =
      this.db
        .prepare(
          `SELECT DATE(started_at, 'localtime') AS date, COALESCE(SUM(duration_ms), 0) AS ms
           FROM reading_session
           WHERE ended_at IS NOT NULL AND strftime('%Y-%m', started_at, 'localtime') = ?
           GROUP BY date ORDER BY ms DESC LIMIT 1`
        )
        .get(month) || null;
    const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
    return {
      month,
      totalMs: cur.ms,
      sessions: cur.sessions,
      readDays: cur.days,
      avgPerDayMs: cur.days ? Math.round(cur.ms / cur.days) : 0,
      prevMonth,
      prevTotalMs: prev.ms,
      topBook,
      bestDay,
      daysInMonth,
    };
  }

  /** 格式分布（口径：非重复文件）。 */
  formatDistribution() {
    return this.db.prepare("SELECT format, COUNT(*) AS n FROM book_file WHERE status != 'DUPLICATE' GROUP BY format ORDER BY n DESC").all();
  }
}

module.exports = ReadingProgressService;
