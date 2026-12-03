@echo off
chcp 936 >nul
cd /d "%~dp0"
title 本地阅读器 - AI 语音模型部署

echo ============================================
echo   本地阅读器 - AI 语音模型一键部署
echo ============================================
echo.

where python >nul 2>nul
if errorlevel 1 (
    echo [错误] 没找到 Python，请先安装 Python 3.10 以上版本：
    echo        https://www.python.org/downloads/
    echo        安装时勾选 "Add Python to PATH"
    pause
    exit /b 1
)

python deploy_model.py
echo.
pause
