'use strict';

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs/promises');
const fsp = require('node:fs/promises');

const { makeTempWorkspace, seedBookFile, makeFakeTrash, lastJournal } = require('./helpers');
const FileSystemService = require('../src/core/services/file-system.service');
const { FileOpError } = require('../src/core/services/file-system.service');
const { hashFile } = require('../src/core/fs/hash');

test('hashFile：结果确定且等于 sha256 标准值', async () => {
  const ws = await makeTempWorkspace();
  try {
    const file = path.join(ws.root, 'a.txt');
    await fs.writeFile(file, 'hello', 'utf8');
    const h1 = await hashFile(file);
    const h2 = await hashFile(file);
    assert.equal(h1, '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824');
    assert.equal(h1, h2);
  } finally {
    await ws.cleanup();
  }
});

test('move 成功：物理文件到位、DB 路径更新、journal 记 OK', async () => {
  const ws = await makeTempWorkspace();
  try {
    const seed = await seedBookFile(ws.db, { dir: path.join(ws.root, 'a') });
    const targetDir = path.join(ws.root, 'b');
    await fs.mkdir(targetDir, { recursive: true });

    const svc = new FileSystemService({ db: ws.db, trashAdapter: makeFakeTrash(ws.root) });
    const result = await svc.move(seed.fileId, targetDir);

    const target = path.join(targetDir, seed.filename);
    assert.equal(result.to, target);
    assert.equal(await fs.readFile(target, 'utf8'), seed.content, '内容必须原样保留');
    await assert.rejects(() => fs.access(seed.path), '源位置必须已无文件');

    const row = ws.db.prepare('SELECT path, status FROM book_file WHERE id = ?').get(seed.fileId);
    assert.equal(row.path, target, '数据库必须指向新路径');
    assert.equal(row.status, 'AVAILABLE');

    const j = lastJournal(ws.db);
    assert.equal(j.action, 'move');
    assert.equal(j.result, 'OK');
    assert.equal(j.path_from, seed.path);
    assert.equal(j.path_to, target);
  } finally {
    await ws.cleanup();
  }
});

test('move 目标重名：拒绝、源文件与 DB 均不变、journal 记 ERROR', async () => {
  const ws = await makeTempWorkspace();
  try {
    const seed = await seedBookFile(ws.db, { dir: path.join(ws.root, 'a') });
    const targetDir = path.join(ws.root, 'b');
    await fs.mkdir(targetDir, { recursive: true });
    await fs.writeFile(path.join(targetDir, seed.filename), '占位', 'utf8');

    const svc = new FileSystemService({ db: ws.db, trashAdapter: makeFakeTrash(ws.root) });
    await assert.rejects(svc.move(seed.fileId, targetDir), (err) => {
      assert.ok(err instanceof FileOpError);
      assert.equal(err.code, 'NAME_CONFLICT');
      return true;
    });

    assert.equal(await fs.readFile(seed.path, 'utf8'), seed.content, '源文件必须原样保留');
    const row = ws.db.prepare('SELECT path FROM book_file WHERE id = ?').get(seed.fileId);
    assert.equal(row.path, seed.path, '失败时数据库不得变更');
    assert.equal(lastJournal(ws.db).result, 'ERROR');
  } finally {
    await ws.cleanup();
  }
});

test('move 源文件已丢失：拒绝、DB 不变、journal 记 ERROR（不假成功）', async () => {
  const ws = await makeTempWorkspace();
  try {
    const seed = await seedBookFile(ws.db, { dir: path.join(ws.root, 'a') });
    await fs.unlink(seed.path);

    const svc = new FileSystemService({ db: ws.db, trashAdapter: makeFakeTrash(ws.root) });
    const targetDir = path.join(ws.root, 'b');
    await fs.mkdir(targetDir, { recursive: true });
    await assert.rejects(svc.move(seed.fileId, targetDir), (err) => err.code === 'SOURCE_MISSING');

    const row = ws.db.prepare('SELECT path FROM book_file WHERE id = ?').get(seed.fileId);
    assert.equal(row.path, seed.path);
    assert.equal(lastJournal(ws.db).result, 'ERROR');
  } finally {
    await ws.cleanup();
  }
});

test('move 目标目录不存在：拒绝且一切不变', async () => {
  const ws = await makeTempWorkspace();
  try {
    const seed = await seedBookFile(ws.db, { dir: path.join(ws.root, 'a') });
    const svc = new FileSystemService({ db: ws.db });
    await assert.rejects(svc.move(seed.fileId, path.join(ws.root, 'no-such-dir')), (err) => err.code === 'TARGET_DIR_MISSING');
    assert.equal(await fs.readFile(seed.path, 'utf8'), seed.content);
  } finally {
    await ws.cleanup();
  }
});

test('move 后校验失败（记录大小与实际不符）：物理回滚到源位置、DB 不变', async () => {
  const ws = await makeTempWorkspace();
  try {
    // 注入错误记录：size 比真实文件大 7 字节 → Verify 必然失败
    const seed = await seedBookFile(ws.db, {
      dir: path.join(ws.root, 'a'),
      sizeOverride: 'hello 三体'.length + 7,
    });
    const targetDir = path.join(ws.root, 'b');
    await fs.mkdir(targetDir, { recursive: true });

    const svc = new FileSystemService({ db: ws.db });
    await assert.rejects(svc.move(seed.fileId, targetDir), (err) => err.code === 'VERIFY_FAILED');

    assert.equal(await fs.readFile(seed.path, 'utf8'), seed.content, '必须回滚到源位置');
    const row = ws.db.prepare('SELECT path FROM book_file WHERE id = ?').get(seed.fileId);
    assert.equal(row.path, seed.path, '校验失败时数据库不得提交');
    assert.equal(lastJournal(ws.db).result, 'ERROR');
  } finally {
    await ws.cleanup();
  }
});

