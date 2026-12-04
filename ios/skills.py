"""技能系统重构（借鉴 Claude Code Agent Skills）。

核心改进（相对旧的 config.json.skills 一个数组硬塞 system prompt）：
1. **完整 frontmatter**：name / description / allowed-tools / version / scope，支持多行 YAML 描述。
2. **项目目录自动发现**：工作区根目录下 `.aivoice/skills/*/SKILL.md` 或 `skills/*/SKILL.md`，
   以及单个 `*.md` 文件——技能跟着项目走，换电脑/换工作区自动带上。
3. **渐进式披露**：system prompt 只放技能的"名字 + 一句话描述"（几十字），
   模型判断要用时调用 `use_skill` 工具才把正文/tool 限制加载进来——不再把几万字技能全文硬塞。
4. **作用域与去重**：user（config.json）/ project（工作区目录），同名 project 覆盖 user。

磁盘技能是只读真相源；config.json 里的技能仍可用（向后兼容），UI 里可停用。
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

MAX_SKILL_CHARS = 30_000
META_BUDGET = 6000  # system prompt 里技能元数据总预算


def parse_frontmatter(text: str) -> tuple[dict[str, Any], str]:
    """解析 SKILL.md 的 YAML frontmatter（够用的子集：标量 + |/> 多行块 + 简单数组）。"""
    raw = (text or "").replace("\r\n", "\n").strip()
    meta: dict[str, Any] = {}
    body = raw
    m = re.match(r"^---\s*\n(.*?)\n---\s*\n?", raw, re.S)
    if not m:
        return meta, raw
    fm = m.group(1)
    body = raw[m.end():].strip()
    lines = fm.split("\n")
    i = 0
    while i < len(lines):
        line = lines[i]
        km = re.match(r"^([A-Za-z_][\w-]*)\s*:\s*(.*)$", line)
        if not km:
            i += 1
            continue
        key, val = km.group(1).strip().lower(), km.group(2).strip()
        if val in ("|", "|-", ">", ">-"):
            # 多行块：缩进一致的行收进来
            block: list[str] = []
            i += 1
            while i < len(lines) and (not lines[i].strip() or lines[i].startswith((" ", "\t"))):
                block.append(lines[i].strip())
                i += 1
            meta[key] = ("\n" if val.startswith("|") else " ").join(block).strip()
            continue
        if val.startswith("[") and val.endswith("]"):
            meta[key] = [x.strip().strip("\"'") for x in val[1:-1].split(",") if x.strip()]
        else:
            meta[key] = val.strip("\"'")
        i += 1
    return meta, body


def skill_from_md(text: str, source: str = "", path: str = "") -> dict[str, Any]:
    meta, body = parse_frontmatter(text)
    name = str(meta.get("name") or "").strip()[:60]
    if not name:
        h1 = re.search(r"^#\s+(.+)$", body, re.M)
        name = h1.group(1).strip()[:60] if h1 else (Path(path).parent.name if path else "")
    if not name:
        raise ValueError("没认出技能名（需要 frontmatter name 或正文首个 # 标题）")
    if not body.strip():
        raise ValueError("技能正文为空")
    if len(body) > MAX_SKILL_CHARS:
        raise ValueError(f"技能正文超过 {MAX_SKILL_CHARS} 字（当前 {len(body)}），请精简")
    allowed = meta.get("allowed-tools") or meta.get("allowed_tools") or []
    if isinstance(allowed, str):
        allowed = [x.strip() for x in allowed.split(",") if x.strip()]
    return {
        "name": name,
        "desc": str(meta.get("description") or meta.get("desc") or "")[:500],
        "content": body.strip(),
        "allowed_tools": allowed if isinstance(allowed, list) else [],
        "version": str(meta.get("version") or "").strip()[:20],
        "source": source,
        "path": path,
    }


def discover_project_skills(ws_path: str) -> list[dict[str, Any]]:
    """扫描工作区里的技能文件（只读发现，不写库）。返回 skill 列表。"""
    base = Path(ws_path)
    if not base.is_dir():
        return []
    found: list[dict[str, Any]] = []
    seen: set[str] = set()
    # 目录型：.aivoice/skills/*/SKILL.md、skills/*/SKILL.md、.claude/skills/*/SKILL.md
    for root_rel in (".aivoice/skills", "skills", ".claude/skills"):
        root = base / root_rel
        if not root.is_dir():
            continue
        for f in sorted(root.rglob("SKILL.md")):
            try:
                sk = skill_from_md(f.read_text(encoding="utf-8", errors="replace"), source="project", path=str(f.relative_to(base)))
                if sk["name"] not in seen:
                    seen.add(sk["name"])
                    found.append(sk)
            except (OSError, ValueError):
                continue
    # 单文件型：.aivoice/skills/*.md（非 SKILL.md）
    sdir = base / ".aivoice" / "skills"
    if sdir.is_dir():
        for f in sorted(sdir.glob("*.md")):
            if f.name.lower() == "skill.md":
                continue
            try:
                sk = skill_from_md(f.read_text(encoding="utf-8", errors="replace"), source="project", path=str(f.relative_to(base)))
                if sk["name"] not in seen:
                    seen.add(sk["name"])
                    found.append(sk)
            except (OSError, ValueError):
                continue
    return found


def merge_skills(cfg_skills: list[dict[str, Any]], project_skills: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """合并 user（config）和 project（磁盘）技能：project 同名覆盖 user；disabled 的剔除。"""
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    for s in project_skills:
        if s.get("name") in seen:
            continue
        seen.add(s["name"])
        out.append({**s, "enabled": True, "scope": "project"})
    for s in cfg_skills or []:
        if not isinstance(s, dict) or s.get("enabled") is False:
            continue
        name = str(s.get("name") or "").strip()
        if not name or name in seen:
            continue
        seen.add(name)
        out.append({
            "name": name,
            "desc": str(s.get("desc") or "")[:500],
            "content": str(s.get("content") or ""),
            "allowed_tools": s.get("allowed_tools") or [],
            "version": str(s.get("version") or ""),
            "source": "user",
            "path": "",
            "enabled": True,
            "scope": "user",
            "id": str(s.get("id") or ""),
        })
    return out


def meta_prompt(skills: list[dict[str, Any]], budget: int = META_BUDGET) -> str:
    """渐进披露第 1 层：只放技能清单（名字 + 描述），不塞正文。"""
    if not skills:
        return ""
    lines, used, omitted = [], 0, 0
    for s in skills:
        desc = str(s.get("desc") or "").strip().replace("\n", " ")[:180]
        line = f"- {s['name']}：{desc}" if desc else f"- {s['name']}"
        if used + len(line) > budget:
            omitted += 1
            continue
        lines.append(line)
        used += len(line)
    tail = f"\n（另有 {omitted} 个技能未列出。）" if omitted else ""
    return (
        "【可用技能】下面是你可用的技能。它们默认只加载了名字和简介——"
        "当你判断某个技能适用于当前任务时，调用 use_skill 工具传入技能名，"
        "把它的完整指令加载进来再按其中要求执行。不要凭名字猜技能内容。\n"
        + "\n".join(lines) + tail
    )


def find_skill(skills: list[dict[str, Any]], name: str) -> dict[str, Any] | None:
    target = (name or "").strip().lower()
    for s in skills:
        if str(s.get("name") or "").strip().lower() == target:
            return s
    # 宽松匹配：去掉空格/连字符
    norm = re.sub(r"[\s_-]", "", target)
    for s in skills:
        if re.sub(r"[\s_-]", "", str(s.get("name") or "").lower()) == norm:
            return s
    return None


def skill_detail(sk: dict[str, Any]) -> str:
    """渐进披露第 2 层：完整指令 + 工具限制 + 资源路径提示。"""
    parts = [f"# 技能：{sk['name']}"]
    if sk.get("desc"):
        parts.append(f"简介：{sk['desc']}")
    if sk.get("allowed_tools"):
        parts.append("限制工具：" + ", ".join(sk["allowed_tools"]) + "（只使用这些工具完成本技能）")
    if sk.get("path"):
        parts.append(f"技能目录：{Path(sk['path']).parent.as_posix()}（若技能引用了模板/脚本等资源，用工作区工具在该目录读取）")
    parts.append("")
    parts.append(sk.get("content") or "")
    return "\n".join(parts)


def ref_prompt(sk: dict[str, Any] | None, name: str) -> str:
    """输入框引用技能（插件中心聊天图标）：把全文直接注入并要求严格按其执行；找不到给兜底提示。"""
    if not sk:
        return f"【用户引用了技能「{name}」，但该技能不存在或已删除，请按普通任务处理并向用户说明。】"
    head = f"【用户在输入框引用了技能「{sk['name']}」】本条回复严格按下面的技能指令执行（它优先于你的默认习惯）："
    return head + "\n\n" + skill_detail(sk)
