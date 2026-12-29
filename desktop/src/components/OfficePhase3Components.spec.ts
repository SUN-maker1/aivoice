import { describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import OfficeRoutinesPanel from './OfficeRoutinesPanel.vue'
import OfficeBoardDrawer from './OfficeBoardDrawer.vue'
import OfficeBlackboardPanel from './OfficeBlackboardPanel.vue'
import OfficeInspector from './OfficeInspector.vue'
import type { OfficeCharacter, OfficeRoutine, OfficeTask } from '../lib/officeTypes'

vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => null)

vi.mock('../lib/officeApi', () => ({
  connectOfficeEvents: vi.fn(() => () => {}),
  fetchOfficeState: vi.fn(async () => ({})),
  fetchOfficeMeta: vi.fn(),
  fetchOfficeGroup: vi.fn(async () => null),
  fetchOfficeTask: vi.fn(async () => null),
  fetchCharacterMessages: vi.fn(async () => []),
  createOfficeRoutine: vi.fn(),
  updateOfficeRoutine: vi.fn(),
  deleteOfficeRoutine: vi.fn(),
  runOfficeRoutineNow: vi.fn(),
  updateOfficeSettings: vi.fn(async (p) => ({ ...p })),
  officePostBlackboard: vi.fn(async (p) => ({ id: 'bd_new', pinned: false, ts: Date.now(), authorName: '你（老板）', authorCharId: '', taskId: '', ...p })),
  officePinBlackboard: vi.fn(),
  officeDeleteBlackboard: vi.fn(),
  officeReviewGroup: vi.fn(),
  officeReviewTask: vi.fn(),
  officeUpdateGroupPlan: vi.fn(),
  officeStartGroup: vi.fn(),
  officeReplanGroup: vi.fn(),
  officeCancelGroup: vi.fn(),
  officeCancelTask: vi.fn(),
  officeRetryTask: vi.fn(),
  officeInjectTask: vi.fn(),
  officeRetryGroupFailed: vi.fn(),
  officeHandoffTask: vi.fn(),
  officeMergeWorktree: vi.fn(),
  officeCleanupWorktree: vi.fn(),
  officeFetchWorktreeDiff: vi.fn(),
  officeDispatch: vi.fn(),
  officeContextPreview: vi.fn(),
  officeAckCard: vi.fn(),
  answerOfficeConfirm: vi.fn(),
  answerOfficeChoice: vi.fn(),
  addOfficeMemory: vi.fn(),
  removeOfficeMemory: vi.fn(),
  clearOfficeHistory: vi.fn(),
  updateOfficeCharacter: vi.fn(),
}))

const avatar = { robot: false, hair: 1, outfit: 1, skin: '#f6d2b8', hairColor: '#3b2733', shirt: '#e06d53', accent: '#ffd166', accessory: 0 }
const ch: OfficeCharacter = {
  id: 'c1', name: '林夕', role: '主管', specialty: '统筹', persona: '', avatar, deskIndex: 0, isManager: true, model: 'm1', providerId: '',
  thinking: 'medium', lockModel: false, temperature: null, contextTurns: 10, contextMaxTokens: 20000,
  contextSources: { persona: true, bulletin: true, history: true, taskPacket: true, memories: true },
  permission: 'auto', capabilities: [], customTools: [], wsId: '', maxRounds: 10, memoryNotes: [],
  department: '管理部', stats: { done: 6, failed: 0, tokens: 100, cost: 1 },
  achievements: { level: 2, title: '团队骨干', color: '#4db6a3', nextTitle: '资深专家', nextAt: 15, prevMin: 5, trophies: [{ id: 'first', label: '首秀告捷', desc: '完成首单', color: '#5b8def', icon: 'star' }] },
  runtime: { phase: 'idle', activityText: '待命中', taskId: null, groupId: null, model: 'm1', contextUsed: 0, contextWindow: 128000, bubble: '', bubbleKind: '', bubbleUntil: 0, pendingCard: null, updatedAt: 1 },
} as OfficeCharacter

const meta = { ok: true, capabilities: [], templates: [], tools: [], providers: [], models: [], defaultModel: 'm1', workspaces: [] }

