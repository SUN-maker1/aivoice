"""SCODE Harness —— 借鉴 DeepSeek Harness / Claude Code 的轻量运行时基础设施。

刻意不引入 Cordis 那套插件内核：这里只做四件能落地的事：
  1. 进度外化：完整进度写文件，system prompt 只留一行摘要（上下文纪律）
  2. 工具瀑布：pre_tool 可改参/否决，post_tool 可替换结果
  3. Subagent 角色白名单：三种角色 + 默认禁递归
  4. Prompt cache 稳定前缀：易变内容走 append_volatile，不改历史 system
"""
from __future__ import annotations

import json
import os
import re
import time
from pathlib import Path
from typing import Any

BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = Path(os.environ.get("AIVOICE_DATA", "").strip() or BASE_DIR)
PROGRESS_DIR = DATA_DIR / "progress_state"

# ---------------------------------------------------------------- 进度容器

def progress_path(conv_id: str) -> Path:
    safe = re.sub(r"[^A-Za-z0-9_-]", "_", str(conv_id))[:64] or "unknown"
    return PROGRESS_DIR / f"{safe}.md"


def progress_write(conv_id: str, snap: dict[str, Any], goal: dict[str, Any] | None = None) -> str:
    """把完整进度外化到 md 文件；返回文件路径。失败静默，不影响主流程。"""
    if not conv_id:
        return ""
    lines = [f"# 会话进度 {conv_id}", "", f"更新时间：{time.strftime('%Y-%m-%d %H:%M:%S')}", ""]
    if goal:
        lines += [
            "## 自主目标",
            f"- 目标：{goal.get('goal', '')}",
            f"- 达成标准：{goal.get('criteria') or '由模型判断'}",
            f"- 进度：{goal.get('rounds', 0)}/{goal.get('max', 25)}（{goal.get('state', '')}）",
            "",
        ]
    plan = snap.get("plan") if isinstance(snap, dict) else None
    if isinstance(plan, dict):
        lines += ["## 计划", f"- 标题：{plan.get('title', '')}", f"- 状态：{plan.get('status', '')}"]
        lines += [f"  {i}. {s}" for i, s in enumerate(plan.get("steps") or [], 1)]
        lines.append("")
    todo = (snap.get("todo") or []) if isinstance(snap, dict) else []
    if todo:
        done = sum(1 for t in todo if isinstance(t, dict) and t.get("done"))
        lines += ["## 任务清单", f"- 完成：{done}/{len(todo)}"]
        lines += [f"  [{'x' if isinstance(t, dict) and t.get('done') else ' '}] {t.get('text', '')}" for t in todo if isinstance(t, dict)]
        lines.append("")
    notes = (snap.get("notes") or []) if isinstance(snap, dict) else []
    if notes:
        lines += ["## 动作记录"] + [f"- {n}" for n in notes[-40:]] + [""]
    if isinstance(snap, dict) and snap.get("pending_verify"):
        lines += ["## 待验证", "- 上次改了文件但还没跑验证，继续时优先补一次编译/测试", ""]
    last = (snap.get("last_text") or "") if isinstance(snap, dict) else ""
    if last:
        lines += ["## 上次回答结尾", str(last)[-800:], ""]
    try:
        PROGRESS_DIR.mkdir(parents=True, exist_ok=True)
        path = progress_path(conv_id)
        path.write_text("\n".join(lines), encoding="utf-8")
        return str(path)
    except Exception:
        return ""


