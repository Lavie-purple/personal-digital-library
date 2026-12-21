'use strict';

const test = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const fsp = require('node:fs/promises');

const { registerIpcHandlers } = require('../src/electron/ipc');
const { makeTempWorkspace, seedBookFile } = require('./helpers');

const ipcLogs = [];
const realConsoleError = console.error;
test.before(() => {
  console.error = (...args) => { ipcLogs.push(args.map(String).join(' ')); };
});
test.after(() => {
  console.error = realConsoleError;
});

async function makeEnv(t) {
  const ws = await makeTempWorkspace();
  const seeded = await seedBookFile(ws.db, { dir: ws.root });
  const deleted = [];
  const indexed = [];
  const batchArgs = [];
  const dailyArgs = [];
  const conceptArgs = [];
  const deletedAnns = [];
  const shelfCalls = [];
  const reconcileCalls = [];
  const sent = [];
  const relinkCalls = [];
  const pkgCalls = [];
  const dialogCalls = [];
  const services = {
    db: ws.db,
    userDataDir: ws.root,
    coversDir: path.join(ws.root, 'covers'),
    configPath: path.join(ws.root, 'config.json'),
    config: { aiApiKey: 'sk-test-secret', aiModel: 'test-model', aiApiBase: 'https://example.com', uiTheme: 'night', uiShowcaseMode: 'wall' },
    getRoots: () => [ws.root],
    fileSystem: {
      deleteFile: async (id, opts) => { deleted.push({ id, opts }); return { ok: true }; },
      move: async () => ({}),
      rename: async () => ({}),
      relink: async (id, newPath) => { relinkCalls.push({ id, newPath }); return { ok: true }; },
    },
    packageService: {
      exportPackage: async (dir, opts) => { pkgCalls.push({ fn: 'export', dir, opts }); return { dir, counts: {} }; },
      importPackage: async (dir) => { pkgCalls.push({ fn: 'import', dir }); return { books: 0 }; },
    },
    legacySearch: {
      search: async () => ({ bookHits: [], textHits: [] }),
    },
    scanner: {
      reconcileChanges: async (roots) => { reconcileCalls.push(roots); return { discovered: 0, reconnected: 0, missing: 0, moved: 0, errors: [] }; },
    },
    search: {
      search: async () => ({ bookHits: [], textHits: [] }),
      indexFile: (b, f, txt) => { indexed.push({ b, f, txt }); return { ok: true }; },
    },
    metadataAi: {
      completeBatch: async (n, cb) => {
        batchArgs.push(n);
        if (cb) cb({ done: 1, total: 1 });
        return { done: 1 };
      },
    },
    readingProgress: { dailySeries: (d) => { dailyArgs.push(d); return []; }, monthlyStats: () => ({ month: '2026-12' }) },
    annotations: {
      setConcepts: async (id, concepts) => { conceptArgs.push({ id, concepts }); return {}; },
      deleteAnnotation: (id) => { deletedAnns.push(id); return true; },
    },
    libraryIndex: {
      createShelf: async (name) => { shelfCalls.push(name); return 9; },
      assignShelf: async () => ({}),
    },
  };
  const handlers = new Map();
  registerIpcHandlers(
    { handle: (ch, fn) => handlers.set(ch, fn) },
    services,
    {
      dialog: {
        showOpenDialog: async (opts) => {
          dialogCalls.push(opts);
          return { canceled: false, filePaths: [path.join(ws.root, 'picked.txt')] };
        },
      },
      shell: {},
      getWebContents: () => ({ send: (ch, payload) => sent.push({ ch, payload }) }),
    }
  );
  const invoke = (channel, payload) => {
    assert.ok(handlers.has(channel), `未注册的 channel: ${channel}`);
    return handlers.get(channel)(null, payload);
  };
  t.after(async () => { await ws.cleanup(); });
  return { ws, seeded, services, handlers, invoke, deleted, indexed, batchArgs, dailyArgs, conceptArgs, deletedAnns, shelfCalls, sent, relinkCalls, pkgCalls, dialogCalls, reconcileCalls };
}

test('IPC：旧通道 search:query_legacy 不得注册', async (t) => {
  const { handlers } = await makeEnv(t);
  assert.equal(handlers.has('search:query_legacy'), false);
});

