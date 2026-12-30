import { describe, expect, it, vi, beforeEach } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import OfficeMemberStrip from './OfficeMemberStrip.vue'
import OfficeTaskDrawer from './OfficeTaskDrawer.vue'
import OfficeBoardDrawer from './OfficeBoardDrawer.vue'
import type { OfficeCharacter, OfficeTask } from '../lib/officeTypes'

const deleteTaskMock = vi.hoisted(() => vi.fn(async () => ({ ok: true })))

const resultPayload = {
  ok: true,
  wsId: 'ws1',
  items: [
    { key: 'r0', name: 'games/tetris/index.html', kind: 'html', source: 'deliverable', index: 1, relPath: 'games/tetris/index.html' },
    { key: 'r1', name: '任务汇报.md', kind: 'report', source: 'deliverable', index: 0, relPath: '' },
  ],
}

vi.mock('../lib/officeApi', async (importOriginal) => ({
  ...(await importOriginal() as Record<string, unknown>),
  fetchOfficeTask: vi.fn(async (id: string) => makeTask('done', { id, report: '已完成汇报' })),
  fetchOfficeTaskResult: vi.fn(async () => resultPayload),
  fetchCharacterMessages: vi.fn(async () => []),
  fetchOfficeGroup: vi.fn(async () => null),
  officeCancelTask: vi.fn(async () => ({ ok: true })),
  officeRetryTask: vi.fn(async (id: string) => makeTask('queued', { id })),
  officeDeleteTask: deleteTaskMock,
  revealOfficePath: vi.fn(async () => ({ ok: true })),
}))

vi.mock('../lib/api', async (importOriginal) => {
  const orig: any = await importOriginal()
  return { ...orig, previewUrl: (u: string) => u }
})

const avatar = { robot: false, hair: 1, outfit: 1, skin: '#f6d2b8', hairColor: '#3b2733', shirt: '#e06d53', accent: '#ffd166', accessory: 0 }

function makeChar(id: string, patch: Partial<OfficeCharacter> = {}): OfficeCharacter {
  return {
    id, name: id === 'c1' ? '苏禾' : '林夕', role: id === 'c1' ? '前端与原型' : '主管', specialty: '', persona: '', avatar,
    deskIndex: 0, isManager: id !== 'c1', model: 'm1', providerId: '', thinking: 'low', lockModel: false,
    temperature: null, contextTurns: 16, contextMaxTokens: 24000,
    contextSources: { persona: true, bulletin: true, history: true, taskPacket: true, memories: true },
    permission: 'auto', capabilities: ['files_read', 'files_write'], customTools: [], wsId: 'ws1', maxRounds: 16,
    memoryNotes: [], stats: { done: 0, failed: 0, tokens: 0, cost: 0 }, createdAt: Date.now(), updatedAt: Date.now(),
    runtime: {
      phase: 'idle', activityText: '待命中', taskId: null, groupId: null, model: 'm1',
      contextUsed: 100, contextWindow: 128000, bubble: '', bubbleKind: '', bubbleUntil: 0, pendingCard: null, updatedAt: Date.now(),
    },
    ...patch,
  } as OfficeCharacter
}

function makeTask(status: OfficeTask['status'], patch: Partial<OfficeTask> = {}): OfficeTask {
  return {
    id: 't1', characterId: 'c1', title: '俄罗斯方块游戏', prompt: '做游戏', status,
    phase: status === 'running' ? 'writing' : 'done',
    steps: [
      { ts: Date.now() - 2000, name: 'ws_write_file', text: '已写入 games/tetris/index.html', done: true, ok: true },
      { ts: Date.now() - 1000, name: 'ws_run_command', text: '运行 node 测试', done: status !== 'running' },
    ],
    report: '## 交付\n写好了游戏', files: ['games/tetris/index.html'],
    deliverables: [{ name: 'games/tetris/index.html', kind: 'html', index: 1, size: 100, path: 'games/tetris/index.html' }],
    createdAt: Date.now() - 60_000, startedAt: Date.now() - 60_000, updatedAt: Date.now(),
    ...patch,
  } as unknown as OfficeTask
}

