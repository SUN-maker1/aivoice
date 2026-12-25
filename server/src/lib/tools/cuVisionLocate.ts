// 视觉定位兜底（自绘界面/纯图标/Canvas）：默认单次快速点定位（maxTokens 收紧、本地 RPM 闸），
// precise=true 时两段式局部放大重定位；优先 cu_aux_model/vision_model/非 realtime 主模型，realtime 主模型下自动挑非 realtime VL 模型。
import { loadConfig, type ConfigStore } from '../../config.js'
import { providerForModel, modelCanSee, thinkingParams } from '../../llm.js'
import { registerProviderRequest, providerReqKey, providerSlotWait, providerRpm } from '../../failover.js'
import { llmOnce, type Msg } from '../llm/llmonce.js'
import { recordLatency } from './cuLatency.js'
import { logAuxUsage } from '../llm/auxUsageLog.js'
type Cfg = Record<string, any>

export interface LocateResult {
  found: boolean
  rel_x?: number
  rel_y?: number
  boxId?: string
  model?: string
  error?: string
  /** 是否经过放大精定位（precise=true 且精定位成功） */
  refined?: boolean
  /** 粗定位结果（调试/日志用） */
  coarse_x?: number
  coarse_y?: number
}

const NORMALIZED_RULE = '坐标必须用 0~1000 的归一化坐标（左上角 (0,0)，右下角 (1000,1000)），不要返回像素坐标。只返回一行 JSON，不要任何解释：\n{"found": true, "x": 0~1000 的横坐标, "y": 0~1000 的纵坐标}\n文字类目标必须与描述中的文字完全一致（例如找「全部动态」绝不能选「频道」等相邻/相似标签）；文字太小无法确认或找不到时返回 {"found": false}，严禁猜测。'

/** 调定位模型（单次 payload 临时关思考 + JSON 格式约束；上游不支持参数时去掉重试一次；429/超时/限流不盲重） */
async function askLocateModel(
  cfgStore: ConfigStore, cfg: Cfg, model: string, prov: Cfg,
  prompt: string, imageDataUrl: string, maxTokens = 128, timeoutMs = 20000,
): Promise<{ text: string | null; error: string }> {
  const msgs: Msg[] = [{
    role: 'user',
    content: [
      { type: 'text', text: prompt },
      { type: 'image_url', image_url: { url: imageDataUrl } },
    ],
  }]
  const thinkOff = thinkingParams(model, 'off')
  const hasThinkOff = !!thinkOff && Object.keys(thinkOff).length > 0
  const provKey = providerReqKey(prov, model)
  // 上游不支持关思考时给足 token 预算（避免思考吃掉 128 token 后正文为空再触发重试）
  const cap = hasThinkOff ? maxTokens : Math.max(maxTokens, 512)
  const call = async (withThinkOff: boolean, withJson: boolean): Promise<{ text: string | null; error: string }> => {
    if (providerSlotWait(provKey, providerRpm(prov)) > 0) return { text: null, error: '视觉定位运营商 RPM 限流窗口已满，请稍候' }
    registerProviderRequest(provKey)
    let err = ''
    const text = await llmOnce(cfgStore, cfg, msgs, {
      model, provider: prov, maxTokens: cap, timeoutMs, onError: (m) => { err = m },
      onUsage: (u) => {
        logAuxUsage({
          kind: 'cu_vision',
          model,
          provider: String(prov?.name || prov?.id || ''),
          prompt: u.prompt,
          completion: u.completion,
          cached: u.cached,
          status: 'ok',
        })
      },
      extraBody: {
        ...(withThinkOff && hasThinkOff ? thinkOff : {}),
        ...(withThinkOff ? { temperature: 0 } : {}),
        ...(withJson ? { response_format: { type: 'json_object' } } : {}),
      },
    })
    return { text, error: err }
  }
  let r = await call(true, true)
  if (r.text === null && /400|参数|param|invalid|unknown|unsupported|not allowed|response_format|temperature/i.test(r.error) && !/image|图片|vision|multimodal/i.test(r.error)) {
    // 400 参数拒绝：先只去掉 response_format/temperature、保留关思考；仅当报错点名 thinking 时才关 thinkOff 参数重试
    r = await call(true, false)
    if (r.text === null && hasThinkOff && /400|参数|param|invalid|unknown|unsupported|thinking|reasoning|enable_thinking/i.test(r.error) && !/image|图片|vision|multimodal/i.test(r.error)) {
      r = await call(false, false)
    }
  }
  return r
}

