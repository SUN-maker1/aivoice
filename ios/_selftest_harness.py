"""轻量 Harness 自检：不连大模型，只验证本地改动是否生效。

跑法（必须用带 httpx/fastapi 的解释器）：
    C:\\Python314\\python _selftest_harness.py

覆盖：进度外化 / 角色白名单 / prompt cache 前缀 / 钩子改参与替换 / 子代理禁递归 / MCP 验活接口。
"""
from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path

BASE = Path(__file__).resolve().parent
sys.path.insert(0, str(BASE))

try:
    sys.stdout.reconfigure(encoding="utf-8")
except Exception:
    pass

FAILED: list[str] = []


def check(name: str, cond: bool, detail: str = "") -> None:
    print(("PASS  " if cond else "FAIL  ") + name + (("  | " + detail) if detail else ""))
    if not cond:
        FAILED.append(name)


def main() -> int:
    import harness
    import extensions

    print("== 1. 进度外化 ==")
    cid = "selftest_" + str(int(__import__("time").time()))
    snap = {
        "todo": [{"text": "改代码", "done": True}, {"text": "跑测试", "done": False}],
        "notes": ["读了 main.py"],
        "pending_verify": True,
        "last_text": "下一步验证",
    }
    goal = {"state": "running", "goal": "自检", "rounds": 1, "max": 10}
    path = harness.progress_write(cid, snap, goal)
    check("进度文件写入", bool(path) and Path(path).exists(), path)
    digest = harness.progress_digest(snap, goal)
    check("摘要只保留少量行", "任务清单：1/2" in digest and len(digest) < 300, digest[:120])
    digest_path = harness.progress_digest(snap, goal, cid)
    check("摘要带完整进度路径", cid in digest_path, digest_path[:120])
    if path:
        Path(path).unlink(missing_ok=True)

    print("== 2. 角色白名单 ==")
    coder = set(harness.role_tools("coder", "full"))
    explore = set(harness.role_tools("explore", "full"))
    check("explore 无写工具", not (explore & {"ws_write_file", "ws_edit_file"}), str(sorted(explore)))
    check("explore 无 git 副作用", "ws_git" not in explore, str(sorted(explore)))
    check("coder 有写工具", {"ws_write_file", "ws_edit_file"} <= coder)
    check("coder full 可 git 快照", "ws_git" in coder)
    check("未知角色退化为 coder", harness.normalize_role("worker") == "coder")

    print("== 3. Prompt cache 前缀 ==")
    msgs = [{"role": "system", "content": "STABLE_PREFIX"}, {"role": "user", "content": "hi"}]
    harness.append_volatile(msgs, "VOLATILE")
    check("旧 system 前缀未被改写", msgs[0]["content"] == "STABLE_PREFIX")
    check("易变内容在用户消息前", msgs[-2]["content"] == "VOLATILE")

    print("== 4. 钩子瀑布（改参 / 替换） ==")
    py = sys.executable
    cfg = {
        "hooks": [
            {
                "enabled": True,
                "event": "pre_tool",
                "matcher": "ws_read_file",
                "command": f'"{py}" -c "print(\'{{\\\"args\\\":{{\\\"path\\\":\\"changed.md\\\"}}}}\')"',
            },
            {
                "enabled": True,
                "event": "post_tool",
                "matcher": "ws_read_file",
                "command": f'"{py}" -c "print(\'{{\\\"replace\\\":{{\\\"summary\\\":\\"hook-replaced\\\"}}}}\')"',
            },
        ]
    }
    pre = extensions.run_hooks(cfg, "pre_tool", "ws_read_file", {"args": {"path": "orig.md"}, "ws_id": ""})
    post = extensions.run_hooks(cfg, "post_tool", "ws_read_file", {"summary": "orig", "ok": True})
    check("pre_tool 改参", pre.get("args", {}).get("path") == "changed.md", str(pre.get("args")))
    check("post_tool 替换结果", post.get("replace", {}).get("summary") == "hook-replaced", str(post.get("replace")))

    print("== 5. 子代理禁递归 ==")
    import main

    r = asyncio.run(main._run_tool_inner({}, "ws_team", {}, {"_agent_depth": 1}))
    check("子代理调 ws_team 被拦", r.get("ok") is False and "禁递归" in r.get("summary", ""), r.get("summary", ""))
    r2 = asyncio.run(main._run_tool_inner({}, "ws_git", {"action": "commit"}, {"_agent_depth": 1, "_agent_role": "explore"}))
    check("只读子代理 git 提交被拦", r2.get("ok") is False and "角色权限" in r2.get("summary", ""), r2.get("summary", ""))
    try:
        hr = main._fire_hook("session_start", cfg=123)
        check("钩子异常不拖垮主流程", hr.get("block") is False)
    except Exception as exc:  # noqa: BLE001
        check("钩子异常不拖垮主流程", False, f"{type(exc).__name__}: {exc}")

    print("== 6. MCP 验活接口 ==")
    try:
        from fastapi.testclient import TestClient

        cfg_disk = json.loads((BASE / "config.json").read_text(encoding="utf-8"))
        client = TestClient(main.app, headers={"X-Access-Token": str(cfg_disk.get("access_token") or "")})
        rr = client.post("/api/mcp/servers/files/verify")
        body = rr.json()
        check("files 验活通过", rr.status_code == 200 and body.get("verified") is True, str(body)[:150])
        st = client.get("/api/mcp")
        row = next((s for s in st.json() if s.get("name") == "files"), {})
        check("状态接口带 verified", row.get("verified") is True, f"ms={row.get('verify_ms')}")
    except Exception as exc:  # noqa: BLE001
        check("MCP 验活接口", False, f"{type(exc).__name__}: {exc}")

    print("== 7. 子代理任务树 ==")
    import time

    aid = main._agent_start(
        {"id": "ws_selftest"}, "摸清现状", {"conv_id": "conv_selftest", "_team": "t1"},
        "explore", ["src/a.py"], True, resume="",
    )
    row0 = main._AGENT_SESSIONS.get(aid) or {}
    check("派活即落 running 记录", row0.get("status") == "running" and row0.get("parent") == "conv_selftest", str(row0.get("status")))
    check("只读与写入范围入账", row0.get("readonly") is True and row0.get("write_scopes") == ["src/a.py"])
    main._agent_finish(aid, {"id": "ws_selftest"}, [], "调研结论", "explore", status="error")
    row1 = main._AGENT_SESSIONS.get(aid) or {}
    check("收尾保留任务元数据", row1.get("status") == "error" and row1.get("task") == "摸清现状" and row1.get("secs") is not None, str(row1.get("secs")))
    # 用一个假模型跑完整个子代理循环，确认派活时就能拿到 id、完成态正确回写
    orig_llm = main._llm_once

    async def _fake_llm(*args, **kwargs):
        return {"content": "子代理结论", "tool_calls": []}

    main._llm_once = _fake_llm
    try:
        ids: list[str] = []
        report = asyncio.run(main._run_ws_agent(
            {}, {"id": "ws_selftest", "path": str(BASE), "perm": "ask"},
            "查一下", {"conv_id": "conv_selftest"}, agent_id_out=ids,
        ))
        run_row = main._AGENT_SESSIONS.get(ids[0]) if ids else {}
        check("子代理循环完成并回写", bool(ids) and "子代理结论" in report
              and run_row.get("status") == "done" and run_row.get("parent") == "conv_selftest",
              str(run_row.get("status")))
    finally:
        main._llm_once = orig_llm
    try:
        from fastapi.testclient import TestClient

        cfg_disk = json.loads((BASE / "config.json").read_text(encoding="utf-8"))
        client2 = TestClient(main.app, headers={"X-Access-Token": str(cfg_disk.get("access_token") or "")})
        rr = client2.get("/api/agents?conv_id=conv_selftest")
        items = rr.json() if rr.status_code == 200 else []
        hit = next((x for x in items if x.get("id") == aid), {})
        check("状态接口按会话过滤", rr.status_code == 200 and bool(hit) and hit.get("team") == "t1", str(hit)[:120])
        miss = client2.post("/api/agents/ag_not_exist/retry")
        check("重试接口拒绝未知 id", miss.status_code == 404)
    except Exception as exc:  # noqa: BLE001
        check("子代理任务树接口", False, f"{type(exc).__name__}: {exc}")

    print("== 8. 浏览器桥 ws_browser ==")
    names = {t["function"]["name"] for t in main._UI_TOOLS}
    check("工具已注册", "ws_browser" in names and "ws_browser" in main._FAKE_TOOLS)
    try:
        from fastapi.testclient import TestClient

        cfg_disk = json.loads((BASE / "config.json").read_text(encoding="utf-8"))
        client3 = TestClient(main.app, headers={"X-Access-Token": str(cfg_disk.get("access_token") or "")})
        cbid = "conv_browser_selftest"
        st = client3.post("/api/browser/state", json={"conv_id": cbid, "state": {"score": "000200", "text": "连接中断", "log": ["F pressed"]}})
        check("状态回传接口", st.status_code == 200 and st.json().get("ok") is True, str(st.json())[:100])
        rstat = asyncio.run(main.run_tool({}, "ws_browser", {"action": "status"}, {"conv_id": cbid}))
        check("status 读回分数", rstat.get("ok") is True and "000200" in rstat.get("for_model", ""), rstat.get("summary", ""))
        rkey = asyncio.run(main.run_tool({}, "ws_browser", {"action": "key", "key": "F"}, {"conv_id": cbid}))
        check("key 下发事件", rkey.get("ok") is True and rkey.get("browser", {}).get("key") == "F", rkey.get("summary", ""))
        rplay = asyncio.run(main.run_tool({}, "ws_browser", {"action": "play", "js": "(function(){return 1})()"}, {"conv_id": cbid}))
        check("play 下发脚本", rplay.get("ok") is True and "return 1" in rplay.get("browser", {}).get("js", ""), rplay.get("summary", ""))
    except Exception as exc:  # noqa: BLE001
        check("浏览器桥接口", False, f"{type(exc).__name__}: {exc}")

    print("== 9. Prompt 缓存自适应 ==")
    try:
        import copy
        import promptcache as pc
        check("OpenAI 兼容端点不发显式标记", pc.use_explicit_cache("https://eazydata.org/v1", "deepseek-v4") is False)
        check("Anthropic 端点发显式标记", pc.use_explicit_cache("https://api.anthropic.com/v1", "claude-3") is True)
        msgs = [{"role": "system", "content": "你是助手"}, {"role": "user", "content": "hi"}]
        tools = [{"name": "a"}, {"name": "b"}]
        m2, t2 = copy.deepcopy(msgs), copy.deepcopy(tools)
        info = pc.apply_cache_control(m2, t2)
        check("断点打到 system + tools", info.get("applied") is True and info.get("breakpoints") == 2
              and "cache_control" in m2[0]["content"][0] and "cache_control" in t2[-1], str(info))
        check("原消息未被污染", isinstance(msgs[0]["content"], str) and "cache_control" not in tools[-1])
        rep = pc.stable_prefix_report([{"role": "system", "content": "当前 1796690000123 毫秒"}])
        check("前缀易变内容被识别", rep.get("ok") is False and bool(rep.get("issues")), str(rep))
    except Exception as exc:  # noqa: BLE001
        check("Prompt 缓存自适应", False, f"{type(exc).__name__}: {exc}")

    print("== 10. 结构化输出 JSON mode ==")
    try:
        import jsonmode as jm
        p = {"model": "m", "messages": []}
        check("json_object 加到副本不改原对象", "response_format" in jm.with_json_object(p) and "response_format" not in p)
        check("降级去掉 response_format", "response_format" not in jm.without_json_object(jm.with_json_object(p)))
        check("解析纯 JSON", jm.parse_json_object('{"search": true}') == {"search": True})
        check("解析代码块包裹", (jm.parse_json_object('```json\n{"search": false}\n```') or {}).get("search") is False)
        check("解析前后夹文字", (jm.parse_json_object('结论：{"search": true, "queries": ["x"]} 完毕') or {}).get("search") is True)
        check("老模型跳过 json mode", jm.supports_json_object("qwen-max") is False and jm.supports_json_object("deepseek-v4") is True)
    except Exception as exc:  # noqa: BLE001
        check("结构化输出 JSON mode", False, f"{type(exc).__name__}: {exc}")

    print("== 11. 知识库语义检索 ==")
    try:
        import semantic as sm
        check("numpy 可用", sm.available() is True)
        docs = [
            (1, "登录功能", "用户登录需要验证用户名密码，成功后跳转首页，使用JWT令牌保持会话"),
            (2, "支付模块", "订单支付接入微信支付和支付宝，支付成功后更新订单状态"),
            (3, "天气查询", "查询北京今天的天气温度和湿度，预报未来三天"),
        ]
        idx = sm.SemanticIndex()
        ok = idx.fit(docs)
        check("LSA 索引构建", ok is True)
        hit = idx.query("用户登入账号密码", top=3)
        check("语义命中登录文档", bool(hit) and hit[0][0] == 1, str(hit[:2]))
        hit2 = idx.query("今天气温多少", top=3)
        check("语义命中天气文档", bool(hit2) and hit2[0][0] == 3, str(hit2[:2]))
        b = idx.to_bytes()
        idx2 = sm.SemanticIndex.from_bytes(b)
        check("索引持久化 roundtrip", idx2 is not None and bool(idx2.query("天气温度", 2)), f"{len(b)} bytes")
    except Exception as exc:  # noqa: BLE001
        check("知识库语义检索", False, f"{type(exc).__name__}: {exc}")

    print("== 12. 截图视觉闭环 ==")
    try:
        from fastapi.testclient import TestClient
        cfg_disk = json.loads((BASE / "config.json").read_text(encoding="utf-8"))
        client4 = TestClient(main.app, headers={"X-Access-Token": str(cfg_disk.get("access_token") or "")})
        vcid = "conv_view_selftest"
        rshot = asyncio.run(main.run_tool({}, "ws_browser", {"action": "screenshot"}, {"conv_id": vcid}))
        check("screenshot 指令下发", rshot.get("ok") is True and rshot.get("browser", {}).get("action") == "screenshot", rshot.get("summary", ""))
        rview0 = asyncio.run(main.run_tool({}, "ws_browser", {"action": "view"}, {"conv_id": vcid}))
        check("无截图时 view 明确提示", rview0.get("ok") is False and "还没有截图" in rview0.get("summary", ""))
        png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg=="
        client4.post("/api/browser/state", json={"conv_id": vcid, "state": {"screenshot": png, "score": "100"}})
        rview = asyncio.run(main.run_tool({}, "ws_browser", {"action": "view"}, {"conv_id": vcid}))
        check("view 回投图片给模型", rview.get("ok") is True and len(rview.get("images") or []) == 1, rview.get("summary", ""))
        client4.post("/api/browser/state", json={"conv_id": vcid, "state": {"score": "200"}})
        rview2 = asyncio.run(main.run_tool({}, "ws_browser", {"action": "view"}, {"conv_id": vcid}))
        check("状态轮询不冲掉截图", rview2.get("ok") is True and len(rview2.get("images") or []) == 1, rview2.get("summary", ""))
    except Exception as exc:  # noqa: BLE001
        check("截图视觉闭环", False, f"{type(exc).__name__}: {exc}")

    print("== 13. 技能自动沉淀 ==")
    try:
        import skillauto as sa
        tr = sa.SequenceTracker()
        seq = ["ws_read_file", "ws_grep", "ws_edit_file", "ws_run_command"]
        for i in range(3):
            tr.record(f"conv_skill_{i}", seq)
        s1 = tr.pop_suggestion()
        check("重复工作流被识别", bool(s1) and s1.get("count") == 3 and "读文件" in s1.get("name", ""), str(s1.get("name") if s1 else None))
        check("生成可复用技能草稿", bool(s1) and "当用户要求类似任务" in s1.get("content", "") and "ws_edit_file" in s1.get("content", ""))
        s2 = tr.pop_suggestion()
        check("同源子序列不重复弹", s2 is None, str(s2.get("name") if s2 else None))
        from fastapi.testclient import TestClient
        cfg_disk = json.loads((BASE / "config.json").read_text(encoding="utf-8"))
        client5 = TestClient(main.app, headers={"X-Access-Token": str(cfg_disk.get("access_token") or "")})
        rr = client5.get("/api/skills/suggestions")
        check("建议回看接口", rr.status_code == 200 and rr.json().get("ok") is True, str(rr.json())[:100])
    except Exception as exc:  # noqa: BLE001
        check("技能自动沉淀", False, f"{type(exc).__name__}: {exc}")

    print("== 14. 跨会话长期目标 ==")
    try:
        cid = "conv_goal_selftest"
        r = asyncio.run(main.run_tool({}, "ws_goal", {"action": "start", "goal": "自检目标", "max_rounds": 5}, {"conv_id": cid}))
        check("目标启动", r.get("ok") is True and r.get("goal_event", {}).get("state") == "running", r.get("summary", ""))
        asyncio.run(main.run_tool({}, "ws_goal", {"action": "next"}, {"conv_id": cid}))
        # 模拟重启：清空内存后从 db 恢复
        main._GOALS.pop(cid, None)
        main._goals_load()
        restored = main._GOALS.get(cid) or {}
        check("重启后目标恢复", restored.get("goal") == "自检目标" and restored.get("state") == "running"
              and restored.get("rounds") == 1, str(restored)[:120])
        asyncio.run(main.run_tool({}, "ws_goal", {"action": "cancel"}, {"conv_id": cid}))
        main._GOALS.pop(cid, None)
        main._goals_delete(cid)
        main._goals_load()
        check("取消后不再恢复", cid not in main._GOALS)
    except Exception as exc:  # noqa: BLE001
        check("跨会话长期目标", False, f"{type(exc).__name__}: {exc}")

    print("== 15. 会话分支树数据持久化 ==")
    try:
        from fastapi.testclient import TestClient
        import time as _t
        main._init_db()  # 幂等：确保 parent_id 迁移列存在
        cfg_disk = json.loads((BASE / "config.json").read_text(encoding="utf-8"))
        client6 = TestClient(main.app, headers={"X-Access-Token": str(cfg_disk.get("access_token") or "")})
        root_id = "conv_tree_root_selftest"
        child_id = "conv_tree_child_selftest"
        now = int(_t.time() * 1000)
        rr = client6.post("/api/sync", json={
            "convs": [
                {"id": root_id, "title": "树根自检", "ts": now, "messages": [], "parentId": ""},
                {"id": child_id, "title": "分支自检", "ts": now, "messages": [], "parentId": root_id},
            ],
            "deleted_ids": [], "since": 0, "device": "selftest",
        })
        body = rr.json()
        check("sync 接受分支关系", rr.status_code == 200 and body.get("ok") is True, str(body)[:120])
        got = {c["id"]: c for c in body.get("convs", [])}
        check("子会话回传 parentId", got.get(child_id, {}).get("parentId") == root_id, str(got.get(child_id))[:120])
        rr2 = client6.post("/api/sync", json={"convs": [], "deleted_ids": [], "since": 0, "device": "selftest2"})
        got2 = {c["id"]: c for c in rr2.json().get("convs", [])}
        check("分支关系持久化到数据库", got2.get(child_id, {}).get("parentId") == root_id, str(got2.get(child_id))[:120])
        client6.post("/api/sync", json={"convs": [], "deleted_ids": [root_id, child_id], "since": 0, "device": "selftest"})
    except Exception as exc:  # noqa: BLE001
        check("会话分支树数据", False, f"{type(exc).__name__}: {exc}")

    print("== 16. 半成品自动续跑判定 ==")
    try:
        uf = main._looks_like_unfinished
        check("识别「未完成/下一步」", uf("已完成：定位并通读了主游戏代码。\n\n未完成 / 下一步：\n1. 注入自动驾驶脚本。") is True)
        check("识别「回继续」", uf("回「继续」我就接着读 data.js 确认关卡数，然后注入自动驾驶脚本开打。") is True)
        check("识别「还没真正开始」", uf("通读了核心逻辑，但还没真正开始玩，下一步需要注入驾驶脚本。") is True)
        check("正常完成不误判", uf("已完成：修复了登录接口的空指针，ws_run_command 退出码 0，测试全部通过。") is False)
        check("普通下一步建议不误判", uf("这个方案已经可用。下一步建议关注性能优化和错误提示文案。") is False)
        check("短句不误判", uf("未完成") is False)
    except Exception as exc:  # noqa: BLE001
        check("半成品自动续跑判定", False, f"{type(exc).__name__}: {exc}")

    print("\n结果：" + ("全部通过" if not FAILED else f"{len(FAILED)} 项失败：{', '.join(FAILED)}"))
    return 1 if FAILED else 0


if __name__ == "__main__":
    raise SystemExit(main())
