'use strict';

/**
 * 展示视角自适应布局断言（SPEC「展示视角 · 多尺寸适配」）。
 * 用「能骗过它的坏法」反查：固定坐标/固定列数/大屏不铺满的旧实现必须在这里变红。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const src = fs.readFileSync(path.join(__dirname, '../src/renderer/showcase-layout.js'), 'utf8');
const url = 'data:text/javascript;base64,' + Buffer.from(src, 'utf8').toString('base64');

let layoutPromise = null;
const layout = () => {
  layoutPromise = layoutPromise || import(url);
  return layoutPromise;
};

const SIZES = [
  [1024, 646], // 最小窗口（minWidth 1024）
  [1280, 720],
  [1440, 800], // 原设计稿
  [1920, 1026],
  [2560, 1400],
  [3440, 1440], // 带鱼屏
];

const overlap = (a, b) => a.x0 < b.x1 - 0.5 && b.x0 < a.x1 - 0.5 && a.y0 < b.y1 - 0.5 && b.y0 < a.y1 - 0.5;

test('群岛地图：任意尺寸下岛屿不越界、互不重叠', async () => {
  const { archipelagoPlan } = await layout();
  for (const [w, h] of SIZES) {
    for (const single of [true, false]) {
      for (const islandCount of single ? [1] : [1, 2, 3]) {
        for (const hasUnc of [false, true]) {
          const plan = archipelagoPlan(w, h, { single, islandCount, hasUnc: !single && hasUnc });
          assert.ok(plan.items.length >= 1, `${w}x${h} 无岛屿`);
          for (const it of plan.items) {
            const { screen } = it;
            assert.ok(screen.x0 >= -1 && screen.x1 <= w + 1, `${w}x${h} 横向越界 ${JSON.stringify(screen)}`);
            assert.ok(screen.y0 >= -1 && screen.y1 <= h + 1, `${w}x${h} 纵向越界 ${JSON.stringify(screen)}`);
            assert.ok(it.scale > 0.15, `${w}x${h} 岛屿缩放失效 ${it.scale}`);
            assert.ok(it.sw > 40 && it.sh > 30, `${w}x${h} 岛屿过小 ${it.sw}x${it.sh}`);
          }
          for (let i = 0; i < plan.items.length; i++) {
            for (let j = i + 1; j < plan.items.length; j++) {
              assert.ok(
                !overlap(plan.items[i].screen, plan.items[j].screen),
                `${w}x${h} 岛屿重叠 ${i}/${j} ${JSON.stringify(plan.items[i].screen)} ${JSON.stringify(plan.items[j].screen)}`
              );
            }
          }
        }
      }
    }
  }
});

test('群岛地图：岛尺寸按舞台等比放大，超宽屏一列一岛（固定像素会在这里变红）', async () => {
  const { archipelagoPlan } = await layout();
  const small = archipelagoPlan(1024, 646, { single: false, islandCount: 3, hasUnc: true });
  const large = archipelagoPlan(2560, 1400, { single: false, islandCount: 3, hasUnc: true });
  for (let i = 0; i < Math.min(small.items.length, large.items.length); i++) {
    assert.ok(large.items[i].sw > small.items[i].sw * 1.8, `岛 ${i} 未随尺寸放大：${small.items[i].sw} → ${large.items[i].sw}`);
    assert.ok(large.items[i].dot.r >= small.items[i].dot.r, `岛 ${i} 点半径未随尺寸增大`);
  }
  // 线性放大幅度：舞台宽 2.5 倍，岛宽至少 1.7 倍（固定像素实现只放大到受上限卡住的比例）
  const grow = large.items[0].sw / small.items[0].sw;
  assert.ok(grow >= (2560 / 1024) * 0.68, `岛宽放大不足：×${grow.toFixed(2)}（舞台 ×2.5）`);
  // 超宽屏：单岛必须占舞台宽 18% 以上，否则三岛会缩在中间、两侧大片空白
  const ultra = archipelagoPlan(3400, 1318, { single: false, islandCount: 3, hasUnc: true });
  for (const it of ultra.items) {
    if (it.unc) continue;
    assert.ok(it.sw >= 3400 * 0.18, `超宽屏单岛过小：${it.sw.toFixed(0)}px < ${(3400 * 0.18).toFixed(0)}px`);
  }
});

test('书架墙：默认藏书一屏放下，书脊随高度增大且不超上限', async () => {
  const { wallLayout } = await layout();
  const small = wallLayout(1024, 646, 90);
  const large = wallLayout(1920, 1026, 90);
  const ultra = wallLayout(3440, 1440, 90);
  assert.ok(small.perShelf * small.rows >= 90, `1024 下一屏容量不足：${small.perShelf}×${small.rows}`);
  assert.ok(large.perShelf * large.rows >= 90, `1920 下一屏容量不足：${large.perShelf}×${large.rows}`);
  assert.ok(large.spineH > small.spineH, '书脊高度未随窗口高度增大');
  assert.ok(ultra.spineH <= 560 && ultra.spineW <= 78, '书脊尺寸超上限（大屏畸形）');
  // 一行书实际占宽不能超过舞台
  for (const l of [small, large, ultra]) {
    assert.ok(l.perShelf * (l.spineW + l.shelfGap) <= 3440, '每层书超出舞台宽度');
  }
});

test('书架墙：层高×行数不超过舞台高度（一屏放下时不许溢出）', async () => {
  const { wallLayout } = await layout();
  for (const [w, h] of SIZES) {
    for (const count of [30, 90, 160]) {
      const l = wallLayout(w, h, count);
      if (l.perShelf * l.rows < count) continue; // 书太多，允许滚动，不参与断言
      const usedH = l.rows * (l.spineH + l.rowChrome);
      // 与 wallLayout 内部同口径：扣墙头 + 上下 padding（0.075h，40~120）
      const usableH = h - Math.max(40, Math.min(120, h * 0.075)) - 2;
      assert.ok(usedH <= usableH + 4, `${w}x${h} ${count} 本层高溢出：${usedH} > ${usableH}`);
    }
  }
});

test('陈列馆：网格列宽恰好铺满，行数按高度收', async () => {
  const { galleryLayout } = await layout();
  for (const [w, h] of SIZES) {
    const g = galleryLayout(w, h, 400);
    assert.ok(g.cols >= 2 && g.cols <= 20, `${w}x${h} 列数越界 ${g.cols}`);
    assert.ok(g.rows >= 1 && g.rows <= 4, `${w}x${h} 行数越界 ${g.rows}`);
    assert.equal(g.perPage, Math.min(g.cols * g.rows, 400), `${w}x${h} perPage 与网格不符 ${g.perPage}`);
    const used = g.cols * g.coverW + (g.cols - 1) * g.gapX;
    const usable = w - Math.max(24, Math.min(320, w * 0.08));
    assert.ok(used <= usable + 1, `${w}x${h} 一行溢出：${used} > ${usable}`);
    assert.ok(used >= usable * 0.72, `${w}x${h} 一行留白过多：${used} / ${usable}（cols=${g.cols}, coverW=${g.coverW}）`);
    const gridH = g.rows * (g.coverW * 252 / 176 + 98) + (g.rows - 1) * g.gapY;
    const usableH = h - Math.max(96, Math.min(200, h * 0.16));
    assert.ok(gridH <= usableH + 24, `${w}x${h} 网格纵向溢出：${Math.round(gridH)} > ${Math.round(usableH)}`);
  }
  assert.ok(galleryLayout(2560, 1400, 400).perPage >= galleryLayout(1024, 646, 400).perPage, '大屏每页本数未增加');
});

test('陈列馆：宽屏靠多陈列书，不靠放大封面', async () => {
  const { galleryLayout } = await layout();
  const small = galleryLayout(1024, 646, 400);
  const ultra = galleryLayout(3400, 1318, 400);
  assert.ok(ultra.perPage >= small.perPage * 2.5, `4K 每页本数未显著增加：${small.perPage} → ${ultra.perPage}`);
  assert.ok(ultra.coverW <= small.coverW * 1.35, `4K 封面被等比放大：${small.coverW} → ${ultra.coverW}`);
  assert.ok(ultra.coverW <= 240, `封面宽越过上限：${ultra.coverW}`);
  // 书不够一页时按实际本数收，不把封面撑大
  const few = galleryLayout(3400, 1318, 3);
  assert.equal(few.perPage, 3, '书数少于容量时未按实际本数收');
  assert.ok(few.coverW <= 240, `少书时封面被撑大：${few.coverW}`);
});

test('书塔天际线：塔宽均分可用宽度，塔数不超过分组数', async () => {
  const { skylineLayout } = await layout();
  for (const [w, h] of SIZES) {
    for (const groups of [1, 3, 6, 8, 12]) {
      const s = skylineLayout(w, h, groups);
      assert.ok(s.towers >= 1 && s.towers <= groups, `${w}x${h} 塔数异常 ${s.towers}/${groups}`);
      const used = s.towers * s.towerW + (s.towers - 1) * s.gap;
      assert.ok(used <= w, `${w}x${h} 塔群溢出：${used} > ${w}`);
      assert.ok(s.bricks >= 6 && s.brickH >= 18, '砖块尺寸失效');
    }
  }
  const small = skylineLayout(1024, 646, 8);
  const large = skylineLayout(2560, 1400, 8);
  assert.ok(large.towerW > small.towerW, '大屏塔宽未放大');
});

test('书塔天际线：塔总高（砖块+标注）贴住舞台底，不溢出', async () => {
  const { skylineLayout } = await layout();
  for (const [w, h] of SIZES) {
    for (const maxBooks of [6, 12, 26, 40]) {
      const s = skylineLayout(w, h, 8, maxBooks);
      const towerH = s.bricks * (s.brickH + 2) + s.capH;
      assert.ok(towerH <= h, `${w}x${h} ${maxBooks} 本塔高超舞台：${towerH} > ${h}`);
      assert.ok(towerH >= h * 0.72, `${w}x${h} ${maxBooks} 本塔高不足（底部空白）：${towerH} / ${h}`);
    }
  }
});

test('走马灯：可见张数按宽度计算，不固定 10 张', async () => {
  const { carouselLayout } = await layout();
  const small = carouselLayout(1024, 646);
  const large = carouselLayout(2560, 1400);
  assert.ok(small.visible >= 3 && small.take <= 40, '小屏张数异常');
  assert.ok(large.visible > small.visible, `大屏可见张数未增加：${small.visible} → ${large.visible}`);
});

test('星图：网格列数随宽度分档，最多 4 列', async () => {
  const { starmapGrid } = await layout();
  assert.strictEqual(starmapGrid(6, 1024, 646).cols, 3);
  assert.strictEqual(starmapGrid(6, 2560, 1400).cols, 4);
  assert.strictEqual(starmapGrid(2, 2560, 1400).cols, 2);
  assert.strictEqual(starmapGrid(6, 800, 1200).cols, 2, '竖向窗口应收窄列数');
});
