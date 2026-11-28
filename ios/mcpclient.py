"""MCP (Model Context Protocol) 客户端：把外部工具服务器接入本助手。

支持两种传输：
- stdio：本机子进程，JSON-RPC 按行收发（官方绝大多数 server 都是这种，如文件系统/记忆）；
- http：远程 Streamable HTTP，POST JSON-RPC，兼容纯 JSON 与 SSE 分段响应。

设计要点：
- 每个服务器一个会话，惰性启动（首次用到才连接），进程崩溃后下次调用自动重启；
- stdio 用后台线程读 stdout 推入队列，请求按 id 匹配；阻塞 IO 全部走线程池，
  绝不阻塞 FastAPI 事件循环；
- 每个服务器内请求串行（锁），避免交叉；诊断信息进环形日志，设置页可见；
- 给对话模型的工具名统一为 mcp__<服务器>__<工具>，由 main.run_tool 反查转发。
"""
from __future__ import annotations

import asyncio
import contextlib
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any

import httpx

MCP_PROTO_VERSION = "2025-06-18"
BASE_DIR = Path(__file__).resolve().parent
BUNDLED_NODE = BASE_DIR / "tools" / "node"
CREATE_NO_WINDOW = 0x08000000 if sys.platform == "win32" else 0
MAX_TOOL_NAME = 64  # OpenAI 风格接口对 function name 的长度上限
SCHEMA_MAX_CHARS = 6000  # 单个工具参数 schema 的体积上限，超过就退化为空 schema
TOOLS_BUDGET_CHARS = 40_000  # 塞给模型的 MCP 工具说明总体积上限，防止挤占上下文
TOOLS_LIMIT = 30
# Windows 上两个 npx 同时装包会互相删缓存目录（npm error ENOTEMPTY）：npx 系服务器排队启动
_NPX_SEM = asyncio.Semaphore(1)
_NO_GATE = contextlib.nullcontext()


def _package_bin(pkg_dir: Path) -> str:
    """读包自己的 package.json 找可执行入口（bin 字段），找不到就退而求其次试 dist/index.js。"""
    try:
        manifest = json.loads((pkg_dir / "package.json").read_text(encoding="utf-8"))
    except Exception:
        return ""
    bin_field = manifest.get("bin")
    if isinstance(bin_field, dict):
        short = str(manifest.get("name") or pkg_dir.name).split("/")[-1]
        rel = bin_field.get(short) or bin_field.get(manifest.get("name")) or next(iter(bin_field.values()), "")
    else:
        rel = bin_field or "dist/index.js"
    candidate = pkg_dir / str(rel)
    if rel and candidate.is_file():
        return str(candidate)
    fallback = pkg_dir / "dist" / "index.js"
    return str(fallback) if fallback.is_file() else ""


def _prefer_local_package(command: str, args: list[str]) -> tuple[str, list[str]]:
    """「npx -y 包名 …」且工程 tools/mcp-packages 里已经装了这个包：
    直接用内置 node 跑它的入口，不走 npm（离线可用，也不会和别的 npx 抢缓存目录）。"""
    if os.path.splitext(os.path.basename(command.replace("/", os.sep)))[0].lower() not in ("npx", "npm"):
        return command, list(args)
    rest = list(args)
    pkg = ""
    while rest:
        a = rest.pop(0)
        if a in ("-y", "--yes"):
            continue
        if a in ("-p", "--package"):
            if rest:
                pkg = rest.pop(0)
            continue
        if a.startswith("--package="):
            pkg = a[len("--package="):]
            continue
        if a.startswith("-"):
            continue
        if not pkg:
            pkg = a
            continue
        rest.insert(0, a)
        break
    # 去掉版本号：@scope/name@1.2.3 → @scope/name；name@latest → name
    if pkg.startswith("@") and "/" in pkg:
        scope, tail = pkg[1:].split("/", 1)
        pkg = f"@{scope}/{tail.split('@')[0]}"
    else:
        pkg = pkg.split("@")[0]
    pkg_dir = BUNDLED_NODE.parent / "mcp-packages" / "node_modules" / pkg
    node = BUNDLED_NODE / ("node.exe" if sys.platform == "win32" else "node")
    entry = _package_bin(pkg_dir) if pkg and node.exists() else ""
    if not entry:
        return command, list(args)
    return str(node), [entry, *rest]


