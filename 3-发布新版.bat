@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"

if exist "%~dp0ios\tools\node\node.exe" set "PATH=%~dp0ios\tools\node;%PATH%"
where node.exe >nul 2>nul
if errorlevel 1 (
  echo [X] Node.js not found. Run setup-source.ps1 or install Node 22 first.
  pause
  exit /b 1
)

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0release.ps1" %*
set "RC=%ERRORLEVEL%"
echo.
if not "%RC%"=="0" (
  echo [X] Release FAILED with exit code %RC%. Read the red error above; nothing is reported as done unless verified.
  pause
  exit /b %RC%
)
echo Release completed successfully. See the Gitee and GitHub URLs above.
pause
exit /b 0
