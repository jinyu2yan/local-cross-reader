@echo off
chcp 936 >nul
cd /d "%~dp0"
set "TTS_LOG=%~dp0tts\server.log"
echo [%DATE% %TIME%] 启动阅读器，拉起本地语音服务（8766 / 9880） >> "%TTS_LOG%" 2>nul

REM 用 VBS 无窗口启动两个语音服务；它们是普通系统进程，关掉本窗口/会话也不受影响。
wscript //nologo "%~dp0启动服务.vbs"

REM 等 8766 就绪（首次加载 Kokoro 模型约需 3-5 秒）
set /a TRY=0
:wait
set /a TRY+=1
netstat -ano | findstr /R /C:":8766 .*LISTENING" >nul
if not errorlevel 1 goto ready
if %TRY% GEQ 30 goto ready
timeout /t 1 /nobreak >nul
goto wait
:ready
REM 若上次更新时 exe 正被占用，新版本会放在这里，启动时自动替换。
if exist "%~dp0LocalReader.new.exe" (
  copy /Y "%~dp0LocalReader.new.exe" "%~dp0LocalReader.exe" >nul 2>nul
  if errorlevel 1 (
    echo 请先关闭已打开的阅读器窗口，再重新运行本脚本完成更新。
    pause
    exit /b 1
  )
  del /Q "%~dp0LocalReader.new.exe" >nul 2>nul
)
start "" "%~dp0LocalReader.exe"
exit /b
