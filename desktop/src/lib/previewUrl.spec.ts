import { describe, it, expect, beforeEach } from 'vitest'
import { previewUrl } from './api'
import { state } from './state'

describe('previewUrl', () => {
  beforeEach(() => {
    state.accessToken = 'master-secret-token'
    state.workspaces = [
      { id: 'ws123', name: 'demo', path: 'D:/demo', ts: 1, n: 0, preview_ticket: 'a'.repeat(32) },
    ] as any
  })

  it('优先使用工作区预览票据而不是主口令', () => {
    expect(previewUrl('/api/preview/ws123/index.html')).toBe(`/api/preview/${'a'.repeat(32)}/ws123/index.html`)
  })

  it('重复调用幂等，不会把口令/票据重复嵌套进路径', () => {
    const once = previewUrl('/api/preview/ws123/sub/page.html')
    const twice = previewUrl(once)
    expect(twice).toBe(once)
  })

  it('票据工作区信息未加载时回退主口令路径', () => {
    state.workspaces = []
    expect(previewUrl('/api/preview/ws123/index.html')).toBe(`/api/preview/master-secret-token/ws123/index.html`)
  })

  it('外部 http(s) 地址原样返回', () => {
    expect(previewUrl('http://localhost:5173/a')).toBe('http://localhost:5173/a')
  })
})
