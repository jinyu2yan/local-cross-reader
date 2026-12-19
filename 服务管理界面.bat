@echo off
chcp 936 >nul
cd /d "%~dp0"
start "" powershell.exe -NoProfile -ExecutionPolicy Bypass -STA -File "%~dp0服务管理界面.ps1"
exit /b
