import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount } from '@vue/test-utils'

vi.mock('../lib/state', () => ({ toast: vi.fn(), liveFor: () => null }))
vi.mock('../lib/api', () => ({ apiHeaders: (h: Record<string, string>) => h, withToken: (p: string) => p }))
vi.mock('../lib/i18n', () => ({ t: (k: string) => k }))

import PlanCard, { type PlanData } from './PlanCard.vue'

const plan = (steps: string[]): PlanData => ({ conv_id: 'conv-1', goal: '做点事', steps, risk: '低' })

describe('PlanCard 组件交互', () => {
  beforeEach(() => vi.unstubAllGlobals())

  it('流式碎片 steps 不会把卡片撑满屏（封顶 6 步）', () => {
    const chars = Array.from({ length: 80 }, (_, i) => String(i % 10))
    const w = mount(PlanCard, { props: { plan: plan(chars) }, global: { stubs: { Icon: true } } })
    expect(w.findAll('.pc-steps li').length).toBeLessThanOrEqual(6)
    expect(w.find('.pc-goal').text()).toBe('做点事')
  })

  it('点批准会 POST /api/plan 并 emit approved', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ json: async () => ({ ok: true }) })
    vi.stubGlobal('fetch', fetchMock)
    const w = mount(PlanCard, { props: { plan: plan(['第一步', '第二步']) }, global: { stubs: { Icon: true } } })

    await w.find('.pc-approve').trigger('click')
    await new Promise((r) => setTimeout(r, 0))

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/api/plan')
    expect(JSON.parse(String(init.body))).toEqual({ conv_id: 'conv-1', action: 'approve' })
    expect(w.emitted('approved')).toBeTruthy()
  })

  it('接口返回失败时不 emit approved', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ json: async () => ({ ok: false, error: '过期' }) }))
    const w = mount(PlanCard, { props: { plan: plan(['第一步']) }, global: { stubs: { Icon: true } } })
    await w.find('.pc-approve').trigger('click')
    await new Promise((r) => setTimeout(r, 0))
    expect(w.emitted('approved')).toBeFalsy()
  })
})
