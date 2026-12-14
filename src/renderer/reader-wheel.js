/**
 * PDF 滚轮翻页：累计 deltaY 达阈值翻一档；翻页后锁定至滚轮空闲 lockMs，
 * 避免触控板/惯性滚动一次连翻多页。返回解除绑定的清理函数。
 */
export function bindWheelPager(el, { onPrev, onNext, threshold = 60, lockMs = 140 }) {
  let acc = 0;
  let locked = false;
  let idleTimer = null;
  const onWheel = (e) => {
    if (e.ctrlKey) return;
    if (e.target && typeof e.target.closest === 'function' && e.target.closest('.r-search')) return;
    e.preventDefault();
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => { acc = 0; locked = false; }, lockMs);
    if (locked) return;
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
    acc += e.deltaY * unit;
    if (Math.abs(acc) < threshold) return;
    const dir = acc > 0 ? 1 : -1;
    acc = 0;
    locked = true;
    if (dir > 0) onNext(); else onPrev();
  };
  el.addEventListener('wheel', onWheel, { passive: false });
  return () => {
    clearTimeout(idleTimer);
    el.removeEventListener('wheel', onWheel);
  };
}
