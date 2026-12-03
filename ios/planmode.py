"""Plan mode（计划模式）：复杂任务先只读探索 → 出计划 → 用户批准 → 再执行。

借鉴 Claude Code 的 plan mode。实现要点：
- 触发：用户消息以 /plan 开头，或含"先规划/别动手/先给方案"等意图，或主动调 ws_plan 工具。
- 只读约束：plan 模式下 system prompt 注入硬约束，模型只能用只读工具；写工具调用会被服务端拦截。
- 计划提交：模型调 ws_plan 提交步骤清单 → 服务端写入会话快照 + 弹确认卡等用户批准。
  批准后在消息里注入"用户已批准计划，继续执行"，解除只读约束。
- 状态存 sessions.db 的 agent_snapshots 里（plan 字段），重启不丢。

不引入新的前端组件：复用现有的确认卡（confirm）+ 消息时间线（label）+ 会话快照。
"""

from __future__ import annotations

import json
import time
from typing import Any

READ_ONLY_TOOLS = {
    "ws_list_dir", "ws_read_file", "ws_grep", "ws_glob", "ws_symbols",
    "ws_definition", "ws_references", "ws_diagnostics", "ws_git",
    "web_search", "read_url", "search_knowledge", "ws_agent", "ws_agents",
    "todo_write", "use_skill", "ask_choice", "ws_task_output",
}

PLAN_SYSTEM = """
【计划模式 · 当前生效】
你现在处于 **计划模式**：只做只读探索，绝对不能修改任何文件、不能跑写命令、不能提交 git。
你可以用 ws_read_file / ws_grep / ws_glob / ws_symbols / ws_definition / ws_references / ws_diagnostics 摸清工程，
但任何写操作（ws_write_file / ws_edit_file / ws_replace_in_files / ws_run_command / ws_git commit）都会被系统拦截。

工作流程：
1. 用只读工具把工程摸清楚——相关文件在哪、函数怎么调、有哪些引用、构建测试怎么跑。
2. 想清楚后，调用 ws_plan 工具提交完整计划（steps 数组，每步一句话，按执行顺序）。
3. 提交后系统会弹确认卡让用户批准。用户批准前，不要输出"我改好了"之类的话，也不要尝试动手。
4. 用户批准后，你会收到"计划已批准"，那时才解除约束，按计划逐步执行。

计划要具体：写清每个步骤改哪个文件、做什么、怎么验证。不要写"然后优化一下"这种空话。

注意：如果用户这条消息和当前计划无关（换了新话题），不要硬按旧计划走，也不要反复提交同一份计划——
一句话确认「要不要先执行/丢掉上面那份计划」，然后按用户的新要求重新规划。用户说「退出计划」即可恢复可写。
"""


def plan_system_prompt() -> str:
    return PLAN_SYSTEM


def is_plan_intent(text: str) -> bool:
    """判断用户是否要求进入计划模式。"""
    s = (text or "").strip()
    if s.lower().startswith("/plan"):
        return True
    import re
    return bool(re.search(r"(先(给|出|列)?(个)?计划|先规划|别(急着)?动手|先别改|只(给|出)方案|先分析再|先看看再决定)", s))


def strip_plan_prefix(text: str) -> str:
    s = (text or "").strip()
    if s.lower().startswith("/plan"):
        return s[5:].strip()
    return s


def plan_from_snapshot(snap: dict[str, Any] | None) -> dict[str, Any] | None:
    if not snap:
        return None
    p = snap.get("plan")
    return p if isinstance(p, dict) else None


def is_waiting_approval(snap: dict[str, Any] | None) -> bool:
    p = plan_from_snapshot(snap)
    return bool(p and p.get("status") == "waiting")


def build_plan(steps: list[str], title: str = "") -> dict[str, Any]:
    return {
        "title": (title or "实施计划").strip()[:80],
        "steps": [str(s).strip()[:300] for s in steps if str(s).strip()][:30],
        "status": "waiting",
        "ts": time.time(),
    }


def plan_approved_text(plan: dict[str, Any]) -> str:
    steps = "\n".join(f"{i}. {s}" for i, s in enumerate(plan.get("steps") or [], 1))
    return (
        "【计划已批准】用户批准了你的计划，现在解除只读约束，按计划逐步执行：\n"
        + steps
        + "\n\n执行时遵守原有纪律：先读后改、小步验证、阶段提交。全部完成后给出「改了什么 + 怎么验证 + 结果」。"
    )


def plan_rejected_text(plan: dict[str, Any]) -> str:
    return (
        "【计划未批准】用户否决了这份计划。先简短问清楚他想要什么方向，"
        "不要自作主张按原计划动手，也不要反复提交同一份计划。"
    )
