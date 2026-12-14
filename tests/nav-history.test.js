'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const historySrc = fs.readFileSync(path.join(__dirname, '../src/renderer/nav-history.js'), 'utf8');
const appNavSrc = fs.readFileSync(path.join(__dirname, '../src/renderer/app-nav.js'), 'utf8');
const historyUrl = 'data:text/javascript;base64,' + Buffer.from(historySrc, 'utf8').toString('base64');
const uiStubUrl = 'data:text/javascript;base64,' + Buffer.from(`
export const isDialogOpen = () => !!globalThis.__navTestDialogOpen;
export const closeDialog = () => {
  globalThis.__navTestDialogClosed = (globalThis.__navTestDialogClosed || 0) + 1;
  globalThis.__navTestDialogOpen = false;
};
`, 'utf8').toString('base64');
const appNavUrl = 'data:text/javascript;base64,' + Buffer.from(
  appNavSrc
    .replace("'./nav-history.js'", JSON.stringify(historyUrl))
    .replace("'./ui.js'", JSON.stringify(uiStubUrl)),
  'utf8'
).toString('base64');

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test('导航历史：push 截断前进分支，back/forward 不越界，replace 原地替换', async () => {
  const { createNavHistory } = await import(historyUrl);
  const h = createNavHistory({ type: 'shelf', view: 'all', categoryId: null });
  assert.equal(h.canBack, false);
  assert.equal(h.canForward, false);
  assert.equal(h.back(), null);
  assert.equal(h.forward(), null);

  h.push({ type: 'shelf', view: 'reading', categoryId: null });
  h.push({ type: 'detail', bookId: 3 });
  assert.equal(h.current.type, 'detail');
  assert.equal(h.canBack, true);

  assert.deepEqual(h.back(), { type: 'shelf', view: 'reading', categoryId: null });
  assert.equal(h.current.view, 'reading');
  assert.equal(h.canForward, true);
  assert.deepEqual(h.forward(), { type: 'detail', bookId: 3 });
  assert.equal(h.current.bookId, 3);

  h.back();
  h.push({ type: 'reader', bookId: 9 });
  assert.equal(h.canForward, false, '新 push 必须截断旧的前进分支');
  assert.equal(h.current.type, 'reader');

  h.replace({ type: 'reader', bookId: 10 });
  assert.equal(h.current.bookId, 10);
  assert.equal(h.entries.length, 3, 'replace 不增长历史');
});

test('导航历史：超过上限丢弃最旧条目且索引仍指向最新', async () => {
  const { createNavHistory } = await import(historyUrl);
  const h = createNavHistory({ type: 'shelf', view: 'all', categoryId: null });
  for (let i = 1; i <= 120; i++) h.push({ type: 'detail', bookId: i });
  assert.equal(h.entries.length, 100);
  assert.equal(h.current.bookId, 120);
  assert.equal(h.entries[0].bookId, 21);
  assert.equal(h.canForward, false);
});

function makeNavigator() {
  const log = [];
  const state = { view: 'all', categoryId: null };
  const deps = {
    getShelf: () => ({ ...state }),
    isSameShelf: (e) => state.view === e.view && state.categoryId === e.categoryId,
    setShelf: (e) => { state.view = e.view; state.categoryId = e.categoryId; },
    renderShelf: async () => { log.push(['renderShelf', state.view, state.categoryId]); },
    closeOverlays: () => log.push(['closeOverlays']),
    openDetail: async (id) => { log.push(['detail', id]); },
    openReader: (id) => log.push(['reader', id]),
    openKnowledge: ({ onClose }) => { log.push(['knowledge']); deps._knowledgeClose = onClose; },
    openData: ({ onClose }) => { log.push(['data']); deps._dataClose = onClose; },
    openShowcase: ({ onClose }) => { log.push(['showcase']); deps._showcaseClose = onClose; },
    onError: (label, err) => log.push(['error', label, String((err && err.message) || err)]),
  };
  return { deps, state, log };
}

