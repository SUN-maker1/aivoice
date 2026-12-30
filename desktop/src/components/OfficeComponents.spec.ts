import { describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import OfficeCharacterModal from './OfficeCharacterModal.vue'
import OfficeInspector from './OfficeInspector.vue'
import OfficeBoardDrawer from './OfficeBoardDrawer.vue'
import OfficePage from './OfficePage.vue'
import { updateOfficeCharacter } from '../lib/officeApi'
import type { OfficeCharacter, OfficeMeta } from '../lib/officeTypes'

vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => null)

vi.mock('../lib/officeApi', () => ({
  connectOfficeEvents: vi.fn(() => () => {}),
  fetchOfficeState: vi.fn(async () => ({
    ok: true, settings: { teamName: '星河产品工坊', bulletin: '', ambient: true, lighting: 'day', concurrency: 3 },
    characters: [], groups: [], tasks: [], deliverables: [], meetings: [], routines: [], blackboard: [], usageToday: { cost: 0, tokens: 0 },
    counts: { working: 0, needsYou: 0, idle: 0 },
  })),
  fetchOfficeMeta: vi.fn(async () => meta),
  createOfficeFromTemplate: vi.fn(),
  officeDispatch: vi.fn(),
  officeStopAll: vi.fn(),
  previewOfficeDispatch: vi.fn(async () => ({ ok: true, mode: 'direct', label: '定向指派', managerId: 'c1', targetIds: ['c1'], candidates: [], contextPreview: null })),
  updateOfficeCharacter: vi.fn(),
  updateOfficeSettings: vi.fn(),
  createOfficeCharacter: vi.fn(),
  fetchCharacterMessages: vi.fn(async () => []),
  fetchOfficeTask: vi.fn(async () => null),
  fetchOfficeGroup: vi.fn(async () => null),
  officeContextPreview: vi.fn(),
  addOfficeMemory: vi.fn(),
  removeOfficeMemory: vi.fn(),
  clearOfficeHistory: vi.fn(),
  answerOfficeConfirm: vi.fn(),
  answerOfficeChoice: vi.fn(),
  officeAckCard: vi.fn(),
  officeCancelTask: vi.fn(),
  officeRetryTask: vi.fn(),
  officeInjectTask: vi.fn(),
  officeUpdateGroupPlan: vi.fn(),
  officeStartGroup: vi.fn(),
  officeReplanGroup: vi.fn(),
  officeCancelGroup: vi.fn(),
  officeRetryGroupFailed: vi.fn(),
  officeHandoffTask: vi.fn(),
  officeMergeWorktree: vi.fn(),
  officeCleanupWorktree: vi.fn(),
  officeFetchWorktreeDiff: vi.fn(),
  officeCreateMeeting: vi.fn(),
  officeFetchMeeting: vi.fn(),
  officeCancelMeeting: vi.fn(),
  officeMeetingToTasks: vi.fn(),
  createOfficeRoutine: vi.fn(),
  updateOfficeRoutine: vi.fn(),
  deleteOfficeRoutine: vi.fn(),
  runOfficeRoutineNow: vi.fn(),
  officeReviewTask: vi.fn(),
  officeReviewGroup: vi.fn(),
  officeImportCharacters: vi.fn(),
  officeGenerateBriefing: vi.fn(),
  officeApplyTeamPreset: vi.fn(),
  officePostBlackboard: vi.fn(),
  officePinBlackboard: vi.fn(),
  officeDeleteBlackboard: vi.fn(),
  officeUpdateGroupReviewConfig: vi.fn(),
}))

const avatar = { robot: false, hair: 1, outfit: 1, skin: '#f6d2b8', hairColor: '#3b2733', shirt: '#e06d53', accent: '#ffd166', accessory: 0 }

const meta: OfficeMeta = {
  ok: true,
  capabilities: [{ id: 'files_read', label: '文件读取', desc: '读文件', icon: 'folder', tools: ['ws_read_file'] }],
  templates: [],
  tools: [],
  providers: [{ id: 'p1', name: 'Mock', models: ['m1', 'm2'] }],
  models: [{ model: 'm1', providerId: 'p1', providerName: 'Mock', label: 'm1' }],
  defaultModel: 'm1',
  workspaces: [{ id: 'w1', name: '测试工作区', path: 'D:/ws' }],
}

function char(): OfficeCharacter {
  return {
    id: 'c1', name: '林夕', role: '主管', specialty: '统筹', persona: '干练', avatar,
    deskIndex: 0, isManager: true, model: '', providerId: '', thinking: 'medium', lockModel: false,
    temperature: null, contextTurns: 16, contextMaxTokens: 24000,
    contextSources: { persona: true, bulletin: true, history: true, taskPacket: true, memories: true },
    permission: 'auto', capabilities: ['files_read'], customTools: [], wsId: '', maxRounds: 16,
    memoryNotes: [], stats: { done: 2, failed: 0, tokens: 1200, cost: 0.1 }, createdAt: Date.now(), updatedAt: Date.now(),
    runtime: {
      phase: 'idle', activityText: '待命中', taskId: null, groupId: null, model: 'm1',
      contextUsed: 1000, contextWindow: 128000, bubble: '', bubbleKind: '', bubbleUntil: 0, pendingCard: null, updatedAt: Date.now(),
    },
  }
}