/** 解析 {"found":true,"x":..,"y":..} 归一化坐标 → 图片像素坐标（0~1000 一律按归一化处理，>1000 才按像素兼容） */
function parseNormalizedPoint(text: string, width: number, height: number): { x: number; y: number } | null {
  const m = /\{[\s\S]*\}/.exec(String(text || ''))
  if (!m) return null
  let parsed: any
  try { parsed = JSON.parse(m[0]) } catch { return null }
  if (!parsed?.found) return null
  if (parsed.x == null || parsed.y == null) return null
  const rawX = Number(parsed.x), rawY = Number(parsed.y)
  if (!Number.isFinite(rawX) || !Number.isFinite(rawY)) return null
  const px = rawX > 1000 ? rawX : (rawX / 1000) * width
  const py = rawY > 1000 ? rawY : (rawY / 1000) * height
  return {
    x: Math.max(0, Math.min(width - 1, Math.round(px))),
    y: Math.max(0, Math.min(height - 1, Math.round(py))),
  }
}

async function refineByZoom(
  cfgStore: ConfigStore, cfg: Cfg, model: string, prov: Cfg,
  opts: { imageDataUrl: string; width: number; height: number; query: string },
  coarse: { x: number; y: number },
): Promise<{ x: number; y: number } | null> {
  try {
    const { loadImage, createCanvas } = await import('@napi-rs/canvas') as any
    const img = await loadImage(opts.imageDataUrl)
    const iw = Number(img.width) || opts.width, ih = Number(img.height) || opts.height
    if (!iw || !ih) return null
    const cw = Math.max(240, Math.min(iw, Math.round(iw * 0.32)))
    const ch = Math.max(180, Math.min(ih, Math.round(ih * 0.36)))
    const x0 = Math.max(0, Math.min(iw - cw, Math.round(coarse.x - cw / 2)))
    const y0 = Math.max(0, Math.min(ih - ch, Math.round(coarse.y - ch / 2)))
    const scale = Math.min(3, Math.max(1, 900 / cw))
    const outW = Math.max(1, Math.round(cw * scale)), outH = Math.max(1, Math.round(ch * scale))
    const canvas = createCanvas(outW, outH)
    const g = canvas.getContext('2d')
    g.imageSmoothingEnabled = true
    g.drawImage(img, x0, y0, cw, ch, 0, 0, outW, outH)
    const cropUrl = String(canvas.toDataURL('image/jpeg', 0.82))
    const prompt = `这是一张桌面界面的局部放大图（${outW}×${outH} 像素）。请找出图中【${opts.query}】的中心位置；文字类目标必须文字完全一致，不要选相邻或相似标签。\n${NORMALIZED_RULE}`
    const r = await askLocateModel(cfgStore, cfg, model, prov, prompt, cropUrl, 96, 15000)
    if (!r.text) return null
    const p = parseNormalizedPoint(r.text, outW, outH)
    if (!p) return null
    const fx = x0 + (p.x / outW) * cw
    const fy = y0 + (p.y / outH) * ch
    return {
      x: Math.max(0, Math.min(opts.width - 1, Math.round(fx))),
      y: Math.max(0, Math.min(opts.height - 1, Math.round(fy))),
    }
  } catch {
    return null
  }
}

