@echo off
cd /d "%~dp0"
echo ==========================================================
echo   AI Voice - environment setup
echo   Python packages + portable Node + web deps + MCP servers
echo ==========================================================
echo.

set "PY="
where python >nul 2>nul
if not errorlevel 1 set "PY=python"
if not defined PY (
    where py >nul 2>nul
    if not errorlevel 1 set "PY=py -3"
)
if not defined PY goto :no_python
echo [1/4] Python:
%PY% -V

echo.
echo [2/4] Installing Python packages...
%PY% -m pip install --upgrade pip --quiet
%PY% -m pip install -r requirements.txt
if errorlevel 1 (
    echo [!] retry with tsinghua mirror...
    %PY% -m pip install -r requirements.txt -i https://pypi.tuna.tsinghua.edu.cn/simple
)
if errorlevel 1 goto :pip_fail
echo [2/4] Python packages OK

echo.
set "NODE_DIR=%~dp0tools\node"
if exist "%NODE_DIR%\node.exe" goto :node_ready
echo [3/4] Downloading portable Node.js (about 30MB)...
if not exist "%~dp0tools" mkdir "%~dp0tools"
curl -L --fail --progress-bar -o "%~dp0tools\node.zip" "https://registry.npmmirror.com/-/binary/node/v22.22.2/node-v22.22.2-win-x64.zip"
if errorlevel 1 goto :node_fail
echo [3/4] Extracting...
powershell -NoProfile -Command "Expand-Archive -Force '%~dp0tools\node.zip' '%~dp0tools'"
del /q "%~dp0tools\node.zip" 2>nul
if exist "%~dp0tools\node-v22.22.2-win-x64\node.exe" move "%~dp0tools\node-v22.22.2-win-x64" "%NODE_DIR%" >nul
if not exist "%NODE_DIR%\node.exe" goto :node_fail
:node_ready
set "PATH=%NODE_DIR%;%PATH%"
for /f "delims=" %%v in ('node -v') do echo [3/4] Node %%v OK

echo.
echo [4/4] Installing web dependencies...
pushd "%~dp0web"
call npm install --registry=https://registry.npmmirror.com
set "NPM_ERR=%errorlevel%"
popd
if not "%NPM_ERR%"=="0" goto :npm_fail
echo [4/4] Web dependencies OK

echo.
echo [5/5] Installing bundled MCP servers (filesystem / memory / sequential-thinking)...
if not exist "%~dp0tools\mcp-packages\package.json" goto :mcp_skip
pushd "%~dp0tools\mcp-packages"
call npm install --no-audit --no-fund --registry=https://registry.npmmirror.com
set "MCP_ERR=%errorlevel%"
popd
if "%MCP_ERR%"=="0" echo [5/5] MCP servers OK
if not "%MCP_ERR%"=="0" echo [!] MCP packages not installed - presets will fall back to npx (needs network)
goto :setup_done
:mcp_skip
echo [!] tools\mcp-packages\package.json not found, skipped
:setup_done

echo.
echo ==========================================================
echo   All done. Next: double click dev.bat
echo ==========================================================
pause
exit /b 0

:no_python
echo [X] Python not found. Install from https://www.python.org/downloads/
pause
exit /b 1

:pip_fail
echo [X] Python package install failed.
pause
exit /b 1

:node_fail
echo [X] Node download failed.
pause
exit /b 1

:npm_fail
echo [X] npm install failed.
pause
exit /b 1
