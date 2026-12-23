import { describe, it, expect } from 'vitest'
import { toPercent, dragLineGeometry, cuActionLabel, formatClock } from './cuOverlay'

describe('cuOverlay：Computer Use 直播坐标换算', () => {
  it('物理坐标转百分比并夹取边界', () => {
    expect(toPercent(1280, 800, 2560, 1600)).toEqual({ left: '50.00%', top: '50.00%' })
    expect(toPercent(2560, 1600, 2560, 1600)).toEqual({ left: '100.00%', top: '100.00%' })
    expect(toPercent(-50, 2000, 2560, 1600)).toEqual({ left: '0.00%', top: '100.00%' })
    expect(toPercent(10, 10, 0, 0)).toEqual({ left: '0.00%', top: '0.00%' })
  })

  it('拖拽轨迹线计算长度与方向角', () => {
    const g = dragLineGeometry({ kind: 'drag', x: 0, y: 0, to_x: 2560, to_y: 1600 }, 2560, 1600)!
    expect(g.left).toBe('0.00%')
    expect(g.top).toBe('0.00%')
    expect(Number.parseFloat(g.width)).toBeCloseTo(141.42, 1)
    expect(g.angleDeg).toBeCloseTo(45, 1)
    expect(dragLineGeometry({ kind: 'click', x: 10, y: 10 }, 2560, 1600)).toBeNull()
  })

  it('动作名与时刻格式化', () => {
    expect(cuActionLabel('screenshot')).toBe('截图')
    expect(cuActionLabel('uia')).toBe('控件直控')
    expect(formatClock(new Date(2026, 11, 18, 9, 5, 3).getTime())).toBe('09:05:03')
  })
})