test('IPC scan:reconcile：复用已登记库根，参数校验', async (t) => {
  const { invoke, reconcileCalls, ws } = await makeEnv(t);
  const r = await invoke('scan:reconcile', {});
  assert.equal(r.ok, true);
  assert.equal(reconcileCalls.length, 1);
  assert.deepEqual(reconcileCalls[0], [ws.root], '未传 roots 时必须使用已登记库根');
  const r2 = await invoke('scan:reconcile', { roots: ['X:\\custom'] });
  assert.equal(r2.ok, true);
  assert.deepEqual(reconcileCalls[1], ['X:\\custom']);
});

test('IPC fs:deleteFile：mode 必须是字符串 trash/permanent，拒绝对象与未知值', async (t) => {
  const { invoke, deleted, seeded } = await makeEnv(t);
  let r = await invoke('fs:deleteFile', { fileId: seeded.fileId, mode: { mode: 'trash' } });
  assert.equal(r.ok, false);
  assert.match(r.error, /字符串/);
  r = await invoke('fs:deleteFile', { fileId: seeded.fileId, mode: 'shred' });
  assert.equal(r.ok, false);
  assert.match(r.error, /不支持|trash/);
  r = await invoke('fs:deleteFile', { fileId: 0, mode: 'trash' });
  assert.equal(r.ok, false);
  assert.match(r.error, /正整数/);
  assert.equal(deleted.length, 0, '非法请求不得触达存储层');

  r = await invoke('fs:deleteFile', { fileId: seeded.fileId });
  assert.equal(r.ok, true);
  assert.deepEqual(deleted[0], { id: seeded.fileId, opts: { mode: 'trash' } });
  r = await invoke('fs:deleteFile', { fileId: seeded.fileId, mode: 'permanent' });
  assert.equal(r.ok, true);
  assert.deepEqual(deleted[1], { id: seeded.fileId, opts: { mode: 'permanent' } });
});

test('IPC 配置：密钥永不回显；留空清除覆盖；键白名单与取值校验', async (t) => {
  const { invoke, services, ws } = await makeEnv(t);
  const settings = await invoke('settings:get');
  assert.equal(settings.ok, true);
  assert.equal(settings.data.config.hasApiKey, true);
  assert.equal('aiApiKey' in settings.data.config, false, 'settings:get 不得下发密钥');
  assert.equal(JSON.stringify(settings.data.config).includes('sk-test-secret'), false);

  const cfg = await invoke('config:get');
  assert.equal(cfg.ok, true);
  assert.equal(cfg.data.hasApiKey, true);
  assert.equal('aiApiKey' in cfg.data, false, 'config:get 不得下发密钥');

  let r = await invoke('config:set', { key: 'aiApiKey', value: 'sk-new-secret-xyz' });
  assert.equal(r.ok, true);
  assert.equal(services.config.aiApiKey, 'sk-new-secret-xyz');
  const cfgFile = path.join(ws.root, 'config.json');
  assert.equal(fs.readFileSync(cfgFile, 'utf8').includes('sk-new-secret-xyz'), true, '密钥只存本机 config.json');
  const cfgAfter = await invoke('config:get');
  assert.equal('aiApiKey' in cfgAfter.data, false);
  assert.equal(cfgAfter.data.hasApiKey, true);

  r = await invoke('config:set', { key: 'aiApiKey', value: '' });
  assert.equal(r.ok, true);
  assert.equal(services.config.aiApiKey, '');
  assert.equal('aiApiKey' in JSON.parse(fs.readFileSync(cfgFile, 'utf8')), false, '留空必须删除覆盖项');
  const cfgCleared = await invoke('config:get');
  assert.equal(cfgCleared.data.hasApiKey, false);

  r = await invoke('config:set', { key: 'scanBatchSize', value: '999' });
  assert.equal(r.ok, false);
  assert.match(r.error, /不允许写入/);
  r = await invoke('config:set', { key: 'aiApiBase', value: 'javascript:alert(1)' });
  assert.equal(r.ok, false);
  assert.match(r.error, /http/);
  r = await invoke('config:set', { key: 'aiApiBase', value: 'http://evil.example/api/v1' });
  assert.equal(r.ok, false, '密钥随请求出网，明文 HTTP 远端地址必须拒绝');
  assert.match(r.error, /https/);
  r = await invoke('config:set', { key: 'aiApiBase', value: 'http://localhost:11434/v1' });
  assert.equal(r.ok, true, '本机回环地址允许 http');
  r = await invoke('config:set', { key: 'aiApiBase', value: 'https://openrouter.ai/api/v1' });
  assert.equal(r.ok, true);
  r = await invoke('config:set', { key: 'uiTheme', value: 'blue' });
  assert.equal(r.ok, false);
  assert.match(r.error, /uiTheme/);
  r = await invoke('config:set', { key: 'uiShowcaseMode', value: 'Bad Mode' });
  assert.equal(r.ok, false);
  assert.match(r.error, /uiShowcaseMode/);

  r = await invoke('config:set', { key: 'uiShowcaseMode', value: 'starmap' });
  assert.equal(r.ok, true);
  assert.equal(JSON.parse(fs.readFileSync(cfgFile, 'utf8')).uiShowcaseMode, 'starmap');

  // 今日阅读目标：只接受 1–600 的整数
  for (const bad of ['0', '601', 'abc', '3.5', '', '-10']) {
    r = await invoke('config:set', { key: 'dailyGoalMinutes', value: bad });
    assert.equal(r.ok, false, `非法目标值必须被拒：${bad}`);
  }
  r = await invoke('config:set', { key: 'dailyGoalMinutes', value: '45' });
  assert.equal(r.ok, true);
  assert.equal(JSON.parse(fs.readFileSync(cfgFile, 'utf8')).dailyGoalMinutes, 45);
  assert.equal((await invoke('config:get')).data.dailyGoalMinutes, 45);
});

