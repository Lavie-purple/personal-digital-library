'use strict';

/**
 * 展示视角 · 11 个模式渲染（SPEC v1.6/v1.7）。
 * 约定：render(stage, books, ctx)；选中书一律走 ctx.selectBook(bookId)（壳负责关闭+派发出口事件）。
 * 分类依赖：N5/N9/N15/N16/N22 自行 groupByCategory（异步），未分类书目归入「未分类」组。
 */

import { api } from './api.js';
import { clamp, wallLayout, galleryLayout, carouselLayout, skylineLayout, starmapGrid, archipelagoPlan } from './showcase-layout.js';

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const coverSrc = (b) => (!b.cover_path ? null : b.cover_path.startsWith('data:') ? b.cover_path : `pdl-file://${encodeURIComponent(b.cover_path)}`);

const SPINE_PALETTE = ['var(--spine-1)', 'var(--spine-2)', 'var(--spine-3)', 'var(--spine-4)', 'var(--spine-5)', 'var(--spine-6)', 'var(--spine-7)', 'var(--spine-8)', 'var(--spine-9)', 'var(--spine-10)'];

export function spineColor(b) {
  let h = 0;
  const t = String(b.title || '');
  for (let i = 0; i < t.length; i++) h = (h * 31 + t.charCodeAt(i)) >>> 0;
  return SPINE_PALETTE[h % SPINE_PALETTE.length];
}

export function el(tag, cls, html) {
  const d = document.createElement(tag);
  if (cls) d.className = cls;
  if (html != null) d.innerHTML = html;
  return d;
}

export function coverBlock(b, cls) {
  const src = coverSrc(b);
  const h = Math.round(100 + (String(b.title || '').length % 5) * 18);
  const body = src
    ? `<img src="${src}" alt="" loading="lazy" style="width:100%;height:${h}%;object-fit:cover"/>`
    : `<div style="width:100%;height:${h}%;background:${spineColor(b)};display:flex;align-items:flex-end;padding:8px 6px;font-size:9px;color:var(--overlay-white-75)">${esc(b.title || '')}</div>`;
  return `<div class="${cls}" title="${esc(b.title)}">${body}</div>`;
}

function clickableAttrs(b) {
  const label = esc(b && b.title ? b.title : '未命名');
  return `data-id="${b ? Number(b.id) : ''}" role="button" tabindex="0" title="${label}" aria-label="${label}"`;
}

function zhStatus(b) {
  return { READING: '在读', UNREAD: '未开始', COMPLETED: '已读', PAUSED: '暂停', ABANDONED: '弃读' }[b.reading_status] || b.reading_status || '';
}

async function fetchCategories() {
  try { return await api.listCategories(); } catch { return []; }
}

/** 分类分组：未分类书目归入「未分类」组。依赖 listBooks 的 category_id。 */
async function groupByCategory(books) {
  const cats = await fetchCategories();
  const catMap = new Map(cats.map((c) => [c.id, c]));
  const groups = new Map();
  for (const b of books) {
    const key = b.category_id != null && catMap.has(b.category_id) ? b.category_id : null;
    if (!groups.has(key)) groups.set(key, { id: key, name: key != null ? catMap.get(key).name : '未分类', books: [] });
    groups.get(key).books.push(b);
  }
  return [...groups.values()].sort((a, b) => b.books.length - a.books.length);
}

/** 封面可用性：占位图不算真封面（巨幕背景用它决定是否走渐变降级）。 */
function hasRealCover(b) {
  const src = coverSrc(b);
  return !!src && !/placeholder/i.test(b.cover_path || '');
}

