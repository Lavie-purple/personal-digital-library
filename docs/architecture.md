# 技术方案 · Architecture

> 依据 `SPEC.md` v0.2（唯一口径）。本文回答「怎么实现、为什么这么选」；需求问题以 SPEC 为准。
> 状态：阶段 1（架构骨架 / Schema / 文件层）落地后整理，随阶段推进增补。

## 1 · 分层与依赖方向

```
src/renderer/   渲染层（Local Web UI）—— 只经 preload 白名单调用，禁止直接碰 fs/db
src/electron/   主进程壳（窗口/生命周期/IPC 装配）
src/core/       核心业务层（纯 Node，禁止 require('electron')）—— headless 可测
  ├─ db/          连接 + 迁移器（schema_version）
  ├─ fs/          哈希等纯文件工具
  └─ services/    FileSystemService（后续：LibraryIndex / Metadata / Dedup / Search / Reader / OrgRule / Package）
tests/          node:test 测试（node --test 递归发现 *.test.js）
```

**core 禁止依赖 electron** 是硬边界：所有业务能力必须 headless 可测、可迁移（未来若换壳，core 不动）。

## 2 · SQLite 策略

- better-sqlite3 13.x（内嵌 SQLite 3.53.4，FTS5 可用），**同步 API** 跑在主进程：业务查询均为毫秒级短事务，无需异步驱动。
- PRAGMA：`journal_mode=WAL`（读写并发）、`foreign_keys=ON`（测试已断言）、`busy_timeout=5000`。
- **为什么不用 ORM（Drizzle/TypeORM）**：本库需要精确控制事务边界（文件操作五步契约）、原生 FTS5、迁移审计；ORM 的抽象层反而遮蔽 SQL 细节。薄封装（connection.js）+ 显式 SQL 即可。
- 时间戳口径：全库 UTC ISO-8601（DDL 默认 `strftime('%Y-%m-%dT%H:%M:%SZ','now')`，服务层写 `Date.toISOString()`）。

## 3 · 迁移策略

- `schema_version` 表 + 顺序迁移数组（migrations.js）：整体事务、登记版本、**禁止降级**（库版本高于程序即拒绝打开，测试覆盖）。
- 已发布版本 DDL 只增不破；升级路径将在 Search 阶段以 v2（FTS 表）实测验证。
- 备份/恢复走 Library Package（SPEC §20）；`data/` 目录整体即本机数据边界。

## 4 · 文件操作契约（FileSystemService）

- 五步：Validate → Perform（rename；EXDEV 回退复制+校验+删源）→ Verify（存在+大小对账，失败尽力回滚物理状态）→ DB 事务（路径更新与 journal OK 同事务提交）→ 返回。
- 失败路径：DB 不提交、journal 记 ERROR（含原始错误文本）、异常上抛（`FileOpError` 带 code）。
- 回收站适配器注入：core 不依赖 Electron，`shell.trashItem` 由主进程注入；**无适配器时拒绝 trash 删除，绝不静默降级为永久删除**（SPEC §4 默认值 7）。
- Windows 细节：非法文件名黑名单（`<>:"/\|?*` + 控制字符 + 结尾点/空格）；`node --test tests/` 的尾斜杠问题已用默认发现模式绕开。

## 5 · 测试策略（AI 自测 = 每功能块出口条件）

- `npm test` = `node --test`；每用例独立临时工作区（独立 SQLite + 独立目录，结束清理）。
- **坏法注入**（AGENTS.md：不会变红的断言直接删）：阶段 1 已做一次——把 move 失败路径改为「吞错伪装成功」，4 条断言变红（重名/源丢失/目标目录缺失/校验失败），还原后 18/18 全绿。
- 已知覆盖缺口：真实跨盘移动（测试用注入 EXDEV 模拟）、权限不足 EPERM 场景（T-10，随扫描器补）。

## 6 · IPC 原则

- channel 命名 `domain:action`（如 `fs:move`）；入参出参显式对象；preload 经 `contextBridge` 白名单暴露，禁止把 db/fs 原生对象透传给渲染层。
- `contextIsolation: true` + `sandbox: true` + `nodeIntegration: false`（main.js 已固化）。

## 7 · 打包与数据目录

- electron-builder + NSIS；数据目录 `%APPDATA%/PersonalDigitalLibrary/`（library.db / 全文索引 / 封面缓存 / 日志 / 配置），与程序目录分离。
- 单实例启动（`requestSingleInstanceLock`，UI 阶段接入）。

## 8 · 安全边界（01-开工令 #15）

- 密钥只存 `data/config`（gitignore 覆盖 `data/`、`.env*`、`*.key`）；MVP 阶段零外联（Q3）。
- 哪些数据只存本机：全部（书目/进度/标注/统计/配置）。

## 9 · 为什么不用 XX（选型理由汇总）

- **Tauri 2 + Rust**：包小内存低，但 Rust 迭代成本高、EPUB/MOBI 解析生态弱，交付周期明显拉长（SPEC §6）。
- **Python FastAPI + 浏览器**：解析生态最强，但打包分发最麻烦、桌面集成弱、双运行时维护。
- **纯 Web + 云存储**：违反 local-first 锁死项（SPEC §3.10），文件管理必须在本地。