test('跨盘移动（EXDEV）：回退为复制+校验+删源，结果一致', async () => {
  const ws = await makeTempWorkspace();
  try {
    const seed = await seedBookFile(ws.db, { dir: path.join(ws.root, 'a') });
    const targetDir = path.join(ws.root, 'b');
    await fs.mkdir(targetDir, { recursive: true });

    const originalRename = fsp.rename;
    fsp.rename = async () => {
      const err = new Error('fake EXDEV: cross-device link not permitted');
      err.code = 'EXDEV';
      throw err;
    };
    try {
      const svc = new FileSystemService({ db: ws.db });
      await svc.move(seed.fileId, targetDir);
    } finally {
      fsp.rename = originalRename;
    }

    const target = path.join(targetDir, seed.filename);
    assert.equal(await fs.readFile(target, 'utf8'), seed.content, '跨盘复制后内容必须一致');
    await assert.rejects(() => fs.access(seed.path));
    const row = ws.db.prepare('SELECT path FROM book_file WHERE id = ?').get(seed.fileId);
    assert.equal(row.path, target);
  } finally {
    await ws.cleanup();
  }
});

test('rename 成功：物理重命名、path+filename 同步更新、journal 记 OK', async () => {
  const ws = await makeTempWorkspace();
  try {
    const seed = await seedBookFile(ws.db, { dir: path.join(ws.root, 'a') });
    const svc = new FileSystemService({ db: ws.db });
    await svc.rename(seed.fileId, '三体（刘慈欣）.epub');

    const newPath = path.join(path.dirname(seed.path), '三体（刘慈欣）.epub');
    assert.equal(await fs.readFile(newPath, 'utf8'), seed.content);
    const row = ws.db.prepare('SELECT path, filename FROM book_file WHERE id = ?').get(seed.fileId);
    assert.equal(row.path, newPath);
    assert.equal(row.filename, '三体（刘慈欣）.epub');
    assert.equal(lastJournal(ws.db).action, 'rename');
    assert.equal(lastJournal(ws.db).result, 'OK');
  } finally {
    await ws.cleanup();
  }
});

test('rename 非法文件名（含冒号）：拒绝、一切不变', async () => {
  const ws = await makeTempWorkspace();
  try {
    const seed = await seedBookFile(ws.db, { dir: path.join(ws.root, 'a') });
    const svc = new FileSystemService({ db: ws.db });
    await assert.rejects(svc.rename(seed.fileId, 'bad:name.epub'), (err) => err.code === 'FILENAME_INVALID');
    assert.equal(await fs.readFile(seed.path, 'utf8'), seed.content);
    assert.equal(lastJournal(ws.db).result, 'ERROR');
  } finally {
    await ws.cleanup();
  }
});

test('delete trash：文件进回收站、记录删除、journal 记 OK', async () => {
  const ws = await makeTempWorkspace();
  try {
    const seed = await seedBookFile(ws.db, { dir: path.join(ws.root, 'a') });
    const trash = makeFakeTrash(ws.root);
    const svc = new FileSystemService({ db: ws.db, trashAdapter: trash });
    await svc.deleteFile(seed.fileId, { mode: 'trash' });

    assert.equal(trash.calls.length, 1);
    const recycled = path.join(trash.recycleDir, seed.filename);
    assert.equal(await fs.readFile(recycled, 'utf8'), seed.content, '回收站里必须能找回文件');
    const row = ws.db.prepare('SELECT id FROM book_file WHERE id = ?').get(seed.fileId);
    assert.equal(row, undefined, 'book_file 记录必须已删除');
    assert.equal(lastJournal(ws.db).action, 'delete_trash');
    assert.equal(lastJournal(ws.db).result, 'OK');
  } finally {
    await ws.cleanup();
  }
});

test('delete permanent：真删；trash 模式无适配器时拒绝且不降级', async () => {
  const ws = await makeTempWorkspace();
  try {
    const seed = await seedBookFile(ws.db, { dir: path.join(ws.root, 'a') });
    const svc = new FileSystemService({ db: ws.db });

    await assert.rejects(svc.deleteFile(seed.fileId, { mode: 'trash' }), (err) => err.code === 'NO_TRASH_ADAPTER');
    assert.equal(await fs.readFile(seed.path, 'utf8'), seed.content, '拒绝时文件必须还在');

    await svc.deleteFile(seed.fileId, { mode: 'permanent' });
    await assert.rejects(() => fs.access(seed.path));
    const row = ws.db.prepare('SELECT id FROM book_file WHERE id = ?').get(seed.fileId);
    assert.equal(row, undefined);
    assert.equal(lastJournal(ws.db).action, 'delete_permanent');
  } finally {
    await ws.cleanup();
  }
});

test('mkdir：创建成功记 OK；目录已存在拒绝', async () => {
  const ws = await makeTempWorkspace();
  try {
    const dir = path.join(ws.root, '新目录');
    const svc = new FileSystemService({ db: ws.db });
    await svc.mkdir(dir);
    assert.equal((await fs.stat(dir)).isDirectory(), true);
    assert.equal(lastJournal(ws.db).action, 'mkdir');
    assert.equal(lastJournal(ws.db).result, 'OK');

    await assert.rejects(svc.mkdir(dir), (err) => err.code === 'ALREADY_EXISTS');
  } finally {
    await ws.cleanup();
  }
});