describe('Office modal and panels mount cleanly', () => {
  it('character creation modal mounts and switches steps', async () => {
    const w = mount(OfficeCharacterModal, { attachTo: document.body, props: { mode: 'create', meta, existing: [char()] } })
    const text = () => document.body.textContent || ''
    expect(text()).toContain('角色工坊')
    const stepBtns = Array.from(document.body.querySelectorAll<HTMLButtonElement>('.ocm-steps button'))
    for (const b of stepBtns) { b.click(); await w.vm.$nextTick() }
    expect(text()).toContain('创建并入驻工位')
    w.unmount()
    document.querySelectorAll('.ocm-mask').forEach((el) => el.remove())
  })

  it('inspector mounts across all four tabs', async () => {
    const w = mount(OfficeInspector, { props: { character: char(), tasks: [], meta, allCharacters: [char()] } })
    for (const label of ['任务', '大脑', '记忆', '私聊']) {
      const btn = w.findAll('.oi-tabs button').find((b) => b.text().includes(label))
      await btn?.trigger('click')
    }
    expect(w.text()).toContain('大脑')
    w.unmount()
  })

  it('simple 模式右栏不再锁死私聊：点详情（focusTab=tasks）能落到任务详情页', async () => {
    const t = { id: 't1', characterId: 'c1', title: '俄罗斯方块', status: 'done', report: '报告正文' } as any
    const w = mount(OfficeInspector, {
      props: { character: char(), tasks: [t], meta, allCharacters: [char()], simple: true, focusTab: 'tasks', focusSeq: 1 },
    })
    await w.vm.$nextTick()
    expect(w.find('.oi-tabs').exists()).toBe(true)
    expect(w.find('.oi-tabs button.on').text()).toContain('任务')
    expect(w.find('.oi-tasks-pane').exists()).toBe(true)
    const chatBtn = w.findAll('.oi-tabs button').find((b) => b.text().includes('私聊'))
    await chatBtn?.trigger('click')
    expect(w.find('.oi-chat-pane').exists()).toBe(true)
    await w.setProps({ focusTab: 'tasks', focusSeq: 3 })
    expect(w.find('.oi-tasks-pane').exists()).toBe(true)
    w.unmount()
  })

  it('board drawer renders kanban/groups/outbox tabs', async () => {
    const w = mount(OfficeBoardDrawer, {
      props: { open: true, tab: 'tasks', tasks: [], groups: [], characters: [char()], deliverables: [] },
    })
    for (const label of ['协同单', '成果收发台', '任务看板']) {
      const btn = w.findAll('.obd-tabs button').find((b) => b.text().includes(label))
      await btn?.trigger('click')
      await w.setProps({ tab: (btn?.text().includes('协同单') ? 'groups' : btn?.text().includes('成果') ? 'outbox' : 'tasks') as any })
    }
    expect(w.find('.obd-kanban').exists()).toBe(true)
    w.unmount()
  })

  it('OfficePage opens character modal when clicking recruit button', async () => {
    const w = mount(OfficePage, {
      attachTo: document.body,
      global: { stubs: { OfficeScene: { template: '<div class="stub-scene" />' } } },
    })
    await new Promise((r) => setTimeout(r, 30))
    await w.vm.$nextTick()
    await w.find('.of-btn-primary').trigger('click')
    await new Promise((r) => setTimeout(r, 20))
    expect(document.body.querySelector('.ocm-card')).not.toBeNull()
    w.unmount()
    document.querySelectorAll('.ocm-mask').forEach((el) => el.remove())
  })

  it('编辑模式默认落在人森捏脸页，切换部件与改五官后可立即保存', async () => {
    const w = mount(OfficeCharacterModal, { attachTo: document.body, props: { mode: 'edit', initial: char(), meta, existing: [char()] } })
    const text = () => document.body.textContent || ''
    expect(text()).toContain('人森捏脸')
    expect(text()).toContain('立即保存修改')
    expect(text()).toContain('脸型肤色')
    expect(text()).toContain('灵感模板')

    // 切到「眼睛」分类页，选择索引 4 的眼型
    const eyeTab = Array.from(document.body.querySelectorAll<HTMLButtonElement>('.ofm-cat')).find((b) => b.textContent?.trim() === '眼睛')
    eyeTab?.click()
    await w.vm.$nextTick()
    const cards = document.body.querySelectorAll<HTMLButtonElement>('.ofm-pane .ofm-card')
    expect(cards.length).toBe(12)
    cards[4]!.click()
    await w.vm.$nextTick()

    // 子分类往返：发型发色 → 眼睛
    const cats = Array.from(document.body.querySelectorAll<HTMLButtonElement>('.ofm-cat'))
    cats.find((b) => b.textContent?.trim() === '发型发色')?.click()
    await w.vm.$nextTick()
    expect(text()).toContain('3D 发型（20 款官方立体造型）')
    Array.from(document.body.querySelectorAll<HTMLButtonElement>('.ofm-cat')).find((b) => b.textContent?.trim() === '眼睛')?.click()
    await w.vm.$nextTick()

    const saveBtn = Array.from(document.body.querySelectorAll<HTMLButtonElement>('.ocm-foot button')).find((b) => b.textContent?.includes('立即保存修改'))
    saveBtn?.click()
    await new Promise((r) => setTimeout(r, 20))
    expect(updateOfficeCharacter).toHaveBeenCalled()
    const payload = (vi.mocked(updateOfficeCharacter).mock.calls.at(-1)?.[1] || {}) as Partial<OfficeCharacter>
    expect(payload.avatar?.eyes).toBe(4)

    w.unmount()
    document.querySelectorAll('.ocm-mask').forEach((el) => el.remove())
  })
})
