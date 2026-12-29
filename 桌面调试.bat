@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"
if exist "%~dp0ios\tools\node\node.exe" set "PATH=%~dp0ios\tools\node;%PATH%"

pushd "%~dp0server"
call npm.cmd run build || goto :err
popd

pushd "%~dp0desktop"
call npm.cmd run build || goto :err
popd

cd /d "%~dp0electron"
set "AIVOICE_DATA=%~dp0ios"
call npm.cmd start || goto :err
exit /b 0

:err
popd 2>nul
echo.
echo BUILD OR ELECTRON LAUNCH FAILED. Run setup-source.ps1 first if dependencies are missing.
pause
exit /b 1
