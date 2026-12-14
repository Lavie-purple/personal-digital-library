'use strict';

/**
 * Schema 迁移器（SPEC §9 / 01-开工令 #13）。
 * 规则：
 *  - 每个迁移一个版本号，正向执行，整体事务；执行完登记 schema_version
 *  - 只增不破：已发布版本禁止修改 DDL，改动走新版本
 *  - 禁止降级：库版本高于程序支持版本时拒绝打开（可能是新版程序建的库）
 *  - 时间戳口径：全库统一 UTC ISO-8601（strftime '%Y-%m-%dT%H:%M:%SZ'）
 */

const CURRENT_SCHEMA_VERSION = 9;

const MIGRATIONS = [
  {
    version: 1,
    name: 'core-tables',
    up: (db) => {
      db.exec(`
        CREATE TABLE book (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          title TEXT NOT NULL,
          subtitle TEXT,
          author TEXT,
          author_id INTEGER,                          -- 预留 Author Entity 升级空间（SPEC §9）
          publisher TEXT,
          publication_date TEXT,
          language TEXT,
          isbn TEXT,
          description TEXT,
          cover_path TEXT,
          category_id INTEGER REFERENCES category(id) ON DELETE SET NULL,
          rating INTEGER CHECK (rating BETWEEN 0 AND 5),
          reading_status TEXT NOT NULL DEFAULT 'UNREAD'
            CHECK (reading_status IN ('UNREAD','READING','COMPLETED','PAUSED','ABANDONED')),
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
          updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
          last_read_at TEXT
        );

        CREATE TABLE book_file (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          book_id INTEGER NOT NULL REFERENCES book(id) ON DELETE CASCADE,
          path TEXT NOT NULL UNIQUE,
          filename TEXT NOT NULL,
          format TEXT NOT NULL CHECK (format IN ('pdf','epub','mobi','txt')),
          size INTEGER,
          hash TEXT,                                  -- sha256，扫描/导入时计算（分批后台化）
          file_created_at TEXT,                       -- 文件系统口径：文件创建时间
          file_modified_at TEXT,                      -- 文件系统口径：文件最后修改时间（≠ 记录时间）
          last_scanned_at TEXT,
          status TEXT NOT NULL DEFAULT 'AVAILABLE'
            CHECK (status IN ('AVAILABLE','MISSING','MOVED','DUPLICATE','UNSUPPORTED','ERROR')),
          status_detail TEXT,                         -- 状态原因（错误原文等）
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
        );

        CREATE TABLE meta_field_source (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          entity_type TEXT NOT NULL CHECK (entity_type IN ('book','book_file')),
          entity_id INTEGER NOT NULL,
          field TEXT NOT NULL,
          source TEXT NOT NULL CHECK (source IN ('user','import','filename','external')),
          updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
          UNIQUE (entity_type, entity_id, field)
        );

        CREATE TABLE category (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          parent_id INTEGER REFERENCES category(id) ON DELETE CASCADE,
          name TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
        );

        CREATE TABLE tag (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL UNIQUE
        );

        CREATE TABLE book_tag (
          book_id INTEGER NOT NULL REFERENCES book(id) ON DELETE CASCADE,
          tag_id INTEGER NOT NULL REFERENCES tag(id) ON DELETE CASCADE,
          PRIMARY KEY (book_id, tag_id)
        );

        -- 系统书架是查询口径不落冗余（SPEC §9）；shelf 表登记名称用于与自定义书架混排
        CREATE TABLE shelf (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL UNIQUE,
          kind TEXT NOT NULL CHECK (kind IN ('system','custom')),
          sort_order INTEGER NOT NULL DEFAULT 0
        );

        CREATE TABLE book_shelf (
          book_id INTEGER NOT NULL REFERENCES book(id) ON DELETE CASCADE,
          shelf_id INTEGER NOT NULL REFERENCES shelf(id) ON DELETE CASCADE,
          added_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
          PRIMARY KEY (book_id, shelf_id)
        );

        CREATE TABLE reading_progress (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          book_id INTEGER NOT NULL UNIQUE REFERENCES book(id) ON DELETE CASCADE,
          file_id INTEGER REFERENCES book_file(id) ON DELETE SET NULL,
          progress INTEGER NOT NULL DEFAULT 0 CHECK (progress BETWEEN 0 AND 10000),  -- 万分比；≥9900 视为可自动完成
          position TEXT,                              -- JSON：格式专属定位（PDF{page}/EPUB{cfi}/TXT{line,charOffset}/MOBI{chapterIdx,charOffset}）
          last_opened_at TEXT,
          total_reading_time_ms INTEGER NOT NULL DEFAULT 0,
          last_session_duration_ms INTEGER NOT NULL DEFAULT 0
        );

        -- 阅读时长的唯一数据源（单口径，SPEC §9）
        CREATE TABLE reading_session (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          book_id INTEGER NOT NULL REFERENCES book(id) ON DELETE CASCADE,
          file_id INTEGER REFERENCES book_file(id) ON DELETE SET NULL,
          started_at TEXT NOT NULL,
          ended_at TEXT,
          duration_ms INTEGER
        );

        CREATE TABLE annotation (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          book_id INTEGER NOT NULL REFERENCES book(id) ON DELETE CASCADE,
          file_id INTEGER REFERENCES book_file(id) ON DELETE SET NULL,
          type TEXT NOT NULL CHECK (type IN ('highlight','note','bookmark')),
          content TEXT,                               -- 用户笔记正文
          selected_text TEXT,                         -- 原文引文
          locator TEXT NOT NULL,                      -- JSON：格式专属定位，点击笔记回原文的依据
          color TEXT,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
          updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
        );

        -- 操作日志：只追加，禁止 UPDATE/DELETE（SPEC §3 锁死项 9）
        CREATE TABLE operation_journal (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ts TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
          action TEXT NOT NULL,
          target TEXT NOT NULL,
          path_from TEXT,
          path_to TEXT,
          result TEXT NOT NULL CHECK (result IN ('OK','ERROR')),
          detail TEXT                                 -- JSON：错误原文 / 附加信息
        );

        CREATE TABLE scan_checkpoint (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          root TEXT NOT NULL UNIQUE,
          batch_no INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running','done','aborted')),
          updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
        );

        CREATE TABLE kv (
          key TEXT PRIMARY KEY,
          value TEXT
        );

        CREATE INDEX idx_book_title        ON book(title);
        CREATE INDEX idx_book_author       ON book(author);
        CREATE INDEX idx_book_category     ON book(category_id);
        CREATE INDEX idx_book_file_book    ON book_file(book_id);
        CREATE INDEX idx_book_file_hash    ON book_file(hash);
        CREATE INDEX idx_book_file_status  ON book_file(status);
        CREATE INDEX idx_journal_ts        ON operation_journal(ts);

        INSERT INTO shelf (name, kind, sort_order) VALUES
          ('最近加入', 'system', 1),
          ('最近阅读', 'system', 2),
          ('正在阅读', 'system', 3),
          ('未开始',   'system', 4),
          ('已读',     'system', 5),
          ('暂停',     'system', 6),
          ('弃读',     'system', 7),
          ('收藏',     'system', 8),
          ('未分类',   'system', 9);
      `);
    },
  },
  {
    version: 2,
    name: 'review-queue-and-normalized-columns',
    up: (db) => {
      db.exec(`
        -- Needs Review 队列（SPEC §13：likely/possible 不得自动合并，等用户确认）
        CREATE TABLE review_queue (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          existing_book_id INTEGER NOT NULL REFERENCES book(id) ON DELETE CASCADE,
          incoming_book_id INTEGER NOT NULL REFERENCES book(id) ON DELETE CASCADE,
          incoming_file_id INTEGER NOT NULL REFERENCES book_file(id) ON DELETE CASCADE,
          match_type TEXT NOT NULL CHECK (match_type IN ('likely_same_book','possible_same_book')),
          score INTEGER,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
          resolved_at TEXT,
          resolution TEXT CHECK (resolution IN ('merged','rejected'))
        );

        -- 归一化列：去重查询的索引基础（禁止 O(n²) 的关键）
        ALTER TABLE book ADD COLUMN norm_title TEXT;
        ALTER TABLE book ADD COLUMN norm_author TEXT;
        CREATE INDEX idx_book_norm_title_author ON book(norm_title, norm_author);
        CREATE INDEX idx_book_isbn ON book(isbn);
        CREATE INDEX idx_book_file_path_prefix ON book_file(path);
      `);
      // 存量数据回填归一化列（当前均为空库，仍按可重跑逻辑写）
      const normalize = require('../util/normalize').normalizeText;
      const rows = db.prepare('SELECT id, title, author FROM book').all();
      const update = db.prepare('UPDATE book SET norm_title = ?, norm_author = ? WHERE id = ?');
      for (const row of rows) {
        update.run(normalize(row.title), normalize(row.author), row.id);
      }
    },
  },
  {
    version: 3,
    name: 'fts-search',
    up: (db) => {
      db.exec(`
        CREATE VIRTUAL TABLE fts_books USING fts5(
          book_id UNINDEXED,
          title, author, description,
          tokenize='unicode61 remove_diacritics 2'
        );

        CREATE VIRTUAL TABLE fts_fulltext USING fts5(
          book_id UNINDEXED,
          file_id UNINDEXED,
          content,
          tokenize='unicode61 remove_diacritics 2'
        );

        INSERT INTO fts_books (book_id, title, author, description)
          SELECT id, title, COALESCE(author,''), COALESCE(description,'') FROM book;
      `);
    },
  },

  {
    version: 4,
    name: 'fts-books-sync-triggers',
    description: 'fts_books 同步触发器：v3 只在迁移时快照一次书目，此后新导入/改名/删除都不进元数据索引（真机潜在缺陷）',
    up: (db) => {
      db.exec(`
        CREATE TRIGGER trg_book_fts_insert AFTER INSERT ON book BEGIN
          INSERT INTO fts_books (book_id, title, author, description)
          VALUES (new.id, new.title, COALESCE(new.author,''), COALESCE(new.description,''));
        END;
        CREATE TRIGGER trg_book_fts_update AFTER UPDATE OF title, author, description ON book BEGIN
          DELETE FROM fts_books WHERE book_id = new.id;
          INSERT INTO fts_books (book_id, title, author, description)
          VALUES (new.id, new.title, COALESCE(new.author,''), COALESCE(new.description,''));
        END;
        CREATE TRIGGER trg_book_fts_delete AFTER DELETE ON book BEGIN
          DELETE FROM fts_books WHERE book_id = old.id;
        END;
      `);
    },
  },


  {
    version: 5,
    name: 'meta-source-ai',
    description: "meta_field_source.source 枚举加入 'ai'（AI 元数据补全，SPEC v1.2）；SQLite 无法改 CHECK，走表重建",
    up: (db) => {
      db.exec(`
        CREATE TABLE meta_field_source_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          entity_type TEXT NOT NULL CHECK (entity_type IN ('book','book_file')),
          entity_id INTEGER NOT NULL,
          field TEXT NOT NULL,
          source TEXT NOT NULL CHECK (source IN ('user','import','filename','external','ai')),
          updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
          UNIQUE (entity_type, entity_id, field)
        );
        INSERT INTO meta_field_source_new (id, entity_type, entity_id, field, source, updated_at)
          SELECT id, entity_type, entity_id, field, source, updated_at FROM meta_field_source;
        DROP TABLE meta_field_source;
        ALTER TABLE meta_field_source_new RENAME TO meta_field_source;
      `);
    },
  },
  {
    version: 6,
    name: 'annotation-concepts',
    description: 'annotation.concepts 概念标签（知识视角 R3，JSON 数组字符串；R 视角方向稿用户拍板 R2+R3 组合）',
    up: (db) => {
      db.exec(`ALTER TABLE annotation ADD COLUMN concepts TEXT;`);
    },
  },

  {
    version: 7,
    name: 'fts-cjk-tokenization',
    description: 'CJK 全文检索修复：unicode61 将连续中文视为整段 token，中文部分词检索从未生效（系统测试抓出）。fts_books/fts_fulltext 重建为 CJK 字间空格内容，触发器改用 cjk_space()。',
    up: (db) => {
      db.exec(`
        DROP TRIGGER IF EXISTS trg_book_fts_insert;
        DROP TRIGGER IF EXISTS trg_book_fts_update;
        DROP TRIGGER IF EXISTS trg_book_fts_delete;
        CREATE TRIGGER trg_book_fts_insert AFTER INSERT ON book BEGIN
          INSERT INTO fts_books (book_id, title, author, description) VALUES (new.id, cjk_space(new.title), cjk_space(COALESCE(new.author,'')), cjk_space(COALESCE(new.description,'')));
        END;
        CREATE TRIGGER trg_book_fts_update AFTER UPDATE OF title, author, description ON book BEGIN
          DELETE FROM fts_books WHERE book_id = new.id;
          INSERT INTO fts_books (book_id, title, author, description) VALUES (new.id, cjk_space(new.title), cjk_space(COALESCE(new.author,'')), cjk_space(COALESCE(new.description,'')));
        END;
        CREATE TRIGGER trg_book_fts_delete AFTER DELETE ON book BEGIN
          DELETE FROM fts_books WHERE book_id = old.id;
        END;
        DROP TABLE IF EXISTS fts_books;
        CREATE VIRTUAL TABLE fts_books USING fts5(
          book_id UNINDEXED,
          title, author, description,
          tokenize='unicode61 remove_diacritics 2'
        );
        INSERT INTO fts_books (book_id, title, author, description)
          SELECT id, cjk_space(title), cjk_space(COALESCE(author,'')), cjk_space(COALESCE(description,'')) FROM book;
        DROP TABLE IF EXISTS fts_fulltext;
        CREATE VIRTUAL TABLE fts_fulltext USING fts5(
          book_id UNINDEXED,
          file_id UNINDEXED,
          content,
          tokenize='unicode61 remove_diacritics 2'
        );
      `);
    },
  },
  {
    version: 8,
    name: 'fts-triggers-recreate',
    description: '补建 fts_books 触发器：v7 转写时遗漏 CREATE TRIGGER（真实库已跑过残缺 v7，触发器处于删除状态），并重刷 fts_books 内容。',
    up: (db) => {
      db.exec(`
        DROP TRIGGER IF EXISTS trg_book_fts_insert;
        DROP TRIGGER IF EXISTS trg_book_fts_update;
        DROP TRIGGER IF EXISTS trg_book_fts_delete;
        CREATE TRIGGER trg_book_fts_insert AFTER INSERT ON book BEGIN
          INSERT INTO fts_books (book_id, title, author, description) VALUES (new.id, cjk_space(new.title), cjk_space(COALESCE(new.author,'')), cjk_space(COALESCE(new.description,'')));
        END;
        CREATE TRIGGER trg_book_fts_update AFTER UPDATE OF title, author, description ON book BEGIN
          DELETE FROM fts_books WHERE book_id = new.id;
          INSERT INTO fts_books (book_id, title, author, description) VALUES (new.id, cjk_space(new.title), cjk_space(COALESCE(new.author,'')), cjk_space(COALESCE(new.description,'')));
        END;
        CREATE TRIGGER trg_book_fts_delete AFTER DELETE ON book BEGIN
          DELETE FROM fts_books WHERE book_id = old.id;
        END;
        DELETE FROM fts_books;
        INSERT INTO fts_books (book_id, title, author, description)
          SELECT id, cjk_space(title), cjk_space(COALESCE(author,'')), cjk_space(COALESCE(description,'')) FROM book;
      `);
    },
  },
  {
    version: 9,
    name: 'review-queue-missing-file',
    description: 'review_queue 支持 missing_file（Library Package 导入缺失文件 / 路径失效待重新定位）：incoming_book_id/incoming_file_id 可空 + detail 列 + resolution 增 relinked',
    up: (db) => {
      db.exec(`
        CREATE TABLE review_queue_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          existing_book_id INTEGER NOT NULL REFERENCES book(id) ON DELETE CASCADE,
          incoming_book_id INTEGER REFERENCES book(id) ON DELETE CASCADE,
          incoming_file_id INTEGER REFERENCES book_file(id) ON DELETE CASCADE,
          match_type TEXT NOT NULL CHECK (match_type IN ('likely_same_book','possible_same_book','missing_file')),
          score INTEGER,
          detail TEXT,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
          resolved_at TEXT,
          resolution TEXT CHECK (resolution IN ('merged','rejected','relinked'))
        );
        INSERT INTO review_queue_new (id, existing_book_id, incoming_book_id, incoming_file_id, match_type, score, created_at, resolved_at, resolution)
          SELECT id, existing_book_id, incoming_book_id, incoming_file_id, match_type, score, created_at, resolved_at, resolution FROM review_queue;
        DROP TABLE review_queue;
        ALTER TABLE review_queue_new RENAME TO review_queue;
      `);
    },
  },

];