// ── N12 书架墙：书脊按 stage 宽高自适应铺满 ──
function renderWall(stage, books) {
  const { spineW, spineH, perShelf } = wallLayout(stage.clientWidth || 1200, stage.clientHeight || 700, books.length);
  const wall = el('div', 'sc-wall');
  wall.style.setProperty('--sw', spineW + 'px');
  wall.style.setProperty('--sh', spineH + 'px');
  wall.appendChild(el('div', 'sc-wall-head', `<b>书 架 墙</b><span>${books.length} 本藏书</span>`));
  for (let i = 0; i < books.length; i += perShelf) {
    const shelf = el('div', 'sc-shelf');
    for (const b of books.slice(i, i + perShelf)) {
      const spine = el('div', 'sc-spine', `<i>${esc(b.title || '未命名')}</i>`);
      spine.style.background = spineColor(b);
      spine.dataset.id = String(b.id);
      spine.setAttribute('role', 'button');
      spine.setAttribute('tabindex', '0');
      spine.setAttribute('title', b.title || '未命名');
      spine.setAttribute('aria-label', b.title || '未命名');
      shelf.appendChild(spine);
    }
    wall.appendChild(shelf);
  }
  stage.appendChild(wall);
}

// ── N2 封面巨墙 ──
function renderCoverWall(stage, books) {
  const wall = el('div', 'sc-coverwall');
  stage.appendChild(wall);
  const cell = (b) => {
    const meta = `<div class="sc-cw-meta"><b>${esc(b.title || '未命名')}</b><span>${esc(b.author || '佚名')} · ${Math.round((b.progress || 0) / 100)}%</span></div>`;
    return `<div class="sc-cw-cell" ${clickableAttrs(b)}>${coverBlock(b, 'sc-cw-im')}${meta}</div>`;
  };
  // 分批渲染：首批 120 立即上墙，其余每批 120 张延后插入（切换不卡顿）
  const BATCH = 120;
  let i = 0;
  const pump = () => {
    const frag = document.createElement('div');
    frag.style.display = 'contents';
    frag.innerHTML = books.slice(i, i + BATCH).map(cell).join('');
    while (frag.firstChild) wall.appendChild(frag.firstChild);
    i += BATCH;
    if (i < books.length) setTimeout(pump, 40);
  };
  pump();
}

// ── N7 巨幕海报 ──
let heroIdx = 0;
function renderHero(stage, books, ctx) {
  heroIdx = Math.max(0, Math.min(books.length - 1, heroIdx));
  const b = books[heroIdx];
  const bg = hasRealCover(b) ? `url('${coverSrc(b)}')` : 'none'; // 内层单引号：双引号会截断 style 属性
  const accent = spineColor(b);
  stage.innerHTML = `
    <div class="sc-hero">
      <div class="sc-hero-bg" style="background-image:${bg}; ${hasRealCover(b) ? '' : `background: linear-gradient(150deg, ${accent}, var(--sc-hero-deep) 75%);`}"></div>
      <div class="sc-hero-shade"></div>
      <div class="sc-hero-info">
        <div class="sc-hero-k">展 示 · ${heroIdx + 1} / ${books.length}</div>
        <h2>${esc(b.title)}</h2>
        <div class="sc-hero-meta">${esc(b.author || '佚名')} · ${esc(zhStatus(b))} · 已读 ${Math.round((b.progress || 0) / 100)}%</div>
        <div class="sc-hero-acts"><button type="button" class="sc-act pri" data-reader="1">打开阅读</button><button type="button" class="sc-act" data-detail="1">查看详情</button></div>
      </div>
      <div class="sc-hero-thumbs">${books.slice(0, 60).map((t, i) =>
        `<div class="sc-hero-th${i === heroIdx ? ' on' : ''}" role="button" tabindex="0" data-idx="${i}" data-id="${Number(t.id)}" aria-label="切换到 ${esc(t.title || '未命名')}" aria-current="${i === heroIdx ? 'true' : 'false'}">${coverBlock(t, 'sc-th-im')}</div>`).join('')}</div>
    </div>`;
  stage.querySelector('[data-reader]').addEventListener('click', () => ctx.openReader(b.id));
  stage.querySelector('[data-detail]').addEventListener('click', () => ctx.selectBook(b.id));
  stage.querySelectorAll('.sc-hero-th').forEach((th) => {
    const go = () => {
      heroIdx = Number(th.dataset.idx);
      renderHero(stage, books, ctx);
    };
    th.addEventListener('click', go);
    th.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      e.stopPropagation();
      go();
    });
  });
}

