@echo off
chcp 936 >nul
title 放行手机访问（防火墙）

echo ==================================================
echo   放行手机访问本地阅读器（端口 8766）
echo ==================================================
echo.

net session >nul 2>&1
if errorlevel 1 (
  echo [需要管理员权限]
  echo 请右键本文件，选择「以管理员身份运行」。
  echo.
  pause
  exit /b 1
)

netsh advfirewall firewall delete rule name="LocalReader-8766" >nul 2>&1
netsh advfirewall firewall add rule name="LocalReader-8766" dir=in action=allow protocol=TCP localport=8766 >nul
if errorlevel 1 (
  echo [失败] 无法添加防火墙规则。
) else (
  echo [完成] 已放行 8766 端口，手机可连接电脑。
)
echo.
echo 电脑局域网地址可在浏览器打开：
echo   http://127.0.0.1:8766/pc-info
echo.
pause
