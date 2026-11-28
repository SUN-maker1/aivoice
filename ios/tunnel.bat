@echo off
chcp 65001 >nul
cd /d "%~dp0"

echo ================================================================
echo   Cloudflare 临时 HTTPS 隧道
echo   - 手机直接打开下面打印的 https://xxx.trycloudflare.com
echo   - 真证书，麦克风可用，不用在手机上装任何证书
echo   - 关闭本窗口即断开；每次启动域名都会变
echo ================================================================
echo.

REM 自动判断 main.py 起的是 http 还是 https，免得回源协议对不上报 502
set ORIGIN=http://127.0.0.1:8080
set NOVERIFY=
curl -sk -o nul -m 3 https://127.0.0.1:8080/api/health
if not errorlevel 1 set ORIGIN=https://127.0.0.1:8080
if not errorlevel 1 set NOVERIFY=--no-tls-verify
echo 回源地址：%ORIGIN%
echo.

cloudflared-windows-amd64.exe tunnel --url %ORIGIN% %NOVERIFY% --no-autoupdate

echo.
echo [隧道已退出]
pause