// ── N1 陈列馆 ──
let galIdx = 0;
function renderGallery(stage, books, ctx) {
  const { cols, rows, perPage, coverW, gapX, gapY } = galleryLayout(stage.clientWidth || 1200, stage.clientHeight || 700, books.length);
  galIdx = Math.max(0, Math.min(Math.ceil(books.length / perPage) - 1, galIdx));
  const slice = books.slice(galIdx * perPage, galIdx * perPage + perPage);
  const totalPages = Math.max(1, Math.ceil(books.length / perPage));
  // 点只在页数能一屏表达时用；超过 12 页点已无法指示总页数，改用「当前 / 总数」
  const dots = totalPages <= 12 ? Array.from({ length: totalPages }, (_, p) => `<i class="${p === galIdx ? 'on' : ''}" aria-hidden="true"></i>`).join('') : '';
  const counter = totalPages > 12 ? `<span class="sc-gal-count">${galIdx + 1} / ${totalPages}</span>` : '';
  stage.innerHTML = `
    <div class="sc-gal" style="--gal-cols:${cols};--gal-w:${coverW}px;--gal-gap:${gapX}px;--gal-gap-y:${gapY}px">
      <div class="sc-gal-row">${slice.map((b) => `
        <div class="sc-gal-p" ${clickableAttrs(b)}>
          ${rows > 1 ? '' : '<div class="sc-gal-spot"></div>'}
          ${coverBlock(b, 'sc-gal-b')}
          <div class="sc-gal-ped"></div>
          <div class="sc-gal-t">${esc(b.title || '未命名')}</div>
          <div class="sc-gal-a">${esc(b.author || '佚名')}</div>
        </div>`).join('')}</div>
      <div class="sc-gal-nav"><button type="button" class="sc-gal-btn" data-prev="1" aria-label="上一组">‹</button>${dots}${counter}<button type="button" class="sc-gal-btn" data-next="1" aria-label="下一组">›</button></div>
    </div>`;
  stage.querySelector('[data-prev]').addEventListener('click', () => { galIdx = Math.max(0, galIdx - 1); renderGallery(stage, books, ctx); });
  stage.querySelector('[data-next]').addEventListener('click', () => { galIdx = Math.min(Math.ceil(books.length / perPage) - 1, galIdx + 1); renderGallery(stage, books, ctx); });
}

// ── N5 陈列柜 ──
async function renderCabinet(stage, books, ctx) {
  const groups = await groupByCategory(books);
  if (ctx && ctx.stale && ctx.stale()) return;
  const cabinet = el('div', 'sc-cabinet');
  for (const g of groups) {
    const box = el('div', 'sc-cab-case');
    const spines = g.books.slice(0, 12).map((b) => {
      const label = esc(b.title || '未命名');
      return `<div class="sc-spine" ${clickableAttrs(b)} style="background:${spineColor(b)}"><i>${label}</i></div>`;
    }).join('');
    const more = g.books.length > 12 ? `<span class="sc-cab-more">…其余 ${g.books.length - 12} 本</span>` : '';
    box.appendChild(el('div', 'sc-cab-label', `${esc(g.name)} · ${g.books.length} 本`));
    box.appendChild(el('div', 'sc-cab-shelfline', spines + more));
    cabinet.appendChild(box);
  }
  stage.appendChild(cabinet);
}

// ── N6 走马灯 ──
function renderCarousel(stage, books) {
  const { coverW, gap, take, groups } = carouselLayout(stage.clientWidth || 1200, stage.clientHeight || 700);
  const rows = [
    { name: '正在阅读', list: books.filter((b) => b.reading_status === 'READING') },
    { name: '最近加入', list: books.slice(0, take) },
    { name: '未开始', list: books.filter((b) => b.reading_status === 'UNREAD').slice(0, take) },
  ].filter((r) => r.list.length).slice(0, groups);
  for (const r of rows) {
    stage.appendChild(el('div', 'sc-car-head', `<b>${esc(r.name)}</b><span>${r.list.length} 本</span>`));
    const strip = el('div', 'sc-car-strip');
    strip.style.setProperty('--car-w', coverW + 'px');
    strip.style.setProperty('--car-gap', gap + 'px');
    strip.innerHTML = r.list.slice(0, take).map((b) => {
      const src = coverSrc(b);
      return `<div class="sc-car-p" ${clickableAttrs(b)}>${src
        ? `<img src="${src}" alt="" loading="lazy"/>`
        : `<div style="width:100%;height:100%;background:${spineColor(b)}"></div>`}</div>`;
    }).join('');
    stage.appendChild(strip);
  }
}