/**
 * 按版本号顺序执行未应用的迁移。
 * @param {import('better-sqlite3').Database} db
 * @returns {number[]} 本次实际应用的版本号列表
 */
function runMigrations(db) {
  // v7 触发器依赖 cjk_space UDF——防御性注册（重复注册会抛错，吞掉即可）
  try { db.function('cjk_space', (t) => require('../util/cjk').cjkSpaced(t)); } catch { /* 已注册 */ }
  // 顺序守卫：迁移必须按版本号升序排列（排列错误 = 全新库上先跑依赖表的新版本）
  for (let i = 1; i < MIGRATIONS.length; i++) {
    if (MIGRATIONS[i].version <= MIGRATIONS[i - 1].version) {
      throw new Error(`迁移数组顺序错误：${MIGRATIONS[i - 1].version} 之后出现 ${MIGRATIONS[i].version}`);
    }
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_version (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
    )
  `);
  const current = db.prepare('SELECT MAX(version) AS v FROM schema_version').get().v || 0;
  if (current > CURRENT_SCHEMA_VERSION) {
    throw new Error(
      `数据库版本 ${current} 高于程序支持的版本 ${CURRENT_SCHEMA_VERSION}，禁止降级打开` +
        `（该库可能由更新版本的程序创建）`
    );
  }
  const applied = [];
  for (const migration of MIGRATIONS) {
    if (migration.version <= current) continue;
    db.transaction(() => {
      migration.up(db);
      db.prepare('INSERT INTO schema_version (version, name) VALUES (?, ?)').run(
        migration.version,
        migration.name
      );
    })();
    applied.push(migration.version);
  }
  return applied;
}

module.exports = { runMigrations, CURRENT_SCHEMA_VERSION, MIGRATIONS };
