@echo off
cd /d "%~dp0"
set "PATH=%~dp0..\tools\node;%PATH%"
call npm run dev
pause
