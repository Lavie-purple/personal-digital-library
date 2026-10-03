'use strict';
/**
 * 压测入口（SPEC §7 性能门禁）：合成测试库两档 2,000 / 20,000，跑真实管线
 * （扫描发现 → 导入 → 去重 → FTS 索引），输出报告并按红线判定，末行打印 VERDICT: PASS/FAIL。
 *
 * 用法：node scripts/stress-test.js [2000|20000]
 * 测试库与样例文件全部落在 OS 临时目录，绝不触碰真实 %APPDATA% 数据。
 *
 * 合成构成（每个"书组"= 唯一 EPUB 一本 + 唯一 TXT 一本 + 同字节 PDF 一份）：
 *   PDF 与书组 1 的字节完全相同 → 每组 PDF 走 exact_duplicate（压大规模判重路径）；
 *   每 25 组 1 个重复 EPUB（同字节改名 → exact_duplicate）；
 *   每 25 组 1 个坏文件（随机字节 .epub → ERROR 记录）。
 * 红线（SPEC §7）：书架首屏 ≤1.5s｜搜索 P95 ≤300ms｜扫描吞吐 ≥500 文件/分钟｜内存峰值 ≤1.5GB。
 */
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs/promises');
const crypto = require('node:crypto');

const { AppServices } = require('../src/electron/services');
const { buildEpub, buildPdf } = require('../tests/fixtures/builders');

const SCALE = Number(process.argv[2] || 2000);
if (![2000, 20000].includes(SCALE)) {
  console.error('档位只支持 2000 或 20000（SPEC §7 两档）');
  process.exit(1);
}
const RED = { firstScreenMs: 1500, searchP95Ms: 300, throughputPerMin: 500, rssBytes: 1.5 * 1024 ** 3 };
const rand = crypto.randomBytes(8).toString('hex');

function pad(n, w) {
  return String(n).padStart(w, '0');
}

/** 生成一个书组的 3 个文件：epub+pdf 同 ISBN（自动归并），txt 独立成书。返回文件名列表。 */
function groupFiles(i) {
  const title = `压测书目${pad(i, 6)}`;
  const author = `作者${pad(i % 500, 3)}`;
  const isbn = `9787${pad(50000000 + i, 9)}`;
  const files = [
    { name: `${title} - ${author}.epub`, data: buildEpub({ title, author, isbn }) },
    { name: `${title} - ${author}.pdf`, data: buildPdf({ pages: 2 }) },
    { name: `札记${pad(i, 6)} - ${author}.txt`, data: `《${title}》阅读札记。${'文本内容用于全文索引压测。'.repeat(50)}` },
  ];
  return files;
}

