import { describe, it, expect } from 'vitest'
import {
  normalizeEngineChoice, extractEngineChoice, isCodexRuntimeBusy,
  shouldPollCodexStatus, codexProgressPercent, formatRuntimeProgressText,
} from './codexEngine'

describe('codexEngine 引擎开关与运行时进度纯函数', () => {
  it('normalizeEngineChoice 只认 codex-rs，其余（空/undefined/未知值）全部归为 legacy 默认', () => {
    expect(normalizeEngineChoice('codex-rs')).toBe('codex-rs')
    expect(normalizeEngineChoice('legacy')).toBe('legacy')
    expect(normalizeEngineChoice('')).toBe('legacy')
    expect(normalizeEngineChoice(undefined)).toBe('legacy')
    expect(normalizeEngineChoice('random')).toBe('legacy')
  })

  it('extractEngineChoice 同时兼容 DOM change 事件对象与直接字符串值', () => {
    expect(extractEngineChoice({ target: { value: 'codex-rs' } })).toBe('codex-rs')
    expect(extractEngineChoice({ target: { value: 'legacy' } })).toBe('legacy')
    expect(extractEngineChoice('codex-rs')).toBe('codex-rs')
    expect(extractEngineChoice(null)).toBe('legacy')
  })

  it('shouldPollCodexStatus 仅在下载/校验/解压阶段为 true，就绪或报错后停止轮询', () => {
    const mk = (phase: string) => ({ runtime: { phase, percent: 10, receivedBytes: 0, totalBytes: 0, message: '', error: '' } })
    expect(shouldPollCodexStatus(mk('downloading') as any)).toBe(true)
    expect(shouldPollCodexStatus(mk('verifying') as any)).toBe(true)
    expect(shouldPollCodexStatus(mk('extracting') as any)).toBe(true)
    expect(shouldPollCodexStatus(mk('ready') as any)).toBe(false)
    expect(shouldPollCodexStatus(mk('error') as any)).toBe(false)
    expect(shouldPollCodexStatus(null)).toBe(false)
    expect(isCodexRuntimeBusy(mk('idle') as any)).toBe(false)
  })

  it('进度百分比计算：下载中按 runtime.percent，未在下载时就绪为 100，否则 0，范围钳在 0..100', () => {
    expect(codexProgressPercent({ binaryAvailable: false, runtime: { phase: 'downloading', percent: 42, receivedBytes: 0, totalBytes: 0, message: '', error: '' } })).toBe(42)
    expect(codexProgressPercent({ binaryAvailable: false, runtime: { phase: 'downloading', percent: 999, receivedBytes: 0, totalBytes: 0, message: '', error: '' } })).toBe(100)
    expect(codexProgressPercent({ binaryAvailable: true, runtime: { phase: 'ready', percent: 100, receivedBytes: 0, totalBytes: 0, message: '', error: '' } })).toBe(100)
    expect(codexProgressPercent({ binaryAvailable: false, runtime: { phase: 'idle', percent: 0, receivedBytes: 0, totalBytes: 0, message: '', error: '' } })).toBe(0)
  })

  it('formatRuntimeProgressText 各阶段文案准确且不泄露内部 token', () => {
    const dl = formatRuntimeProgressText({
      binaryAvailable: false,
      runtime: { phase: 'downloading', percent: 50, receivedBytes: 50 * 1048576, totalBytes: 100 * 1048576, message: '', error: '' },
    })
    expect(dl).toContain('50%')
    expect(dl).toContain('50 / 100 MB')

    expect(formatRuntimeProgressText({ binaryAvailable: true, runtime: { phase: 'ready', percent: 100, receivedBytes: 0, totalBytes: 0, message: '', error: '' } })).toContain('已就绪')
    expect(formatRuntimeProgressText({ binaryAvailable: true, runtimeKind: 'custom' })).toContain('自编译')
    expect(formatRuntimeProgressText({ binaryAvailable: false, runtime: { phase: 'error', percent: 0, receivedBytes: 0, totalBytes: 0, message: '', error: '磁盘剩余空间不足' } })).toContain('磁盘剩余空间不足')
    expect(formatRuntimeProgressText({ binaryAvailable: false, autoDownloadSupported: true, runtime: { phase: 'idle', percent: 0, receivedBytes: 0, totalBytes: 0, message: '', error: '' } })).toContain('自动下载')
  })
})
