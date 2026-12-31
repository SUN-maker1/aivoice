// Codex `async_compaction` 对齐：后台预生成轮内压缩候选 + 冻结前缀水位（watermark）校验后零等待替换。
// 安全边界：
// - 每轮对话最多 1 个摘要预生成任务在途（single-flight），绝不并发发多个摘要请求；
// - 只消费「冻结前缀哈希与当前内存消息逐字一致、且前缀后仍有非空保留尾部」的结果，否则丢弃走正常同步路径；
// - 预生成摘要遇 402/额度错误（quotaError）同样触发「没额度就停止」整轮终止，绝不忽略后继续跑主模型。

import { createHash } from 'node:crypto'

/** 预生成触发线：对齐 Codex async_compaction_threshold_percent=65%，同时不超过正式触发线的 85%（给后台摘要留足生成时间）。 */
export function prewarmThresholdTokens(ctxTokens: number, triggerAt: number): number {
  if (ctxTokens <= 0 || triggerAt <= 0) return 0
  return Math.max(4_000, Math.min(Math.floor(ctxTokens * 0.65), Math.floor(triggerAt * 0.85)))
}

/** Codex `token_budget` <context_window_reminder> 触发判定：在到达正式压缩线前的余量带内只提醒一次。 */
export function shouldSendContextWindowReminder(args: { pressureTokens: number; triggerAt: number; alreadySent: boolean }): boolean {
  if (args.alreadySent || args.triggerAt <= 0) return false
  return args.pressureTokens >= args.triggerAt - contextReminderBand(args.triggerAt) && args.pressureTokens < args.triggerAt
}

export function contextReminderBand(triggerAt: number): number {
  return Math.min(8_192, Math.max(2_048, Math.floor(triggerAt * 0.04)))
}

export function hashMessagesForPrewarm(msgs: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(msgs)).digest('hex')
}

interface ActiveJob<T> {
  key: string
  prefixLen: number
  controller: AbortController
  done: boolean
  settled: Promise<void>
}

export class AsyncCompactionPrewarmer<T extends { quotaError?: string }> {
  private active: (ActiveJob<T> & { result: T | null }) | null = null
  private ready: { key: string; prefixLen: number; result: T | null } | null = null
  private disposed = false
  /** 累计启动过的后台摘要次数（测试用：验证 single-flight 与去重） */
  public startedCount = 0

  /** 尝试启动预生成（最多 1 个在途）：run 收到 AbortSignal 供超时取消。 */
  start(key: string, prefixLen: number, run: (signal: AbortSignal) => Promise<T | null>): boolean {
    if (this.disposed) return false
    if (this.active) return false
    if (this.ready && this.ready.key === key) return false
    this.ready = null
    const job: ActiveJob<T> & { result: T | null } = {
      key,
      prefixLen,
      controller: new AbortController(),
      done: false,
      result: null,
      settled: Promise.resolve(),
    }
    this.active = job
    this.startedCount++
    job.settled = Promise.resolve().then(() => run(job.controller.signal)).then(
      (res) => {
        job.done = true
        job.result = res
        if (this.disposed || this.active !== job) return
        this.active = null
        this.ready = { key, prefixLen, result: res }
      },
      () => {
        job.done = true
        if (this.active === job) this.active = null
      },
    ).catch(() => { /* 后台摘要异常不污染主循环 */ })
    return true
  }

  hasInFlight(): boolean {
    return !!(this.active && !this.active.done)
  }

  /** 到正式压缩线时给在途预生成一小段完成窗口；settled 或超时后 resolve。 */
  waitForActive(timeoutMs: number): Promise<void> {
    const j = this.active
    if (!j || j.done) return Promise.resolve()
    return new Promise<void>((resolve) => {
      const t = setTimeout(resolve, timeoutMs)
      j.settled.then(() => { clearTimeout(t); resolve() }, () => { clearTimeout(t); resolve() })
    })
  }

  /** 取消在途预生成 HTTP 请求并立即摘除槽位（迟到的结果一律丢弃，绝不再走同步摘要造成双请求）。 */
  cancelActive() {
    if (this.active) {
      this.active.controller.abort()
      this.active = null
    }
  }

  /**
   * 在正式压缩线到达时尝试取现成结果：调用方给 prefixHashFn(prefixLen) 算当前内存同位置前缀哈希与 maxUsablePrefixLen。
   * 哈希一致且保留尾部非空才消费返回；不一致丢弃过期候选并返回 null（调用方回落正常同步摘要，零脏数据风险）。
   */
  takeReady(prefixHashFn: (prefixLen: number) => string, maxUsablePrefixLen: number): { result: T | null; prefixLen: number } | null {
    if (!this.ready) return null
    const r = this.ready
    if (r.prefixLen <= 0 || r.prefixLen > maxUsablePrefixLen || prefixHashFn(r.prefixLen) !== r.key) {
      this.ready = null
      return null
    }
    this.ready = null
    return { result: r.result, prefixLen: r.prefixLen }
  }

  /** 后台摘要的额度耗尽错误：一旦存在立即取出并触发整轮停止。 */
  takeQuotaError(): string | null {
    const q = this.ready?.result?.quotaError
    if (q) {
      this.ready = null
      return String(q)
    }
    return null
  }

  /** 一次正式压缩完成后丢弃旧上下文上的就绪候选。 */
  clearReady() {
    this.ready = null
  }

  /** 回合结束清理引用；在途 HTTP 由其自身超时收敛，resolve 后因 disposed/active 不匹配被丢弃。 */
  dispose() {
    this.disposed = true
    this.ready = null
    if (this.active) {
      this.active.controller.abort()
      this.active = null
    }
  }
}
