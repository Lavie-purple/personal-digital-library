'use strict';

/**
 * 应用日志（SPEC §21 失败分支：崩溃可追溯）。
 *
 * 设计约束
 * - 纯 Node，不依赖 electron：core 层禁 electron，日志要能被 headless 测试直接调用。
 * - 写盘失败绝不向上抛：磁盘满 / 目录只读时应用必须继续跑，日志是旁路不是主路。
 * - 落盘前脱敏：API Key、Bearer Token 一律不得进日志文件（AGENTS.md 安全边界）。
 * - 滚动上限：单文件 maxBytes，保留 maxFiles 份，避免长期运行吃满用户磁盘。
 * - 最近 IPC 环形缓冲：崩溃时最有价值的是"崩之前调了什么"，只记 channel/耗时/成败，不记 payload。
 */

const fs = require('node:fs');
const path = require('node:path');

const DEFAULTS = {
  maxBytes: 2 * 1024 * 1024,
  maxFiles: 4,
  ipcRing: 80,
};

/** 单行日志压缩到一行（多行栈会破坏 grep 与 tail），并截断超长内容 */
const MAX_MESSAGE = 4000;

function oneLine(text) {
  return String(text).replace(/\r?\n/g, ' ⏎ ');
}

/** 脱敏：先整体替换密钥形态，再替换键值形态 */
function redact(text) {
  let out = String(text);
  out = out.replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, 'sk-[REDACTED]');
  out = out.replace(/((?:api[_-]?key|apikey|token|secret|password)"?\s*[:=]\s*"?)([^",\s}]{6,})/gi, '$1[REDACTED]');
  out = out.replace(/(Bearer\s+)[A-Za-z0-9._-]{12,}/g, '$1[REDACTED]');
  return out;
}

function safeJson(value) {
  try {
    return JSON.stringify(value);
  } catch {
    // 循环引用 / BigInt 等：退化为可读字符串，绝不抛
    try {
      return String(value);
    } catch {
      return '[unserializable]';
    }
  }
}

/**
 * @param {object} opts
 * @param {string} opts.dir      日志目录（绝对路径）
 * @param {string} [opts.name]   文件名主干，默认 app → app.log
 * @param {number} [opts.maxBytes]
 * @param {number} [opts.maxFiles]
 * @param {number} [opts.ipcRing]
 * @param {() => Date} [opts.now] 注入时钟，便于测试轮转
 */
function createAppLog({
  dir,
  name = 'app',
  maxBytes = DEFAULTS.maxBytes,
  maxFiles = DEFAULTS.maxFiles,
  ipcRing = DEFAULTS.ipcRing,
  now = () => new Date(),
} = {}) {
  if (!dir) throw new Error('createAppLog 需要 dir');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${name}.log`);
  const ring = [];

  function rotate() {
    let size = 0;
    try {
      size = fs.statSync(file).size;
    } catch {
      return; // 还没写过
    }
    if (size < maxBytes) return;
    // app.log → app.log.1 → … 最旧一份丢弃
    for (let i = maxFiles - 1; i >= 1; i--) {
      const from = i === 1 ? file : `${file}.${i - 1}`;
      const to = `${file}.${i}`;
      try {
        if (fs.existsSync(from)) fs.renameSync(from, to);
      } catch {
        // 滚动失败就继续写当前文件，不阻断
      }
    }
  }

  function write(level, message, meta) {
    const ts = now().toISOString();
    let line = `${ts} [${level}] ${oneLine(redact(message))}`;
    if (meta && typeof meta === 'object') {
      const keys = Object.keys(meta);
      if (keys.length) line += ` | ${oneLine(redact(safeJson(meta)))}`;
    }
    if (line.length > MAX_MESSAGE) line = line.slice(0, MAX_MESSAGE) + '…[truncated]';
    line += '\n';
    try {
      rotate();
      fs.appendFileSync(file, line, 'utf8');
    } catch {
      // 写不进去也不抛：日志是旁路
    }
    return line;
  }

  return {
    dir,
    file,
    info: (message, meta) => write('INFO', message, meta),
    warn: (message, meta) => write('WARN', message, meta),
    error: (message, meta) => write('ERROR', message, meta),

    /** IPC 调用记录：只留 channel / 成败 / 耗时，不落 payload（可能有路径与隐私） */
    ipc(channel, { ok, ms, error } = {}) {
      ring.push({
        t: now().toISOString(),
        channel: String(channel).slice(0, 80),
        ok: ok !== false,
        ms: Number.isFinite(ms) ? Math.round(ms) : null,
        error: error ? oneLine(String(error)).slice(0, 160) : null,
      });
      if (ring.length > ipcRing) ring.shift();
    },

    /** 最近一次 IPC 快照（新→旧），崩溃记录用 */
    recentIpc(limit = 20) {
      return ring.slice(-limit).reverse();
    },

    /**
     * 崩溃记录：附带上下文与最近的 IPC 轨迹。
     * @param {string} kind   崩溃类型（uncaughtException / render-process-gone …）
     * @param {unknown} err
     * @param {object} [context] 额外上下文（版本、schema、窗口状态等），已脱敏
     */
    crash(kind, err, context = {}) {
      const e = err instanceof Error ? err : new Error(String(err));
      const stack = (e.stack || '').split('\n').slice(0, 24).join(' ⏎ ');
      return write('FATAL', `${kind}: ${e.message}`, {
        ...context,
        stack,
        recentIpc: this.recentIpc(20),
      });
    },

    /** 读末尾若干行（给"复制诊断信息"用） */
    tail(lines = 120) {
      try {
        const text = fs.readFileSync(file, 'utf8');
        return text.split('\n').filter(Boolean).slice(-lines).join('\n');
      } catch {
        return '';
      }
    },
  };
}

module.exports = { createAppLog, redact, DEFAULTS };
