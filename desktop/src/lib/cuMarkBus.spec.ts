import { describe, expect, it } from 'vitest'
import { cuMarkFromEvent } from './cuMarkBus'

describe('cuMarkBus：CU 事件 → 屏幕标注指令', () => {
  it('点击落点转涟漪，使用物理屏幕坐标', () => {
    expect(cuMarkFromEvent({ phase: 'frame', point: { kind: 'click', x: 640, y: 360 } }))
      .toEqual({ op: 'pulse', x: 640, y: 360 })
  })
  it('拖拽转箭头（含终点）', () => {
    expect(cuMarkFromEvent({ phase: 'frame', point: { kind: 'drag', x: 10, y: 20, to_x: 90, to_y: 80 } }))
      .toEqual({ op: 'arrow', x1: 10, y1: 20, x2: 90, y2: 80 })
  })
  it('光标位置不标注（避免无意义刷屏）', () => {
    expect(cuMarkFromEvent({ phase: 'frame', point: { kind: 'cursor', x: 100, y: 100 } })).toBeNull()
  })
  it('无坐标或非 frame 阶段不标注', () => {
    expect(cuMarkFromEvent({ phase: 'frame', point: null })).toBeNull()
    expect(cuMarkFromEvent({ phase: 'start', action: 'click' })).toBeNull()
    expect(cuMarkFromEvent(null)).toBeNull()
  })
  it('暂停/急停/等待人工时清空标注', () => {
    for (const phase of ['paused', 'aborted', 'waiting_human']) {
      expect(cuMarkFromEvent({ phase })).toEqual({ op: 'clear' })
    }
  })
})
