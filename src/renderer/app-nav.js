import { createNavHistory } from './nav-history.js';
import { isDialogOpen, closeDialog } from './ui.js';

const MOUSE_NAV_DEDUPE_MS = 80;

/**
 * 应用内导航历史控制器：书架视图/分类 + 单层覆盖层（详情/阅读/知识/数据/展示）。
 * 渲染与打开逻辑由 deps 注入，本模块只管历史栈、前进/后退与关闭通知。
 */
export function createAppNavigator(deps) {
  const nav = createNavHistory({ type: 'shelf', ...deps.getShelf() });
  let applySeq = 0;
  let navApplying = false;
  let lastCommand = { dir: '', at: 0 };

  function handleOverlayClosed(type) {
    queueMicrotask(() => {
      if (navApplying) return;
      if (nav.current.type !== type) return;
      const prev = nav.back();
      if (prev) apply(prev);
    });
  }

  async function apply(entry) {
    const seq = ++applySeq;
    navApplying = true;
    try {
      deps.closeOverlays();
      if (entry.type === 'shelf') {
        const same = deps.isSameShelf(entry);
        deps.setShelf(entry);
        if (!same) await deps.renderShelf({ isStale: () => seq !== applySeq });
      } else if (entry.type === 'detail') {
        try {
          await deps.openDetail(entry.bookId, { isStale: () => seq !== applySeq });
        } catch (err) {
          deps.onError('打开详情失败', err);
        }
      } else if (entry.type === 'reader') {
        deps.openReader(entry.bookId, entry.opts);
      } else if (entry.type === 'knowledge') {
        deps.openKnowledge({ onClose: () => handleOverlayClosed('knowledge') });
      } else if (entry.type === 'data') {
        deps.openData({ onClose: () => handleOverlayClosed('data') });
      } else if (entry.type === 'showcase') {
        deps.openShowcase({ onClose: () => handleOverlayClosed('showcase') });
      }
    } finally {
      if (seq === applySeq) navApplying = false;
    }
  }

  function navigateShelf(view, categoryId = null) {
    const entry = { type: 'shelf', view, categoryId: categoryId == null ? null : Number(categoryId) };
    const cur = nav.current;
    if (cur.type === 'shelf' && cur.view === entry.view && cur.categoryId === entry.categoryId) {
      return Promise.resolve();
    }
    nav.push(entry);
    return apply(entry);
  }

  function navigateOverlay(entry) {
    if (nav.current.type === 'shelf') nav.push(entry);
    else nav.replace(entry);
    return apply(entry);
  }

  function goBack() {
    if (isDialogOpen() && nav.current.type !== 'detail') {
      closeDialog();
      return;
    }
    const entry = nav.back();
    if (entry) apply(entry);
  }

  function goForward() {
    if (isDialogOpen() && nav.current.type !== 'detail') return;
    const entry = nav.forward();
    if (entry) apply(entry);
  }

  function handleNavCommand(direction) {
    if (direction !== 'back' && direction !== 'forward') return;
    const now = Date.now();
    if (lastCommand.dir === direction && now - lastCommand.at < MOUSE_NAV_DEDUPE_MS) return;
    lastCommand = { dir: direction, at: now };
    if (direction === 'back') goBack();
    else goForward();
  }

  return {
    get current() { return nav.current; },
    get canBack() { return nav.canBack; },
    get canForward() { return nav.canForward; },
    navigateShelf,
    goDetail: (bookId) => navigateOverlay({ type: 'detail', bookId: Number(bookId) }),
    goReader: (bookId, opts) => navigateOverlay(
      opts && (opts.query || opts.jumpLocator)
        ? { type: 'reader', bookId: Number(bookId), opts }
        : { type: 'reader', bookId: Number(bookId) }
    ),
    goKnowledge: () => navigateOverlay({ type: 'knowledge' }),
    goData: () => navigateOverlay({ type: 'data' }),
    goShowcase: () => navigateOverlay({ type: 'showcase' }),
    handleOverlayClosed,
    syncShelfEntry: (shelf) => {
      if (nav.current.type === 'shelf') nav.replace({ type: 'shelf', ...shelf });
    },
    handleNavCommand,
    goBack,
    goForward,
  };
}

/** 渲染层兜底：DOM 侧键事件 button 3=后退 / 4=前进；返回解绑函数。 */
export function bindMouseSideButtons(handler, target = window) {
  if (!target || typeof target.addEventListener !== 'function') return () => {};
  const onMouse = (e) => {
    if (e.button !== 3 && e.button !== 4) return;
    if (typeof e.preventDefault === 'function') e.preventDefault();
    handler(e.button === 3 ? 'back' : 'forward');
  };
  target.addEventListener('mouseup', onMouse);
  target.addEventListener('auxclick', onMouse);
  return () => {
    target.removeEventListener('mouseup', onMouse);
    target.removeEventListener('auxclick', onMouse);
  };
}
