// Office Canvas 2D 舞台：只投影真实后端状态 + 本地零 token 日常活动，不虚构模型工作。
import type { OfficeCharacter, OfficeGroup, OfficeSettings, OfficeTask } from './officeTypes'
import {
  ALONE_LINES, CONFERENCE_TABLE, DESK_SLOTS, IDLE_SPOTS, MEETING_SCREEN_RECT, MEET_SPOTS, OUTBOX_RECT, WHITEBOARD_RECT, WORLD_H, WORLD_W,
  deskByIndex, findOfficePath, isPointWalkable, lineWalkable, type IdleSpot, type Pt, type Rect,
} from './officeWorld'
import type { SpriteDir } from './officeSprites'
import { renderRichOfficeFrame } from './officeRichRender'
import { focusCameraPan, type SafeInsets } from './officePanelLayout'

interface Actor {
  id: string
  x: number
  y: number
  dir: SpriteDir
  path: Pt[]
  moving: boolean
  sitting: boolean
  idleUntil: number
  nextDecisionAt: number
  idleSpot: IdleSpot | null
  idleActionDone: boolean
  localBubble: string
  localBubbleUntil: number
  socialPartner: string | null
  socialRole: 'a' | 'b' | ''
  socialStep: number
  socialNextAt: number
  loveUntil: number
  /** 被点击/打招呼时短暂转身面向镜头的时间截止戳，过期自动回到电脑屏幕 */
  lookAtUserUntil: number
  hoverAmt: number
  selAmt: number
  workTaskId: string | null
  bobOffset: number
  lastDeskIndex: number | null
}

interface EnvelopeAnim {
  from: Pt
  to: Pt
  born: number
  dur: number
  kind: 'task' | 'report' | 'chat' | 'handoff'
}

interface Particle {
  x: number
  y: number
  vx: number
  vy: number
  color: string
  born: number
  life: number
  size: number
}

export interface OfficeStageCallbacks {
  onSelect?: (charId: string, opts?: { additive?: boolean; double?: boolean }) => void
  onOpenChat?: (charId: string) => void
  onContextMenu?: (clientX: number, clientY: number, charId: string | null) => void
  onDeskClick?: (deskIndex: number) => void
  onOutboxClick?: () => void
  onMeetingClick?: () => void
  onWhiteboardClick?: () => void
  onMoveCharacter?: (charId: string, deskIndex: number) => void
  onDropTaskOnChar?: (charId: string, payload: { title?: string; prompt: string }) => void
  onPoke?: (charId: string) => void
}

const CHAT_PAIR_SPOTS: Array<[Pt, Pt]> = [
  [{ x: 96, y: 206 }, { x: 180, y: 206 }],
  [{ x: 208, y: 536 }, { x: 238, y: 534 }],
  [{ x: 900, y: 692 }, { x: 936, y: 692 }],
  [{ x: 956, y: 504 }, { x: 992, y: 504 }],
].filter(([a, b]) => isPointWalkable(a.x, a.y, 5) && isPointWalkable(b.x, b.y, 5) && lineWalkable(a, b)).map((pair) => [pair[0]!, pair[1]!] as [Pt, Pt])

const CONFETTI_COLORS = ['#ff7b89', '#ffd166', '#6bcb77', '#4ecdc4', '#8b7cf6', '#ff9f68']

export class OfficeStage {
  private ctx: CanvasRenderingContext2D
  private actors = new Map<string, Actor>()
  private affinities: Record<string, number> = {}
  private envelopes: EnvelopeAnim[] = []
  private particles: Particle[] = []
  private spotClaims = new Map<string, string>()
  private raf = 0
  private roRaf = 0
  private lastFrame = 0
  private started = false
  private ro: ResizeObserver | null = null
  private reducedMotion = false

  private cssW = 800
  private cssH = 520
  private dpr = 1
  private zoom = 1
  private panX = 0
  private panY = 0
  private camAnim: { x: number; y: number; z: number } | null = null
  private safeInsets: Partial<SafeInsets> = {}

  private chars: OfficeCharacter[] = []
  private charMap = new Map<string, OfficeCharacter>()
  private tasks: OfficeTask[] = []
  private groups: OfficeGroup[] = []
  private meetings: Array<{ status: string; topic: string; currentRound?: number; rounds?: number; currentSpeakerId?: string }> = []
  private settings: OfficeSettings = { teamName: 'AI 办公室', bulletin: '', ambient: true, lighting: 'day', concurrency: 3 }
  private selected = new Set<string>()
  private hoveredId = ''
  private showLinks = true
  private ambientTickAt = 0
  private clockNow = 0

  private nowMs(): number {
    return this.clockNow || performance.now()
  }

  private pointer = { down: false, x: 0, y: 0, startX: 0, startY: 0, button: 0, panning: false, panStartX: 0, panStartY: 0, camX: 0, camY: 0, draggingId: '', moved: false }
  private dragWorldPt: Pt | null = null
  private canvas: HTMLCanvasElement
  private cb: OfficeStageCallbacks

