// Computer Use 感知源抽象：把「如何持续感知桌面」与「工具执行」解耦。
// 当前落地 LocalDaemonPerceptionSource（常驻 daemon 内 55ms 帧差轮询 + 全局键鼠钩子接管检测）；
// 未来接入 Gemini Live / OpenAI Realtime 等原生视频流模型时，只需实现同一接口并在工厂注册，
// 上层 runComputerUse / 面板 SSE / 接管状态机无需改动。
type Cfg = Record<string, any>

export type CuPerceptionKind = 'local_daemon' | 'realtime_video'

export interface CuPerceptionTransport {
  call(req: Cfg): Promise<any>
  isAlive(): boolean
}

export interface CuPerceptionSource {
  readonly kind: CuPerceptionKind
  /** CU 任务进入时调用：确保接管监听已开启（幂等，开销极小） */
  activate(convId: string): Promise<void>
  /** 任务结束或 daemon 退出时释放监听 */
  deactivate(): Promise<void>
  /** 每个新用户指令开始时调用一次：清零打字残留接管信号并确保钩子已 arm（不要在每个原子步骤里调） */
  beginTurn(convId: string): Promise<void>
  /** 记录一次人工接管中断 */
  noteTakeover(kind: string, convId: string): void
  /** 用户/模型在接管后重新发起 CU 任务时复位 */
  acknowledge(): void
  status(): Cfg
}

const SESSION_IDLE_MS = 45_000

export class LocalDaemonPerceptionSource implements CuPerceptionSource {
  readonly kind: CuPerceptionKind = 'local_daemon'
  private transport: CuPerceptionTransport
  private armed = false
  private activeConv = ''
  private lastActiveAt = 0
  private idleTimer: NodeJS.Timeout | null = null
  private takeoverAt = 0
  private takeoverKind = ''
  private takeoverConv = ''

  constructor(transport: CuPerceptionTransport) {
    this.transport = transport
  }

  async activate(convId: string): Promise<void> {
    this.activeConv = convId
    this.lastActiveAt = Date.now()
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = setTimeout(() => { void this.deactivate() }, SESSION_IDLE_MS)
    this.idleTimer.unref?.()
    if (!this.armed && this.transport.isAlive()) {
      try {
        // 在 SCODE 自身窗口内打字属于追加指令，不算人工接管；切到其他应用键鼠操作才让权暂停。
        // Electron 渲染进程与主进程同 exe 路径，由 daemon 按 host_exe 展开整个宿主进程族。
        const hostPids = [...new Set([process.ppid, process.pid].filter((p) => Number.isInteger(p) && p > 0))].join(',')
        await this.transport.call({ action: 'watch_control', op: 'arm', text: hostPids, host_exe: process.execPath })
        this.armed = true
      } catch { /* 钩子不可用时降级为无接管检测 */ }
    } else if (this.armed && this.transport.isAlive()) {
      // 空闲驻留期内用户在宿主窗口的输入会锁存在钩子里；新任务激活时先清零，避免首步即误报接管
      try { await this.transport.call({ action: 'watch_control', op: 'reset' }) } catch { /* ignore */ }
    }
  }

  async deactivate(): Promise<void> {
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null }
    if (this.armed && this.transport.isAlive()) {
      try { await this.transport.call({ action: 'watch_control', op: 'disarm' }) } catch { /* ignore */ }
    }
    this.armed = false
    this.activeConv = ''
  }

  async beginTurn(convId: string): Promise<void> {
    this.acknowledge()
    await this.activate(convId)
  }

  noteTakeover(kind: string, convId: string): void {
    this.takeoverAt = Date.now()
    this.takeoverKind = kind
    this.takeoverConv = convId
  }

  acknowledge(): void {
    this.takeoverAt = 0
    this.takeoverKind = ''
  }

  status(): Cfg {
    return {
      kind: this.kind,
      armed: this.armed,
      active_conv: this.activeConv,
      last_active_ms: this.lastActiveAt ? Date.now() - this.lastActiveAt : null,
      takeover: this.takeoverAt ? { at: this.takeoverAt, kind: this.takeoverKind, conv_id: this.takeoverConv } : null,
    }
  }
}

export function createCuPerceptionSource(kind: string, transport: CuPerceptionTransport): CuPerceptionSource {
  // 预留：'realtime_video' 在此注册（视频帧流 + 函数调用通道），当前统一回退本地准实时感知
  void kind
  return new LocalDaemonPerceptionSource(transport)
}