async function main() {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), `pdl-stress-${SCALE}-${rand}-`));
  const fileRoot = path.join(tmp, 'files');
  await fs.mkdir(fileRoot, { recursive: true });
  const services = new AppServices({ userDataDir: path.join(tmp, 'userdata') });

  console.log(`── 压测档位 ${SCALE} 本（目标 3 文件/本） ── 临时目录: ${tmp}`);

  // ① 造文件
  const tGen0 = Date.now();
  const groups = Math.floor(SCALE / 2);
  let fileCount = 0;
  const dupEpub = buildEpub({ title: '重复样本', author: '重复作者', isbn: '9787000000001' });
  for (let i = 0; i < groups; i++) {
    for (const f of groupFiles(i)) {
      await fs.writeFile(path.join(fileRoot, f.name), f.data);
      fileCount++;
    }
    if (i % 25 === 0) {
      await fs.writeFile(path.join(fileRoot, `重复样本 - 重复作者 副本${i}.epub`), dupEpub); // exact_duplicate
      fileCount++;
    }
    if (i % 25 === 1) {
      await fs.writeFile(path.join(fileRoot, `坏文件${i}.epub`), crypto.randomBytes(2048)); // ERROR
      fileCount++;
    }
  }
  console.log(`[fixture] 生成 ${fileCount} 个文件，耗时 ${((Date.now() - tGen0) / 1000).toFixed(1)}s`);

  // ② 扫描 + 导入（真实管线）
  const tScan0 = Date.now();
  const report = await services.scanner.scanRoots([fileRoot]);
  const scanMs = Date.now() - tScan0;
  const throughput = Math.round((fileCount / scanMs) * 60000);
  console.log(`[扫描] 发现 ${report.discovered} | 入库 ${report.imported} | 归并 ${report.attached} | 重复 ${report.duplicates} | 待确认 ${report.review} | 错误 ${report.errors.length}`);
  console.log(`[扫描] 耗时 ${(scanMs / 1000).toFixed(1)}s | 吞吐 ${throughput} 文件/分钟（红线 ≥${RED.throughputPerMin}）`);

  // ③ 全文索引（EPUB/TXT 回填，模拟 search:query 首次触发）
  const tIdx0 = Date.now();
  await services.backfillFullText();
  const idxMs = Date.now() - tIdx0;
  const ftsBooks = services.db.prepare('SELECT COUNT(*) n FROM fts_books').get().n;
  const ftsFull = services.db.prepare('SELECT COUNT(*) n FROM fts_fulltext').get().n;
  const bookRows = services.db.prepare('SELECT COUNT(*) n FROM book').get().n;
  console.log(`[索引] fts_books ${ftsBooks}/${bookRows} | fts_fulltext ${ftsFull} | 回填耗时 ${(idxMs / 1000).toFixed(1)}s`);

  // ④ 搜索 P95（30 次：书名命中 / 正文关键词 / 未命中，混合负载）
  const queries = [];
  for (let i = 0; i < 10; i++) queries.push(`压测书目${pad(i * 97, 6)}`);      // 书名命中
  for (let i = 0; i < 10; i++) queries.push(`札记${pad(i * 131, 6)}`);        // TXT 全文
  for (let i = 0; i < 10; i++) queries.push(`文本内容用于全文索引压测`);       // 高频全文命中
  const times = [];
  for (const q of queries) {
    const t0 = process.hrtime.bigint();
    await services.search.search(q, { limit: 30 });
    times.push(Number(process.hrtime.bigint() - t0) / 1e6);
  }
  times.sort((a, b) => a - b);
  const p95 = times[Math.floor(times.length * 0.95)];
  console.log(`[搜索] 30 次混合查询 P95 = ${p95.toFixed(1)}ms（红线 ≤${RED.searchP95Ms}ms）`);

  // ⑤ 首屏可交互（listBooks 首页 + countBooks + health，管理视角首屏数据面）
  const tFs0 = Date.now();
  await services.listBooks({ view: 'all', offset: 0, limit: 60 });
  services.countBooks({ view: 'all' });
  services.health();
  const firstScreenMs = Date.now() - tFs0;
  console.log(`[首屏] listBooks(60)+count+health = ${firstScreenMs}ms（红线 ≤${RED.firstScreenMs}ms）`);

  // ⑥ 内存峰值（rss 近似；SPEC 红线针对 Electron 主进程，此处为 Node 同管线参考值）
  const rss = process.memoryUsage().rss;
  console.log(`[内存] RSS ${(rss / 1024 ** 3).toFixed(2)}GB（红线 ≤1.50GB）`);

  // 判定
  const fails = [];
  if (throughput < RED.throughputPerMin) fails.push(`吞吐 ${throughput} < ${RED.throughputPerMin}`);
  if (p95 > RED.searchP95Ms) fails.push(`搜索 P95 ${p95.toFixed(0)}ms > ${RED.searchP95Ms}ms`);
  if (firstScreenMs > RED.firstScreenMs) fails.push(`首屏 ${firstScreenMs}ms > ${RED.firstScreenMs}ms`);
  if (rss > RED.rssBytes) fails.push(`RSS ${(rss / 1024 ** 3).toFixed(2)}GB > 1.5GB`);
  if (ftsBooks !== bookRows) fails.push(`fts_books 不同步 ${ftsBooks}/${bookRows}`);

  services.db.close();
  await fs.rm(tmp, { recursive: true, force: true });
  if (fails.length) {
    console.log('未达标项: ' + fails.join(' | '));
    console.log('VERDICT: FAIL');
    process.exitCode = 1;
  } else {
    console.log('VERDICT: PASS');
  }
}

main().catch((err) => {
  console.error('压测异常:', err);
  console.log('VERDICT: FAIL');
  process.exit(1);
});