class McpError(RuntimeError):
    """MCP 调用/连接失败的统一异常。"""


class McpSessionExpired(McpError):
    """HTTP 传输：服务器说会话已失效（404），重新握手即可恢复。"""


def sanitize_name(s: str) -> str:
    return re.sub(r"[^A-Za-z0-9_-]", "_", str(s))


def tool_fn(server: str, tool: str) -> str:
    """对话模型看到的工具名：mcp__服务器__工具（超长时截断并用哈希保唯一）。"""
    fn = f"mcp__{sanitize_name(server)}__{sanitize_name(tool)}"
    if len(fn) > MAX_TOOL_NAME:
        tag = hashlib.md5(f"{server}/{tool}".encode("utf-8")).hexdigest()[:6]
        fn = fn[: MAX_TOOL_NAME - 7].rstrip("_") + "_" + tag
    return fn


def resolve_command(command: str) -> str:
    """把配置里的启动命令解析成实际可执行文件。

    裸写的 npx / node 优先用工程自带的 tools/node（不依赖系统装没装 Node），
    找不到再退回 PATH；带路径的原样返回；其它裸命令走 PATH 查找。
    """
    cmd = str(command or "").strip()
    if not cmd:
        return ""
    base = os.path.basename(cmd.replace("/", os.sep)).lower()
    stem = os.path.splitext(base)[0]
    if stem in ("npx", "node"):
        if stem == "npx":
            cand = BUNDLED_NODE / ("npx.cmd" if sys.platform == "win32" else "npx")
        else:
            cand = BUNDLED_NODE / ("node.exe" if sys.platform == "win32" else "node")
        if cand.exists():
            return str(cand)
        return shutil.which(cmd) or shutil.which(stem) or cmd
    if os.path.isabs(cmd) or os.sep in cmd or "/" in cmd:
        return cmd
    return shutil.which(cmd) or cmd


def _popen_argv(command: str, args: list[str]) -> list[str] | str:
    """组装 Popen 的 argv。Windows 上 .cmd/.bat 必须经 cmd.exe 转发。"""
    if sys.platform != "win32":
        return [command, *args]
    if command.lower().endswith((".cmd", ".bat")):
        # 用 /s 并整体包一层引号：这样参数里带空格的路径（如允许访问的文件夹）
        # 不会被 cmd 的引号剥离规则吃掉
        inner = subprocess.list2cmdline([command, *args])
        return f'cmd.exe /d /s /c "{inner}"'
    return [command, *args]


def _parse_sse(text: str) -> list[dict[str, Any]]:
    """把 text/event-stream 正文解析成 JSON 消息列表（忽略注释/事件名/重连提示行）。"""
    out: list[dict[str, Any]] = []
    data: list[str] = []

    def flush() -> None:
        if not data:
            return
        payload = "\n".join(data).strip()
        data.clear()
        if not payload or payload == "[DONE]":
            return
        try:
            obj = json.loads(payload)
        except Exception:
            return
        if isinstance(obj, dict):
            out.append(obj)
        elif isinstance(obj, list):
            out.extend(x for x in obj if isinstance(x, dict))

    for line in text.splitlines():
        if line.startswith("data:"):
            data.append(line[5:].lstrip())
        elif line == "":
            flush()
        # event:/id:/retry:/冒号注释：本客户端用不上，跳过
    flush()
    return out


