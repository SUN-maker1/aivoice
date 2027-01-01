// Codex Rust 内核（Fork 官方 codex-rs）引擎开关。
// 铁律：默认永远返回 'legacy'（现有 chat.ts 循环），绝不因关键词/思考档/暖窗口自动切换。
// 只有显式设置 cfg.agent_engine='codex-rs' 或单次 body.agent_engine==='codex-rs' 才走 Codex 内核；
// 显式 body.agent_engine==='legacy' 永远可单次逃生回旧引擎。
// 保护现有功能：CU（cu_mode===true）、实时语音/已恢复 checkpoint 轮一律留在 legacy，确保桌面操控与语音零改动。

import type { Cfg } from '../config.js'

export type AgentEngineMode = 'legacy' | 'codex-rs'

export function resolveAgentEngine(body: Cfg | null | undefined, cfg: Cfg | null | undefined): AgentEngineMode {
  const b = body || {}
  const c = cfg || {}
  const explicit = b.agent_engine
  if (explicit === 'legacy') return 'legacy'
  const requested = explicit === 'codex-rs'
    ? true
    : (explicit === undefined || explicit === null || explicit === '')
      ? (c.agent_engine === 'codex-rs' || process.env.AIVOICE_AGENT_ENGINE === 'codex-rs')
      : false
  if (!requested) return 'legacy'
  // 以下现有能力暂由旧引擎承接，防止切换引擎造成任何现有功能回退：
  if (b.cu_mode === true || b.cu_realtime === true || b.voice_mode === true || b._resume_checkpoint === true) return 'legacy'
  return 'codex-rs'
}