// ── N9 星图 ──
async function renderStarmap(stage, books, ctx) {
  const groups = await groupByCategory(books);
  if (ctx && ctx.stale && ctx.stale()) return;
  const wrap = el('div', 'sc-starmap');
  const palette = ['var(--dk-star-1)', 'var(--dk-star-2)', 'var(--dk-star-3)', 'var(--dk-star-4)', 'var(--dk-star-5)', 'var(--dk-star-6)'];
  const W = Math.max(320, stage.clientWidth || 1200);
  const H = Math.max(240, stage.clientHeight || 640);
  const single = groups.length === 1; // 无分类数据时：星星铺满全屏而不是缩在一个星域位
  let html = '';
  const shown = single ? [{ name: groups[0].name, books: groups[0].books.slice(0, 60) }] : groups.slice(0, 6);
  const grid = single ? { cols: 1, rows: 1 } : starmapGrid(shown.length, W, H);
  const cellW = 100 / grid.cols;
  const cellH = 86 / grid.rows; // 顶部 6% 留给提示，底部 8% 留白
  const baseSize = clamp(Math.min(W, H) * 0.012, 5, 15);
  shown.forEach((g, gi) => {
    const col = gi % grid.cols;
    const row = Math.floor(gi / grid.cols);
    const cx = single ? 50 : (col + 0.5) * cellW;
    const cy = single ? 53 : 6 + (row + 0.5) * cellH;
    if (!single) html += `<div class="sc-sm-field" style="left:${cx}%; top:${Math.max(8, cy - cellH * 0.34)}%; transform:translateX(-50%)">${esc(g.name)} · ${g.books.length}</div>`;
    const cap = single ? 60 : 10;
    const spreadX = single ? 40 : cellW * 0.4;
    const spreadY = single ? 30 : cellH * 0.34;
    g.books.slice(0, cap).forEach((b) => {
      const fx = (((b.id * 37) % 97) / 96 - 0.5) * 2;
      const fy = (((b.id * 53) % 89) / 88 - 0.5) * 2;
      const xPct = clamp(cx + fx * spreadX, 3, 97);
      const yPct = clamp(cy + fy * spreadY, 14, 94);
      const size = Math.round(baseSize + (b.id % 3) * (single ? 3 : 2));
      html += `<div class="sc-sm-star" ${clickableAttrs(b)} style="left:${xPct}%; top:${yPct}%; width:${size}px; height:${size}px; margin-left:${-size / 2}px; margin-top:${-size / 2}px; background:${palette[gi % palette.length]}"></div>`;
    });
  });
  const hint = single
    ? '每颗星 = 一本书 · 提示：先给书分类，星图会展开成多个星域'
    : '每颗星 = 一本书 · 颜色 = 星域（分类） · 点星开书';
  wrap.innerHTML = html + `<div class="sc-sm-hint">${hint}</div>`;
  stage.appendChild(wrap);
}

// ── N10 暗房灯箱 ──
function renderDarkroom(stage, books) {
  const reading = books.filter((b) => b.reading_status === 'READING');
  const rest = books.filter((b) => b.reading_status !== 'READING').slice(0, 6);
  const film = (title, list) => {
    const f = el('div', 'sc-dk-film');
    f.appendChild(el('div', 'sc-dk-striphead', `<b>${esc(title)}</b><span>${list.length} 张底片</span>`));
    const frames = el('div', 'sc-dk-frames');
    for (const b of list) {
      const frame = el('div', 'sc-dk-fr');
      frame.innerHTML = `<div class="sc-dk-holes">${'<i></i>'.repeat(8)}</div>`
        + `<div class="sc-dk-shot" ${clickableAttrs(b)} style="background:linear-gradient(150deg, ${spineColor(b)}, var(--sc-film-base))"><span>${esc((b.title || '').slice(0, 8))}</span></div>`
        + `<div class="sc-dk-cap">${esc((b.title || '').slice(0, 12))} · ${zhStatus(b)}</div>`
        + `<div class="sc-dk-holes">${'<i></i>'.repeat(8)}</div>`;
      frames.appendChild(frame);
    }
    f.appendChild(frames);
    return f;
  };
  if (reading.length) stage.appendChild(film('本周胶卷 · 正在读', reading));
  stage.appendChild(film('全部藏书 · 未显影', rest.length ? rest : books.slice(0, 6)));
}