class BaseMcpServer:
    """两种传输的公共部分：状态机、日志、锁、结果归一化。"""

    def __init__(self, cfg: dict[str, Any]) -> None:
        self.cfg = cfg
        self.name = str(cfg.get("name") or "").strip()
        self.status = "stopped"  # stopped | starting | running | error
        self.error = ""
        self.tools: list[dict[str, Any]] = []
        self.proto = MCP_PROTO_VERSION
        self._log: list[str] = []
        self._lock = asyncio.Lock()
        self._next_id = 1
        self._stale = False  # 服务器通知过 tools/list_changed，下次顺手重拉工具列表

    def enabled(self) -> bool:
        v = self.cfg.get("enabled")
        return True if not isinstance(v, bool) else v

    def alive(self) -> bool:
        """底层连接是否还活着（HTTP 传输没有进程，视为一直活着）。"""
        return True

    def is_npx(self) -> bool:
        base = os.path.basename(str(self.cfg.get("command") or "").replace("/", os.sep)).lower()
        return os.path.splitext(base)[0] in ("npx", "npm")

    def _gate(self):
        """npx 系服务器要排队启动，其余不设限。"""
        return _NPX_SEM if self.is_npx() else _NO_GATE

    def note(self, msg: str) -> None:
        self._log.append(f"{time.strftime('%H:%M:%S')} {msg}")
        del self._log[:-20]

    def log_tail(self) -> list[str]:
        return list(self._log)

    def stderr_tail(self) -> list[str]:
        return []

    def describe(self) -> str:
        return ""

    def stop_sync(self) -> None:
        """同步停掉底层进程（配置变更时用；HTTP 传输无进程，无操作）。"""
        self.status = "stopped"
        proc = getattr(self, "proc", None)
        if proc is not None and proc.poll() is None:
            try:
                proc.kill()
            except Exception:
                pass

    def _norm_result(self, result: Any, tool: str) -> dict[str, Any]:
        """把 MCP tools/call 的 result 归一化成 {content:[{type:text|image,...}], isError}。"""
        if not isinstance(result, dict):
            return {"content": [], "isError": False}
        content: list[dict[str, Any]] = []
        for c in result.get("content") or []:
            if not isinstance(c, dict):
                continue
            t = c.get("type")
            if t == "text":
                content.append({"type": "text", "text": str(c.get("text") or "")})
            elif t == "image":
                b64 = c.get("data")
                mime = c.get("mimeType") or "image/png"
                if b64:
                    content.append({"type": "image", "url": f"data:{mime};base64,{b64}"})
            elif t == "resource":
                res = c.get("resource") or {}
                if isinstance(res, dict) and res.get("text"):
                    content.append({"type": "text", "text": str(res["text"])[:8000]})
            elif t == "resource_link":
                uri = str(c.get("uri") or "")
                if uri:
                    content.append({"type": "text", "text": f"[资源] {c.get('name') or uri} — {uri}"})
        # 新协议的服务器可能只给 structuredContent：没有文本时把结构化结果转成 JSON 文本
        if not any(x["type"] == "text" for x in content) and result.get("structuredContent") is not None:
            try:
                content.append({"type": "text", "text": json.dumps(result["structuredContent"], ensure_ascii=False)[:8000]})
            except Exception:
                pass
        return {"content": content, "isError": bool(result.get("isError"))}

    def _next(self) -> int:
        rid = self._next_id
        self._next_id += 1
        return rid

    async def _list_tools(self) -> None:
        """tools/list 支持分页（nextCursor），翻到底为止。"""
        tools: list[dict[str, Any]] = []
        cursor = ""
        for _ in range(20):
            params = {"cursor": cursor} if cursor else {}
            res = await self._rpc("tools/list", params, timeout=40)
            tools.extend(t for t in (res.get("tools") or []) if isinstance(t, dict))
            cursor = str(res.get("nextCursor") or "")
            if not cursor:
                break
        # 描述太长会白白占上下文，截到 500 字
        for t in tools:
            if isinstance(t.get("description"), str) and len(t["description"]) > 500:
                t["description"] = t["description"][:500] + "…"
        self.tools = tools

    async def _ensure_locked(self) -> None:
        raise NotImplementedError

    async def ensure(self) -> None:
        async with self._gate():
            async with self._lock:
                await self._ensure_locked()

    async def restart(self) -> None:
        """强制重连：停掉旧会话再重新握手（设置页「重连」按钮用）。"""
        async with self._gate():
            async with self._lock:
                self.stop_sync()
                await self._ensure_locked()


