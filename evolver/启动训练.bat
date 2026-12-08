@echo off
chcp 65001 >nul
cd /d "%~dp0"
set NODE=D:\work\aivoice\ios\tools\node\node.exe

echo ============================================
echo   贪吃蛇自主进化训练
echo   本地进程自动跑局 - 无需 AI 逐轮介入
echo ============================================
echo.
echo 最优结果会持续写入 best.json
echo 按 Ctrl+C 停止（会保存当前最优）
echo.

"%NODE%" train.mjs --rounds 0 --pop 16 --seeds 4 --maxsteps 8000 --out best.json

pause
