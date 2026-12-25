import { apiRoot, authHeaders, providerModelMeta } from '../../config.js'
import { providerForModel } from '../../llm.js'

export interface ImageGenResult {
  ok: boolean
  model?: string
  images?: string[]
  error?: string
  fallback?: string
  hint?: string
  status?: number
}

async function fetchImageAsDataUrl(url: string): Promise<string> {
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000) })
  if (!res.ok) throw new Error(`下载生成图片失败 ${res.status}`)
  const mime = (res.headers.get('content-type') || 'image/png').split(';')[0]
  const buf = Buffer.from(await res.arrayBuffer())
  return `data:${mime};base64,${buf.toString('base64')}`
}

export function imageCandidates(cfg: Record<string, any>, preferModel = ''): Array<{ prov: Record<string, any>; model: string }> {
  const providers: Record<string, any>[] = cfg.providers || []
  const out: Array<{ prov: Record<string, any>; model: string }> = []
  const seen = new Set<string>()
  const add = (prov: Record<string, any> | null, model: string) => {
    if (!prov || !model) return
    const key = `${prov.id || prov.base_url}|${model}`
    if (!seen.has(key)) { seen.add(key); out.push({ prov, model }) }
  }
  for (const m of [preferModel, String(cfg.model || '')]) {
    if (!m) continue
    const p = providerForModel(cfg as any, m)
    if (p && (providerModelMeta(p)[m]?.caps || []).includes('image')) add(p, m)
  }
  for (const p of providers) {
    for (const [m, meta] of Object.entries(providerModelMeta(p))) {
      if (((meta as any)?.caps || []).includes('image')) add(p, m)
    }
  }
  const words = ['dall', 'flux', 'seedream', 'imagen', 'kolors', 'cogview', 'stable-diffusion', 'txt2img', 'ideogram', 'recraft', 'wanx', 'image-gen']
  for (const p of providers) {
    for (const m of p.models || []) {
      if (words.some((w) => m.toLowerCase().includes(w))) add(p, m)
    }
  }
  return out
}

export async function generateImages(
  cfg: Record<string, any>,
  prompt: string,
  preferModel = '',
  onSuccessUsage?: (entry: Record<string, any>) => void,
): Promise<ImageGenResult> {
  const cands = imageCandidates(cfg, preferModel).slice(0, 4)
  if (!cands.length) {
    return { ok: false, error: '没有可用的生图模型：请在模型能力里勾选「生图」', fallback: 'code_svg', status: 400 }
  }
  const errs: string[] = []
  for (const { prov, model } of cands) {
    for (const body of [
      { model, prompt: prompt.slice(0, 2000), n: 1, size: '1024x1024', response_format: 'b64_json' },
      { model, prompt: prompt.slice(0, 2000), n: 1 },
      { model, prompt: prompt.slice(0, 2000), image_size: '1024x1024', batch_size: 1 },
    ]) {
      try {
        const res = await fetch(`${apiRoot(prov)}/images/generations`, {
          method: 'POST', headers: authHeaders(prov), body: JSON.stringify(body), signal: AbortSignal.timeout(180_000),
        })
        if (!res.ok) { errs.push(`${prov.name || prov.id}/${model}: HTTP ${res.status}`); continue }
        const data: any = await res.json()
        const items: any[] = Array.isArray(data) ? data : (data.data || data.images || data.output || [])
        const images: string[] = []
        for (const item of items.slice(0, 2)) {
          if (typeof item === 'string') { images.push(await fetchImageAsDataUrl(item)); continue }
          const b64 = item?.b64_json || item?.b64 || item?.image_base64
          if (b64) { images.push(`data:image/png;base64,${b64}`); continue }
          const url = typeof item?.url === 'object' ? item.url?.url : (item?.url || item?.image_url)
          if (url) images.push(await fetchImageAsDataUrl(url))
        }
        if (images.length) {
          try {
            onSuccessUsage?.({
              provider: String(prov.name || prov.id || ''),
              model,
              prompt: 0,
              completion: 0,
              cached: 0,
              cost: null,
              kind: 'imagegen',
            })
          } catch { /* ignore */ }
          return { ok: true, model, images }
        }
      } catch (e: any) {
        errs.push(`${prov.name || prov.id}/${model}: ${String(e?.message || e).slice(0, 110)}`)
      }
    }
  }
  return {
    ok: false,
    error: `生图接口不可用，已尝试 ${cands.length} 个模型 —— ${errs.join('；')}`.slice(0, 300),
    fallback: 'code_svg',
    hint: '可以直接让 AI 用 SVG/HTML 代码把这张图画出来，无需生图接口',
  }
}
