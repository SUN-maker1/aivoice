import { describe, it, expect } from 'vitest'
import { firstTokenWatchdogMs, FIRST_TOKEN_WATCHDOG_DEFAULT_MS, FIRST_TOKEN_WATCHDOG_PERSISTENT_MS } from './thinkWatchdog'

describe('firstTokenWatchdogMs', () => {
  it('普通档位保持 150s 首字看门狗', () => {
    expect(firstTokenWatchdogMs('high')).toBe(FIRST_TOKEN_WATCHDOG_DEFAULT_MS)
    expect(firstTokenWatchdogMs('low')).toBe(150_000)
    expect(firstTokenWatchdogMs('auto')).toBe(150_000)
    expect(firstTokenWatchdogMs(undefined)).toBe(150_000)
  })

  it('persistent 持续档放宽到 30 分钟，不被 150s 看门狗掐断并降级为极速档', () => {
    expect(firstTokenWatchdogMs('persistent')).toBe(FIRST_TOKEN_WATCHDOG_PERSISTENT_MS)
    expect(firstTokenWatchdogMs('persistent')).toBeGreaterThan(150_000)
  })
})