  constructor(canvas: HTMLCanvasElement, cb: OfficeStageCallbacks = {}) {
    this.canvas = canvas
    this.cb = cb
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('当前环境不支持 Canvas 2D')
    this.ctx = ctx
    try { this.reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches } catch { /* ignore */ }
    try {
      const raw = localStorage.getItem('aivoice.office.affinity.v1')
      if (raw) this.affinities = JSON.parse(raw) || {}
    } catch { /* ignore */ }
    this.bindInput()
    if (typeof ResizeObserver !== 'undefined') {
      this.ro = new ResizeObserver(() => {
        if (this.roRaf) return
        this.roRaf = requestAnimationFrame(() => { this.roRaf = 0; if (this.started) this.resize() })
      })
      if (canvas.parentElement) this.ro.observe(canvas.parentElement)
    }
    this.resize()
    this.resetView()
  }

  setData(opts: { characters: OfficeCharacter[]; tasks: OfficeTask[]; groups: OfficeGroup[]; settings: OfficeSettings; selectedIds: string[]; showLinks?: boolean; meetings?: Array<{ status: string; topic: string; currentRound?: number; rounds?: number; currentSpeakerId?: string }> }): void {
    this.chars = opts.characters
    this.charMap = new Map(opts.characters.map((c) => [c.id, c]))
    this.tasks = opts.tasks
    this.groups = opts.groups
    this.settings = opts.settings
    this.selected = new Set(opts.selectedIds)
    if (opts.showLinks !== undefined) this.showLinks = opts.showLinks
    if (opts.meetings) this.meetings = opts.meetings
    this.syncActors()
  }

  start(): void {
    if (this.started) return
    this.started = true
    this.lastFrame = performance.now()
    const loop = (now: number) => {
      if (!this.started) return
      // 跟随原生 rAF 满帧渲染（60/120Hz），避免 30fps 阈值隔帧丢帧造成的顿挫感
      const dt = Math.min(3, Math.max(0.001, (now - this.lastFrame) / 1000))
      this.lastFrame = now
      this.update(dt, now)
      if (!document.hidden) this.render(now)
      this.raf = requestAnimationFrame(loop)
    }
    this.raf = requestAnimationFrame(loop)
  }

  destroy(): void {
    this.started = false
    cancelAnimationFrame(this.raf)
    cancelAnimationFrame(this.roRaf)
    this.ro?.disconnect()
    this.ro = null
  }

  private syncActors(): void {
    const seen = new Set<string>()
    for (const c of this.chars) {
      seen.add(c.id)
      let a = this.actors.get(c.id)
      if (!a) {
        const desk = deskByIndex(c.deskIndex)
        const spot = desk ? { x: desk.seatX, y: desk.seatY } : (MEET_SPOTS[c.ord ? c.ord % MEET_SPOTS.length : 0] || { x: 280, y: 416 })
        a = {
          id: c.id, x: spot.x, y: spot.y, dir: desk ? 'up' : 'down', path: [], moving: false, sitting: !!desk,
          idleUntil: 0, nextDecisionAt: this.nowMs() + 2500 + Math.random() * 5000,
          idleSpot: null, idleActionDone: false, localBubble: '', localBubbleUntil: 0,
          socialPartner: null, socialRole: '', socialStep: 0, socialNextAt: 0, loveUntil: 0, lookAtUserUntil: 0,
          hoverAmt: 0, selAmt: 0, workTaskId: null, bobOffset: Math.random() * Math.PI * 2, lastDeskIndex: c.deskIndex,
        }
        this.actors.set(c.id, a)
      }
    }
    for (const id of [...this.actors.keys()]) {
      if (!seen.has(id)) {
        this.actors.delete(id)
        for (const [k, v] of this.spotClaims) if (v === id) this.spotClaims.delete(k)
      }
    }
  }

  private releaseClaims(id: string): void {
    for (const [k, v] of this.spotClaims) if (v === id) this.spotClaims.delete(k)
  }

  private stopSocial(a: Actor, clearBubble = true): void {
    if (a.socialPartner) {
      const other = this.actors.get(a.socialPartner)
      if (other && other.socialPartner === a.id) {
        other.socialPartner = ''; other.socialRole = ''; other.socialStep = 0
        other.nextDecisionAt = this.nowMs() + 6000 + Math.random() * 8000
        if (clearBubble) { other.localBubble = ''; other.localBubbleUntil = 0 }
      }
    }
    a.socialPartner = null; a.socialRole = ''; a.socialStep = 0
    if (clearBubble) { a.localBubble = ''; a.localBubbleUntil = 0 }
  }

  private goTo(a: Actor, target: Pt, speedScale = 1): void {
    for (const [k, v] of this.spotClaims) {
      if (v === a.id && a.idleSpot?.id !== k) this.spotClaims.delete(k)
    }
    a.path = findOfficePath({ x: a.x, y: a.y }, target)
    a.moving = a.path.length > 0
    a.sitting = false
    if (!a.moving && Math.hypot(a.x - target.x, a.y - target.y) < 6) {
      a.x = target.x; a.y = target.y
    }
    void speedScale
  }

