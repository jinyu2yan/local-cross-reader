@echo off
chcp 936 >nul
cd /d "%~dp0"
title 模型下载管理器

set "PYW="
if exist "%~dp0..\runtime_portable\Python\pythonw.exe" set "PYW=%~dp0..\runtime_portable\Python\pythonw.exe"
if not defined PYW if exist "%~dp0..\runtime\pythonw.exe" set "PYW=%~dp0..\runtime\pythonw.exe"
if not defined PYW (
  where pythonw >nul 2>nul
  if not errorlevel 1 set "PYW=pythonw"
)
if not defined PYW (
  where py >nul 2>nul
  if not errorlevel 1 set "PYW=py -3"
)

if not defined PYW (
  echo [错误] 没找到 Python。请先安装 Python 3.10+，安装时勾选 "Add Python to PATH"。
  pause
  exit /b 1
)

netstat -ano | findstr /R /C:":9897 .*LISTENING" >nul
if errorlevel 1 (
  start "" /B %PYW% "%~dp0下载管理器.py"
  timeout /t 2 /nobreak >nul
)
start "" "http://127.0.0.1:9897"
exit /b 0