test('导航器：书架视图/分类进入历史，同视图重复点击不产生新条目', async () => {
  globalThis.__navTestDialogOpen = false;
  const { createAppNavigator } = await import(appNavUrl);
  const { deps, log } = makeNavigator();
  const nav = createAppNavigator(deps);
  assert.deepEqual(nav.current, { type: 'shelf', view: 'all', categoryId: null });

  await nav.navigateShelf('reading', null);
  assert.equal(nav.current.view, 'reading');
  assert.equal(log.filter((x) => x[0] === 'renderShelf').length, 1);
  await nav.navigateShelf('reading', null);
  assert.equal(log.filter((x) => x[0] === 'renderShelf').length, 1, '相同视图不重复渲染/入栈');

  await nav.navigateShelf('reading', 5);
  assert.equal(nav.current.categoryId, 5);
  nav.goBack();
  assert.equal(nav.current.categoryId, null);
  nav.goBack();
  assert.equal(nav.current.view, 'all');
  assert.equal(nav.canBack, false);
  nav.goForward();
  assert.equal(nav.current.view, 'reading');
  assert.equal(log.filter((x) => x[0] === 'renderShelf').length, 5, '每次入栈/回退/前进都按目标书架条目渲染');
});

test('导航器：覆盖层从书架入栈、覆盖层之间替换，后退/前进可还原', async () => {
  globalThis.__navTestDialogOpen = false;
  const { createAppNavigator } = await import(appNavUrl);
  const { deps, log } = makeNavigator();
  const nav = createAppNavigator(deps);
  await nav.goDetail(7);
  assert.deepEqual(nav.current, { type: 'detail', bookId: 7 });
  await nav.goReader(7);
  assert.deepEqual(nav.current, { type: 'reader', bookId: 7 }, '详情→阅读替换详情，不叠两层');
  assert.equal(log.filter((x) => x[0] === 'closeOverlays').length, 2);

  nav.goBack();
  await tick();
  assert.equal(nav.current.type, 'shelf');
  assert.deepEqual(log.filter((x) => x[0] === 'shelf'), []);
  nav.goForward();
  await tick();
  assert.deepEqual(nav.current, { type: 'reader', bookId: 7 });
  assert.equal(log.filter((x) => x[0] === 'reader').length, 2);

  await nav.goKnowledge();
  assert.deepEqual(nav.current, { type: 'knowledge' });
  await nav.goData();
  assert.deepEqual(nav.current, { type: 'data' }, '视角之间互相替换');
  await nav.goShowcase();
  assert.deepEqual(nav.current, { type: 'showcase' });
});

test('导航器：手动关闭覆盖层（关闭按钮/Esc）回退一格，前进可重开', async () => {
  globalThis.__navTestDialogOpen = false;
  const { createAppNavigator } = await import(appNavUrl);
  const { deps, log } = makeNavigator();
  const nav = createAppNavigator(deps);
  await nav.goKnowledge();
  assert.equal(typeof deps._knowledgeClose, 'function');
  deps._knowledgeClose();
  await tick();
  assert.equal(nav.current.type, 'shelf');
  assert.equal(nav.canForward, true);
  nav.goForward();
  await tick();
  assert.equal(nav.current.type, 'knowledge');
  assert.equal(log.filter((x) => x[0] === 'knowledge').length, 2);

  await nav.goDetail(11); // 覆盖层→覆盖层替换
  deps._knowledgeClose(); // 旧覆盖层的迟到回调，类型不匹配应忽略
  await tick();
  assert.deepEqual(nav.current, { type: 'detail', bookId: 11 });

  nav.handleOverlayClosed('detail');
  await tick();
  assert.equal(nav.current.type, 'shelf');
});

