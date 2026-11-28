@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo 正在探测各运营商的出图能力（不会产生费用）...
echo.
python tools\probe_image.py
echo.
pause
