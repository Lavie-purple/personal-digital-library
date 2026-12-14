'use strict';

/**
 * 展示视角自适应布局（纯函数，不依赖 DOM，供模式渲染与单测共用）。
 * 口径：一切尺寸由「舞台容器宽高」连续推导，禁止绑定 1440×800 设计稿或写死 px 上限；
 * 同一函数在 1024 / 1440 / 1920 / 2560 / 3440 宽度下只按比例与分档变化，不改变结构假设。
 * 断言（tests/showcase-layout.test.js）：群岛不越界、不重叠；书架一屏容量随面积单调；陈列馆一行铺满。
 */

export const clamp = (v, min, max) => Math.max(min, Math.min(max, v));

/** 舞台规格：全模式共享的间距 / 单位 / 断点，避免各模式各写一套 clamp。 */
export function stageSpec(width, height) {
  const w = Math.max(320, Number(width) || 320);
  const h = Math.max(240, Number(height) || 240);
  const short = Math.min(w, h);
  const long = Math.max(w, h);
  return {
    w,
    h,
    short,
    long,
    ratio: w / h,
    padX: clamp(w * 0.035, 14, 96),
    padTop: clamp(h * 0.1, 44, 132),
    padBottom: clamp(h * 0.07, 24, 96),
    gap: clamp(short * 0.03, 10, 56),
    unit: clamp(short / 100, 3.2, 26),
    bp: w < 1100 ? 's' : w < 1600 ? 'm' : w < 2400 ? 'l' : 'xl',
  };
}

/**
 * 书架墙：按舞台宽高 + 藏书数反推书脊尺寸与每层本数。
 *
 * 关键约束：renderWall 是「按 perShelf 切分」出真实行数，所以 rows 必须由 perShelf 反推，
 * 不能独立估算——两者不一致时会多切出一行，整面墙直接顶出屏幕（1024 下曾因此溢出 221px）。
 * 顺序：高度定行数 → 行数定每层本数 → 宽度定书脊宽 → 高度回算书脊高。
 */
export function wallLayout(width, height, count = 0) {
  const s = stageSpec(width, height);
  // .sc-wall 左右 padding 是 5vw；上下之外还要留出墙头标题
  const usableW = Math.max(200, s.w - clamp(s.w * 0.1, 32, 200));
  const wallChrome = clamp(s.h * 0.075, 40, 120);
  const usableH = Math.max(160, s.h - wallChrome - 2);
  const gap = 5;

  const MIN_SPINE_H = 92;
  const MAX_SPINE_H = 540;
  const MIN_SPINE_W = 18;
  const MAX_SPINE_W = 78;
  // 每层装饰：shelf min-height 余量 40 + padding 12 + border 12 + 行距（2.8vh，随高度）
  const rowChrome = 64 + clamp(s.h * 0.028, 14, 30);

  // 行数由「目标书脊高」反推，而不是由书脊下限：否则大屏多出来的高度全被新增行吃掉，
  // 书脊高度不再随窗口变大（1200 高的窗口和 600 高的一样高）。
  const targetSpineH = clamp(usableH * 0.16, MIN_SPINE_H, 260);
  let rows = Math.max(1, Math.floor(usableH / (targetSpineH + rowChrome)));
  rows = Math.min(rows, 7);
  // 书很少时不摊那么多行（3 本书不该占 7 层）
  if (count > 0) rows = Math.max(1, Math.min(rows, Math.ceil(count / 4)));

  let perShelf;
  if (count > 0) {
    perShelf = Math.max(1, Math.ceil(count / rows));
  } else {
    perShelf = Math.max(1, Math.floor((usableW + gap) / (MIN_SPINE_W * 2 + gap)));
  }
  // 书脊不能窄到看不清；一行放不下就减少本数（多出的交给滚动）
  const maxPerShelf = Math.max(1, Math.floor((usableW + gap) / (MIN_SPINE_W + gap)));
  perShelf = Math.min(perShelf, maxPerShelf);

  const spineH = Math.round(clamp((usableH - rows * rowChrome) / rows, MIN_SPINE_H, MAX_SPINE_H));
  const spineW = Math.round(clamp((usableW - gap * (perShelf - 1)) / perShelf, MIN_SPINE_W, MAX_SPINE_W));
  return { spineW, spineH, perShelf, rows, shelfGap: gap, rowChrome };
}

