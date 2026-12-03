"""轻量 LSP 客户端（stdio JSON-RPC）——给工作区工具提供语义级定义跳转 / 找引用 / 诊断。

设计要点：
- 每种语言一个长连接 server 进程，按 (工作区路径, 语言) 缓存复用；空闲 5 分钟自动关闭。
- 只实现需要的 5 个方法：initialize / initialized / didOpen / definition / references，
  诊断靠 textDocument/publishDiagnostics 通知被动收集（pyright/ts 都会在 didOpen 后推）。
- 全部异步 + 超时保护；server 拉起失败 / 超时 / 崩溃时返回 None，调用方降级到 grep/symbols，
  绝不让 LSP 问题挡住用户干活。
- 语言服务器优先用工程内已装（node_modules/.bin、Python 环境），否则 npx 惰性拉起（有缓存）。
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path, PureWindowsPath
from typing import Any

BASE_DIR = Path(__file__).resolve().parent

# 语言 → server 启动命令。环境变量 {root} 换成工作区路径。
# 优先 PATH 里已装的；node 系用 npx -y（首次联网装，之后走 npm 缓存）。
# 项目内打包的 pyright 入口（随 exe 分发，换电脑离线可用）
_BUNDLED_LSP = BASE_DIR / "tools" / "lsp-packages" / "node_modules" / "pyright"

SERVERS: dict[str, list[list[str]]] = {
    "python": [
        ["pyright-langserver", "--stdio"],
        ["pylsp"],
        # -p 指定包但不执行它的默认 bin，后面明写 langserver 入口
        ["npx", "-y", "-p", "pyright@1.1.390", "pyright-langserver", "--stdio"],
    ],
    "typescript": [
        ["typescript-language-server", "--stdio"],
        ["npx", "-y", "typescript-language-server@5.0.3", "--stdio"],
    ],
    "javascript": [
        ["typescript-language-server", "--stdio"],
        ["npx", "-y", "typescript-language-server@5.0.3", "--stdio"],
    ],
    "go": [["gopls"]],
    "rust": [["rust-analyzer"]],
}

EXT_LANG: dict[str, str] = {
    ".py": "python", ".pyi": "python",
    ".ts": "typescript", ".tsx": "typescript",
    ".js": "javascript", ".jsx": "javascript", ".mjs": "javascript", ".cjs": "javascript",
    ".go": "go", ".rs": "rust",
}
LANG_ID = {"python": "python", "typescript": "typescript", "javascript": "javascript", "go": "go", "rust": "rust"}

IDLE_TTL = 300  # 5 分钟空闲回收


def lang_of(path: str) -> str:
    return EXT_LANG.get(Path(path).suffix.lower(), "")


def to_uri(path: str | Path) -> str:
    p = Path(path)
    try:
        return p.resolve().as_uri()
    except Exception:
        return "file:///" + str(p).replace("\\", "/").lstrip("/")


def from_uri(uri: str) -> str:
    from urllib.parse import unquote
    if not uri.startswith("file:"):
        return uri
    # 先 unquote：Windows 盘符常被编码成 c%3A，必须在匹配 /C:/ 之前解码
    raw = unquote(uri[5:])
    if raw.startswith("///"):
        raw = raw[2:]  # 留一个 /，下面按 /C:/ 处理
    if re.match(r"^/[A-Za-z]:[/\\]", raw):
        raw = raw[1:]
    return str(Path(raw))


class LspServer:
    """一个语言服务器进程 + JSON-RPC 通信。"""

    def __init__(self, root: Path, lang: str, cmd: list[str]):
        self.root = root
        self.lang = lang
        self.cmd = cmd
        self.proc: subprocess.Popen | None = None
        self._id = 0
        self._pending: dict[int, asyncio.Future] = {}
        self._diagnostics: dict[str, list[dict[str, Any]]] = {}
        self._lock = asyncio.Lock()
        self._reader_task: asyncio.Task | None = None
        self._last_used = time.time()
        self._failed = False

    async def start(self) -> bool:
        if self.proc and self.proc.poll() is None and not self._failed:
            return True
        if self._failed:
            return False
        try:
            flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
            self.proc = subprocess.Popen(
                popen_argv(self.cmd),
                cwd=str(self.root),
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                creationflags=flags,
                bufsize=0,
            )
            self._reader_task = asyncio.create_task(self._read_loop())
            init = await self.request(
                "initialize",
                {
                    "processId": os.getpid(),
                    "rootUri": to_uri(self.root),
                    "capabilities": {"textDocument": {"publishDiagnostics": {"relatedInformation": False}}},
                    "workspaceFolders": [{"uri": to_uri(self.root), "name": self.root.name}],
                },
                timeout=20.0,
            )
            if init is None:
                await self.stop()
                return False
            await self.notify("initialized", {})
            return True
        except Exception as exc:  # noqa: BLE001
            print(f"[LSP] 启动失败 {self.lang}: {type(exc).__name__}: {exc}", flush=True)
            self._failed = True
            await self.stop()
            return False

    async def _read_loop(self) -> None:
        """读 Content-Length 帧，分发 response / notification。"""
        proc = self.proc
        if not proc or not proc.stdout:
            return
        loop = asyncio.get_running_loop()
        while True:
            try:
                line = await loop.run_in_executor(None, proc.stdout.readline)
                if not line:
                    break
                if not line.lower().startswith(b"content-length:"):
                    continue
                length = int(line.split(b":", 1)[1].strip())
                # 读到空行
                await loop.run_in_executor(None, proc.stdout.readline)
                data = await loop.run_in_executor(None, proc.stdout.read, length)
                if not data:
                    break
                msg = json.loads(data.decode("utf-8", errors="replace"))
            except Exception:
                break
            mid = msg.get("id")
            if mid is not None and isinstance(mid, int):
                fut = self._pending.pop(mid, None)
                if fut and not fut.done():
                    fut.set_result(msg)
                continue
            method = str(msg.get("method") or "")
            params = msg.get("params") or {}
            if method == "textDocument/publishDiagnostics":
                self._diagnostics[str(params.get("uri") or "")] = list(params.get("diagnostics") or [])

    async def request(self, method: str, params: dict[str, Any], timeout: float = 15.0) -> Any:
        if not self.proc or not self.proc.stdin or self.proc.poll() is not None:
            return None
        self._last_used = time.time()
        async with self._lock:
            self._id += 1
            mid = self._id
            payload = json.dumps({"jsonrpc": "2.0", "id": mid, "method": method, "params": params}, ensure_ascii=False)
            raw = f"Content-Length: {len(payload.encode('utf-8'))}\r\n\r\n{payload}".encode("utf-8")
            fut = asyncio.get_running_loop().create_future()
            self._pending[mid] = fut
            try:
                self.proc.stdin.write(raw)
                await asyncio.get_running_loop().run_in_executor(None, self.proc.stdin.flush)
            except Exception:
                self._pending.pop(mid, None)
                return None
        try:
            msg = await asyncio.wait_for(fut, timeout=timeout)
        except asyncio.TimeoutError:
            self._pending.pop(mid, None)
            return None
        if msg.get("error"):
            print(f"[LSP] {method} 错误: {str(msg.get('error'))[:200]}", flush=True)
            return None
        return msg.get("result")  # definition/references 返回 list，diagnostics 走通知

    async def notify(self, method: str, params: dict[str, Any]) -> None:
        if not self.proc or not self.proc.stdin or self.proc.poll() is not None:
            return
        payload = json.dumps({"jsonrpc": "2.0", "method": method, "params": params}, ensure_ascii=False)
        raw = f"Content-Length: {len(payload.encode('utf-8'))}\r\n\r\n{payload}".encode("utf-8")
        try:
            self.proc.stdin.write(raw)
            await asyncio.get_running_loop().run_in_executor(None, self.proc.stdin.flush)
        except Exception:
            pass

    async def open_file(self, abs_path: Path) -> None:
        uri = to_uri(abs_path)
        try:
            text = abs_path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            text = ""
        await self.notify("textDocument/didOpen", {
            "textDocument": {"uri": uri, "languageId": LANG_ID.get(self.lang, "plaintext"), "version": 1, "text": text}
        })
        # 给 server 一点时间推诊断（pyright 通常 <100ms）
        await asyncio.sleep(0.35)

    def diagnostics(self, abs_path: Path) -> list[dict[str, Any]]:
        self._last_used = time.time()
        return self._diagnostics.get(to_uri(abs_path), [])

    async def stop(self) -> None:
        for fut in self._pending.values():
            if not fut.done():
                fut.cancel()
        self._pending.clear()
        if self._reader_task:
            self._reader_task.cancel()
            self._reader_task = None
        proc = self.proc
        self.proc = None
        if proc and proc.poll() is None:
            try:
                await self.notify("shutdown", {})
            except Exception:
                pass
            try:
                proc.terminate()
                await asyncio.sleep(0.1)
                if proc.poll() is None:
                    proc.kill()
            except Exception:
                pass

    def idle(self) -> bool:
        return time.time() - self._last_used > IDLE_TTL


class LspManager:
    """按 (工作区, 语言) 复用 server；自动选命令；失败记录避免反复重试。"""

    def __init__(self):
        self._servers: dict[tuple[str, str], LspServer] = {}
        self._dead: set[tuple[str, str]] = set()
        self._lock = asyncio.Lock()

    async def get(self, root: Path, lang: str) -> LspServer | None:
        key = (str(root.resolve()), lang)
        if key in self._dead:
            return None
        async with self._lock:
            srv = self._servers.get(key)
            if srv and srv.idle():
                await srv.stop()
                srv = None
            if srv is None:
                cmd = self._pick_cmd(lang)
                if not cmd:
                    self._dead.add(key)
                    return None
                srv = LspServer(root, lang, cmd)
                self._servers[key] = srv
        if await srv.start():
            return srv
        self._dead.add(key)
        self._servers.pop(key, None)
        return None

    def _pick_cmd(self, lang: str) -> list[str] | None:
        # 优先用打包内的 pyright（换电脑离线可用）
        if lang == "python":
            bundled = bundled_pyright_cmd("langserver")
            if bundled:
                return bundled
        candidates = SERVERS.get(lang) or []
        for cmd in candidates:
            exe = cmd[0]
            resolved = resolve_exe(exe)
            if resolved:
                return [resolved, *cmd[1:]]
        return None

    async def cleanup(self) -> None:
        async with self._lock:
            for srv in list(self._servers.values()):
                await srv.stop()
            self._servers.clear()


def resolve_exe(name: str) -> str | None:
    """解析可执行文件：工程自带 tools/node → 系统 PATH → 常见安装位置。
    环境变量 AIVOICE_NODE 可指定 node 路径（Electron 壳把 process.execPath 传进来）。"""
    import shutil
    if name in ("npx", "node"):
        stem = "npx.cmd" if (name == "npx" and sys.platform == "win32") else ("node.exe" if sys.platform == "win32" else name)
        bundled = BASE_DIR / "tools" / "node" / stem
        if bundled.exists():
            return str(bundled)
        # Electron 壳传进来的 node（process.execPath 本身就是 node 二进制）
        env_node = os.environ.get("AIVOICE_NODE", "").strip()
        if env_node and Path(env_node).exists():
            return env_node
        if name == "node" and env_node:
            return env_node
    found = shutil.which(name)
    if found:
        return found
    if name == "npx" and sys.platform == "win32":
        for cand in (shutil.which("npx.cmd"),):
            if cand:
                return cand
    return None


def bundled_pyright_cmd(entry: str) -> list[str] | None:
    """用打包内的 node + pyright 启动 langserver / CLI；没有打包 node 时返回 None。"""
    node = resolve_exe("node")
    if not node:
        return None
    if entry == "langserver":
        script = _BUNDLED_LSP / "langserver.index.js"
    else:
        script = _BUNDLED_LSP / "index.js"
    if not script.exists():
        return None
    return [node, str(script), "--stdio"] if entry == "langserver" else [node, str(script)]


def popen_argv(cmd: list[str]) -> list[str] | str:
    """Windows 上 .cmd/.bat 必须经 cmd.exe 转发，否则 Popen 直接 OSError。"""
    if sys.platform != "win32":
        return cmd
    if cmd[0].lower().endswith((".cmd", ".bat")):
        inner = subprocess.list2cmdline(cmd)
        return ["cmd.exe", "/s", "/c", inner]
    return cmd


_lsp = LspManager()


# ---------------------------------------------------------------- 高层查询（给 main.py 用）

def _locations(result: Any) -> list[dict[str, Any]]:
    """definition/references 结果归一化 → [{path, line, character}]。"""
    if not isinstance(result, (dict, list)):
        return []
    items = result if isinstance(result, list) else [result]
    out: list[dict[str, Any]] = []
    seen: set[tuple[str, int, int]] = set()
    for it in items:
        if not isinstance(it, dict):
            continue
        uri = str(it.get("uri") or "")
        rng = it.get("range") or {}
        start = rng.get("start") or {}
        try:
            line = int(start.get("line", -1))
            char = int(start.get("character", 0))
        except (TypeError, ValueError):
            continue
        if line < 0:
            continue
        path = from_uri(uri)
        k = (path, line, char)
        if k in seen:
            continue
        seen.add(k)
        out.append({"path": path, "line": line + 1, "character": char + 1})
    return out


async def definition(root: Path, rel_path: str, line: int, character: int) -> dict[str, Any] | None:
    """跳定义。line/character 是 1-based（模型按编辑器行号给）。"""
    lang = lang_of(rel_path)
    if not lang:
        return None
    srv = await _lsp.get(root, lang)
    if not srv:
        return None
    target = (root / rel_path).resolve()
    if not target.is_file():
        return None
    await srv.open_file(target)
    uri = to_uri(target)
    result = await srv.request("textDocument/definition", {
        "textDocument": {"uri": uri},
        "position": {"line": max(0, line - 1), "character": max(0, character - 1)},
    })
    if result is None:
        return None
    locs = _locations(result)
    return {"locations": locs, "server": srv.cmd[0]} if locs else None


async def references(root: Path, rel_path: str, line: int, character: int, include_declaration: bool = False) -> dict[str, Any] | None:
    lang = lang_of(rel_path)
    if not lang:
        return None
    srv = await _lsp.get(root, lang)
    if not srv:
        return None
    target = (root / rel_path).resolve()
    if not target.is_file():
        return None
    await srv.open_file(target)
    uri = to_uri(target)
    result = await srv.request("textDocument/references", {
        "textDocument": {"uri": uri},
        "position": {"line": max(0, line - 1), "character": max(0, character - 1)},
        "context": {"includeDeclaration": bool(include_declaration)},
    })
    if result is None:
        return None
    locs = _locations(result)
    return {"locations": locs, "server": srv.cmd[0]} if locs else None


async def diagnostics(root: Path, rel_path: str) -> dict[str, Any] | None:
    """编译/类型诊断。Python 用 pyright CLI（比 LSP 通知可靠，LSP 只用于跳转/引用）。
    其它语言走 LSP 的 publishDiagnostics 通知。"""
    lang = lang_of(rel_path)
    if not lang:
        return None
    target = (root / rel_path).resolve()
    if not target.is_file():
        return None

    if lang == "python":
        bundled = bundled_pyright_cmd("cli")
        if bundled:
            cmd = popen_argv([*bundled, "--outputjson", str(target)])
        else:
            npx = resolve_exe("npx")
            if not npx:
                return None
            cmd = popen_argv([npx, "-y", "-p", "pyright@1.1.390", "pyright", "--outputjson", str(target)])
        try:
            flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
            proc = await asyncio.get_running_loop().run_in_executor(
                None, lambda: subprocess.run(cmd, cwd=str(root), capture_output=True, timeout=60, creationflags=flags)
            )
            data = json.loads((proc.stdout or b"").decode("utf-8", errors="replace"))
            out = []
            for d in (data.get("generalDiagnostics") or []):
                if not isinstance(d, dict):
                    continue
                rng = d.get("range") or {}
                start = rng.get("start") or {}
                try:
                    line = int(start.get("line", 0)) + 1
                    col = int(start.get("character", 0)) + 1
                except (TypeError, ValueError):
                    line, col = 1, 1
                sev = str(d.get("severity") or "warning").lower()
                out.append({
                    "severity": 1 if sev == "error" else 2,
                    "message": str(d.get("message") or "")[:600],
                    "line": line, "character": col,
                    "code": str((d.get("rule") or d.get("code") or ""))[:80],
                })
            return {"diagnostics": out, "server": "pyright"}
        except Exception as exc:  # noqa: BLE001
            print(f"[LSP] pyright 诊断失败: {type(exc).__name__}: {exc}", flush=True)
            return None

    srv = await _lsp.get(root, lang)
    if not srv:
        return None
    await srv.open_file(target)
    items = srv.diagnostics(target)
    out = []
    for d in items:
        if not isinstance(d, dict):
            continue
        rng = d.get("range") or {}
        start = rng.get("start") or {}
        try:
            line = int(start.get("line", 0)) + 1
            col = int(start.get("character", 0)) + 1
        except (TypeError, ValueError):
            line, col = 1, 1
        out.append({
            "severity": int(d.get("severity") or 3),
            "message": str(d.get("message") or "")[:600],
            "line": line, "character": col,
            "code": str(d.get("code") or "")[:80],
        })
    return {"diagnostics": out, "server": srv.cmd[0]}
