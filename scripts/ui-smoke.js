'use strict';

/**
 * UI 冒烟测试入口（AGENTS 发布门禁）：真起 Electron，在 3 档窗口尺寸下逐个渲染 11 个展示模式，
 * 用真实几何断言「没有溢出 / 没有空白 / 没有渲染失败」。
 *
 * 为什么不用 jsdom：展示布局依赖真实 clientWidth/Height、ResizeObserver、SVG 与 flex/grid 排版，
 * 模拟环境测不出"窗口缩放后没自适应"这类缺陷——那正是它存在的理由。
 *
 * 运行：npm run smoke:ui   （不并入 npm test，单测仍是纯 Node 的秒级反馈）
 * 退出码：0 全绿 / 1 有失败（可直接进 CI 门禁）
 */

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const TIMEOUT_MS = 120000;

/** 阈值集中在这里：改判定不必碰 Electron 与渲染层 */
const RULES = {
  expectedModes: 11,
  minNodes: 6,
  minTextLen: 1,
  maxOverflowX: 2,
  maxOverflowY: 2,
};

function seedLibrary(userDataDir) {
  const { AppServices } = require('../src/electron/services');
  // AppServices 启动会打印配置来源，冒烟输出里保留表格更重要，这里静音
  const originalLog = console.log;
  console.log = () => {};
  let services;
  try {
    services = new AppServices({ userDataDir });
  } finally {
    console.log = originalLog;
  }
  const db = services.db;
  const titles = ['群岛手记', '书塔纪年', '等距书房', '星图残卷', '陈列馆名录', '藏书阁志'];
  const statuses = ['UNREAD', 'READING', 'COMPLETED', 'PAUSED'];
  db.prepare('DELETE FROM book').run();
  const ins = db.prepare('INSERT INTO book (title, author, publisher, reading_status, rating) VALUES (?, ?, ?, ?, ?)');
  const tx = db.transaction(() => {
    for (let i = 1; i <= 60; i++) {
      ins.run(`${titles[i % titles.length]} 第${i}卷`, `作者${(i % 13) + 1}`, `出版单位${(i % 7) + 1}`, statuses[i % statuses.length], (i % 5) + 1);
    }
  });
  tx();
  db.close();
}

function runElectron(env) {
  const electronPath = require('electron');
  return new Promise((resolve, reject) => {
    const child = spawn(electronPath, ['.'], {
      cwd: ROOT,
      env: { ...env, PDL_UI_SMOKE: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`UI 冒烟超时（${TIMEOUT_MS}ms）`));
    }, TIMEOUT_MS);

    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', () => {
      clearTimeout(timer);
      resolve({ stdout, stderr });
    });
  });
}

function pickPayload(stdout) {
  const line = stdout.split(/\r?\n/).find((l) => l.includes('UI-SMOKE: '));
  if (!line) return null;
  const json = line.slice(line.indexOf('UI-SMOKE: ') + 'UI-SMOKE: '.length).trim();
  if (json.startsWith('RUN-FAILED')) throw new Error(json);
  return JSON.parse(json);
}

function evaluate(payload) {
  const failures = [];
  const rows = [];
  for (const group of payload) {
    if (!group.rows || group.rows.length !== RULES.expectedModes) {
      failures.push(`${group.size} 模式数异常：${group.rows ? group.rows.length : 0}（期望 ${RULES.expectedModes}）`);
    }
    for (const r of group.rows || []) {
      rows.push({ size: group.size, ...r });
      if (r.missing) { failures.push(`${group.size} ${r.mode}：舞台节点缺失`); continue; }
      if (r.failed) failures.push(`${group.size} ${r.mode}：渲染失败`);
      if (r.nodes < RULES.minNodes) failures.push(`${group.size} ${r.mode}：DOM 过少 ${r.nodes}`);
      if (r.textLen < RULES.minTextLen) failures.push(`${group.size} ${r.mode}：内容为空`);
      if (r.overflowX > RULES.maxOverflowX) failures.push(`${group.size} ${r.mode}：横向溢出 ${r.overflowX}px`);
      if (r.overflowY > RULES.maxOverflowY) failures.push(`${group.size} ${r.mode}：纵向溢出 ${r.overflowY}px`);
    }
  }
  return { failures, rows };
}

function printTable(rows) {
  const head = ['尺寸', '模式', '舞台', 'DOM', '可点', '溢X', '溢Y', '文字'];
  console.log(head.join('\t'));
  for (const r of rows) {
    console.log([
      r.size,
      r.mode,
      `${r.stageW}x${r.stageH}`,
      r.nodes,
      r.interactive,
      r.overflowX,
      r.overflowY,
      r.textLen,
    ].join('\t'));
  }
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdl-ui-smoke-'));
  const userDataDir = path.join(tmp, 'userdata');
  try {
    console.log('准备合成书库（60 本，不触碰真实库）…');
    seedLibrary(userDataDir);

    const { stdout, stderr } = await runElectron({
      ...process.env,
      ELECTRON_RUN_AS_NODE: undefined,
      PDL_USER_DATA_DIR: userDataDir,
    });

    const payload = pickPayload(stdout);
    if (!payload) {
      console.error('未拿到 UI-SMOKE 结果。stdout 尾部：');
      console.error(stdout.split('\n').slice(-15).join('\n'));
      if (stderr) console.error('stderr：' + stderr.split('\n').slice(-10).join('\n'));
      return 1;
    }

    const { failures, rows } = evaluate(payload);
    printTable(rows);

    const cells = rows.length;
    console.log('');
    if (failures.length) {
      console.log(`UI 冒烟：${failures.length} 项未通过（共 ${cells} 格）`);
      for (const f of failures.slice(0, 30)) console.log('  ✗ ' + f);
      console.log('VERDICT: FAILED');
      return 1;
    }
    console.log(`UI 冒烟：${cells} 格全通过（${payload.length} 档尺寸 × ${RULES.expectedModes} 模式）`);
    console.log('VERDICT: ALL GREEN');
    return 0;
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ }
  }
}

main().then((code) => process.exit(code)).catch((err) => {
  console.error('UI 冒烟运行失败：' + ((err && err.message) || err));
  process.exit(1);
});
