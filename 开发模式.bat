@echo off
chcp 65001 >nul
title Personal Digital Library - 开发模式（源码）
REM 源码模式：改代码后立即生效，无需打包
cd /d "%~dp0"
echo 正在以源码模式启动（关闭窗口即退出应用）...
npm start
pause
