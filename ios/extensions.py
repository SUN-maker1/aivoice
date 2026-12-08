"""扩展点：Hooks（工具前后钩子）与自定义斜杠命令。

设计目标：让用户"自己加东西让助手变强"——
- Hook：在工具调用前/后跑一段自己的脚本（格式化、lint、记日志、拦截危险操作…），
  通过环境变量拿到 JSON 上下文，pre hook 还能返回 block 拦下这次工具调用。
- 斜杠命令：把常用提示词存成 /review、/explain 这种，聊天时一键触发完整工作流。

配置都存在 config.json 的 hooks / commands 数组里，和 skills / mcp_servers 同一套风格。
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import time
from typing import Any

# ---------------------------------------------------------------- Hooks

HOOK_EVENTS = (
    "pre_tool", "post_tool", "permission_request", "permission_denied",
    "user_prompt_submit", "session_start", "stop", "stop_failure",
    "pre_compact", "post_compact", "subagent_start", "subagent_stop",
    "notification", "task_completed", "config_change",
)


def norm_hooks(cfg: dict[str, Any]) -> list[dict[str, Any]]:
    out = cfg.get("hooks")
    if not isinstance(out, list):
        out = []
        cfg["hooks"] = out
    return [h for h in out if isinstance(h, dict)]


def save_hook(cfg: dict[str, Any], body: dict[str, Any], hid: str = "") -> tuple[bool, str, str]:
    """新增/更新一个 hook。返回 (ok, id, error)。"""
    name = str(body.get("name") or "").strip()[:40]
    event = str(body.get("event") or "pre_tool").strip()
    matcher = str(body.get("matcher") or "*").strip()[:100] or "*"
    command = str(body.get("command") or "").strip()
    if not name:
        return False, "", "钩子名称不能为空"
    if event not in HOOK_EVENTS:
        return False, "", f"事件必须是 {', '.join(HOOK_EVENTS)}"
    if not command:
        return False, "", "命令不能为空"
    try:
        timeout = max(1, min(int(body.get("timeout") or 10), 60))
    except (TypeError, ValueError):
        timeout = 10
    enabled = body.get("enabled") if isinstance(body.get("enabled"), bool) else True
    hooks = norm_hooks(cfg)
    if hid:
        target = next((h for h in hooks if h.get("id") == hid), None)
        if target is None:
            return False, "", "钩子不存在"
        target.update({"name": name, "event": event, "matcher": matcher, "command": command,
                       "timeout": timeout, "enabled": enabled, "ts": int(time.time())})
    else:
        hid = "hk" + str(int(time.time() * 1000))[-10:]
        hooks.append({"id": hid, "name": name, "event": event, "matcher": matcher,
                      "command": command, "timeout": timeout, "enabled": enabled, "ts": int(time.time())})
        cfg["hooks"] = hooks
    return True, hid, ""


def _match(matcher: str, name: str) -> bool:
    m = (matcher or "*").strip()
    if m in ("*", ""):
        return True
    if m.startswith("mcp__"):
        return name.startswith(m)
    # 逗号分隔多个工具名 / 通配符
    for part in m.split(","):
        p = part.strip()
        if p and (p == name or p.replace("*", "") and __import__("fnmatch").fnmatch(name, p)):
            return True
    return False


def run_hooks(cfg: dict[str, Any], event: str, tool_name: str, context: dict[str, Any]) -> dict[str, Any]:
    """跑匹配 event/tool 的钩子（瀑布式，借鉴 DeepSeek Harness）。

    pre_tool：stdout JSON 可给 {"block":true,"reason":"..."} 拦下，或 {"args":{...}} 改参数；
    post_tool：可给 {"replace":{...}} 替换工具结果字段（for_model / summary / ok 等）。
    脚本从环境变量 AIVOICE_HOOK 拿到 JSON 上下文；所有 hooks 都记录 log，失败不抛异常、不阻断主流程。
    """
    out: dict[str, Any] = {"block": False, "reason": "", "logs": [], "args": {}, "replace": {}}
    hooks = [h for h in norm_hooks(cfg)
             if h.get("enabled") is True and h.get("event") == event and _match(str(h.get("matcher") or "*"), tool_name)]
    if not hooks:
        return out
    env = dict(os.environ)
    env["AIVOICE_HOOK"] = json.dumps({"event": event, "tool": tool_name, **context}, ensure_ascii=False)[:20000]
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    for h in hooks:
        label = str(h.get("name") or h.get("id") or "hook")
        try:
            timeout = max(1, min(int(h.get("timeout") or 10), 60))
        except (TypeError, ValueError):
            timeout = 10
        try:
            proc = subprocess.run(
                str(h.get("command") or ""),
                shell=True,
                capture_output=True,
                timeout=timeout,
                env=env,
                creationflags=flags,
            )
            stdout = (proc.stdout or b"").decode("utf-8", errors="replace")
            stderr = (proc.stderr or b"").decode("utf-8", errors="replace")
            msg = (stdout or stderr).strip()[:800]
            out["logs"].append({"name": label, "ok": proc.returncode == 0, "output": msg})
            if event in ("pre_tool", "post_tool", "permission_request", "user_prompt_submit", "stop") and proc.returncode == 0 and msg.startswith("{"):
                try:
                    j = json.loads(msg)
                    if isinstance(j, dict):
                        if j.get("block") is True:
                            out["block"] = True
                            out["reason"] = str(j.get("reason") or "钩子拦截了这次调用")[:500]
                        # 改参：只允许覆盖现有键，避免钩子塞进工具不认识的参数
                        if event == "pre_tool" and isinstance(j.get("args"), dict):
                            for k, v in j["args"].items():
                                if str(k) in (context.get("args") or {}):
                                    out["args"][str(k)] = v
                        # 替换结果：只放行这几个展示/给模型看的字段
                        if event == "post_tool" and isinstance(j.get("replace"), dict):
                            for k in ("summary", "for_model", "ok", "label"):
                                if k in j["replace"]:
                                    out["replace"][k] = j["replace"][k]
                except (ValueError, TypeError):
                    pass
        except subprocess.TimeoutExpired:
            out["logs"].append({"name": label, "ok": False, "output": f"超时（{timeout}s）"})
        except Exception as exc:  # noqa: BLE001
            out["logs"].append({"name": label, "ok": False, "output": f"{type(exc).__name__}: {exc}"[:300]})
    return out


# ---------------------------------------------------------------- 斜杠命令

def norm_commands(cfg: dict[str, Any]) -> list[dict[str, Any]]:
    out = cfg.get("commands")
    if not isinstance(out, list):
        out = []
        cfg["commands"] = out
    return [c for c in out if isinstance(c, dict)]


def save_command(cfg: dict[str, Any], body: dict[str, Any], cid: str = "") -> tuple[bool, str, str]:
    name = str(body.get("name") or "").strip().lstrip("/").lower()[:32]
    content = str(body.get("content") or "").strip()
    if not re.fullmatch(r"[\w\u4e00-\u9fa5-]+", name or ""):
        return False, "", "命令名只能用字母、数字、下划线、中文和连字符"
    if not content:
        return False, "", "命令内容不能为空"
    desc = str(body.get("desc") or "").strip()[:120]
    enabled = body.get("enabled") if isinstance(body.get("enabled"), bool) else True
    cmds = norm_commands(cfg)
    if cid:
        target = next((c for c in cmds if c.get("id") == cid), None)
        if target is None:
            return False, "", "命令不存在"
        target.update({"name": name, "desc": desc, "content": content[:10000], "enabled": enabled, "ts": int(time.time())})
    else:
        if any(c.get("name") == name for c in cmds):
            return False, "", "同名命令已存在"
        cid = "cmd" + str(int(time.time() * 1000))[-10:]
        cmds.append({"id": cid, "name": name, "desc": desc, "content": content[:10000],
                     "enabled": enabled, "ts": int(time.time())})
        cfg["commands"] = cmds
    return True, cid, ""


def expand_command(cfg: dict[str, Any], text: str) -> tuple[str, str]:
    """把 '/name 参数' 展开成预定义提示词。返回 (展开后的文本, 命令名)；没匹配就原样返回。

    模板占位：$ARGUMENTS 全部参数，$1/$2 第 n 个参数（按空白切）。
    """
    s = (text or "").strip()
    if not s.startswith("/"):
        return text, ""
    parts = s.split(None, 1)
    name = parts[0][1:].strip().lower()
    args = parts[1].strip() if len(parts) > 1 else ""
    if not name:
        return text, ""
    cmd = next((c for c in norm_commands(cfg)
                if c.get("enabled") is True and str(c.get("name") or "").lower() == name), None)
    if not cmd:
        return text, ""
    argv = args.split()
    template = str(cmd.get("content") or "")
    out = template.replace("$ARGUMENTS", args)
    for i, v in enumerate(argv[:20], 1):
        out = out.replace(f"${i}", v)
    return out, name
