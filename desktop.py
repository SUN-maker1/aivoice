"""
AI 语音助手 · 电脑端 —— 应用入口

两种运行形态，同一份代码：
  1. 打包后的 AI语音助手.exe（PyInstaller 目录版）：双击即用，Python 运行时、服务端、
     手机端网页、电脑端界面全部打在包里，不需要另外安装任何东西。
  2. 源码运行：C:\\Python314\\python.exe desktop.py（或双击「电脑端.bat」），服务端从旁边的
     ios 工程里找。

启动流程：
  定位数据目录 → 首次运行从旧目录导入配置/会话 → 8080 没有服务就在进程内拉起一个
  （与手机端共用同一个 main.py / config.json / 口令，会话实时同步）→ 打开桌面窗口。
  关掉窗口 = 整个应用退出（服务随之停止）；若 8080 本来就有服务在跑，则只做客户端复用它。

数据目录（config.json / sessions.db / kb.db / 证书 / 日志）：
  环境变量 AIVOICE_DATA > %APPDATA%\\AIVoice。可用 --data DIR 临时指定。
"""

from __future__ import annotations

import argparse
import ctypes
import json
import os
import shutil
import socket
import ssl
import sys
import threading
import time
import urllib.request
from pathlib import Path

APP_NAME = "AI 语音助手"
APP_FILE_NAME = "AI语音助手"
DEFAULT_PORT = 8080
LEGACY_FILES = ("config.json", "sessions.db", "sessions.db-wal", "sessions.db-shm", "kb.db")

FROZEN = bool(getattr(sys, "frozen", False))
# EXE 所在文件夹（目录版打包：xxx\AI语音助手.exe + xxx\_internal\）
EXE_DIR = Path(sys.executable).resolve().parent if FROZEN else Path(__file__).resolve().parent
# 资源根：打包后是 _internal（main.py / web/dist / static / desktop/dist 都在这）；
# 源码运行时就是本文件夹
BUNDLE_DIR = Path(getattr(sys, "_MEIPASS", EXE_DIR))

_log_file = None


def log(msg: str) -> None:
    line = f"[{time.strftime('%H:%M:%S')}] {msg}"
    print(line, flush=True)


def setup_logging(data_dir: Path) -> None:
    """窗口程序没有控制台（sys.stdout 为 None），print 会直接崩：统一写到数据目录的日志。"""
    global _log_file
    try:
        data_dir.mkdir(parents=True, exist_ok=True)
        _log_file = open(data_dir / "desktop.log", "a", encoding="utf-8", buffering=1)
    except Exception:  # noqa: BLE001
        return
    if FROZEN or sys.stdout is None:
        sys.stdout = _log_file
    if FROZEN or sys.stderr is None:
        sys.stderr = _log_file
    log(f"===== 启动 {APP_NAME}（{'EXE' if FROZEN else '源码'}模式）=====")


# ---------------------------------------------------------------- 路径
def default_data_dir() -> Path:
    env = (os.environ.get("AIVOICE_DATA") or "").strip()
    if env:
        return Path(env).expanduser()
    if not FROZEN:
        # 源码模式：数据就放在服务工程里（ios/config.json、sessions.db），和手机端完全一致
        return find_service_dir()
    base = os.environ.get("APPDATA") or str(Path.home() / "AppData" / "Roaming")
    return Path(base) / "AIVoice"


def legacy_sources() -> list[Path]:
    """可能存着旧数据的地方：环境变量 > EXE/脚本旁边 > 桌面。"""
    out: list[Path] = []
    env = (os.environ.get("AIVOICE_HOME") or "").strip()
    if env:
        out.append(Path(env).expanduser())
    home = Path.home()
    out += [
        EXE_DIR / "ios",
        EXE_DIR.parent / "ios",
        EXE_DIR.parent / "AI语音助手" / "ios",
        home / "Desktop" / "ios",
        home / "OneDrive" / "Desktop" / "ios",
        home / "Desktop" / "AI语音助手" / "ios",
    ]
    seen: set[str] = set()
    uniq: list[Path] = []
    for p in out:
        key = str(p).lower()
        if key in seen:
            continue
        seen.add(key)
        uniq.append(p)
    return uniq


