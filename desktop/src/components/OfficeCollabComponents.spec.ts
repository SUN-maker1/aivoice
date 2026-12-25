import { describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import OfficeMeetingModal from './OfficeMeetingModal.vue'
import OfficeMeetingPanel from './OfficeMeetingPanel.vue'
import OfficeWorktreeCard from './OfficeWorktreeCard.vue'
import OfficeHandoffBar from './OfficeHandoffBar.vue'
import type { OfficeCharacter, OfficeMeeting, OfficeTask } from '../lib/officeTypes'

vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => null)

vi.mock('../lib/officeApi', () => ({
  officeCreateMeeting: vi.fn(),
  officeCancelMeeting: vi.fn(),
  officeMeetingToTasks: vi.fn(),
  officeMergeWorktree: vi.fn(),
  officeCleanupWorktree: vi.fn(),
  officeFetchWorktreeDiff: vi.fn(),
  officeHandoffTask: vi.fn(),
}))

const avatar = { robot: false, hair: 1, outfit: 1, skin: '#f6d2b8', hairColor: '#3b2733', shirt: '#e06d53', accent: '#ffd166', accessory: 0 }
const mkChar = (id: string, name: string, role = '工程师'): OfficeCharacter => ({
  id, name, role, specialty: '', persona: '', avatar, deskIndex: 0, isManager: false, model: 'm1', providerId: '',
  thinking: 'low', lockModel: false, temperature: null, contextTurns: 10, contextMaxTokens: 20000,
  contextSources: { persona: true, bulletin: true, history: true, taskPacket: true, memories: true },
  permission: 'auto', capabilities: [], customTools: [], wsId: '', maxRounds: 10, memoryNotes: [],
  stats: { done: 0, failed: 0, tokens: 0, cost: 0 },
  runtime: { phase: 'idle', activityText: '', taskId: null, groupId: null, model: 'm1', contextUsed: 0, contextWindow: 128000, bubble: '', bubbleKind: '', bubbleUntil: 0, pendingCard: null, updatedAt: 1 },
} as OfficeCharacter)

describe('Phase 2 Office collaboration components', () => {
  it('meeting modal renders budget math and participant selection', async () => {
    const chars = [mkChar('a', '林夕'), mkChar('b', '唐棠'), mkChar('c', '苏黎')]
    const w = mount(OfficeMeetingModal, { attachTo: document.body, props: { open: true, characters: chars, defaultHostId: 'a' } })
    await w.vm.$nextTick()
    const txt = document.body.textContent || ''
    expect(txt).toContain('发起圆桌会议')
    expect(txt).toContain('7 次模型调用')
    w.unmount()
    document.querySelectorAll('.omm-mask').forEach((el) => el.remove())
  })

  it('meeting panel renders turns and action items after finish', () => {
    const chars = [mkChar('a', '林夕'), mkChar('b', '唐棠')]
    const m: OfficeMeeting = {
      id: 'mt1', topic: '发布评审', hostId: 'a', participantIds: ['a', 'b'], rounds: 1, maxCalls: 3, callsUsed: 3,
      status: 'done', currentRound: 1, opening: '欢迎大家', turns: [{ characterId: 'b', round: 1, text: '建议先小范围灰度', ts: 1 }],
      summary: '一致同意灰度发布', conclusions: ['先灰度 10%'], actionItems: [{ title: '出灰度脚本', prompt: '写脚本', assigneeId: 'b', dependsOn: [] }],
      usageTotal: { prompt: 100, completion: 60, cost: 0.002 }, createdAt: 1, updatedAt: 2,
    }
    const w = mount(OfficeMeetingPanel, { props: { meeting: m, characters: chars } })
    expect(w.text()).toContain('建议先小范围灰度')
    expect(w.text()).toContain('一致同意灰度发布')
    expect(w.text()).toContain('转成待审协同单')
    w.unmount()
  })

  it('worktree card shows branch and merge action', () => {
    const w = mount(OfficeWorktreeCard, {
      props: { taskId: 't1', worktree: { wsId: 'w1', path: '/tmp/wt1', branch: 'office/t1', baseCommit: 'abc123456', headCommit: 'def123456', hasChanges: true, filesChanged: ['src/a.ts'], merged: false, cleaned: false } },
    })
    expect(w.text()).toContain('office/t1')
    expect(w.text()).toContain('src/a.ts')
    expect(w.text()).toContain('合并回主工作区')
    w.unmount()
  })

  it('handoff bar renders upstream/downstream links and form', async () => {
    const t = (id: string, deps: string[] = []) => ({ id, title: '任务' + id, characterId: 'a', status: 'done', dependsOn: deps } as unknown as OfficeTask)
    const tasks = [t('t1'), t('t2', ['t1']), t('t3', ['t2'])]
    const w = mount(OfficeHandoffBar, { props: { task: tasks[1]!, tasks, characters: [mkChar('a', '林夕'), mkChar('b', '唐棠')] } })
    expect(w.text()).toContain('上游成果')
    expect(w.text()).toContain('下游接力')
    const btns = w.findAll('button')
    const trig = btns.find((b) => b.text().includes('交给同事继续'))
    await trig?.trigger('click')
    expect(w.text()).toContain('上游完整汇报与产出会自动注入')
    w.unmount()
  })
})
