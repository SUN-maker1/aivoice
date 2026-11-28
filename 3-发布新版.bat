@echo off
set "PATH=%~dp0ios\tools\node;%PATH%"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0release.ps1" -Ver "%~1"
echo.
pause
