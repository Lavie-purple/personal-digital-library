# Personal Digital Library

本地优先的 Windows 数字图书馆：**图书文件管家 + 电子书阅读器（PDF / EPUB / MOBI / TXT）+ 本地全文搜索**。无账户、无云、离线可用。

## 功能

- **书库管理**：登记目录后只读扫描，绝不移动文件；Book ≠ Book File，多格式自动归并；分类 / 标签 / 阅读状态 / 批量操作
- **阅读器**：PDF 单页 / 双页自适应宽屏、EPUB、MOBI、TXT；阅读进度、标注、文内搜索
- **全文检索**：SQLite FTS5 + 中文分词修复；书名 / 作者 / 格式筛选
- **元数据**：文件名解析 + 四格式元数据提取 + 可选 AI 补全（密钥仅存本机）
- **整理与备份**：分类整理先预览后执行再校验、重复检测、整库备份 zip、标注导出 Markdown
- **多重视角展示**：书架 / 画廊 / 知识视角等多种视图模式

## 技术栈

Electron 44 · Node.js · better-sqlite3（SQLite + FTS5）· pdf.js · 原生 JS / CSS

## 开发与测试

```bash
npm install
npm start                        # 启动应用
npm test                         # 单元测试
node scripts/system-check.js     # 端到端系统自检
npm run dist                     # 打包 Windows 安装包
```

## 数据与隐私

- 数据目录默认 `%APPDATA%\PersonalDigitalLibrary`（数据库、封面、配置）
- 书籍文件原地只读，扫描不移动、不改名
- AI 密钥仅保存在本机配置，不进入源码与构建产物

## 目录

| 路径 | 说明 |
| --- | --- |
| `src/core/` | 纯 Node 核心：元数据提取、去重、检索、阅读适配器 |
| `src/electron/` | 主进程、IPC 白名单、preload |
| `src/renderer/` | 渲染层界面与阅读器 |
| `tests/` · `scripts/` | 单元测试、系统自检、压测与预览脚本 |
