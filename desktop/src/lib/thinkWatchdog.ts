export const FIRST_TOKEN_WATCHDOG_DEFAULT_MS = 150_000
export const FIRST_TOKEN_WATCHDOG_PERSISTENT_MS = 1_800_000

export function firstTokenWatchdogMs(thinking: unknown): number {
  return thinking === 'persistent' ? FIRST_TOKEN_WATCHDOG_PERSISTENT_MS : FIRST_TOKEN_WATCHDOG_DEFAULT_MS
}
