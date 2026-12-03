"""源代码管理面板的 Git 封装层。

给 main.py 的 HTTP 接口用：把 git 命令的输出解析成前端好渲染的结构，
并统一处理中文 Windows 的 GBK/UTF-8 双解码、路径越界、危险操作拦截。
所有操作都限定在单个工作区目录内，不推送远程。
"""

from __future__ import annotations

import os
import subprocess
from pathlib import Path
from typing import Any


def _dec(raw: bytes) -> str:
    """中文 Windows 的 git 输出可能是 GBK，先 UTF-8 再 GBK 兜底。"""
    if not raw:
        return ""
    for enc in ("utf-8", "gbk", "cp936"):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", errors="replace")


def _run(base: Path, args: list[str], timeout: int = 30) -> tuple[int, str]:
    try:
        flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        proc = subprocess.run(
            ["git", "-C", str(base), *args],
            capture_output=True,
            timeout=timeout,
            creationflags=flags,
        )
        return proc.returncode, _dec(proc.stdout + proc.stderr).strip()
    except FileNotFoundError:
        return -2, "电脑上没有安装 Git 命令。"
    except subprocess.TimeoutExpired:
        return -3, "Git 命令超时（30 秒），请缩小范围再试。"
    except Exception as exc:  # noqa: BLE001
        return -1, f"Git 执行失败：{exc}"


def _not_repo(out: str) -> bool:
    o = (out or "").lower()
    return (
        "not a git repository" in o
        or "safe.repository" in o
        or "dubious ownership" in o
        or "detected dubious" in o
    )


def is_repo(base: Path) -> tuple[bool, str]:
    rc, out = _run(base, ["rev-parse", "--is-inside-work-tree"])
    if rc == -2 or _not_repo(out):
        return False, out
    return rc == 0 and out.strip().lower() == "true", out


def status(base: Path) -> dict[str, Any]:
    """返回 {ok, branch, ahead_behind, groups:{unstaged:[], staged:[], untracked:[]}, summary}

    每个文件条目：{path, code, added, removed}（added/removed 由 diff --numstat 补）。
    """
    ok, why = is_repo(base)
    if not ok:
        return {"ok": False, "error": why or "不是 git 仓库", "branch": "", "groups": {}}

    rc, out = _run(base, ["status", "--porcelain=v1", "--branch", "-u"])
    if rc != 0:
        return {"ok": False, "error": out[:1000], "branch": "", "groups": {}}

    branch = ""
    ahead_behind = ""
    groups: dict[str, list[dict[str, Any]]] = {"unstaged": [], "staged": [], "untracked": []}
    for line in out.splitlines():
        if not line.strip():
            continue
        if line.startswith("## "):
            head = line[3:].strip()
            branch = head.split("...")[0].strip()
            if "[" in head and "]" in head:
                ahead_behind = head[head.find("[") + 1 : head.rfind("]")]
            continue
        if len(line) < 4:
            continue
        xy = line[:2]
        path = line[3:].strip()
        if " -> " in path:
            path = path.split(" -> ", 1)[1]
        path = path.strip('"')
        item: dict[str, Any] = {"path": path, "code": xy, "added": 0, "removed": 0}
        if xy == "??":
            groups["untracked"].append(item)
            continue
        x, y = xy[0], xy[1]
        if x != " " and x != "?":
            groups["staged"].append(dict(item, code=x))
        if y != " " and y != "?":
            groups["unstaged"].append(dict(item, code=y))

    # numstat：给每个改动文件补 +A -R，前端直接显示
    rc, ns = _run(base, ["diff", "--numstat"])
    if rc == 0:
        _apply_numstat(groups["unstaged"], ns)
    rc, ns = _run(base, ["diff", "--cached", "--numstat"])
    if rc == 0:
        _apply_numstat(groups["staged"], ns)

    total = sum(len(v) for v in groups.values())
    return {
        "ok": True,
        "branch": branch or "(detached)",
        "ahead_behind": ahead_behind,
        "groups": groups,
        "summary": f"{total} 处改动",
    }


def _apply_numstat(items: list[dict[str, Any]], text: str) -> None:
    by_path = {it["path"]: it for it in items}
    for line in (text or "").splitlines():
        parts = line.split("\t")
        if len(parts) < 3:
            continue
        a, r, p = parts[0], parts[1], parts[2]
        it = by_path.get(p)
        if not it:
            continue
        try:
            it["added"] = int(a) if a.isdigit() else 0
            it["removed"] = int(r) if r.isdigit() else 0
        except ValueError:
            pass


def diff(base: Path, path: str, staged: bool = False) -> dict[str, Any]:
    """单个文件的 unified diff（带行号上下文）。"""
    rel = (path or "").strip().replace("\\", "/").strip("/")
    if not rel:
        return {"ok": False, "error": "缺少文件路径", "text": ""}
    args = ["diff", "--no-color", "-U3"]
    if staged:
        args.append("--cached")
    args += ["--", rel]
    rc, out = _run(base, args)
    if rc != 0:
        return {"ok": False, "error": out[:1000], "text": ""}
    return {"ok": True, "text": out[:200_000], "path": rel, "staged": staged}


