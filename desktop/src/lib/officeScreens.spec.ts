import { describe, expect, it } from 'vitest'
import { workProfileFor, type WorkProfileKind } from './officeScreens'

describe('工位屏幕按岗位职责差异化', () => {
  it('文案/设计/数据/编导等非研发岗位不会识别成写代码', () => {
    expect(workProfileFor({ role: '文案策划', department: '内容创作部', specialty: '品牌文案与标题' })).toBe('writing')
    expect(workProfileFor({ role: '报告主笔', department: '内容创作部' })).toBe('writing')
    expect(workProfileFor({ role: '视觉设计', department: '设计部' })).toBe('design')
    expect(workProfileFor({ role: 'UI 视觉设计', department: '设计部' })).toBe('design')
    expect(workProfileFor({ role: '数据分析师', department: '数据调研部' })).toBe('data')
    expect(workProfileFor({ role: '行业研究员', department: '数据调研部' })).toBe('research')
    expect(workProfileFor({ role: '短视频编导', department: '内容创作部' })).toBe('video')
    expect(workProfileFor({ role: '后端架构师', department: '研发部' })).toBe('code')
    expect(workProfileFor({ role: '前端工程师', department: '研发部' })).toBe('code')
  })

  it('研发部主管归研发，设计部总监归设计', () => {
    expect(workProfileFor({ role: '研发主管', department: '研发部', isManager: true })).toBe('code')
    expect(workProfileFor({ role: '创意总监', department: '设计部', isManager: true })).toBe('design')
  })

  it('通用职务的多名同事屏幕岗位呈多样性，不会全部相同', () => {
    const kinds = new Set<WorkProfileKind>()
    for (let i = 0; i < 16; i++) kinds.add(workProfileFor({ id: `c_${i}`, name: `同事${i}`, role: '团队成员' }))
    expect(kinds.size).toBeGreaterThanOrEqual(4)
  })
})
