"""轻量联网检索（零 API Key）

两条数据源，服务端取回后把内容注入对话上下文，任何 OpenAI 兼容模型都能“联网”：

1. Bing 网页检索（RSS 输出，比抓 HTML 稳定）+ 正文提炼；
2. 科技新闻 RSS（IT之家 / cnBeta / 少数派 / 爱范儿），用于“今天有什么新闻”这类实时问题。
"""

from __future__ import annotations

import asyncio
import email.utils
import time
import html
import re
import urllib.parse
import xml.etree.ElementTree as ET
from typing import Any

import httpx

UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/120.0 Safari/537.36"
)
HEADERS = {
    "User-Agent": UA,
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.6",
}

FEEDS = [
    ("IT之家", "https://www.ithome.com/rss/"),
    ("cnBeta", "https://rss.cnbeta.com.tw/"),
    ("爱范儿", "https://www.ifanr.com/feed"),
    ("少数派", "https://sspai.com/feed"),
]

NEWS_HINTS = (
    "新闻", "热点", "大事", "发生了什么", "头条", "动态", "快讯", "发布会", "新品",
    "财报", "业绩", "融资", "销量", "官宣", "今天", "今日", "最近", "latest news", "headline",
)

# 首页级/导航站结果对回答没有价值
JUNK_HOSTS = (
    "toutiao.com", "rili.com.cn", "yyxw.com", "tthuangli.com", "hao123.com",
    "so.com", "baidu.com/s?", "bing.com", "sogou.com", "163.com/", "sina.com.cn/",
)

# 单次检索总预算（秒）：发现结果 3.0s + 抓正文 2.5s
# 抓不到正文就退回 RSS 摘要——摘要足够模型判断，但白等 3.5s 会明显拖慢首字。
DISCOVER_BUDGET = 3.0
FETCH_BUDGET = 2.5
MAX_SOURCES = 3
CACHE_TTL = 90
_cache: dict[str, tuple[float, dict]] = {}

TAG_RE = re.compile(r"<[^>]+>")
WS_RE = re.compile(r"[\s\u00a0]+")
NOISE_RE = re.compile(
    r"<(script|style|noscript|svg|header|footer|nav|aside|form|iframe)[^>]*>.*?</\1>",
    re.S | re.I,
)
BLOCK_RE = re.compile(r"</?(p|div|br|li|h[1-6]|tr|section|article)[^>]*>", re.I)


def _clean(text: str) -> str:
    text = TAG_RE.sub(" ", text or "")
    text = html.unescape(text)
    return WS_RE.sub(" ", text).strip()