def find_service_dir() -> Path:
    """源码模式：定位服务工程（含 main.py + websearch.py 的文件夹，手机端共用）。"""
    if FROZEN:
        return BUNDLE_DIR
    env = (os.environ.get("AIVOICE_HOME") or "").strip()
    cands = ([Path(env).expanduser()] if env else []) + [
        EXE_DIR / "ios",
        EXE_DIR.parent / "ios",
        EXE_DIR.parent / "AI语音助手" / "ios",
        Path.home() / "Desktop" / "ios",
        EXE_DIR,
    ]
    for c in cands:
        if (c / "main.py").exists() and (c / "websearch.py").exists():
            return c.resolve()
    raise SystemExit(
        "[电脑端] 找不到服务工程（含 main.py 的文件夹，手机端那个）。\n"
        "        请设置环境变量 AIVOICE_HOME 指向它，例如：\n"
        "        setx AIVOICE_HOME C:\\Users\\你\\Desktop\\ios"
    )


def desktop_dist() -> Path:
    env = (os.environ.get("AIVOICE_DESKTOP_DIR") or "").strip()
    if env:
        return Path(env)
    return BUNDLE_DIR / "desktop" / "dist"


def migrate_legacy(data_dir: Path) -> list[str]:
    """首次运行：数据目录里没有 config.json 时，从旧位置把配置/会话/知识库/证书复制过来。"""
    if (data_dir / "config.json").exists():
        return []
    copied: list[str] = []
    for src in legacy_sources():
        if not (src / "config.json").exists():
            continue
        # 数据目录正好就是旧目录（源码模式 + AIVOICE_DATA 指向 ios）时不用复制
        if src.resolve() == data_dir.resolve():
            return []
        data_dir.mkdir(parents=True, exist_ok=True)
        for name in LEGACY_FILES:
            s, d = src / name, data_dir / name
            if s.exists() and not d.exists():
                try:
                    shutil.copy2(s, d)
                    copied.append(name)
                except Exception as exc:  # noqa: BLE001
                    log(f"[迁移] 复制 {name} 失败：{exc}")
        certs = src / "certs"
        if certs.is_dir() and not (data_dir / "certs").exists():
            try:
                shutil.copytree(certs, data_dir / "certs")
                copied.append("certs/")
            except Exception as exc:  # noqa: BLE001
                log(f"[迁移] 复制 certs 失败：{exc}")
        if copied:
            log(f"[迁移] 已从 {src} 导入：{', '.join(copied)}")
            break
    return copied


# ---------------------------------------------------------------- 服务
def service_up(port: int) -> bool:
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=0.5):
            return True
    except OSError:
        return False


def wait_port(port: int, seconds: int = 60) -> bool:
    deadline = time.time() + seconds
    while time.time() < deadline:
        if service_up(port):
            return True
        time.sleep(0.4)
    return False


def read_token(data_dir: Path, seconds: int = 20) -> str:
    """口令候选：自己的数据目录 → 旧工程目录（客户端模式下数据还在那边）。"""
    candidates = [data_dir / "config.json"] + [s / "config.json" for s in legacy_sources()]
    deadline = time.time() + seconds
    while time.time() < deadline:
        for cfg in candidates:
            try:
                token = (json.loads(cfg.read_text(encoding="utf-8")).get("access_token") or "").strip()
                if token:
                    return token
            except Exception:  # noqa: BLE001
                pass
        time.sleep(0.4)
    return ""


def start_server(svc: Path, data_dir: Path, port: int, https: bool) -> tuple[str, object]:
    """在当前进程里（后台线程）跑 uvicorn，复用 main.py 的 FastAPI 应用。"""
    os.environ["AIVOICE_DATA"] = str(data_dir)
    os.environ["AIVOICE_DESKTOP_DIR"] = str(desktop_dist())
    os.environ.setdefault("PORT", str(port))
    os.chdir(data_dir)  # 任何相对路径都落在数据目录，不会写进程序目录
    if str(svc) not in sys.path:
        sys.path.insert(0, str(svc))

    import main as server_main  # noqa: E402  服务端（与手机端同一份代码）

    server_main.bootstrap_first_run()  # 新数据目录没有 config.json 时生成默认配置与口令
    token = server_main._ensure_access_token()

    ssl_args: dict[str, str] = {}
    if https:
        cert_file, key_file = server_main.ensure_cert(server_main.local_ipv4())
        ssl_args = {"ssl_certfile": str(cert_file), "ssl_keyfile": str(key_file)}
        log(f"[HTTPS] 证书：{cert_file}")

    import uvicorn  # noqa: E402

    config = uvicorn.Config(
        server_main.app,
        host="0.0.0.0",
        port=port,
        log_level="warning",
        access_log=False,
        **ssl_args,
    )
    server = uvicorn.Server(config)
    server.install_signal_handlers = lambda: None  # 不在主线程，不能接管信号
    threading.Thread(target=server.run, name="aivoice-server", daemon=True).start()
    # 固定回源端口（默认 8443，纯 HTTP）：Sakura TCP 隧道「自动 HTTPS」的回源目标，
    # 也是手机在局域网里直连的稳定地址（主端口在 Electron 模式下是随机的）。
    if server_main.tunnel_enabled():
        server_main.start_tunnel_listener()
        log(f"[隧道] 回源监听启动中（端口 {server_main.load_config().get('tunnel_port')}）")
    # 本地 HTTPS 监听（默认 8444）：局域网加密访问（手机装一次本地证书）。
    # 证书 SAN 覆盖局域网 IP 与隧道域名，public_url 改动后几秒内热更新。
    if server_main.https_enabled():
        server_main.start_https_listener()
        log(f"[HTTPS] 本地 HTTPS 监听启动中（端口 {server_main.load_config().get('https_port')}）")
    # 远程通道按期望状态拉起（tunnel_on=true 且 frpc 不在才拉，绝不主动关）
    try:
        server_main.maybe_autostart_tunnel()
    except Exception:
        pass
    log(f"[服务] 已在进程内启动 http{'s' if https else ''}://0.0.0.0:{port}（数据目录 {data_dir}）")
    return token, server


