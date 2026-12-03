"""分层记忆系统（借鉴 Claude Code 的 user/project 分层 + WorkBuddy 的结构化记忆）。

三层记忆：
1. user   —— 用户级，跨所有工作区（"我喜欢用中文回答""我叫老王"）
2. project —— 项目级，绑定某个工作区（"这个项目用 pnpm 不用 npm""测试命令是 pytest -q"）
3. session —— 会话级（已有的 agent_snapshots + history_summary，由 main.py 管理，这里只做摘要落盘）

存储用 sessions.db 的 memories 表（结构化：scope / kind / pinned / tags / ts / hits），
不再只塞 config.json 的一个字符串数组。旧 memory_notes 在首次使用时自动迁移为 user 记忆。
"""

from __future__ import annotations

import json
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any

KINDS = ("fact", "preference", "decision", "person", "project", "note")
SCOPES = ("user", "project")


class MemoryStore:
    def __init__(self, db_path: Path):
        self.db_path = Path(db_path)
        # RLock：add()/update() 在锁内调用 self.get() 会二次取锁，普通 Lock 会死锁
        self.lock = threading.RLock()
        self._ensure()

    def _conn(self):
        c = sqlite3.connect(self.db_path, check_same_thread=False, timeout=10)
        c.row_factory = sqlite3.Row
        return c

    def _ensure(self) -> None:
        with self.lock:
            c = self._conn()
            try:
                c.execute(
                    """CREATE TABLE IF NOT EXISTS memories(
                        id TEXT PRIMARY KEY,
                        scope TEXT NOT NULL DEFAULT 'user',
                        scope_id TEXT NOT NULL DEFAULT '',
                        kind TEXT NOT NULL DEFAULT 'note',
                        content TEXT NOT NULL,
                        tags TEXT NOT NULL DEFAULT '[]',
                        pinned INTEGER NOT NULL DEFAULT 0,
                        hits INTEGER NOT NULL DEFAULT 0,
                        ts REAL NOT NULL,
                        updated REAL NOT NULL
                    )"""
                )
                c.execute("CREATE INDEX IF NOT EXISTS memories_scope ON memories(scope, scope_id)")
                # 会话摘要落盘表：上下文压缩结果不再只缓存在内存，重启后仍能复用
                c.execute(
                    """CREATE TABLE IF NOT EXISTS session_summaries(
                        conv_id TEXT PRIMARY KEY, md5 TEXT, summary TEXT, ts REAL
                    )"""
                )
                c.commit()
            finally:
                c.close()

    # ------------------------------------------------------------ CRUD
    def list(self, scope: str = "user", scope_id: str = "", limit: int = 200) -> list[dict[str, Any]]:
        with self.lock:
            c = self._conn()
            try:
                rows = c.execute(
                    "SELECT * FROM memories WHERE scope=? AND scope_id=? "
                    "ORDER BY pinned DESC, updated DESC LIMIT ?",
                    (scope, scope_id, max(1, min(limit, 500))),
                ).fetchall()
                return [self._row(r) for r in rows]
            finally:
                c.close()

    def all_scopes(self, limit: int = 500) -> list[dict[str, Any]]:
        with self.lock:
            c = self._conn()
            try:
                rows = c.execute(
                    "SELECT * FROM memories ORDER BY pinned DESC, updated DESC LIMIT ?",
                    (max(1, min(limit, 1000)),),
                ).fetchall()
                return [self._row(r) for r in rows]
            finally:
                c.close()

    @staticmethod
    def _row(r) -> dict[str, Any]:
        try:
            tags = json.loads(r["tags"] or "[]")
        except (ValueError, TypeError):
            tags = []
        return {
            "id": r["id"], "scope": r["scope"], "scope_id": r["scope_id"],
            "kind": r["kind"], "content": r["content"], "tags": tags,
            "pinned": bool(r["pinned"]), "hits": r["hits"],
            "ts": r["ts"], "updated": r["updated"],
        }

    def add(
        self, content: str, scope: str = "user", scope_id: str = "", kind: str = "note",
        tags: list[str] | None = None, pinned: bool = False, mid: str = "", dedupe: bool = True,
    ) -> tuple[dict[str, Any] | None, str]:
        content = (content or "").strip()[:1000]
        if not content:
            return None, "记忆内容不能为空"
        scope = scope if scope in SCOPES else "user"
        kind = kind if kind in KINDS else "note"
        tags = [str(t).strip()[:30] for t in (tags or []) if str(t).strip()][:10]
        now = time.time()
        with self.lock:
            c = self._conn()
            try:
                if dedupe:
                    dup = c.execute(
                        "SELECT id FROM memories WHERE scope=? AND scope_id=? AND content=?",
                        (scope, scope_id, content),
                    ).fetchone()
                    if dup:
                        c.execute("UPDATE memories SET hits=hits+1, updated=? WHERE id=?", (now, dup["id"]))
                        c.commit()
                        return self.get(dup["id"]), ""
                mid = mid or ("mem" + str(int(now * 1000))[-12:] + format(__import__("secrets").token_hex(2), ""))
                if mid.startswith("mem") and len(mid) > 20:
                    mid = mid[:20]
                existing = c.execute("SELECT id FROM memories WHERE id=?", (mid,)).fetchone()
                if existing:
                    c.execute(
                        "UPDATE memories SET content=?, scope=?, scope_id=?, kind=?, tags=?, pinned=?, updated=? WHERE id=?",
                        (content, scope, scope_id, kind, json.dumps(tags, ensure_ascii=False), int(pinned), now, mid),
                    )
                else:
                    c.execute(
                        "INSERT INTO memories(id,scope,scope_id,kind,content,tags,pinned,hits,ts,updated) "
                        "VALUES(?,?,?,?,?,?,?,0,?,?)",
                        (mid, scope, scope_id, kind, content, json.dumps(tags, ensure_ascii=False), int(pinned), now, now),
                    )
                c.commit()
                return self.get(mid), ""
            finally:
                c.close()

    def get(self, mid: str) -> dict[str, Any] | None:
        with self.lock:
            c = self._conn()
            try:
                r = c.execute("SELECT * FROM memories WHERE id=?", (mid,)).fetchone()
                return self._row(r) if r else None
            finally:
                c.close()

    def update(self, mid: str, **fields) -> tuple[dict[str, Any] | None, str]:
        allowed = {"content", "kind", "tags", "pinned", "scope", "scope_id"}
        sets, vals = [], []
        for k, v in fields.items():
            if k not in allowed:
                continue
            if k == "content":
                v = (v or "").strip()[:1000]
                if not v:
                    return None, "内容不能为空"
            if k == "kind" and v not in KINDS:
                continue
            if k == "scope" and v not in SCOPES:
                continue
            if k == "tags":
                v = json.dumps([str(t).strip()[:30] for t in (v or []) if str(t).strip()][:10], ensure_ascii=False)
            if k == "pinned":
                v = int(bool(v))
            sets.append(f"{k}=?")
            vals.append(v)
        if not sets:
            return self.get(mid), ""
        sets.append("updated=?")
        vals.append(time.time())
        vals.append(mid)
        with self.lock:
            c = self._conn()
            try:
                c.execute(f"UPDATE memories SET {', '.join(sets)} WHERE id=?", vals)
                c.commit()
                return self.get(mid), ""
            finally:
                c.close()

    def delete(self, mid: str) -> bool:
        with self.lock:
            c = self._conn()
            try:
                cur = c.execute("DELETE FROM memories WHERE id=?", (mid,))
                c.commit()
                return cur.rowcount > 0
            finally:
                c.close()

    def toggle_pin(self, mid: str) -> dict[str, Any] | None:
        m = self.get(mid)
        if not m:
            return None
        return self.update(mid, pinned=not m["pinned"])[0]

    # ------------------------------------------------------------ 注入
    def inject_text(self, ws_id: str = "", budget: int = 6000) -> str:
        """给 system prompt 用的记忆文本：user 记忆 + 当前项目的 project 记忆。
        置顶优先，按更新倒序；超预算截断并说明还有多少条没装下。"""
        user = self.list("user", "", limit=200)
        proj = self.list("project", ws_id, limit=200) if ws_id else []
        all_items = user + proj
        if not all_items:
            return ""
        lines: list[str] = []
        used = 0
        omitted = 0
        for m in all_items:
            tag = "用户记忆" if m["scope"] == "user" else "项目记忆"
            kind = m["kind"]
            line = f"- [{tag}/{kind}{'/置顶' if m['pinned'] else ''}] {m['content']}"
            if used + len(line) > budget:
                omitted += 1
                continue
            lines.append(line)
            used += len(line)
        head = "【长期记忆】以下是你记住的事实与偏好，回答时自然遵循（不要复述这些条目）：\n"
        tail = f"\n（还有 {omitted} 条记忆因篇幅未注入，可在对话里让我按需查询。）" if omitted else ""
        return head + "\n".join(lines) + tail

    # ------------------------------------------------------------ 迁移
    def migrate_legacy(self, notes: list[str]) -> int:
        """把 config.json 里的旧 memory_notes 迁成 user 记忆（幂等，按内容去重）。"""
        added = 0
        for n in notes or []:
            n = str(n).strip()[:1000]
            if not n:
                continue
            m, _ = self.add(n, scope="user", kind="preference", dedupe=True)
            if m:
                added += 1
        return added

    # ------------------------------------------------------------ 摘要落盘
    def summary_get(self, conv_id: str, md5: str) -> str:
        if not conv_id or not md5:
            return ""
        with self.lock:
            c = self._conn()
            try:
                r = c.execute(
                    "SELECT summary FROM session_summaries WHERE conv_id=? AND md5=?",
                    (conv_id, md5),
                ).fetchone()
                return r["summary"] if r else ""
            finally:
                c.close()

    def summary_save(self, conv_id: str, md5: str, summary: str) -> None:
        if not conv_id or not md5 or not summary:
            return
        with self.lock:
            c = self._conn()
            try:
                c.execute(
                    "INSERT INTO session_summaries(conv_id, md5, summary, ts) VALUES(?,?,?,?) "
                    "ON CONFLICT(conv_id) DO UPDATE SET md5=excluded.md5, summary=excluded.summary, ts=excluded.ts",
                    (conv_id, md5, summary, time.time()),
                )
                c.commit()
            finally:
                c.close()