class StdioMcpServer(BaseMcpServer):
    """本机子进程传输：按 JSON-RPC 行协议与 MCP 服务器对话。"""

    def __init__(self, cfg: dict[str, Any]) -> None:
        super().__init__(cfg)
        self.proc: subprocess.Popen | None = None
        self._queue: asyncio.Queue | None = None
        self._loop: asyncio.AbstractEventLoop | None = None
        self._stderr: list[str] = []
        self._write_lock = threading.Lock()

    def stderr_tail(self) -> list[str]:
        return list(self._stderr)

    def alive(self) -> bool:
        return self.proc is not None and self.proc.poll() is None

    def describe(self) -> str:
        cmd = resolve_command(str(self.cfg.get("command") or ""))
        args = [str(a) for a in (self.cfg.get("args") or [])]
        return " ".join([os.path.basename(cmd) or cmd, *args])

    def _write_line(self, line: str) -> None:
        proc = self.proc
        if proc is None or proc.stdin is None:
            raise McpError("服务器进程未启动")
        try:
            with self._write_lock:
                # 二进制管道 + 自己编码：Windows 上 text 模式会把 \n 写成 \r\n，这里统一成 \n
                proc.stdin.write((line + "\n").encode("utf-8"))
                proc.stdin.flush()
        except Exception as exc:
            raise McpError(f"写入失败（服务器进程可能已退出）：{exc}") from None

    def _reply_server(self, obj: dict[str, Any]) -> None:
        """服务器反过来请求客户端（ping / roots / sampling…）：ping 回空，其它回「不支持」。"""
        rid = obj.get("id")
        method = str(obj.get("method") or "")
        if method == "ping":
            resp: dict[str, Any] = {"jsonrpc": "2.0", "id": rid, "result": {}}
        else:
            resp = {"jsonrpc": "2.0", "id": rid, "error": {"code": -32601, "message": f"client does not support {method}"}}
        try:
            self._write_line(json.dumps(resp, ensure_ascii=False))
        except Exception:
            pass

    def _reap_old(self) -> None:
        """拉起新进程前，把上一个进程彻底收掉（杀、等退出、关管道），避免新旧两套读线程打架。"""
        old = self.proc
        if old is None:
            return
        try:
            if old.poll() is None:
                old.kill()
            old.wait(timeout=5)
        except Exception:
            pass
        for pipe in (old.stdin, old.stdout, old.stderr):
            try:
                pipe.close()
            except Exception:
                pass

    def _spawn(self) -> None:
        command = resolve_command(str(self.cfg.get("command") or ""))
        if not command:
            raise McpError("没有配置启动命令")
        if not (Path(command).exists() or shutil.which(command)):
            raise McpError(f"找不到程序：{command}")
        args = [str(a) for a in (self.cfg.get("args") or [])]
        command, args = _prefer_local_package(command, args)
        env = dict(os.environ)
        env.setdefault("PYTHONUTF8", "1")  # Python 系服务器在中文 Windows 上按 GBK 输出会乱码
        env.update({str(k): str(v) for k, v in (self.cfg.get("env") or {}).items()})
        self._reap_old()
        self.proc = subprocess.Popen(
            _popen_argv(command, args),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=env,
            creationflags=CREATE_NO_WINDOW,
        )
        self._stderr = []
        self.note(f"已拉起进程：{self.describe()}")
        proc = self.proc
        # 读线程只认自己这一次的管道和队列：重连时旧线程收尾不会把「进程已退出」投进新会话的队列
        queue, loop = self._queue, self._loop

        def err_reader() -> None:
            try:
                for line in proc.stderr:
                    self._stderr.append(line.decode("utf-8", "replace").rstrip()[:200])
                    del self._stderr[:-8]
            except Exception:
                pass

        def out_reader() -> None:
            noisy = 0
            try:
                for raw in proc.stdout:
                    line = raw.decode("utf-8", "replace").strip()
                    if not line:
                        continue
                    try:
                        obj = json.loads(line)
                    except Exception:
                        # 服务器往 stdout 打了非协议内容：只记前几条，免得刷屏
                        noisy += 1
                        if noisy <= 3:
                            self.note(f"非 JSON 输出：{line[:80]}")
                        continue
                    if not isinstance(obj, dict):
                        continue
                    if "method" in obj:
                        if "id" in obj:
                            self._reply_server(obj)
                        elif obj["method"] == "notifications/tools/list_changed":
                            self._stale = True
                        continue  # 通知不进响应队列
                    if queue is not None and loop is not None and not loop.is_closed():
                        loop.call_soon_threadsafe(queue.put_nowait, obj)
            except Exception as exc:
                self.note(f"读取线程结束：{exc}")
            finally:
                if queue is not None and loop is not None and not loop.is_closed():
                    loop.call_soon_threadsafe(queue.put_nowait, {"__proc_exit__": True})

        threading.Thread(target=err_reader, daemon=True).start()
        threading.Thread(target=out_reader, daemon=True).start()

    async def _send(self, obj: dict[str, Any]) -> None:
        await asyncio.to_thread(self._write_line, json.dumps(obj, ensure_ascii=False))

    async def _recv(self, want_id: int, timeout: float) -> Any:
        assert self._queue is not None
        deadline = time.monotonic() + timeout
        while True:
            left = deadline - time.monotonic()
            if left <= 0:
                raise McpError("等待服务器响应超时")
            try:
                obj = await asyncio.wait_for(self._queue.get(), timeout=left)
            except asyncio.TimeoutError:
                raise McpError("等待服务器响应超时") from None
            if obj.get("__proc_exit__"):
                code = self.proc.poll() if self.proc else "?"
                tail = " | ".join(self._stderr[-2:])
                raise McpError(f"服务器进程已退出（code={code}）{(' ' + tail) if tail else ''}")
            if obj.get("id") == want_id:
                if "error" in obj:
                    raise McpError(str(obj["error"])[:250])
                return obj.get("result") or {}
            # 其它响应/通知：丢弃（本服务器的请求是串行的）

    async def _rpc(self, method: str, params: dict[str, Any] | None = None, timeout: float = 30.0) -> Any:
        rid = self._next()
        obj: dict[str, Any] = {"jsonrpc": "2.0", "id": rid, "method": method}
        if params is not None:
            obj["params"] = params
        await self._send(obj)
        return await self._recv(rid, timeout)

    async def _ensure_locked(self) -> None:
        alive = self.proc is not None and self.proc.poll() is None
        if self.status == "running" and alive:
            if self._stale:
                self._stale = False
                try:
                    await self._list_tools()
                    self.note(f"工具列表已更新，{len(self.tools)} 个工具")
                except Exception as exc:  # noqa: BLE001
                    self.note(f"重拉工具列表失败：{exc}")
            return
        self.status = "starting"
        self.error = ""
        try:
            self.stop_sync()
            self._loop = asyncio.get_running_loop()
            self._queue = asyncio.Queue()
            await asyncio.to_thread(self._spawn)
            init = await self._rpc(
                "initialize",
                {
                    "protocolVersion": MCP_PROTO_VERSION,
                    "capabilities": {},
                    "clientInfo": {"name": "aivoice", "version": "1.0"},
                },
                timeout=40,
            )
            self.proto = str(init.get("protocolVersion") or MCP_PROTO_VERSION)
            await self._send({"jsonrpc": "2.0", "method": "notifications/initialized"})
            await self._list_tools()
            self.status = "running"
            self.note(f"已启动，{len(self.tools)} 个工具")
        except Exception as exc:  # noqa: BLE001
            self.stop_sync()
            self.status = "error"
            self.error = str(exc)[:300]
            raise McpError(f"{self.name} 启动失败: {self.error}") from None

    async def call(self, tool: str, arguments: dict[str, Any], timeout: float = 120.0) -> dict[str, Any]:
        async with self._gate():
            async with self._lock:
                await self._ensure_locked()
                result = await self._rpc("tools/call", {"name": tool, "arguments": arguments or {}}, timeout=timeout)
        return self._norm_result(result, tool)


