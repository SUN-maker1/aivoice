"""技能自动沉淀：从工具调用序列里识别重复工作流，生成可复用的技能草稿。

设计原则：
- 只「建议」，绝不自动保存——避免把一次性操作固化成垃圾技能。
- 重复阈值保守（同一模式 ≥3 次），宁可漏报不误报。
- 生成的草稿是「提示词文本 + 元数据」，用户采纳时走现有 /api/skills 保存。

模式识别思路：
把一次会话的工具调用序列压成「指纹」——连续同类调用合并，去掉具体参数
（路径/内容每次都不同），只留工具名序列。例如：
  read_file, grep, read_file, edit_file, run_command  → R,G,R,E,C
把相邻重复的同类合并后 → R,G,R,E,C（R 出现两次但被 G 隔开，保留）
再滑动窗口取长度 3~6 的子序列，统计跨会话出现次数。

出现 ≥3 次的子序列 → 生成技能草稿，标题由工具名映射成中文动作。
"""
from __future__ import annotations

from collections import Counter, defaultdict
from typing import Any

# 工具名 → 中文动作（用于生成可读的技能标题/描述）
_ACTION_CN = {
    "ws_read_file": "读文件",
    "ws_grep": "搜索",
    "ws_glob": "找文件",
    "ws_list_dir": "列目录",
    "ws_write_file": "写文件",
    "ws_edit_file": "改文件",
    "ws_replace_in_files": "批量替换",
    "ws_run_command": "执行命令",
    "ws_git": "Git 操作",
    "ws_verify": "验证",
    "ws_diagnostics": "诊断",
    "ws_toolchain": "查工具链",
    "ws_symbols": "查符号",
    "ws_definition": "跳定义",
    "ws_references": "找引用",
    "ws_preview": "预览页面",
    "ws_browser": "操作预览",
    "plan_search": "联网检索",
}
# 只统计「有信息量」的工具，纯展示/控制类工具忽略
_SKIP = {"ask_choice", "todo_write", "show_widget", "ws_usage", "ws_notify", "ws_tool_search", "ws_agents"}

MIN_REPEAT = 3
WIN_MIN, WIN_MAX = 3, 6


class SequenceTracker:
    """跨会话累计工具序列模式的追踪器（进程内）。"""

    def __init__(self) -> None:
        self.patterns: Counter[tuple[str, ...]] = Counter()
        self.sessions: dict[str, list[str]] = defaultdict(list)
        self.suggested: set[tuple[str, ...]] = set()

    def record(self, conv_id: str, tool_names: list[str]) -> None:
        """记录一次会话结束时的工具序列。"""
        seq = [n for n in tool_names if n not in _SKIP]
        if len(seq) < WIN_MIN:
            return
        self.sessions[conv_id] = seq
        # 滑动窗口统计（每个会话内同一模式只记一次，避免单会话刷屏）
        seen: set[tuple[str, ...]] = set()
        for size in range(WIN_MIN, min(WIN_MAX, len(seq)) + 1):
            for i in range(len(seq) - size + 1):
                win = tuple(seq[i : i + size])
                # 模式里全是同一种工具没意义（比如连续读 10 个文件）
                if len(set(win)) < 2:
                    continue
                seen.add(win)
        for w in seen:
            self.patterns[w] += 1

    def pop_suggestion(self) -> dict[str, Any] | None:
        """取一个达到阈值、且还没建议过的模式，生成草稿。没有则返回 None。"""
        # 优先长模式（信息量更大），再按出现次数；这样采纳 4 步后其子系列会被抑制
        ranked = sorted(self.patterns.items(), key=lambda kv: (-len(kv[0]), -kv[1]))
        for pat, count in ranked:
            if count < MIN_REPEAT or pat in self.suggested:
                continue
            self.suggested.add(pat)
            # 同源子序列也标记为已建议：4 步模式被采纳后，它的 3 步子串
            # 不该再单独弹一次（内容高度重叠，用户会觉得烦）
            for size in range(WIN_MIN, len(pat)):
                for i in range(len(pat) - size + 1):
                    self.suggested.add(tuple(pat[i : i + size]))
            actions = [_ACTION_CN.get(n, n) for n in pat]
            title = "→".join(dict.fromkeys(actions))[:40]
            desc = f"检测到这套操作在 {count} 次任务里重复出现，可保存为一键复用的技能"
            body = (
                f"# {title}\n\n"
                f"当用户要求类似任务时，按以下顺序操作：\n\n"
                + "\n".join(f"{i}. {a}（{n}）" for i, (a, n) in enumerate(zip(actions, pat), 1))
                + "\n\n注意：路径和具体内容按当次任务替换，不要照搬历史参数。"
            )
            return {
                "pattern": list(pat),
                "count": count,
                "name": title,
                "desc": desc[:120],
                "content": body,
            }
        return None