/**
 * 陈列馆：宽屏靠「多行多列」陈列更多书，而不是把单行封面撑大。
 * 列数由每本舒适宽反推，行数由可用高度反推；封面宽取两者均分后的较小值并封顶。
 */
export function galleryLayout(width, height, count = 0) {
  const s = stageSpec(width, height);
  const usableW = Math.max(240, s.w - clamp(s.w * 0.08, 24, 320));
  const usableH = Math.max(160, s.h - clamp(s.h * 0.16, 96, 200));
  const gapX = Math.round(clamp(s.w * 0.014, 12, 40));
  const gapY = Math.round(clamp(s.h * 0.04, 16, 48));

  const COMFORT_W = 158;
  const CARD_CHROME = 98; // 底座 + 书名 + 作者 + 内部间距
  const COVER_RATIO = 252 / 176;
  const MAX_COLS = 20;
  const MAX_ROWS = 4;
  const MIN_READABLE_W = 132; // 封面低于此宽就不像"看封面"了，宁可少一行
  const CAP_COVER_W = 240;

  let cols = Math.round(clamp(Math.floor((usableW + gapX) / (COMFORT_W + gapX)), 2, MAX_COLS));
  if (count > 0 && count < cols) cols = Math.max(1, count);

  // 行数从多往少试探，取「封面仍可读」的最大值：直接按舒适宽估算会漏算行距而纵向溢出
  const maxCoverWFor = (r) => (usableH / r - CARD_CHROME - gapY) / COVER_RATIO;
  let rows = 1;
  for (let r = MAX_ROWS; r >= 1; r--) {
    if (maxCoverWFor(r) >= MIN_READABLE_W) { rows = r; break; }
  }

  // 用 floor 而非 round：列数多时 0.5px 的进位会累积成整行溢出
  const spread = (usableW - gapX * (cols - 1)) / cols;
  const coverW = Math.floor(clamp(Math.min(spread, CAP_COVER_W), MIN_READABLE_W, maxCoverWFor(rows)));

  let perPage = cols * rows;
  if (count > 0) perPage = Math.max(1, Math.min(perPage, count));
  return { cols, rows, perPage, coverW, gapX, gapY };
}

/** 走马灯：每条胶片可见张数按容器宽度算（不再固定 10 张），多出部分横向滚动。 */
export function carouselLayout(width, height) {
  const s = stageSpec(width, height);
  const usableW = Math.max(240, s.w - clamp(s.w * 0.08, 24, 320));
  const usableH = Math.max(200, s.h - clamp(s.h * 0.04, 16, 40));
  const gap = Math.round(clamp(s.w * 0.012, 8, 24));

  // 走马灯是「多组纵向堆叠」：组数 × 组高必须放进舞台高度，
  // 否则第三组会顶出屏幕（1024 下曾溢出 212px）。放不下时先压封面，压到可读下限再减组。
  const MAX_GROUPS = 3;
  const MIN_COVER_W = 96;
  // 组高 = 组标题（上下 padding + 文字）+ 胶片上下留白 + 封面高；88 为实测chrome，另留 6px 安全余量
  const GROUP_CHROME = 94;
  const RATIO = 240 / 168;
  const maxCoverWFor = (g) => (usableH / g - GROUP_CHROME) / RATIO;

  let groups = MAX_GROUPS;
  while (groups > 1 && maxCoverWFor(groups) < MIN_COVER_W) groups -= 1;

  const base = clamp(Math.min(s.w * 0.13, s.h * 0.26), MIN_COVER_W, 300);
  const coverW = Math.round(clamp(Math.min(base, maxCoverWFor(groups)), MIN_COVER_W, 300));
  const visible = Math.max(3, Math.floor((usableW + gap) / (coverW + gap)));
  // 多渲染 2 张提示"可横向滚动"，但不无限堆 DOM
  return { coverW, gap, visible, take: clamp(visible + 2, 5, 40), groups };
}