def _safe_paths(paths: Any) -> list[str]:
    out = []
    for p in paths or []:
        s = str(p).strip().replace("\\", "/").strip("/")
        if s and not s.startswith("../") and "/../" not in s and s not in (".", ".."):
            out.append(s)
    return out


def stage(base: Path, paths: list[str], all_files: bool = False) -> dict[str, Any]:
    ok, why = is_repo(base)
    if not ok:
        return {"ok": False, "error": why or "不是 git 仓库"}
    args = ["add", "-A"] if all_files else ["add", "--"] + _safe_paths(paths)
    if not all_files and len(args) == 2:
        return {"ok": False, "error": "没有要暂存的文件"}
    rc, out = _run(base, args)
    return {"ok": rc == 0, "error": "" if rc == 0 else out[:1000]}


def unstage(base: Path, paths: list[str]) -> dict[str, Any]:
    ok, why = is_repo(base)
    if not ok:
        return {"ok": False, "error": why or "不是 git 仓库"}
    safe = _safe_paths(paths)
    if not safe:
        return {"ok": False, "error": "没有要取消暂存的文件"}
    rc, out = _run(base, ["restore", "--staged", "--"] + safe)
    return {"ok": rc == 0, "error": "" if rc == 0 else out[:1000]}


def discard(base: Path, paths: list[str]) -> dict[str, Any]:
    """丢弃工作区改动（不碰已暂存的），恢复到最近一次提交或暂存区。"""
    ok, why = is_repo(base)
    if not ok:
        return {"ok": False, "error": why or "不是 git 仓库"}
    safe = _safe_paths(paths)
    if not safe:
        return {"ok": False, "error": "没有要丢弃的文件"}
    rc, out = _run(base, ["restore", "--"] + safe)
    return {"ok": rc == 0, "error": "" if rc == 0 else out[:1000]}


def commit(base: Path, message: str, staged_only: bool = False) -> dict[str, Any]:
    ok, why = is_repo(base)
    if not ok:
        return {"ok": False, "error": why or "不是 git 仓库"}
    msg = (message or "").strip()
    if not msg:
        return {"ok": False, "error": "提交说明不能为空"}
    if not staged_only:
        rc, out = stage(base, [], all_files=True)
        if not rc:
            return {"ok": False, "error": out}
    rc, out = _run(base, ["commit", "-m", msg])
    if rc != 0 and ("identity" in out.lower() or "user.name" in out.lower() or "tell me who you are" in out.lower()):
        _run(base, ["config", "user.name", "AI 助手"])
        _run(base, ["config", "user.email", "ai@aivoice.local"])
        rc, out = _run(base, ["commit", "-m", msg])
    if rc != 0:
        return {"ok": False, "error": out[:1500]}
    _rc, last = _run(base, ["log", "--oneline", "-1"])
    return {"ok": True, "commit": last[:300], "message": msg}


def branches(base: Path) -> dict[str, Any]:
    ok, why = is_repo(base)
    if not ok:
        return {"ok": False, "error": why or "不是 git 仓库", "branches": [], "current": ""}
    rc, out = _run(base, ["branch", "--format=%(refname:short)"])
    rc2, cur = _run(base, ["rev-parse", "--abbrev-ref", "HEAD"])
    if rc != 0:
        return {"ok": False, "error": out[:1000], "branches": [], "current": ""}
    return {
        "ok": True,
        "branches": [ln.strip() for ln in out.splitlines() if ln.strip()],
        "current": cur.strip() if rc2 == 0 else "",
    }


def checkout(base: Path, name: str, create: bool = False) -> dict[str, Any]:
    ok, why = is_repo(base)
    if not ok:
        return {"ok": False, "error": why or "不是 git 仓库"}
    name = (name or "").strip()
    if not name or any(ch in name for ch in ' \\:~^?*['):
        return {"ok": False, "error": "分支名不合法"}
    args = ["checkout", "-b", name] if create else ["checkout", name]
    rc, out = _run(base, args)
    return {"ok": rc == 0, "error": "" if rc == 0 else out[:1000]}


def log(base: Path, limit: int = 20) -> dict[str, Any]:
    ok, why = is_repo(base)
    if not ok:
        return {"ok": False, "error": why or "不是 git 仓库", "items": []}
    n = max(1, min(int(limit or 20), 100))
    rc, out = _run(base, ["log", f"--max-count={n}", "--pretty=format:%h%x1f%an%x1f%ad%x1f%s", "--date=short"])
    if rc != 0:
        return {"ok": False, "error": out[:1000], "items": []}
    items = []
    for line in out.splitlines():
        parts = line.split("\x1f")
        if len(parts) >= 4:
            items.append({"hash": parts[0], "author": parts[1], "date": parts[2], "subject": parts[3]})
    return {"ok": True, "items": items}