def page_url(port: int, https: bool, token: str) -> str:
    scheme = "https" if https else "http"
    host = "localhost" if https else "127.0.0.1"
    page = "/desktop/"
    # 8080 上是别的服务（没有电脑端页面）就退回手机版界面，保证窗口不会是错误页
    # （用 GET 而不是 HEAD：FastAPI 的路由不自动接 HEAD，会 405）
    try:
        ctx = ssl.create_default_context()
        ctx.check_hostname = False
        ctx.verify_mode = ssl.CERT_NONE
        with urllib.request.urlopen(f"{scheme}://127.0.0.1:{port}{page}", timeout=4, context=ctx) as r:
            r.read(256)
            if r.status != 200:
                page = "/"
    except Exception:  # noqa: BLE001
        page = "/"
    return f"{scheme}://{host}:{port}{page}" + (f"?token={token}" if token else "")


# ---------------------------------------------------------------- 标题栏主题（Win10/11 DWM）
DWMWA_USE_IMMERSIVE_DARK_MODE = 20
DWMWA_CAPTION_COLOR = 35
DWMWA_TEXT_COLOR = 36


def _colorref(rgb: int) -> int:
    """网页色值 0xRRGGBB → COLORREF 0x00BBGGRR"""
    r, g, b = (rgb >> 16) & 0xFF, (rgb >> 8) & 0xFF, rgb & 0xFF
    return r | (g << 8) | (b << 16)


def apply_titlebar_theme(dark: bool, caption_rgb: int = 0x1E1E1E, text_rgb: int = 0xECECEC) -> str:
    """把原生标题栏刷成主题色：Win11 支持精确色；不支持时（Win10）退回深/浅模式。"""
    try:
        import webview as _wv

        native = getattr(_wv.windows[0], "native", None)
        h = getattr(native, "Handle", None)
        if h is None:
            return "no hwnd"
        # pythonnet 的 System.IntPtr：int() 不能直接转，用 ToInt64()
        hwnd = int(h.ToInt64()) if hasattr(h, "ToInt64") else int(str(h))
        if not hwnd:
            return "no hwnd"
        dwm = ctypes.windll.dwmapi

        def set_attr(attr: int, value: int) -> int:
            v = ctypes.c_int(value)
            return dwm.DwmSetWindowAttribute(hwnd, attr, ctypes.byref(v), 4)

        if not dark:
            caption_rgb, text_rgb = 0xFFFFFF, 0x1F1F1F
        ok_caption = set_attr(DWMWA_CAPTION_COLOR, _colorref(caption_rgb))
        ok_text = set_attr(DWMWA_TEXT_COLOR, _colorref(text_rgb))
        if ok_caption != 0 or ok_text != 0:
            set_attr(DWMWA_USE_IMMERSIVE_DARK_MODE, 1 if dark else 0)
            return "immersive " + ("dark" if dark else "light")
        return "caption " + ("dark" if dark else "light")
    except Exception as exc:  # noqa: BLE001
        return f"error {exc}"


class TitlebarBridge:
    """前端主题变化时经 pywebview js_api 调进来，把标题栏刷成同主题。"""

    def set_titlebar(self, dark: bool):
        log("[标题栏] " + apply_titlebar_theme(bool(dark)))

    def pick_folder(self):
        """新建项目用：弹系统原生目录选择框，返回所选路径（取消/失败返回 None）。"""
        try:
            import webview

            win = webview.windows[0] if webview.windows else None
            if not win:
                return None
            r = win.create_file_dialog(webview.FOLDER_DIALOG)
            return r[0] if r else None
        except Exception as e:
            log("[目录选择] 失败：" + str(e))
            return None


