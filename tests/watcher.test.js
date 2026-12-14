'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs/promises');
const { makeTempWorkspace, makeTestContext, lastJournal } = require('./helpers');
const { WatcherService, DEBOUNCE_MS } = require('../src/core/services/watcher.service');

function waitFor(fn, timeout = 8000, interval = 50) {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const tick = async () => {
      try {
        const value = await fn();
        if (value) return resolve(value);
      } catch (err) {
        return reject(err);
      }
      if (Date.now() - startedAt > timeout) return reject(new Error('waitFor 超时'));
      setTimeout(tick, interval);
    };
    tick();
  });
}

test('Watcher 常量：去抖默认 500ms；无库根不启动监听', async () => {
  assert.equal(DEBOUNCE_MS, 500);
  const fakeScanner = { syncChangedPaths: async () => ({}) };
  const watcher = new WatcherService({ scanner: fakeScanner });
  await watcher.start([]);
  assert.equal(watcher.running, false);
  assert.deepEqual(watcher.roots, []);
  await watcher.stop();
});

test('增量对账 syncChangedPaths：新增导入/重命名自动重连/删除 MISSING/原位恢复，不触碰未变文件', async () => {
  const ws = await makeTempWorkspace();
  try {
    const root = path.join(ws.root, 'library');
    await fs.mkdir(root, { recursive: true });
    const { scanner } = makeTestContext(ws);
    const aPath = path.join(root, 'a.txt');
    const bPath = path.join(root, 'b.txt');
    await fs.writeFile(aPath, 'alpha book');
    await fs.writeFile(bPath, 'beta book');
    await scanner.scanRoots([root]);

    // 新增文件：增量导入，未变行不被重扫/改动
    const before = ws.db.prepare("SELECT path, last_scanned_at, status FROM book_file ORDER BY path").all();
    const cPath = path.join(root, 'c.txt');
    await fs.writeFile(cPath, 'gamma book');
    const added = await scanner.syncChangedPaths([root], [cPath]);
    assert.equal(added.imported, 1);
    assert.ok(ws.db.prepare('SELECT 1 FROM book_file WHERE path = ?').get(cPath));
    const unchanged = ws.db.prepare('SELECT path, last_scanned_at, status FROM book_file WHERE path IN (?, ?) ORDER BY path').all(aPath, bPath);
    assert.deepEqual(unchanged, before.filter((r) => r.path === aPath || r.path === bPath));

    // 外部重命名：旧路径失效 + 新路径出现同一批 → 同根唯一 hash 自动重连
    const dPath = path.join(root, 'd.txt');
    await fs.rename(aPath, dPath);
    const renamed = await scanner.syncChangedPaths([root], [aPath, dPath]);
    assert.equal(renamed.reconnected, 1);
    assert.equal(ws.db.prepare('SELECT path FROM book_file WHERE path IN (?, ?)').get(aPath, dPath).path, dPath);
    assert.equal(lastJournal(ws.db).action, 'external_rename');

    // 外部删除 → MISSING + 缺失 review
    await fs.unlink(bPath);
    const deleted = await scanner.syncChangedPaths([root], [bPath]);
    assert.equal(deleted.missing, 1);
    const missRow = ws.db.prepare('SELECT status, status_detail FROM book_file WHERE path = ?').get(bPath);
    assert.equal(missRow.status, 'MISSING');
    assert.match(missRow.status_detail, /原路径不存在/);
    assert.equal(ws.db.prepare("SELECT COUNT(*) n FROM review_queue WHERE match_type = 'missing_file' AND resolved_at IS NULL").get().n, 1);

    // 原位恢复 → AVAILABLE + review relinked + journal external_restore
    await fs.writeFile(bPath, 'beta book');
    const restored = await scanner.syncChangedPaths([root], [bPath]);
    assert.equal(restored.reconnected, 1);
    assert.equal(ws.db.prepare('SELECT status FROM book_file WHERE path = ?').get(bPath).status, 'AVAILABLE');
    assert.equal(lastJournal(ws.db).action, 'external_restore');
    assert.equal(ws.db.prepare("SELECT COUNT(*) n FROM review_queue WHERE match_type = 'missing_file' AND resolved_at IS NULL").get().n, 0);

    // 关闭自动导入：新文件不计入库，留待确认
    const ePath = path.join(root, 'e.txt');
    await fs.writeFile(ePath, 'epsilon book');
    const pending = await scanner.syncChangedPaths([root], [ePath], { allowNewImport: false });
    assert.equal(pending.pendingImport, 1);
    assert.equal(ws.db.prepare('SELECT 1 FROM book_file WHERE path = ?').get(ePath), undefined);
  } finally {
    await ws.cleanup();
  }
});

