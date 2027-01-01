import type { Cfg, ConfigStore } from '../../config.js'
import { providerProtocol, thinkingWireSave } from '../../config.js'
import { isWorkbuddyProvider, loadWorkbuddyCatalog } from './workbuddyRelay.js'
import { isZcodeProvider } from './zcodeRelay.js'
import { resolveWorkbuddyEffortForModel } from './workbuddyEffort.js'

export type ThinkLevelName = 'auto' | 'off' | 'low' | 'medium' | 'high' | 'xhigh' | 'persistent'
export type WireStyle = 'effort' | 'thinking_type' | 'enable_thinking' | 'anthropic' | 'none'

export interface ThinkingWire {
  params: Cfg
  style: WireStyle
  requestedLevel: string
  appliedLevel: string
  clamped: boolean
  note: string
  minMaxTokens?: number
  omitTemperature?: boolean
  maxCompletionTokens?: boolean
  learnedFromDisk?: boolean
}

const BUDGETS: Record<string, number> = {
  low: 1024,
  medium: 4096,
  high: 16000,
  xhigh: 32000,
  persistent: 32000,
}

const LEVEL_SET = new Set(['auto', 'off', 'low', 'medium', 'high', 'xhigh', 'persistent'])

const MEM_WIRE: Map<string, Cfg> = new Map()

function provKey(prov: Cfg): string {
  return String(prov?.id || prov?.base_url || 'default')
}

function isK3Model(model: string): boolean {
  const low = String(model || '').toLowerCase()
  return /(^|[\/])k3(?:[._-]|$)/i.test(low) || (low.includes('kimi') && low.includes('k3'))
}