// ── N15 等距书房（SVG）──
async function renderIsometric(stage, books, ctx) {
  const groups = await groupByCategory(books);
  if (ctx && ctx.stale && ctx.stale()) return;
  const catGroup = groups.find((g) => g.id != null) || groups[0] || { name: '书柜', books: [] };
  const readingBook = books.find((b) => b.reading_status === 'READING');
  const anyBook = books[0];
  const wrap = el('div', 'sc-iso');
  const catLabel = `${catGroup.name}书柜 · ${catGroup.books.length} 本`;
  const readLabel = `正在读 ${readingBook ? '· 1 本' : '· 空'}`;
  const isoAttrs = (book, label) => (book
    ? `class="sc-iso-click" data-id="${Number(book.id)}" role="button" tabindex="0" title="${esc(label)}" aria-label="${esc(label)}"`
    : '');
  wrap.innerHTML = `
    <div class="sc-iso-title"><b>我 的 书 房</b><p>等距视角 · 点击家具走进对应书区</p></div>
    <svg viewBox="0 0 720 470" class="sc-iso-svg">
      <polygon points="360,120 690,290 360,455 30,290" class="sc-iso-floor"/>
      <g ${isoAttrs(anyBook, catLabel)}>
        <polygon points="150,235 320,325 320,395 150,305" class="sc-iso-cab-1"/>
        <polygon points="320,325 410,278 410,348 320,395" class="sc-iso-cab-2"/>
        <polygon points="150,235 240,188 410,278 320,325" class="sc-iso-cab-3"/>
        <g transform="translate(168,238) skewY(27) scale(1,.92)">
          <rect width="13" height="34" class="spine-1"/><rect x="15" y="2" width="12" height="32" class="spine-2"/>
          <rect x="29" y="0" width="13" height="34" class="spine-3"/><rect x="44" y="3" width="12" height="31" class="spine-4"/>
          <rect x="58" y="1" width="13" height="33" class="spine-5"/><rect x="73" y="2" width="12" height="32" class="spine-6"/>
        </g>
        <text x="286" y="372" font-size="12" class="sc-iso-label" text-anchor="middle">${esc(catGroup.name)}书柜 · ${catGroup.books.length} 本</text>
      </g>
      <g ${isoAttrs(readingBook, readLabel)}>
        <polygon points="430,300 520,347 520,392 430,345" class="sc-iso-desk-1"/>
        <polygon points="520,347 565,324 565,369 520,392" class="sc-iso-desk-2"/>
        <polygon points="430,300 475,277 565,324 520,347" class="sc-iso-desk-3"/>
        <text x="497" y="412" font-size="12" class="sc-iso-label" text-anchor="middle">正在读 ${readingBook ? '· 1 本' : '· 空'}</text>
      </g>
      <circle cx="560" cy="205" r="14" class="sc-iso-lamp"/>
      <circle cx="560" cy="205" r="70" class="sc-iso-lamp-halo"/>
      <text x="560" y="248" font-size="12" class="sc-iso-label" text-anchor="middle">收藏</text>
    </svg>`;
  stage.appendChild(wrap);
}

