import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { setLang } from '../lib/i18n'

const mocks = vi.hoisted(() => ({ toast: vi.fn(), closeBotPage: vi.fn() }))
vi.mock('../lib/state', () => ({ state: { workspaces: [{ id: 'w1', name: 'demo', path: 'D:/demo' }] }, toast: mocks.toast }))
vi.mock('../lib/api', () => ({ apiHeaders: () => ({}) }))
vi.mock('../lib/shell', () => ({ closeBotPage: mocks.closeBotPage }))

import BotPage from './BotPage.vue'

const statusBase = {
  ok: true,
  enabled: false,
  mode: 'ws',
  running: false,
  sdk_loaded: false,
  last_error: '',
  sessions: 0,
  busy: 0,
  pending_choices: 0,
  setup_hint: '',
}

let calls: { url: string; init?: RequestInit }[] = []
let statusReply: any = statusBase

function installFetch() {
  globalThis.fetch = vi.fn(async (url: any, init?: RequestInit) => {
    const u = String(url)
    calls.push({ url: u, init })
    if (u.includes('/api/feishu-bot/status')) return new Response(JSON.stringify(statusReply), { status: 200 })
    if (u.includes('/api/feishu-bot/config')) {
      return new Response(JSON.stringify({ ok: true, enabled: true, mode: 'ws', running: true, last_error: '' }), { status: 200 })
    }
    if (u === '/api/config') {
      return new Response(
        JSON.stringify({ feishu_bot: { enabled: false, mode: 'ws', app_id: 'cli_saved', has_secret: true, max_reply_chars: 3000 } }),
        { status: 200 },
      )
    }
    return new Response('{}', { status: 404 })
  }) as any
}

describe('BotPage 飞书 BOT 整页', () => {
  beforeEach(() => {
    setLang('zh')
    calls = []
    statusReply = statusBase
    mocks.toast.mockClear()
    installFetch()
  })

  it('读取已保存配置并回显，密钥只显示占位不回显明文', async () => {
    const w = mount(BotPage)
    await flushPromises()
    const inputs = w.findAll('input')
    const appId = inputs.find((i) => i.attributes('placeholder') === 'cli_xxxxxxxxxxxx')
    expect(appId?.element).toBeTruthy()
    expect((appId!.element as HTMLInputElement).value).toBe('cli_saved')
    const secret = inputs.find((i) => i.attributes('type') === 'password')
    expect((secret!.element as HTMLInputElement).value).toBe('')
    expect(secret!.attributes('placeholder')).toBe('已保存，留空不修改')
    expect(w.text()).toContain('未启用')
    expect(w.text()).toContain('飞书开放平台接入步骤')
    w.unmount()
  })

  it('打开开关保存：POST 只提交 feishu_bot 配置，留空的 App Secret 不下发（服务端保留旧值）', async () => {
    const w = mount(BotPage)
    await flushPromises()
    // 第一个开关是「启用飞书 BOT」
    await w.find('.ui-switch').trigger('click')
    const saveBtn = w.find('.bp-save')
    expect(saveBtn.exists()).toBe(true)
    await saveBtn.trigger('click')
    await flushPromises()
    const post = calls.find((c) => c.url === '/api/feishu-bot/config' && c.init?.method === 'POST')
    expect(post).toBeTruthy()
    const body = JSON.parse(String(post!.init!.body))
    expect(body.enabled).toBe(true)
    expect(body.app_id).toBe('cli_saved')
    expect(body.mode).toBe('ws')
    expect('app_secret' in body).toBe(false)
    expect(mocks.toast).toHaveBeenCalledWith('已保存，BOT 已启动')
    w.unmount()
  })

  it('启用但缺 App ID 时不发请求并提示', async () => {
    globalThis.fetch = vi.fn(async (url: any) => {
      const u = String(url)
      if (u.includes('/api/feishu-bot/status')) return new Response(JSON.stringify(statusBase), { status: 200 })
      if (u === '/api/config') return new Response(JSON.stringify({ feishu_bot: {} }), { status: 200 })
      return new Response('{}', { status: 404 })
    }) as any
    const w = mount(BotPage)
    await flushPromises()
    await w.find('.ui-switch').trigger('click')
    await w.find('.bp-save').trigger('click')
    await flushPromises()
    expect(calls.some((c) => c.url === '/api/feishu-bot/config')).toBe(false)
    expect(mocks.toast).toHaveBeenCalledWith('请先填写 App ID')
    w.unmount()
  })
})