class HttpMcpServer(BaseMcpServer):
    """远程 Streamable HTTP 传输：POST JSON-RPC，接受 JSON 或 SSE 响应。"""

    def __init__(self, cfg: dict[str, Any]) -> None:
        super().__init__(cfg)
        self.url = str(cfg.get("url") or "").strip()
        self.headers = {str(k): str(v) for k, v in (cfg.get("headers") or {}).items()}
        self.session_id = ""

    def describe(self) -> str:
        return self.url

    def stop_sync(self) -> None:
        super().stop_sync()
        self.session_id = ""  # 重连必须换新会话

    def _post(self, obj: dict[str, Any], timeout: float) -> tuple[int, Any, str]:
        headers = {"Accept": "application/json, text/event-stream", "Content-Type": "application/json", **self.headers}
        if self.session_id:
            headers["Mcp-Session-Id"] = self.session_id
        headers["MCP-Protocol-Version"] = self.proto
        r = httpx.post(self.url, json=obj, headers=headers, timeout=timeout)
        sid = r.headers.get("mcp-session-id")
        if r.status_code < 400 and sid:
            self.session_id = sid
        if r.status_code >= 400:
            return r.status_code, None, r.text[:200]
        if r.status_code in (202, 204) or not r.text.strip():
            return r.status_code, {}, ""
        if "text/event-stream" in r.headers.get("content-type", ""):
            return r.status_code, _parse_sse(r.text), ""
        try:
            return r.status_code, r.json(), ""
        except Exception:
            return r.status_code, None, r.text[:200]

    async def _rpc(self, method: str, params: dict[str, Any] | None = None, timeout: float = 30.0) -> Any:
        rid = self._next()
        obj: dict[str, Any] = {"jsonrpc": "2.0", "id": rid, "method": method}
        if params is not None:
            obj["params"] = params
        status, res, raw = await asyncio.to_thread(self._post, obj, timeout)
        if status in (202, 204):
            return {}
        if status >= 400:
            # 规范约定：会话失效时服务器回 404，重新握手即可
            if status == 404 and self.session_id:
                raise McpSessionExpired("会话已失效")
            raise McpError(f"HTTP {status}: {raw[:150]}")
        msgs = res if isinstance(res, list) else [res] if isinstance(res, dict) else []
        # SSE 流里可能夹着通知，优先取 id 匹配的那条
        hit = next((m for m in msgs if m.get("id") == rid), None)
        if hit is None:
            responses = [m for m in msgs if "id" in m and "method" not in m]
            if len(responses) == 1:
                hit = responses[0]
        if hit is None:
            if not msgs:
                raise McpError("服务器没有返回内容")
            raise McpError("服务器响应里没有对应的 JSON-RPC 结果")
        if "error" in hit:
            raise McpError(str(hit["error"])[:250])
        return hit.get("result") or {}

    async def _ensure_locked(self) -> None:
        if self.status == "running":
            if self._stale:
                self._stale = False
                try:
                    await self._list_tools()
                except Exception as exc:  # noqa: BLE001
                    self.note(f"重拉工具列表失败：{exc}")
            return
        self.status = "starting"
        self.error = ""
        try:
            init = await self._rpc(
                "initialize",
                {
                    "protocolVersion": MCP_PROTO_VERSION,
                    "capabilities": {},
                    "clientInfo": {"name": "aivoice", "version": "1.0"},
                },
                timeout=40,
            )
            self.proto = str(init.get("protocolVersion") or MCP_PROTO_VERSION)
            # initialized 是通知（不带 id），服务器不回复
            await asyncio.to_thread(self._post, {"jsonrpc": "2.0", "method": "notifications/initialized"}, 20)
            await self._list_tools()
            self.status = "running"
            self.note(f"已连接，{len(self.tools)} 个工具")
        except Exception as exc:  # noqa: BLE001
            self.session_id = ""
            self.status = "error"
            self.error = str(exc)[:300]
            raise McpError(f"{self.name} 连接失败: {self.error}") from None

    async def call(self, tool: str, arguments: dict[str, Any], timeout: float = 120.0) -> dict[str, Any]:
        async with self._lock:
            await self._ensure_locked()
            try:
                result = await self._rpc("tools/call", {"name": tool, "arguments": arguments or {}}, timeout=timeout)
            except McpSessionExpired:
                # 长连接会话过期：重新握手一次再重试
                self.note("会话已失效，重新握手")
                self.status = "stopped"
                self.session_id = ""
                await self._ensure_locked()
                result = await self._rpc("tools/call", {"name": tool, "arguments": arguments or {}}, timeout=timeout)
        return self._norm_result(result, tool)


