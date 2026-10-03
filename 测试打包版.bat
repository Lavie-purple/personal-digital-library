@echo off
chcp 65001 >nul
title Personal Digital Library - 打包版（免安装测试）
REM 直接运行 electron-builder 产物，无需安装；每次 npm run dist 后自动更新
if not exist "%~dp0release\win-unpacked\Personal Digital Library.exe" (
  echo 尚未构建：请先在项目根目录运行 npm run dist
  pause
  exit /b 1
)
start "" "%~dp0release\win-unpacked\Personal Digital Library.exe"
