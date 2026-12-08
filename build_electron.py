"""一键打包 Electron 壳。

流程：复用 build_exe.py 的后端产物（dist-exe\\AI语音助手，含 PyInstaller 服务与最新桌面 UI）
→ 同步最新 desktop/dist 进 bundle → electron\\ 下 npm install + electron-builder --dir
产物：dist-electron\\win-unpacked\\SCODE.exe（整个文件夹可挪动）

前置：npm build（desktop/dist）→ build_exe.py（后端与打包产物）→ 本脚本。
"""

import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
ELECTRON = HERE / "electron"
BACKEND_SRC = HERE / "dist-exe" / "AI语音助手"
BUNDLE = ELECTRON / "backend-bundle"
OUT = HERE / "dist-electron" / "win-unpacked"


def run(cmd: list, cwd: Path | None = None) -> None:
    print(">> " + " ".join(str(c) for c in cmd), flush=True)
    env = os.environ.copy()
    # 国内镜像：electron 主包 + electron-builder 的 winCodeSign/app-builder 二进制
    env.setdefault("ELECTRON_MIRROR", "https://npmmirror.com/mirrors/electron/")
    env.setdefault("ELECTRON_BUILDER_BINARIES_MIRROR", "https://npmmirror.com/mirrors/electron-builder-binaries/")
    r = subprocess.run([str(c) for c in cmd], cwd=str(cwd) if cwd else None, env=env)
    if r.returncode != 0:
        raise SystemExit(f"[失败] {' '.join(str(c) for c in cmd)}")


def main() -> int:
    if not (BACKEND_SRC / "AI语音助手.exe").exists():
        raise SystemExit("缺后端产物：先跑 build_exe.py 生成 dist-exe\\AI语音助手")
    if not (HERE / "desktop" / "dist" / "index.html").exists():
        raise SystemExit("缺前端产物：先在 desktop/ 目录 npm run build")

    print("[1/4] 复制后端 bundle（ASCII 路径，规避打包器中文路径问题）…", flush=True)
    if BUNDLE.exists():
        BUNDLE.rename(BUNDLE.with_name(BUNDLE.name + ".bak-" + str(int(time.time()))))
    shutil.copytree(BACKEND_SRC, BUNDLE)
    # 后端 bundle 里的桌面界面换成最新构建（后端 exe 不变，界面随前端走）
    inner_dist = BUNDLE / "_internal" / "desktop" / "dist"
    if inner_dist.exists():
        inner_dist.rename(inner_dist.with_name(inner_dist.name + ".bak-" + str(int(time.time()))))
    shutil.copytree(HERE / "desktop" / "dist", inner_dist)

    npm = shutil.which("npm") or "npm.cmd"
    npx = shutil.which("npx") or "npx.cmd"

    print("[2/4] npm install（首次会下载 Electron 运行时，约 100–200MB）…", flush=True)
    run([npm, "install"], cwd=ELECTRON)

    print("[3/4] electron-builder --dir …", flush=True)
    run([npx, "electron-builder", "--dir"], cwd=ELECTRON)

    print(f"[4/4] 完成：{OUT}", flush=True)
    print(f"启动：{OUT / 'SCODE.exe'}", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