/** 书塔天际线：塔数随分组数与宽度分档，塔宽均分可用宽度；砖高按「可用高度 / 最大本数」反推，保证塔底贴地。 */
export function skylineLayout(width, height, groupCount = 6, maxBooks = 12) {
  const s = stageSpec(width, height);
  const usable = Math.max(280, s.w - s.padX * 2);
  const gap = clamp(s.w * 0.02, 10, 72);
  const byWidth = Math.floor((usable + gap) / (110 + gap));
  const towers = Math.round(clamp(Math.min(groupCount || 6, byWidth, 10), 1, 10));
  const towerW = Math.round(clamp((usable - gap * (towers - 1)) / Math.max(1, towers), 64, 520));
  const capH = Math.round(clamp(s.h * 0.08, 40, 84));
  const availH = Math.max(120, s.h - 6 - capH);
  const bricks = Math.round(clamp(maxBooks || 12, 4, 26));
  const brickH = Math.round(clamp(Math.floor(availH / bricks) - 2, 10, 220));
  return { towers, towerW, gap, brickH, bricks, capH, availH };
}

/** 星图：分类网格列数按容器宽高比（大屏最多 4 列），仍受分类数限制。 */
export function starmapGrid(count, width = 1440, height = 800) {
  const s = stageSpec(width, height);
  const maxCols = s.w >= 2400 ? 4 : s.w >= 1600 ? 3 : s.ratio < 1 ? 2 : 3;
  const cols = Math.min(maxCols, Math.max(1, count));
  return { cols, rows: Math.ceil(count / cols) };
}

export const ISLAND_BOUNDS = {
  main: { x0: 270, y0: 200, x1: 1070, y1: 655 },
  multi: [
    { x0: 280, y0: 300, x1: 640, y1: 580 },
    { x0: 880, y0: 165, x1: 1230, y1: 405 },
    { x0: 1090, y0: 520, x1: 1360, y1: 685 },
  ],
  unc: { x0: 400, y0: 640, x1: 760, y1: 775 },
};

/** 群岛槽位（归一化到可用区）：竖屏纵排 / 常规 2+1 网格 / 超宽屏 3 列并排；荒原固定占底部独立槽。 */
function islandSlots(n, ratio, hasUnc) {
  const ultra = ratio >= 2;
  const wide = ratio >= 1.35;
  let slots;
  if (n <= 1) {
    slots = [{ cx: 0.5, cy: 0.5, w: 0.9, h: 0.94 }];
  } else if (n === 2) {
    slots = wide
      ? [{ cx: 0.26, cy: 0.47, w: 0.46, h: 0.92 }, { cx: 0.74, cy: 0.47, w: 0.46, h: 0.92 }]
      : [{ cx: 0.5, cy: 0.26, w: 0.9, h: 0.46 }, { cx: 0.5, cy: 0.74, w: 0.9, h: 0.46 }];
  } else if (ultra) {
    // 超宽屏：一列一岛，用满高度，否则岛会被高度限死、两侧大片空白
    slots = [
      { cx: 1 / 6, cy: 0.42, w: 0.29, h: 0.8 },
      { cx: 0.5, cy: 0.42, w: 0.29, h: 0.8 },
      { cx: 5 / 6, cy: 0.42, w: 0.29, h: 0.8 },
    ];
  } else if (wide) {
    slots = [
      { cx: 0.26, cy: 0.27, w: 0.46, h: 0.48 },
      { cx: 0.74, cy: 0.27, w: 0.46, h: 0.48 },
      { cx: 0.5, cy: 0.76, w: 0.44, h: 0.42 },
    ];
  } else {
    slots = [
      { cx: 0.5, cy: 0.18, w: 0.88, h: 0.3 },
      { cx: 0.5, cy: 0.5, w: 0.88, h: 0.3 },
      { cx: 0.5, cy: 0.82, w: 0.88, h: 0.3 },
    ];
  }
  const out = slots.slice(0, Math.max(1, n));
  if (hasUnc) {
    // 岛区压到上方，荒原独占底部独立长条（留出间隙，防标签/点相撞）
    for (const s of out) {
      s.h *= 0.76;
      s.cy *= 0.76;
    }
    out.push({ cx: 0.5, cy: 0.92, w: 0.33, h: 0.14, unc: true });
  }
  return out;
}