def progress_digest(snap: dict[str, Any] | None, goal: dict[str, Any] | None = None, conv_id: str = "") -> str:
    """只回传 2~4 行摘要；完整内容让模型按需用文件工具读。"""
    if not snap and not goal:
        return ""
    out: list[str] = []
    if goal and goal.get("state") == "running":
        out.append(f"目标：{str(goal.get('goal', ''))[:80]}（{goal.get('rounds', 0)}/{goal.get('max', 25)}）")
    if isinstance(snap, dict):
        todo = snap.get("todo") or []
        if todo:
            done = sum(1 for t in todo if isinstance(t, dict) and t.get("done"))
            out.append(f"任务清单：{done}/{len(todo)} 项完成")
        plan = snap.get("plan")
        if isinstance(plan, dict):
            out.append(f"计划「{str(plan.get('title', ''))[:30]}」：{plan.get('status', '')} · {len(plan.get('steps') or [])} 步")
        if snap.get("pending_verify"):
            out.append("⚠ 有未验证的改动")
    if not out:
        return ""
    conv_id = str(conv_id or (snap.get("conv_id") if isinstance(snap, dict) else "") or "")
    path = progress_path(conv_id) if conv_id else ""
    tail = f"完整进度已落盘到 {path}（供审计/恢复）" if path else "完整进度已落盘"
    return "【进度快照】" + "；".join(out) + "。" + tail


# ---------------------------------------------------------------- Prompt cache

def append_volatile(messages: list[dict[str, Any]], text: str) -> None:
    """易变内容插到最后一条用户消息之前，作为独立 system 消息。

    不改写已有 system 消息，保证旧 prompt 是新 prompt 的精确前缀（prompt cache 命中的硬条件）。
    """
    if not text or not messages:
        return
    pos = len(messages) - 1 if (messages[-1].get("role") == "user") else len(messages)
    messages.insert(pos, {"role": "system", "content": text})


# ---------------------------------------------------------------- Subagent 角色

_READ_TOOLS = {
    "ws_read_file", "ws_list_dir", "ws_grep", "ws_glob",
    "ws_verify", "ws_tool_search", "ws_usage",
}
_WRITE_TOOLS = {"ws_write_file", "ws_edit_file"}
# git 能 commit / checkout，属于有副作用的写操作：只读角色不能拿
_SIDE_EFFECT_TOOLS = {"ws_git"}

AGENT_ROLES: dict[str, dict[str, Any]] = {
    "coder": {
        "desc": "实现者：可读写工作区文件，按权限档放行写入。",
        "write": True,
        "rules": "你是实现者。先读再改，改完必须跑验证并汇报改动文件与验证结果。",
    },
    "explore": {
        "desc": "调研员：只读，不改任何文件。",
        "write": False,
        "rules": "你是调研员。用 ws_grep/ws_glob 定位、ws_read_file 分段读关键处，汇报要短并引用文件行号。",
    },
    "plan": {
        "desc": "规划员：只读，产出可执行的实施步骤。",
        "write": False,
        "rules": "你是规划员。按「改哪个文件 / 做什么 / 怎么验证」列步骤，标风险与取舍，不要直接写代码。",
    },
    "review": {
        "desc": "审阅员：只读，专找 bug 与回归。",
        "write": False,
        "rules": "你是审阅员。只读，按严重程度汇报 bug/边界/回归，不改文件。",
    },
}
# 派活/发消息不能嵌套：子代理永远不能再派子代理（dsh / Kimi Code 同款约束）
AGENT_FORBIDDEN = {"ws_team", "ws_send", "ws_agent"}


def role_tools(role: str, perm: str = "ask") -> list[str]:
    """按角色 + 工作区权限返回工具白名单；顺序稳定，便于 prompt cache。"""
    spec = AGENT_ROLES.get(role) or AGENT_ROLES["coder"]
    tools = sorted(_READ_TOOLS)
    if spec["write"] and perm in ("full", "auto"):
        tools += sorted(_WRITE_TOOLS | _SIDE_EFFECT_TOOLS)
    return tools


def role_is_readonly(role: str) -> bool:
    """角色是否恒只读（explore / plan / review）；未知角色按 coder 处理。"""
    spec = AGENT_ROLES.get(role) or AGENT_ROLES["coder"]
    return not spec["write"]


def role_rules(role: str) -> str:
    spec = AGENT_ROLES.get(role) or AGENT_ROLES["coder"]
    return f"【角色：{role}】{spec['desc']}\n{spec['rules']}"


def normalize_role(role: str) -> str:
    r = str(role or "").strip().lower()
    return r if r in AGENT_ROLES else "coder"


