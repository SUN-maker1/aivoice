import { describe, expect, it } from 'vitest'
import {
  estimateMeetingCalls, formatScopeText, groupCanRetryFailed, parseScopeText, shortCommit, upstreamTasksFor, downstreamTasksFor,
} from './officeCollab'
import type { OfficeGroup, OfficeTask } from './officeTypes'

const t = (id: string, status: string, dependsOn: string[] = []): OfficeTask => ({ id, status, dependsOn, title: id } as unknown as OfficeTask)

describe('officeCollab 纯函数', () => {
  it('解析与格式化写入范围', () => {
    expect(parseScopeText('src/ui/**, docs/a.md，README.md\nsrc/ui/a.vue src/ui/**')).toEqual(['src/ui/**', 'docs/a.md', 'README.md', 'src/ui/a.vue'])
    expect(parseScopeText('')).toEqual([])
    expect(formatScopeText(['a/**', 'b.md'])).toBe('a/**, b.md')
  })
  it('会议调用预算 = 人数×轮数+1 且边界收敛', () => {
    expect(estimateMeetingCalls(3, 2)).toBe(7)
    expect(estimateMeetingCalls(1, 2)).toBe(5)
    expect(estimateMeetingCalls(10, 9)).toBe(25)
  })
  it('上下游链路与短 commit', () => {
    const ts = [t('1', 'done'), t('2', 'done', ['1']), t('3', 'queued', ['2'])]
    expect(upstreamTasksFor(ts[1], ts).map((x) => x.id)).toEqual(['1'])
    expect(downstreamTasksFor('1', ts).map((x) => x.id)).toEqual(['2'])
    expect(shortCommit('abcdef123456')).toBe('abcdef1')
  })
  it('仅终态且含未成功子任务的协同单允许补跑', () => {
    const base = { status: 'failed', finishedAt: 123, subtasks: [t('a', 'done'), t('b', 'failed'), t('c', 'skipped')] } as unknown as OfficeGroup
    expect(groupCanRetryFailed(base)).toBe(true)
    expect(groupCanRetryFailed({ ...base, status: 'running' })).toBe(false)
    expect(groupCanRetryFailed({ ...base, status: 'done', subtasks: [t('a', 'done')] })).toBe(false)
  })
})