# ---------------------------------------------------------------- 窗口
def run_window(url: str, data_dir: Path, debug: bool) -> int:
    try:
        import webview
    except ImportError:
        log("[窗口] 缺少 pywebview，改用系统浏览器打开：")
        log("       " + url)
        import webbrowser

        webbrowser.open(url)
        log("[窗口] 无窗口模式：服务保持运行，关闭本程序即停止。")
        try:
            while True:
                time.sleep(3600)
        except KeyboardInterrupt:
            return 0

    webview.settings["OPEN_EXTERNAL_LINKS_IN_BROWSER"] = True  # 链接用系统浏览器打开，不把窗口导航走
    webview.settings["ALLOW_DOWNLOADS"] = True  # 导出 Markdown / 长图
    webview.settings["IGNORE_SSL_ERRORS"] = url.startswith("https://127") or url.startswith("https://localhost")

    webview.create_window(
        APP_NAME,
        url,
        width=1280,
        height=860,
        min_size=(960, 620),
        background_color="#1e1e1e",
        text_select=True,
        js_api=TitlebarBridge(),  # 前端主题切换时调 set_titlebar，标题栏颜色跟随主题
    )
    try:
        webview.start(
            private_mode=False,  # 记住主题 / 侧栏开合 / 草稿等本地设置
            storage_path=str(data_dir / "webview"),
            debug=debug,
        )
    except Exception as exc:  # noqa: BLE001
        log(f"[窗口] 启动失败：{exc}")
        log("提示：Windows 需要 Edge WebView2 Runtime（Win10/11 一般自带）。")
        log("缺少时到 https://developer.microsoft.com/microsoft-edge/webview2/ 下载 Evergreen Runtime 安装。")
        return 1
    return 0


# ---------------------------------------------------------------- 入口
def parse_args(argv: list[str]) -> argparse.Namespace:
    p = argparse.ArgumentParser(prog=APP_FILE_NAME, description="AI 语音助手 · 电脑端")
    p.add_argument("--port", type=int, default=int(os.environ.get("PORT") or DEFAULT_PORT), help="服务端口（默认 8080）")
    p.add_argument("--data", type=str, default="", help="数据目录（默认 %%APPDATA%%\\AIVoice）")
    p.add_argument("--https", action="store_true", help="服务以 HTTPS 启动（手机局域网直连时麦克风需要）")
    p.add_argument("--no-window", action="store_true", help="只起服务不开窗口（调试用）")
    p.add_argument("--debug", action="store_true", help="窗口开发者工具")
    return p.parse_args(argv)


def main(argv: list[str]) -> int:
    args = parse_args([a for a in argv if not a.startswith("-psn")])
    data_dir = Path(args.data).expanduser() if args.data else default_data_dir()
    setup_logging(data_dir)
    log(f"[路径] 数据目录 {data_dir}")
    log(f"[路径] 资源目录 {BUNDLE_DIR}")

    svc = find_service_dir()
    log(f"[路径] 服务代码 {svc}")

    dist = desktop_dist()
    if not (dist / "index.html").exists():
        log(f"[警告] 没有找到电脑端界面 {dist}，窗口将回退到手机版界面。")

    port = args.port
    copied: list[str] = []
    if service_up(port):
        log(f"[服务] {port} 已有服务在跑（可能是手机端或另一个电脑端实例），直接连接。")
        # 数据此时归那个服务管，不做迁移；等轮到自己起服务时再导入
        token = read_token(data_dir, seconds=2)
        if not token:
            log("[服务] 没有读到访问口令，窗口里需要手动输入一次。")
    else:
        copied = migrate_legacy(data_dir)
        data_dir.mkdir(parents=True, exist_ok=True)
        token, _server = start_server(svc, data_dir, port, args.https)
        if not wait_port(port, 90):
            log(f"[错误] 服务启动超时（{port} 未就绪），请看本日志上方的报错。")
            return 2
        log(f"[鉴权] 访问口令：{token}（手机端首次打开要输入；「手机连接」页扫码可免输）")

    if copied:
        log("[提示] 首次运行已导入旧数据，之后以数据目录为准。")

    if args.no_window:
        log("[模式] 无窗口：服务保持运行，按 Ctrl+C 退出。")
        try:
            while True:
                time.sleep(3600)
        except KeyboardInterrupt:
            return 0

    return run_window(page_url(port, args.https, token), data_dir, args.debug)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
