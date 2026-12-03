"""MCP 配置增强：作用域（user/project）+ 项目目录 .mcp.json 自动发现 + 配置校验。

借鉴 Claude Code 的 local/project/user 三级作用域。本项目简化为两级：
- user：config.json 里的 mcp_servers，跨工作区生效
- project：工作区根目录 .mcp.json（也兼容 .aivoice/mcp.json），只在绑定该工作区时注入

项目配置只是"发现"，不会偷偷改用户的全局配置；前端能看到来源、启用/停用（停用记录在 config 的 mcp_disabled 里）。
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any


def discover_project_mcp(ws_path: str) -> list[dict[str, Any]]:
    """扫描工作区的 .mcp.json / .aivoice/mcp.json，返回带 scope=project 的服务器定义。"""
    base = Path(ws_path)
    if not base.is_dir():
        return []
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    for rel in (".mcp.json", ".aivoice/mcp.json"):
        f = base / rel
        if not f.is_file():
            continue
        try:
            obj = json.loads(f.read_text(encoding="utf-8", errors="replace"))
        except (ValueError, OSError):
            continue
        servers: dict[str, Any] = {}
        if isinstance(obj, dict):
            for key in ("mcpServers", "mcp-servers", "mcp_servers", "servers"):
                if isinstance(obj.get(key), dict):
                    servers = obj[key]
                    break
        elif isinstance(obj, list):
            servers = {str(d.get("name") or i): d for i, d in enumerate(obj) if isinstance(d, dict)}
        for name, d in servers.items():
            if not isinstance(d, dict):
                continue
            safe = sanitize_name(str(name))
            if not safe or safe in seen:
                continue
            entry: dict[str, Any] = {"name": safe, "scope": "project", "source": rel}
            url = str(d.get("url") or d.get("serverUrl") or d.get("server_url") or "").strip()
            if url:
                entry["url"] = url
                h = d.get("headers") if isinstance(d.get("headers"), dict) else {}
                entry["headers"] = {str(k): str(v) for k, v in h.items()}
            else:
                cmd = str(d.get("command") or "").strip()
                if not cmd:
                    continue
                entry["command"] = cmd
                entry["args"] = [str(a) for a in (d.get("args") or []) if isinstance(a, (str, int, float))]
                env = d.get("env") if isinstance(d.get("env"), dict) else {}
                entry["env"] = {str(k): str(v) for k, v in env.items()}
            seen.add(safe)
            out.append(entry)
    return out


def sanitize_name(name: str) -> str:
    s = re.sub(r"[^A-Za-z0-9_-]", "_", (name or "").strip())[:32]
    return s


def merge_mcp(user_servers: list[dict[str, Any]], project_servers: list[dict[str, Any]],
              disabled: list[str] | None = None) -> list[dict[str, Any]]:
    """合并：project 同名覆盖 user；被禁用的标记 enabled=False。"""
    disabled = set(disabled or [])
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    for s in project_servers:
        name = str(s.get("name") or "")
        if not name or name in seen:
            continue
        seen.add(name)
        out.append({**s, "enabled": name not in disabled})
    for s in user_servers or []:
        if not isinstance(s, dict):
            continue
        name = str(s.get("name") or "")
        if not name or name in seen:
            continue
        seen.add(name)
        out.append({**s, "scope": s.get("scope") or "user", "source": s.get("source") or "config.json",
                    "enabled": s.get("enabled", True) is True and name not in disabled})
    return out


def validate_entry(entry: dict[str, Any]) -> tuple[bool, str]:
    """校验一条 MCP 定义，返回 (ok, error)。"""
    name = str(entry.get("name") or "").strip()
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,32}", name):
        return False, "名字只能用字母、数字、-、_，长度 1~32"
    url = str(entry.get("url") or "").strip()
    if url and not re.match(r"^https?://", url):
        return False, "URL 必须是 http:// 或 https:// 开头"
    if not url:
        cmd = str(entry.get("command") or "").strip()
        if not cmd:
            return False, "需要 command（stdio）或 url（http）"
        args = entry.get("args") or []
        if not isinstance(args, list):
            return False, "args 必须是数组"
        if len(args) > 100:
            return False, "args 太多（最多 100 项）"
    env = entry.get("env") or {}
    if not isinstance(env, dict):
        return False, "env 必须是对象"
    return True, ""
