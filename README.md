# Personal Digital Library

本地优先的 Windows 数字图书馆：**图书文件管家 + 电子书阅读器（PDF / EPUB / MOBI / TXT）+ 本地全文搜索**。
无账户、无云、离线可用；扫描、导入与阅读全程只读，不移动、不改名。

![platform](https://img.shields.io/badge/platform-Windows-0078D4?style=flat-square)
![electron](https://img.shields.io/badge/Electron-44-47848F?style=flat-square)
![node](https://img.shields.io/badge/Node-%E2%89%A520-339933?style=flat-square)
![sqlite](https://img.shields.io/badge/SQLite-FTS5-003B57?style=flat-square)
![ui smoke](https://img.shields.io/badge/UI%20smoke-63%20cells-2ea44f?style=flat-square)

## 功能

**书库管理**
- 登记目录后只读扫描，绝不移动、不改名；外置盘/网络盘路径变动走「重连」而不是重扫
- `Book ≠ Book File`：同一本书的 pdf / epub / mobi / txt 自动归并为一个书目，各自独立进度
- 分类 / 标签 / 阅读状态 / 评分 / 批量操作；重复检测（同文件指纹 + 同书名同作者）

**阅读器**
- PDF 单页 · 双页自适应（宽屏自动拼版 + 缩放）、EPUB 分节渲染、MOBI、TXT
- 阅读进度、高亮 / 笔记 / 书签、文内搜索；EPUB 用标准 CFI 定位，段内可精确还原
- 排版设置（Aa）：字号 / 字体 / 行距 / 边距、滚动 · 翻页模式切换（翻页按列横向排版）、PDF 缩放，偏好只存本机
- 书签与笔记侧栏：按时间列出本书书签 / 笔记，一键跳到对应位置，可现场加书签与删除
- 目录内搜索：章节多时直接过滤目录

**检索**
- SQLite FTS5 全文索引 + 中文分词处理；按书名 / 作者 / 格式 / 状态筛选
- 搜索历史（本机保留最近 8 条）、`Ctrl + K` 聚焦搜索框；全文命中一键打开阅读器并定位到命中词

**元数据**
- 文件名解析 + 四格式内嵌元数据提取；可选 AI 补全与 Open Library 封面（密钥只存本机）

**整理与备份**
- 分类整理「先预览方案 → 用户确认 → 执行 → 校验」；整库备份 zip；标注导出 Markdown
- 数据库自动滚动备份：启动时在数据目录 `backups/` 静默快照（6 小时内不重复，保留最近 5 份）

**十一种展示视角**（同一份藏书，换一种看法）

| 模式 | 模式 | 模式 |
| --- | --- | --- |
| 书架墙 | 封面巨墙 | 巨幕海报 |
| 陈列馆 | 陈列柜 | 走马灯 |
| 星图 | 暗房灯箱 | 等距书房 |
| 书塔天际线 | 群岛地图 | — |

- 三种视角：**展示视角**（上面 11 种）、**知识视角**（作者图谱 + 概念标签聚合 + 书签与笔记回看）、**数据视角**（KPI + 近 14 天趋势 + 分类/格式分布 + 最常读 Top5 + 今日阅读目标 + 本月报告）
- 所有布局由容器尺寸反算，1024 / 1440 / 1920 / 2560 / 3440 及超宽屏都自适应，不用固定像素设计稿

## 技术栈

Electron 44 · Node.js ≥ 20 · better-sqlite3（SQLite + FTS5）· pdf.js · 原生 JS / CSS（无前端框架、无构建步骤）

分层硬边界：`src/core` 是纯 Node 领域层，**不依赖 electron**，因此全部业务逻辑可 headless 测试；
`src/electron` 只管主进程、IPC 白名单与打包；`src/renderer` 只管界面与阅读器渲染。

## 快速开始

```bash
npm install
npm start          # 启动应用（开发模式）
```

打包 Windows 安装包：`npm run dist` → 产物在 `release/`。

## 质量门禁

| 命令 | 覆盖 | 规模 |
| --- | --- | --- |
| `npm test` | 纯 Node 单元测试：元数据、去重、检索、CFI、日志脱敏、备份、布局算法 | 175 例 |
| `node scripts/system-check.js` | 端到端系统自检：扫描 / 导入 / 迁移 / 备份 / 重连 / 审核队列 | 47 项 |
| `npm run smoke:ui` | 真起 Electron，3 档窗口尺寸 × 21 个界面场景，量真实几何 | 63 格 |

`npm run smoke:ui` 不并入 `npm test`（单测保持秒级），作为发布前门禁：它检查的是 jsdom 量不出来的东西 ——
横向溢出、卡片越出边界、抽屉超出视口、正文横向滚动、加载占位没落地。每条断言都做过负向控制（注入坏样式必须变红）。

## 数据与隐私

- 数据目录默认 `%APPDATA%\PersonalDigitalLibrary`（数据库、封面缓存、配置、日志）
- 书籍文件原地只读：扫描、导入、阅读全过程不移动、不改名、不删除
- AI 密钥只保存在本机配置，不进入源码、构建产物与日志（日志落盘前脱敏）
- 崩溃日志滚动保留 4 份 × 2MB，仅本地

## 目录结构

| 路径 | 说明 |
| --- | --- |
| `src/core/` | 纯 Node 核心：元数据提取、去重、检索、阅读适配器、CFI、日志 |
| `src/electron/` | 主进程、IPC 白名单、preload、打包配置 |
| `src/renderer/` | 书架 / 三视角 / 阅读器 / 设置（原生 JS + CSS） |
| `tests/` | 单元测试与测试夹具（合成 EPUB / PDF） |
| `scripts/` | 系统自检、UI 冒烟、压测与工具脚本 |

## 设计取舍

- **不做账号与同步**：个人图书馆，数据只在本人机器上；需要带走就用备份 zip
- **默认不动用户文件**：扫描、导入、阅读、检索全程只读。唯一会动真实文件的是「分类整理」，
  它必须走 plan → 用户确认 → apply 三步，apply 前重算计划比对指纹，预览与执行之间书库变了就拒绝执行
- **性能按最大量级反算**：2 万本书下搜索 P95 ≤ 300ms、书架首屏 ≤ 1.5s、DOM 常驻 ≤ 300 卡
