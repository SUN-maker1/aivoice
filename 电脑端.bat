@echo off
chcp 65001 >nul
cd /d "%~dp0"

echo ================================================================
echo   AI 语音助手 · 电脑端（独立文件夹版）
echo   - 自动找到/拉起共享服务（手机端同一个 main.py）
echo   - 窗口左栏「手机连接」出二维码，手机扫码即关联
echo   - 关闭窗口即退出（本窗口拉起的服务随之结束）
echo   - 服务在别的文件夹找不到时：setx AIVOICE_HOME 服务工程路径
echo ================================================================
echo.

if exist "C:\Python314\python.exe" (
  "C:\Python314\python.exe" desktop.py
) else (
  python desktop.py
)

if errorlevel 1 pause