  private homePoint(c: OfficeCharacter): { pt: Pt; dir: SpriteDir } {
    const desk = deskByIndex(c.deskIndex)
    if (desk) return { pt: { x: desk.seatX, y: desk.seatY }, dir: 'up' }
    const spot = MEET_SPOTS[(c.ord || 0) % MEET_SPOTS.length] || { x: 482, y: 594 }
    return { pt: { x: spot.x, y: spot.y }, dir: spotDirForSeat((c.ord || 0) % MEET_SPOTS.length) }
  }

  private isBusy(c: OfficeCharacter): boolean {
    const rt = c.runtime
    if (!rt) return false
    return !!rt.taskId || ['thinking', 'research', 'writing', 'command', 'executing', 'waiting', 'meeting'].includes(rt.phase)
  }

  private update(dt: number, now: number): void {
    this.clockNow = now
    // 相机补间
    if (this.camAnim) {
      const k = 1 - Math.pow(0.0015, dt)
      this.panX += (this.camAnim.x - this.panX) * k
      this.panY += (this.camAnim.y - this.panY) * k
      this.zoom += (this.camAnim.z - this.zoom) * k
      if (Math.abs(this.panX - this.camAnim.x) < 0.5 && Math.abs(this.panY - this.camAnim.y) < 0.5 && Math.abs(this.zoom - this.camAnim.z) < 0.01) this.camAnim = null
    }

    if (this.settings.ambient !== false) this.tickAmbient(now)
    else this.tickAmbientOff(now)

    for (const c of this.chars) {
      const a = this.actors.get(c.id)
      if (!a) continue
      const isSel = this.selected.has(c.id)
      const isHov = this.hoveredId === c.id
      a.selAmt += ((isSel ? 1 : 0) - a.selAmt) * Math.min(1, dt * 12)
      a.hoverAmt += ((isHov ? 1 : 0) - a.hoverAmt) * Math.min(1, dt * 12)

      const rt = c.runtime
      const inMeeting = rt?.phase === 'meeting' && !!rt.meetingId
      const busy = inMeeting ? false : this.isBusy(c)
      const home = this.homePoint(c)

      if (inMeeting) {
        if (a.socialPartner || a.localBubble) this.stopSocial(a)
        this.releaseClaims(a.id)
        a.idleSpot = null
        a.workTaskId = null
        const seatIdx = Math.max(0, rt?.meetingSeat ?? ((c.ord || 0) % MEET_SPOTS.length))
        const spot = MEET_SPOTS[seatIdx % MEET_SPOTS.length] || { x: 280, y: 416 }
        if (!a.moving && !a.path.length && Math.hypot(a.x - spot.x, a.y - spot.y) > 6) this.goTo(a, spot)
        if (!a.moving && !a.path.length && Math.hypot(a.x - spot.x, a.y - spot.y) < 10) {
          a.sitting = true
          const spk = rt?.meetingSpeakerId ? this.actors.get(rt.meetingSpeakerId) : null
          if (rt?.speaking || !spk || spk.id === c.id) {
            const cx = CONFERENCE_TABLE.x + CONFERENCE_TABLE.w / 2
            const cy = CONFERENCE_TABLE.y + CONFERENCE_TABLE.h / 2
            const dx = cx - a.x, dy = cy - a.y
            a.dir = Math.abs(dx) > Math.abs(dy) * 1.4 ? (dx > 0 ? 'right' : 'left') : (dy > 0 ? 'down' : 'up')
          } else {
            const dx = spk.x - a.x, dy = spk.y - a.y
            a.dir = Math.abs(dx) >= Math.abs(dy) ? (dx > 0 ? 'right' : 'left') : (dy > 0 ? 'down' : 'up')
          }
        }
      } else if (busy) {
        if (a.socialPartner || a.localBubble) this.stopSocial(a)
        this.releaseClaims(a.id)
        if (a.workTaskId !== (rt?.taskId || 'busy')) {
          a.workTaskId = rt?.taskId || 'busy'
          // 首次收到任务立即起身走向工位，真实执行与走路并行
          if (Math.hypot(a.x - home.pt.x, a.y - home.pt.y) > 8) this.goTo(a, home.pt)
          a.nextDecisionAt = now + 12000
        }
        const rtPhase = rt?.phase || 'thinking'
        if (rtPhase === 'waiting' || rtPhase === 'error') {
          // 需要你确认或报错时才起身面向你
          a.sitting = false
          a.dir = 'down'
        } else if (Math.hypot(a.x - home.pt.x, a.y - home.pt.y) < 9 && !a.moving) {
          // 所有实际干活阶段（含 executing 跑命令/工具）都坐在电脑前背对镜头工作
          a.sitting = true
          a.dir = now < a.lookAtUserUntil ? 'down' : 'up'
        }
        if (!a.path.length && !a.moving) {
          // 已到达工位附近，微调到椅位
          if (Math.hypot(a.x - home.pt.x, a.y - home.pt.y) > 4 && rtPhase !== 'waiting' && rtPhase !== 'error') {
            a.x += (home.pt.x - a.x) * Math.min(1, dt * 5)
            a.y += (home.pt.y - a.y) * Math.min(1, dt * 5)
          }
        }
      } else if (!inMeeting) {
        a.workTaskId = null
        if (a.sitting && !a.idleSpot && Math.hypot(a.x - home.pt.x, a.y - home.pt.y) >= 14) a.sitting = false
        if (a.lastDeskIndex !== c.deskIndex) {
          a.lastDeskIndex = c.deskIndex
          this.stopSocial(a)
          a.idleSpot = null
          a.localBubble = ''
          a.localBubbleUntil = 0
          this.goTo(a, home.pt)
          a.nextDecisionAt = now + 14000
        }
      }

      // 社交对话推进（只有双方都已落座/站定才说话）
      if (a.socialPartner && !busy) {
        const partner = this.actors.get(a.socialPartner)
        if (!partner || this.isBusy(this.charMap.get(partner.id)!) || this.charMap.get(partner.id)?.runtime?.pendingCard) {
          this.stopSocial(a)
        } else if (!a.moving && !partner.moving) {
          // 面对面朝向
          a.dir = partner.x >= a.x ? 'right' : 'left'
          partner.dir = a.x >= partner.x ? 'right' : 'left'
          if (now >= a.socialNextAt && a.socialRole === 'a') {
            a.socialNextAt = now + 2500
            a.socialStep++
            const lines = this.socialScript(a.id, partner.id, a.socialStep)
            if (!lines) {
              this.stopSocial(a)
              a.nextDecisionAt = now + 15000 + Math.random() * 12000
              partner.nextDecisionAt = a.nextDecisionAt
            } else {
              const speaker = a.socialStep % 2 === 1 ? a : partner
              speaker.localBubble = lines
              speaker.localBubbleUntil = now + 2400
            }
          }
        }
      }

      // 路径行走
      if (a.path.length) {
        a.moving = true
        a.sitting = false
        const speed = (busy || inMeeting ? 126 : 66) * dt
        let budget = speed
        while (budget > 0 && a.path.length) {
          const wp = a.path[0]!
          const dx = wp.x - a.x
          const dy = wp.y - a.y
          const dist = Math.hypot(dx, dy)
          if (dist < 0.6) { a.path.shift(); continue }
          const step = Math.min(dist, budget)
          a.x += (dx / dist) * step
          a.y += (dy / dist) * step
          budget -= step
          if (Math.abs(dx) > Math.abs(dy) * 1.2) a.dir = dx > 0 ? 'right' : 'left'
          else a.dir = dy > 0 ? 'down' : 'up'
        }
        a.moving = a.path.length > 0
        if (!a.moving) {
          a.path = []
          if (a.idleSpot) {
            a.dir = a.idleSpot.dir || 'down'
            a.idleUntil = now + 7000 + Math.random() * 9000
            a.nextDecisionAt = a.idleUntil
          } else if (busy) {
            a.dir = rt?.phase === 'waiting' || rt?.phase === 'error' ? 'down' : (now < a.lookAtUserUntil ? 'down' : 'up')
            a.sitting = rt?.phase !== 'waiting' && rt?.phase !== 'error'
          } else if (c.deskIndex !== null && c.deskIndex !== undefined && Math.hypot(a.x - home.pt.x, a.y - home.pt.y) < 14) {
            // 回到工位坐定：背对镜头面向电脑（不沿用走路最后一帧的方向）
            a.sitting = true
            a.dir = now < a.lookAtUserUntil ? 'down' : 'up'
            a.nextDecisionAt = now + 12000 + Math.random() * 8000
          } else if (rt?.phase === 'meeting' && rt.meetingId) {
            a.sitting = true
            a.dir = spotDirForSeat(rt.meetingSeat ?? 0)
          }
        }
      } else {
        a.moving = false
        if (!busy && a.idleSpot) {
          // 到达空闲点后过一段时间冒出轻台词，克制留白
          if (!a.idleActionDone && now > a.idleUntil - 8500) {
            a.idleActionDone = true
            if (Math.random() < 0.62) {
              const list = ALONE_LINES[a.idleSpot.kind] || []
              const cp = (c.catchphrase || []).filter(Boolean)
              const pool = Math.random() < 0.45 && cp.length ? cp : list
              a.localBubble = pool[Math.floor(Math.random() * pool.length)] || a.idleSpot.label
              a.localBubbleUntil = now + 3800
            }
          }
          if (now >= a.idleUntil) {
            this.releaseClaims(a.id)
            a.idleSpot = null
            a.sitting = false
            a.nextDecisionAt = now + 2000 + Math.random() * 5000
          }
        } else if (!busy && !inMeeting && !a.socialPartner && c.deskIndex !== null && c.deskIndex !== undefined && Math.hypot(a.x - home.pt.x, a.y - home.pt.y) < 14) {
          // 空闲留在工位时默认坐在电脑前背对镜头（看向用户超时后自动转回屏幕）
          a.sitting = true
          a.dir = now < a.lookAtUserUntil ? 'down' : 'up'
        }
      }

      // 点击/打招呼短暂面向镜头（行走或开会中不强扭朝向）
      if (!inMeeting && !a.moving && a.path.length === 0 && !a.socialPartner && now < a.lookAtUserUntil) {
        a.dir = 'down'
      }
    }
  }

