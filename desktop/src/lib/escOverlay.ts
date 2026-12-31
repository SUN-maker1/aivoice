// 本地模态 Esc 判定纯函数：防止「按 Esc 关别的弹窗被计作双击检查点」与「开着时单按 Esc 关不掉」。
export type CheckpointEscAction = 'close_self' | 'open_self' | 'arm' | 'ignore'

export function decideCheckpointEsc(opts: {
  open: boolean
  lastEscAt: number
  now: number
  otherOverlayOpen: boolean
  composing?: boolean
  windowMs?: number
}): { action: CheckpointEscAction; nextLastEsc: number } {
  if (opts.composing) return { action: 'ignore', nextLastEsc: 0 }
  if (opts.open) return { action: 'close_self', nextLastEsc: 0 }
  if (opts.otherOverlayOpen) return { action: 'ignore', nextLastEsc: 0 }
  const windowMs = opts.windowMs ?? 350
  if (opts.lastEscAt > 0 && opts.now - opts.lastEscAt <= windowMs) return { action: 'open_self', nextLastEsc: 0 }
  return { action: 'arm', nextLastEsc: opts.now }
}

export function anyGlobalSheetOpen(u: Record<string, any>): boolean {
  return !!(
    u.modelSheet || u.settings || u.toolSheet || u.kbSheet || u.fsSheet || u.wsSheet || u.drawer ||
    u.inbox || u.findOpen || u.voiceOpen
  )
}

/** DOM 级可见浮层兜底检查（含 Composer 内本地 ref 控制的 UiPopover）：这些开着时按 Esc 是在关它们，不触发检查点双击。 */
export function visibleLocalPopoverOpen(doc: Document = document): boolean {
  for (const el of Array.from(doc.querySelectorAll<HTMLElement>('.ui-pop, .ui-pop-backdrop'))) {
    const cs = getComputedStyle(el)
    if (cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity) > 0.05) return true
  }
  return false
}