describe('办公室单屏驾驶舱组件', () => {
  beforeEach(() => { localStorage.clear(); deleteTaskMock.mockClear() })

  it('成员进度带：展示实时动作/步数，待批按钮快捷批准且不触发卡片选中冒泡', async () => {
    const c1 = makeChar('c1', {
      runtime: {
        ...makeChar('c1').runtime!,
        pendingCard: { id: 'p1', kind: 'confirm', card: { path: 'a.js' } } as any,
      },
    })
    const running = makeTask('running', { phase: 'waiting_human' })
    const w = mount(OfficeMemberStrip, { props: { characters: [c1], tasks: [running] } })
    expect(w.text()).toContain('苏禾')
    expect(w.text()).toContain('俄罗斯方块游戏')
    expect(w.text()).toContain('待你批准')
    await w.find('.oms-c3.att .ok').trigger('click')
    expect(w.emitted('quickAnswer')?.[0]).toEqual([c1, true])
    expect(w.emitted('select')).toBeFalsy()
    await w.find('.oms-card').trigger('click')
    expect(w.emitted('select')?.[0]).toEqual(['c1', 't1'])
    w.unmount()
  })

  it('任务详情抽屉：零文本输入框、HTML 走 preview URL iframe、刷新按钮重挂载预览、镜头聚焦不关抽屉', async () => {
    const t = makeTask('done')
    const w = mount(OfficeTaskDrawer, { props: { character: makeChar('c1'), tasks: [t], taskId: 't1' } })
    await flushPromises()
    expect(w.text()).toContain('已写入 games/tetris/index.html')
    expect(w.findAll('input, textarea').length).toBe(0)
    const iframe = w.find('iframe.otd-frame')
    expect(iframe.exists()).toBe(true)
    expect(iframe.attributes('src')).toBe('/api/preview/ws1/games/tetris/index.html')
    expect(iframe.attributes('srcdoc')).toBeUndefined()
    await w.find('.otd-pv-btn').trigger('click')
    expect(w.find('iframe.otd-frame').exists()).toBe(true)
    const footBtns = w.findAll('.otd-foot button')
    await footBtns[0]!.trigger('click')
    expect(w.emitted('focusChar')?.[0]).toEqual(['c1'])
    expect(w.emitted('close')).toBeFalsy()
    await footBtns[1]!.trigger('click')
    expect(w.emitted('targetComposer')?.[0]).toEqual(['c1'])
    w.unmount()
  })

  it('自定义任务下拉替代原生 select：同名任务按时间区分、单条删除二次确认、一键清理已结束', async () => {
    const base = Date.now() - 3600_000
    const t1 = makeTask('done', { id: 'old1', createdAt: base })
    const t2 = makeTask('done', { id: 'old2', createdAt: base + 600_000 })
    const w = mount(OfficeTaskDrawer, { props: { character: makeChar('c1'), tasks: [t1, t2], taskId: 'old1' } })
    await flushPromises()
    expect(w.find('select').exists()).toBe(false)
    await w.find('.otd-tk-btn').trigger('click')
    expect(w.find('.otd-tk-drop').exists()).toBe(true)
    const items = w.findAll('.otd-tk-item')
    expect(items.length).toBe(2)
    const delBtns = w.findAll('.otd-tk-del')
    await delBtns[0]!.trigger('click')
    expect(w.emitted('deleteTask')).toBeFalsy()
    await w.findAll('.otd-tk-del')[0]!.trigger('click')
    expect(w.emitted('deleteTask')?.[0]).toEqual([t1.id])
    await w.find('.otd-tk-foot button').trigger('click')
    expect(w.emitted('clearEnded')).toBeTruthy()
    w.unmount()
  })

  it('内嵌任务看板：隐藏重复内层 tab 条、点卡片走统一详情抽屉事件、卡片可删除且等宽 CSS 不被撑爆', async () => {
    const t = makeTask('done', { id: 'task-k' })
    const w = mount(OfficeBoardDrawer, {
      props: {
        open: true, tab: 'tasks', tasks: [t], groups: [], characters: [makeChar('c1')], deliverables: [], embedded: true,
      },
    })
    await flushPromises()
    expect(w.find('.obd-tabs').exists()).toBe(false)
    const card = w.find('.obd-tcard')
    expect(card.exists()).toBe(true)
    await card.trigger('click')
    expect(w.emitted('openTask')?.[0]?.[0]?.id).toBe('task-k')
    await w.find('.obd-tc-del').trigger('click')
    expect(deleteTaskMock).not.toHaveBeenCalled()
    await w.find('.obd-tc-del').trigger('click')
    expect(deleteTaskMock).toHaveBeenCalledTimes(1)
    expect(deleteTaskMock.mock.calls[0]).toEqual(['task-k'])
    w.unmount()
  })
})