// ── N16 书塔天际线 ──
async function renderSkyline(stage, books, ctx) {
  const groups = await groupByCategory(books);
  if (ctx && ctx.stale && ctx.stale()) return;
  const maxBooks = groups.reduce((m, g) => Math.max(m, g.books.length), 0);
  const { towers, towerW, gap, brickH, bricks: maxBricks } = skylineLayout(stage.clientWidth || 1200, stage.clientHeight || 700, groups.length, maxBooks);
  const sky = el('div', 'sc-sky');
  sky.style.setProperty('--sky-tower-w', towerW + 'px');
  sky.style.setProperty('--sky-gap', gap + 'px');
  sky.style.setProperty('--sky-brick-h', brickH + 'px');
  for (const g of groups.slice(0, towers)) {
    const tower = el('div', 'sc-sky-tower');
    const bricks = Math.min(g.books.length, maxBricks);
    for (let i = 0; i < bricks; i++) {
      const b = g.books[i];
      const brick = el('div', 'sc-sky-brick', `<span>${esc((b.title || '').slice(0, 6))}</span>`);
      brick.dataset.id = String(b.id);
      brick.setAttribute('role', 'button');
      brick.setAttribute('tabindex', '0');
      brick.setAttribute('title', b.title || '未命名');
      brick.setAttribute('aria-label', b.title || '未命名');
      tower.appendChild(brick);
    }
    tower.appendChild(el('div', 'sc-sky-cap', `<b>${esc(g.name)}</b><span>${g.books.length} 本${g.books.length > bricks ? `（展示前 ${bricks} 层）` : ''}</span>`));
    sky.appendChild(tower);
  }
  stage.appendChild(sky);
  stage.appendChild(el('div', 'sc-sky-base'));
}

// ── N22 群岛地图 ──
const AR_PATHS = {
  multi: [
    'M280,420 Q360,300 520,330 Q650,355 620,480 Q580,590 420,570 Q290,550 280,420 Z',
    'M900,200 Q1030,150 1160,210 Q1260,260 1200,340 Q1120,410 980,370 Q880,330 900,200 Z',
    'M1150,540 Q1250,510 1330,560 Q1390,600 1330,650 Q1240,700 1140,660 Q1090,610 1150,540 Z',
  ],
  main: 'M300,300 Q480,180 720,240 Q1000,300 1050,430 Q1080,560 820,620 Q560,670 380,570 Q250,480 300,300 Z',
  unc: 'M420,660 Q580,630 700,680 Q760,710 660,750 Q500,780 430,730 Q400,695 420,660 Z',
};

/** 32 位整数散列 → [0,1)：让「书 id」映射成无相关性的平面分布（乘法取模会退化成直线）。 */
function hash01(n) {
  let x = (n | 0) ^ 0x9e3779b9;
  x ^= x >>> 16;
  x = Math.imul(x, 0x7feb352d);
  x ^= x >>> 15;
  x = Math.imul(x, 0x846ca68b);
  x ^= x >>> 16;
  return (x >>> 0) / 4294967296;
}