test('IPC annotations:delete 与 stats:monthly：参数校验 + 正确转发', async (t) => {
  const { invoke, deletedAnns } = await makeEnv(t);
  let r = await invoke('annotations:delete', { id: 0 });
  assert.equal(r.ok, false);
  assert.match(r.error, /正整数/);
  r = await invoke('annotations:delete', { id: 12 });
  assert.equal(r.ok, true);
  assert.deepEqual(deletedAnns, [12]);

  r = await invoke('stats:monthly', {});
  assert.equal(r.ok, true);
  assert.equal(r.data.month, '2026-12');
});

test('IPC reader:readTextFile/readPdfFile：仅允许已登记 AVAILABLE 且真实路径在库根内', async (t) => {
  const { invoke, ws, seeded } = await makeEnv(t);
  let r = await invoke('reader:readTextFile', { filePath: seeded.path });
  assert.equal(r.ok, true);
  assert.match(r.data, /三体/);
  r = await invoke('reader:readPdfFile', { filePath: seeded.path });
  assert.equal(r.ok, true);
  assert.ok(r.data instanceof Uint8Array);
  assert.ok(r.data.byteLength > 0);

  const unregistered = path.join(ws.root, '未登记.txt');
  await fsp.writeFile(unregistered, 'secret');
  r = await invoke('reader:readTextFile', { filePath: unregistered });
  assert.equal(r.ok, false);
  assert.match(r.error, /未登记/);

  const outsideDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'pdl-outside-'));
  t.after(async () => { await fsp.rm(outsideDir, { recursive: true, force: true }); });
  const outside = path.join(outsideDir, 'outside.txt');
  await fsp.writeFile(outside, 'outside secret');
  ws.db.prepare(
    "INSERT INTO book_file (book_id, path, filename, format, size, hash, status) VALUES (?, ?, 'outside.txt', 'txt', 13, 'x', 'AVAILABLE')"
  ).run(seeded.bookId, outside);
  r = await invoke('reader:readTextFile', { filePath: outside });
  assert.equal(r.ok, false);
  assert.match(r.error, /超出允许范围/);

  r = await invoke('reader:readTextFile', { filePath: 123 });
  assert.equal(r.ok, false);
  assert.match(r.error, /非空字符串/);
});

