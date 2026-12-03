@echo off
chcp 936 >nul
cd /d "%~dp0"
setlocal EnableExtensions
title 本地阅读器 - 无线安装 / 更新（无需数据线）

echo ==================================================
echo   本地阅读器 - 无线安装 / 更新（完全不用数据线）
echo ==================================================
echo.
echo 重要：配对页面的端口，不等于连接端口！
echo 配对成功后要回到「无线调试」主页面，看另一行「IP 地址 ^& 端口」，
echo 那一行才是下面要填的连接地址。
echo.
echo 手机端准备（Android 11 及以上）：
echo   1. 设置 - 开发者选项 - 无线调试：打开
echo   2. 点「使用配对码配对设备」，记下 IP:端口 和 6 位配对码
echo   3. 配对完成后回到无线调试主页面，记下那里显示的 IP:端口
echo 已经配对过的手机：第一步直接回车，只填主页面的连接地址即可。
echo.

call :findadb
if not defined ADB goto noadb
echo ADB: %ADB%
echo ADB 版本：
"%ADB%" version
echo.

set "PAIR="
set /p "PAIR=配对页面 IP:端口（已配对过直接回车）："
if not defined PAIR goto ask_connect

echo 正在与 %PAIR% 配对...
set "CODE="
set /p "CODE=请输入手机显示的 6 位配对码："
echo %CODE%| "%ADB%" pair %PAIR%
if errorlevel 1 echo [提示] 配对失败，可继续尝试连接已配对设备。
for /f "tokens=1 delims=:" %%i in ("%PAIR%") do set "PHONE_IP=%%i"
set "CONNECT="
set /p "CONNECT=无线调试主页面的 IP:端口（默认 %PHONE_IP%:5555）："
if not defined CONNECT set "CONNECT=%PHONE_IP%:5555"
goto connect_loop

:ask_connect
set "CONNECT="
set /p "CONNECT=请输入无线调试主页面的 IP:端口（如 192.168.1.20:5555）："

:connect_loop
if not defined CONNECT goto noaddr
echo.
echo 正在连接 %CONNECT% ...
"%ADB%" connect %CONNECT%
echo.
echo 当前设备列表：
"%ADB%" devices -l
"%ADB%" -s %CONNECT% get-state >nul 2>nul
if not errorlevel 1 goto connected

echo.
echo [连接失败] 按顺序检查：
echo 1. 是不是填成了「配对页面」的端口？要填无线调试主页面显示的另一个端口。
echo 2. 手机和电脑是否在同一个 Wi-Fi？访客网络/AP 隔离会导致连不上。
echo 3. Android 11+ 的连接端口不一定是 5555，必须以主页面显示为准。
echo 4. 上面打印的 adb 版本建议 1.0.41 以上；太旧请更新 Platform Tools。
echo 5. 实在不行：插一次数据线执行 adb tcpip 5555，之后重试 IP:5555。
set "RETRY="
set /p "RETRY=重新输入连接地址？(y=重试，直接回车退出): "
if /i "%RETRY%"=="y" goto ask_connect
goto end

:connected
set "APK="
if exist "%~dp0app.apk" set "APK=%~dp0app.apk"
if not defined APK if exist "%~dp0..\dist\android\Reader.apk" set "APK=%~dp0..\dist\android\Reader.apk"
if not defined APK (
  for /r "%~dp0" %%f in (*.apk) do if not defined APK set "APK=%%f"
)
if not defined APK goto noapk
echo APK: %APK%

echo.
echo 正在安装（覆盖更新，保留应用数据）...
"%ADB%" -s %CONNECT% install -r -d "%APK%"
if errorlevel 1 goto fail
echo.
echo [完成] 无线安装 / 更新成功，不会弹「未知来源」确认。
goto end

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

:noaddr
echo [未输入连接地址]
goto end

:noapk
echo [未找到 APK]
echo 请把 APK 放到 android\ 目录（建议改名为 app.apk），或先构建 APK。
goto end

:fail
echo.
echo [安装失败]
echo 若提示签名冲突，需先卸载旧版（应用内数据会丢失）。
goto end

:end
echo.
pause
