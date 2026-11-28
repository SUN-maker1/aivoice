@echo off
rem 开发阶段专用：只构建 + 打包，不改版本号、不提交 git、不发 Release
rem 打包完成后直接运行 dist-electron\win-unpacked\AI语音助手.exe 验收
set "PATH=%~dp0ios\tools\node;%PATH%"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0release.ps1" -DevPack
echo.
pause
