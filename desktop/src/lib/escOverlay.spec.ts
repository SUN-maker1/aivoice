import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { decideCheckpointEsc, anyGlobalSheetOpen } from './escOverlay'

describe('检查点 Esc 判定（不再劫持关闭其它弹窗的 Esc）', () => {
  it('干净界面：第一次 Esc 只 arm 不打开，350ms 内第二次才打开，超时不打开', () => {
    const a = decideCheckpointEsc({ open: false, lastEscAt: 0, now: 1000, otherOverlayOpen: false })
    expect(a).toEqual({ action: 'arm', nextLastEsc: 1000 })
    expect(decideCheckpointEsc({ open: false, lastEscAt: a.nextLastEsc, now: 1250, otherOverlayOpen: false }).action).toBe('open_self')
    expect(decideCheckpointEsc({ open: false, lastEscAt: a.nextLastEsc, now: 1500, otherOverlayOpen: false }).action).toBe('arm')
  })

  it('弹窗开着时单击 Esc 立即关闭自身并清零计时', () => {
    const r = decideCheckpointEsc({ open: true, lastEscAt: Date.now(), now: Date.now() + 50, otherOverlayOpen: false })
    expect(r).toEqual({ action: 'close_self', nextLastEsc: 0 })
  })

  it('其它弹窗/浮层开着时按 Esc：忽略双击计数，连续按 Esc 关闭多层也绝不会误弹检查点', () => {
    const a1 = decideCheckpointEsc({ open: false, lastEscAt: 0, now: 1000, otherOverlayOpen: false })
    // 随后打开了 ModelSheet（其它弹窗开启）
    const e1 = decideCheckpointEsc({ open: false, lastEscAt: a1.nextLastEsc, now: 1100, otherOverlayOpen: true })
    const e2 = decideCheckpointEsc({ open: false, lastEscAt: e1.nextLastEsc, now: 1200, otherOverlayOpen: true })
    expect(e1.action).toBe('ignore')
    expect(e2.action).toBe('ignore')
    // 关闭弹窗后马上又按 Esc，由于计时已清零也不会立刻开检查点
    const e3 = decideCheckpointEsc({ open: false, lastEscAt: e2.nextLastEsc, now: 1250, otherOverlayOpen: false })
    expect(e3.action).toBe('arm')
  })

  it('输入法组字 Esc 忽略；全局 sheet 汇总判定覆盖常用键', () => {
    expect(decideCheckpointEsc({ open: false, lastEscAt: 0, now: 1000, otherOverlayOpen: false, composing: true }).action).toBe('ignore')
    expect(anyGlobalSheetOpen({ modelSheet: false, settings: true })).toBe(true)
    expect(anyGlobalSheetOpen({ modelSheet: false, settings: false })).toBe(false)
  })
})

describe('弹层过渡与退场背板契约（杜绝僵尸 DOM 背板吃点击）', () => {
  const root = join(process.cwd(), 'src')
  it('四个曾误用无 CSS 的 cpal Transition 的弹窗不再使用 name="cpal"', () => {
    for (const f of ['components/CheckpointMenu.vue', 'components/BtwSheet.vue', 'components/DoctorSheet.vue', 'components/CommandPalette.vue']) {
      const src = readFileSync(join(root, f), 'utf8')
      expect(src.includes('name="cpal"'), f).toBe(false)
    }
  })
  it('离场弹层与背板统一 pointer-events:none（关闭途中绝不吞点击）', () => {
    const css = readFileSync(join(root, 'styles/motion.css'), 'utf8')
    expect(/\.ui-fade-leave-active[\s\S]*?pointer-events:\s*none/.test(css)).toBe(true)
  })
})