  private socialScript(aId: string, bId: string, step: number): string {
    const a = this.charMap.get(aId)
    const b = this.charMap.get(bId)
    if (!a || !b) return ''
    const aff = this.affinities[`${aId}|${bId}`] || 0
    const script = [
      `嗨 ${b.name}，忙完啦？`,
      `${a.name}，刚歇一会儿～`,
      aff >= 3 ? '还是跟你搭话最舒服' : '对啊，一会儿还得继续弄',
      aff >= 3 ? '下次我们还一组！' : '行，回头聊！',
    ]
    return script[step - 1] || ''
  }

  private tickAmbient(now: number): void {
    if (now - this.ambientTickAt < 1400) return
    this.ambientTickAt = now
    if (this.reducedMotion) return

    // 关闭 AI 忙碌者的社交状态兜底清理
    let activeSocials = 0
    const socialLeaders = new Set<string>()
    for (const a of this.actors.values()) {
      if (a.socialPartner && a.socialRole === 'a') { activeSocials++; socialLeaders.add(a.id) }
    }

    for (const c of this.chars) {
      const a = this.actors.get(c.id)
      if (!a || this.isBusy(c)) continue
      if (now < a.lookAtUserUntil) continue
      if (a.moving || a.path.length || now < a.nextDecisionAt) continue

      // 结束旧社交配额兜底
      if (a.socialPartner) continue

      // 1) 尝试约一位空闲同事去茶水间/窗边聊两句（最多同时 2 场，安静克制）
      const sociable = Number(c.social?.sociable ?? 0.5)
      if (activeSocials < 2 && Math.random() < 0.16 * sociable + 0.04 && CHAT_PAIR_SPOTS.length) {
        const candidates = this.chars.filter((o) => {
          if (o.id === c.id || this.isBusy(o)) return false
          const oa = this.actors.get(o.id)
          return oa && !oa.moving && !oa.path.length && !oa.socialPartner && now >= oa.nextDecisionAt - 4000 && !o.runtime?.pendingCard
        })
        if (candidates.length) {
          // 有亲和度时偏向熟悉的同事，其余随机
          candidates.sort((x, y) => {
            const sx = this.affinities[`${c.id}|${x.id}`] || 0
            const sy = this.affinities[`${c.id}|${y.id}`] || 0
            return (sy - sx) * 0.3 + (Math.random() - 0.5)
          })
          const partnerChar = candidates[0]!
          const pa = this.actors.get(partnerChar.id)!
          const pair = CHAT_PAIR_SPOTS[Math.floor(Math.random() * CHAT_PAIR_SPOTS.length)]!
          const free = (p: Pt) => [...this.actors.values()].every((other) => other.id === a.id || other.id === pa.id || Math.hypot(other.x - p.x, other.y - p.y) > 24)
          if (free(pair[0]) && free(pair[1])) {
            this.stopSocial(a)
            this.stopSocial(pa)
            a.socialPartner = pa.id; a.socialRole = 'a'; a.socialStep = 0
            pa.socialPartner = a.id; pa.socialRole = 'b'
            a.socialNextAt = now + 1500
            this.goTo(a, pair[0])
            this.goTo(pa, pair[1])
            const key = `${a.id}|${pa.id}`
            this.affinities[key] = Math.min(20, (this.affinities[key] || 0) + 1)
            try { localStorage.setItem('aivoice.office.affinity.v1', JSON.stringify(this.affinities)) } catch { /* ignore */ }
            activeSocials++
            continue
          }
        }
      }

      // 2) 日常微活动：大部分时间安静坐在工位面向电脑（留白），少量时间起身去茶水间/花房活动
      if (Math.random() < 0.76) {
        const home = this.homePoint(c)
        const nearDesk = c.deskIndex !== null && c.deskIndex !== undefined && Math.hypot(a.x - home.pt.x, a.y - home.pt.y) < 16
        if (nearDesk) {
          a.sitting = true
          a.dir = 'up'
          a.idleSpot = null
          a.idleUntil = now + 10000 + Math.random() * 8000
          a.nextDecisionAt = a.idleUntil
          continue
        }
      }
      const claimedIds = new Set(this.spotClaims.values())
      const freeSpots = IDLE_SPOTS.filter((s) => {
        void claimedIds
        return !this.spotClaims.has(s.id) || this.spotClaims.get(s.id) === a.id
      })
      if (!freeSpots.length) {
        a.nextDecisionAt = now + 6000
        continue
      }
      const spot = freeSpots[Math.floor(Math.random() * freeSpots.length)]!
      this.spotClaims.set(spot.id, a.id)
      a.idleSpot = spot
      a.idleActionDone = false
      a.localBubble = ''
      a.idleUntil = now + 10000 + Math.random() * 7000
      a.nextDecisionAt = a.idleUntil + 2000
      this.goTo(a, { x: spot.x, y: spot.y })
    }

    // 当生活态被关闭：让没有任务的成员安静回到自己的工位
    if (this.settings.ambient === false) {
      for (const c of this.chars) {
        const a = this.actors.get(c.id)
        if (!a || this.isBusy(c) || a.moving || a.path.length) continue
        const home = this.homePoint(c)
        if (Math.hypot(a.x - home.pt.x, a.y - home.pt.y) > 8 && a.idleSpot !== null) {
          a.idleSpot = null; a.localBubble = ''; a.localBubbleUntil = 0
          this.goTo(a, home.pt)
          a.dir = home.dir
        }
      }
    }
  }