def _date(raw: str) -> str:
    if not raw:
        return ""
    text = raw.strip()
    try:
        dt = email.utils.parsedate_to_datetime(text)
        return dt.astimezone().strftime("%Y-%m-%d %H:%M")
    except Exception:
        pass
    text = re.sub(r"^周[一二三四五六日天][,，]?\s*", "", text)
    m = re.search(r"(\d{1,2})\s+([A-Za-z]+|\d{1,2}月)\s+(\d{4})", text)
    if m:
        months = {m2: i for i, m2 in enumerate(
            ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"], start=1)}
        raw_mon = m.group(2)
        mon = int(raw_mon[:-1]) if raw_mon.endswith("月") else months.get(raw_mon[:3], 0)
        if mon:
            return f"{m.group(3)}-{mon:02d}-{int(m.group(1)):02d}"
    return text[:16]


TAIL_PARTICLES = re.compile(r"(?:是|的|了|呢|吗|吧|啊|呀|嘛|哦|么|看|说|讲)+$")


def _strip_filler(q: str) -> str:
    q = re.sub(r"[？?！!。，,、]+", " ", q)
    q = re.sub(
        r"(请问|帮我|麻烦|你知道|我想知道|告诉我|查一下|搜一下|搜索|查查|有没有|有什么|有哪些|"
        r"怎么样|如何|是什么|什么时候|啥时候|何时|吗|呢|吧)",
        " ",
        q,
    )
    q = WS_RE.sub(" ", q).strip()
    # 反复去掉尾部残留的语气字（可能被空格隔开，如“黄仁勋近况是 的”）
    for _ in range(3):
        q = WS_RE.sub(" ", q).strip()
        new_q = TAIL_PARTICLES.sub("", q).strip()
        if new_q == q:
            break
        q = new_q
    # 去掉开头的代词
    q = re.sub(r"^(他|她|它|你|我|俺|其|这个|那个|这人|那人)的?", "", q).strip()
    return q or ""


def _is_junk(url: str) -> bool:
    low = url.lower()
    if any(h in low for h in JUNK_HOSTS):
        return True
    path = urllib.parse.urlparse(low).path
    return path in ("", "/", "/index.html", "/index.htm")


def _unwrap_bing(url: str) -> str:
    if "bing.com/ck/a" not in url:
        return url
    qs = urllib.parse.parse_qs(urllib.parse.urlparse(url).query)
    raw = (qs.get("u") or [""])[0]
    if raw.startswith("a1"):
        raw = raw[2:]
    if not raw:
        return url
    try:
        return urllib.parse.unquote(raw) if raw.startswith("http") else url
    except Exception:
        return url


async def _get(client: httpx.AsyncClient, url: str, timeout: float = 12.0) -> httpx.Response | None:
    try:
        res = await client.get(url, headers=HEADERS, follow_redirects=True, timeout=timeout)
        if res.status_code == 200 and res.text:
            return res
    except Exception:
        return None
    return None


def parse_rss(xml_text: str, limit: int) -> list[dict[str, str]]:
    items: list[dict[str, str]] = []
    try:
        root = ET.fromstring(xml_text.encode("utf-8", "ignore"))
    except Exception:
        return items
    for node in root.iter():
        if node.tag.split("}")[-1] != "item":
            continue
        data = {child.tag.split("}")[-1]: (child.text or "") for child in node}
        title = _clean(data.get("title", ""))
        link = (data.get("link") or "").strip()
        desc = _clean(data.get("description", "") or data.get("summary", ""))
        if not link:
            guid = data.get("guid", "")
            link = guid if guid.startswith("http") else ""
        if title and link.startswith("http"):
            items.append(
                {
                    "title": title[:160],
                    "url": _unwrap_bing(link),
                    "snippet": desc[:240],
                    "date": _date(data.get("pubDate") or data.get("published") or ""),
                    "from": "",
                }
            )
        if len(items) >= limit:
            break
    return items


async def bing_search(query: str, limit: int = 5, fresh: bool = False) -> list[dict[str, str]]:
    q = urllib.parse.quote(query)
    extra = "&filters=ex1%3a%22ez2%22" if fresh else ""
    url = f"https://cn.bing.com/search?q={q}&format=rss&setlang=zh-Hans{extra}"
    async with httpx.AsyncClient(timeout=httpx.Timeout(14.0)) as client:
        res = await _get(client, url)
    if not res:
        return []
    items = parse_rss(res.text, limit + 3)
    for it in items:
        it["from"] = "Bing"
    return items[:limit]


SUFFIX_RE = re.compile(
    r"(最新|最近|今天|今日|现在|目前|财报|业绩|数据|新闻|消息|股价|价格|情况|发布|销量|融资|"
    r"什么时候|啥时候|何时|多久|是什么|是多少|多少钱|多高|多大|怎么样|有哪些|什么|如何|多少|上市|近况|现状|动态|进展)+$"
)


def _keywords(query: str) -> list[str]:
    parts = re.split(r"[\s,，、]+", _strip_filler(query))
    words: list[str] = []
    for p in parts:
        if len(p) < 2:
            continue
        core = SUFFIX_RE.sub("", p)
        words.append(core if len(core) >= 2 else p)
    words = list(dict.fromkeys(words))
    words.sort(key=len, reverse=True)
    return words[:4]


async def news_headlines(query: str, limit: int = 8) -> list[dict[str, str]]:
    async with httpx.AsyncClient(timeout=httpx.Timeout(12.0)) as client:
        results = await asyncio.gather(*[_get(client, url, 10.0) for _, url in FEEDS], return_exceptions=True)

    pool: list[dict[str, str]] = []
    for (name, _), res in zip(FEEDS, results):
        if not isinstance(res, httpx.Response):
            continue
        for it in parse_rss(res.text, 12):
            it["from"] = name
            pool.append(it)

    keys = _keywords(query)
    topic = [w for w in keys if w not in ("新闻", "热点", "今天", "今日", "最新", "科技", "资讯", "动态")]
    if topic:
        matched = [i for i in pool if any(k in i["title"] or k in i["snippet"] for k in topic)]
        if len(matched) >= 3:  # 命中太少说明只是泛问，别过滤
            pool = matched
    return pool[:limit]


def extract_text(page: str, limit: int = 1500) -> str:
    page = NOISE_RE.sub(" ", page)
    page = BLOCK_RE.sub("\n", page)
    text = _clean(page.replace("\n", " \n "))
    lines = [ln.strip() for ln in text.split("\n") if len(ln.strip()) > 24]
    return "\n".join(lines)[:limit]


async def fetch_page(client: httpx.AsyncClient, url: str) -> str:
    res = await _get(client, url, 8.0)
    if not res:
        return ""
    ctype = res.headers.get("content-type", "")
    if "html" not in ctype and "text" not in ctype:
        return ""
    return extract_text(res.text)


TRUST_HOSTS = (
    ("baike.baidu.com", 2.0),
    ("wikipedia.org", 2.0),
    ("nvidia.cn", 2.0),
    ("ithome.com", 2.0),
    ("cnbeta.com.tw", 2.0),
    ("ifanr.com", 1.5),
    ("sspai.com", 1.5),
    ("zhihu.com", 1.0),
    ("gov.cn", 2.0),
)


def _recency_bonus(date_text: str) -> float:
    m = re.search(r"(\d{4})-(\d{2})-(\d{2})", date_text or "")
    if not m:
        return 0.0
    try:
        from datetime import date

        d = date(int(m.group(1)), int(m.group(2)), int(m.group(3)))
        days = (date.today() - d).days
    except Exception:
        return 0.0
    if days <= 0:
        return 4.0
    if days <= 2:
        return 3.2
    if days <= 7:
        return 2.2
    if days <= 30:
        return 1.0
    return -0.5


def _trust_bonus(url: str) -> float:
    low = url.lower()
    for host, bonus in TRUST_HOSTS:
        if host in low:
            return bonus
    return 0.0


def rank_hits(hits: list[dict[str, str]], queries: list[str]) -> list[dict[str, str]]:
    """仿 ChatGPT 的 rerank：按“与改写查询的匹配度 + 时效 + 站点可信度”重排。"""
    tokens: list[str] = []
    for q in queries:
        for tk in re.split(r"[\s,，、]+", q or ""):
            tk = tk.strip()
            if len(tk) >= 2:
                tokens.append(tk)
    tokens = list(dict.fromkeys(tokens))

    for h in hits:
        blob = (h.get("title", "") + " " + h.get("snippet", "") + " " + urllib.parse.unquote(h.get("url", ""))).lower()
        score = 0.0
        for tk in tokens:
            if tk.lower() in blob:
                score += 3.0 + min(len(tk), 6) * 0.6
        # 同一实体在标题里加权重
        for tk in tokens:
            if tk.lower() in h.get("title", "").lower():
                score += 2.0
        score += _recency_bonus(h.get("date", ""))
        score += _trust_bonus(h.get("url", ""))
        h["_score"] = round(score, 2)

    return sorted(hits, key=lambda x: -x.get("_score", 0))


async def _with_budget(coro, seconds):
    try:
        return await asyncio.wait_for(coro, timeout=seconds)
    except Exception:
        return None


async def build_context(
    query: str,
    limit: int = MAX_SOURCES,
    want_news: bool = False,
    queries: list[str] | None = None,
) -> dict[str, Any]:
    """返回 {sources, context, query, elapsed}；超预算就只用已拿到的部分。"""
    started = time.time()
    clean = _strip_filler(query) or query
    plan_queries = [q.strip() for q in (queries or []) if q and q.strip()][:4]
    key = ("n" if want_news else "w") + ":" + clean + "|" + "|".join(plan_queries)
    hit = _cache.get(key)
    if hit and time.time() - hit[0] < CACHE_TTL:
        cached = dict(hit[1])
        cached["cached"] = True
        cached["elapsed"] = round(time.time() - started, 2)
        return cached

    hits: list[dict[str, str]] = []
    if want_news:
        feeds, bing = await asyncio.gather(
            news_headlines(query, limit + 1),
            bing_search(clean, 3, fresh=True),
            return_exceptions=True,
        )
        hits = list(feeds) if isinstance(feeds, list) else []
        if isinstance(bing, list):
            hits += [h for h in bing if not _is_junk(h["url"])]
    else:
        kws = _keywords(clean)
        core = kws[0] if kws else ""
        search_queries: list[str] = []
        for q in (plan_queries or []):
            if q and q not in search_queries:
                search_queries.append(q)
        # 实体核心词必查：规划器加上年份/长定语后会跑偏，核心词最稳
        if core and core not in search_queries:
            search_queries.append(core)
        if not search_queries:
            search_queries = [clean]
        search_queries = search_queries[:4]
        results = await asyncio.gather(
            *[bing_search(q, limit + 1, fresh=False) for q in search_queries[:4]],
            return_exceptions=True,
        )
        for res in results:
            if isinstance(res, list):
                hits += [h for h in res if not _is_junk(h["url"])]
        if len(hits) < 2:
            feeds = await _with_budget(news_headlines(clean, 5), 2.0)
            if isinstance(feeds, list):
                hits += feeds

    # 新闻类问题：条目太少就补一轮通用科技头条，避免只给出一条
    if want_news and len(hits) < 3:
        try:
            extra = await news_headlines("科技新闻", 8)
            if isinstance(extra, list):
                hits += extra
        except Exception:
            pass

    seen: set[str] = set()
    hits = [h for h in hits if not (h["url"] in seen or seen.add(h["url"]))]

    # 相关性过滤：核心实体必须出现在标题/摘要/URL 里，
    # 避免“黄仁勋”被检索成汉字“黄”这类跑题结果
    kws = _keywords(clean)
    core_key = (kws[0] if kws else "") or ""
    if not core_key and plan_queries:
        core_key = plan_queries[0]
    if core_key and len(core_key) >= 2:
        probe = core_key[:6]
        related = [
            h for h in hits
            if probe in h["title"] or probe in h.get("snippet", "") or probe in urllib.parse.unquote(h["url"])
        ]
        if related:
            hits = related

    # 仿 ChatGPT：池化后按匹配度/时效/可信度重排，再取前 N
    hits = rank_hits(hits, plan_queries or [clean, core_key])
    hits = hits[: max(limit, 3)]

    # 一次没搜到就再深挖一轮：核心实体 + 最新 / 新闻源兜底
    if not hits:
        retry_queries = []
        for base in (plan_queries[:1] or [core_key or clean]):
            base = base.strip()
            if base:
                retry_queries += [f"{base} 最新", f"{base} 2026"]
        try:
            second = await asyncio.gather(
                *[bing_search(q, limit + 2, fresh=True) for q in retry_queries[:3]],
                return_exceptions=True,
            )
        except Exception:
            second = []
        for res in second:
            if isinstance(res, list):
                hits += [h for h in res if not _is_junk(h["url"])]
        if not hits:
            try:
                feeds = await news_headlines(core_key or clean, 6)
                if isinstance(feeds, list):
                    hits += feeds
            except Exception:
                pass
        seen2: set[str] = set()
        hits = [h for h in hits if not (h["url"] in seen2 or seen2.add(h["url"]))]

    if not hits:
        result = {"sources": [], "context": "", "query": clean, "elapsed": round(time.time() - started, 2)}
        return result

    # 抓正文整体压在预算内，超时就用 RSS 摘要
    pages = await _with_budget(_fetch_all(hits), FETCH_BUDGET) or []

    sources: list[dict[str, Any]] = []
    blocks: list[str] = []
    budget = 4200
    for idx, hit in enumerate(hits, start=1):
        body = pages[idx - 1] if idx - 1 < len(pages) and isinstance(pages[idx - 1], str) else ""
        body = (body or "").strip()[:1200] or hit.get("snippet", "")
        metas = " · ".join(x for x in (hit.get("from", ""), hit.get("date", "")) if x)
        sources.append(
            {
                "index": idx,
                "title": hit["title"],
                "url": hit["url"],
                "site": hit.get("from", ""),
                "date": hit.get("date", ""),
            }
        )
        block = f"[{idx}] {hit['title']}" + (f"（{metas}）" if metas else "") + f"\nURL: {hit['url']}\n{body}"
        if budget - len(block) < 200:
            break
        budget -= len(block)
        blocks.append(block)

    result = {
        "sources": sources,
        "context": "\n\n".join(blocks),
        "query": clean,
        "elapsed": round(time.time() - started, 2),
    }
    _cache[key] = (time.time(), result)
    if len(_cache) > 40:
        for k in list(_cache)[:20]:
            _cache.pop(k, None)
    return dict(result)


async def _fetch_all(hits: list[dict[str, str]]) -> list[str]:
    async with httpx.AsyncClient(timeout=httpx.Timeout(6.0)) as client:
        out = await asyncio.gather(*[fetch_page(client, h["url"]) for h in hits], return_exceptions=True)
    return [x if isinstance(x, str) else "" for x in out]


TIME_WORDS = (
    "今天", "今日", "现在", "目前", "最新", "最近", "近期", "刚刚", "本周", "这周", "上周",
    "昨天", "明天", "后天", "今年", "本月", "上月", "实时", "当前", "新闻", "热点", "股价",
    "汇率", "天气", "比分", "发布", "上市", "价格", "多少钱", "涨", "跌",
    "近况", "现状", "动态", "动向", "进展", "最新消息", "怎么了", "发生什么", "官宣",
    "当选", "上任", "辞职", "去世", "婚", "离婚", "判", "被捕", "访华", "访美",
)
EN_WORDS = ("today", "now", "latest", "current", "news", "price", "weather", "release")


def should_search(text: str) -> bool:
    low = text.lower()
    if any(w in text for w in TIME_WORDS):
        return True
    if any(w in low for w in EN_WORDS):
        return True
    return bool(re.search(r"20(2[5-9]|3\d)\s*年?", text))


# 明显不需要联网的意图（写代码/写作/纯知识解释）
NO_SEARCH_RE = re.compile(
    r"(写个|写一个|帮我写|生成一段|写代码|代码|函数|脚本|报错|异常|debug|算法|排序|正则|"
    r"翻译|润色|改写|续写|作文|笑话|谜语|诗|歌词|数学|计算一下|求导|积分|"
    r"怎么实现|如何实现|原理是什么|解释一下|是什么意思)"
)


MAYBE_SEARCH_RE = re.compile(
    r"(近况|现状|最新动态|最近怎样|现在怎样|怎么样|怎样|值得|推荐|评测|对比|哪家|哪个|哪款|新品|新款)"
)


SMALLTALK_RE = re.compile(
    r"^(你好|您好|hi|hello|hey|在吗|在不在|谢谢|多谢|谢了|好的|好|ok|okay|嗯|哦|哈+|测试|test|"
    r"你是谁|你能做什么|介绍一下你自己)[\s!！。.?？~]*$",
    re.I,
)


def auto_search(text: str, has_image: bool = False) -> bool:
    """自动模式：默认联网，只有寒暄和明确的本地任务才跳过。"""
    t = (text or "").strip()
    if not t:
        return False
    if should_search(t):
        return True
    if has_image:
        return False
    if SMALLTALK_RE.match(t):
        return False
    if NO_SEARCH_RE.search(t):
        return False
    return True


def wants_news(text: str) -> bool:
    low = text.lower()
    return any(h in text for h in NEWS_HINTS) or "news" in low