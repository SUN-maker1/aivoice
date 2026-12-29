import { describe, expect, it } from 'vitest'
import {
  buildCharacterRecipe, buildTeamRecipe, departmentOptions, deptNameOf, formatCountdown,
  routineScheduleLabel, routineStatusMeta, safeRecipeFilename,
} from './officePhase3'
import type { OfficeCharacter, OfficeRoutine } from './officeTypes'

const c = (id: string, name: string, dept?: string): OfficeCharacter => ({
  id, name, role: '工程师', department: dept, avatar: { robot: false } as any, model: 'm1', permission: 'auto',
  stats: { done: 6, failed: 0, tokens: 100, cost: 0.1 }, runtime: { phase: 'idle' } as any,
} as OfficeCharacter)

const r = (patch: Partial<OfficeRoutine> = {}): OfficeRoutine => ({
  id: 'r1', name: '巡检', prompt: '检查服务', mode: 'direct', targetIds: ['a'], wsId: '',
  scheduleType: 'interval', intervalMinutes: 30, dailyTime: '09:00', enabled: true, useWorktree: false, confirmPlan: false,
  lastRunAt: null, nextRunAt: Date.now() + 60_000, runCount: 0, successCount: 0, failCount: 0, consecutiveErrors: 0,
  lastStatus: '', lastMessage: '', lastTaskId: '', lastGroupId: '', createdAt: 1, updatedAt: 1, ...patch,
})

describe('officePhase3 前端纯函数', () => {
  it('倒计时格式清晰覆盖秒/分/时/天与 0 兜底', () => {
    expect(formatCountdown(0)).toBe('0 秒后')
    expect(formatCountdown(65_000)).toBe('1 分 5 秒后')
    expect(formatCountdown(3660_000)).toBe('1 小时 1 分后')
    expect(formatCountdown(90_000_000)).toContain('天')
  })
  it('部门选项合并预设与自定义部门、去重保序', () => {
    const ds = departmentOptions([c('1', 'A', '研发部'), c('2', 'B', '安全实验室')])
    expect(ds[0]).toBe('管理部')
    expect(ds.filter((x) => x === '研发部').length).toBe(1)
    expect(ds[ds.length - 1]).toBe('安全实验室')
    expect(deptNameOf(c('3', 'C'))).toBe('研发部')
  })
  it('排班状态徽标优先展示暂停原因与待确认', () => {
    expect(routineStatusMeta(r({ lastStatus: 'running' })).label).toBe('正在执行')
    expect(routineStatusMeta(r({ enabled: false, lastStatus: 'quota_paused' })).label).toContain('欠费')
    expect(routineStatusMeta(r({ lastStatus: 'awaiting_plan' })).label).toBe('待确认开工')
    expect(routineStatusMeta(r({ lastStatus: 'failed', consecutiveErrors: 2 })).label).toContain('2/3')
    expect(routineScheduleLabel(r({ scheduleType: 'daily', dailyTime: '08:30' }))).toBe('每天 08:30')
  })
  it('角色/团队配方剥离运行时与统计字段并生成安全文件名', () => {
    const ch = { ...c('1', '林夕', '管理部'), id: 'char_linx', stats: { done: 50, failed: 0, tokens: 1, cost: 1 } } as OfficeCharacter
    const single = buildCharacterRecipe(ch)
    expect(single.characters[0].name).toBe('林夕')
    expect(single.characters[0].id).toBeUndefined()
    expect(single.characters[0].stats).toBeUndefined()
    expect(buildTeamRecipe([ch], '团队').characters.length).toBe(1)
    expect(safeRecipeFilename('林 夕/主管')).toBe('林-夕-主管-配方.json')
  })
})
