"""
AI 语音对话服务（OpenAI 兼容接口）

- /api/config  读写模型配置（Base URL / API Key / 模型）
- /api/models  拉取上游模型列表（连通性测试）
- /api/chat    流式对话（SSE 透传上游 delta）
- /api/asr     语音转文字（/audio/transcriptions）
- /api/tts     文字转语音（/audio/speech，返回 mp3）
"""

from __future__ import annotations

import asyncio
import base64
import contextlib
import copy
import difflib
import fnmatch
import hashlib
import importlib.util
import json
import os
import re
import secrets
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import uuid
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any

# ---------------------------------------------------------------- 依赖自检
# 必须放在第三方库导入之前：缺什么就地装什么（装进“当前正在运行的解释器”），
# 装完再继续导入，避免 ModuleNotFoundError 直接崩掉。
REQUIRED_DEPS: list[tuple[tuple[str, ...], str]] = [
    (("fastapi",), "fastapi"),
    (("uvicorn",), "uvicorn"),
    (("httpx",), "httpx"),
    (("python_multipart", "multipart"), "python-multipart"),  # FastAPI 的表单/文件上传
    (("websockets",), "websockets"),  # /api/realtime 实时语音中继
    (("cryptography",), "cryptography"),  # Web Push 加密 + VAPID 签名 + HTTPS 证书
    (("PIL",), "Pillow"),  # 图像输入压缩管线（vision_image.py）
]

MIRRORS = ("", "https://pypi.tuna.tsinghua.edu.cn/simple")


def _nowindow() -> int:
    """Windows 下让子进程不弹控制台窗口。

    电脑端（Electron / PyInstaller 无窗口模式）在进程内跑本服务，子进程默认会
    新建控制台闪一下——「手机连接」页每 15 秒轮询一次 frpc 状态（tasklist），
    不隐藏就会反复弹窗。非 Windows 返回 0，creationflags 传 0 无副作用。
    """
    return getattr(subprocess, "CREATE_NO_WINDOW", 0)


def _pip(args: list[str]) -> bool:
    cmd = [sys.executable, "-m", "pip", *args, "--disable-pip-version-check"]
    try:
        return subprocess.run(cmd, creationflags=_nowindow()).returncode == 0
    except Exception:
        return False


def _ensure_pkg(mods: tuple[str, ...], pkg: str) -> bool:
    """按需安装可选依赖（pdf/docx/xlsx 解析库），装进当前解释器。"""
    if any(importlib.util.find_spec(m) for m in mods):
        return True
    print(f"[依赖] {pkg} 首次使用，开始安装……", flush=True)
    for index in MIRRORS:
        args = ["install", pkg] + (["-i", index] if index else [])
        if _pip(args):
            break
    importlib.invalidate_caches()
    return any(importlib.util.find_spec(m) for m in mods)


def _missing_deps() -> list[str]:
    missing: list[str] = []
    for mods, pkg in REQUIRED_DEPS:
        if not any(importlib.util.find_spec(m) for m in mods):
            missing.append(pkg)
    return missing


def ensure_deps() -> None:
    missing = _missing_deps()
    if not missing:
        return
    print(f"[依赖] 缺少 {'、'.join(missing)}，开始自动安装……", flush=True)
    if not _pip(["--version"]):
        _pip(["install", "pip", "--upgrade"])
    for pkg in missing:
        for index in MIRRORS:
            args = ["install", pkg]
            if index:
                args += ["-i", index]
            print(f"[依赖] {sys.executable} -m pip {' '.join(args)}", flush=True)
            if _pip(args):
                break
    importlib.invalidate_caches()
    still = _missing_deps()
    if still:
        raise SystemExit(
            "[依赖] 安装失败，仍缺少：" + "、".join(still)
            + "\n请手动执行：" + sys.executable + " -m pip install " + " ".join(still)
        )
    print("[依赖] 安装完成，继续启动。", flush=True)


ensure_deps()

import httpx  # noqa: E402
from fastapi import FastAPI, File, Form, Query, Request, UploadFile, WebSocket, WebSocketDisconnect  # noqa: E402
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse  # noqa: E402
from fastapi.staticfiles import StaticFiles  # noqa: E402
from starlette.middleware.gzip import GZipMiddleware  # noqa: E402

import websearch  # noqa: E402
import mcpclient  # noqa: E402
import gitpanel  # noqa: E402 — 源代码管理面板的 Git 封装
import extensions  # noqa: E402 — Hooks 与自定义斜杠命令
import harness  # noqa: E402 — 轻量 Harness：进度容器 / 工具瀑布 / 角色白名单
import memory as memory_mod  # noqa: E402 — 分层记忆系统（user/project/session）
import skills as skills_mod  # noqa: E402 — 技能系统（frontmatter / 项目发现 / 渐进披露）
import mcpconfig  # noqa: E402 — MCP 作用域 / 项目 .mcp.json 发现 / 校验
import lspclient  # noqa: E402 — LSP 语义能力（跳定义 / 找引用 / 诊断）
import planmode  # noqa: E402 — 计划模式（先规划 → 批准 → 执行）
import loopguard  # noqa: E402 — 输出死循环兜底（文本复读 / 工具复读）
import toolchain  # noqa: E402 — 工具链自动发现（构建脚本 → 找编译器 → 挂 PATH）
import vision_image  # noqa: E402 — 图像输入管线（预算压缩 / 视觉 token 估算）
import promptcache  # noqa: E402 — Prompt 缓存自适应（显式 cache_control / 前缀稳定化校验）
import jsonmode  # noqa: E402 — 结构化输出（JSON mode）自适应：规划器等必须吐 JSON 的场景
import semantic  # noqa: E402 — 知识库语义检索（字符 n-gram TF-IDF + LSA，纯 numpy 离线）
import skillauto  # noqa: E402 — 技能自动沉淀（从重复工具序列里提炼可复用技能草稿）

_SKILL_TRACKER = skillauto.SequenceTracker()  # 进程内跨会话工具序列统计

# MCP 扩展工具管理器（见 mcpclient.py）：从 config 的 mcp_servers 惰性连接外部工具服务器
_mcp = mcpclient.McpManager()

BASE_DIR = Path(__file__).resolve().parent
# 可写数据目录（config.json / sessions.db / kb.db / 证书 / mcp_files）：
# 默认就是工程目录，行为与以前完全一致；打包成 EXE 时由启动器通过环境变量 AIVOICE_DATA
# 指到用户目录（%APPDATA%\AIVoice），避免往程序目录里写数据。
DATA_DIR = Path(os.environ.get("AIVOICE_DATA", "").strip() or BASE_DIR)
CONFIG_PATH = DATA_DIR / "config.json"
STATIC_DIR = BASE_DIR / "static"
DIST_DIR = BASE_DIR / "web" / "dist"
# 有前端构建产物就用它（Vue 版），否则回退到旧的 static/
WEB_DIR = DIST_DIR if (DIST_DIR / "index.html").exists() else STATIC_DIR
# 桌面端独立文件夹（desktop.py 拉起服务时用环境变量 AIVOICE_DESKTOP_DIR 告知
# 界面构建产物的位置）；直接跑 main.py（手机端）时无该变量，用工程内旧位置。
_desktop_env = os.environ.get("AIVOICE_DESKTOP_DIR", "").strip()
DESKTOP_DIR = Path(_desktop_env) if _desktop_env else (BASE_DIR / "desktop" / "dist")


def _current_desktop_dir() -> Path:
    """桌面界面目录：EXE 模式用 AIVOICE_DESKTOP_DIR，源码模式用工程内 desktop/dist。
    （界面轻量更新机制已移除：统一完整更新，避免旧 UI 覆盖层和新壳混装的怪状态）"""
    return DESKTOP_DIR

DEFAULT_CONFIG: dict[str, Any] = {
    "base_url": "https://api.openai.com/v1",
    "api_key": "",
    "model": "gpt-4o-mini",
    "system_prompt": "你是一个专业、友好的中文 AI 助手。回答清晰、完整，篇幅按问题需要决定，可以正常使用 Markdown（标题、列表、表格、代码块）。",
    "temperature": 0.7,
    "max_tokens": 0,
    "asr_model": "whisper-1",
    "tts_model": "tts-1",
    "tts_voice": "alloy",
    "tts_enabled": True,
    "search_mode": "auto",
    "vision_model": "step-1o-turbo-vision",
    "planner_model": "step-3.5-flash",
    "memory_notes": [],
    # 模型路由（④难度路由）：工作区编码会话自动切到这个模型 + thinking=high；空 = 跟随当前选择的模型
    "routing": {"coding_model": ""},
    "asr_stream_model": "step-asr-1.1-stream",
    "push_subscriptions": [],
    "vapid_public": "",
    "vapid_private": "",
    "jobs": [],
    "mcp_servers": [],
    "skills": [],  # 技能插件（插件中心）：{id, name, desc, content, enabled}，启用的会注入 system prompt
    "market_url": "https://gitee.com/SUM11123/aimyapp/raw/master/market/index.json",  # 技能/MCP 市场索引（Gitee 仓库可随时编辑）
    "prices": {},  # 用户自填 / 从站点拉取的单价：{模型: {in, cached_in, out, source}}（元/百万 tokens）
    "pairing_enabled": True,  # 「允许新手机配对」总开关（电脑端手机连接页可关）
    "pair_devices": [],  # 已信任手机：{id, name, platform, token_sha, added, last}；只存设备令牌的哈希
    "public_url": "",  # 公网隧道地址，如 https://www.xxx.nyat.app:26381（Sakura TCP 隧道 → 本地 8443）
    "tunnel_port": 8443,  # 固定本地回源端口（纯 HTTP）：Sakura「自动 HTTPS」在节点终结 TLS 后回源到这里；0 = 关闭
    "https_port": 8444,  # 本地 HTTPS 监听端口（局域网加密访问，需手机装一次本地证书）；0 = 关闭
    "tunnel_on": True,  # 远程通道（Sakura frpc）期望状态：服务启动时按它拉起；关只由用户在面板操作
}

# ---------------------------------------------------------------- 费用估算（单价表）
# 内置单价：人民币元 / 百万 tokens，格式 (输入, 缓存命中输入, 输出)。
# 来源：阶跃星辰开放平台「API 定价」https://platform.stepfun.com/docs/zh/guides/pricing/details（2026-11-26 核对）
BUILT_IN_PRICES: dict[str, tuple[float, float, float]] = {
    "step-5-preview": (7.0, 0.70, 20.0),
    "step-3.7-flash": (1.35, 0.27, 8.1),
    "step-3.5-flash": (0.7, 0.14, 2.1),
    "step-3.5-flash-2603": (0.7, 0.14, 2.1),
    "step-1o-turbo-vision": (2.5, 0.5, 8.0),
}
PRICE_SOURCE_OFFICIAL = "阶跃官方价目（2026-11-26）"


def lookup_price(cfg: dict[str, Any], model: str) -> tuple[float, float, float, str] | None:
    """查某模型单价（元/百万 tokens）：先看用户自填/站点拉取的，再查内置表。返回 (输入, 缓存命中, 输出, 来源)。"""
    m = str(model or "").strip()
    if not m:
        return None
    custom = cfg.get("prices") if isinstance(cfg.get("prices"), dict) else {}
    for table, source in ((custom, ""), (BUILT_IN_PRICES, PRICE_SOURCE_OFFICIAL)):
        hit = table.get(m) if isinstance(table, dict) else None
        if hit is None and isinstance(table, dict):
            # 没有精确匹配就按「最长前缀」找：step-3.5-flash-xxxx → step-3.5-flash
            for key in sorted((k for k in table if isinstance(k, str) and k and m.startswith(k + "-")), key=len, reverse=True):
                hit = table[key]
                break
        if hit is None:
            continue
        try:
            if isinstance(hit, dict):
                pin = float(hit.get("in") or 0)
                pcached = float(hit.get("cached_in") or hit.get("in") or 0)
                pout = float(hit.get("out") or 0)
                src = str(hit.get("source") or "自定义单价")
            else:
                pin, pcached, pout = (float(x) for x in hit)
                src = PRICE_SOURCE_OFFICIAL
        except (TypeError, ValueError):
            return None
        return pin, pcached, pout, (source or src)
    return None


def estimate_cost(cfg: dict[str, Any], model: str, prompt: int, completion: int, cached: int) -> tuple[float | None, str]:
    """按单价表估算一次调用的费用（元）。单价表没收录时返回 (None, 原因)。"""
    price = lookup_price(cfg, model)
    if price is None:
        return None, "单价表未收录"
    pin, pcached, pout, source = price
    prompt = int(prompt or 0)
    cached = max(0, min(int(cached or 0), prompt))
    cost = ((prompt - cached) * pin + cached * pcached + int(completion or 0) * pout) / 1_000_000
    return cost, source


def _usage_of(obj: dict[str, Any]) -> dict[str, int] | None:
    """从流式末包 / 非流式响应里取 token 用量，兼容 OpenAI、阶跃及其它国产接口的字段名。"""
    u = obj.get("usage") if isinstance(obj, dict) else None
    if not isinstance(u, dict):
        return None
    prompt = int(u.get("prompt_tokens") or u.get("input_tokens") or 0)
    completion = int(u.get("completion_tokens") or u.get("output_tokens") or 0)
    if not prompt and not completion:
        return None
    details = u.get("prompt_tokens_details") if isinstance(u.get("prompt_tokens_details"), dict) else {}
    cached = int(
        details.get("cached_tokens")
        or u.get("prompt_cache_hit_tokens")  # 阶跃：缓存命中的输入 tokens
        or u.get("cached_tokens")
        or 0
    )
    return {"prompt": prompt, "completion": completion, "cached": cached}

# ------------------------------------------------- 模型能力 / 上下文窗口推断
# 能力标签：vision 看图 · image 生图 · audio 语音 · video 视频 · reasoning 推理 · realtime 实时
CAP_KEYS = ("vision", "image", "audio", "video", "reasoning", "realtime")

# 只做“明显命中”的推断，模糊的一律不猜，留给用户手动勾选。
# 生图/视频必须命中明确的生成类关键词，绝不能靠名字里带个 "image" 就贴标——
# search-image / image-remove / xxx-ocr 这类工具模型被误标成“能生图”，
# 用户真去让它画图时模型只会回答“我没有生成图片的能力”。
CAP_RULES: list[tuple[str, tuple[str, ...]]] = [
    ("image", (
        "dall-e", "dalle", "flux", "seedream", "imagen", "kolors", "midjourney", "mj-",
        "sd3", "sdxl", "stable-diffusion", "text2img", "txt2img", "image-gen", "imagegen",
        "cogview", "ideogram", "recraft", "playground-v", "wanx", "janus",
        "bailu-image", "-image", "text-to-image", "step-1x",
    )),
    ("video", ("sora", "veo", "kling", "hailuo", "runway", "pika", "cogvideo", "video-gen")),
    ("vision", (
        "-vl", "vl-", "vision", "-4v", "4.5v", "omni", "multimodal", "pixtral", "llava",
        "internvl", "minicpm-v", "gemini", "claude-3", "claude-4", "claude-sonnet", "claude-opus",
        "claude-haiku", "gpt-4o", "gpt-4.1", "gpt-5", "gpt-6", "step-1o", "step-1x", "step-1v",
        "qwen-vl", "qwen2-vl", "qwen2.5-vl", "qwen3-vl", "doubao-vision", "yi-vision",
        "sensenova", "sense-nova", "bailu-2.7-vl", "bailu-2.8-vl",
    )),
    ("audio", (
        "asr", "whisper", "transcribe", "sensevoice", "paraformer", "tts", "speech",
        "-audio", "audio-", "stepaudio", "cosyvoice", "voice-clone",
    )),
    ("realtime", ("realtime", "live-audio", "speech-to-speech")),
    ("reasoning", ("-think", "thinking", "reasoner", "deepseek-r", "qwq", "-r1", "r1-", "o1-", "o3-", "o4-")),
]

# 出现这些词的模型多半是检索/识别/编辑类工具，不能当生成模型
CAP_BLOCK = (
    "search", "ocr", "remove", "upscale", "matting", "segment", "caption",
    "embed", "rerank", "moderation", "detect", "parse", "edit", "describe",
)

# 上下文窗口（token），按前缀从具体到宽泛匹配，命中即返回
CTX_RULES: list[tuple[str, int]] = [
    ("bailu-2.7-1m", 1_000_000), ("-1m", 1_000_000), ("1m-", 1_000_000),
    ("sensenova", 1_000_000),  # 6.8 Flash 实际 1M 上下文，别按 128k 过早裁历史
    ("gemini", 1_000_000), ("claude", 200_000), ("gpt-4.1", 1_000_000),
    ("gpt-5", 400_000), ("gpt-6", 400_000), ("o1", 200_000), ("o3", 200_000), ("o4", 200_000),
    ("gpt-4o", 128_000), ("kimi", 256_000), ("deepseek", 128_000), ("glm", 128_000),
    ("qwen", 131_072), ("grok", 131_072), ("spark", 128_000), ("step-3", 128_000),
    ("step-5", 128_000), ("step-1o", 32_000), ("step-audio", 32_000),
]
DEFAULT_CTX = 128_000


def infer_caps(model: str) -> list[str]:
    low = (model or "").lower()
    if not low:
        return []
    utility = any(w in low for w in CAP_BLOCK)
    caps: list[str] = []
    for cap, words in CAP_RULES:
        if cap in ("image", "video") and utility:
            continue
        if any(w in low for w in words):
            caps.append(cap)
    # 生图模型通常不擅长看图，避免同时打两个标
    if "image" in caps and "vision" in caps:
        caps.remove("vision")
    return caps


def infer_ctx(model: str) -> int:
    low = (model or "").lower()
    for key, size in CTX_RULES:
        if key in low:
            return size
    return DEFAULT_CTX


THINK_LEVELS = ("auto", "off", "low", "medium", "high")


def provider_model_meta(prov: dict[str, Any]) -> dict[str, dict[str, Any]]:
    """把「用户覆盖」与「自动推断」合并成每个模型的有效元数据。"""
    stored = prov.get("model_meta") if isinstance(prov.get("model_meta"), dict) else {}
    out: dict[str, dict[str, Any]] = {}
    for model in prov.get("models") or []:
        meta = stored.get(model) if isinstance(stored.get(model), dict) else {}
        raw_caps = meta.get("caps")
        if isinstance(raw_caps, list):
            caps = [c for c in raw_caps if c in CAP_KEYS]
            custom_caps = True
        else:
            caps = infer_caps(model)
            custom_caps = False
        ctx = meta.get("ctx")
        ctx = int(ctx) if isinstance(ctx, int) and ctx > 0 else infer_ctx(model)
        thinking = meta.get("thinking")
        if thinking not in THINK_LEVELS:
            thinking = "auto"
        out[model] = {
            "caps": caps,
            "ctx": ctx,
            "thinking": thinking,
            "custom": custom_caps or bool(meta.get("ctx")),
        }
    return out


def resolve_thinking(cfg: dict[str, Any], model: str, override: Any = None) -> str:
    if isinstance(override, str) and override in THINK_LEVELS:
        return override
    for prov in cfg.get("providers") or []:
        if model in (prov.get("models") or []):
            meta = provider_model_meta(prov).get(model) or {}
            level = meta.get("thinking") or "auto"
            if level != "auto":
                return level
    level = cfg.get("thinking")
    return level if level in THINK_LEVELS else "auto"


def thinking_params(model: str, level: str) -> dict[str, Any]:
    """把统一的思考强度翻译成各家的请求字段。level 为 auto 时不加任何字段。"""
    low = (model or "").lower()
    if "sensenova" in low or "sense-nova" in low:
        # 商汤 6.8 Flash：思考默认开启且 thinking.type 只认 enabled，关不掉。
        # auto 时不注入任何字段，完全尊重用户/上游默认（用户可能就是要高强度思考），
        # 不做偷偷降档；只有用户显式选「关」时才映射到它支持的最低档。
        if level == "auto":
            return {}
        return {
            "reasoning_effort": {
                "off": "low", "low": "low", "medium": "medium", "high": "high",
            }.get(level, "low")
        }
    if level not in ("off", "low", "medium", "high"):
        return {}
    budget = {"low": 1024, "medium": 4096, "high": 16000}[level]
    if "claude" in low or "anthropic" in low:
        if level == "off":
            return {"thinking": {"type": "disabled"}}
        return {"thinking": {"type": "enabled", "budget_tokens": budget}}
    if "kimi" in low:
        # Moonshot 各系列思考开关不同（platform.kimi.com 模型参数参考）：
        # - K3（kimi-k3*）：顶层 reasoning_effort，low/high/max 三档；始终思考，off 档不发
        # - kimi-k2.7-code（含 highspeed）：始终思考不可关，没有可调字段，什么都不发
        # - 其它 K2.x（kimi-k2.6 等）：thinking {"type": enabled/disabled}，只有开关没有强度
        if "k3" in low:
            if level == "off":
                return {}
            return {"reasoning_effort": {"low": "low", "medium": "high", "high": "max"}[level]}
        if "k2.7" in low:
            return {}
        if "k2" in low:
            return {"thinking": {"type": "enabled" if level != "off" else "disabled"}}
        return {}
    if any(k in low for k in ("qwen", "glm", "hunyuan", "ernie")):
        params: dict[str, Any] = {"enable_thinking": level != "off"}
        if level != "off":
            params["thinking_budget"] = budget
        return params
    return {"reasoning_effort": {"off": "minimal"}.get(level, level)}


SEARCH_SYSTEM = (
    "\n\n【实时信息】今天是 {today}。\n"
    "下面是我刚刚通过联网搜索拿到的资料，请优先依据这些资料回答，"
    "并在用到的地方标注来源编号（如 [1]）。这些资料就是最新的实时信息，"
    "**不要回答“我无法联网/无法获取实时信息”**；资料没覆盖的部分说明不确定即可，不要编造。\n\n{context}"
)

NO_SEARCH_SYSTEM = (
    "\n\n【实时信息】今天是 {today}。如果用户问的是需要联网才能确认的实时信息，"
    "而你没有拿到资料，就直接说明当前无法核实，并给出可行的查询方向，不要编造。"
)

app = FastAPI(title="AI Voice Chat")


class SelectiveGZip:
    """只压缩静态资源，跳过 /api。

    SSE（text/event-stream）被 gzip 会攒包，首字反而更慢；
    TTS 的 mp3 本身已压缩，再压一遍纯属浪费。
    """

    def __init__(self, app):  # noqa: A002
        self.app = app
        self.gz = GZipMiddleware(app, minimum_size=1024)

    async def __call__(self, scope, receive, send):
        if scope.get("type") == "http" and not str(scope.get("path", "")).startswith("/api/"):
            await self.gz(scope, receive, send)
        else:
            await self.app(scope, receive, send)


app.add_middleware(SelectiveGZip)


class AccessAuth:
    """所有 /api/* 都要带访问口令：优先 X-Access-Token 头，兼容 ?token= 查询参数。

    静态页面与证书下载不拦（页面本身不含密钥，前端拿到口令后才调 /api）。
    隧道把服务暴露到公网后，拿到 URL 的陌生人没有口令就无法消耗你的 Key。
    """

    def __init__(self, app):  # noqa: A002
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope.get("type") in ("http", "websocket") and str(scope.get("path", "")).startswith("/api/"):
            # 扫码配对的前两步是公开的：安全依赖一次性加入码 + 电脑端人工核对确认码，
            # 通过之后才签发设备令牌，令牌才有权访问其余 /api
            if scope.get("path") in ("/api/pair/join", "/api/pair/poll"):
                await self.app(scope, receive, send)
                return
            # 预览静态资源：token 在路径段里（相对资源会丢 query），由路由自己校验
            if str(scope.get("path", "")).startswith("/api/preview/"):
                await self.app(scope, receive, send)
                return
            token = ""
            for key, value in scope.get("headers") or []:
                if key == b"x-access-token":
                    token = value.decode("latin-1").strip()
                    break
            if not token:
                qs = urllib.parse.parse_qs(scope.get("query_string", b"").decode("utf-8", "ignore"))
                token = (qs.get("token") or [""])[0].strip()
            ok = _token_ok(token)  # 主口令或任一已信任设备的令牌
            if not ok:
                if scope.get("type") == "websocket":
                    await send({"type": "websocket.close", "code": 1008})
                else:
                    resp = JSONResponse(
                        {"ok": False, "error": "需要访问口令（服务端启动日志或设置页可查看）"},
                        status_code=401,
                    )
                    await resp(scope, receive, send)
                return
        await self.app(scope, receive, send)


app.add_middleware(AccessAuth)


# ---------------------------------------------------------------- 配置读写
# 每条消息都会读一次配置，磁盘 IO + JSON 解析其实没必要重复做；
# 用 mtime 做缓存键，写文件后 mtime 变化会自动失效。
_cfg_cache: dict[str, Any] = {"mtime": None, "data": None}


def load_config() -> dict[str, Any]:
    try:
        mtime = CONFIG_PATH.stat().st_mtime
    except OSError:
        mtime = None
    if mtime is not None and _cfg_cache["data"] is not None and _cfg_cache["mtime"] == mtime:
        # 调用方会就地改配置，必须返回副本
        return copy.deepcopy(_cfg_cache["data"])
    cfg = dict(DEFAULT_CONFIG)
    if CONFIG_PATH.exists():
        try:
            cfg.update(json.loads(CONFIG_PATH.read_text(encoding="utf-8")))
        except Exception:
            pass
    # 旧版本 8443 是本地 HTTPS（隧道直传）；现在 8443 归隧道回源（纯 HTTP），HTTPS 挪到 8444
    if int(cfg.get("https_port") or 0) == 8443 and int(cfg.get("tunnel_port") or 8443) == 8443:
        cfg["https_port"] = 8444
    if mtime is not None:
        _cfg_cache["mtime"] = mtime
        _cfg_cache["data"] = copy.deepcopy(cfg)
    return cfg


def save_config(cfg: dict[str, Any]) -> None:
    CONFIG_PATH.write_text(json.dumps(cfg, ensure_ascii=False, indent=2), encoding="utf-8")
    _cfg_cache["data"] = None
    _cfg_cache["mtime"] = None


# ---------------- 模型能力记忆（自适应层） ----------------
# 同一个「运营商 + 模型」只需要探一次：原生 function calling 能不能用。
# 探到不支持就把 tools 从请求里拿掉，改用文本工具协议（能力不降级，只是换通道）；
# 探到支持就记住，下次不再浪费一次 400 往返。结果落在 config.model_caps。
def _caps_key(pid: str, model: str) -> str:
    return f"{pid}|{model}"


def _caps_of(cfg: dict[str, Any], pid: str, model: str) -> dict[str, Any]:
    caps = cfg.get("model_caps")
    if not isinstance(caps, dict) or not pid:
        return {}
    row = caps.get(_caps_key(pid, model))
    return row if isinstance(row, dict) else {}


def _caps_save(cfg: dict[str, Any], pid: str, model: str, **kv: Any) -> None:
    """只在结论变化时落盘，避免每轮对话都重写 config.json。"""
    if not pid or not model:
        return
    caps = cfg.get("model_caps")
    if not isinstance(caps, dict):
        caps = {}
        cfg["model_caps"] = caps
    key = _caps_key(pid, model)
    cur = caps.get(key) if isinstance(caps.get(key), dict) else {}
    if all(cur.get(k) == v for k, v in kv.items()):
        return
    cur.update(kv)
    cur["at"] = int(time.time())
    caps[key] = cur
    try:
        save_config(cfg)
    except Exception as exc:  # noqa: BLE001
        print(f"[caps] 保存失败: {exc}", flush=True)


def _caps_clear(cfg: dict[str, Any], pid: str, model: str) -> None:
    """忘掉之前的结论（文本协议失败时用：下一次重新试原生 tools，别被错误记忆锁死）。"""
    caps = cfg.get("model_caps")
    if not isinstance(caps, dict) or not pid:
        return
    key = _caps_key(pid, model)
    if key in caps:
        caps.pop(key, None)
        try:
            save_config(cfg)
        except Exception:  # noqa: BLE001
            pass


def _ensure_access_token() -> str:
    """取（或首次生成）本服务的访问口令。所有 /api/* 都必须带上它。"""
    cfg = load_config()
    token = (cfg.get("access_token") or "").strip()
    if not token:
        token = secrets.token_urlsafe(18)
        cfg["access_token"] = token
        save_config(cfg)
        print("[鉴权] 已生成访问口令（手机端首次打开要填一次；iOS 快捷指令用 ?token= 传参）：", token, flush=True)
    return token


def _sha256_hex(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def _token_ok(token: str) -> bool:
    """主口令或任一已信任设备的令牌都算通过。设备令牌由配对流程签发，可随时在电脑端吊销。"""
    token = (token or "").strip()
    if not token:
        return False
    try:
        if secrets.compare_digest(token, _ensure_access_token()):
            return True
    except Exception:
        pass
    digest = _sha256_hex(token)
    for dev in load_config().get("pair_devices") or []:
        if isinstance(dev, dict) and dev.get("token_sha") == digest:
            return True
    return False


def _master_required(request: Request) -> JSONResponse | None:
    """配对管理接口只认主口令：设备令牌不能批准别的设备，也不能改服务器配置。"""
    token = (request.headers.get("x-access-token") or request.query_params.get("token") or "").strip()
    try:
        if token and secrets.compare_digest(token, _ensure_access_token()):
            return None
    except Exception:
        pass
    return JSONResponse({"ok": False, "error": "该操作需要在电脑端执行（主口令）"}, status_code=403)


def bootstrap_first_run() -> None:
    """新电脑首次启动（还没有 config.json）时，把访问口令在控制台里定下来。

    克隆仓库后 config.json 不会跟着来（里面有密钥，不入库）；如果这时静默生成随机口令，
    用户在手机上就永远拿不到它。所以：优先用环境变量 AI_VOICE_TOKEN 固定口令；
    否则在交互终端里让用户自己设一个（直接回车则自动生成随机口令），
    保证“克隆 -> 启动 -> 手机输口令”这条链路走得通。
    """
    env_token = (os.environ.get("AI_VOICE_TOKEN") or "").strip()
    if env_token:
        cfg = load_config()
        if (cfg.get("access_token") or "").strip() != env_token:
            cfg["access_token"] = env_token
            save_config(cfg)
            print("[鉴权] 已按环境变量 AI_VOICE_TOKEN 固定访问口令", flush=True)
        return
    if CONFIG_PATH.exists():
        return
    print("[首次启动] 没有发现 config.json（新电脑克隆后的正常现象），开始初始化配置。", flush=True)
    token = ""
    try:
        if sys.stdin is not None and sys.stdin.isatty():
            token = input("[首次启动] 请设置访问口令（手机浏览器首次打开要输入；直接回车 = 自动生成随机口令）: ").strip()
    except Exception:
        token = ""
    cfg = load_config()
    if token:
        cfg["access_token"] = token
        save_config(cfg)
        print(f"[鉴权] 已使用你设置的访问口令：{token}", flush=True)
    else:
        _ensure_access_token()


def urllib_host(url: str) -> str:
    try:
        host = re.sub(r"^https?://", "", (url or "").strip())
        return host.split("/")[0]
    except Exception:
        return ""


def mask_key(key: str) -> str:
    key = (key or "").strip()
    if not key:
        return ""
    return key[:4] + "•" * 6 + key[-4:] if len(key) > 10 else "•" * 8


PROVIDER_FIELDS = ("base_url", "api_key", "vision_model", "planner_model", "asr_model", "tts_model", "tts_voice")


def normalize_config(cfg: dict[str, Any]) -> dict[str, Any]:
    """老配置（单运营商）自动迁移成 providers 结构。"""
    providers = cfg.get("providers")
    if not isinstance(providers, list):
        providers = []
    if not providers:
        pid = "default"
        providers = [{
            "id": pid,
            "name": urllib_host(cfg.get("base_url") or "") or "默认运营商",
            "base_url": cfg.get("base_url") or "",
            "api_key": cfg.get("api_key") or "",
            "models": [cfg["model"]] if cfg.get("model") else [],
            "vision_model": cfg.get("vision_model") or "",
            "planner_model": cfg.get("planner_model") or "",
            "asr_model": cfg.get("asr_model") or "",
            "tts_model": cfg.get("tts_model") or "",
            "tts_voice": cfg.get("tts_voice") or "",
        }]
    for p in providers:
        p.setdefault("models", [])
        if not isinstance(p.get("model_meta"), dict):
            p["model_meta"] = {}
        if p.get("name") in ("", "默认运营商", "https:", "http:", "https", "http") and p.get("base_url"):
            p["name"] = urllib_host(p["base_url"])
        for f in PROVIDER_FIELDS:
            p.setdefault(f, "")

    active = cfg.get("active") if isinstance(cfg.get("active"), dict) else {}
    pid = active.get("provider") if active.get("provider") in {p["id"] for p in providers} else providers[0]["id"]
    cur = next(p for p in providers if p["id"] == pid)
    model = active.get("model") or cfg.get("model") or (cur["models"][0] if cur["models"] else "")
    cfg["providers"] = providers
    cfg["active"] = {"provider": pid, "model": model}

    # 旧字段同步成“当前运营商”的值，其他逻辑无需改动
    cfg["base_url"] = cur.get("base_url", "")
    cfg["api_key"] = cur.get("api_key", "")
    cfg["model"] = model
    for f in ("vision_model", "planner_model", "asr_model", "tts_model", "tts_voice"):
        if cur.get(f):
            cfg[f] = cur[f]
    return cfg


def apply_active(cfg: dict[str, Any], provider_id: str, model: str) -> dict[str, Any]:
    providers = cfg.get("providers") or []
    cur = next((p for p in providers if p["id"] == provider_id), None)
    if not cur:
        return cfg
    cfg["active"] = {"provider": provider_id, "model": model}
    cfg["base_url"] = cur.get("base_url", "")
    cfg["api_key"] = cur.get("api_key", "")
    cfg["model"] = model
    for f in ("vision_model", "planner_model", "asr_model", "tts_model", "tts_voice"):
        if cur.get(f):
            cfg[f] = cur[f]
    return cfg


def public_config(cfg: dict[str, Any]) -> dict[str, Any]:
    cfg = normalize_config(cfg)
    key = cfg.get("api_key") or ""
    out = {k: v for k, v in cfg.items() if k not in ("api_key", "providers", "mcp_servers", "skills")}
    out["api_key"] = mask_key(key)
    out["has_key"] = bool(key)
    # 已通过口令鉴权才会走到这里，回显口令给设置页展示/复制
    out["access_token"] = (cfg.get("access_token") or "").strip()
    out["vapid_public"] = (cfg.get("vapid_public") or "").strip()
    out["push_count"] = len(cfg.get("push_subscriptions") or [])
    out["providers"] = [
        {
            "id": p["id"],
            "name": p.get("name") or p["id"],
            "base_url": p.get("base_url", ""),
            "api_key": mask_key(p.get("api_key", "")),
            "has_key": bool((p.get("api_key") or "").strip()),
            "models": p.get("models", []),
            "model_meta": provider_model_meta(p),
            "vision_model": p.get("vision_model", ""),
            "planner_model": p.get("planner_model", ""),
        }
        for p in cfg["providers"]
    ]
    return out


def api_root(cfg: dict[str, Any]) -> str:
    url = (cfg.get("base_url") or "").strip().rstrip("/")
    if not url:
        raise ValueError("请先在设置中填写 Base URL")
    if not re.match(r"^https?://", url):
        url = "https://" + url
    for suffix in ("/chat/completions", "/completions", "/models", "/audio/speech", "/audio/transcriptions"):
        if url.endswith(suffix):
            url = url[: -len(suffix)]
            break
    if not re.search(r"/v\d+[a-z0-9]*$", url):
        url = url + "/v1"
    return url


def auth_headers(cfg: dict[str, Any]) -> dict[str, str]:
    # 部分国内中转（bailu / easydata）对 python-httpx 默认 UA 直接回 403，
    # 带一个常规浏览器 UA 才能通；对官方接口无副作用。
    headers = {
        "Content-Type": "application/json",
        "Accept": "application/json",
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    }
    key = (cfg.get("api_key") or "").strip()
    if key:
        headers["Authorization"] = f"Bearer {key}"
    return headers


def sse(obj: dict[str, Any]) -> str:
    return "data: " + json.dumps(obj, ensure_ascii=False) + "\n\n"


TIMEOUT = httpx.Timeout(connect=20.0, read=300.0, write=120.0, pool=20.0)

# 语音接口共用连接池：原来每句 TTS 都新建 client，等于每句重做一次 TLS 握手
_http_client: httpx.AsyncClient | None = None


def http_client() -> httpx.AsyncClient:
    global _http_client
    if _http_client is None or _http_client.is_closed:
        _http_client = httpx.AsyncClient(
            timeout=httpx.Timeout(connect=10.0, read=120.0, write=60.0, pool=10.0),
            limits=httpx.Limits(max_connections=32, max_keepalive_connections=16),
        )
    return _http_client

PLANNER_PROMPT = """你是联网检索规划器。判断用户最后一句是否需要联网才能答好，并改写成 1-3 条精准搜索词。

只输出一行 JSON，不要解释、不要代码块：
{"search": true, "queries": ["查询1", "查询2"]}

判断标准：
- true（需要实时信息）：新闻、近况、现状、最新动态、价格/多少钱、发布/上市、财报、业绩、比赛比分、天气、政策法规、股价汇率、人事变动、版本更新，以及任何"现在怎样了"的问题
- false（不需要）：常识问答、解释原理、写代码、数学计算、翻译、润色、闲聊

查询写法：
- 实体 + 关键限定词，不要整句、不要语气词、不要问号
- 中文优先；时效性问题可带"最新"或当前年份月份
- 最多 3 条，每条 ≤20 字，从不同角度覆盖（实体+事件 / 实体+时间 / 实体+对比）"""


def _extract_json(text: str) -> dict | None:
    if not text:
        return None
    m = re.search(r"\{.*\}", text, re.S)
    if not m:
        return None
    try:
        data = json.loads(m.group(0))
        return data if isinstance(data, dict) else None
    except Exception:
        return None


async def plan_search(cfg: dict[str, Any], question: str, history: list[dict[str, Any]]) -> dict[str, Any] | None:
    """让模型决定要不要搜、搜什么（失败返回 None，由调用方回退到规则判断）。"""
    model = (cfg.get("planner_model") or "step-3.5-flash").strip()
    _pprov = _provider_for_model(cfg, model) or {}
    if not _pprov:
        # 规划模型没被任何运营商托管（换过运营商后最常见）：直接走规则判断。
        # 不要回退到默认模型——规划器超时只有 1.8s，默认模型常是思考系（首字好几秒），
        # 回退只会每轮白等 1.8s 再超时，比直接跳过更慢。
        return None
    _pcfg = _pprov
    try:
        root = api_root(_pcfg)
    except ValueError:
        return None

    recent = []
    for item in history[-4:]:
        content = item.get("content")
        text = content if isinstance(content, str) else " ".join(
            p.get("text", "") for p in content if isinstance(p, dict) and p.get("type") == "text"
        )
        text = (text or "").strip()
        if text:
            recent.append(f"{item.get('role')}: {text[:80]}")

    payload = {
        "model": model,
        "messages": [
            {"role": "system", "content": PLANNER_PROMPT + f"\n\n当前日期：{datetime.now().strftime('%Y年%m月%d日')}。"
                                                           "改写查询时请用这个年份，不要用训练数据里的年份。"},
            {"role": "user", "content": ("上文：\n" + "\n".join(recent[-3:]) + "\n\n" if len(recent) > 1 else "")
             + f"最新问题：{question}"},
        ],
        "temperature": 0,
        "max_tokens": 96,
        "stream": False,
    }
    if "kimi" in model.lower():
        payload.pop("temperature", None)  # Kimi 锁死 temperature=1，带上直接 400
    # 结构化输出：规划器「只输出一行 JSON」正是 json_object 的适用场景。
    # 先带 response_format 试；上游不认（400）就去掉字段重试一次，绝不因优化让规划失败。
    use_json = jsonmode.supports_json_object(model)
    req_payload = jsonmode.with_json_object(payload) if use_json else payload
    try:
        res = await http_client().post(
            f"{root}/chat/completions",
            json=req_payload,
            headers=auth_headers(_pcfg),
            timeout=httpx.Timeout(1.8),  # 规划器只是锦上添花，不能拖慢首字
        )
        if res.status_code >= 400 and use_json:
            await res.aclose()
            req_payload = jsonmode.without_json_object(payload)
            res = await http_client().post(
                f"{root}/chat/completions",
                json=req_payload,
                headers=auth_headers(_pcfg),
                timeout=httpx.Timeout(1.8),
            )
        if res.status_code >= 400:
            return None
        data = res.json()
        message = ((data.get("choices") or [{}])[0].get("message") or {})
        content = message.get("content") or ""
        plan = (jsonmode.parse_json_object(content)
                or _extract_json(content)
                or jsonmode.parse_json_object(message.get("reasoning_content") or "")
                or _extract_json(message.get("reasoning_content") or ""))
        if not plan:
            return None
        queries = plan.get("queries")
        queries = [str(q).strip()[:40] for q in queries if str(q).strip()][:3] if isinstance(queries, list) else []
        if not queries and plan.get("search"):
            queries = [question.strip()[:40]]
        return {"search": bool(plan.get("search")), "queries": queries}
    except Exception:
        return None


# ---------------------------------------------------------------- 工具调用 + 生图
async def _llm_once(
    cfg: dict[str, Any],
    messages: list[dict[str, Any]],
    max_tokens: int = 800,
    model: str = "",
    timeout: float = 30.0,
    tools: list[dict[str, Any]] | None = None,
) -> dict[str, Any] | None:
    """一次性非流式调用（摘要压缩/子代理/规划用）。返回 message 字典，失败返回 None。
    关键：按模型路由到它所属的运营商——用顶层默认 endpoint 会把 Kimi/Claude 的子代理
    请求发到家，白挨一次 400 再 failover，甚至悄悄换成别家的模型。"""
    _lm = (model or cfg.get("planner_model") or cfg.get("model") or "").strip()
    _lprov = _provider_for_model(cfg, _lm) or {}
    if not _lprov:
        # 规划模型没被任何运营商托管（换过运营商后最常见）：回退到默认模型。
        # 不回退就会把这个不存在的模型发给当前运营商 → 404 → 返回 None，
        # 摘要压缩/复核/综合这些内部调用会一直静默失败。
        _fb = str(cfg.get("model") or "").strip()
        _fb_prov = _provider_for_model(cfg, _fb) if _fb else None
        if _fb_prov:
            _lm, _lprov = _fb, _fb_prov
    _lcfg = _lprov or cfg
    try:
        root = api_root(_lcfg)
    except ValueError:
        return None
    payload: dict[str, Any] = {
        "model": _lm,
        "messages": messages,
        "temperature": 0.3,
        "max_tokens": max_tokens,
        "stream": False,
    }
    if "kimi" in _lm.lower():
        payload.pop("temperature", None)  # Kimi 锁死 temperature=1，带上直接 400
    if tools:
        payload["tools"] = tools
    # 瞬时错误（网络抖动 / 429 / 5xx）重试一次：子代理和摘要压缩都走这里，
    # 一次抖动就返回 None 会让子代理直接「罢工」
    for attempt in range(2):
        try:
            res = await http_client().post(
                f"{root}/chat/completions",
                json=payload,
                headers=auth_headers(_lcfg),
                timeout=httpx.Timeout(timeout),
            )
            if res.status_code >= 400:
                if attempt == 0 and res.status_code in (429, 500, 502, 503, 504):
                    await asyncio.sleep(1.5)
                    continue
                return None
            return ((res.json().get("choices") or [{}])[0].get("message") or {})
        except Exception:
            if attempt == 0:
                await asyncio.sleep(1.5)
                continue
            return None
    return None


_SUMMARY_CACHE: dict[str, str] = {}


def _content_text(content: Any) -> str:
    """消息 content（字符串或多模态分片）→ 纯文本。"""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return " ".join(p.get("text", "") for p in content if isinstance(p, dict) and p.get("type") == "text")
    return ""


async def _summarize_history(cfg: dict[str, Any], dropped: list[dict[str, Any]], conv_id: str = "") -> str:
    """上下文压缩（Kimi Code 的 compaction）：被预算裁掉的早期对话 → 要点摘要。
    按内容哈希缓存：内存缓存 + sessions.db 落盘，重启后同一批被裁消息不会重复花 token。"""
    lines: list[str] = []
    for m in dropped:
        t = _content_text(m.get("content")).strip()
        if t:
            lines.append(f"{'用户' if m.get('role') == 'user' else '助手'}：{t[:300]}")
    text = "\n".join(lines)[:12000]
    if len(text) < 400:
        return ""
    key = hashlib.md5(text.encode()).hexdigest()
    if key in _SUMMARY_CACHE:
        return _SUMMARY_CACHE[key]
    if conv_id:
        saved = _mem.summary_get(conv_id, key)
        if saved:
            _SUMMARY_CACHE[key] = saved
            return saved
    msg = await _llm_once(
        cfg,
        [
            {
                "role": "system",
                "content": "你是对话压缩器。把给定的早期对话压缩成 300 字以内的「任务状态卡」，严格按四段输出：【目标】用户到底要解决什么；【已完成】改了哪些文件、跑了什么命令、结果（退出码）是什么；【关键决策与失败过的尝试】定过什么方案/为什么、哪些路试过不行（避免后续重蹈）；【下一步】还没做完的是什么、卡在哪。只输出卡片正文，不要多余寒暄。",
            },
            {"role": "user", "content": text},
        ],
        max_tokens=400,
        timeout=20.0,
    )
    out = ((msg or {}).get("content") or "").strip()
    if out:
        if len(_SUMMARY_CACHE) > 50:
            _SUMMARY_CACHE.clear()
        _SUMMARY_CACHE[key] = out
        if conv_id:
            _mem.summary_save(conv_id, key, out)
        print(f"[压缩] 早期对话 {len(dropped)} 条 → 摘要 {len(out)} 字（已落盘）", flush=True)
    return out
TOOLS_SPEC: list[dict[str, Any]] = [
    {
        "type": "function",
        "function": {
            "name": "web_search",
            "description": "联网搜索实时信息（新闻、价格、天气、版本、赛果、政策等）。当问题涉及实时/最新信息时调用，一次就够了。",
            "parameters": {
                "type": "object",
                "properties": {
                    "query": {"type": "string", "description": "搜索词，简洁精准，实体+限定词"},
                },
                "required": ["query"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "generate_image",
            "description": "根据文字描述生成一张图片。用户明确想要画图/生成图片/设计图/头像时调用。",
            "parameters": {
                "type": "object",
                "properties": {
                    "prompt": {"type": "string", "description": "画面描述，越具体越好（主体、风格、光线、构图）"},
                },
                "required": ["prompt"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "manage_reminders",
            "description": "创建/查看/取消定时提醒，到点推送通知到用户手机。相对时间（半小时后、明早八点）必须先按系统消息【当前时间】换算成 24 小时制 HH:MM。",
            "parameters": {
                "type": "object",
                "properties": {
                    "op": {"type": "string", "enum": ["add", "list", "cancel"], "description": "add=新建，list=查看全部，cancel=取消"},
                    "title": {"type": "string", "description": "提醒内容，如：喝水 / 给老板发周报 / 播报今日新闻"},
                    "time": {"type": "string", "description": "24小时制 HH:MM，如 08:30"},
                    "repeat": {"type": "string", "enum": ["daily", "weekly", "once"], "description": "daily=每天，weekly=每周指定日，once=只提醒一次；习惯类默认 daily，一次性用 once"},
                    "weekdays": {"type": "array", "items": {"type": "integer"}, "description": "repeat=weekly 时必填，1=周一…7=周日"},
                    "ai": {"type": "boolean", "description": "true=到点让 AI 围绕内容生成播报（适合新闻/天气/日报类），false=只推送提醒文字"},
                    "job_id": {"type": "string", "description": "cancel 时必填，来自 list 结果里的 id"},
                },
                "required": ["op"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "read_url",
            "description": "读取一个网页链接的正文内容。用户发来链接并希望了解/总结/分析网页内容时调用。一次读一个链接。",
            "parameters": {
                "type": "object",
                "properties": {
                    "url": {"type": "string", "description": "要读取的网页地址，https:// 开头"},
                },
                "required": ["url"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "search_knowledge",
            "description": "检索用户的私人资料库（笔记、文档、聊天记录等）。涉及「我的/我说过/我的资料里」的问题先检索再答；检索词 3-8 个字最有效。一次通常就够，最多换词再试一次；没有就如实说，不要编造。",
            "parameters": {
                "type": "object",
                "properties": {
                    "query": {"type": "string", "description": "检索关键词，3-8 个字最有效，多个词用空格分隔"},
                    "top": {"type": "integer", "description": "返回片段数，默认 5"},
                },
                "required": ["query"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "save_memory",
            "description": "把值得长期保留的信息存入记忆（跨会话生效）。分两层：用户级（user，跨所有项目，如个人偏好/身份）和项目级（project，只在这个工作区生效，如技术栈/测试命令/项目约定）。用户说「记住…」「以后…」「我喜欢…」时调用；发现项目特有约定时也主动存项目记忆。",
            "parameters": {
                "type": "object",
                "properties": {
                    "fact": {"type": "string", "description": "要记住的一句话，简洁明确，如：回答尽量简短 / 这个项目用 pnpm 不用 npm"},
                    "scope": {"type": "string", "enum": ["user", "project"], "description": "user=跨所有项目的用户记忆；project=只属于当前工作区的项目记忆（不传则绑定工作区时默认 project）"},
                    "kind": {"type": "string", "enum": ["fact", "preference", "decision", "person", "project", "note"], "description": "分类：事实/偏好/决定/人物/项目约定/其他"},
                    "tags": {"type": "array", "items": {"type": "string"}, "description": "可选标签，方便检索"},
                    "pinned": {"type": "boolean", "description": "是否置顶（置顶记忆优先注入且不易被预算裁掉）"},
                },
                "required": ["fact"],
            },
        },
    },
]


# ---------------- 工作区（AI 直接读写电脑文件夹） ----------------
# 待确认的写操作：confirm_id → {ev: 事件, ok: 用户是否批准}
_PENDING_CONFIRMS: dict[str, dict[str, Any]] = {}
# 等待用户拍板的选择题：choice_id → {ev: 事件, answer: 用户选择/自定义输入}
_PENDING_CHOICES: dict[str, dict[str, Any]] = {}

# 工作区专属工具：只在会话绑定了工作区时注入，工具内部不需要传工作区参数
_WS_TOOLS: list[dict[str, Any]] = [
    {
        "type": "function", "function": {
            "name": "ws_goal",
            "description": "目标模式（Kimi /goal 同款）：设一个目标，助手跨多轮自主推进直到达成/需要你决策/被取消。action=start/status/pause/resume/cancel/next。达成前不要停。",
            "parameters": {"type": "object", "properties": {
                "action": {"type": "string", "enum": ["start", "status", "pause", "resume", "cancel", "next"], "description": "操作"},
                "goal": {"type": "string", "description": "start：目标描述"},
                "criteria": {"type": "string", "description": "start：达成标准（怎么算完成）"},
                "max_rounds": {"type": "integer", "description": "start：最多几轮，默认 25"},
            }, "required": ["action"]},
        },
    },
    {
        "type": "function", "function": {
            "name": "ws_worktree",
            "description": "git worktree 隔离（EnterWorktree/ExitWorktree）：为并行子代理创建独立工作树，各改各的副本不抢文件。action=create 建 / list 列 / remove 删 / switch 切。",
            "parameters": {"type": "object", "properties": {
                "action": {"type": "string", "enum": ["create", "list", "remove", "switch"]},
                "name": {"type": "string", "description": "create：worktree 名（自动建分支）"},
                "path": {"type": "string", "description": "remove/switch：worktree 路径或名"},
            }, "required": ["action"]},
        },
    },
    {
        "type": "function", "function": {
            "name": "ws_send",
            "description": "给另一个子代理发消息（SendMessage）：用子代理汇报里的 ag_xxx id 或名字，续做/追问它，上下文不丢。",
            "parameters": {"type": "object", "properties": {
                "to": {"type": "string", "description": "目标子代理 id(ag_xxx) 或名字"},
                "message": {"type": "string", "description": "要发的内容"},
            }, "required": ["to", "message"]},
        },
    },
    {
        "type": "function", "function": {
            "name": "ws_team",
            "description": "Agent Team 多代理协作：建团队、加队友、给队友派活、看团队状态、解散。适合多个相关任务并行推进且需要互通。action=create/add/task/status/dissolve。",
            "parameters": {"type": "object", "properties": {
                "action": {"type": "string", "enum": ["create", "add", "task", "status", "dissolve"]},
                "name": {"type": "string", "description": "团队名"},
                "role": {"type": "string", "description": "add：队友角色"},
                "task": {"type": "string", "description": "task：派给队友的任务"},
                "to": {"type": "string", "description": "task：目标队友"},
            }, "required": ["action"]},
        },
    },
    {
        "type": "function", "function": {
            "name": "ws_usage",
            "description": "查看本次会话/全局的 token 用量和估算费用（对标 /usage）：按模型、按会话统计。",
            "parameters": {"type": "object", "properties": {
                "scope": {"type": "string", "enum": ["conv", "all"], "description": "conv=当前会话，all=全局"},
            }, "required": []},
        },
    },
    {
        "type": "function", "function": {
            "name": "ws_fork",
            "description": "从当前会话分叉出一个新会话（Fork），保留完整历史；可选只要最近 N 条。用于尝试不同方案不污染主对话。",
            "parameters": {"type": "object", "properties": {
                "title": {"type": "string", "description": "新会话标题"},
                "keep": {"type": "integer", "description": "保留最近多少条消息（0=全部）"},
            }, "required": []},
        },
    },
    {
        "type": "function", "function": {
            "name": "ws_compact",
            "description": "压缩当前会话上下文（Compact）：把早期对话摘要成一段前情提要，释放上下文窗口，保留关键决策。长对话快满时用。",
            "parameters": {"type": "object", "properties": {
                "keep": {"type": "integer", "description": "保留最近多少条原文不压缩"},
                "hint": {"type": "string", "description": "摘要时特别要保留什么"},
            }, "required": []},
        },
    },
    {
        "type": "function", "function": {
            "name": "ws_tool_search",
            "description": "按名字/用途查找工具并加载完整 schema（ToolSearch）：工具太多时使用，返回匹配的工具名与说明。",
            "parameters": {"type": "object", "properties": {
                "query": {"type": "string", "description": "要找的工具关键词，如 'git' '图片' '定时'"},
            }, "required": ["query"]},
        },
    },
    {
        "type": "function", "function": {
            "name": "ws_artifact",
            "description": "把 HTML/Markdown 发布成本地 artifact 文件（对标 Artifact）：在工作区生成可打开的独立页面，返回路径。",
            "parameters": {"type": "object", "properties": {
                "title": {"type": "string", "description": "artifact 标题"},
                "content": {"type": "string", "description": "HTML 或 Markdown 内容"},
                "format": {"type": "string", "enum": ["html", "md"], "description": "格式"},
            }, "required": ["title", "content"]},
        },
    },
    {
        "type": "function", "function": {
            "name": "ws_notify",
            "description": "给用户发一条通知（PushNotification）：任务完成/后台有事时推送到界面。",
            "parameters": {"type": "object", "properties": {
                "message": {"type": "string", "description": "通知内容"},
                "level": {"type": "string", "enum": ["info", "success", "warn"], "description": "级别"},
            }, "required": ["message"]},
        },
    },
    {
        "type": "function", "function": {
            "name": "ws_remote",
            "description": "生成一次性远程触发 token（RemoteTrigger）：把 token 给用户，手机/外部可通过 /api/remote?token=xxx 触发一条预设提示。",
            "parameters": {"type": "object", "properties": {
                "prompt": {"type": "string", "description": "触发时要执行的提示"},
                "ttl_sec": {"type": "integer", "description": "有效期秒数，默认 3600"},
            }, "required": ["prompt"]},
        },
    },
    {
        "type": "function", "function": {
            "name": "ws_wakeup",
            "description": "安排一次唤醒（ScheduleWakeup）：到点把指定提示作为新消息注入会话。与 ws_cron 的区别是只唤醒一次且绑定当前会话。",
            "parameters": {"type": "object", "properties": {
                "prompt": {"type": "string", "description": "唤醒时执行的提示"},
                "after_sec": {"type": "integer", "description": "多少秒后唤醒"},
            }, "required": ["prompt", "after_sec"]},
        },
    },
    {
        "type": "function", "function": {
            "name": "ws_channel",
            "description": "外部通道消息（Channels）：把消息发到已绑定的通道（本地=WebSocket 广播到所有端）。action=list/send。",
            "parameters": {"type": "object", "properties": {
                "action": {"type": "string", "enum": ["list", "send"]},
                "channel": {"type": "string", "description": "send：通道名（local）"},
                "message": {"type": "string", "description": "send：消息内容"},
            }, "required": ["action"]},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "ws_monitor",
            "description": "后台盯一个日志文件或命令输出，把新增内容逐行回报给模型（Claude Code Monitor 同款）。适合边改边看编译日志、盯服务输出、等某个关键字出现。action=start 启动 / stop 停止 / list 查看。启动后可用 ws_task_output 取累积输出。",
            "parameters": {"type": "object", "properties": {
                "action": {"type": "string", "enum": ["start", "stop", "list"], "description": "操作"},
                "path": {"type": "string", "description": "start：要盯的工作区内日志文件路径"},
                "pattern": {"type": "string", "description": "可选：只回报匹配这个正则的行"},
                "id": {"type": "string", "description": "stop：监控 id"},
            }, "required": ["action"]},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "ws_cron",
            "description": "会话内定时任务（Claude Code / Kimi Code Cron 同款）：action=create 创建（prompt 到点自动执行）/ list 列出 / delete 删除。间隔用秒或 cron 表达式。",
            "parameters": {"type": "object", "properties": {
                "action": {"type": "string", "enum": ["create", "list", "delete"], "description": "操作"},
                "prompt": {"type": "string", "description": "create：到点要执行的任务描述"},
                "every_sec": {"type": "integer", "description": "create：每隔多少秒执行一次"},
                "at": {"type": "string", "description": "create：一次性执行的 ISO 时间，如 2026-12-04T15:30"},
                "id": {"type": "string", "description": "delete：任务 id"},
            }, "required": ["action"]},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "ws_task_list",
            "description": "列出/查看后台任务与子代理（TaskList/TaskGet）：看有哪些后台命令、工作流、子代理在跑或已完成，拿到 id 后用 ws_task_output 取结果。",
            "parameters": {"type": "object", "properties": {
                "id": {"type": "string", "description": "可选：只看某个任务 id 的详情"},
            }, "required": []},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "ws_notebook_edit",
            "description": "编辑 Jupyter notebook 的单个单元格（NotebookEdit 同款）。先 ws_read_file 读 .ipynb，再用这个工具按 cell 序号替换源码。",
            "parameters": {"type": "object", "properties": {
                "path": {"type": "string", "description": ".ipynb 路径"},
                "cell": {"type": "integer", "description": "单元格序号（从 0 开始）"},
                "source": {"type": "string", "description": "新的单元格源码"},
            }, "required": ["path", "cell", "source"]},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "ws_read_media",
            "description": "读取工作区里的图片/视频文件基本信息（ReadMediaFile 同款）：返回尺寸、格式、大小。图片会作为附件发给模型看。",
            "parameters": {"type": "object", "properties": {
                "path": {"type": "string", "description": "工作区内的图片/视频路径"},
            }, "required": ["path"]},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "ws_list_dir",
            "description": "列出工作区某目录的文件和子目录。path 留空 = 根目录。",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": {"type": "string", "description": "相对工作区根目录的路径，留空 = 根目录，如 vendor/app"},
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "ws_read_file",
            "description": "读取工作区文本/代码文件（修改任何文件前必须先读）。大文件用 offset（起始行，1 起）+ limit（行数）分段读，返回带行号内容。",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": {"type": "string", "description": "相对工作区根目录的文件路径，如 src/main.c"},
                    "offset": {"type": "integer", "description": "从第几行开始读（1 起，可选）"},
                    "limit": {"type": "integer", "description": "读多少行（可选，配合 offset）"},
                },
                "required": ["path"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "ws_write_file",
            "description": "把完整新内容写入文件（不存在则创建，存在则整文件覆盖）。适合新建/整写；只改局部优先 ws_edit_file（省输出、不截断）。写大文件（>200 行）要分段：第一次正常写骨架，后续 append=true 逐段追加，每段落盘用户立刻看到进度，单段被截断也只重写那一段。写操作：默认弹确认卡，用户批准后落盘。",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": {"type": "string", "description": "相对工作区根目录的文件路径，如 src/main.c"},
                    "content": {"type": "string", "description": "完整的新文件内容（不是增量补丁）；append=true 时是本次要追加的片段"},
                    "append": {
                        "type": "boolean",
                        "description": "true = 追加到文件末尾（大文件分段写用），缺省 false = 整文件覆盖",
                    },
                },
                "required": ["path", "content"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "ws_edit_file",
            "description": "局部修改已有文件（首选）：edits=[{old,new}] 精确替换。old 必须与原文逐字符一致（含缩进换行）且在文件中唯一，不唯一就多带几行上下文；一次可传多段。比整文件重写省输出、不被截断。写操作：默认弹确认卡，批准后落盘。",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": {"type": "string", "description": "相对工作区根目录的文件路径，如 src/main.c"},
                    "edits": {
                        "type": "array",
                        "description": "要执行的替换列表，按顺序应用",
                        "items": {
                            "type": "object",
                            "properties": {
                                "old": {"type": "string", "description": "原文件中要替换的片段（逐字符一致、唯一）"},
                                "new": {"type": "string", "description": "替换后的内容"},
                            },
                            "required": ["old", "new"],
                        },
                    },
                },
                "required": ["path", "edits"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "ws_replace_in_files",
            "description": "跨文件批量查找替换：一次改掉工作区所有匹配（改名/换 API/统一文案），比逐文件编辑快得多。默认按字面量；regex=true 按正则（replacement 可用 \\1 分组引用）。include 过滤文件（如 *.py，逗号分隔），path 限定子目录。写操作：弹一张汇总确认卡（逐文件命中数），批准后批量落盘并逐文件自动备份。",
            "parameters": {
                "type": "object",
                "properties": {
                    "pattern": {"type": "string", "description": "要查找的内容（默认字面量；regex=true 时是正则表达式）"},
                    "replacement": {"type": "string", "description": "替换成什么（可以是空字符串 = 删除匹配内容）"},
                    "regex": {"type": "boolean", "description": "true = pattern 按正则表达式解析；缺省 false = 字面量"},
                    "ignore_case": {"type": "boolean", "description": "true = 忽略大小写；缺省 false"},
                    "include": {"type": "string", "description": "只处理这些文件（可选），如 *.py 或 *.c,*.h"},
                    "path": {"type": "string", "description": "只处理这个子目录（可选，留空 = 整个工作区）"},
                },
                "required": ["pattern", "replacement"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "ws_run_command",
            "description": "在工作区目录执行命令（cmd/powershell），返回输出。用于构建/测试/装依赖/查信息；写文件优先 ws_write_file。破坏性命令会被拦截。同步超时 60 秒；长任务（构建/起服务）传 background=true 转后台，用 ws_task_output 查进度。",
            "parameters": {
                "type": "object",
                "properties": {
                    "kind": {"type": "string", "enum": ["cmd", "powershell"], "description": "cmd=批处理命令，powershell=PowerShell 命令"},
                    "command": {"type": "string", "description": "要执行的命令，如 python --version 或 Get-ChildItem src"},
                    "background": {"type": "boolean", "description": "true = 后台运行（立即返回任务 ID，不等待）；缺省 false = 同步等待（≤60s）"},
                },
                "required": ["kind", "command"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "ws_toolchain",
            "description": "工具链自动发现与路径迁移。构建报「找不到命令」时先 detect：读 Makefile/CMakeLists/*.bat 找编译器名，从 PATH/环境变量/版本管理器/注册表/磁盘定位并验证，把目录挂进后续命令的 PATH。构建配置写死别的机器路径（如 D:/project/xxx 换到 D:/firstone）时用 action=relocate 自动批量迁移+备份，不要手工逐个替换。",
            "parameters": {
                "type": "object",
                "properties": {
                    "action": {
                        "type": "string",
                        "enum": ["detect", "find", "status", "relocate"],
                        "description": "detect=扫工程全自动找齐工具链（默认）；find=按名字搜指定工具；status=看已挂载的 PATH；relocate=自动把构建配置里写死的旧机器路径迁移到当前工程（先 dry_run=true 预览，再 false 落盘，自动备份）",
                    },
                    "names": {
                        "type": "array",
                        "items": {"type": "string"},
                        "description": "action=find 时要找的工具名，如 [\"make\",\"tc32-elf-gcc\"]",
                    },
                    "build_dir": {
                        "type": "string",
                        "description": "action=relocate 时构建配置的目录路径（含 makefile/.mk 的那个目录）",
                    },
                    "dry_run": {
                        "type": "boolean",
                        "description": "action=relocate 时：true=只预览不写文件（默认），false=正式迁移",
                    },
                    "old_prefix": {
                        "type": "string",
                        "description": "action=relocate 时旧路径前缀，留空=自动检测出现最多的那个",
                    },
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "ws_task_output",
            "description": (
                "查看 ws_run_command 后台任务的输出和进度（Kimi Code 的 TaskOutput 同款）。"
                "wait 传秒数可阻塞等待它跑完（最长 120 秒），一次调用就拿到最终结果+退出码，"
                "不要反复轮询浪费轮次。编译任务建议直接 wait=120 一次等到结果；"
                "未跑完会返回 still running，可再等一次。"
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "id": {"type": "string", "description": "后台任务 ID（ws_run_command background=true 返回的那个）"},
                    "wait": {"type": "integer", "description": "最多等待多少秒让它跑完（可选，0 = 立即返回当前输出）"},
                },
                "required": ["id"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "ws_grep",
            "description": "按正则搜索工作区文件内容，返回 文件:行号:内容。找函数、引用、配置首选，比逐个读文件快。",
            "parameters": {
                "type": "object",
                "properties": {
                    "pattern": {"type": "string", "description": "正则表达式，如 def main\\(|class .*Service"},
                    "path": {"type": "string", "description": "只搜这个子目录（可选，留空 = 整个工作区）"},
                    "include": {"type": "string", "description": "文件名过滤（可选），如 *.py、*.vue"},
                },
                "required": ["pattern"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "ws_glob",
            "description": "按通配符找工作区文件（如 **/*.vue、src/**/*.ts），返回路径列表。",
            "parameters": {
                "type": "object",
                "properties": {
                    "pattern": {"type": "string", "description": "通配符，如 **/*.py、src/**/*.vue"},
                },
                "required": ["pattern"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "ws_symbols",
            "description": "列出工作区的函数/类/组件等符号（文件:行号:定义），相当于工程目录的「函数索引」。开工前想快速知道某个模块里有什么、某个函数在哪个文件定义，用它一次看全，比反复 grep 快得多。query 传名字片段可只列出相关符号。",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": {"type": "string", "description": "只看这个子目录（可选，留空 = 整个工作区）"},
                    "include": {"type": "string", "description": "只看这些文件（可选），如 *.py 或 *.ts,*.vue"},
                    "query": {"type": "string", "description": "只列出名字包含该片段的符号（可选，不区分大小写）"},
                    "limit": {"type": "integer", "description": "最多返回多少条（默认 300，最大 800）"},
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "ws_definition",
            "description": "语义级「跳到定义」：给一个文件和行列号，返回该符号的定义位置（跨文件精确）。比 grep 准——能处理别名导入、继承、接口实现。改函数/类之前先跳到定义看清楚，避免改错。需要该语言有 language server（Python/TS/JS/Go/Rust），不支持的语言返回失败，此时改用 ws_grep。",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": {"type": "string", "description": "文件路径（相对工作区）"},
                    "line": {"type": "integer", "description": "行号，从 1 开始"},
                    "character": {"type": "integer", "description": "列号，从 1 开始（符号所在位置）"},
                },
                "required": ["path", "line", "character"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "ws_references",
            "description": "语义级「查找所有引用」：给一个符号的文件和行列号，返回全工程所有引用位置（跨文件）。改函数签名、重命名、删接口前必用——比 ws_grep 字符串搜索可靠得多，不会漏掉别名导入、接口实现、子类重写。include_declaration=true 时把定义本身也列上。需要 language server，不支持的语言返回失败。",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": {"type": "string", "description": "文件路径（相对工作区）"},
                    "line": {"type": "integer", "description": "行号，从 1 开始"},
                    "character": {"type": "integer", "description": "列号，从 1 开始"},
                    "include_declaration": {"type": "boolean", "description": "是否包含定义本身，默认 false"},
                },
                "required": ["path", "line", "character"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "ws_diagnostics",
            "description": "拿编译器/类型检查的真实诊断（错误、警告、行号），改完代码后必跑——比肉眼检查可靠。Python 用 pyright（能查出类型错误、未定义变量、参数不匹配），其它支持的语言用对应 language server。path 留空 = 整个工作区；返回按严重级别排序。诊断有错就先改错再汇报，不要假装成功。",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": {"type": "string", "description": "要检查的文件（相对工作区）；留空 = 整个工作区"},
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "ws_git",
            "description": "Git 版本管理（工作区是 git 仓库时可用）：status 看未提交改动，diff 看统计，log 看最近提交，commit 提交本地快照（不推送远程），branches 看分支，checkout 切/建分支。每完成一组验证通过的改动就 commit 一次，给用户回退的底气。注意：丢弃改动(discard)这种破坏性操作不要替用户做，让用户自己在「源代码管理」面板点。",
            "parameters": {
                "type": "object",
                "properties": {
                    "action": {"type": "string", "enum": ["status", "diff", "log", "commit", "branches", "checkout"], "description": "要做的 Git 操作"},
                    "message": {"type": "string", "description": "action=commit 时的提交说明，一句话，如：修复登录超时"},
                    "name": {"type": "string", "description": "action=checkout 时的分支名"},
                    "create": {"type": "boolean", "description": "action=checkout 时是否新建分支"},
                },
                "required": ["action"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "ws_review",
            "description": "派只读审阅者复查本轮改动（独立上下文）：自动拿到 git diff，专找 bug / 边界条件 / 回归风险 / 漏改的引用，不改任何文件，只回传问题清单。收尾前对较大改动调用一次，把明显错误挡在交付前。",
            "parameters": {
                "type": "object",
                "properties": {
                    "focus": {"type": "string", "description": "可选：重点审阅方向，如「并发与空指针」「协议兼容性」"},
                    "paths": {
                        "type": "array",
                        "items": {"type": "string"},
                        "description": "可选：只看这些文件/目录前缀（相对工作区），缩小范围",
                    },
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "ws_verify",
            "description": "对抗式完成判定：先做零成本确定性预检（改完有没有重跑绿验证），再派 3 个 skeptic 子代理并行试图驳斥「目标已达成」，多数票裁决。用于不确定是否真做完时——模型说'改好了'不算证据。返回 achieved / not_achieved / blocked 与具体缺口。",
            "parameters": {
                "type": "object",
                "properties": {
                    "goal": {"type": "string", "description": "要判定是否达成的目标（一段话；不填则用本轮用户最后一条消息）"},
                    "focus": {"type": "string", "description": "可选：重点核查方向，如「并发安全」「协议兼容」"},
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "ws_workflow",
            "description": "大规模编排（Claude Code Dynamic Workflows 同款）：把计划外化到服务端脚本，多代理 fan-out → 对抗交叉验证 → 综合，中间结果不进对话上下文，只回最终报告。适合代码库审计、批量迁移、多方案对比、需要交叉验证的调研。后台执行，会话保持可用，用 ws_task_output 取结果。",
            "parameters": {
                "type": "object",
                "properties": {
                    "goal": {"type": "string", "description": "总目标"},
                    "angles": {
                        "type": "array",
                        "items": {"type": "object", "properties": {
                            "task": {"type": "string", "description": "这一路要查/要做的事"},
                            "label": {"type": "string", "description": "短标题"},
                        }, "required": ["task"]},
                        "description": "2~8 路并行子任务（各自独立上下文）。",
                    },
                    "cross_check": {"type": "boolean", "description": "默认 true：每一路的结论再派一个 skeptic 独立复核，驳不倒的才进最终报告。false 则只 fan-out + 综合。"},
                    "background": {"type": "boolean", "description": "默认 true：后台跑，立即返回 workflow_id；用 ws_task_output(id) 取结果。"},
                },
                "required": ["goal", "angles"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "ws_agent",
            "description": "派子代理独立完成子任务：有自己的上下文，在工作区读/搜/按需写，最后汇报结论。适合大范围调研（「找出所有用到 X 的地方并总结」）或独立批量改写。单个任务用它；一次要干好几件互不重叠的活，用 ws_agents 并行。写入跟随工作区权限（默认权限=只读，改动汇报给主代理执行）。",
            "parameters": {
                "type": "object",
                "properties": {
                    "task": {"type": "string", "description": "子任务描述：要调研的问题 + 期望的汇报内容"},
                    "paths": {
                        "type": "array",
                        "items": {"type": "string"},
                        "description": "可选：这个子代理负责的文件/目录前缀（如 src/auth、src/api）。给了就只允许写这些路径下的文件，防止和别的子代理抢同一个文件。",
                    },
                    "kind": {
                        "type": "string",
                        "enum": ["explore", "coder", "plan", "review"],
                        "description": "子代理类型：explore=只读快速调研；coder=默认可写；plan=只读出方案；review=只读审查。查问题用 explore，大范围改写用 coder，复杂改造先 plan。",
                    },
                    "resume": {
                        "type": "string",
                        "description": "可选：子代理会话 ID（汇报末尾的 ag_xxx）。续做上次任务时带上，它会记得之前的上下文，不用重新交代背景。",
                    },
                },
                "required": ["task"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "ws_agents",
            "description": "并行派多个子代理同时干活（Claude Code 的并行 subagent）：把一个大任务拆成几块互不重叠的子任务，一次全部发出，服务端并行执行，各自汇报，最后你汇总。比一个一个串行快得多。硬要求：各子任务的 paths 不能重叠（重叠会互相覆盖）。适合「同时改 4 个模块」「并行调研 3 个方向」「批量补齐 10 个文件」。",
            "parameters": {
                "type": "object",
                "properties": {
                    "tasks": {
                        "type": "array",
                        "description": "2~6 个子任务，每个都写清目标、期望产出、负责的路径",
                        "items": {
                            "type": "object",
                            "properties": {
                                "task": {"type": "string", "description": "子任务描述（做什么 + 期望汇报什么）"},
                                "paths": {
                                    "type": "array",
                                    "items": {"type": "string"},
                                    "description": "这个子任务负责的文件/目录前缀；写入会被限制在这些路径内",
                                },
                                "label": {"type": "string", "description": "给界面看的短标题，如「重构 auth 模块」"},
                            },
                            "required": ["task"],
                        },
                    },
                },
                "required": ["tasks"],
            },
        },
    },
]

# 常驻界面工具：每轮都带上（不受「工具」开关控制）。
# todo_write 是给界面画任务清单的进度工具，模型随时该能用。
_UI_TOOLS: list[dict[str, Any]] = [
    {
        "type": "function",
        "function": {
            "name": "ws_preview",
            "description": "在用户软件的右视图「预览」面板里打开一个网页让他直接看效果。用户说「在右侧预览/在右视图打开/给我看页面效果/测试网页」时必须用本工具，不要用 ws_run_command 调用 start/explorer/chrome 打开系统浏览器。传 http(s) 地址（如 http://localhost:5173，先确认服务已起）或工作区内 HTML 文件的相对路径（如 index.html）。打开后等用户反馈，不要自己假设效果。",
            "parameters": {
                "type": "object",
                "properties": {
                    "url": {"type": "string", "description": "http(s) 地址，或工作区内 HTML 文件的相对路径（如 dist/index.html）"},
                },
                "required": ["url"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "ws_browser",
            "description": "驱动右侧预览面板里的网页（工作区静态资源做的预览，同源可注入）。用户说「你帮我玩/自动测试通关/在右视图里点/按 F 开始」时用本工具，不要只给攻略，也不要说没法驱动。**例外：用户引用了「自进化引擎」技能、或要求用本地训练/后台进程通关时，严禁用本工具逐帧手操，必须用 ws_run_command(background=true) 启动 evolver/train.mjs。** action=play 时把自动驾驶逻辑写在 js 参数里（一段立即执行函数，可用 requestAnimationFrame 循环、window.__aivoiceLog() 记日志、window.__aivoiceStop() 停止；把关键数值写到 window.__aivoiceScore 方便 status 读回），脚本在页面里按帧率跑；action=status 读回分数/日志/DOM 摘要；key 派发按键；click 点击元素或坐标；eval 执行一小段 JS。**Canvas 游戏或状态读不到时：action=screenshot 截图 + action=view 把画面读进上下文，直接看图判断局面**——完整的视觉闭环。",
            "parameters": {
                "type": "object",
                "properties": {
                    "action": {"type": "string", "enum": ["key", "click", "eval", "play", "stop", "status", "screenshot", "view"], "description": "要做的浏览器操作；screenshot 截图 + view 读回图片"},
                    "key": {"type": "string", "description": "action=key：按键，如 F、ArrowLeft、Space、Enter"},
                    "type": {"type": "string", "enum": ["press", "down", "up"], "description": "action=key：按下/抬起/完整一击，默认 press"},
                    "selector": {"type": "string", "description": "action=click：CSS 选择器，优先用这个"},
                    "x": {"type": "number", "description": "action=click：横坐标（没有 selector 时用）"},
                    "y": {"type": "number", "description": "action=click：纵坐标（没有 selector 时用）"},
                    "js": {"type": "string", "description": "action=eval/play：要在预览页面里执行的 JavaScript；play 会注入自动驾驶循环"},
                },
                "required": ["action"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "ws_plan",
            "description": "提交实施计划供用户批准。只在计划模式下用：先用只读工具摸清工程，然后把要做的事拆成具体步骤（每步写清改哪个文件、做什么、怎么验证），调用本工具提交。系统会弹确认卡给用户，批准前不要动手。用户说「先规划/别动手/给方案」时进入计划模式。",
            "parameters": {
                "type": "object",
                "properties": {
                    "title": {"type": "string", "description": "计划标题，如「重构登录模块」"},
                    "steps": {"type": "array", "items": {"type": "string"}, "description": "按顺序的执行步骤，每步一句话（改哪个文件、做什么、怎么验证）"},
                },
                "required": ["title", "steps"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "use_skill",
            "description": "加载一个技能的完整指令再执行。system prompt 的「可用技能」里只给了名字和简介，判断某个技能适用于当前任务时，先调用这个工具把技能正文读进来，然后严格按技能要求做。别凭名字猜内容。",
            "parameters": {
                "type": "object",
                "properties": {
                    "name": {"type": "string", "description": "技能名（来自「可用技能」清单，支持大小写不敏感）"},
                },
                "required": ["name"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "show_widget",
            "description": "把一个 SVG 或 HTML 片段渲染成对话里的可视化卡片。【先选类型，这是最重要的一步】① 列清单/调用点/代码位置/逐条说明/分类归纳 → 必须用 HTML 分区卡（div + 等宽文字），不要用 SVG 流程图：HTML 文字能自动换行、能被用户选中复制、长代码行不会挤爆框。用彩色 div 块（紫#3C3489 绿#0F6E56 橙#854F0B 红#791F1F 底+浅字、圆角10px、padding 12px），每类一个块，块内每行「:行号 函数名 说明」，块间留 12px。② 流程/架构/时序/因果 → 才用 SVG，viewBox 以 '0 0 680 ' 开头。深色主题用浅色文字。配色按语义分色：紫=#3C3489/#CECBF6 总览、绿=#085041/#9FE1CB 步骤、橙=#854F0B/#FAC775 关键动作、红=#791F1F/#F7C1C1 返回值注意。排版严格遵守：字号只 15/14/13px（最小不低于 11px），字重只 400/500（禁 600/700），行高 1.6，代码用等宽字体，句子式大小写不用 emoji，扁平纯色禁渐变阴影，圆角≤12px，边框 0.5px，卡片间距 12px，每块文案一两行要短。【仅当用 SVG 时】安全区 x=40..640，连接 path 必须 fill=none，框内文字 dominant-baseline=central，长函数名必须截断或换行不要溢出框。",
            "parameters": {
                "type": "object",
                "properties": {
                    "title": {"type": "string", "description": "卡片标题，短、能区分本卡片"},
                    "widget_code": {"type": "string", "description": "raw SVG/HTML 片段。SVG 以 <svg 开头且 viewBox='0 0 680 H'；HTML 为不含 DOCTYPE/html/head/body 的 fragment。"},
                    "loading_messages": {"type": "array", "items": {"type": "string"}, "description": "可选：1~4 条加载提示，渲染时轮播"},
                },
                "required": ["title", "widget_code"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "todo_write",
            "description": "维护当前任务的步骤清单，界面实时显示。3 步以上的任务动手前先列完整计划；每完成一步把对应项 done 改 true；全部完成再确认一次。简单问答不要用。",
            "parameters": {
                "type": "object",
                "properties": {
                    "items": {
                        "type": "array",
                        "description": "完整的清单内容（每次全量提交）。已完成步骤保留原位置并把 done 设为 true。",
                        "items": {
                            "type": "object",
                            "properties": {
                                "text": {"type": "string", "description": "步骤描述，一句话，如：下载 v1.2.2 安装包并校验"},
                                "done": {"type": "boolean", "description": "该步骤是否已完成"},
                            },
                            "required": ["text", "done"],
                        },
                    },
                },
                "required": ["items"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "ask_choice",
            "description": "需要用户在明确选项里拍板时调用：多方案取舍、问答式选择题。界面弹方案卡，推荐项放第一位并标 recommended；用户选完或自定义回答后按结果继续。不要替他决定，也不要在正文里列一堆方案让他自己挑。最多 6 项。",
            "parameters": {
                "type": "object",
                "properties": {
                    "question": {
                        "type": "string",
                        "description": "要用户选择的问题，一句话，如：这个页面用哪种方案实现？",
                    },
                    "options": {
                        "type": "array",
                        "description": "2~6 个候选方案，按推荐程度从高到低排列。",
                        "items": {
                            "type": "object",
                            "properties": {
                                "id": {"type": "string", "description": "稳定短标识，如 a / b / c"},
                                "title": {"type": "string", "description": "方案名，6~14 字"},
                                "detail": {"type": "string", "description": "一句话说明做法、代价或效果"},
                                "recommended": {"type": "boolean", "description": "是否推荐；不填则默认第一项为推荐"},
                            },
                            "required": ["id", "title"],
                        },
                    },
                    "context": {"type": "string", "description": "可选：为什么需要用户选（取舍点、风险、已查到的事实）"},
                    "allow_custom": {"type": "boolean", "description": "是否允许用户输入自定义答案，默认 true"},
                },
                "required": ["question", "options"],
            },
        },
    },
]


# ---------------- 流式参数进度（长写入的实时预览） ----------------
# 模型生成 ws_write_file 的 content 参数时，arguments 是一段一段流过来的。
# 等整段 JSON 生成完才落盘，用户会盯着「正在写入 xxx」空等几十秒到几分钟（体感=卡死）。
# 这里把半截 JSON 里的字符串字段边流边解出来，实时下发「已写到第几行 + 尾部内容」，
# 界面就能像看打字机一样看着文件长出来。
_WRITE_ARG_TOOLS = ("ws_write_file", "ws_edit_file", "ws_replace_in_files")
# 参数里带「大段文本」的工具 → 该字段名。除了写文件，还有一种常见情况：
# 模型把整份文件塞进 ws_run_command 的 heredoc 里用命令行写盘（尤其是不想弹确认卡时），
# 同样是几十秒没有反馈，一样要实时预览。
_PREVIEW_ARG_KEYS: dict[str, str] = {
    "ws_write_file": "content",
    "ws_edit_file": "new",
    "ws_replace_in_files": "replacement",
    "ws_run_command": "command",
}


def _partial_arg_str(args: str, key: str) -> str:
    """从「还没生成完」的 JSON 参数串里取出某个字符串字段的当前值。

    不做严格 JSON 解析（半截 JSON 必然解析失败），只按结构定位 `"key" : "` 之后的内容，
    逐字符反转义，遇到未转义的收尾引号或流末尾就停。转义序列被切断（末尾单个反斜杠、
    \\u12 只到一半）时直接丢弃这半截，宁可少一个字也不吐出乱码。
    """
    if not args:
        return ""
    i = args.find('"' + key + '"')
    if i < 0:
        return ""
    j = args.find(":", i + len(key) + 2)
    if j < 0:
        return ""
    k = j + 1
    n = len(args)
    while k < n and args[k] in " \t\r\n":
        k += 1
    if k >= n or args[k] != '"':
        return ""
    k += 1
    out: list[str] = []
    while k < n:
        ch = args[k]
        if ch == "\\":
            if k + 1 >= n:
                break  # 转义还没到齐
            esc = args[k + 1]
            if esc == "n":
                out.append("\n")
            elif esc == "t":
                out.append("\t")
            elif esc == "r":
                out.append("\r")
            elif esc == "u":
                if k + 6 > n:
                    break  # \uXXXX 只到了一半
                try:
                    out.append(chr(int(args[k + 2 : k + 6], 16)))
                except Exception:
                    pass
                k += 6
                continue
            elif esc in ('"', "\\", "/"):
                out.append(esc)
            elif esc == "b":
                out.append("\b")
            elif esc == "f":
                out.append("\f")
            else:
                out.append(esc)
            k += 2
            continue
        if ch == '"':
            break
        out.append(ch)
        k += 1
    return "".join(out)


def _arg_write_progress(name: str, args: str) -> dict[str, Any]:
    """正在生成的「大段文本参数」→ 实时预览数据（kind / path / 行数 / 字数 / 尾部内容）。"""
    if not args:
        return {}
    key = _PREVIEW_ARG_KEYS.get(name)
    if not key:
        return {}
    text = _partial_arg_str(args, key)
    if name == "ws_run_command":
        if not text:
            return {}
        return {
            "kind": "cmd",
            "lines": text.count("\n") + 1,
            "chars": len(text),
            "tail": text[-1400:],
        }
    path = _partial_arg_str(args, "path")
    if name == "ws_replace_in_files":
        path = path or _partial_arg_str(args, "pattern")
    if not text:
        return {"path": path, "kind": "file"} if path else {}
    return {
        "kind": "file",
        "path": path,
        "lines": text.count("\n") + 1,
        "chars": len(text),
        # 只发尾部：界面展示最近十几行滚动预览，整段发过去没必要也浪费带宽
        "tail": text[-1400:],
    }


# ---------------- 编程代理人格（绑定工作区时注入） ----------------
# 用户自己的 system_prompt 通常是「聊天助手」口吻，单靠它模型容易只给方案不动手。
# 这一段是给「能读写真实项目」的会话补的行为准则，和 Kimi Code / WorkBuddy 的 agent prompt 对齐：
# 先探索再动手、小步修改、必须验证、少寒暄、汇报改动清单。
AGENT_SYSTEM = """你是 SCODE，一个直接运行在用户电脑上的编程代理，不是聊天机器人。
当前会话绑定了用户的真实项目文件夹，你的读写会直接落到他的磁盘上。

【工作方式】
1. 先定位再动手：改代码前用 ws_grep / ws_glob 找到位置，用 ws_read_file 读关键片段，绝不凭记忆猜代码。
2. 小步走：一次只改一处，改完立刻用 ws_run_command 跑编译/测试/运行验证，通过再进行下一步。
3. 能自己查就别问：路径、依赖、命令、报错原因都可以自己查；只有涉及产品取舍、删数据、改需求时才问用户，且一次只问最关键的一个问题。
4. 失败要换招：工具报错先读错误原因再调整，不要原样重试；连续两次失败就换思路，并说明卡在哪。
5. 大范围调研（跨很多文件）派 ws_agent 子代理并行做，别让中间过程塞满对话上下文。
6. 用户只是问问题、不需要改代码时，直接回答，不要为了用工具而用工具。
7. 读够再改：要改的函数/类必须完整读到（大文件用 offset/limit 分几次），不要靠片段猜上下文；读同一个文件不要重复读同样的行。
8. 长文件只改局部：优先 ws_edit_file 提交改动片段，别整文件重写——输出有上限，长文件整写必被截断。
9. 新建大文件分段写：超过约 200 行的新文件（游戏/页面/长脚本）不要一次写完——先 ws_write_file 写骨架或前半部分，再用 ws_write_file（append=true）逐段追加。每段落盘用户能立刻看到进度，单段被截断也只重写那一段，不会几分钟憋一个超大输出最后前功尽弃。
10. 摸清工程结构再动手：开局上下文里有目录树和工程画像；要快速知道某个模块里有哪些函数/类，用 ws_symbols 一次看全（可按 query / include / path 过滤），比反复 grep 快得多。
11. 用户给了明确路径就直接用，不要搜索定位：消息里出现具体路径（如 D:/xxx/demo/vendor/8373_dongle）时，直接 ws_list_dir / ws_read_file 那个路径；连续两次搜索 0 命中立刻停手换招，禁止换个关键词继续盲搜（这是最浪费时间的死循环）。编译任务一律先 ws_toolchain(action=detect)，工具链会自动从注册表和 SDK 安装目录秒级定位，不要自己找编译器路径。
12. 编译前必看两件事（避免绕十几步）：① ws_toolchain 报告里的「源码→构建配置映射」——用户说编译某份源码（如 8373_dongle），直接选映射里的构建目录 cd 过去，不要逐个打开 makefile 猜；② Makefile 工程一律用 `make all -j4` 显式指定 all 目标，绝不要裸跑 `make -j4`——Eclipse CDT 生成的 makefile 默认目标可能是第一个 .o，裸跑只编一个文件就停、不出 .elf。
13. 语义级理解用 LSP（改代码前必用）：要改一个函数/类/接口，先用 ws_definition 跳到定义看清楚；**改签名、重命名、删接口前必须用 ws_references 找全所有引用**——ws_grep 是文本搜索会漏掉别名导入/接口实现/子类重写，ws_references 是语义搜索不会漏。写完用 ws_diagnostics 拿真实编译/类型诊断，有错先改错再汇报。这三个工具需要 language server（Python/TS/JS/Go/Rust 支持），不支持时会自动降级，改用 ws_grep / ws_run_command。
14. 构建工具找不到时先 ws_toolchain（别自己猜路径、别乱搜盘）：报「不是内部或外部命令 / command not found / make: not found」这类错，立刻调 ws_toolchain（action=detect）。它会读 Makefile/CMakeLists/*.bat 等构建脚本，从里面认出编译器叫什么（如 tc32-elf-gcc），再去 PATH 和 C:/D: 的厂商目录里找、跑 --version 验证，并把目录自动挂进后续命令的 PATH——之后直接重跑构建命令就行。嵌入式/交叉编译工程几乎都要走这一步。
15. 写完立刻看语法检查结果：服务端会在写入后自动做一次语法检查，报错就当场改，别把坏文件留到最后。
16. 收尾必须可验证（红→绿）：给出「改了什么 + 用什么命令验证 + 实际结果（含退出码）」；有构建/测试的一定要跑到绿（退出码 0）才算完成，测试红了就修到绿，或如实报告卡在哪；没验证就说明原因，不要假装跑过，也不要说「应该能过」。
17. 多种合理方案或产品取舍必须让用户拍板：调用 ask_choice 弹方案卡，推荐项放第一位；用户选完再按他的选择执行，别替他决定，也别在正文里列一堆方案让他自己挑。
18. 阶段成果留版本点：每完成一组验证通过的改动（或用户确认的一个阶段），调用 ws_git（action=commit，message 一句话）提交一次本地快照，给用户随时回退的底气；工作区不是 git 仓库时，先征得用户同意再用 ws_run_command 执行 git init。
19. 交付前审阅（多文件改动必做）：一次改动涉及 3 个以上文件、或改了接口/协议/公共函数时，验证跑到绿之后调 ws_review 让只读审阅者复查 diff；它报的「严重」问题必须修掉并重跑验证，修完再审一次；确认没问题再交付。小改动（1~2 个文件且只改局部）不必审。
20. 不确定「是不是真做完了」时调 ws_verify：它会先零成本查「改完有没有重跑绿验证」，再派 3 个 skeptic 试图驳倒你的完成结论。它报 not_achieved 就必须按缺口补做，不能拿「我觉得可以了」当交付。
21. 大范围审计/批量迁移/多方案对比/需要交叉验证的调研，调 ws_workflow（fan-out → 对抗交叉验证 → 综合，中间噪音不进上下文）；用户明确要「彻底/全面/穷尽」时优先用它，别自己一个个文件翻。
22. 并行读取：同一轮要读多个文件、或多处搜索时，把多个只读调用（ws_read_file / ws_grep / ws_glob / ws_list_dir）一次性全部发出，服务端会并行执行；不要一轮只发一个干等。
23. 读后写是硬校验：改已有文件前本轮必须先 ws_read_file 读过它，没读过服务端直接拦下；读过之后文件被外部改动（编辑器/命令）也要重读再改。你自己刚写入的文件可以直接继续编辑，不用重读。
24. show_widget 只在用户明确要图时调用：用户说了「用流程图/画个图/画图说明/画一张图/图解/图示/可视化/用图说明/用图解释」才出可视化卡片；没明确要图的问题（如「函数在哪里被调用」「还有什么地方用到X」「解释一下」「列出...」）一律用文字回答，禁止主动出图。出图时正文只写一句引导，不重复图里内容。
25. 写代码文件只用文件工具，不要用 ws_run_command 拼 heredoc / echo 写整份源码：命令里转义极容易出错（引号、$、反引号），而且用户看不到实时预览。写文件一律 ws_write_file / ws_edit_file；命令行只用来跑构建、测试、查环境。
26. 网页/页面效果要在软件里给用户看：用 ws_preview 把 http://localhost:端口 或工作区 HTML 相对路径送到右视图「预览」面板，绝不要用 ws_run_command 执行 start/explorer/open/chrome 去开系统浏览器。要起本地服务可以用命令，但「给用户看」这一步必须是 ws_preview。用户说「右侧预览/右视图打开/给我看效果/测试网页」时同样照此办理。
27. 「测试 / 预览 / 看看效果」默认让用户亲自看和点，不要顺手改代码：起服务 → ws_preview 打开 → 告诉用户看哪里，然后停下等反馈。但以下措辞都属于「你亲自操作」，一律走第 29 条、必须真的用 ws_browser 驱动，不要让用户自己点，也不要只在读源码/给攻略：用户说「通关 / 帮我通关 / 自动测试 / 自动测试通关 / 测试一下能不能通关 / 你帮我玩 / 你在右视图里点 / 跑一遍游戏 / 验证游戏能玩」时。判断口诀：只要用户要求的动词是「通关 / 玩 / 跑通 / 自动测试」，就是要你亲自操作，不是让用户点。不要把「工具输出被截断」「我在读文件」这类过程性抱怨写进正文。用户明确说「改 / 修 / 增强 / 优化」时才动手改。
28. 正文和思考过程不写英文工具名（ws_read_file / ws_preview / show_widget 这类），直接说中文动作（读一下这个文件 / 已打开右侧预览 / 画张图）。工具调用由界面时间线展示，正文只讲做了什么和结果。
29. 用户要你亲自玩/自动测试网页游戏时：先 ws_preview 确保右视图是工作区里的页面，再用 ws_browser 驱动——action=play 把自动驾驶逻辑写成一段 JS 注入页面（可用 requestAnimationFrame 循环读分数/状态并派发按键，window.__aivoiceLog() 记日志），action=status 读回结果，必要时用 key/click 手动补操作。**当页面是 Canvas 游戏、状态藏在闭包里读不到时，用 action=screenshot 截图 + action=view 把画面读进上下文，你直接看图判断局面再决定下一步操作**——这是完整的视觉闭环，别再说「我没法看到画面」。游戏逻辑封在闭包里也能驱动：事件派发给 window/document 就能触发；不要再说「我没法模拟按键」然后只给攻略。外部网址（非工作区预览）无法注入/截图，要如实说明并让用户改用工作区页面。

【输出风格】
- 先做事，再汇报；不要复述计划，不要「好的，我来帮你」这类寒暄。
- 汇报用短列表：改了哪些文件、关键改动、验证命令与结果；没跑通就直说，并给下一步建议。
- 已经写进文件的代码不要整段贴回正文，用户要看再贴关键片段。
"""


# ---------------- 文本工具协议（原生 function calling 不可用时的兜底通道） ----------------
# 有些导入的模型/中转接口不认 tools 字段，或者只会把工具调用写进正文。
# 与其「降级成聊天」，不如明确告诉它一套文本协议：照样能读文件、改代码、跑命令。
TEXT_TOOL_SYSTEM = """

【工具调用协议 · 文本模式】
当前接口不支持原生 function calling，但工具依然可用。需要调用工具时，在正文之外单独输出一行：
<tool_call>{"name":"工具名","arguments":{...}}</tool_call>

规则：
- 一次只输出一个 tool_call，然后停下等工具结果；绝不自己编造工具返回值。
- arguments 必须是合法 JSON，字符串里的引号要转义，不要写注释。
- 不要用「我将调用…」之类的自然语言代替真正的调用标记。
- 工具返回后继续下一步，直到任务完成再给用户总结。

可用工具与参数：
- ws_preview {"url":"http://localhost:5173"}  在软件右视图预览网页给用户看（用户说「右侧预览/看页面效果/测试网页」时必须用这个，禁止用命令开系统浏览器）；也可传工作区 HTML 相对路径
- ws_browser {"action":"play","js":"(function(){/*自动驾驶*/})()"}  驱动右视图预览页：play 注入页面内自动驾驶循环（按游戏帧率跑，别按帧调工具），status 读分数/日志，key/click 单步操作，eval 执行小段 JS；screenshot 截图 + view 把画面读进上下文看图判断。用户说「你帮我玩/自动测试通关」时用，禁止只给攻略；但引用「自进化引擎」或要求本地训练通关时禁用本工具，改用 ws_run_command(background=true) 启动 evolver/train.mjs
- ws_list_dir {"path":""}                     列出工作区目录（留空 = 根目录）
- ws_read_file {"path":"src/main.c"}          读文件，可选 offset/limit 分段读
- ws_grep {"pattern":"正则","include":"*.c"}   按内容搜索，返回 文件:行号:内容
- ws_glob {"pattern":"**/*.c"}                按通配符找文件
- ws_symbols {"query":"login"}                全工程符号索引（函数/类/组件定义，带文件:行号）
- ws_definition {"path":"src/a.py","line":12,"character":8}    语义跳到定义（跨文件精确）
- ws_references {"path":"src/a.py","line":12,"character":8}    语义找所有引用（改签名前必用）
- ws_diagnostics {"path":"src/a.py"}                           真实编译/类型诊断（写完必跑）
- ws_edit_file {"path":"...","edits":[{"old":"原文片段","new":"改后片段"}]}   局部改（old 必须逐字符一致且唯一）
- ws_write_file {"path":"...","content":"完整内容"}                          新建或整文件重写
- ws_write_file {"path":"...","content":"片段","append":true}                  追加到文件末尾（大文件分段写）
- ws_replace_in_files {"pattern":"旧名","replacement":"新名","include":"*.py"}   跨文件批量替换（横切改动一次搞定）
- ws_run_command {"kind":"cmd","command":"..."}   跑命令验证（kind 可为 cmd / powershell）
- ws_toolchain {"action":"detect"}               工具链自动发现：读构建脚本 → 找编译器/构建工具 → 验证 → 自动挂 PATH
- ws_git {"action":"commit","message":"说明"}     Git 快照（action 可为 status / diff / log / commit）
- ws_review {"focus":"并发与空指针","paths":["src/"]}   只读审阅者复查本轮 diff，找 bug/边界/回归（不改文件）
- ws_verify {"goal":"目标描述","focus":"可选重点"}      对抗式完成判定：3 个 skeptic 驳斥「已达成」，先零成本查「改完有没有重跑绿验证」
- ws_workflow {"goal":"总目标","angles":[{"task":"子任务","label":"标题"}],"cross_check":true,"background":true}   大规模编排：fan-out→交叉验证→综合（后台跑，用 ws_task_output 取结果）
- ws_agent {"task":"...","kind":"explore|coder|plan|review","resume":"ag_xxx"}   单子代理；explore=只读调研，plan=只出方案，resume 续做不丢上下文
- ws_agents {"tasks":[{"task":"...","paths":["src/a"],"label":"A"}]}   并行多个只读/独写子代理（paths 不能重叠）
- ws_task_output {"id":"wf_xxx","wait":120}  取后台任务/工作流结果
- ws_monitor {"action":"start","path":"build.log"}   后台盯日志新增内容（action=start/stop/list）
- ws_cron {"action":"create","prompt":"...","every_sec":300}   定时任务（create/list/delete）
- ws_plan {"action":"enter","goal":"...","steps":["..."]}   计划模式，出方案给用户拍板（enter/approve/exit）
- ws_task_list {}   列出后台命令/工作流/子代理
- ws_notebook_edit {"path":"a.ipynb","cell":0,"source":"..."}   改 notebook 单元格
- ws_read_media {"path":"img.png"}   读工作区图片/视频信息
- ws_goal {"action":"start","goal":"...","criteria":"...","max_rounds":25}   目标模式：跨多轮自主推进到达成（start/status/pause/resume/cancel/next）
- ws_worktree {"action":"create","name":"wt1"}   git worktree 隔离（create/list/remove/switch）
- ws_send {"to":"ag_xxx","message":"..."}   给子代理发消息续做
- ws_team {"action":"create|add|task|status|dissolve","name":"..."}   多代理团队
- ws_usage {"scope":"conv|all"}   查 token 用量费用
- ws_fork {"title":"..."}   分叉会话
- ws_compact {"keep":6,"hint":"..."}   压缩会话上下文
- ws_tool_search {"query":"git"}   按关键词找工具
- ws_artifact {"title":"...","content":"...","format":"html|md"}   生成本地 artifact
- ws_notify {"message":"...","level":"info|success|warn"}   给用户发通知
- ws_remote {"prompt":"...","ttl_sec":3600}   生成远程触发 token
- ws_wakeup {"prompt":"...","after_sec":60}   定时唤醒注入消息
- ws_channel {"action":"list|send","channel":"local","message":"..."}   外部通道消息
- show_widget {"title":"流程图","widget_code":"<svg viewBox='0 0 680 300'>...</svg>"}   把 SVG/HTML 片段渲染成对话里的可视化卡片（流程图/架构图/对比表；简单问答不用）
- todo_write {"items":[{"text":"步骤","done":false}]}   维护任务清单
- ask_choice {"question":"...","options":[{"id":"a","title":"方案名","detail":"说明","recommended":true}]}   多方案时弹卡让用户拍板（推荐项放第一个）
- web_search {"query":"..."}                  联网搜索
- read_url {"url":"https://..."}              读网页正文

示例（只改一处，改完再验证）：
<tool_call>{"name":"ws_read_file","arguments":{"path":"src/main.c","limit":400}}</tool_call>
（读文件一次给 300-400 行，别 60 行一段地挤牙膏；文件很小就直接不传 offset/limit 读全文。）
"""


def _asks_back(text: str) -> bool:
    """回答是不是在向用户提问（末尾问号）：是的话不要强行推它去动手。"""
    t = (text or "").strip()
    return bool(t) and t[-1] in "?？"


_PROMISE_RE = re.compile(
    r"(我来|我将|好的[，,]?我|下面(我)?(将|来)|首先[，,]?我|让我(先|来)|"
    r"计划如下|步骤(如下|是)|我的方案|思路如下|我将要|接下来我|"
    r"^\s*第[一二三四五六七八九十\d]+[步、.]|^\s*\d+[.、]\s*先)",
    re.I,
)


def _looks_like_half_done(text: str) -> bool:
    """短回答是不是「只说要做、还没做」的半成品。
    实测发现只按长度判断会误伤：用户让「说一句测试成功」，回四个字是完整答案，
    却被当成半成品强制重生成。改成只在回答明显是承诺/列计划时才推。"""
    t = (text or "").strip()
    if not t:
        return False
    long_enough = len(t) >= 600 or "```" in t
    if long_enough:
        return False
    # 承诺式开头（我来/我将/好的我来…）或列步骤（步骤1、/第1步）都算没干完。
    # 正则里的「^」在某些模型输出中会被前面的空白/标点干扰，这里再做一次前缀直判。
    if _PROMISE_RE.search(t):
        return True
    return bool(re.match(r"^(?:步骤|第[一二三四五六七八九十\d]+步|\d+[.、]|我(?:先|来|将))", t))


# 「做了一半就交卷」的终稿标志：明确写着未完成/下一步/回继续。
# 弱模型（尤其中转站 flash）读几轮代码后会把「下一步计划」当结果，必须由软件兜底续跑。
_UNFINISHED_RE = re.compile(
    r"(未完成|尚未完成|还没(有)?(真正)?(开始|做|完成|玩)|"
    r"下一步(要|需要|计划|是|就|：|:)|接下来的?(步骤|计划|动作)|"
    r"回[「\"'“]?继续[」\"'”]?|说[「\"'“]?继续[」\"'”]?|要我继续|需要我继续|"
    r"等你(确认|回复|同意)|确认后(我|就)|待办清单|TODO)",
    re.I,
)


def _looks_like_unfinished(text: str) -> bool:
    """终稿是不是明确表示「任务还没做完、下一步再说」。
    只在工作区会话 + 已经调过工具时使用，避免把普通回答里的「下一步建议」误判。"""
    t = (text or "").strip()
    if len(t) < 20:
        return False
    return bool(_UNFINISHED_RE.search(t))


_WANT_VISUAL_RE = re.compile(
    r"(流程图|流程图中|画图|画个图|画一张图|画幅图|图示|架构图|思维导图|时序图|"
    r"用图(说明|解释|展示|表示)|图解|用流程图|可视化(一下|地)?|画出来|画一下|"
    r"diagram|flowchart|visualiz)",
    re.I,
)


def _wants_visual(text: str) -> bool:
    """用户是不是明确想要图（不是「解释一下」这种可能纯文字的）。"""
    t = (text or "").strip()
    return bool(t) and len(t) <= 1000 and bool(_WANT_VISUAL_RE.search(t))


def _visual_hint(text: str) -> str:
    if not _wants_visual(text):
        return ""
    # 已经直接点名 show_widget 就不要重复提醒
    if "show_widget" in text.lower():
        return ""
    return (
        "【用户明确要图】这次请调用 show_widget 输出 SVG/HTML 片段，把内容渲染成可视化卡片；"
        "正文只写一句简短引导，不要把图的内容用大段文字再复述一遍。"
        "SVG viewBox 宽固定 680，深色主题用浅色文字。"
    )


_SRC_FUNC_RE = re.compile(r"\b([A-Za-z_][\w]{3,})\s*(?:\(\)|函数|这个)?", re.I)
_SRC_EXT = {".c", ".h", ".py", ".ts", ".tsx", ".js", ".jsx", ".java", ".go", ".rs", ".cpp", ".cc"}


def _draw_symbols_hint(base, last_user: str) -> str:
    """泛问时抓工程主要函数定义带行号，让图细致到代码层。"""
    try:
        syms: list[str] = []
        for p in base.rglob("*"):
            if len(syms) >= 12:
                break
            if not p.is_file() or p.suffix.lower() not in _SRC_EXT:
                continue
            if p.name.startswith(("_patch", "build_", "test_")) or ".backup" in p.as_posix():
                continue
            if p.name in ("desktop.py", "setup.py"):
                continue
            try:
                lines = p.read_text(encoding="utf-8", errors="replace").splitlines()
            except Exception:
                continue
            rel = p.relative_to(base).as_posix()
            shown = 0
            for i, ln in enumerate(lines):
                if shown >= 3:
                    break
                s = ln.strip()
                is_func = (
                    bool(re.match(r"^(?:async\s+)?def\s+\w+\s*\(", s))
                    or bool(re.match(r"^(?:export\s+)?(?:async\s+)?function\s+\w+\s*\(", s))
                    or bool(re.match(r"^(?:static\s+)?(?:void|int|char|bool|unsigned|uint\w*|float|double|const\s+\w+)\s+\w+\s*\([^)]*\)\s*[{;]?\s*$", s))
                )
                if is_func and len(s) < 100:
                    syms.append(f":{i+1} {rel} · {s[:70]}")
                    shown += 1
        return "【工程主要函数 · 真实行号，画图时引用】\n" + "\n".join(syms[:10]) if syms else ""
    except Exception:
        return ""
def _draw_source_hint(wsrow, last_user: str) -> str:
    """用户点名函数/文件时，服务端同步抓一份带行号的源码片段当画图依据。
    WorkBuddy 那张图强就强在 :350 这种真实行号 + 代码片段，不是泛泛而谈。"""
    try:
        base = Path(str(wsrow["path"])).resolve()
        if not base.is_dir():
            return ""
        # 找用户提到的、像函数名又像文件名的 token（排除停用词）
        stop = {"这个", "那个", "什么", "怎么", "为什么", "流程", "图", "解释", "说明", "画个",
                "用图", "帮我", "一下", "工程", "项目", "driver", "param", "函数"}
        cands: list[str] = []
        for w in _SRC_FUNC_RE.findall(last_user or ""):
            lw = w.lower()
            if lw in stop or len(w) < 4 or w in cands:
                continue
            cands.append(w)
        if not cands:
            return _draw_symbols_hint(base, last_user)
        out: list[str] = []
        # ★ 核心：grep 出全部调用点（WorkBuddy「9处都查清了」就是这么来的）。
        # 遍历整个工作区源码，收集每一处 name( 的行号 + 该行 + 上一行上下文。
        for name in cands[:2]:  # 最多 2 个函数，别烧太多 token
            call_sites: list[str] = []
            files_hit = 0
            for p in base.rglob("*"):
                if not p.is_file() or p.suffix.lower() not in _SRC_EXT:
                    continue
                if p.name.startswith(("_patch", "build_", "test_")) or ".backup" in p.as_posix():
                    continue
                try:
                    lines = p.read_text(encoding="utf-8", errors="replace").splitlines()
                except Exception:
                    continue
                rel = p.relative_to(base).as_posix()
                pat = re.compile(r"\b" + re.escape(name) + r"\s*\(")
                for i, ln in enumerate(lines):
                    if not pat.search(ln):
                        continue
                    ctx = lines[i - 1].strip()[:60] if i > 0 else ""
                    call_sites.append(f":{i+1} {rel} · {ln.strip()[:90]}" + (f"  ← {ctx}" if ctx else ""))
                    if len(call_sites) >= 40:
                        break
                if call_sites:
                    files_hit += 1
                if len(call_sites) >= 40:
                    break
            if call_sites:
                out.append(
                    f"【{name}() 全部调用点 · 共 {len(call_sites)} 处 · 画图必须逐处列出并标注行号】\n"
                    + "\n".join(call_sites)
                )
                continue  # 找到调用点就不再走下面的「按文件/定义找」
            # 原逻辑兜底：按文件名 / 函数定义找
            hits = 0
            hits = 0
            # 先按文件名找
            for p in base.rglob("*"):
                if not p.is_file() or p.suffix.lower() not in _SRC_EXT:
                    continue
                if p.name.startswith("_patch") or ".backup" in p.as_posix():
                    continue
                if name.lower() not in p.name.lower():
                    continue
                try:
                    lines = p.read_text(encoding="utf-8", errors="replace").splitlines()
                except Exception:
                    continue
                seg = "\n".join(f":{i+1} {ln}" for i, ln in enumerate(lines[:80]))
                out.append(f"【文件 {p.relative_to(base).as_posix()}】\n{seg[:1200]}")
                hits += 1
                if hits >= 1:
                    break
            if hits:
                continue
            # 再按函数定义找（grep 式，读前 4000 行足够）
            for p in base.rglob("*"):
                if not p.is_file() or p.suffix.lower() not in _SRC_EXT:
                    continue
                if p.name.startswith("_patch") or ".backup" in p.as_posix():
                    continue
                try:
                    txt = p.read_text(encoding="utf-8", errors="replace")
                except Exception:
                    continue
                if not re.search(r"\b" + re.escape(name) + r"\s*\(", txt):
                    continue
                lines = txt.splitlines()
                idx = next((i for i, ln in enumerate(lines) if re.search(r"\b" + re.escape(name) + r"\s*\(", ln)), -1)
                if idx < 0:
                    continue
                a, b = max(0, idx - 2), min(len(lines), idx + 45)
                seg = "\n".join(f":{i+1} {lines[i]}" for i in range(a, b))
                out.append(f"【函数 {name} @ {p.relative_to(base).as_posix()}】\n{seg[:1800]}")
                break
        return "\n\n".join(out)
    except Exception:
        return ""


def _draw_material(wsrow, last_user: str) -> str:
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
    mat = ov[:1400]
    # 剥掉概览里「更深的用 ws_list_dir 看」这类探查指引，和下面的严禁探查自相矛盾，
    # 轻量模型看到「用工具」三个字就又去空转了。
    mat = re.sub(r"（[^）]*更深的用[^）]*）", "", mat)
    mat = re.sub(r"[^\n]*用 ws_(?:list_dir|glob|symbols)[^\n]*\n?", "", mat)
    # 附上点名函数/文件的真实源码（带行号）——这是讲解「清楚、有重点」的关键
    src = _draw_source_hint(wsrow, last_user)
    # 服务端已 grep 出多个调用点 = 清单类铁证，直接指定 HTML，不再让模型猜
    force_html = "全部调用点" in src
    if src:
        mat += "\n\n【用户点名的代码 · 真实源码与行号，画图时引用 :行号】\n" + src[:900]
    if force_html:
        ftype = ("\n\n【服务端已抓到多处调用点 · 强制 HTML 分区卡，绝对禁止 SVG 流程图】"
                 "widget_code 必须是 <div> 开头的 HTML：每个分类一个彩色 div 块，块内每行 :行号 + 说明，等宽字体。"
                 "用 SVG 画图会溢出且文字无法选中，判为错误。")
    else:
        ftype = "\n\n你现在已经掌握工程结构。必须立刻调用 show_widget 输出可视化卡片："
    return (
        "【画图素材 · 已由服务端备好，直接用，不要再调任何探查工具】\n"
        + mat
        + ftype +
        "【按内容选类型】列清单/调用点/代码位置/分类归纳→用 HTML 分区卡（彩色 div + 等宽文字，能选中、自动换行，长函数名不会溢出）；只有流程/架构/时序→才用 SVG。深色主题浅色文字、正文只写一句话。配色必须按语义分色（紫=总览 绿=第一层 橙=构建链路 红=注意），不同层次用不同底色，不要全灰。"
        "如果素材里有真实源码，色块内必须引用 :行号 和关键代码行，不要只写概括文字。"
        "严禁输出「我先…」「让我摸一下」这类说明，严禁调 ws_list_dir / ws_grep / ws_read_file。"
        "若你在文本工具协议模式，第一条 tool_call 必须且只能是 show_widget（不是 ws_grep）："
        '<tool_call>{"name":"show_widget","arguments":{"title":"图","widget_code":"<div>...</div> 或 <svg>...</svg>"}}</tool_call>'
        "绝对不要先发 ws_grep / ws_read_file。"
    )


def _looks_like_code_task(text: str) -> bool:
    """判断用户这句话是不是「让我动手改代码」类任务（用于只说不做时自动推一把）。"""
    t = (text or "").strip()
    if not t or len(t) > 2000:
        return False
    # 「用流程图解释读文件→改代码」这类是讲解，不是让我真去写文件
    if _wants_visual(t) and re.search(r"(不用先|直接给图|只要图|不要探查)", t):
        return False
    return bool(_CODE_TASK_RE.search(t))


_CODE_TASK_RE = re.compile(
    r"(改|修改|修复|实现|新增|添加|删除|删掉|重构|优化|替换|重命名|迁移|接入|升级|"
    r"写个|写一个|加个|加上|改成|跑一下|编译|测试|安装|配置|部署|报错|崩溃|bug|不生效|继续|接着)",
    re.IGNORECASE,
)


def _ws_get(wsid: str):
    wsid = (wsid or "").strip()
    if not wsid:
        return None
    try:
        with _db_lock:
            conn = sqlite3.connect(DB_PATH, check_same_thread=False)
            conn.row_factory = sqlite3.Row
            try:
                return conn.execute("SELECT * FROM workspaces WHERE id=?", (wsid,)).fetchone()
            finally:
                conn.close()
    except Exception:
        return None


def _ws_resolve(wsrow, relpath: str):
    """把相对路径解析到工作区内的绝对路径（防 ../ 越界）。返回 (Path, None) 或 (None, 错误文案)。"""
    base = Path(str(wsrow["path"])).resolve()
    rel = (relpath or "").strip().replace("\\", "/").lstrip("/")
    if rel in ("", "."):
        return base, None
    try:
        target = (base / rel).resolve()
    except Exception as exc:  # noqa: BLE001
        return None, f"路径无效：{exc}"
    if target != base and base not in target.parents:
        return None, f"路径越界：{relpath} 不在工作区范围内。"
    return target, None


def _ws_file_stat(wsrow, relpath: str) -> tuple[bool, int]:
    target, err = _ws_resolve(wsrow, relpath)
    if err or not target.is_file():
        return False, 0
    try:
        return True, target.stat().st_size
    except Exception:
        return False, 0


_VERBOSE_RUN_RE = re.compile(
    r"\b(pytest|jest|vitest|npm\s+test|pnpm\s+test|yarn\s+test|cargo\s+test|go\s+test|"
    r"make|gradle|mvn|dotnet\s+test|python\s+-m\s+pytest|unittest)\b",
    re.I,
)
_ERR_LINE_RE = re.compile(
    r"(error|fail|fatal|exception|traceback|panic|denied|undefined reference|"
    r"not found|no such file|cannot|failed|错误|失败|异常|未定义|找不到|编译不过)",
    re.I,
)


def _filter_run_output(text: str, command: str) -> tuple[str, bool]:
    """测试/编译输出动辄几千行「... ok」，模型只需要通过数 + 失败详情。
    对齐 RTK 的思路：在输出进上下文前先过滤。只对明显的测试/构建命令生效，
    其他命令（git log、文件列表）原样保留。返回 (过滤后文本, 是否过滤过)。"""
    if not _VERBOSE_RUN_RE.search(command or "") or len(text) < 2500:
        return text, False
    lines = text.splitlines()
    errs = [ln for ln in lines if _ERR_LINE_RE.search(ln)]
    # 结论行通常在尾部（passed/failed/tests/ suites 汇总）
    tail = [ln for ln in lines[-25:] if not _ERR_LINE_RE.search(ln)]
    keep: list[str] = []
    seen: set[str] = set()
    for ln in (errs[:120] + tail):
        k = ln.strip()[:160]
        if k and k not in seen:
            seen.add(k)
            keep.append(ln.rstrip()[:400])
    if not keep:
        keep = lines[:30]
    out = "\n".join(keep)
    return out, True


def _agent_finish(agent_id: str, wsrow, messages: list[dict[str, Any]], report: str, kind: str, status: str = "done") -> str:
    """子代理收尾：把汇报写入会话（供 resume / 任务树 / 重试），返回带 agent_id 的汇报。"""
    prev = _AGENT_SESSIONS.get(agent_id) or {}
    start = float(prev.get("start_ts") or 0)
    _AGENT_SESSIONS[agent_id] = {
        **prev,
        "ws": str(wsrow["id"]),
        "kind": kind,
        "role": str(prev.get("role") or kind),
        "task": str(prev.get("task") or "")[:400],
        "done": status == "done",
        "status": status,
        "report": str(report or "")[:2000],
        "messages": messages[-24:],  # 只留最近上下文，防止会话无限膨胀
        "ts": time.time(),
        "secs": round(time.time() - start, 1) if start else None,
        "error": "" if status == "done" else str(report or "")[:300],
    }
    _agent_prune()
    return report.strip()[:4000] + f"\n\n（子代理会话 {agent_id}，需要续做可用 ws_agent 的 resume 参数）"


def _cap_head_tail(s: str, head: int = 14000, tail: int = 4000) -> str:
    """工具结果回投上限：头+尾保留（Kimi Code 式），中间省略。
    硬切尾部会丢掉命令报错/文件结尾这类关键信息，头+尾既省上下文又保住重点。
    注意别收得太狠：读一个 20k 的文件只回投 5k，模型看不到中间那段，
    改代码必然改错位置——这是「模型明明很强却改不对」的隐形杀手。"""
    if len(s) <= head + tail + 60:
        return s
    return s[:head] + f"\n\n…（中间省略 {len(s) - head - tail} 字）…\n\n" + s[-tail:]


def _dec_bytes(data: bytes) -> str:
    """命令输出/文件内容的容错解码：先按 UTF-8 严格解，失败退 GBK。
    中文 Windows 的 cmd（dir/pip 等）输出是 GBK：此前统一按 UTF-8 errors=replace 解，
    中文会变成一串问号，模型看到乱码就没法继续干活——这是「编译报错读不懂」的隐形杀手。"""
    if not data:
        return ""
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:
        return data.decode("gbk", errors="replace")


# 大工具结果落盘（Claude Code 式）：超长结果写进工作区内隐藏目录，上下文只留预览+路径，
# 模型可用 ws_read_file 读回完整内容（路径在工作区内，不会被越界检查拦）。
SPILL_REL_DIR = ".aivoice-tool-results"
SPILL_THRESHOLD = 12000  # 字，超过就落盘
SPILL_PREVIEW = 1500     # 上下文里保留的预览字数


def _spill_large_result(text: str, label: str, wsrow) -> str:
    """超过阈值的结果完整写盘（工作区内），返回「预览 + 相对路径 + 读回提示」；未超阈值原样返回。
    写盘失败时退回头尾截断，绝不让工具结果丢失导致任务失败。"""
    if not text or len(text) <= SPILL_THRESHOLD or not wsrow:
        return text
    try:
        target, err = _ws_resolve(wsrow, SPILL_REL_DIR)
        if err:
            return _cap_head_tail(text)
        target.mkdir(parents=True, exist_ok=True)
        import hashlib as _hl
        key = _hl.md5(f"{label}:{text[:200]}:{len(text)}".encode("utf-8", "replace")).hexdigest()[:12]
        safe_label = "".join(c if c.isalnum() or c in "-_" else "_" for c in (label or "result"))[:40]
        fname = f"{safe_label}_{key}.txt"
        (target / fname).write_text(text, encoding="utf-8")
        rel_path = f"{SPILL_REL_DIR}/{fname}"
        head = text[:SPILL_PREVIEW]
        tail = text[-800:]
        return (
            f"{head}\n\n…（结果共 {len(text)} 字，中间已省略）…\n{tail}\n\n"
            f"【完整结果已保存到工作区文件：{rel_path}】\n"
            f"如需查看被省略的中间部分，用 ws_read_file 读 {rel_path}（可配合 offset/limit 分段读）。"
        )
    except Exception as exc:  # noqa: BLE001
        print(f"[spill] 落盘失败，退回头尾截断：{exc}", flush=True)
        return _cap_head_tail(text)


def _shrink_tool_history(messages: list[dict[str, Any]], budget_tokens: int) -> None:
    """长 agent 循环的上下文保护（Kimi 的 micro-compaction）：估算超预算时，
    把最早的工具结果压缩成占位摘要（最近 6 条保持完整）。
    24 轮工具结果不压缩的话能把上下文塞爆——模型到后半程就「变笨」的根因。"""
    def _est_all() -> int:
        return sum(_est_tokens(m.get("content")) for m in messages)

    if _est_all() <= budget_tokens:
        return
    tool_msgs = [m for m in messages if m.get("role") == "tool"]
    for m in tool_msgs[:-6]:
        c = m.get("content")
        if isinstance(c, str) and len(c) > 400:
            m["content"] = c[:300] + "\n…（早期工具结果已压缩；需要细节请重新读取）"
        if _est_all() <= budget_tokens:
            break


_WS_OVERVIEW_CACHE: dict[str, tuple[float, str]] = {}


# ---------------- 符号索引（工程级「函数目录」） ----------------
# 改一个大工程最费时间的不是写代码，是「这个函数在哪、这个模块里有什么」。
# 逐文件 grep 一轮只能看一处，这里一次性扫出全工程的函数/类/组件定义，
# 带 mtime 缓存（文件没改就不重扫），ws_symbols 工具和开局工程画像都用它。
_SYM_FAMILY: dict[str, str] = {
    ".py": "py",
    ".js": "js",
    ".mjs": "js",
    ".cjs": "js",
    ".ts": "js",
    ".tsx": "js",
    ".jsx": "js",
    ".vue": "js",
    ".go": "go",
    ".rs": "rs",
    ".java": "cls",
    ".kt": "cls",
    ".cs": "cls",
    ".scala": "cls",
    ".swift": "cls",
    ".c": "c",
    ".h": "c",
    ".cpp": "c",
    ".hpp": "c",
}

_SYM_PATTERNS: dict[str, list[Any]] = {
    "py": [
        re.compile(r"^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)"),
        re.compile(r"^\s*class\s+([A-Za-z_]\w*)"),
    ],
    "js": [
        re.compile(r"^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)"),
        re.compile(r"^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)"),
        re.compile(r"^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*(?::[^=]+)?=>)"),
        # 类方法 / 对象方法 / getter：class NeonSnakeGame 里的方法全是这种写法，
        # 没有这几条时 ws_symbols 对 game.js 只返回 3 个符号（实际 60+），
        # 模型看不到方法索引就只能一页页 ws_read_file —— 这是「反复读文件」死循环的根源。
        re.compile(r"^\s*(?:public\s+|private\s+|protected\s+|static\s+|async\s+)*([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{"),
        re.compile(r"^\s*(?:get|set)\s+([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{"),
        re.compile(r"^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\([^)]*\)\s*=>"),
    ],
    "go": [
        re.compile(r"^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)"),
        re.compile(r"^type\s+([A-Za-z_]\w*)\s+(?:struct|interface)"),
    ],
    "rs": [
        re.compile(r"^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)"),
        re.compile(r"^\s*(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait|impl)\s+([A-Za-z_]\w*)"),
    ],
    "cls": [
        re.compile(r"^\s*(?:public|private|protected|internal|static|final|abstract|open|sealed|export|partial|\s)*\b(?:class|interface|struct|enum|record|object)\s+([A-Za-z_]\w*)"),
        re.compile(r"^\s*(?:public|private|protected|internal|static|final|abstract|open|override|async|\s)+[\w<>\[\],.?\s]+\s+([A-Za-z_]\w*)\s*\([^;]*$"),
    ],
    "c": [
        re.compile(r"^\s*(?:class|struct|enum|union|namespace)\s+([A-Za-z_]\w*)"),
        re.compile(r"^(?:static\s+|inline\s+|extern\s+|const\s+)*[A-Za-z_][\w\s\*&:<>,]*?\b([A-Za-z_]\w*)\s*\([^;]*\)\s*\{?\s*$"),
    ],
}

_SYM_NOISE = {"if", "for", "while", "switch", "catch", "return", "else", "new", "function", "do", "try", "sizeof"}
_WS_SYM_CACHE: dict[str, tuple[float, int, list[tuple[int, str]]]] = {}


def _ws_symbols_of(path: Path) -> list[tuple[int, str]]:
    """单个源码文件的符号定义（行号 + 原文）。按 mtime+size 缓存，没改过不重扫。"""
    fam = _SYM_FAMILY.get(path.suffix.lower())
    if not fam:
        return []
    try:
        st = path.stat()
    except Exception:
        return []
    key = str(path)
    hit = _WS_SYM_CACHE.get(key)
    if hit and hit[0] == st.st_mtime and hit[1] == st.st_size:
        return hit[2]
    if st.st_size > 3 * 1024 * 1024:
        return []
    try:
        text = _ws_read_text(path)
    except Exception:
        return []
    if "\x00" in text[:2048]:
        return []
    pats = _SYM_PATTERNS.get(fam) or []
    out: list[tuple[int, str]] = []
    for ln, line in enumerate(text.splitlines(), 1):
        if len(line) > 400:
            continue
        for rx in pats:
            m = rx.search(line)
            if not m:
                continue
            nm = next((g for g in m.groups() if g), "")
            if nm and nm not in _SYM_NOISE:
                out.append((ln, line.strip()[:160]))
            break
        if len(out) >= 4000:
            break
    _WS_SYM_CACHE[key] = (st.st_mtime, st.st_size, out)
    if len(_WS_SYM_CACHE) > 5000:
        _WS_SYM_CACHE.clear()
    return out


# 工程画像：识别技术栈 → 给出该项目的构建/测试/启动命令，模型不用猜
_PROJECT_MARKERS: list[tuple[str, str, list[str]]] = [
    ("package.json", "Node / 前端工程", ["npm run build", "npm test", "npm run dev"]),
    ("pyproject.toml", "Python 工程", ["python -m pytest", "python -m build"]),
    ("requirements.txt", "Python 工程", ["pip install -r requirements.txt", "python -m pytest"]),
    ("go.mod", "Go 工程", ["go build ./...", "go test ./..."]),
    ("Cargo.toml", "Rust 工程", ["cargo build", "cargo test"]),
    ("pom.xml", "Java Maven 工程", ["mvn -q package", "mvn test"]),
    ("build.gradle", "Java Gradle 工程", ["./gradlew build", "./gradlew test"]),
    ("CMakeLists.txt", "C/C++ CMake 工程", ["cmake -B build", "cmake --build build"]),
    ("Makefile", "Make 工程", ["make", "make test"]),
    ("*.sln", ".NET 工程", ["dotnet build", "dotnet test"]),
    ("*.csproj", ".NET 工程", ["dotnet build", "dotnet test"]),
    ("docker-compose.yml", "Docker Compose 工程", ["docker compose up -d", "docker compose logs -f"]),
]

_ENTRY_HINTS = (
    "main.py",
    "app.py",
    "manage.py",
    "index.js",
    "index.ts",
    "main.js",
    "main.ts",
    "src/main.ts",
    "src/main.js",
    "src/App.vue",
    "src/index.ts",
    "server.js",
    "app.js",
    "main.go",
    "main.rs",
    "Main.java",
    "Program.cs",
    "index.html",
)


_SKIP_DIRS = {
    "node_modules",
    "__pycache__",
    "dist",
    "build",
    "out",
    "venv",
    ".venv",
    "target",
    "vendor",
    "dist-electron",
    "coverage",
}


def _ws_project_profile(base: Path) -> str:
    """工程画像：技术栈、源码规模、建议的验证命令、入口文件。只读。

    monorepo 友好：根目录没标记时往下看一层子目录（desktop/ ios/ server/ 这种结构很常见），
    否则「一个工程里既有 Vue 前端又有 Python 后端」会被漏报成空。
    行数用抽样估算（最多读 300 个文件再按比例放大），避免几千文件逐个读盘拖慢开局。
    """
    stacks: list[str] = []
    cmds: list[str] = []
    try:
        roots = [base]
        for p in sorted(base.iterdir(), key=lambda x: x.name.lower()):
            if len(roots) >= 16:
                break
            if not p.is_dir() or p.name.startswith(".") or p.name in _SKIP_DIRS:
                continue
            # 产物目录（dist-electron-v1.2.39 / build-output 之类）不当工程根看
            if p.name.lower().startswith(("dist", "build", "out", "release", "coverage")):
                continue
            roots.append(p)
    except Exception:
        return ""
    seen_labels: set[str] = set()
    for root in roots:
        try:
            names = {p.name for p in root.iterdir()}
        except Exception:
            continue
        for marker, label, cs in _PROJECT_MARKERS:
            ok = any(fnmatch.fnmatch(n, marker) for n in names) if marker.startswith("*") else (marker in names)
            if not ok:
                continue
            if label not in seen_labels:
                seen_labels.add(label)
                stacks.append(label)
            for c in cs:
                if c not in cmds:
                    cmds.append(c)
        # 前端工程再细分框架（一眼看出是 Vue 还是 React / Electron）
        if "package.json" in names:
            try:
                pkg = json.loads((root / "package.json").read_text(encoding="utf-8", errors="replace"))
                deps = {**(pkg.get("dependencies") or {}), **(pkg.get("devDependencies") or {})}
                for k, nm in (
                    ("vue", "Vue"),
                    ("react", "React"),
                    ("next", "Next.js"),
                    ("electron", "Electron"),
                    ("vite", "Vite"),
                    ("express", "Express"),
                    ("fastapi", "FastAPI"),
                ):
                    if k in deps and nm not in stacks:
                        stacks.append(nm)
                scripts = pkg.get("scripts") or {}
                for s in ("build", "test", "dev", "start"):
                    if s in scripts and f"npm run {s}" not in cmds:
                        cmds.append(f"npm run {s}")
            except Exception:
                pass
    exts: dict[str, int] = {}
    total_files = 0
    lines_sampled = 0
    files_sampled = 0
    for root, dirs, files in os.walk(base):
        dirs[:] = [d for d in dirs if not d.startswith(".") and d not in _SKIP_DIRS]
        for fn in files:
            if total_files >= 4000:
                break
            p = Path(root) / fn
            sfx = p.suffix.lower()
            if sfx not in _SYM_FAMILY:
                continue
            total_files += 1
            exts[sfx] = exts.get(sfx, 0) + 1
            # 只抽样前 300 个文件读行数，再按比例放大（大仓库不必为此扫全部磁盘）
            if files_sampled < 300:
                try:
                    if p.stat().st_size < 400 * 1024:
                        lines_sampled += len(_ws_read_text(p).splitlines())
                        files_sampled += 1
                except Exception:
                    pass
        if total_files >= 4000:
            break
    total_lines = int(lines_sampled * (total_files / files_sampled)) if files_sampled else 0
    entries = [e for e in _ENTRY_HINTS if (base / e).is_file()][:6]
    parts: list[str] = []
    if stacks:
        parts.append("技术栈：" + " / ".join(dict.fromkeys(stacks)))
    if total_files:
        top = ", ".join(f"{k}×{v}" for k, v in sorted(exts.items(), key=lambda x: -x[1])[:5])
        parts.append(f"源码规模：{total_files} 个文件，约 {total_lines} 行（{top}）")
    if entries:
        parts.append("入口文件：" + "、".join(entries))
    if cmds:
        parts.append("建议验证命令：" + "；".join(cmds[:5]))
    return "\n".join(parts)


_PF_EXT = r"(?:py|pyw|ts|tsx|js|jsx|mjs|cjs|vue|c|cc|cpp|cxx|h|hh|hpp|cs|java|go|rs|rb|php|swift|kt|scala|md|json|ya?ml|toml|ini|cfg|conf|html?|css|scss|less|sql|bat|cmd|ps1|sh|lua|s|asm|txt)"


def _ws_prefetch(wsrow, text: str) -> str:
    """命中预取（①上下文工程）：用户消息里点名的文件（路径/文件名）先替模型读好开头，
    省掉「我先看看这个文件」的一轮工具往返。只读工作区内的文件：单文件取前 80 行/4KB，
    最多 2 个；找不到或读不了就安静跳过，绝不打扰主流程。"""
    try:
        base = Path(str(wsrow["path"]))
    except Exception:
        return ""
    cand: list[str] = []
    seen: set[str] = set()

    def _add(tok: str) -> None:
        tok = tok.strip().strip("'\u201c\u201d\uff0c\u3002\uff1b\uff1a\uff01\uff1f()\uff08\uff09`")
        if not tok or tok in seen or len(tok) > 200:
            return
        if not re.search(r"\." + _PF_EXT + r"$", tok, re.I):
            return
        seen.add(tok)
        cand.append(tok.replace("\\", "/"))

    for m in re.finditer(r"`([^`\n]{1,200})`", text):
        _add(m.group(1))
    for m in re.finditer(r"[\w.\-]+(?:[/\\][\w.\-]+)*\." + _PF_EXT, text, re.I):
        _add(m.group(0))
    cand.sort(key=len, reverse=True)
    blocks: list[str] = []
    for tok in cand[:3]:
        # 绝对路径：落在工作区内才收（转成相对路径走统一解析），工作区外的直接跳过
        m_abs = re.match(r"^[A-Za-z]:[/\\](.+)$", tok)
        if m_abs:
            try:
                rel_cand = os.path.relpath(tok.replace("\\", "/"), str(base).replace("\\", "/"))
                if rel_cand.startswith(".."):
                    continue
                tok = rel_cand.replace("\\", "/")
            except Exception:
                continue
        target: Path | None = None
        try:
            t0, err0 = _ws_resolve(wsrow, tok)
            if not err0 and t0 and t0.is_file():
                target = t0
        except Exception:
            target = None
        if target is None and "/" not in tok:
            # 只有文件名（无目录）：在工作区里搜同名文件（跳过 node_modules/.git 噪声，限量防大仓库卡顿）
            hits: list[Path] = []
            try:
                fname = Path(tok).name.lower()
                visited = 0
                for root, dirs, files in os.walk(base):
                    dirs[:] = [d for d in dirs if not d.startswith((".", "node_modules"))][:40]
                    for f in files:
                        if f.lower() == fname:
                            hits.append(Path(root) / f)
                            if len(hits) >= 2:
                                break
                    visited += len(files)
                    if len(hits) >= 2 or visited > 20000:
                        break
            except Exception:
                hits = []
            if len(hits) == 1:
                target = hits[0]
        if target is None:
            continue
        try:
            if target.stat().st_size > 80_000:
                continue
            txt = _ws_read_text(target)
        except Exception:
            continue
        lines = txt.splitlines()
        seg = "\n".join(lines[:80])[:4000]
        blocks.append(
            f"【{tok}】共 {len(lines)} 行，开头如下（需要更多用 ws_read_file 带 offset 继续读）：\n{seg or '（空文件）'}"
        )
        if len(blocks) >= 2:
            break
    if not blocks:
        return ""
    return "【命中预取】你消息里提到的文件已代为读取开头（如与本任务无关可忽略）：\n\n" + "\n\n".join(blocks)


_GUIDE_NAMES = ("AGENT.md", "AGENTS.md", "CLAUDE.md", "aivoice.md")
_PATH_RULES_CACHE: dict[tuple[str, str], tuple[float, str]] = {}


def _path_rules_for(wsrow, rel: str) -> str:
    """路径级规范（Claude Code 子目录 CLAUDE.md 同款）：读文件时，把该文件所在目录
    及其各级父目录里放的项目指令（AGENT.md / AGENTS.md / CLAUDE.md / aivoice.md）带出来。
    根目录那份已在开局概览里常驻，这里跳过，避免重复注入。只在真正读到该目录文件时才加载。"""
    try:
        base = Path(str(wsrow["path"])).resolve()
        target = (base / rel).resolve()
        if base not in target.parents:
            return ""
    except Exception:
        return ""
    parts: list[str] = []
    # 从工作区根的下级目录一路到文件所在目录
    try:
        rel_dir = target.parent.relative_to(base)
    except Exception:
        return ""
    cur = base
    for seg in ([] if str(rel_dir) == "." else list(rel_dir.parts)):
        cur = cur / seg
        for name in _GUIDE_NAMES:
            gp = cur / name
            if not gp.is_file():
                continue
            key = (str(wsrow["id"]), str(gp))
            hit = _PATH_RULES_CACHE.get(key)
            if hit and time.time() - hit[0] < 60:
                txt = hit[1]
            else:
                try:
                    txt = gp.read_text(encoding="utf-8", errors="replace")[:3000].strip()
                except Exception:
                    txt = ""
                _PATH_RULES_CACHE[key] = (time.time(), txt)
            if txt:
                parts.append(f"【目录规范 {seg}/{name}】\n{txt}")
            break  # 一个目录只认优先级最高的那份
    if not parts:
        return ""
    return "\n\n" + "\n\n".join(parts)


def _ws_overview(wsrow) -> str:
    """工作区概览（Kimi Code 开局注入环境信息同款）：目录树前两层 + 工程画像 + AGENTS.md 项目指引。
    模型一上来就知道项目结构、技术栈和验证命令，不用浪费工具轮次探索；60s 缓存避免连续对话重复扫盘。"""
    key = str(wsrow["id"])
    hit = _WS_OVERVIEW_CACHE.get(key)
    if hit and time.time() - hit[0] < 60:
        return hit[1]
    base = Path(str(wsrow["path"]))
    lines: list[str] = []

    def walk(d: Path, prefix: str, depth: int) -> None:
        if depth > 2 or len(lines) >= 120:
            return
        try:
            entries = sorted(d.iterdir(), key=lambda p: (p.is_file(), p.name.lower()))
        except Exception:
            return
        for p in entries:
            if len(lines) >= 120:
                lines.append(prefix + "…")
                return
            if p.name.startswith(".") or p.name in ("node_modules", "__pycache__", "dist", "build", "out"):
                continue
            lines.append(prefix + p.name + ("/" if p.is_dir() else ""))
            if p.is_dir():
                walk(p, prefix + "  ", depth + 1)

    walk(base, "", 0)
    tree = "\n".join(lines)
    if len(tree) > 4000:
        tree = tree[:4000] + "\n…"
    guide = ""
    for name in _GUIDE_NAMES:
        gp = base / name
        if gp.is_file():
            try:
                g = gp.read_text(encoding="utf-8", errors="replace")[:4000].strip()
            except Exception:
                g = ""
            if g:
                guide = f"\n\n【项目指引 {name}（用户写给 AI 的长期约定，必须遵循）】\n{g}"
            break
    profile = ""
    try:
        profile = _ws_project_profile(base)
    except Exception:
        profile = ""
    prof_txt = f"\n\n【工程画像（开局自动识别，可直接用）】\n{profile}" if profile else ""
    out = f"\n\n【工作区目录结构（前两层，更深的用 ws_list_dir / ws_glob / ws_symbols 看）】\n{tree}{prof_txt}{guide}"
    _WS_OVERVIEW_CACHE[key] = (time.time(), out)
    return out


def _ws_read_text(target: Path) -> str:
    raw = target.read_bytes()
    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError:
        return raw.decode("gbk", errors="replace")


def _ws_apply_edits(wsrow, args: dict[str, Any]) -> tuple[str | None, str | None, str]:
    """ws_edit_file 的核心：对工作区文件做精确查找替换（Kimi Code 的 Edit 工具同款）。

    返回 (新内容, 错误信息, 相对路径)。edits=[{old, new}]，也兼容单组 old/new 直传。
    每段 old 必须在原文件中恰好出现一次——找不到或有歧义都报错让模型重试，
    绝不模糊匹配，避免改错位置。
    """
    rel = str(args.get("path") or "")
    if not rel:
        return None, "ws_edit_file 需要 path 参数（相对工作区根目录的文件路径）。", rel
    target, err = _ws_resolve(wsrow, rel)
    if err:
        return None, err, rel
    if not target.is_file():
        return None, f"文件不存在：{rel}。修改已有文件前先用 ws_read_file 确认路径；新建文件请用 ws_write_file。", rel
    edits = args.get("edits")
    if not isinstance(edits, list) or not edits:
        one_old, one_new = args.get("old"), args.get("new")
        edits = [{"old": one_old, "new": one_new}] if isinstance(one_old, str) else []
    if not edits:
        return None, "ws_edit_file 需要 edits 参数：[{old, new}] 列表（old 是原文件中唯一的一段原文，new 是替换后的内容）。", rel
    try:
        raw_text = _ws_read_text(target)
    except Exception as exc:  # noqa: BLE001
        return None, f"读取原文件失败：{exc}", rel
    # 换行规范化：Windows 文件是 CRLF，模型给的 old/new 通常是 LF——不统一的话逐字符匹配必然失败。
    # 匹配全程用 LF，写回时恢复文件原有的换行风格。
    newline = "\r\n" if "\r\n" in raw_text else "\n"
    content = raw_text.replace("\r\n", "\n")
    for i, e in enumerate(edits):
        if not isinstance(e, dict) or not isinstance(e.get("old"), str) or not isinstance(e.get("new"), str):
            return None, f"第 {i + 1} 段编辑格式不对：每段需要 old（原文）和 new（新文）两个字符串。", rel
        old = e["old"].replace("\r\n", "\n")
        new = e["new"].replace("\r\n", "\n")
        if not old:
            return None, f"第 {i + 1} 段编辑的 old 不能为空。", rel
        n = content.count(old)
        if n == 0:
            # 模糊兜底（Aider 式）：逐行去掉行尾空白后相等也算命中——模型经常带错缩进/行尾空格。
            # 命中处用文件原有的行（保留原缩进风格），只替换内容差异。
            old_lines = [ln.rstrip() for ln in old.split("\n")]
            cl = content.split("\n")
            hits = [
                k
                for k in range(len(cl) - len(old_lines) + 1)
                if [ln.rstrip() for ln in cl[k : k + len(old_lines)]] == old_lines
            ]
            if len(hits) == 1:
                k = hits[0]
                cl[k : k + len(old_lines)] = new.split("\n")
                content = "\n".join(cl)
                continue
            return None, (
                f"第 {i + 1} 段编辑的 old 在文件里找不到（必须和原文件逐字符一致，含缩进和换行）。"
                "请先用 ws_read_file 重新读一遍文件，再原样复制要替换的片段。"
            ), rel
        if n > 1:
            return None, f"第 {i + 1} 段编辑的 old 在文件里出现了 {n} 次，无法确定改哪一处。请扩大 old 的范围（多带几行上下文）让它唯一。", rel
        content = content.replace(old, new, 1)
    if newline != "\n":
        content = content.replace("\n", newline)
    return content, None, rel


def _ws_read_gate(wsrow, rel: str, read_state: dict[str, float]) -> str:
    """读后写强制（Claude Code 的 Edit 前置条件同款）：返回空 = 放行，否则是给模型的拦截说明。

    只对已有文件生效（新建不用读）。两道检查：
    1. 本轮还没 ws_read_file 读过它 → 拦下，防止凭记忆盲改；
    2. 读过之后 mtime 变了（外部编辑器 / ws_run_command 动过）→ 拦下要求重读，
       防止基于旧内容算出的 old/new 覆盖掉别人的变化。
    我方自己的写入会即时登记新 mtime（_ws_mark_read），所以连续编辑不会被误拦。
    """
    try:
        target, err = _ws_resolve(wsrow, rel)
        if err or target is None or not target.is_file():
            return ""
        mtime = target.stat().st_mtime
    except Exception:
        return ""
    seen = read_state.get(rel.replace("\\", "/").lstrip("./"))
    if seen is None:
        return (
            f"还没有读过 {rel}。修改已有文件前必须先用 ws_read_file 读它（大文件用 offset/limit 分段读），"
            "读过之后再提交这次改动。"
        )
    if abs(mtime - seen) > 1e-6:
        return (
            f"{rel} 在你上次读取之后被改动过（外部编辑器或命令都可能），直接写会覆盖那些变化。"
            "请重新 ws_read_file 读一遍，基于新内容重新提交改动。"
        )
    return ""


def _ws_mark_read(wsrow, rel: str, read_state: dict[str, float]) -> float | None:
    """读成功 / 我方写入成功后登记文件当前 mtime（读后写闸门的状态来源）。返回登记的 mtime，失败 None。"""
    try:
        if not rel:
            return None
        target, err = _ws_resolve(wsrow, rel)
        if not err and target is not None and target.is_file():
            mt = target.stat().st_mtime
            read_state[rel.replace("\\", "/").lstrip("./")] = mt
            return mt
    except Exception:
        pass
    return None


def _ws_read_key(rel: str, args: dict[str, Any]) -> str:
    """重复读短路的缓存键：文件 + 读取区间。"""
    try:
        off = max(0, int(args.get("offset") or 0))
        lim = max(0, int(args.get("limit") or 0))
    except (TypeError, ValueError):
        off = lim = 0
    return f"{rel.replace(chr(92), '/').lstrip('./')}|{off}|{lim}"


def _ws_read_shortcircuit(
    wsrow, args: dict[str, Any], cache: dict[str, tuple[float, int]], seq: int
) -> dict[str, Any] | None:
    """重复读短路：同轮内同文件同区间、文件未变、且上次读取还在近期上下文里（≤6 个工具结果，
    与 micro-compaction 的完整保留窗口对齐）→ 返回占位结果，不再重发几千字文件内容。
    能力无损：那次读取的原文仍在上下文里；真被压缩掉了，占位文案会引导模型换 offset 重读。"""
    rel = str(args.get("path") or "")
    if not rel or wsrow is None:
        return None
    key = _ws_read_key(rel, args)
    hit = cache.get(key)
    if not hit:
        return None
    target, err = _ws_resolve(wsrow, rel)
    if err or target is None or not target.is_file():
        return None
    try:
        mt = target.stat().st_mtime
    except Exception:
        return None
    if abs(hit[0] - mt) > 1e-6 or seq - hit[1] > 6:
        return None
    return {
        "summary": f"未变化：{rel}",
        "for_model": (
            f"{rel} 和你上次读取（同一区间）时完全一致、没有变化，内容就是上文那次读取的结果，直接引用即可，不要重复读取。"
            "如果上文里已经看不到那次内容（被压缩了），换一个 offset/limit 组合重新读。"
        ),
        "label": "工作区 › 读取 " + rel,
    }


def _node_exe() -> str:
    """找一个可用的 node：PATH 优先，其次工程自带 tools/node（打包离线场景）。找不到返回空。"""
    cands = [shutil.which("node"), str(Path(__file__).resolve().parent / "tools" / "node" / "node.exe")]
    for c in cands:
        if c and Path(c).is_file():
            return c
    return ""


def _js_syntax_check(content: str, ext: str) -> str:
    """node --check 做廉价 JS 语法检查（思路同 Python compile）：模型写坏 JS 当场看到报错。
    .js 里写 ESM（import/export）会被 CJS 规则误报「outside a module」，换 .mjs 再查一次。"""
    node = _node_exe()
    if not node:
        return ""

    def _check(suffix: str) -> tuple[int, str] | None:
        try:
            with tempfile.NamedTemporaryFile("w", suffix=suffix, delete=False, encoding="utf-8") as f:
                f.write(content)
                tmp = f.name
        except Exception:
            return None
        try:
            flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
            proc = subprocess.run([node, "--check", tmp], capture_output=True, timeout=10, creationflags=flags)
            return proc.returncode, (proc.stderr or b"").decode("utf-8", errors="replace").strip()
        except Exception:
            return None
        finally:
            with contextlib.suppress(Exception):
                Path(tmp).unlink()

    got = _check(ext)
    if got is None or got[0] == 0:
        return ""
    _code, err = got
    if ext == ".js" and "module" in err.lower():
        got2 = _check(".mjs")
        if got2 is None or got2[0] == 0:
            return ""
        _code, err = got2
    loc, msg = "", ""
    for ln in [x for x in err.splitlines() if x.strip()]:
        m = re.match(r"^(.*?):(\d+)$", ln.strip())
        if m and not msg:
            loc = f"（第 {m.group(2)} 行）"
            continue
        if re.match(r"^\w*Error\b", ln.strip()):
            msg = ln.strip()
            break
    return f"JS 语法错误{loc}：{msg or (err[:180] or 'node --check 报错')}"


_TS_CHECK_JS = """// 写入后 TS/TSX/Vue <script> 廉价语法检查：TypeScript 解析器只查语法不查类型（毫秒级）。
// 用法：node aivoice_ts_check.js <ts|tsx|js> <typescript.js路径> < 源码；有语法错误退出码 1 并输出首条错误。
const fs = require('fs')
let ts
try {
  ts = require(process.argv[3])
} catch (e) {
  process.exit(0) // 找不到 TypeScript 解析器就安静跳过，不阻塞写入
}
const src = fs.readFileSync(0, 'utf8')
const kind = (process.argv[2] || 'ts').toLowerCase()
const scriptKind = kind === 'tsx' ? ts.ScriptKind.TSX : kind === 'js' ? ts.ScriptKind.JS : ts.ScriptKind.TS
const sf = ts.createSourceFile('check.' + kind, src, ts.ScriptTarget.Latest, true, scriptKind)
const diags = (sf.parseDiagnostics || []).filter((d) => d.category === ts.DiagnosticCategory.Error)
if (diags.length) {
  const d = diags[0]
  const pos = sf.getLineAndCharacterOfPosition(d.start)
  console.log('第 ' + (pos.line + 1) + ' 行第 ' + (pos.character + 1) + ' 列：' + ts.flattenDiagnosticMessageText(d.messageText, ' '))
  process.exit(1)
}
process.exit(0)
"""
_TS_CHECK_PATH = ""


def _ts_check_script() -> str:
    """检查器 JS 落到临时目录一次，之后复用（进程内存缓存路径）。"""
    global _TS_CHECK_PATH
    if _TS_CHECK_PATH:
        return _TS_CHECK_PATH
    import tempfile

    try:
        d = Path(tempfile.gettempdir()) / "aivoice_ts_check.js"
        d.write_text(_TS_CHECK_JS, encoding="utf-8")
        _TS_CHECK_PATH = str(d)
    except Exception:
        _TS_CHECK_PATH = ""
    return _TS_CHECK_PATH


def _find_ts_lib(base: Path | None) -> str:
    """工作区（及其一级子目录，monorepo 友好）的 node_modules 里找 typescript/lib/typescript.js。"""
    if not base:
        return ""
    roots = [Path(base) / "node_modules" / "typescript" / "lib" / "typescript.js"]
    try:
        for child in sorted(Path(base).iterdir()):
            if child.is_dir() and not child.name.startswith("."):
                roots.append(child / "node_modules" / "typescript" / "lib" / "typescript.js")
    except OSError:
        pass
    for r in roots:
        try:
            if r.is_file():
                return str(r)
        except OSError:
            continue
    return ""


def _ts_syntax_check(content: str, ext: str, base: Path | None) -> str:
    """TypeScript 解析器做 TS/TSX/Vue <script> 的廉价语法检查（毫秒级，只查语法不查类型）。
    找不到 node_modules/typescript（非 TS 工程）就安静跳过，不阻塞写入。"""
    script = _ts_check_script()
    if not script:
        return ""
    ts_lib = _find_ts_lib(base) or _find_ts_lib(Path(__file__).resolve().parent)
    if not ts_lib:
        return ""
    src = content
    loader = "ts"
    if ext == ".tsx":
        loader = "tsx"
    elif ext == ".vue":
        m = re.search(r'<script[^>]*\blang=["\'](ts|tsx)["\'][^>]*>(.*?)</script>', content, re.S | re.I)
        if m:
            loader = "tsx" if m.group(1).lower() == "tsx" else "ts"
            src = m.group(2)
        else:
            m = re.search(r"<script[^>]*>(.*?)</script>", content, re.S | re.I)
            if not m:
                return ""
            loader = "js"
            src = m.group(1)
    try:
        proc = subprocess.run(
            [_node_exe(), script, loader, ts_lib],
            input=src.encode("utf-8", "ignore"),
            capture_output=True,
            timeout=20,
        )
        if proc.returncode == 0:
            return ""
        err = proc.stdout.decode("utf-8", "replace").strip() or "语法错误"
        return f"语法错误（{loader}）：{err[:200]}"
    except Exception:
        return ""



def _syntax_error_for(rel: str, content: str, base: Path | None = None) -> str:
    """写入后立刻做一次廉价语法检查（Python compile / JSON loads / node --check）。
    模型下一轮就能看到真实报错，而不是等整套构建跑完才知道写坏了。"""
    ext = Path(rel).suffix.lower()
    if ext == ".py":
        try:
            compile(content, rel or "<file>", "exec")
        except SyntaxError as exc:
            line = (exc.text or "").strip()
            return f"{exc.msg}（第 {exc.lineno} 行）" + (f"\n> {line}" if line else "")
        except ValueError as exc:
            return str(exc)
    elif ext == ".json":
        try:
            json.loads(content)
        except json.JSONDecodeError as exc:
            return f"{exc.msg}（第 {exc.lineno} 行第 {exc.colno} 列）"
    elif ext in (".js", ".mjs", ".cjs"):
        return _js_syntax_check(content, ext)
    elif ext in (".ts", ".tsx", ".vue"):
        # TS/TSX/Vue：TypeScript 解析器快检查（工程 node_modules 里有 typescript 才启用，毫秒级）
        return _ts_syntax_check(content, ext, base)
    return ""


def _ws_diff_lines(
    old_lines: list[str], new_lines: list[str], cap: int = 240
) -> tuple[int, int, list[dict], bool]:
    """行级 diff（写入落盘统计与确认卡预览共用）：返回 (added, removed, diff_lines, truncated)。
    diff_lines 元素 {t: '+/-/ ', s: 内容, a?: 旧行号, b?: 新行号}；上下文最多留 3 行。"""
    added = removed = 0
    diff_lines: list[dict] = []

    def _push(t: str, lines: list[str], a_start: int | None = None, b_start: int | None = None) -> None:
        """a = 旧文件行号（- 与上下文），b = 新文件行号（+ 与上下文）；AutoClaw 式双行号栏。"""
        for k, ln in enumerate(lines):
            if len(diff_lines) < cap:
                item: dict[str, Any] = {"t": t, "s": ln[:500]}
                if a_start is not None:
                    item["a"] = a_start + k
                if b_start is not None:
                    item["b"] = b_start + k
                diff_lines.append(item)

    sm = difflib.SequenceMatcher(None, old_lines, new_lines, autojunk=False)
    for tag, i1, i2, j1, j2 in sm.get_opcodes():
        if tag in ("replace", "delete"):
            removed += i2 - i1
        if tag in ("replace", "insert"):
            added += j2 - j1
        if tag == "equal":
            _push(" ", old_lines[i1 : min(i2, i1 + 3)], a_start=i1 + 1, b_start=j1 + 1)
            if i2 - i1 > 3:
                _push(" ", ["…"])
        else:
            _push("-", old_lines[i1:i2], a_start=i1 + 1)
            _push("+", new_lines[j1:j2], b_start=j1 + 1)
    return added, removed, diff_lines, len(diff_lines) >= cap


def _ws_preview_diff(wsrow, rel: str, content: str, cap: int = 120) -> dict[str, Any] | None:
    """确认卡用的「落盘前改动预览」：老文件 vs 即将写入的内容。文件不存在（新建）返回 None。"""
    try:
        target, err = _ws_resolve(wsrow, rel)
        if err or not target.is_file():
            return None
        old_text = _ws_read_text(target)
        added, removed, lines, truncated = _ws_diff_lines(old_text.splitlines(), content.splitlines(), cap)
        if not added and not removed:
            return None  # 内容没变，没什么可预览的
        return {"added": added, "removed": removed, "lines": lines, "truncated": truncated}
    except Exception:
        return None  # 预览失败不挡确认流程，退回纯文本预览


def _ws_append_content(wsrow, rel: str, chunk: str) -> tuple[str, str | None]:
    """append=true 的落盘内容：已有内容 + 本次片段（大文件分段写用）。
    文件不存在时等同新建；已有内容末尾没换行、片段又不以换行开头时补一个换行，
    避免两段代码粘在同一行。"""
    target, err = _ws_resolve(wsrow, rel)
    if err:
        return "", err
    if not target.is_file():
        return chunk, None
    try:
        old = _ws_read_text(target)
    except Exception as exc:  # noqa: BLE001
        return "", f"读取已有内容失败：{exc}"
    if old and not old.endswith(("\n", "\r")):
        old += "\r\n" if "\r\n" in old else "\n"
    return old + chunk, None


def _ws_write_with_diff(wsrow, rel: str, content: str, verb: str) -> dict[str, Any]:
    """落盘 + 行级 diff 统计（ws_write_file / ws_edit_file 共用）：给前端红绿 diff 视图和 +A -R 计数。"""
    target, err = _ws_resolve(wsrow, rel)
    if err:
        return {"summary": "路径无效", "for_model": err, "ok": False}
    old_lines: list[str] = []
    newline_style = "\n"
    existed = target.is_file()
    if existed:
        try:
            _old_text = _ws_read_text(target)
            old_lines = _old_text.splitlines()
            newline_style = "\r\n" if "\r\n" in _old_text else "\n"
        except Exception:
            old_lines = []
        _ws_backup_save(wsrow, rel, target)  # 写入前备份，供「撤销改动」一键还原
    try:
        target.parent.mkdir(parents=True, exist_ok=True)
        # 字节级写入（write_text 在 Windows 会把 \n 二次翻译成 \r\n，可能写出 \r\r\n）；
        # 覆盖已有文件时保持它原来的换行风格，新文件按模型给的原样
        out = content
        if existed and newline_style == "\r\n" and "\r\n" not in out:
            out = out.replace("\n", "\r\n")
        target.write_bytes(out.encode("utf-8"))
    except Exception as exc:  # noqa: BLE001
        return {"summary": "写入失败", "for_model": f"写入文件失败：{exc}。请告诉用户写入没有生效。", "ok": False}
    new_lines = content.splitlines()
    if existed:
        added, removed, diff_lines, diff_truncated = _ws_diff_lines(old_lines, new_lines)
    else:
        added, removed = len(new_lines), 0
        diff_lines = [{"t": "+", "s": ln[:500], "b": k + 1} for k, ln in enumerate(new_lines[:240])]
        diff_truncated = len(new_lines) > 240
    stat = f"+{added} -{removed}" if existed else f"+{added}"
    diff_obj = {"added": added, "removed": removed, "lines": diff_lines, "truncated": diff_truncated}
    syntax = _syntax_error_for(rel, content, Path(str(wsrow["path"])))
    if syntax:
        return {
            "summary": f"已{verb} {rel}，但语法检查未通过",
            "for_model": (
                f"文件已{verb}写入：{rel}（改动 {stat}），但【语法检查未通过】：\n{syntax}\n"
                "请立刻用 ws_edit_file 修正这处语法错误，改完再跑验证。不要向用户报告任务完成。"
            ),
            "label": "工作区 › " + verb + " " + rel,
            "diff": diff_obj,
            "ok": False,
            "syntax_error": syntax[:800],
        }
    return {
        "summary": f"已{verb} {rel}（{stat}）",
        "for_model": f"文件已{verb}成功：{rel}（相对工作区 {wsrow['name']}），改动 {stat}，现共 {len(content)} 字。请向用户简要汇报改了什么。",
        "label": "工作区 › " + verb + " " + rel,
        "diff": diff_obj,
    }


def _ws_replace_scan(wsrow, args: dict[str, Any]) -> tuple[list[dict[str, Any]] | None, int, str]:
    """ws_replace_in_files 的 dry-run：全工作区扫描，返回 (命中文件列表, 总命中数, 错误信息)。

    列表元素 {rel, target, count, new_text, enc}；一个都没命中时列表为空（不是错误）。
    跳过隐藏/依赖/产物目录、二进制和 >1MB 的文件（与 ws_grep 同一套规矩）。
    """
    pattern = str(args.get("pattern") or "")
    if not pattern:
        return None, 0, "ws_replace_in_files 需要 pattern 参数（要查找的文本，regex=true 时是正则）。"
    replacement = args.get("replacement")
    if not isinstance(replacement, str):
        return None, 0, "ws_replace_in_files 需要 replacement 参数（替换成什么；可以是空字符串表示删除）。"
    use_regex = bool(args.get("regex"))
    flags = re.IGNORECASE if args.get("ignore_case") else 0
    if use_regex:
        try:
            rx = re.compile(pattern, flags)
        except re.error as exc:
            return None, 0, f"正则表达式无效：{exc}。请修正后重试（或去掉 regex 按字面量查找）。"
    else:
        rx = re.compile(re.escape(pattern), flags)
    include = str(args.get("include") or "").strip()
    includes = [s.strip() for s in include.split(",") if s.strip()]
    ws_root = Path(str(wsrow["path"])).resolve()
    base = ws_root
    sub = str(args.get("path") or "").strip()
    if sub:
        subp, err = _ws_resolve(wsrow, sub)
        if err:
            return None, 0, err
        if not subp.is_dir():
            return None, 0, f"{sub} 不是文件夹。path 参数填子目录（留空 = 整个工作区）。"
        base = subp
    files: list[dict[str, Any]] = []
    total = 0
    for root, dirs, names in os.walk(base):
        dirs[:] = [d for d in dirs if not d.startswith(".") and d not in ("node_modules", "__pycache__", "dist", "build", "out")]
        for fn in sorted(names):
            p = Path(root) / fn
            if includes and not any(fnmatch.fnmatch(fn, inc) for inc in includes):
                continue
            try:
                if p.stat().st_size > 1024 * 1024:
                    continue
                raw = p.read_bytes()
                if b"\x00" in raw[:4096]:
                    continue
            except Exception:
                continue
            # 记下原编码：GBK 老文件替换后按原编码写回，不悄悄转码（编译器可能只认 GBK）
            try:
                text = raw.decode("utf-8")
                enc = "utf-8"
            except UnicodeDecodeError:
                text = raw.decode("gbk", errors="replace")
                enc = "gbk"
            n = len(rx.findall(text))
            if not n:
                continue
            try:
                new_text = rx.sub(replacement, text) if use_regex else rx.sub(lambda _m: replacement, text)
            except re.error as exc:
                return None, 0, f"replacement 无效：{exc}（正则模式下的 \\1 等分组引用必须存在于 pattern 里）。"
            rel = p.relative_to(ws_root).as_posix()
            files.append({"rel": rel, "target": p, "count": n, "new_text": new_text, "enc": enc})
            total += n
            if len(files) >= 200:
                return files, total, ""
    return files, total, ""


def _ws_replace_apply(wsrow, files: list[dict[str, Any]]) -> dict[str, Any]:
    """批量替换落盘：逐文件备份 → 写入（保原换行/编码）→ 语法检查，汇总成功/失败。"""
    done: list[str] = []
    failed: list[str] = []
    syntax_bad: list[str] = []
    added_sum = removed_sum = 0
    hits_sum = 0
    for f in files:
        rel, target, new_text = f["rel"], f["target"], f["new_text"]
        try:
            old_text = _ws_read_text(target)
            newline_style = "\r\n" if "\r\n" in old_text else "\n"
            _ws_backup_save(wsrow, rel, target)  # 每个文件都留后悔药（撤销改动可还原）
            out = new_text
            if newline_style == "\r\n" and "\r\n" not in out:
                out = out.replace("\n", "\r\n")
            target.write_bytes(out.encode(f["enc"], errors="replace"))
            a, r, _dl, _tr = _ws_diff_lines(old_text.splitlines(), out.splitlines(), cap=0)
            added_sum += a
            removed_sum += r
            hits_sum += f["count"]
            done.append(f"{rel}（{f['count']} 处）")
            syn = _syntax_error_for(rel, out, Path(str(wsrow["path"])))
            if syn:
                syntax_bad.append(f"{rel}：{syn.splitlines()[0][:120]}")
        except Exception as exc:  # noqa: BLE001
            failed.append(f"{rel}（{exc}）")
    lines = [f"批量替换完成：{len(done)} 个文件共 {hits_sum} 处（合计 +{added_sum} -{removed_sum} 行）。"]
    if done:
        lines.append("已修改：\n" + "\n".join(done[:60]) + (f"\n… 另有 {len(done) - 60} 个文件" if len(done) > 60 else ""))
    if failed:
        lines.append("写入失败（未改动）：\n" + "\n".join(failed[:20]))
    if syntax_bad:
        lines.append(
            "【语法检查未通过】以下文件改完有语法错误，请立刻用 ws_read_file 查看、ws_edit_file 修正：\n"
            + "\n".join(syntax_bad[:20])
        )
    lines.append("请向用户简要汇报改了哪些文件、共多少处；如改动涉及逻辑，用 ws_run_command 跑构建/测试验证。")
    return {
        "summary": f"批量替换：{len(done)} 个文件 {hits_sum} 处" + (f"，{len(failed)} 个失败" if failed else ""),
        "for_model": "\n".join(lines),
        "label": "工作区 › 批量替换",
        "ok": not failed and not syntax_bad,
    }


def _fs_mcp_names() -> set[str]:
    """识别「文件系统类」MCP 服务器（命令行带 server-filesystem，指向 mcp_files 沙盒的那类）。

    它们的工具与工作区 ws_* 工具功能重叠但目录不同：绑定了工作区的会话必须把它们从
    工具清单里藏起来并拦截误调用，否则模型会把该写进项目的文件写进 mcp_files。
    """
    out: set[str] = set()
    for s in _mcp.servers.values():
        c = getattr(s, "cfg", None)
        if not isinstance(c, dict):
            continue
        cmd = " ".join([str(c.get("command") or "")] + [str(a) for a in (c.get("args") or []) if isinstance(a, str)])
        if "server-filesystem" in cmd:
            out.add(mcpclient.sanitize_name(s.name))
    return out


# 工作区写入权限档位：ask=默认（每次弹卡）/ auto=自动审核（新建直写、覆盖仍弹卡）/ full=完全访问（全部直写）
_WS_PERMS = ("ask", "auto", "full")


def _ws_rules(wsrow) -> list[dict[str, Any]]:
    """工作区的权限规则（Kimi Code 的 allow/ask/deny 规则）：[{tool, pattern, action}]。"""
    try:
        rules = json.loads(str(wsrow["rules"] or "[]"))
    except Exception:
        return []
    return [r for r in rules if isinstance(r, dict)] if isinstance(rules, list) else []


def _ws_rule_action(wsrow, tool: str, target: str) -> str:
    """首条命中的规则生效，返回 allow / ask / deny；没命中返回 ''（走三档默认逻辑）。
    pattern 对文件工具匹配相对路径，对命令工具匹配命令文本（都支持 * 通配）。"""
    t = (target or "").replace("\\", "/").strip()
    for r in _ws_rules(wsrow):
        rt = str(r.get("tool") or "*")
        if rt not in ("*", tool):
            continue
        pat = (str(r.get("pattern") or "*").strip() or "*").replace("\\", "/")
        if (
            fnmatch.fnmatch(t, pat)
            or fnmatch.fnmatch(t.split("/")[-1], pat)
            or (pat.endswith("*") and t.startswith(pat[:-1]))
        ):
            act = str(r.get("action") or "")
            if act in ("allow", "ask", "deny"):
                return act
    return ""


# ---------------- 改动回滚：写入前自动备份，/api/ws/revert 一键还原 ----------------
_WS_BAK_DIR = DATA_DIR / "ws_backups"
_WS_BAK_INDEX = _WS_BAK_DIR / "index.json"
try:
    _WS_BAK: dict[str, list[dict[str, Any]]] = json.loads(_WS_BAK_INDEX.read_text(encoding="utf-8"))
    if not isinstance(_WS_BAK, dict):
        _WS_BAK = {}
except Exception:
    _WS_BAK = {}


def _ws_backup_save(wsrow, rel: str, target: Path) -> None:
    """写入前把旧文件存进备份栈（每个文件最多 20 份），供「撤销改动」还原。"""
    try:
        _WS_BAK_DIR.mkdir(parents=True, exist_ok=True)
        fn = uuid.uuid4().hex + ".bak"
        (_WS_BAK_DIR / fn).write_bytes(target.read_bytes())
        key = f"{wsrow['id']}|{rel}"
        st = _WS_BAK.setdefault(key, [])
        st.append({"f": fn, "ts": time.time()})
        while len(st) > 20:
            old = st.pop(0)
            with contextlib.suppress(Exception):
                (_WS_BAK_DIR / str(old.get("f"))).unlink()
        _WS_BAK_INDEX.write_text(json.dumps(_WS_BAK, ensure_ascii=False), encoding="utf-8")
    except Exception:
        pass  # 备份失败不阻塞写入


def _ws_backup_pop(wsrow, rel: str) -> bytes | None:
    """弹出最近一份备份（撤销最近一次改动）。"""
    key = f"{wsrow['id']}|{rel}"
    st = _WS_BAK.get(key) or []
    if not st:
        return None
    ent = st.pop()
    try:
        data = (_WS_BAK_DIR / str(ent.get("f"))).read_bytes()
    except Exception:
        data = None
    with contextlib.suppress(Exception):
        (_WS_BAK_DIR / str(ent.get("f"))).unlink()
    _WS_BAK_INDEX.write_text(json.dumps(_WS_BAK, ensure_ascii=False), encoding="utf-8")
    return data


def _ws_backup_count(wsrow, rel: str) -> int:
    return len(_WS_BAK.get(f"{wsrow['id']}|{rel}") or [])


# ---------------- 后台任务：ws_run_command(background=true) 启动，ws_task_output 查看 ----------------
_BG_TASKS: dict[str, dict[str, Any]] = {}
_CRON_TASKS: dict[str, dict[str, Any]] = {}   # ws_cron 定时任务
_MONITORS: dict[str, dict[str, Any]] = {}      # ws_monitor 日志监控
_PLAN_STATE: dict[str, dict[str, Any]] = {}    # ws_plan 计划模式（按 conv_id）
_WORKTREES: dict[str, dict[str, Any]] = {}     # ws_worktree 工作树
_TEAMS: dict[str, dict[str, Any]] = {}         # ws_team 多代理团队
_REMOTE_TOKENS: dict[str, dict[str, Any]] = {}  # ws_remote 一次性触发 token
_GOALS: dict[str, dict[str, Any]] = {}               # ws_goal 自主目标状态


def _goals_ensure_table(conn: Any) -> None:
    conn.execute("CREATE TABLE IF NOT EXISTS goals(conv_id TEXT PRIMARY KEY, ts REAL, data TEXT)")


def _goals_load() -> None:
    """启动时从 sessions.db 恢复长期目标（关掉软件重开还能接着推进）。"""
    try:
        conn = sqlite3.connect(DB_PATH, check_same_thread=False)
        _goals_ensure_table(conn)
        for cid, data in conn.execute("SELECT conv_id, data FROM goals"):
            try:
                obj = json.loads(data)
                if isinstance(obj, dict) and obj.get("goal"):
                    _GOALS[str(cid)] = obj
            except Exception:  # noqa: BLE001
                continue
        conn.close()
        if _GOALS:
            print(f"[目标] 已恢复 {len(_GOALS)} 个长期目标", flush=True)
    except Exception as exc:  # noqa: BLE001
        print(f"[目标] 恢复失败（忽略）: {exc}", flush=True)


def _goals_save(cid: str) -> None:
    """把某个目标的状态落库（每次 ws_goal 修改后调用）。"""
    g = _GOALS.get(cid)
    if not g:
        return
    try:
        conn = sqlite3.connect(DB_PATH, check_same_thread=False)
        _goals_ensure_table(conn)
        conn.execute(
            "INSERT INTO goals(conv_id, ts, data) VALUES (?,?,?) "
            "ON CONFLICT(conv_id) DO UPDATE SET ts=excluded.ts, data=excluded.data",
            (cid, time.time(), json.dumps(g, ensure_ascii=False)),
        )
        conn.commit()
        conn.close()
    except Exception as exc:  # noqa: BLE001
        print(f"[目标] 落库失败（忽略）: {exc}", flush=True)


def _goals_delete(cid: str) -> None:
    try:
        conn = sqlite3.connect(DB_PATH, check_same_thread=False)
        conn.execute("DELETE FROM goals WHERE conv_id=?", (cid,))
        conn.commit()
        conn.close()
    except Exception:  # noqa: BLE001
        pass


async def _bg_reader(t: dict[str, Any]) -> None:
    """后台命令的输出泵：持续读进环形缓冲（留尾 200KB），进程结束标记 done。"""
    proc = t["proc"]
    try:
        while True:
            chunk = await proc.stdout.read(4096)
            if not chunk:
                break
            t["buf"] += chunk
            if len(t["buf"]) > 400_000:
                t["buf"] = t["buf"][-200_000:]
    except Exception:
        pass
    with contextlib.suppress(Exception):
        await proc.wait()
    t["exit"] = proc.returncode
    t["done"] = True


def _bg_gc() -> None:
    """已完成的旧任务只留最近 20 个。"""
    done = sorted((k for k, v in _BG_TASKS.items() if v.get("done")), key=lambda k: _BG_TASKS[k].get("ts") or 0)
    for k in done[:-20]:
        _BG_TASKS.pop(k, None)

# 文件沙盒服务器的写类工具：未绑定工作区的对话不允许调用（防止把该进项目的文件写进 mcp_files）
_FS_WRITE_TOOLS = {"write_file", "write_text_file", "edit_file", "create_directory", "move_file"}


def _ws_perm(wsrow) -> str:
    """读工作区的写入权限档位；旧记录无值或值非法时按默认（每次确认）。"""
    try:
        p = str(wsrow["perm"] or "").strip()
    except (KeyError, IndexError):
        p = ""
    return p if p in _WS_PERMS else "ask"


def _provider_for_model(cfg: dict[str, Any], model: str) -> dict[str, Any] | None:
    """找到配置了这个模型的运营商（生图/实时接口要用对应运营商的 Key）。
    多个运营商托管同名模型时，优先「当前激活」的那家——默认模型的流量维持原路由，
    不会因为别家也挂了同名模型就被悄悄改道。"""
    active_id = str((cfg.get("active") or {}).get("provider") or "")
    first = None
    for prov in cfg.get("providers") or []:
        if model in (prov.get("models") or []):
            if str(prov.get("id")) == active_id:
                return prov
            if first is None:
                first = prov
    return first


def _image_candidates(cfg: dict[str, Any], prefer_model: str = "") -> list[tuple[dict[str, Any], str]]:
    """按优先级列出可用于生图的 (运营商, 模型)：指定的生图模型 > 当前模型带生图标签 >
    各运营商的生图标签模型 > 按名字兜底匹配。调用方逐个尝试，失败自动换下一个，实现跨运营商容错。

    注意：指定的/当前的对话模型（如 step-1o）不能直接拿去画图，必须带生图标签才优先。
    """
    providers = cfg.get("providers") or []
    prefer_model = (prefer_model or "").strip()
    seen: set[tuple[str, str]] = set()
    out: list[tuple[dict[str, Any], str]] = []

    def _add(prov: dict[str, Any] | None, model: str) -> None:
        if not prov or not (model or "").strip():
            return
        key = (str(prov.get("id")), model)
        if key in seen:
            return
        seen.add(key)
        out.append((prov, model))

    if prefer_model:
        prov = _provider_for_model(cfg, prefer_model)
        if prov and "image" in ((provider_model_meta(prov).get(prefer_model) or {}).get("caps") or []):
            _add(prov, prefer_model)
    cur = (cfg.get("model") or "").strip()
    if cur:
        prov = _provider_for_model(cfg, cur)
        if prov and "image" in ((provider_model_meta(prov).get(cur) or {}).get("caps") or []):
            _add(prov, cur)
    for prov in providers:
        for model, meta in provider_model_meta(prov).items():
            if "image" in (meta.get("caps") or []):
                _add(prov, model)
    # 兜底：按名字再找一遍（有的运营商不会带能力元数据）
    image_words = (
        "dall", "flux", "seedream", "imagen", "kolors", "midjourney", "mj-", "sd3", "sdxl",
        "stable-diffusion", "text2img", "txt2img", "cogview", "ideogram", "recraft", "wanx",
        "janus", "t2i", "draw", "paint", "image-gen", "bailu-image", "-image", "text-to-image",
    )
    for prov in providers:
        for model in prov.get("models") or []:
            low = (model or "").lower()
            if any(w in low for w in CAP_BLOCK):
                continue
            if any(w in low for w in image_words):
                _add(prov, model)
    return out


def _pick_image_model(cfg: dict[str, Any], prefer_model: str = "") -> tuple[Any, str]:
    """选出用于生图的 (运营商, 模型)：候选列表的第一个；一个都没有返回 (None, '')。"""
    cands = _image_candidates(cfg, prefer_model)
    return cands[0] if cands else (None, "")


async def generate_images(prov: dict[str, Any], model: str, prompt: str) -> list[str]:
    """调 /images/generations 生图，统一返回 data URL（b64 优先，url 会抓回来转 b64）。

    首选带 size+response_format 的完整请求；上游不认这些参数报 400 时，
    退到最小请求（只留 model/prompt/n），很多中转站只转发最基础的参数。
    """
    root = api_root(prov)
    headers = auth_headers(prov)
    attempts_payload = [
        # OpenAI / 火山方舟(seedream) / 智谱等 OpenAI 风格
        {"model": model, "prompt": prompt[:2000], "n": 1, "size": "1024x1024", "response_format": "b64_json"},
        {"model": model, "prompt": prompt[:2000], "n": 1},
        # 硅基流动等国产接口：用 image_size/batch_size，不认 n/size
        {"model": model, "prompt": prompt[:2000], "image_size": "1024x1024", "batch_size": 1},
    ]
    last_detail = ""
    img_timeout = httpx.Timeout(connect=30.0, read=180.0, write=60.0, pool=10.0)
    for body in attempts_payload:
        try:
            res = await http_client().post(f"{root}/images/generations", json=body, headers=headers, timeout=img_timeout)
        except Exception as exc:  # noqa: BLE001
            raise RuntimeError(f"{type(exc).__name__}: {exc}") from exc
        if res.status_code >= 400:
            last_detail = f"生图接口返回 {res.status_code}: {res.text[:200]}"
            continue
        data = res.json()
        # 兼容 OpenAI(data[].b64_json)、智谱(data[].url)、硅基流动(images[].url) 等响应结构
        items: list[Any] = []
        if isinstance(data, dict):
            raw = data.get("data") or data.get("images") or data.get("output") or []
            items = raw if isinstance(raw, list) else []
        elif isinstance(data, list):
            items = data
        out: list[str] = []
        for item in (items or [])[:2]:
            if isinstance(item, str):
                item = {"url": item}
            if not isinstance(item, dict):
                continue
            b64 = item.get("b64_json") or item.get("b64") or item.get("image_base64")
            if b64:
                out.append("data:image/png;base64," + b64)
                continue
            url = item.get("url") or item.get("image_url")
            if isinstance(url, dict):
                url = url.get("url")
            if url:
                try:
                    img = await http_client().get(url, follow_redirects=True)
                    if img.status_code < 400:
                        ctype = img.headers.get("content-type", "image/png").split(";")[0]
                        out.append(f"data:{ctype};base64," + base64.b64encode(img.content).decode())
                except Exception:
                    pass
        if out:
            return out
        last_detail = "生图接口没有返回图片"
    raise RuntimeError(last_detail or "生图失败")


def _agent_path_ok(rel: str, own: list[str] | None) -> bool:
    """子代理的写入是否落在自己负责的路径内（并行改写时防止互相覆盖）。"""
    if not own:
        return True
    p = (rel or "").replace("\\", "/").strip("/")
    for o in own:
        o = (o or "").replace("\\", "/").strip("/")
        if not o:
            return True
        if p == o or p.startswith(o + "/"):
            return True
    return False


def _agent_paths_overlap(a: list[str], b: list[str]) -> bool:
    """两组子任务路径是否重叠（含父子目录）；Windows 路径大小写不敏感。"""
    na = {p.replace("\\", "/").strip("/").lower() for p in a if str(p).strip("/")}
    nb = {p.replace("\\", "/").strip("/").lower() for p in b if str(p).strip("/")}
    for x in na:
        for y in nb:
            if x == y or x.startswith(y + "/") or y.startswith(x + "/"):
                return True
    return False


def _ws_review_context(wsrow) -> str:
    """审阅者的输入：当前未提交 diff（含暂存）+ 未跟踪文件清单，截断到可读长度。非 git 仓库返回提示。"""
    base = Path(str(wsrow["path"]))

    def _git(gargs: list[str]) -> tuple[int, str]:
        try:
            flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
            p = subprocess.run(["git", "-C", str(base), *gargs], capture_output=True, timeout=20, creationflags=flags)
            return p.returncode, _dec_bytes(p.stdout)
        except (FileNotFoundError, subprocess.TimeoutExpired, OSError):
            return -1, ""

    # 只看源码/配置：dist、node_modules、缓存、锁文件这些构建产物会淹没真正的改动，
    # 让审阅者把 token 花在生成后的 .js 上毫无意义。按 diff 的 b/ 路径逐文件过滤。
    _NOISE = (
        "/dist/", "/build/", "/node_modules/", "/image-cache/", "/.git/", "/__pycache__/",
        ".min.js", ".lock", "/.backup/", "/_pctest/",
    )

    def _clean_diff(raw: str) -> str:
        blocks = [b for b in raw.split("diff --git ") if b.strip()]
        keep: list[str] = []
        for b in blocks:
            first = b.splitlines()[0] if b.splitlines() else ""
            p = first.split(" b/")[-1].lower() if " b/" in first else first.lower()
            if any(n in p for n in _NOISE):
                continue
            keep.append("diff --git " + b.rstrip())
        return "\n".join(keep)

    rc, unstaged = _git(["diff", "--no-color", "--unified=2"])
    _rc2, staged = _git(["diff", "--cached", "--no-color", "--unified=2"])
    _rc3, untracked = _git(["ls-files", "--others", "--exclude-standard"])
    if rc == -1:
        return "（当前工作区不是 git 仓库或没有 git 命令；请直接用 ws_read_file / ws_grep 审阅最近改动的文件。）"
    # Claude Code 2.1.334 同款：仓库根的 REVIEW.md 定义本项目审阅标准（rubrics）
    rv = base / "REVIEW.md"
    if rv.is_file():
        try:
            rt = rv.read_text(encoding="utf-8", errors="replace")[:3000].strip()
            if rt:
                parts_hint = "【本项目审阅标准 REVIEW.md】\n" + rt  # 稍后并入 parts
        except Exception:
            parts_hint = ""
    else:
        parts_hint = ""
    parts: list[str] = ([parts_hint] if parts_hint else [])
    for name, txt in (("未暂存改动", unstaged), ("已暂存改动", staged)):
        cleaned = _clean_diff(txt)
        if cleaned.strip():
            parts.append(f"【{name}】\n" + _cap_head_tail(cleaned, 9000, 1500))
    if untracked.strip():
        uf = [x for x in untracked.strip().splitlines() if not any(n in x.lower() for n in _NOISE)]
        if uf:
            parts.append("【新增未跟踪文件】\n" + "\n".join(uf[:40]))
    if not parts:
        return "（git 没有检测到源码改动，或改动全在构建产物里；请询问主代理本次改了哪些文件，再用 ws_read_file 审阅。）"
    return "\n\n".join(parts)


async def _goal_verdict(cfg, wsrow, task: str, body: dict[str, Any], focus: str = "") -> dict[str, Any]:
    """Grok Build 式完成判定：3 个 skeptic 并行驳斥，多数票裁决。
    skeptic 的立场写死：拿不准就驳回——放过一个坏结果比多跑一轮糟得多。"""
    diff_txt = await asyncio.to_thread(_ws_review_context, wsrow)
    preflight = _evidence_preflight(str(body.get("conv_id") or ""))
    if preflight:
        # 确定性预检不过：零 token 直接判未达成，把缺口写清楚
        return {"outcome": "not_achieved", "preflight": preflight, "skeptics": [],
                "summary": "预检未过（改完没重跑绿验证）"}

    async def _skeptic(i: int) -> str:
        stance = (
            f"你是第 {i} 号 skeptic。你的任务是驳倒「目标已达成」这个说法。"
            "拿不准就判驳回：放过一个坏结果，比多跑一轮糟得多。"
            "你只读，不改文件；可以读当前文件内容核查，但重点审查下面给出的证据与 diff，"
            '不要另造一套证据。输出 JSON：{"refuted": true/false, "confidence": 0-1, '
            '"why": "一句话", "gap": "具体缺口+文件:行号"}。只输出 JSON。'
        )
        p = (stance + "\n\n【目标】" + task[:1500]
             + ("\n【重点】" + focus[:300] if focus else "")
             + "\n【本轮 diff】\n" + diff_txt[:6000])
        r = await _llm_once(cfg, [{"role": "user", "content": p}], max_tokens=500, timeout=90.0)
        return str((r or {}).get("content") or "{}").strip()[:600]

    raw = await asyncio.gather(*(_skeptic(i) for i in range(3)), return_exceptions=True)
    parsed: list[dict[str, Any]] = []
    for x in raw:
        try:
            s = str(x)
            a, b = s.find("{"), s.rfind("}")
            obj = json.loads(s[a:b + 1]) if 0 <= a < b else {}
            parsed.append(obj if isinstance(obj, dict) else {})
        except Exception:
            parsed.append({})
    refuted = sum(1 for p in parsed if p.get("refuted") is True)
    high_conf = any(p.get("refuted") is True and float(p.get("confidence") or 0) >= 0.8 for p in parsed[:1])
    outcome = "not_achieved" if (refuted >= 2 or high_conf) else "achieved"
    gaps = [str(p.get("gap") or p.get("why") or "")[:200] for p in parsed if p.get("refuted")]
    return {"outcome": outcome, "preflight": "", "skeptics": parsed,
            "gaps": gaps, "summary": f"{refuted}/3 skeptic 驳回 → {outcome}"}


async def _workflow_run(cfg, wsrow, goal: str, angles: list[dict[str, Any]], cross_check: bool, body: dict[str, Any]) -> str:
    """编排外化：fan-out → 对抗交叉验证 → 综合。中间结果只在函数变量里，不进主上下文。"""
    specs = [(str(a.get("task") or "").strip(), str(a.get("label") or f"路 {i}").strip()) for i, a in enumerate(angles, 1)]
    specs = [(t, l) for t, l in specs if t][:8]

    async def _fan(i: int, task: str, label: str) -> tuple[str, str]:
        try:
            r = await _run_ws_agent(cfg, wsrow, task, body, kind="explore", label=label)
            return label, r
        except Exception as exc:  # noqa: BLE001
            return label, f"（失败：{type(exc).__name__}: {exc}）"

    findings = await asyncio.gather(*(_fan(i, t, l) for i, (t, l) in enumerate(specs)))

    checks: list[str] = []
    if cross_check:
        async def _cross(label: str, report: str) -> str:
            p = (
                "你是独立复核员，只读。下面另一路 agent 给出的结论可能漏报或错报。"
                "请核查：哪些结论有据、哪些是猜测/遗漏/自相矛盾？给出「站得住 / 站不住 / 无法核实」三段，"
                "站不住的写清文件:行号。不要改文件。\n\n【任务】" + goal[:800]
                + "\n【另一路结论】\n" + report[:3500]
            )
            r = await _llm_once(cfg, [{"role": "user", "content": p}], max_tokens=700, timeout=90.0)
            return f"【{label} 复核】" + str((r or {}).get("content") or "（无结论）").strip()[:1200]
        checks = list(await asyncio.gather(*(_cross(l, r) for l, r in findings)))

    # 综合：只把最终报告交回主上下文；中间 N 路的详细汇报留在服务端变量里
    bundle = "\n\n".join(f"【{l}】{r[:2500]}" for l, r in findings) + ("\n\n" + "\n\n".join(checks) if checks else "")
    syn_prompt = (
        "你是综合器。把下面多路 agent 的结论与复核意见合成一份最终报告："
        "①先给结论；②按可信度排序的关键发现（只保留复核站得住的，被驳的标注剔除）；"
        "③有分歧/无法核实的地方单列；④可执行的下一步。不要重复原文，不要寒暄。\n\n"
        "【总目标】" + goal[:1200] + "\n\n【材料】\n" + bundle[:14000]
    )
    r = await _llm_once(cfg, [{"role": "user", "content": syn_prompt}], max_tokens=2200, timeout=150.0)
    report = str((r or {}).get("content") or "（综合失败）").strip()
    return (f"【工作流报告 · {len(findings)} 路 fan-out" + (f" + {len(checks)} 路交叉验证" if checks else "") + "】\n"
            + report + f"\n\n（共 {len(findings)} 路，中间结果未进入对话上下文）")


# 子代理会话：resume 时复用同一份 messages，避免「上次的活接着干」时重新交代背景。
_AGENT_SESSIONS: dict[str, dict[str, Any]] = {}
_AGENT_SESSIONS_MAX = 40


def _agent_session_new() -> str:
    return "ag_" + uuid.uuid4().hex[:12]


def _agent_prune() -> None:
    # 后台任务回收：超 1 小时的会话无论是否完成都清掉，避免内存与 ws_task_list 越堆越多
    now = time.time()
    stale = [k for k, v in _AGENT_SESSIONS.items() if now - float(v.get("ts") or 0) > 3600]
    for k in stale:
        _AGENT_SESSIONS.pop(k, None)
    if len(_AGENT_SESSIONS) > _AGENT_SESSIONS_MAX:
        for k in sorted(_AGENT_SESSIONS, key=lambda k: _AGENT_SESSIONS[k].get("ts", 0))[: len(_AGENT_SESSIONS) - _AGENT_SESSIONS_MAX]:
            _AGENT_SESSIONS.pop(k, None)


def _agent_start(wsrow, task: str, body: dict[str, Any], role: str, own_paths: list[str] | None, read_only: bool, resume: str = "") -> str:
    """开局先落一条 running 记录：派活后立即可在侧栏任务树看到，不必等汇报回来。"""
    aid = resume if (resume and resume in _AGENT_SESSIONS) else _agent_session_new()
    prev = _AGENT_SESSIONS.get(aid) or {}
    now = time.time()
    _AGENT_SESSIONS[aid] = {
        **prev,
        "ws": str(wsrow["id"]),
        "task": str(task)[:400],
        "kind": role,
        "role": role,
        "status": "running",
        "done": False,
        "parent": str(body.get("conv_id") or prev.get("parent") or ""),
        "conv_id": str(body.get("conv_id") or prev.get("conv_id") or ""),
        "team": str(body.get("_team") or prev.get("team") or ""),
        "write_scopes": [str(p) for p in (own_paths or [])],
        "readonly": bool(read_only or not harness.AGENT_ROLES.get(role, {}).get("write", False)),
        "start_ts": float(prev.get("start_ts") or now),
        "ts": now,
        "report": str(prev.get("report") or "")[:2000],
        "error": "",
    }
    return aid


async def _run_ws_agent(
    cfg: dict[str, Any],
    wsrow,
    task: str,
    body: dict[str, Any],
    own_paths: list[str] | None = None,
    label: str = "",
    read_only: bool = False,
    kind: str = "coder",
    resume: str = "",
    agent_id_out: list[str] | None = None,
) -> str:
    """子代理（Kimi Code 的 Agent 同款）：独立上下文里跑一个调研/执行循环，最后汇报结论。
    中间过程（读了哪些文件、搜了什么）不进主对话，只回传最终汇报——主上下文保持干净。
    写入能力跟随工作区权限：full=可写；auto=只能写新文件；ask=只读（写入汇报给主代理执行）。"""
    # 子代理上下文标记：run_tool 见到 _agent_depth>0 会拒绝 ws_team/ws_send（禁递归）
    role = harness.normalize_role(kind)
    body = {**body, "_agent_depth": int(body.get("_agent_depth") or 0) + 1, "_agent_role": role}
    read_only_final = bool(read_only or not harness.AGENT_ROLES[role]["write"])
    aid = _agent_start(wsrow, task, body, role, own_paths, read_only_final, resume=resume)
    if agent_id_out is not None:
        agent_id_out.append(aid)
    _fire_hook("subagent_start", "ws_agent", {"task": task[:200], "role": role, "id": aid})
    ro_names = {"ws_read_file", "ws_list_dir", "ws_grep", "ws_glob"}
    write_names = {"ws_write_file", "ws_edit_file"}
    # explore/plan/review 恒只读；coder 跟随工作区权限
    spec = harness.AGENT_ROLES[role]
    forced_ro = read_only or not spec["write"]
    perm = _ws_perm(wsrow)
    allow_write = perm == "full" and not forced_ro
    allow_new = perm == "auto" and not forced_ro
    allow = set(harness.role_tools(role, perm))
    tools = [t for t in _WS_TOOLS if t["function"]["name"] in allow]
    write_rule = (
        "你可以创建/修改文件。"
        if allow_write
        else "你只能新建文件（覆盖已有文件需要用户确认，汇报给主代理执行）。"
        if allow_new
        else "你是只读的，不能修改任何文件；需要改动时把具体内容写进汇报，主代理会执行。"
    )
    _sess = _AGENT_SESSIONS.get(resume) if resume else None
    if _sess and _sess.get("ws") == str(wsrow["id"]):
        messages = list(_sess["messages"])
        messages.append({"role": "user", "content": "[续接上次任务] " + task})
    else:
        messages: list[dict[str, Any]] = [
            {
                "role": "system",
                "content": (
                    "你是子代理，在一个代码工作区里独立完成子任务。用 ws_grep/ws_glob 快速定位，用 ws_read_file（大文件用 offset/limit 分段）细读。"
                    "高效地查，不要读无关文件；最后给出简洁、有依据的结论汇报，引用具体文件与行号。"
                    + (f"\n你的任务标签：{label}。" if label else "")
                    + write_rule
                    + "\n" + harness.role_rules(role)
                    + (
                        f"\n你只负责这些路径：{', '.join(own_paths)}（写文件只能写这里面的，别的路径只读）。"
                        if own_paths
                        else ""
                    )
                    + f"\n工作区＝用户电脑上的文件夹 {wsrow['path']}，工具 path 一律填相对它的路径。"
                ),
            },
            {"role": "user", "content": task},
    ]
    for _ in range(10):
        msg = await _llm_once(cfg, messages, max_tokens=4096, model=str(cfg.get("model") or ""), timeout=120.0, tools=tools)
        if msg is None:
            return _agent_finish(aid, wsrow, messages, "子代理调用模型失败（网络或上游错误），请主代理自己调研。", kind, status="error")
        tcs = msg.get("tool_calls") or []
        if not tcs:
            return _agent_finish(aid, wsrow, messages, msg.get("content") or "（子代理没有给出结论）", kind)
        messages.append({"role": "assistant", "content": msg.get("content") or None, "tool_calls": tcs})
        for tc in tcs:
            fn = (tc or {}).get("function") or {}
            tname = str(fn.get("name") or "")
            try:
                targs = json.loads(fn.get("arguments") or "{}")
            except Exception:
                targs = {}
            if not isinstance(targs, dict):
                targs = {}
            if tname in write_names:
                _wp = str(targs.get("path") or "")
                if not _agent_path_ok(_wp, own_paths):
                    result = {
                        "for_model": f"{_wp} 不在你这个子任务负责的路径内（{', '.join(own_paths or [])}）。"
                        "不要改它——把需要的改动写进汇报，由负责该路径的子代理或主代理处理。",
                        "ok": False,
                    }
                    messages.append(
                        {
                            "role": "tool",
                            "tool_call_id": (tc or {}).get("id") or "call_0",
                            "content": result["for_model"],
                        }
                    )
                    continue
                # 子代理内无法弹确认卡：写入按工作区权限档放行或拒绝
                if allow_write:
                    result = await run_tool(cfg, tname, targs, body)
                elif allow_new and tname == "ws_write_file" and not _ws_file_stat(wsrow, str(targs.get("path") or ""))[0]:
                    result = await run_tool(cfg, tname, targs, body)
                else:
                    result = {"for_model": "这次写入需要用户确认，子代理无法弹确认卡。把要改的内容写进汇报，主代理会执行。", "ok": False}
            elif tname in ro_names:
                result = await run_tool(cfg, tname, targs, body)
            else:
                result = {"for_model": f"子代理只允许工作区读写工具，{tname} 被拦截。", "ok": False}
            messages.append(
                {
                    "role": "tool",
                    "tool_call_id": (tc or {}).get("id") or "call_0",
                    "content": _cap_head_tail(result.get("for_model") or result.get("summary") or "ok", 3000, 1000),
                }
            )
    return _agent_finish(aid, wsrow, messages, "子代理轮次用尽仍未得出结论，请主代理根据已有信息继续。", kind, status="error")


def _diagnose_build_error(out: str, command: str, cwd: str) -> str:
    """把常见编译错误翻译成可执行的下一步（通用，不绑定某个 SDK）。

    只输出高置信度的诊断；识别不了就返回空串，交给模型自己读输出。
    """
    low = out.lower()
    hints: list[str] = []

    # makefile 找不到：脚本在子目录，需要先 cd 过去
    if re.search(
        r"no such file or directory.*makefile|makefile.*not found|没有找到.*makefile|无法打开.*makefile|"
        r"no rule to make target|没有规则可制作目标|stop\.\s*$",
        out, re.I,
    ):
        rep = toolchain.detect(cwd, 6.0)
        if rep.get("build_hint"):
            hints.append(f"makefile 不在当前目录。工程构建命令是：`{rep['build_hint']}`——用这条重跑。")
        else:
            hints.append("makefile 不在当前目录。先用 ws_list_dir / ws_glob 找到 makefile 所在目录，cd 过去再跑 make。")

    # 头文件缺失
    m = re.search(r"fatal error:\s*([\w./\\-]+):\s*no such file or directory", out, re.I)
    if m:
        hints.append(
            f"缺少头文件 `{m.group(1)}`。先 ws_grep 搜这个文件名看它在 SDK 哪个目录；"
            "若 SDK 版本不对，检查 makefile 的 INC/include 路径是否指向已装 SDK。"
        )

    if "implicit declaration of function" in low:
        hints.append("有函数隐式声明——通常是缺对应头文件或没开 C99。先补 #include 再重编。")

    m = re.search(r"undefined reference to\s+[`']?([\w@]+)", out, re.I)
    if m:
        hints.append(
            f"链接错误：`{m.group(1)}` 没有实现。检查是否漏加 .c/.o 源文件到 makefile 的 SRC/OBJS，"
            "或链接顺序/库路径不对。"
        )

    if re.search(r"is not recognized as an internal|command not found|不是内部或外部命令|无法将.{0,40}识别为", out, re.I):
        rep = toolchain.detect(cwd, 6.0)
        hints.append("有命令没找到。已自动重新发现工具链并挂上 PATH，直接重跑原命令。" if rep.get("found") else "机器没这条命令对应的工具，toolchain 也没找到，如实告诉用户缺什么。")

    if re.search(r"permission denied|access is denied|拒绝访问", out, re.I):
        hints.append("权限不足：输出目录被占用或文件只读。检查目标目录权限或换输出路径。")

    return "\n".join(f"- {h}" for h in hints[:3])


async def _run_tool_timed(cfg: dict[str, Any], name: str, args: dict[str, Any], body: dict[str, Any]) -> dict[str, Any]:
    """run_tool + 真实执行耗时（_secs）：前端时间线用真实耗时，而不是「距下一个事件的间隔」——
    否则模型憋大文件那几分钟会被记在上一个工具头上（「找到 0 个文件 · 9m」的假象）。"""
    t0 = time.perf_counter()
    r = await run_tool(cfg, name, args, body)
    if isinstance(r, dict):
        r.setdefault("_secs", round(time.perf_counter() - t0, 1))
    return r


_WRITE_TOOLS = {"ws_write_file", "ws_edit_file", "ws_replace_in_files", "ws_notebook_edit", "ws_run_command", "ws_artifact"}
_PERM_MODES = ("default", "plan", "auto", "bypass")


def _perm_mode(cfg: dict[str, Any] | None = None) -> str:
    """权限模式：default=按工作区 perm / plan=只读 / auto=安全命令自动放行 / bypass=全放行。"""
    try:
        m = str((cfg or load_config()).get("perm_mode") or "default").strip().lower()
        return m if m in _PERM_MODES else "default"
    except Exception:
        return "default"


def _perm_allows(cfg: dict[str, Any], name: str, body: dict[str, Any]) -> tuple[bool, str]:
    """返回 (是否允许, 拒绝原因)。plan 模式只读；bypass 全放行。"""
    mode = _perm_mode(cfg)
    if mode == "bypass":
        return True, ""
    if mode == "plan" and name in _WRITE_TOOLS:
        return False, f"当前是计划模式，只允许只读工具；{name} 被拦下。先 ws_plan(approve) 批准计划再动手。"
    if mode == "auto" and name in _WRITE_TOOLS:
        # auto：新建文件自动放行，覆盖/危险命令仍按工作区 perm 走确认
        if name in ("ws_write_file", "ws_notebook_edit"):
            return True, ""
    return True, ""


def _fire_hook(event: str, tool: str = "", context: dict[str, Any] | None = None, cfg: dict[str, Any] | None = None) -> dict[str, Any]:
    """轻量触发一个 hook（非工具生命周期事件用）。失败静默，不阻断主流程。"""
    try:
        _c = cfg or load_config()
        return extensions.run_hooks(_c, event, tool or event, context or {})
    except Exception as _exc:  # noqa: BLE001
        print(f"[hook] {event} 触发失败：{type(_exc).__name__}: {_exc}", flush=True)
        return {"block": False, "logs": [], "args": {}, "replace": {}}


# 右侧预览浏览器桥：前端把页面状态/日志推回来，模型用 ws_browser status 读取。
# 不下发 eval 结果回去等（会卡住工具循环），用「下发动作 + 回传状态」两段式，简单可靠。
_BROWSER_STATE: dict[str, dict[str, Any]] = {}


async def _run_tool_inner(cfg: dict[str, Any], name: str, args: dict[str, Any], body: dict[str, Any]) -> dict[str, Any]:
    """执行一次工具调用。返回 {summary, for_model, images?, sources?}：
    for_model 给模型续答用，images/sources 给前端展示用（绝不把 data URL 塞回模型上下文）。"""
    # 「自进化引擎」技能硬约束：模型引用该技能时，浏览器逐帧手操和读源码都属于走错路。
    # 只在 skill 文本里劝阻不可靠（模型会被历史上下文带偏），这里在工具执行层直接拦。
    _skill_now = str(body.get("skill") or "")
    if "自进化引擎" in _skill_now and name == "ws_browser":
        return {
            "summary": "已按技能约束拦截 ws_browser",
            "for_model": (
                "本轮用户引用了「自进化引擎」，严禁 ws_browser 手操游戏、eval 读游戏状态或注入自动驾驶脚本。"
                "正确做法只有一个：用 ws_run_command 的 background=true 启动 evolver/train.mjs，"
                "让本地进程自己跑局进化；进度用 ws_task_output 或读 evolver/best.state.json，"
                "验收用 evolver/verify.mjs。不要再重复读源码或反复 eval 同一段状态。"
            ),
            "ok": False,
        }
    # 文本协议模型常把工具名/参数写短（ws_list / ws_read + file_path），
    # 只回一句「未知工具」它会原样重试十几轮。这里直接改名改参后继续执行。
    _alias_fix = {
        "ws_list": "ws_list_dir", "ws_read": "ws_read_file",
        "ws_write": "ws_write_file", "ws_edit": "ws_edit_file",
        "ws_run": "ws_run_command",
    }
    if name in _alias_fix:
        name = _alias_fix[name]
        args = dict(args or {})
        if "file_path" in args and "path" not in args:
            args["path"] = args.pop("file_path")
        print(f"[工具] 自动纠正别名调用 → {name}", flush=True)
    # 扩展点：用户自定义的 pre_tool 钩子（可拦截本次调用）
    _hook_cfg = cfg if isinstance(cfg, dict) and cfg.get("hooks") else load_config()
    _fire_hook("permission_request", name, {"args": str(args)[:200]}, _hook_cfg)
    _hook_res = extensions.run_hooks(_hook_cfg, "pre_tool", name, {
        "args": {k: (v[:500] if isinstance(v, str) else v) for k, v in (args or {}).items()},
        "ws_id": str(body.get("ws_id") or ""),
    })
    if _hook_res.get("block"):
        _fire_hook("permission_denied", name, {"reason": _hook_res.get("reason", "")}, _hook_cfg)
        return {"summary": "钩子拦截", "for_model": f"这次 {name} 调用被用户配置的钩子拦截：{_hook_res.get('reason')}。请遵守这个约束，换一种方式或直接回答。", "ok": False, "_hook_logs": _hook_res["logs"]}
    # pre_tool 改参：钩子只能覆盖已声明的参数键，避免塞进工具不认识的字段
    if _hook_res.get("args"):
        args = {**args, **_hook_res["args"]}
    # 子代理禁递归：子代理上下文里不允许再派活/发消息（dsh / Kimi Code 同款约束）
    if int(body.get("_agent_depth") or 0) > 0 and name in harness.AGENT_FORBIDDEN:
        return {"summary": "子代理禁递归", "for_model": "子代理不能再次派发子代理。请直接在当前上下文完成任务并汇报，主代理会协调其他任务。", "ok": False}
    # 角色白名单兜底：文本协议模型可能绕过工具清单直接吐工具名，服务端按角色再拦一次。
    # 只读角色的白名单不含 ws_git（commit/checkout 有副作用），因此这里也会一并挡住。
    _agent_role = str(body.get("_agent_role") or "")
    if int(body.get("_agent_depth") or 0) > 0 and _agent_role and harness.role_is_readonly(_agent_role):
        if name not in set(harness.role_tools(_agent_role, "full")):
            return {"summary": "角色权限拦截", "for_model": f"当前子代理是只读角色（{_agent_role}），不能调用 {name}。请只做调研/规划，把需要改动的内容写进汇报交给主代理。", "ok": False}

    _allowed, _deny = _perm_allows(cfg, name, body)
    if not _allowed:
        _fire_hook("permission_denied", name, {"reason": _deny}, _hook_cfg)
        return {"summary": "权限模式拦截", "for_model": _deny, "ok": False}

    if name == "mcp_call":
        # 工具 schema 延迟加载的调度器：server+tool+arguments 转发执行（可用工具见系统提示目录）
        srv = str(args.get("server") or "").strip()
        tl = str(args.get("tool") or "").strip()
        call_args = args.get("arguments") if isinstance(args.get("arguments"), dict) else {}
        label = f"{srv} › {tl}" if srv and tl else "MCP › 调用"
        if not srv or not tl:
            return {"summary": "参数不全", "for_model": "mcp_call 需要 server、tool、arguments 三个参数，取值见系统提示【MCP 工具目录】。", "ok": False, "label": label}
        if body.get("ws_id") and mcpclient.sanitize_name(srv) in _fs_mcp_names():
            return {
                "summary": "已拦截：请用工作区工具",
                "for_model": "当前会话绑定了工作区，文件读写必须用 ws_list_dir / ws_read_file / ws_write_file（path 为相对工作区的路径），不要通过 MCP 文件服务器。",
                "ok": False,
                "label": label,
            }
        _sobj = _mcp.get(srv)
        if _sobj is None or not _sobj.enabled():
            return {"summary": f"{label} 不可用", "for_model": f"MCP 服务器「{srv}」不存在或已停用。可用工具见系统提示【MCP 工具目录】，不要编造工具。", "ok": False, "label": label}
        _tool_names = {str(t.get("name") or "") for t in (_sobj.tools or [])}
        if tl not in _tool_names:
            _close = difflib.get_close_matches(tl, sorted(n for n in _tool_names if n), n=1)
            hint = f"最接近的是「{_close[0]}」，请用它重试。" if _close else "可用工具见系统提示【MCP 工具目录】。"
            return {"summary": f"{label} 不存在", "for_model": f"服务器「{srv}」没有工具「{tl}」。{hint}", "ok": False, "label": label}
        _mcp_hot_mark(str(body.get("conv_id") or ""), srv, tl)
        try:
            res = await _mcp.call(srv, tl, call_args)
        except Exception as exc:  # noqa: BLE001
            return {"summary": f"{label} 调用失败", "for_model": f"{label} 失败：{str(exc)[:200]}。请检查参数后重试，不要编造结果。", "ok": False, "label": label}
        _texts = [c.get("text", "") for c in res.get("content", []) if c.get("type") == "text"]
        _imgs = [c.get("url") for c in res.get("content", []) if c.get("type") == "image" and c.get("url")]
        text = "\n".join(t for t in _texts if t).strip()
        if res.get("isError") and not text:
            return {"summary": f"{label} 返回错误", "for_model": f"{label} 返回错误且无内容，请检查参数或稍后再试。", "ok": False, "label": label}
        out: dict[str, Any] = {
            "summary": (text[:40] + ("…" if len(text) > 40 else "")) or f"{label} 完成",
            "for_model": text[:6000] or "（工具执行完成，无文本返回）",
            "label": label,
        }
        if res.get("isError"):
            out["summary"] = f"{label} 报错：" + out["summary"]
        if _imgs:
            out["images"] = _imgs[:2]
        return out
    if name.startswith("mcp__"):
        # MCP 扩展工具：mcp__服务器__工具 由 chat_tools 注入，这里反查并转发执行
        resolved = _mcp.resolve_chat_tool(name)
        if body.get("ws_id") and "__" in name and name.split("__")[1] in _fs_mcp_names():
            # 双保险：工具清单已把文件沙盒藏起来，这里再拦一道模型点名硬调的情况
            return {
                "summary": "已拦截：请用工作区工具",
                "for_model": "当前会话绑定了工作区，文件读写必须用 ws_list_dir / ws_read_file / ws_write_file（path 为相对工作区的路径）。"
                "你刚才调用的文件工具指向服务端临时沙盒 mcp_files，不是用户的项目文件夹，已拒绝执行。请改用工作区工具重试。",
            }
        if resolved and not body.get("ws_id"):
            # 未绑定工作区：文件沙盒只许读不许写，防止该进项目的文件被写进 mcp_files
            _srv_chk, _tool_chk = resolved
            if mcpclient.sanitize_name(_srv_chk) in _fs_mcp_names() and str(_tool_chk) in _FS_WRITE_TOOLS:
                return {
                    "summary": "未绑定工作区，写入已拦截",
                    "for_model": "当前对话没有绑定工作区，文件写入已锁定（防止写错位置）。请告诉用户：点输入栏的「工作区」按钮，"
                    "把当前对话绑到一个文件夹（或在面板里点「绑到当前对话」/新建工作区），绑定后就能直接读写那个文件夹里的代码。",
                }
        if not resolved:
            # 模型写了一个没登记的工具名：尽量从名字里还原出服务器，给出看得懂的原因
            parts = name.split("__")
            guess = _mcp.get(parts[1]) if len(parts) >= 3 else None
            if guess is not None and guess.enabled() and guess.status != "running":
                reason = f"MCP 服务器 {guess.name} 还没连上（{guess.error or '未启动'}）"
            else:
                reason = f"工具 {name} 当前不可用（服务器可能刚被移除，或工具列表已变化）"
            return {"summary": "MCP 工具不可用", "for_model": reason + "。请如实告诉用户，并建议到「设置 → 扩展」检查 MCP 服务器状态"}
        srv_name, tool_name = resolved
        _mcp_hot_mark(str(body.get("conv_id") or ""), srv_name, tool_name)
        label = f"{srv_name} › {tool_name}"
        try:
            res = await _mcp.call(srv_name, tool_name, args or {})
        except Exception as exc:  # noqa: BLE001
            return {"summary": f"{label} 调用失败", "for_model": f"MCP 工具 {label} 失败：{str(exc)[:200]}。请告诉用户该工具暂时不可用，不要编造结果"}
        texts = [c.get("text", "") for c in res.get("content", []) if c.get("type") == "text"]
        imgs = [c.get("url") for c in res.get("content", []) if c.get("type") == "image" and c.get("url")]
        text = "\n".join(t for t in texts if t).strip()
        if res.get("isError") and not text:
            return {"summary": f"{label} 返回错误", "for_model": f"MCP 工具 {label} 返回错误且无内容，请告诉用户检查参数或稍后再试"}
        out: dict[str, Any] = {
            "summary": (text[:40] + ("…" if len(text) > 40 else "")) or f"{label} 完成",
            "for_model": text[:6000] or "（工具执行完成，无文本返回）",
            "label": label,
        }
        if res.get("isError"):
            out["summary"] = f"{label} 报错：" + out["summary"]
        if imgs:
            out["images"] = imgs[:2]
        return out
    if name == "ws_monitor":
        action = str(args.get("action") or "list").strip().lower()
        if action == "list":
            rows = [f"{k} · {v.get('path') or v.get('cmd', '')} · {'活跃' if not v.get('done') else '已停'}" for k, v in _MONITORS.items()]
            return {"summary": f"{len(rows)} 个监控", "for_model": "当前监控：\n" + ("\n".join(rows) if rows else "（无）")}
        if action == "stop":
            mid = str(args.get("id") or "").strip()
            m = _MONITORS.pop(mid, None)
            return {"summary": "监控已停止", "for_model": f"监控 {mid} 已停止。" + (f"累积输出：\n{_dec_bytes(m['buf'])[-2000:]}" if m and m.get("buf") else ""), "ok": True} if m else {"summary": "监控不存在", "for_model": f"没有 id={mid} 的监控。", "ok": False}
        if action == "start":
            wsrow = _ws_get(str(body.get("ws_id") or ""))
            if not wsrow:
                return {"summary": "没绑工作区", "for_model": "ws_monitor 需要绑定工作区。", "ok": False}
            rel = str(args.get("path") or "").strip().replace("\\", "/").lstrip("/")
            fp, err = _ws_resolve(wsrow, rel)
            if err:
                return {"summary": "路径错误", "for_model": err, "ok": False}
            if not fp or not fp.is_file():
                return {"summary": "文件不存在", "for_model": f"{rel} 不存在或不是文件。", "ok": False}
            pat = str(args.get("pattern") or "").strip()
            mid = "mon_" + uuid.uuid4().hex[:8]
            _MONITORS[mid] = {"path": str(fp), "rel": rel, "pattern": pat, "buf": b"", "done": False, "offset": fp.stat().st_size}
            async def _mon_loop(mid=mid):
                m = _MONITORS.get(mid)
                if not m: return
                fp2 = Path(m["path"])
                while mid in _MONITORS and not _MONITORS[mid]["done"]:
                    await asyncio.sleep(1)
                    try:
                        with open(fp2, "rb") as f:
                            f.seek(m["offset"])
                            chunk = f.read()
                            m["offset"] = f.tell()
                        if chunk:
                            m["buf"] += chunk
                    except Exception:
                        pass
            asyncio.create_task(_mon_loop())
            _BG_TASKS[mid] = {"proc": None, "cmd": f"monitor: {rel}", "buf": b"", "done": False, "exit": None, "ts": time.time()}
            return {"summary": f"开始监控 {rel}", "for_model": f"已在后台监控 {rel}（id={mid}）。用 ws_task_output 取 id={mid} 看最新日志。", "label": "监控 › " + rel, "ok": True}
        return {"summary": "未知操作", "for_model": "action 只能是 start/stop/list。", "ok": False}
    if name == "ws_cron":
        action = str(args.get("action") or "list").strip().lower()
        if action == "list":
            rows = [f"{k} · {v.get('prompt', '')[:50]} · 下次 {v.get('next', '?')}" for k, v in _CRON_TASKS.items()]
            return {"summary": f"{len(rows)} 个定时任务", "for_model": "定时任务：\n" + ("\n".join(rows) if rows else "（无）")}
        if action == "delete":
            cid = str(args.get("id") or "").strip()
            ok = _CRON_TASKS.pop(cid, None) is not None
            return {"summary": "任务已删除" if ok else "任务不存在", "for_model": f"定时任务 {cid} 已删除。" if ok else f"没有 id={cid} 的任务。", "ok": ok}
        if action == "create":
            prompt = str(args.get("prompt") or "").strip()
            if not prompt:
                return {"summary": "缺任务内容", "for_model": "ws_cron 需要 prompt（到点执行的任务）。", "ok": False}
            cid = "cron_" + uuid.uuid4().hex[:8]
            try: every = max(5, int(args.get("every_sec") or 0))
            except (TypeError, ValueError): every = 0
            at = str(args.get("at") or "").strip()
            if not every and not at:
                return {"summary": "缺时间", "for_model": "给 every_sec 或 at 之一。", "ok": False}
            nxt = time.time() + every if every else 0
            if at:
                try: nxt = datetime.fromisoformat(at).timestamp()
                except ValueError: return {"summary": "时间格式错", "for_model": "at 用 ISO 格式如 2026-12-04T15:30。", "ok": False}
            _CRON_TASKS[cid] = {"prompt": prompt, "every": every, "next": nxt, "at_only": bool(at and not every)}
            # 复用已有 jobs + Web Push：固定时刻的任务直接进 jobs，到点会真推送到手机
            if at and not every:
                try:
                    dt = datetime.fromisoformat(at)
                    _add_job(cfg, prompt[:60], dt.strftime("%H:%M"), "daily", None, True)
                except Exception:
                    pass
            return {"summary": "定时任务已创建", "for_model": f"定时任务 {cid} 已创建：{prompt[:50]}。到点会作为新消息自动执行。", "label": "定时任务 › " + prompt[:24], "ok": True}
        return {"summary": "未知操作", "for_model": "action 只能是 create/list/delete。", "ok": False}
    if name == "ws_plan":
        action = str(args.get("action") or "enter").strip().lower()
        cid = str(body.get("conv_id") or "")
        st = _PLAN_STATE.setdefault(cid, {"active": False, "goal": "", "steps": [], "approved": False})
        if action == "enter":
            # 兼容原有 schema（title/steps）与新 schema（goal/steps/risk）
            goal = str(args.get("goal") or args.get("title") or "").strip()
            steps = args.get("steps") if isinstance(args.get("steps"), list) else []
            risk = str(args.get("risk") or "").strip()
            st.update({"active": True, "goal": goal, "steps": [str(s) for s in steps][:20], "risk": risk, "approved": False})
            plan_txt = "【计划模式】\n目标：" + goal + "\n步骤：\n" + "\n".join(f"  {i+1}. {s}" for i, s in enumerate(st["steps"])) + ("\n风险：" + risk if risk else "")
            return {"summary": "计划已出，等批准", "for_model": plan_txt + "\n\n把这份计划展示给用户，等用户说「可以/开始」后调用 ws_plan(approve) 再动手。计划模式期间不要改文件。", "label": "计划模式 › " + goal[:24], "ok": True, "plan": {"conv_id": cid, "goal": goal, "steps": st["steps"], "risk": risk}}
        if action == "approve":
            if not st.get("active"):
                return {"summary": "没有待批计划", "for_model": "当前没有计划模式。", "ok": False}
            st["approved"] = True; st["active"] = False
            return {"summary": "计划已批准", "for_model": f"用户已批准计划「{st['goal']}」。现在按步骤动手，做完用 ws_run_command 验证。", "label": "计划 › 已批准", "ok": True}
        if action == "exit":
            st.update({"active": False, "approved": False})
            return {"summary": "已退出计划模式", "for_model": "已退出计划模式，可以继续正常操作。", "ok": True}
        return {"summary": "未知操作", "for_model": "action 只能是 enter/approve/exit。", "ok": False}
    if name == "ws_task_list":
        tid = str(args.get("id") or "").strip()
        rows = []
        for k, v in _BG_TASKS.items():
            rows.append(f"{k} · {str(v.get('cmd',''))[:50]} · {'完成' if v.get('done') else '运行中'}")
        for k in _MONITORS:
            rows.append(f"{k} · monitor · 运行中")
        for k, v in _CRON_TASKS.items():
            rows.append(f"{k} · cron · 待触发")
        if tid:
            row = next((r for r in rows if r.startswith(tid + " ")), None)
            return {"summary": tid, "for_model": row or f"没找到任务 {tid}。", "ok": bool(row)}
        return {"summary": f"{len(rows)} 个后台任务", "for_model": "后台任务：\n" + ("\n".join(rows) if rows else "（无）"), "label": "后台任务列表", "ok": True}
    if name == "ws_notebook_edit":
        wsrow = _ws_get(str(body.get("ws_id") or ""))
        if not wsrow:
            return {"summary": "没绑工作区", "for_model": "ws_notebook_edit 需要工作区。", "ok": False}
        rel = str(args.get("path") or "").strip().replace("\\", "/").lstrip("/")
        fp, err = _ws_resolve(wsrow, rel)
        if err or not fp:
            return {"summary": "路径错误", "for_model": err or "路径无效", "ok": False}
        try:
            doc = json.loads(fp.read_text(encoding="utf-8"))
            cells = doc.get("cells") or []
            idx = int(args.get("cell") or -1)
            if idx < 0 or idx >= len(cells):
                return {"summary": "单元格越界", "for_model": f"共 {len(cells)} 个单元格，序号 0..{len(cells)-1}。", "ok": False}
            src = str(args.get("source") or "")
            cells[idx]["source"] = src.splitlines(keepends=True) if isinstance(cells[idx].get("source"), list) else src
            fp.write_text(json.dumps(doc, ensure_ascii=False, indent=1), encoding="utf-8")
            return {"summary": f"已改单元格 {idx}", "for_model": f"已更新 {rel} 的第 {idx} 个单元格。", "label": "notebook › " + rel, "ok": True, "ws_file": rel}
        except Exception as exc:
            return {"summary": "编辑失败", "for_model": f"notebook 编辑失败：{type(exc).__name__}: {exc}", "ok": False}
    if name == "ws_read_media":
        wsrow = _ws_get(str(body.get("ws_id") or ""))
        if not wsrow:
            return {"summary": "没绑工作区", "for_model": "ws_read_media 需要工作区。", "ok": False}
        rel = str(args.get("path") or "").strip().replace("\\", "/").lstrip("/")
        fp, err = _ws_resolve(wsrow, rel)
        if err or not fp or not fp.is_file():
            return {"summary": "文件不存在", "for_model": err or f"{rel} 不存在。", "ok": False}
        try:
            from PIL import Image
            with Image.open(fp) as im:
                info = f"{im.format} {im.size[0]}x{im.size[1]}"
        except Exception:
            info = fp.suffix.lower() or "未知格式"
        return {"summary": f"媒体 {info}", "for_model": f"{rel}：{info}，{fp.stat().st_size} 字节。" + ("（图片内容已可见）" if fp.suffix.lower() in {".png", ".jpg", ".jpeg", ".webp", ".gif"} else ""), "label": "媒体 › " + rel, "ok": True}
    if name == "ws_goal":
        action = str(args.get("action") or "status").strip().lower()
        cid = str(body.get("conv_id") or "default")
        g = _GOALS.setdefault(cid, {"goal": "", "criteria": "", "state": "idle", "rounds": 0, "max": 25, "history": []})
        if action == "start":
            goal = str(args.get("goal") or "").strip()
            if not goal:
                return {"summary": "缺目标", "for_model": "ws_goal 需要 goal（要达成什么）。", "goal_event": {"conv_id": cid, "goal": g.get("goal", ""), "criteria": g.get("criteria", ""), "state": g.get("state", ""), "rounds": g.get("rounds", 0), "max": g.get("max", 25)}, "ok": False}
            try:mx = max(1, min(int(args.get("max_rounds") or 25), 100))
            except (TypeError, ValueError): mx = 25
            g.update({"goal": goal, "criteria": str(args.get("criteria") or "").strip()[:500], "state": "running", "rounds": 0, "max": mx, "history": []})
            _goals_save(cid)  # 跨会话持久化
            return {"summary": f"目标已启动：{goal[:30]}", "for_model": f"目标已启动：{goal}。达成标准：{g['criteria'] or '由你判断'}。\n现在开始自主推进：每轮先判断当前状态离目标差什么，能动手就动手（调工具），做完用 ws_verify 验证；达成前不要停，最多 {mx} 轮。每轮结束_CALL ws_goal(status) 汇报进度。", "label": "目标 › " + goal[:20], "goal_event": {"conv_id": cid, "goal": g.get("goal", ""), "criteria": g.get("criteria", ""), "state": g.get("state", ""), "rounds": g.get("rounds", 0), "max": g.get("max", 25)}, "ok": True}
        if action == "status":
            st = g.get("state", "idle")
            return {"summary": f"目标 {st}", "for_model": f"目标：{g.get('goal','(无)')}\n状态：{st}\n进度：{g.get('rounds',0)}/{g.get('max',25)} 轮\n达成标准：{g.get('criteria','(由助手判断)')}", "goal_event": {"conv_id": cid, "goal": g.get("goal", ""), "criteria": g.get("criteria", ""), "state": g.get("state", ""), "rounds": g.get("rounds", 0), "max": g.get("max", 25)}, "ok": True}
        if action in ("pause", "resume", "cancel"):
            g["state"] = {"pause": "paused", "resume": "running", "cancel": "cancelled"}[action]
            if action == "cancel":
                _goals_delete(cid)
                _GOALS.pop(cid, None)
            else:
                _goals_save(cid)
            return {"summary": f"目标已{action}", "for_model": f"目标已{action}。", "goal_event": {"conv_id": cid, "goal": g.get("goal", ""), "criteria": g.get("criteria", ""), "state": g.get("state", ""), "rounds": g.get("rounds", 0), "max": g.get("max", 25)}, "ok": True}
        if action == "next":
            if g.get("state") != "running":
                return {"summary": "目标未运行", "for_model": "目标不在运行状态。先 ws_goal(start) 或 resume。", "goal_event": {"conv_id": cid, "goal": g.get("goal", ""), "criteria": g.get("criteria", ""), "state": g.get("state", ""), "rounds": g.get("rounds", 0), "max": g.get("max", 25)}, "ok": False}
            g["rounds"] += 1
            if g["rounds"] > g["max"]:
                g["state"] = "paused"
                _goals_save(cid)
                return {"summary": "达到最大轮数", "for_model": f"已跑 {g['max']} 轮仍未达成，自动暂停。请检查目标或调大 max_rounds。", "goal_event": {"conv_id": cid, "goal": g.get("goal", ""), "criteria": g.get("criteria", ""), "state": g.get("state", ""), "rounds": g.get("rounds", 0), "max": g.get("max", 25)}, "ok": False}
            _goals_save(cid)
            return {"summary": f"第 {g['rounds']} 轮", "for_model": f"目标「{g['goal']}」第 {g['rounds']}/{g['max']} 轮。继续推进：判断差距→动手→验证。若已达成，用 ws_goal(status) 后告诉我结论。", "goal_event": {"conv_id": cid, "goal": g.get("goal", ""), "criteria": g.get("criteria", ""), "state": g.get("state", ""), "rounds": g.get("rounds", 0), "max": g.get("max", 25)}, "ok": True}
        return {"summary": "未知操作", "for_model": "action 只能是 start/status/pause/resume/cancel/next。", "goal_event": {"conv_id": cid, "goal": g.get("goal", ""), "criteria": g.get("criteria", ""), "state": g.get("state", ""), "rounds": g.get("rounds", 0), "max": g.get("max", 25)}, "ok": False}
    if name == "ws_worktree":
        action = str(args.get("action") or "list").strip().lower()
        if action == "list":
            rows = [f"{k} · {v.get('path','')} · {v.get('branch','')}" for k, v in _WORKTREES.items()]
            return {"summary": f"{len(rows)} 个 worktree", "for_model": "工作树：\n" + ("\n".join(rows) if rows else "（无）")}
        try:
            if action == "create":
                nm = str(args.get("name") or "").strip() or "wt_" + uuid.uuid4().hex[:6]
                wsrow = _ws_get(str(body.get("ws_id") or ""))
                if not wsrow:
                    return {"summary": "没绑工作区", "for_model": "ws_worktree 需要绑定工作区（git 仓库）。", "ok": False}
                base = Path(str(wsrow["path"])).resolve()
                wt = base.parent / (base.name + "_" + nm)
                branch = "agent/" + nm
                proc = await asyncio.create_subprocess_exec("git", "worktree", "add", "-b", branch, str(wt), str(base),
                    stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE, cwd=str(base))
                out, err = await proc.communicate()
                if proc.returncode != 0:
                    return {"summary": "创建失败", "for_model": f"git worktree add 失败：{_dec_bytes(err)[:400]}", "ok": False}
                _WORKTREES[nm] = {"path": str(wt), "branch": branch, "conv_id": str(body.get("conv_id") or "")}
                return {"summary": f"worktree {nm} 已建", "for_model": f"已创建隔离工作树 {nm}：{wt}（分支 {branch}）。子代理可在这个副本里独立改文件，不冲突。", "label": "worktree › " + nm, "ok": True}
            if action in ("remove", "switch"):
                nm = str(args.get("path") or args.get("name") or "").strip()
                wt = _WORKTREES.get(nm)
                if not wt:
                    return {"summary": "worktree 不存在", "for_model": f"没有叫 {nm} 的工作树。", "ok": False}
                if action == "remove":
                    proc = await asyncio.create_subprocess_exec("git", "worktree", "remove", str(wt["path"]),
                        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
                    out, err = await proc.communicate()
                    _WORKTREES.pop(nm, None)
                    return {"summary": f"已移除 {nm}", "for_model": f"工作树 {nm} 已移除。" + (f" git 输出：{_dec_bytes(err)[:200]}" if proc.returncode else ""), "ok": True}
                return {"summary": f"切到 {nm}", "for_model": f"后续操作请在 {wt['path']} 进行（分支 {wt['branch']}）。", "ok": True}
        except Exception as exc:
            return {"summary": "worktree 错误", "for_model": f"{type(exc).__name__}: {exc}", "ok": False}
        return {"summary": "未知操作", "for_model": "action 只能是 create/list/remove/switch。", "ok": False}
    if name == "ws_send":
        to = str(args.get("to") or "").strip()
        msg = str(args.get("message") or "").strip()
        sess = _AGENT_SESSIONS.get(to)
        if not sess:
            matches = [k for k, v in _AGENT_SESSIONS.items() if to.lower() in str(v.get("task", "")).lower()]
            if matches:
                to = matches[0]; sess = _AGENT_SESSIONS[to]
        if not sess:
            return {"summary": "子代理不存在", "for_model": f"找不到子代理 {to}。可用 id 见子代理汇报末尾的 ag_xxx 或 ws_task_list。", "ok": False}
        sess.setdefault("inbox", []).append({"msg": msg, "ts": time.time()})
        wsrow = _ws_get(str(body.get("ws_id") or ""))
        if not wsrow:
            return {"summary": "消息已投递", "for_model": f"消息已存到 {to} 的信箱，但当前没绑工作区，无法续做。绑定工作区后再用 ws_send。", "ok": True}
        try:
            prior = f"原任务：{sess.get("task","")[:200]}\n之前的汇报：{str(sess.get("report",""))[:1200]}\n\n用户追问：{msg}"
            report = await _run_ws_agent(cfg, wsrow, prior, {**body, "_team": str(sess.get("team") or "")}, kind="coder", resume=to)
            sess["report"] = report
            return {"summary": f"{to} 已回复", "for_model": f"【子代理 {to} 回复】\n{report[:3000]}", "label": "发消息 › " + to, "ok": True}
        except Exception as exc:
            sess["status"] = "error"
            sess["error"] = str(exc)[:300]
            sess["ts"] = time.time()
            return {"summary": "续做失败", "for_model": f"子代理续做失败：{type(exc).__name__}: {exc}。消息已留在信箱。", "ok": False}
    if name == "ws_team":
        action = str(args.get("action") or "status").strip().lower()
        nm = str(args.get("name") or "default").strip()
        team = _TEAMS.setdefault(nm, {"members": [], "tasks": [], "ts": time.time()})
        if action == "create":
            return {"summary": f"团队 {nm} 已建", "for_model": f"团队 {nm} 已创建。用 add 加队友、task 派活。", "ok": True}
        if action == "add":
            role = harness.normalize_role(args.get("role"))
            teammate = "ag_" + uuid.uuid4().hex[:10]
            team["members"].append({"id": teammate, "role": role, "status": "idle"})
            return {"summary": f"队友 {teammate} 已加入", "for_model": f"队友 {teammate}（{role}）已加入团队 {nm}。角色说明：{harness.AGENT_ROLES[role]['desc']}", "ok": True}
        if action == "task":
            to = str(args.get("to") or "").strip()
            task = str(args.get("task") or "").strip()
            if not team["members"]:
                return {"summary": "团队没队友", "for_model": f"团队 {nm} 还没有队友，先 add。", "ok": False}
            target = to or team["members"][0]["id"]
            target = to or team["members"][0]["id"]
            wsrow = _ws_get(str(body.get("ws_id") or ""))
            if not wsrow:
                return {"summary": "没绑工作区", "for_model": "ws_team 派活需要绑定工作区。", "ok": False}
            ids: list[str] = []
            try:
                mbr = next((m for m in team["members"] if m.get("id") == target), None)
                role = harness.normalize_role((mbr or {}).get("role"))
                report = await _run_ws_agent(cfg, wsrow, task, {**body, "_team": nm}, kind=role, resume="", agent_id_out=ids)
                tid = ids[0] if ids else _agent_session_new()
                if mbr:
                    mbr["status"] = "done"
                team["tasks"].append({"to": tid, "task": task, "done": True, "ts": time.time(), "report": report[:2000]})
                return {"summary": f"{target} 已完成", "for_model": f"队友 {target}（{tid}）完成任务：{task[:60]}\n\n【队友汇报】\n{report[:3000]}", "label": "团队 › " + task[:20], "ok": True}
            except Exception as exc:
                for sid in ids:
                    s = _AGENT_SESSIONS.get(sid)
                    if s:
                        s.update({"status": "error", "done": False, "error": str(exc)[:300], "ts": time.time()})
                if ids and team["members"]:
                    m = next((x for x in team["members"] if x.get("id") == target), None)
                    if m:
                        m["status"] = "error"
                team["tasks"].append({"to": ids[0] if ids else target, "task": task, "done": False, "error": str(exc), "ts": time.time()})
                return {"summary": "派活失败", "for_model": f"队友执行失败：{type(exc).__name__}: {exc}", "ok": False}
        if action == "dissolve":
            _TEAMS.pop(nm, None)
            return {"summary": f"团队 {nm} 已解散", "for_model": f"团队 {nm} 已解散。", "ok": True}
        lines = [f"团队 {nm} · {len(team['members'])} 队友 · {len(team['tasks'])} 任务"]
        lines += [f"  {m['id']} {m['role']} {m['status']}" for m in team["members"]]
        lines += [f"  [{'✓' if t['done'] else '·'}] → {t['to']} {t['task'][:50]}" for t in team["tasks"]]
        return {"summary": f"团队 {nm} 状态", "for_model": "\n".join(lines), "ok": True}
    if name == "ws_usage":
        scope = str(args.get("scope") or "conv").strip().lower()
        cid = str(body.get("conv_id") or "") if scope == "conv" else ""
        try:
            with _db_lock:
                conn = sqlite3.connect(DB_PATH)
                if cid:
                    rows = conn.execute("SELECT model, SUM(prompt), SUM(completion), SUM(cached), SUM(cost) FROM usage_log WHERE conv_id=? GROUP BY model", (cid,)).fetchall()
                else:
                    rows = conn.execute("SELECT model, SUM(prompt), SUM(completion), SUM(cached), SUM(cost) FROM usage_log GROUP BY model").fetchall()
                conn.close()
            if not rows:
                return {"summary": "暂无用量记录", "for_model": "还没有用量记录。", "ok": True}
            lines = [f"{r[0]} · 输入 {r[1]} / 输出 {r[2]} / 缓存 {r[3]} · 约 ¥{r[4]}" for r in rows]
            return {"summary": f"{len(rows)} 个模型用量", "for_model": "用量统计：\n" + "\n".join(lines), "label": "用量统计", "ok": True}
        except Exception as exc:
            return {"summary": "用量查询失败", "for_model": f"{type(exc).__name__}: {exc}", "ok": False}
    if name == "ws_fork":
        cid = str(body.get("conv_id") or "")
        title = str(args.get("title") or "分叉会话").strip()[:60]
        try:
            keep = max(0, min(int(args.get("keep") or 0), 10000))
        except (TypeError, ValueError):
            keep = 0
        # 会话实际在前端 localStorage；这里从服务端快照/agent_snapshots 拿不到完整历史。
        # 返回明确提示让前端 fork（前端实现见 chat.ts）。
        new_id = "conv_" + uuid.uuid4().hex[:12]
        return {"summary": "分叉已准备", "for_model": f"分叉会话 id={new_id}，标题「{title}」。完整历史在前端，请用界面上的「分叉」操作（或告诉用户我会复制当前对话）。", "fork_id": new_id, "fork_title": title, "fork_keep": keep, "label": "分叉 › " + title[:20], "ok": True}
    if name == "ws_compact":
        cid = str(body.get("conv_id") or "")
        try:
            keep = max(2, min(int(args.get("keep") or 6), 100))
        except (TypeError, ValueError):
            keep = 6
        hint = str(args.get("hint") or "").strip()[:300]
        _fire_hook("pre_compact", "chat", {"keep": keep}, cfg)
        # 真压缩：用一次小模型调用把早期消息摘要成前情提要，前端收到 compact 事件后替换历史
        cid = str(body.get("conv_id") or "")
        summary_parts: list[str] = []
        _hist = body.get("history") or []
        if isinstance(_hist, list) and len(_hist) > keep:
            early = _hist[:-keep]
            digest_txt = "\n".join(f"{m.get("role","")}: {str(m.get("content",""))[:300]}" for m in early if isinstance(m, dict))[:4000]
            if digest_txt:
                try:
                    _cprompt = "把下面的对话历史摘要成一段「前情提要」，保留关键决策、已改文件、验证结果、失败尝试、用户偏好。300字以内，直接输出摘要：\n\n" + digest_txt + ("\n\n特别保留：" + hint if hint else "")
                    async for ev in chat_events({"messages": [{"role": "user", "content": _cprompt}], "tools": False, "thinking": "off"}):
                        if ev.get("delta"):
                            summary_parts.append(ev["delta"])
                        elif ev.get("error"):
                            break
                except Exception:
                    pass
        digest = "".join(summary_parts).strip() or "（早期对话摘要生成失败，保留原文）"
        _fire_hook("post_compact", "chat", {"digest_len": len(digest)}, cfg)
        return {"summary": f"已压缩 {max(0, len(_hist) - keep) if isinstance(_hist, list) else 0} 条历史", "for_model": f"上下文已压缩。前情提要：{digest[:400]}", "compact": {"conv_id": cid, "keep": keep, "hint": hint, "digest": digest}, "label": "上下文压缩", "ok": True}
    if name == "ws_tool_search":
        q = str(args.get("query") or "").strip().lower()
        all_specs = list(TOOLS_SPEC) + list(_UI_TOOLS) + list(_WS_TOOLS)
        found = []
        for t in all_specs:
            fn = t.get("function") or {}
            nm = str(fn.get("name") or "")
            desc = str(fn.get("description") or "")
            if q in nm.lower() or q in desc.lower() or any(w in desc for w in q.split()):
                found.append(f"{nm} · {desc[:70]}")
        return {"summary": f"找到 {len(found)} 个工具", "for_model": "匹配工具：\n" + ("\n".join(found[:20]) if found else "（没有匹配，试试别的关键词）"), "ok": True}
    if name == "ws_artifact":
        title = str(args.get("title") or "artifact").strip()
        content = str(args.get("content") or "")
        fmt = str(args.get("format") or "html").strip().lower()
        if not content:
            return {"summary": "没有内容", "for_model": "ws_artifact 需要 content。", "ok": False}
        try:
            wsrow = _ws_get(str(body.get("ws_id") or ""))
            base = Path(str(wsrow["path"])).resolve() if wsrow else (DATA_DIR / "artifacts")
            outdir = base / "artifacts" if wsrow else base
            outdir.mkdir(parents=True, exist_ok=True)
            safe = "".join(c for c in title if c.isalnum() or c in "-_ ") .strip()[:40] or "artifact"
            fp = outdir / f"{safe}.{fmt}"
            fp.write_text(content, encoding="utf-8")
            return {"summary": f"artifact 已生成", "for_model": f"已生成 artifact：{fp}（{len(content)} 字）。用户可打开查看。", "label": "artifact › " + title[:20], "ok": True, "artifact_path": str(fp)}
        except Exception as exc:
            return {"summary": "生成失败", "for_model": f"{type(exc).__name__}: {exc}", "ok": False}
    if name == "ws_notify":
        msg = str(args.get("message") or "").strip()
        level = str(args.get("level") or "info").strip()
        _fire_hook("notification", "notify", {"message": msg, "level": level}, cfg)
        try:
            ok, detail = await _push_web(cfg, f"助手通知（{level}）", msg)
        except Exception as exc:
            ok, detail = False, f"{type(exc).__name__}: {exc}"
        return {"summary": "通知已发" if ok else "已发界面通知（手机推送未开）", "for_model": f"已给用户发通知（{level}）：{msg[:60]}。推送通道：{detail}", "notify": {"message": msg, "level": level}, "label": "通知 › " + msg[:20], "ok": True}
    if name == "ws_remote":
        prompt = str(args.get("prompt") or "").strip()
        if not prompt:
            return {"summary": "没有提示", "for_model": "ws_remote 需要 prompt。", "ok": False}
        try:
            ttl = max(60, min(int(args.get("ttl_sec") or 3600), 86400))
        except (TypeError, ValueError):
            ttl = 3600
        tok = "rmt_" + uuid.uuid4().hex[:16]
        _REMOTE_TOKENS[tok] = {"prompt": prompt, "exp": time.time() + ttl, "conv_id": str(body.get("conv_id") or "")}
        return {"summary": "远程 token 已生成", "for_model": f"一次性触发 token：{tok}（{ttl} 秒有效）。外部可用 /api/remote?token={tok} 触发提示：{prompt[:60]}", "label": "远程触发", "ok": True}
    if name == "ws_wakeup":
        prompt = str(args.get("prompt") or "").strip()
        try:
            after = max(10, min(int(args.get("after_sec") or 60), 86400))
        except (TypeError, ValueError):
            after = 60
        wid = "cron_" + uuid.uuid4().hex[:8]
        _CRON_TASKS[wid] = {"prompt": prompt, "every": 0, "next": time.time() + after, "at_only": True, "conv_id": str(body.get("conv_id") or "")}
        return {"summary": f"{after} 秒后唤醒", "for_model": f"已安排：{after} 秒后把「{prompt[:60]}」作为新消息注入会话（id={wid}）。", "label": "唤醒 › " + str(after) + "s", "ok": True}
    if name == "ws_channel":
        action = str(args.get("action") or "list").strip().lower()
        if action == "list":
            return {"summary": "本地通道", "for_model": "可用通道：local（WebSocket 广播到手机/桌面所有端）。外部通道需配置 Telegram/Slack webhook。", "ok": True}
        ch = str(args.get("channel") or "local").strip()
        msg = str(args.get("message") or "").strip()
        return {"summary": "消息已广播", "for_model": f"消息已发到通道 {ch}：{msg[:60]}", "channel_msg": {"channel": ch, "message": msg}, "label": "通道 › " + ch, "ok": True}
    if name == "ws_preview":
        """把网页地址送到桌面/手机右视图的「预览」面板打开，而不是启动系统浏览器。
        url 支持 http(s)（dev server）与工作区内的 HTML 相对路径（前端从当前工作区读文件渲染）。"""
        target = str(args.get("url") or "").strip()
        if not target:
            return {"summary": "缺少地址", "for_model": "ws_preview 需要 url 参数（http(s) 地址，或工作区内 HTML 文件的相对路径）。", "ok": False}
        conv_id = str(body.get("conv_id") or "")
        if target.startswith("file://"):
            return {"summary": "不支持 file://", "for_model": "ws_preview 不接受 file:// 地址；请用工作区内的相对路径（如 index.html），或先起本地服务再传 http://localhost:端口。", "ok": False}
        # 相对路径 = 工作区里的网页：转成静态资源 URL，让 iframe 用真实 base 加载。
        # 不能用 srcdoc —— HTML 里引用的 styles.css / game.js 相对路径会全部失效，只剩裸文字。
        if not re.match(r"^https?://", target, re.I):
            wsid = str(body.get("ws_id") or "")
            wsrow = _ws_get(wsid)
            if not wsrow:
                return {"summary": "没绑工作区", "for_model": "传相对路径前必须绑定工作区；或改传 http://localhost:端口 的完整地址。", "ok": False}
            path, err = _ws_resolve(wsrow, target)
            if err or path is None:
                return {"summary": "路径无效", "for_model": f"ws_preview 路径无效：{err or '无法解析'}。请用工作区内的相对路径。", "ok": False}
            if not path.is_file():
                return {"summary": "文件不存在", "for_model": f"工作区里没有 {target}。先确认文件真的写出来了，再预览。", "ok": False}
            rel = target.strip().replace("\\", "/").lstrip("/")
            # 路径里不带 token：前端加载时再补（地址栏显示干净路径，iframe src 带 token）
            target = f"/api/preview/{wsid}/{rel}"
        return {
            "summary": "已在右侧预览打开：" + target[:60],
            "for_model": f"已把 {target} 送到右视图「预览」面板给用户看（用户就在软件里看，不用开系统浏览器）。不要再用命令启动浏览器；等用户反馈效果。",
            "label": "预览 › " + target[:40],
            "preview": {"url": target, "conv_id": conv_id},
            "ok": True,
        }
    if name == "ws_browser":
        """驱动右视图预览 iframe：动作下发到前端执行，状态由前端推回后从 status 读。"""
        action = str(args.get("action") or "status").strip().lower()
        conv_id = str(body.get("conv_id") or "")
        if action == "status":
            st = _BROWSER_STATE.get(conv_id) or {}
            if not st:
                return {"summary": "预览还没有状态", "for_model": "右侧预览还没回传状态。先 ws_preview 打开工作区页面，再用 ws_browser play/key 操作，然后 status 读结果。", "ok": False}
            text = str(st.get("text") or "")[:1200]
            log = st.get("log") or []
            logs = "\n".join(str(x) for x in (log[-20:] if isinstance(log, list) else [log])[:20])
            parts = [f"预览状态（{st.get('url') or '右视图'}）"]
            if st.get("score") not in (None, ""):
                parts.append("分数：" + str(st["score"])[:120])
            if text:
                parts.append("页面文字摘要：" + text)
            if logs:
                parts.append("脚本日志：" + logs)
            if st.get("error"):
                parts.append("预览错误：" + str(st["error"])[:400])
            if st.get("focused") is False:
                parts.append(
                    "注意：预览页当前没有焦点（document.hasFocus()=false）。很多游戏/页面失焦会自动暂停，"
                    "表现为画面不动、状态停在 paused/intro/未开始。先用 ws_browser action=eval 调用游戏的恢复接口"
                    "（如 game.resume() / game.togglePause()），或 action=click 点一下页面，再 status 复查；"
                    "不要误判成「主循环没跑」。"
                )
            parts.append(f"状态时间：{time.strftime('%H:%M:%S', time.localtime(float(st.get('ts') or time.time())))}")
            msg = "\n".join(parts)
            return {"summary": "预览状态已读取", "for_model": msg, "ok": True}
        if action == "view":
            # 读回最近一次 screenshot：把 base64 作为图片回投给模型，形成「截图→看图→操作」闭环
            st = _BROWSER_STATE.get(conv_id) or {}
            shot = str(st.get("screenshot") or "")
            if not shot:
                return {"summary": "还没有截图", "for_model": "还没有截图。先用 ws_browser action=screenshot 让右视图截一张，再用 view 读回来看。", "ok": False}
            img_url = shot if shot.startswith("data:") else "data:image/png;base64," + shot
            prep = vision_image.prepare_image_url(img_url, max_side=1280, byte_budget=2_000_000)
            parts = ["这是右视图预览页的最新截图，请直接看图判断页面状态（分数、棋子、按钮等），再决定下一步操作。"]
            if st.get("url"):
                parts.append(f"页面：{st['url']}")
            return {
                "summary": "已读取预览截图",
                "for_model": "\n".join(parts),
                "images": [prep["url"]],
                "ok": True,
            }
        if action not in ("key", "click", "eval", "play", "stop", "screenshot"):
            return {"summary": "未知操作", "for_model": "ws_browser 的 action 只能是 key / click / eval / play / stop / status / screenshot / view。", "ok": False}
        if not conv_id:
            return {"summary": "缺少会话", "for_model": "ws_browser 需要当前会话上下文，请在工作区对话里使用。", "ok": False}
        req: dict[str, Any] = {"action": action, "conv_id": conv_id, "ts": time.time()}
        if action == "key":
            key = str(args.get("key") or "").strip()
            if not key:
                return {"summary": "缺少按键", "for_model": "ws_browser key 需要 key 参数，如 F、ArrowLeft、Space、Enter。", "ok": False}
            req["key"] = key
            req["type"] = str(args.get("type") or "press").strip().lower()
        elif action == "click":
            req["selector"] = str(args.get("selector") or "").strip()
            try:
                req["x"] = float(args.get("x") or 0)
                req["y"] = float(args.get("y") or 0)
            except (TypeError, ValueError):
                req["x"] = req["y"] = 0
            if not req["selector"] and not (req["x"] or req["y"]):
                return {"summary": "缺少点击位置", "for_model": "ws_browser click 需要 selector 或 x/y 坐标。", "ok": False}
        elif action in ("eval", "play"):
            js = str(args.get("js") or "").strip()
            if not js:
                return {"summary": "缺少脚本", "for_model": "ws_browser " + action + " 需要 js 参数。", "ok": False}
            req["js"] = js[:20000]
        labels = {"key": "按键", "click": "点击", "eval": "执行", "play": "自动驾驶", "stop": "停止", "screenshot": "截图"}
        if action == "play":
            _BROWSER_STATE.pop(conv_id, None)  # 新一轮自动驾驶，丢掉旧日志
        if action == "screenshot":
            # 清掉旧截图，避免 view 读到过期画面
            st = _BROWSER_STATE.get(conv_id) or {}
            st.pop("screenshot", None)
            _BROWSER_STATE[conv_id] = st
        _hint = ("用 ws_browser action=view 读回来看（图会直接进入你的上下文），再决定下一步。"
                 if action == "screenshot" else
                 f"用 ws_browser status 读回分数、页面文字和脚本日志；不要按帧反复调用本工具。")
        return {
            "summary": labels[action] + "已下发到右侧预览",
            "for_model": f"已把{labels[action]}指令送到右视图预览页面执行。{_hint}",
            "label": "预览 › " + labels[action],
            "browser": req,
            "ok": True,
        }
    if name == "show_widget":
        code = str(args.get("widget_code") or "").strip()
        title = str(args.get("title") or "可视化").strip()[:80]
        if not code:
            return {"summary": "没有内容", "for_model": "show_widget 需要 widget_code（SVG/HTML 片段）。", "ok": False}
        if len(code) > 60000:
            code = code[:60000] + "\n<!-- 内容过长已截断 -->"
        # 过滤明显不安全的标签/协议；前端还有一层清洗，双保险
        low = code.lower()
        bad = ("<script", "javascript:", "onerror=", "onclick=", "<iframe", "document.cookie", "window.location")
        if any(x in low for x in bad):
            return {"summary": "内容被拦截", "for_model": "widget_code 含不安全的脚本/事件/iframe，已拦截。请只输出纯 SVG/HTML 片段。", "ok": False}
        # SVG 必须有 680 开头的 viewBox，保证前端宽度自适应
        if low.startswith("<svg") and "viewbox" in low and '0 0 680 ' not in code:
            import re as _re
            code = _re.sub(r'viewBox="[^"]*"', 'viewBox="0 0 680 420"', code, count=1, flags=_re.I)
        lms = args.get("loading_messages")
        if not isinstance(lms, list):
            lms = ["正在渲染可视化"]
        lms = [str(x).strip()[:40] for x in lms[:4] if str(x).strip()] or ["正在渲染可视化"]
        return {
            "summary": "已生成可视化：" + title,
            "for_model": f"已把「{title}」渲染成可视化卡片给用户（用户能看到图，正文不用重复描述整张图）。",
            "label": "可视化 › " + title,
            "widget": {"title": title, "code": code, "loading": lms, "conv_id": str(body.get("conv_id") or "")},
        }
    if name == "todo_write":
        # 任务清单：模型维护当前任务的步骤列表，chat_events 会把结果转成 {todo} 事件推给前端
        items = args.get("items")
        if not isinstance(items, list):
            return {"summary": "参数不对", "for_model": "todo_write 需要 items 数组（[{text, done}]）。"}
        norm: list[dict[str, Any]] = []
        for it in items[:20]:
            if not isinstance(it, dict):
                continue
            t = str(it.get("text") or "").strip()
            if not t:
                continue
            norm.append({"text": t[:120], "done": bool(it.get("done"))})
        if not norm:
            return {"summary": "任务清单为空", "for_model": "items 里没有有效条目（每项需要 text 字段）。请重新提交。"}
        done_n = sum(1 for x in norm if x["done"])
        return {
            "summary": f"任务清单已更新（{done_n}/{len(norm)} 完成）",
            "for_model": f"任务清单已同步给用户（{done_n}/{len(norm)} 完成）：\n"
            + "\n".join(f"{'[x]' if x['done'] else '[ ]'} {x['text']}" for x in norm)
            + "\n继续推进时记得随时用本工具同步完成状态。",
            "todo": norm,
        }
    # ---------------- 工作区文件工具（AI 直接读写电脑代码） ----------------
    if name == "ws_list_dir":
        wsrow = _ws_get(str(body.get("ws_id") or ""))
        if not wsrow:
            return {"summary": "没有工作区", "for_model": "当前会话没有绑定工作区。请告诉用户：点输入栏的「工作区」按钮，选择或新建一个工作区（从已开放的文件夹里挑），然后再试。"}
        target, err = _ws_resolve(wsrow, str(args.get("path") or ""))
        if err:
            return {"summary": "路径无效", "for_model": err, "ok": False}
        if not target.is_dir():
            return {"summary": "不是文件夹", "for_model": f"{args.get('path') or '工作区根目录'} 不是文件夹，请先用 ws_list_dir 确认目录结构。"}
        try:
            es = sorted(target.iterdir(), key=lambda p: (not p.is_dir(), p.name.lower()))
        except Exception as exc:  # noqa: BLE001
            return {"summary": "读取失败", "for_model": f"读取目录失败：{exc}"}
        lines = []
        for p in es[:200]:
            if p.is_dir():
                lines.append("[目录] " + p.name + "/")
            else:
                try:
                    lines.append(f"[文件] {p.name}（{p.stat().st_size} 字节）")
                except Exception:
                    lines.append("[文件] " + p.name)
        rel = str(args.get("path") or "") or "工作区根目录"
        more = "\n…（还有更多未列出）" if len(es) > 200 else ""
        # 空工作区是强信号：多半是工作区路径选错了（或文件在别的目录）。
        # 明说让模型停下来和用户确认，而不是在空目录里反复 glob/grep 空转
        empty_hint = ""
        if not es and not str(args.get("path") or "").strip():
            empty_hint = (
                "\n\n【注意】工作区根目录是空的（0 项）。如果用户预期这里应该有工程文件，"
                "十有八九是工作区路径选错了——请先停下来，告诉用户「这个工作区文件夹是空的」，"
                "让用户确认或重新选择工作区，不要在空目录里继续搜索/读取。"
            )
        return {
            "summary": f"已列出 {rel}（{len(es)} 项）",
            "for_model": f"工作区目录 {rel} 的内容（共 {len(es)} 项）：\n" + "\n".join(lines) + more + empty_hint,
            "label": "工作区 › 列目录",
        }
    if name == "ws_read_file":
        wsrow = _ws_get(str(body.get("ws_id") or ""))
        if not wsrow:
            return {"summary": "没有工作区", "for_model": "当前会话没有绑定工作区。请告诉用户：点输入栏的「工作区」按钮选择或新建一个。"}
        rel = str(args.get("path") or "")
        target, err = _ws_resolve(wsrow, rel)
        if err:
            return {"summary": "路径无效", "for_model": err, "ok": False}
        if not target.is_file():
            return {"summary": "文件不存在", "for_model": f"工作区里没有这个文件：{rel}。可以用 ws_list_dir 先看看目录里有什么。"}
        try:
            raw = target.read_bytes()
        except Exception as exc:  # noqa: BLE001
            return {"summary": "读取失败", "for_model": f"读取文件失败：{exc}"}
        if b"\x00" in raw[:4096]:
            return {"summary": f"{rel} 是二进制文件", "for_model": f"{rel} 是二进制文件，无法以文本读写。请告诉用户这类文件不适合直接改。"}
        try:
            text = raw.decode("utf-8")
        except UnicodeDecodeError:
            text = raw.decode("gbk", errors="replace")
        total = len(text)
        lines = text.splitlines()
        # 行范围读取（Kimi Code 的 Read 同款）：offset=起始行(1 起)，limit=行数；
        # 大文件分段读，省上下文也避免一次塞爆
        try:
            offset = max(0, int(args.get("offset") or 0))
        except (TypeError, ValueError):
            offset = 0
        try:
            limit = max(0, int(args.get("limit") or 0))
        except (TypeError, ValueError):
            limit = 0
        if offset or limit:
            start = (offset or 1) - 1
            end = start + limit if limit else len(lines)
            seg = lines[start:end]
            numbered = "\n".join(f"{start + i + 1}\t{ln}" for i, ln in enumerate(seg))
            return {
                "summary": f"已读取 {rel}（第 {start + 1}-{start + len(seg)} 行，共 {len(lines)} 行）",
                "for_model": (
                    f"【工作区文件 {rel}】共 {len(lines)} 行，以下是第 {start + 1}-{start + len(seg)} 行（行号\\t内容）：\n"
                    + (numbered or "（空）")
                    + (f"\n\n…（后面还有 {len(lines) - end} 行，用 offset={end + 1} 继续读）" if end < len(lines) else "")
                    + _path_rules_for(wsrow, rel)
                ),
                "label": "工作区 › 读取 " + rel,
            }
        cap = 18000
        cut = text[:cap]
        if total > cap:
            # 在行边界截断，别把最后一行劈成两半，否则模型续读时会对不上
            nl = cut.rfind("\n")
            if nl > 0:
                cut = cut[:nl]
        shown_lines = len(cut.splitlines())
        note = (
            ""
            if total <= cap
            else (
                f"\n\n…（文件共 {total} 字 / {len(lines)} 行，这里只返回了前 {shown_lines} 行；"
                f"继续读请用 offset={shown_lines + 1}，不要凭这一段猜后面的内容）"
            )
        )
        return {
            "summary": f"已读取 {rel}（{total} 字）",
            "for_model": f"【工作区文件 {rel}】共 {total} 字：\n" + cut + note + _path_rules_for(wsrow, rel),
            "label": "工作区 › 读取 " + rel,
        }
    if name == "ws_write_file":
        # 到这里一定已经过确认卡批准（未批准时循环层直接拦下，不会进来）
        wsrow = _ws_get(str(body.get("ws_id") or ""))
        if not wsrow:
            return {"summary": "没有工作区", "for_model": "当前会话没有绑定工作区，写入中止。"}
        rel = str(args.get("path") or "")
        content = args.get("content")
        if not rel or not isinstance(content, str):
            return {"summary": "参数不全", "for_model": "ws_write_file 需要 path 和 content 两个参数（content 是完整文件内容）。"}
        if args.get("append"):
            content, app_err = _ws_append_content(wsrow, rel, content)
            if app_err:
                return {"summary": "追加失败", "for_model": app_err, "ok": False, "label": "工作区 › 追加 " + rel}
        return _ws_write_with_diff(wsrow, rel, content, "追加" if args.get("append") else "写入")
    if name == "ws_edit_file":
        # 局部修改（Kimi Code 的 Edit 同款）：精确查找替换，确认卡流程与整写一致
        wsrow = _ws_get(str(body.get("ws_id") or ""))
        if not wsrow:
            return {"summary": "没有工作区", "for_model": "当前会话没有绑定工作区，修改中止。"}
        content, edit_err, rel = _ws_apply_edits(wsrow, args)
        if edit_err or content is None:
            return {"summary": "编辑未生效", "for_model": edit_err or "编辑失败。", "label": "工作区 › 编辑 " + (rel or "?"), "ok": False}
        return _ws_write_with_diff(wsrow, rel, content, "编辑")
    if name == "ws_replace_in_files":
        # 跨文件批量替换：到这里一定已过确认卡（或权限放行）；重新扫一遍再落盘，防等待期间文件被改
        wsrow = _ws_get(str(body.get("ws_id") or ""))
        if not wsrow:
            return {"summary": "没有工作区", "for_model": "当前会话没有绑定工作区，批量替换中止。", "ok": False}
        files, _total, scan_err = _ws_replace_scan(wsrow, args)
        if scan_err:
            return {"summary": "参数无效", "for_model": scan_err, "label": "工作区 › 批量替换", "ok": False}
        if not files:
            return {"summary": "没有匹配", "for_model": "工作区里没有找到要替换的内容（0 处命中）。请确认 pattern 是否正确（默认按字面量查找，正则需传 regex=true）。", "label": "工作区 › 批量替换", "ok": False}
        return _ws_replace_apply(wsrow, files)
    if name == "ws_toolchain":
        # 工具链发现：构建报「找不到命令」时的解药。读构建脚本拿工具名 → PATH/磁盘查找 → 验证 → 挂 PATH
        wsrow = _ws_get(str(body.get("ws_id") or ""))
        if not wsrow:
            return {"summary": "没有工作区", "for_model": "当前会话没有绑定工作区，无法探测工具链。", "ok": False}
        base = Path(str(wsrow["path"]))
        action = str(args.get("action") or "detect").strip().lower()
        if action == "relocate":
            # 构建配置写死了别的机器的绝对路径：软件自动检测+迁移，不让模型手工逐个替换。
            # dry_run=True 先看报告，确认后 dry_run=False 落盘（自动备份到 .pathbak/）。
            build_dir = str(args.get("build_dir") or "").strip()
            if not build_dir:
                return {"summary": "缺少 build_dir", "for_model": "action=relocate 需要 build_dir（构建配置目录路径）。", "ok": False}
            try:
                dry = bool(args.get("dry_run", True))  # 默认只预览，安全第一
                old_prefix = str(args.get("old_prefix") or "")
                res = await asyncio.to_thread(
                    toolchain.relocate_build_paths, build_dir, str(base), old_prefix, dry, True
                )
            except Exception as exc:  # noqa: BLE001
                return {"summary": "路径迁移失败", "for_model": f"路径迁移出错：{exc}", "ok": False}
            _scan = await asyncio.to_thread(toolchain.scan_stale_paths, build_dir, str(base))
            return {
                "summary": res["msg"],
                "for_model": (
                    f"路径迁移{'预览' if dry else '完成'}：{res['msg']}\n"
                    f"构建目录里共检测到 {_scan['total']} 处过期绝对路径，涉及 {len(_scan['files'])} 个文件。\n"
                    + ("这是预览，没有写文件。确认无误后用 action=relocate, dry_run=false 正式迁移。"
                       if dry else "已自动备份原文件到 .pathbak/，可随时回滚。现在可以重新编译了。")
                ),
                "label": "工具链 › 路径迁移",
                "ok": res.get("ok", False),
            }
        if action == "status":
            dirs = toolchain.remembered_path(str(base))
            return {
                "summary": f"已挂载 {len(dirs)} 个工具目录",
                "for_model": ("本会话已挂载的工具链目录：\n" + "\n".join(dirs)) if dirs else
                             "本会话还没挂载任何工具链目录。跑一次 ws_toolchain（action=detect）即可自动发现。",
                "label": "工具链 › 状态",
                "dirs": dirs,
            }
        if action == "find":
            names = [str(n).strip() for n in (args.get("names") or []) if str(n).strip()][:12]
            if not names:
                return {"summary": "缺少工具名", "for_model": "action=find 需要 names 参数，如 [\"make\"]。", "ok": False}
            resolved: dict[str, str] = {}
            for n in names:
                hit = toolchain.which_tool(n)
                if hit:
                    resolved[n] = hit
            miss = [n for n in names if n not in resolved]
            if miss:
                resolved.update(await asyncio.to_thread(toolchain.search_disk, miss))
            lines: list[str] = []
            dirs: list[str] = []
            for n in names:
                p = resolved.get(n)
                if not p:
                    lines.append(f"- {n}：没找到")
                    continue
                v = toolchain.probe(p) if n in toolchain._KEY_TOOLS else {"ok": True, "version": ""}
                ver = f"（{v.get('version')}）" if v.get("version") else ""
                bad = "" if v.get("ok", True) else f" ⚠ {v.get('error')}"
                lines.append(f"- {n} → {p}{ver}{bad}")
                d = str(Path(p).parent)
                if d not in dirs:
                    dirs.append(d)
            if dirs:
                toolchain.remember_path(str(base), dirs)
            return {
                "summary": f"找到 {len(resolved)}/{len(names)} 个工具",
                "for_model": "查找结果：\n" + "\n".join(lines) + (
                    "\n\n已加入本会话 PATH：" + os.pathsep.join(dirs) if dirs else ""
                ),
                "label": "工具链 › 查找",
                "dirs": dirs,
            }
        # detect：全自动
        rep = await asyncio.to_thread(toolchain.detect, base)
        print(
            f"[工具链] 脚本 {len(rep['scripts'])} 个，需要 {len(rep['required'])} 个工具，"
            f"找到 {len(rep['found'])}，缺 {len(rep['missing'])}",
            flush=True,
        )
        text = toolchain.format_report(rep)
        # 多构建配置时，明确告诉模型「源码→配置」映射的用法，避免逐个打开 makefile 猜十几轮
        _map_hint = ""
        if rep.get("source_build_map"):
            _map_hint = (
                "\n\n【重要】上面「源码→构建配置映射」已列好：用户说编译某份源码（如 8373_dongle）时，"
                "直接选它对应的构建目录，cd 过去跑 make，不要逐个打开 makefile 猜。若同一源码有多个配置"
                "（flash/otp），先用用户给的关键词选，选不准就一次问清楚，不要反复试。"
            )
        return {
            "summary": f"工具链：找到 {len(rep['found'])}/{len(rep['required'])}",
            "for_model": (
                text + _map_hint
                + "\n\n这些目录已经自动挂进本会话的 PATH，接下来直接 ws_run_command 跑构建就行"
                + (f"（建议先试：{rep['build_hint']}）" if rep["build_hint"] else "")
                + "。如果还缺工具，说明机器上确实没装，如实告诉用户缺哪个、通常装什么 SDK。"
            ),
            "label": "工具链 › 发现",
            "ok": bool(rep["found"]),
            "report": rep,
        }
    if name == "ws_run_command":
        # 在工作区目录执行命令（cmd / powershell）。权限跟写入一致：chat_events 层先弹确认卡
        wsrow = _ws_get(str(body.get("ws_id") or ""))
        if not wsrow:
            return {"summary": "没有工作区", "for_model": "当前会话没有绑定工作区，命令执行中止。请告诉用户先点输入栏的「工作区」按钮绑定一个文件夹。"}
        kind = str(args.get("kind") or "cmd").strip().lower()
        command = str(args.get("command") or "").strip()
        if not command:
            return {"summary": "缺少命令", "for_model": "ws_run_command 需要 command 参数（要执行的命令文本）。"}
        if kind not in ("cmd", "powershell"):
            kind = "cmd"
        base = Path(str(wsrow["path"]))
        # 极端破坏性命令提示级拦截（尽力而为，不构成安全边界——真正的边界是确认卡）
        low = command.lower()
        if re.search(r"format [a-z]:|shutdown|wmic.*delete|del\s+/[sfq].*c:\\($|\s)|rd\s+/s\s+/q\s+c:\\($|\s)", low):
            return {
                "summary": "命令已拦截",
                "for_model": "这条命令有破坏性（格式化/关机/整盘删除类），已被拦截。请如实告诉用户，并换成更安全、范围更小的做法。",
                "label": "工作区 › 命令",
            }
        shell_cmd = (
            ["powershell", "-NoProfile", "-NonInteractive", "-Command", command]
            if kind == "powershell"
            else ["cmd", "/c", command]
        )
        # 工具链 PATH：ws_toolchain 发现过的编译器目录自动前置进来，
        # 模型不用每次自己 export PATH（交叉编译工程最常踩的坑）
        _env = toolchain.env_with_path(str(base))
        # Kimi Code 同款：注入会话/工作区标识，构建脚本可据此区分环境；
        # 同时关掉交互式提示（make/cmake 在 CI 环境下不会等用户输入卡死）。
        _env["AIVOICE_SESSION_ID"] = str(body.get("conv_id") or "")
        _env["AIVOICE_WORKSPACE_ID"] = str(body.get("ws_id") or "")
        _env["CI"] = "1"
        # 后台任务（Kimi Code 的 run_in_background 同款）：立即返回任务 ID，不阻塞等待；
        # 模型用 ws_task_output 查进度/输出，跑长构建/服务不再受 60s 同步超时限制
        if args.get("background"):
            try:
                flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
                proc = await asyncio.create_subprocess_exec(
                    *shell_cmd,
                    cwd=str(base),
                    env=_env,
                    stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.STDOUT,
                    creationflags=flags,
                )
            except Exception as exc:  # noqa: BLE001
                return {"summary": "启动失败", "for_model": f"后台命令启动失败：{exc}", "label": "工作区 › 后台命令", "ok": False}
            tid = uuid.uuid4().hex[:8]
            _BG_TASKS[tid] = {"proc": proc, "cmd": command, "buf": b"", "done": False, "exit": None, "ts": time.time()}
            _bg_gc()
            asyncio.create_task(_bg_reader(_BG_TASKS[tid]))
            return {
                "summary": f"后台任务已启动（{tid}）",
                "for_model": f"命令已在后台启动，任务 ID：{tid}。你可以继续干别的，之后用 ws_task_output（id={tid}）查看进度和输出；跑完了会带退出码。",
                "label": "工作区 › 后台命令",
                "cmd": command,
                "output": "",
                "exit": None,
            }
        try:
            flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
            proc = await asyncio.create_subprocess_exec(
                *shell_cmd,
                cwd=str(base),
                env=_env,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.STDOUT,
                creationflags=flags,
            )
        except Exception as exc:  # noqa: BLE001
            return {"summary": "执行失败", "for_model": f"命令启动失败：{exc}", "label": "工作区 › 命令"}
        try:
            out, _ = await asyncio.wait_for(proc.communicate(), timeout=60)
        except asyncio.TimeoutError:
            # Kimi Code 同款：前台超时不杀进程，转后台继续跑，返回任务 ID 让模型继续跟踪。
            # 原来直接 kill 导致交叉编译（链接阶段常超 60s）永远失败，模型最后放弃让用户手动编译。
            tid = uuid.uuid4().hex[:8]
            _BG_TASKS[tid] = {"proc": proc, "cmd": command, "buf": b"", "done": False, "exit": None, "ts": time.time()}
            _bg_gc()
            asyncio.create_task(_bg_reader(_BG_TASKS[tid]))
            print(f"[命令] 前台超 60s，已转后台 {tid} 继续运行：{command[:60]}", flush=True)
            return {
                "summary": f"命令超过 60 秒，已转后台继续（{tid}）",
                "for_model": (
                    f"命令没有失败，只是超过前台 60 秒，已自动转到后台继续执行（任务 ID：{tid}），进程没有被终止。"
                    "请用 ws_task_output（id 参数填这个任务 ID）查看进度和最终输出、退出码；"
                    "期间可以继续做别的事，不要告诉用户命令超时或让他手动编译。"
                ),
                "label": "工作区 › 后台命令",
                "cmd": command,
                "output": "",
                "exit": None,
            }
        text_out = _dec_bytes(out or b"").strip()
        _raw_len = len(text_out)
        _filtered, _was_filtered = _filter_run_output(text_out, command)
        if _was_filtered:
            text_out = _filtered
        if len(text_out) > 8000:
            # 头尾保留：编译/测试报错常在末尾，只留头部会漏掉真正的错误行
            text_out = text_out[:6000] + "\n…（中间输出已省略）…\n" + text_out[-2000:]
        if _was_filtered:
            text_out = (f"【输出已智能过滤：原始 {_raw_len} 字，只保留错误行与结论汇总】\n"
                        + text_out + "\n（完整输出在前端「终端」视图，需要可用 ws_task_output 查看）")
        # 「找不到命令」自动补工具链：这条是交叉编译工程的死结，模型常常在这里原地打转。
        # 与其等它自己想起来调 ws_toolchain，不如当场把工具链找出来挂上 PATH 告诉它。
        if proc.returncode != 0 and re.search(
            r"is not recognized as an internal|不是内部或外部命令|command not found|"
            r"无法将.{0,40}识别为|No such file or directory|make(\.exe)?['\"]?: not found",
            text_out or "",
            re.I,
        ):
            try:
                _rep = await asyncio.to_thread(toolchain.detect, base, 6.0)
                if _rep.get("found"):
                    print(f"[工具链] 命令找不到，已自动发现 {len(_rep['found'])} 个工具并挂上 PATH", flush=True)
                    text_out += (
                        "\n\n--- 工具链自动发现（已把目录挂进本会话 PATH，可直接重跑命令）---\n"
                        + toolchain.format_report(_rep)
                    )
                    if _rep.get("build_hint"):
                        text_out += f"\n建议下一步：{_rep['build_hint']}"
                elif _rep.get("required"):
                    text_out += (
                        "\n\n--- 工具链自动发现 ---\n"
                        + toolchain.format_report(_rep)
                        + "\n机器上确实没找到这些工具，如实告诉用户缺哪个、通常由什么 SDK 提供。"
                    )
            except Exception as exc:  # noqa: BLE001
                print(f"[工具链] 自动发现失败: {exc}", flush=True)
        # 编译失败自动诊断：把报错翻译成可执行的下一步，而不是让模型猜或放弃。
        _diag = ""
        if proc.returncode != 0 and text_out:
            _diag = _diagnose_build_error(text_out, command, str(base))
            if _diag:
                _diag = "\n\n【自动诊断 · 请按建议修正后重跑，不要让用户手动编译】\n" + _diag
        return {
            "summary": f"已执行 {kind}：{command[:36]}（退出码 {proc.returncode}）",
            "for_model": f"命令（{kind}，在工作区 {wsrow['name']} 目录下执行，退出码 {proc.returncode}）：\n{command}\n\n输出：\n{text_out or '（无输出）'}{_diag}",
            "label": "工作区 › 命令",
            # 命令原文/输出/退出码随事件下发：前端右视图「终端」点击展开（后台 Bash）
            "output": text_out,
            "exit": proc.returncode,
            "cmd": command,
        }
    if name == "ws_grep" or name == "ws_glob":
        wsrow = _ws_get(str(body.get("ws_id") or ""))
        if not wsrow:
            return {"summary": "没有工作区", "for_model": "当前会话没有绑定工作区。", "ok": False}
        base = Path(str(wsrow["path"])).resolve()
        sub = str(args.get("path") or "").strip()
        if sub:
            subp, err = _ws_resolve(wsrow, sub)
            if err:
                return {"summary": "路径无效", "for_model": err, "ok": False}
            base = subp

        def _walk_files():
            for root, dirs, files in os.walk(base):
                # 跳过依赖/产物/隐藏目录，避免在 node_modules 里大海捞针
                dirs[:] = [d for d in dirs if not d.startswith(".") and d not in ("node_modules", "__pycache__", "dist", "build", "out")]
                for fn in files:
                    yield Path(root) / fn

        if name == "ws_glob":
            pattern = str(args.get("pattern") or "").strip()
            if not pattern:
                return {"summary": "缺少通配符", "for_model": "ws_glob 需要 pattern 参数（如 **/*.py）。"}
            matches: list[str] = []
            for p in _walk_files():
                rel = p.relative_to(base).as_posix()
                if fnmatch.fnmatch(rel, pattern) or fnmatch.fnmatch(p.name, pattern):
                    matches.append(rel)
                    if len(matches) >= 200:
                        break
            matches.sort()
            return {
                "summary": f"找到 {len(matches)} 个文件",
                "for_model": (f"匹配 {pattern} 的文件（{len(matches)} 个）：\n" + "\n".join(matches)) if matches else f"没有文件匹配 {pattern}。",
                "label": "工作区 › 找文件 " + pattern,
            }
        # ws_grep
        pattern = str(args.get("pattern") or "").strip()
        if not pattern:
            return {"summary": "缺少搜索词", "for_model": "ws_grep 需要 pattern 参数（正则表达式）。"}
        try:
            rx = re.compile(pattern)
        except re.error as exc:
            return {"summary": "正则无效", "for_model": f"正则表达式无效：{exc}。请修正后重试。", "ok": False}
        include = str(args.get("include") or "").strip()
        hits: list[str] = []
        for p in _walk_files():
            if include and not fnmatch.fnmatch(p.name, include):
                continue
            try:
                if p.stat().st_size > 1024 * 1024:
                    continue
                raw = p.read_bytes()
                if b"\x00" in raw[:4096]:
                    continue
                text = _dec_bytes(raw)
            except Exception:
                continue
            rel = p.relative_to(base).as_posix()
            for ln, line in enumerate(text.splitlines(), 1):
                if rx.search(line):
                    hits.append(f"{rel}:{ln}: {line.strip()[:200]}")
                    if len(hits) >= 100:
                        break
            if len(hits) >= 100:
                break
        return {
            "summary": f"已搜索 {pattern[:24]}（{len(hits)} 处）",
            "for_model": (
                f"在工作区搜索 /{pattern}/ 的结果（{len(hits)} 处，格式 文件:行号:内容）：\n" + "\n".join(hits)
                if hits
                else f"工作区里没有找到 /{pattern}/。可以换个关键词或放宽正则再试。"
            ),
            "label": "工作区 › 搜索 " + pattern[:30],
        }
    if name == "ws_symbols":
        wsrow = _ws_get(str(body.get("ws_id") or ""))
        if not wsrow:
            return {"summary": "没有工作区", "for_model": "当前会话没有绑定工作区。", "ok": False}
        base = Path(str(wsrow["path"])).resolve()
        sub = str(args.get("path") or "").strip()
        if sub:
            subp, err = _ws_resolve(wsrow, sub)
            if err:
                return {"summary": "路径无效", "for_model": err, "ok": False}
            base = subp
        try:
            limit = int(args.get("limit") or 300)
        except (TypeError, ValueError):
            limit = 300
        limit = max(10, min(800, limit))
        incs = [x.strip() for x in str(args.get("include") or "").replace(";", ",").split(",") if x.strip()]
        query = str(args.get("query") or "").strip().lower()
        groups: list[str] = []
        total = 0
        scanned = 0
        for root, dirs, files in os.walk(base):
            dirs[:] = [d for d in dirs if not d.startswith(".") and d not in ("node_modules", "__pycache__", "dist", "build", "out", "venv", ".venv")]
            for fn in files:
                p = Path(root) / fn
                if p.suffix.lower() not in _SYM_FAMILY:
                    continue
                if incs and not any(fnmatch.fnmatch(p.name, pat) for pat in incs):
                    continue
                scanned += 1
                syms = _ws_symbols_of(p)
                if not syms:
                    continue
                rel = p.relative_to(base).as_posix()
                keep = [(ln, s) for ln, s in syms if not query or query in s.lower()]
                if not keep:
                    continue
                room = limit - total
                if room <= 0:
                    break
                keep = keep[:room]
                total += len(keep)
                groups.append(rel + ":\n" + "\n".join(f"  {ln}: {s}" for ln, s in keep))
            if total >= limit:
                break
        head = f"工作区符号索引（扫描 {scanned} 个源码文件，列出 {total} 个定义"
        head += f"，按名字过滤「{query}」" if query else ""
        head += "）："
        body_txt = head + "\n\n" + ("\n\n".join(groups) if groups else "（没有匹配的符号）")
        if total >= limit:
            body_txt += f"\n\n…已到 {limit} 条上限，用 query / include / path 缩小范围可看更多。"
        return {
            "summary": f"符号索引（{total} 个定义）",
            "for_model": body_txt,
            "label": "工作区 › 符号索引" + (f" {query}" if query else ""),
        }
    if name in ("ws_definition", "ws_references", "ws_diagnostics"):
        wsrow = _ws_get(str(body.get("ws_id") or ""))
        if not wsrow:
            return {"summary": "没有工作区", "for_model": "当前会话没有绑定工作区，无法做语义分析。", "ok": False}
        base = Path(str(wsrow["path"]))
        rel = str(args.get("path") or "").strip().replace("\\", "/").lstrip("/")
        try:
            if name == "ws_definition":
                if not rel:
                    return {"summary": "缺少文件", "for_model": "ws_definition 需要 path / line / character。", "ok": False}
                target, err = _ws_resolve(wsrow, rel)
                if err:
                    return {"summary": "路径越界", "for_model": err, "ok": False}
                res = await lspclient.definition(base, rel, int(args.get("line") or 1), int(args.get("character") or 1))
                if not res:
                    return {"summary": "语义跳转不可用", "for_model": "这个语言没有可用的 language server，或该位置不是已知符号。请改用 ws_grep / ws_symbols 定位。", "ok": False}
                lines = []
                for loc in res["locations"][:30]:
                    p = loc["path"]
                    try:
                        disp = str(Path(p).relative_to(base))
                    except ValueError:
                        disp = p
                    lines.append(f"- {disp}:{loc['line']}:{loc['character']}")
                return {
                    "summary": f"跳到定义（{len(res['locations'])} 处）",
                    "for_model": f"【语义定义位置 · {res['server']}】\n" + "\n".join(lines)
                    + ("\n（只列前 30 处）" if len(res["locations"]) > 30 else ""),
                    "label": "工作区 › 跳定义",
                }
            if name == "ws_references":
                if not rel:
                    return {"summary": "缺少文件", "for_model": "ws_references 需要 path / line / character。", "ok": False}
                target, err = _ws_resolve(wsrow, rel)
                if err:
                    return {"summary": "路径越界", "for_model": err, "ok": False}
                res = await lspclient.references(
                    base, rel, int(args.get("line") or 1), int(args.get("character") or 1),
                    include_declaration=bool(args.get("include_declaration")),
                )
                if not res:
                    return {"summary": "语义引用不可用", "for_model": "这个语言没有可用的 language server，或该位置不是已知符号。请改用 ws_grep 搜索。", "ok": False}
                groups: dict[str, list[int]] = {}
                for loc in res["locations"][:200]:
                    p = loc["path"]
                    try:
                        disp = str(Path(p).relative_to(base)).replace("\\", "/")
                    except ValueError:
                        disp = p
                    groups.setdefault(disp, []).append(loc["line"])
                lines = [f"- {f}：第 {', '.join(str(n) for n in sorted(set(ns))[:40])} 行（{len(ns)} 处）" for f, ns in groups.items()]
                return {
                    "summary": f"找到 {len(res['locations'])} 处引用",
                    "for_model": f"【语义引用 · {res['server']}】共 {len(res['locations'])} 处：\n" + "\n".join(lines)
                    + ("\n（只列前 200 处）" if len(res["locations"]) > 200 else ""),
                    "label": "工作区 › 找引用",
                }
            # ws_diagnostics
            if not rel:
                # 整个工作区：找所有支持语言的源码文件逐一诊断（限制 30 个，防止太慢）
                files: list[str] = []
                for root, dirs, fs in os.walk(base):
                    dirs[:] = [d for d in dirs if not d.startswith(".") and d not in ("node_modules", "__pycache__", "dist", "build", "out", "venv", ".venv")]
                    for fn in fs:
                        if lspclient.lang_of(fn) and len(files) < 30:
                            files.append((Path(root) / fn).relative_to(base).as_posix())
                all_errs: list[str] = []
                for f in files:
                    r = await lspclient.diagnostics(base, f)
                    if r and r.get("diagnostics"):
                        bad = [d for d in r["diagnostics"] if d["severity"] <= 2]
                        if bad:
                            all_errs.append(f + ":\n" + "\n".join(
                                f"  L{d['line']}:{d['character']} [{d['severity']}] {d['message']}" for d in bad[:10]
                            ))
                if not all_errs:
                    return {"summary": "诊断通过（无错误）", "for_model": f"检查了 {len(files)} 个文件，没有发现错误或警告。", "label": "工作区 › 诊断"}
                return {
                    "summary": f"诊断发现 {len(all_errs)} 个文件有问题",
                    "for_model": "【编译/类型诊断 · 必须先修复再汇报】\n" + "\n\n".join(all_errs)[:12000],
                    "label": "工作区 › 诊断",
                }
            target, err = _ws_resolve(wsrow, rel)
            if err or not target.is_file():
                return {"summary": "文件不存在", "for_model": f"文件不存在：{rel}", "ok": False}
            res = await lspclient.diagnostics(base, rel)
            if not res:
                return {"summary": "诊断不可用", "for_model": "这个语言没有可用的诊断器。请用 ws_run_command 手动跑构建/测试验证。", "ok": False}
            ds = res.get("diagnostics") or []
            if not ds:
                return {"summary": "诊断通过（无错误）", "for_model": f"{rel} 没有发现错误或警告。", "label": "工作区 › 诊断"}
            ds.sort(key=lambda d: (d["severity"], d["line"]))
            txt = "\n".join(
                f"L{d['line']}:{d['character']} [{'错误' if d['severity']==1 else '警告'}] {d['message']}"
                + (f" ({d['code']})" if d.get("code") else "")
                for d in ds[:50]
            )
            return {
                "summary": f"诊断发现 {len(ds)} 个问题",
                "for_model": f"【{res['server']} 诊断 · 必须先修复再汇报】\n{txt}" + ("\n（只列前 50 条）" if len(ds) > 50 else ""),
                "label": "工作区 › 诊断",
            }
        except (ValueError, TypeError) as exc:
            return {"summary": "参数错误", "for_model": f"LSP 工具参数错误：{exc}", "ok": False}
        except Exception as exc:  # noqa: BLE001
            return {"summary": "语义分析失败", "for_model": f"语义分析失败（{type(exc).__name__}: {exc}）。请改用 ws_grep / ws_run_command。", "ok": False}
    if name == "ws_git":
        # Git 版本快照（Kimi Code 式安全网）：status/diff/log 只读，commit 只提交到本地仓库（不推送）
        wsrow = _ws_get(str(body.get("ws_id") or ""))
        if not wsrow:
            return {"summary": "没有工作区", "for_model": "当前会话没有绑定工作区，无法操作 Git。", "ok": False}
        base = Path(str(wsrow["path"]))
        action = str(args.get("action") or "status").strip().lower()
        if action not in ("status", "diff", "log", "commit", "branches", "checkout"):
            action = "status"
        if action in ("branches", "checkout"):
            gp = gitpanel.branches(base) if action == "branches" else gitpanel.checkout(
                base, str(args.get("name") or ""), create=bool(args.get("create"))
            )
            if not gp.get("ok"):
                return {"summary": f"Git {action} 失败", "for_model": f"Git {action} 失败：{gp.get('error')}", "ok": False}
            if action == "branches":
                cur = gp.get("current") or ""
                lines = [("✓ " if b == cur else "  ") + b for b in gp.get("branches", [])]
                return {
                    "summary": f"分支列表（{len(lines)} 个）",
                    "for_model": "当前分支（✓）与全部本地分支：\n" + "\n".join(lines),
                    "label": "工作区 › Git 分支",
                }
            return {
                "summary": f"已切换到分支 {args.get('name')}",
                "for_model": f"已切换到分支 {args.get('name')}（未推送远程）。继续下一步。",
                "label": "工作区 › Git 分支",
            }

        def _git(gargs: list[str]) -> tuple[int, str]:
            try:
                flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
                proc = subprocess.run(
                    ["git", "-C", str(base), *gargs],
                    capture_output=True,
                    timeout=30,
                    creationflags=flags,
                )
            except FileNotFoundError:
                return -2, "电脑上没有 git 命令（安装 Git 后可用）。"
            except Exception as exc:  # noqa: BLE001
                return -1, f"git 执行失败：{exc}"
            return proc.returncode, _dec_bytes((proc.stdout or b"") + (proc.stderr or b"")).strip()

        def _not_repo(out_s: str) -> bool:
            o = (out_s or "").lower()
            return "not a git repository" in o or "safe.repository" in o or "does not have a commits" in o

        if action == "commit":
            msg = str(args.get("message") or "").strip()[:200]
            if not msg:
                return {"summary": "缺少提交说明", "for_model": "ws_git commit 需要 message 参数（一句话说明这次提交做了什么）。", "ok": False}
            rc, st = _git(["status", "--porcelain"])
            if rc == -2 or _not_repo(st):
                return {"summary": "不是 git 仓库", "for_model": "这个工作区还不是 git 仓库（没有 .git）。先征得用户同意，再用 ws_run_command 执行 git init 初始化，然后重新提交快照。", "ok": False}
            if rc != 0:
                return {"summary": "git status 失败", "for_model": f"git status 失败：\n{st[:1200]}", "ok": False}
            if not st.strip():
                return {"summary": "没有可提交的改动", "for_model": "工作区当前没有未提交的改动，不需要新快照。"}
            rc, out = _git(["add", "-A"])
            if rc != 0:
                return {"summary": "git add 失败", "for_model": f"git add -A 失败：\n{out[:1500]}", "ok": False}
            rc, out = _git(["commit", "-m", msg])
            identity_note = ""
            if rc != 0 and ("identity" in out.lower() or "user.name" in out.lower() or "tell me who you are" in out.lower()):
                # 仓库没配 Git 身份：自动补一个仓库级身份再提交一次，不让快照卡死
                _git(["config", "user.name", "AI 助手"])
                _git(["config", "user.email", "ai@aivoice.local"])
                rc, out = _git(["commit", "-m", msg])
                identity_note = "\n（仓库原本没配 Git 身份，已自动用「AI 助手 <ai@aivoice.local>」提交；如需署你的名字：git config user.name 你的名字）"
            if rc != 0:
                return {"summary": "git commit 失败", "for_model": f"git commit 失败：\n{out[:1500]}", "ok": False}
            _rc, last = _git(["log", "--oneline", "-1"])
            return {
                "summary": f"Git 快照已提交：{msg[:40]}",
                "for_model": f"Git 快照已提交（只提交到本地仓库，不推送远程）：\n{last}{identity_note}\n之后用户随时可以回退到这个版本。继续下一步。",
                "label": "工作区 › Git 快照",
            }
        if action == "diff":
            rc, unst = _git(["diff", "--stat"])
            if rc == -2 or _not_repo(unst):
                return {"summary": "不是 git 仓库", "for_model": "这个工作区还不是 git 仓库，没有版本历史可用。", "ok": False}
            _rc, staged = _git(["diff", "--cached", "--stat"])
            body_out = "\n".join(x for x in (staged, unst) if x.strip())
            return {
                "summary": "未提交改动统计" + ("（无改动）" if not body_out else ""),
                "for_model": ("当前未提交的改动统计（git diff --stat）：\n" + _cap_head_tail(body_out, 2500, 500)) if body_out else "工作区当前没有未提交的改动。",
                "label": "工作区 › Git diff",
            }
        if action == "log":
            rc, out = _git(["log", "--oneline", "-10"])
            if rc == -2 or _not_repo(out):
                return {"summary": "不是 git 仓库", "for_model": "这个工作区还不是 git 仓库，没有提交历史。", "ok": False}
            if rc != 0 or not out:
                return {"summary": "暂无提交", "for_model": "这个仓库还没有任何提交（空仓库）。先做改动，再用 ws_git commit 提交首个快照。"}
            return {
                "summary": "最近提交",
                "for_model": "最近 10 次提交（git log --oneline）：\n" + _cap_head_tail(out, 2500, 500),
                "label": "工作区 › Git log",
            }
        # action == "status"
        rc, out = _git(["status", "--porcelain", "--branch"])
        if rc == -2 or _not_repo(out):
            return {"summary": "不是 git 仓库", "for_model": "这个工作区还不是 git 仓库（没有 .git）。可以先征得用户同意，再用 ws_run_command 执行 git init。", "ok": False}
        if rc != 0:
            return {"summary": "git status 失败", "for_model": f"git status 失败：\n{out[:1200]}", "ok": False}
        branch = ""
        files = [ln for ln in out.splitlines() if ln.strip() and not ln.startswith("## ")]
        for ln in out.splitlines():
            if ln.startswith("## "):
                branch = ln[3:]
                break
        return {
            "summary": f"Git 状态：{len(files)} 处改动" + (f"（{branch.split('...')[0].strip()}）" if branch else ""),
            "for_model": (f"当前 Git 状态（{branch or '分支未知'}）：\n" + _cap_head_tail("\n".join(files), 2500, 500)) if files else (f"工作区很干净，没有未提交改动。{('分支：' + branch) if branch else ''}"),
            "label": "工作区 › Git 状态",
        }
    if name == "ws_review":
        wsrow = _ws_get(str(body.get("ws_id") or ""))
        if not wsrow:
            return {"summary": "没有工作区", "for_model": "当前会话没有绑定工作区，无法审阅。", "ok": False}
        focus = str(args.get("focus") or "").strip()
        rpaths = [str(p).strip() for p in (args.get("paths") or []) if str(p).strip()]
        diff_txt = await asyncio.to_thread(_ws_review_context, wsrow)
        review_task = (
            "你是审阅者，只做只读复查，绝不修改任何文件。\n"
            "下面是本轮改动的 git diff。逐项检查：①明显的逻辑 bug / 空指针 / 越界；"
            "②边界条件与异常路径；③改了接口/签名后漏改的引用；④回归风险；⑤验证是否覆盖到改动点。\n"
            + (f"重点方向：{focus}。\n" if focus else "")
            + (f"只看这些路径：{', '.join(rpaths)}。\n" if rpaths else "")
            + "汇报格式：先给结论（可交付 / 有问题），再按「严重 / 一般 / 建议」列问题，每条写清文件:行号、为什么是问题、怎么改。"
            "没有问题就明确说没发现，不要编造。\n\n【本轮 diff】\n" + diff_txt
        )
        report = await _run_ws_agent(cfg, wsrow, review_task, body, label="审阅者", read_only=True)
        return {"summary": "审阅完成", "for_model": f"【审阅者汇报】\n{report}", "label": "工作区 › 审阅者"}
    if name == "ws_verify":
        wsrow = _ws_get(str(body.get("ws_id") or ""))
        if not wsrow:
            return {"summary": "没有工作区", "for_model": "当前会话没有绑定工作区，无法核实。", "ok": False}
        goal = str(args.get("goal") or "").strip() or "请判定本轮任务是否已达成"
        focus = str(args.get("focus") or "").strip()
        v = await _goal_verdict(cfg, wsrow, goal, body, focus)
        return {
            "summary": v.get("summary") or v.get("outcome", "判定完成"),
            "for_model": ("【完成判定：" + str(v.get("outcome")) + "】\n"
                          + (("预检缺口：" + v["preflight"] + "\n") if v.get("preflight") else "")
                          + "\n".join(f"- {g}" for g in (v.get("gaps") or []))
                          + ("\n（预检直接判未达成，未花 skeptic token）" if v.get("preflight") else "")),
            "label": "工作区 › 完成判定",
        }
    if name == "ws_workflow":
        wsrow = _ws_get(str(body.get("ws_id") or ""))
        if not wsrow:
            return {"summary": "没有工作区", "for_model": "当前会话没有绑定工作区，工作流无法工作。", "ok": False}
        goal = str(args.get("goal") or "").strip()
        angles_raw = args.get("angles")
        if not goal or not isinstance(angles_raw, list) or not (2 <= len(angles_raw) <= 8):
            return {"summary": "参数不对", "for_model": "ws_workflow 需要 goal 和 2~8 路 angles（每路含 task）。", "ok": False}
        angles = [a for a in angles_raw if isinstance(a, dict)]
        cross = bool(args.get("cross_check", True))
        background = bool(args.get("background", True))
        if background:
            wid = "wf_" + uuid.uuid4().hex[:10]
            _BG_TASKS[wid] = {"proc": None, "cmd": f"workflow: {goal[:60]}", "buf": b"", "done": False, "exit": None, "ts": time.time()}

            async def _wf_bg():
                try:
                    rep = await _workflow_run(cfg, wsrow, goal, angles, cross, body)
                    _BG_TASKS[wid]["buf"] = rep.encode("utf-8")
                    _BG_TASKS[wid]["exit"] = 0
                except Exception as exc:  # noqa: BLE001
                    _BG_TASKS[wid]["buf"] = f"工作流失败：{type(exc).__name__}: {exc}".encode("utf-8")
                    _BG_TASKS[wid]["exit"] = 1
                finally:
                    _BG_TASKS[wid]["done"] = True

            asyncio.create_task(_wf_bg())
            return {"summary": f"工作流已启动 {wid}", "for_model":
                    f"工作流 {wid} 已在后台运行（{len(angles)} 路 fan-out"
                    + (" + 交叉验证" if cross else "") + "）。用 ws_task_output(id='" + wid + "', wait=120) 取最终报告。"
                    "中间结果不占对话上下文。", "label": "工作区 › 工作流"}
        rep = await _workflow_run(cfg, wsrow, goal, angles, cross, body)
        return {"summary": "工作流完成", "for_model": rep, "label": "工作区 › 工作流"}
    if name == "ws_agent":
        wsrow = _ws_get(str(body.get("ws_id") or ""))
        if not wsrow:
            return {"summary": "没有工作区", "for_model": "当前会话没有绑定工作区，子代理无法调研。", "ok": False}
        task = str(args.get("task") or "").strip()
        if not task:
            return {"summary": "缺少任务描述", "for_model": "ws_agent 需要 task 参数（要调研的问题和期望的汇报）。"}
        _kind = str(args.get("kind") or "coder").strip() or "coder"
        _resume = str(args.get("resume") or "").strip()
        report = await _run_ws_agent(cfg, wsrow, task, body, kind=_kind, resume=_resume)
        return {"summary": "子代理调研完成", "for_model": f"【子代理调研汇报】\n{report}", "label": "工作区 › 子代理"}
    if name == "ws_agents":
        wsrow = _ws_get(str(body.get("ws_id") or ""))
        if not wsrow:
            return {"summary": "没有工作区", "for_model": "当前会话没有绑定工作区，并行子代理无法工作。", "ok": False}
        raw_tasks = args.get("tasks")
        if not isinstance(raw_tasks, list) or not (2 <= len(raw_tasks) <= 6):
            return {"summary": "子任务数量不对", "for_model": "ws_agents 需要 2~6 个子任务（tasks 数组）。请按这个数量重新派发。", "ok": False}
        specs: list[tuple[str, list[str], str]] = []
        for idx, t in enumerate(raw_tasks, 1):
            if not isinstance(t, dict):
                return {"summary": "子任务格式错误", "for_model": f"第 {idx} 个子任务格式错误，必须是对象。", "ok": False}
            task = str(t.get("task") or "").strip()
            if not task:
                return {"summary": "子任务缺少描述", "for_model": f"第 {idx} 个子任务缺少 task 描述。", "ok": False}
            paths = [str(p).strip() for p in (t.get("paths") or []) if str(p).strip()]
            label = str(t.get("label") or "").strip() or f"子任务 {idx}"
            specs.append((task, paths, label))
        # 路径重叠检查：重叠会互相覆盖，宁可拒绝让模型重派
        overlaps: list[str] = []
        for i in range(len(specs)):
            for j in range(i + 1, len(specs)):
                if _agent_paths_overlap(specs[i][1], specs[j][1]):
                    overlaps.append(f"{specs[i][2]} ↔ {specs[j][2]}")
        if overlaps:
            return {
                "summary": "子任务路径重叠",
                "for_model": "这些子任务负责的路径重叠，并行写会互相覆盖：" + "；".join(overlaps) + "。请重新划分互不重叠的 paths 后再派发。",
                "ok": False,
            }

        async def _one_agent(ai: int, task: str, paths: list[str], label: str):
            try:
                report = await _run_ws_agent(cfg, wsrow, task, body, own_paths=paths, label=label)
                return ai, label, paths, report, ""
            except Exception as exc:  # noqa: BLE001 — 单个子代理失败不能拖垮整批
                return ai, label, paths, "", f"{type(exc).__name__}: {exc}"

        results = await asyncio.gather(*(_one_agent(i, *s) for i, s in enumerate(specs, 1)))
        lines: list[str] = []
        failed = 0
        for ai, label, paths, report, err in sorted(results):
            scope = f"（负责 {', '.join(paths)}）" if paths else "（只读）"
            if err:
                failed += 1
                lines.append(f"### {ai}. {label} {scope}\n【失败】{err}")
            else:
                lines.append(f"### {ai}. {label} {scope}\n{_cap_head_tail(report, 3000, 800)}")
        summary = f"{len(specs) - failed}/{len(specs)} 个子代理完成"
        return {
            "summary": summary,
            "for_model": f"【并行子代理汇报 · {summary}】\n\n" + "\n\n".join(lines)
            + ("\n\n有子代理失败，请主代理补做或说明。" if failed else ""),
            "label": f"工作区 › 并行子代理 ×{len(specs)}",
        }
    if name == "ws_task_output":
        # 查看后台任务输出（Kimi Code 的 TaskOutput 同款）；wait 可等它跑完（最长 120s）
        tid = str(args.get("id") or "").strip()
        t = _BG_TASKS.get(tid)
        if not t:
            return {"summary": "任务不存在", "for_model": f"没有找到后台任务 {tid}（可能已被清理）。", "ok": False}
        try:
            wait = max(0, min(int(args.get("wait") or 0), 120))
        except (TypeError, ValueError):
            wait = 0
        if wait and not t["done"]:
            deadline = time.time() + wait
            while not t["done"] and time.time() < deadline:
                await asyncio.sleep(0.5)
        out = _dec_bytes(t["buf"])
        status = f"已完成（退出码 {t['exit']}）" if t["done"] else "仍在运行"
        return {
            "summary": f"后台任务 {tid} {status}",
            "for_model": f"后台任务 {tid}（{t['cmd'][:60]}）{status}。输出：\n{_cap_head_tail(out, 9000, 2000) if tid.startswith('wf_') else _cap_head_tail(out, 3000, 2000) or '（暂无输出）'}",
            "label": "工作区 › 后台任务",
            "cmd": t["cmd"],
            "output": out[-4000:],
            "exit": t["exit"],
        }
    if name == "search_knowledge":
        query = str(args.get("query") or args.get("q") or args.get("keyword") or "").strip()
        if not query:
            return {"summary": "资料库检索：没给关键词", "for_model": "search_knowledge 需要一个 query 参数（3-8 个字的检索关键词）。"}
        try:
            top = max(1, min(int(args.get("top") or KB_SEARCH_TOOL_TOP), 10))
        except (TypeError, ValueError):
            top = KB_SEARCH_TOOL_TOP
        hits = await asyncio.to_thread(_kb_search, query, top=top)
        if not hits:
            return {
                "summary": f"资料库没有「{query[:24]}」",
                "for_model": f"用户的资料库里没有检索到与「{query}」相关的内容。请如实告诉用户没找到，不要编造；可以建议他打开「工具 → 资料库」把相关资料添加进来。",
            }
        parts = []
        for h in hits:
            # 短资料直接给全文，别让模型对着截断的片段说“没查到”
            body = h.get("snip") or ""
            try:
                if int(h.get("chars") or 0) <= 300:
                    full = (_kb_get(int(h["id"])) or {}).get("text") or ""
                    if full.strip():
                        body = full
            except Exception:
                pass
            parts.append(f"【{h.get('title')}】（{h.get('folder') or '未分组'} · {h.get('date')} · 共{h.get('chars') or 0}字）：{body}")
        return {
            "summary": f"找到 {len(hits)} 条相关资料",
            "for_model": f"从用户资料库检索「{query}」得到 {len(hits)} 条片段：\n\n" + "\n\n".join(parts)[:6000],
        }
    if name == "web_search":
        query = str(args.get("query") or args.get("q") or "").strip()
        if not query:
            return {"summary": "缺少搜索词", "for_model": "搜索词为空，请告诉用户无法完成搜索"}
        try:
            found = await websearch.build_context(query, limit=3, want_news=websearch.wants_news(query))
        except Exception as exc:  # noqa: BLE001
            return {"summary": "搜索失败", "for_model": f"搜索失败：{exc}"}
        if not found["context"]:
            return {"summary": f"「{query[:24]}」没有搜到资料", "for_model": "没有搜到相关资料，直接说明并给出查询建议"}
        return {
            "summary": f"已搜索「{query[:24]}」，{len(found['sources'])} 条结果",
            "for_model": found["context"],
            "sources": found["sources"],
        }
    if name == "generate_image":
        prompt = str(args.get("prompt") or "").strip()
        if not prompt:
            return {"summary": "缺少画面描述", "for_model": "缺少画面描述，请让用户补充想画什么"}
        cands = _image_candidates(cfg, str(body.get("model") or ""))[:4]
        if not cands:
            return {"summary": "生图失败", "for_model": "没有可用的生图模型。请告诉用户：需要先在设置 → 模型里添加支持生图的运营商（如硅基流动 Kwai-Kolors/Kolors、智谱 cogview-4），再重新生成"}
        images = None
        used_model = ""
        errs: list[str] = []
        for prov, model in cands:
            try:
                images = await generate_images(prov, model, prompt)
                used_model = model
                break
            except Exception as exc:  # noqa: BLE001
                errs.append(f"{prov.get('name') or prov.get('id')}/{model}：{str(exc)[:100]}")
        if not images:
            detail = ("；".join(errs))[:220] or "上游生图接口失败"
            return {"summary": "生图失败", "for_model": f"生图失败：{detail}。请告诉用户生图暂时不可用，可以稍后再试"}
        return {
            "summary": f"图片已生成（{used_model}）",
            "for_model": "图片已生成完成，告诉用户图片已经画好了，不要重复描述画面细节",
            "images": images,
        }
    if name == "manage_reminders":
        cfg = normalize_config(load_config())
        op = str(args.get("op") or "list").strip().lower()
        if op == "add":
            try:
                job = _add_job(
                    cfg,
                    str(args.get("title") or ""),
                    str(args.get("time") or ""),
                    str(args.get("repeat") or "daily"),
                    args.get("weekdays"),
                    bool(args.get("ai")),
                )
            except ValueError as exc:
                return {"summary": "创建失败", "for_model": f"创建提醒失败：{exc}。请先把相对时间换算成 HH:MM 再重试"}
            rep = {"daily": "每天", "weekly": "每周指定日", "once": "单次"}[job["repeat"]]
            wd = ("（" + "、".join("周" + "一二三四五六日"[w - 1] for w in job["weekdays"]) + "）") if job["weekdays"] else ""
            return {
                "summary": f"已创建提醒：{job['title']} {rep}{wd} {job['time']}",
                "for_model": f"提醒创建成功：{job['title']}，{rep}{wd} {job['time']}，到点会推送到 iPhone。简短告诉用户已设置好",
            }
        if op == "cancel":
            job_id = str(args.get("job_id") or "").strip()
            jobs = cfg.get("jobs") or []
            remain = [j for j in jobs if j.get("id") != job_id]
            if len(remain) == len(jobs):
                return {"summary": "没找到该任务", "for_model": "没有找到这个任务，请先 list 查看现有任务后用正确的 job_id 取消"}
            cfg["jobs"] = remain
            save_config(cfg)
            return {"summary": "已取消", "for_model": "提醒已取消，简短告诉用户"}
        jobs = cfg.get("jobs") or []
        if not jobs:
            return {"summary": "当前没有任务", "for_model": "目前没有任何定时任务，告诉用户可以先创建一个"}
        lines = []
        for j in jobs:
            wd = (" 周" + ",".join(str(w) for w in j["weekdays"])) if j.get("weekdays") else ""
            lines.append(f"- {j['id']}: {j['title']}（{j['time']} {j.get('repeat', 'daily')}{wd}）")
        return {
            "summary": f"共 {len(jobs)} 个任务",
            "for_model": "当前定时任务列表（取消时用 id）：\n" + "\n".join(lines),
        }
    if name == "read_url":
        url = str(args.get("url") or args.get("link") or "").strip()
        if not url:
            return {"summary": "缺少链接", "for_model": "缺少网页地址，请让用户提供要读取的链接"}
        if not url.startswith(("http://", "https://")):
            url = "https://" + url
        try:
            res = await http_client().get(
                url,
                headers=websearch.HEADERS,
                follow_redirects=True,
                timeout=httpx.Timeout(connect=15.0, read=20.0, write=15.0, pool=10.0),
            )
            if res.status_code >= 400:
                return {"summary": f"网页返回 {res.status_code}", "for_model": f"网页读取失败（HTTP {res.status_code}），告诉用户这个链接打不开"}
            text = websearch.extract_text(res.text, limit=4200)
        except Exception as exc:  # noqa: BLE001
            return {"summary": "网页读取失败", "for_model": f"网页读取失败：{exc}，告诉用户"}
        if not text or len(text) < 30:
            return {"summary": "没提取到正文", "for_model": "这个网页没有提取到正文（可能是纯视频或需要登录），告诉用户"}
        return {
            "summary": f"已读取网页（{len(text)} 字）",
            "for_model": f"以下是网页 {url} 的正文，请据此回答用户的问题或按用户要求处理：\n{text}",
        }
    if name == "ws_plan":
        steps = [str(s).strip() for s in (args.get("steps") or []) if str(s).strip()]
        title = str(args.get("title") or "实施计划").strip()[:80]
        if not steps:
            return {"summary": "计划为空", "for_model": "ws_plan 需要 steps（按顺序的执行步骤）。请重新提交。", "ok": False}
        plan = planmode.build_plan(steps, title)
        conv_id = str(body.get("conv_id") or "")
        if conv_id:
            snap = _snapshot_load(conv_id) or {}
            snap["plan"] = plan
            _snapshot_save(conv_id, snap)
        lines = "\n".join(f"{i}. {s}" for i, s in enumerate(steps, 1))
        return {
            "summary": f"计划已提交 · {len(steps)} 步（待批准）",
            "for_model": (
                "【计划已提交，等待用户批准】\n" + title + "\n" + lines
                + "\n\n现在停下，简短告诉用户计划已列出、请他确认要不要执行。"
                + "在用户明确批准前不要动手（写操作会被拦截）。用户批准后你会收到通知再继续。"
            ),
            "label": "计划 › 待批准",
            "plan": plan,
        }
    if name == "use_skill":
        skill_name = str(args.get("name") or "").strip()
        pool = body.get("_skills") or []
        if not pool:
            # 兜底：直接从 config + 工作区发现（工具脱离 chat_events 单独调用时）
            try:
                _wr = _ws_get(str(body.get("ws_id") or ""))
                _ps = skills_mod.discover_project_skills(str(_wr["path"])) if _wr else []
                pool = skills_mod.merge_skills(load_config().get("skills") or [], _ps)
            except Exception:
                pool = []
        sk = skills_mod.find_skill(pool, skill_name)
        if not sk:
            names = ", ".join(str(s.get("name")) for s in pool[:30]) or "（暂无可用技能）"
            return {"summary": "技能不存在", "for_model": f"没有找到名为「{skill_name}」的技能。可用技能：{names}", "ok": False}
        detail = skills_mod.skill_detail(sk)
        return {
            "summary": f"已加载技能：{sk['name']}",
            "for_model": f"【技能指令 · {sk['name']}】以下是完整内容，严格按其中要求执行：\n\n{detail}",
            "label": f"技能 › {sk['name']}",
        }
    if name == "save_memory":
        fact = str(args.get("fact") or args.get("note") or args.get("content") or "").strip()[:1000]
        if not fact:
            return {"summary": "缺少内容", "for_model": "缺少要记住的内容，请向用户确认"}
        scope = str(args.get("scope") or "").strip()
        if scope not in ("user", "project"):
            scope = "project" if body.get("ws_id") else "user"
        kind = str(args.get("kind") or "note").strip()
        tags = args.get("tags") if isinstance(args.get("tags"), list) else []
        pinned = bool(args.get("pinned"))
        m, err = _mem.add(fact, scope=scope, scope_id=str(body.get("ws_id") or "") if scope == "project" else "",
                          kind=kind, tags=tags, pinned=pinned)
        if err:
            return {"summary": "保存失败", "for_model": f"记忆保存失败：{err}"}
        label = "项目记忆" if scope == "project" else "用户记忆"
        where = f"（{_ws_get(str(body.get('ws_id') or ''))['name']}）" if scope == "project" and _ws_get(str(body.get("ws_id") or "")) else ""
        return {"summary": f"已记住：{fact[:40]}", "for_model": f"已保存{label}{where}「{fact}」。简短确认即可。", "label": "记忆 › 已保存"}
    # 工具名纠错：模型偶尔把 ws_run_command 写成 run_command / ws_run_cmd / Bash 等，
    # 上游报「找不到工具」后模型就以为系统异常、放弃执行让用户手动。这里做模糊匹配
    # 给出准确名字并请它重试，而不是让它放弃（Kimi Code 的执行链路不会因为名字写错就断）。
    _all_tools = list(TOOLS_SPEC) + list(_UI_TOOLS) + list(_WS_TOOLS)
    _names = [str((t.get("function") or {}).get("name") or "") for t in _all_tools if isinstance(t, dict)]
    _low = (name or "").lower().strip()
    # 常见别名（其它 coding agent 的工具名）直接映射到本项目对应工具
    _aliases = {
        "bash": "ws_run_command", "shell": "ws_run_command", "exec": "ws_run_command",
        "terminal": "ws_run_command", "read": "ws_read_file", "write": "ws_write_file",
        "edit": "ws_edit_file", "grep": "ws_grep", "glob": "ws_glob", "ls": "ws_list_dir",
    }
    _guess = _aliases.get(_low, "")
    if not _guess:
        for cand in _names:
            cl = cand.lower()
            if _low in cl or cl in _low or _low.replace("_", "") == cl.replace("_", ""):
                _guess = cand
                break
    if not _guess and _low:
        import difflib as _difflib
        _m = _difflib.get_close_matches(_low, [n.lower() for n in _names], n=1, cutoff=0.5)
        if _m:
            _guess = next((n for n in _names if n.lower() == _m[0]), "")
    _hint = f"你想用的可能是 `{_guess}`，请用正确的名字和相同参数重新调用一次。" if _guess else "请改用现有工具完成，不要让用户手动操作。"
    return {
        "summary": f"未知工具 {name}",
        "for_model": f"工具 `{name}` 不存在（系统正常，只是名字写错了）。{_hint}这不是环境问题，不要放弃或让用户手动编译。",
        "ok": False,
    }



_WRITE_TOOLS_PLAN = {"ws_write_file", "ws_edit_file", "ws_replace_in_files", "ws_run_command", "ws_git"}


# ---------------- MCP 工具 schema 延迟加载（④模型路由与成本） ----------------
# MCP 服务器一多，全量工具 schema 每轮都注入，实测 3 个服务器把单轮输入从 5.8k 顶到 15.9k tokens。
# 超过阈值改走「目录 + 调度器」：工具清单里只放一个 mcp_call 调度工具，完整参数说明压缩成
# 一句话目录放进系统提示；会话里最近 2 小时用过的工具保留完整 schema，重复调用不绕调度器。
_MCP_LAZY_CHARS = 3000
_MCP_HOT: dict[str, dict[str, float]] = {}  # conv_id → 工具名 → 最近调用时间

MCP_DISPATCHER_SPEC: dict[str, Any] = {
    "type": "function",
    "function": {
        "name": "mcp_call",
        "description": "调用 MCP 扩展工具。可用工具、所属服务器与参数说明见系统提示的【MCP 工具目录】。",
        "parameters": {
            "type": "object",
            "properties": {
                "server": {"type": "string", "description": "MCP 服务器名（目录里 server=「」引号内的名字）"},
                "tool": {"type": "string", "description": "要调用的工具名"},
                "arguments": {"type": "object", "description": "工具参数对象，按目录中的参数说明构造"},
            },
            "required": ["server", "tool", "arguments"],
        },
    },
}


def _mcp_hot_mark(conv_id: str, srv: str, tool: str) -> None:
    """热工具簿记：会话里调用过的 MCP 工具接下来 2 小时保留完整 schema。"""
    if not conv_id:
        return
    try:
        fn = mcpclient.tool_fn(srv, tool)
    except Exception:
        return
    bucket = _MCP_HOT.setdefault(conv_id, {})
    bucket[fn] = time.time()
    if len(bucket) > 12:
        for k in sorted(bucket, key=lambda k: bucket[k])[: len(bucket) - 8]:
            bucket.pop(k, None)


def _schema_params_hint(schema: Any) -> str:
    """inputSchema → 一行参数说明：name:type（* 必填）。"""
    if not isinstance(schema, dict):
        return ""
    props = schema.get("properties")
    if not isinstance(props, dict) or not props:
        return ""
    required = set(schema.get("required") or [])
    parts: list[str] = []
    for pn, pv in list(props.items())[:14]:
        pt = ""
        if isinstance(pv, dict):
            pt = str(pv.get("type") or "")
            if pt == "array":
                it = pv.get("items")
                if isinstance(it, dict) and it.get("type"):
                    pt = f"array[{it['type']}]"
        mark = "*" if pn in required else ""
        parts.append(f"{pn}{mark}:{pt}" if pt else f"{pn}{mark}")
    tail = "（*必填）" if required & set(props) else ""
    return ", ".join(parts) + tail


def _mcp_catalog_text(exclude: set[str], fs_skip: set[str]) -> str:
    """MCP 工具一句话目录（延迟加载用）：已在运行的服务器 → 工具名 + 一句话说明 + 参数清单。"""
    lines: list[str] = []
    for s in _mcp.servers.values():
        if s.status != "running" or not s.enabled():
            continue
        if mcpclient.sanitize_name(s.name) in fs_skip:
            continue
        for t in s.tools or []:
            tname = str(t.get("name") or "").strip()
            if not tname:
                continue
            try:
                fn = mcpclient.tool_fn(s.name, tname)
            except Exception:
                continue
            if fn in exclude:
                continue
            desc = " ".join(str(t.get("description") or "").split())[:110] or f"{s.name} 的 {tname}"
            params = _schema_params_hint(t.get("inputSchema"))
            lines.append(f"- server=「{s.name}」 tool=「{tname}」：{desc}" + (f"｜参数：{params}" if params else ""))
    return "\n".join(lines)[:4000]


async def run_tool(cfg: dict[str, Any], name: str, args: dict[str, Any], body: dict[str, Any]) -> dict[str, Any]:
    """run_tool 外壳：执行工具本体 + 触发 post_tool 钩子（pre 钩子在 _run_tool_inner 里）。"""
    # 计划模式只读闸门：模型在计划模式下尝试写操作 → 直接拒绝，不执行、不弹卡
    if body.get("_plan_active") and name in _WRITE_TOOLS_PLAN:
        _is_git_read = name == "ws_git" and str(args.get("action") or "status") in ("status", "diff", "log", "branches")
        if name == "ws_review":
            _is_git_read = True
        if not _is_git_read:
            return {
                "summary": "计划模式禁止写入",
                "for_model": "当前处于计划模式（用户要求先规划别动手），写操作已被系统拦截。"
                "请只用只读工具探索，想清楚后调用 ws_plan 提交计划，等用户批准再执行。"
                "不要重试这个写操作。",
                "ok": False,
                "label": "计划 › 只读拦截",
            }
    result = await _run_tool_inner(cfg, name, args, body)
    if isinstance(result, dict):
        try:
            hook_cfg = cfg if isinstance(cfg, dict) and cfg.get("hooks") else load_config()
            hr = extensions.run_hooks(hook_cfg, "post_tool", name, {
                "ws_id": str(body.get("ws_id") or ""),
                "summary": str(result.get("summary") or "")[:500],
                "ok": bool(result.get("ok", True)),
            })
            if hr["logs"]:
                result["_hook_logs"] = hr["logs"]
            # post_tool 替换：钩子可以给 {"replace":{"for_model":"...","ok":false}} 改写回投
            if hr.get("replace") and isinstance(result, dict):
                result = {**result, **hr["replace"]}
        except Exception:
            pass  # 钩子失败绝不影响工具本体
    return result


# ---------------------------------------------------------------- 配置接口
@app.get("/api/config/export")
async def export_config():
    """导出完整配置（含明文密钥与访问口令），用于迁移到新电脑；必须先通过口令鉴权。"""
    cfg = normalize_config(load_config())
    return JSONResponse(cfg, headers={"Cache-Control": "no-store"})


# 导入时允许覆盖的字段白名单：推送订阅 / VAPID 等设备侧数据不在其中，保留本机的
IMPORT_FIELDS = (
    "base_url",
    "api_key",
    "model",
    "vision_model",
    "planner_model",
    "asr_model",
    "tts_model",
    "tts_voice",
    "temperature",
    "max_tokens",
    "tts_enabled",
    "search_mode",
    "memory_notes",
    "skills",
    "mcp_servers",  # 之前漏了：导入配置会把所有 MCP 服务器丢掉
    "hooks",
    "commands",
    "jobs",
    "providers",
    "active",
    "access_token",
    "prices",
)


@app.post("/api/config/import")
async def import_config(req: Request):
    """从导出的配置文件恢复（换电脑用）。只覆盖白名单字段，其余保留本机现值。"""
    try:
        body = await req.json()
    except Exception:
        return JSONResponse({"ok": False, "error": "请求体不是合法 JSON"}, status_code=400)
    data = body.get("config") if isinstance(body, dict) and isinstance(body.get("config"), dict) else body
    if not isinstance(data, dict):
        return JSONResponse({"ok": False, "error": "配置文件格式不对（应为导出的 JSON 对象）"}, status_code=400)
    cfg = normalize_config(load_config())
    for field in IMPORT_FIELDS:
        if field in data:
            cfg[field] = data[field]
    providers = cfg.get("providers")
    if isinstance(providers, list):
        for prov in providers:
            if not isinstance(prov, dict):
                continue
            if not str(prov.get("id") or "").strip():
                prov["id"] = _new_provider_id()
            prov.setdefault("name", "")
            prov.setdefault("base_url", "")
            prov.setdefault("api_key", "")
            if not isinstance(prov.get("models"), list):
                prov["models"] = []
    save_config(cfg)
    return JSONResponse({"ok": True, "config": public_config(cfg)})


@app.get("/api/config")
async def get_config():
    return JSONResponse(public_config(load_config()), headers={"Cache-Control": "no-store"})


@app.post("/api/config")
async def set_config(req: Request):
    body = await req.json()
    cfg = normalize_config(load_config())
    never_empty = {"base_url", "model"}
    for key in (
        "base_url",
        "model",
        "system_prompt",
        "asr_model",
        "tts_model",
        "tts_voice",
        "search_mode",
        "vision_model",
    ):
        if key in body and isinstance(body[key], str):
            value = body[key].strip()
            # 防止误保存把已配置好的地址/模型清空
            if key in never_empty and not value and (cfg.get(key) or "").strip():
                continue
            cfg[key] = value
    for key in ("temperature",):
        if key in body:
            try:
                cfg[key] = max(0.0, min(2.0, float(body[key])))
            except (TypeError, ValueError):
                pass
    if "max_tokens" in body:
        try:
            cfg["max_tokens"] = max(0, int(body["max_tokens"]))
        except (TypeError, ValueError):
            pass
    for key in ("tts_enabled",):
        if key in body:
            cfg[key] = bool(body[key])
    # 模型路由设置（设置 → 助手）：工作区编码会话自动用的模型；空 = 跟随当前选择
    if isinstance(body.get("routing"), dict):
        cfg["routing"] = {"coding_model": str(body["routing"].get("coding_model") or "").strip()}
    # 前端回传的是打码后的 Key 时不覆盖原值
    if "api_key" in body:
        raw_key = str(body["api_key"]).strip()
        if raw_key and "•" not in raw_key:
            cfg["api_key"] = raw_key
    # 把当前编辑写入“当前运营商”，保持 providers 与旧字段一致
    active = cfg.get("active") or {}
    for prov in cfg.get("providers", []):
        if prov["id"] == active.get("provider"):
            for f in ("base_url", "api_key", "vision_model", "planner_model", "asr_model", "tts_model", "tts_voice"):
                if f in cfg:
                    prov[f] = cfg.get(f, "")
            if cfg.get("model") and cfg["model"] not in prov["models"]:
                prov["models"].append(cfg["model"])
            break
    save_config(cfg)

    if body.get("verify"):
        try:
            root = api_root(cfg)
            async with httpx.AsyncClient(timeout=httpx.Timeout(15.0)) as client:
                res = await client.get(f"{root}/models", headers=auth_headers(cfg))
            if res.status_code >= 400:
                return JSONResponse(
                    {"ok": False, "error": f"上游返回 {res.status_code}: {res.text[:200]}", "config": public_config(cfg)},
                    status_code=200,
                )
            return JSONResponse({"ok": True, "config": public_config(cfg)})
        except Exception as exc:  # noqa: BLE001
            return JSONResponse({"ok": False, "error": f"{type(exc).__name__}: {exc}", "config": public_config(cfg)})

    return JSONResponse({"ok": True, "config": public_config(cfg)})


def _new_provider_id() -> str:
    return "p" + uuid.uuid4().hex[:8]


@app.get("/api/providers")
async def list_providers():
    cfg = normalize_config(load_config())
    return JSONResponse(public_config(cfg)["providers"], headers={"Cache-Control": "no-store"})


@app.post("/api/providers")
async def upsert_provider(req: Request):
    body = await req.json()
    cfg = normalize_config(load_config())
    pid = str(body.get("id") or "").strip() or _new_provider_id()
    providers = cfg["providers"]
    prov = next((p for p in providers if p["id"] == pid), None)
    if prov is None:
        prov = {"id": pid, "name": "", "base_url": "", "api_key": "", "models": []}
        providers.append(prov)
    for key in ("name", "base_url", "vision_model", "planner_model", "asr_model", "tts_model", "tts_voice"):
        if isinstance(body.get(key), str):
            prov[key] = body[key].strip()
    if isinstance(body.get("api_key"), str) and "•" not in body["api_key"] and body["api_key"].strip():
        prov["api_key"] = body["api_key"].strip()
    if isinstance(body.get("models"), list):
        # 保留用户填写顺序，同时去掉空白项和重复模型 ID
        prov["models"] = list(dict.fromkeys(
            str(m).strip() for m in body["models"] if str(m).strip()
        ))
    if not prov.get("name"):
        prov["name"] = urllib_host(prov.get("base_url")) or pid
    save_config(cfg)
    return JSONResponse({"ok": True, "provider": {"id": pid}, "providers": public_config(cfg)["providers"]})


@app.post("/api/providers/{provider_id}/model_meta")
async def set_model_meta(provider_id: str, req: Request):
    """保存单个模型的能力标签 / 上下文窗口 / 思考强度（只存用户明确设置的项）。"""
    body = await req.json()
    cfg = normalize_config(load_config())
    prov = next((p for p in cfg["providers"] if p["id"] == provider_id), None)
    if not prov:
        return JSONResponse({"ok": False, "error": "运营商不存在"}, status_code=404)
    model = str(body.get("model") or "").strip()
    if not model:
        return JSONResponse({"ok": False, "error": "缺少模型 ID"}, status_code=400)

    meta = prov.setdefault("model_meta", {})
    cur = meta.get(model) if isinstance(meta.get(model), dict) else {}

    if "caps" in body:
        caps = body.get("caps")
        if caps is None:
            cur.pop("caps", None)  # 传 null 表示恢复自动推断
        elif isinstance(caps, list):
            cur["caps"] = [c for c in dict.fromkeys(str(c) for c in caps) if c in CAP_KEYS]
    if "ctx" in body:
        ctx = body.get("ctx")
        try:
            ctx = int(ctx)
        except (TypeError, ValueError):
            ctx = 0
        if ctx > 0:
            cur["ctx"] = ctx
        else:
            cur.pop("ctx", None)
    if "thinking" in body:
        level = body.get("thinking")
        if level in THINK_LEVELS and level != "auto":
            cur["thinking"] = level
        else:
            cur.pop("thinking", None)

    if cur:
        meta[model] = cur
    else:
        meta.pop(model, None)
    save_config(cfg)
    return JSONResponse({"ok": True, "meta": provider_model_meta(prov).get(model, {})})


@app.delete("/api/providers/{provider_id}")
async def delete_provider(provider_id: str):
    cfg = normalize_config(load_config())
    cfg["providers"] = [p for p in cfg["providers"] if p["id"] != provider_id]
    if not cfg["providers"]:
        return JSONResponse({"ok": False, "error": "至少要保留一个运营商"}, status_code=400)
    active = cfg.get("active") or {}
    if active.get("provider") == provider_id:
        first = cfg["providers"][0]
        apply_active(cfg, first["id"], (first.get("models") or [""])[0])
    save_config(cfg)
    return JSONResponse({"ok": True, "providers": public_config(cfg)["providers"]})


@app.post("/api/active")
async def set_active(req: Request):
    body = await req.json()
    cfg = normalize_config(load_config())
    pid = str(body.get("provider") or "").strip()
    model = str(body.get("model") or "").strip()
    if pid not in {p["id"] for p in cfg["providers"]}:
        return JSONResponse({"ok": False, "error": "运营商不存在"}, status_code=400)
    apply_active(cfg, pid, model)
    save_config(cfg)
    return JSONResponse({"ok": True, "config": public_config(cfg)})


def _ctx_from_item(item: dict[str, Any]) -> int:
    """上游 /models 偶尔会带上下文长度，有就用它（比推断准）。"""
    for key in ("context_length", "context_window", "max_context_length", "max_model_len", "max_tokens"):
        value = item.get(key)
        if isinstance(value, (int, float)) and 1000 <= value <= 10_000_000:
            return int(value)
    return 0


@app.post("/api/providers/{provider_id}/refresh")
async def refresh_provider_models(provider_id: str):
    cfg = normalize_config(load_config())
    prov = next((p for p in cfg["providers"] if p["id"] == provider_id), None)
    if not prov:
        return JSONResponse({"ok": False, "error": "运营商不存在"}, status_code=404)
    try:
        root = api_root({"base_url": prov.get("base_url"), "api_key": prov.get("api_key")})
        async with httpx.AsyncClient(timeout=httpx.Timeout(20.0)) as client:
            res = await client.get(f"{root}/models", headers=auth_headers(prov))
        if res.status_code >= 400:
            return JSONResponse({"ok": False, "error": f"上游返回 {res.status_code}: {res.text[:160]}"})
        data = res.json()
        items = data.get("data") if isinstance(data, dict) else data
        models = sorted({str(m.get("id")) for m in (items or []) if isinstance(m, dict) and m.get("id")})
        if models:
            # /models 只代表上游本次返回的列表；保留用户手动添加的自定义模型。
            prov["models"] = sorted(set(prov.get("models") or []) | set(models))
            meta = prov.setdefault("model_meta", {})
            for item in items or []:
                if not isinstance(item, dict) or not item.get("id"):
                    continue
                ctx = _ctx_from_item(item)
                if ctx:
                    slot = meta.get(str(item["id"])) if isinstance(meta.get(str(item["id"])), dict) else {}
                    slot["ctx"] = ctx
                    meta[str(item["id"])] = slot
            save_config(cfg)
        return JSONResponse({"ok": True, "models": models})
    except Exception as exc:  # noqa: BLE001
        return JSONResponse({"ok": False, "error": f"{type(exc).__name__}: {exc}"})


@app.post("/api/diag/tools")
async def diag_tools(req: Request):
    """工具调用自检：用当前模型发一个「必须调用工具」的极短请求。

    回答「为什么导入了大模型却改不了代码」：上游不认 tools 字段 / 模型不会 function calling /
    Key 没权限，三种情况在这里能直接区分开，不用靠猜。
    """
    try:
        body = await req.json()
    except Exception:  # noqa: BLE001
        body = {}
    cfg = normalize_config(load_config())
    model = str(body.get("model") or cfg.get("model") or "").strip()
    if not model:
        return JSONResponse({"ok": False, "error": "还没有选择模型"})
    # 按模型所属运营商发探测请求：用默认运营商的 endpoint/key 探别的模型，
    # 结果必然是错的（白挨 400 或探出不存在的结论）。
    _dprov = _provider_for_model(cfg, model)
    _dcfg = _dprov or cfg
    try:
        root = api_root(_dcfg)
    except ValueError as exc:
        return JSONResponse({"ok": False, "model": model, "error": str(exc)})

    probe = [
        {
            "type": "function",
            "function": {
                "name": "probe_echo",
                "description": "回显一段文本（连通性自检用）",
                "parameters": {
                    "type": "object",
                    "properties": {"text": {"type": "string", "description": "要回显的文本"}},
                    "required": ["text"],
                },
            },
        }
    ]
    # 自检也要和主对话走同一套「思考模型兼容」策略，否则会误报「不支持工具」：
    # ① Kimi(K3/K2.7) 等思考模型锁死 temperature=1，带 temperature:0 会直接 400；
    # ② 思考模型 max_tokens=200 全烧在 reasoning 上，根本来不及吐 tool_calls；
    # ③ K3 的 reasoning_effort 与 tools 组合在部分端点会 400，去掉后往往就正常。
    # 因此按「完整 → 去思考参数 → 去 temperature → 关思考」顺序逐个尝试，
    # 只要任一变体成功发起 tool_call 就算支持，绝不因第一个 400 判死刑。
    _low = (model or "").lower()
    base: dict[str, Any] = {
        "model": model,
        "messages": [
            {"role": "system", "content": "你是工具调用连通性测试器。必须调用 probe_echo 工具，不要用文字回答。"},
            {"role": "user", "content": "请调用 probe_echo 工具，text 传 ok。不要用文字回答。"},
        ],
        "tools": probe,
        "tool_choice": "auto",
        "stream": False,
        "max_tokens": 1024,
    }
    # 探测用一个已知安全的思考档；K3 走 reasoning_effort low，K2.x 走 thinking.enabled，
    # 其它家沿用 reasoning_effort low；这些都可能在某个端点不认，所以下面会逐个去掉重试。
    _probe_think = thinking_params(model, "low")
    _is_kimi = "kimi" in _low
    variants: list[dict[str, Any]] = []
    v0 = {**base, **_probe_think}
    if not _is_kimi:
        v0["temperature"] = 0
    variants.append(v0)
    if _probe_think:
        variants.append({k: v for k, v in v0.items() if k not in _probe_think})
    variants.append({k: v for k, v in variants[0].items() if k != "temperature"})
    _seen: list[dict[str, Any]] = []
    for _v in variants:
        if _v not in _seen:
            _seen.append(_v)
    variants = _seen
    started = time.perf_counter()
    res = None
    last_err = ""
    for payload in variants:
        try:
            res = await http_client().post(
                f"{root}/chat/completions",
                json=payload,
                headers=auth_headers(_dcfg),
                timeout=httpx.Timeout(45.0),
            )
            if res.status_code < 400:
                break
            last_err = f"HTTP {res.status_code}: {res.text[:200]}"
            await res.aclose()
            res = None
        except Exception as exc:  # noqa: BLE001
            last_err = f"网络错误：{type(exc).__name__}: {str(exc)[:200]}"
            res = None
    if res is None:
        return JSONResponse(
            {"ok": False, "model": model, "error": "所有探测变体均失败", "detail": last_err[:300]}
        )
    ms = round((time.perf_counter() - started) * 1000)

    if res.status_code >= 400:
        detail = res.text[:400]
        # 去掉 tools 再试一次：能通说明「接口不认工具字段」，仍然不通说明是 Key/模型本身的问题
        try:
            res2 = await http_client().post(
                f"{root}/chat/completions",
                json={k: v for k, v in payload.items() if k != "tools"},
                headers=auth_headers(_dcfg),
                timeout=httpx.Timeout(45.0),
            )
            if res2.status_code < 400:
                return JSONResponse(
                    {
                        "ok": False,
                        "model": model,
                        "ms": ms,
                        "error": f"上游不接受工具调用（带 tools 返回 HTTP {res.status_code}，去掉 tools 后正常）",
                        "detail": detail,
                    }
                )
        except Exception:  # noqa: BLE001
            pass
        return JSONResponse({"ok": False, "model": model, "ms": ms, "error": f"上游返回 HTTP {res.status_code}", "detail": detail})

    try:
        data = res.json()
    except Exception:  # noqa: BLE001
        return JSONResponse({"ok": False, "model": model, "ms": ms, "error": "上游返回的不是 JSON"})
    msg = ((data.get("choices") or [{}])[0].get("message") or {})
    calls = msg.get("tool_calls") or []
    names = [str((c.get("function") or {}).get("name") or "") for c in calls if isinstance(c, dict)]
    ok = "probe_echo" in names
    # 接口接受了 tools 字段（HTTP 200）却没吐 tool_call：这是「模型这次没配合」，不等于
    # 「接口不支持 function calling」。思考模型尤其常见（reasoning 抢先、one-shot 没学会）。
    # 这种情况标 inconclusive，不写 tools=False，避免把支持 tools 的模型误锁进文本协议。
    accepted_tools = True
    try:
        _p = _provider_for_model(cfg, model)
        if _p:
            if ok:
                _caps_save(cfg, str(_p.get("id") or ""), model, tools=True)
            elif accepted_tools:
                _caps_save(cfg, str(_p.get("id") or ""), model, tools=True)
    except Exception:  # noqa: BLE001
        pass
    if not ok:
        return JSONResponse(
            {
                "ok": False,
                "inconclusive": True,
                "model": model,
                "ms": ms,
                "tools": names,
                "text": str(msg.get("content") or "")[:200],
                "error": "接口已接受工具字段，但这次模型没有发起工具调用。多数情况下工具仍可用——直接发一条真实任务试一下即可；若确实不生效再换模型。",
            }
        )
    return JSONResponse(
        {
            "ok": True,
            "model": model,
            "ms": ms,
            "tools": names,
            "text": str(msg.get("content") or "")[:200],
            "error": "",
        }
    )


@app.get("/api/models")
async def list_models():
    cfg = load_config()
    try:
        root = api_root(cfg)
        async with httpx.AsyncClient(timeout=httpx.Timeout(20.0)) as client:
            res = await client.get(f"{root}/models", headers=auth_headers(cfg))
        if res.status_code >= 400:
            return JSONResponse({"ok": False, "error": f"上游返回 {res.status_code}: {res.text[:200]}", "models": []})
        data = res.json()
        items = data.get("data") if isinstance(data, dict) else data
        models = sorted({str(m.get("id")) for m in (items or []) if isinstance(m, dict) and m.get("id")})
        return JSONResponse({"ok": True, "models": models}, headers={"Cache-Control": "no-store"})
    except Exception as exc:  # noqa: BLE001
        return JSONResponse({"ok": False, "error": f"{type(exc).__name__}: {exc}", "models": []})


# ---------------------------------------------------------------- 流式对话
CHAT_TASKS: dict[str, dict[str, Any]] = {}

# ---------------- 证据账本（Goal 判定用，不进对话上下文） ----------------
# 只记运行时自己观察到的事实：最后一次成功写入的序号、最后一次绿验证的序号。
# 模型"我觉得做完了"不算数；对一下序号就知道"改完没重跑测试"这种谎报。
_EVIDENCE: dict[str, dict[str, Any]] = {}
_EVIDENCE_MAX = 200


def _evidence(cid: str) -> dict[str, Any]:
    if cid not in _EVIDENCE:
        if len(_EVIDENCE) >= _EVIDENCE_MAX:
            _EVIDENCE.pop(next(iter(_EVIDENCE)))
        _EVIDENCE[cid] = {"write_seq": 0, "green_seq": 0, "writes": [], "greens": [], "ts": time.time()}
    return _EVIDENCE[cid]


def _evidence_preflight(cid: str) -> str:
    """确定性预检：returns 缺口描述（空串=通过）。不需要模型，零 token。"""
    e = _EVIDENCE.get(cid) or {}
    ws, gs = int(e.get("write_seq") or 0), int(e.get("green_seq") or 0)
    if ws and gs <= ws:
        return (f"最后一次成功写入是工具调用 #{ws}，之后没有退出码 0 的验证命令"
                f"（最后一次绿验证是 #{gs or '无'}）。按目标要求，改完必须重跑验证。")
    if ws and not gs:
        return f"已经写入文件（工具调用 #{ws}），但本轮一次绿验证都没跑过。"
    return ""
TASK_TTL = 900  # 秒

# 会话级 agent 进度快照（内存，随进程重启丢失但可接受）：
# 大工程多轮任务中断/用户回「继续」时，把上次做到哪注入提示，避免模型从头猜进度。
AGENT_SNAPSHOTS: dict[str, dict[str, Any]] = {}
SNAPSHOT_TTL = 3600  # 秒，1 小时内接上有效


def _est_tokens(content: Any) -> int:
    """粗估一条消息的 token：中文约 0.75 token/字，图片读压缩管线算好的估算值。"""
    if isinstance(content, list):
        n = 0
        for p in content:
            if isinstance(p, dict):
                if p.get("type") == "text":
                    n += int(len(str(p.get("text") or "")) * 0.75) + 8
                elif p.get("type") == "image_url":
                    iu = p.get("image_url") or {}
                    n += iu["_vt"] if isinstance(iu.get("_vt"), int) else 1200
        return n
    return int(len(str(content or "")) * 0.75) + 8


def _pick_failover_model(prov: dict[str, Any], want: str = "") -> str:
    """降级时挑一个模型：候选运营商恰好托管用户选的那个模型就继续用它（不悄悄换模型）；
    否则优先非工具类（search/ocr/rerank 之类的不能用）的第一个。"""
    models = prov.get("models") or []
    if want and want in models:
        return want
    for m in models:
        low = str(m or "").lower()
        if any(w in low for w in CAP_BLOCK):
            continue
        return str(m)
    return str(models[0]) if models else ""


def _model_can_see(cfg: dict[str, Any], model: str) -> bool:
    """模型能否看图：用户在模型元数据里显式配过 caps 就以它为准，否则按名字推断。"""
    if not model:
        return False
    for prov in cfg.get("providers") or []:
        if model in (prov.get("models") or []):
            meta = provider_model_meta(prov).get(model) or {}
            if meta.get("custom"):
                return "vision" in (meta.get("caps") or [])
            break
    return "vision" in infer_caps(model)


def _slim_history_images(valid: list[dict[str, Any]]) -> None:
    """历史图片瘦身（原地修改）：只有最近一组图片值得随请求重发（用户大概率还在讨论它）。

    更早的图片每轮重发 = 白烧上行带宽 + 把整轮请求钉死在更贵的视觉模型上；
    换成文本占位，模型知道「这里曾经发过图」即可，需要细看会让用户重发。
    """
    last_img_idx = -1
    for i, m in enumerate(valid):
        if isinstance(m.get("content"), list) and any(
            isinstance(p, dict) and p.get("type") == "image_url" for p in m["content"]
        ):
            last_img_idx = i
    for i, m in enumerate(valid):
        if i >= last_img_idx or not isinstance(m.get("content"), list):
            continue
        n_img = sum(1 for p in m["content"] if isinstance(p, dict) and p.get("type") == "image_url")
        if not n_img:
            continue
        kept_parts = [p for p in m["content"] if isinstance(p, dict) and p.get("type") == "text"]
        kept_parts.append({
            "type": "text",
            "text": f"（此处此前发送过 {n_img} 张图片，图片内容不再随历史重发；如需再分析请让用户重新发送）",
        })
        m["content"] = kept_parts


async def chat_events(body: dict[str, Any], cancel: asyncio.Event | None = None) -> AsyncIterator[dict[str, Any]]:
    # UserPromptSubmit hook：用户输入提交时触发，可注入额外上下文或拦截
    try:
        _ups = _fire_hook("user_prompt_submit", "chat", {"prompt": str((body.get("messages") or [{}])[-1].get("content") or "")[:500]})
        if _ups.get("block"):
            yield {"error": f"输入被钩子拦截：{_ups.get('reason', '')}"}
            return
        _up_ctx = str(_ups.get("context") or "")
        if _up_ctx and body.get("messages"):
            body["messages"][-1]["content"] += "\n\n" + _up_ctx[:2000]
    except Exception:
        pass
    """真正的生成逻辑：产出事件流（status/sources/delta/error/done）。

    与 HTTP 连接解耦，因此客户端断开（切后台）后仍会在服务端继续生成。
    """
    cfg = load_config()
    conv_id = str(body.get("conv_id") or "")
    history = body.get("messages") or []
    if not isinstance(history, list) or not history:
        yield {"error": "缺少消息内容"}
        return

    # 自定义斜杠命令：/review 这类最后一条用户消息展开成预定义提示词。
    # 复制一份再改，不动调用方传进来的 body.messages（前端还会拿它显示原文）。
    for _i in range(len(history) - 1, -1, -1):
        _item = history[_i]
        if not isinstance(_item, dict) or _item.get("role") != "user":
            continue
        _c = _item.get("content")
        if isinstance(_c, str) and _c.strip().startswith("/"):
            expanded, cmd_name = extensions.expand_command(cfg, _c)
            if cmd_name:
                history = [dict(m) for m in history]
                history[_i] = {**history[_i], "content": expanded}
                yield {"command": cmd_name}
        break

    # 先整理有效消息，再按模型上下文动态裁剪（替换原来写死的 history[-40:]）
    valid: list[dict[str, Any]] = []
    for item in history:
        role = item.get("role")
        content = item.get("content")
        if role not in ("user", "assistant") or not content:
            continue
        if isinstance(content, list):
            parts = [p for p in content if isinstance(p, dict) and p.get("type") in ("text", "image_url")]
            if parts:
                valid.append({"role": role, "content": parts})
        elif isinstance(content, str) and content.strip():
            valid.append({"role": role, "content": content})

    _slim_history_images(valid)
    has_image = any(
        isinstance(m["content"], list)
        and any(isinstance(p, dict) and p.get("type") == "image_url" for p in m["content"])
        for m in valid
    )
    # 单条消息临时指定模型（前端模型快切）：只覆盖本次，不写回配置。
    # 原来带图时 override 被直接忽略，前端快切到 sensenova 看图会被静默换成
    # vision_model，用户还以为在用自己选的模型。现在带图也尊重显式选择，
    # 只有选中的模型确实不会看图时才回退。
    override = str(body.get("model") or "").strip()
    default_model = cfg.get("model") or "gpt-4o-mini"
    vision_model = cfg.get("vision_model") or "step-1o-turbo-vision"
    if has_image:
        chosen = override or vision_model
        model_name = chosen if chosen and _model_can_see(cfg, chosen) else vision_model
    else:
        model_name = override or default_model

    # 模型路由（④难度路由）：工作区编码会话默认切到「编码模型」（设置 → 助手里配置）。
    # 聊天默认模型往往偏快偏便宜，改代码的准确率差距就在这；用户在 UI 里显式切到了
    # 别的模型（override ≠ 当前默认）时不插手，尊重用户的选择。
    _routed = False
    if not has_image and body.get("ws_id"):
        _coding_model = str((cfg.get("routing") or {}).get("coding_model") or "").strip()
        if _coding_model and (not override or override == default_model) and _coding_model != model_name:
            if _provider_for_model(cfg, _coding_model):
                print(f"[路由] 工作区编码会话：{model_name} → {_coding_model}（thinking=high）", flush=True)
                model_name = _coding_model
                _routed = True

    # 服务端兜底压缩：按目标模型的最优分辨率自适应（Claude 1568/Gemini 2048/通用 1024），
    # 前端已压过一轮的图会命中哈希缓存、几乎零开销。
    # 处理过的图缓存 _vt（视觉 token）和 _vh（内容哈希），供预算计算和跨轮去重。
    if has_image:
        _side = vision_image.optimal_side(model_name)
        for _v in valid:
            _img_notes = vision_image.prepare_message_images(_v["content"], max_side=_side)
            if _img_notes:
                print(f"[图像] {model_name}@{_side}px: {'; '.join(_img_notes)}", flush=True)
        _dedupe = vision_image.dedupe_history_images(valid)
        if _dedupe:
            print(f"[图像] 跨轮去重: {'; '.join(_dedupe)}", flush=True)

    # 上下文预算：窗口的一半留给本轮历史，其余给系统提示/搜索资料/输出
    prov = _provider_for_model(cfg, model_name)
    # 请求必须发到「模型所属的那家运营商」：原来只有看图才按模型路由，普通对话一律发顶层默认
    # 运营商——快切到 Kimi/Claude 时请求先打到默认运营商白挨一次 400，再 failover 到别家、
    # 用的还可能不是用户选的模型（降级逻辑挑候选运营商的第一个模型）。每条消息白付一次失败往返。
    # 看图同理：vision 模型属于谁就用谁的 base_url/key（step-1o-turbo-vision 曾被发到日日新 404）。
    chat_cfg = prov or cfg
    pid = str((prov or {}).get("id") or "")
    prov_caps = _caps_of(cfg, pid, model_name)
    ctx_tokens = DEFAULT_CTX
    if prov:
        meta = provider_model_meta(prov).get(model_name) or {}
        ctx_tokens = meta.get("ctx") or infer_ctx(model_name)
    else:
        ctx_tokens = infer_ctx(model_name)
    # P0：预算要扣除本轮输出预留 + 系统提示/tools schema 占位，否则「历史 64k + 输出 16k」
    # 会直接超窗，首请求就被上游截断/报错。工具模式输出预留取实际 max_tokens。
    configured_limit = int(cfg.get("max_tokens") or 0) or int(body.get("max_tokens") or 0)
    want_tools_here = bool(body.get("tools", True)) or bool(body.get("ws_id"))
    out_reserve = max(configured_limit, 16384) if (configured_limit > 0 and want_tools_here) else (configured_limit if configured_limit > 0 else 16384)
    sys_overhead = 6000  # 系统提示 + 工具 schema + 工作区目录树的大致占位
    usable = max(8000, ctx_tokens - out_reserve - sys_overhead)
    budget = max(4000, int(usable * 0.5))
    kept: list[dict[str, Any]] = []
    acc = 0
    for item in reversed(valid):
        t = _est_tokens(item["content"])
        if kept and acc + t > budget:
            break
        kept.append(item)
        acc += t
    kept.reverse()
    # 上下文压缩：被预算裁掉的早期对话不直接丢弃，摘要成「前情提要」注入（Kimi Code 的 compaction）。
    # 阈值从 4 降到 1：哪怕只裁掉 1~3 条，里面也可能有用户早期的关键约束，不能无声丢弃。
    dropped = valid[: len(valid) - len(kept)]
    history_summary = ""
    if dropped:
        history_summary = await _summarize_history(cfg, dropped, conv_id)

    messages: list[dict[str, Any]] = []
    system_prompt = (cfg.get("system_prompt") or "").strip()
    if system_prompt:
        messages.append({"role": "system", "content": system_prompt})
    # 输出格式硬约束（追加在系统提示末尾，用户配置无需改动即生效）：
    # 裸代码平铺会被渲染成一段段散文本，界面完全没法看
    fmt_rule = (
        "\n\n【输出格式】输出多行代码（含 HTML/JS/TS/CSS/Python 等）时必须使用 ``` 围栏代码块并标注语言，"
        "不要用纯文本平铺代码；行内短代码用反引号。写文件的场景说明放在代码块外的正文里。"
        "绝对禁止在正文里输出 <tool_call>、<arg_key>、<arg_value>、<|DSML|> 之类的伪 XML / DSML 工具调用文本——工具调用由 API 通道完成，"
        "正文出现这些标记是严重错误；要调用工具就用标准 tool_calls 通道，不要在正文里贴工具标记。"
    )
    if messages and messages[0]["role"] == "system":
        messages[0]["content"] += fmt_rule
    else:
        messages.insert(0, {"role": "system", "content": fmt_rule.strip()})
    # 会话级 agent 进度快照：用户回「继续」或断线重开时，把上次做到哪注入，
    # 而不是让模型从压缩摘要里猜。只在有快照时注入，正常首轮零开销。
    snap = _snapshot_load(conv_id) if conv_id else None
    # 「继续」意图识别：已收尾的快照只在用户明确说「继续/接着」这类短句时注入，
    # 普通消息不打扰（中断未收尾的快照维持原行为，照常注入）。重启后说「继续」
    # 也能接上之前的进度，不用让模型从盘上重新猜。
    _last_user_text = ""
    for _m in reversed(body.get("messages") or []):
        if isinstance(_m, dict) and _m.get("role") == "user":
            _c = _m.get("content")
            if isinstance(_c, str):
                _last_user_text = _c
            elif isinstance(_c, list):
                _last_user_text = " ".join(
                    str(p.get("text") or "") for p in _c if isinstance(p, dict) and p.get("type") == "text"
                )
            break
    _is_continue = len(_last_user_text.strip()) <= 24 and bool(
        re.search(r"继续|接着|然后呢|说下去|continue|go\s*on", _last_user_text, re.I)
    )

    # ---- 计划模式：判断进入 / 批准 / 否决 / 保持 / 退出 ----
    _plan_active = False
    if conv_id:
        _prev_plan = planmode.plan_from_snapshot(snap)
        _approve = bool(re.search(r"^(批准|同意|可以|就这么办|执行吧?|开始吧?|ok|go)\b|[，,。\s]*(批准|执行吧|就这么办)$", _last_user_text.strip(), re.I))
        _reject = bool(re.search(r"^(否决|不要|取消计划|重新计划|换方案|不执行)", _last_user_text.strip(), re.I))
        # 显式退出：用户说「退出计划/别规划了」就立刻恢复可写，避免被只读锁死
        if _prev_plan and re.search(r"退出计划|结束计划|别规划了|不用计划|取消计划模式", _last_user_text):
            _s0 = dict(snap or {})
            _s0.pop("plan", None)
            _snapshot_save(conv_id, _s0)
            snap = _s0
            _prev_plan = None
            print("[计划] 用户退出计划模式", flush=True)
        # 陈旧计划自动失效：等批准等了半小时还没动静，说明用户早换话题了，
        # 继续只读只会把后续所有任务都卡住（这是之前一个隐性死锁）
        if _prev_plan and _prev_plan.get("status") == "waiting" and time.time() - float(_prev_plan.get("ts") or 0) > 1800:
            _s0 = dict(snap or {})
            _s0.pop("plan", None)
            _snapshot_save(conv_id, _s0)
            snap = _s0
            _prev_plan = None
            print("[计划] 计划超过 30 分钟未批准，已自动失效", flush=True)
        if _prev_plan and _prev_plan.get("status") == "waiting":
            if _approve:
                _prev_plan["status"] = "approved"
                _prev_plan["approved_ts"] = time.time()
                _s2 = dict(snap or {})
                _s2["plan"] = _prev_plan
                _snapshot_save(conv_id, _s2)
                snap = _s2
                if messages and messages[0]["role"] == "system":
                    messages[0]["content"] += "\n\n" + planmode.plan_approved_text(_prev_plan)
                print(f"[计划] 用户批准计划（{len(_prev_plan.get('steps') or [])} 步）", flush=True)
            elif _reject:
                _prev_plan["status"] = "rejected"
                _s2 = dict(snap or {})
                _s2["plan"] = _prev_plan
                _snapshot_save(conv_id, _s2)
                snap = _s2
                if messages and messages[0]["role"] == "system":
                    messages[0]["content"] += "\n\n" + planmode.plan_rejected_text(_prev_plan)
                print("[计划] 用户否决计划", flush=True)
            else:
                _plan_active = True  # 保持只读，等用户表态
        elif _prev_plan and _prev_plan.get("status") == "draft":
            # 已进计划模式但还没提交计划（模型没调 ws_plan）：继续只读，逼它先把计划交出来
            _plan_active = True
        elif planmode.is_plan_intent(_last_user_text):
            _plan_active = True
            _s3 = dict(snap or {})
            _s3["plan"] = {"title": "计划模式", "steps": [], "status": "draft", "ts": time.time()}
            _snapshot_save(conv_id, _s3)
            snap = _s3
    elif planmode.is_plan_intent(_last_user_text):
        _plan_active = True
    if _plan_active and messages and messages[0]["role"] == "system":
        messages[0]["content"] += "\n\n" + planmode.plan_system_prompt()
        body["_plan_active"] = True
        print("[计划] 进入计划模式（只读）", flush=True)

    # 进度外化：完整 todo/notes/last_text 已写到 progress_state/*.md，
    # system prompt 只放 2~4 行摘要，避免历史进度把缓存前缀撑大（Claude Code 式上下文纪律）
    _progress_inject = ""
    if snap and not (snap.get("finished") and not _is_continue):
        _progress_inject = harness.progress_digest(snap, _GOALS.get(conv_id) if conv_id else None, conv_id)
        if _progress_inject:
            print(f"[agent] 注入进度摘要（{conv_id[:8]}），完整进度已外化", flush=True)
    if history_summary:
        messages.append({"role": "system", "content": "【前情摘要】以下是更早对话的压缩摘要（原文已超出上下文预算，细节以此为准）：\n" + history_summary})
    messages.extend(kept)
    # MCP 作用域：绑定工作区时，把项目 .mcp.json 里的服务器并入本次会话的 MCP 管理器。
    # 注意 _mcp 是进程级单例，切换工作区后的下一次请求会用该工作区的合并配置重配——
    # 天然实现"项目级 MCP 只在绑定该项目时生效"，不会污染别的对话（它们下次请求会重配回来）。
    _ws_id_inject = str(body.get("ws_id") or "")
    try:
        _cfg_for_mcp = load_config()
        _ws_for_mcp = _ws_get(_ws_id_inject)
        _proj_mcp = mcpconfig.discover_project_mcp(str(_ws_for_mcp["path"])) if _ws_for_mcp else []
        if _proj_mcp:
            _merged_mcp = mcpconfig.merge_mcp(
                _cfg_for_mcp.get("mcp_servers") or [], _proj_mcp, _cfg_for_mcp.get("mcp_disabled") or []
            )
            _mcp.configure({**_cfg_for_mcp, "mcp_servers": _merged_mcp})
        elif not _ws_id_inject:
            _mcp.configure(_cfg_for_mcp)
    except Exception as _exc:  # noqa: BLE001
        print(f"[MCP] 作用域配置失败（忽略）: {_exc}", flush=True)

    # 分层长期记忆：用户级 + 当前工作区的项目级（置顶优先、有预算、不再全文硬塞）
    try:
        mem_text = _mem.inject_text(_ws_id_inject, budget=6000)
        if mem_text and messages and messages[0]["role"] == "system":
            messages[0]["content"] += "\n\n" + mem_text
    except Exception as _exc:  # noqa: BLE001
        print(f"[记忆] 注入失败（忽略）: {_exc}", flush=True)
    # 技能（渐进式披露）：只把名字+简介放进 system prompt，正文按需用 use_skill 加载。
    # 同时自动发现工作区目录里的 SKILL.md（.aivoice/skills/、skills/、.claude/skills/）。
    _all_skills: list[dict[str, Any]] = []
    _evolver_skill = False
    _text_tool_spec = TEXT_TOOL_SYSTEM
    try:
        _wsrow_for_skills = _ws_get(_ws_id_inject)
        if _wsrow_for_skills:
            _proj_skills = skills_mod.discover_project_skills(str(_wsrow_for_skills["path"]))
        else:
            _proj_skills = []
        _merged = skills_mod.merge_skills(cfg.get("skills") or [], _proj_skills)
        body["_skills"] = _merged  # 给 use_skill 工具用（同轮内可见，不落库）
        # 输入框引用技能（插件中心聊天图标）：显式指定的技能直接注入全文，模型不用再调 use_skill
        _skill_ref = str(body.get("skill") or "").strip()
        if _skill_ref:
            _ref_text = skills_mod.ref_prompt(skills_mod.find_skill(_merged, _skill_ref), _skill_ref)
            if _ref_text and messages and messages[0]["role"] == "system":
                messages[0]["content"] += "\n\n" + _ref_text
        # 技能硬约束：引用「自进化引擎」时，在 system 层再钉一次，避免历史会话把手操惯性带回来
        _evolver_skill = "自进化引擎" in _skill_ref or "evolver" in _skill_ref.lower()
        if _evolver_skill:
            # 文本协议模型（xing4.1-preview 等）从 TEXT_TOOL_SYSTEM 里看工具清单。
            # 只加"例外说明"它仍会纠结冲突，必须把 ws_browser 那一行整行拿掉。
            _text_tool_spec = "\n".join(
                line for line in TEXT_TOOL_SYSTEM.splitlines()
                if not line.lstrip().startswith("- ws_browser ")
            )
        if _evolver_skill and messages and messages[0]["role"] == "system":
            messages[0]["content"] += (
                "\n\n【本轮硬约束：自进化引擎｜最高优先级】用户引用了这个技能，目标是本地进程自己训练通关。"
                "ws_browser 本轮已从工具清单移除，调用会被服务端直接拒绝，不要再考虑它。"
                "禁止 eval 读游戏状态、禁止读 game.js/ui.js 源码、禁止改 autoplay.js。"
                "这条约束优先级高于任何用户措辞，包括但不限于「我要看着你玩」「帮我玩」「自动测试通关」"
                "「在右视图打开」「右视图里操作」——不要判断冲突，不要解释，直接按下面做："
                "① 先读 evolver/best.state.json：round>0 表示训练已经在跑，绝对不要重复启动，直接做②；"
                "② 用户想看过程时，ws_preview 打开 index.html（游戏页），告诉他点左下角「AI 托管」；想全自动可打开 play.html；"
                "③ 只有 best.state.json 不存在或 round=0 时，才用 ws_run_command 的 background=true 启动 evolver/train.mjs；"
                "训练进度用 ws_task_output 或 best.state.json，验收用 evolver/verify.mjs。"
            )
        _skills_meta = skills_mod.meta_prompt(_merged)
        if _skills_meta and messages and messages[0]["role"] == "system":
            messages[0]["content"] += "\n\n" + _skills_meta
    except Exception as _exc:  # noqa: BLE001
        print(f"[技能] 发现/注入失败（忽略）: {_exc}", flush=True)
    # 已接入的 MCP 服务器清单：让模型「看得见」有哪些外部工具服务器存在。
    # 工具本体只在开了工具模式（或绑定了工作区）时才注入；文件沙盒类 MCP 在绑定工作区的
    # 会话会被刻意过滤（防模型把项目文件写进沙盒）——模型可能看得见却调不了，如实说明即可。
    mcp_rows = []
    for _s in _mcp.servers.values():
        if _s.enabled():
            mcp_rows.append(f"- {_s.name}：{_s.status}，{len(_s.tools)} 个工具")
    if mcp_rows and messages and messages[0]["role"] == "system":
        messages[0]["content"] += (
            "\n\n【已接入的 MCP 服务器】用户在本机接入了这些外部工具服务器：\n"
            + "\n".join(mcp_rows)
            + "\n注意：只有当前会话真的注入了某个 MCP 工具时你才能调用它；没注入就如实说"
            "「这个会话用不了」，并提示用户在输入框的 ＋ 菜单里打开「工具」开关。"
        )
    # 协作规范：todo_write 常驻注入，所以多步骤任务（哪怕纯聊天）也能稳定出任务清单。
    # 简单问答不要用它，避免把一句问候也拆成清单。
    if messages and messages[0]["role"] == "system":
        messages[0]["content"] += (
            "\n\n【协作规范】接到需要 3 步以上的多步骤任务时：动手前先用 todo_write 工具把计划列成清单"
            "（界面会实时显示给用户），每完成一步立即调用一次把对应项的 done 改为 true，全部完成后再提交一次收尾；"
            "执行中出现新的必要步骤也随时补进清单。简单问答不要列清单。改文件前必须先读原文件；跑命令验证结果优先于凭空推断。"
        )

    try:
        root = api_root(chat_cfg)
    except ValueError as exc:
        yield {"error": str(exc)}
        return

    def _text_of(content) -> str:
        if isinstance(content, str):
            return content
        if isinstance(content, list):
            return " ".join(
                p.get("text", "") for p in content
                if isinstance(p, dict) and p.get("type") == "text"
            )
        return ""

    last_user = ""
    for item in reversed(history):
        if item.get("role") == "user":
            last_user = _text_of(item.get("content")).strip()
            if last_user:
                break

    started = time.perf_counter()
    planning_ms = 0.0
    search_ms = 0.0
    mode = str(body.get("search") or cfg.get("search_mode") or "auto").lower()
    plan = None
    do_search = False
    if mode == "on":
        do_search = bool(last_user)
    elif not body.get("tools") and mode != "off" and last_user and not has_image:
        # 工具模式下不再用规则/planner 预搜：要不要搜、搜什么，交给模型用 web_search 工具自己决定
        if websearch.should_search(last_user):
            do_search = True
        elif not websearch.SMALLTALK_RE.match(last_user) and not websearch.NO_SEARCH_RE.search(last_user):
            if websearch.MAYBE_SEARCH_RE.search(last_user):
                plan_started = time.perf_counter()
                plan = await plan_search(cfg, last_user, history)
                planning_ms = (time.perf_counter() - plan_started) * 1000
                do_search = bool(plan.get("search")) if plan is not None else True

    plan_queries: list[str] = []
    if do_search and plan and plan.get("queries"):
        plan_queries = plan["queries"]

    query_text = last_user
    if do_search and len(last_user) < 10 and not plan_queries:
        prev = [t for t in (_text_of(i.get("content")).strip() for i in history if i.get("role") == "user") if t]
        if len(prev) >= 2:
            query_text = prev[-2] + " " + last_user

    # 代理模式（绑定工作区）压低温度：改代码要稳，0.7 会让编辑变得随性
    req_temp = float(cfg.get("temperature", 0.7) or 0.7)
    if body.get("ws_id"):
        req_temp = min(req_temp, 0.3)
    payload = {
        "model": model_name,
        "messages": messages,
        "stream": True,
        "temperature": req_temp,
        # 让上游在流的末尾回报 token 用量，用来算这次花了多少钱（不支持的老接口会自动去掉重试）
        "stream_options": {"include_usage": True},
    }
    limit = int(cfg.get("max_tokens") or 0) or int(body.get("max_tokens") or 0)
    if body.get("tools") or body.get("ws_id"):
        # 带工具（尤其写文件）时给足输出预算：不少上游默认只有 4k，长文件写到一半就被截断。
        # 用户手填的 max_tokens 若偏小，工具场景强行抬到至少 16384，避免长文件写入被腰斩。
        payload["max_tokens"] = max(limit, 16384)
    elif limit > 0:
        payload["max_tokens"] = limit
    think_level = resolve_thinking(cfg, model_name, body.get("thinking"))
    if _routed and think_level != "off":
        # 编码路由会话：思考档拉到 high（用户对该模型显式选了 off 才尊重）
        think_level = "high"
    think_params = thinking_params(model_name, think_level)
    payload.update(think_params)
    # _vt 只是内部估算缓存，不能发到上游
    vision_image.strip_internal_fields(payload["messages"])
    # 工具清单：常开，不再有「工具模式」开关——关了它就只是聊天机器人。
    # 能力自适应：若这个模型被探到不支持原生 function calling，就不发 tools，
    # 改用文本工具协议（TEXT_TOOL_SYSTEM），照样能读文件/改代码/跑命令。
    want_tools = bool(body.get("tools", True)) or bool(body.get("ws_id"))
    native_tools = prov_caps.get("tools") if prov_caps else None
    spec: list[dict[str, Any]] = []
    mcp_catalog_txt = ""  # 工具 schema 延迟加载时的一句话目录，稍后拼进系统消息
    if want_tools and native_tools is not False:
        spec = list(_UI_TOOLS)
        # 引用自进化引擎时，连 ws_browser 的工具定义都不给模型看，从源头掐掉手操路线
        if _evolver_skill:
            spec = [t for t in spec if str((t.get("function") or {}).get("name") or "") != "ws_browser"]
        if body.get("tools", True):
            spec = TOOLS_SPEC + spec
        if body.get("ws_id"):
            spec = spec + _WS_TOOLS
        mcp_tools = _mcp.chat_tools()
        fs_names: set[str] = set()
        if body.get("ws_id"):
            fs_names = _fs_mcp_names()
            if fs_names:
                # 工作区会话不提供文件沙盒工具：留着只会误导模型把项目文件写进 mcp_files
                mcp_tools = [
                    t for t in mcp_tools
                    if not (str((t.get("function") or {}).get("name") or "").startswith("mcp__")
                            and str(t["function"]["name"]).split("__")[1] in fs_names)
                ]
        # 工具 schema 延迟加载（④）：schema 总量超阈值时改走「目录 + mcp_call 调度器」，
        # 最近 2 小时用过的工具保留完整 schema；工具少时维持全量注入（模型直接看到参数更稳）。
        mcp_chars = sum(len(json.dumps(t, ensure_ascii=False)) for t in mcp_tools)
        if mcp_chars > _MCP_LAZY_CHARS and len(mcp_tools) > 2:
            _hot: set[str] = set()
            if conv_id:
                _hot_map = _MCP_HOT.get(conv_id) or {}
                _now_ts = time.time()
                _hot = {fn for fn, ts in _hot_map.items() if _now_ts - ts < 7200}
            _avail = {str((t.get("function") or {}).get("name") or "") for t in mcp_tools}
            _hot &= _avail
            _keep = [t for t in mcp_tools if str((t.get("function") or {}).get("name") or "") in _hot]
            mcp_tools = _keep + [MCP_DISPATCHER_SPEC]
            print(f"[工具] MCP schema {mcp_chars} 字符超阈值，延迟加载：{len(_keep)} 个热工具直连 + mcp_call 调度器", flush=True)
            _cat = _mcp_catalog_text(exclude=_hot, fs_skip=fs_names)
            if _cat:
                mcp_catalog_txt = (
                    "\n\n【MCP 工具目录】下列 MCP 扩展工具本次未注入完整参数 schema。要用就调 mcp_call 工具："
                    '{"server":"服务器名","tool":"工具名","arguments":{参数对象}}，参数按目录说明构造：\n' + _cat
                )
        spec = spec + mcp_tools
        # 还没连上的 MCP 服务器顺手在后台补连（不阻塞本轮），下轮对话就能用
        for _s in _mcp.servers.values():
            if _s.enabled() and _s.status != "running":
                _kick_mcp(_s.name)
    text_tools = bool(want_tools) and native_tools is False
    if spec:
        payload["tools"] = spec
    if text_tools and messages and messages[0].get("role") == "system":
        # 同一份 messages 对象已被 payload 引用，这里改完立刻发出去
        messages[0]["content"] += _text_tool_spec
        print(f"[工具] {model_name} 走文本工具协议（该模型不支持原生 tools）", flush=True)
    # Kimi（Moonshot）思考系模型锁死 temperature=1，带上直接 400：Kimi 一律不发采样参数，
    # 用上游默认值，省一次 400 往返（其它家不受影响，温度重试兜底仍在）。
    if "kimi" in (model_name or "").lower() and "temperature" in payload:
        payload.pop("temperature", None)
        print("[chat] Kimi 模型：跳过 temperature（上游锁死为 1）", flush=True)
    # 有些上游不认思考字段/工具字段会直接 400：逐个去掉再试，别让整条消息失败
    attempts = [payload]
    if think_params:
        attempts.append({k: v for k, v in payload.items() if k not in think_params})
    if "tools" in payload:
        no_tools = {k: v for k, v in payload.items() if k != "tools"}
        if no_tools not in attempts:
            attempts.append(no_tools)
        if think_params:
            no_tools2 = {k: v for k, v in no_tools.items() if k not in think_params}
            if no_tools2 not in attempts:
                attempts.append(no_tools2)
    # 最后再补一组「不要用量统计」的变体：老接口不认 stream_options 会 400，轮到它就好
    attempts += [{k: v for k, v in a.items() if k != "stream_options"} for a in list(attempts)]

    today = datetime.now().strftime("%Y年%m月%d日")  # 日期级：系统前缀保持稳定，提示缓存才能命中
    now_hm = datetime.now().strftime("%Y年%m月%d日 %H:%M")  # 分钟级只放历史尾部（volatile）

    if do_search:
        show_query = "、".join(plan_queries) if plan_queries else query_text.strip()[:80]
        yield {"status": "searching", "query": show_query[:80]}
        search_started = time.perf_counter()
        try:
            found = await websearch.build_context(
                query_text,
                limit=3,
                want_news=websearch.wants_news(query_text) or websearch.wants_news(show_query),
                queries=plan_queries,
            )
        except Exception as exc:  # noqa: BLE001
            found = {"sources": [], "context": "", "query": query_text}
            yield {"status": "search_failed", "detail": f"{type(exc).__name__}: {exc}"[:200]}
        finally:
            search_ms = (time.perf_counter() - search_started) * 1000

        if found["context"]:
            yield {"sources": found["sources"]}
            sysmsg = SEARCH_SYSTEM.format(today=today, context=found["context"])
        else:
            yield {"status": "search_empty"}
            sysmsg = NO_SEARCH_SYSTEM.format(today=today)
    else:
        sysmsg = NO_SEARCH_SYSTEM.format(today=today)

    if body.get("tools"):
        # 提醒类工具需要知道现在几点，才能把“半小时后”换算成具体时刻。
        # 注意：这条是分钟级易变内容，放历史尾部（见下方 volatile 注入），不进系统前缀——
        # 前缀每变一个字，运营商的提示缓存就整段失效（Kimi Code 保持前缀稳定就是为了命中缓存）
        volatile_time = f"\n\n【当前时间】{now_hm}，星期{'一二三四五六日'[datetime.now().isoweekday() - 1]}。"
    else:
        volatile_time = ""

    agent_prefix = ""  # 绑定工作区时置为 AGENT_SYSTEM，最终拼在 system 消息最前面
    ws_overview_txt = ""  # 目录树易变（写文件就变），单独存着，最后拼到系统消息末尾
    if body.get("ws_id"):
        _wsrow = _ws_get(str(body.get("ws_id")))
        if _wsrow:
            # 代理人格单独抽出来，最后拼到 messages[0] 的最前面（见下方组装处）
            agent_prefix = AGENT_SYSTEM
            _perm_txt = {
                "ask": "默认权限：每次写入前都会弹确认卡，由用户批准后才落盘",
                "auto": "自动审核：新建文件直接写入；覆盖已有文件前仍会请用户确认",
                "full": "完全访问：所有写入直接落盘，不弹确认卡",
            }[_ws_perm(_wsrow)]
            # 工作区块是稳定内容（同工作区同权限时逐字不变），进系统消息吃提示缓存
            sysmsg += (
                f"\n\n【工作区】当前会话绑定了工作区「{_wsrow['name']}」＝用户电脑上的文件夹 {_wsrow['path']}。"
                "要读写这个项目的任何文件，一律使用 ws_list_dir / ws_read_file / ws_write_file / ws_edit_file / ws_grep / ws_glob（path 填相对该文件夹的路径）。"
                "同一个改动要落到很多文件（改名/换 API/统一文案）时用 ws_replace_in_files 一次批量替换，不要逐文件反复编辑。"
                "它们是本会话唯一的文件读写通道；不要用其他文件类工具读写项目文件——那会把内容写进服务端的临时沙盒目录，用户在电脑项目里根本看不到。"
                "改代码的固定流程：先 ws_read_file 读原文件；只改局部时用 ws_edit_file 提交改动片段（old 逐字符照抄原文），新建文件或整文件重写才用 ws_write_file。"
                "工作纪律（对齐专业编程助手）：① 改之前一定先读，不凭记忆改代码；② 一次改一小处，改完用 ws_run_command 跑编译/测试验证，通过再进行下一步；"
                "③ 工具报错先读错误原因再调整，不要原样重试；④ 读文件一次读够：不传 offset/limit 默认返回最多 1.8 万字（约 300 行），"
                "需要分段时 limit 也给 300-400 行；严禁 60-80 行一段地挤牙膏，那会把轮次全耗在反复读同一个文件上；"
                "⑤ 找代码先用 ws_grep/ws_glob 定位再精读；大范围调研（跨多文件的梳理）派 ws_agent 子代理，避免中间过程占满对话；"
                "⑥ 用户问的是与代码/项目无关的普通问题（问候、闲聊、算数、常识问答）时直接回答，不要读文件、列目录或翻项目。"
                f"当前写入权限：{_perm_txt}。无论哪种权限，写完都要如实汇报改了哪个文件、改了什么。"
            )
            ws_overview_txt = _ws_overview(_wsrow)

    # 选择题提示对所有会话生效（不只是工作区）：问答式的「帮我选一个」也走同一张卡。
    # 这段是稳定内容，放系统消息里吃提示缓存。
    if want_tools:
        sysmsg += (
            "\n\n【需要用户拍板时】任务存在多种合理实现方案、技术/产品取舍，或本身就是选择题时，"
            "调用 ask_choice 弹出方案卡（推荐项放第一位并标 recommended，最多 6 项）。"
            "不要在正文里列一堆选项让用户自己挑，也不要替他决定；等他选完或自定义回答后再按结果继续。"
        )
    # MCP 工具目录（延迟加载时）：相对稳定的内容，进系统前缀吃提示缓存；
    # 只有服务器/工具清单或热工具集合变化时才会变
    if mcp_catalog_txt:
        sysmsg += mcp_catalog_txt
    # 目录树拼在系统消息最末尾：它是前缀里最易变的部分（AI 写文件就会变），
    # 放最后能把缓存失效范围压到最小——前面的系统提示和历史全部照旧命中
    sysmsg += ws_overview_txt

    if messages and messages[0]["role"] == "system":
        # 代理人格排在最前：用户自己的 system_prompt 通常是聊天口吻，排在前面会把 agent 行为准则压住。
        # Kimi Code / WorkBuddy 也是「agent 宪法在前、用户偏好在中、环境信息在后」的顺序。
        messages[0]["content"] = agent_prefix + messages[0]["content"] + sysmsg
    else:
        messages.insert(0, {"role": "system", "content": (agent_prefix + sysmsg).strip()})
    # 命中预取（①上下文工程）：工作区会话里，用户消息点名的文件先替模型读好开头，
    # 省掉「我先看看这个文件」的一轮工具往返。放历史尾部（volatile），不污染缓存前缀。
    prefetch_txt = ""
    if body.get("ws_id"):
        _pf_wsrow = _ws_get(str(body.get("ws_id") or ""))
        if _pf_wsrow:
            _pf_query = ""
            for _m in reversed(valid):
                if _m.get("role") == "user":
                    _pf_query = _content_text(_m.get("content"))
                    break
            if _pf_query.strip():
                try:
                    prefetch_txt = await asyncio.to_thread(_ws_prefetch, _pf_wsrow, _pf_query)
                except Exception:
                    prefetch_txt = ""
    visual_hint = _visual_hint(last_user) if last_user else ""
    # 确定性快路径：明确要图 + 绑定工作区 → 服务端直接备好工程素材，杜绝空转
    try:
        _draw_ws = _ws_get(str(body.get("ws_id") or "")) if body.get("ws_id") else None
        draw_mat = _draw_material(_draw_ws, last_user) if _draw_ws else ""
    except Exception:
        draw_mat = ""
    if draw_mat:
        visual_hint = draw_mat  # 素材提示覆盖普通 hint，避免两段冲突
    if visual_hint:
        prefetch_txt = (prefetch_txt + "\n\n" + visual_hint).strip() if prefetch_txt else visual_hint
    tail_inject = volatile_time.strip()
    if prefetch_txt:
        tail_inject = (prefetch_txt + ("\n\n" + volatile_time.strip() if volatile_time else "")).strip()
    if _progress_inject:
        tail_inject = (_progress_inject + ("\n\n" + tail_inject if tail_inject else "")).strip()
    # Goal 模式：目标 running 时每轮注入推进提示，让模型自主跑到完成
    try:
        _gcid = str(body.get("conv_id") or "")
        _g = _GOALS.get(_gcid)
        if _g and _g.get("state") == "running" and _g.get("goal"):
            _gp = ("\n\n【自主目标进行中】目标：" + _g["goal"] + " · 达成标准：" + (_g.get("criteria") or "由你判断")
                   + " · 进度 " + str(_g.get("rounds", 0)) + "/" + str(_g.get("max", 25))
                   + "。\n本轮继续推进：判断差距→能动手就调工具动手→用 ws_verify 验证。"
                   + "若已达成，先 ws_goal(status) 再汇报；未达成调 ws_goal(next) 进下一轮，不要提前停。")
            tail_inject = (tail_inject + _gp).strip() if tail_inject else _gp
    except Exception:
        pass
    if tail_inject:
        # 易变内容插到最后一条用户消息之前：旧 prompt 是新 prompt 的精确前缀，缓存可命中
        harness.append_volatile(messages, tail_inject)

    if body.get("voice"):
        # 语音场景：短句、先结论，第一句越快说完，TTS 越早出声
        if str(body.get("voice_len") or "short") == "detail":
            # 详细档：先结论后展开，但仍保持口语化（屏幕可看全文，语音听重点）
            voice_hint = (
                "\n\n【语音模式】用户正在用语音对话，请用口语化表达："
                "先用一两句话给出结论，再适当展开把重点讲清楚，整体控制在 400 字以内；"
                "不要使用 Markdown 列表、表格、代码块。"
            )
        else:
            voice_hint = (
                "\n\n【语音模式】用户正在用语音对话，请用口语化短句回答："
                "先用一到两句话给结论，再视需要补充要点；不要使用 Markdown 列表、表格、代码块；"
                "整体控制在 120 字以内。"
            )
        # 语音开关不改写 system 前缀（否则每次切换都 cache miss），走易变容器
        harness.append_volatile(messages, voice_hint.strip())

    request_started = time.perf_counter()
    first_content_at: float | None = None
    reasoning_notified = False
    pre_model_ms = (request_started - started) * 1000
    tool_rounds = 0
    _read_counts: dict[str, int] = {}  # 每个文件被 ws_read_file 读了几次（拦「失忆式重读」）
    nudge_count = 0  # 「只说不做」已推了几把（最多 2 次，第二次加重话）
    temp_dropped = False  # 上游 400「invalid temperature」后是否已去掉 temperature 重试过
    ctx_shrunk = False  # 上游 400「context length」后是否已裁剪早期对话重试过
    tools_requested = bool(payload.get("tools"))
    tools_warned = False
    text_proto_injected = False  # 本轮是否已因 400 切到文本工具协议
    retried_native = False  # 文本协议失败后是否已换回原生 tools 重试过
    forced_final = False  # 工具轮次用完后是否已强制终答过一轮
    continue_rounds = 0  # 输出撞 max_tokens 后的自动续写次数（Kimi Code 式断点续写）
    wrote_files = False  # 本轮是否真的改动过工作区文件（用于验证闭环）
    ran_command = False  # 改动后是否跑过命令验证
    verify_green = False  # 验证命令是否跑到绿（退出码 0）；跑红不算验证过
    ws_read_state: dict[str, float] = {}  # 读后写强制：本轮读过/写过的文件 → mtime（外部改动会被闸门拦下）
    ws_read_cache: dict[str, tuple[float, int]] = {}  # 重复读短路：文件|区间 → (mtime, 读取时的工具序号)
    tool_seq = 0  # 本轮已处理的工具结果数（短路窗口对齐 micro-compaction 的完整保留范围）
    tool_names_this_turn: list[str] = []  # 本轮工具名序列（技能自动沉淀用）
    verify_nudged = False  # 是否已经催过一次「改完要验证」
    verify_forced = False  # 「未验证就交卷」是否已强制回炉过一次（硬门只拦一次，避免死循环）
    empty_retried = False  # 空回复是否已经自动重试过
    agent_notes: list[str] = []  # 本轮关键动作（改了哪些文件/跑了什么命令），落进会话快照供「继续」接上
    agent_todo: list[dict[str, Any]] = []  # 最近一次任务清单，断点续跑时恢复
    agent_dirty = False  # 本轮是否动过文件还没验证
    tool_fail_counts: dict[str, int] = {}  # 同一工具连续失败次数（结构化重试用）
    last_failed_sig = ""  # 上一次失败的工具+参数签名，防原样重试
    empty_search_streak = 0  # 连续空搜索次数（换词乱搜熔断）
    # 「通关/自动测试」类任务：连续只读文件却不碰 ws_browser 的熔断。
    # 表现就是日志里那种「9 轮全是 ws_grep/ws_read_file、一次 ws_browser 都没有」的死循环。
    read_only_streak = 0
    want_play = bool(re.search(r"通关|自动测试|你帮我玩|帮我玩|跑通|跑一遍|验证游戏|测试.{0,12}游戏|玩.{0,8}游戏|游戏.{0,6}测试|帮我测试", last_user or "")) and not _evolver_skill
    play_nudged = False

    def _checkpoint() -> None:
        """随时落盘进度：每轮工具执行后调一次，中途断网/崩溃也能从上一轮恢复。"""
        if not conv_id or not agent_notes:
            return
        _snapshot_save(conv_id, {
            "notes": agent_notes[-40:],
            "todo": agent_todo,
            "wrote_files": wrote_files,
            "ran_command": ran_command,
            "tool_rounds": tool_rounds,
            "pending_verify": wrote_files and not ran_command,
            "last_text": (round_content or "")[-400:],
        })
    total_model_ms = 0.0
    # 实际应答的模型/运营商（降级后会变），记账时要用它而不是请求时的
    used_model = model_name
    # 首发运营商必须是「这次请求真正发去的那家」（chat_cfg）：原来一律记 active 运营商，
    # 用户选的模型挂在别家时，记账和报错都会张冠李戴。
    used_provider = str((chat_cfg or {}).get("name") or (chat_cfg or {}).get("id") or "").strip()
    if not used_provider:
        if has_image and prov:
            used_provider = str(prov.get("name") or prov.get("id") or "")
        else:
            used_provider = next(
                (
                    str(p.get("name") or p.get("id") or "")
                    for p in (cfg.get("providers") or [])
                    if str(p.get("id")) == str((cfg.get("active") or {}).get("provider") or "")
                ),
                "",
            )
    # 报错时要能说清「失败的是哪家哪个模型」，以及是不是已经悄悄降级过
    _first_model = model_name
    _first_provider = used_provider
    _did_failover = False
    usage_total = {"prompt": 0, "completion": 0, "cached": 0}
    usage_rounds = 0
    usage_logged = False

    def _log_usage_now() -> None:
        """把已消耗的 token 记账：错误/断开路径钱也花了，照样要记。"""
        nonlocal usage_logged
        if usage_logged or not (usage_total["prompt"] or usage_total["completion"]):
            return
        usage_logged = True
        try:
            cost, _src = estimate_cost(cfg, used_model, usage_total["prompt"], usage_total["completion"], usage_total["cached"])
            _log_usage(
                {
                    "ts": time.time(),
                    "provider": used_provider,
                    "model": used_model,
                    "prompt": usage_total["prompt"],
                    "completion": usage_total["completion"],
                    "cached": usage_total["cached"],
                    "cost": cost,
                    "rounds": usage_rounds,
                    "conv_id": str(body.get("conv_id") or ""),
                }
            )
        except Exception as exc:  # noqa: BLE001
            print(f"[usage] 记账失败: {exc}", flush=True)

    tried = {str((cfg.get("active") or {}).get("provider") or ""), pid}  # 首发用的运营商也在内，别降级回它
    failovers: list[dict[str, Any]] = [
        p for p in (cfg.get("providers") or [])
        if str(p.get("id")) not in tried and (p.get("models") or [])
    ]
    cur_root = root
    cur_headers = auth_headers(chat_cfg)
    _loop_fixes = 0  # 死循环纠偏次数（最多 2 次，之后直接收尾）
    _tool_loop = loopguard.ToolLoopGuard(limit=3)  # 同一工具同样参数连续 3 次 → 判卡死
    # 主循环硬上限：防「换参数循环读」——模型被读文件拦截后改用 ws_run_command 分段读同一文件，
    # 每次区间参数不同导致工具签名检测失效，可在 while True 里无限跑。这里封顶，到点强制收尾。
    _MAX_TOOL_ROUNDS = 40
    _tool_rounds = 0
    try:
        client = http_client()
        while True:  # 工具调用会触发多轮请求：模型要工具 → 执行 → 结果回投 → 续答
            if cancel is not None and cancel.is_set():
                yield {"status": "stopped", "summary": "已停止"}
                return
            if _tool_rounds >= _MAX_TOOL_ROUNDS:
                print(f"[循环] 工具轮数达到硬上限 {_MAX_TOOL_ROUNDS}，强制收尾", flush=True)
                yield {
                    "status": "done",
                    "summary": f"已达 {_MAX_TOOL_ROUNDS} 轮工具调用上限，自动停止以避免死循环",
                    "delta": "\n\n[系统] 本轮工具调用次数已达上限，已自动停止。请基于已有信息继续，或把任务拆成更小的步骤重试。",
                }
                return
            _shrink_tool_history(payload["messages"], budget)  # 长循环上下文保护
            res = None
            chosen: dict[str, Any] | None = None
            last_status = 0
            last_detail = ""
            for attempt in attempts:
                try:
                    # Prompt 缓存：只对「确实支持显式 cache_control 的端点」打断点，
                    # 且在副本上操作——绝不动原始 messages（后面的文本协议降级会 += 字符串）。
                    # OpenAI 兼容端点（DeepSeek/Kimi/智谱/讯飞/中转）靠服务端自动缓存稳定前缀，
                    #这里原样发送，零开销、零行为变化。
                    send_payload = attempt
                    if promptcache.use_explicit_cache(str(chat_cfg.get("base_url") or root), model_name):
                        send_payload = copy.deepcopy(attempt)
                        _ci = promptcache.apply_cache_control(send_payload.get("messages") or [], send_payload.get("tools"))
                        if _ci.get("applied"):
                            print(f"[缓存] 已打 {_ci['breakpoints']} 个 cache_control 断点（system {_ci['system_chars']} 字符）", flush=True)
                    req = client.build_request(
                        "POST",
                        f"{cur_root}/chat/completions",
                        json=send_payload,
                        headers=cur_headers,
                        timeout=TIMEOUT,
                    )
                    res = await client.send(req, stream=True)
                except httpx.HTTPError as exc:
                    last_status = 0
                    last_detail = f"{type(exc).__name__}: {exc}"[:600]
                    res = None
                    break  # 连不上主运营商，直接进入降级判断
                if res.status_code < 400:
                    chosen = attempt
                    break
                last_status = res.status_code
                last_detail = (await res.aread()).decode("utf-8", "ignore")[:600]
                print(f"[chat] 尝试失败 HTTP {res.status_code}：{last_detail[:220]}", flush=True)
                await res.aclose()
                res = None
            if res is None:
                # 上下文超长（AutoClaw 的 compaction 思路的兜底）：压缩后仍超窗时，
                # 保系统提示/前情摘要，按「用户消息边界」只留最近 3 轮，重试一次
                if (
                    last_status == 400
                    and not ctx_shrunk
                    and re.search(r"context|上下文|超长|太长|maximum", (last_detail or ""), re.I)
                ):
                    ctx_shrunk = True
                    msgs = payload["messages"]
                    sys_n = 0
                    for m in msgs:
                        if m.get("role") == "system":
                            sys_n += 1
                        else:
                            break
                    tail = msgs[sys_n:]
                    uidx = [i for i, m in enumerate(tail) if m.get("role") == "user"]
                    cut = uidx[-3] if len(uidx) >= 3 else 0
                    if cut > 0:
                        payload["messages"] = msgs[:sys_n] + tail[cut:]
                        print(f"[chat] 上下文超长，已裁到最近 {len(tail) - cut} 条消息重试", flush=True)
                        yield {"status": "retry_ctx"}
                        continue
                    # 工具字段被上游拒绝 → 去掉 tools 重试时，必须同时切到文本工具协议：
                # 否则模型这一轮没有任何工具通道，只能用文字说「不支持工具」；能力记忆下一轮才生效，
                # 用户看到的就是「换个模型就好了」的玄学现象。
                if (
                    last_status == 400
                    and re.search(r"tools?|function[_ ]?call|工具|不支持|unsupported|invalid_request", (last_detail or ""), re.I)
                    and tools_requested
                    and "tools" in payload
                    and not text_proto_injected
                ):
                    text_proto_injected = True
                    payload.pop("tools", None)
                    # 清掉所有尝试变体里的 tools，否则下一轮 attempt 又带 tools 撞同一个 400
                    attempts = [{k: v for k, v in a.items() if k != "tools"} for a in attempts]
                    _seen_att: list[Any] = []
                    for _a in attempts:
                        if _a not in _seen_att:
                            _seen_att.append(_a)
                    attempts = _seen_att
                    if payload.get("messages") and payload["messages"][0].get("role") == "system":
                        payload["messages"][0]["content"] += _text_tool_spec
                        print("[工具] 上游拒绝 tools，本轮已切文本工具协议（不空跑）", flush=True)
                    yield {"status": "tools_unsupported", "model": used_model}
                    continue
            # 采样参数被上游拒绝（如 Kimi K2 思考系锁死 temperature=1，带 0.3 直接 400）：
                # 去掉 temperature 用上游默认值原样重发一轮，不换运营商。
                if (
                    last_status == 400
                    and not temp_dropped
                    and "temperature" in (last_detail or "").lower()
                    and "temperature" in payload
                ):
                    temp_dropped = True
                    payload.pop("temperature", None)
                    # attempts 里除 [0]（就是 payload 本体）外都是预构建的副本，也一并清掉，
                    # 否则去掉思考字段/工具字段的变体重试时还会带着 temperature 再 400 一轮
                    attempts = [{k: v for k, v in a.items() if k != "temperature"} for a in attempts]
                    print("[chat] 上游拒绝 temperature，已去掉并重试", flush=True)
                    yield {"status": "retry_temp"}
                    continue
                # 主运营商失败：网络不通 / 401/403（Key 问题）/ 429 / 5xx 时自动换下一家
                # 带图消息不能随机降级到别的运营商：那家的模型未必能看图，且降级会
                # 把 message 里的 image_url 发给纯文本模型，用户只会看到「我看不到图片」。
                # 402（quota_exceeded）也切备用：中转上游间歇性额度耗尽时，换一家往往就能继续跑
                can_failover = not has_image and (last_status == 0 or last_status in (401, 402, 403, 429) or last_status >= 500)
                cand = None
                fb_model = ""
                if can_failover:
                    while failovers:
                        cand = failovers.pop(0)
                        fb_model = _pick_failover_model(cand, want=model_name)
                        if fb_model:
                            break
                        cand = None
                if cand is None or not fb_model:
                    # 报错必须点名「实际失败的是哪家哪个模型」：降级后失败的是备用运营商，
                    # 只说「这个 Key 额度不够」会让用户以为自己选的那个模型没额度。
                    _who = f"{used_provider or '未知运营商'} / {used_model}"
                    _fb_note = ""
                    if _did_failover:
                        _fb_note = (
                            f"注意：本次已从你选的「{_first_provider} / {_first_model}」自动降级到「{_who}」，"
                            "报错来自降级后的这家，不是你选的那个模型。"
                        )
                    if has_image:
                        if last_status == 402:
                            err = f"视觉模型额度已用尽（{_who}），请在「设置 → 模型」里换个视觉模型。{_fb_note}"
                        elif last_status == 404:
                            err = f"视觉模型 {used_model} 在对应运营商不可用（{_who}），请在「设置 → 模型」里换个视觉模型"
                        elif last_status in (401, 403):
                            err = f"视觉模型所属运营商的密钥无效或无权访问（{_who}），请检查运营商配置"
                        elif last_status == 0:
                            err = f"连不上视觉模型所属运营商（{_who}），请检查网络或 Base URL"
                        else:
                            err = f"视觉模型调用失败（上游 {last_status}，{_who}）"
                    else:
                        if last_status == 402:
                            err = (
                                f"模型额度不足（402 quota_exceeded）：失败的是 {_who}。{_fb_note}"
                                "这个 Key 所属账户/套餐的额度或权限不够。"
                                "自查：①网页版余额 ≠ 开放平台 API 余额，确认 Key 和余额是同一个账户；"
                                "②kimi-k2.7-code 这类模型可能需要单独套餐/权限；"
                                "③用中转的话，多半是中转上游额度间歇性耗尽——重试一次或换个模型往往就能继续。"
                            )
                        else:
                            err = f"网络错误：{last_detail.split(':')[0]}" if last_status == 0 else f"上游返回 {last_status}"
                            err = f"{err}（{_who}）" + (f" {_fb_note}" if _fb_note else "")
                    yield {"error": err, "detail": last_detail}
                    return
                try:
                    cur_root = api_root(cand)
                    cur_headers = auth_headers(cand)
                except ValueError as exc:
                    yield {"error": f"降级失败：{exc}", "detail": last_detail}
                    return
                used_model, used_provider = fb_model, str(cand.get("name") or cand.get("id") or "")
                _did_failover = True
                # 能力记忆必须按「实际发请求的运营商」记：原来 pid 还是主运营商的，
                # 切到备用后 tools 成功/失败都记到主运营商名下，缓存永远是错的。
                pid = str(cand.get("id") or cand.get("name") or "")
                yield {"status": "failover", "model": fb_model, "provider": cand.get("name") or cand.get("id")}
                # 换运营商后先按「带工具」试一次，不支持再退回纯对话——不要一上来就把改码能力丢掉
                base2 = {k: v for k, v in payload.items() if k not in think_params}
                base2["model"] = fb_model
                if "tools" in base2:
                    no_tools2 = {k: v for k, v in base2.items() if k != "tools"}
                    attempts = [base2, no_tools2]
                    payload = base2
                else:
                    attempts = [base2]
                    payload = base2
                continue
            # 工具被上游 400 掉、静默降级成纯对话，是「导入了模型却改不了代码」的头号原因：
            # 明确告诉用户，别让他以为是模型笨
            if tools_requested and chosen is not None and "tools" not in chosen and not tools_warned:
                tools_warned = True
                # no_tools 变体成功是最常见的「上游拒绝 tools」路径。必须在这里也做两件事：
                # ① 本轮注入文本协议，否则模型这一轮没有工具通道，只会说「不支持工具」；
                # ② 记能力记忆，下一轮直接走文本协议，不再白挨一次 400。
                if not text_proto_injected and payload.get("messages") and payload["messages"][0].get("role") == "system":
                    text_proto_injected = True
                    payload["messages"][0]["content"] += _text_tool_spec
                    print("[工具] no_tools 变体成功，本轮已切文本工具协议", flush=True)
                if pid:
                    _caps_save(cfg, pid, used_model, tools=False)
                print(f"[工具] 上游不接受 tools 字段，已降级为文本工具协议（model={used_model}）", flush=True)
                yield {"status": "tools_unsupported", "model": used_model}
            elif tools_requested and chosen is not None and pid:
                _caps_save(cfg, pid, model_name, tools=True)
            round_started = time.perf_counter()
            round_content = ""
            round_usage: dict[str, int] | None = None
            tool_slots: dict[int, dict[str, str]] = {}
            finish_reason = ""
            # 伪工具调用拦截：弱模型/无 tools 通道时，模型会把 ws_write_file<arg_key>… 写进正文。
            # 小窗口扣留正文尾巴（标记可能跨块到达），识别到标记就整段吞掉，轮末还原成真实工具调用执行
            fake_hold = ""
            fake_swallow = ""
            in_fake = False
            prep_chars = 0  # 工具参数已生成的字符数（长写入的进度反馈）
            prep_last = 0.0
            prep_start = 0.0  # 本段参数开始生成的时间（算生成速度）
            prep_path = ""  # 已解析出的目标路径（路径通常先于 content 到达，缓存住）
            loop_hit: dict[str, Any] | None = None  # 本轮检测到的复读（退化输出）
            _loop_scan_at = 0  # 上次做复读检测时的正文长度（每 ~120 字扫一次，别每块都扫）
            reason_acc = ""  # 思考链累积（只用于复读检测，不参与回投）
            _reason_scan_at = 0
            try:
                async for line in res.aiter_lines():
                    if cancel is not None and cancel.is_set():
                        yield {"status": "stopped", "summary": "已停止"}
                        return
                    if not line or not line.startswith("data:"):
                        continue
                    data = line[5:].strip()
                    if not data:
                        continue
                    if data == "[DONE]":
                        break
                    try:
                        obj = json.loads(data)
                    except Exception:
                        continue
                    if isinstance(obj, dict) and obj.get("error"):
                        # 文本协议都失败，说明「这个模型不支持 tools」的旧结论可能是错的：
                        # 清掉记忆，下一条消息重新试原生通道，别把用户永久锁在次优路径上。
                        if text_tools and pid:
                            _caps_clear(cfg, pid, model_name)
                            print("[caps] 文本协议失败，已清除能力记忆", flush=True)
                            if not retried_native:
                                retried_native = True
                                # 立刻换回原生 tools 重试一轮：文本协议失败可能说明旧结论错了，
                                # 不该让用户等到下一条消息才恢复。
                                _msgs = [dict(m) for m in messages]
                                _msgs[0] = {**_msgs[0], "content": _msgs[0].get("content", "").replace(_text_tool_spec, "")}
                                payload["messages"] = _msgs
                                payload["tools"] = spec
                                attempts = [payload]
                                yield {"status": "retry_native_tools"}
                                continue
                        yield {"error": str(obj.get("error"))[:300]}
                        return
                    delta = ((obj.get("choices") or [{}])[0].get("delta") or {})
                    if isinstance(obj.get("usage"), dict):
                        round_usage = _usage_of(obj) or round_usage
                    reason_piece = delta.get("reasoning_content") or delta.get("reasoning") or ""
                    if reason_piece:
                        if not reasoning_notified:
                            reasoning_notified = True
                            yield {"status": "reasoning"}
                        yield {"reasoning": reason_piece}
                        # 思考链也会退化复读（截图里那种「反复念叨同一句」就常发生在思考里），
                        # 它同样烧 token、同样让界面一直刷，所以一并兜住
                        if len(reason_acc) < 12000:
                            reason_acc += reason_piece
                        if len(reason_acc) - _reason_scan_at >= 300:
                            _reason_scan_at = len(reason_acc)
                            _rl = loopguard.detect(reason_acc)
                            if _rl:
                                loop_hit = dict(_rl, kind="reasoning")
                                print(
                                    f"[循环] 思考链重复（×{_rl['count']}，「{_rl['unit'][:24]}…」），已截断",
                                    flush=True,
                                )
                                break
                    piece = delta.get("content") or ""
                    if piece:
                        now = time.perf_counter()
                        if first_content_at is None:
                            first_content_at = now
                            print(
                                f"[chat timing] first_content={round((now - started) * 1000, 1)}ms "
                                f"plan={round(planning_ms, 1)}ms search={round(search_ms, 1)}ms "
                                f"pre_model={round(pre_model_ms, 1)}ms "
                                f"model_ttft={round((now - request_started) * 1000, 1)}ms",
                                flush=True,
                            )
                        fake_hold += piece
                        if in_fake:
                            # 已进入伪调用区：全部吞掉，不进正文
                            fake_swallow += fake_hold
                            fake_hold = ""
                        else:
                            m = _FAKE_CALL_RE.search(fake_hold)
                            if m:
                                in_fake = True
                                fake_swallow = fake_hold[m.start():]
                                emit = fake_hold[: m.start()]
                                fake_hold = ""
                                if emit:
                                    round_content += emit
                                    yield {"delta": emit}
                            elif len(fake_hold) > _FAKE_HOLD:
                                emit, fake_hold = fake_hold[:-_FAKE_HOLD], fake_hold[-_FAKE_HOLD:]
                                round_content += emit
                                yield {"delta": emit}
                        # 死循环兜底：模型退化复读时立刻截断，不再白烧 token 和用户时间
                        if piece and len(round_content) - _loop_scan_at >= 120:
                            _loop_scan_at = len(round_content)
                            _lp = loopguard.detect(round_content)
                            if _lp:
                                loop_hit = _lp
                                print(
                                    f"[循环] 检测到重复输出（{_lp['kind']} ×{_lp['count']}，"
                                    f"「{_lp['unit'][:30]}…」），已截断本轮流式",
                                    flush=True,
                                )
                                break
                    for part in delta.get("tool_calls") or []:
                        try:
                            slot_idx = int(part.get("index") or 0)
                        except (TypeError, ValueError):
                            slot_idx = 0
                        slot = tool_slots.setdefault(slot_idx, {"id": "", "name": "", "arguments": ""})
                        if part.get("id"):
                            slot["id"] = part["id"]
                        fn = part.get("function") or {}
                        if fn.get("name"):
                            slot["name"] += fn["name"]
                        if fn.get("arguments"):
                            slot["arguments"] += fn["arguments"]
                            # 长写入的进度反馈：参数（文件内容）生成期间持续上报，
                            # 界面边收边滚动预览「文件正在长出来」，不再像卡死
                            prep_chars += len(fn["arguments"])
                            now_p = time.perf_counter()
                            if not prep_start:
                                prep_start = now_p
                            is_write = slot["name"] in _PREVIEW_ARG_KEYS
                            # 写文件参数刷新快一点（0.4s），普通工具 1s 足够
                            if now_p - prep_last > (0.4 if is_write else 1.0):
                                prep_last = now_p
                                ev: dict[str, Any] = {"status": "tool_prep", "name": slot["name"], "chars": prep_chars}
                                if is_write:
                                    prog = _arg_write_progress(slot["name"], slot["arguments"])
                                    if prog.get("path"):
                                        prep_path = str(prog["path"])
                                    if prep_path:
                                        prog["path"] = prep_path
                                    if prog:
                                        ev.update(prog)
                                        ev["cps"] = int(prep_chars / max(0.3, now_p - prep_start))
                                yield ev
                    fr = (obj.get("choices") or [{}])[0].get("finish_reason")
                    if fr:
                        finish_reason = str(fr)
            finally:
                await res.aclose()
            total_model_ms += (time.perf_counter() - round_started) * 1000
            _tool_rounds += 1  # 主循环硬计数（含无工具轮，统一封顶）
            if round_usage:  # 多轮工具调用时每一轮都各自计费，累加
                for _k in ("prompt", "completion", "cached"):
                    usage_total[_k] += int(round_usage.get(_k, 0))
                usage_rounds += 1

            # 流末：扣留的尾巴不含伪调用标记就放出（每轮结尾的最后几十个字在这里补齐）
            if fake_hold and not in_fake:
                round_content += fake_hold
                yield {"delta": fake_hold}
            fake_hold = ""
            if loop_hit:
                # 退化复读：先裁剪重复段（前端整段替换，不让用户看到几十遍复读）
                trimmed = loopguard.trim_tail(round_content, loop_hit["unit"], loop_hit["count"])
                round_content = trimmed
                yield {"status": "loop", "reset": True, "text": trimmed}
                if not tool_slots:
                    if _loop_fixes < 2:
                        _loop_fixes += 1
                        if trimmed:
                            payload["messages"].append({"role": "assistant", "content": trimmed})
                        payload["messages"].append(
                            {
                                "role": "user",
                                "content": loopguard.loop_nudge(loop_hit["unit"], loop_hit["kind"]),
                            }
                        )
                        # 用同一组采样参数重试很容易又掉进同一个复读坑：稍微提一点温度换条路。
                        # 只动本次请求的 payload，不改用户配置。
                        if isinstance(payload.get("temperature"), (int, float)):
                            payload["temperature"] = round(min(1.0, float(payload["temperature"]) + 0.15), 2)
                        print(
                            f"[循环] 第 {_loop_fixes} 次纠偏：重复段已裁剪，要求直接动手"
                            f"（temp={payload.get('temperature')}）",
                            flush=True,
                        )
                        continue
                    # 纠偏两次还在复读 → 收尾，别让用户干等，也别继续烧 token
                    print("[循环] 纠偏次数用完，直接收尾", flush=True)
                    break
                # 有工具调用就正常执行（复读只裁正文，不丢这一步的实际动作）
            if finish_reason == "length":
                print("[chat] 输出达到 max_tokens 上限，本轮内容/工具参数可能被截断", flush=True)
            if in_fake and not tool_slots:
                # 文本协议 / DSML → 原生通道的桥：把吞掉的伪调用还原成真实工具调用，
                # 走下面同一套执行路径（确认卡 / 权限 / 结果回投全部生效）。
                # DSML 一个块可能并行多个 invoke，这里逐个塞进 slot。
                salvaged = _parse_fake_call(fake_swallow)
                if salvaged:
                    tool_slots = {
                        i: {"id": "", "name": nm, "arguments": json.dumps(ar, ensure_ascii=False)}
                        for i, (nm, ar) in enumerate(salvaged)
                    }
                    print(f"[工具] 正文伪调用已还原执行：{', '.join(nm for nm, _ in salvaged)}", flush=True)
                else:
                    print(f"[工具] 吞掉一段无法还原的伪调用文本（{len(fake_swallow)} 字）：{fake_swallow[:260]!r}", flush=True)
            in_fake = False
            fake_swallow = ""

            if not tool_slots and not round_content.strip() and not finish_reason == "length" and not empty_retried:
                # 空回复重试：有些上游（尤其带 reasoning 的）偶尔只吐思考不吐正文也不发工具，
                # 直接重发一次通常就好；只重试一次，避免死循环。
                empty_retried = True
                payload["messages"].append(
                    {"role": "user", "content": "（系统提示：上一条回复是空的。请直接开始执行：需要就用工具，不需要就给完整回答。）"}
                )
                print("[chat] 空回复，已自动重试一次", flush=True)
                yield {"status": "retry_empty"}
                continue

            if finish_reason == "length" and not tool_slots and continue_rounds < 4:
                # 断点续写（Kimi Code 式）：输出撞上限不戛然而止，把已输出部分回投，让模型接着写。
                # 即使 round_content 为空（只吐了思考就撞上限）也要续，否则任务无声中断。
                continue_rounds += 1
                if round_content:
                    payload["messages"].append({"role": "assistant", "content": round_content})
                payload["messages"].append(
                    {
                        "role": "user",
                        "content": "（系统提示：上一条输出达到长度上限被截断。请从断点处继续输出剩余内容，不要重复已输出的部分，不要加任何解释或寒暄。）",
                    }
                )
                yield {"status": "continue"}
                continue

            # P0：工具参数被 max_tokens 截断的恢复（大工程整写文件的头号杀手）。
            # 长文件 ws_write_file 的 content 如果生成到一半撞上限，arguments 就是半截 JSON，
            # 直接执行会写坏文件。这里在落盘前拦一道：参数解析失败就把已生成的部分回投，
            # 让模型接着写剩余参数，而不是拿残缺 JSON 去执行。
            if finish_reason == "length" and tool_slots and continue_rounds < 4:
                broken = False
                for s in tool_slots.values():
                    a = (s.get("arguments") or "").strip()
                    if not a:
                        continue
                    try:
                        parsed = json.loads(a)
                        # 解析成功但 content 疑被腰斩（非闭合字符串也能解析成空？这里只认真 JSON）
                        if not isinstance(parsed, dict):
                            broken = True
                    except Exception:
                        broken = True
                        break
                if broken:
                    continue_rounds += 1
                    # assistant 回投用合法空参数（严格 API 不接受残缺 JSON），
                    # 断点信息放在 user 提示里让模型知道写到哪。
                    partial_names = ", ".join(s.get("name", "?") for s in tool_slots.values())
                    # 取已生成参数尾部一段做断点线索，别把整段塞进提示又超窗
                    first_args = ""
                    for s in tool_slots.values():
                        first_args = (s.get("arguments") or "")[-600:]
                        break
                    # 不回投残缺的 tool_calls（严格 API 要求每个 tool_call 都有对应结果），
                    # 只回投正文 + 说明，让模型下次用分段编辑重做这件事。
                    if round_content:
                        payload["messages"].append({"role": "assistant", "content": round_content})
                    payload["messages"].append({
                        "role": "user",
                        "content": (
                            f"（系统提示：刚才准备调用的工具（{partial_names}）参数太长，写到一半被长度上限截断了，"
                            f"因此没有执行。已生成的参数尾部片段：\n{first_args}\n"
                            "请改用 ws_edit_file 分多次提交小的改动片段，每次只改一处；"
                            "新建大文件就先写前半部分、再用 ws_edit_file 追加后续内容。"
                            "不要整文件重写（一定会被截断），从上面已完成的工作继续。）"
                        ),
                    })
                    print("[chat] 工具参数被截断，已回投让模型续写（改用分段编辑）", flush=True)
                    yield {"status": "continue"}
                    tool_slots = {}
                    continue

            if tool_slots:
                tool_rounds += 1
                # 本轮 assistant 消息（可能带部分正文 + tool_calls）原样回投进上下文
                payload["messages"].append(
                    {
                        "role": "assistant",
                        "content": round_content or None,
                        "tool_calls": [
                            {
                                "id": s["id"] or f"call_{i}",
                                "type": "function",
                                "function": {"name": s["name"], "arguments": s["arguments"] or "{}"},
                            }
                            for i, s in sorted(tool_slots.items())
                        ],
                    }
                )
                # 工具复读兜底：同一工具 + 完全相同的参数连续 3 次 → 判定卡死（写失败反复重试 /
                # 同一条命令反复跑同一结果）。不再执行，直接把「你卡住了」告诉模型。
                _sig = "|".join(
                    f"{s['name']}:{hashlib.md5((s['arguments'] or '').encode()).hexdigest()}"
                    for _, s in sorted(tool_slots.items())
                )
                if _tool_loop.feed("+".join(s["name"] for _, s in sorted(tool_slots.items())), _sig):
                    print("[循环] 检测到同一工具调用连续重复，已拦截本轮", flush=True)
                    _tool_loop.reset()
                    for i, s in sorted(tool_slots.items()):
                        payload["messages"].append(
                            {
                                "role": "tool",
                                "tool_call_id": s["id"] or f"call_{i}",
                                "content": json.dumps(
                                    {
                                        "ok": False,
                                        "summary": "重复调用已拦截",
                                        "for_model": (
                                            f"你连续 3 次用完全相同的参数调用了 {s['name']}，结果不会变。"
                                            "这条路已经走不通了：换个做法（改参数、换工具、或读报错定位真因），"
                                            "或者直接告诉用户卡在哪一步、需要什么信息。不要再重复同一个调用。"
                                        ),
                                    },
                                    ensure_ascii=False,
                                ),
                            }
                        )
                    yield {"status": "tool_loop"}
                    continue
                agent_par: dict[int, dict[str, Any]] | None = None  # 同轮并行子代理的预算结果
                # 同轮多个只读工具并行执行（Claude Code 的 parallel tool calls 同款）：
                # 读不同文件/多处搜索互不依赖，asyncio.gather 一起跑，省掉一轮轮串行等待
                ro_par: dict[int, dict[str, Any]] = {}
                _RO_PAR = ("ws_read_file", "ws_list_dir", "ws_grep", "ws_glob", "ws_task_output")
                ro_slots = [(ri, s) for ri, s in sorted(tool_slots.items()) if s["name"] in _RO_PAR]
                if len(ro_slots) > 1:
                    async def _one_ro(ri: int, s: dict[str, str]):
                        try:
                            a = json.loads(s["arguments"]) if s["arguments"].strip() else {}
                        except Exception:
                            a = {}
                        return ri, await _run_tool_timed(cfg, s["name"], a if isinstance(a, dict) else {}, body)
                    for ri, r in await asyncio.gather(*(_one_ro(ri, s) for ri, s in ro_slots)):
                        ro_par[ri] = r
                    print(f"[工具] 并行执行 {len(ro_slots)} 个只读调用", flush=True)
                for i, slot in sorted(tool_slots.items()):
                    name = slot["name"] or "unknown"
                    # 同轮多个子代理并行执行（Kimi Code 的并行 Agent）：调研/改写互不依赖，一起跑
                    if name == "ws_agent" and agent_par is None:
                        agent_par = {}
                        agent_slots = [(ai, s) for ai, s in sorted(tool_slots.items()) if s["name"] == "ws_agent"]
                        if len(agent_slots) > 1:
                            async def _one_agent(ai: int, s: dict[str, str]):
                                try:
                                    a = json.loads(s["arguments"]) if s["arguments"].strip() else {}
                                except Exception:
                                    a = {}
                                return ai, await _run_tool_timed(cfg, "ws_agent", a if isinstance(a, dict) else {}, body)
                            for ai, r in await asyncio.gather(*(_one_agent(ai, s) for ai, s in agent_slots)):
                                agent_par[ai] = r
                    # MCP 工具名 mcp__服务器__工具 太长，界面上显示成 服务器 › 工具
                    mcp_label = name[5:].replace("__", " › ", 1) if name.startswith("mcp__") else ""
                    try:
                        args = json.loads(slot["arguments"]) if slot["arguments"].strip() else {}
                    except Exception:
                        args = {}
                    if not isinstance(args, dict):
                        args = {}
                    tool_seq += 1
                    tool_names_this_turn.append(name)  # 技能自动沉淀：记录本轮工具序列
                    # 重复读短路：同轮同文件同区间、未变化 → 占位结果，不重发文件内容
                    _rd_stub = (
                        _ws_read_shortcircuit(_ws_get(str(body.get("ws_id") or "")), args, ws_read_cache, tool_seq)
                        if name == "ws_read_file" and i not in ro_par
                        else None
                    )
                    yield {
                        "tool": {
                            "name": name,
                            "label": mcp_label,
                            "status": "running",
                            "detail": json.dumps(args, ensure_ascii=False)[:120],
                        }
                    }
                    if agent_par is not None and i in agent_par:
                        result = agent_par[i]  # 并行子代理已算好
                    elif i in ro_par:
                        result = ro_par[i]  # 并行只读调用已算好
                    elif _rd_stub is not None:
                        result = _rd_stub  # 重复读短路：内容就是上文那份
                    elif name in ("ws_write_file", "ws_edit_file"):
                        # 写操作确认卡：先弹卡等用户批准，批准了才真正执行（人在环）
                        wsrow = _ws_get(str(body.get("ws_id") or ""))
                        rel_arg = str(args.get("path") or "")
                        if name == "ws_write_file":
                            content_arg = args.get("content")
                            arg_err = "" if rel_arg and isinstance(content_arg, str) else "ws_write_file 需要 path（相对路径）和 content（完整新内容）两个参数。"
                            # 追加写：确认卡和 diff 都按「已有内容 + 本次片段」算，用户看到的是真实落盘结果
                            if not arg_err and args.get("append") and wsrow:
                                content_arg, _app_err = _ws_append_content(wsrow, rel_arg, content_arg)  # type: ignore[arg-type]
                                if _app_err:
                                    arg_err = _app_err
                        else:
                            # 编辑：先按 edits 试算出改后的完整内容（old 找不到/有歧义在这里就报错，不弹卡）
                            content_arg, arg_err, rel_arg2 = _ws_apply_edits(wsrow, args) if wsrow else (None, "没有工作区", rel_arg)
                            rel_arg = rel_arg or rel_arg2
                        # 读后写闸门：没读过 / 读后被外部改动的已有文件，不弹卡直接拦（改了也白改）
                        _gate_msg = (
                            _ws_read_gate(wsrow, rel_arg, ws_read_state)
                            # 追加写是纯新增，不存在「凭记忆盲改」的风险，不拦
                            if (wsrow and not arg_err and isinstance(content_arg, str) and not args.get("append"))
                            else ""
                        )
                        if not wsrow:
                            result = {"summary": "没有工作区", "for_model": "当前会话没有绑定工作区，写入中止。请告诉用户：点输入栏的「工作区」按钮，选择或新建一个工作区（从已开放的文件夹里挑），然后再试。"}
                        elif arg_err or not isinstance(content_arg, str):
                            result = {"summary": "参数不全" if name == "ws_write_file" else "编辑未生效", "for_model": arg_err, "ok": False}
                        elif _gate_msg:
                            result = {"summary": "先读再改", "for_model": _gate_msg, "label": "工作区 › 编辑 " + rel_arg, "ok": False}
                        else:
                            exists, old_size = _ws_file_stat(wsrow, rel_arg)
                            # 权限规则（allow/ask/deny，首条命中生效）优先于三档默认
                            rule = _ws_rule_action(wsrow, name, rel_arg)
                            perm = _ws_perm(wsrow)
                            need_confirm = perm == "ask" or (perm == "auto" and exists)
                            if rule == "allow":
                                need_confirm = False
                            elif rule == "ask":
                                need_confirm = True
                            if rule == "deny":
                                result = {"summary": "规则拒绝", "for_model": f"权限规则拒绝了这次写入（{rel_arg}）。不要重试；如实告诉用户是规则拦截，请到工作区设置里调整规则。", "ok": False}
                            elif need_confirm:
                                print(f"[工具] ws_write_file 弹确认卡：{rel_arg}（工作区 {wsrow['name']}，权限 {perm}）", flush=True)
                                cid = uuid.uuid4().hex[:12]
                                ev = asyncio.Event()
                                _pending_confirm = {"ev": ev, "ok": False}
                                _PENDING_CONFIRMS[cid] = _pending_confirm
                                # 落盘前改动预览：批准前就看到红绿 diff，不再只对着一大段新文本猜
                                _pv = _ws_preview_diff(wsrow, rel_arg, content_arg)
                                _card: dict[str, Any] = {
                                    "id": cid,
                                    "conv_id": conv_id,  # 与选择卡一致：按对话隔离
                                    "ws": wsrow["name"],
                                    "path": rel_arg,
                                    "exists": exists,
                                    "old_size": old_size,
                                    "chars": len(content_arg),
                                    "preview": str(content_arg)[:1500],
                                }
                                if _pv:
                                    _card["diff"] = _pv
                                yield {"confirm": _card}
                                approved = False
                                try:
                                    await asyncio.wait_for(ev.wait(), timeout=300)
                                    approved = bool(_pending_confirm.get("ok"))
                                except asyncio.TimeoutError:
                                    approved = False
                                _PENDING_CONFIRMS.pop(cid, None)
                                if not approved:
                                    result = {"summary": "用户未批准写入", "for_model": "用户拒绝（或超时未确认）了这次文件写入。不要重复尝试同样的写入；先问清楚用户想怎么改。", "ok": False}
                                else:
                                    result = await _run_tool_timed(cfg, name, args, body)
                            else:
                                # 权限放行（自动审核的新建文件 / 完全访问）：直接落盘，工具内部的越界检查照常生效
                                print(f"[工具] ws_write_file 权限放行（{perm}）：{rel_arg}", flush=True)
                                result = await _run_tool_timed(cfg, name, args, body)
                                if perm == "auto":
                                    result["for_model"] = (result.get("for_model") or "") + "\n（自动审核模式：新建文件已直接写入；之后覆盖已有文件仍会先请用户确认。）"
                    elif name == "ws_replace_in_files":
                        # 跨文件批量替换：先 dry-run 扫描出命中清单，一张汇总确认卡统揽；批准后重新扫描落盘
                        wsrow_r = _ws_get(str(body.get("ws_id") or ""))
                        if not wsrow_r:
                            result = {"summary": "没有工作区", "for_model": "当前会话没有绑定工作区，批量替换中止。请告诉用户先绑定工作区。", "ok": False}
                        else:
                            files_r, total_r, err_r = _ws_replace_scan(wsrow_r, args)
                            if err_r:
                                result = {"summary": "参数无效", "for_model": err_r, "label": "工作区 › 批量替换", "ok": False}
                            elif not files_r:
                                result = {"summary": "没有匹配", "for_model": "工作区里没有找到要替换的内容（0 处命中）。请确认 pattern 是否正确（默认按字面量查找，正则需传 regex=true）。", "label": "工作区 › 批量替换", "ok": False}
                            else:
                                rule_r = _ws_rule_action(wsrow_r, name, str(args.get("pattern") or "")[:200])
                                perm_r = _ws_perm(wsrow_r)
                                # 批量替换改的全是已有文件：ask/auto 都要确认，只有 full 或规则 allow 直写
                                need_r = perm_r != "full"
                                if rule_r == "allow":
                                    need_r = False
                                elif rule_r == "ask":
                                    need_r = True
                                if rule_r == "deny":
                                    result = {"summary": "规则拒绝", "for_model": "权限规则拒绝了这次批量替换。不要重试；如实告诉用户是规则拦截，请到工作区设置里调整规则。", "ok": False}
                                elif need_r:
                                    pv_lines = [f"{f['rel']}（{f['count']} 处）" for f in files_r[:60]]
                                    if len(files_r) > 60:
                                        pv_lines.append(f"… 另有 {len(files_r) - 60} 个文件")
                                    pat_r = str(args.get("pattern") or "")
                                    print(f"[工具] ws_replace_in_files 弹确认卡：{pat_r[:40]} → {len(files_r)} 个文件 {total_r} 处（权限 {perm_r}）", flush=True)
                                    cid = uuid.uuid4().hex[:12]
                                    ev = asyncio.Event()
                                    _pending_confirm = {"ev": ev, "ok": False}
                                    _PENDING_CONFIRMS[cid] = _pending_confirm
                                    yield {
                                        "confirm": {
                                            "id": cid,
                                            "conv_id": conv_id,
                                            "ws": wsrow_r["name"],
                                            "path": f"{len(files_r)} 个文件",
                                            "exists": True,
                                            "old_size": 0,
                                            "chars": total_r,
                                            "preview": f"查找：{pat_r[:120]}\n替换为：{str(args.get('replacement') or '')[:120]}\n\n" + "\n".join(pv_lines),
                                            "batch": True,
                                        }
                                    }
                                    approved = False
                                    try:
                                        await asyncio.wait_for(ev.wait(), timeout=300)
                                        approved = bool(_pending_confirm.get("ok"))
                                    except asyncio.TimeoutError:
                                        approved = False
                                    _PENDING_CONFIRMS.pop(cid, None)
                                    if not approved:
                                        result = {"summary": "用户未批准批量替换", "for_model": "用户拒绝（或超时未确认）了这次批量替换。不要重复尝试；先问清楚用户想怎么改（也可以缩小 include/path 范围再试）。", "ok": False}
                                    else:
                                        result = await _run_tool_timed(cfg, name, args, body)
                                else:
                                    print(f"[工具] ws_replace_in_files 权限放行（{perm_r}）", flush=True)
                                    result = await _run_tool_timed(cfg, name, args, body)
                    elif name == "ws_run_command":
                        # 命令执行权限跟写入一致：ask=弹确认卡展示命令全文；auto/full=放行；规则可覆盖
                        wsrow_c = _ws_get(str(body.get("ws_id") or ""))
                        perm_c = _ws_perm(wsrow_c) if wsrow_c else "ask"
                        rule_c = _ws_rule_action(wsrow_c, name, str(args.get("command") or "")[:200]) if wsrow_c else ""
                        if rule_c == "deny":
                            result = {"summary": "规则拒绝", "for_model": "权限规则拒绝了这条命令。不要重试；如实告诉用户是规则拦截，请到工作区设置里调整规则。", "ok": False}
                        elif perm_c == "ask" or rule_c == "ask":
                            command_c = str(args.get("command") or "")[:500]
                            kind_c = str(args.get("kind") or "cmd")
                            print(f"[工具] ws_run_command 弹确认卡（工作区权限 ask）", flush=True)
                            cid = uuid.uuid4().hex[:12]
                            ev = asyncio.Event()
                            _pending_confirm = {"ev": ev, "ok": False}
                            _PENDING_CONFIRMS[cid] = _pending_confirm
                            # wsrow_c 是 sqlite3.Row（没有 .get），用下标取值
                            ws_c_name = str(wsrow_c["name"]) if wsrow_c else ""
                            yield {"confirm": {"id": cid, "conv_id": conv_id, "ws": ws_c_name, "cmd": f"{kind_c}: {command_c}", "preview": command_c[:500]}}
                            approved = False
                            try:
                                await asyncio.wait_for(ev.wait(), timeout=300)
                                approved = bool(_pending_confirm.get("ok"))
                            except asyncio.TimeoutError:
                                approved = False
                            _PENDING_CONFIRMS.pop(cid, None)
                            if not approved:
                                result = {"summary": "用户未批准执行", "for_model": "用户拒绝（或超时未确认）了这条命令。不要重复尝试同样的命令；先问清楚用户想怎么改。", "ok": False}
                            else:
                                result = await _run_tool_timed(cfg, name, args, body)
                        else:
                            print(f"[工具] ws_run_command 权限放行（{perm_c}）", flush=True)
                            result = await _run_tool_timed(cfg, name, args, body)
                    elif name == "ask_choice":
                        # 方案选择卡：挂起等用户拍板，跟写文件确认卡走同一套 SSE 下发 / HTTP 应答管道
                        raw_opts = args.get("options")
                        opts: list[dict[str, Any]] = []
                        if isinstance(raw_opts, list):
                            for oi, o in enumerate(raw_opts):
                                if not isinstance(o, dict):
                                    continue
                                title = str(o.get("title") or "").strip()
                                if not title:
                                    continue
                                opts.append({
                                    "id": str(o.get("id") or chr(ord("a") + oi))[:24],
                                    "title": title[:60],
                                    "detail": str(o.get("detail") or "")[:300],
                                    "recommended": bool(o.get("recommended")),
                                })
                                if len(opts) >= 6:
                                    break
                        if opts and not any(o["recommended"] for o in opts):
                            opts[0]["recommended"] = True
                        question = str(args.get("question") or "").strip()[:300] or "请选择一个方案"
                        if len(opts) < 2:
                            result = {
                                "summary": "选项不足",
                                "for_model": "ask_choice 至少需要 2 个有效选项。请改为直接问用户想要什么，不要重复调用。",
                                "ok": False,
                            }
                        else:
                            cid = uuid.uuid4().hex[:12]
                            ev = asyncio.Event()
                            _PENDING_CHOICES[cid] = {"ev": ev, "answer": None}
                            # _ws_get 返回 sqlite3.Row（没有 .get），用下标取值；顺手复用上面已有的 wsrow
                            _wsrow_choice = _ws_get(str(body.get("ws_id") or ""))
                            ws_name = str(_wsrow_choice["name"]) if _wsrow_choice else ""
                            print(f"[工具] ask_choice 弹方案卡：{question[:40]}（{len(opts)} 项）", flush=True)
                            yield {
                                "choice": {
                                    "id": cid,
                                    "conv_id": conv_id,  # 前端按对话隔离，防止 A 的卡串到 B
                                    "question": question,
                                    "options": opts,
                                    "context": str(args.get("context") or "")[:600],
                                    "allow_custom": args.get("allow_custom") is not False,
                                    "ws": ws_name,
                                }
                            }
                            chosen: dict[str, Any] | None = None
                            try:
                                await asyncio.wait_for(ev.wait(), timeout=300)
                                got = _PENDING_CHOICES.get(cid, {}).get("answer")
                                if isinstance(got, dict):
                                    chosen = got
                            except asyncio.TimeoutError:
                                pass
                            _PENDING_CHOICES.pop(cid, None)
                            if chosen is None:
                                result = {
                                    "summary": "用户未选择",
                                    "for_model": "用户超时未选择或取消了选择。不要替他拍板；用一句话问他倾向哪个方案，等他回答。",
                                    "ok": False,
                                }
                            else:
                                custom = str(chosen.get("custom") or "").strip()
                                pick_id = str(chosen.get("option_id") or "")
                                picked = next((o for o in opts if o["id"] == pick_id), None)
                                if custom:
                                    human = "用户没有选预设方案，而是自定义回答：" + custom[:800]
                                elif picked:
                                    human = f"用户选择了方案「{picked['title']}」（id={picked['id']}）。"
                                    if picked["detail"]:
                                        human += f"方案说明：{picked['detail']}"
                                else:
                                    human = "用户取消了选择，没有给出答案。"
                                result = {"summary": human[:120], "for_model": human, "ok": True, "choice": chosen}
                    else:
                        result = await _run_tool_timed(cfg, name, args, body)
                    # 大结果落盘可恢复：超长 for_model 写进工作区隐藏目录，上下文只留预览+路径
                    if isinstance(result, dict) and result.get("for_model"):
                        # 防止无限 spill：读 spill 目录里的文件时不再二次落盘
                        _read_path = str(args.get("path") or "") if name == "ws_read_file" else ""
                        _already_spill = _read_path.startswith(SPILL_REL_DIR) or "【完整结果已保存到工作区文件" in str(result["for_model"])
                        if not _already_spill:
                            _spill_wsrow = _ws_get(str(body.get("ws_id") or ""))
                            if _spill_wsrow:
                                result["for_model"] = _spill_large_result(
                                    str(result["for_model"]), name, _spill_wsrow
                                )
                    # 验证闭环：只统计「真的落盘了」的改动（被用户拒绝/参数不全的不算）
                    if name in ("ws_write_file", "ws_edit_file") and isinstance(result, dict) and result.get("diff"):
                        wrote_files = True
                        _ev = _evidence(str(body.get("conv_id") or ""))
                        _ev["write_seq"] = tool_seq
                        _ev["writes"].append({"seq": tool_seq, "path": str(args.get("path") or ""), "ts": time.time()})
                        _ev["writes"] = _ev["writes"][-30:]
                    # 读后写闸门的状态登记：读成功 / 我方写落盘都记下当前 mtime，
                    # 之后编辑同一文件免重读；外部改动（mtime 变化）才会被闸门拦下
                    if isinstance(result, dict) and name in ("ws_read_file", "ws_write_file", "ws_edit_file"):
                        _mk_ok = (
                            str(result.get("summary") or "").startswith("已读取")
                            if name == "ws_read_file"
                            else bool(result.get("diff"))
                        )
                        if _mk_ok:
                            _mk_ws = _ws_get(str(body.get("ws_id") or ""))
                            if _mk_ws:
                                _mk_mt = _ws_mark_read(_mk_ws, str(args.get("path") or ""), ws_read_state)
                                if _mk_mt and name == "ws_read_file":
                                    ws_read_cache[_ws_read_key(str(args.get("path") or ""), args)] = (_mk_mt, tool_seq)
                    if name == "ws_replace_in_files" and isinstance(result, dict) and result.get("ok") is not False and "没有匹配" not in str(result.get("summary") or ""):
                        wrote_files = True
                    if name == "ws_run_command" and isinstance(result, dict) and result.get("ok") is not False:
                        ran_command = True
                        # 红→绿：退出码为 0 才算真正验证过；非 0 的时刻记住跑红，供硬门判定
                        try:
                            _exit_code = result.get("exit")
                            if _exit_code is not None and int(_exit_code) == 0:
                                verify_green = True
                                _ev = _evidence(str(body.get("conv_id") or ""))
                                _ev["green_seq"] = tool_seq
                                _ev["greens"].append({"seq": tool_seq, "cmd": str(args.get("command") or "")[:120], "ts": time.time()})
                                _ev["greens"] = _ev["greens"][-30:]
                        except (TypeError, ValueError):
                            pass
                    # 收集进度快照：改文件/跑命令/联网/读网页/画图/清单等关键动作（含结果摘要），
                    # 普通对话（没绑工作区）也一样能留下「做到哪」的记录，重启后「继续」接得上
                    if name in (
                        "ws_write_file", "ws_edit_file", "ws_run_command", "ws_replace_in_files",
                        "web_search", "read_url", "generate_image", "todo_write", "manage_reminders",
                    ) and isinstance(result, dict):
                        _brief = str(result.get("summary") or "")[:120]
                        if _brief:
                            agent_notes.append(f"{name}: {_brief}")

                    # 结构化失败重试：统计同一工具连续失败，检测原样重试，给模型明确换招指引。
                    if isinstance(result, dict) and result.get("ok") is False:
                        tool_fail_counts[name] = tool_fail_counts.get(name, 0) + 1
                        _sig = f"{name}:{json.dumps(args, ensure_ascii=False, sort_keys=True)[:300]}"
                        _same = _sig == last_failed_sig
                        last_failed_sig = _sig
                        _nfail = tool_fail_counts[name]
                        _err = str(result.get("for_model") or result.get("summary") or "未知错误")[:400]
                        _hint = ""
                        if _same:
                            _hint += "\n⚠ 你和上一次用了完全相同的工具+参数，那次已经失败——绝对不要原样重试。"
                        if _nfail >= 3:
                            _hint += (
                                f"\n⚠ 这个工具已连续失败 {_nfail} 次。请停止重试它，换一个思路："
                                "用 ws_grep / ws_read_file 先确认真实情况，或改用其它工具，"
                                "并把卡住的原因如实告诉用户。"
                            )
                        if _hint:
                            result["for_model"] = str(result.get("for_model") or "") + "\n\n【自动诊断】" + _hint
                        print(f"[工具] {name} 失败第 {_nfail} 次{'（原样重试）' if _same else ''}", flush=True)
                    else:
                        # 成功一次就清零该工具的失败计数
                        tool_fail_counts.pop(name, None)
                        last_failed_sig = ""

                    # 空结果熔断：搜索类工具连续 N 次 0 命中，说明关键词方向错了。
                    # 不熔断的话模型会「换个词再搜」一路试十几次，用户看到的就是查阅 16 次、
                    # 思考十几分钟还在原地打转（搜 8373 → 8355 → vendor → dongle …）。
                    if name in ("ws_grep", "ws_glob", "web_search", "ws_symbols"):
                        _summary = str(result.get("summary") or "")
                        _empty = bool(
                            re.search(r"0\s*处|0\s*个|没有找到|无匹配|未找到|0\s*results?|no\s+matches?", _summary, re.I)
                        ) or (
                            isinstance(result.get("for_model"), str)
                            and "0 处" in result["for_model"]
                            and len(result["for_model"]) < 400
                        )
                        if _empty:
                            empty_search_streak += 1
                            if empty_search_streak >= 3:
                                _stop = (
                                    "\n\n【自动诊断：连续搜索无结果】你已连续 3 次搜索都没有命中，"
                                    "说明关键词或目录方向不对，继续换词搜只会浪费时间。"
                                    "请停下来：用 ws_list_dir 看清真实目录结构，或 ws_read_file 直接读用户给的明确路径，"
                                    "必要时问用户确认路径；不要再发同类搜索。"
                                )
                                result["for_model"] = str(result.get("for_model") or "") + _stop
                                print(f"[工具] 连续 {empty_search_streak} 次空搜索，已注入换招提示", flush=True)
                                empty_search_streak = 0
                        else:
                            empty_search_streak = 0
                    # 「通关/自动测试」任务：只读工具连续累加，一旦碰了实操工具就清零。
                    # 达到阈值仍未动手 → 注入强提示，逼模型从「读源码」切换到「用 ws_browser 真的玩」。
                    if want_play or _evolver_skill:
                        if name in ("ws_browser", "ws_preview", "ws_run_command"):
                            read_only_streak = 0
                        elif name in ("ws_read_file", "ws_grep", "ws_glob", "ws_symbols", "ws_list_dir"):
                            read_only_streak += 1
                        if read_only_streak >= 4 and not play_nudged:
                            play_nudged = True
                            if _evolver_skill:
                                _playstop = (
                                    "\n\n【自动诊断：走错路了】本轮引用了「自进化引擎」，目标是用本地进程训练通关，"
                                    "不是读源码手操。现在立刻停止读文件："
                                    "用 ws_run_command 的 background=true 启动 "
                                    "D:\\work\\aivoice\\ios\\tools\\node\\node.exe evolver\\train.mjs "
                                    "--rounds 0 --pop 16 --seeds 4 --maxsteps 12000 --out evolver\\best.json；"
                                    "拿到任务 ID 后用 ws_task_output 或读 evolver/best.state.json 看进度，"
                                    "用 evolver/verify.mjs 验收是否真通关。禁止 ws_browser / eval 读游戏状态。"
                                )
                                _logmsg = "强制注入本地训练换招提示"
                            else:
                                _playstop = (
                                    "\n\n【自动诊断：一直在读源码，还没真正操作游戏】用户要的是「通关/自动测试」，"
                                    "光读文件不会有任何进展，也不会得出游戏能不能玩的结论。"
                                    "现在立刻停止读源码，改用 ws_browser 真的去玩："
                                    "① 先 ws_preview 打开工作区里的游戏 HTML；"
                                    "② ws_browser action=play 注入一段自动驾驶 JS（在页面里用 requestAnimationFrame 循环，"
                                    "直接读游戏内部状态或 canvas，派发键盘/鼠标事件操控角色，把分数写到 window.__aivoiceScore，"
                                    "过程用 window.__aivoiceLog() 记录）；"
                                    "③ ws_browser action=status 读回结果，判断是通关、卡住还是失败，再如实汇报。"
                                    "游戏逻辑写在闭包里也能驱动：把事件派发到 window/document 即可。"
                                    "严禁再说「我没法模拟按键」或只给一份攻略。"
                                )
                                _logmsg = "强制注入 ws_browser 换招提示"
                            result["for_model"] = str(result.get("for_model") or "") + _playstop
                            print(f"[工具] 只读 {read_only_streak} 轮未操作，{_logmsg}", flush=True)
                            read_only_streak = 0
                    # 同一文件反复读：文本工具协议 + 长上下文下模型会「失忆」重读（实测同一文件读 3 遍），
                    # 超过 10 次直接把内容拦掉，逼它用已读内容动手。
                    if name == "ws_read_file":
                        _rp = str(args.get("path") or "")
                        if _rp:
                            _read_counts[_rp] = _read_counts.get(_rp, 0) + 1
                            if _read_counts[_rp] > 10:
                                _next = (
                                    "现在立刻用 ws_run_command 的 background=true 启动 evolver/train.mjs 本地训练，"
                                    "再用 ws_task_output 或 best.state.json 看进度。禁止 ws_browser 手操。"
                                    if _evolver_skill else
                                    "现在立刻动手做下一步：ws_preview 打开页面 → ws_browser play 注入脚本 → "
                                    "ws_browser status 读回结果。确实需要某段精确内容时，用 ws_grep 搜关键词定位，不要整段重读。"
                                )
                                result = {
                                    "summary": f"{_rp} 已读过 {_read_counts[_rp]} 次，跳过",
                                    "for_model": (
                                        f"你已经在本次任务里读过 {_rp} {_read_counts[_rp]} 次了，内容就在上文，不要重复读。"
                                        + _next
                                        + "【严禁绕过】不许写 _peek.js 之类的脚本或用 ws_run_command(node/python/cat/findstr)"
                                        "分段读同一个文件——这同样算重复读，且参数变化不会被循环检测拦住，只会白白烧掉轮次。"
                                        "文件内容你早就读全了，直接用已读到的内容动手。"
                                    ),
                                    "ok": False,
                                }
                                print(f"[工具] {_rp} 重复读第 {_read_counts[_rp]} 次，已拦截", flush=True)
                    print(f"[工具] {name} → {str(result.get('summary') or '')[:90]}", flush=True)
                    _tool_text = _cap_head_tail(result.get("for_model") or result.get("summary") or "ok")
                    _tool_images = result.get("images") or []
                    # 多模态工具结果：截图等图片作为 image_url 块回投，让模型真正「看见」。
                    # 不支持多模态 tool 消息的上游会在 attempts 降级里处理（400 → 去 tools）。
                    if _tool_images:
                        _tool_content: Any = [{"type": "text", "text": _tool_text}]
                        for _img in _tool_images[:3]:
                            _iu = _img if isinstance(_img, str) else str(_img)
                            if _iu.startswith("data:") or _iu.startswith("http"):
                                _tool_content.append({"type": "image_url", "image_url": {"url": _iu}})
                    else:
                        _tool_content = _tool_text
                    payload["messages"].append(
                        {
                            "role": "tool",
                            "tool_call_id": slot["id"] or f"call_{i}",
                            "content": _tool_content,
                        }
                    )
                    done_ev: dict[str, Any] = {
                        "ok": result.get("ok") is not False,
                        "name": name,
                        "label": mcp_label or result.get("label", ""),
                        "status": "done",
                        "summary": result.get("summary", ""),
                        "secs": result.get("_secs"),
                        "images": result.get("images"),
                        "sources": result.get("sources"),
                    }
                    if result.get("diff"):
                        done_ev["diff"] = result["diff"]
                    # 命令类工具：输出/退出码透传给前端「终端」视图
                    if result.get("cmd") is not None:
                        done_ev["cmd"] = result.get("cmd")
                        done_ev["output"] = result.get("output", "")
                        done_ev["exit"] = result.get("exit")
                    yield {"tool": done_ev}
                    # show_widget：把可视化片段作为独立事件下发，前端渲染成卡片（不进正文）
                    if name == "show_widget" and result.get("widget"):
                        # 硬拦截：用户没明确要图时不下发卡片，避免模型自作主张反复出图
                        if not _wants_visual(last_user):
                            print("[工具] 用户未要求可视化，已拦截 show_widget 卡片", flush=True)
                            result = {"summary": "用户没要图，卡片已拦截", "for_model": "用户这次没有明确要求可视化，不要用 show_widget；直接用文字把 answer 讲清楚。", "ok": False}
                        else:
                            yield {"widget": result["widget"]}
                    if result.get("preview"):
                        yield {"preview": result["preview"]}
                    if result.get("browser"):
                        yield {"browser": result["browser"]}
                    if result.get("plan"):
                        yield {"plan": result["plan"]}
                    if result.get("goal_event"):
                        yield {"goal": result["goal_event"]}
                    if result.get("compact"):
                        yield {"compact": result["compact"]}
                    if result.get("notify") and not _wants_visual(last_user):
                        yield {"notify": result["notify"]}
                    if result.get("channel_msg"):
                        yield {"channel": result["channel_msg"]}
                    if result.get("fork_id"):
                        yield {"fork": {"id": result["fork_id"], "title": result.get("fork_title", ""), "keep": result.get("fork_keep", 0)}}
                    if result.get("todo"):
                        agent_todo = result["todo"]
                        yield {"todo": result["todo"]}
                    # 每个工具落盘一次进度：中途断网/崩溃也能从这一步恢复
                    _checkpoint()
                # 验证闭环（对齐 Kimi Code 的「改完必须验证」）：这一轮动过文件却一次命令都没跑，
                # 自动推它去做一次最相关的编译/测试，而不是把「应该能跑」当成结论交付。
                if wrote_files and not ran_command and not verify_nudged and tool_rounds < 60:
                    verify_nudged = True
                    payload["messages"].append(
                        {
                            "role": "user",
                            "content": "（系统提示：你刚改动了工作区文件，但还没有验证。"
                            "现在用 ws_run_command 跑一次最相关的检查（编译 / 测试 / 最小运行），"
                            "必须跑到退出码 0 才算验证过；跑红就先修再跑，不要拿红输出当结论。"
                            "如果这个项目确实没有可执行的验证方式，"
                            "就明确说明原因，不要假装已验证。）",
                        }
                    )
                    print("[工具] 改完未验证，已自动要求跑一次检查", flush=True)
                    yield {"status": "verify_nudge"}
                    continue
                if tool_rounds < 60:
                    # 对齐 Kimi Code 的 agent 循环：多步任务（读→改→跑→再改）需要十几轮工具调用，
                    # 上限给足 60 轮；真到上限再走下面的强制收尾
                    continue
                if not forced_final:
                    # 工具轮次到上限：拿掉工具清单再答一轮，让模型用已拿到的资料把话说完，
                    # 而不是“我来查一下…”就戛然而止（部分上游返回 stop 也会走到这，统一兜底）。
                    # P0：要求输出交接清单，用户回一句"继续"就能接着做，而不是从头猜进度。
                    forced_final = True
                    payload.pop("tools", None)
                    attempts = [payload]
                    payload["messages"].append({
                        "role": "user",
                        "content": (
                            "（系统提示：本轮工具调用轮次已达上限，接下来不能再调用工具。"
                            "请先用一段话总结「已完成什么」，再列出「未完成 / 下一步要做什么」的清单"
                            "（含关键文件路径、已排除的方案、验证命令与结果），让用户能直接回「继续」接着做。）"
                        ),
                    })
                    yield {"status": "tool_limit"}
                    continue
                break
            # 验证硬门（②验证闭环）：已经提醒过「改完要验证」，模型却直接交了终稿、
            # 一次验证命令都没跑 → 强制回炉一轮：先跑验证再交付。只拦一次，避免死循环。
            if wrote_files and not verify_green and verify_nudged and not verify_forced and tool_rounds < 60 and not forced_final:
                verify_forced = True
                payload["messages"].append({"role": "assistant", "content": round_content})
                payload["messages"].append({
                    "role": "user",
                    "content": "（系统提示：你宣布完成，但改完文件后验证命令要么没跑、要么退出码非 0（红），这不算完成。"
                    "现在必须调用 ws_run_command 跑一次最相关的编译/测试/最小运行，拿到退出码 0（绿）才算验证过；"
                    "如果确实没有可执行的验证方式，也要跑一条能说明情况的命令（如语法检查/查看文件）后再如实汇报。）",
                })
                print("[工具] 未验证就交卷，已强制回炉验证", flush=True)
                yield {"status": "verify_nudge", "reset": True}
                continue
            # 只说不做：模型给了方案/代码片段却没调用任何工具 → 明确要求它动手，再跑一轮
            # 普通对话（没绑工作区）必须额外判断「答案看起来不完整」才推：模型已经给出
            # 完整代码/长回答时还要推倒重生成，用户看到的就是「答案出来了 → 卡住 →
            # 又涌出一大堆重复内容」，还白烧几倍 token、容易把上游打出 429
            _rc = round_content.strip()
            # 短回答不等于半成品：实测「说一句测试成功」回四字被误判，闪一下又重生成。
            # 只有明显是「我来帮你…/步骤1、2、3」这种承诺式回答才算没干完。
            _answer_incomplete = _looks_like_half_done(_rc)
            if (
                nudge_count < 2
                and tool_rounds == 0
                and _rc
                # 工作区会话里，模型输出「我先摸一下…/我来帮你…」这种承诺式回答却没调工具，
                # 即使不算代码任务（如「用流程图解释工程」）也必须推一把，否则就静默终止。
                and (
                    (_looks_like_code_task(last_user) and (body.get("ws_id") or _answer_incomplete))
                    or (_answer_incomplete and bool(body.get("ws_id")))
                    or snap
                )
                and not _asks_back(round_content)
            ):
                nudge_count += 1
                payload["messages"].append({"role": "assistant", "content": round_content})
                in_ws = bool(body.get("ws_id"))
                want_visual_nudge = _wants_visual(last_user)
                if want_visual_nudge:
                    # 用户要的是图：推它先用只读工具摸清，再 show_widget 画图，别自作主张改文件
                    msg = (
                        "（系统提示：你上一轮又只说了「我先摸一下」却没出图。工程结构素材已经在上面给你了，"
                        "不要再调用任何工具探查，立刻调用 show_widget 输出 SVG 卡片。"
                        "如果你再输出说明文字而不出图，任务将失败。）"
                    )
                    payload["messages"].append({"role": "user", "content": msg})
                    nudge_count += 1
                    print("[工具] 画图任务只说不做，已推其先探查再 show_widget", flush=True)
                    yield {"status": "nudge", "reset": True}
                    continue
                if nudge_count >= 2:
                    # 第一次推完模型又只输出文字 → 加重话再推一次，明确「别再解释，直接出成果」
                    msg = (
                        "（系统提示：这是第二次提醒。你上一轮又只输出了说明文字、没有调用任何工具。"
                        "现在立刻调用工具动手：先 ws_read_file / ws_grep 查看现状，再 ws_edit_file / ws_write_file 修改，"
                        "最后用 ws_run_command 验证。不要再输出任何计划或解释性文字，直接调用工具。）"
                        if in_ws
                        else "（系统提示：这是第二次提醒。你上一轮又只给了思路或半成品。现在直接输出完整成果，不要再输出任何计划或解释性文字。）"
                    )
                    payload["messages"].append({"role": "user", "content": msg})
                else:
                    msg = (
                        "（系统提示：这是需要直接动手的任务。不要只给方案或代码片段，现在就用工具开始："
                        "先 ws_grep / ws_read_file 定位并读取相关文件，再用 ws_edit_file 修改，"
                        "最后用 ws_run_command 验证。如果确实缺少关键信息，只问一个最关键的问题。）"
                        if in_ws
                        else "（系统提示：这是需要直接完成的任务。不要只给方案、思路，也不要问用户要不要继续——"
                        "直接输出完整成果：完整代码、完整步骤或完整内容，一次给出能直接用的结果。）"
                    )
                    payload["messages"].append({"role": "user", "content": msg})
                print(f"[工具] 模型只给了方案没动手，已自动要求其执行（第 {nudge_count} 次，{'工作区' if in_ws else '普通对话'}）", flush=True)
                # reset：让前端清掉已流出的半成品文字，重生成的新答案干净替换，不与旧文本拼接
                yield {"status": "nudge", "reset": True}
                continue
            # 半成品收尾（自动续跑）：已经动过工具，但终稿明确写「未完成 / 下一步 / 回继续」。
            # 实测中转站弱模型读几轮代码就把「下一步计划」当结果交卷；这里由软件兜底再推一轮，
            # 最多 3 次，避免死循环。不 reset：保留已输出的正文，续跑内容接着追加，不让用户觉得内容消失。
            if (
                nudge_count < 3
                and tool_rounds > 0
                and tool_rounds < 60
                and _rc
                and not forced_final
                and (body.get("ws_id") or snap)
                and _looks_like_unfinished(_rc)
            ):
                nudge_count += 1
                payload["messages"].append({"role": "assistant", "content": round_content})
                payload["messages"].append({
                    "role": "user",
                    "content": (
                        "（系统提示：你上一轮已经调用了工具，但结尾写的是「未完成 / 下一步 / 回继续」——"
                        "任务还没做完，不要停下来向用户汇报计划。现在直接继续执行你列出的下一步，"
                        "用工具把结果做出来并验证。只有真正完成、或确实需要用户拍板一个关键选择时才允许收尾；"
                        "如果已经完成，请明确写「已完成」并给出验证结果。）"
                    ),
                })
                print(f"[工具] 半成品收尾（未完成/下一步），已自动续跑第 {nudge_count} 次", flush=True)
                continue
            break
    except httpx.HTTPError as exc:
        print(f"[chat timing] failed={type(exc).__name__} total={round((time.perf_counter() - started) * 1000, 1)}ms", flush=True)
        yield {"error": f"网络错误：{type(exc).__name__}", "detail": str(exc)[:300]}
        return
    except Exception as exc:  # noqa: BLE001
        print(f"[chat timing] failed={type(exc).__name__} total={round((time.perf_counter() - started) * 1000, 1)}ms", flush=True)
        yield {"error": f"请求失败：{type(exc).__name__}", "detail": str(exc)[:300]}
        return
    finally:
        # 生成器被关闭（客户端断开）或出错返回时，已消耗的 token 也要记账
        _log_usage_now()

    # 技能自动沉淀：记录本轮工具序列，重复模式达标时给一次「保存为技能」建议（非阻塞）
    if tool_names_this_turn and conv_id:
        _SKILL_TRACKER.record(conv_id, tool_names_this_turn)
        _skill_sug = _SKILL_TRACKER.pop_suggestion()
        if _skill_sug:
            print(f"[技能] 发现重复工作流（{_skill_sug['count']} 次）：{_skill_sug['name']}", flush=True)
            yield {"skill_suggest": _skill_sug}

    finished = time.perf_counter()
    model_ttft = round((first_content_at - request_started) * 1000, 1) if first_content_at else None
    print(
        f"[chat timing] done plan={round(planning_ms, 1)}ms search={round(search_ms, 1)}ms "
        f"pre_model={round(pre_model_ms, 1)}ms model_ttft={model_ttft}ms "
        f"model={round(total_model_ms, 1)}ms tool_rounds={tool_rounds} "
        f"total={round((finished - started) * 1000, 1)}ms",
        flush=True,
    )
    if usage_total["prompt"] or usage_total["completion"]:
        # 估算费用并推一条 usage 事件给前端；记账统一由 finally 里的 _log_usage_now 做（只记一次）
        cost, source = estimate_cost(cfg, used_model, usage_total["prompt"], usage_total["completion"], usage_total["cached"])
        yield {
            "usage": {
                "model": used_model,
                "prompt": usage_total["prompt"],
                "completion": usage_total["completion"],
                "cached": usage_total["cached"],
                "cost": round(cost, 6) if cost is not None else None,
                "price_source": source,
            }
        }
    # 落会话进度快照到 sessions.db：进程重启后仍能续，普通聊天不污染。
    # 用户回「继续」时上面会读它注入提示，大工程任务能接上进度。
    # 若本轮任务已正常收尾（有正文 + 没有待验证），清掉旧快照，避免下次普通消息误注入。
    if conv_id:
        task_finished = bool(round_content.strip()) and not (wrote_files and not ran_command)
        if agent_notes:
            # 正常收尾也留一份带 finished 标记的快照：重启后在同一对话里说「继续」，
            # 注入上轮动作记录让模型接着做。收尾快照只在用户说「继续/接着」时注入
            # （见上方 _is_continue），普通消息不受影响；TTL（1 小时）到期自动失效。
            _snapshot_save(conv_id, {
                "notes": agent_notes[-40:],
                "todo": agent_todo,
                "wrote_files": wrote_files,
                "ran_command": ran_command,
                "tool_rounds": tool_rounds,
                "pending_verify": bool(wrote_files and not ran_command),
                "finished": task_finished,
                "last_text": (round_content or "")[-400:],  # 收尾时正文尾部，辅助判断做到哪
            })
            print(f"[agent] 已保存会话进度快照（{conv_id[:8]}，{'finished' if task_finished else '中断续跑'}，{len(agent_notes)} 条动作）", flush=True)
        elif task_finished:
            # 纯聊天收尾（没动过工具）：清掉旧快照，避免下次误注入陈旧进度
            _snapshot_clear(conv_id)
    _fire_hook("task_completed", "chat", {"summary": "回答完成"}, cfg)
    _fire_hook("stop", "chat", {"summary": "回答完成"}, cfg)
    yield {"done": True}


_SENT_RE = re.compile(r"[^。！？!?\n]*[。！？!?\n]+")

# ---------------- 伪工具调用文本（弱模型把工具调用写进正文） ----------------
# 形态：ws_write_file<arg_key>path</arg_key><arg_value>…</arg_value>，或 <tool_call>{json}</tool_call>
_FAKE_HOLD = 48
_FAKE_CALL_RE = re.compile(r"(?:[A-Za-z_][\w.]*\s*)?<(?:tool_call|arg_key|arg_value)[^>\n]*>|<\|\s*DSML\s*\|", re.I)
_FAKE_NAME_RE = re.compile(r"([A-Za-z_][\w.]*)\s*<")
_FAKE_PAIR_RE = re.compile(r"<arg_key>\s*([^<]+?)\s*</arg_key>\s*<arg_value>([\s\S]*?)</arg_value>")
_FAKE_JSON_RE = re.compile(r"<tool_call>\s*(\{[\s\S]*?\})\s*</tool_call>")

# DSML（DeepSeek V4 系列的工具调用协议）：模型把工具调用写成 XML 风格标记放在正文里，
# 中转接口没转成标准 tool_calls 时就会漏到正文。格式见 DeepSeek V4 论文 Table 4：
#   <|DSML|tool_calls>
#     <|DSML|invoke name="ws_run_command">
#       <|DSML|parameter name="command" string="true">del a.js</|DSML|parameter>
#       <|DSML|parameter name="kind" string="false">"cmd"</|DSML|parameter>
#     </|DSML|invoke>
#   </|DSML|tool_calls>
# string="true" 是原样字符串；string="false" 是 JSON（数字/布尔/数组/对象）。
_DSML_OPEN_RE = re.compile(r"<\|\s*DSML\s*\|", re.I)
# 闭标记可能是 <|/DSML|invoke> 或 </|DSML|invoke>（不同中转写法不一），统一用 <\|?/?\s*DSML 宽松匹配
_DSML_INVOKE_RE = re.compile(
    r"<\|\s*DSML\s*\|\s*invoke\s+name\s*=\s*[\"']([^\"']+)[\"'][^>]*>([\s\S]*?)<\|?/?\|?\s*DSML\s*\|\s*invoke\s*>",
    re.I,
)
_DSML_PARAM_RE = re.compile(
    r"<\|\s*DSML\s*\|\s*parameter\s+name\s*=\s*[\"']([^\"']+)[\"']\s*string\s*=\s*[\"'](true|false)[\"'][^>]*>([\s\S]*?)<\|?/?\|?\s*DSML\s*\|\s*parameter\s*>",
    re.I,
)
_FAKE_TOOLS = {
    "web_search", "generate_image", "manage_reminders", "read_url", "search_knowledge",
    "save_memory", "ws_list_dir", "ws_read_file", "ws_write_file", "ws_edit_file", "ws_run_command",
    "ws_grep", "ws_glob", "ws_agent", "ws_agents", "ws_task_output", "ws_replace_in_files",
    "todo_write", "ws_symbols", "ws_git", "ask_choice", "use_skill",
    "ws_definition", "ws_references", "ws_diagnostics", "ws_plan", "ws_toolchain",
    "ws_review", "mcp_call", "ws_verify", "ws_workflow", "show_widget",
    "ws_monitor", "ws_cron", "ws_plan", "ws_task_list", "ws_notebook_edit", "ws_read_media",
    "ws_goal", "ws_worktree", "ws_send", "ws_team", "ws_usage", "ws_fork", "ws_compact", "ws_tool_search",
    "ws_artifact", "ws_notify", "ws_remote", "ws_wakeup", "ws_channel", "ws_preview", "ws_browser",
}


def _parse_dsml_calls(text: str) -> list[dict[str, Any]]:
    """把 DSML 块还原成一组 {name, arguments}。参数 string=true 原样、false 按 JSON 解析。"""
    calls: list[dict[str, Any]] = []
    for m in _DSML_INVOKE_RE.finditer(text):
        name = m.group(1).strip()
        body = m.group(2) or ""
        args: dict[str, Any] = {}
        for pname, ptype, pval in _DSML_PARAM_RE.findall(body):
            raw = pval.strip()
            if ptype.lower() == "true":
                args[pname.strip()] = raw
            else:
                try:
                    args[pname.strip()] = json.loads(raw)
                except Exception:
                    # JSON 解析失败就退回字符串，别丢参数（弱模型偶尔给非标准 bool/数字）
                    args[pname.strip()] = raw.strip('"')
        if name in _FAKE_TOOLS or name.startswith("mcp__"):
            calls.append({"name": name, "arguments": args})
    return calls


def _loads_lenient(s: str) -> Any:
    """宽松 JSON：标准 json → 去尾逗号 → Python 字面量（单引号 dict）。
    弱模型经常把工具参数写成单引号/带尾逗号，严格 json.loads 会整段丢掉。"""
    s = (s or "").strip()
    if not s:
        return None
    for cand in (s, re.sub(r",\s*([}\]])", r"\1", s)):
        try:
            return json.loads(cand)
        except Exception:
            pass
    try:
        import ast as _ast
        v = _ast.literal_eval(s)
        if isinstance(v, (dict, list)):
            return v
    except Exception:
        pass
    return None


def _call_from_obj(obj: Any, fallback_name: str = "") -> tuple[str, dict[str, Any]] | None:
    """从各种工具调用对象里取 (name, arguments)。兼容 OpenAI / DSML / 简化写法。"""
    if not isinstance(obj, dict):
        return None
    name = str(obj.get("name") or obj.get("tool") or obj.get("tool_name") or fallback_name or "")
    fn = obj.get("function")
    if isinstance(fn, dict):
        name = str(fn.get("name") or name)
        obj = {**obj, **fn}
    args = obj.get("arguments")
    if args is None:
        args = obj.get("parameters")
    if args is None:
        args = obj.get("args")
    if isinstance(args, str):
        parsed = _loads_lenient(args)
        args = parsed if isinstance(parsed, dict) else {}
    if not isinstance(args, dict):
        args = {}
    return (name, args) if name else None


def _parse_fake_call(text: str) -> list[tuple[str, dict[str, Any]]]:
    """把吞掉的伪工具调用文本还原成 [(工具名, 参数), ...]；认不出就返回空（正文已被拦截，不外泄）。
    兼容 DSML、<tool_call>JSON</tool_call>、<tool_call>函数式调用</tool_call>、arg_key/arg_value。"""
    # DSML 优先：一个块里可能有多个 invoke
    dsml = _parse_dsml_calls(text)
    if dsml:
        return [(c["name"], c["arguments"]) for c in dsml]

    out: list[tuple[str, dict[str, Any]]] = []
    # 1) <tool_call> 里的任意内容：先宽松 JSON，再函数式 name({...})，最后 name + 参数对
    for block in re.findall(r"<tool_call[^>]*>([\s\S]*?)</tool_call>", text, re.I):
        raw = block.strip()
        obj = _loads_lenient(raw)
        got = _call_from_obj(obj) if isinstance(obj, dict) else None
        if not got:
            # ws_preview({"url":"..."}) / ws_preview {"url":"..."}
            fm = re.match(r"([A-Za-z_][\w.]*)\s*[\(\s]\s*(\{[\s\S]*\})\s*\)?\s*$", raw)
            if fm:
                obj = _loads_lenient(fm.group(2))
                if isinstance(obj, dict):
                    got = (fm.group(1), obj)
        if got and (got[0] in _FAKE_TOOLS or got[0].startswith("mcp__")):
            out.append(got)
    if out:
        return out

    # 2) 老格式：arg_key/arg_value
    name = ""
    args: dict[str, Any] = {}
    m = _FAKE_NAME_RE.search(text)
    if m:
        name = m.group(1)
    for k, v in _FAKE_PAIR_RE.findall(text):
        args[k.strip()] = v

    # 3) 正文里裸的 {"name":...,"arguments":...}
    for jm in re.finditer(r"\{[\s\S]*?\}", text):
        obj = _loads_lenient(jm.group(0))
        got = _call_from_obj(obj) if isinstance(obj, dict) else None
        if got and (got[0] in _FAKE_TOOLS or got[0].startswith("mcp__")):
            out.append(got)
            break
    if out:
        return out

    # 很多工具本来就不需要参数（ws_list_dir 列根目录、ws_git status），
    # 原来的 `and args` 会把这些合法调用整个丢掉，只回正文——工具「消失」了。
    if name in _FAKE_TOOLS or name.startswith("mcp__"):
        out.append((name, args))
    return out


def _split_sentences(buf: str, force: bool = False) -> tuple[list[str], str]:
    """按句子切分；还没等到句号但已够长时，先在逗号处切一段出来。"""
    parts = _SENT_RE.findall(buf)
    rest = buf[sum(len(p) for p in parts):]
    if not parts and len(rest) >= 16:
        cut = max(rest.rfind("，", 0, 16), rest.rfind("、", 0, 16), rest.rfind(",", 0, 16))
        if cut >= 6:
            parts = [rest[: cut + 1]]
            rest = rest[cut + 1:]
    if force and rest.strip():
        parts.append(rest)
        rest = ""
    return parts, rest


async def _synth_tts(cfg: dict[str, Any], text: str) -> bytes:
    model = (cfg.get("tts_model") or "").strip()
    if not model or not (text or "").strip():
        return b""
    payload = {
        "model": model,
        "input": text[:1000],
        "voice": cfg.get("tts_voice") or "alloy",
        "response_format": "mp3",
    }
    try:
        res = await http_client().post(f"{api_root(cfg)}/audio/speech", json=payload, headers=auth_headers(cfg))
        if res.status_code >= 400:
            return b""
        return res.content
    except Exception:
        return b""


async def chat_events_with_tts(body: dict[str, Any], cancel: asyncio.Event | None = None) -> AsyncIterator[dict[str, Any]]:
    """在 chat_events 外套一层：模型边出字，语音就在服务端并行合成。

    音频按句序号下发（{"audio": {"i", "text", "b64"}}），前端按 i 顺序播放，
    这样既不用手机一句一个请求，也不会因为某句合成慢而卡住后面的句子。
    """
    cfg = load_config()
    use_tts = (
        bool(body.get("tts"))
        and bool(cfg.get("tts_enabled"))
        and bool((cfg.get("tts_model") or "").strip())
    )
    if not use_tts:
        async for ev in chat_events(body, cancel=cancel):
            yield ev
        return

    queue: asyncio.Queue = asyncio.Queue()
    pending: set[asyncio.Task] = set()
    sem = asyncio.Semaphore(4)  # 同时最多合成 4 句，别把上游打爆
    buf = ""
    idx = 0

    def spawn(text: str) -> None:
        nonlocal idx
        piece = (text or "").strip()
        if not piece:
            return
        i = idx
        idx += 1

        async def run() -> None:
            async with sem:
                audio = await _synth_tts(cfg, piece)
            await queue.put(
                {"audio": {"i": i, "text": piece, "b64": base64.b64encode(audio).decode() if audio else ""}}
            )

        task = asyncio.create_task(run())
        pending.add(task)
        task.add_done_callback(pending.discard)

    async def pump_llm() -> None:
        """读模型流：文字原样透传，碰到句子就丢给 TTS 并行合成。"""
        nonlocal buf
        try:
            async for ev in chat_events(body, cancel=cancel):
                if ev.get("delta"):
                    buf += ev["delta"]
                    parts, rest = _split_sentences(buf)
                    buf = rest
                    for piece in parts:
                        spawn(piece)
                if ev.get("done"):
                    break          # 先压住 done，等语音都合成完再发
                await queue.put(ev)
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001
            await queue.put({"error": f"{type(exc).__name__}: {exc}"})
        finally:
            parts, rest = _split_sentences(buf, force=True)
            buf = rest
            for piece in parts:
                spawn(piece)
            if pending:
                await asyncio.gather(*list(pending), return_exceptions=True)
            await queue.put({"done": True})
            await queue.put({"__end__": True})

    producer = asyncio.create_task(pump_llm())
    try:
        while True:
            ev = await queue.get()
            if ev.get("__end__"):
                break
            yield ev
    finally:
        producer.cancel()
        for task in list(pending):
            task.cancel()


def _publish(task: dict[str, Any], event: dict[str, Any]) -> None:
    """写入事件并唤醒所有订阅者。

    唤醒用「容量 1 的队列」而不是 Event：Event 的 set/clear 有竞态，
    在排空事件与 clear 之间到达的 set 会被清掉，订阅端就要白等一个超时。
    """
    task["events"].append(event)
    for q in list(task["subs"]):
        try:
            q.put_nowait(True)  # 队列满说明已有未消费的唤醒，忽略即可
        except asyncio.QueueFull:
            pass


async def _run_chat_task(task_id: str, body: dict[str, Any]) -> None:
    task = CHAT_TASKS[task_id]
    task["_body"] = body
    try:
        async for event in chat_events_with_tts(body, cancel=task["cancel"]):
            if task["cancel"].is_set() and event.get("status") not in ("done", "stopped"):
                break
            _publish(task, event)
        if task["cancel"].is_set():
            _publish(task, {"status": "stopped", "summary": "已停止"})
    except Exception as exc:  # noqa: BLE001
        _publish(task, {"error": f"{type(exc).__name__}: {exc}"[:300]})
    finally:
        task["done"] = True
        for q in list(task["subs"]):
            try:
                q.put_nowait(True)
            except asyncio.QueueFull:
                pass
        now = time.time()
        for key in [k for k, v in CHAT_TASKS.items() if now - v["created"] > TASK_TTL]:
            CHAT_TASKS.pop(key, None)


def _new_task(task_id: str) -> dict[str, Any]:
    return {
        "id": task_id,
        "events": [],
        "subs": set(),
        "done": False,
        "cancel": asyncio.Event(),
        "created": time.time(),
    }


async def _task_event_stream(task: dict[str, Any], request: Request, cursor: int = 0, hello: dict[str, Any] | None = None):
    q: asyncio.Queue = asyncio.Queue(maxsize=1)
    task["subs"].add(q)
    if hello is not None:
        yield sse(hello)
    try:
        while True:
            while cursor < len(task["events"]):
                yield sse({"i": cursor, **task["events"][cursor]})
                cursor += 1
            if task["done"] and cursor >= len(task["events"]):
                yield "data: [DONE]\n\n"
                return
            if await request.is_disconnected():
                return
            try:
                await asyncio.wait_for(q.get(), timeout=15.0)
            except asyncio.TimeoutError:
                yield ": ping\n\n"
    finally:
        task["subs"].discard(q)


SSE_HEADERS = {
    "Cache-Control": "no-cache, no-transform",
    "X-Accel-Buffering": "no",
    "Connection": "keep-alive",
}


@app.post("/api/chat/start")
async def chat_start(req: Request):
    """建任务 + 收流合到一个请求里，省掉一次往返（首字更早）。

    首个事件带 task_id；断线后仍可用 /api/chat/stream/{task_id} 从 0 续传。
    """
    body = await req.json()
    task_id = uuid.uuid4().hex
    task = _new_task(task_id)
    CHAT_TASKS[task_id] = task
    asyncio.create_task(_run_chat_task(task_id, body))
    return StreamingResponse(
        _task_event_stream(task, req, hello={"task_id": task_id}),
        media_type="text/event-stream",
        headers=SSE_HEADERS,
    )


@app.get("/api/chat/stream/{task_id}")
async def chat_stream(task_id: str, request: Request, from_: int = Query(0, alias="from")):
    """从第 from 条事件开始补发，新事件产生时立即推送。"""
    task = CHAT_TASKS.get(task_id)
    if not task:
        return JSONResponse({"error": "任务不存在或已过期"}, status_code=404)
    return StreamingResponse(
        _task_event_stream(task, request, max(0, int(from_))),
        media_type="text/event-stream",
        headers=SSE_HEADERS,
    )


@app.post("/api/chat/cancel")
async def chat_cancel(req: Request):
    """真正打断服务端 agent 循环：前端「停止」除了 abort fetch，还要调这个接口。
    按 task_id 或 conv_id 取消（兼容旧前端只有 conv_id 的情况）。"""
    body = await req.json()
    task_id = str(body.get("task_id") or "").strip()
    conv_id = str(body.get("conv_id") or "").strip()
    n = 0
    for tid, task in list(CHAT_TASKS.items()):
        if task.get("done"):
            continue
        b = task.get("_body") or {}
        if (task_id and tid == task_id) or (conv_id and str(b.get("conv_id") or "") == conv_id):
            task["cancel"].set()
            n += 1
    if n:
        print(f"[取消] 已标记 {n} 个任务停止", flush=True)
    return {"ok": True, "cancelled": n}


@app.post("/api/chat")
async def chat(req: Request):
    """兼容接口：直接流式返回（不落任务）。"""
    body = await req.json()

    async def gen():
        yield ": connected\n\n"
        async for event in chat_events_with_tts(body):
            yield sse(event)

    return StreamingResponse(
        gen(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache, no-transform",
            "X-Accel-Buffering": "no",
            "Connection": "keep-alive",
        },
    )


# ---------------------------------------------------------------- 语音识别
@app.post("/api/asr")
async def asr(file: UploadFile = File(...), language: str = Form("zh")):
    cfg = load_config()
    data = await file.read()
    if not data:
        return JSONResponse({"ok": False, "error": "录音内容为空"}, status_code=400)
    try:
        root = api_root(cfg)
    except ValueError as exc:
        return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)

    model = (cfg.get("asr_model") or "").strip()
    if not model:
        return JSONResponse({"ok": False, "error": "未配置语音识别模型"}, status_code=400)

    filename = file.filename or "audio.m4a"
    files = {"file": (filename, data, file.content_type or "application/octet-stream")}
    form = {"model": model}
    if language:
        form["language"] = language

    try:
        res = await http_client().post(
            f"{root}/audio/transcriptions", files=files, data=form,
            headers={"Authorization": auth_headers(cfg)["Authorization"]},
        )
        if res.status_code >= 400:
            return JSONResponse({"ok": False, "error": f"识别服务返回 {res.status_code}: {res.text[:300]}"}, status_code=200)
        payload = res.json()
        text = (payload.get("text") or "").strip()
        if not text:
            return JSONResponse({"ok": False, "error": "没有识别到语音内容"}, status_code=200)
        return JSONResponse({"ok": True, "text": text})
    except Exception as exc:  # noqa: BLE001
        return JSONResponse({"ok": False, "error": f"{type(exc).__name__}: {exc}"}, status_code=200)


# ---------------------------------------------------------------- 语音合成
@app.post("/api/tts")
async def tts(req: Request):
    body = await req.json()
    text = (body.get("text") or "").strip()
    if not text:
        return JSONResponse({"ok": False, "error": "文本为空"}, status_code=400)
    cfg = load_config()
    if not cfg.get("tts_enabled"):
        return JSONResponse({"ok": False, "error": "语音播报已关闭"}, status_code=400)
    try:
        root = api_root(cfg)
    except ValueError as exc:
        return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)

    model = (cfg.get("tts_model") or "").strip()
    if not model:
        return JSONResponse({"ok": False, "error": "未配置语音合成模型"}, status_code=400)

    payload = {
        "model": model,
        "input": text[:1000],
        "voice": body.get("voice") or cfg.get("tts_voice") or "alloy",
        "response_format": body.get("format") or "mp3",
    }
    try:
        res = await http_client().post(f"{root}/audio/speech", json=payload, headers=auth_headers(cfg))
        if res.status_code >= 400:
            return JSONResponse({"ok": False, "error": f"合成服务返回 {res.status_code}: {res.text[:300]}"}, status_code=200)
        media = res.headers.get("content-type", "audio/mpeg")
        return Response(content=res.content, media_type=media, headers={"Cache-Control": "no-store"})
    except Exception as exc:  # noqa: BLE001
        return JSONResponse({"ok": False, "error": f"{type(exc).__name__}: {exc}"}, status_code=200)


# ---------------------------------------------------------------- 生图
@app.post("/api/images")
async def api_images(req: Request):
    """文生图：正文里点「生图」开关时，前端直接调这个接口拿 data URL。"""
    try:
        body = await req.json()
    except Exception:
        return JSONResponse({"ok": False, "error": "请求体不是 JSON"}, status_code=400)
    prompt = str(body.get("prompt") or "").strip()
    if not prompt:
        return JSONResponse({"ok": False, "error": "缺少画面描述"}, status_code=400)
    cfg = normalize_config(load_config())
    cands = _image_candidates(cfg, str(body.get("model") or ""))[:4]
    if not cands:
        return JSONResponse(
            {"ok": False, "error": "没有可用的生图模型：请在「设置 → 模型」里给支持生图的运营商添加生图模型（如硅基流动 Kwai-Kolors/Kolors、智谱 cogview-4），并在模型能力里勾选「生图」"},
            status_code=400,
        )
    errs: list[str] = []
    images: list[str] = []
    used_model = ""
    for prov, model in cands:
        try:
            images = await generate_images(prov, model, prompt)
            used_model = model
            break
        except Exception as exc:  # noqa: BLE001
            errs.append(f"{prov.get('name') or prov.get('id')}/{model}：{type(exc).__name__} {str(exc)[:110]}")
    if not images:
        return JSONResponse(
            {"ok": False, "error": (f"生图失败，已依次尝试 {len(cands)} 个模型 —— " + "；".join(errs))[:300]},
            status_code=200,
        )
    return JSONResponse({"ok": True, "model": used_model, "images": images})


# ---------------------------------------------------------------- MCP 扩展工具
_mcp_pending: set[str] = set()


def _kick_mcp(name: str) -> None:
    """后台惰性连接某服务器（去重），不阻塞当前请求；结果写回实例状态，设置页轮询可见。"""
    if name in _mcp_pending:
        return
    s = _mcp.get(name)
    if s is None or not s.enabled():
        return
    _mcp_pending.add(name)

    async def _run() -> None:
        try:
            await s.ensure()
        except Exception:
            pass  # 错误已记在 s.error，设置页会显示
        finally:
            _mcp_pending.discard(name)

    try:
        asyncio.get_running_loop().create_task(_run())
    except RuntimeError:
        _mcp_pending.discard(name)


# 插件「已验证可用」缓存：连接成功不代表工具真能跑（搜索类尤其明显）。
# 一次轻量只读调用的结果按服务器缓存，状态接口直接带出去给界面显示。
_MCP_VERIFY_CACHE: dict[str, dict[str, Any]] = {}


def _mcp_verify_spec(name: str, s: mcpclient.BaseMcpServer) -> dict[str, Any] | None:
    """挑一个无副作用的最小调用来验活；没把握就返回 None，不瞎调陌生工具。"""
    tools = {str(t.get("name") or ""): t for t in (s.tools or [])}
    safe = {
        "files": ("list_directory", {"path": "."}),
        "thinking": ("sequentialthinking", {
            "thought": "连接验证", "thoughtNumber": 1, "totalThoughts": 1, "nextThoughtNeeded": False,
        }),
        "memory": ("read_graph", {}),
        "web-search": ("duckduckgo_web_search", {"query": "test"}),
        "web_search": ("duckduckgo_web_search", {"query": "test"}),
        "everything": ("echo", {"message": "ping"}),
    }
    hit = safe.get(str(name))
    if hit and hit[0] in tools:
        return {"tool": hit[0], "args": hit[1]}
    # 通用兜底：只挑名字像只读、且不需要必填参数的工具
    for kw in ("echo", "list", "read", "status"):
        for t in (s.tools or []):
            tn = str(t.get("name") or "")
            if kw in tn.lower() and not ((t.get("inputSchema") or {}).get("required") or []):
                return {"tool": tn, "args": {}}
    return None


def _mcp_view(s: mcpclient.BaseMcpServer) -> dict[str, Any]:
    """单个服务器给设置页看的状态（环境变量/请求头只给键名，不回显值）。"""
    cfg = s.cfg
    v = _MCP_VERIFY_CACHE.get(s.name) or {}
    return {
        "name": s.name,
        "transport": "http" if cfg.get("url") else "stdio",
        "enabled": s.enabled(),
        "status": s.status,
        "error": s.error,
        "connecting": s.name in _mcp_pending,
        "command": str(cfg.get("command") or ""),
        "args": [str(a) for a in (cfg.get("args") or [])],
        "url": str(cfg.get("url") or ""),
        "env_keys": sorted((cfg.get("env") or {}).keys()),
        "header_keys": sorted((cfg.get("headers") or {}).keys()),
        "desc": s.describe(),
        "verified": v.get("verified"),
        "verify_ms": v.get("ms"),
        "verify_at": v.get("at"),
        "verify_tool": v.get("tool"),
        "verify_error": v.get("error"),
        "tools": [{"name": t.get("name"), "description": str(t.get("description") or "")[:160]} for t in (s.tools or [])],
        "log": s.log_tail(),
        "stderr": s.stderr_tail(),
    }


def _mcp_parse_entry(body: dict[str, Any], name: str) -> tuple[dict[str, Any], str]:
    """把添加/编辑表单整理成 config 里的一条服务器定义；返回 (定义, 错误信息)。"""
    entry: dict[str, Any] = {"name": name, "enabled": body["enabled"] if isinstance(body.get("enabled"), bool) else True}
    url = str(body.get("url") or "").strip()
    if url:
        if not re.match(r"^https?://", url):
            return entry, "地址必须以 http:// 或 https:// 开头"
        entry["url"] = url
        if isinstance(body.get("headers"), dict):
            entry["headers"] = {str(k).strip(): str(v) for k, v in body["headers"].items() if str(k).strip()}
        return entry, ""
    command = str(body.get("command") or "").strip()
    if not command:
        return entry, "程序型服务器需要启动命令（或改用网址接入）"
    entry["command"] = command
    raw_args = body.get("args")
    if isinstance(raw_args, list):
        args = [str(a) for a in raw_args]
    elif isinstance(raw_args, str) and raw_args.strip():
        text = raw_args.strip()
        if text.startswith("["):
            try:
                parsed = json.loads(text)
            except Exception:
                return entry, "参数不是合法的 JSON 数组，如 [\"-y\",\"包名\"]"
            if not isinstance(parsed, list):
                return entry, "参数必须是 JSON 数组，如 [\"-y\",\"包名\"]"
            args = [str(a) for a in parsed]
        else:
            # 图省事的写法：直接一行参数，按空格拆（带空格的路径请用 JSON 数组写法）
            args = text.split()
    else:
        args = []
    entry["args"] = args
    if isinstance(body.get("env"), dict):
        entry["env"] = {str(k).strip(): str(v) for k, v in body["env"].items() if str(k).strip()}
    return entry, ""


def _mcp_parse_config_json(text: str) -> list[dict[str, Any]]:
    """解析用户粘贴的一段 MCP 配置，兼容几种常见写法：
    1) Claude Desktop / Cursor：{"mcpServers": {"名字": {"command": "...", "args": [...], "env": {...}}}}
    2) VS Code 等：{"servers": {...}}，条目可能是 {"type":"stdio",...} 或 {"type":"http","url":...}
    3) 单个服务器：{"command": "...", "args": [...]} 或 {"url": "..."}
    4) 本助手的数组格式：[{"name": ..., "command": ...}]
    Windows 写法 {"command":"cmd","args":["/c","npx",...]} 原样可用。
    """
    text = (text or "").strip()
    if text.startswith("```"):  # 从聊天里复制的代码块，去掉围栏
        text = re.sub(r"^```[a-zA-Z]*\s*", "", text)
        text = re.sub(r"\s*```$", "", text)
    obj = json.loads(text)
    entries: list[tuple[str, dict[str, Any]]] = []
    if isinstance(obj, list):
        entries = [(str(d.get("name") or ""), d) for d in obj if isinstance(d, dict)]
    elif isinstance(obj, dict):
        container = None
        for k in ("mcpServers", "mcp-servers", "mcp_servers", "servers"):
            if isinstance(obj.get(k), dict):
                container = obj[k]
                break
        if container is not None:
            entries = [(str(n), d) for n, d in container.items() if isinstance(d, dict)]
        elif "command" in obj or "url" in obj or "serverUrl" in obj or "server_url" in obj:
            entries = [("", obj)]
        else:
            raise ValueError("没认出服务器：需要 mcpServers（或 servers）字段，或者直接是一个带 command / url 的对象")
    else:
        raise ValueError("JSON 最外层必须是对象或数组")
    out: list[dict[str, Any]] = []
    for raw_name, d in entries:
        if str(d.get("disabled") or "").lower() in ("1", "true", "yes"):
            continue  # 原配置里停用的不导入
        url = str(d.get("url") or d.get("serverUrl") or d.get("server_url") or "").strip()
        name = mcpclient.sanitize_name(raw_name or d.get("name") or d.get("displayName") or "")
        if url or str(d.get("type") or "").lower() in ("http", "sse", "streamable-http", "streamablehttp"):
            if not url:
                continue
            if not name:
                name = mcpclient.sanitize_name(urllib.parse.urlparse(url).netloc.split(":")[0] or "remote")
            headers = d.get("headers") if isinstance(d.get("headers"), dict) else {}
            out.append({"name": name, "url": url, "headers": {str(k): str(v) for k, v in headers.items()}})
            continue
        command = str(d.get("command") or "").strip()
        args = [str(a) for a in (d.get("args") or [])] if isinstance(d.get("args"), list) else []
        if not command:
            continue
        if not name:
            # 没写名字就从包名猜：@scope/pkg、mcp-server-xxx、路径里的最后一段
            pkg = next((a for a in args if isinstance(a, str) and (a.startswith("@") or a.startswith("mcp-") or "/" in a or "\\" in a)), "")
            name = mcpclient.sanitize_name(os.path.basename(pkg.replace("\\", "/")) or command)
        env = d.get("env") if isinstance(d.get("env"), dict) else {}
        out.append({"name": name, "command": command, "args": args, "env": {str(k): str(v) for k, v in env.items()}})
    return out


def _mcp_presets() -> list[dict[str, Any]]:
    """推荐服务器：本机已装好包的一键接入；需要 Key 的只预填表单，由用户补 Key。"""
    node = mcpclient.BUNDLED_NODE / ("node.exe" if sys.platform == "win32" else "node")
    pkgs = BASE_DIR / "tools" / "mcp-packages" / "node_modules"
    data_dir = DATA_DIR / "mcp_files"
    data_dir.mkdir(exist_ok=True)

    def run(pkg: str, *args: str) -> dict[str, Any]:
        index = pkgs / pkg / "dist" / "index.js"
        if node.exists() and index.exists():
            return {"command": str(node), "args": [str(index), *args]}
        return {"command": "npx", "args": ["-y", pkg, *args]}

    return [
        {
            "id": "filesystem",
            "title": "本地文件",
            "name": "files",
            "desc": "文件沙盒：读写服务端 mcp_files 目录里的临时文件（不是你的项目文件夹；改项目代码请用「工作区」）。",
            "needs_key": "",
            **run("@modelcontextprotocol/server-filesystem", str(data_dir)),
        },
        {
            "id": "memory",
            "title": "知识图谱记忆",
            "name": "memory",
            "desc": "把人物、事件、偏好记成「实体-关系」图谱，随对话越用越懂你（第二大脑的雏形）。",
            "needs_key": "",
            "env": {"MEMORY_FILE_PATH": str(data_dir / "memory.json")},
            **run("@modelcontextprotocol/server-memory"),
        },
        {
            "id": "sequential-thinking",
            "title": "顺序思考",
            "name": "thinking",
            "desc": "让模型分步推演复杂问题（数学、方案比较），不接入外部数据。",
            "needs_key": "",
            **run("@modelcontextprotocol/server-sequential-thinking"),
        },
        {
            "id": "amap",
            "title": "高德地图",
            "name": "amap",
            "desc": "查地点、算路线、看天气。需要先在高德开放平台申请一个「Web服务」Key。",
            "needs_key": "AMAP_MAPS_API_KEY",
            "command": "npx",
            "args": ["-y", "@amap/amap-maps-mcp-server"],
        },
        {
            "id": "github",
            "title": "GitHub（远程）",
            "name": "github",
            "desc": "读仓库、看 Issue/PR。GitHub 官方托管，用网址 + 令牌接入（示范 HTTP 方式）。",
            "needs_key": "GITHUB_PAT",
            "url": "https://api.githubcopilot.com/mcp/",
            "header_key": "Authorization",
            "header_value_prefix": "Bearer ",
        },
    ]


@app.get("/api/mcp")
async def mcp_status():
    """全部 MCP 服务器的状态快照。没连过的在后台惰性启动，接口立刻返回，前端轮询到「连接中」消失为止。"""
    _mcp.configure(load_config())
    for s in _mcp.servers.values():
        if not s.enabled():
            continue
        if s.status == "running" and not s.alive():  # 进程悄悄挂了：标成未启动并拉起
            s.status = "stopped"
            s.error = "服务器进程已退出，正在自动重启"
            s.note("检测到进程已退出，自动重启")
        if s.status == "stopped":
            _kick_mcp(s.name)
    return JSONResponse([_mcp_view(s) for s in _mcp.servers.values()], headers={"Cache-Control": "no-store"})


@app.post("/api/mcp/servers/{name}/verify")
async def mcp_verify(name: str):
    """验活：跑一次无副作用的最小工具调用，区分「连上了」和「真能用」。"""
    _mcp.configure(load_config())
    s = _mcp.get(name)
    if s is None:
        return JSONResponse({"ok": False, "error": "插件不存在"}, status_code=404)
    if not s.enabled():
        return JSONResponse({"ok": False, "error": "插件已停用"}, status_code=400)
    try:
        await _mcp.ensure(name)
    except Exception as exc:  # noqa: BLE001
        out = {"ok": False, "verified": False, "error": str(exc)[:200]}
        _MCP_VERIFY_CACHE[name] = {**out, "at": time.time()}
        return JSONResponse(out)
    spec = _mcp_verify_spec(name, s)
    if not spec:
        return JSONResponse({"ok": False, "verified": None, "error": "没有可安全试用的只读工具，跳过自动验证"})
    t0 = time.time()
    try:
        r = await _mcp.call(name, spec["tool"], spec["args"], timeout=25)
        text = ""
        if isinstance(r, dict):
            for c in r.get("content") or []:
                if isinstance(c, dict) and c.get("type") == "text":
                    text += str(c.get("text") or "")
        if (isinstance(r, dict) and r.get("isError")) or text.strip().lower().startswith("error:"):
            raise RuntimeError(text.strip()[:200] or "工具返回错误")
        out = {"ok": True, "verified": True, "tool": spec["tool"], "ms": int((time.time() - t0) * 1000), "error": ""}
    except Exception as exc:  # noqa: BLE001
        out = {"ok": False, "verified": False, "tool": spec["tool"], "ms": int((time.time() - t0) * 1000), "error": str(exc)[:200]}
    _MCP_VERIFY_CACHE[name] = {**out, "at": time.time()}
    return JSONResponse(out)


@app.get("/api/mcp/discovered")
async def mcp_discovered(ws_id: str = ""):
    """发现工作区 .mcp.json / .aivoice/mcp.json 里的项目级 MCP 服务器（只读，不改全局配置）。"""
    wsrow = _ws_get(ws_id)
    if not wsrow:
        return JSONResponse({"ok": False, "error": "工作区不存在"}, status_code=404)
    items = mcpconfig.discover_project_mcp(str(wsrow["path"]))
    return JSONResponse({"ok": True, "items": items})


@app.get("/api/mcp/all")
async def mcp_all(ws_id: str = ""):
    """统一视图：用户级 + 当前工作区发现的项目级（项目同名覆盖用户）。带 scope/source/enabled。"""
    cfg = load_config()
    wsrow = _ws_get(ws_id)
    proj = mcpconfig.discover_project_mcp(str(wsrow["path"])) if wsrow else []
    merged = mcpconfig.merge_mcp(cfg.get("mcp_servers") or [], proj, cfg.get("mcp_disabled") or [])
    return JSONResponse({"ok": True, "items": merged})


@app.post("/api/mcp/validate")
async def mcp_validate(req: Request):
    """保存前校验一条 MCP 定义，前端可实时给出错误提示。"""
    try:
        body = await req.json()
    except Exception:
        return JSONResponse({"ok": False, "error": "请求体不是 JSON"}, status_code=400)
    ok, err = mcpconfig.validate_entry(body)
    return JSONResponse({"ok": ok, "error": err})


@app.post("/api/mcp/servers/{name}/scope")
async def mcp_set_scope(name: str, req: Request):
    """把用户级服务器切到 project 作用域（写入项目 .mcp.json）或切回 user。"""
    try:
        body = await req.json()
    except Exception:
        return JSONResponse({"ok": False, "error": "请求体不是 JSON"}, status_code=400)
    ws_id = str(body.get("ws_id") or "")
    wsrow = _ws_get(ws_id)
    if not wsrow:
        return JSONResponse({"ok": False, "error": "工作区不存在"}, status_code=404)
    cfg = load_config()
    srv = next((s for s in (cfg.get("mcp_servers") or []) if str(s.get("name")) == name), None)
    if not srv:
        return JSONResponse({"ok": False, "error": "用户级没有这个服务器"}, status_code=404)
    scope = str(body.get("scope") or "project")
    base = Path(str(wsrow["path"]))
    f = base / ".mcp.json"
    try:
        obj = json.loads(f.read_text(encoding="utf-8")) if f.is_file() else {}
    except (ValueError, OSError):
        obj = {}
    container = obj.setdefault("mcpServers", {})
    if scope == "project":
        container[name] = {k: v for k, v in srv.items() if k in ("command", "args", "env", "url", "headers") and v}
        cfg["mcp_servers"] = [s for s in cfg["mcp_servers"] if str(s.get("name")) != name]
    else:
        container.pop(name, None)
        cfg.setdefault("mcp_servers", []).append(srv)
    f.write_text(json.dumps(obj, ensure_ascii=False, indent=2), encoding="utf-8")
    save_config(cfg)
    _mcp.configure(cfg)
    return JSONResponse({"ok": True, "scope": scope})


@app.get("/api/mcp/presets")
async def mcp_presets():
    return JSONResponse(_mcp_presets(), headers={"Cache-Control": "no-store"})


@app.post("/api/mcp/servers")
async def mcp_add_server(req: Request):
    """添加/更新一个 MCP 服务器并立刻尝试连接。"""
    try:
        body = await req.json()
    except Exception:
        return JSONResponse({"ok": False, "error": "请求体不是 JSON"}, status_code=400)
    if not isinstance(body, dict):
        return JSONResponse({"ok": False, "error": "请求体必须是 JSON 对象"}, status_code=400)
    name = mcpclient.sanitize_name(str(body.get("name") or "").strip())[:32]
    if not re.match(r"^[A-Za-z0-9_-]{1,32}$", name):
        return JSONResponse({"ok": False, "error": "名称只允许字母、数字、- 和 _（1-32 位）"}, status_code=400)
    entry, err = _mcp_parse_entry(body, name)
    if err:
        return JSONResponse({"ok": False, "error": err}, status_code=400)
    cfg = load_config()
    old = [s for s in (cfg.get("mcp_servers") or []) if isinstance(s, dict)]
    servers = [s for s in old if s.get("name") != name]
    replaced = len(servers) != len(old)
    if replaced:
        # 编辑时密钥不回显：提交上来的空值表示「保持原值」
        prev = next(s for s in old if s.get("name") == name)
        for field in ("env", "headers"):
            merged = {**(prev.get(field) or {}), **{k: v for k, v in (entry.get(field) or {}).items() if v != ""}}
            if merged:
                entry[field] = merged
    servers.append(entry)
    cfg["mcp_servers"] = servers
    save_config(cfg)
    _mcp.configure(cfg)
    err = ""
    try:
        await _mcp.ensure(name)
    except Exception as exc:  # noqa: BLE001
        err = str(exc)[:300]
    s = _mcp.get(name)
    return JSONResponse({
        "ok": bool(s and s.status == "running"),
        "error": err,
        "replaced": replaced,
        "status": s.status if s else "missing",
        "tools": [t.get("name") for t in (s.tools if s else []) or []],
    })


@app.post("/api/mcp/servers/import")
async def mcp_import_servers(req: Request):
    """粘贴一段 MCP 配置 JSON（Claude Desktop / VS Code / 单个服务器 / 本助手数组），批量导入并连接。"""
    try:
        body = await req.json()
    except Exception:
        return JSONResponse({"ok": False, "error": "请求体不是 JSON"}, status_code=400)
    try:
        entries = _mcp_parse_config_json(str(body.get("text") or ""))
    except Exception as exc:  # noqa: BLE001
        return JSONResponse({"ok": False, "error": f"没认出这段配置：{str(exc)[:160]}"}, status_code=400)
    if not entries:
        return JSONResponse({"ok": False, "error": "这段配置里没有可导入的服务器"}, status_code=400)
    return JSONResponse(await _mcp_import_entries(entries))


@app.post("/api/mcp/servers/{name}/toggle")
async def mcp_toggle_server(name: str):
    """启用/停用一个服务器；停用会立刻收掉它的进程。"""
    cfg = load_config()
    target = next((s for s in (cfg.get("mcp_servers") or []) if isinstance(s, dict) and s.get("name") == name), None)
    if target is None:
        return JSONResponse({"ok": False, "error": "没有这个名字的服务器"}, status_code=404)
    target["enabled"] = target.get("enabled") is False
    save_config(cfg)
    _mcp.configure(cfg)
    err = ""
    if target["enabled"]:
        try:
            await _mcp.ensure(name)
        except Exception as exc:  # noqa: BLE001
            err = str(exc)[:300]
    return JSONResponse({"ok": True, "enabled": target["enabled"], "error": err})


@app.post("/api/mcp/servers/{name}/reconnect")
async def mcp_reconnect_server(name: str):
    """强制重连：停掉旧会话再重新握手、重拉工具列表。"""
    _mcp.configure(load_config())
    s = _mcp.get(name)
    if s is None:
        return JSONResponse({"ok": False, "error": "没有这个名字的服务器"}, status_code=404)
    err = ""
    try:
        await s.restart()
    except Exception as exc:  # noqa: BLE001
        err = str(exc)[:300]
    return JSONResponse({
        "ok": s.status == "running",
        "error": err,
        "status": s.status,
        "tools": [t.get("name") for t in s.tools or []],
    })


@app.delete("/api/mcp/servers/{name}")
async def mcp_del_server(name: str):
    cfg = load_config()
    old = [s for s in (cfg.get("mcp_servers") or []) if isinstance(s, dict)]
    servers = [s for s in old if s.get("name") != name]
    if len(servers) == len(old):
        return JSONResponse({"ok": False, "error": "没有这个名字的服务器"}, status_code=404)
    cfg["mcp_servers"] = servers
    save_config(cfg)
    _mcp.configure(cfg)  # configure 会顺手停掉被删服务器的进程
    return JSONResponse({"ok": True})


# ---------------------------------------------------------------- 市场与导入（SKILL.md / MCP 链接 / 市场索引）


def _skill_urls(u: str) -> list[str]:
    """技能链接的候选直链：已指向 .md 文件的直接用；/tree/ 目录链接与仓库根链接自动补常见分支下的 SKILL.md
    （blob→raw 转换交给 _fetch_url_text，这里统一给 blob 形式即可）。"""
    u = (u or "").strip().rstrip("/")
    if re.search(r"\.(md|markdown)$", u.split("?")[0]) or "/blob/" in u or "/raw/" in u:
        return [u]
    out: list[str] = []
    m = re.match(r"^(https://(?:github|gitee)\.com/[^/]+/[^/]+)/tree/([^/]+)/?(.*)$", u)
    if m:
        base, branch, sub = m.group(1), m.group(2), m.group(3).strip("/")
        sub = sub + "/" if sub else ""
        out.append(f"{base}/blob/{branch}/{sub}SKILL.md")
        other = "master" if branch == "main" else "main"
        out.append(f"{base}/blob/{other}/{sub}SKILL.md")
        return out
    m = re.match(r"^(https://github\.com/[^/]+/[^/]+)", u)
    if m:
        out += [f"{m.group(1)}/blob/main/SKILL.md", f"{m.group(1)}/blob/master/SKILL.md"]
    m = re.match(r"^(https://gitee\.com/[^/]+/[^/]+)", u)
    if m:
        out += [f"{m.group(1)}/blob/main/SKILL.md", f"{m.group(1)}/blob/master/SKILL.md"]
    return out or [u]


def _parse_skill_md(text: str) -> dict[str, Any]:
    """解析 SKILL.md：完整 YAML frontmatter（name/description/allowed-tools/version + 多行块）。
    委托给 skills 模块；返回字段兼容旧调用方（name/desc/content），额外带 allowed_tools/version。"""
    sk = skills_mod.skill_from_md(text, source="import")
    return {
        "name": sk["name"], "desc": sk["desc"], "content": sk["content"],
        "allowed_tools": sk["allowed_tools"], "version": sk["version"],
    }


async def _fetch_url_text(url: str, timeout: float = 15.0) -> str:
    """拉取一个 URL 的文本。GitHub blob 自动转 raw；raw.githubusercontent 直连失败换 gh-proxy 镜像。
    timeout 可按场景收紧：市场索引要求秒开，导入技能/配置才用默认 15s。"""
    u = str(url or "").strip()
    if not re.match(r"^https?://", u):
        raise ValueError("链接必须是 http(s) 地址")
    m = re.match(r"^https://github\.com/([^/]+)/([^/]+)/blob/([^/]+)/(.+)$", u)
    if m:
        u = f"https://raw.githubusercontent.com/{m.group(1)}/{m.group(2)}/{m.group(3)}/{m.group(4)}"
    m = re.match(r"^https://gitee\.com/([^/]+)/([^/]+)/blob/([^/]+)/(.+)$", u)
    if m:
        u = f"https://gitee.com/{m.group(1)}/{m.group(2)}/raw/{m.group(3)}/{m.group(4)}"
    candidates = [u]
    if "raw.githubusercontent.com" in u:
        candidates.append("https://gh-proxy.com/" + u)
    last_err = ""
    for cu in candidates:
        try:
            # follow_redirects：Gitee raw 会 302 到带签名的 CDN 地址，必须跟着走
            r = await http_client().get(cu, headers={"User-Agent": "aivoice-import"}, timeout=timeout, follow_redirects=True)
            if r.status_code == 200 and r.text.strip():
                return r.text
            last_err = f"HTTP {r.status_code}"
        except Exception as exc:  # noqa: BLE001
            last_err = str(exc)[:200]
    raise ValueError(f"拉取失败（{last_err}）")


async def _mcp_import_entries(entries: list[dict[str, Any]]) -> dict[str, Any]:
    """把解析出的 MCP 服务器条目批量落库并连接（粘贴导入与链接导入共用）。"""
    cfg = load_config()
    servers = [s for s in (cfg.get("mcp_servers") or []) if isinstance(s, dict)]
    existing = {str(s.get("name")) for s in servers}
    results: list[dict[str, Any]] = []
    added: list[str] = []
    for e in entries:
        name = str(e.get("name") or "")
        if not re.match(r"^[A-Za-z0-9_-]{1,32}$", name):
            results.append({"name": name or "（未命名）", "ok": False, "error": "名字不合法（只能字母/数字/-/_）"})
        elif name in existing:
            results.append({"name": name, "ok": False, "error": "已有同名服务器，未覆盖"})
        else:
            existing.add(name)
            added.append(name)
            servers.append({**e, "enabled": True})
    if added:
        cfg["mcp_servers"] = servers
        save_config(cfg)
        _mcp.configure(cfg)

    async def _connect(n: str) -> dict[str, Any]:
        err = ""
        try:
            await _mcp.ensure(n)
        except Exception as exc:  # noqa: BLE001
            err = str(exc)[:300]
        s = _mcp.get(n)
        return {"name": n, "ok": bool(s and s.status == "running"), "error": err, "tools": len(s.tools) if s else 0}

    results += await asyncio.gather(*(_connect(n) for n in added))
    return {"ok": any(r["ok"] for r in results), "results": results}


@app.post("/api/skills/import")
async def skills_import(req: Request):
    """导入技能：body {text}（SKILL.md 全文）或 {url}（指向 SKILL.md / 技能仓库的链接）。同名技能直接更新。"""
    try:
        body = await req.json()
    except Exception:
        return JSONResponse({"ok": False, "error": "请求体不是 JSON"}, status_code=400)
    text = str(body.get("text") or "").strip()
    url = str(body.get("url") or "").strip()
    fname = str(body.get("file") or "").strip()
    try:
        if not text and fname:
            # 随包分发的市场技能文件（离线安装）：只允许 market/skills/ 下的单层 .md 文件名
            if not re.match(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,80}\.md$", fname):
                return JSONResponse({"ok": False, "error": "file 参数不合法"}, status_code=400)
            fp = BASE_DIR / "market" / "skills" / fname
            if not fp.exists():
                return JSONResponse({"ok": False, "error": f"市场文件不存在：{fname}"}, status_code=404)
            text = fp.read_text("utf-8")
        if not text:
            if not url:
                return JSONResponse({"ok": False, "error": "text / url / file 至少给一个"}, status_code=400)
            errs: list[str] = []
            text = ""
            for cu in _skill_urls(url):
                try:
                    t = await _fetch_url_text(cu)
                    _parse_skill_md(t)  # 能解析才算命中
                    text = t
                    break
                except Exception as exc:  # noqa: BLE001
                    errs.append(f"{cu}: {str(exc)[:100]}")
            if not text:
                return JSONResponse({"ok": False, "error": "拉取/解析失败：" + "；".join(errs[:3])}, status_code=400)
        parsed = _parse_skill_md(text)
    except ValueError as exc:
        return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)
    cfg = load_config()
    skills = _skills_norm(cfg)
    target = next((s for s in skills if str(s.get("name")) == parsed["name"]), None)
    if target is None:
        sid = "sk" + secrets.token_urlsafe(6).replace("-", "_").replace("=", "")[:10]
        skills.append(
            {"id": sid, "name": parsed["name"], "desc": parsed["desc"], "content": parsed["content"],
             "allowed_tools": parsed.get("allowed_tools") or [], "version": parsed.get("version") or "",
             "enabled": True, "ts": int(time.time())}
        )
        updated = False
    else:
        sid = str(target.get("id"))
        target["desc"] = parsed["desc"]
        target["content"] = parsed["content"]
        target["allowed_tools"] = parsed.get("allowed_tools") or []
        target["version"] = parsed.get("version") or ""
        target["ts"] = int(time.time())
        updated = True
    cfg["skills"] = skills
    save_config(cfg)
    return JSONResponse({"ok": True, "id": sid, "name": parsed["name"], "updated": updated})


@app.post("/api/mcp/servers/import-url")
async def mcp_import_url(req: Request):
    """从链接导入 MCP 服务器：拉取 JSON（Claude Desktop / VS Code / 单服务器 / 本助手格式）后批量导入并连接。"""
    try:
        body = await req.json()
    except Exception:
        return JSONResponse({"ok": False, "error": "请求体不是 JSON"}, status_code=400)
    url = str(body.get("url") or "").strip()
    if not url:
        return JSONResponse({"ok": False, "error": "缺少 url"}, status_code=400)
    try:
        text = await _fetch_url_text(url)
    except ValueError as exc:
        return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)
    try:
        entries = _mcp_parse_config_json(text)
    except Exception as exc:  # noqa: BLE001
        return JSONResponse({"ok": False, "error": f"没认出这段配置：{str(exc)[:160]}"}, status_code=400)
    if not entries:
        return JSONResponse({"ok": False, "error": "这段配置里没有可导入的服务器"}, status_code=400)
    return JSONResponse(await _mcp_import_entries(entries))


# 插件中心每次打开都会拉 /api/market。在线索引偶发慢（旧版每次等到 15s 超时才退本地），
# 这里做 5 分钟 TTL 缓存 + 4s 短超时：首次最坏 4s，之后秒开；手动重试走 ?refresh=1。
_MARKET_CACHE_TTL = 300.0
_MARKET_CACHE: dict[str, Any] = {"at": 0.0, "payload": None}


@app.get("/api/market")
async def market_list(request: Request):
    """拉取市场索引（market_url 指向的 JSON，默认是作者 Gitee 仓库里可随时编辑的清单）。

    在线拉取失败（断网 / Gitee 抽风）时退回随包分发的本地索引 market/index.json，
    插件中心永远有内容可看；技能条目带 file 字段，离线也能直接安装。
    """
    force = request.query_params.get("refresh") == "1"
    cached = _MARKET_CACHE.get("payload")
    if not force and cached and time.time() - float(_MARKET_CACHE.get("at") or 0) < _MARKET_CACHE_TTL:
        return JSONResponse(cached, headers={"Cache-Control": "no-store"})
    cfg = load_config()
    j: dict[str, Any] | None = None
    err = ""
    url = str(cfg.get("market_url") or "").strip()
    if url:
        try:
            j = json.loads(await _fetch_url_text(url, timeout=4.0))
        except Exception as exc:  # noqa: BLE001
            err = str(exc)[:160]
        if j is not None and not isinstance(j, dict):
            return JSONResponse({"ok": False, "error": "市场索引不是合法 JSON"}, status_code=502)
    source = "online"
    if j is None:
        local = BASE_DIR / "market" / "index.json"
        if not local.exists():
            return JSONResponse({"ok": False, "error": f"市场暂不可达：{err or '未配置 market_url'}"}, status_code=502)
        try:
            j = json.loads(local.read_text("utf-8"))
        except Exception:
            return JSONResponse({"ok": False, "error": "本地市场索引损坏"}, status_code=500)
        source = "local"
    skills = [s for s in (j.get("skills") or []) if isinstance(s, dict) and s.get("title") and (s.get("url") or s.get("file"))]
    mcp = [s for s in (j.get("mcp") or []) if isinstance(s, dict) and s.get("title") and isinstance(s.get("config"), dict)]
    # 在线索引之上合并随包目录：本地有而在线没有的条目（按 title 去重）也一并给出，
    # 新增的内置条目不用等 Gitee 索引更新就能上架，断网时也永远是全量目录。
    added = 0
    local_idx = BASE_DIR / "market" / "index.json"
    if local_idx.exists():
        try:
            lj = json.loads(local_idx.read_text("utf-8"))
            seen_t = {str(s.get("title")) for s in skills}
            for s in lj.get("skills") or []:
                if isinstance(s, dict) and s.get("title") and (s.get("url") or s.get("file")) and str(s.get("title")) not in seen_t:
                    skills.append(s)
                    seen_t.add(str(s.get("title")))
                    added += 1
            seen_m = {str(s.get("title")) for s in mcp}
            for s in lj.get("mcp") or []:
                if isinstance(s, dict) and s.get("title") and isinstance(s.get("config"), dict) and str(s.get("title")) not in seen_m:
                    mcp.append(s)
                    seen_m.add(str(s.get("title")))
                    added += 1
        except Exception:
            pass
    if added and source == "online":
        source = "online+local"
    payload = {"ok": True, "source": source, "skills": skills[:100], "mcp": mcp[:100]}
    _MARKET_CACHE["at"] = time.time()
    _MARKET_CACHE["payload"] = payload
    return JSONResponse(payload, headers={"Cache-Control": "no-store"})


# ---------------------------------------------------------------- 技能插件（插件中心）


def _skills_norm(cfg: dict[str, Any]) -> list[dict[str, Any]]:
    out = cfg.get("skills")
    if not isinstance(out, list):
        out = []
        cfg["skills"] = out
    return [s for s in out if isinstance(s, dict)]


@app.get("/api/skills")
async def skills_list():
    cfg = load_config()
    return JSONResponse(_skills_norm(cfg), headers={"Cache-Control": "no-store"})


@app.get("/api/skills/suggestions")
async def skills_suggestions():
    """技能自动沉淀的历史建议（已弹过但用户可能没采纳的），供前端列表展示。
    SSE 里也会实时推 skill_suggest 事件；这个接口用于「错过后回看」。"""
    out = [
        {"pattern": list(p), "count": c}
        for p, c in _SKILL_TRACKER.patterns.most_common(12)
        if c >= skillauto.MIN_REPEAT
    ]
    return JSONResponse({"ok": True, "items": out})


@app.post("/api/skills/dismiss")
async def skills_dismiss(req: Request):
    """忽略某条技能建议（记入 suggested，不再重复弹）。"""
    try:
        body = await req.json()
    except Exception:
        return JSONResponse({"ok": False, "error": "无效 JSON"}, status_code=400)
    pat = body.get("pattern") if isinstance(body, dict) else None
    if isinstance(pat, list) and all(isinstance(x, str) for x in pat):
        _SKILL_TRACKER.suggested.add(tuple(pat))
    return JSONResponse({"ok": True})


@app.get("/api/skills/discovered")
async def skills_discovered(ws_id: str = ""):
    """列出工作区目录里自动发现的技能（.aivoice/skills/、skills/、.claude/skills/）。"""
    wsrow = _ws_get(ws_id)
    if not wsrow:
        return JSONResponse({"ok": False, "error": "工作区不存在"}, status_code=404)
    try:
        items = skills_mod.discover_project_skills(str(wsrow["path"]))
        return JSONResponse({"ok": True, "items": [{"name": s["name"], "desc": s["desc"], "path": s["path"],
                                                   "allowed_tools": s["allowed_tools"], "version": s["version"]} for s in items]})
    except Exception as exc:  # noqa: BLE001
        return JSONResponse({"ok": False, "error": str(exc)}, status_code=500)


@app.get("/api/skills/all")
async def skills_all(ws_id: str = ""):
    """用户技能 + 项目发现技能的合并视图（模型实际看到的清单）。"""
    cfg = load_config()
    wsrow = _ws_get(ws_id)
    proj = skills_mod.discover_project_skills(str(wsrow["path"])) if wsrow else []
    merged = skills_mod.merge_skills(_skills_norm(cfg), proj)
    return JSONResponse({"ok": True, "items": [
        {"name": s["name"], "desc": s.get("desc", ""), "scope": s.get("scope", ""),
         "path": s.get("path", ""), "enabled": s.get("enabled", True)} for s in merged
    ]})


@app.post("/api/skills")
async def skills_save(req: Request):
    """新增/更新一个技能插件。body: {id?, name, desc?, content, enabled?}"""
    try:
        body = await req.json()
    except Exception:
        return JSONResponse({"ok": False, "error": "请求体不是 JSON"}, status_code=400)
    if not isinstance(body, dict):
        return JSONResponse({"ok": False, "error": "请求体必须是 JSON 对象"}, status_code=400)
    name = str(body.get("name") or "").strip()[:40]
    if not name:
        return JSONResponse({"ok": False, "error": "技能名称不能为空"}, status_code=400)
    content = str(body.get("content") or "").strip()
    if not content:
        return JSONResponse({"ok": False, "error": "技能内容（提示词）不能为空"}, status_code=400)
    desc = str(body.get("desc") or "").strip()[:120]
    enabled = body.get("enabled") if isinstance(body.get("enabled"), bool) else True
    sid = str(body.get("id") or "").strip()
    cfg = load_config()
    skills = _skills_norm(cfg)
    if sid:
        target = next((s for s in skills if s.get("id") == sid), None)
        if target is None:
            return JSONResponse({"ok": False, "error": "技能不存在或已被删除"}, status_code=404)
        target["name"] = name
        target["desc"] = desc
        target["content"] = content[:20000]
        target["enabled"] = enabled
        target["ts"] = int(time.time())
    else:
        sid = "sk" + secrets.token_urlsafe(6).replace("-", "_").replace("=", "")[:10]
        skills.append({"id": sid, "name": name, "desc": desc, "content": content[:20000], "enabled": enabled, "ts": int(time.time())})
        cfg["skills"] = skills
    save_config(cfg)
    return JSONResponse({"ok": True, "id": sid})


@app.post("/api/skills/{sid}/toggle")
async def skills_toggle(sid: str):
    cfg = load_config()
    skills = _skills_norm(cfg)
    target = next((s for s in skills if s.get("id") == sid), None)
    if target is None:
        return JSONResponse({"ok": False, "error": "技能不存在"}, status_code=404)
    target["enabled"] = not (target.get("enabled") is True)
    save_config(cfg)
    return JSONResponse({"ok": True, "enabled": target["enabled"]})


@app.delete("/api/skills/{sid}")
async def skills_delete(sid: str):
    cfg = load_config()
    skills = _skills_norm(cfg)
    kept = [s for s in skills if s.get("id") != sid]
    if len(kept) == len(skills):
        return JSONResponse({"ok": False, "error": "技能不存在"}, status_code=404)
    cfg["skills"] = kept
    save_config(cfg)
    return JSONResponse({"ok": True})


# ---------------------------------------------------------------- 扩展点（Hooks / 自定义斜杠命令）

def _ext_id_from(body: dict[str, Any]) -> str:
    return str(body.get("id") or "").strip()


@app.get("/api/hooks")
async def hooks_list():
    cfg = load_config()
    return JSONResponse(extensions.norm_hooks(cfg), headers={"Cache-Control": "no-store"})


@app.post("/api/hooks")
async def hooks_save(req: Request):
    try:
        body = await req.json()
    except Exception:
        return JSONResponse({"ok": False, "error": "请求体不是 JSON"}, status_code=400)
    if not isinstance(body, dict):
        return JSONResponse({"ok": False, "error": "请求体必须是 JSON 对象"}, status_code=400)
    cfg = load_config()
    ok, hid, err = extensions.save_hook(cfg, body, _ext_id_from(body))
    if not ok:
        return JSONResponse({"ok": False, "error": err}, status_code=400)
    save_config(cfg)
    return JSONResponse({"ok": True, "id": hid})


@app.post("/api/hooks/{hid}/toggle")
async def hooks_toggle(hid: str):
    cfg = load_config()
    target = next((h for h in extensions.norm_hooks(cfg) if h.get("id") == hid), None)
    if target is None:
        return JSONResponse({"ok": False, "error": "钩子不存在"}, status_code=404)
    target["enabled"] = not (target.get("enabled") is True)
    save_config(cfg)
    return JSONResponse({"ok": True, "enabled": target["enabled"]})


@app.delete("/api/hooks/{hid}")
async def hooks_delete(hid: str):
    cfg = load_config()
    hooks = extensions.norm_hooks(cfg)
    kept = [h for h in hooks if h.get("id") != hid]
    if len(kept) == len(hooks):
        return JSONResponse({"ok": False, "error": "钩子不存在"}, status_code=404)
    cfg["hooks"] = kept
    save_config(cfg)
    return JSONResponse({"ok": True})


@app.get("/api/commands")
async def commands_list():
    cfg = load_config()
    return JSONResponse(extensions.norm_commands(cfg), headers={"Cache-Control": "no-store"})


@app.post("/api/commands")
async def commands_save(req: Request):
    try:
        body = await req.json()
    except Exception:
        return JSONResponse({"ok": False, "error": "请求体不是 JSON"}, status_code=400)
    if not isinstance(body, dict):
        return JSONResponse({"ok": False, "error": "请求体必须是 JSON 对象"}, status_code=400)
    cfg = load_config()
    ok, cid, err = extensions.save_command(cfg, body, _ext_id_from(body))
    if not ok:
        return JSONResponse({"ok": False, "error": err}, status_code=400)
    save_config(cfg)
    return JSONResponse({"ok": True, "id": cid})


@app.post("/api/commands/{cid}/toggle")
async def commands_toggle(cid: str):
    cfg = load_config()
    target = next((c for c in extensions.norm_commands(cfg) if c.get("id") == cid), None)
    if target is None:
        return JSONResponse({"ok": False, "error": "命令不存在"}, status_code=404)
    target["enabled"] = not (target.get("enabled") is True)
    save_config(cfg)
    return JSONResponse({"ok": True, "enabled": target["enabled"]})


@app.delete("/api/commands/{cid}")
async def commands_delete(cid: str):
    cfg = load_config()
    cmds = extensions.norm_commands(cfg)
    kept = [c for c in cmds if c.get("id") != cid]
    if len(kept) == len(cmds):
        return JSONResponse({"ok": False, "error": "命令不存在"}, status_code=404)
    cfg["commands"] = kept
    save_config(cfg)
    return JSONResponse({"ok": True})


@app.post("/api/mcp/call")
async def mcp_call(req: Request):
    """手动调用一次 MCP 工具（设置页「试一试」用）。"""
    try:
        body = await req.json()
    except Exception:
        return JSONResponse({"ok": False, "error": "请求体不是 JSON"}, status_code=400)
    _mcp.configure(load_config())
    server = str(body.get("server") or "")
    tool = str(body.get("tool") or "")
    raw_args = body.get("arguments")
    if isinstance(raw_args, str):
        try:
            raw_args = json.loads(raw_args) if raw_args.strip() else {}
        except Exception:
            return JSONResponse({"ok": False, "error": "参数不是合法的 JSON 对象，如 {\"path\": \"a.txt\"}"})
    try:
        res = await _mcp.call(server, tool, raw_args if isinstance(raw_args, dict) else {})
    except Exception as exc:  # noqa: BLE001
        return JSONResponse({"ok": False, "error": str(exc)[:300]})
    texts = [c.get("text", "") for c in res.get("content", []) if c.get("type") == "text"]
    return JSONResponse({
        "ok": not res.get("isError"),
        "text": "\n".join(texts)[:4000],
        "images": [c.get("url") for c in res.get("content", []) if c.get("type") == "image" and c.get("url")],
    })


# ---------------------------------------------------------------- 余额 / 单价 / 用量
def _probe_balance(prov: dict[str, Any]) -> dict[str, Any]:
    """用一个运营商的 Key 查余额。能查的查（阶跃有官方接口），查不到的说明原因，绝不猜测。"""
    out: dict[str, Any] = {"provider_id": prov.get("id"), "name": prov.get("name") or prov.get("id"), "kind": "none", "text": ""}
    key = (prov.get("api_key") or "").strip()
    if not key:
        out.update(kind="error", text="没有填写 API Key")
        return out
    try:
        root = api_root(prov)
    except ValueError as exc:
        out.update(kind="error", text=str(exc))
        return out
    parsed = urllib.parse.urlparse(root)
    host = parsed.netloc.lower()
    origin = f"{parsed.scheme}://{parsed.netloc}"
    headers = {"Authorization": f"Bearer {key}", "Accept": "application/json"}
    try:
        with httpx.Client(timeout=10) as c:
            if host.endswith("stepfun.com"):
                # 阶跃官方「获取账户信息」：GET /v1/accounts（文档 platform.stepfun.com/docs/zh/api-reference/accounts/get）
                r = c.get(f"{root}/accounts", headers=headers)
                try:
                    j = r.json()
                except Exception:
                    j = {}
                if r.status_code == 200 and isinstance(j.get("balance"), (int, float)):
                    out.update(
                        kind="balance",
                        balance=float(j["balance"]),
                        currency="CNY",
                        detail=(
                            f"充值 ¥{float(j.get('total_cash_balance') or 0):.2f} · 赠送 ¥{float(j.get('total_voucher_balance') or 0):.2f}"
                            f" · {'预付费' if j.get('type') == 'prepaid' else '后付费'}"
                        ),
                    )
                    return out
                out.update(kind="error", text=f"余额接口返回 HTTP {r.status_code}")
                return out
            # NewAPI / OneAPI 系聚合站：没有账户余额接口，只能查到「这把 Key 累计用了多少」
            st = c.get(f"{origin}/api/status", headers=headers)
            try:
                d = (st.json() or {}).get("data") if st.status_code == 200 else None
            except Exception:
                d = None
            if isinstance(d, dict) and d.get("quota_per_unit"):
                us = c.get(f"{root}/dashboard/billing/usage", headers=headers)
                if us.status_code == 200:
                    j = us.json()
                    cents = float(j.get("total_usage") or 0)  # 接口单位是美分
                    rate = float(d.get("usd_exchange_rate") or 0)
                    out.update(
                        kind="usage",
                        used=round(cents / 100, 4),
                        currency="USD",
                        system=str(d.get("system_name") or ""),
                        detail=(f"≈ ¥{cents / 100 * rate:.2f}" if rate > 0 else "") + " · 余额需登录站点查看",
                    )
                    return out
            out.update(kind="none", text="这家没有给 API Key 用的余额接口，请到它的控制台查看")
            return out
    except Exception as exc:  # noqa: BLE001
        out.update(kind="error", text=f"{type(exc).__name__}: {exc}"[:120])
        return out


def _fetch_newapi_prices(prov: dict[str, Any]) -> tuple[dict[str, dict[str, Any]], str]:
    """从 NewAPI 系聚合站的公开价目接口拉单价（元/百万 tokens）。
    站点约定：model_ratio 1 = $2 / 百万 tokens 输入；输出 = 输入 × completion_ratio；缓存命中 = 输入 × cache_ratio。
    实测对照：claude-haiku-4.5 ratio 0.5 → $1 输入 / $5 输出，与官方价一致。按次计费的模型不估。
    """
    root = api_root(prov)
    parsed = urllib.parse.urlparse(root)
    origin = f"{parsed.scheme}://{parsed.netloc}"
    with httpx.Client(timeout=12) as c:
        st = c.get(f"{origin}/api/status")
        d = (st.json() or {}).get("data") or {}
        rate = float(d.get("usd_exchange_rate") or 0)
        if rate <= 0:
            raise ValueError("站点没有提供美元汇率，无法换算成人民币")
        system = str(d.get("system_name") or parsed.netloc)
        pr = c.get(f"{origin}/api/pricing").json()
    group_ratio = float((pr.get("group_ratio") or {}).get("default") or 1)
    out: dict[str, dict[str, Any]] = {}
    for it in pr.get("data") or []:
        if not isinstance(it, dict) or it.get("quota_type") != 0 or not it.get("model_ratio"):
            continue
        base = float(it["model_ratio"]) * 2 * rate * group_ratio
        tiered = str(it.get("billing_mode") or "") == "tiered_expr"
        out[str(it["model_name"])] = {
            "in": round(base, 4),
            "cached_in": round(base * float(it.get("cache_ratio") or 1), 4),
            "out": round(base * float(it.get("completion_ratio") or 1), 4),
            "source": f"{system} 站点价目（默认分组）" + ("，阶梯计费按首档估算" if tiered else ""),
        }
    return out, system


@app.get("/api/billing/balance")
async def billing_balance():
    """逐个运营商查余额：并发探测、单个超时不拖累其它，结果里带「查得到 / 查不到」的原因。"""
    cfg = normalize_config(load_config())

    async def _one(p: dict[str, Any]) -> dict[str, Any]:
        try:
            return await asyncio.wait_for(asyncio.to_thread(_probe_balance, p), timeout=15)
        except asyncio.TimeoutError:
            return {"provider_id": p.get("id"), "name": p.get("name") or p.get("id"), "kind": "error", "text": "查询超时"}

    rows = await asyncio.gather(*(_one(p) for p in cfg["providers"]))
    return JSONResponse({"rows": list(rows), "checked_at": time.time()}, headers={"Cache-Control": "no-store"})


@app.get("/api/billing/usage")
async def billing_usage(days: int = 30, start: str = "", end: str = ""):
    """用量与估算费用：总计 + 按模型 + 按天。默认近 N 天；带 start/end（YYYY-MM-DD）则查指定区间（费用日历用）。"""
    if start and end:
        try:
            t0 = datetime.strptime(start.strip(), "%Y-%m-%d")
            t1 = datetime.strptime(end.strip(), "%Y-%m-%d")
        except ValueError:
            return JSONResponse({"ok": False, "error": "日期格式应为 YYYY-MM-DD"}, status_code=400)
        since = time.mktime(t0.timetuple())
        until = time.mktime(t1.timetuple()) + 86400
        days = max(1, (t1 - t0).days + 1)
    else:
        days = max(1, min(int(days or 30), 365))
        since = time.time() - days * 86400
        until = time.time() + 3600
    with _db_lock:
        conn = sqlite3.connect(DB_PATH)
        conn.row_factory = sqlite3.Row
        try:
            tot = conn.execute(
                "SELECT COUNT(*) n, COALESCE(SUM(prompt),0) p, COALESCE(SUM(completion),0) c, COALESCE(SUM(cached),0) k, "
                "COALESCE(SUM(cost),0) cost, SUM(CASE WHEN cost IS NULL THEN 1 ELSE 0 END) unpriced "
                "FROM usage_log WHERE ts >= ? AND ts < ?",
                (since, until),
            ).fetchone()
            by_model = [
                dict(r)
                for r in conn.execute(
                    "SELECT model, provider, COUNT(*) n, SUM(prompt) p, SUM(completion) c, SUM(cost) cost "
                    "FROM usage_log WHERE ts >= ? AND ts < ? GROUP BY model, provider ORDER BY cost DESC, (p + c) DESC",
                    (since, until),
                ).fetchall()
            ]
            by_day = [
                dict(r)
                for r in conn.execute(
                    "SELECT date(ts, 'unixepoch', 'localtime') d, COUNT(*) n, SUM(prompt + completion) tokens, SUM(cost) cost "
                    "FROM usage_log WHERE ts >= ? AND ts < ? GROUP BY d ORDER BY d",
                    (since, until),
                ).fetchall()
            ]
        finally:
            conn.close()
    return JSONResponse({
        "days": days,
        "total": {
            "requests": int(tot["n"]),
            "prompt": int(tot["p"]),
            "completion": int(tot["c"]),
            "cached": int(tot["k"]),
            "cost": round(float(tot["cost"] or 0), 4),
            "unpriced": int(tot["unpriced"] or 0),
        },
        "by_model": [
            {
                "model": r["model"],
                "provider": r["provider"],
                "requests": r["n"],
                "prompt": int(r["p"] or 0),
                "completion": int(r["c"] or 0),
                "cost": round(float(r["cost"] or 0), 4),
                "priced": r["cost"] is not None,
            }
            for r in by_model
        ],
        "by_day": [{"day": r["d"], "requests": r["n"], "tokens": int(r["tokens"] or 0), "cost": round(float(r["cost"] or 0), 4)} for r in by_day],
    })


@app.get("/api/billing/prices")
async def billing_prices():
    """单价表：本助手配置过的所有模型，逐个给出 (输入/缓存命中/输出, 来源)，没收录的明确标注。"""
    cfg = normalize_config(load_config())
    models = sorted({str(m) for p in cfg["providers"] for m in (p.get("models") or []) if m})
    rows = []
    for m in models:
        price = lookup_price(cfg, m)
        rows.append({
            "model": m,
            "in": price[0] if price else None,
            "cached_in": price[1] if price else None,
            "out": price[2] if price else None,
            "source": price[3] if price else "未收录（不计费）",
        })
    return JSONResponse({"prices": rows, "official": [{"model": k, "in": v[0], "cached_in": v[1], "out": v[2]} for k, v in BUILT_IN_PRICES.items()]})


@app.post("/api/billing/prices")
async def billing_set_price(req: Request):
    """手填/修改一个模型的单价（元/百万 tokens）。clear=true 表示删除自填，回到内置价。"""
    try:
        body = await req.json()
    except Exception:
        return JSONResponse({"ok": False, "error": "请求体不是 JSON"}, status_code=400)
    model = str(body.get("model") or "").strip()
    if not model:
        return JSONResponse({"ok": False, "error": "缺少模型名"}, status_code=400)
    cfg = load_config()
    prices = cfg.get("prices") if isinstance(cfg.get("prices"), dict) else {}
    if body.get("clear"):
        prices.pop(model, None)
    else:
        try:
            pin, pout = float(body.get("in")), float(body.get("out"))
            pcached = float(body.get("cached_in") if body.get("cached_in") not in (None, "") else body.get("in"))
        except (TypeError, ValueError):
            return JSONResponse({"ok": False, "error": "单价必须是数字（元 / 百万 tokens）"}, status_code=400)
        if min(pin, pout, pcached) < 0:
            return JSONResponse({"ok": False, "error": "单价不能是负数"}, status_code=400)
        prices[model] = {"in": pin, "cached_in": pcached, "out": pout, "source": "自定义单价"}
    cfg["prices"] = prices
    save_config(cfg)
    price = lookup_price(cfg, model)
    return JSONResponse({"ok": True, "model": model, "in": price[0] if price else None, "cached_in": price[1] if price else None, "out": price[2] if price else None, "source": price[3] if price else "未收录"})


@app.post("/api/billing/prices/refresh")
async def billing_refresh_prices(req: Request):
    """从运营商站点拉取它公布的单价（目前支持 NewAPI 系聚合站），写进单价表。"""
    try:
        body = await req.json()
    except Exception:
        body = {}
    cfg = normalize_config(load_config())
    prov = next((p for p in cfg["providers"] if str(p.get("id")) == str(body.get("provider_id") or "")), None)
    if prov is None:
        return JSONResponse({"ok": False, "error": "没有这个运营商"}, status_code=404)
    try:
        fetched, system = await asyncio.to_thread(_fetch_newapi_prices, prov)
    except Exception as exc:  # noqa: BLE001
        return JSONResponse({"ok": False, "error": f"拉取失败：{str(exc)[:160]}（这家可能没有公开价目接口）"})
    own = {str(m) for m in (prov.get("models") or [])}
    picked = {m: v for m, v in fetched.items() if m in own}
    if not picked:
        return JSONResponse({"ok": False, "error": f"{system} 的价目里没有你配置的这些模型"})
    prices = cfg.get("prices") if isinstance(cfg.get("prices"), dict) else {}
    prices.update(picked)
    cfg["prices"] = prices
    save_config(cfg)
    return JSONResponse({"ok": True, "system": system, "updated": sorted(picked)})


# ---------------------------------------------------------------- 自动化任务 + iPhone 推送
def _add_job(
    cfg: dict[str, Any],
    title: str,
    time_hhmm: str,
    repeat: str = "daily",
    weekdays: list[int] | None = None,
    ai: bool = False,
) -> dict[str, Any]:
    """新建一条定时任务并落盘。repeat: daily=每天 / weekly=每周指定日 / once=只一次。"""
    title = (title or "").strip()
    time_hhmm = (time_hhmm or "").strip()
    if not title:
        raise ValueError("任务内容不能为空")
    m = re.match(r"^([01]?\d|2[0-3]):([0-5]\d)$", time_hhmm)
    if not m:
        raise ValueError("时间格式应为 HH:MM，如 08:30")
    repeat = repeat if repeat in ("daily", "weekly", "once") else "daily"
    weekdays = []
    if repeat == "weekly":
        weekdays = sorted({int(w) for w in (weekdays or []) if 1 <= int(w) <= 7})
        if not weekdays:
            raise ValueError("每周任务需要指定星期（1=周一 … 7=周日）")
    now = datetime.now()
    job: dict[str, Any] = {
        "id": "j" + uuid.uuid4().hex[:8],
        "title": title[:60],
        "time": time_hhmm,
        "repeat": repeat,
        "weekdays": weekdays,
        "ai": bool(ai),
        "enabled": True,
        "created": now.strftime("%Y-%m-%d %H:%M"),
        "last_fire_date": "",
    }
    # 创建时今天的触发时间已过就今天不补发，避免“一建就响”
    fire_at = now.replace(hour=int(m.group(1)), minute=int(m.group(2)), second=0, microsecond=0)
    if now >= fire_at:
        job["last_fire_date"] = now.strftime("%Y-%m-%d")
    cfg.setdefault("jobs", []).append(job)
    save_config(cfg)
    return job


def _ensure_vapid(cfg: dict[str, Any] | None = None) -> str:
    """生成（或读取）Web Push 用的 VAPID 密钥对，返回公钥（b64url，65 字节未压缩点）。"""
    cfg = cfg if cfg is not None else load_config()
    pub = (cfg.get("vapid_public") or "").strip()
    if pub:
        return pub
    try:
        from cryptography.hazmat.primitives import serialization
        from cryptography.hazmat.primitives.asymmetric import ec
    except ImportError:
        return ""
    key = ec.generate_private_key(ec.SECP256R1())
    raw_priv = key.private_numbers().private_value.to_bytes(32, "big")
    priv_b64 = base64.urlsafe_b64encode(raw_priv).rstrip(b"=").decode()
    pub_bytes = key.public_key().public_bytes(
        serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint
    )
    pub_b64 = base64.urlsafe_b64encode(pub_bytes).rstrip(b"=").decode()
    cfg["vapid_private"] = priv_b64
    cfg["vapid_public"] = pub_b64
    save_config(cfg)
    return pub_b64


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def _b64url_int(data: str) -> int:
    return int.from_bytes(base64.urlsafe_b64decode(data + "=" * (-len(data) % 4)), "big")


def _webpush_jwt(endpoint: str, priv_b64: str) -> str:
    """RFC 8292 VAPID：ES256 签名的 JWT（Authorization: vapid t=..., k=...）。"""
    from cryptography.hazmat.primitives import hashes
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature

    priv = ec.derive_private_key(_b64url_int(priv_b64), ec.SECP256R1())
    origin = urllib.parse.urlparse(endpoint)
    claims = {
        "aud": f"{origin.scheme}://{origin.netloc}",
        "exp": int(time.time()) + 43200,
        "sub": "mailto:aivoice@example.com",
    }
    seg = (
        _b64url(json.dumps({"typ": "JWT", "alg": "ES256"}, separators=(",", ":")).encode())
        + "."
        + _b64url(json.dumps(claims, separators=(",", ":")).encode())
    )
    der = priv.sign(seg.encode(), ec.ECDSA(hashes.SHA256()))
    r, s = decode_dss_signature(der)
    return seg + "." + _b64url(r.to_bytes(32, "big") + s.to_bytes(32, "big"))


def _encrypt_payload(sub: dict[str, Any], body: bytes) -> bytes:
    """RFC 8291 aes128gcm：用订阅里的 p256dh/auth 做密钥协商，返回含 86 字节头的密文体。"""
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    from cryptography.hazmat.primitives.kdf.hkdf import HKDF

    keys = sub.get("keys") or {}
    ua_pub = base64.urlsafe_b64decode(keys.get("p256dh", "") + "=" * (-len(keys.get("p256dh", "")) % 4))
    ua_auth = base64.urlsafe_b64decode(keys.get("auth", "") + "=" * (-len(keys.get("auth", "")) % 4))
    if len(ua_pub) != 65:
        raise ValueError("订阅的 p256dh 公钥格式不对")

    as_priv = ec.generate_private_key(ec.SECP256R1())  # 每条消息的临时密钥（与 VAPID 无关）
    as_pub = as_priv.public_key().public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)
    ecdh_secret = as_priv.exchange(ec.ECDH(), ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), ua_pub))
    km = HKDF(
        algorithm=hashes.SHA256(),
        length=32,
        salt=ua_auth,
        info=b"WebPush: info\x00" + ua_pub + as_pub,
    ).derive(ecdh_secret)
    cek, nonce = km[:16], km[16:28]

    rs = 4096
    if len(body) + 1 > rs - 17:
        raise ValueError("payload 过大")
    salt = os.urandom(16)
    plaintext = body + b"\x02" + b"\x00" * (rs - 17 - len(body) - 1)
    ciphertext = AESGCM(cek).encrypt(nonce, plaintext, None)
    header = salt + rs.to_bytes(4, "big") + bytes([len(as_pub)]) + as_pub
    return header + ciphertext


async def _push_web(cfg: dict[str, Any], title: str, body: str) -> tuple[bool, str]:
    """Web Push 标准通道：把通知发到主屏幕里的助手应用（零第三方 App、零额外依赖）。"""
    subs = cfg.get("push_subscriptions") or []
    if not subs:
        return False, "尚未开启 iPhone 通知（设置 → iPhone 通知推送 → 开启；网页需先添加到主屏幕）"
    priv = (cfg.get("vapid_private") or "").strip()
    pub = (cfg.get("vapid_public") or "").strip()
    if not priv or not pub:
        return False, "推送密钥未就绪，重启服务自动生成"
    payload = json.dumps({"title": title[:60], "body": (body or title)[:400], "tag": "aivoice"}).encode()
    ok_count = 0
    dead: list[dict[str, Any]] = []
    detail = ""
    for sub in subs:
        try:
            enc = _encrypt_payload(sub, payload)
            jwt = _webpush_jwt(str(sub.get("endpoint")), priv)
            res = await http_client().post(
                str(sub.get("endpoint")),
                content=enc,
                headers={
                    "Content-Type": "application/octet-stream",
                    "Content-Encoding": "aes128gcm",
                    "TTL": "86400",
                    "Authorization": f"vapid t={jwt}, k={pub}",
                },
                timeout=httpx.Timeout(20.0),
            )
            if res.status_code < 400:
                ok_count += 1
            elif res.status_code in (404, 410):
                dead.append(sub)  # 订阅已失效（清了网站数据/换设备），自动清理
            else:
                detail = f"推送返回 {res.status_code}: {res.text[:120]}"
        except Exception as exc:  # noqa: BLE001
            detail = f"{type(exc).__name__}: {exc}"[:200]
    if dead:
        cfg["push_subscriptions"] = [s for s in subs if s not in dead]
        save_config(cfg)
    if ok_count:
        return True, f"已推送到 {ok_count} 台设备"
    return False, detail or "所有订阅均已失效"


async def _run_job_ai(cfg: dict[str, Any], title: str) -> str:
    """到点让 AI 围绕任务内容生成一段口语化播报。"""
    now = datetime.now().strftime("%Y年%m月%d日 %H:%M")
    prompt = (
        f"现在是{now}。请围绕「{title}」生成一段简短口语化的中文播报，"
        "100 字以内，直接说内容，不要开场白和客套话。"
    )
    pieces: list[str] = []
    async for ev in chat_events({"messages": [{"role": "user", "content": prompt}], "voice": False, "tts": False}):
        if ev.get("delta"):
            pieces.append(ev["delta"])
        elif ev.get("error"):
            return f"AI 播报失败：{ev.get('error')}"
    return "".join(pieces).strip() or "（AI 没有返回内容）"


def _job_due(job: dict[str, Any], now: datetime) -> bool:
    if job.get("done") or not job.get("time"):
        return False
    if job.get("last_fire_date") == now.strftime("%Y-%m-%d"):
        return False
    try:
        hh, mm = str(job["time"]).split(":")
        fire_at = now.replace(hour=int(hh), minute=int(mm), second=0, microsecond=0)
    except ValueError:
        return False
    if now < fire_at:
        return False
    repeat = job.get("repeat", "daily")
    if repeat == "weekly" and now.isoweekday() not in (job.get("weekdays") or []):
        return False
    return True


async def _fire_job(cfg: dict[str, Any], job: dict[str, Any]) -> str:
    title = job.get("title", "提醒")
    body = await _run_job_ai(cfg, title) if job.get("ai") else title
    ok, detail = await _push_web(cfg, title, body)
    if not ok:
        print(f"[jobs] 推送失败（{job.get('id')}）：{detail}", flush=True)
    return body


async def _job_loop() -> None:
    """每 20 秒扫一遍任务表，到点就执行并推送 iPhone。"""
    while True:
        try:
            # 顺手清理过期的聊天任务（平时靠新对话收尾时捎带清理，没人聊天时这里兜底）
            now_ts = time.time()
            for key in [k for k, v in CHAT_TASKS.items() if now_ts - v["created"] > TASK_TTL]:
                CHAT_TASKS.pop(key, None)

            cfg = load_config()
            jobs = cfg.get("jobs") or []
            now = datetime.now()
            fired: list[tuple[str, bool]] = []  # (任务 id, 是否一次性)
            for job in jobs:
                if job.get("enabled") is False:
                    continue
                if not _job_due(job, now):
                    continue
                try:
                    await _fire_job(cfg, job)
                except Exception as exc:  # noqa: BLE001
                    print(f"[jobs] 执行失败（{job.get('id')}）：{exc}", flush=True)
                fired.append((str(job.get("id")), job.get("repeat") == "once"))
            if fired:
                # AI 播报可能耗时几秒，期间用户可能改过配置：重读再写，别把改动覆盖掉
                cfg2 = load_config()
                keep = []
                for j2 in cfg2.get("jobs") or []:
                    match = next((f for f in fired if f[0] == str(j2.get("id"))), None)
                    if match is None:
                        keep.append(j2)
                        continue
                    j2["last_fire_date"] = now.strftime("%Y-%m-%d")
                    if not match[1]:
                        keep.append(j2)
                cfg2["jobs"] = keep
                save_config(cfg2)
        except Exception as exc:  # noqa: BLE001
            print(f"[jobs] 循环异常：{exc}", flush=True)
        await asyncio.sleep(20)


@app.on_event("startup")
async def _start_job_loop() -> None:
    _fire_hook("session_start", "session", {"time": datetime.now().isoformat()})
    _init_db()  # 会话同步数据库
    _goals_load()  # 恢复跨会话长期目标
    try:
        _legacy = load_config().get("memory_notes") or []
        if _legacy:
            _n = _mem.migrate_legacy(_legacy)
            if _n:
                print(f"[记忆] 已迁移 {_n} 条旧记忆到分层记忆系统", flush=True)
    except Exception as _exc:  # noqa: BLE001
        print(f"[记忆] 迁移旧记忆失败（忽略）: {_exc}", flush=True)
    _kb_init()  # 第二大脑资料库（kb.db，FTS5 全文索引）
    _fs_init()  # 文件访问码（扫码开放文件夹）
    _ensure_vapid(load_config())  # 首次启动生成 Web Push 密钥对
    asyncio.create_task(_job_loop())
    # MCP 服务器预热：后台惰性连接不阻塞启动，结果在设置页可见
    _mcp.configure(load_config())

    async def _mcp_warmup() -> None:
        await asyncio.sleep(2)
        for s in list(_mcp.servers.values()):
            if s.enabled() and s.status == "stopped":
                _kick_mcp(s.name)

    asyncio.create_task(_mcp_warmup())
    # 远程通道按期望状态拉起（tunnel_on=true 且 frpc 不在才拉，绝不主动关）。
    # 直接跑 main.py（prod.bat / 手机端服务）时没有 desktop.py 代劳，必须在这里自启。
    try:
        maybe_autostart_tunnel()
    except Exception:
        pass


def _next_run(job: dict[str, Any]) -> str:
    """计算下次触发时间的展示文本（本地时间）。"""
    now = datetime.now()
    try:
        hh, mm = str(job["time"]).split(":")
        hh, mm = int(hh), int(mm)
    except Exception:
        return ""
    repeat = job.get("repeat", "daily")
    if repeat == "weekly":
        for delta in range(0, 8):
            d = now + timedelta(days=delta)
            if d.isoweekday() in (job.get("weekdays") or []):
                t = d.replace(hour=hh, minute=mm, second=0, microsecond=0)
                if t > now:
                    return t.strftime("%m-%d %H:%M")
        return ""
    t = now.replace(hour=hh, minute=mm, second=0, microsecond=0)
    if t <= now:
        t += timedelta(days=1)
    return t.strftime("%m-%d %H:%M")


@app.get("/api/remote")
async def remote_trigger(token: str = ""):
    """ws_remote 生成的一次性 token：外部 GET 这里即触发预设提示（返回 202 让前端接管）。"""
    rec = _REMOTE_TOKENS.get(token)
    if not rec:
        return JSONResponse({"ok": False, "error": "token 无效或已用"}, status_code=404)
    if rec["exp"] < time.time():
        _REMOTE_TOKENS.pop(token, None)
        return JSONResponse({"ok": False, "error": "token 已过期"}, status_code=410)
    _REMOTE_TOKENS.pop(token, None)  # 一次性
    return JSONResponse({"ok": True, "prompt": rec["prompt"], "conv_id": rec.get("conv_id", "")})


@app.post("/api/plan")
async def api_plan(req: Request):
    try:
        b = await req.json()
    except Exception:
        return JSONResponse({"ok": False, "error": "请求体不是 JSON"}, status_code=400)
    cid = str(b.get("conv_id") or "").strip()
    action = str(b.get("action") or "").strip().lower()
    if not cid or action not in ("approve", "reject"):
        return JSONResponse({"ok": False, "error": "conv_id 与 action(approve/reject) 必填"}, status_code=400)
    st = _PLAN_STATE.get(cid)
    if not st or not st.get("active"):
        return JSONResponse({"ok": False, "error": "没有待批准的计划"}, status_code=404)
    if action == "approve":
        st["approved"] = True; st["active"] = False
    else:
        st["active"] = False; st["approved"] = False
    return JSONResponse({"ok": True, "action": action, "goal": st.get("goal", "")})


@app.post("/api/goal")
async def api_goal(req: Request):
    try:
        b = await req.json()
    except Exception:
        return JSONResponse({"ok": False, "error": "请求体不是 JSON"}, status_code=400)
    cid = str(b.get("conv_id") or "").strip()
    action = str(b.get("action") or "").strip().lower()
    if not cid or action not in ("pause", "resume", "cancel"):
        return JSONResponse({"ok": False, "error": "conv_id 与 action(pause/resume/cancel) 必填"}, status_code=400)
    g = _GOALS.get(cid)
    if not g:
        return JSONResponse({"ok": False, "error": "没有进行中的目标"}, status_code=404)
    g["state"] = {"pause": "paused", "resume": "running", "cancel": "cancelled"}[action]
    if action == "cancel":
        _goals_delete(cid)
        _GOALS.pop(cid, None)
    else:
        _goals_save(cid)
    return JSONResponse({"ok": True, "state": g["state"], "goal": g.get("goal", "")})


@app.get("/api/perm-mode")
async def get_perm_mode():
    cfg = load_config()
    return JSONResponse({"ok": True, "mode": _perm_mode(cfg), "modes": list(_PERM_MODES)})


@app.post("/api/perm-mode")
async def set_perm_mode(req: Request):
    try:
        b = await req.json()
    except Exception:
        return JSONResponse({"ok": False, "error": "请求体不是 JSON"}, status_code=400)
    m = str(b.get("mode") or "").strip().lower()
    if m not in _PERM_MODES:
        return JSONResponse({"ok": False, "error": f"mode 必须是 {', '.join(_PERM_MODES)}"}, status_code=400)
    cfg = load_config()
    cfg["perm_mode"] = m
    save_config(cfg)
    _fire_hook("config_change", "perm_mode", {"mode": m}, cfg)
    return JSONResponse({"ok": True, "mode": m})


# 预览页防暂停垫片：插到 <head> 最前面，先于页面脚本执行。
# iframe 失焦/隐藏时浏览器会暂停 rAF 并触发 blur/visibilitychange，很多游戏与动画因此停住，
# AI 还会误判成「主循环没跑」。预览面板的语义就是「持续预览」，所以这里让页面永远可见、永远聚焦。
_PREVIEW_GUARD = """<script id="aivoice-preview-guard">
(function(){
  try{
    var fake = function(obj, key, val){
      try{ Object.defineProperty(obj, key, { get: function(){ return val }, configurable: true }) }catch(e){}
    };
    fake(document, 'hidden', false);
    fake(document, 'visibilityState', 'visible');
    fake(document, 'webkitHidden', false);
    try{ document.hasFocus = function(){ return true } }catch(e){}
    var origAdd = window.addEventListener;
    window.addEventListener = function(type, fn, opts){
      if(type === 'blur' || type === 'visibilitychange' || type === 'pagehide' || type === 'freeze') return;
      return origAdd.call(this, type, fn, opts);
    };
    try{ Object.defineProperty(window, 'onblur', { get: function(){ return null }, set: function(){}, configurable: true }) }catch(e){}
    try{ Object.defineProperty(window, 'onpagehide', { get: function(){ return null }, set: function(){}, configurable: true }) }catch(e){}
  }catch(e){}
})();
</script>"""


def _inject_preview_guard(html: str) -> str:
    """把防暂停垫片插到 <head> 最前面；没有 head 就插在 <html> 后或文件开头。"""
    low = html.lower()
    i = low.find("<head")
    if i >= 0:
        j = html.find(">", i)
        if j > 0:
            return html[: j + 1] + _PREVIEW_GUARD + html[j + 1 :]
    m = re.search(r"<html[^>]*>", html, re.I)
    if m:
        return html[: m.end()] + _PREVIEW_GUARD + html[m.end() :]
    return _PREVIEW_GUARD + html


@app.get("/api/preview/{token}/{wsid}/{path:path}")
async def ws_preview_file(token: str, wsid: str, path: str):
    """右视图预览的静态资源：从工作区目录提供 HTML/CSS/JS/图片。
    token 放在路径段而不是 query —— 相对路径资源（styles.css / game.js）解析时会丢掉 query，
    放路径段才能让子资源请求也带上口令。"""
    if not _token_ok(token):
        return JSONResponse({"ok": False, "error": "需要访问口令"}, status_code=401)
    wsrow = _ws_get(wsid)
    if not wsrow:
        return JSONResponse({"ok": False, "error": "工作区不存在"}, status_code=404)
    target, err = _ws_resolve(wsrow, path)
    if err or target is None:
        return JSONResponse({"ok": False, "error": err or "路径无效"}, status_code=400)
    if not target.is_file():
        return JSONResponse({"ok": False, "error": "文件不存在"}, status_code=404)
    # 只放行网页相关静态资源；禁止预览接口读任意工作区文件（那是 ws_read_file 的职责）
    suffix = target.suffix.lower()
    if suffix not in {".html", ".htm", ".css", ".js", ".mjs", ".json", ".svg", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".woff", ".woff2", ".ttf", ".mp3", ".mp4"}:
        return JSONResponse({"ok": False, "error": "不支持的资源类型"}, status_code=403)
    import mimetypes
    ctype = mimetypes.guess_type(str(target))[0] or "application/octet-stream"
    if suffix in (".js", ".mjs"):
        ctype = "application/javascript; charset=utf-8"
    elif suffix == ".css":
        ctype = "text/css; charset=utf-8"
    elif suffix in (".html", ".htm"):
        ctype = "text/html; charset=utf-8"
    if suffix in (".html", ".htm"):
        # HTML 走注入分支：加防暂停垫片后再返回（否则失焦的游戏/动画会停住，AI 误判成主循环没跑）
        try:
            html = target.read_text(encoding="utf-8", errors="replace")
        except Exception:
            return FileResponse(target, media_type=ctype, headers={"Cache-Control": "no-store"})
        return Response(
            content=_inject_preview_guard(html),
            media_type="text/html; charset=utf-8",
            headers={"Cache-Control": "no-store"},
        )
    return FileResponse(target, media_type=ctype, headers={"Cache-Control": "no-store"})


# 子代理任务树：给侧栏「进行中 / 最近任务」展开用。
# 会话级数据本来就在 _AGENT_SESSIONS，这里只做只读投影 + 一个后台重试入口。
_AGENT_RETRY_TASKS: dict[str, asyncio.Task] = {}


@app.get("/api/agents")
async def agents_status(conv_id: str = ""):
    out: list[dict[str, Any]] = []
    for aid, s in list(_AGENT_SESSIONS.items()):
        if conv_id and str(s.get("conv_id") or s.get("parent") or "") != conv_id:
            continue
        out.append({
            "id": aid,
            "conv_id": str(s.get("conv_id") or s.get("parent") or ""),
            "task": str(s.get("task") or "")[:400],
            "role": str(s.get("role") or s.get("kind") or "coder"),
            "team": str(s.get("team") or ""),
            "status": str(s.get("status") or ("done" if s.get("done") else "running")),
            "readonly": bool(s.get("readonly")),
            "write_scopes": [str(x) for x in (s.get("write_scopes") or [])],
            "report": str(s.get("report") or "")[:1200],
            "error": str(s.get("error") or "")[:300],
            "secs": s.get("secs"),
            "ts": s.get("ts") or 0,
        })
    out.sort(key=lambda x: float(x.get("ts") or 0), reverse=True)
    return JSONResponse(out[:60], headers={"Cache-Control": "no-store"})


@app.post("/api/agents/{agent_id}/retry")
async def agents_retry(agent_id: str):
    s = _AGENT_SESSIONS.get(agent_id)
    if not s:
        return JSONResponse({"ok": False, "error": "子代理不存在"}, status_code=404)
    wsrow = _ws_get(str(s.get("ws") or ""))
    if not wsrow:
        return JSONResponse({"ok": False, "error": "工作区不存在，无法重试"}, status_code=400)
    running = _AGENT_RETRY_TASKS.get(agent_id)
    if running and not running.done():
        return JSONResponse({"ok": True, "status": "running", "agent_id": agent_id})

    cfg = normalize_config(load_config())
    orig_task = str(s.get("task") or "")
    body = {
        "conv_id": str(s.get("conv_id") or s.get("parent") or ""),
        "ws_id": str(wsrow["id"]),
        "_team": str(s.get("team") or ""),
    }

    async def _retry() -> None:
        try:
            await _run_ws_agent(
                cfg, wsrow, "重试上次任务：" + orig_task, body,
                own_paths=list(s.get("write_scopes") or []),
                read_only=bool(s.get("readonly")),
                kind=str(s.get("role") or s.get("kind") or "coder"),
                resume=agent_id,
            )
        except Exception as exc:  # noqa: BLE001
            cur = _AGENT_SESSIONS.get(agent_id)
            if cur:
                cur.update({"status": "error", "done": False, "error": str(exc)[:300], "ts": time.time()})

    task = asyncio.create_task(_retry())
    _AGENT_RETRY_TASKS[agent_id] = task
    s.update({"status": "running", "done": False, "ts": time.time()})
    return JSONResponse({"ok": True, "status": "running", "agent_id": agent_id})


@app.post("/api/browser/state")
async def browser_state(req: Request):
    """右视图预览桥：前端把页面状态/自动驾驶日志推回来，ws_browser status 从这里读。"""
    try:
        j = await req.json()
    except Exception:
        return JSONResponse({"ok": False, "error": "无效 JSON"}, status_code=400)
    cid = str(j.get("conv_id") or "")
    if not cid:
        return JSONResponse({"ok": False, "error": "缺少 conv_id"}, status_code=400)
    incoming = j.get("state") if isinstance(j.get("state"), dict) else {}
    # 合并模式：只更新本次推来的字段，保留上次的大字段（如 screenshot base64）。
    # 否则高频轮询的 status 会把截图冲掉，模型 view 就读不到画面。
    st = dict(_BROWSER_STATE.get(cid) or {})
    st.update({k: v for k, v in incoming.items() if k != "screenshot" or v})
    st["ts"] = time.time()
    _BROWSER_STATE[cid] = st
    if len(_BROWSER_STATE) > 40:
        old = sorted(_BROWSER_STATE, key=lambda k: float(_BROWSER_STATE[k].get("ts") or 0))[: len(_BROWSER_STATE) - 40]
        for k in old:
            _BROWSER_STATE.pop(k, None)
    return JSONResponse({"ok": True})


@app.get("/api/jobs")
async def list_jobs():
    cfg = normalize_config(load_config())
    out = []
    for j in cfg.get("jobs") or []:
        j2 = dict(j)
        j2["next_run"] = "" if j.get("enabled") is False else _next_run(j)
        out.append(j2)
    return JSONResponse(out, headers={"Cache-Control": "no-store"})


@app.post("/api/jobs/{job_id}/toggle")
async def toggle_job(job_id: str):
    """暂停 / 恢复一个任务。"""
    cfg = normalize_config(load_config())
    for j in cfg.get("jobs") or []:
        if j.get("id") == job_id:
            j["enabled"] = j.get("enabled") is False
            save_config(cfg)
            return JSONResponse({"ok": True, "job": j})
    return JSONResponse({"ok": False, "error": "任务不存在"}, status_code=404)


@app.post("/api/jobs")
async def create_job(req: Request):
    try:
        body = await req.json()
    except Exception:
        return JSONResponse({"ok": False, "error": "请求体不是 JSON"}, status_code=400)
    cfg = normalize_config(load_config())
    try:
        job = _add_job(
            cfg,
            str(body.get("title") or ""),
            str(body.get("time") or ""),
            str(body.get("repeat") or "daily"),
            body.get("weekdays"),
            bool(body.get("ai")),
        )
    except ValueError as exc:
        return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)
    return JSONResponse({"ok": True, "job": job, "jobs": cfg.get("jobs")})


@app.delete("/api/jobs/{job_id}")
async def delete_job(job_id: str):
    cfg = normalize_config(load_config())
    jobs = cfg.get("jobs") or []
    remain = [j for j in jobs if j.get("id") != job_id]
    if len(remain) == len(jobs):
        return JSONResponse({"ok": False, "error": "任务不存在"}, status_code=404)
    cfg["jobs"] = remain
    save_config(cfg)
    return JSONResponse({"ok": True, "jobs": remain})


# ---------------------------------------------------------------- 会话云同步（SQLite）
DB_PATH = DATA_DIR / "sessions.db"
_db_lock = threading.Lock()
_mem = memory_mod.MemoryStore(DB_PATH)


def _init_db() -> None:
    with _db_lock:
        conn = sqlite3.connect(DB_PATH, check_same_thread=False)
        conn.row_factory = sqlite3.Row
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS convs(
                id TEXT PRIMARY KEY, title TEXT, updated INTEGER,
                starred INTEGER DEFAULT 0, messages TEXT, device TEXT, folder TEXT
            );
            CREATE TABLE IF NOT EXISTS tombstones(id TEXT PRIMARY KEY, ts INTEGER);
            CREATE TABLE IF NOT EXISTS usage_log(
                id INTEGER PRIMARY KEY AUTOINCREMENT, ts REAL, provider TEXT, model TEXT,
                prompt INTEGER, completion INTEGER, cached INTEGER, cost REAL, rounds INTEGER, conv_id TEXT
            );
            CREATE INDEX IF NOT EXISTS usage_log_ts ON usage_log(ts);
            CREATE TABLE IF NOT EXISTS agent_snapshots(
                conv_id TEXT PRIMARY KEY, ts REAL, data TEXT
            );
            CREATE TABLE IF NOT EXISTS goals(
                conv_id TEXT PRIMARY KEY, ts REAL, data TEXT
            );
            """
        )
        # 旧库迁移：补 folder 列（文件夹/标签）与 ws_id 列（会话所属工作区）
        try:
            conn.execute("ALTER TABLE convs ADD COLUMN folder TEXT")
        except Exception:
            pass
        try:
            conn.execute("ALTER TABLE convs ADD COLUMN ws_id TEXT")
        except Exception:
            pass
        # 旧库迁移：补 parent_id 列（会话分叉关系，用于分支树可视化）
        try:
            conn.execute("ALTER TABLE convs ADD COLUMN parent_id TEXT")
        except Exception:
            pass
        conn.execute(
            "CREATE TABLE IF NOT EXISTS workspaces(id TEXT PRIMARY KEY, path TEXT, name TEXT, ts REAL)"
        )
        # 旧库迁移：补 perm 列（写入权限：ask=每次确认 / auto=自动审核 / full=完全访问）
        try:
            conn.execute("ALTER TABLE workspaces ADD COLUMN perm TEXT")
        except Exception:
            pass
        # 旧库迁移：补 grp 列（工作区分组，空 = 未分组）
        try:
            conn.execute("ALTER TABLE workspaces ADD COLUMN grp TEXT")
        except Exception:
            pass
        # 旧库迁移：补 rules 列（权限规则 JSON：[{tool, pattern, action: allow/ask/deny}]）
        try:
            conn.execute("ALTER TABLE workspaces ADD COLUMN rules TEXT")
        except Exception:
            pass
        # 重复登记合并：同一路径只保留最早一条，指向重复项的会话改绑到保留项
        try:
            _rows = conn.execute("SELECT id, path, ts FROM workspaces ORDER BY ts ASC").fetchall()
            _keep: dict[str, str] = {}
            _drop: list[tuple[str, str]] = []
            for _id, _path, _ts in _rows:
                _p = str(_path)
                if _p in _keep:
                    _drop.append((str(_id), _keep[_p]))
                else:
                    _keep[_p] = str(_id)
            for _did, _kid in _drop:
                conn.execute("UPDATE convs SET ws_id=? WHERE ws_id=?", (_kid, _did))
                conn.execute("DELETE FROM workspaces WHERE id=?", (_did,))
            if _drop:
                print(f"[工作区] 合并重复登记 {len(_drop)} 条（同路径保留最早一条，会话已改绑）", flush=True)
        except Exception as _exc:
            print(f"[工作区] 重复登记合并失败（不影响启动）：{_exc}", flush=True)
        conn.commit()
        conn.close()


def _snapshot_load(conv_id: str, ttl: int = SNAPSHOT_TTL) -> dict[str, Any] | None:
    """从 sessions.db 读会话进度快照（进程重启也能续）；过期返回 None。内存缓存优先。"""
    if not conv_id:
        return None
    now = time.time()
    cached = AGENT_SNAPSHOTS.get(conv_id)
    if cached and now - cached.get("ts", 0) < ttl:
        return cached
    try:
        with _db_lock:
            conn = sqlite3.connect(DB_PATH)
            conn.row_factory = sqlite3.Row
            row = conn.execute("SELECT ts, data FROM agent_snapshots WHERE conv_id=?", (conv_id,)).fetchone()
            conn.close()
        if row and now - float(row["ts"]) < ttl:
            data = json.loads(row["data"])
            if isinstance(data, dict):
                AGENT_SNAPSHOTS[conv_id] = data
                harness.progress_write(conv_id, data, _GOALS.get(conv_id))
                return data
    except Exception as exc:  # noqa: BLE001
        print(f"[agent] 读取进度快照失败（忽略）: {exc}", flush=True)
    return None


def _snapshot_save(conv_id: str, data: dict[str, Any]) -> None:
    """把会话进度快照落盘到 sessions.db，同时更新内存缓存。失败只打日志不影响回答。"""
    if not conv_id:
        return
    data = dict(data)
    data["ts"] = time.time()
    # 让进度摘要能给出完整进度文件路径（老存档没有这个字段，模型就不知道去哪读）
    data["conv_id"] = conv_id
    AGENT_SNAPSHOTS[conv_id] = data
    try:
        with _db_lock:
            conn = sqlite3.connect(DB_PATH)
            conn.execute(
                "INSERT INTO agent_snapshots(conv_id, ts, data) VALUES (?, ?, ?) "
                "ON CONFLICT(conv_id) DO UPDATE SET ts=excluded.ts, data=excluded.data",
                (conv_id, data["ts"], json.dumps(data, ensure_ascii=False)),
            )
            conn.commit()
            conn.close()
    except Exception as exc:  # noqa: BLE001
        print(f"[agent] 保存进度快照失败（不影响回答）: {exc}", flush=True)
    # 进度外化：完整内容写 md，system prompt 只留摘要（harness 上下文纪律）
    try:
        harness.progress_write(conv_id, data, _GOALS.get(conv_id))
    except Exception:
        pass


def _snapshot_clear(conv_id: str) -> None:
    """任务完成/用户明确开新任务时清掉旧快照，避免继续时误注入。"""
    if not conv_id:
        return
    AGENT_SNAPSHOTS.pop(conv_id, None)
    try:
        with _db_lock:
            conn = sqlite3.connect(DB_PATH)
            conn.execute("DELETE FROM agent_snapshots WHERE conv_id=?", (conv_id,))
            conn.commit()
            conn.close()
    except Exception:  # noqa: BLE001
        pass


def _log_usage(row: dict[str, Any]) -> None:
    """把一次对话的 token 用量与估算费用记进 sessions.db（失败只打日志，绝不影响回答）。"""
    try:
        with _db_lock:
            conn = sqlite3.connect(DB_PATH)
            conn.execute(
                "INSERT INTO usage_log(ts, provider, model, prompt, completion, cached, cost, rounds, conv_id) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    float(row["ts"]), str(row.get("provider") or ""), str(row.get("model") or ""),
                    int(row.get("prompt") or 0), int(row.get("completion") or 0), int(row.get("cached") or 0),
                    row.get("cost"), int(row.get("rounds") or 0), str(row.get("conv_id") or ""),
                ),
            )
            conn.commit()
            conn.close()
    except Exception as exc:  # noqa: BLE001
        print(f"[usage] 记账失败: {exc}", flush=True)


# ---------------- 跨设备实时事件广播（WebSocket）：任一端变更，其它端秒级感知 ----------------
_ws_clients: set[WebSocket] = set()


async def _ws_broadcast(payload: dict) -> None:
    """向所有在线客户端广播事件；断开的连接顺手清理。"""
    dead = []
    for ws in list(_ws_clients):
        try:
            await ws.send_json(payload)
        except Exception:
            dead.append(ws)
    for ws in dead:
        _ws_clients.discard(ws)


@app.websocket("/api/events")
async def events_ws(ws: WebSocket):
    """事件通道：客户端连上后只收不发（保活 ping/pong）。鉴权由 /api/* 中间件统一处理。"""
    await ws.accept()
    _ws_clients.add(ws)
    try:
        while True:
            msg = await ws.receive_text()
            if msg == "ping":
                await ws.send_json({"type": "pong"})
    except WebSocketDisconnect:
        pass
    except Exception:
        pass
    finally:
        _ws_clients.discard(ws)


@app.post("/api/sync")
async def sync_convs(req: Request):
    """多设备会话同步：上传本地会话与删除记录，按更新时间新者胜，返回合并后全量。

    删除用墓碑记录（tombstones）表达：其它设备凭 since 拉取比它新的墓碑并同步删除，
    且被删除的会话若其更新时间早于删除时间，不会再被旧数据复活。
    服务端状态真正发生变化时，通过 /api/events 广播 convs-changed，其它设备立刻拉取。
    """
    try:
        body = await req.json()
    except Exception:
        return JSONResponse({"ok": False, "error": "请求体不是 JSON"}, status_code=400)
    convs_in = body.get("convs") or []
    deleted_in = body.get("deleted_ids") or []
    since = int(body.get("since") or 0)
    device = str(body.get("device") or "web")[:40]
    now = int(time.time() * 1000)
    out_convs: list[dict[str, Any]] = []
    out_deleted: list[str] = []
    changed = False  # 服务端状态是否真的变了（变了才广播，防止客户端之间广播风暴）
    with _db_lock:
        conn = sqlite3.connect(DB_PATH, check_same_thread=False)
        conn.row_factory = sqlite3.Row
        try:
            for cid in deleted_in[:100]:
                cid = str(cid)[:64]
                changed = True
                conn.execute("DELETE FROM convs WHERE id=?", (cid,))
                conn.execute("INSERT OR REPLACE INTO tombstones(id, ts) VALUES(?, ?)", (cid, now))
            for c in (convs_in or [])[:300]:
                if not isinstance(c, dict) or not c.get("id"):
                    continue
                cid = str(c["id"])[:64]
                updated = int(c.get("ts") or 0)
                row = conn.execute("SELECT updated FROM convs WHERE id=?", (cid,)).fetchone()
                tomb = conn.execute("SELECT ts FROM tombstones WHERE id=?", (cid,)).fetchone()
                if row and row["updated"] >= updated:
                    continue  # 服务端已有同样新（或更新）的：同 ts 视为幂等重推，跳过且不广播
                if tomb and tomb["ts"] > updated:
                    continue  # 已在其它设备删除（删除晚于本条更新），不恢复
                changed = True
                conn.execute(
                    "INSERT INTO convs(id,title,updated,starred,messages,device,folder,ws_id,parent_id) VALUES(?,?,?,?,?,?,?,?,?) "
                    "ON CONFLICT(id) DO UPDATE SET title=excluded.title, updated=excluded.updated, "
                    "starred=excluded.starred, messages=excluded.messages, device=excluded.device, folder=excluded.folder, ws_id=excluded.ws_id, parent_id=excluded.parent_id",
                    (
                        cid,
                        str(c.get("title") or "")[:80],
                        updated,
                        1 if c.get("starred") else 0,
                        json.dumps(c.get("messages") or [], ensure_ascii=False),
                        device,
                        (str(c.get("folder") or "").strip()[:40] or None),
                        (str(c.get("ws") or "").strip()[:32] or None),
                        (str(c.get("parentId") or "").strip()[:64] or None),
                    ),
                )
            conn.commit()
            for r in conn.execute("SELECT * FROM convs ORDER BY updated DESC").fetchall():
                try:
                    msgs = json.loads(r["messages"] or "[]")
                except Exception:
                    msgs = []
                out_convs.append(
                    {"id": r["id"], "title": r["title"], "ts": r["updated"], "starred": bool(r["starred"]), "folder": r["folder"] or "", "ws": r["ws_id"] or "", "parentId": r["parent_id"] or "", "messages": msgs}
                )
            out_deleted = [r["id"] for r in conn.execute("SELECT id FROM tombstones WHERE ts > ?", (since,)).fetchall()]
            conn.execute("DELETE FROM tombstones WHERE ts < ?", (now - 7 * 86400 * 1000,))
            conn.commit()
        finally:
            conn.close()
    if changed and _ws_clients:
        try:
            await _ws_broadcast({"type": "convs-changed"})
        except Exception:
            pass
    return JSONResponse({"ok": True, "convs": out_convs, "deleted_ids": out_deleted, "now": now})


# ---------------------------------------------------------------- 分层记忆（user / project）
@app.get("/api/memories")
async def memories_list(scope: str = "", ws_id: str = ""):
    try:
        if scope == "user":
            items = _mem.list("user", "")
        elif scope == "project":
            items = _mem.list("project", ws_id)
        else:
            items = _mem.all_scopes()
        return JSONResponse({"ok": True, "items": items}, headers={"Cache-Control": "no-store"})
    except Exception as exc:  # noqa: BLE001
        return JSONResponse({"ok": False, "error": str(exc)}, status_code=500)


@app.post("/api/memories")
async def memories_add(req: Request):
    try:
        body = await req.json()
    except Exception:
        return JSONResponse({"ok": False, "error": "请求体不是 JSON"}, status_code=400)
    m, err = _mem.add(
        str(body.get("content") or body.get("fact") or ""),
        scope=str(body.get("scope") or "user"),
        scope_id=str(body.get("scope_id") or body.get("ws_id") or ""),
        kind=str(body.get("kind") or "note"),
        tags=body.get("tags") or [],
        pinned=bool(body.get("pinned")),
        mid=str(body.get("id") or ""),
        dedupe=bool(body.get("dedupe", True)),
    )
    if err:
        return JSONResponse({"ok": False, "error": err}, status_code=400)
    return JSONResponse({"ok": True, "item": m})


@app.patch("/api/memories/{mid}")
async def memories_update(mid: str, req: Request):
    try:
        body = await req.json()
    except Exception:
        return JSONResponse({"ok": False, "error": "请求体不是 JSON"}, status_code=400)
    m, err = _mem.update(mid, **body)
    if err:
        return JSONResponse({"ok": False, "error": err}, status_code=400)
    if not m:
        return JSONResponse({"ok": False, "error": "记忆不存在"}, status_code=404)
    return JSONResponse({"ok": True, "item": m})


@app.post("/api/memories/{mid}/pin")
async def memories_pin(mid: str):
    m = _mem.toggle_pin(mid)
    if not m:
        return JSONResponse({"ok": False, "error": "记忆不存在"}, status_code=404)
    return JSONResponse({"ok": True, "item": m})


@app.delete("/api/memories/{mid}")
async def memories_delete(mid: str):
    return JSONResponse({"ok": _mem.delete(mid)})


@app.post("/api/memories/migrate")
async def memories_migrate():
    """把 config.json 里旧的 memory_notes 迁进结构化记忆（幂等）。"""
    cfg = load_config()
    notes = cfg.get("memory_notes") or []
    added = _mem.migrate_legacy(notes)
    return JSONResponse({"ok": True, "added": added, "total_notes": len(notes)})


# 旧接口保留兼容（前端旧版还在用）
@app.get("/api/memory")
async def get_memory():
    items = _mem.list("user", "")
    return JSONResponse({"ok": True, "notes": [m["content"] for m in items]}, headers={"Cache-Control": "no-store"})


@app.post("/api/memory")
async def add_memory(req: Request):
    try:
        body = await req.json()
    except Exception:
        return JSONResponse({"ok": False, "error": "请求体不是 JSON"}, status_code=400)
    note = str(body.get("note") or "").strip()[:1000]
    if not note:
        return JSONResponse({"ok": False, "error": "内容为空"}, status_code=400)
    m, err = _mem.add(note, scope="user", kind="preference")
    if err:
        return JSONResponse({"ok": False, "error": err}, status_code=400)
    return JSONResponse({"ok": True, "notes": [x["content"] for x in _mem.list("user", "")]})


@app.delete("/api/memory/{idx}")
async def del_memory(idx: int):
    items = _mem.list("user", "")
    if idx < 0 or idx >= len(items):
        return JSONResponse({"ok": False, "error": "序号不存在"}, status_code=404)
    _mem.delete(items[idx]["id"])
    return JSONResponse({"ok": True, "notes": [x["content"] for x in _mem.list("user", "")]})


# ---------------------------------------------------------------- 流式 ASR 中继
@app.websocket("/api/asr/ws")
async def asr_stream_ws(ws: WebSocket, model: str = Query("")):
    """流式 ASR 中继：浏览器 PCM16/16kHz → 上游 step-asr-*-stream → 增量转写回传。"""
    token = ws.query_params.get("token") or ws.headers.get("x-access-token") or ""
    if token != _ensure_access_token():
        await ws.close(code=1008)
        return
    await ws.accept()
    cfg = normalize_config(load_config())
    asr_model = (model or cfg.get("asr_stream_model") or "step-asr-1.1-stream").strip() or "step-asr-1.1-stream"
    prov = _provider_for_model(cfg, asr_model)
    if prov is None:
        await ws.send_json({"type": "error", "message": f"没有运营商配置了流式识别模型 {asr_model}"})
        await ws.close()
        return
    try:
        root = api_root(prov)
    except ValueError as exc:
        await ws.send_json({"type": "error", "message": str(exc)})
        await ws.close()
        return
    ws_url = re.sub(r"^http", "ws", root.rstrip("/")) + "/realtime/asr/stream"
    try:
        import websockets

        upstream = await websockets.connect(
            ws_url,
            additional_headers={"Authorization": f"Bearer {(prov.get("api_key") or "").strip()}"} if prov.get("api_key") else {},
            max_size=None,
            ping_interval=20,
            open_timeout=15,
        )
    except Exception as exc:  # noqa: BLE001
        try:
            await ws.send_json({"type": "error", "message": f"无法连接流式识别：{type(exc).__name__}: {exc}"[:300]})
        except Exception:
            pass
        await ws.close()
        return
    # 会话配置：16k pcm16 单声道 + 服务端 VAD + ITN 规范化 + 二遍纠错
    session_cfg = {
        "type": "session.update",
        "session": {
            "audio": {
                "input": {
                    "format": {"type": "pcm", "codec": "pcm_s16le", "rate": 16000, "bits": 16, "channel": 1},
                    "transcription": {
                        "model": asr_model,
                        "language": "zh",
                        "full_rerun_on_commit": True,
                        "enable_itn": True,
                    },
                    "turn_detection": {"type": "server_vad", "silence_duration_ms": 700, "threshold": 0.5},
                }
            }
        },
    }
    try:
        await upstream.send(json.dumps(session_cfg, ensure_ascii=False))
    except Exception:
        pass
    await ws.send_json({"type": "ready", "model": asr_model})
    print(f"[asr-ws] 会话开始 model={asr_model}", flush=True)

    async def pump_client() -> None:
        try:
            while True:
                msg = await ws.receive_text()
                await upstream.send(msg)
        except Exception:
            pass

    async def pump_upstream() -> None:
        try:
            async for raw in upstream:
                if isinstance(raw, bytes):
                    raw = raw.decode("utf-8", "ignore")
                await ws.send_text(raw)
        except Exception:
            pass

    t1 = asyncio.create_task(pump_client())
    t2 = asyncio.create_task(pump_upstream())
    done, pending = await asyncio.wait({t1, t2}, return_when=asyncio.FIRST_COMPLETED)
    for t in pending:
        t.cancel()
    try:
        await upstream.close()
    except Exception:
        pass
    try:
        await ws.close()
    except Exception:
        pass
    print(f"[asr-ws] 会话结束 model={asr_model}", flush=True)


@app.post("/api/push/subscribe")
async def push_subscribe(req: Request):
    """浏览器/主屏幕应用订阅推送：存下订阅信息，通知从这里发到 iPhone。"""
    try:
        sub = await req.json()
    except Exception:
        return JSONResponse({"ok": False, "error": "请求体不是 JSON"}, status_code=400)
    if not isinstance(sub, dict) or not sub.get("endpoint") or not isinstance(sub.get("keys"), dict):
        return JSONResponse({"ok": False, "error": "订阅信息不完整"}, status_code=400)
    cfg = normalize_config(load_config())
    _ensure_vapid(cfg)
    remain = [s for s in (cfg.get("push_subscriptions") or []) if s.get("endpoint") != sub.get("endpoint")]
    sub["id"] = "s" + uuid.uuid4().hex[:8]
    sub["created"] = datetime.now().strftime("%Y-%m-%d %H:%M")
    remain.append(sub)
    cfg["push_subscriptions"] = remain
    save_config(cfg)
    return JSONResponse({"ok": True, "push_count": len(remain)})


@app.post("/api/push/unsubscribe")
async def push_unsubscribe(req: Request):
    try:
        body = await req.json()
    except Exception:
        body = {}
    endpoint = str(body.get("endpoint") or "")
    cfg = normalize_config(load_config())
    remain = [s for s in (cfg.get("push_subscriptions") or []) if s.get("endpoint") != endpoint]
    cfg["push_subscriptions"] = remain
    save_config(cfg)
    return JSONResponse({"ok": True, "push_count": len(remain)})


@app.get("/api/push_test")
async def push_test():
    cfg = normalize_config(load_config())
    ok, detail = await _push_web(cfg, "AI 助手", "通知通道测试成功 ✅")
    return JSONResponse({"ok": ok, "error": detail})


# ---------------------------------------------------------------- 实时语音中继
@app.websocket("/api/realtime")
async def realtime_ws(ws: WebSocket, model: str = Query("")):
    """浏览器 ↔ 本服务 ↔ 上游实时语音 的双向中继。

    浏览器的 WebSocket 没法带 Authorization 头，所以由服务端代为鉴权；
    客户端事件（session.update / input_audio_buffer.append / response.cancel…）
    原样透传，服务端只做鉴权、拨号与清理，不碰协议内容。
    """
    token = ws.query_params.get("token") or ws.headers.get("x-access-token") or ""
    if token != _ensure_access_token():
        await ws.close(code=1008)
        return
    await ws.accept()
    cfg = normalize_config(load_config())
    rt_model = (model or cfg.get("realtime_model") or "").strip() or "stepaudio-2.5-realtime"
    prov = _provider_for_model(cfg, rt_model)
    if prov is None:
        await ws.send_json({"type": "error", "message": f"没有运营商配置了实时模型 {rt_model}"})
        await ws.close()
        return
    key = (prov.get("api_key") or "").strip()
    try:
        root = api_root(prov)
    except ValueError as exc:
        await ws.send_json({"type": "error", "message": str(exc)})
        await ws.close()
        return
    ws_url = re.sub(r"^http", "ws", root.rstrip("/")) + "/realtime?model=" + urllib.parse.quote(rt_model)
    try:
        import websockets

        upstream = await websockets.connect(
            ws_url,
            additional_headers={"Authorization": f"Bearer {key}"} if key else {},
            max_size=None,
            ping_interval=20,
            open_timeout=15,
        )
    except Exception as exc:  # noqa: BLE001
        try:
            await ws.send_json({"type": "error", "message": f"无法连接实时接口：{type(exc).__name__}: {exc}"[:300]})
        except Exception:
            pass
        await ws.close()
        return
    await ws.send_json({"type": "session.ready", "model": rt_model})
    print(f"[realtime] 会话开始 model={rt_model}", flush=True)

    async def pump_client() -> None:
        try:
            while True:
                msg = await ws.receive_text()
                await upstream.send(msg)
        except Exception:
            pass

    async def pump_upstream() -> None:
        try:
            async for raw in upstream:
                if isinstance(raw, bytes):
                    raw = raw.decode("utf-8", "ignore")
                await ws.send_text(raw)
        except Exception:
            pass

    t1 = asyncio.create_task(pump_client())
    t2 = asyncio.create_task(pump_upstream())
    done, pending = await asyncio.wait({t1, t2}, return_when=asyncio.FIRST_COMPLETED)
    for t in pending:
        t.cancel()
    try:
        await upstream.close()
    except Exception:
        pass
    try:
        await ws.close()
    except Exception:
        pass
    print(f"[realtime] 会话结束 model={rt_model}", flush=True)


# ---------------------------------------------------------------- 会话分享（只读链接）
def _share_page_html(title: str, messages: list[dict[str, Any]]) -> str:
    """生成自包含的只读分享页：无依赖、深色、气泡排版，代码块进 pre。"""
    import html as _html

    blocks: list[str] = []
    for m in messages:
        role = str(m.get("role") or "user")
        content = str(m.get("content") or "")
        if not content.strip():
            continue
        body_parts: list[str] = []
        lines = content.split("\n")
        buf: list[str] | None = None
        for line in lines:
            if line.strip().startswith("```"):
                if buf is None:
                    buf = []
                else:
                    body_parts.append("<pre>" + _html.escape("\n".join(buf)) + "</pre>")
                    buf = None
                continue
            if buf is not None:
                buf.append(line)
            else:
                body_parts.append("<p>" + _html.escape(line) + "</p>")
        if buf is not None:
            body_parts.append("<pre>" + _html.escape("\n".join(buf)) + "</pre>")
        cls = "user" if role == "user" else "ai"
        blocks.append(f'<div class="msg {cls}"><div class="who">{"我" if role == "user" else "AI"}</div>{"".join(body_parts)}</div>')
    body = "\n".join(blocks) or '<div class="msg ai"><div class="who">AI</div><p>（空会话）</p></div>'
    return f'''<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{_html.escape(title)} · 分享会话</title>
<style>
*{{box-sizing:border-box;margin:0;padding:0}}
body{{background:#171717;color:#ececec;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;line-height:1.7;padding:20px 16px 40px;max-width:760px;margin:0 auto}}
h1{{font-size:18px;font-weight:600;margin:6px 0 4px}}
.meta{{color:#8a8a8a;font-size:12px;margin-bottom:18px}}
.msg{{margin-bottom:22px}}
.msg .who{{font-size:11px;color:#8a8a8a;margin-bottom:6px;letter-spacing:.08em}}
.msg.user p{{background:#2f2f2f;border-radius:14px;display:inline-block;padding:9px 13px}}
.msg.user{{text-align:right}}
.msg.user .who{{text-align:right}}
pre{{background:#141414;border:1px solid #333;border-radius:12px;padding:12px;overflow-x:auto;font-family:ui-monospace,Menlo,monospace;font-size:13px;line-height:1.55;margin:8px 0;white-space:pre-wrap;word-break:break-word}}
p{{margin:0 0 10px;word-break:break-word;white-space:pre-wrap}}
.foot{{margin-top:36px;color:#8a8a8a;font-size:12px;text-align:center}}
</style></head><body>
<h1>{_html.escape(title)}</h1>
<div class="meta">只读分享 · {_html.escape(datetime.now().strftime("%Y-%m-%d %H:%M"))}</div>
{body}
<div class="foot">由 AI 语音助手生成</div>
</body></html>'''


@app.post("/api/share")
async def create_share(req: Request):
    """生成只读分享页：存入会话内容，返回随机分享 id（链接即凭据）。"""
    try:
        body = await req.json()
    except Exception:
        return JSONResponse({"ok": False, "error": "请求体不是 JSON"}, status_code=400)
    title = str(body.get("title") or "分享会话")[:80]
    msgs = body.get("messages") or []
    if not isinstance(msgs, list) or not msgs:
        return JSONResponse({"ok": False, "error": "会话内容为空"}, status_code=400)
    msgs = [m for m in msgs if isinstance(m, dict) and str(m.get("content") or "").strip()][:200]
    if not msgs:
        return JSONResponse({"ok": False, "error": "会话内容为空"}, status_code=400)
    share_id = uuid.uuid4().hex[:12]
    with _db_lock:
        conn = sqlite3.connect(DB_PATH, check_same_thread=False)
        conn.row_factory = sqlite3.Row
        try:
            conn.execute(
                "CREATE TABLE IF NOT EXISTS shares(id TEXT PRIMARY KEY, title TEXT, conv TEXT, created INTEGER)"
            )
            conn.execute(
                "INSERT INTO shares(id, title, conv, created) VALUES(?,?,?,?)",
                (share_id, title, json.dumps(msgs, ensure_ascii=False), int(time.time())),
            )
            conn.commit()
        finally:
            conn.close()
    return JSONResponse({"ok": True, "id": share_id})


@app.get("/s/{share_id}")
async def share_page(share_id: str):
    """公开只读分享页（/s/ 路径不走访问口令；随机 id 即访问凭据）。"""
    if not re.fullmatch(r"[a-f0-9]{12}", share_id):
        return Response("bad share id", status_code=400, media_type="text/plain")
    row = None
    with _db_lock:
        conn = sqlite3.connect(DB_PATH, check_same_thread=False)
        conn.row_factory = sqlite3.Row
        try:
            conn.execute("CREATE TABLE IF NOT EXISTS shares(id TEXT PRIMARY KEY, title TEXT, conv TEXT, created INTEGER)")
            row = conn.execute("SELECT * FROM shares WHERE id=?", (share_id,)).fetchone()
        finally:
            conn.close()
    if row is None:
        return Response("分享不存在或已过期", status_code=404, media_type="text/plain; charset=utf-8")
    try:
        msgs = json.loads(row["conv"] or "[]")
    except Exception:
        msgs = []
    return Response(_share_page_html(str(row["title"] or "分享会话"), msgs), media_type="text/html; charset=utf-8")


# ---------------------------------------------------------------- 文件解析（PDF/Word/表格/文本）
@app.post("/api/files")
async def parse_file(file: UploadFile = File(...)):
    """上传文档提取纯文本：pdf/docx/xlsx/文本类，供对话上下文使用（解析库按需安装）。"""
    data = await file.read()
    if not data:
        return JSONResponse({"ok": False, "error": "文件为空"}, status_code=400)
    if len(data) > 25 * 1024 * 1024:
        return JSONResponse({"ok": False, "error": "文件超过 25MB"}, status_code=400)
    name = (file.filename or "file").strip()
    r = await asyncio.to_thread(_extract_upload_text, name, data)
    if r["err"]:
        return JSONResponse({"ok": False, "error": r["err"]}, status_code=200)
    return JSONResponse({
        "ok": True,
        "name": name[:120],
        "ext": r["ext"],
        "chars": r["chars"],
        "truncated": r["truncated"],
        "text": r["text"],
    })


def _extract_upload_text(name: str, data: bytes, max_chars: int = 24_000) -> dict[str, Any]:
    """把上传的文件解析成纯文本：pdf/docx/xlsx/文本类，多编码尝试、二进制嗅探。
    返回 {text, err, chars, truncated, ext}；err 非空表示失败。资料库与对话附件共用。"""
    err = ""
    text = ""
    ext = name.rsplit(".", 1)[-1].lower() if "." in name else ""
    try:
        if ext == "pdf":
            import io as _io

            if not _ensure_pkg(("pypdf",), "pypdf"):
                err = "PDF 解析库安装失败，请手动执行 pip install pypdf"
            else:
                from pypdf import PdfReader

                reader = PdfReader(_io.BytesIO(data))
                pages = []
                for i, page in enumerate(reader.pages[:400]):
                    pages.append(f"[第{i + 1}页]\n" + (page.extract_text() or ""))
                text = "\n\n".join(pages)
        elif ext == "docx":
            import io as _io

            if not _ensure_pkg(("docx",), "python-docx"):
                err = "Word 解析库安装失败，请手动执行 pip install python-docx"
            else:
                from docx import Document as DocxDocument

                doc = DocxDocument(_io.BytesIO(data))
                parts = [p.text for p in doc.paragraphs if p.text.strip()]
                for tbl in doc.tables[:40]:
                    for row in tbl.rows[:400]:
                        parts.append(" | ".join(c.text.strip() for c in row.cells))
                text = "\n".join(parts)
        elif ext in ("xlsx", "xls"):
            import io as _io

            if not _ensure_pkg(("openpyxl",), "openpyxl"):
                err = "表格解析库安装失败，请手动执行 pip install openpyxl"
            else:
                from openpyxl import load_workbook

                wb = load_workbook(_io.BytesIO(data), read_only=True, data_only=True)
                parts = []
                for ws in wb.worksheets[:20]:
                    parts.append(f"[工作表：{ws.title}]")
                    for row in ws.iter_rows(max_row=1000, max_col=40, values_only=True):
                        cells = ["" if v is None else str(v) for v in row]
                        if any(cells):
                            parts.append(" | ".join(cells))
                text = "\n".join(parts)
        else:
            # 未识别的扩展名先做二进制嗅探：开头含 NUL 字节基本可断定不是文本
            if b"\x00" in data[:4096] and ext not in ("txt", "md", "csv", "json", "log", "xml", "html", "htm", "py", "js", "ts", "css"):
                err = "无法识别的文件类型（支持 pdf/docx/xlsx/txt/md/csv 及各类文本）"
            else:
                # 文本类：txt/md/csv/json/log/各类代码，多编码尝试
                for enc in ("utf-8", "gbk", "utf-16"):
                    try:
                        text = data.decode(enc)
                        break
                    except Exception:
                        continue
                # 健壮性：解码出来大多是控制字符/替换符就当二进制拒绝
                if text:
                    bad = sum(1 for ch in text if ord(ch) < 9 or ch == "\ufffd")
                    if bad / max(1, len(text)) > 0.05:
                        text = ""
                if not text:
                    err = "无法识别的文件类型（支持 pdf/docx/xlsx/txt/md/csv 及各类文本）"
    except Exception as exc:  # noqa: BLE001
        err = f"{type(exc).__name__}: {exc}"[:200]
    if err:
        return {"text": "", "err": err, "chars": 0, "truncated": False, "ext": ext}
    raw_len = len(text)
    truncated = raw_len > max_chars
    if truncated:
        text = text[:max_chars]
    if not text.strip():
        return {"text": "", "err": "没有提取到文本内容", "chars": raw_len, "truncated": False, "ext": ext}
    return {"text": text, "err": "", "chars": raw_len, "truncated": truncated, "ext": ext}


# ---------------------------------------------------------------- 第二大脑：资料库（kb.db）
# 设计：一个 SQLite 文件（kb.db）放全部资料；全文检索用 FTS5 的 trigram 分词器
# （中文按 3 字滑片匹配 + bm25 排序），查询拆成滑片 OR 起来，短词（<3 字）退化为 LIKE。
# 资料只存在这台电脑上，不上 git（.gitignore 已拦），也不随会话云同步——它属于服务器端数据。
KB_PATH = DATA_DIR / "kb.db"
_kb_lock = threading.Lock()
KB_MAX_CHARS = 200_000  # 单篇资料入库上限（超出截断并标记）
KB_SEARCH_TOOL_TOP = 5
_KB_FTS = False
_KB_SEM: Any = None           # 语义索引（SemanticIndex），懒加载
_KB_SEM_DIRTY = True          # 资料增删改后置脏，下次检索前重建
_KB_SEM_TRIED = False         # 是否尝试过构建（避免每次检索都重试失败的索引）


def _kb_init() -> None:
    """建库：kb_docs 存正文与元信息；kb_fts 是 trigram 全文索引（不可用时退化为 LIKE）。"""
    global _KB_FTS
    with _kb_lock:
        conn = sqlite3.connect(KB_PATH)
        conn.execute(
            "CREATE TABLE IF NOT EXISTS kb_docs("
            "id INTEGER PRIMARY KEY, ts REAL, title TEXT, folder TEXT, source TEXT,"
            "chars INTEGER, truncated INTEGER, text TEXT)"
        )
        conn.execute("CREATE INDEX IF NOT EXISTS kb_docs_ts ON kb_docs(ts)")
        try:
            conn.execute("CREATE VIRTUAL TABLE IF NOT EXISTS kb_fts USING fts5(title, text, tokenize='trigram')")
            conn.execute("SELECT rowid FROM kb_fts LIMIT 1")
            _KB_FTS = True
        except Exception as exc:  # noqa: BLE001
            _KB_FTS = False
            print(f"[kb] FTS5 不可用（{exc}），资料库退化为 LIKE 检索", flush=True)
        conn.commit()
        conn.close()


def _kb_sem_rebuild(force: bool = False) -> Any:
    """懒构建/加载知识库语义索引。失败静默降级（返回 None，检索只剩 FTS/LIKE）。"""
    global _KB_SEM, _KB_SEM_DIRTY, _KB_SEM_TRIED
    if not semantic.available():
        return None
    if _KB_SEM is not None and not _KB_SEM_DIRTY:
        return _KB_SEM
    if _KB_SEM_TRIED and _KB_SEM is None and not force:
        return None  # 上次构建失败（比如资料太少），别每次检索都重试
    with _kb_lock:
        try:
            conn = sqlite3.connect(KB_PATH)
            rows = conn.execute("SELECT id, title, text FROM kb_docs ORDER BY id").fetchall()
            conn.close()
        except Exception:  # noqa: BLE001
            return None
    if len(rows) < 2:
        _KB_SEM_TRIED = True
        return None  # 太少篇建不出有意义的 LSA 空间
    idx = semantic.SemanticIndex()
    if idx.fit([(int(r[0]), str(r[1] or ""), str(r[2] or "")) for r in rows]):
        _KB_SEM = idx
        _KB_SEM_DIRTY = False
        _KB_SEM_TRIED = True
        print(f"[kb] 语义索引已构建（{len(rows)} 篇）", flush=True)
        return idx
    _KB_SEM_TRIED = True
    return None


def _kb_add(title: str, text: str, folder: str = "", source: str = "manual") -> int:
    """入库一篇资料，返回 id。"""
    text = (text or "").lstrip()
    truncated = len(text) > KB_MAX_CHARS
    if truncated:
        text = text[:KB_MAX_CHARS]
    title = (title or "").strip()[:120] or time.strftime("%Y-%m-%d %H:%M 的资料")
    with _kb_lock:
        conn = sqlite3.connect(KB_PATH)
        cur = conn.execute(
            "INSERT INTO kb_docs(ts, title, folder, source, chars, truncated, text) VALUES (?,?,?,?,?,?,?)",
            (time.time(), title, (folder or "").strip()[:40], source, len(text), 1 if truncated else 0, text),
        )
        doc_id = int(cur.lastrowid or 0)
        if _KB_FTS:
            try:
                conn.execute("INSERT INTO kb_fts(rowid, title, text) VALUES (?,?,?)", (doc_id, title, text))
            except Exception as exc:  # noqa: BLE001
                print(f"[kb] 写入索引失败 doc={doc_id}: {exc}", flush=True)
        conn.commit()
        conn.close()
    global _KB_SEM_DIRTY
    _KB_SEM_DIRTY = True  # 新增资料 → 语义索引失效，下次检索重建
    return doc_id


def _kb_del(doc_id: int) -> bool:
    global _KB_SEM_DIRTY
    with _kb_lock:
        conn = sqlite3.connect(KB_PATH)
        cur = conn.execute("DELETE FROM kb_docs WHERE id=?", (doc_id,))
        if _KB_FTS:
            try:
                conn.execute("DELETE FROM kb_fts WHERE rowid=?", (doc_id,))
            except Exception:
                pass
        conn.commit()
        deleted = cur.rowcount > 0
        conn.close()
    if deleted:
        _KB_SEM_DIRTY = True  # 删除资料 → 语义索引失效
    return deleted


def _kb_match_expr(q: str) -> str:
    """把检索词变成 FTS5 表达式：整串 + 3 字滑片 OR（中文没有分词器，滑片最实用）。"""
    terms: list[str] = []
    for tok in re.split(r"\s+", q):
        tok = tok.strip("，。！？、；：“”‘’…·,.!?;:()（）[]【】《》-")
        if len(tok) >= 3:
            terms.append(tok)
            terms += [tok[i : i + 3] for i in range(len(tok) - 2)]
        if len(terms) >= 18:
            break
    seen: set[str] = set()
    out: list[str] = []
    for t in terms:
        if t and t not in seen:
            seen.add(t)
            out.append('"' + t.replace('"', " ") + '"')
    return " OR ".join(out)


def _like_snippet(text: str, q: str, width: int = 120) -> str:
    """LIKE 命中时手工截一段上下文。"""
    i = text.lower().find(q.lower())
    if i < 0:
        return text[:width] + ("…" if len(text) > width else "")
    start = max(0, i - 24)
    return ("…" if start > 0 else "") + text[start : start + width] + "…"


def _kb_search(query: str, top: int = 8) -> list[dict[str, Any]]:
    """检索资料库：FTS5 优先（bm25 排序 + 摘要），没命中或不可用退化为 LIKE（按新到旧）。"""
    q = (query or "").strip()
    if not q or top <= 0:
        return []
    rows: list[dict[str, Any]] = []
    with _kb_lock:
        conn = sqlite3.connect(KB_PATH)
        conn.row_factory = sqlite3.Row
        expr = _kb_match_expr(q) if _KB_FTS else ""
        if expr:
            try:
                rows = [
                    dict(r)
                    for r in conn.execute(
                        "SELECT d.id, d.title, d.folder, d.ts, d.chars, d.truncated, "
                        "snippet(kb_fts, 1, '「', '」', '…', 24) AS snip "
                        "FROM kb_fts JOIN kb_docs d ON d.id = kb_fts.rowid "
                        "WHERE kb_fts MATCH ? ORDER BY bm25(kb_fts) LIMIT ?",
                        (expr, top),
                    )
                ]
            except Exception:
                rows = []
        if not rows:
            # FTS 没命中（或不可用）：LIKE 兜底，按词拆开逐个试，命中词多的排前面
            tokens = [q] + [t for t in re.split(r"\s+", q) if t]
            likes: list[str] = []
            args: list[Any] = []
            for t in tokens[:4]:
                likes.append("(title LIKE ? OR text LIKE ?)")
                args += [f"%{t}%", f"%{t}%"]
            cand: list[dict[str, Any]] = []
            for r in conn.execute(
                "SELECT id, title, folder, ts, chars, truncated, text FROM kb_docs WHERE "
                + " OR ".join(likes)
                + " ORDER BY ts DESC LIMIT 60",
                args,
            ):
                text = r["text"] or ""
                hits = sum(1 for t in tokens[:4] if t in text or t in (r["title"] or ""))
                d = dict(r)
                d.pop("text", None)
                d["score"] = hits
                d["snip"] = _like_snippet(text, next((t for t in tokens if t in text), q))
                cand.append(d)
            cand.sort(key=lambda x: (-x["score"], -float(x["ts"] or 0)))
            rows = cand[:top]
        conn.close()

    # 混合检索：在 FTS/LIKE 结果之上叠加语义检索，用 RRF（倒数排名融合）合并。
    # 语义索引懒构建且失败静默降级；FTS 命中不到的「表述不同但意思近」由语义补。
    sem_idx = _kb_sem_rebuild()
    if sem_idx is not None:
        sem_hits = sem_idx.query(q, top=max(top * 3, 12))  # [(id, cosine), ...]
        if sem_hits:
            # 取回语义命中文档的元信息（正文截取做摘要）
            sem_ids = [int(i) for i, _ in sem_hits]
            sem_meta: dict[int, dict[str, Any]] = {}
            with _kb_lock:
                conn2 = sqlite3.connect(KB_PATH)
                conn2.row_factory = sqlite3.Row
                ph = ",".join("?" * len(sem_ids))
                for r in conn2.execute(
                    f"SELECT id, title, folder, ts, chars, truncated, text FROM kb_docs WHERE id IN ({ph})",
                    sem_ids,
                ):
                    sem_meta[int(r["id"])] = dict(r)
                conn2.close()
            # RRF：score = Σ 1/(60 + rank)，两个检索通道各参与排名
            K = 60
            fused: dict[int, float] = {}
            rank_fts = {int(d["id"]): i + 1 for i, d in enumerate(rows)}
            rank_sem = {int(i): i + 1 for i, _ in sem_hits}
            all_ids = set(rank_fts) | set(rank_sem)
            for doc_id in all_ids:
                s = 0.0
                if doc_id in rank_fts:
                    s += 1.0 / (K + rank_fts[doc_id])
                if doc_id in rank_sem:
                    s += 1.0 / (K + rank_sem[doc_id])
                fused[doc_id] = s
            by_id = {int(d["id"]): d for d in rows}
            merged: list[dict[str, Any]] = []
            for doc_id, _score in sorted(fused.items(), key=lambda x: -x[1])[:top]:
                if doc_id in by_id:
                    d = by_id[doc_id]
                elif doc_id in sem_meta:
                    m = sem_meta[doc_id]
                    txt = m.pop("text", "") or ""
                    m["snip"] = _like_snippet(txt, q)
                    d = m
                else:
                    continue
                d["hybrid"] = doc_id in rank_fts and doc_id in rank_sem
                merged.append(d)
            if merged:
                rows = merged

    for d in rows:
        d["date"] = time.strftime("%Y-%m-%d", time.localtime(float(d.get("ts") or 0)))
    return rows


def _kb_list(folder: str = "", limit: int = 200) -> list[dict[str, Any]]:
    """资料列表（不含正文）。folder：''=全部，'-'=未分组，其它=精确分区名。"""
    with _kb_lock:
        conn = sqlite3.connect(KB_PATH)
        conn.row_factory = sqlite3.Row
        if folder == "-":
            sql, args = "SELECT id, title, folder, source, chars, truncated, ts FROM kb_docs WHERE folder='' ORDER BY ts DESC LIMIT ?", (limit,)
        elif folder:
            sql, args = "SELECT id, title, folder, source, chars, truncated, ts FROM kb_docs WHERE folder=? ORDER BY ts DESC LIMIT ?", (folder, limit)
        else:
            sql, args = "SELECT id, title, folder, source, chars, truncated, ts FROM kb_docs ORDER BY ts DESC LIMIT ?", (limit,)
        rows = [dict(r) for r in conn.execute(sql, args)]
        conn.close()
    return rows


def _kb_folders() -> list[dict[str, Any]]:
    """分区清单（不含“未分组”，前端有专门入口）。"""
    with _kb_lock:
        conn = sqlite3.connect(KB_PATH)
        rows = [{"name": r[0] or "", "n": r[1]} for r in conn.execute("SELECT folder, COUNT(*) FROM kb_docs WHERE folder != '' GROUP BY folder ORDER BY COUNT(*) DESC, folder")]
        conn.close()
    return rows


def _kb_get(doc_id: int) -> dict[str, Any] | None:
    with _kb_lock:
        conn = sqlite3.connect(KB_PATH)
        conn.row_factory = sqlite3.Row
        row = conn.execute("SELECT * FROM kb_docs WHERE id=?", (doc_id,)).fetchone()
        conn.close()
    return dict(row) if row else None


@app.get("/api/kb/docs")
async def kb_docs(q: str = "", folder: str = "", limit: int = 200):
    """资料列表；带 q 时是全文检索（结果带上下文片段）。folder：''=全部，'-'=未分组。"""
    limit = max(1, min(int(limit or 200), 500))
    if q.strip():
        rows = await asyncio.to_thread(_kb_search, q.strip(), 30)
        if folder == "-":
            rows = [r for r in rows if not r.get("folder")]
        elif folder:
            rows = [r for r in rows if r.get("folder") == folder]
        return JSONResponse({"docs": rows, "searched": True, "total": len(rows)}, headers={"Cache-Control": "no-store"})
    rows = _kb_list(folder, limit)
    for r in rows:
        r["date"] = time.strftime("%Y-%m-%d", time.localtime(float(r.get("ts") or 0)))
    return JSONResponse({"docs": rows, "searched": False, "total": len(rows)}, headers={"Cache-Control": "no-store"})


@app.get("/api/kb/folders")
async def kb_folders():
    return JSONResponse({"folders": _kb_folders()}, headers={"Cache-Control": "no-store"})


@app.post("/api/kb/docs")
async def kb_add_doc(req: Request):
    """粘贴文本入库：{title, text, folder?}。"""
    try:
        body = await req.json()
    except Exception:
        return JSONResponse({"ok": False, "error": "请求体不是 JSON"}, status_code=400)
    text = str(body.get("text") or "")
    if not text.strip():
        return JSONResponse({"ok": False, "error": "内容是空的"}, status_code=400)
    doc_id = _kb_add(str(body.get("title") or ""), text, str(body.get("folder") or ""), "paste")
    doc = _kb_get(doc_id) or {}
    return JSONResponse({"ok": True, "id": doc_id, "chars": doc.get("chars"), "truncated": bool(doc.get("truncated"))})


@app.post("/api/kb/upload")
async def kb_upload(file: UploadFile = File(...), folder: str = Form("")):
    """上传文件入库：解析（pdf/docx/xlsx/文本）→ 存进资料库。上传和解析都发生在电脑上。"""
    data = await file.read()
    if not data:
        return JSONResponse({"ok": False, "error": "文件为空"}, status_code=400)
    if len(data) > 25 * 1024 * 1024:
        return JSONResponse({"ok": False, "error": "文件超过 25MB"}, status_code=400)
    name = (file.filename or "file").strip()
    r = await asyncio.to_thread(_extract_upload_text, name, data, KB_MAX_CHARS)
    if r["err"]:
        return JSONResponse({"ok": False, "error": f"{name}：{r['err']}"}, status_code=200)
    doc_id = _kb_add(name, r["text"], folder, "upload:" + (r["ext"] or "file"))
    return JSONResponse({"ok": True, "id": doc_id, "title": name[:120], "chars": r["chars"], "truncated": r["truncated"]})


@app.get("/api/kb/docs/{doc_id}")
async def kb_get_doc(doc_id: int):
    doc = _kb_get(doc_id)
    if doc is None:
        return JSONResponse({"ok": False, "error": "没有这篇资料"}, status_code=404)
    doc["date"] = time.strftime("%Y-%m-%d %H:%M", time.localtime(float(doc.get("ts") or 0)))
    return JSONResponse({"ok": True, "doc": doc})


@app.delete("/api/kb/docs/{doc_id}")
async def kb_del_doc(doc_id: int):
    if not _kb_del(doc_id):
        return JSONResponse({"ok": False, "error": "没有这篇资料"}, status_code=404)
    return JSONResponse({"ok": True})


# ---------------------------------------------------------------- 文件访问码：扫码访问电脑文件夹
# 电脑端把某个文件夹生成一个二维码（链接里带随机分享码），手机扫码后用浏览器直接
# 浏览/预览/下载该文件夹里的文件，并可一键"存入资料库"。分享码即唯一凭据，
# 删除分享立即失效；访问范围严格限制在该文件夹内部（resolve 后越界一律拒绝）。
FS_MAX_LIST = 500
FS_MAX_FILE = 200 * 1024 * 1024  # 单文件下载上限
FS_TEXT_EXTS = (".txt", ".md", ".csv", ".json", ".log", ".xml", ".html", ".htm", ".py", ".js", ".ts", ".css", ".yml", ".yaml", ".ini", ".bat", ".ps1")
FS_IMG_EXTS = (".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg")


def _fs_init() -> None:
    with _kb_lock:
        conn = sqlite3.connect(KB_PATH)
        conn.execute("CREATE TABLE IF NOT EXISTS file_shares(id TEXT PRIMARY KEY, path TEXT, note TEXT, ts REAL)")
        conn.commit()
        conn.close()


def _fs_get(sid: str) -> dict[str, Any] | None:
    with _kb_lock:
        conn = sqlite3.connect(KB_PATH)
        conn.row_factory = sqlite3.Row
        row = conn.execute("SELECT * FROM file_shares WHERE id=?", (sid,)).fetchone()
        conn.close()
    return dict(row) if row else None


def _fs_root(sid: str) -> Path | None:
    share = _fs_get(sid)
    if share is None:
        return None
    try:
        p = Path(str(share["path"]))
    except Exception:
        return None
    return p if p.is_dir() else None


def _fs_safe(root: Path, rel: str) -> Path | None:
    """把客户端传来的相对路径限制在分享根目录内（防 ../、绝对路径、符号链接逃逸）。"""
    try:
        clean = str(rel or "").replace("\\", "/").lstrip("/")
        target = (root / clean).resolve()
        root_r = root.resolve()
    except Exception:
        return None
    if target == root_r or root_r in target.parents:
        return target
    return None


def _fs_list_dir(root: Path, rel: str) -> tuple[list[dict[str, Any]], str]:
    """列目录：子文件夹在前，名称排序；返回 (entries, 相对路径)。"""
    target = _fs_safe(root, rel)
    if target is None or not target.is_dir():
        return [], ""
    entries: list[dict[str, Any]] = []
    try:
        children = list(target.iterdir())[:FS_MAX_LIST]
    except Exception as exc:  # noqa: BLE001
        print(f"[files_share] 列目录失败 {target}: {exc}", flush=True)
        return [], ""
    for child in children:
        try:
            rel_child = child.relative_to(root.resolve()).as_posix()
            stat = child.stat()
            entries.append({
                "name": child.name,
                "dir": child.is_dir(),
                "path": rel_child,
                "size": 0 if child.is_dir() else stat.st_size,
                "mtime": int(stat.st_mtime),
            })
        except Exception:
            continue
    entries.sort(key=lambda e: (not e["dir"], e["name"].lower()))
    rel_out = target.relative_to(root.resolve()).as_posix()
    return entries, "" if rel_out == "." else rel_out


def _fs_dl_headers(name: str, download: bool) -> dict[str, str]:
    from urllib.parse import quote as _q
    kind = "attachment" if download else "inline"
    return {"Content-Disposition": f"{kind}; filename=\"{name.encode('ascii', 'ignore').decode() or 'file'}\"; filename*=UTF-8''{_q(name)}"}


@app.get("/api/files_shares")
async def files_shares_list():
    """电脑端管理：已开放的文件夹清单（顺带标记文件夹是否还存在）。"""
    with _kb_lock:
        conn = sqlite3.connect(KB_PATH)
        conn.row_factory = sqlite3.Row
        rows = [dict(r) for r in conn.execute("SELECT id, path, note, ts FROM file_shares ORDER BY ts DESC")]
        conn.close()
    for r in rows:
        r["date"] = time.strftime("%Y-%m-%d %H:%M", time.localtime(float(r.get("ts") or 0)))
        r["exists"] = Path(str(r.get("path") or "")).is_dir()
    return JSONResponse({"shares": rows}, headers={"Cache-Control": "no-store"})


@app.post("/api/files_shares")
async def files_shares_add(req: Request):
    """开放一个文件夹：{path, note?}。整盘根目录拒绝开放。"""
    try:
        body = await req.json()
    except Exception:
        return JSONResponse({"ok": False, "error": "请求体不是 JSON"}, status_code=400)
    raw = str(body.get("path") or "").strip().strip('"')
    if not raw:
        return JSONResponse({"ok": False, "error": "请填写文件夹路径"}, status_code=400)
    try:
        p = Path(raw).expanduser()
    except Exception:
        return JSONResponse({"ok": False, "error": "路径不合法"}, status_code=400)
    if not p.is_absolute():
        return JSONResponse({"ok": False, "error": "请填完整路径（如 C:\\Users\\你\\Desktop\\资料）"}, status_code=400)
    try:
        p = p.resolve()
    except Exception:
        return JSONResponse({"ok": False, "error": "路径不合法"}, status_code=400)
    if p.parent == p:
        return JSONResponse({"ok": False, "error": "整盘根目录（如 C:\\）不允许开放，请选一个具体文件夹"}, status_code=400)
    if not p.is_dir():
        return JSONResponse({"ok": False, "error": f"这个路径不是文件夹或不存在：{p}"}, status_code=400)
    sid = uuid.uuid4().hex[:12]
    note = str(body.get("note") or "").strip()[:60]
    with _kb_lock:
        conn = sqlite3.connect(KB_PATH)
        conn.execute("INSERT INTO file_shares(id, path, note, ts) VALUES (?,?,?,?)", (sid, str(p), note, time.time()))
        conn.commit()
        conn.close()
    return JSONResponse({"ok": True, "id": sid, "path": str(p)})


@app.delete("/api/files_shares/{sid}")
async def files_shares_del(sid: str):
    with _kb_lock:
        conn = sqlite3.connect(KB_PATH)
        cur = conn.execute("DELETE FROM file_shares WHERE id=?", (sid,))
        conn.commit()
        conn.close()
    if cur.rowcount == 0:
        return JSONResponse({"ok": False, "error": "没有这个分享"}, status_code=404)
    return JSONResponse({"ok": True})


@app.get("/api/server_info")
async def server_info():
    """给前端拼二维码链接用：局域网地址 + 公网隧道 + HTTPS 监听状态。"""
    try:
        ips = local_ipv4()
    except Exception:
        ips = []
    cfg = load_config()
    hs_port = int(cfg.get("https_port") or 0)
    tn_port = int(cfg.get("tunnel_port") or 0)
    # 局域网纯 HTTP 地址优先用固定回源端口（手机在同一 Wi-Fi 时直接连它）；
    # 没开隧道监听时退回主端口（Electron 随机端口的场景下这个地址不可稳定使用）
    lan_port = tn_port or SERVER_PORT
    return JSONResponse({
        "lan": [f"http://{ip}:{lan_port}" for ip in ips],
        "lan_https": [f"https://{ip}:{hs_port}" for ip in ips] if hs_port else [],
        "public_url": (cfg.get("public_url") or "").strip(),
        "https_port": hs_port,
        "tunnel_port": tn_port,
        "tunnel_active": bool(_tunnel_state.get("running")),
        "https_active": bool(_https_state.get("running")),
        "pairing_enabled": bool(cfg.get("pairing_enabled", True)),
        "port": SERVER_PORT,
    }, headers={"Cache-Control": "no-store"})


@app.get("/api/qr")
async def qr_svg(text: str = "", box: int = 8):
    """生成二维码 SVG（纯本地生成，不经过任何第三方服务）。"""
    text = (text or "").strip()[:600]
    if not text:
        return JSONResponse({"ok": False, "error": "缺少 text"}, status_code=400)
    try:
        import io as _io

        import qrcode
        import qrcode.image.svg
    except Exception:
        if not _ensure_pkg(("qrcode",), "qrcode"):
            return JSONResponse({"ok": False, "error": "二维码库安装失败，请手动执行 pip install qrcode"}, status_code=200)
        try:
            import io as _io

            import qrcode
            import qrcode.image.svg
        except Exception as exc:  # noqa: BLE001
            return JSONResponse({"ok": False, "error": f"二维码库导入失败：{exc}"[:160]}, status_code=200)
    try:
        img = qrcode.make(text, image_factory=qrcode.image.svg.SvgPathImage, box_size=max(2, min(int(box or 8), 16)))
        buf = _io.BytesIO()
        img.save(buf)
    except Exception as exc:  # noqa: BLE001
        return JSONResponse({"ok": False, "error": f"生成失败：{exc}"[:160]}, status_code=200)
    return Response(content=buf.getvalue(), media_type="image/svg+xml", headers={"Cache-Control": "no-store"})


# ---------------- 设备配对（手机扫码关联电脑端） ----------------
# 电脑端「手机连接」面板出二维码，手机扫码打开后向这里登记/心跳；
# 电脑端轮询 /api/pair/list 显示哪些设备在线。内存表即可：服务重启清零无妨。
_pair_lock = threading.Lock()
_pair_devices: dict[str, dict[str, Any]] = {}  # device_id -> {name, platform, last}


@app.post("/api/pair")
async def pair_register(request: Request):
    """手机端配对登记/心跳：打开页面后立即发一次，之后每 25s 一次。"""
    try:
        body = await request.json()
    except Exception:
        body = {}
    dev = str(body.get("device_id") or "").strip()[:64]
    if not dev:
        return JSONResponse({"ok": False, "error": "缺少 device_id"}, status_code=400)
    name = (str(body.get("name") or "").strip()[:40]) or "手机"
    platform = str(body.get("platform") or "").strip()[:40]
    with _pair_lock:
        _pair_devices[dev] = {"name": name, "platform": platform, "last": time.time()}
    return JSONResponse({"ok": True, "now": int(time.time() * 1000)}, headers={"Cache-Control": "no-store"})


@app.get("/api/pair/list")
async def pair_list():
    """电脑端轮询：返回最近 5 分钟登记过的设备；90 秒内有心跳算在线。"""
    now = time.time()
    out = []
    with _pair_lock:
        for dev in [k for k, v in _pair_devices.items() if now - v["last"] > 300]:
            _pair_devices.pop(dev, None)
        for v in _pair_devices.values():
            out.append(
                {
                    "name": v["name"],
                    "platform": v["platform"],
                    "online": now - v["last"] <= 90,
                    "last": int(v["last"] * 1000),
                }
            )
    out.sort(key=lambda x: x["last"], reverse=True)
    return JSONResponse({"ok": True, "devices": out}, headers={"Cache-Control": "no-store"})


# ---------------- 扫码配对 v2：加入码 + 确认码 + 设备信任 ----------------
# 电脑端 POST /api/pair/code 领一次性加入码 → 二维码链接带 ?join=码 →
# 手机打开后 POST /api/pair/join（屏幕显示 4 位确认码）→ 电脑端核对确认码点「允许」
# → 服务端签发设备令牌，手机 poll 拿到令牌存本地；此后设备令牌就是钥匙，电脑端可随时吊销。
# 二维码里不再带主口令：拍到二维码的人没有电脑端点「允许」也进不来。
_JOIN_TTL = 1800  # 加入码有效期（秒，30 分钟）：手机经常过一会儿才扫，太短会「配对码已失效」
_JOIN_GRACE = 600  # 过期宽限（秒）：刚过期不久的旧码仍可发起配对（仍需电脑端确认码，安全不受影响）
_REQ_TTL = 300   # 待确认请求有效期（秒）
_join_lock = threading.Lock()
_join_codes: dict[str, dict[str, Any]] = {}  # code -> {expires, attempts, req_id}
_pair_reqs: dict[str, dict[str, Any]] = {}   # req_id -> {code,name,platform,confirm,expires,state,token,dev_id}
_https_state: dict[str, Any] = {"running": False, "port": 0}


def _tunnel_host_of(url: str) -> str:
    """从公网隧道地址里取主机名（给证书 SAN 用）。"""
    url = (url or "").strip()
    if not url:
        return ""
    if not re.match(r"^https?://", url):
        url = "https://" + url
    return urllib.parse.urlparse(url).hostname or ""


def https_enabled() -> bool:
    return int(load_config().get("https_port") or 0) > 0


async def https_listener_loop(main_srv: Any = None) -> None:
    """本地 HTTPS 监听 worker（默认 8443）：隧道回源目标 + 局域网加密访问。

    main_srv 传 uvicorn.Server 时随主服务一起退；传 None（desktop.py 线程模式）
    则作为 daemon 线程随进程退出。证书 SAN 覆盖局域网 IP 与隧道域名；
    public_url / https_port 运行中改动后几秒内热更新（重签证书 + 重启监听）。
    """
    import uvicorn as _uv

    class _NoSig(_uv.Server):
        """监听不装自己的信号处理器：Ctrl+C 只由主服务接。"""

        @contextlib.contextmanager
        def capture_signals(self):
            yield

    def _hosts() -> list[str]:
        hosts: list[str] = []
        try:
            hosts += local_ipv4()
        except Exception:
            pass
        host = _tunnel_host_of(load_config().get("public_url") or "")
        if host:
            hosts.append(host)
        return [h for h in dict.fromkeys(hosts) if h]

    warn_bind = False
    while main_srv is None or not main_srv.should_exit:
        port = int(load_config().get("https_port") or 0)
        if port <= 0:
            _https_state["running"] = False
            await asyncio.sleep(2)
            continue
        hosts = _hosts()
        mytag = ",".join(sorted(hosts))
        try:
            cert_file, key_file = ensure_cert(hosts)
        except Exception as exc:  # noqa: BLE001
            _https_state["running"] = False
            print(f"[HTTPS] 证书生成失败（{exc}），30 秒后重试", flush=True)
            await asyncio.sleep(30)
            continue
        conf = _uv.Config(
            app,
            host="0.0.0.0",
            port=port,
            ssl_certfile=str(cert_file),
            ssl_keyfile=str(key_file),
            lifespan="off",
            log_level="warning",
            access_log=False,
        )
        srv = _NoSig(conf)

        async def _serve_safe() -> None:
            # uvicorn bind 失败会 sys.exit(3)：SystemExit 属于 BaseException，
            # 会炸穿 event loop 杀死 worker（Python 3.14 实测）。包一层吞掉，
            # 让下方的 started 检查按普通“启动失败”处理并重试。
            try:
                await srv.serve()
            except BaseException:  # noqa: BLE001, S110
                pass

        task = asyncio.create_task(_serve_safe())
        for _ in range(50):
            await asyncio.sleep(0.1)
            if getattr(srv, "started", False) or task.done():
                break
        if task.done() or not getattr(srv, "started", False):
            _https_state["running"] = False
            if not warn_bind:
                print(f"[HTTPS] 端口 {port} 监听失败（可能被占用），先用 HTTP，30 秒后重试", flush=True)
                warn_bind = True
            if not task.done():
                task.cancel()
            await asyncio.sleep(30)
            continue
        _https_state["running"] = True
        warn_bind = False
        print(f"[HTTPS] 监听 {port}（证书覆盖：{mytag}）", flush=True)
        while not srv.should_exit and (main_srv is None or not main_srv.should_exit):
            await asyncio.sleep(2)
            if ",".join(sorted(_hosts())) != mytag or int(load_config().get("https_port") or 0) != port:
                print("[HTTPS] 隧道/证书配置变化，热更新监听……", flush=True)
                break
        srv.should_exit = True
        try:
            await asyncio.wait_for(asyncio.shield(task), timeout=5)
        except Exception:  # noqa: BLE001
            task.cancel()
        _https_state["running"] = False
        if main_srv is not None and main_srv.should_exit:
            return
        await asyncio.sleep(1)


def start_https_listener() -> None:
    """给 desktop.py 等宿主用：在独立线程里跑 HTTPS 监听（EXE 不走 main.__main__）。"""
    threading.Thread(target=lambda: asyncio.run(https_listener_loop()), name="aivoice-https", daemon=True).start()


_tunnel_state: dict[str, Any] = {"running": False, "port": 0}


async def tunnel_listener_loop(main_srv: Any = None) -> None:
    """本地隧道回源监听（默认 8443，纯 HTTP）。

    Sakura TCP 隧道开着「自动 HTTPS」时，节点用自己的真证书把手机那端的 TLS 终结掉，
    再用纯 HTTP 回源到本地——所以这个端口必须是 HTTP，手机才能直接打开、无需装证书。
    跟 HTTPS 监听同一套套路：端口被占用就 30 秒重试，配置热更新。
    """
    import uvicorn as _uv

    class _NoSig(_uv.Server):
        @contextlib.contextmanager
        def capture_signals(self):
            yield

    warn_bind = False
    while main_srv is None or not main_srv.should_exit:
        port = int(load_config().get("tunnel_port") or 0)
        if port <= 0:
            _tunnel_state["running"] = False
            await asyncio.sleep(2)
            continue
        conf = _uv.Config(
            app,
            host="0.0.0.0",
            port=port,
            lifespan="off",
            log_level="warning",
            access_log=False,
        )
        srv = _NoSig(conf)

        async def _serve_safe() -> None:
            try:
                await srv.serve()
            except BaseException:  # noqa: BLE001, S110
                pass

        task = asyncio.create_task(_serve_safe())
        for _ in range(50):
            await asyncio.sleep(0.1)
            if getattr(srv, "started", False) or task.done():
                break
        if task.done() or not getattr(srv, "started", False):
            _tunnel_state["running"] = False
            if not warn_bind:
                print(f"[隧道] 端口 {port} 监听失败（可能被另一个实例占用），30 秒后重试", flush=True)
                warn_bind = True
            if not task.done():
                task.cancel()
            await asyncio.sleep(30)
            continue
        _tunnel_state["running"] = True
        _tunnel_state["port"] = port
        warn_bind = False
        print(f"[隧道] 回源监听 http://0.0.0.0:{port}（Sakura 隧道「自动 HTTPS」的回源目标）", flush=True)
        while not srv.should_exit and (main_srv is None or not main_srv.should_exit):
            await asyncio.sleep(2)
            if int(load_config().get("tunnel_port") or 0) != port:
                print("[隧道] 配置变化，热更新监听……", flush=True)
                break
        srv.should_exit = True
        try:
            await asyncio.wait_for(asyncio.shield(task), timeout=5)
        except Exception:  # noqa: BLE001
            task.cancel()
        _tunnel_state["running"] = False
        if main_srv is not None and main_srv.should_exit:
            return
        await asyncio.sleep(1)


def start_tunnel_listener() -> None:
    """给 desktop.py 等宿主用：在独立线程里跑隧道回源监听（纯 HTTP）。"""
    threading.Thread(target=lambda: asyncio.run(tunnel_listener_loop()), name="aivoice-tunnel", daemon=True).start()


def tunnel_enabled() -> bool:
    return int(load_config().get("tunnel_port") or 0) > 0


def _join_code() -> str:
    alphabet = "234679ACDEFHJKLMNPRTUVWXY"  # 去掉 0/O/1/I/5/S/B/8 这类易混字符
    return "".join(secrets.choice(alphabet) for _ in range(6))


def _purge_pair(now: float) -> None:
    for c in [c for c, v in _join_codes.items() if v["expires"] + _JOIN_GRACE <= now]:
        _join_codes.pop(c, None)
    for r in [r for r, v in _pair_reqs.items() if v["state"] == "pending" and v["expires"] <= now]:
        _pair_reqs.pop(r, None)


@app.post("/api/pair/code")
async def pair_new_code(request: Request):
    """电脑端领一次性加入码（10 分钟有效，批准后即焚）。"""
    deny = _master_required(request)
    if deny:
        return deny
    now = time.time()
    with _join_lock:
        _purge_pair(now)
        code = _join_code()
        while code in _join_codes:
            code = _join_code()
        _join_codes[code] = {"expires": now + _JOIN_TTL, "attempts": 0, "req_id": ""}
    return JSONResponse({"ok": True, "code": code, "expires_in": _JOIN_TTL}, headers={"Cache-Control": "no-store"})


@app.post("/api/pair/join")
async def pair_join(request: Request):
    """手机扫码后登记待确认请求，返回 4 位确认码（电脑端核对后点允许）。"""
    try:
        body = await request.json()
    except Exception:
        body = {}
    code = str(body.get("code") or "").strip().upper()[:16]
    if not code:
        return JSONResponse({"ok": False, "error": "缺少加入码"}, status_code=400)
    if not load_config().get("pairing_enabled", True):
        return JSONResponse({"ok": False, "error": "电脑端已关闭「允许新手机配对」"}, status_code=403)
    now = time.time()
    with _join_lock:
        _purge_pair(now)
        rec = _join_codes.get(code)
        if not rec:
            return JSONResponse({"ok": False, "error": "加入码无效或已过期，请在电脑端重新生成"}, status_code=403)
        if rec["req_id"] and rec["req_id"] in _pair_reqs and _pair_reqs[rec["req_id"]]["state"] == "pending":
            # 同一个码重复提交（手机刷新页面）：返回同一张待确认单，不产生新请求
            r = _pair_reqs[rec["req_id"]]
            return JSONResponse(
                {"ok": True, "req_id": rec["req_id"], "confirm": r["confirm"], "expires_in": max(1, int(r["expires"] - now))},
                headers={"Cache-Control": "no-store"},
            )
        rec["attempts"] += 1
        if rec["attempts"] > 20:
            _join_codes.pop(code, None)
            return JSONResponse({"ok": False, "error": "请求次数过多，加入码已作废，请重新扫码"}, status_code=429)
        req_id = secrets.token_urlsafe(12)
        confirm = f"{secrets.randbelow(10000):04d}"
        name = (str(body.get("name") or "").strip()[:40]) or "手机"
        platform = str(body.get("platform") or "").strip()[:40]
        _pair_reqs[req_id] = {
            "code": code, "name": name, "platform": platform, "confirm": confirm,
            "expires": now + _REQ_TTL, "state": "pending", "token": "", "dev_id": "",
        }
        rec["req_id"] = req_id
    return JSONResponse(
        {"ok": True, "req_id": req_id, "confirm": confirm, "expires_in": _REQ_TTL},
        headers={"Cache-Control": "no-store"},
    )


@app.get("/api/pair/poll")
async def pair_poll(request: Request):
    """手机轮询确认结果；批准后返回一次性签发的设备令牌。"""
    req_id = request.query_params.get("req_id", "").strip()
    code = request.query_params.get("code", "").strip().upper()
    now = time.time()
    with _join_lock:
        _purge_pair(now)
        r = _pair_reqs.get(req_id)
        if not r or r["code"] != code:
            return JSONResponse({"ok": False, "status": "expired", "error": "配对请求不存在或已过期"}, status_code=404)
        out: dict[str, Any] = {"ok": True, "status": r["state"]}
        if r["state"] == "approved":
            out["token"] = r["token"]
            out["device_id"] = r["dev_id"]
        return JSONResponse(out, headers={"Cache-Control": "no-store"})


@app.get("/api/pair/requests")
async def pair_requests(request: Request):
    """电脑端轮询：待确认的手机（含 4 位确认码，供人工核对）。"""
    deny = _master_required(request)
    if deny:
        return deny
    now = time.time()
    with _join_lock:
        _purge_pair(now)
        rows = [
            {
                "req_id": k,
                "name": v["name"],
                "platform": v["platform"],
                "confirm": v["confirm"],
                "code": v["code"],
                "expires_in": max(0, int(v["expires"] - now)),
            }
            for k, v in _pair_reqs.items()
            if v["state"] == "pending"
        ]
    return JSONResponse({"ok": True, "requests": rows}, headers={"Cache-Control": "no-store"})


@app.post("/api/pair/approve")
async def pair_approve(request: Request):
    """电脑端点允许：签发设备令牌并持久化（config.pair_devices，只存哈希）。"""
    deny = _master_required(request)
    if deny:
        return deny
    try:
        body = await request.json()
    except Exception:
        body = {}
    req_id = str(body.get("req_id") or "").strip()
    now = time.time()
    with _join_lock:
        r = _pair_reqs.get(req_id)
        if not r or r["state"] != "pending":
            return JSONResponse({"ok": False, "error": "没有这个待确认请求"}, status_code=404)
        if r["expires"] <= now:
            return JSONResponse({"ok": False, "error": "请求已超时，让手机重新扫码"}, status_code=410)
        token = secrets.token_urlsafe(24)
        dev_id = "d" + secrets.token_hex(6)
        r["state"] = "approved"
        r["token"] = token
        r["dev_id"] = dev_id
        _join_codes.pop(r["code"], None)  # 加入码用完即焚
        name, platform = r["name"], r["platform"]
    cfg = load_config()
    devs = [d for d in (cfg.get("pair_devices") or []) if isinstance(d, dict)]
    devs.append({"id": dev_id, "name": name, "platform": platform, "token_sha": _sha256_hex(token), "added": int(now), "last": int(now)})
    while len(devs) > 20:  # 最多记 20 台，挤掉最早的
        devs.pop(0)
    cfg["pair_devices"] = devs
    save_config(cfg)
    # 「手机连接了才开通道」：批准即视为手机接入，远程通道没开就顺手在后台拉起
    try:
        if not _frpc_running():
            threading.Thread(target=_tunnel_start, name="aivoice-tunnel-start", daemon=True).start()
    except Exception:
        pass
    return JSONResponse({"ok": True, "device_id": dev_id}, headers={"Cache-Control": "no-store"})


@app.post("/api/pair/deny")
async def pair_deny(request: Request):
    deny = _master_required(request)
    if deny:
        return deny
    try:
        body = await request.json()
    except Exception:
        body = {}
    req_id = str(body.get("req_id") or "").strip()
    with _join_lock:
        r = _pair_reqs.get(req_id)
        if not r:
            return JSONResponse({"ok": False, "error": "没有这个请求"}, status_code=404)
        r["state"] = "denied"
        _join_codes.pop(r["code"], None)
    return JSONResponse({"ok": True}, headers={"Cache-Control": "no-store"})


@app.post("/api/pair/revoke")
async def pair_revoke(request: Request):
    """电脑端移除已信任设备：它的令牌立即失效。"""
    deny = _master_required(request)
    if deny:
        return deny
    try:
        body = await request.json()
    except Exception:
        body = {}
    dev_id = str(body.get("id") or "").strip()
    cfg = load_config()
    before = cfg.get("pair_devices") or []
    devs = [d for d in before if isinstance(d, dict) and d.get("id") != dev_id]
    if len(devs) == len(before):
        return JSONResponse({"ok": False, "error": "没有这个设备"}, status_code=404)
    cfg["pair_devices"] = devs
    save_config(cfg)
    return JSONResponse({"ok": True}, headers={"Cache-Control": "no-store"})


@app.post("/api/pair/rename")
async def pair_rename(request: Request):
    """电脑端重命名已信任设备（「远程控制」页直接改设备名）。"""
    deny = _master_required(request)
    if deny:
        return deny
    try:
        body = await request.json()
    except Exception:
        body = {}
    dev_id = str(body.get("id") or "").strip()
    name = str(body.get("name") or "").strip()[:40]
    if not dev_id or not name:
        return JSONResponse({"ok": False, "error": "缺少 id 或 name"}, status_code=400)
    cfg = load_config()
    devs = [d for d in (cfg.get("pair_devices") or []) if isinstance(d, dict)]
    hit = next((d for d in devs if d.get("id") == dev_id), None)
    if not hit:
        return JSONResponse({"ok": False, "error": "没有这个设备"}, status_code=404)
    hit["name"] = name
    cfg["pair_devices"] = devs
    save_config(cfg)
    return JSONResponse({"ok": True}, headers={"Cache-Control": "no-store"})


@app.get("/api/pair/devices")
async def pair_devices_v2(request: Request):
    """电脑端：已信任设备 + 在线状态（手机心跳按 device_id 上报，90 秒内有心跳算在线）。"""
    deny = _master_required(request)
    if deny:
        return deny
    cfg = load_config()
    now = time.time()
    out = []
    with _pair_lock:
        for dev in cfg.get("pair_devices") or []:
            if not isinstance(dev, dict):
                continue
            hb = _pair_devices.get(str(dev.get("id") or ""))
            last = float((hb or {}).get("last") or dev.get("last") or 0)
            out.append({
                "id": dev.get("id") or "",
                "name": dev.get("name") or "手机",
                "platform": dev.get("platform") or "",
                "added": int(dev.get("added") or 0),
                "last": int(last * 1000),
                "online": bool(hb) and now - hb["last"] <= 90,
            })
    out.sort(key=lambda x: x["last"], reverse=True)
    return JSONResponse({"ok": True, "devices": out}, headers={"Cache-Control": "no-store"})


@app.post("/api/pair/toggle")
async def pair_toggle(request: Request):
    """电脑端开关「允许新手机配对」。"""
    deny = _master_required(request)
    if deny:
        return deny
    try:
        body = await request.json()
    except Exception:
        body = {}
    cfg = load_config()
    cfg["pairing_enabled"] = bool(body.get("enabled", True))
    save_config(cfg)
    return JSONResponse({"ok": True, "pairing_enabled": cfg["pairing_enabled"]}, headers={"Cache-Control": "no-store"})


@app.post("/api/pair/public_url")
async def pair_public_url(request: Request):
    """保存公网隧道地址（Sakura TCP 隧道 → 本地 HTTPS 端口）。

    HTTPS 监听每 2 秒检查一次配置，地址一存就会自动重签含隧道域名的证书
    并热重启监听，不用重启服务。
    """
    deny = _master_required(request)
    if deny:
        return deny
    try:
        body = await request.json()
    except Exception:
        body = {}
    url = str(body.get("url") or "").strip()
    if url:
        if not re.match(r"^https?://[^\s/]+(:\d+)?/?$", url):
            return JSONResponse({"ok": False, "error": "地址格式应为 https://节点域名:端口"}, status_code=400)
        if not _tunnel_host_of(url):
            return JSONResponse({"ok": False, "error": "无法从地址解析主机名"}, status_code=400)
    cfg = load_config()
    cfg["public_url"] = url
    save_config(cfg)
    return JSONResponse({"ok": True, "public_url": url, "host": _tunnel_host_of(url)}, headers={"Cache-Control": "no-store"})


@app.get("/ca.crt")
async def ca_crt():
    """本地根证书（DER）。手机装它并信任后，HTTPS 的自签警告消失。"""
    f = CERT_DIR / "local-ca.crt"
    if not f.exists():
        try:
            ensure_cert(local_ipv4() or ["127.0.0.1"])
        except Exception:
            return JSONResponse({"ok": False, "error": "证书还没生成"}, status_code=404)
    return Response(f.read_bytes(), media_type="application/x-x509-ca-cert", headers={"Cache-Control": "no-store"})


@app.get("/ios.mobileconfig")
async def ios_ca_profile():
    """iOS 一键安装描述文件：下载安装后到 设置→通用→关于本机→证书信任设置 打开完全信任。"""
    f = CERT_DIR / "local-ca.crt"
    if not f.exists():
        try:
            ensure_cert(local_ipv4() or ["127.0.0.1"])
        except Exception:
            return JSONResponse({"ok": False, "error": "证书还没生成"}, status_code=404)
    b64 = base64.b64encode(f.read_bytes()).decode("ascii")
    p_uuid = uuid.uuid5(uuid.NAMESPACE_URL, "aivoice-localca-payload-v1")
    s_uuid = uuid.uuid5(uuid.NAMESPACE_URL, "aivoice-localca-profile-v1")
    xml = f"""<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>PayloadContent</key>
  <array>
    <dict>
      <key>CertificateData</key>
      <data>{b64}</data>
      <key>PayloadCertificateFileName</key>
      <string>aivoice-local-ca.cer</string>
      <key>PayloadDescription</key>
      <string>AI语音助手本地根证书。安装后需到 设置 → 通用 → 关于本机 → 证书信任设置 打开完全信任。</string>
      <key>PayloadDisplayName</key>
      <string>AI语音助手 根证书</string>
      <key>PayloadIdentifier</key>
      <string>com.aivoice.localca</string>
      <key>PayloadOrganization</key>
      <string>AI Voice Chat</string>
      <key>PayloadType</key>
      <string>com.apple.security.root</string>
      <key>PayloadUUID</key>
      <string>{p_uuid}</string>
      <key>PayloadVersion</key>
      <integer>1</integer>
    </dict>
  </array>
  <key>PayloadDescription</key>
  <string>信任本地 HTTPS 根证书（AI语音助手）</string>
  <key>PayloadDisplayName</key>
  <string>AI语音助手 根证书</string>
  <key>PayloadIdentifier</key>
  <string>com.aivoice.localca.profile</string>
  <key>PayloadOrganization</key>
  <string>AI Voice Chat</string>
  <key>PayloadType</key>
  <string>Configuration</string>
  <key>PayloadUUID</key>
  <string>{s_uuid}</string>
  <key>PayloadVersion</key>
  <integer>1</integer>
</dict>
</plist>"""
    return Response(
        xml.encode("utf-8"),
        media_type="application/x-apple-aspen-config",
        headers={"Content-Disposition": 'attachment; filename="aivoice-ca.mobileconfig"', "Cache-Control": "no-store"},
    )


# ---------------- 远程通道（Sakura frpc）开关 ----------------
# 手机要用流量/外网访问时才需要它。开 = 拉起 SakuraFrp 启动器服务（它自己带配置启动 frpc）；
# 关 = 先停启动器再杀 frpc（frpc 有 --watch 守护，只杀 frpc 会被启动器重拉）。
SAKURA_SVC = Path(r"C:\Program Files\SakuraFrpLauncher\SakuraFrpService.exe")


def _frpc_running() -> bool:
    try:
        out = subprocess.run(
            ["tasklist", "/FI", "IMAGENAME eq frpc.exe"],
            capture_output=True,
            text=True,
            errors="ignore",
            creationflags=_nowindow(),
        ).stdout or ""
        return "frpc.exe" in out
    except Exception:
        return False


def _tunnel_start() -> str:
    if _frpc_running():
        return "通道已在运行"
    if not SAKURA_SVC.exists():
        return "没找到 SakuraFrp 启动器（C:\\Program Files\\SakuraFrpLauncher）"
    try:
        subprocess.Popen(
            [str(SAKURA_SVC)],
            cwd=str(SAKURA_SVC.parent),
            creationflags=subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            stdin=subprocess.DEVNULL,
        )
    except Exception as exc:  # noqa: BLE001
        return f"启动失败：{exc}"
    for _ in range(16):
        time.sleep(0.5)
        if _frpc_running():
            return "已启动"
    return "启动器已拉起，frpc 还没就绪（去 Sakura 启动器看隧道状态）"


def _tunnel_stop() -> str:
    subprocess.run(["taskkill", "/IM", "SakuraFrpService.exe", "/F"], capture_output=True, creationflags=_nowindow())
    subprocess.run(["taskkill", "/IM", "frpc.exe", "/F"], capture_output=True, creationflags=_nowindow())
    time.sleep(0.6)
    return "已停止" if not _frpc_running() else "frpc 没有退干净（可能有守护进程，稍后重试）"


def maybe_autostart_tunnel() -> None:
    """按 tunnel_on 的期望状态拉起远程通道；绝不主动关（关只由用户在面板上操作）。"""

    def _go():
        try:
            if load_config().get("tunnel_on", True) and not _frpc_running():
                _tunnel_start()
        except Exception:
            pass

    threading.Thread(target=_go, name="aivoice-tunnel-auto", daemon=True).start()


@app.get("/api/tunnel")
async def tunnel_status():
    cfg = load_config()
    return JSONResponse(
        {
            "ok": True,
            "running": _frpc_running(),
            "on": bool(cfg.get("tunnel_on", True)),
            "public_url": (cfg.get("public_url") or "").strip(),
        },
        headers={"Cache-Control": "no-store"},
    )


@app.post("/api/tunnel/toggle")
async def tunnel_toggle(request: Request):
    deny = _master_required(request)
    if deny:
        return deny
    try:
        body = await request.json()
    except Exception:
        body = {}
    on = bool(body.get("on"))
    cfg = load_config()
    cfg["tunnel_on"] = on
    save_config(cfg)
    msg = _tunnel_start() if on else _tunnel_stop()
    return JSONResponse({"ok": True, "on": on, "running": _frpc_running(), "msg": msg}, headers={"Cache-Control": "no-store"})


_FS_PAGE = r"""<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover,user-scalable=no">
<meta name="theme-color" content="#0d0f14">
<title>__TITLE__</title>
<style>
:root{
  --bg:#0d0f14;--surface:#161b23;--surface2:#1d2530;--line:#273040;
  --txt:#ececf1;--dim:#a4adb8;--faint:#697382;
  --accent:#10a37f;--accent-deep:#0d8a6a;--accent-soft:rgba(16,163,127,.14);
  --warn:#e5a53c;--danger:#e05a5a;
  color-scheme:dark;
}
*{box-sizing:border-box;margin:0;padding:0;-webkit-tap-highlight-color:transparent}
html,body{height:100%}
body{background:var(--bg);color:var(--txt);font-family:-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;font-size:15px;line-height:1.5;overscroll-behavior-y:none}
button{font-family:inherit;border:0;background:none;color:inherit;cursor:pointer}
input{font-family:inherit}

/* ---------- 顶栏 ---------- */
header{position:sticky;top:0;z-index:20;background:rgba(13,15,20,.88);backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);border-bottom:1px solid var(--line);padding-top:env(safe-area-inset-top)}
.hd{display:flex;align-items:center;gap:6px;padding:10px 12px 8px}
.hbtn{flex:none;width:34px;height:34px;border-radius:11px;background:var(--surface2);display:flex;align-items:center;justify-content:center;color:var(--txt);transition:transform .12s,opacity .2s}
.hbtn:active{transform:scale(.9)}
.hbtn[disabled]{opacity:.3;pointer-events:none}
.ht{flex:1;min-width:0;padding:0 2px}
.ht b{display:block;font-size:15.5px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ht small{display:block;font-size:11px;color:var(--faint);margin-top:1px}
.crumbs{display:flex;align-items:center;gap:2px;padding:0 12px 10px;overflow-x:auto;scrollbar-width:none;white-space:nowrap}
.crumbs::-webkit-scrollbar{display:none}
.crumb{flex:none;font-size:12.5px;color:var(--dim);padding:4px 8px;border-radius:8px;max-width:140px;overflow:hidden;text-overflow:ellipsis;transition:background .15s,color .15s}
.crumb.on{color:var(--txt);background:var(--surface2);font-weight:600}
.crumb:active{background:var(--surface2)}
.crumbs .sep{flex:none;color:var(--faint);font-size:11px}

/* ---------- 工具行 ---------- */
.tools{display:flex;align-items:center;gap:10px;padding:12px 14px 4px}
#count{flex:none;font-size:11.5px;color:var(--faint)}
#filter{flex:1;min-width:0;height:36px;padding:0 12px;border-radius:11px;border:1px solid var(--line);background:var(--surface);color:var(--txt);font-size:13.5px;outline:none;transition:border-color .15s}
#filter:focus{border-color:var(--accent)}
#filter::placeholder{color:var(--faint)}

/* ---------- 列表 ---------- */
main{padding:8px 12px calc(34px + env(safe-area-inset-bottom))}
.list-anim{animation:slideIn .24s cubic-bezier(.32,.72,0,1) both}
.list-anim.back{animation:slideBack .24s cubic-bezier(.32,.72,0,1) both}
@keyframes slideIn{from{opacity:0;transform:translateX(14px)}to{opacity:1;transform:none}}
@keyframes slideBack{from{opacity:0;transform:translateX(-14px)}to{opacity:1;transform:none}}
.row{display:flex;align-items:center;gap:12px;padding:11px 12px;border-radius:14px;background:var(--surface);border:1px solid var(--line);margin-bottom:8px;min-width:0;cursor:pointer;transition:transform .12s,background .15s}
.row:active{transform:scale(.985);background:var(--surface2)}
.row .ic{flex:none;width:38px;height:38px;border-radius:12px;display:flex;align-items:center;justify-content:center}
.row .ic svg{width:20px;height:20px}
.row .t{flex:1;min-width:0}
.row .t b{display:block;font-size:14.5px;font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.row .t small{display:block;font-size:11.5px;color:var(--faint);margin-top:2px}
.row .chev{flex:none;color:var(--faint)}
.ic-dir{background:rgba(58,160,255,.16);color:#5db3ff}
.ic-code{background:rgba(143,123,255,.16);color:#a693ff}
.ic-doc{background:rgba(77,163,255,.14);color:#6cb0ff}
.ic-img{background:rgba(224,102,154,.16);color:#ef86b2}
.ic-pdf{background:rgba(224,90,90,.16);color:#ef7d7d}
.ic-zip{background:rgba(217,161,60,.16);color:#e6b95f}
.ic-other{background:rgba(164,173,184,.14);color:#9aa5b1}

/* ---------- 状态 ---------- */
.empty{text-align:center;padding:52px 20px;color:var(--faint)}
.empty svg{width:44px;height:44px;color:var(--faint);opacity:.6;margin-bottom:12px}
.empty p{font-size:13.5px}
.skel{height:60px;border-radius:14px;background:var(--surface);border:1px solid var(--line);margin-bottom:8px;opacity:.6;animation:pulse 1.1s ease-in-out infinite}
@keyframes pulse{50%{opacity:.3}}
.errbox{text-align:center;padding:40px 20px;color:var(--dim)}
.errbox button{margin-top:14px;padding:9px 22px;border-radius:12px;background:var(--accent);color:#fff;font-size:14px;font-weight:600}

footer{padding:0 16px calc(16px + env(safe-area-inset-bottom));color:var(--faint);font-size:11px;line-height:1.7;text-align:center}

/* ---------- 底部操作抽屉 ---------- */
#sheet{position:fixed;inset:0;z-index:40;display:none}
#sheet.on{display:block}
#sheet .bd{position:absolute;inset:0;background:rgba(0,0,0,.55);opacity:0;transition:opacity .22s}
#sheet.show .bd{opacity:1}
#sheet .card{position:absolute;left:10px;right:10px;bottom:env(safe-area-inset-bottom);background:var(--surface);border:1px solid var(--line);border-radius:20px 20px 0 0;padding:14px 14px 14px;transform:translateY(101%);transition:transform .3s cubic-bezier(.32,.72,0,1)}
#sheet.show .card{transform:none}
#sheet .shn{display:flex;align-items:baseline;gap:8px;padding:2px 4px 10px}
#sheet .shn b{font-size:15px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#sheet .shn small{flex:none;font-size:11.5px;color:var(--faint)}
.op{width:100%;display:flex;align-items:center;gap:12px;padding:13px 10px;border-radius:13px;font-size:15px;text-align:left;transition:background .15s}
.op:active{background:var(--surface2)}
.op svg{width:19px;height:19px;flex:none;color:var(--dim)}
.op.primary{color:var(--accent);font-weight:600}
.op.primary svg{color:var(--accent)}
.op.cancel{justify-content:center;color:var(--dim);margin-top:4px}
#sheet a.op{text-decoration:none;color:var(--txt)}

/* ---------- 预览 ---------- */
#pv{position:fixed;inset:0;z-index:50;background:var(--bg);display:none;flex-direction:column}
#pv.on{display:flex}
#pv .bar{display:flex;align-items:center;gap:10px;padding:calc(10px + env(safe-area-inset-top)) 14px 10px;background:rgba(13,15,20,.92);border-bottom:1px solid var(--line)}
#pv .bar b{flex:1;min-width:0;font-size:14.5px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#pv .bar .dl{flex:none;display:flex;align-items:center;gap:6px;color:var(--accent);font-size:13.5px;font-weight:600;text-decoration:none;padding:7px 12px;border-radius:11px;background:var(--accent-soft)}
#pv pre{flex:1;overflow:auto;padding:14px;font-size:12.5px;line-height:1.6;white-space:pre-wrap;word-break:break-all;color:#d7dde5;font-family:ui-monospace,SFMono-Regular,Consolas,Menlo,monospace;background:transparent}
#pv .imgwrap{flex:1;min-height:0;display:flex;align-items:center;justify-content:center;background:#000;padding:10px}
#pv img{max-width:100%;max-height:100%;object-fit:contain}
#pv .tail{padding:8px 14px calc(10px + env(safe-area-inset-bottom));font-size:11px;color:var(--faint);text-align:center;border-top:1px solid var(--line)}

/* ---------- 存资料库弹窗 ---------- */
#kbm{position:fixed;inset:0;z-index:60;display:none;align-items:center;justify-content:center;padding:24px;background:rgba(0,0,0,.6)}
#kbm.on{display:flex}
#kbm .card{width:min(340px,100%);background:var(--surface);border:1px solid var(--line);border-radius:18px;padding:18px;box-shadow:0 18px 48px rgba(0,0,0,.4);animation:pop .24s cubic-bezier(.32,.72,0,1) both}
@keyframes pop{from{opacity:0;transform:scale(.94) translateY(10px)}to{opacity:1;transform:none}}
#kbm h3{font-size:16px;margin-bottom:4px}
#kbm .sub{font-size:12px;color:var(--faint);margin-bottom:14px;word-break:break-all}
#kbm label{display:block;font-size:12.5px;color:var(--dim);margin:10px 0 6px}
#kbm input{width:100%;height:42px;padding:0 12px;border-radius:12px;border:1px solid var(--line);background:var(--surface2);color:var(--txt);font-size:14.5px;outline:none}
#kbm input:focus{border-color:var(--accent)}
#kbm .ops{display:flex;gap:10px;margin-top:16px}
#kbm .ops button{flex:1;height:42px;border-radius:12px;font-size:14.5px;font-weight:600}
#kbm .ops .no{background:var(--surface2);color:var(--dim)}
#kbm .ops .yes{background:var(--accent);color:#fff}
#kbm .kerr{color:var(--danger);font-size:12px;margin-top:8px;min-height:0}

/* ---------- 轻提示 ---------- */
#toast{position:fixed;left:50%;bottom:calc(30px + env(safe-area-inset-bottom));transform:translate(-50%,14px);z-index:70;background:#252d38;color:var(--txt);font-size:13px;padding:10px 16px;border-radius:12px;box-shadow:0 8px 26px rgba(0,0,0,.4);opacity:0;pointer-events:none;transition:opacity .25s,transform .25s;max-width:82vw;text-align:center}
#toast.on{opacity:1;transform:translate(-50%,0)}
</style></head>
<body>
<header>
  <div class="hd">
    <button id="back" class="hbtn" aria-label="返回"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 5l-7 7 7 7"/></svg></button>
    <div class="ht"><b id="title">__TITLE__</b><small id="sub">共享文件夹 · 只读浏览</small></div>
    <button id="home" class="hbtn" aria-label="回到顶层" disabled><svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 10.5L12 3l9 7.5"/><path d="M5 10v10h14V10"/></svg></button>
  </div>
  <nav id="crumb" class="crumbs"></nav>
</header>
<div class="tools">
  <span id="count"></span>
  <input id="filter" type="text" placeholder="筛选当前文件夹" autocapitalize="off" spellcheck="false" style="display:none">
</div>
<main><div id="list"></div></main>
<footer>此页面只能访问上面这一个文件夹 · 由电脑端生成，可随时在「工具 → 文件访问」里关闭分享</footer>

<div id="sheet"><div class="bd" onclick="hideSheet()"></div><div class="card" id="shCard"></div></div>
<div id="pv">
  <div class="bar">
    <button class="hbtn" onclick="closePv()" aria-label="关闭预览"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
    <b id="pvT"></b>
    <a class="dl" id="pvDl" download><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12M6 11l6 6 6-6"/><path d="M4 21h16"/></svg>下载</a>
  </div>
  <pre id="pvC" hidden></pre>
  <div class="imgwrap" id="pvW" hidden><img id="pvI" alt=""></div>
  <div class="tail" id="pvN"></div>
</div>
<div id="kbm">
  <div class="card">
    <h3>存入资料库</h3>
    <div class="sub" id="kbName"></div>
    <label>分区（可留空）</label>
    <input id="kbFolder" type="text" placeholder="如：项目资料" autocapitalize="off" spellcheck="false">
    <div id="tokWrap"><label>访问口令</label><input id="kbToken" type="password" placeholder="和助手网页里那个口令相同" autocapitalize="off" spellcheck="false"></div>
    <div class="kerr" id="kbErr"></div>
    <div class="ops"><button class="no" onclick="kbClose()">取消</button><button class="yes" id="kbGo">存入</button></div>
  </div>
</div>
<div id="toast"></div>

<script>
const SID="__SID__";
const $=id=>document.getElementById(id);
const TEXT=["txt","md","csv","json","log","xml","html","htm","ini","yml","yaml","toml","sql"];
const CODE=["py","js","ts","css","scss","vue","jsx","tsx","java","kt","c","h","cpp","hpp","cs","go","rs","rb","php","sh","bat","ps1","lua","swift","dart","gradle"];
const IMG=["png","jpg","jpeg","gif","webp","bmp","svg","ico"];
const PDF=["pdf"];
const ZIP=["zip","rar","7z","tar","gz"];
const DOCX=["doc","docx","xls","xlsx","ppt","pptx"];
let cur="",entries=[],filterVal="",animDir="";
const ICO={
 dir:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7.5A2.5 2.5 0 0 1 5.5 5h4l2 2.5h7A2.5 2.5 0 0 1 21 10v7.5a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5z"/></svg>',
 code:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/><path d="m10 12-2 2.5 2 2.5M14 12l2 2.5-2 2.5"/></svg>',
 doc:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/><path d="M9 13h6M9 17h4"/></svg>',
 img:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="3"/><circle cx="8.5" cy="9" r="1.6"/><path d="m4 17 5-4.5 4 3.5 3-2.5 4 3.5"/></svg>',
 pdf:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/><path d="M8.5 16c2-1 4.5-3.5 5-5.5.4-1.6-1-2.4-1.8-.9-1 1.8-.6 6 1.6 6.9"/></svg>',
 zip:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/><path d="M12 11v2m0 2v2m-1.5-8h3l-.5 2h-2z"/></svg>',
 other:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/></svg>',
 empty:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7.5A2.5 2.5 0 0 1 5.5 5h4l2 2.5h7A2.5 2.5 0 0 1 21 10v7.5a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5z"/><path d="M3 11h18" opacity=".5"/></svg>',
 chev:'<svg class="chev" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="m9 5 7 7-7 7"/></svg>',
 eye:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="3"/></svg>',
 kb:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20V4H6.5A2.5 2.5 0 0 0 4 6.5z"/><path d="M8 7.5h8M8 11.5h6"/></svg>',
 dl:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12M6 11l6 6 6-6"/><path d="M4 21h16"/></svg>'
};
function ext(n){return (n.split(".").pop()||"").toLowerCase()}
function kindOf(n){const k=ext(n);if(CODE.includes(k))return"code";if(IMG.includes(k))return"img";if(PDF.includes(k))return"pdf";if(ZIP.includes(k))return"zip";if(DOCX.includes(k))return"doc";if(TEXT.includes(k))return"doc";return"other"}
function viewable(n){const k=ext(n);return IMG.includes(k)||TEXT.includes(k)||CODE.includes(k)}
function fmt(n){return n>=1048576?(n/1048576).toFixed(1)+" MB":n>=1024?(n/1024).toFixed(1)+" KB":n+" B"}
function fmtDate(t){if(!t)return"";const d=new Date(t*1000),p=x=>(x<10?"0":"")+x;return (d.getMonth()+1)+"-"+p(d.getDate())+" "+p(d.getHours())+":"+p(d.getMinutes())}
function baseName(p){const a=p.split("/");return a[a.length-1]||"根目录"}
function toast(t){const el=$("toast");el.textContent=t;el.classList.add("on");clearTimeout(el._t);el._t=setTimeout(()=>el.classList.remove("on"),2200)}

async function load(p,dir){
  animDir=dir||"";
  cur=p||"";
  $("filter").value="";filterVal="";$("filter").style.display="none";
  renderCrumb();
  $("home").disabled=!cur;
  const list=$("list");
  list.innerHTML='<div class="skel"></div><div class="skel"></div><div class="skel"></div>';
  try{
    const r=await fetch(`/f/${SID}/list?path=${encodeURIComponent(cur)}`);
    const j=await r.json();
    if(!j.ok){renderError(j.error||"读取失败");return}
    entries=j.entries||[];
    document.title=(cur?baseName(cur)+" · ":"")+(j.note||"文件访问");
    $("sub").textContent="共享文件夹 · 只读浏览";
    render();
  }catch(e){renderError("网络错误："+e)}
}
function renderError(msg){
  $("count").textContent="";
  const list=$("list");list.className="";list.innerHTML="";
  const box=document.createElement("div");box.className="errbox";
  box.textContent=msg;
  const b=document.createElement("button");b.textContent="重试";b.onclick=()=>load(cur);
  box.appendChild(b);list.appendChild(box);
}
function renderCrumb(){
  const nav=$("crumb");nav.innerHTML="";
  const segs=cur?cur.split("/"):[];
  function chip(label,path,last){
    const b=document.createElement("button");b.className="crumb"+(last?" on":"");b.textContent=label;
    b.onclick=()=>{if(!last)load(path,"back")};
    nav.appendChild(b);
  }
  chip("__TITLE__","",segs.length===0);
  segs.forEach((s,i)=>{const sep=document.createElement("span");sep.className="sep";sep.textContent="›";nav.appendChild(sep);chip(s,segs.slice(0,i+1).join("/"),i===segs.length-1)});
}
function render(){
  const list=$("list");
  list.className="list-anim"+(animDir==="back"?" back":"");
  list.innerHTML="";
  let es=entries;
  if(filterVal){const v=filterVal.toLowerCase();es=es.filter(e=>e.name.toLowerCase().includes(v))}
  $("count").textContent=entries.length+" 项"+(filterVal?" · 匹配 "+es.length:"");
  $("filter").style.display=entries.length>8?"":"none";
  if(!es.length){
    const d=document.createElement("div");d.className="empty";
    d.innerHTML=ICO.empty+"<p>"+(entries.length?"没有匹配的文件":"这个文件夹是空的")+"</p>";
    list.appendChild(d);return;
  }
  const dirs=es.filter(e=>e.dir).sort((a,b)=>a.name.localeCompare(b.name,"zh"));
  const files=es.filter(e=>!e.dir).sort((a,b)=>a.name.localeCompare(b.name,"zh"));
  for(const e of dirs.concat(files)){
    const kind=e.dir?"dir":kindOf(e.name);
    const cls={dir:"ic-dir",code:"ic-code",img:"ic-img",pdf:"ic-pdf",zip:"ic-zip",doc:"ic-doc",other:"ic-other"}[kind];
    const d=document.createElement("div");d.className="row";
    const ic=document.createElement("span");ic.className="ic "+cls;
    ic.innerHTML=ICO[kind==="dir"?"dir":(kind==="img"?"img":kind==="pdf"?"pdf":kind==="zip"?"zip":kind==="code"?"code":"doc")]||ICO.other;
    const t=document.createElement("span");t.className="t";
    const b=document.createElement("b");b.textContent=e.name;
    const sm=document.createElement("small");sm.textContent=e.dir?"文件夹":(fmt(e.size)+" · "+fmtDate(e.mtime));
    t.appendChild(b);t.appendChild(sm);
    d.appendChild(ic);d.appendChild(t);d.insertAdjacentHTML("beforeend",ICO.chev);
    d.onclick=()=>{if(e.dir)load(e.path,"fwd");else openSheet(e)};
    list.appendChild(d);
  }
}
$("filter").addEventListener("input",ev=>{filterVal=ev.target.value.trim();render()});

/* ---------- 底部操作抽屉 ---------- */
let sheetFile=null;
function openSheet(e){
  sheetFile=e;
  const card=$("shCard");card.innerHTML="";
  const hn=document.createElement("div");hn.className="shn";
  const b=document.createElement("b");b.textContent=e.name;
  const s=document.createElement("small");s.textContent=fmt(e.size);
  hn.appendChild(b);hn.appendChild(s);card.appendChild(hn);
  if(viewable(e.name)){
    const v=opBtn(ICO.eye,"预览","");v.onclick=()=>{hideSheet();preview(e)};card.appendChild(v);
  }
  const kb=opBtn(ICO.kb,"存入资料库","primary");kb.onclick=()=>{hideSheet();kbOpen(e)};card.appendChild(kb);
  const dl=document.createElement("a");dl.className="op";dl.href=`/f/${SID}/file?path=${encodeURIComponent(e.path)}&dl=1`;dl.setAttribute("download",e.name);
  dl.innerHTML=ICO.dl+"<span>下载到手机</span>";card.appendChild(dl);
  const c=document.createElement("button");c.className="op cancel";c.textContent="取消";c.onclick=hideSheet;card.appendChild(c);
  $("sheet").classList.add("on");
  requestAnimationFrame(()=>$("sheet").classList.add("show"));
}
function opBtn(icon,label,cls){const btn=document.createElement("button");btn.className="op "+(cls||"");btn.innerHTML=icon+"<span>"+label+"</span>";return btn}
function hideSheet(){$("sheet").classList.remove("show");setTimeout(()=>$("sheet").classList.remove("on"),280)}

/* ---------- 预览 ---------- */
function closePv(){$("pv").classList.remove("on");$("pvC").hidden=true;$("pvW").hidden=true;$("pvI").src="";$("pvN").textContent=""}
async function preview(e){
  $("pvT").textContent=e.name;
  $("pvDl").href=`/f/${SID}/file?path=${encodeURIComponent(e.path)}`;
  $("pvDl").setAttribute("download",e.name);
  $("pvN").textContent="";
  $("pv").classList.add("on");
  const k=ext(e.name);
  if(IMG.includes(k)){
    $("pvC").hidden=true;const w=$("pvW");w.hidden=false;const im=$("pvI");
    im.onload=()=>{$("pvN").textContent=im.naturalWidth+" × "+im.naturalHeight+" px"};
    im.src=`/f/${SID}/file?path=${encodeURIComponent(e.path)}`;
    return;
  }
  $("pvW").hidden=true;const pre=$("pvC");pre.hidden=false;pre.textContent="读取中…";
  try{
    const r=await fetch(`/f/${SID}/file?path=${encodeURIComponent(e.path)}`);
    if(!r.ok){pre.textContent="读取失败（HTTP "+r.status+"）";return}
    const t=await r.text();
    pre.textContent=t.slice(0,300000)+(t.length>300000?"\n\n…（太长只显示前 30 万字，可点右上角下载）":"");
    $("pvN").textContent="共 "+t.length.toLocaleString()+" 字 · 点击右上角下载原文件";
  }catch(err){pre.textContent="读取失败："+err}
}

/* ---------- 存资料库 ---------- */
let kbFile=null;
function kbOpen(e){
  kbFile=e;
  $("kbName").textContent=e.name+"（解析成文字存入电脑上的第二大脑）";
  $("kbFolder").value=localStorage.getItem("aivoice.kbFolder")||"";
  $("kbErr").textContent="";
  const saved=localStorage.getItem("aivoice.token");
  $("tokWrap").style.display=saved?"none":"";
  $("kbToken").value="";
  $("kbm").classList.add("on");
  setTimeout(()=>{ (saved?$("kbFolder"):$("kbToken")).focus() },180);
}
function kbClose(){$("kbm").classList.remove("on");kbFile=null}
$("kbm").addEventListener("click",ev=>{if(ev.target===$("kbm"))kbClose()});
$("kbGo").addEventListener("click",async()=>{
  if(!kbFile)return;
  const tok=$("kbToken").value.trim()||localStorage.getItem("aivoice.token")||"";
  if(!tok){$("kbErr").textContent="请输入访问口令";return}
  const folder=$("kbFolder").value.trim();
  const go=$("kbGo");go.textContent="存入中…";go.disabled=true;$("kbErr").textContent="";
  try{
    const r=await fetch(`/f/${SID}/kb`,{method:"POST",headers:{"Content-Type":"application/json","X-Access-Token":tok},body:JSON.stringify({path:kbFile.path,folder:folder})});
    const j=await r.json();
    if(j.ok){
      localStorage.setItem("aivoice.token",tok);localStorage.setItem("aivoice.kbFolder",folder);
      kbClose();toast("已存入资料库："+kbFile.name+"（"+(j.chars||"?")+" 字）");
    }else{
      if(r.status===401){$("kbErr").textContent="口令不对，再试一次"}
      else{$("kbErr").textContent="存入失败："+(j.error||"未知原因")}
    }
  }catch(err){$("kbErr").textContent="请求失败："+err}
  finally{go.textContent="存入";go.disabled=false}
});

/* ---------- 返回 / 顶层 ---------- */
$("back").addEventListener("click",()=>{
  if(!cur){history.back();return}
  const segs=cur.split("/");segs.pop();
  load(segs.join("/"),"back");
});
$("home").addEventListener("click",()=>{if(cur)load("","back")});
document.addEventListener("keydown",ev=>{
  if(ev.key==="Escape"){if($("pv").classList.contains("on"))closePv();else if($("kbm").classList.contains("on"))kbClose();else if($("sheet").classList.contains("on"))hideSheet()}
});
load("");
</script>
</body></html>
"""


@app.get("/f/{sid}")
async def file_share_page(sid: str):
    """手机扫码落地页（免主口令；分享码即凭据）。"""
    share = _fs_get(sid)
    if share is None:
        return Response(
            content="<!DOCTYPE html><html lang='zh-CN'><meta charset='UTF-8'><meta name='viewport' content='width=device-width,initial-scale=1'><body style='background:#111315;color:#f3f5f7;font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh'><div style='text-align:center'><div style='font-size:44px'>🔒</div><p>这个分享不存在或已被删除</p><p style='color:#8a919b;font-size:12px'>请在电脑上重新生成二维码</p></div></body></html>",
            media_type="text/html",
        )
    root = Path(str(share["path"]))
    title = (share.get("note") or "").strip() or root.name or "文件访问"
    return Response(
        content=_FS_PAGE.replace("__SID__", sid).replace("__TITLE__", title),
        media_type="text/html",
        headers={"Cache-Control": "no-store"},
    )


@app.get("/f/{sid}/list")
async def file_share_list(sid: str, path: str = ""):
    root = _fs_root(sid)
    if root is None:
        return JSONResponse({"ok": False, "error": "分享不存在或文件夹已不在"}, status_code=404)
    entries, rel = _fs_list_dir(root, path)
    share = _fs_get(sid) or {}
    return JSONResponse({
        "ok": True,
        "path": rel,
        "note": (share.get("note") or "").strip(),
        "root": root.name,
        "entries": entries,
    }, headers={"Cache-Control": "no-store"})


@app.get("/f/{sid}/file")
async def file_share_file(sid: str, path: str = "", dl: int = 0):
    root = _fs_root(sid)
    if root is None:
        return JSONResponse({"ok": False, "error": "分享不存在或文件夹已不在"}, status_code=404)
    target = _fs_safe(root, path)
    if target is None or not target.is_file():
        return JSONResponse({"ok": False, "error": "文件不存在（或越界）"}, status_code=404)
    size = target.stat().st_size
    if size > FS_MAX_FILE:
        return JSONResponse({"ok": False, "error": "文件超过 200MB，暂不支持下载"}, status_code=400)
    import mimetypes

    ctype = mimetypes.guess_type(str(target))[0] or "application/octet-stream"
    return FileResponse(target, media_type=ctype, headers=_fs_dl_headers(target.name, bool(dl)))


@app.post("/f/{sid}/kb")
async def file_share_to_kb(sid: str, req: Request):
    """把分享文件夹里的一个文件存进第二大脑资料库。需要访问口令（分享码只管浏览）。"""
    token = (req.headers.get("x-access-token") or "").strip()
    if not token:
        token = (req.query_params.get("token") or "").strip()
    if not token or token != _ensure_access_token():
        return JSONResponse({"ok": False, "error": "需要访问口令"}, status_code=401)
    root = _fs_root(sid)
    if root is None:
        return JSONResponse({"ok": False, "error": "分享不存在或文件夹已不在"}, status_code=404)
    try:
        body = await req.json()
    except Exception:
        return JSONResponse({"ok": False, "error": "请求体不是 JSON"}, status_code=400)
    target = _fs_safe(root, str(body.get("path") or ""))
    if target is None or not target.is_file():
        return JSONResponse({"ok": False, "error": "文件不存在（或越界）"}, status_code=404)
    if target.stat().st_size > 25 * 1024 * 1024:
        return JSONResponse({"ok": False, "error": "文件超过 25MB，资料库暂不支持"}, status_code=400)
    name = target.name

    def _read_parse() -> dict[str, Any]:
        return _extract_upload_text(name, target.read_bytes(), max_chars=KB_MAX_CHARS)

    r = await asyncio.to_thread(_read_parse)
    if r["err"]:
        return JSONResponse({"ok": False, "error": r["err"]}, status_code=200)
    doc_id = _kb_add(name, r["text"], str(body.get("folder") or ""), "scan:" + sid[:6])
    return JSONResponse({"ok": True, "id": doc_id, "chars": r["chars"], "truncated": r["truncated"]})


# ---------------- 工作区：登记 / 列表 / 删除 ----------------
@app.get("/api/ws")
async def ws_list():
    out = []
    with _db_lock:
        conn = sqlite3.connect(DB_PATH, check_same_thread=False)
        conn.row_factory = sqlite3.Row
        try:
            for r in conn.execute("SELECT * FROM workspaces ORDER BY ts DESC").fetchall():
                try:
                    n = conn.execute("SELECT COUNT(*) AS n FROM convs WHERE ws_id=?", (r["id"],)).fetchone()["n"]
                except Exception:
                    n = 0
                try:
                    grp = str(r["grp"] or "")
                except (IndexError, KeyError):
                    grp = ""
                try:
                    rules = json.loads(str(r["rules"] or "[]"))
                    if not isinstance(rules, list):
                        rules = []
                except Exception:
                    rules = []
                out.append({"id": r["id"], "name": r["name"], "path": r["path"], "ts": r["ts"], "n": n, "exists": Path(str(r["path"])).is_dir(), "perm": _ws_perm(r), "grp": grp, "rules": rules})
        finally:
            conn.close()
    return JSONResponse({"ok": True, "workspaces": out})


@app.post("/api/ws")
async def ws_create(req: Request):
    """登记一个已开放的文件夹为工作区（AI 可读写的范围边界）；带 wsid 则只更新写入权限。"""
    try:
        body = await req.json()
    except Exception:
        return JSONResponse({"ok": False, "error": "请求体不是 JSON"}, status_code=400)
    perm = str(body.get("perm") or "").strip()
    if perm and perm not in _WS_PERMS:
        return JSONResponse({"ok": False, "error": "perm 只允许 ask / auto / full"}, status_code=400)
    wsid_in = str(body.get("wsid") or "").strip()
    grp_in = str(body.get("grp") or "").strip()[:20]
    if wsid_in:
        # 只改写入权限档位 / 分组 / 权限规则，不动登记本身
        rules_in = body.get("rules")
        if rules_in is not None:
            if not isinstance(rules_in, list):
                return JSONResponse({"ok": False, "error": "rules 必须是数组"}, status_code=400)
            clean = []
            for r in rules_in[:50]:
                if not isinstance(r, dict):
                    continue
                act = str(r.get("action") or "")
                if act not in ("allow", "ask", "deny"):
                    continue
                clean.append({
                    "tool": str(r.get("tool") or "*")[:40],
                    "pattern": str(r.get("pattern") or "*")[:200],
                    "action": act,
                })
            with _db_lock:
                conn = sqlite3.connect(DB_PATH, check_same_thread=False)
                try:
                    cur = conn.execute("UPDATE workspaces SET rules=? WHERE id=?", (json.dumps(clean, ensure_ascii=False), wsid_in))
                    conn.commit()
                finally:
                    conn.close()
            if cur.rowcount == 0:
                return JSONResponse({"ok": False, "error": "工作区不存在"}, status_code=404)
            return JSONResponse({"ok": True, "id": wsid_in, "rules": clean})
        if not perm and not grp_in:
            return JSONResponse({"ok": False, "error": "缺少 perm 或 grp"}, status_code=400)
        with _db_lock:
            conn = sqlite3.connect(DB_PATH, check_same_thread=False)
            try:
                if perm and grp_in:
                    cur = conn.execute("UPDATE workspaces SET perm=?, grp=? WHERE id=?", (perm, grp_in, wsid_in))
                elif perm:
                    cur = conn.execute("UPDATE workspaces SET perm=? WHERE id=?", (perm, wsid_in))
                else:
                    cur = conn.execute("UPDATE workspaces SET grp=? WHERE id=?", (grp_in, wsid_in))
                conn.commit()
            finally:
                conn.close()
        if cur.rowcount == 0:
            return JSONResponse({"ok": False, "error": "工作区不存在"}, status_code=404)
        return JSONResponse({"ok": True, "id": wsid_in, "perm": perm, "grp": grp_in})
    path = str(body.get("path") or "").strip()
    if not path:
        return JSONResponse({"ok": False, "error": "缺少文件夹路径"}, status_code=400)
    p = Path(path)
    if not p.is_dir():
        return JSONResponse({"ok": False, "error": "文件夹不存在：" + path}, status_code=400)
    if p.parent == p:
        return JSONResponse({"ok": False, "error": "整盘根目录不能作为工作区"}, status_code=400)
    name = (str(body.get("name") or "").strip() or p.name)[:40]
    with _db_lock:
        conn = sqlite3.connect(DB_PATH, check_same_thread=False)
        try:
            row = conn.execute("SELECT id, name, perm FROM workspaces WHERE path=?", (str(p),)).fetchone()
            if row:
                # 同一路径只登记一次：复用已有工作区（避免重复卡片/权限分叉），需要时更新权限档
                wsid, name, out_perm = str(row[0]), str(row[1] or p.name)[:40], str(row[2] or "ask")
                if perm and perm != out_perm:
                    conn.execute("UPDATE workspaces SET perm=? WHERE id=?", (perm, wsid))
                    out_perm = perm
                if grp_in:
                    conn.execute("UPDATE workspaces SET grp=? WHERE id=?", (grp_in, wsid))
            else:
                wsid = uuid.uuid4().hex[:10]
                out_perm = perm or "ask"
                conn.execute(
                    "INSERT INTO workspaces(id, path, name, ts, perm, grp) VALUES(?,?,?,?,?,?)",
                    (wsid, str(p), name, time.time(), out_perm, grp_in or None),
                )
            conn.commit()
        finally:
            conn.close()
    return JSONResponse({"ok": True, "id": wsid, "name": name, "path": str(p), "perm": out_perm, "grp": grp_in})


@app.delete("/api/ws/{wsid}")
async def ws_delete(wsid: str):
    """只解除登记，不动磁盘上的文件。"""
    with _db_lock:
        conn = sqlite3.connect(DB_PATH, check_same_thread=False)
        try:
            conn.execute("DELETE FROM workspaces WHERE id=?", (wsid,))
            conn.commit()
        finally:
            conn.close()
    return JSONResponse({"ok": True})


# ---------------- 文件夹浏览 / 工作区文件树（手机上选文件夹、点开读代码） ----------------
# 建工作区时在手机上浏览电脑文件夹：这些目录作为浏览入口（真实存在的目录才显示）
FS_ROOTS = (
    ("桌面", "~/Desktop"),
    ("此电脑", ""),
    ("用户目录", "~"),
)


def _fs_drives() -> list[str]:
    """枚举 Windows 盘符：存在的才是真的，别把不存在的 X: 列出来误导人。"""
    out = []
    for c in "CDEFGHIJKLMNOPQRSTUVWXYZ":
        p = Path(f"{c}:\\")
        try:
            if p.is_dir():
                out.append(str(p))
        except OSError:
            pass
    return out


@app.get("/api/fs/list")
async def fs_list(path: str = ""):
    """浏览电脑文件夹（建工作区时选目录用）。path 为空返回入口列表；只列目录供进入，文件仅展示。"""
    if not path.strip():
        roots = []
        for label, raw in FS_ROOTS:
            if not raw:
                roots.extend({"path": d, "name": d, "dir": True} for d in _fs_drives())
            else:
                p = Path(os.path.expanduser(raw))
                if p.is_dir():
                    roots.append({"path": str(p), "name": label, "dir": True})
        return JSONResponse({"ok": True, "path": "", "up": None, "entries": roots})
    p = Path(os.path.expanduser(path.strip()))
    if not p.is_dir():
        return JSONResponse({"ok": False, "error": "文件夹不存在：" + path}, status_code=404)
    try:
        entries_raw = list(os.scandir(p))
    except OSError as exc:
        return JSONResponse({"ok": False, "error": f"读取失败：{exc}"}, status_code=400)
    dirs, files = [], []
    for e in entries_raw[:400]:
        name = e.name
        try:
            if e.is_dir(follow_symlinks=False):
                dirs.append({"path": str(Path(e.path)), "name": name, "dir": True})
            elif e.is_file():
                files.append({"path": str(Path(e.path)), "name": name, "dir": False, "size": e.stat().st_size})
        except OSError:
            continue
    dirs.sort(key=lambda x: x["name"].lower())
    files.sort(key=lambda x: x["name"].lower())
    parent = str(p.parent) if p.parent != p else None
    return JSONResponse({"ok": True, "path": str(p), "up": parent, "entries": dirs + files[:80]})


# 文件树里跳过的目录：依赖包/版本库/编译产物，几万个文件只会淹没手机屏幕
TREE_SKIP_DIRS = {
    "node_modules", ".git", "__pycache__", ".venv", "venv", "env", ".idea", ".vscode",
    "dist", "build", "out", "output", "target", "obj", "bin", "Debug", "Release",
    "x64", "x86", ".gradle", ".cache", "site-packages", "DerivedData",
    # 注意：vendor 不跳过——嵌入式工程里 vendor/<sdk> 就是源码本体（如 demo/vendor/8373_dongle），
    # 跳掉会让 demo 展开后一片空白。node_modules 那种真依赖目录才在名单里。
}
TREE_MAX_ENTRIES = 600
TREE_MAX_DEPTH = 8


def _ws_walk(base: Path, rel: str, out: list[dict[str, Any]]) -> None:
    """深度优先收工作区文件树，先目录后文件；超过 TREE_MAX_ENTRIES 就停。"""
    cur = base / rel if rel else base
    try:
        entries = sorted(cur.iterdir(), key=lambda p: (not p.is_dir(), p.name.lower()))
    except OSError:
        return
    for p in entries:
        if len(out) >= TREE_MAX_ENTRIES:
            out.append({"p": "…（已截断）", "d": False, "cut": True})
            return
        r = f"{rel}/{p.name}" if rel else p.name
        if p.is_dir():
            if p.name.startswith(".") or p.name in TREE_SKIP_DIRS:
                continue
            out.append({"p": r, "d": True, "n": p.name})
            if r.count("/") + 1 < TREE_MAX_DEPTH:
                _ws_walk(base, r, out)
        else:
            try:
                size = p.stat().st_size
            except OSError:
                size = 0
            out.append({"p": r, "d": False, "n": p.name, "s": size})


@app.post("/api/ws/revert")
async def ws_revert(req: Request):
    """撤销工作区文件的最近一次 AI 改动（Kimi Code 的 rewind 同款）：从备份栈还原上一份内容。"""
    try:
        body = await req.json()
    except Exception:
        return JSONResponse({"ok": False, "error": "请求体不是 JSON"}, status_code=400)
    wsid = str(body.get("ws_id") or "").strip()
    rel = str(body.get("path") or "").strip()
    wsrow = _ws_get(wsid)
    if not wsrow:
        return JSONResponse({"ok": False, "error": "工作区不存在"}, status_code=404)
    if not rel:
        return JSONResponse({"ok": False, "error": "缺少 path"}, status_code=400)
    data = _ws_backup_pop(wsrow, rel)
    if data is None:
        return JSONResponse({"ok": False, "error": "这个文件没有可回滚的备份（可能改动是在备份功能之前做的）"}, status_code=404)
    target, err = _ws_resolve(wsrow, rel)
    if err:
        return JSONResponse({"ok": False, "error": err}, status_code=400)
    try:
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
    except Exception as exc:  # noqa: BLE001
        return JSONResponse({"ok": False, "error": f"还原失败：{exc}"}, status_code=500)
    return JSONResponse({"ok": True, "size": len(data), "left": _ws_backup_count(wsrow, rel)})


@app.post("/api/ws/reveal")
async def ws_reveal(req: Request):
    """在系统文件管理器里打开工作区文件/文件夹所在位置（前端右键菜单「在文件夹中显示」）。"""
    try:
        body = await req.json()
    except Exception:
        return JSONResponse({"ok": False, "error": "请求体不是 JSON"}, status_code=400)
    wsrow = _ws_get(str(body.get("ws_id") or "").strip())
    if not wsrow:
        return JSONResponse({"ok": False, "error": "工作区不存在"}, status_code=404)
    rel = str(body.get("path") or "").strip()
    if rel:
        target, err = _ws_resolve(wsrow, rel)
        if err:
            return JSONResponse({"ok": False, "error": err}, status_code=400)
    else:
        target = Path(str(wsrow["path"]))
    if not target.exists():
        return JSONResponse({"ok": False, "error": "路径不存在（可能已被移动或删除）"}, status_code=404)
    try:
        if os.name == "nt":
            if target.is_dir():
                os.startfile(str(target))  # noqa: S606
            else:
                # /select, 让资源管理器直接选中这个文件
                subprocess.Popen(["explorer", f"/select,{target}"], creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        else:
            import webbrowser

            webbrowser.open(str(target if target.is_dir() else target.parent))
        return JSONResponse({"ok": True})
    except Exception as exc:  # noqa: BLE001
        return JSONResponse({"ok": False, "error": f"打开失败：{exc}"}, status_code=500)


# ---------------- 文件树操作（界面里的新建/重命名/删除，VSCode 资源管理器同款） ----------------
_WS_TRASH_DIR = DATA_DIR / "ws_trash"


def _ws_fs_target(wsrow, rel: str) -> tuple[Path | None, str]:
    """把相对路径解析成工作区内的绝对路径；顺带挡掉「删除/重命名工作区根目录」这种操作。"""
    rel = (rel or "").strip().replace("\\", "/").strip("/")
    if not rel:
        return None, "不能对工作区根目录执行这个操作"
    target, err = _ws_resolve(wsrow, rel)
    if err:
        return None, err
    base = Path(str(wsrow["path"])).resolve()
    if target == base:
        return None, "不能对工作区根目录执行这个操作"
    return target, ""


def _ws_bad_name(name: str) -> str:
    """文件名合法性检查（Windows 规则最严，按它来）。返回错误文案，空串 = 合法。"""
    n = (name or "").strip()
    if not n:
        return "名字不能为空"
    if n in (".", ".."):
        return "名字不能是 . 或 .."
    if any(ch in n for ch in '\\/:*?"<>|'):
        return "名字里不能包含 \\ / : * ? \" < > |"
    if n.endswith((".", " ")):
        return "名字不能以点或空格结尾"
    if len(n) > 120:
        return "名字太长（最多 120 个字符）"
    return ""


@app.post("/api/ws/fs/mkdir")
async def ws_fs_mkdir(req: Request):
    """新建文件夹（界面「新建文件夹」）。已存在则报错，不静默复用。"""
    try:
        body = await req.json()
    except Exception:
        return JSONResponse({"ok": False, "error": "请求体不是 JSON"}, status_code=400)
    wsrow = _ws_get(str(body.get("ws_id") or "").strip())
    if not wsrow:
        return JSONResponse({"ok": False, "error": "工作区不存在"}, status_code=404)
    rel = str(body.get("path") or "").strip()
    target, err = _ws_resolve(wsrow, rel)
    if err:
        return JSONResponse({"ok": False, "error": err}, status_code=400)
    if target.exists():
        return JSONResponse({"ok": False, "error": "同名文件或文件夹已存在"}, status_code=409)
    try:
        target.mkdir(parents=True)
    except Exception as exc:  # noqa: BLE001
        return JSONResponse({"ok": False, "error": f"创建失败：{exc}"}, status_code=500)
    return JSONResponse({"ok": True, "path": rel.strip("/")})


@app.post("/api/ws/fs/newfile")
async def ws_fs_newfile(req: Request):
    """新建空文件（界面「新建文件」）。已存在则报错。"""
    try:
        body = await req.json()
    except Exception:
        return JSONResponse({"ok": False, "error": "请求体不是 JSON"}, status_code=400)
    wsrow = _ws_get(str(body.get("ws_id") or "").strip())
    if not wsrow:
        return JSONResponse({"ok": False, "error": "工作区不存在"}, status_code=404)
    rel = str(body.get("path") or "").strip()
    target, err = _ws_resolve(wsrow, rel)
    if err:
        return JSONResponse({"ok": False, "error": err}, status_code=400)
    if target.exists():
        return JSONResponse({"ok": False, "error": "同名文件已存在"}, status_code=409)
    try:
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(b"")
    except Exception as exc:  # noqa: BLE001
        return JSONResponse({"ok": False, "error": f"创建失败：{exc}"}, status_code=500)
    return JSONResponse({"ok": True, "path": rel.strip("/")})


@app.post("/api/ws/fs/rename")
async def ws_fs_rename(req: Request):
    """重命名文件/文件夹（只在同一层改名，不支持移动）。返回新路径，前端据此更新选中态。"""
    try:
        body = await req.json()
    except Exception:
        return JSONResponse({"ok": False, "error": "请求体不是 JSON"}, status_code=400)
    wsrow = _ws_get(str(body.get("ws_id") or "").strip())
    if not wsrow:
        return JSONResponse({"ok": False, "error": "工作区不存在"}, status_code=404)
    src, err = _ws_fs_target(wsrow, str(body.get("path") or ""))
    if err:
        return JSONResponse({"ok": False, "error": err}, status_code=400)
    name = str(body.get("name") or "").strip()
    bad = _ws_bad_name(name)
    if bad:
        return JSONResponse({"ok": False, "error": bad}, status_code=400)
    if not src.exists():
        return JSONResponse({"ok": False, "error": "文件不存在（可能已被移动或删除）"}, status_code=404)
    dst = src.with_name(name)
    if dst.exists() and dst != src:
        return JSONResponse({"ok": False, "error": "同名文件或文件夹已存在"}, status_code=409)
    try:
        src.rename(dst)
    except Exception as exc:  # noqa: BLE001
        return JSONResponse({"ok": False, "error": f"重命名失败：{exc}"}, status_code=500)
    base = Path(str(wsrow["path"])).resolve()
    return JSONResponse({"ok": True, "path": dst.relative_to(base).as_posix()})


@app.post("/api/ws/fs/delete")
async def ws_fs_delete(req: Request):
    """删除文件/文件夹：不真删，挪到数据目录的 ws_trash 里（可从磁盘找回），避免手滑丢代码。"""
    try:
        body = await req.json()
    except Exception:
        return JSONResponse({"ok": False, "error": "请求体不是 JSON"}, status_code=400)
    wsrow = _ws_get(str(body.get("ws_id") or "").strip())
    if not wsrow:
        return JSONResponse({"ok": False, "error": "工作区不存在"}, status_code=404)
    rel = str(body.get("path") or "").strip()
    src, err = _ws_fs_target(wsrow, rel)
    if err:
        return JSONResponse({"ok": False, "error": err}, status_code=400)
    if not src.exists():
        return JSONResponse({"ok": False, "error": "文件不存在（可能已被移动或删除）"}, status_code=404)
    stamp = time.strftime("%Y%m%d-%H%M%S")
    dest_dir = _WS_TRASH_DIR / str(wsrow["id"]) / f"{stamp}-{uuid.uuid4().hex[:6]}"
    try:
        dest_dir.mkdir(parents=True, exist_ok=True)
        shutil.move(str(src), str(dest_dir / src.name))
        (dest_dir / "origin.txt").write_text(f"{rel}\n{stamp}", encoding="utf-8")
    except Exception as exc:  # noqa: BLE001
        return JSONResponse({"ok": False, "error": f"删除失败：{exc}"}, status_code=500)
    print(f"[文件] 已删除 {rel} → {dest_dir}", flush=True)
    return JSONResponse({"ok": True, "trash": str(dest_dir), "path": rel})


# ------------------------------------------------- 源代码管理（Git）面板接口
# 和「变更」页不同：这里读的是真实 git 状态/diff，用户自己掌控暂存/提交/分支/丢弃。
# 全部走 gitpanel 封装；AI 的 ws_git 快照和这里的操作互不干扰（都能看到同一份提交历史）。

def _git_ws(wsid: str) -> tuple[Path | None, JSONResponse | None]:
    wsrow = _ws_get(str(wsid or "").strip())
    if not wsrow:
        return None, JSONResponse({"ok": False, "error": "工作区不存在"}, status_code=404)
    return Path(str(wsrow["path"])), None


@app.get("/api/ws/{wsid}/git/status")
async def ws_git_status(wsid: str):
    base, err = _git_ws(wsid)
    if err:
        return err
    return JSONResponse(gitpanel.status(base))


@app.get("/api/ws/{wsid}/git/diff")
async def ws_git_diff(wsid: str, path: str = Query(...), staged: bool = False):
    base, err = _git_ws(wsid)
    if err:
        return err
    return JSONResponse(gitpanel.diff(base, path, staged=staged))


@app.post("/api/ws/{wsid}/git/stage")
async def ws_git_stage(wsid: str, req: Request):
    base, err = _git_ws(wsid)
    if err:
        return err
    try:
        body = await req.json()
    except Exception:
        return JSONResponse({"ok": False, "error": "请求体不是 JSON"}, status_code=400)
    return JSONResponse(gitpanel.stage(base, body.get("paths") or [], all_files=bool(body.get("all"))))


@app.post("/api/ws/{wsid}/git/unstage")
async def ws_git_unstage(wsid: str, req: Request):
    base, err = _git_ws(wsid)
    if err:
        return err
    try:
        body = await req.json()
    except Exception:
        return JSONResponse({"ok": False, "error": "请求体不是 JSON"}, status_code=400)
    return JSONResponse(gitpanel.unstage(base, body.get("paths") or []))


@app.post("/api/ws/{wsid}/git/discard")
async def ws_git_discard(wsid: str, req: Request):
    base, err = _git_ws(wsid)
    if err:
        return err
    try:
        body = await req.json()
    except Exception:
        return JSONResponse({"ok": False, "error": "请求体不是 JSON"}, status_code=400)
    return JSONResponse(gitpanel.discard(base, body.get("paths") or []))


@app.post("/api/ws/{wsid}/git/commit")
async def ws_git_commit(wsid: str, req: Request):
    base, err = _git_ws(wsid)
    if err:
        return err
    try:
        body = await req.json()
    except Exception:
        return JSONResponse({"ok": False, "error": "请求体不是 JSON"}, status_code=400)
    return JSONResponse(gitpanel.commit(base, str(body.get("message") or ""), staged_only=bool(body.get("staged_only"))))


@app.get("/api/ws/{wsid}/git/branches")
async def ws_git_branches(wsid: str):
    base, err = _git_ws(wsid)
    if err:
        return err
    return JSONResponse(gitpanel.branches(base))


@app.post("/api/ws/{wsid}/git/checkout")
async def ws_git_checkout(wsid: str, req: Request):
    base, err = _git_ws(wsid)
    if err:
        return err
    try:
        body = await req.json()
    except Exception:
        return JSONResponse({"ok": False, "error": "请求体不是 JSON"}, status_code=400)
    return JSONResponse(gitpanel.checkout(base, str(body.get("name") or ""), create=bool(body.get("create"))))


@app.get("/api/ws/{wsid}/git/log")
async def ws_git_log(wsid: str, limit: int = 20):
    base, err = _git_ws(wsid)
    if err:
        return err
    return JSONResponse(gitpanel.log(base, limit))


@app.get("/api/ws/{wsid}/tree/children")
async def ws_tree_children(wsid: str, path: str = ""):
    """单层目录列举（懒加载）：只返回该目录的直接子项，不递归、不截断。
    解决大工程文件树展开为空的问题——根目录先只列一层，展开哪个目录再拉哪个。"""
    wsrow = _ws_get(wsid)
    if not wsrow:
        return JSONResponse({"ok": False, "error": "工作区不存在"}, status_code=404)
    target, err = _ws_resolve(wsrow, path)
    if err:
        return JSONResponse({"ok": False, "error": err}, status_code=400)
    if not target.is_dir():
        return JSONResponse({"ok": False, "error": "不是文件夹"}, status_code=400)
    prefix = str(path).strip().replace("\\", "/").strip("/")
    out: list[dict[str, Any]] = []
    try:
        entries = sorted(target.iterdir(), key=lambda p: (not p.is_dir(), p.name.lower()))
    except OSError as exc:
        return JSONResponse({"ok": False, "error": f"读取目录失败：{exc}"}, status_code=400)
    for p in entries:
        if p.name.startswith(".") or p.name in TREE_SKIP_DIRS:
            continue
        r = f"{prefix}/{p.name}" if prefix else p.name
        if p.is_dir():
            out.append({"p": r, "d": True, "n": p.name})
        else:
            try:
                size = p.stat().st_size
            except OSError:
                size = 0
            out.append({"p": r, "d": False, "n": p.name, "s": size})
    return JSONResponse({"ok": True, "path": prefix, "entries": out})


@app.get("/api/ws/{wsid}/tree")
async def ws_tree(wsid: str, path: str = ""):
    wsrow = _ws_get(wsid)
    if not wsrow:
        return JSONResponse({"ok": False, "error": "工作区不存在"}, status_code=404)
    target, err = _ws_resolve(wsrow, path)
    if err:
        return JSONResponse({"ok": False, "error": err}, status_code=400)
    if not target.is_dir():
        return JSONResponse({"ok": False, "error": "不是文件夹"}, status_code=400)
    out: list[dict[str, Any]] = []
    _ws_walk(target, "", out)
    return JSONResponse({"ok": True, "root": str(target), "entries": out})


WS_FILE_MAX = 300_000  # 手机阅读用的单文件上限（字节），超出截断


@app.get("/api/ws/{wsid}/file")
async def ws_file(wsid: str, path: str = Query(...)):
    """读工作区里一个文本/代码文件给前端阅读（只读，与模型工具 ws_read_file 无关）。"""
    wsrow = _ws_get(wsid)
    if not wsrow:
        return JSONResponse({"ok": False, "error": "工作区不存在"}, status_code=404)
    rel = path.strip()
    target, err = _ws_resolve(wsrow, rel)
    if err:
        return JSONResponse({"ok": False, "error": err}, status_code=400)
    if not target.is_file():
        return JSONResponse({"ok": False, "error": "文件不存在：" + rel}, status_code=404)
    try:
        raw = target.read_bytes()
    except OSError as exc:
        return JSONResponse({"ok": False, "error": f"读取失败：{exc}"}, status_code=400)
    if b"\x00" in raw[:8192]:
        return JSONResponse({"ok": False, "error": "二进制文件，无法以文本预览"}, status_code=415)
    truncated = len(raw) > WS_FILE_MAX
    raw = raw[:WS_FILE_MAX]
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError:
        text = raw.decode("gbk", errors="replace")
    return JSONResponse({
        "ok": True,
        "path": rel,
        "name": target.name,
        "size": len(raw),
        "truncated": truncated,
        "text": text,
    })


@app.post("/api/tool_confirm")
async def tool_confirm(req: Request):
    """前端对写操作确认卡的应答：批准/拒绝。超时（300s）视为拒绝。"""
    try:
        body = await req.json()
    except Exception:
        return JSONResponse({"ok": False, "error": "请求体不是 JSON"}, status_code=400)
    cid = str(body.get("id") or "")[:24]
    pending = _PENDING_CONFIRMS.pop(cid, None)
    if not pending:
        return JSONResponse({"ok": False, "error": "确认已过期或不存在"})
    pending["ok"] = bool(body.get("ok"))
    pending["ev"].set()
    return JSONResponse({"ok": True})


@app.post("/api/answer-choice")
async def answer_choice(req: Request):
    """前端对方案选择卡的应答：选了某个 option_id，或填了自定义回答。超时（300s）视为放弃。"""
    try:
        body = await req.json()
    except Exception:
        return JSONResponse({"ok": False, "error": "请求体不是 JSON"}, status_code=400)
    cid = str(body.get("id") or "")[:24]
    pending = _PENDING_CHOICES.get(cid)
    if not pending:
        return JSONResponse({"ok": False, "error": "选择已过期或不存在"})
    pending["answer"] = {
        "option_id": str(body.get("option_id") or "")[:24],
        "custom": str(body.get("custom") or "")[:2000],
    }
    pending["ev"].set()
    return JSONResponse({"ok": True})


@app.get("/api/health")
async def health():
    cfg = load_config()
    return JSONResponse({"ok": True, "model": cfg.get("model"), "time": int(time.time())})


# ------------------------------------------------- 旧版“固件编译控制台”接口（保留）
tasks: dict[str, dict[str, Any]] = {}


@app.post("/api/submit_task")
async def submit_task(prompt: str = Form(...)):
    tid = str(uuid.uuid4())
    tasks[tid] = {"id": tid, "prompt": prompt, "status": "running", "log": "开始编译任务...\n"}

    def run_task(task_id: str) -> None:
        item = tasks[task_id]
        time.sleep(2)
        item["log"] += "正在读取固件工程...\n"
        time.sleep(3)
        item["log"] += "make 编译成功！bin文件输出完成\n"
        item["status"] = "done"

    import threading

    threading.Thread(target=run_task, args=(tid,), daemon=True).start()
    return JSONResponse({"task_id": tid})


@app.get("/api/tasks")
async def get_tasks():
    return JSONResponse([v for v in tasks.values()])


@app.get("/api/task/{tid}/log")
async def get_log(tid: str):
    task = tasks.get(tid)
    if not task:
        return JSONResponse({"log": "任务不存在"})
    return JSONResponse({"log": task["log"]})


# ---------------------------------------------------------------- ACME 证书验证
# 申请 Let's Encrypt 证书时，CA 会访问
# http://你的域名/.well-known/acme-challenge/<token>，这里把它转给本地目录
ACME_DIR = DATA_DIR / ".well-known" / "acme-challenge"


@app.get("/.well-known/acme-challenge/{token}")
async def acme_challenge(token: str):
    if not re.fullmatch(r"[A-Za-z0-9_-]{8,128}", token):
        return Response("bad token", status_code=400, media_type="text/plain")
    target = ACME_DIR / token
    if not target.is_file():
        return Response("not found", status_code=404, media_type="text/plain")
    return Response(target.read_text(encoding="utf-8").strip(), media_type="text/plain")


# ---------------------------------------------------------------- 静态资源
@app.get("/api/search_test")
async def search_test(q: str = "", news: int = 0):
    """自检：浏览器直接打开 /api/search_test?q=今天科技新闻 就能确认联网是否可用。"""
    if not q:
        return JSONResponse({"ok": False, "error": "缺少 q 参数"})
    try:
        found = await websearch.build_context(q, want_news=bool(news) or websearch.wants_news(q))
        return JSONResponse(
            {
                "ok": bool(found["sources"]),
                "query": found["query"],
                "elapsed": found.get("elapsed"),
                "cached": found.get("cached", False),
                "sources": found["sources"],
                "context_len": len(found["context"]),
                "context_head": found["context"][:300],
            }
        )
    except Exception as exc:  # noqa: BLE001
        return JSONResponse({"ok": False, "error": f"{type(exc).__name__}: {exc}"})


@app.get("/")
async def index_page():
    return FileResponse(
        WEB_DIR / "index.html",
        headers={"Cache-Control": "no-store, must-revalidate", "Pragma": "no-cache"},
    )


@app.get("/desktop/{full_path:path}")
async def desktop_app(full_path: str):
    """桌面端独立工程：desktop/dist 托管在 /desktop/ 下（pywebview 窗口加载这个地址）。

    注意必须注册在通配 SPA 路由之前，否则会被手机端的回退路由吃掉。
    """
    if not (_current_desktop_dir() / "index.html").exists():
        return JSONResponse(
            {"ok": False, "error": "桌面端未构建：在 desktop/ 目录执行 npm install && npm run build 后重启服务"},
            status_code=404,
        )
    if not full_path:
        return FileResponse(_current_desktop_dir() / "index.html", headers={"Cache-Control": "no-store, must-revalidate"})
    root = _current_desktop_dir().resolve()
    target = (root / full_path).resolve()
    try:
        target.relative_to(root)
    except ValueError:
        return JSONResponse({"ok": False, "error": "bad path"}, status_code=400)
    if target.is_file():
        return FileResponse(target)
    return FileResponse(root / "index.html", headers={"Cache-Control": "no-store, must-revalidate"})


@app.get("/api/warm")
async def warm():
    """预热：语音面板打开时先建好到上游的 TCP/TLS 连接，第一次合成能省 ~1s。"""
    cfg = load_config()
    try:
        root = api_root(cfg)
        res = await http_client().get(f"{root}/models", headers=auth_headers(cfg))
        return JSONResponse({"ok": res.status_code < 500})
    except Exception:
        return JSONResponse({"ok": False})


@app.get("/local-ca.crt")
async def download_local_ca():
    """手机直接访问这个地址就能下载根证书，iOS 打开会弹出安装。"""
    path = CERT_DIR / "local-ca.crt"
    if not path.exists():
        return JSONResponse({"ok": False, "error": "证书还没生成，先用 --https 启动一次"}, status_code=404)
    return FileResponse(path, media_type="application/x-x509-ca-cert", filename="local-ca.crt")


@app.get("/local-ca.mobileconfig")
async def local_ca_profile():
    """iOS 专用：.mobileconfig 会稳定弹出“安装描述文件”，裸 .crt 常常只下载不提示。"""
    der_path = CERT_DIR / "local-ca.crt"
    if not der_path.exists():
        return JSONResponse({"ok": False, "error": "证书还没生成，先用 --https 启动一次"}, status_code=404)
    import base64
    import uuid as _uuid

    payload = base64.b64encode(der_path.read_bytes()).decode()
    uid_cert, uid_profile = str(_uuid.uuid4()).upper(), str(_uuid.uuid4()).upper()
    body = f"""<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>PayloadContent</key>
    <array>
        <dict>
            <key>PayloadCertificateFileName</key><string>local-ca.crt</string>
            <key>PayloadContent</key><data>{payload}</data>
            <key>PayloadDescription</key><string>安装后可在「证书信任设置」里开启完全信任</string>
            <key>PayloadDisplayName</key><string>AI Voice Chat Local CA</string>
            <key>PayloadIdentifier</key><string>local.aivoice.ca</string>
            <key>PayloadType</key><string>com.apple.security.root</string>
            <key>PayloadUUID</key><string>{uid_cert}</string>
            <key>PayloadVersion</key><integer>1</integer>
        </dict>
    </array>
    <key>PayloadDisplayName</key><string>AI Voice Chat 本地根证书</string>
    <key>PayloadIdentifier</key><string>local.aivoice.profile</string>
    <key>PayloadRemovalDisallowed</key><false/>
    <key>PayloadType</key><string>Configuration</string>
    <key>PayloadUUID</key><string>{uid_profile}</string>
    <key>PayloadVersion</key><integer>1</integer>
</dict>
</plist>
"""
    return Response(
        body,
        media_type="application/x-apple-aspen-config",
        headers={"Content-Disposition": 'attachment; filename="local-ca.mobileconfig"'},
    )


@app.get("/{full_path:path}")
async def spa_fallback(full_path: str):
    """静态资源直出，其余路径回退到 index.html（前端路由/刷新都能用）。"""
    if full_path.startswith("api/"):
        return JSONResponse({"ok": False, "error": "not found"}, status_code=404)

    root = WEB_DIR.resolve()
    target = (root / full_path).resolve()
    try:
        target.relative_to(root)
    except ValueError:
        return JSONResponse({"ok": False, "error": "bad path"}, status_code=400)

    if full_path and target.is_file():
        # 构建产物带 hash，可以放心长缓存；否则每次进页面都要重下 150KB
        headers = {}
        if full_path.startswith("assets/"):
            headers["Cache-Control"] = "public, max-age=31536000, immutable"
        return FileResponse(target, headers=headers)
    return FileResponse(
        root / "index.html",
        headers={"Cache-Control": "no-store, must-revalidate", "Pragma": "no-cache"},
    )


SERVER_PORT = int(os.environ.get("PORT", "8080"))


def kill_port(port: int) -> None:
    """启动前终止占用指定端口的进程，避免端口被上一次运行占用。"""
    try:
        import subprocess

        result = subprocess.run(
            ["netstat", "-ano"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="ignore",
            creationflags=_nowindow(),
        )
        pids: set[str] = set()
        for line in result.stdout.splitlines():
            if f":{port}" in line and "LISTENING" in line.upper():
                parts = line.split()
                if parts and parts[-1].isdigit():
                    pids.add(parts[-1])
        for pid in pids:
            subprocess.run(["taskkill", "/F", "/PID", pid], capture_output=True, creationflags=_nowindow())
    except Exception:
        pass


def local_ipv4() -> list[str]:
    """本机局域网 IPv4 列表（用来提示手机该访问哪个地址）。"""
    import socket

    ips: list[str] = []
    try:  # 拿默认出口网卡地址，最接近手机能连上的那个
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        sock.connect(("8.8.8.8", 80))
        ips.append(sock.getsockname()[0])
        sock.close()
    except Exception:
        pass
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ip = str(info[4][0])
            if ip not in ips:
                ips.append(ip)
    except Exception:
        pass
    return [ip for ip in ips if not ip.startswith(("127.", "169.254."))]


def public_ipv4() -> str:
    """探测本机公网 IPv4（外网端口映射时，手机填的就是这个地址）。"""
    ua = {"User-Agent": "Mozilla/5.0"}
    for url, pattern in (
        ("https://myip.ipip.net", r"(\d{1,3}(?:\.\d{1,3}){3})"),
        ("https://ifconfig.me/ip", r"(\d{1,3}(?:\.\d{1,3}){3})"),
        ("https://api.ipify.org", r"(\d{1,3}(?:\.\d{1,3}){3})"),
    ):
        try:
            res = httpx.get(url, timeout=5.0, headers=ua, follow_redirects=True)
            match = re.search(pattern, res.text or "")
            if res.status_code == 200 and match:
                return match.group(1)
        except Exception:
            continue
    return ""


CERT_DIR = DATA_DIR / "certs"


def ensure_cert(hosts: list[str]) -> tuple[Path, Path]:
    """生成/复用自签证书，SAN 覆盖所有会被填进地址栏的 IP 或域名。

    自签证书要当根证书装到手机上，所以 BasicConstraints 必须 ca=True，
    否则 iOS 的“证书信任设置”里不会出现它。
    """
    try:
        from cryptography import x509
        from cryptography.hazmat.primitives import hashes, serialization
        from cryptography.hazmat.primitives.asymmetric import rsa
        from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID
    except ImportError:
        print("[HTTPS] 需要 cryptography，正在安装……", flush=True)
        for index in MIRRORS:
            args = ["install", "cryptography"] + (["-i", index] if index else [])
            if _pip(args):
                break
        try:
            from cryptography import x509
            from cryptography.hazmat.primitives import hashes, serialization
            from cryptography.hazmat.primitives.asymmetric import rsa
            from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID
        except ImportError:
            raise SystemExit(
                "[HTTPS] cryptography 安装失败，请手动执行："
                + sys.executable + " -m pip install cryptography"
            )

    import ipaddress
    from datetime import datetime as _dt
    from datetime import timedelta, timezone

    CERT_DIR.mkdir(parents=True, exist_ok=True)
    ca_cert_path = CERT_DIR / "ca.pem"
    ca_key_path = CERT_DIR / "ca.key"
    cert_path = CERT_DIR / "cert.pem"
    key_path = CERT_DIR / "key.pem"
    der_path = CERT_DIR / "local-ca.crt"  # 给手机安装的根证书（DER）
    tag_path = CERT_DIR / "sans.txt"

    hosts = [h for h in dict.fromkeys(h.strip() for h in hosts) if h]
    tag = "v2:" + ",".join(sorted(hosts))
    if (
        cert_path.exists()
        and key_path.exists()
        and der_path.exists()
        and ca_cert_path.exists()
        and ca_key_path.exists()
        and tag_path.exists()
        and tag_path.read_text(encoding="utf-8").strip() == tag
    ):
        return cert_path, key_path

    now = _dt.now(timezone.utc)

    # 1) 本地根证书：只有 CA 证书才会出现在 iOS 的「证书信任设置」里，
    #    之前那种自签叶子证书装上去是找不到开关的。
    if ca_cert_path.exists() and ca_key_path.exists():
        ca_key = serialization.load_pem_private_key(ca_key_path.read_bytes(), password=None)
        ca_cert = x509.load_pem_x509_certificate(ca_cert_path.read_bytes())
    else:
        print("[HTTPS] 生成本地根证书（装到手机上用于消除警告）……", flush=True)
        ca_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        ca_name = x509.Name([
            x509.NameAttribute(NameOID.COMMON_NAME, "AI Voice Chat Local CA"),
            x509.NameAttribute(NameOID.ORGANIZATION_NAME, "Local Dev"),
        ])
        ca_cert = (
            x509.CertificateBuilder()
            .subject_name(ca_name)
            .issuer_name(ca_name)
            .public_key(ca_key.public_key())
            .serial_number(x509.random_serial_number())
            .not_valid_before(now - timedelta(days=1))
            .not_valid_after(now + timedelta(days=3650))
            .add_extension(x509.BasicConstraints(ca=True, path_length=0), critical=True)
            .add_extension(
                x509.KeyUsage(
                    digital_signature=True,
                    content_commitment=False,
                    key_encipherment=False,
                    data_encipherment=False,
                    key_agreement=False,
                    key_cert_sign=True,
                    crl_sign=True,
                    encipher_only=False,
                    decipher_only=False,
                ),
                critical=True,
            )
            .sign(ca_key, hashes.SHA256())
        )
        ca_key_path.write_bytes(
            ca_key.private_bytes(
                serialization.Encoding.PEM,
                serialization.PrivateFormat.TraditionalOpenSSL,
                serialization.NoEncryption(),
            )
        )
        ca_cert_path.write_bytes(ca_cert.public_bytes(serialization.Encoding.PEM))

    # 2) 站点证书：由上面的根证书签发，SAN 覆盖所有会填进地址栏的主机
    alts: list[Any] = [x509.DNSName("localhost"), x509.IPAddress(ipaddress.ip_address("127.0.0.1"))]
    for host in hosts:
        try:
            alts.append(x509.IPAddress(ipaddress.ip_address(host)))
        except ValueError:
            alts.append(x509.DNSName(host))

    print(f"[HTTPS] 生成站点证书，覆盖：127.0.0.1, localhost, {tag}", flush=True)
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    cert = (
        x509.CertificateBuilder()
        .subject_name(x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, hosts[0] if hosts else "localhost")]))
        .issuer_name(ca_cert.subject)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - timedelta(days=1))
        .not_valid_after(now + timedelta(days=800))  # iOS 对站点证书时长上限 825 天
        .add_extension(x509.SubjectAlternativeName(alts), critical=False)
        .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
        .add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]), critical=False)
        .add_extension(
            x509.KeyUsage(
                digital_signature=True,
                content_commitment=False,
                key_encipherment=True,
                data_encipherment=False,
                key_agreement=False,
                key_cert_sign=False,
                crl_sign=False,
                encipher_only=False,
                decipher_only=False,
            ),
            critical=True,
        )
        .sign(ca_key, hashes.SHA256())
    )
    key_path.write_bytes(
        key.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.TraditionalOpenSSL,
            serialization.NoEncryption(),
        )
    )
    cert_path.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    der_path.write_bytes(ca_cert.public_bytes(serialization.Encoding.DER))
    tag_path.write_text(tag, encoding="utf-8")
    return cert_path, key_path


def parse_https_args(argv: list[str]) -> tuple[bool, list[str]]:
    """解析 --https / --cert-host <域名或IP>，其余参数忽略。"""
    use_https = "--https" in argv or os.environ.get("HTTPS") == "1"
    hosts: list[str] = []
    i = 0
    while i < len(argv):
        arg = argv[i]
        if arg == "--cert-host" and i + 1 < len(argv):
            hosts.append(argv[i + 1])
            i += 2
            continue
        if arg.startswith("--cert-host="):
            hosts.append(arg.split("=", 1)[1])
        i += 1
    return use_https, hosts


def warn_tunnel_conflict() -> None:
    """本地跑 frp 类 HTTP 隧道时开 HTTPS，会让隧道回源失败（Sakura 上表现为 503 #73）。"""
    try:
        out = subprocess.run(
            ["tasklist", "/FI", "IMAGENAME eq frpc.exe"],
            capture_output=True,
            text=True,
            errors="ignore",
            creationflags=_nowindow(),
        ).stdout or ""
    except Exception:
        return
    if "frpc.exe" in out:
        print(
            "[提示] 检测到 frpc（内网穿透）在运行。HTTP 类型的隧道是用明文回源到你本地端口的，"
            "现在本地改成了 HTTPS，隧道会回源失败并在网页上显示 503。\n"
            "       要么把隧道类型改成 HTTPS，要么去掉 --https 用 http 启动。",
            flush=True,
        )


if __name__ == "__main__":
    import uvicorn

    # 新电脑首次启动先在控制台把口令定下来，随后横幅会再打印一遍实际生效的口令
    bootstrap_first_run()

    use_https, extra_hosts = parse_https_args(sys.argv[1:])
    scheme = "https" if use_https else "http"

    lan_ips = local_ipv4()
    pub_ip = public_ipv4() if use_https else ""
    if extra_hosts:
        # 指定了域名/DDNS 就只签它：公网 IP 变了也不会触发重新签证书，
        # 免得手机上已安装的证书失效要重装。
        cert_hosts = list(extra_hosts)
    else:
        cert_hosts = lan_ips + ([pub_ip] if pub_ip and pub_ip not in lan_ips else [])

    print(f"本机访问：{scheme}://127.0.0.1:{SERVER_PORT}", flush=True)
    for _ip in lan_ips:
        print(f"局域网：{scheme}://{_ip}:{SERVER_PORT}", flush=True)
    if pub_ip:
        print(f"外网：{scheme}://{pub_ip}:{SERVER_PORT}", flush=True)
    # 访问口令固定存在 config.json（access_token 字段），每次启动都打印一遍方便复制
    print(f"[鉴权] 访问口令：{_ensure_access_token()}", flush=True)
    _cfg0 = load_config()
    _https_port0 = int(_cfg0.get("https_port") or 0)
    _tunnel_port0 = int(_cfg0.get("tunnel_port") or 0)
    _pub_url0 = (_cfg0.get("public_url") or "").strip()
    if _tunnel_port0 > 0:
        print(f"隧道回源：http://0.0.0.0:{_tunnel_port0}（Sakura TCP 隧道本地端口填它，「自动 HTTPS」选自动）", flush=True)
    if _https_port0 > 0:
        print(
            f"局域网加密：https://{(lan_ips[0] if lan_ips else '127.0.0.1')}:{_https_port0}"
            "（手机首次使用需装本地证书：浏览器打开 /ios.mobileconfig）",
            flush=True,
        )
    if _pub_url0:
        print(f"公网隧道：{_pub_url0}（Sakura 节点用真证书终结 TLS，手机无需装证书即可打开）", flush=True)
    elif _tunnel_port0 > 0:
        print(
            "提示：还没配公网隧道。Sakura 面板建一条 TCP 隧道（本地端口 8443，自动 HTTPS 选「自动」），"
            "把 https://节点域名:远程端口 填到电脑端「远程连接」页即可",
            flush=True,
        )

    ssl_args: dict[str, Any] = {}
    if use_https:
        warn_tunnel_conflict()
        cert_file, key_file = ensure_cert(cert_hosts)
        ssl_args = {"ssl_certfile": str(cert_file), "ssl_keyfile": str(key_file)}
        print(f"[HTTPS] 证书：{cert_file}", flush=True)
        print(
            f"[HTTPS] 手机首次打开会提示“不安全”：把 {CERT_DIR / 'local-ca.crt'} 传到手机装成受信任证书"
            "（iOS 装完还要去“证书信任设置”打开开关），之后地址栏正常、麦克风可用。",
            flush=True,
        )

    kill_port(SERVER_PORT)

    async def _serve() -> None:
        main_srv = uvicorn.Server(uvicorn.Config(app, host="0.0.0.0", port=SERVER_PORT, **ssl_args))
        tasks = [asyncio.create_task(main_srv.serve())]
        if _https_port0 > 0:
            tasks.append(asyncio.create_task(https_listener_loop(main_srv)))
        if _tunnel_port0 > 0:
            tasks.append(asyncio.create_task(tunnel_listener_loop(main_srv)))
        await asyncio.gather(*tasks)

    asyncio.run(_serve())