'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const src = fs.readFileSync(path.join(__dirname, '../src/renderer/progress-retry.js'), 'utf8');
const modUrl = 'data:text/javascript;base64,' + Buffer.from(src, 'utf8').toString('base64');

function makeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  const calls = [];
  return {
    calls,
    getItem: (k) => { calls.push(['get', k]); return map.has(k) ? map.get(k) : null; },
    setItem: (k, v) => { calls.push(['set', k]); map.set(k, String(v)); },
    removeItem: (k) => { calls.push(['remove', k]); map.delete(k); },
    dump: () => new Map(map),
  };
}

test('T-15 进度重试队列：失败入队 → 读取 → 清空', async () => {
  const { enqueueRetry, getRetry, clearRetry, RETRY_STORAGE_KEY } = await import(modUrl);
  const storage = makeStorage();
  assert.equal(getRetry(storage, 7), null);

  const e1 = enqueueRetry(storage, {
    bookId: 7, format: 'epub', payload: { ratio: 0.42, sectionIndex: 2 }, error: new Error('磁盘忙'), at: 1000,
  });
  assert.equal(e1.attempts, 1);
  assert.equal(e1.lastError, '磁盘忙');
  assert.equal(e1.savedAt, new Date(1000).toISOString());
  const raw = JSON.parse(storage.getItem(RETRY_STORAGE_KEY));
  assert.equal(raw.length, 1, '必须真正写入本地存储');
  assert.deepEqual(raw[0].payload, { ratio: 0.42, sectionIndex: 2 });

  const got = getRetry(storage, 7);
  assert.equal(got.bookId, 7);
  assert.equal(got.format, 'epub');

  assert.equal(clearRetry(storage, 7), true);
  assert.equal(getRetry(storage, 7), null);
  assert.equal(clearRetry(storage, 7), false, '重复清除返回 false');
});

test('T-15 同书重复失败：尝试次数累加、保留首发时间、覆盖为最新定位', async () => {
  const { enqueueRetry, getRetry } = await import(modUrl);
  const storage = makeStorage();
  enqueueRetry(storage, { bookId: 9, format: 'pdf', payload: { page: 3 }, error: 'IPC 超时', at: 1000 });
  const e2 = enqueueRetry(storage, { bookId: 9, format: 'pdf', payload: { page: 8 }, error: 'IPC 仍失败', at: 5000 });
  assert.equal(e2.attempts, 2);
  assert.equal(e2.firstFailedAt, new Date(1000).toISOString());
  assert.equal(e2.savedAt, new Date(5000).toISOString());
  assert.deepEqual(getRetry(storage, 9).payload, { page: 8 }, '必须用最后一次失败时的最新定位');
  assert.equal(getRetry(storage, 9).lastError, 'IPC 仍失败');
});

test('T-15 队列容量封顶 50 条且按书隔离', async () => {
  const { enqueueRetry, readQueue, getRetry, RETRY_STORAGE_KEY } = await import(modUrl);
  const storage = makeStorage();
  for (let i = 1; i <= 55; i++) enqueueRetry(storage, { bookId: i, payload: { ratio: 0.1 }, error: 'x', at: i });
  const queue = readQueue(storage);
  assert.equal(queue.length, 50);
  assert.equal(getRetry(storage, 1), null, '最旧条目被截掉');
  assert.equal(getRetry(storage, 55).bookId, 55);
  assert.ok(JSON.parse(storage.getItem(RETRY_STORAGE_KEY))[0].bookId === 55, '新失败排在最前');
});

test('T-15 损坏数据/不可用存储不崩溃：降级为空队列', async () => {
  const { readQueue, enqueueRetry, writeQueue, RETRY_STORAGE_KEY } = await import(modUrl);
  const broken = makeStorage({ [RETRY_STORAGE_KEY]: '{not json' });
  assert.deepEqual(readQueue(broken), []);
  assert.ok(enqueueRetry(broken, { bookId: 1, payload: { ratio: 0.5 }, error: 'e' }).attempts === 1, '损坏后可重新写入');

  const throwing = {
    getItem: () => { throw new Error('denied'); },
    setItem: () => { throw new Error('quota'); },
  };
  assert.deepEqual(readQueue(throwing), []);
  assert.equal(writeQueue(throwing, [{ bookId: 1, payload: {} }]), false);
  assert.deepEqual(readQueue(null), []);
});

test('T-15 入队参数守卫与定位描述', async () => {
  const { enqueueRetry, describePayload } = await import(modUrl);
  const storage = makeStorage();
  assert.throws(() => enqueueRetry(storage, { bookId: 'abc', payload: { page: 1 } }), /bookId/);
  assert.throws(() => enqueueRetry(storage, { bookId: 1, payload: null }), /payload/);
  assert.equal(describePayload({ page: 12 }), '第 12 页');
  assert.equal(describePayload({ ratio: 0.426, sectionIndex: 1 }), '第 2 节 · 约 43%');
  assert.equal(describePayload({ ratio: 0.5 }), '约 50%');
});
