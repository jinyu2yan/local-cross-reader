@echo off
chcp 936 >nul
cd /d "%~dp0"
setlocal EnableExtensions
title 本地阅读器 - 一键安装到手机

echo ==================================================
echo   本地阅读器 - 一键安装 / 更新（ADB）
echo ==================================================
echo.

call :findadb
if not defined ADB goto noadb
echo ADB: %ADB%

set "DEVICE="
if not "%~1"=="" (
  echo %~1 | findstr /C:":" >nul
  if not errorlevel 1 (
    echo 正在连接无线调试: %~1
    "%ADB%" connect %~1
  )
  set "DEVICE=%~1"
  goto check_device
)

echo 正在检测在线设备...
rem 清掉残留的 offline 无线连接，避免干扰设备选择。
for /f "skip=1 tokens=1,2" %%a in ('"%ADB%" devices') do (
  if "%%b"=="offline" "%ADB%" disconnect %%a >nul 2>nul
)

set "DEVICE_COUNT=0"
for /f "skip=1 tokens=1,2" %%a in ('"%ADB%" devices') do (
  if "%%b"=="device" (
    set /a DEVICE_COUNT+=1
    if not defined DEVICE set "DEVICE=%%a"
  )
)
"%ADB%" devices
if not defined DEVICE goto nodevice
if %DEVICE_COUNT% GTR 1 (
  echo.
  echo 检测到多个在线设备，默认使用: %DEVICE%
  echo 如需指定设备，请运行：一键安装到手机.bat 设备序列号
)

:check_device
"%ADB%" -s %DEVICE% get-state >nul 2>nul
if errorlevel 1 goto nodevice

set "APK="
if exist "%~dp0app.apk" set "APK=%~dp0app.apk"
if not defined APK if exist "%~dp0..\dist\android\Reader.apk" set "APK=%~dp0..\dist\android\Reader.apk"
if not defined APK (
  for /r "%~dp0" %%f in (*.apk) do if not defined APK set "APK=%%f"
)
if not defined APK goto noapk
echo APK: %APK%
echo 目标设备: %DEVICE%

echo.
echo 正在安装（覆盖更新，保留应用数据）...
"%ADB%" -s %DEVICE% install -r -d "%APK%"
if errorlevel 1 goto fail
echo.
echo [完成] 安装 / 更新成功，不会弹「未知来源」确认。
exit /b 0

:findadb
set "ADB="
if exist "%~dp0adb.exe" set "ADB=%~dp0adb.exe"
if not defined ADB if exist "%LOCALAPPDATA%\Android\Sdk\platform-tools\adb.exe" set "ADB=%LOCALAPPDATA%\Android\Sdk\platform-tools\adb.exe"
if not defined ADB if defined ANDROID_HOME if exist "%ANDROID_HOME%\platform-tools\adb.exe" set "ADB=%ANDROID_HOME%\platform-tools\adb.exe"
if not defined ADB for /f "delims=" %%i in ('where adb 2^>nul') do if not defined ADB set "ADB=%%i"
exit /b

:noadb
echo [未找到 adb]
echo 请把 adb.exe 放到本脚本同目录，或安装 Android Platform Tools：
echo https://developer.android.com/tools/releases/platform-tools
goto end

:noapk
echo [未找到 APK]
echo 请把 APK 放到 android\ 目录（建议改名为 app.apk），或先构建 APK。
goto end

:nodevice
echo.
echo [未检测到设备]
echo 1. 手机开启「开发者选项 - USB 调试」，数据线连电脑并点「允许调试」。
echo 2. 完全不插数据线：双击「一键安装到手机_无线.bat」（Android 11+）。
echo 3. 已配对的无线设备：本脚本可传地址，例如 一键安装到手机.bat 192.168.1.20:5555
echo 4. 若列表里只有 offline 设备，请重新配对/重新插线后再运行。
goto end

:fail
echo.
echo [安装失败]
echo 若提示签名冲突，需先卸载旧版（应用内数据会丢失）。
goto end

:end
echo.
pause
