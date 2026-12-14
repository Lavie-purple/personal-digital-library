'use strict';

const path = require('node:path');
const chokidar = require('chokidar');

const DEBOUNCE_MS = 500;

/**
 * 库根 Watcher（SPEC §11）：chokidar（Windows 底层 ReadDirectoryChangesW）递归监控全部库根，
 * 事件去抖 500ms 批处理，只把本批变动路径交给 ScannerService.syncChangedPaths 增量对账/导入，
 * 禁止全库重扫。
 */
class WatcherService {
  constructor({ scanner, debounceMs = DEBOUNCE_MS, getAutoImport = () => true, onChange = null }) {
    if (!scanner) throw new Error('WatcherService 需要 scanner');
    this.scanner = scanner;
    this.debounceMs = debounceMs;
    this.getAutoImport = getAutoImport;
    this.onChange = onChange;
    this._watcher = null;
    this._roots = [];
    this._pending = new Set();
    this._timer = null;
    this._flushing = null;
    this._closed = false;
  }

  get roots() {
    return [...this._roots];
  }

  get running() {
    return !!this._watcher;
  }

  async start(roots) {
    await this.setRoots(roots);
  }

  /** 库根集合变化时重建监听（去重并 resolve；无根则关闭监听）。 */
  async setRoots(roots) {
    this._closed = false;
    const next = [...new Set((roots || []).filter(Boolean).map((r) => path.resolve(r)))];
    const same = next.length === this._roots.length && next.every((r, i) => r === this._roots[i]);
    this._roots = next;
    if (same && this._watcher) return;
    if (same && !this._roots.length) return;
    await this.#rebuild();
  }

  async #rebuild() {
    if (this._watcher) {
      const old = this._watcher;
      this._watcher = null;
      await old.close().catch(() => {});
    }
    this._pending.clear();
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    if (!this._roots.length || this._closed) return;
    const watcher = chokidar.watch(this._roots, {
      ignoreInitial: true,
      persistent: true,
      awaitWriteFinish: { stabilityThreshold: 200, pollInterval: 50 },
      ignored: (p) => /(^|[\\/])(\.|~\$)/.test(p),
    });
    this._watcher = watcher;
    const enqueue = (p) => this.#enqueue(p);
    watcher.on('add', enqueue).on('change', enqueue).on('unlink', enqueue);
    watcher.on('error', (err) => console.error('[watcher] 监听错误:', err && err.message ? err.message : err));
    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      watcher.once('ready', finish);
      setTimeout(finish, 1500);
    });
  }

  #enqueue(p) {
    if (!p || this._closed) return;
    this._pending.add(p);
    if (this._timer) clearTimeout(this._timer);
    this._timer = setTimeout(() => {
      this._timer = null;
      this.flush().catch((err) => console.error('[watcher] 增量同步失败:', err && err.message ? err.message : err));
    }, this.debounceMs);
  }

  /** 立即处理待处理批次（测试 / 退出前用）；无待处理路径返回 null。 */
  async flush() {
    if (this._flushing) {
      await this._flushing.catch(() => {});
      if (!this._pending.size) return null;
    }
    const paths = [...this._pending];
    this._pending.clear();
    if (!paths.length) return null;
    const run = (async () => {
      const result = await this.scanner.syncChangedPaths(this._roots, paths, {
        allowNewImport: this.getAutoImport() !== false,
      });
      if (this.onChange) {
        try {
          this.onChange({ paths, result });
        } catch (err) {
          console.error('[watcher] onChange 回调失败:', err && err.message ? err.message : err);
        }
      }
      return result;
    })();
    this._flushing = run;
    try {
      return await run;
    } finally {
      if (this._flushing === run) this._flushing = null;
    }
  }

  async stop() {
    this._closed = true;
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    this._pending.clear();
    const watcher = this._watcher;
    this._watcher = null;
    if (watcher) await watcher.close().catch(() => {});
    await (this._flushing || Promise.resolve()).catch(() => {});
  }
}

module.exports = { WatcherService, DEBOUNCE_MS };
