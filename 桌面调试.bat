@echo off
rem Fast desktop dev loop: rebuild backend + frontend, then run unpackaged Electron.
rem No version bump, no electron-builder, no installer, no updater.
rem Data dir = repo ios\ (same as the dev backend).
cd /d %~dp0server
call npm run build || goto :err
cd /d %~dp0desktop
call npm run build || goto :err
cd /d %~dp0electron
set "AIVOICE_DATA=%~dp0ios"
call npm start
goto :eof
:err
echo.
echo BUILD FAILED - see messages above
pause