test('导航器：普通弹层（设置/扫描等）后退只关闭弹层、不移动历史', async () => {
  globalThis.__navTestDialogOpen = false;
  globalThis.__navTestDialogClosed = 0;
  const { createAppNavigator } = await import(appNavUrl);
  const { deps } = makeNavigator();
  const nav = createAppNavigator(deps);
  await nav.navigateShelf('recent', null);
  globalThis.__navTestDialogOpen = true;
  nav.handleNavCommand('back');
  assert.equal(globalThis.__navTestDialogClosed, 1);
  assert.equal(nav.current.view, 'recent', '关闭弹层不改变书架历史位置');

  nav.goForward();
  assert.equal(nav.canForward, false);
});

test('导航器：鼠标侧键命令去重（同方向 80ms 内只执行一次，不同方向不互相吞）', async () => {
  globalThis.__navTestDialogOpen = false;
  const { createAppNavigator } = await import(appNavUrl);
  const { deps } = makeNavigator();
  const nav = createAppNavigator(deps);
  await nav.navigateShelf('reading', null);
  await nav.navigateShelf('unread', null);
  assert.equal(nav.current.view, 'unread');

  nav.handleNavCommand('back');
  assert.equal(nav.current.view, 'reading');
  nav.handleNavCommand('back');
  assert.equal(nav.current.view, 'reading', '重复事件被去重，不连续回退两格');
  nav.handleNavCommand('forward');
  assert.equal(nav.current.view, 'unread');
  nav.handleNavCommand('unknown');
  assert.equal(nav.current.view, 'unread');
});

test('导航器：分类被删除后替换当前书架条目，回退不再回到已删分类', async () => {
  globalThis.__navTestDialogOpen = false;
  const { createAppNavigator } = await import(appNavUrl);
  const { deps } = makeNavigator();
  const nav = createAppNavigator(deps);
  await nav.navigateShelf('all', 9);
  nav.syncShelfEntry({ view: 'all', categoryId: null });
  assert.deepEqual(nav.current, { type: 'shelf', view: 'all', categoryId: null });
  nav.goBack();
  assert.deepEqual(nav.current, { type: 'shelf', view: 'all', categoryId: null });
  await nav.navigateShelf('reading', null);
  assert.equal(nav.current.view, 'reading');
  await nav.goData();
  nav.syncShelfEntry({ view: 'all', categoryId: null });
  assert.equal(nav.current.type, 'data', '非书架当前条目时不改历史');
});

test('导航器：异步打开详情过期后不再执行后续渲染', async () => {
  globalThis.__navTestDialogOpen = false;
  let resolveDetail;
  let capturedOpts;
  const { createAppNavigator } = await import(appNavUrl);
  const { deps, log } = makeNavigator();
  deps.openDetail = (id, opts) => {
    log.push(['detail-start', id]);
    capturedOpts = opts;
    return new Promise((resolve) => { resolveDetail = resolve; });
  };
  const nav = createAppNavigator(deps);
  const pending = nav.goDetail(1);
  await nav.goData();
  assert.equal(capturedOpts.isStale(), true, '新导航后旧详情打开应判为过期');
  resolveDetail();
  await pending;
  assert.equal(nav.current.type, 'data');
});

test('侧键 DOM 兜底：button 3=后退 / 4=前进，其余忽略并可解绑', async () => {
  const { bindMouseSideButtons } = await import(appNavUrl);
  const handlers = new Map();
  let prevented = 0;
  const target = {
    addEventListener: (type, fn) => {
      if (!handlers.has(type)) handlers.set(type, new Set());
      handlers.get(type).add(fn);
    },
    removeEventListener: (type, fn) => handlers.get(type)?.delete(fn),
  };
  const fired = [];
  const unbind = bindMouseSideButtons((dir) => fired.push(dir), target);
  const fire = (type, button) => {
    for (const fn of handlers.get(type) || []) fn({ button, preventDefault: () => { prevented += 1; } });
  };
  fire('mouseup', 3);
  fire('mouseup', 4);
  fire('auxclick', 3);
  fire('mouseup', 0);
  assert.deepEqual(fired, ['back', 'forward', 'back']);
  assert.equal(prevented, 3);
  unbind();
  fire('mouseup', 3);
  assert.equal(fired.length, 3, '解绑后不再触发');
});