async function renderArchipelago(stage, books, ctx) {
  const groups = await groupByCategory(books);
  if (ctx && ctx.stale && ctx.stale()) return;
  const single = groups.length === 1;
  const shown = single ? [{ name: groups[0].name, books: groups[0].books.slice(0, 24), big: true }] : groups.slice(0, 3);
  const unc = groups.find((g) => g.id == null);
  const uncShown = shown.some((g) => g.id == null);
  const W = Math.max(320, stage.clientWidth || 1440);
  const H = Math.max(240, stage.clientHeight || 800);
  const plan = archipelagoPlan(W, H, { single, islandCount: shown.length, hasUnc: !!unc && !uncShown });
  const waveScale = clamp(Math.min(W, H) / 800, 0.6, 1.6);
  const waves = [[0.05, 0.16], [0.82, 0.80], [0.12, 0.88], [0.68, 0.10]]
    .map(([fx, fy]) => `<path transform="translate(${Math.round(fx * W)},${Math.round(fy * H)}) scale(${waveScale.toFixed(3)})" d="M0,0 q20,-8 40,0 q20,8 40,0"/>`).join('');
  let svg = `<rect width="${W}" height="${H}" class="sc-ar-bg"/>
    <g class="sc-ar-line" stroke-width="1" opacity=".5" fill="none">${waves}</g>`;
  const openGroup = (isl) => `<g transform="translate(${isl.cx.toFixed(1)} ${isl.cy.toFixed(1)}) scale(${isl.scale.toFixed(4)}) translate(${-isl.bcx} ${-isl.bcy})">`;
  const dots = (isl, g) => g.books.slice(0, isl.dot.cap).map((b) => {
    const dx = (hash01(b.id * 2 + 1) - 0.5) * 2 * (isl.dot.spreadX / isl.scale);
    const dy = (hash01(b.id * 2 + 2) - 0.5) * 2 * (isl.dot.spreadY / isl.scale);
    const colorClass = b.reading_status === 'READING' ? 'sc-ar-dot-reading' : 'sc-ar-dot-default';
    const label = esc(b.title || '未命名');
    return `<circle class="sc-ar-dot ${colorClass}" data-id="${Number(b.id)}" role="button" tabindex="0" aria-label="${label}" cx="${(isl.bcx + dx).toFixed(1)}" cy="${(isl.bcy + dy).toFixed(1)}" r="${(isl.dot.r / isl.scale).toFixed(2)}" vector-effect="non-scaling-stroke"><title>${label}</title></circle>`;
  }).join('');
  shown.forEach((g, gi) => {
    const isl = plan.items[gi];
    if (!isl) return;
    svg += openGroup(isl);
    svg += `<path d="${single ? AR_PATHS.main : AR_PATHS.multi[gi]}" class="sc-ar-island" stroke-width="2" vector-effect="non-scaling-stroke"/>`;
    svg += `<text x="${isl.bcx}" y="${(isl.bounds.y0 + (isl.labelFont * 2.6) / isl.scale).toFixed(1)}" font-size="${(isl.labelFont / isl.scale).toFixed(2)}" class="sc-ar-label" text-anchor="middle" font-weight="bold">${esc(g.name)} · ${g.books.length}</text>`;
    svg += dots(isl, g);
    svg += `</g>`;
  });
  // 虚线荒原：仅当「未分类」组存在且未被前三座实心岛展示时才画（防重复渲染）
  if (unc && !uncShown) {
    const isl = plan.items[plan.items.length - 1];
    svg += openGroup(isl);
    svg += `<path d="${AR_PATHS.unc}" class="sc-ar-unc" stroke-width="2" stroke-dasharray="6 4" vector-effect="non-scaling-stroke"/>`;
    svg += `<text x="${isl.bcx}" y="${(isl.bounds.y0 + (isl.labelFont * 2.6) / isl.scale).toFixed(1)}" font-size="${(isl.labelFont / isl.scale).toFixed(2)}" class="sc-ar-label" text-anchor="middle" font-weight="bold">未分类荒原 · ${unc.books.length} ⚠</text>`;
    svg += `</g>`;
  }
  const wrap = el('div', 'sc-ar-map');
  wrap.innerHTML = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" style="width:100%;height:100%;display:block;">${svg}</svg>
    <div class="sc-ar-title">我的藏书疆域<small>ARCHIPELAGO OF BOOKS · 比例尺 1 : ${books.length || 338}</small></div>
    <div class="sc-ar-hint">点宝藏点开书 · 红点 = 在读${single ? " · 提示：先给书分类，地图会展开成群岛" : " · 虚线岛 = 未分类"}</div>`;
  stage.appendChild(wrap);
}

export const MODES = [
  { id: 'wall', label: '书架墙（N12）', render: renderWall },
  { id: 'coverwall', label: '封面巨墙（N2）', render: renderCoverWall },
  { id: 'hero', label: '巨幕海报（N7）', render: renderHero },
  { id: 'gallery', label: '陈列馆（N1）', render: renderGallery },
  { id: 'cabinet', label: '陈列柜（N5）', render: renderCabinet },
  { id: 'carousel', label: '走马灯（N6）', render: renderCarousel },
  { id: 'starmap', label: '星图（N9）', render: renderStarmap },
  { id: 'darkroom', label: '暗房灯箱（N10）', render: renderDarkroom },
  { id: 'isometric', label: '等距书房（N15）', render: renderIsometric },
  { id: 'skyline', label: '书塔天际线（N16）', render: renderSkyline },
  { id: 'archipelago', label: '群岛地图（N22）', render: renderArchipelago },
];
