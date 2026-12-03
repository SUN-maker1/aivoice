"""图像输入管线：服务端的最后一道兜底。

前端（desktop / web）在选图时已经压过一轮，但 API 直调、移动端或其他客户端
可能把原图直接丢进来。这里再做一次廉价的能力自适应压缩，目标有三个：

1. 通用性：不依赖某一家模型，输出标准 OpenAI 兼容的 image_url data URL。
2. 性能：把视觉 token 数量压下来（首字延迟和吐字速度都受它影响）。
3. 省 token：小图不降级（保护截图里的文字），大图按阶梯压缩到预算内。

设计参照 Claude Code / Kimi Code 的输入阶段压缩策略，但目标不同：
他们是「看代码截图」优先细节（2000px），这里是性能优先，默认边长 1024。
面积直接决定视觉 token 数，1568px 的 token 约为 1024px 的 2.3 倍，
首字延迟和 decode 速度都跟着涨。需要辨认截图小字时把 MAX_SIDE 调高即可。

另一个改动是无损优先：PNG 在预算内就原样保留，只有超预算才降 JPEG。
截图里的代码和小字一旦转成 JPEG q72 就会糊，模型反而要花更多推理 token 去猜。
"""

from __future__ import annotations

import base64
import binascii
import contextlib
import hashlib
import io
import json
import math
import os
import re
import shutil
import tempfile
import time
from pathlib import Path
from typing import Any

# ---------------------------------------------------------------- 预算常量
MAX_SIDE = 1024           # 通用默认值；具体模型由 optimal_side() 覆盖
BYTE_BUDGET = 3_750_000   # 编码后字节预算（base64 后刚好 5MB 以内，主流上游的硬限制）
MAX_INPUT_BYTES = 64 * 1024 * 1024
MAX_DECODE_PIXELS = 100_000_000
JPEG_LADDER = (82, 72, 60, 45)
EDGE_LADDER = (1024, 768, 512, 384)

# 各模型视觉塔的最优输入边长：发更大尺寸只会被上游重采样，白烧 token 和带宽。
# 数值来自各家公开文档/实测的原生 tile 尺寸。未知模型用通用默认 1024。
_MODEL_SIDE: tuple[tuple[str, int], ...] = (
    ("claude", 1568),      # Anthropic 服务端按 1568px 重采样
    ("gemini", 2048),      # Google 视觉塔支持高分辨率
    ("gpt-4o", 1536), ("gpt-5", 1536), ("gpt-6", 1536),
    ("qwen-vl", 1280), ("qwen2-vl", 1280), ("qwen3-vl", 1280),
    ("doubao-vision", 1280), ("glm-4v", 1120),
    ("sensenova", 1024), ("step-1o", 1024), ("step-1v", 1024),
)


def optimal_side(model: str) -> int:
    """按目标模型返回最优输入边长；不匹配任何规则时用通用默认。"""
    low = (model or "").lower()
    for key, side in _MODEL_SIDE:
        if key in low:
            return side
    return MAX_SIDE


def edge_ladder(max_side: int) -> tuple[int, ...]:
    """按 max_side 生成压缩阶梯，保证第一档不超过模型最优值。"""
    return tuple(e for e in (2048, 1568, 1536, 1280, 1120, 1024, 768, 512, 384) if e <= max_side)

_DATA_URL_RE = re.compile(r"^data:([^;,]+)?(;charset=[^;,]+)?;base64,(.*)$", re.S | re.I)
_MIME_MAGIC = (
    (b"\x89PNG\r\n\x1a\n", "image/png"),
    (b"\xff\xd8\xff", "image/jpeg"),
    (b"RIFF", "image/webp"),
    (b"GIF87a", "image/gif"),
    (b"GIF89a", "image/gif"),
)
_ALLOWED = {"image/png", "image/jpeg", "image/webp", "image/gif"}