test('IPC search:indexFile：fileId 必须属于 bookId；hasFullText 校验正整数', async (t) => {
  const { invoke, indexed, seeded } = await makeEnv(t);
  let r = await invoke('search:indexFile', { bookId: seeded.bookId + 999, fileId: seeded.fileId, text: 'x' });
  assert.equal(r.ok, false);
  assert.match(r.error, /不属于/);
  assert.equal(indexed.length, 0);
  r = await invoke('search:indexFile', { bookId: seeded.bookId, fileId: seeded.fileId, text: '正文' });
  assert.equal(r.ok, true);
  assert.equal(indexed.length, 1);
  assert.equal(indexed[0].b, seeded.bookId);

  r = await invoke('search:hasFullText', { fileId: -3 });
  assert.equal(r.ok, false);
  assert.match(r.error, /正整数/);
});

test('IPC cover:save：base64 必须为图像 data URI、书必须存在、大小受限', async (t) => {
  const { invoke, ws, seeded } = await makeEnv(t);
  let r = await invoke('cover:save', { bookId: seeded.bookId, base64: 'raw-base64-without-prefix' });
  assert.equal(r.ok, false);
  assert.match(r.error, /data URI/);
  r = await invoke('cover:save', { bookId: seeded.bookId, base64: 'data:image/svg+xml;base64,PHN2Zz4=' });
  assert.equal(r.ok, false);
  assert.match(r.error, /data URI/);
  r = await invoke('cover:save', { bookId: 999999, base64: 'data:image/png;base64,iVBORw0KGgo=' });
  assert.equal(r.ok, false);
  assert.match(r.error, /不存在/);

  const bytes = Buffer.from('fake-png-bytes');
  r = await invoke('cover:save', { bookId: seeded.bookId, base64: `data:image/png;base64,${bytes.toString('base64')}` });
  assert.equal(r.ok, true);
  const coverPath = path.join(ws.root, 'covers', `book_${seeded.bookId}.jpg`);
  assert.equal(r.data.coverPath, coverPath);
  assert.deepEqual(fs.readFileSync(coverPath), bytes);
  const row = ws.db.prepare('SELECT cover_path FROM book WHERE id = ?').get(seeded.bookId);
  assert.equal(row.cover_path, coverPath);
});

test('IPC 批量与统计：参数校验、状态白名单、days/limit 夹紧', async (t) => {
  const { invoke, ws, seeded, batchArgs, dailyArgs, conceptArgs, shelfCalls, sent, services } = await makeEnv(t);

  let r = await invoke('library:batchStatus', { bookIds: [seeded.bookId], status: 'HACKED' });
  assert.equal(r.ok, false);
  assert.match(r.error, /阅读状态/);
  r = await invoke('library:batchStatus', { bookIds: [], status: 'READING' });
  assert.equal(r.ok, false);
  assert.match(r.error, /非空数组/);
  r = await invoke('library:batchStatus', { bookIds: ['1; DROP TABLE book'], status: 'READING' });
  assert.equal(r.ok, false);
  r = await invoke('library:batchStatus', { bookIds: [seeded.bookId], status: 'COMPLETED' });
  assert.equal(r.ok, true);
  assert.equal(ws.db.prepare('SELECT reading_status FROM book WHERE id = ?').get(seeded.bookId).reading_status, 'COMPLETED');

  r = await invoke('library:batchShelf', { bookIds: [seeded.bookId], shelfName: '   ' });
  assert.equal(r.ok, false);
  assert.match(r.error, /shelfName/);
  r = await invoke('library:batchShelf', { bookIds: [seeded.bookId], shelfName: '  科幻  ' });
  assert.equal(r.ok, true);
  assert.deepEqual(shelfCalls, ['科幻']);

  r = await invoke('annotations:setConcepts', { annotationId: 0, concepts: ['#a'] });
  assert.equal(r.ok, false);
  assert.match(r.error, /正整数/);
  r = await invoke('annotations:setConcepts', { annotationId: 5, concepts: ['#a'] });
  assert.equal(r.ok, true);
  assert.deepEqual(conceptArgs[0], { id: 5, concepts: ['#a'] });

  await invoke('stats:daily', { days: 9999 });
  await invoke('stats:daily', { days: -5 });
  await invoke('stats:daily', { days: 'abc' });
  await invoke('stats:daily', { days: 30 });
  assert.deepEqual(dailyArgs, [366, 1, 14, 30]);

  r = await invoke('metadata:aiBatch', { limit: 9999 });
  assert.equal(r.ok, true);
  await new Promise((res) => setTimeout(res, 20));
  assert.equal(batchArgs[0], 200);
  assert.equal(services._aiBatchRunning, false);
  assert.ok(sent.some((s) => s.ch === 'ai-batch-progress' && s.payload.type === 'progress'));
  assert.ok(sent.some((s) => s.ch === 'ai-batch-progress' && s.payload.type === 'done'));
  r = await invoke('metadata:aiBatch', { limit: 0 });
  assert.equal(r.ok, true);
  await new Promise((res) => setTimeout(res, 20));
  assert.equal(batchArgs[1], 1);
});

