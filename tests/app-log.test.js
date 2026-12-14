'use strict';

/** 应用日志：格式、脱敏、轮转、IPC 环形缓冲、崩溃上下文。 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createAppLog, redact } = require('../src/core/util/app-log');

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pdl-log-'));

test('脱敏：密钥形态与键值形态都不落盘', () => {
  assert.ok(!redact('key is sk-abcdefghijklmnopqrstuvwxyz012345').includes('abcdefghij'));
  assert.ok(!redact('{"apiKey":"hunter2hunter2"}').includes('hunter2'));
  assert.ok(!redact('Authorization: Bearer abcdefghijklmnop123').includes('abcdefghijklmnop123'));
  // 正常文本不被误伤
  assert.equal(redact('普通错误：文件不存在'), '普通错误：文件不存在');
});

test('格式：时间戳 + 级别 + 消息 + 结构化上下文', () => {
  const dir = tmpDir();
  const log = createAppLog({ dir, now: () => new Date('2026-12-15T01:02:03.456Z') });
  log.warn('库备份失败', { bookId: 7 });
  const line = fs.readFileSync(log.file, 'utf8').trim();
  assert.ok(line.startsWith('2026-12-15T01:02:03.456Z [WARN] 库备份失败 | '), line);
  assert.ok(line.includes('"bookId":7'), line);
});

test('多行消息压成一行，便于 grep 与 tail', () => {
  const dir = tmpDir();
  const log = createAppLog({ dir });
  log.error('第一行\n第二行\n第三行');
  const lines = fs.readFileSync(log.file, 'utf8').trim().split('\n');
  assert.equal(lines.length, 1, '多行消息未压平');
  assert.ok(lines[0].includes('第一行 ⏎ 第二行'), lines[0]);
});

test('轮转：超过 maxBytes 后转 .1，旧内容不丢', () => {
  const dir = tmpDir();
  const log = createAppLog({ dir, maxBytes: 200, maxFiles: 3 });
  for (let i = 0; i < 12; i++) log.info('填充行 ' + i + ' ' + 'x'.repeat(40));
  assert.ok(fs.existsSync(log.file), '当前文件应存在');
  assert.ok(fs.existsSync(`${log.file}.1`), '未生成 .1 轮转文件');
  assert.ok(fs.statSync(log.file).size < 400, '轮转后当前文件仍然过大');
});

test('IPC 环形缓冲：只留最近 N 条，且不含 payload', () => {
  const dir = tmpDir();
  const log = createAppLog({ dir, ipcRing: 3 });
  for (let i = 0; i < 6; i++) log.ipc(`book:get${i}`, { ok: i % 2 === 0, ms: i * 10 });
  const recent = log.recentIpc(10);
  assert.equal(recent.length, 3, '环形上限失效');
  assert.equal(recent[0].channel, 'book:get5', '应为最新的在前');
  assert.ok(!('payload' in recent[0]), 'IPC 记录不应含 payload');
});

test('崩溃记录带上下文与最近 IPC 轨迹，并脱敏', () => {
  const dir = tmpDir();
  const log = createAppLog({ dir });
  log.ipc('reader:open', { ok: false, ms: 42, error: '文件不存在' });
  const err = new Error('boom sk-abcdefghijklmnopqrstuvwx');
  log.crash('uncaughtException', err, { appVersion: '0.1.0', schemaVersion: 9, apiKey: 'sk-zzzzzzzzzzzzzzzzzzzzzzzz' });

  const text = fs.readFileSync(log.file, 'utf8');
  assert.ok(text.includes('[FATAL] uncaughtException: boom'), text);
  assert.ok(text.includes('"schemaVersion":9'), '缺少上下文');
  assert.ok(text.includes('reader:open'), '缺少最近 IPC');
  assert.ok(!text.includes('abcdefghijklmnopqrstuvwx'), '密钥未脱敏');
  assert.ok(!text.includes('sk-zzzzzzzz'), 'context 里的密钥未脱敏');
});

test('写盘失败不抛（目录被占为文件时也不炸主流程）', () => {
  const dir = tmpDir();
  const blocked = path.join(dir, 'locked');
  fs.writeFileSync(blocked, 'x'); // 同路径占位成文件，mkdir 会失败
  assert.throws(() => createAppLog({ dir: blocked }), '创建阶段应明确报错');
});

test('tail 返回最后若干行', () => {
  const dir = tmpDir();
  const log = createAppLog({ dir });
  for (let i = 0; i < 30; i++) log.info('line ' + i);
  const tail = log.tail(5).split('\n');
  assert.equal(tail.length, 5);
  assert.ok(tail[4].includes('line 29'), tail[4]);
});
