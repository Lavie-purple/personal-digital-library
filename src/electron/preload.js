'use strict';
// 预加载脚本：contextBridge 白名单是渲染进程的唯一入口。
// IPC 契约（docs/architecture.md）：channel 命名 domain:action，入参出参显式，禁止把 db/fs 对象透传给渲染层。
const { contextBridge } = require('electron');

contextBridge.exposeInMainWorld('pdl', {
  appVersion: '0.1.0-stage1',
});
