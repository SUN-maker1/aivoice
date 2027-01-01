// Codex model_catalog_json 生成器。
// 目的：
//   1. 让自定义第三方模型（Kimi/DeepSeek/Claude/本地中转等）开启 Codex 原版 freeform apply_patch（apply_patch_tool_type='freeform'），
//      从而获得官方补丁引擎、fileChange 沙箱审批与原生 diff 卡片。
//   2. 强制 tool_mode='direct'（关闭 code_mode / code_mode_only 沙箱执行工具）、supports_search_tool=false（不把 MCP 工具藏进 tool_search）、
//      prefer_websockets=false、use_responses_lite=false，保证所有请求都走本地 Responses HTTP SSE 网关。
//   3. 把项目 model_meta 中已学到/手填的 context_window 如实告知 Codex，让原版 auto-compact 按真实窗口在 85% 触发。
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadConfig, providerModelMeta, type Cfg, type ConfigStore } from '../config.js'
import { CODEX_BASE_INSTRUCTIONS } from './codexBaseInstructions.js'

interface CatalogModelInput {
  slug: string
  ctx: number
  vision: boolean
}

/** 从当前 config 收集需要在 catalog 中声明的模型（当前模型 + 所有运营商已配置模型，上限 80 个防超大 JSON）。 */
export function collectCatalogModelInputs(cfg: Cfg, extraSlugs: string[] = []): CatalogModelInput[] {
  const slugs: string[] = []
  const pushSlug = (s: unknown) => {
    const v = String(s || '').trim()
    if (v && !slugs.includes(v)) slugs.push(v)
  }
  for (const s of extraSlugs) pushSlug(s)
  pushSlug(cfg.model)
  pushSlug(cfg.active?.model)
  for (const p of Array.isArray(cfg.providers) ? cfg.providers : []) {
    for (const m of Array.isArray(p?.models) ? p.models : []) pushSlug(m)
  }

  const providers = Array.isArray(cfg.providers) ? cfg.providers : []
  return slugs.slice(0, 80).map((slug) => {
    let ctx = 200_000
    let vision: boolean | undefined
    let ctxRank = 0 // 优先级：manual(4) > 显式 model_meta(3) > upstream/inferred(2) > 默认兜底(0)
    for (const p of providers) {
      if (!Array.isArray(p?.models) || !p.models.includes(slug)) continue
      const meta = p.model_meta?.[slug]
      const info = providerModelMeta(p)[slug]
      if (info) {
        const rank = info.ctx_source === 'manual' ? 4 : meta?.ctx ? 3 : info.ctx_source === 'unknown' ? 0 : 2
        if (rank >= ctxRank && Number(info.ctx) >= 1000) {
          ctxRank = rank
          ctx = Math.trunc(Number(info.ctx))
        }
        if (vision === undefined || meta?.caps !== undefined) {
          const caps: string[] = Array.isArray(info.caps) ? info.caps : []
          if (caps.includes('text-only')) vision = false
          else if (caps.includes('vision')) vision = true
          else if (caps.length > 0 && vision === undefined) vision = false
        }
      }
    }
    if (!Number.isFinite(ctx) || ctx < 8192) ctx = 200_000
    ctx = Math.min(ctx, 2_000_000)
    return { slug, ctx, vision: vision !== false }
  })
}

/** 构造单个干净的 ModelInfo JSON（严格对照 0.180.0 protocol/src/openai_models.rs 必填字段与 serde 字面量）。 */
export function buildModelInfoEntry(m: CatalogModelInput): Cfg {
  return {
    slug: m.slug,
    display_name: m.slug,
    description: 'AIVoice configured model (served via local Responses gateway)',
    // Codex ModelsResponse 自定义反序列化强制要求 base_instructions 或 model_messages.instructions_template，
    // 官方对第三方自定义模型（model_info_from_slug → local_model_messages）即注入 models-manager/prompt.md
    base_instructions: CODEX_BASE_INSTRUCTIONS,
    // default_reasoning_level 留空（不默认强塞 effort）：由用户思考档位 → turn/start effort → 网关 thinkingWire 决定
    default_reasoning_level: null,
    supported_reasoning_levels: [
      { effort: 'none', description: '关闭或最低思考' },
      { effort: 'low', description: '较轻思考，响应更快' },
      { effort: 'medium', description: '均衡思考深度' },
      { effort: 'high', description: '深度推理' },
      { effort: 'xhigh', description: '最高推理强度' },
    ],
    shell_type: 'unified_exec',
    visibility: 'none',
    supported_in_api: true,
    priority: 99,
    availability_nux: null,
    upgrade: null,
    prefer_websockets: false,
    support_verbosity: false,
    default_verbosity: null,
    apply_patch_tool_type: 'freeform',
    web_search_tool_type: 'text',
    truncation_policy: { mode: 'bytes', limit: 10_000 },
    context_window: m.ctx,
    max_context_window: m.ctx,
    auto_compact_token_limit: Math.max(4096, Math.floor(m.ctx * 0.85)),
    effective_context_window_percent: 95,
    experimental_supported_tools: [],
    input_modalities: m.vision ? ['text', 'image'] : ['text'],
    supports_image_detail_original: false,
    supports_search_tool: false,
    use_responses_lite: false,
    tool_mode: 'direct',
    multi_agent_version: null,
    supports_reasoning_effort_updates: false,
    supports_reasoning_summary_parameter: true,
    // 与官方 model_info_from_slug 的 local_model_messages 保持一致，不额外注入 codex_apps 连接器/插件说明
    include_skills_usage_instructions: false,
    include_apps_usage_instructions: false,
    include_plugin_usage_instructions: false,
  }
}

/** 生成并落盘 model_catalog.json，返回绝对路径（写入 CODEX_HOME/config.toml 的 model_catalog_json 指向它）。 */
export function writeCodexModelCatalog(codexHome: string, store: ConfigStore, extraSlugs: string[] = []): string {
  const cfg = loadConfig(store)
  const inputs = collectCatalogModelInputs(cfg, extraSlugs)
  // 极端情况（config 尚未配置任何模型）：至少放一个占位模型满足「models 数组非空」校验（manager 未命中时会回退 slug 默认构造）
  if (!inputs.length) inputs.push({ slug: extraSlugs[0] || 'aivoice-default', ctx: 200_000, vision: true })
  const catalog = { models: inputs.map(buildModelInfoEntry) }
  const file = join(codexHome, 'model_catalog.json')
  writeFileSync(file, JSON.stringify(catalog, null, 2), 'utf8')
  return file
}
