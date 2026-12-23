// 深度调研：agent_search 的加重版。把一个主题拆成多个角度分别检索，融合成带引用的结构化报告。
// 复用 buildAgentContext 的多来源融合能力；这里只负责「拆角度 + 汇总 + 编号引用」。
import { buildAgentContext, stripFiller } from './websearch.js'

const cache = new Map<string, { t: number; data: any }>()
const TTL = 10 * 60 * 1000

/** 从主题生成多角度子查询。规则化生成，不额外烧模型。 */
export function planAngles(topic: string): string[] {
  const core = stripFiller(topic) || String(topic || '').trim()
  if (!core) return []
  const angles = [core]
  // 按主题特征补充角度，最多 4 个
  if (!/是什么|定义|简介/.test(core)) angles.push(`${core} 是什么 原理`)
  if (!/最新|现状|进展|202[5-9]/.test(core)) angles.push(`${core} 最新进展 2026`)
  if (!/对比|区别|vs|优劣/.test(core)) angles.push(`${core} 对比 优缺点`)
  return [...new Set(angles)].slice(0, 4)
}

export type ResearchResult = { ok: boolean; for_model?: string; error?: string; sources?: any[]; angles?: string[] }
/**
 * args: { topic, depth?: number }
 * depth=角度数（2~4，默认 3）。输出带 [n] 引用的结构化材料，让模型据此写报告。
 */
export async function deepResearch(args: Record<string, any> = {}): Promise<ResearchResult> {
  const topic = String(args.topic || args.query || args.q || '').trim()
  if (!topic) return { ok: false, error: '缺少要调研的 topic（主题）。' }
  const depth = Math.max(2, Math.min(Number(args.depth) || 3, 4))
  const key = `dr:${depth}:${topic}`
  const hit = cache.get(key)
  if (hit && Date.now() - hit.t < TTL) return { ...hit.data, ok: true }

  const angles = planAngles(topic).slice(0, depth)
  // 并行跑各角度（buildAgentContext 内部已做多来源融合与限流保护）
  const results = await Promise.all(angles.map((a) => buildAgentContext(a, { limit: 3 }).catch(() => ({ sources: [] as any[], context: '', sources_used: [] }))))

  // 汇总所有来源，按 URL 去重，重新编号
  const seen = new Set<string>()
  const sources: any[] = []
  const contextBlocks: string[] = []
  for (const r of results) {
    for (const s of r.sources || []) {
      if (!s?.url || seen.has(s.url)) continue
      seen.add(s.url)
      const idx = sources.length + 1
      sources.push({ index: idx, title: s.title, url: s.url, site: s.site, date: s.date })
      contextBlocks.push(`[${idx}] ${s.title}${s.site ? `（${s.site}）` : ''}\nURL: ${s.url}`)
    }
  }
  if (!sources.length) return { ok: false, error: `没能搜到关于「${topic}」的资料，请换个说法或更具体的主题。` }

  const used = [...new Set(results.flatMap((r: any) => r.sources_used || []))]
  const lines: string[] = []
  lines.push(`【深度调研材料：${topic}】`)
  lines.push(`已从 ${angles.length} 个角度检索（${angles.join(' / ')}），来源渠道：${used.join('、') || '网页'}。`)
  lines.push('')
  lines.push('参考资料（引用时用 [编号] 标注）：')
  lines.push(contextBlocks.join('\n'))
  lines.push('')
  lines.push('请基于以上资料写一份结构化调研报告：先给结论摘要，再分要点展开（每点标注引用编号），最后指出仍有争议或不确定的地方。资料不足处如实说明，不要编造。')
  const out = { for_model: lines.join('\n').slice(0, 9000), sources: sources.slice(0, 30), angles }
  cache.set(key, { t: Date.now(), data: out })
  if (cache.size > 30) for (const k of [...cache.keys()].slice(0, 15)) cache.delete(k)
  return { ...out, ok: true }
}
