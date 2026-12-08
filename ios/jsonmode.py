"""结构化输出（JSON mode）自适应：让「必须吐 JSON」的场景稳定拿到 JSON。

适用：规划器、分类器、能力自检这类「输出必须是结构化对象」的调用。
不适用：主 agent 流式正文（要说人话，不能强制 JSON）。

策略（保守，绝不因 JSON mode 让调用失败）：
- 用 `response_format: {"type":"json_object"}` —— 比 json_schema 兼容性广得多
  （OpenAI / DeepSeek / Kimi / 智谱 / 通义 普遍支持），且不依赖模型暴露 schema 能力。
- OpenAI 的 json_object 要求提示词里出现 "json" 字样，调用方需保证（plan_search 已满足）。
- 上游不认该字段会 400 —— 调用方捕获后去掉字段重试一次即可（见 plan_search）。
- 解析做多层兜底：纯 JSON → markdown ```json 代码块 → 前后夹解释文字抠第一个对象
  → reasoning_content 里再找一遍。
"""
from __future__ import annotations

import json
import re
from typing import Any


def with_json_object(payload: dict[str, Any]) -> dict[str, Any]:
    """返回带 response_format=json_object 的 payload 副本（不改原对象）。"""
    out = dict(payload)
    out["response_format"] = {"type": "json_object"}
    return out


def without_json_object(payload: dict[str, Any]) -> dict[str, Any]:
    """去掉 response_format，用于 400 降级。"""
    return {k: v for k, v in payload.items() if k != "response_format"}


def parse_json_object(content: str) -> dict[str, Any] | None:
    """从模型输出里健壮地取出 JSON 对象。失败返回 None（调用方走规则兜底）。"""
    if not content:
        return None
    text = str(content).strip()
    # 1) 纯 JSON
    try:
        obj = json.loads(text)
        if isinstance(obj, dict):
            return obj
    except Exception:
        pass
    # 2) markdown 代码块 ```json ... ```
    m = re.search(r"```(?:json)?\s*(\{[\s\S]*?\})\s*```", text, re.I)
    if m:
        try:
            obj = json.loads(m.group(1))
            if isinstance(obj, dict):
                return obj
        except Exception:
            pass
    # 3) 前后夹解释：找第一个平衡的 {...}
    start = text.find("{")
    while start >= 0:
        depth = 0
        in_str = False
        esc = False
        for i in range(start, len(text)):
            ch = text[i]
            if in_str:
                if esc:
                    esc = False
                elif ch == "\\":
                    esc = True
                elif ch == '"':
                    in_str = False
                continue
            if ch == '"':
                in_str = True
            elif ch == "{":
                depth += 1
            elif ch == "}":
                depth -= 1
                if depth == 0:
                    try:
                        obj = json.loads(text[start : i + 1])
                        if isinstance(obj, dict):
                            return obj
                    except Exception:
                        pass
                    break
        start = text.find("{", start + 1)
    return None


def supports_json_object(model: str = "") -> bool:
    """部分老模型明确不支持 json_object，直接跳过省一次 400。判断保守。"""
    low = (model or "").lower()
    # 已知的、不支持 response_format 的模型族（按需扩充）
    bad = ("qwen", "glm-4", "ernie", "spark")
    return not any(b in low for b in bad)
