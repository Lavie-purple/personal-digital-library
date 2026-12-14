// 阅读进度保存失败本地重试队列（SPEC §16 / T-15）。
// 纯数据模块、无 DOM 依赖：失败时把最后一次定位写入 localStorage，下次打开同一本书提示恢复。

export const RETRY_STORAGE_KEY = 'pdl.progressRetryQueue.v1';
const MAX_ENTRIES = 50;

export function readQueue(storage) {
  if (!storage) return [];
  try {
    const raw = storage.getItem(RETRY_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((e) => e && Number.isFinite(Number(e.bookId)) && e.payload && typeof e.payload === 'object');
  } catch {
    return [];
  }
}

export function writeQueue(storage, queue) {
  if (!storage) return false;
  try {
    storage.setItem(RETRY_STORAGE_KEY, JSON.stringify(queue.slice(0, MAX_ENTRIES)));
    return true;
  } catch {
    return false;
  }
}

export function getRetry(storage, bookId) {
  return readQueue(storage).find((e) => Number(e.bookId) === Number(bookId)) || null;
}

export function enqueueRetry(storage, { bookId, format = null, payload, error = '', at = Date.now() }) {
  if (!Number.isFinite(Number(bookId))) throw new Error(`bookId 无效：${bookId}`);
  if (!payload || typeof payload !== 'object') throw new Error('payload 必须为定位对象');
  const queue = readQueue(storage);
  const idx = queue.findIndex((e) => Number(e.bookId) === Number(bookId));
  const isoSavedAt = new Date(at).toISOString();
  const message = String((error && error.message) || error || '未知错误');
  const prev = idx >= 0 ? queue[idx] : null;
  const entry = {
    bookId: Number(bookId),
    format: format || prev?.format || null,
    payload,
    attempts: (prev?.attempts || 0) + 1,
    lastError: message,
    savedAt: isoSavedAt,
    firstFailedAt: prev?.firstFailedAt || isoSavedAt,
  };
  if (idx >= 0) queue[idx] = entry;
  else queue.unshift(entry);
  writeQueue(storage, queue);
  return entry;
}

export function clearRetry(storage, bookId) {
  const queue = readQueue(storage);
  const next = queue.filter((e) => Number(e.bookId) !== Number(bookId));
  if (next.length === queue.length) return false;
  writeQueue(storage, next);
  return true;
}

export function describePayload(payload) {
  if (!payload || typeof payload !== 'object') return '未知位置';
  if (payload.page != null) return `第 ${payload.page} 页`;
  const pct = payload.ratio != null ? `约 ${Math.round(Math.max(0, Math.min(1, Number(payload.ratio) || 0)) * 100)}%` : '';
  if (payload.sectionIndex != null) return pct ? `第 ${Number(payload.sectionIndex) + 1} 节 · ${pct}` : `第 ${Number(payload.sectionIndex) + 1} 节`;
  return pct || '已记录位置';
}
