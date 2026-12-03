@echo off
chcp 936 >nul
cd /d "%~dp0"
setlocal EnableExtensions
title 本地阅读器 - 一键生成 APK 并安装

echo ==================================================
echo   本地阅读器 - 一键生成 APK 并安装
echo ==================================================
echo.
echo 用法：
echo   一键生成APK并安装.bat                 生成后装到 USB / 已配对的在线设备
echo   一键生成APK并安装.bat 192.168.2.23:5555   生成后装到指定无线地址/序列号
echo   一键生成APK并安装.bat wireless          生成后进入纯无线配对安装流程
echo.

echo [1/2] 正在构建最新签名 APK...
call "%~dp0一键导出APK.bat"
if errorlevel 1 goto build_fail
echo [1/2] APK 构建完成。
echo.

echo [2/2] 正在安装...
if /i "%~1"=="wireless" (
  call "%~dp0android\一键安装到手机_无线.bat"
) else (
  call "%~dp0android\一键安装到手机.bat" %~1
)
goto end

:build_fail
echo.
echo [失败] APK 构建失败，安装已取消。请查看上面的构建日志。
pause
goto end

:end
echo.
echo 全部完成。
