'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const wheelUrl = 'data:text/javascript;base64,' + Buffer.from(
  fs.readFileSync(path.join(__dirname, '../src/renderer/reader-wheel.js'), 'utf8'), 'utf8').toString('base64');
const readSrc = fs.readFileSync(path.join(__dirname, '../src/renderer/reader.js'), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeEl() {
  let handler = null;
  return {
    addEventListener(type, fn, opts) {
      if (type === 'wheel') handler = { fn, opts };
    },
    removeEventListener(type, fn) {
      if (type === 'wheel' && handler && handler.fn === fn) handler = null;
    },
    dispatch(deltaY, extra = {}) {
      let prevented = false;
      const ev = {
        deltaY, deltaMode: 0, ctrlKey: false, target: null,
        preventDefault() { prevented = true; },
        ...extra,
      };
      if (handler) handler.fn(ev);
      return prevented;
    },
    hasHandler: () => !!handler,
  };
}

test('阅读器滚轮翻页：阈值累计/惯性锁/方向/修饰键/清理（默认参数即 60px·140ms）', async () => {
  const { bindWheelPager } = await import(wheelUrl);
  const el = makeEl();
  const calls = [];
  const dispose = bindWheelPager(el, {
    onPrev: () => calls.push('prev'),
    onNext: () => calls.push('next'),
  });

  // 阈值 60：小增量累计，不足不动
  assert.equal(el.dispatch(25), true, '滚轮事件必须 preventDefault 防止页面滚动');
  assert.deepEqual(calls, [], '25px 不足阈值不应翻页');
  el.dispatch(40);
  assert.deepEqual(calls, ['next'], '25+40=65 ≥ 60 翻一档');

  // 惯性锁：140ms 窗口内后续滚轮不再翻页，并顺延空闲计时
  el.dispatch(120);
  el.dispatch(120);
  assert.deepEqual(calls, ['next'], '锁定期内连续滚轮只翻一档');
  await sleep(180);
  el.dispatch(120);
  assert.deepEqual(calls, ['next', 'next'], '空闲超过 140ms 后恢复翻页');

  // 方向：负向翻上一档
  await sleep(180);
  el.dispatch(-120);
  assert.deepEqual(calls, ['next', 'next', 'prev'], '向上滚回退一档');

  // 行模式 deltaMode=1 按 16px/行 归一化：4 行 = 64 ≥ 60
  await sleep(180);
  el.dispatch(4, { deltaMode: 1 });
  assert.deepEqual(calls, ['next', 'next', 'prev', 'next'], 'deltaMode=1 行单位归一化');

  // ctrl+滚轮（缩放）与搜索面板内滚轮不拦截、不翻页
  await sleep(180);
  assert.equal(el.dispatch(120, { ctrlKey: true }), false, 'ctrl+滚轮不应 preventDefault');
  const searchTarget = { closest: (sel) => (sel === '.r-search' ? {} : null) };
  assert.equal(el.dispatch(120, { target: searchTarget }), false, '搜索面板内滚轮不拦截');
  assert.deepEqual(calls, ['next', 'next', 'prev', 'next'], '修饰键/搜索面板内不翻页');

  // 清理：解绑监听并清除锁定时器
  await sleep(180);
  dispose();
  assert.equal(el.hasHandler(), false, 'dispose 后 wheel 监听已移除');
  el.dispatch(120);
  assert.deepEqual(calls, ['next', 'next', 'prev', 'next'], 'dispose 后不再响应滚轮');
});

test('阅读器接入：PDF 绑定 bindWheelPager，关闭时 dispose；目录按钮默认展开', () => {
  assert.match(readSrc, /bindWheelPager\(content,\s*\{\s*onPrev:\s*navPrev,\s*onNext:\s*navNext\s*\}\)/, 'PDF 必须绑定滚轮翻页');
  assert.match(readSrc, /if \(typeof overlay\._pdfWheelDispose === 'function'\) overlay\._pdfWheelDispose\(\)/, '关闭阅读器必须解绑滚轮监听');
  assert.match(readSrc, /id="r-toc-toggle"[^>]*aria-expanded="true"/, '目录按钮必须标记默认展开');
  assert.match(readSrc, /class="r-toc open"/, '目录面板必须默认展开');
});
