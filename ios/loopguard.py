"""输出死循环兜底（repetition / degeneration guard）。

模型（尤其小模型、超长上下文、或上游 temperature 异常时）会陷入退化状态：
把同一句话连续重复几十遍，既不产出工具调用也不结束。这种输出在 UI 上看起来
就是「一直刷同一句话」，烧完 max_tokens 才停，用户白等还白花钱。

这里提供两层检测：
1. 句子级：末尾连续 N 句完全相同（覆盖「同一句自然语言反复说」这种最常见形态）
2. 字符级：末尾存在短周期循环（覆盖代码块重复、符号刷屏、单字复读）

只做检测与裁剪，不依赖任何外部状态，方便单测。
"""

from __future__ import annotations

import re

# 句子级：同一句连续出现这么多次就判定为退化
MIN_SENT_REPEAT = 5
MIN_SENT_LEN = 8  # 太短的句子（如「好。」）不参与判定，避免误伤正常排比

# 字符级：短周期的重复次数阈值
MIN_CHAR_REPEAT = 6
# 周期长度候选（覆盖单字刷屏到整段代码块复读）
PERIODS = (1, 2, 3, 4, 6, 8, 12, 16, 24, 32, 48, 64, 96, 128, 180, 240)
# 重复段总长下限：太短不判（例如正常的 "0, 0, 0"）
MIN_TOTAL = 80

_SENT_SPLIT = re.compile(r"(?<=[。！？!?；;\n])")


def _sentences(text: str, limit: int = 60) -> list[str]:
    out: list[str] = []
    for raw in _SENT_SPLIT.split(text):
        s = raw.strip()
        if s:
            out.append(s)
    return out[-limit:]


def _detect_lines(text: str) -> dict | None:
    """行级周期检测：代码块复读是「整段按行重复」，句子切分抓不到。

    取末尾最多 60 行，按 1..20 行的周期找「连续重复 >= 4 次且总长 >= 80」的块。
    """
    tail = text[-6000:]
    lines = tail.splitlines(keepends=True)
    if len(lines) < 8:
        return None
    lines = lines[-60:]
    n = len(lines)
    for period in range(1, min(20, n // 4) + 1):
        block = lines[n - period :]
        blob = "".join(block)
        if not blob.strip():
            continue
        count = 1
        i = n - period
        while i >= period and lines[i - period : i] == block:
            count += 1
            i -= period
        if count >= 4 and len(blob) * count >= MIN_TOTAL:
            return {"kind": "line", "unit": blob, "count": count}
    return None


def detect(text: str) -> dict | None:
    """检测末尾是否存在重复退化。

    返回 {"kind": "sentence"|"line"|"char", "unit": 重复单元, "count": 连续次数} 或 None。
    """
    if not text or len(text) < 40:
        return None

    # ---- 1. 句子级（自然语言反复说同一句）----
    sents = _sentences(text)
    if len(sents) >= MIN_SENT_REPEAT:
        last = sents[-1]
        if len(last) >= MIN_SENT_LEN:
            n = 0
            for s in reversed(sents):
                if s == last:
                    n += 1
                else:
                    break
            if n >= MIN_SENT_REPEAT:
                return {"kind": "sentence", "unit": last, "count": n}

    # ---- 2. 行级（代码块 / 列表项整段复读）----
    hit = _detect_lines(text)
    if hit:
        return hit

    # ---- 3. 字符级短周期（单字刷屏、符号刷屏）----
    tail = text[-6000:]
    for plen in PERIODS:
        if len(tail) < plen * MIN_CHAR_REPEAT:
            continue
        unit = tail[-plen:]
        if not unit.strip():
            continue  # 纯空白/换行重复是正常的缩进排版
        count = 1
        i = len(tail) - plen
        while i >= plen and tail[i - plen : i] == unit:
            count += 1
            i -= plen
        need = MIN_CHAR_REPEAT if plen <= 8 else 4
        if count >= need and plen * count >= MIN_TOTAL:
            return {"kind": "char", "unit": unit, "count": count}
    return None


def trim_tail(text: str, unit: str, count: int) -> str:
    """把末尾连续重复的 unit 只保留第一份，返回裁剪后的正文。

    两种对齐：完整重复（末尾未被裁空白）、或末尾空白已被 rstrip 掉一部分。
    对不上就原样返回——宁可漏裁，也不能把正文切坏。
    """
    if not text or not unit or count < 2:
        return text
    total = len(unit) * count
    # A. 完整重复
    if len(text) >= total and text[-total:] == unit * count:
        start = len(text) - total
        return (text[:start] + unit).rstrip()
    # B. 末尾空白被裁掉若干字符
    stripped = text.rstrip()
    expected = (unit * count).rstrip()
    if expected and len(stripped) >= len(expected) and stripped.endswith(expected):
        start = len(stripped) - len(expected)
        return (stripped[:start] + unit).rstrip()
    return text


def loop_nudge(unit: str, kind: str) -> str:
    """纠偏提示：告诉模型它刚才在复读，要求直接动手。"""
    head = unit.strip().replace("\n", " ")[:60]
    if kind == "reasoning":
        return (
            "（系统提示：你刚才在思考过程里反复复述同一件事，已经被系统截断。"
            "不要再想同一件事，也不要把打算做的事再描述一遍——现在就调用工具把它做掉。）"
        )
    what = "同一句话" if kind == "sentence" else "同一段内容"
    return (
        f"（系统提示：你刚才陷入了重复输出——{what}「{head}」连续重复了多次，已被系统截断。"
        "不要再重复描述你要做什么，直接调用工具把这一步做完；"
        "如果确实需要先看文件，现在就调用 ws_read_file / ws_grep 一次性读够，"
        "不要用文字反复表达意图。）"
    )


# ---------------------------------------------------------------- 工具调用重复

class ToolLoopGuard:
    """同一工具 + 完全相同的参数，连续出现多次 → 判定卡死。

    run_tool 层的 `重复读短路` 只覆盖读文件，覆盖不到「反复写同一个失败内容」
    「反复跑同一条失败命令」这类循环。这里按 (name, args) 指纹计数。
    """

    def __init__(self, limit: int = 3):
        self.limit = limit
        self._last: tuple[str, str] | None = None
        self._count = 0

    def feed(self, name: str, args_key: str) -> bool:
        key = (name, args_key)
        if key == self._last:
            self._count += 1
        else:
            self._last = key
            self._count = 1
        return self._count >= self.limit

    def reset(self) -> None:
        self._last = None
        self._count = 0