  private ambientOffAt = 0
  private tickAmbientOff(now: number): void {
    if (now - this.ambientOffAt < 1500) return
    this.ambientOffAt = now
    for (const c of this.chars) {
      const a = this.actors.get(c.id)
      if (!a || this.isBusy(c) || a.moving || a.path.length) continue
      const home = this.homePoint(c)
      if (Math.hypot(a.x - home.pt.x, a.y - home.pt.y) > 8) {
        this.stopSocial(a)
        this.releaseClaims(a.id)
        a.idleSpot = null
        this.goTo(a, home.pt)
        a.dir = home.dir
        a.sitting = true
      } else if (home.dir === 'up') {
        a.sitting = true
        a.dir = 'up'
      }
    }
  }

  // —— 对外特效/交互 API ——
  triggerEnvelope(fromCharId: string | null, toCharId: string | 'outbox' | 'command', kind: 'task' | 'report' | 'chat' | 'handoff' = 'task'): void {
    const outboxPoint = { x: OUTBOX_RECT.x + OUTBOX_RECT.w / 2, y: OUTBOX_RECT.y + 10 }
    const from: Pt = fromCharId
      ? (() => { const a = this.actors.get(fromCharId); return a ? { x: a.x, y: a.y - 26 } : outboxPoint })()
      : outboxPoint
    let to: Pt = outboxPoint
    if (toCharId === 'outbox') to = outboxPoint
    else if (toCharId === 'command') to = { x: WORLD_W / 2, y: WORLD_H - 24 }
    else {
      const a = this.actors.get(toCharId)
      if (a) to = { x: a.x, y: a.y - 26 }
    }
    this.envelopes.push({ from, to, born: performance.now(), dur: this.reducedMotion ? 120 : 950, kind })
    if (this.envelopes.length > 30) this.envelopes.shift()
  }

