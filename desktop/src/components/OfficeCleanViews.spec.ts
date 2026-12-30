import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import fs from 'node:fs'
import path from 'node:path'
import OfficeTasksView from './OfficeTasksView.vue'
import OfficeDeliverablesView from './OfficeDeliverablesView.vue'
import { plainSummaryLine } from '../lib/officeResultView'
import type { DeliverableCard, OfficeCharacter, OfficeGroup, OfficeTask } from '../lib/officeTypes'

const avatar = { robot: false, hair: 1, outfit: 1, skin: '#f6d2b8', hairColor: '#3b2733', shirt: '#e06d53', accent: '#ffd166', accessory: 0 }
const char: OfficeCharacter = {
  id: 'c1', name: '苏禾', role: '前端', specialty: '', persona: '', avatar,
  deskIndex: 0, isManager: false, model: 'm1', providerId: '', thinking: 'low', lockModel: false,
  temperature: null, contextTurns: 10, contextMaxTokens: 20000,
  contextSources: { persona: true, bulletin: true, history: true, taskPacket: true, memories: true },
  permission: 'auto', capabilities: [], customTools: [], wsId: '', maxRounds: 16,
  memoryNotes: [], stats: { done: 0, failed: 0, tokens: 0, cost: 0 }, createdAt: Date.now(), updatedAt: Date.now(),
  runtime: {
    phase: 'idle', activityText: '待命中', taskId: null, groupId: null, model: 'm1',
    contextUsed: 0, contextWindow: 100000, bubble: '', bubbleKind: '', bubbleUntil: 0, pendingCard: null, updatedAt: Date.now(),
  },
}

function mkTask(id: string, status: OfficeTask['status'], title: string, report: string, groupId = ''): OfficeTask {
  return {
    id, characterId: 'c1', title, status, report, groupId,
    steps: [{ ts: 1, name: 'ws_write_file', text: '已写入 index.html', done: true, ok: true }],
    deliverables: [{ name: 'index.html', kind: 'html', index: 0, path: 'index.html' }],
    createdAt: 1000, startedAt: 1000, updatedAt: 2000,
  } as unknown as OfficeTask
}

describe('干净三视图与纯文本摘要', () => {
  it('plainSummaryLine 剥掉 ## 标题与 ** 加粗、反引号与表格竖线', () => {
    const s = plainSummaryLine('## 结论 **先给结论**：已写入 `games/tetris/index.html` | 大小 |', 80)
    expect(s).not.toContain('#')
    expect(s).not.toContain('*')
    expect(s).not.toContain('`')
    expect(s).toContain('先给结论')
    expect(s).toContain('games/tetris/index.html')
  })

  it('OfficeTasksView：行内摘要无 Markdown 原始符号、异常筛选生效、单条删除二次确认、协同单展开子任务', async () => {
    const tasks = [
      mkTask('t1', 'done', '俄罗斯方块游戏', '## 结论 **写好了** `index.html`', 'g1'),
      mkTask('t2', 'failed', '失败的渲染图', '## 状态 hold'),
    ]
    const groups = [{ id: 'g1', title: '协同做方块', status: 'done', taskIds: ['t1'], updatedAt: 2000 } as unknown as OfficeGroup]
    const w = mount(OfficeTasksView, { props: { tasks, groups, characters: [char] } })
    const rowText = w.find('.otv-row').text()
    expect(rowText).not.toContain('##')
    expect(rowText).not.toContain('**')

    const filters = w.findAll('.otv-filters button')
    await filters.find((b) => b.text().includes('异常'))!.trigger('click')
    expect(w.findAll('.otv-row').length).toBe(1)
    expect(w.findAll('.otv-row')[0]!.text()).toContain('失败的渲染图')

    const del = w.find('.otv-act.del')
    await del.trigger('click')
    expect(w.emitted('deleteTask')).toBeFalsy()
    await w.find('.otv-act.del').trigger('click')
    expect(w.emitted('deleteTask')?.[0]).toEqual(['t2'])

    await w.findAll('.otv-filters button').find((b) => b.text().includes('协同单'))!.trigger('click')
    expect(w.find('.otv-grp-card').exists()).toBe(true)
    expect(w.find('.otv-sub-list').exists()).toBe(false)
    await w.find('.otv-grp-top').trigger('click')
    expect(w.find('.otv-sub-row').exists()).toBe(true)
    w.unmount()
  })

  it('OfficeDeliverablesView：筛选网页 HTML、卡片摘要为干净纯文本、点预览回传正确 deliverable index', async () => {
    const deliverables: DeliverableCard[] = [{
      taskId: 't1', groupId: '', title: '制作方块', characterId: 'c1', finishedAt: 2000,
      report: '## 交付 **完成**',
      items: [
        { name: '任务汇报.md', kind: 'report', index: 0 },
        { name: 'games/tetris/index.html', kind: 'html', index: 1, path: 'games/tetris/index.html' },
      ],
    }]
    const w = mount(OfficeDeliverablesView, { props: { deliverables, characters: [char] } })
    expect(w.findAll('.odv-card').length).toBe(2)
    expect(w.find('.odv-sum').text()).not.toContain('**')
    await w.findAll('.odv-filters button').find((b) => b.text().includes('网页 HTML'))!.trigger('click')
    expect(w.findAll('.odv-card').length).toBe(1)
    expect(w.find('.odv-name').text()).toBe('games/tetris/index.html')
    await w.find('.odv-btn.primary').trigger('click')
    expect(w.emitted('openDeliverable')?.[0]).toEqual([{ taskId: 't1', index: 1, name: 'games/tetris/index.html' }])
    w.unmount()
  })

  it('结构守卫：主视图三视图互斥切换、3D 用 v-show 隐藏，主视口内绝不嵌套 OfficeBoardDrawer', () => {
    const file = path.resolve(__dirname, 'OfficePage.vue')
    const src = fs.readFileSync(file, 'utf8')
    expect(src).toContain(`v-show="topView === 'office'"`)
    const mStart = src.indexOf('class="of-main-view"')
    const mEnd = src.indexOf('<OfficeMemberStrip', mStart)
    const mainSlice = src.slice(mStart, mEnd)
    expect(mStart).toBeGreaterThan(-1)
    expect(mainSlice).toContain('<OfficeTasksView')
    expect(mainSlice).toContain('<OfficeDeliverablesView')
    expect(mainSlice).not.toContain('<OfficeBoardDrawer')
    expect(src).toContain('of-admin-modal-mask')
  })
})
