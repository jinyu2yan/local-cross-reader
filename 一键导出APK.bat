@echo off
setlocal
cd /d "%~dp0android"

set "JAVA_HOME=%USERPROFILE%\AppData\Local\Programs\jdk-17"
set "ANDROID_HOME=%USERPROFILE%\AppData\Local\Android\Sdk"
set "ANDROID_SDK_ROOT=%ANDROID_HOME%"
set "PATH=%JAVA_HOME%\bin;%PATH%"

echo ============================================
echo  Building release APK...
echo ============================================

call gradlew.bat clean assembleRelease --no-daemon
if errorlevel 1 (
  echo.
  echo BUILD FAILED. See messages above.
  exit /b 1
)

set "SRC=app\build\outputs\apk\release\app-release.apk"
if not exist "%SRC%" (
  echo APK NOT FOUND at %SRC%
  exit /b 1
)

if not exist "%~dp0dist\android" mkdir "%~dp0dist\android"
copy /Y "%SRC%" "%~dp0android\app.apk" >nul
copy /Y "%SRC%" "%~dp0dist\android\Reader.apk" >nul

echo.
echo ============================================
echo  APK exported:
echo  %~dp0android\app.apk
echo  %~dp0dist\android\Reader.apk
echo ============================================
exit /b 0