/**
 * 群岛地图：把设计稿岛形按「槽位」重新布点，等比缩放并居中到槽内。
 * 返回：items[]（含 screen 包围盒、scale、屏幕尺寸、dot 规格），保证在 [0,w]×[0,h] 内且互不重叠。
 */
export function archipelagoPlan(width, height, { single = false, islandCount = 0, hasUnc = false } = {}) {
  const s = stageSpec(width, height);
  const w = s.w;
  const h = s.h;
  const ax = s.padX;
  const ay = s.padTop;
  const aw = Math.max(200, w - s.padX * 2);
  const ah = Math.max(160, h - s.padTop - s.padBottom);
  const n = single ? 1 : clamp(islandCount || 1, 1, 3);
  const slots = islandSlots(n, aw / ah, hasUnc && !single);
  const make = (bounds, slot, i) => {
    const bw = Math.max(1, bounds.x1 - bounds.x0);
    const bh = Math.max(1, bounds.y1 - bounds.y0);
    const fitW = slot.w * aw;
    const fitH = slot.h * ah;
    const scale = Math.min(fitW / bw, fitH / bh) * 0.94;
    // 确定性微抖动（±2.5% 槽宽），保留地图错落感，不随书数变化
    const jx = (((i * 53) % 7) / 7 - 0.5) * slot.w * aw * 0.05;
    const jy = (((i * 31) % 5) / 5 - 0.5) * slot.h * ah * 0.05;
    const cx = ax + slot.cx * aw + jx;
    const cy = ay + slot.cy * ah + jy;
    const bcx = (bounds.x0 + bounds.x1) / 2;
    const bcy = (bounds.y0 + bounds.y1) / 2;
    const sw = bw * scale;
    const sh = bh * scale;
    return {
      bounds, bcx, bcy, cx, cy, scale,
      sw, sh,
      screen: {
        x0: cx - sw / 2,
        y0: cy - sh / 2,
        x1: cx + sw / 2,
        y1: cy + sh / 2,
      },
    };
  };
  const items = [];
  if (single) {
    const slot = slots[0];
    items.push({ ...make(ISLAND_BOUNDS.main, slot, 0), kind: 'main', unc: false });
  } else {
    for (let i = 0; i < n; i++) {
      const slot = slots[i];
      const bounds = n === 1 ? ISLAND_BOUNDS.main : ISLAND_BOUNDS.multi[i % ISLAND_BOUNDS.multi.length];
      items.push({ ...make(bounds, slot, i), kind: n === 1 ? 'main' : 'multi', unc: false });
    }
    if (hasUnc) {
      const slot = slots[slots.length - 1];
      items.push({ ...make(ISLAND_BOUNDS.unc, slot, n + 1), kind: 'unc', unc: true });
    }
  }
  // 点规格：按岛屿屏幕短边连续推导（大屏变大，小屏不低于可点击尺寸）
  for (const it of items) {
    const short = Math.max(40, Math.min(it.sw, it.sh));
    it.dot = {
      r: clamp(short * 0.028, 3.6, 14),
      spreadX: it.sw * 0.26,
      spreadY: it.sh * 0.22,
      cap: clamp(Math.round((it.sw * it.sh) / 3200), 6, 30),
    };
    it.labelFont = clamp(it.sw * 0.055, 10.5, 30);
  }
  return { width: w, height: h, scale: items[0] ? items[0].scale : 1, items, spec: s };
}
