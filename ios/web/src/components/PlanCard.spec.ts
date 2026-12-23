import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount } from '@vue/test-utils'

vi.mock('../lib/state', () => ({ toast: vi.fn() }))
vi.mock('../lib/api', () => ({ apiHeaders: (h: Record<string, string>) => h, withToken: (p: string) => p }))

import PlanCard, { type PlanData } from './PlanCard.vue'

const plan = (steps: string[]): PlanData => ({ conv_id: 'conv-1', goal: '做点事', steps, risk: '低' })

describe('PlanCard 组件交互（手机端）', () => {
  beforeEach(() => vi.unstubAllGlobals())

  it('碎片 steps 封顶 6 步', () => {
    const chars = Array.from({ length: 80 }, (_, i) => String(i % 10))
    const w = mount(PlanCard, { props: { plan: plan(chars) } })
    expect(w.findAll('.pc-steps li').length).toBeLessThanOrEqual(6)
  })

  it('批准：POST + 派发 approved 事件 + emit done', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ json: async () => ({ ok: true }) })
    vi.stubGlobal('fetch', fetchMock)
    const fired: any[] = []
    const onApproved = (e: Event) => fired.push((e as CustomEvent).detail)
    window.addEventListener('aivoice-plan-approved', onApproved)

    const w = mount(PlanCard, { props: { plan: plan(['第一步']) } })
    await w.find('.pc-approve').trigger('click')
    await new Promise((r) => setTimeout(r, 0))

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/api/plan')
    expect(JSON.parse(String(init.body))).toEqual({ conv_id: 'conv-1', action: 'approve' })
    expect(fired).toEqual([{ conv_id: 'conv-1' }])
    expect(w.emitted('done')).toBeTruthy()
    window.removeEventListener('aivoice-plan-approved', onApproved)
  })

  it('拒绝：不发 approved 事件，但 emit done', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ json: async () => ({ ok: true }) }))
    const w = mount(PlanCard, { props: { plan: plan(['第一步']) } })
    await w.find('.pc-reject').trigger('click')
    await new Promise((r) => setTimeout(r, 0))
    expect(w.emitted('done')).toBeTruthy()
  })
})