export function isOpenAiOfficialReasoningModel(prov: Cfg, model: string): boolean {
  if (providerProtocol(prov) !== 'openai') return false
  const raw = String(prov?.base_url || '').trim().toLowerCase()
  let host = ''
  try { host = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`).hostname } catch { host = '' }
  const m = String(model || '').toLowerCase()
  return host === 'api.openai.com' && /^(gpt-5|o1|o3|o4)/i.test(m)
}

function learnedRecord(prov: Cfg, model: string): Cfg {
  const fromProv = prov?.model_meta?.[model]?.thinking_wire
  if (fromProv && typeof fromProv === 'object') return fromProv
  const mem = MEM_WIRE.get(`${provKey(prov)}|${model}`)
  return mem && typeof mem === 'object' ? mem : {}
}

function budgetFor(level: string): number {
  return BUDGETS[level] || 1024
}

/** effort 风格（reasoning_effort）没有显式 thinking budget，高/超高/持续档需要保证输出上限足够容纳思考+正文；
 *  只在主对话发送副本上抬（chat.ts 使用），显式 body.max_tokens 不强抬；上游若限得更低由 400 自适配并记忆。 */
export function effortMinMaxTokensForLevel(level: string): number | undefined {
  // DeepSeek high 实测思考可达 2 万+ tokens、max(xhigh) 可达 3.4 万+；18k/34k 下限会让首轮思考吃光 max_tokens 正文 0 字白等两分钟。
  if (level === 'high') return 28_672
  if (level === 'xhigh' || level === 'persistent') return 49_152
  return undefined
}

/** 本轮基础 max_tokens：显式 body.max_tokens 永远优先；非 CU 工作区编程轮给 32768 下限，防全局 cfg.max_tokens=8192 把长代码/思考一起截断。 */
export function resolveTurnBaseMaxTokens(opts: {
  bodyMaxTokens: number
  persistentLongTask: boolean
  persistentMaxTokens: number
  ctxTokens: number
  workspaceCoding: boolean
  cfgMaxTokens: number
}): number {
  const bodyMax = Math.trunc(Number(opts.bodyMaxTokens) || 0)
  if (bodyMax > 0) return bodyMax
  if (opts.persistentLongTask) return Math.min(opts.persistentMaxTokens, Math.max(16_384, Math.floor(opts.ctxTokens * 0.3)))
  const cfgMax = Math.trunc(Number(opts.cfgMaxTokens) || 0)
  return opts.workspaceCoding ? Math.max(cfgMax, 32_768) : cfgMax
}

/** 单次 HTTP 流总墙钟：显式 upstream_timeout_ms 优先；非 CU 工作区编程默认 15 分钟（让 DeepSeek max 思考想完，死连接仍由 60s 空闲看门狗抓）。 */
export function resolveStreamBudgetMs(opts: {
  overrideMs: number
  persistentLongTask: boolean
  persistentBudgetMs: number
  workspaceNonCu: boolean
}): number {
  if (opts.overrideMs > 0) return Math.min(7_200_000, Math.max(30_000, Math.trunc(opts.overrideMs)))
  if (opts.persistentLongTask) return opts.persistentBudgetMs
  return opts.workspaceNonCu ? 900_000 : 300_000
}

export function minTokensForThinkingParams(params: Cfg): number | undefined {
  if (!params || typeof params !== 'object') return undefined
  const t = params.thinking
  if (t && typeof t === 'object' && t.type === 'enabled' && Number(t.budget_tokens) > 0) {
    return Math.trunc(Number(t.budget_tokens)) + 2048
  }
  if (params.enable_thinking === true && Number(params.thinking_budget) > 0) {
    return Math.trunc(Number(params.thinking_budget)) + 2048
  }
  return undefined
}

interface WireFlags {
  styleOverride?: WireStyle
  offNotSupported?: boolean
  maxEffortNotSupported?: boolean
  effortValue?: string
  forceNoBudget?: boolean
  forceParams?: Cfg
}

function makeWire(prov: Cfg, model: string, levelInput: string, style: WireStyle, flags: WireFlags = {}): ThinkingWire {
  const level = LEVEL_SET.has(levelInput) ? levelInput : 'auto'
  const openAiOfficial = isOpenAiOfficialReasoningModel(prov, model)
  const maxCompletionTokens = !!flags.forceParams?.max_completion_tokens || openAiOfficial
  const baseExtra = {
    omitTemperature: openAiOfficial || undefined,
    maxCompletionTokens: maxCompletionTokens || undefined,
  }
  if (level === 'auto' && !flags.forceParams) {
    return { params: {}, style, requestedLevel: level, appliedLevel: 'auto', clamped: false, note: '', ...baseExtra }
  }
  if (flags.forceParams) {
    const params = { ...flags.forceParams }
    return {
      params,
      style,
      requestedLevel: level,
      appliedLevel: String((flags as any).appliedLevel || level),
      clamped: !!(flags as any).clamped,
      note: String((flags as any).note || ''),
      minMaxTokens: minTokensForThinkingParams(params),
      ...baseExtra,
    }
  }

  if (style === 'none') {
    return {
      params: {},
      style,
      requestedLevel: level,
      appliedLevel: level === 'off' ? 'auto' : level,
      clamped: level !== 'auto',
      note: level === 'auto' ? '' : '上游不接受显式思考参数，本次按模型默认思考行为发送（你的思考档设置未改动）',
      ...baseExtra,
    }
  }

  if (style === 'anthropic') {
    if (level === 'off') {
      if (flags.offNotSupported) {
        return {
          params: { thinking: { type: 'enabled', budget_tokens: 1024 } },
          style,
          requestedLevel: level,
          appliedLevel: 'low',
          clamped: true,
          note: '该模型不支持关闭思考，off 已用最小思考预算（1024）实际下发（你的档位设置未改动）',
          minMaxTokens: 1024 + 2048,
          ...baseExtra,
        }
      }
      return { params: { thinking: { type: 'disabled' } }, style, requestedLevel: level, appliedLevel: 'off', clamped: false, note: '', ...baseExtra }
    }
    const budget = budgetFor(level)
    return {
      params: { thinking: { type: 'enabled', budget_tokens: budget } },
      style,
      requestedLevel: level,
      appliedLevel: level,
      clamped: false,
      note: '',
      minMaxTokens: budget + 2048,
      omitTemperature: true,
      maxCompletionTokens: baseExtra.maxCompletionTokens,
    }
  }

  if (style === 'effort') {
    if (isK3Model(model)) {
      if (level === 'off') {
        return {
          params: { reasoning_effort: 'low' },
          style,
          requestedLevel: level,
          appliedLevel: 'low',
          clamped: true,
          note: 'Kimi K3 系列仅支持 low/high/max，不支持完全关思考；off 已按最低档 low 实际下发',
          ...baseExtra,
        }
      }
      const mapped: Record<string, string> = { low: 'low', medium: 'high', high: 'high', xhigh: 'max', persistent: 'max' }
      const val = mapped[level] || 'low'
      const clamped = level === 'medium'
      return {
        params: { reasoning_effort: val },
        style,
        requestedLevel: level,
        appliedLevel: val === 'max' ? 'xhigh' : val,
        clamped,
        note: clamped ? 'Kimi K3 系列仅支持 low/high/max，medium 已按 high 实际下发' : '',
        ...baseExtra,
      }
    }
    const isDeepseek = model.toLowerCase().includes('deepseek')
    const xhighVal = isDeepseek && !flags.maxEffortNotSupported ? 'max' : 'high'
    const map: Record<string, string> = { off: 'none', low: 'low', medium: 'medium', high: 'high', xhigh: xhighVal, persistent: xhighVal }
    let val = flags.effortValue || map[level] || 'low'
    if (level === 'off' && flags.offNotSupported) val = flags.effortValue || 'low'
    const clampedOff = level === 'off' && val !== 'none'
    // 非 deepseek 的 effort 模型没有 max 档：xhigh/persistent 实际只发 high，必须明确告知（不静默降级）
    const clampedEffort = !clampedOff && !isDeepseek && (level === 'xhigh' || level === 'persistent') && !flags.effortValue
    const note = clampedOff
      ? `该模型/网关不支持完全关闭思考（none），off 已按 ${val} 档实际下发（你的档位设置未改动）`
      : clampedEffort
        ? `该模型不支持 ${level} 的 max 思考强度，已按 high 档实际下发（你的档位设置未改动）`
        : ''
    return {
      params: { reasoning_effort: val },
      style,
      requestedLevel: level,
      appliedLevel: clampedOff ? (val === 'minimal' ? 'minimal' : val) : clampedEffort ? 'high' : level,
      clamped: clampedOff || clampedEffort,
      note,
      ...baseExtra,
    }
  }

  if (style === 'thinking_type') {
    const lowModel = model.toLowerCase()
    const withBudget = flags.forceNoBudget ? false : lowModel.includes('claude') || providerProtocol(prov) === 'anthropic'
    const budget = budgetFor(level)
    if (level === 'off' && !flags.offNotSupported) {
      return { params: { thinking: { type: 'disabled' } }, style, requestedLevel: level, appliedLevel: 'off', clamped: false, note: '', ...baseExtra }
    }
    const params: Cfg = withBudget
      ? { thinking: { type: 'enabled', budget_tokens: level === 'off' ? 1024 : budget } }
      : { thinking: { type: 'enabled' } }
    if (level === 'off') {
      return {
        params,
        style,
        requestedLevel: level,
        appliedLevel: 'low',
        clamped: true,
        note: '该模型不支持关闭思考，off 已按最低思考模式实际下发（你的档位设置未改动）',
        minMaxTokens: minTokensForThinkingParams(params),
        ...baseExtra,
      }
    }
    return {
      params,
      style,
      requestedLevel: level,
      appliedLevel: level,
      clamped: false,
      note: '',
      minMaxTokens: minTokensForThinkingParams(params),
      ...baseExtra,
    }
  }

  // enable_thinking
  if (level === 'off' && !flags.offNotSupported) {
    return { params: { enable_thinking: false }, style, requestedLevel: level, appliedLevel: 'off', clamped: false, note: '', ...baseExtra }
  }
  if (level === 'off') {
    return {
      params: { enable_thinking: true, thinking_budget: 1024 },
      style,
      requestedLevel: level,
      appliedLevel: 'low',
      clamped: true,
      note: '该模型不支持关闭思考，off 已按最低思考预算（1024）实际下发（你的档位设置未改动）',
      minMaxTokens: 1024 + 2048,
      ...baseExtra,
    }
  }
  const budget = budgetFor(level)
  return {
    params: { enable_thinking: true, thinking_budget: budget },
    style,
    requestedLevel: level,
    appliedLevel: level,
    clamped: false,
    note: '',
    minMaxTokens: budget + 2048,
    ...baseExtra,
  }
}

export function inferDefaultStyle(prov: Cfg, model: string): WireStyle {
  if (providerProtocol(prov) === 'anthropic') return 'anthropic'
  const low = String(model || '').toLowerCase()
  if (low.includes('realtime')) return 'none'
  if (isK3Model(low) || low.includes('deepseek') || low.startsWith('gpt-') || low.startsWith('o1') || low.startsWith('o3') || low.startsWith('o4')) return 'effort'
  if (low.includes('claude') || low.includes('anthropic')) return 'thinking_type'
  if (['qwen', 'glm', 'hunyuan', 'ernie'].some((k) => low.includes(k))) return 'enable_thinking'
  if (low.includes('kimi')) {
    if (low.includes('k2.7')) return 'none'
    return 'thinking_type'
  }
  return 'effort'
}

export function buildThinkingWire(prov: Cfg, model: string, levelInput: string): ThinkingWire {
  const level = LEVEL_SET.has(levelInput) ? levelInput : 'auto'
  const learned = learnedRecord(prov, model)
  const proto = providerProtocol(prov)
  if (learned && (!learned.protocol || learned.protocol === proto)) {
    if (level !== 'auto' && learned.levelParams && Object.prototype.hasOwnProperty.call(learned.levelParams, level)) {
      const params = { ...learned.levelParams[level] }
      const clamped = !!learned.levelClamped?.[level]
      const w = makeWire(prov, model, level, (learned.style as WireStyle) || inferDefaultStyle(prov, model), { forceParams: params })
      return {
        ...w,
        clamped,
        appliedLevel: learned.levelApplied && learned.levelApplied[level] ? String(learned.levelApplied[level]) : level,
        note: learned.levelNotes && learned.levelNotes[level] ? String(learned.levelNotes[level]) : (clamped && level === 'off' ? '该模型不支持完全关闭思考，已按已验证的低思考模式下发（你的档位设置未改动）' : ''),
        learnedFromDisk: true,
      }
    }
    if (learned.style && typeof learned.style === 'string') {
      return makeWire(prov, model, level, learned.style as WireStyle, {
        offNotSupported: !!learned.offNotSupported,
        maxEffortNotSupported: !!learned.maxEffortNotSupported,
      })
    }
  }
  if (isZcodeProvider(prov)) {
    // ZCode 套餐中继把 OpenAI reasoning_effort 翻成 Anthropic thinking/output_config；
    // persistent 与 WorkBuddy 一致：下发 effort='max'、appliedLevel 保持 persistent、clamped=false，
    // 由 chat.ts 开启原生 persistentLongTask 长任务循环并按 persistent 抬 max_tokens 下限。
    const eff = level === 'off' ? 'off' : level === 'persistent' ? 'max' : level === 'auto' ? 'high' : level
    return {
      params: { reasoning_effort: eff },
      style: 'effort',
      requestedLevel: level,
      appliedLevel: level === 'persistent' ? 'persistent' : eff,
      clamped: false,
      note: '',
      ...(eff !== 'off' ? { omitTemperature: true } : {}),
    }
  }
  if (isWorkbuddyProvider(prov)) {
    try {
      const meta = loadWorkbuddyCatalog().models.find((m) => m.id === model)
      if (meta && Array.isArray(meta.supportedEfforts) && meta.supportedEfforts.length) {
        // 对齐 Codex ModelInfo.supported_reasoning_levels：按 WorkBuddy 目录声明的档位收敛并明示 note，不回写用户设置
        const r = resolveWorkbuddyEffortForModel({ level, meta })
        return {
          params: { reasoning_effort: r.effort },
          style: 'effort',
          requestedLevel: level,
          appliedLevel: r.appliedLevel,
          clamped: r.clamped,
          note: r.note,
        }
      }
    } catch { /* 目录读取异常退回原推断 */ }
  }
  return makeWire(prov, model, level, inferDefaultStyle(prov, model))
}

export function isThinkingParamError(status: number, detail: string): boolean {
  if (status !== 400 && status !== 422) return false
  const s = String(detail || '')
  if (!s) return false
  if (/reasoning_effort|thinking_budget|enable_thinking|budget_tokens|reasoning\s*effort/i.test(s)) return true
  if (/image_url|context_length_exceeded|context window|tool_call_id/i.test(s)) return false
  return /thinking|reasoning_content|['"]reasoning['"]|extra_body.*reasoning/i.test(s)
}

/** 400 思考参数被拒时的有序候选序列：返回最多 maxCount 个与当前/彼此参数体不同的下一候选 */
export function nextThinkingCandidates(
  prov: Cfg,
  model: string,
  levelInput: string,
  triedParamJsons: Set<string>,
  count = 3,
): ThinkingWire[] {
  const level = LEVEL_SET.has(levelInput) ? levelInput : 'auto'
  if (level === 'auto') {
    const none = makeWire(prov, model, 'auto', 'none')
    none.note = ''
    return []
  }
  const proto = providerProtocol(prov)
  const out: ThinkingWire[] = []
  const push = (w: ThinkingWire) => {
    if (out.length >= count) return
    const key = JSON.stringify(w.params)
    if (triedParamJsons.has(key)) return
    triedParamJsons.add(key)
    out.push(w)
  }

  if (proto === 'anthropic') {
    if (level === 'off') push(makeWire(prov, model, level, 'anthropic', { offNotSupported: true }))
    push(makeWire(prov, model, level, 'none'))
    return out
  }

  if (level === 'off') {
    push(makeWire(prov, model, level, 'thinking_type', { forceNoBudget: true }))
    push(makeWire(prov, model, level, 'enable_thinking'))
    push({
      ...makeWire(prov, model, level, 'effort', { effortValue: 'minimal' }),
      appliedLevel: 'minimal',
      clamped: true,
      note: '上游不接受 reasoning_effort=none，off 已按 minimal 最低推理档实际下发（你的档位设置未改动）',
    })
    push(makeWire(prov, model, level, 'effort', { effortValue: 'low', offNotSupported: true }))
    push(makeWire(prov, model, level, 'none'))
  } else {
    push(makeWire(prov, model, level, 'effort'))
    push(makeWire(prov, model, level, 'thinking_type', { forceNoBudget: !String(model).toLowerCase().includes('claude') }))
    push(makeWire(prov, model, level, 'enable_thinking'))
    push({
      ...makeWire(prov, model, level, 'effort', { effortValue: 'low' }),
      appliedLevel: 'low',
      clamped: true,
      note: `上游拒绝了当前思考参数档位，已按 low 档实际下发（你的 ${level} 设置未改动）`,
    })
    push(makeWire(prov, model, level, 'none'))
  }
  return out
}

/** 请求 200 成功后调用：把该档位实际生效的编码按 (运营商,模型,档位) 记住；绝不改用户 thinking 字段 */
export function learnThinkingSuccess(
  prov: Cfg,
  model: string,
  level: string,
  wire: ThinkingWire,
  store?: ConfigStore,
): void {
  if (level === 'auto' || !store || !prov?.id) return
  const proto = providerProtocol(prov)
  const key = `${provKey(prov)}|${model}`
  const prev = learnedRecord(prov, model) || {}
  const prevLevels = prev.levelParams && typeof prev.levelParams === 'object' ? prev.levelParams : {}
  const prevClamped = prev.levelClamped && typeof prev.levelClamped === 'object' ? prev.levelClamped : {}
  const prevApplied = prev.levelApplied && typeof prev.levelApplied === 'object' ? prev.levelApplied : {}
  const prevNotes = prev.levelNotes && typeof prev.levelNotes === 'object' ? prev.levelNotes : {}
  if (prevLevels[level] && JSON.stringify(prevLevels[level]) === JSON.stringify(wire.params) && prevClamped[level] === wire.clamped && prev.style) {
    return
  }
  const record: Cfg = {
    protocol: proto,
    style: wire.style === 'none' ? (prev.style || inferDefaultStyle(prov, model)) : wire.style,
    levelParams: { ...prevLevels, [level]: { ...wire.params } },
    levelClamped: { ...prevClamped, [level]: wire.clamped },
    levelApplied: { ...prevApplied, [level]: wire.appliedLevel },
    levelNotes: { ...prevNotes, [level]: wire.note || '' },
    ...(level === 'off' && wire.clamped ? { offNotSupported: true } : {}),
  }
  MEM_WIRE.set(key, { ...prev, ...record })

  const unlearnedParams = buildUnlearnedParams(prov, model, level)
  const shouldPersist = wire.clamped || JSON.stringify(wire.params) !== JSON.stringify(unlearnedParams)
  if (!shouldPersist) return
  thinkingWireSave(store, String(prov.id), model, {
    protocol: proto,
    style: record.style,
    levelParams: { [level]: { ...wire.params } },
    levelClamped: { [level]: wire.clamped },
    levelApplied: { [level]: wire.appliedLevel },
    levelNotes: { [level]: wire.note || '' },
    ...(level === 'off' && wire.clamped ? { offNotSupported: true } : {}),
  })
}

function buildUnlearnedParams(prov: Cfg, model: string, level: string): Cfg {
  return makeWire(prov, model, level, inferDefaultStyle(prov, model)).params
}

export function _resetThinkingWireForTest(): void {
  MEM_WIRE.clear()
}