test('IPC 失败必须写日志并回显服务端原文', async (t) => {
  const { invoke } = await makeEnv(t);
  ipcLogs.length = 0;
  const r = await invoke('fs:deleteFile', { fileId: 1, mode: 'shred' });
  assert.equal(r.ok, false);
  assert.match(r.error, /不支持的删除模式：shred/);
  assert.ok(ipcLogs.some((l) => l.includes('[ipc] fs:deleteFile 失败') && l.includes('shred')));
});

test('IPC package:export / package:import：目录与模式校验，合法请求转发到 PackageService', async (t) => {
  const { invoke, pkgCalls, ws } = await makeEnv(t);
  let r = await invoke('package:export', { dir: '' });
  assert.equal(r.ok, false);
  assert.match(r.error, /导出目录为空/);
  r = await invoke('package:export', { dir: ws.root, mode: 'everything' });
  assert.equal(r.ok, false);
  assert.match(r.error, /未知导出模式/);
  r = await invoke('package:import', { dir: 123 });
  assert.equal(r.ok, false);
  assert.match(r.error, /导入目录为空/);
  assert.equal(pkgCalls.length, 0);

  r = await invoke('package:export', { dir: ws.root });
  assert.equal(r.ok, true);
  assert.deepEqual(pkgCalls[0], { fn: 'export', dir: ws.root, opts: { mode: 'metadata' } });
  r = await invoke('package:export', { dir: ws.root, mode: 'full' });
  assert.equal(r.ok, true);
  assert.deepEqual(pkgCalls[1], { fn: 'export', dir: ws.root, opts: { mode: 'full' } });
  r = await invoke('package:import', { dir: ws.root });
  assert.equal(r.ok, true);
  assert.deepEqual(pkgCalls[2], { fn: 'import', dir: ws.root });
});

test('IPC fs:relinkFile 与 dialog:pickFile：路径必须在库根内，参数校验', async (t) => {
  const { invoke, relinkCalls, seeded, ws, dialogCalls } = await makeEnv(t);
  const inside = path.join(ws.root, 'moved.txt');
  let r = await invoke('fs:relinkFile', { fileId: seeded.fileId, newPath: inside });
  assert.equal(r.ok, true);
  assert.deepEqual(relinkCalls[0], { id: seeded.fileId, newPath: inside });

  r = await invoke('fs:relinkFile', { fileId: 0, newPath: inside });
  assert.equal(r.ok, false);
  assert.match(r.error, /正整数/);
  r = await invoke('fs:relinkFile', { fileId: seeded.fileId, newPath: '  ' });
  assert.equal(r.ok, false);
  assert.match(r.error, /非空字符串/);
  const outside = await fsp.mkdtemp(path.join(os.tmpdir(), 'pdl-relink-out-'));
  t.after(async () => { await fsp.rm(outside, { recursive: true, force: true }); });
  r = await invoke('fs:relinkFile', { fileId: seeded.fileId, newPath: path.join(outside, 'x.txt') });
  assert.equal(r.ok, false);
  assert.match(r.error, /超出允许范围/);
  assert.equal(relinkCalls.length, 1, '非法请求不得触达文件服务');

  r = await invoke('dialog:pickFile');
  assert.equal(r.ok, true);
  assert.equal(r.data, path.join(ws.root, 'picked.txt'));
  assert.deepEqual(dialogCalls[0], { properties: ['openFile'] });
});
