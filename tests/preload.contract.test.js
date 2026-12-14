'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const preloadSrc = fs.readFileSync(path.join(__dirname, '../src/electron/preload.js'), 'utf8');

function loadPreload() {
  const state = {
    api: null,
    invokes: [],
    listeners: new Map(),
    invokeResult: { ok: true, data: null },
  };
  const mock = {
    contextBridge: {
      exposeInMainWorld: (name, api) => {
        assert.equal(name, 'pdl');
        state.api = api;
      },
    },
    ipcRenderer: {
      invoke: (channel, payload) => {
        state.invokes.push({ channel, payload });
        return Promise.resolve(state.invokeResult);
      },
      on: (channel, listener) => {
        if (!state.listeners.has(channel)) state.listeners.set(channel, new Set());
        state.listeners.get(channel).add(listener);
      },
      removeListener: (channel, listener) => {
        state.listeners.get(channel)?.delete(listener);
      },
    },
  };
  const sandbox = {
    require: (name) => {
      assert.equal(name, 'electron');
      return mock;
    },
    module: { exports: {} },
    exports: {},
  };
  vm.runInNewContext(preloadSrc, sandbox, { filename: 'preload.js' });
  return state;
}

test('preload：invoke 自动解包 ok/data，失败时抛出服务端 error 原文', async () => {
  const s = loadPreload();
  s.invokeResult = { ok: true, data: { hello: 'world' } };
  assert.deepEqual(await s.api.listRoots(), { hello: 'world' });
  s.invokeResult = { ok: false, error: '权限被拒绝：demo' };
  await assert.rejects(() => s.api.listRoots(), /权限被拒绝：demo/);
  s.invokeResult = { ok: false };
  await assert.rejects(() => s.api.listRoots(), /IPC library:listRoots 未知错误/);
});

test('preload：固定方法集转发参数到正确通道，不暴露通用 invoke', async () => {
  const s = loadPreload();
  assert.equal('invoke' in s.api, false);
  s.invokeResult = { ok: true, data: 1 };
  await s.api.deleteFile(7, 'permanent');
  assert.deepEqual(s.invokes[0], { channel: 'fs:deleteFile', payload: { fileId: 7, mode: 'permanent' } });
  await s.api.setAnnotationConcepts(3, ['#a', '#b']);
  assert.deepEqual(s.invokes[1], { channel: 'annotations:setConcepts', payload: { annotationId: 3, concepts: ['#a', '#b'] } });
  await s.api.listAllAnnotations();
  assert.equal(s.invokes[2].channel, 'annotations:listAll');
  await s.api.search('心理学', 10);
  assert.deepEqual(s.invokes[3], { channel: 'search:query', payload: { query: '心理学', limit: 10 } });
  await s.api.exportPackage('C:\\pkg', 'full');
  assert.deepEqual(s.invokes[4], { channel: 'package:export', payload: { dir: 'C:\\pkg', mode: 'full' } });
  await s.api.importPackage('C:\\pkg');
  assert.deepEqual(s.invokes[5], { channel: 'package:import', payload: { dir: 'C:\\pkg' } });
  await s.api.relinkFile(9, 'C:\\books\\三体.epub');
  assert.deepEqual(s.invokes[6], { channel: 'fs:relinkFile', payload: { fileId: 9, newPath: 'C:\\books\\三体.epub' } });
  await s.api.pickFile();
  assert.equal(s.invokes[7].channel, 'dialog:pickFile');
  await s.api.reconcileChanges(['C:\\books']);
  assert.deepEqual(s.invokes[8], { channel: 'scan:reconcile', payload: { roots: ['C:\\books'] } });
});

test('preload：进度订阅剥离 event 参数并可取消监听', () => {
  const s = loadPreload();
  const got = [];
  const unsubAi = s.api.onAiBatchProgress((data) => got.push(['ai', data]));
  assert.equal(s.listeners.get('ai-batch-progress').size, 1);
  for (const fn of s.listeners.get('ai-batch-progress')) fn({ sender: 'x' }, { type: 'progress', done: 2 });
  assert.deepEqual(got, [['ai', { type: 'progress', done: 2 }]]);
  unsubAi();
  assert.equal(s.listeners.get('ai-batch-progress').size, 0);

  const unsubScan = s.api.onScanProgress((data) => got.push(['scan', data]));
  assert.equal(s.listeners.get('scan:progress').size, 1);
  for (const fn of s.listeners.get('scan:progress')) fn({ sender: 'y' }, { phase: 'scan', count: 3 });
  assert.deepEqual(got[1], ['scan', { phase: 'scan', count: 3 }]);
  unsubScan();
  assert.equal(s.listeners.get('scan:progress').size, 0);

  const unsubNav = s.api.onNavCommand((dir) => got.push(['nav', dir]));
  assert.equal(s.listeners.get('nav:command').size, 1);
  for (const fn of s.listeners.get('nav:command')) fn({ sender: 'z' }, 'back');
  assert.deepEqual(got[2], ['nav', 'back']);
  unsubNav();
  assert.equal(s.listeners.get('nav:command').size, 0);
});