  triggerConfetti(charId?: string): void {
    const c = charId ? this.charMap.get(charId) : null
    const a = charId ? this.actors.get(charId) : null
    const origin = a ? { x: a.x, y: a.y - 44 } : c ? this.homePoint(c).pt : { x: OUTBOX_RECT.x + OUTBOX_RECT.w / 2, y: OUTBOX_RECT.y }
    const base = { x: origin.x, y: charId && a ? origin.y : origin.y - 40 }
    const count = this.reducedMotion ? 8 : 36
    for (let i = 0; i < count; i++) {
      this.particles.push({
        x: base.x, y: base.y,
        vx: (Math.random() - 0.5) * 130,
        vy: -60 - Math.random() * 110,
        color: CONFETTI_COLORS[i % CONFETTI_COLORS.length]!,
        born: performance.now(),
        life: 1100 + Math.random() * 700,
        size: 3 + Math.random() * 3,
      })
    }
  }

  /** 让角色暂时转身面向镜头（看清新捏的五官），到点自动转回电脑屏幕 */
  lookAtUser(charId: string, ms = 2600): void {
    const a = this.actors.get(charId)
    if (!a) return
    a.lookAtUserUntil = this.nowMs() + ms
    if (!a.moving && a.path.length === 0) a.dir = 'down'
  }

  pokeCharacter(charId: string): void {
    const a = this.actors.get(charId)
    if (!a) return
    const now = this.nowMs()
    a.loveUntil = now + 2400
    this.lookAtUser(charId, 3000)
    this.spawnHearts(a.x, a.y - 74)
    this.cb.onPoke?.(charId)
  }

  private spawnHearts(x: number, y: number): void {
    for (let i = 0; i < 8; i++) {
      this.particles.push({
        x: x + (Math.random() - 0.5) * 20, y,
        vx: (Math.random() - 0.5) * 40, vy: -40 - Math.random() * 40,
        color: i % 2 ? '#ff8fab' : '#ffd166', born: performance.now(), life: 1000 + i * 60, size: 4,
      })
    }
  }

  setSafeInsets(insets: Partial<SafeInsets>): void {
    this.safeInsets = { ...insets }
  }

  private focusPoint(p: Pt, minZoom: number): void {
    this.camAnim = focusCameraPan({
      cssW: this.cssW,
      cssH: this.cssH,
      worldW: WORLD_W,
      worldH: WORLD_H,
      baseScale: this.baseScale(),
      currentZoom: this.zoom,
      panX: this.panX,
      panY: this.panY,
      point: p,
      insets: this.safeInsets,
      minZoom,
    })
  }

  focusMeeting(): void {
    const cx = CONFERENCE_TABLE.x + CONFERENCE_TABLE.w / 2
    const cy = CONFERENCE_TABLE.y + CONFERENCE_TABLE.h / 2 - 6
    this.focusPoint({ x: cx, y: cy }, 1.06)
  }