function pickLocateModelInternal(cfg: Cfg, exclude: Set<string>): { model: string; prov: Cfg } | null {
  const okModel = (m: string) => {
    if (!m || exclude.has(m) || /realtime/i.test(m) || /ocr/i.test(m)) return false
    const prov = providerForModel(cfg, m)
    return !!(prov && modelCanSee(cfg, m))
  }
  for (const m of [cfg.cu_aux_model, cfg.vision_model, cfg.model].filter(Boolean).map(String)) {
    if (okModel(m)) { const prov = providerForModel(cfg, m)!; return { model: m, prov } }
  }
  const mainProv = providerForModel(cfg, String(cfg.model || ''))
  const provs = mainProv ? [mainProv, ...(cfg.providers || []).filter((p: Cfg) => p !== mainProv)] : (cfg.providers || [])
  for (const p of provs) {
    if (!p || p.enabled === false) continue
    const ms: string[] = Array.isArray(p.models) ? p.models.map(String) : []
    const meta = p.model_meta || {}
    const explicitVl = ms.filter((m) => !exclude.has(m) && !/realtime|ocr/i.test(m) && /(?:^|-)vl-(plus|max)/i.test(m))
    for (const m of explicitVl) { const prov = providerForModel(cfg, m)!; if (prov && modelCanSee(cfg, m)) return { model: m, prov } }
    const capsV = ms.filter((m) => !exclude.has(m) && !/realtime|ocr/i.test(m) && Array.isArray(meta[m]?.caps) && meta[m].caps.includes('vision'))
    for (const m of capsV) { const prov = providerForModel(cfg, m)!; if (prov && modelCanSee(cfg, m)) return { model: m, prov } }
  }
  return null
}

export function pickLocateModel(cfg: Cfg): { model: string; prov: Cfg } | null {
  return pickLocateModelInternal(cfg, new Set())
}

/** 当首个定位模型不支持图片/接口拒绝图像输入时，排除它挑下一个真视觉模型（最多一次兜底） */
export function pickAltLocateModel(cfg: Cfg, excludeModel: string): { model: string; prov: Cfg } | null {
  const exclude = new Set([String(excludeModel || '')])
  const alt = pickLocateModelInternal(cfg, exclude)
  if (alt) return alt
  // 显式候选（非 vl-plus/max 命名的视觉模型）也可作为备选
  const extra = [cfg.model, cfg.cu_aux_model, cfg.vision_model].map((x) => String(x || '')).filter((m) => m && !exclude.has(m) && !/realtime|ocr/i.test(m))
  for (const m of extra) {
    const prov = providerForModel(cfg, m)
    if (prov && modelCanSee(cfg, m)) return { model: m, prov }
  }
  return null
}

/** 对粗定位结果做一次局部裁剪放大重定位（显式要求精定位或自愈重定位时调用）。 */
export async function refineLocateByVision(
  cfgStore: ConfigStore,
  opts: { imageDataUrl: string; width: number; height: number; query: string },
  coarse: { x: number; y: number },
): Promise<{ x: number; y: number } | null> {
  const cfg = loadConfig(cfgStore)
  const picked = pickLocateModel(cfg)
  if (!picked) return null
  return refineByZoom(cfgStore, cfg, picked.model, picked.prov, opts, coarse)
}

/** 编号框名称与查询语义严格相符才认可框命中（短词仅精确相等，长词双向包含 ≥4 字，防「文件」硬套「文件传输助手」） */
function boxNameMatchesQuery(name: string, query: string): boolean {
  const norm = (s: string) => String(s || '').replace(/\s+/g, '').toLowerCase()
  const bn = norm(name)
  const q = norm(query)
  if (!bn || !q) return false
  if (bn === q) return true
  if (bn.length < 4 || q.length < 4) return false
  return q.includes(bn) || bn.includes(q)
}

