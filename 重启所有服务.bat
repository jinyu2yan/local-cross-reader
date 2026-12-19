@echo off
chcp 936 >nul
setlocal
cd /d "%~dp0"
title 服务控制（阅读器 / 语音 / 音色）

:MENU
cls
echo ============================================
echo  本地阅读器 · 服务控制
echo  阅读器 8765 / 语音 8766 / GPT 音色 9880-9886
echo ============================================
echo.
echo   1  重启所有服务（先全关，再全开）
echo   2  关闭所有服务（只关不开，释放显存）
echo   3  启动所有服务（只开不关）
echo   4  查看当前状态
echo   0  退出
echo.
set /p SEL=请输入序号后回车：
if "%SEL%"=="1" goto RESTART
if "%SEL%"=="2" goto STOPONLY
if "%SEL%"=="3" goto STARTALL
if "%SEL%"=="4" goto STATUS
if "%SEL%"=="0" exit /b
goto MENU

:STOPONLY
call :STOPALL
goto AFTERSTOP

:STOPALL
echo.
echo [1/3] 关闭阅读器主程序...
taskkill /IM LocalReader.exe >nul 2>&1
if not errorlevel 1 (
  powershell -NoProfile -Command "Wait-Process -Name LocalReader -Timeout 2 -ErrorAction SilentlyContinue"
  taskkill /IM LocalReader.exe /F >nul 2>&1
)
echo       完成。

echo [2/3] 关闭语音服务 8766...
powershell -NoProfile -Command "Get-NetTCPConnection -LocalPort 8766 -State Listen -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }"
echo       完成。

echo [3/3] 关闭 GPT 音色进程（仅整合包，不影响其他程序）...
powershell -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'pythonw.exe' -and $_.CommandLine -like '*GPT-SoVITS-v5*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"
echo       完成，显存已释放。
goto :eof

:RESTART
echo.
echo ============ 重启所有服务 ============
call :STOPALL
goto STARTALL

:STARTALL
echo.
echo 启动 8766 语音 + 8765 阅读器...
call "%~dp0dist\windows\start.bat"
echo.
echo 启动完成。GPT 音色在第一次用到时自动加载，首次约一分钟。
goto AFTERSTOP

:STATUS
echo.
echo ============ 当前状态 ============
echo 监听端口：
netstat -ano | findstr /R /C:":8765 .*LISTENING" /C:":8766 .*LISTENING" /C:":988[0-9] .*LISTENING"
echo.
echo 相关进程：
powershell -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'LocalReader.exe' -or ($_.Name -eq 'pythonw.exe' -and ($_.CommandLine -like '*tts_server.py*' -or $_.CommandLine -like '*GPT-SoVITS-v5*')) } | Select-Object ProcessId, Name | Format-Table -AutoSize"
goto AFTERSTOP

:AFTERSTOP
echo.
echo --------------------------------------------
set /p AGAIN=返回菜单请按回车，输入 0 退出：
if "%AGAIN%"=="0" exit /b
goto MENU
