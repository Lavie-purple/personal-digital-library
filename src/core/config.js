'use strict';

const fs = require('node:fs');
const path = require('node:path');

/**
 * 配置（AGENTS.md：启动必须打印"当前默认值/用户覆盖值/来源文件"三行；密钥脱敏后打印）。
 * 用户覆盖 = <dataDir>/config.json（JSON，键名与 DEFAULTS 一致）；文件不存在 = 全默认。
 * 写入只走 saveConfigOverride（原子写：tmp + rename），禁止在应用外手工改运行中的配置。
 */
const DEFAULTS = Object.freeze({
  scanBatchSize: 200,        // 扫描批次大小（断点续扫粒度）
  readerSaveThrottleMs: 5000, // 阅读进度节流保存间隔（SPEC §16）
  coversThumbSize: 256,       // 封面缩略图边长上限（SPEC §7 红线：网格只载缩略图）
  minWindowWidth: 1024,       // SPEC §4 默认值 2
  minWindowHeight: 640,
  orphanSessionCapMinutes: 30, // 幽灵会话计时封顶（reading-progress.service）
  watchAutoImport: true,     // Watcher 新文件落入库根自动导入；false = 待确认导入（下次手动扫描）
  dailyGoalMinutes: 30,      // 数据视角「今日阅读目标」（分钟）
  aiApiBase: 'https://openrouter.ai/api/v1', // AI 元数据补全信源（SPEC v1.2）
  aiModel: 'nvidia/nemotron-3.5-super-vl:free',
  aiApiKey: '',               // 密钥只存本机 config.json，禁止入源码/构建产物/日志
});

/** 打印与日志中脱敏的字段（密钥不入日志） */
const SECRET_KEYS = new Set(['aiApiKey']);

function redact(obj) {
  return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, SECRET_KEYS.has(k) ? (v ? '***' : '') : v]));
}

function readOverrides(configPath) {
  if (!fs.existsSync(configPath)) return {};
  try {
    return JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (err) {
    console.error(`[config] 配置文件解析失败，回退全默认：${err.message}（${configPath}）`);
    return {};
  }
}

function loadConfig(dataDir) {
  const configPath = path.join(dataDir, 'config.json');
  const overrides = readOverrides(configPath);
  const merged = { ...DEFAULTS, ...overrides };
  // 启动三行打印（AGENTS.md 硬约束）——密钥脱敏
  console.log(`[config] 当前默认值: ${JSON.stringify(redact(DEFAULTS))}`);
  console.log(`[config] 用户覆盖值: ${JSON.stringify(redact(overrides))}`);
  console.log(`[config] 来源文件: ${configPath}${fs.existsSync(configPath) ? '' : '（不存在，使用全默认）'}`);
  return { values: merged, configPath };
}

/**
 * 受控写入：合并既有覆盖项，原子落盘；返回合并后的生效值（不打印，密钥不回显）。
 * patch 中值为 undefined 表示删除该项覆盖（回落到默认值）——设置页「留空恢复默认」走这里。
 */
function saveConfigOverride(dataDir, patch) {
  const configPath = path.join(dataDir, 'config.json');
  const next = { ...readOverrides(configPath) };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) delete next[key];
    else next[key] = value;
  }
  const tmp = `${configPath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2));
  fs.renameSync(tmp, configPath);
  return { values: { ...DEFAULTS, ...next }, configPath };
}

module.exports = { loadConfig, saveConfigOverride, DEFAULTS, SECRET_KEYS };
