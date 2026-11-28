"""探测哪些运营商 / 模型能真正出图。

生图和聊天是同一个 Base URL 下的两条不同路径：
    {base}/chat/completions   ← 聊天
    {base}/images/generations ← 生图
很多中转站只转发了前者，所以名字带 image 的模型也未必能出图。

用法：
    python tools/probe_image.py        # 只探测，不产生费用
    python tools/probe_image.py --gen  # 对可用的模型真生成一张（会消耗额度）

判定依据：用空 prompt 请求，如果返回的是「prompt 不能为空」，
说明接口和模型都通，只是缺参数——这是最可靠的免费探针。
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

import httpx

BASE_DIR = Path(__file__).resolve().parent.parent
CONFIG_PATH = BASE_DIR / "config.json"

# 名字里出现这些词，才值得拿去试生图
IMAGE_HINTS = (
    "image", "dall", "dalle", "flux", "seedream", "seededit", "imagen", "kolors",
    "midjourney", "mj-", "sd3", "sdxl", "stable-diffusion", "text2img", "txt2img",
    "cogview", "ideogram", "recraft", "wanx", "janus", "t2i", "draw", "paint",
)

OK, OK_MODEL, NO_MODEL, NO_ROUTE, AUTH, NET, OTHER = (
    "ok", "ok-model", "no-model", "no-route", "auth", "net", "other",
)

LABEL = {
    OK: "✓ 能出图",
    OK_MODEL: "✓ 模型可用（缺 prompt）",
    NO_MODEL: "✗ 模型不支持",
    NO_ROUTE: "✗ 没有出图接口",
    AUTH: "✗ Key 无效",
    NET: "✗ 连不上",
    OTHER: "? 未识别",
}


def api_root(base_url: str) -> str:
    """把配置里的 Base URL 归一成根地址（去掉 /chat/completions 之类）。"""
    url = (base_url or "").strip().rstrip("/")
    for suffix in ("/chat/completions", "/completions", "/images/generations"):
        if url.endswith(suffix):
            url = url[: -len(suffix)]
    return url.rstrip("/")


def probe(root: str, key: str, model: str, gen: bool = False) -> tuple[str, str]:
    payload = {
        "model": model,
        "prompt": "a red apple on a wooden table" if gen else "",
        "n": 1,
        "size": "1024x1024",
    }
    headers = {"Authorization": f"Bearer {key}", "Content-Type": "application/json"}
    try:
        with httpx.Client(timeout=20.0) as client:
            res = client.post(f"{root}/images/generations", json=payload, headers=headers)
    except Exception as exc:  # noqa: BLE001
        return NET, f"{type(exc).__name__}: {exc}"[:140]

    body = res.text[:400]
    low = body.lower()

    if res.status_code == 200:
        return OK, body
    if res.status_code in (401, 403):
        return AUTH, body
    if res.status_code == 404:
        return NO_ROUTE, body
    if any(k in low for k in ("not supported", "unsupported", "invalid model", "model not found", "不存在的模型")):
        return NO_MODEL, body
    if "prompt" in low and any(k in low for k in ("required", "empty", "不能为空", "缺失", "must")):
        return OK_MODEL, body
    if any(k in low for k in ("no such route", "not found", "unknown path", "路由")):
        return NO_ROUTE, body
    return OTHER, f"{res.status_code} {body}"


def candidates(prov: dict) -> list[str]:
    models = [str(m) for m in (prov.get("models") or [])]
    hit = [m for m in models if any(h in m.lower() for h in IMAGE_HINTS)]
    # 没有可疑模型时，用一个假名字去撞接口：能返回「模型不支持」就说明接口存在
    return hit or ["__probe__"]


def main() -> int:
    if sys.platform == "win32":
        try:
            sys.stdout.reconfigure(encoding="utf-8")
        except Exception:  # noqa: BLE001
            pass

    want_gen = "--gen" in sys.argv

    if not CONFIG_PATH.exists():
        print("找不到 config.json：", CONFIG_PATH)
        return 1
    cfg = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
    providers = cfg.get("providers") or []
    if not providers:
        print("config.json 里还没有运营商")
        return 1

    usable: list[tuple[str, str, str]] = []

    for prov in providers:
        name = prov.get("name") or prov.get("id") or "未命名"
        root = api_root(prov.get("base_url", ""))
        key = (prov.get("api_key") or "").strip()
        print(f"\n=== {name}")
        print(f"    {root}")
        if not root:
            print("    （没有填 Base URL，跳过）")
            continue
        if not key:
            print("    （没有 API Key，跳过）")
            continue

        route_ok = False
        provider_usable = False
        for model in candidates(prov):
            status, detail = probe(root, key, model, gen=want_gen)
            if status == NO_ROUTE:
                print(f"    {LABEL[status]}")
                print(f"      {detail[:160]}")
                break
            if status == NET:
                # 整个域名都连不上，后面的模型不用再试了
                print(f"    {LABEL[status]}")
                print(f"      {detail[:160]}")
                break
            route_ok = True
            print(f"    {model:32s} {LABEL[status]}")
            if status in (OK, OK_MODEL):
                provider_usable = True
                usable.append((name, model, root))
            elif status in (OTHER, AUTH):
                print(f"      {detail[:160]}")
        if route_ok and not provider_usable:
            print("    → 接口存在，但这几个模型都不支持出图")

    print("\n" + "=" * 60)
    if usable:
        print("可以出图的模型：")
        for name, model, root in usable:
            print(f"  · {name} / {model}")
        print("\n把上面这些发给我，我把生图链路接到 App 里。")
    else:
        print("没有找到能出图的模型。")
        print("说明这些运营商要么没开出图接口，要么账号里没有图像模型。")
        print("换一家明确支持 /images/generations 的服务即可，比如：")
        print("  · 硅基流动 https://api.siliconflow.cn/v1   （有 FLUX，注册送额度）")
        print("  · 阿里云百炼 https://dashscope.aliyuncs.com/compatible-mode/v1 （通义万相）")
        print("  · 火山引擎（即梦 / Seedream）")
    print("=" * 60)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
