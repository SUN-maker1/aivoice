@echo off
chcp 65001 >nul
cd /d "%~dp0"

if exist "%~dp0ios\tools\node\node.exe" (
  set "NODE=%~dp0ios\tools\node\node.exe"
) else (
  set "NODE=node"
)

echo.
echo ================================================================
echo   SCODE 电脑操控自检（computer use / cu_desktop）
echo ================================================================
echo.

"%NODE%" "server\eval\cu-selftest.mjs"

echo.
echo ----------------------------------------------------------------
pause
