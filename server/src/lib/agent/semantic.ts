// 轻量语义检索（对齐 ios/semantic.py 的思路）。
// 差异说明：Python 用 numpy 做截断 SVD(LSA) + pickle 持久化。TS 这里用「归一化 TF-IDF 余弦」
// 直接算相似度，不做降维。对几十~几百篇的资料库规模效果接近，且纯 JS 离线可跑、可 JSON 序列化。
const NGRAM = [2, 3]
const DIMS_FALLBACK = 64
const MIN_DF = 2

function ngrams(text: string): string[] {
  const t = String(text || '').toLowerCase().replace(/\s+/g, '')
  const out: string[] = []
  for (const n of NGRAM) {
    for (let i = 0; i <= t.length - n; i++) out.push(t.slice(i, i + n))
  }
  if (!out.length && t) out.push(t)
  return out
}

function cos(a: Map<number, number>, b: Map<number, number>): number {
  let dot = 0, na = 0, nb = 0
  for (const [k, v] of a) { dot += v * (b.get(k) || 0); na += v * v }
  for (const v of b.values()) nb += v * v
  return na && nb ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0
}

export class SemanticIndex {
  private vocab = new Map<string, number>()
  private idf: number[] = []
  private docVecs: Map<number, number>[] = []
  private docIds: number[] = []
  private fitted = false

  available(): boolean { return true }

  fit(docs: { id: number; title: string; text: string }[]): boolean {
    if (!docs.length) return false
    try {
      const n = docs.length
      const df = new Map<string, number>()
      const tokenized: Map<string, number>[] = []
      for (const d of docs) {
        const c = new Map<string, number>()
        for (const t of [...ngrams(d.title), ...ngrams(String(d.text || '').slice(0, 20000))]) {
          c.set(t, (c.get(t) || 0) + 1)
        }
        tokenized.push(c)
        for (const t of c.keys()) df.set(t, (df.get(t) || 0) + 1)
      }
      const minDf = n < 8 ? 1 : MIN_DF
      let kept = [...df.keys()].filter((t) => (df.get(t) || 0) >= minDf)
      if (kept.length > 60000) kept = kept.sort((a, b) => (df.get(b) || 0) - (df.get(a) || 0)).slice(0, 60000)
      if (!kept.length) return false
      kept.forEach((t, i) => this.vocab.set(t, i))
      const V = kept.length
      this.idf = new Array(V).fill(0)
      this.docVecs = []
      for (const c of tokenized) {
        const vec = new Map<number, number>()
        for (const [t, cnt] of c) {
          const j = this.vocab.get(t)
          if (j == null) continue
          if (this.idf[j] === 0) this.idf[j] = Math.log((1 + n) / (1 + (df.get(t) || 0))) + 1.0
          vec.set(j, (1 + Math.log(cnt)) * (this.idf[j] ?? 1.0))
        }
        this.docVecs.push(vec)
      }
      this.docIds = docs.map((d) => d.id)
      this.fitted = true
      return true
    } catch { return false }
  }

  query(q: string, top = 8): { id: number; score: number }[] {
    if (!this.fitted || !q) return []
    try {
      const c = new Map<string, number>()
      for (const t of ngrams(q)) c.set(t, (c.get(t) || 0) + 1)
      const vec = new Map<number, number>()
      for (const [t, cnt] of c) {
        const j = this.vocab.get(t)
        if (j != null) vec.set(j, (1 + Math.log(cnt)) * (this.idf[j] || 1.0))
      }
      const scored = this.docVecs.map((dv, i) => ({ id: this.docIds[i] ?? i, score: cos(vec, dv) }))
        .filter((x) => x.score > 0.01)
        .sort((a, b) => b.score - a.score)
      return scored.slice(0, top)
    } catch { return [] }
  }

  toJSON(): any {
    if (!this.fitted) return null
    return { vocab: [...this.vocab], idf: this.idf, docVecs: this.docVecs.map((m) => [...m]), docIds: this.docIds }
  }
  static fromJSON(data: any): SemanticIndex | null {
    if (!data) return null
    try {
      const idx = new SemanticIndex()
      idx.vocab = new Map(data.vocab)
      idx.idf = data.idf
      idx.docVecs = data.docVecs.map((a: any[]) => new Map(a))
      idx.docIds = data.docIds
      idx.fitted = true
      return idx
    } catch { return null }
  }
}