class McpManager:
    """所有 MCP 服务器的管理器：按 config 的 mcp_servers 配置增删启停。"""

    def __init__(self) -> None:
        self.servers: dict[str, BaseMcpServer] = {}
        self._chat_map: dict[str, tuple[str, str]] = {}

    @staticmethod
    def _def_key(d: dict[str, Any]) -> str:
        return json.dumps({k: d.get(k) for k in ("command", "args", "env", "url", "headers")}, sort_keys=True, ensure_ascii=False)

    def configure(self, cfg: dict[str, Any]) -> None:
        """按最新配置对齐管理器：定义没变的实例保留（连接复用），变了/删了的停掉。"""
        defs: dict[str, dict[str, Any]] = {}
        for d in cfg.get("mcp_servers") or []:
            if isinstance(d, dict) and str(d.get("name") or "").strip():
                defs[str(d["name"]).strip()] = d
        for name, srv in list(self.servers.items()):
            d = defs.get(name)
            if d is None or self._def_key(d) != self._def_key(srv.cfg):
                srv.stop_sync()
                del self.servers[name]
                continue
            # 同名同定义：只刷新配置对象，这样「启用/停用」开关改了立刻生效
            was = srv.enabled()
            srv.cfg = d
            if was and not srv.enabled():
                srv.stop_sync()  # 关掉就把进程收掉，下次开启再惰性启动
                srv.note("已停用")
        for name, d in defs.items():
            if name not in self.servers:
                self.servers[name] = HttpMcpServer(d) if d.get("url") else StdioMcpServer(d)

    def get(self, name: str) -> BaseMcpServer | None:
        return self.servers.get(str(name).strip())

    async def ensure(self, name: str) -> None:
        s = self.get(name)
        if s is None:
            raise McpError(f"MCP 服务器 {name} 不存在")
        if not s.enabled():
            raise McpError(f"MCP 服务器 {name} 已停用")
        await s.ensure()

    async def call(self, name: str, tool: str, arguments: dict[str, Any], timeout: float = 120.0) -> dict[str, Any]:
        s = self.get(name)
        if s is None:
            raise McpError(f"MCP 服务器 {name} 不存在")
        if not s.enabled():
            raise McpError(f"MCP 服务器 {name} 已停用")
        return await s.call(tool, arguments, timeout=timeout)

    async def status_all(self) -> list[BaseMcpServer]:
        """返回全部服务器；对启用的并发做一次 ensure（惰性启动/重连）。"""
        async def _one(s: BaseMcpServer) -> None:
            if s.enabled():
                try:
                    await s.ensure()
                except Exception:
                    pass  # 状态/错误已记录在实例上

        await asyncio.gather(*(_one(s) for s in self.servers.values()), return_exceptions=True)
        return list(self.servers.values())

    def chat_tools(self, limit: int = TOOLS_LIMIT) -> list[dict[str, Any]]:
        """给对话模型追加的 MCP 工具清单（只用已在运行的服务器，绝不在聊天路径里启动进程）。"""
        rows: list[tuple[str, str, str, dict[str, Any]]] = []
        seen: set[str] = set()
        used = 0
        for s in self.servers.values():
            if s.status != "running" or not s.enabled():
                continue
            for t in s.tools or []:
                tname = str(t.get("name") or "").strip()
                if not tname:
                    continue
                fn = tool_fn(s.name, tname)
                if fn in seen:
                    continue
                seen.add(fn)
                desc = str(t.get("description") or "")[:300] or f"{s.name} 的 {tname} 工具"
                schema = t.get("inputSchema") if isinstance(t.get("inputSchema"), dict) else {"type": "object", "properties": {}}
                if len(json.dumps(schema, ensure_ascii=False)) > SCHEMA_MAX_CHARS:
                    schema = {"type": "object", "properties": {}}
                item = {"type": "function", "function": {"name": fn, "description": desc, "parameters": schema}}
                size = len(desc) + len(json.dumps(schema, ensure_ascii=False))
                if used + size > TOOLS_BUDGET_CHARS and rows:
                    s.note(f"工具 {tname} 因说明过长未提供给模型")
                    continue
                used += size
                rows.append((fn, s.name, tname, item))
                if len(rows) >= limit:
                    break
            if len(rows) >= limit:
                break
        self._chat_map = {fn: (sn, tn) for fn, sn, tn, _ in rows}
        return [item for *_, item in rows]

    def resolve_chat_tool(self, fname: str) -> tuple[str, str] | None:
        """mcp__服务器__工具 名字反查真实 (server, tool)。"""
        return self._chat_map.get(fname)
