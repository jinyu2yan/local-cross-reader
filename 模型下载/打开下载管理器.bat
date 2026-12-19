@echo off
chcp 936 >nul
cd /d "%~dp0"
title 模型下载管理器

set "PYW="
if exist "%~dp0..\runtime_portable\Python\pythonw.exe" set "PYW=%~dp0..\runtime_portable\Python\pythonw.exe"
if not defined PYW (
  echo 首次使用请打开阅读器，点击「设置」中的「下载语音与同步组件」。
  echo 安装完成后可再次打开本下载器。
  pause
  exit /b 1
)

netstat -ano | findstr /R /C:":9897 .*LISTENING" >nul
if errorlevel 1 (
  start "" /B "%PYW%" "%~dp0下载管理器.py"
  timeout /t 2 /nobreak >nul
)
start "" "http://127.0.0.1:9897"
exit /b 0
