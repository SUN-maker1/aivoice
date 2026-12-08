"""Prompt 缓存自适应：让稳定的系统提示/工具定义命中运营商缓存。

背景
----
两类协议，缓存机制不同：
1. Anthropic 原生 /v1/messages（或经 OpenAI 兼容中转暴露 cache_control 字段）：
   必须在 content block 上显式打 `cache_control: {"type":"ephemeral"}` 才会缓存。
2. OpenAI 兼容（DeepSeek / Kimi / 智谱 / 讯飞 / 多数中转站）：
   服务端自动对「稳定前缀」做哈希缓存，客户端无需发任何标记；
   乱发 cache_control 反而可能被严格实现的网关判 400。

本模块因此做「自适应」：
- 只在检测到确实支持显式缓存的端点时打断点；
- 其余情况只做「前缀稳定化」的加固（把已知易变字段从 system 前缀里挪走的能力由
  main.py 负责，这里提供校验/报告函数，便于自检）。

设计原则：任何一步失败都静默降级为「不打标记」，绝不因为缓存优化让对话本身失败。
"""
from __future__ import annotations

import json
import re
from typing import Any

# 明确支持 Anthropic 风格 cache_control 的端点特征。
# 注意：这里只认「原生 anthropic 域名」或「URL 里显式带 anthropic 字样」的中转，
# 普通 OpenAI 兼容端点一律不打标记（靠服务端自动缓存）。
_EXPLICIT_CACHE_HOSTS = (
    "api.anthropic.com",
    "anthropic",
)
# 一些 OpenAI 兼容网关也支持把 cache_control 透传给上游，但需要在模型名/端点里能看出来。
_EXPLICIT_CACHE_MODEL_HINT = ("claude-", "anthropic/")


def use_explicit_cache(base_url: str, model: str = "") -> bool:
    """端点/模型是否需要显式 cache_control 标记。判断保守，宁可不用也不误发。"""
    low = (base_url or "").lower()
    mlow = (model or "").lower()
    if any(h in low for h in _EXPLICIT_CACHE_HOSTS):
        return True
    if any(h in mlow for h in _EXPLICIT_CACHE_MODEL_HINT) and "anthropic" in low:
        return True
    return False


def apply_cache_control(
    messages: list[dict[str, Any]],
    tools: list[dict[str, Any]] | None = None,
    *,
    ttl: str = "",
) -> dict[str, Any]:
    """给消息与工具打缓存断点，返回统计信息。原地修改 messages/tools。

    Anthropic 约定：
    - system 的 content 从字符串转成 [{"type":"text","text":...,"cache_control":...}]
    - 最后一个工具上加 cache_control，把整段 tools 纳入缓存
    - 最多 4 个断点；这里只用 2 个（system + tools），够用且最稳

    返回 {"applied": bool, "breakpoints": int, "system_chars": int}
    """
    info: dict[str, Any] = {"applied": False, "breakpoints": 0, "system_chars": 0}
    if not messages:
        return info

    # 默认只发最通用的 {"type":"ephemeral"}（Anthropic 默认 5 分钟），
    # ttl 扩展字段只有显式传入才带——部分网关不认 ttl 会 400。
    cc: dict[str, str] = {"type": "ephemeral"}
    if ttl:
        cc["ttl"] = ttl

    # 1) system 消息断点
    sys_msg = messages[0] if messages[0].get("role") == "system" else None
    if sys_msg is not None:
        content = sys_msg.get("content")
        if isinstance(content, str):
            info["system_chars"] = len(content)
            sys_msg["content"] = [
                {"type": "text", "text": content, "cache_control": dict(cc)}
            ]
            info["breakpoints"] += 1
            info["applied"] = True
        elif isinstance(content, list) and content:
            # 已是 block 数组：只给最后一个 block 打断点，避免多处断点
            info["system_chars"] = sum(len(str(b.get("text") or "")) for b in content if isinstance(b, dict))
            last = next((b for b in reversed(content) if isinstance(b, dict)), None)
            if last is not None and "cache_control" not in last:
                last["cache_control"] = dict(cc)
                info["breakpoints"] += 1
                info["applied"] = True

    # 2) 工具清单断点（打在最后一个工具上 = 整段纳入缓存）
    if tools:
        last_tool = tools[-1] if isinstance(tools[-1], dict) else None
        if last_tool is not None and "cache_control" not in last_tool:
            last_tool["cache_control"] = dict(cc)
            info["breakpoints"] += 1
            info["applied"] = True

    return info


def stable_prefix_report(messages: list[dict[str, Any]]) -> dict[str, Any]:
    """检查系统前缀里是否混进了明显的易变内容（会击穿自动缓存）。

    返回一个报告，供自检/日志用；不修改消息。检测项都是「一看就是易变」的模式：
    - 秒/毫秒级时间戳
    - uuid / 随机 hex
    - 「第 N 轮」「耗时 Ns」这类进度字样
    """
    if not messages or messages[0].get("role") != "system":
        return {"ok": True, "issues": [], "system_chars": 0}
    content = messages[0].get("content")
    text = content if isinstance(content, str) else json.dumps(content, ensure_ascii=False)
    issues: list[str] = []
    patterns = [
        (r"\b1[6-9]\d{11}\b", "毫秒级时间戳"),
        (r"\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b", "UUID"),
        (r"第\s*\d+\s*轮", "轮次计数"),
        (r"耗时\s*\d+\s*(ms|秒|s)\b", "耗时数字"),
    ]
    for pat, name in patterns:
        if re.search(pat, text, re.I):
            issues.append(name)
    return {"ok": not issues, "issues": issues, "system_chars": len(text)}
