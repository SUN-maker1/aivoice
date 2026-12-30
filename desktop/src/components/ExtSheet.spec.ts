import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import ExtSheet from './ExtSheet.vue'
import { saveHookApi } from '../lib/api'

const mocks = vi.hoisted(() => ({
  loadHooks: vi.fn(),
  saveHookApi: vi.fn(async (_p?: Record<string, any>) => ({ ok: true, id: 'hk1' })),
  toggleHookApi: vi.fn(async () => ({ ok: true, enabled: true })),
  deleteHookApi: vi.fn(async () => ({ ok: true })),
  loadCommands: vi.fn(async () => []),
  saveCommandApi: vi.fn(async () => ({ ok: true, id: 'c1' })),
  toggleCommandApi: vi.fn(async () => ({ ok: true, enabled: true })),
  deleteCommandApi: vi.fn(async () => ({ ok: true })),
  toast: vi.fn(),
}))

vi.mock('../lib/api', () => ({
  loadHooks: mocks.loadHooks,
  saveHookApi: mocks.saveHookApi,
  toggleHookApi: mocks.toggleHookApi,
  deleteHookApi: mocks.deleteHookApi,
  loadCommands: mocks.loadCommands,
  saveCommandApi: mocks.saveCommandApi,
  toggleCommandApi: mocks.toggleCommandApi,
  deleteCommandApi: mocks.deleteCommandApi,
}))
vi.mock('../lib/state', () => ({ toast: mocks.toast }))

describe('ExtSheet FileChanged hook form', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.loadHooks.mockResolvedValue([])
    mocks.loadCommands.mockResolvedValue([])
  })

  it('新建 file_changed 钩子显示监听范围并把 paths 解析成数组提交', async () => {
    const w = mount(ExtSheet)
    await flushPromises()
    await w.find('.es-card-head .mini-btn').trigger('click')

    await w.find('select.ui-select').setValue('file_changed')
    const labels = w.findAll('.es-form .es-row label').map((el) => el.text())
    expect(labels).toContain('匹配文件')
    expect(labels).toContain('监听范围（可选）')

    const inputs = w.findAll('.es-form input.ui-input, .es-form input')
    const inputByValPlaceholder = (phPart: string) => inputs.find((i) => String(i.attributes('placeholder') || '').includes(phPart))
    await inputByValPlaceholder('如：')!.setValue('监听 TS 外部改动')
    await w.findAll('.es-form .es-row').find((r) => r.text().includes('命令'))!.find('textarea').setValue('node hook.cjs')
    const matcherInput = w.findAll('.es-form .es-row').find((r) => r.text().includes('匹配文件'))!.find('input')
    await matcherInput.setValue('*.ts')
    const pathsInput = w.findAll('.es-form .es-row').find((r) => r.text().includes('监听范围'))!.find('textarea')
    await pathsInput.setValue('src, config.json\nsrc')

    await w.find('.es-form-actions .mini-btn.primary').trigger('click')
    await flushPromises()

    expect(saveHookApi).toHaveBeenCalledTimes(1)
    const payload = (mocks.saveHookApi.mock.calls[0]?.[0] || {}) as Record<string, any>
    expect(payload.event).toBe('file_changed')
    expect(payload.matcher).toBe('*.ts')
    expect(payload.paths).toEqual(['src', 'config.json'])
    expect('pathsText' in payload).toBe(false)
    w.unmount()
  })

  it('编辑已有 file_changed 钩子回填 paths，切回工具事件时不提交 paths', async () => {
    mocks.loadHooks.mockResolvedValue([{
      id: 'h9', name: '旧监听', event: 'file_changed', matcher: '*.md', command: 'node a.cjs',
      timeout: 10, enabled: true, paths: ['docs', 'README.md'],
    }])
    const w = mount(ExtSheet)
    await flushPromises()
    expect(w.text()).toContain('文件变更')

    await w.findAll('.es-item .mini-btn').find((b) => b.text() === '编辑')!.trigger('click')
    const pathsInput = w.findAll('.es-form .es-row').find((r) => r.text().includes('监听范围'))!.find('textarea')
    expect((pathsInput.element as HTMLTextAreaElement).value).toBe('docs, README.md')

    await w.find('select.ui-select').setValue('pre_tool')
    expect(w.findAll('.es-form .es-row label').map((el) => el.text())).toContain('匹配工具')
    await w.find('.es-form-actions .mini-btn.primary').trigger('click')
    await flushPromises()

    const payload = (mocks.saveHookApi.mock.calls[0]?.[0] || {}) as Record<string, any>
    expect(payload.event).toBe('pre_tool')
    expect('paths' in payload).toBe(false)
    w.unmount()
  })
})
