'use strict';

/**
 * ReaderAdapter 基类（SPEC §16 契约：open/render/search/TOC/annotation/progress/close）。
 *
 * 核心层职责 = 文档模型 + 定位（locator）与进度换算 + 文内搜索；
 * 视觉渲染（分页/字体/主题）属于渲染层（UI 阶段），业务层禁止直接依赖具体格式实现。
 *
 * Locator 约定（SPEC §3 锁死项 1；JSON 自带 kind 字段做版本化，后续扩展字段不破坏旧数据）：
 *   txt  → { kind:'txt',  charOffset, line }
 *   epub → { kind:'epub', sectionIndex, charOffset, anchorText }  （文本锚点；标准 CFI 生成/解析随 UI 阶段接入，见 SPEC §4）
 *   pdf  → { kind:'pdf',  page }
 */
class ReaderAdapter {
  async open(filePath) {
    throw new Error('ReaderAdapter 子类必须实现 open()');
  }

  async close() {
    // 无资源则空实现；子类按需释放（如 pdf.js 文档句柄）
  }

  /** @returns {Array<{locator: object, title: string, level: number}>} */
  getToc() {
    return [];
  }

  /** @returns {Promise<Array<{locator: object, snippet: string}>>} */
  async searchInDocument() {
    return [];
  }

  /** locator → 0..10000 万分比（SPEC §9 进度口径） */
  computeProgress() {
    return 0;
  }

  /** 越界/损坏 locator 收敛到合法值（外部数据不可信） */
  normalizeLocator(locator) {
    return locator;
  }

  /** @returns {{format: string, totalLabel: string, total: number}} */
  getDocumentInfo() {
    return { format: 'unknown', totalLabel: 'sections', total: 0 };
  }
}

module.exports = { ReaderAdapter };
