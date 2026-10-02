'use strict';
/**
 * 生成应用图标：256×256 PNG（深海军底 + 金色书脊开卷，对齐管理视角视觉基线）
 * → 再封装为 Windows ICO（PNG-in-ICO，Vista+ 标准）。
 * 运行：node scripts/make-icon.js  → 输出 build/icon.png + build/icon.ico
 */
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const SIZE = 256;

// ── 极简 PNG 编码器（RGBA8，filter 0） ──
function crc32(buf) {
  let c, table = crc32.table;
  if (!table) {
    table = crc32.table = [];
    for (let n = 0; n < 256; n++) {
      c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (const b of buf) crc = table[(crc ^ b) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function encodePng(rgba, w, h) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc(h * (1 + w * 4));
  for (let y = 0; y < h; y++) {
    raw[y * (1 + w * 4)] = 0; // filter none
    rgba.copy(raw, y * (1 + w * 4) + 1, y * w * 4, (y + 1) * w * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ── 绘制 ──
const NAVY = { r: 16, g: 32, b: 64 };        // 深海军（管理视角主色）
const NAVY_EDGE = { r: 10, g: 21, b: 44 };   // 底部微沉（非渐变装饰，只做一次轻微纵向分层）
const GOLD = { r: 217, g: 164, b: 65 };      // 金（书脊/描边）
const PAPER = { r: 246, g: 242, b: 232 };    // 页面

function inRoundedRect(x, y, size, radius) {
  if (x < 0 || y < 0 || x >= size || y >= size) return false;
  const rx = Math.min(x, size - 1 - x);
  const ry = Math.min(y, size - 1 - y);
  if (rx >= radius || ry >= radius) return true;
  const dx = radius - rx;
  const dy = radius - ry;
  return dx * dx + dy * dy <= radius * radius;
}

function inPolygon(x, y, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i];
    const [xj, yj] = pts[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

const LEFT_PAGE = [[46, 74], [116, 62], [116, 198], [46, 186]];
const RIGHT_PAGE = [[210, 74], [140, 62], [140, 198], [210, 186]];
const SPINE = { x0: 122, y0: 58, x1: 134, y1: 202 };

function drawIcon() {
  const rgba = Buffer.alloc(SIZE * SIZE * 4);
  const R = 52; // 圆角
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      if (!inRoundedRect(x, y, SIZE, R)) continue;
      let c = y > SIZE * 0.72 ? NAVY_EDGE : NAVY; // 下缘略沉，制造极轻的立体感
      // 页面底部金色托线（厚度感）
      if (inPolygon(x, y + 6, LEFT_PAGE) && !inPolygon(x, y, LEFT_PAGE)) c = GOLD;
      else if (inPolygon(x, y + 6, RIGHT_PAGE) && !inPolygon(x, y, RIGHT_PAGE)) c = GOLD;
      else if (inPolygon(x, y, LEFT_PAGE) || inPolygon(x, y, RIGHT_PAGE)) c = PAPER;
      else if (x >= SPINE.x0 && x <= SPINE.x1 && y >= SPINE.y0 && y <= SPINE.y1) c = GOLD;
      const i = (y * SIZE + x) * 4;
      rgba[i] = c.r; rgba[i + 1] = c.g; rgba[i + 2] = c.b; rgba[i + 3] = 255;
    }
  }
  return rgba;
}

// ── ICO 封装（单条目 256px，PNG 压缩） ──
function pngToIco(png) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type icon
  header.writeUInt16LE(1, 4); // count
  const entry = Buffer.alloc(16);
  entry[0] = 0; // width 256 → 0
  entry[1] = 0; // height
  entry[2] = 0; // palette
  entry[3] = 0;
  entry.writeUInt16LE(1, 4); // planes
  entry.writeUInt16LE(32, 6); // bpp
  entry.writeUInt32LE(png.length, 8);
  entry.writeUInt32LE(22, 12); // data offset
  return Buffer.concat([header, entry, png]);
}

const outDir = path.join(__dirname, '..', 'build');
fs.mkdirSync(outDir, { recursive: true });
const png = encodePng(drawIcon(), SIZE, SIZE);
fs.writeFileSync(path.join(outDir, 'icon.png'), png);
fs.writeFileSync(path.join(outDir, 'icon.ico'), pngToIco(png));
console.log('icon written:', path.join(outDir, 'icon.png'), png.length, 'B | icon.ico', fs.statSync(path.join(outDir, 'icon.ico')).size, 'B');
