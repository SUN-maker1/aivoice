// WorkBuddy 按模型目录声明的思考档收敛（对齐 Codex ModelInfo.supported_reasoning_levels + default_reasoning_level 语义）：
// 元数据来自本机 WorkBuddy acc-product-config-v3 目录的 model.reasoning（supportedEfforts/defaultEffort/canDisableThinking）。
// 纯函数零副作用；无 supportedEfforts 元数据时退回旧映射，兼容测试夹具与未知自定义模型。

export interface WorkbuddyReasoningMeta {
  supportedEfforts?: string[]
  defaultEffort?: string
  canDisableThinking?: boolean
  supportsReasoning?: boolean
}

export interface WorkbuddyEffortResolution {
  effort: string
  appliedLevel: string
  clamped: boolean
  note: string
}

function normUp(v: string): string {
  const s = String(v || '').trim().toLowerCase()
  if (s === 'none' || s === 'off' || s === 'disabled') return 'none'
  if (s === 'minimal' || s === 'low') return 'low'
  if (s === 'medium') return 'medium'
  if (s === 'max' || s === 'xhigh' || s === 'persistent') return 'max'
  return 'high'
}

function mapEffToUiLevel(eff: string): string {
  if (eff === 'none') return 'off'
  if (eff === 'low' || eff === 'medium' || eff === 'high') return eff
  return 'xhigh' // max/xhigh 都归到 UI 的「超高」键（UI 无独立 max 文案键）
}

export function resolveWorkbuddyEffortForModel(input: { level: string; rawEffort?: string; meta?: WorkbuddyReasoningMeta | null }): WorkbuddyEffortResolution {
  const level = String(input.level || 'auto').trim().toLowerCase() || 'auto'
  const meta = input.meta || null
  const supported = (meta?.supportedEfforts || []).map((s) => String(s).trim().toLowerCase()).filter(Boolean)

  // 目录无 supportedEfforts 字段：保持原有映射与默认 low，避免破坏未知模型/旧测试夹具
  if (!supported.length) {
    let eff: string
    if (input.rawEffort) eff = normUp(input.rawEffort)
    else if (level === 'auto') eff = 'low'
    else eff = normUp(level)
    const appliedLevel = eff === 'max' ? (level === 'persistent' ? 'persistent' : 'xhigh') : mapEffToUiLevel(eff)
    return { effort: eff, appliedLevel, clamped: false, note: '' }
  }

  const defRaw = String(meta?.defaultEffort || 'high').trim().toLowerCase()
  const defaultEff = supported.includes(defRaw) ? defRaw : (supported.includes('high') ? 'high' : supported[0]!)
  const pick = (cands: string[]) => cands.find((c) => supported.includes(c))
  const allowedOff = meta?.canDisableThinking === true || supported.includes('none')
  const isOffReq = level === 'off' || level === 'none' || (input.rawEffort ? normUp(input.rawEffort) === 'none' : false)

  if (isOffReq) {
    if (allowedOff) return { effort: 'none', appliedLevel: 'off', clamped: false, note: '' }
    const fb = defaultEff
    return {
      effort: fb,
      appliedLevel: level === 'off' ? mapEffToUiLevel(fb) : 'high',
      clamped: true,
      note: `该模型不支持关闭思考（支持档位：${supported.join('/')}），已按 ${fb} 实际下发（你的档位设置未改动）`,
    }
  }

  let chosen: string | undefined
  let fallbackNote = ''
  if (level === 'auto') {
    chosen = defaultEff
  } else if (level === 'low') {
    chosen = pick(['low']) || defaultEff
    if (chosen !== 'low') fallbackNote = `该模型不支持 low 思考档（支持：${supported.join('/')}），已按 ${chosen} 下发`
  } else if (level === 'medium') {
    chosen = pick(['medium', defaultEff, 'high', 'low']) || defaultEff
    if (chosen !== 'medium') fallbackNote = `该模型不支持 medium 思考档（支持：${supported.join('/')}），已按 ${chosen} 实际下发（你的档位设置未改动）`
  } else if (level === 'xhigh') {
    chosen = pick(['xhigh', 'max', defaultEff, 'high'])
    if (chosen !== 'xhigh' && chosen !== 'max') fallbackNote = `该模型不支持 xhigh/max 思考强度，已按模型支持档位 ${chosen} 实际下发（你的档位设置未改动）`
  } else if (level === 'max') {
    chosen = pick(['max', 'xhigh', defaultEff, 'high']) || defaultEff
  } else {
    // high / persistent：persistent 长任务优先 max 思考预算，其次模型支持的高档（不擅自发 Responses 专属 "disabled" 到第三方）
    chosen = level === 'persistent' ? pick(['max', 'xhigh', defaultEff, 'high']) || defaultEff : pick(['high', defaultEff]) || defaultEff
    if (level === 'persistent' && chosen !== 'max') {
      fallbackNote = `该模型仅支持 ${supported.join('/')} 思考档，持续任务模式保持开启，思考强度按 ${chosen} 下发`
    }
  }

  chosen = chosen || defaultEff
  const appliedLevel = level === 'auto'
    ? 'auto'
    : level === 'persistent'
      ? 'persistent'
      : level === 'xhigh' && chosen === 'max'
        ? 'xhigh'
        : mapEffToUiLevel(chosen)
  return { effort: chosen, appliedLevel, clamped: !!fallbackNote, note: fallbackNote }
}
