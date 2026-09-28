'use strict';

const fs = require('node:fs');
const path = require('node:path');

/**
 * 配置（AGENTS.md：禁止在应用运行时改配置文件；启动必须打印"当前默认值/用户覆盖值/来源文件"三行）。
 * 用户覆盖 = <dataDir>/config.json（JSON，键名与 DEFAULTS 一致）；文件不存在 = 全默认。
 */
const DEFAULTS = Object.freeze({
  scanBatchSize: 200,        // 扫描批次大小（断点续扫粒度）
  readerSaveThrottleMs: 5000, // 阅读进度节流保存间隔（SPEC §16）
  coversThumbSize: 256,       // 封面缩略图边长上限（SPEC §7 红线：网格只载缩略图）
  minWindowWidth: 1024,       // SPEC §4 默认值 2
  minWindowHeight: 640,
  orphanSessionCapMinutes: 30, // 幽灵会话计时封顶（reading-progress.service）
});

function loadConfig(dataDir) {
  const configPath = path.join(dataDir, 'config.json');
  let overrides = {};
  if (fs.existsSync(configPath)) {
    try {
      overrides = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch (err) {
      overrides = {};
      console.error(`[config] 配置文件解析失败，回退全默认：${err.message}（${configPath}）`);
    }
  }
  const merged = { ...DEFAULTS, ...overrides };
  // 启动三行打印（AGENTS.md 硬约束）
  console.log(`[config] 当前默认值: ${JSON.stringify(DEFAULTS)}`);
  console.log(`[config] 用户覆盖值: ${JSON.stringify(overrides)}`);
  console.log(`[config] 来源文件: ${configPath}${fs.existsSync(configPath) ? '' : '（不存在，使用全默认）'}`);
  return { values: merged, configPath };
}

module.exports = { loadConfig, DEFAULTS };
