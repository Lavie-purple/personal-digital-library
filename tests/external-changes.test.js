'use strict';

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs/promises');

const { makeTempWorkspace, makeTestContext, lastJournal } = require('./helpers');
const FileSystemService = require('../src/core/services/file-system.service');

async function setupBook(ws, root, { filename = 'T6-书名.txt', content = '外部变动测试内容 T6' } = {}) {
  await fs.mkdir(root, { recursive: true });
  await fs.writeFile(path.join(root, filename), content, 'utf8');
  const { scanner } = makeTestContext(ws);
  const report = await scanner.scanRoots([root]);
  assert.equal(report.imported, 1);
  const row = ws.db.prepare('SELECT * FROM book_file').get();
  return { scanner, row, filePath: row.path };
}

test('T-08 外部重命名（同根）：自动更新路径 + journal external_rename，不产生重复书', async () => {
  const ws = await makeTempWorkspace();
  try {
    const root = path.join(ws.root, 'library');
    const { scanner, row, filePath } = await setupBook(ws, root);
    const renamed = path.join(root, 'T6-改名后.txt');
    await fs.rename(filePath, renamed);

    const report = await scanner.reconcileChanges([root]);
    assert.equal(report.reconnected, 1);
    assert.equal(report.missing, 0);
    const after = ws.db.prepare('SELECT path, filename, status FROM book_file WHERE id = ?').get(row.id);
    assert.deepEqual(
      { path: after.path, filename: after.filename, status: after.status },
      { path: renamed, filename: 'T6-改名后.txt', status: 'AVAILABLE' }
    );
    const j = lastJournal(ws.db);
    assert.equal(j.action, 'external_rename');
    assert.equal(j.result, 'OK');
    assert.equal(j.path_from, filePath);
    assert.equal(j.path_to, renamed);

    const full = await scanner.scanRoots([root]);
    assert.equal(full.imported, 0, '改名后的文件不得被当成新书导入');
    assert.equal(full.duplicates, 0);
    assert.equal(ws.db.prepare('SELECT COUNT(*) n FROM book').get().n, 1);
    assert.equal(ws.db.prepare('SELECT COUNT(*) n FROM book_file').get().n, 1);
  } finally {
    await ws.cleanup();
  }
});

test('T-06 外部移动（同根子目录）：自动更新路径 + journal external_move', async () => {
  const ws = await makeTempWorkspace();
  try {
    const root = path.join(ws.root, 'library');
    const { scanner, row, filePath } = await setupBook(ws, root);
    const sub = path.join(root, '子目录');
    await fs.mkdir(sub, { recursive: true });
    const moved = path.join(sub, path.basename(filePath));
    await fs.rename(filePath, moved);

    const report = await scanner.scanRoots([root]);
    assert.equal(report.reconnected, 1);
    const after = ws.db.prepare('SELECT path, status FROM book_file WHERE id = ?').get(row.id);
    assert.equal(after.path, moved);
    assert.equal(after.status, 'AVAILABLE');
    const j = lastJournal(ws.db);
    assert.equal(j.action, 'external_move');
    assert.equal(j.path_to, moved);
  } finally {
    await ws.cleanup();
  }
});

test('T-06 跨库根移动：首次 MISSING，再次扫描 MOVED，可一键重连（relink）成功', async () => {
  const ws = await makeTempWorkspace();
  try {
    const rootA = path.join(ws.root, 'rootA');
    const rootB = path.join(ws.root, 'rootB');
    await fs.mkdir(rootB, { recursive: true });
    const { scanner, row, filePath } = await setupBook(ws, rootA);
    const moved = path.join(rootB, 'T6-跨根.txt');
    await fs.rename(filePath, moved);

    const first = await scanner.reconcileChanges([rootA, rootB]);
    assert.equal(first.missing, 1);
    assert.equal(first.reconnected, 0, '跨库根不得自动重连');
    const r1 = ws.db.prepare('SELECT status, status_detail FROM book_file WHERE id = ?').get(row.id);
    assert.equal(r1.status, 'MISSING');
    assert.match(r1.status_detail, /其他库根|同 hash/);
    assert.equal(ws.db.prepare('SELECT path FROM book_file WHERE id = ?').get(row.id).path, filePath, 'DB 路径在确认前不能改');

    const second = await scanner.reconcileChanges([rootA, rootB]);
    assert.equal(second.moved, 1);
    const r2 = ws.db.prepare('SELECT status, status_detail FROM book_file WHERE id = ?').get(row.id);
    assert.equal(r2.status, 'MOVED');
    assert.match(r2.status_detail, /待确认重连/);

    const pending = ws.db.prepare("SELECT * FROM review_queue WHERE match_type = 'missing_file' AND resolved_at IS NULL").all();
    assert.equal(pending.length, 1, '缺失/移动项必须进入待人工确认且不重复入队');
    const detail = JSON.parse(pending[0].detail);
    assert.equal(detail.reason, 'moved');
    assert.deepEqual(detail.candidates, [moved]);
    assert.equal(pending[0].incoming_file_id, row.id);

    // 一键重连：校验 hash 后更新路径、状态 AVAILABLE、review 自动结案、journal 记 relink
    const svc = new FileSystemService({ db: ws.db });
    const res = await svc.relink(row.id, moved);
    assert.equal(res.to, moved);
    const after = ws.db.prepare('SELECT path, filename, status FROM book_file WHERE id = ?').get(row.id);
    assert.deepEqual({ path: after.path, filename: after.filename, status: after.status }, { path: moved, filename: 'T6-跨根.txt', status: 'AVAILABLE' });
    const resolved = ws.db.prepare('SELECT resolved_at, resolution FROM review_queue WHERE id = ?').get(pending[0].id);
    assert.ok(resolved.resolved_at);
    assert.equal(resolved.resolution, 'relinked');
    assert.equal(lastJournal(ws.db).action, 'relink');
  } finally {
    await ws.cleanup();
  }
});