  focusCharacter(charId: string): void {
    const a = this.actors.get(charId)
    if (!a) return
    this.focusPoint({ x: a.x, y: a.y - 26 }, 1.45)
  }

  resetView(): void {
    this.camAnim = { x: 0, y: 0, z: 1 }
  }

  zoomBy(factor: number): void {
    this.camAnim = { x: this.panX, y: this.panY, z: Math.max(0.7, Math.min(2.4, this.zoom * factor)) }
  }

  private baseScale(): number {
    return Math.min(this.cssW / (WORLD_W + 36), this.cssH / (WORLD_H + 36))
  }

  private worldScale(): number {
    return this.baseScale() * this.zoom
  }

  private screenToWorld(clientX: number, clientY: number): Pt {
    const r = this.canvas.getBoundingClientRect()
    const sx = clientX - r.left
    const sy = clientY - r.top
    const s = this.worldScale()
    const ox = (this.cssW - WORLD_W * s) / 2 + this.panX
    const oy = (this.cssH - WORLD_H * s) / 2 + this.panY
    return { x: (sx - ox) / s, y: (sy - oy) / s }
  }

  private charAt(p: Pt): string {
    let best = ''
    let bestD = 33
    for (const a of this.actors.values()) {
      // 椭圆热区覆盖坐姿背部/头部与站姿躯干
      const d = Math.hypot(p.x - a.x, (p.y - (a.y - 30)) * 0.75)
      if (d < bestD) { bestD = d; best = a.id }
    }
    return best
  }

  private deskAt(p: Pt): number | null {
    for (const d of DESK_SLOTS) {
      if (p.x >= d.x - 8 && p.x <= d.x + d.w + 8 && p.y >= d.y - 30 && p.y <= d.seatY + 10) return d.index
    }
    return null
  }

  private resize(): void {
    const parent = this.canvas.parentElement
    if (!parent) return
    // 不写 canvas.style 固定宽高，交给 CSS width/height:100% 自适应，杜绝 flex min-content 反馈锁死
    this.cssW = Math.max(120, parent.clientWidth)
    this.cssH = Math.max(120, parent.clientHeight)
    this.dpr = Math.min(2, window.devicePixelRatio || 1)
    const bw = Math.round(this.cssW * this.dpr)
    const bh = Math.round(this.cssH * this.dpr)
    if (this.canvas.width !== bw) this.canvas.width = bw
    if (this.canvas.height !== bh) this.canvas.height = bh
  }