const routine: OfficeRoutine = {
  id: 'r1', name: '整点巡检', prompt: '检查代码仓库状态并汇报', mode: 'direct', targetIds: ['c1'], wsId: '',
  scheduleType: 'interval', intervalMinutes: 30, dailyTime: '09:00', enabled: true, useWorktree: false, confirmPlan: false,
  lastRunAt: Date.now() - 1000, nextRunAt: Date.now() + 90_000, runCount: 4, successCount: 4, failCount: 0, consecutiveErrors: 0,
  lastStatus: 'done', lastMessage: '巡检一切正常', lastTaskId: 't-last', lastGroupId: '', createdAt: 1, updatedAt: 1,
}

describe('Phase 3 组件挂载测试', () => {
  it('排班面板渲染卡片、倒计时、启停开关与新建表单', async () => {
    const w = mount(OfficeRoutinesPanel, { props: { routines: [routine], characters: [ch], workspaces: [], routinesEnabled: true } })
    expect(w.text()).toContain('整点巡检')
    expect(w.text()).toContain('每 30 分钟')
    expect(w.text()).toContain('上次正常完成')
    const sw = w.find('.orp-switch')
    expect(sw.attributes('aria-checked')).toBe('true')
    await w.find('.orp-new').trigger('click')
    expect(w.text()).toContain('新建排班值班')
    expect(w.text()).toContain('按间隔循环')
    w.unmount()
  })

  it('BoardDrawer 支持排班 Tab 并渲染排班面板', () => {
    const w = mount(OfficeBoardDrawer, {
      props: { open: true, tab: 'routines', tasks: [], groups: [], characters: [ch], deliverables: [], routines: [routine] },
    })
    expect(w.find('.orp-wrap').exists()).toBe(true)
    expect(w.text()).toContain('自动排班总开关')
    w.unmount()
  })

  it('Inspector 展示等级徽章、部门/返工标识与验收返工入口及荣誉卡', async () => {
    const task: OfficeTask = {
      id: 't1', characterId: 'c1', title: '视觉规范报告', status: 'done', report: '已交付', steps: [], deliverables: [], files: [],
      reworkCount: 1, reviewStatus: 'rejected', lastFeedback: '请补充色值', reviews: [{ ts: 1, reviewer: '用户', approved: false, feedback: '请补充色值' }],
      dependsOn: [], mode: 'direct', groupId: '', phase: 'done', error: '', usage: null, model: 'm1', thinking: 'low', wsId: '',
      attempt: 2, createdAt: 1, startedAt: 1, finishedAt: 2, updatedAt: 2,
    } as unknown as OfficeTask
    const w = mount(OfficeInspector, { props: { character: ch, tasks: [task], meta: meta as any, allCharacters: [ch], focusTab: 'tasks', focusSeq: 1 } })
    await w.vm.$nextTick()
    expect(w.find('.oi-lv').text()).toContain('Lv.2')
    const tasksBtn = w.findAll('.oi-tabs button').find((b) => b.text().includes('任务'))
    await tasksBtn?.trigger('click')
    expect(w.find('.oi-review-panel').exists()).toBe(true)
    expect(w.text()).toContain('第 1 次返工')
    await w.findAll('.oi-tabs button').find((b) => b.text().includes('记忆'))?.trigger('click')
    expect(w.find('.oi-honor-card').exists()).toBe(true)
    expect(w.text()).toContain('首秀告捷')
    w.unmount()
  })

  it('BlackboardPanel renders hero, entries and publishes via form', async () => {
    const items = [{ id: 'b1', kind: '约定', text: '所有接口统一 camelCase', pinned: true, authorCharId: '', authorName: '你（老板）', taskId: '', ts: Date.now() }]
    const w = mount(OfficeBlackboardPanel, { props: { items, characters: [ch], autoReview: true } })
    expect(w.text()).toContain('团队共享大脑')
    expect(w.text()).toContain('所有接口统一 camelCase')
    expect(w.find('.obb-switch').attributes('aria-checked')).toBe('true')
    await w.find('textarea').setValue('新约定：主色统一深蓝')
    const btns = w.findAll('button').filter((b) => b.text().includes('发布并同步全脑'))
    await btns[0]?.trigger('click')
    await new Promise((r) => setTimeout(r, 20))
    w.unmount()
  })

  it('BoardDrawer renders brain tab panel', () => {
    const w = mount(OfficeBoardDrawer, {
      props: { open: true, tab: 'brain', tasks: [], groups: [], characters: [ch], deliverables: [], blackboard: [{ id: 'b1', kind: '共识', text: '共识A', pinned: false, authorCharId: '', authorName: '老板', taskId: '', ts: 1 }] },
    })
    expect(w.find('.obb-wrap').exists()).toBe(true)
    expect(w.text()).toContain('共识A')
    w.unmount()
  })
})
