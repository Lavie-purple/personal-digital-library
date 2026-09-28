/**
 * API 装配：Electron 内用 preload 注入的 window.pdl（真实数据流）；
 * 普通浏览器（无 window.pdl）切 mock-api——仅供视觉样张预览，绝不参与真实数据流。
 */
import mock from './mock-api.js';

export const IS_MOCK = typeof window === 'undefined' || !window.pdl;
export const STATUS_ZH = { UNREAD: '未开始', READING: '阅读中', COMPLETED: '已读', PAUSED: '暂停', ABANDONED: '弃读' };
export const api = IS_MOCK ? mock : window.pdl;
