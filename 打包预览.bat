@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"
if exist "%~dp0ios\tools\node\node.exe" set "PATH=%~dp0ios\tools\node;%PATH%"

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0release.ps1" -DevPack
set "RC=%ERRORLEVEL%"
echo.
if not "%RC%"=="0" (
  echo [X] Preview build FAILED. Read the error above.
) else (
  echo [OK] Preview build succeeded. See the dist-electron-dev folder path printed above for SCODE.exe and the NSIS installer.
)
pause
exit /b %RC%
