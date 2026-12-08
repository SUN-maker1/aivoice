"""
一键打包电脑端 EXE：
    C:\\Python314\\python.exe build_exe.py

产物：dist-exe\\AI语音助手\\AI语音助手.exe（+ 旁边的 _internal 文件夹，整个文件夹可随意挪动）。
打包内容：Python 运行时 + 服务端（ios/main.py 及依赖）+ 手机端网页（web/dist）
          + 电脑端界面（desktop/dist）+ pywebview 窗口壳。
前提：desktop/dist 已构建（desktop 目录 npm run build）；ios/web/dist 已构建。
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
DIST_DESKTOP = HERE / "desktop" / "dist"
OUT_DIR = HERE / "dist-exe"
WORK_DIR = HERE / "build-exe"
APP_NAME = "AI语音助手"


def service_dir() -> Path:
    env = (os.environ.get("AIVOICE_HOME") or "").strip()
    cands = ([Path(env)] if env else []) + [HERE.parent / "ios", HERE / "ios", Path.home() / "Desktop" / "ios"]
    for c in cands:
        if (c / "main.py").exists() and (c / "websearch.py").exists():
            return c.resolve()
    raise SystemExit("找不到服务工程（含 main.py 的 ios 文件夹），请设置环境变量 AIVOICE_HOME")


def check(cond: bool, msg: str) -> None:
    if not cond:
        raise SystemExit("[打包失败] " + msg)


def main() -> int:
    svc = service_dir()
    check((DIST_DESKTOP / "index.html").exists(), f"电脑端界面未构建：{DIST_DESKTOP}，先在 desktop/ 执行 npm run build")
    check((svc / "web" / "dist" / "index.html").exists(), f"手机端界面未构建：{svc / 'web' / 'dist'}")
    # LSP 依赖缺失时自动准备（首次打包 / 新电脑），保证语义分析离线可用
    lsp_dir = svc / "tools" / "lsp-packages"
    if not (lsp_dir / "node_modules" / "pyright" / "dist").exists():
        print("[打包] 正在准备 LSP 依赖（pyright）…", flush=True)
        lsp_dir.mkdir(parents=True, exist_ok=True)
        r = subprocess.run(["npm", "install", "--no-save", "--no-audit", "--no-fund", "pyright@1.1.390"], cwd=str(lsp_dir))
        check((lsp_dir / "node_modules" / "pyright" / "dist").exists(), "LSP 依赖 pyright 安装失败，请手动在 ios/tools/lsp-packages 执行 npm install pyright")
    check((HERE / "app.ico").exists(), "缺少 app.ico（运行 make_icon.py 生成）")

    import webview  # noqa: E402  只为拿到它的安装位置（hook 目录）

    webview_dir = Path(webview.__file__).resolve().parent
    sep = os.pathsep  # Windows 上 --add-data 用 ; 分隔源与目标

    args = [
        sys.executable, "-m", "PyInstaller",
        "--noconfirm", "--clean", "--noupx",
        "--onedir", "--windowed",
        "--name", APP_NAME,
        "--icon", str(HERE / "app.ico"),
        "--distpath", str(OUT_DIR),
        "--workpath", str(WORK_DIR),
        "--specpath", str(WORK_DIR),
        # 服务端代码（main.py / websearch.py / mcpclient.py）
        "--paths", str(svc),
        "--hidden-import", "websearch",
        "--hidden-import", "mcpclient",
        # 新增模块：PyInstaller 静态分析探测不到 import（或函数内懒加载），必须显式声明
        "--hidden-import", "gitpanel",
        "--hidden-import", "extensions",
        "--hidden-import", "memory",
        "--hidden-import", "skills",
        "--hidden-import", "mcpconfig",
        "--hidden-import", "lspclient",
        "--hidden-import", "planmode",
        "--hidden-import", "loopguard",
        "--hidden-import", "toolchain",
        # 轻量 Harness：main.py 顶层 import，显式声明避免打包版漏带后启动即崩
        "--hidden-import", "harness",
        # 静态资源：手机端网页、旧版回退、电脑端界面 —— 相对 main.py 所在目录（_internal）
        "--add-data", f"{svc / 'web' / 'dist'}{sep}web/dist",
        "--add-data", f"{svc / 'static'}{sep}static",
        "--add-data", f"{svc / 'market'}{sep}market",
        "--add-data", f"{DIST_DESKTOP}{sep}desktop/dist",
        # LSP 语言服务器依赖（pyright 等）：随包携带，换电脑离线也能做语义分析
        "--add-data", f"{svc / 'tools' / 'lsp-packages'}{sep}tools/lsp-packages",
        # 窗口壳：pywebview 自带 PyInstaller hook；平台后端按名字动态导入，整包收进来
        "--additional-hooks-dir", str(webview_dir / "__pyinstaller"),
        "--collect-submodules", "webview",
        "--collect-data", "webview",
        "--collect-all", "pythonnet",
        "--collect-all", "clr_loader",
        # uvicorn 按字符串动态导入日志/事件循环/协议模块；httpx 要 certifi 的根证书
        "--collect-submodules", "uvicorn",
        "--collect-data", "certifi",
        # /api/qr 二维码是函数内懒加载，PyInstaller 探测不到，必须显式收进来
        "--collect-all", "qrcode",
        # 用不上且体积大的
        "--exclude-module", "tkinter",
        "--exclude-module", "matplotlib",
        "--exclude-module", "numpy",
        "--exclude-module", "pandas",
        "--exclude-module", "IPython",
        "--exclude-module", "pytest",
        "--exclude-module", "PyInstaller",
        str(HERE / "desktop.py"),
    ]

    print("[打包] 服务工程：", svc)
    print("[打包] 输出目录：", OUT_DIR / APP_NAME)
    proc = subprocess.run(args)
    if proc.returncode != 0:
        return proc.returncode

    exe = OUT_DIR / APP_NAME / f"{APP_NAME}.exe"
    check(exe.exists(), f"没有生成 {exe}")
    total = sum(p.stat().st_size for p in (OUT_DIR / APP_NAME).rglob("*") if p.is_file())
    print(f"[打包] 完成：{exe}  （整个文件夹 {total / 1024 / 1024:.0f} MB）")
    # 桌面界面同步到服务工程的回退位置：裸跑 main.py（prod.bat）时 /desktop/ 也能用，
    # 否则桌面 EXE 客户端模式连上这种服务时会静默回退成手机版界面
    fallback = svc / "desktop" / "dist"
    try:
        if fallback.exists():
            # 归档而不是删除：批量删除会被环境安全保护拦下
            fallback.rename(fallback.with_name(fallback.name + ".bak-" + str(int(time.time()))))
        shutil.copytree(DIST_DESKTOP, fallback)
        print("[打包] 桌面界面已同步到服务回退位置：", fallback)
    except Exception as exc:  # noqa: BLE001
        print(f"[警告] 同步服务回退位置的桌面界面失败（不影响本产物）：{exc}")
    # 中间文件留着不删：批量删除会被环境的安全保护拦下，且下次打包 --clean 会自己清缓存
    return 0


if __name__ == "__main__":
    sys.exit(main())
