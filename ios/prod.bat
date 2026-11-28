@echo off
cd /d "%~dp0"
set "PORT="

for /f "tokens=5" %%p in ('netstat -ano ^| findstr ":8080" ^| findstr "LISTENING"') do (
    echo [i] port 8080 busy, stopping pid %%p
    taskkill /F /PID %%p >nul 2>nul
)

echo Starting production server on 8080 ...
echo   phone : https://www.u4213828.nyat.app:26381
echo   local : http://127.0.0.1:8080
echo.
python main.py
pause
