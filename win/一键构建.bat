@echo off
cd /d "%~dp0"
set http_proxy=
set https_proxy=
call "C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools\VC\Auxiliary\Build\vcvars64.bat"
if errorlevel 1 (
  echo VS2022 C++ Build Tools not found.
  exit /b 1
)
msbuild LocalReader.vcxproj /p:Configuration=Release /p:Platform=x64 /m
if errorlevel 1 exit /b 1
echo.
echo Build OK: %~dp0bin\Release\LocalReader.exe

set "DST=%~dp0..\dist\windows"
if not exist "%DST%" mkdir "%DST%"
copy /Y "%~dp0bin\Release\LocalReader.exe" "%DST%\" >nul
copy /Y "%~dp0bin\Release\WebView2Loader.dll" "%DST%\" >nul
xcopy /E /Y /Q "%~dp0..\reader\*" "%DST%\reader\" >nul
rem 真实书库在 dist\windows\library，不能用根目录的测试库覆盖，否则会清掉用户的书单。
echo Synced runnable folder: %DST%
rem Copy launcher scripts (with bundled-Python detection) so any PC can start speech
copy /Y "%~dp0..\launch_templates\service.vbs" "%DST%\service.vbs" >nul
copy /Y "%~dp0..\launch_templates\start.bat" "%DST%\start.bat" >nul
echo Synced launcher scripts from launch_templates



