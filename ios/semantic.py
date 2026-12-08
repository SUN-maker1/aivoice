"""轻量语义检索：字符 n-gram TF-IDF + LSA（截断 SVD），纯 numpy，离线可用。

为什么不用神经网络 embedding：
- 不依赖外部 API / 模型下载，断网可用；
- 资料库规模通常几十到几百篇，LSA 足够抓「共现语义」，比纯关键词强；
- 中文没有空格分词，用字符 2/3-gram 当特征最稳。

工作流：
1. fit(texts)：构建词表（字符 n-gram）→ TF-IDF 矩阵 → SVD 降维 → 文档向量（归一化）
2. query(q)：同样的 n-gram + IDF → 投影到语义空间 → 与各文档向量算余弦相似度

返回的是「语义分」，与 FTS 的 bm25 分通过 RRF 融合（见 main.py 的 _kb_search）。
"""
from __future__ import annotations

import math
import re
from collections import Counter
from typing import Any

try:
    import numpy as np

    _HAS_NUMPY = True
except Exception:  # noqa: BLE001
    np = None  # type: ignore
    _HAS_NUMPY = False

NGRAM = (2, 3)
DIMS = 64
_MIN_DF = 2  # 至少在 2 篇文档出现的 n-gram 才进词表（过滤噪音）


def available() -> bool:
    return _HAS_NUMPY


def _ngrams(text: str) -> list[str]:
    """提取字符 n-gram 特征（中文按字滑窗，英文/数字按连续段）。"""
    text = re.sub(r"\s+", "", (text or "").lower())
    out: list[str] = []
    for n in NGRAM:
        if len(text) >= n:
            out += [text[i : i + n] for i in range(len(text) - n + 1)]
    if not out and text:
        out = [text]
    return out


class SemanticIndex:
    """可 pickle 持久化的语义索引。"""

    def __init__(self) -> None:
        self.vocab: dict[str, int] = {}
        self.idf: Any = None
        self.doc_vecs: Any = None
        self._proj: Any = None
        self.doc_ids: list[int] = []
        self._fitted = False

    def fit(self, docs: list[tuple[int, str, str]]) -> bool:
        """docs = [(id, title, text), ...]。返回是否成功建立索引。"""
        if not _HAS_NUMPY or not docs:
            return False
        try:
            n = len(docs)
            # 1) 统计文档频率
            df: Counter[str] = Counter()
            tokenized: list[Counter[str]] = []
            for _id, title, text in docs:
                toks = _ngrams(title) + _ngrams(text[:20000])
                c = Counter(toks)
                tokenized.append(c)
                df.update(c.keys())
            # 2) 建词表（过滤低频 + 控制规模）
            # 小资料库（<8 篇）时低频词也要留——否则付款/天气这类只出现一次的
            # 主题词全被过滤，语义检索只对重复主题生效，等于废掉。
            min_df = 1 if n < 8 else _MIN_DF
            kept = [t for t, f in df.items() if f >= min_df]
            if len(kept) > 60000:
                kept = sorted(kept, key=lambda t: -df[t])[:60000]
            if not kept:
                return False
            self.vocab = {t: i for i, t in enumerate(kept)}
            V = len(kept)
            # 3) TF-IDF 矩阵（n_docs × V）
            self.idf = np.zeros(V, dtype=np.float32)
            tfidf = np.zeros((n, V), dtype=np.float32)
            for i, c in enumerate(tokenized):
                for t, cnt in c.items():
                    j = self.vocab.get(t)
                    if j is None:
                        continue
                    if self.idf[j] == 0:
                        self.idf[j] = math.log((1 + n) / (1 + df.get(t, 0))) + 1.0
                    tfidf[i, j] = (1 + math.log(cnt)) * self.idf[j]
            # 4) LSA：截断 SVD 降维
            # k 的选择：保留足够维度覆盖所有主题。小资料库若强行压到 1~2 维，
            # 会丢掉「天气」这类只在单篇出现的主题（投影变 0，检索完全失效）。
            # 取满秩 min(n_docs, V)，再按 DIMS 上限截断；小库不压缩。
            k = max(1, min(DIMS, *tfidf.shape))
            U, S, Vt = np.linalg.svd(tfidf, full_matrices=False)
            # 标准 LSA：文档坐标 = U[:,:k] * S[:k]（n_docs × k），
            # 查询坐标 = q @ Vt[:k].T（k 维）。两者同在 k 维潜在空间，可直接比余弦。
            self._proj = np.asarray(Vt[:k], dtype=np.float32)  # k × V
            reduced = U[:, :k] * S[:k]  # n_docs × k
            # 5) 归一化文档向量
            norms = np.linalg.norm(reduced, axis=1, keepdims=True)
            norms[norms == 0] = 1
            self.doc_vecs = reduced / norms
            self.doc_ids = [d[0] for d in docs]
            self._fitted = True
            return True
        except Exception:  # noqa: BLE001
            return False

    def query(self, q: str, top: int = 8) -> list[tuple[int, float]]:
        """返回 [(doc_id, 余弦相似度), ...]，按相似度降序。"""
        if not self._fitted or not q:
            return []
        try:
            toks = Counter(_ngrams(q))
            V = len(self.vocab)
            vec = np.zeros(V, dtype=np.float32)
            for t, cnt in toks.items():
                j = self.vocab.get(t)
                if j is not None:
                    vec[j] = (1 + math.log(cnt)) * (self.idf[j] if self.idf[j] else 1.0)
            # 投影到 LSA 语义空间（用 fit 时存下的 Vt 前 k 行）
            if self._proj is None:
                return []
            proj = vec @ self._proj.T
            norm = np.linalg.norm(proj)
            if norm == 0:
                return []
            proj = proj / norm
            sims = self.doc_vecs @ proj
            order = np.argsort(-sims)[:top]
            return [(self.doc_ids[i], float(sims[i])) for i in order if sims[i] > 0.01]
        except Exception:  # noqa: BLE001
            return []

    def to_bytes(self) -> bytes:
        """序列化为 bytes（供持久化到 kb.db）。"""
        if not self._fitted:
            return b""
        try:
            import pickle

            return pickle.dumps(self, protocol=4)
        except Exception:  # noqa: BLE001
            return b""

    @staticmethod
    def from_bytes(data: bytes) -> "SemanticIndex | None":
        if not data:
            return None
        try:
            import pickle

            obj = pickle.loads(data)
            return obj if isinstance(obj, SemanticIndex) and obj._fitted else None
        except Exception:  # noqa: BLE001
            return None