# ---------------------------------------------------------------- 内容寻址缓存
# Kimi Code 的 AttachmentCache 同款：按原图字节的 SHA-256 缓存压缩结果。
# 同一张图在多轮对话/多次提问里反复出现时，解码+缩放+编码全套零开销，直接命中。
# 落在磁盘而非内存：跨进程重启仍有效，且不占常驻内存。
_CACHE_DIR = Path(
    os.environ.get("AIVOICE_DATA")
    or str(Path(tempfile.gettempdir()) / "aivoice-vision-cache")
) / "image-cache"
_CACHE_TTL = 7 * 24 * 3600  # 一周；过期条目首次访问时清掉
_CACHE_MAX = 200            # 最多 200 张，防磁盘无限增长
_cache_loaded: dict[str, dict[str, Any]] | None = None


def _cache_index() -> dict[str, dict[str, Any]]:
    """惰性加载缓存索引（进程内一份），顺手清理过期/超额条目。"""
    global _cache_loaded
    if _cache_loaded is not None:
        return _cache_loaded
    idx: dict[str, dict[str, Any]] = {}
    try:
        p = _CACHE_DIR / "index.json"
        if p.exists():
            data = json.loads(p.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                idx = data
    except Exception:
        idx = {}
    now = time.time()
    stale = [k for k, v in idx.items() if now - float(v.get("ts") or 0) > _CACHE_TTL]
    for k in stale:
        idx.pop(k, None)
        with contextlib.suppress(Exception):
            (_CACHE_DIR / f"{k}.txt").unlink()
    if len(idx) > _CACHE_MAX:
        keep = sorted(idx, key=lambda k: float(idx[k].get("ts") or 0), reverse=True)[:_CACHE_MAX]
        for k in list(idx):
            if k not in keep:
                idx.pop(k, None)
                with contextlib.suppress(Exception):
                    (_CACHE_DIR / f"{k}.txt").unlink()
    _cache_loaded = idx
    return idx


def _cache_put(digest: str, info: dict[str, Any]) -> None:
    idx = _cache_index()
    rec = {k: info[k] for k in ("width", "height", "bytes", "est_tokens", "changed", "note")}
    rec["ts"] = time.time()
    try:
        _CACHE_DIR.mkdir(parents=True, exist_ok=True)
        p = _CACHE_DIR / f"{digest}.txt"
        if info.get("url"):
            p.write_text(info["url"], encoding="ascii")
        idx[digest] = rec
        (_CACHE_DIR / "index.json").write_text(json.dumps(idx, ensure_ascii=False), encoding="utf-8")
    except Exception:
        pass  # 缓存失败不影响主流程




def sniff_mime(raw: bytes) -> str | None:
    """按文件头判断真实类型，不信 data URL 里声明的 MIME。"""
    for magic, mime in _MIME_MAGIC:
        if raw.startswith(magic):
            if mime == "image/webp" and raw[8:12] != b"WEBP":
                return None
            return mime
    return None


def decode_data_url(url: str) -> tuple[str, bytes] | None:
    m = _DATA_URL_RE.match(url or "")
    if not m:
        return None
    try:
        raw = base64.b64decode(m.group(3), validate=False)
    except (binascii.Error, ValueError):
        return None
    if not raw or len(raw) > MAX_INPUT_BYTES:
        return None
    return sniff_mime(raw) or (m.group(1) or "").lower(), raw


def encode_data_url(raw: bytes, mime: str) -> str:
    return f"data:{mime};base64," + base64.b64encode(raw).decode("ascii")


def estimate_tokens(width: int, height: int) -> int:
    """粗估一张图会占多少视觉 token（宁大勿小，用于上下文裁剪预算）。

    各家视觉塔的切图方式不同（14/28 patch、是否二次 tile），这里只求数量级：
    1024x1024 约 650，512x512 约 256，1568x1568 约 1.5k。
    """
    if width <= 0 or height <= 0:
        return 1200
    return max(256, min(2048, (width * height) // 1600))


def _load_image(raw: bytes):
    from PIL import Image  # 延迟导入：不装 Pillow 时整个后端照常启动

    img = Image.open(io.BytesIO(raw))
    img.load()
    return img


def _encode(img, mime: str, quality: int | None = None) -> bytes:
    buf = io.BytesIO()
    if mime == "image/png":
        img.save(buf, format="PNG", optimize=True)
    elif mime == "image/webp":
        img.save(buf, format="WEBP", quality=quality or 82, method=4)
    else:
        rgb = img if img.mode == "RGB" else img.convert("RGB")
        rgb.save(buf, format="JPEG", quality=quality or 82, optimize=True, progressive=True)
    return buf.getvalue()


def prepare_image_url(url: Any, max_side: int = MAX_SIDE, byte_budget: int = BYTE_BUDGET) -> dict[str, Any]:
    """把一条 image_url 的 data URL 优化到预算内。

    返回 dict:
      url / width / height / bytes / est_tokens / changed / note
    解析不了或 Pillow 缺失时原样返回，绝不因为优化失败而丢掉用户的图。
    """
    info: dict[str, Any] = {
        "url": url, "width": 0, "height": 0, "bytes": 0,
        "est_tokens": 1200, "changed": False, "note": "",
    }
    if not isinstance(url, str) or not url.startswith("data:"):
        info["note"] = "http-url"
        return info

    decoded = decode_data_url(url)
    if not decoded:
        info["note"] = "decode-failed"
        return info
    mime, raw = decoded
    if mime not in _ALLOWED:
        info["note"] = "mime-unsupported"
        return info
    info["bytes"] = len(raw)

    # 缓存命中：同一张图（字节相同）直接复用压缩结果，跳过解码/缩放/编码全流程。
    # 哈希覆盖 max_side / byte_budget 参数，避免不同档位的结果串味。
    digest = hashlib.sha256(raw).hexdigest()[:24] + f"-{max_side}-{byte_budget}"
    idx = _cache_index()
    hit = idx.get(digest)
    if hit:
        try:
            cached_url = (_CACHE_DIR / f"{digest}.txt").read_text(encoding="ascii")
            if cached_url:
                return {
                    "url": cached_url,
                    "width": int(hit["width"]), "height": int(hit["height"]),
                    "bytes": int(hit["bytes"]), "est_tokens": int(hit["est_tokens"]),
                    "changed": bool(hit["changed"]), "note": "cache-hit",
                }
        except Exception:
            idx.pop(digest, None)  # 缓存文件坏了就当没命中

    try:
        img = _load_image(raw)
    except ImportError:
        info["note"] = "no-pillow"
        return info
    except Exception:
        info["note"] = "decode-failed"
        return info

    w, h = img.size
    info["width"], info["height"] = w, h
    # 解码炸弹保护：超大图不碰，原样交给上游（上游要么拒要么自己缩）
    if w * h > MAX_DECODE_PIXELS:
        info["note"] = "guard-pixels"
        return info

    # 无损直通：PNG/WebP 未超边长且在字节预算内，保持原样（截图文字最清晰）
    if mime in ("image/png", "image/webp") and max(w, h) <= max_side and len(raw) <= byte_budget:
        info["est_tokens"] = estimate_tokens(w, h)
        info["note"] = "passthrough-lossless"
        _cache_put(digest, info)
        return info

    from PIL import Image as _PILImage

    best_url = url
    best_note = "passthrough"
    best_size = (w, h)
    for edge in edge_ladder(max_side):
        if edge > max_side:
            continue
        scale = min(1.0, edge / max(w, h))
        nw, nh = max(1, round(w * scale)), max(1, round(h * scale))
        cur = img if (nw, nh) == (w, h) else img.resize((nw, nh), _PILImage.LANCZOS)

        # 无损优先：PNG 缩放后仍在预算内就别转 JPEG
        if mime == "image/png":
            out = _encode(cur, "image/png")
            if len(out) <= byte_budget:
                best_url = encode_data_url(out, "image/png")
                best_note = "resized-lossless"
                best_size = (nw, nh)
                break

        for q in JPEG_LADDER:
            out = _encode(cur, "image/jpeg", q)
            if len(out) <= byte_budget:
                best_url = encode_data_url(out, "image/jpeg")
                best_note = f"jpeg-q{q}" + ("+resize" if (nw, nh) != (w, h) else "")
                best_size = (nw, nh)
                break
        if best_note != "passthrough":
            break
        # 这一档还是超预算，降一档边长再来

    if best_url != url:
        info["url"] = best_url
        info["changed"] = True
        info["bytes"] = len(base64.b64decode(_DATA_URL_RE.match(best_url).group(3)))
    info["note"] = best_note
    info["est_tokens"] = estimate_tokens(*best_size)
    _cache_put(digest, info)
    return info


def prepare_message_images(content: Any, max_side: int = MAX_SIDE, byte_budget: int = BYTE_BUDGET) -> list[str]:
    """就地优化一条消息 content 里的所有 image_url，返回优化说明列表。"""
    notes: list[str] = []
    if not isinstance(content, list):
        return notes
    for part in content:
        if not isinstance(part, dict) or part.get("type") != "image_url":
            continue
        iu = part.get("image_url")
        if not isinstance(iu, dict) or "url" not in iu:
            continue
        r = prepare_image_url(iu["url"], max_side, byte_budget)
        iu["url"] = r["url"]
        iu["_vt"] = r["est_tokens"]  # 缓存估算值，后面算上下文预算时不必再解码
        iu["_vh"] = _content_hash(iu["url"])  # 内容哈希，用于同对话跨轮去重
        notes.append(f"{r['note']} {r['bytes'] // 1024}KB ~{r['est_tokens']}tok")
    return notes


def _content_hash(url: str) -> str:
    """压缩后图片的内容哈希（短），用于判断多轮里是否是同一张图。"""
    d = decode_data_url(url)
    return hashlib.sha256(d[1]).hexdigest()[:16] if d else ""


def dedupe_history_images(valid: list[dict[str, Any]]) -> list[str]:
    """同对话跨轮图片去重：只保留最后一张相同内容的图片，早先用文本占位替换。

    用户在多轮里反复贴同一张截图很常见；每张图都要重新 prefill 上千视觉 token。
    保留最近一次（模型正看着它），早期的换成占位说明，省 token 又保留上下文。
    返回被替换的数量说明，供日志。
    """
    seen: dict[str, int] = {}  # hash → 最近出现的消息下标
    for i, m in enumerate(valid):
        c = m.get("content")
        if not isinstance(c, list):
            continue
        for p in c:
            if isinstance(p, dict) and p.get("type") == "image_url":
                iu = p.get("image_url") or {}
                h = iu.get("_vh") or _content_hash(iu.get("url") or "")
                if h:
                    seen[h] = i
    notes: list[str] = []
    for i, m in enumerate(valid):
        if i in seen.values():  # 每张图最后一次出现的位置保留
            continue
        c = m.get("content")
        if not isinstance(c, list):
            continue
        kept: list[Any] = []
        n = 0
        for p in c:
            if isinstance(p, dict) and p.get("type") == "image_url":
                iu = p.get("image_url") or {}
                h = iu.get("_vh") or _content_hash(iu.get("url") or "")
                if h and seen.get(h, -1) != i:
                    n += 1
                    continue  # 早期重复图：丢掉
            kept.append(p)
        if n:
            kept.append({"type": "text", "text": f"（本轮曾有 {n} 张图片，与后文重复已省略，模型在后面能看到原图）"})
            m["content"] = kept
            notes.append(f"第{i + 1}条消息去掉{n}张重复图")
    return notes


def visual_tokens(content: Any) -> int:
    """一条消息的视觉 token 估算；优先读 _vt 缓存，没有再兜底解码。"""
    total = 0
    if isinstance(content, list):
        for p in content:
            if isinstance(p, dict) and p.get("type") == "image_url":
                iu = p.get("image_url") or {}
                if isinstance(iu.get("_vt"), int):
                    total += iu["_vt"]
                    continue
                d = decode_data_url(iu.get("url") or "")
                if d:
                    try:
                        from PIL import Image
                        im = Image.open(io.BytesIO(d[1]))
                        total += estimate_tokens(im.width, im.height)
                        continue
                    except Exception:
                        pass
                total += 1200
    return total


def strip_internal_fields(messages: list[dict[str, Any]]) -> None:
    """发出去之前把 _vt 之类的内部字段摘掉，保持上游 payload 干净。"""
    for m in messages:
        c = m.get("content") if isinstance(m, dict) else None
        if not isinstance(c, list):
            continue
        for p in c:
            if isinstance(p, dict) and isinstance(p.get("image_url"), dict):
                p["image_url"].pop("_vt", None)
                p["image_url"].pop("_vh", None)


def total_visual_tokens(messages: list[dict[str, Any]]) -> int:
    return sum(visual_tokens(m.get("content")) for m in messages)
