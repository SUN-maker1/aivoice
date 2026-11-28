@echo off
cd /d "%~dp0"

if not exist "%~dp0tools\node\node.exe" (
    echo [X] Node not found. Run setup.bat first.
    pause
    exit /b 1
)

rem 8080 is for Vite in dev mode. Kill whatever holds it.
for /f "tokens=5" %%p in ('netstat -ano ^| findstr ":8080" ^| findstr "LISTENING"') do (
    echo [i] port 8080 busy, stopping pid %%p
    taskkill /F /PID %%p >nul 2>nul
)

echo Starting backend on 8081 ...
start "AI-Voice backend 8081" cmd /k "%~dp0backend-dev.bat"
timeout /t 2 >nul

echo Starting Vite on 8080 ...
start "AI-Voice vite 8080" cmd /k "%~dp0web\web-dev.bat"

echo.
echo ==========================================================
echo   DEV MODE
echo   phone : https://www.u4213828.nyat.app:26381  (tunnel to 8080)
echo   local : http://127.0.0.1:8080
echo   api   : http://127.0.0.1:8081    (proxied under /api)
echo   Hot reload ON. Close the 2 windows to stop.
echo ==========================================================
pause