test('T-07 外部删除：MISSING 明示 + 缺失确认入队；不重复入队；原路径恢复后自动回到 AVAILABLE', async () => {
  const ws = await makeTempWorkspace();
  try {
    const root = path.join(ws.root, 'library');
    const { scanner, row, filePath } = await setupBook(ws, root);
    const content = await fs.readFile(filePath);
    await fs.unlink(filePath);

    const report = await scanner.scanRoots([root]);
    assert.equal(report.missing, 1);
    const after = ws.db.prepare('SELECT status, status_detail FROM book_file WHERE id = ?').get(row.id);
    assert.equal(after.status, 'MISSING', '外部删除必须落 MISSING，不得假装存在');
    assert.match(after.status_detail, /原路径不存在/);
    const reviews1 = ws.db.prepare("SELECT * FROM review_queue WHERE match_type = 'missing_file' AND resolved_at IS NULL").all();
    assert.equal(reviews1.length, 1);
    assert.equal(JSON.parse(reviews1[0].detail).expectedPath, filePath);

    // 再次扫描：保持 MISSING，不重复入队
    const again = await scanner.scanRoots([root]);
    assert.equal(again.missing, 0);
    assert.equal(ws.db.prepare("SELECT COUNT(*) n FROM review_queue WHERE match_type = 'missing_file'").get().n, 1);

    // 文件回到原路径：自动恢复 AVAILABLE 并结案 review + journal
    await fs.writeFile(filePath, content);
    const restored = await scanner.reconcileChanges([root]);
    assert.equal(restored.reconnected, 1, '原位恢复计入自动重连');
    const back = ws.db.prepare('SELECT path, status, status_detail FROM book_file WHERE id = ?').get(row.id);
    assert.equal(back.status, 'AVAILABLE');
    assert.equal(back.status_detail, null);
    const rv = ws.db.prepare('SELECT resolved_at, resolution FROM review_queue WHERE id = ?').get(reviews1[0].id);
    assert.ok(rv.resolved_at);
    assert.equal(rv.resolution, 'relinked');
    assert.equal(lastJournal(ws.db).action, 'external_restore');
  } finally {
    await ws.cleanup();
  }
});

test('T-09 路径不存在（启动即缺失）：MISSING + 修复入口（review 带 fileId 供 relink）', async () => {
  const ws = await makeTempWorkspace();
  try {
    const root = path.join(ws.root, 'library');
    const { scanner, row, filePath } = await setupBook(ws, root);
    // 直接把文件搬到库根外的未监控目录，模拟路径失效且无候选
    const outside = path.join(ws.root, 'outside');
    await fs.mkdir(outside, { recursive: true });
    await fs.rename(filePath, path.join(outside, 'moved-out.txt'));

    const report = await scanner.scanRoots([root]);
    assert.equal(report.missing, 1);
    assert.equal(report.errors.length, 0, '缺失不是扫描错误，不得中断扫描');
    const got = ws.db.prepare('SELECT status, status_detail FROM book_file WHERE id = ?').get(row.id);
    assert.equal(got.status, 'MISSING');
    const review = ws.db.prepare("SELECT incoming_file_id, detail FROM review_queue WHERE match_type = 'missing_file' AND resolved_at IS NULL").get();
    assert.equal(review.incoming_file_id, row.id, '修复入口必须指向具体 book_file');
    assert.equal(JSON.parse(review.detail).reason, 'missing');
  } finally {
    await ws.cleanup();
  }
});

test('hash 歧义（同 hash 多个候选）：不自动重连，落 MISSING→MOVED 待确认', async () => {
  const ws = await makeTempWorkspace();
  try {
    const root = path.join(ws.root, 'library');
    const { scanner, row, filePath } = await setupBook(ws, root);
    const content = await fs.readFile(filePath);
    await fs.unlink(filePath);
    await fs.writeFile(path.join(root, '候选A.txt'), content);
    await fs.writeFile(path.join(root, '候选B.txt'), content);

    const first = await scanner.reconcileChanges([root]);
    assert.equal(first.reconnected, 0, 'hash 歧义不得自动重连');
    assert.equal(first.missing, 1);
    assert.equal(ws.db.prepare('SELECT status FROM book_file WHERE id = ?').get(row.id).status, 'MISSING');

    const second = await scanner.reconcileChanges([root]);
    assert.equal(second.moved, 1);
    assert.equal(ws.db.prepare('SELECT status FROM book_file WHERE id = ?').get(row.id).status, 'MOVED');
    const review = ws.db.prepare("SELECT detail FROM review_queue WHERE match_type = 'missing_file' AND resolved_at IS NULL").get();
    assert.equal(JSON.parse(review.detail).candidates.length, 2);
  } finally {
    await ws.cleanup();
  }
});