export async function locateElementByVision(
  cfgStore: ConfigStore,
  opts: {
    imageDataUrl: string; width: number; height: number; query: string;
    boxes?: Array<{ id: string; name: string; type: string }>;
    /** true = 两段式放大精定位（默认 false：粗定位一次调用，更快） */
    precise?: boolean;
  },
): Promise<LocateResult> {
  const t0 = Date.now()
  const cfg = loadConfig(cfgStore)
  const picked = pickLocateModel(cfg)
  let model = picked?.model
  let prov = picked?.prov
  if (!model || !prov) {
    recordLatency({ kind: 'cu_locate', action: 'point', elapsed_ms: Date.now() - t0, ok: false, note: 'no vision model' })
    return { found: false, error: '当前没有可用的非 realtime 视觉定位模型。请在设置里配置辅助定位/视觉模型（非 realtime 可看图模型），或把主模型换成多模态非实时模型。' }
  }

  const hasBoxes = Array.isArray(opts.boxes) && opts.boxes.length > 0
  const prompt = hasBoxes
    ? `你是桌面 GUI 元素定位器。截图上已用蓝框标出了可交互控件编号（如 s1、2）。请找出【${opts.query}】（文字类目标必须文字完全一致，不要选相邻或相似标签）。
只返回一行 JSON，不要任何解释：
- 目标就是参考控件列表里的某一项时：{"found": true, "box": 编号, "x": 0~1000, "y": 0~1000}（参考控件：${opts.boxes!.slice(0, 25).map((b) => `${b.id}=${b.type}:${b.name || '无文字'}`).join('，')}）
- 目标不在参考控件列表里（如自绘界面/纯图标/会话列表项），严禁硬套无关编号，直接返回中心位置：{"found": true, "x": 0~1000 横坐标, "y": 0~1000 纵坐标}
- 都找不到：{"found": false}`
    : `你是桌面 GUI 元素定位器。请找出截图中【${opts.query}】的中心位置（文字类目标必须文字完全一致，不要选相邻或相似标签）。\n图片尺寸为 ${opts.width}×${opts.height} 像素；${NORMALIZED_RULE}`
  const first = await askLocateModel(cfgStore, cfg, model, prov, prompt, opts.imageDataUrl, 128)
  const done = (r: LocateResult): LocateResult => {
    recordLatency({
      kind: 'cu_locate', action: hasBoxes ? 'box' : 'point', elapsed_ms: Date.now() - t0, ok: !!r.found, model,
      note: r.found ? (r.refined ? 'refined' : r.boxId ? 'box' : 'coarse') : (r.error || 'notfound').slice(0, 100),
    })
    return r
  }
  let text = first.text
  let lastErr = first.error
  if (text === null && /rate_limited|RPM/i.test(lastErr)) {
    return done({ found: false, error: lastErr, model })
  }
  if (text === null && /image|图片|vision|multimodal|modality|modalities|图像|不支持.*图|cannot.*image/i.test(lastErr)) {
    const alt = pickAltLocateModel(cfg, model)
    if (alt && alt.model !== model) {
      model = alt.model
      prov = alt.prov
      const second = await askLocateModel(cfgStore, cfg, model, prov, prompt, opts.imageDataUrl, 128)
      text = second.text
      lastErr = second.error || lastErr
    }
  }
  const extract = (raw: string | null): any => {
    if (!raw) return null
    const m = /\{[\s\S]*\}/.exec(raw)
    if (!m) return null
    try { return JSON.parse(m[0]) } catch { return null }
  }
  let parsed = extract(text)
  if (!parsed && text !== null) {
    // 模型包废话导致 JSON 抽取失败才补一次（429/超时/接口错误绝不重发）
    const retry = await askLocateModel(cfgStore, cfg, model, prov, prompt, opts.imageDataUrl, 160)
    text = retry.text
    lastErr = retry.error || lastErr
    parsed = extract(text)
  }
  if (text === null) return done({ found: false, error: `视觉模型调用失败：${lastErr.slice(0, 120)}`, model })
  if (!parsed) return done({ found: false, error: '视觉模型返回的 JSON 无法解析', model })
  if (!parsed.found) return done({ found: false, model })
  let boxId = ''
  if (hasBoxes && parsed.box != null) {
    const wantNum = String(parsed.box).replace(/^[#a-zA-Z]+/, '')
    const wantStr = String(parsed.box).toLowerCase()
    const hit = opts.boxes!.find((b) => b.id.toLowerCase() === wantStr || (wantNum && b.id.replace(/^[a-zA-Z]/, '') === wantNum))
    if (hit && boxNameMatchesQuery(hit.name, opts.query)) boxId = hit.id
  }
  if (boxId) return done({ found: true, boxId, model })
  const coarse = parseNormalizedPoint(text!, opts.width, opts.height)
  if (!coarse) return done({ found: false, model })
  if (!opts.precise) return done({ found: true, rel_x: coarse.x, rel_y: coarse.y, model })
  const fine = await refineByZoom(cfgStore, cfg, model, prov, opts, coarse)
  const pt = fine || coarse
  return done({
    found: true,
    rel_x: pt.x,
    rel_y: pt.y,
    model,
    refined: !!fine,
    coarse_x: coarse.x,
    coarse_y: coarse.y,
  })
}
