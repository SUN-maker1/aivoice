# -*- coding: utf-8 -*-
"""画图确定性快路径：用户截图「我先摸一下工程…再画图」说了两遍就停。
根因：轻量模型被 nudge 催了还是不会自己调工具；而 _ws_overview 其实已经把工程结构
注入了，模型不知道自己已经有素材。改为服务端直接整理画图素材 + 严禁探查 + 强制出图。
"""
import os
from pathlib import Path

ROOT = Path(r"D:\work\aivoice")
H = []

# D1: 画图素材构建函数（放在 _visual_hint 之后）
H.append((
    'def _looks_like_code_task(text: str) -> bool:',
    '''def _draw_material(wsrow, last_user: str) -> str:
    """画图确定性素材：把工程结构直接喂给模型，杜绝「我先摸一下」的空转。
    _ws_overview 本来就在系统提示里，但轻量模型不看；这里放进最后一条用户消息前，
    并明确告诉它素材已给、不许再探查，只能调 show_widget。"""
    if not _wants_visual(last_user) or not wsrow:
        return ""
    try:
        ov = _ws_overview(wsrow)
    except Exception:
        ov = ""
    if not ov:
        return ""
    # 只留目录树和要点，压到 3500 字以内（画图够用，别再烧 token）
    mat = ov[:3500]
    return (
        "【画图素材 · 已由服务端备好，直接用，不要再调任何探查工具】\\n"
        + mat
        + "\\n\\n你现在已经掌握工程结构。必须立刻调用 show_widget 输出 SVG 卡片："
        "viewBox 宽 680、深色主题浅色文字、正文只写一句话。"
        "严禁输出「我先…」「让我摸一下」这类说明，严禁调 ws_list_dir / ws_grep / ws_read_file。"
    )


def _looks_like_code_task(text: str) -> bool:''',
))

# D2: 注入素材（替换 visual_hint 注入块，改成素材优先）
H.append((
    '    visual_hint = _visual_hint(last_user) if last_user else ""\n'
    '    if visual_hint:\n'
    '        prefetch_txt = (prefetch_txt + "\\n\\n" + visual_hint).strip() if prefetch_txt else visual_hint',
    '''    visual_hint = _visual_hint(last_user) if last_user else ""
    # 确定性快路径：明确要图 + 绑定工作区 → 服务端直接备好工程素材，杜绝空转
    try:
        _draw_ws = _ws_get(str(body.get("ws_id") or "")) if body.get("ws_id") else None
        draw_mat = _draw_material(_draw_ws, last_user) if _draw_ws else ""
    except Exception:
        draw_mat = ""
    if draw_mat:
        visual_hint = draw_mat  # 素材提示覆盖普通 hint，避免两段冲突
    if visual_hint:
        prefetch_txt = (prefetch_txt + "\\n\\n" + visual_hint).strip() if prefetch_txt else visual_hint''',
))

# D3: nudge 画图文案也改成「素材已给，别再探查」
H.append((
    '                    msg = (\n'
    '                        "（系统提示：你上一轮只说了要做、没有调用任何工具。现在先调用 ws_list_dir / ws_grep / "\n'
    '                        "ws_read_file 快速摸清工程结构（只读，不要改文件），然后立刻调用 show_widget 输出 SVG 卡片。"\n'
    '                        "不要再输出「我先…」这类说明文字。）"\n'
    '                    )',
    '''                    msg = (
                        "（系统提示：你上一轮又只说了「我先摸一下」却没出图。工程结构素材已经在上面给你了，"
                        "不要再调用任何工具探查，立刻调用 show_widget 输出 SVG 卡片。"
                        "如果你再输出说明文字而不出图，任务将失败。）"
                    )''',
))


def apply(path: str, hunks: list) -> None:
    p = ROOT / path
    raw = p.read_bytes().decode("utf-8")
    for i, (old, new) in enumerate(hunks, 1):
        chosen = None
        for eol in ("\r\n", "\n"):
            o = old.replace("\n", eol)
            c = raw.count(o)
            if c == 1:
                chosen = (o, new.replace("\n", eol))
                break
            if c > 1:
                raise SystemExit(f"[FAIL] hunk{i} 命中 {c} 次：{old[:70]!r}")
        if chosen is None:
            raise SystemExit(f"[FAIL] hunk{i} 无命中：{old[:90]!r}")
        raw = raw.replace(chosen[0], chosen[1])
    tmp = p.with_name(p.name + ".patchtmp")
    tmp.write_bytes(raw.encode("utf-8"))
    os.replace(tmp, p)
    print(f"[OK] {path}: {len(hunks)} hunks")


if __name__ == "__main__":
    apply("ios/main.py", H)
    print("DRAW FAST DONE")