test('Watcher 真实监听（chokidar）：新增/重命名/删除自动增量同步', async () => {
  const ws = await makeTempWorkspace();
  const watcherRef = { current: null };
  try {
    const root = path.join(ws.root, 'library');
    await fs.mkdir(root, { recursive: true });
    const { scanner } = makeTestContext(ws);
    const watcher = new WatcherService({ scanner, debounceMs: 300 });
    watcherRef.current = watcher;
    await watcher.start([root]);
    assert.equal(watcher.running, true);

    const f1 = path.join(root, 'watch1.txt');
    await fs.writeFile(f1, 'watched content');
    await waitFor(() => ws.db.prepare('SELECT 1 FROM book_file WHERE path = ?').get(f1));
    const row = ws.db.prepare("SELECT id, book_id, status FROM book_file WHERE path = ?").get(f1);
    assert.equal(row.status, 'AVAILABLE');

    // 外部重命名 → 自动改路径 + journal
    const f2 = path.join(root, 'watch1-renamed.txt');
    await fs.rename(f1, f2);
    await waitFor(() => ws.db.prepare('SELECT 1 FROM book_file WHERE id = ? AND path = ?').get(row.id, f2));
    assert.equal(lastJournal(ws.db).action, 'external_rename');

    // 外部删除 → MISSING + 缺失 review
    await fs.unlink(f2);
    await waitFor(() => ws.db.prepare('SELECT 1 FROM book_file WHERE id = ? AND status = ?').get(row.id, 'MISSING'));
    const review = ws.db.prepare("SELECT detail FROM review_queue WHERE incoming_file_id = ? AND match_type = 'missing_file' AND resolved_at IS NULL").get(row.id);
    assert.ok(review);
    assert.equal(JSON.parse(review.detail).expectedPath, f2);
  } finally {
    if (watcherRef.current) await watcherRef.current.stop();
    await ws.cleanup();
  }
});

test('Watcher 去抖批处理：连续事件合并为一次 syncChangedPaths，不调用全量扫描', async () => {
  const ws = await makeTempWorkspace();
  const watcherRef = { current: null };
  try {
    const root = path.join(ws.root, 'library');
    await fs.mkdir(root, { recursive: true });
    const calls = [];
    const fakeScanner = {
      syncChangedPaths: async (roots, paths, opts) => {
        calls.push({ roots, paths, opts });
        return { imported: paths.length };
      },
      scanRoots: async () => {
        throw new Error('禁止全库重扫');
      },
      reconcileChanges: async () => {
        throw new Error('禁止全量对账');
      },
    };
    const watcher = new WatcherService({ scanner: fakeScanner, debounceMs: 120 });
    watcherRef.current = watcher;
    await watcher.start([root]);
    const files = ['one.txt', 'two.txt', 'three.txt'].map((n) => path.join(root, n));
    await Promise.all(files.map((p) => fs.writeFile(p, `content of ${path.basename(p)}`)));
    await waitFor(() => calls.length >= 1 && calls[0].paths.length === 3, 6000);
    assert.equal(calls.length, 1, '500ms 窗口内的连续写入应合并为一批');
    assert.deepEqual([...calls[0].paths].sort(), [...files].sort());
    assert.equal(calls[0].opts.allowNewImport, true);
  } finally {
    if (watcherRef.current) await watcherRef.current.stop();
    await ws.cleanup();
  }
});