  private bindInput(): void {
    this.canvas.style.touchAction = 'none'
    this.canvas.addEventListener('pointerdown', (e) => {
      this.canvas.setPointerCapture?.(e.pointerId)
      this.pointer = {
        down: true, x: e.clientX, y: e.clientY, startX: e.clientX, startY: e.clientY, button: e.button,
        panning: false, panStartX: e.clientX, panStartY: e.clientY, camX: this.panX, camY: this.panY,
        draggingId: '', moved: false,
      }
      this.camAnim = null
    })
    this.canvas.addEventListener('pointermove', (e) => {
      const w = this.screenToWorld(e.clientX, e.clientY)
      this.dragWorldPt = w
      if (this.pointer.down) {
        const dx = e.clientX - this.pointer.startX
        const dy = e.clientY - this.pointer.startY
        if (Math.hypot(dx, dy) > 6) {
          this.pointer.moved = true
          if (!this.pointer.draggingId) {
            const hit = this.charAt(this.screenToWorld(this.pointer.startX, this.pointer.startY))
            if (hit) this.pointer.draggingId = hit
          }
          if (this.pointer.draggingId) {
            const a = this.actors.get(this.pointer.draggingId)
            if (a) { a.path = []; a.moving = false; a.sitting = false; a.x = w.x; a.y = w.y + 20 }
          } else {
            this.pointer.panning = true
            this.panX = this.pointer.camX + (e.clientX - this.pointer.panStartX)
            this.panY = this.pointer.camY + (e.clientY - this.pointer.panStartY)
            this.clampPan()
          }
        }
      } else {
        const hit = this.charAt(w)
        this.hoveredId = hit
        const deskIdx = this.deskAt(w)
        const overSpecial = pointInAnyRect(w, [OUTBOX_RECT, WHITEBOARD_RECT, CONFERENCE_TABLE, MEETING_SCREEN_RECT]) || deskIdx !== null
        this.canvas.style.cursor = hit ? 'grab' : overSpecial ? 'pointer' : 'default'
      }
    })
    this.canvas.addEventListener('pointerleave', () => { this.hoveredId = '' })
    this.canvas.addEventListener('pointerup', (e) => {
      const wasDown = this.pointer.down
      const moved = this.pointer.moved
      const dragId = this.pointer.draggingId
      this.pointer.down = false
      this.pointer.panning = false
      this.pointer.draggingId = ''
      if (!wasDown) return
      if (dragId && moved) {
        const deskIdx = this.deskAt(this.screenToWorld(e.clientX, e.clientY))
        if (deskIdx !== null) this.cb.onMoveCharacter?.(dragId, deskIdx)
        return
      }
      if (moved || e.button !== 0) return
      const w = this.screenToWorld(e.clientX, e.clientY)
      const hit = this.charAt(w)
      if (hit) {
        if (this.selected.has(hit)) this.pokeCharacter(hit)
        else this.lookAtUser(hit, 2600)
        this.cb.onSelect?.(hit, { additive: e.shiftKey })
        return
      }
      if (pointInAnyRect(w, [OUTBOX_RECT])) { this.cb.onOutboxClick?.(); return }
      if (pointInAnyRect(w, [WHITEBOARD_RECT])) { this.cb.onWhiteboardClick?.(); return }
      if (pointInAnyRect(w, [CONFERENCE_TABLE, MEETING_SCREEN_RECT])) { this.cb.onMeetingClick?.(); return }
      const deskIdx = this.deskAt(w)
      if (deskIdx !== null) { this.cb.onDeskClick?.(deskIdx); return }
      this.cb.onSelect?.('', {})
    })
    this.canvas.addEventListener('dblclick', (e) => {
      const hit = this.charAt(this.screenToWorld(e.clientX, e.clientY))
      if (hit) { this.focusCharacter(hit); this.cb.onOpenChat?.(hit) }
    })
    this.canvas.addEventListener('contextmenu', (e) => {
      e.preventDefault()
      const w = this.screenToWorld(e.clientX, e.clientY)
      this.cb.onContextMenu?.(e.clientX, e.clientY, this.charAt(w) || null)
    })
    this.canvas.addEventListener('wheel', (e) => {
      e.preventDefault()
      this.camAnim = null
      const before = this.screenToWorld(e.clientX, e.clientY)
      const factor = e.deltaY < 0 ? 1.08 : 1 / 1.08
      this.zoom = Math.max(0.7, Math.min(2.4, this.zoom * factor))
      const s = this.worldScale()
      const ox = (this.cssW - WORLD_W * s) / 2 + this.panX
      const oy = (this.cssH - WORLD_H * s) / 2 + this.panY
      const r = this.canvas.getBoundingClientRect()
      this.panX = (e.clientX - r.left - (before.x * s + ox)) + this.panX
      this.panY = (e.clientY - r.top - (before.y * s + oy)) + this.panY
      this.clampPan()
    }, { passive: false })
    this.canvas.addEventListener('dragover', (e) => { e.preventDefault() })
    this.canvas.addEventListener('drop', (e) => {
      e.preventDefault()
      const w = this.screenToWorld(e.clientX, e.clientY)
      const charId = this.charAt(w)
      if (!charId) return
      const raw = e.dataTransfer?.getData('application/x-office-task') || e.dataTransfer?.getData('text/plain')
      if (!raw) return
      try {
        const parsed = JSON.parse(raw)
        if (parsed && typeof parsed.prompt === 'string') { this.cb.onDropTaskOnChar?.(charId, parsed); return }
      } catch { /* 纯文本 */ }
      this.cb.onDropTaskOnChar?.(charId, { prompt: raw })
    })
  }

  private clampPan(): void {
    const limX = this.cssW * Math.max(0.2, (this.zoom - 0.7)) * 0.8
    const limY = this.cssH * Math.max(0.2, (this.zoom - 0.7)) * 0.8
    this.panX = Math.max(-limX, Math.min(limX, this.panX))
    this.panY = Math.max(-limY, Math.min(limY, this.panY))
  }

  private updateParticles(now: number): void {
    this.envelopes = this.envelopes.filter((e) => now - e.born < e.dur)
    this.particles = this.particles.filter((p) => {
      if (now - p.born > p.life) return false
      const dt = 1 / 60
      p.x += p.vx * dt
      p.y += p.vy * dt
      p.vy += 230 * dt
      p.vx *= 0.99
      return true
    })
  }

  private render(now: number): void {
    this.updateParticles(now)
    renderRichOfficeFrame(this.ctx, {
      cssW: this.cssW,
      cssH: this.cssH,
      dpr: this.dpr,
      zoom: this.zoom,
      panX: this.panX,
      panY: this.panY,
      chars: this.chars,
      charMap: this.charMap,
      tasks: this.tasks,
      groups: this.groups,
      settings: this.settings,
      meetings: this.meetings,
      selected: this.selected,
      hoveredId: this.hoveredId,
      actors: this.actors,
      envelopes: this.envelopes,
      particles: this.particles,
      draggingId: this.pointer.draggingId,
      dragWorldPt: this.dragWorldPt,
      showLinks: this.showLinks,
      isBusy: (c) => this.isBusy(c),
    })
  }
}

function pointInAnyRect(p: Pt, rects: Rect[]): boolean {
  for (const r of rects) if (p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h) return true
  return false
}

function spotDirForSeat(seat: number): SpriteDir {
  const m = ((seat % MEET_SPOTS.length) + MEET_SPOTS.length) % MEET_SPOTS.length
  const p = MEET_SPOTS[m]!
  return p.y < CONFERENCE_TABLE.y + CONFERENCE_TABLE.h / 2 ? 'down' : 'up'
}

