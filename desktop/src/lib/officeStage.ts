// Office Canvas 2D 舞台：只投影真实后端状态 + 本地零 token 日常活动，不虚构模型工作。
import type { OfficeCharacter, OfficeGroup, OfficeSettings, OfficeTask } from './officeTypes'
import { OFFICE_PHASE_META, shortModelName } from './officeTypes'
import {
  ALONE_LINES, BOOKSHELF_RECT, COFFEE_RECT, CONFERENCE_TABLE, DESK_SLOTS, IDLE_SPOTS, MEET_SPOTS,
  OFFICE_ROOMS, OUTBOX_RECT, PLANTS, SOFA_RECT, WALL_SEGMENTS, WHITEBOARD_RECT, WORLD_H, WORLD_W,
  deskByIndex, findOfficePath, isPointWalkable, type DeskSlot, type IdleSpot, type Pt, type Rect,
} from './officeWorld'
import { getSpriteCanvas, moodForPhase, SPRITE_H, SPRITE_W, type SpriteDir, type SpriteMood } from './officeSprites'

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
  onMoveCharacter?: (charId: string, deskIndex: number) => void
  onDropTaskOnChar?: (charId: string, payload: { title?: string; prompt: string }) => void
  onPoke?: (charId: string) => void
}

const CHAT_PAIR_SPOTS: Array<[Pt, Pt]> = [
  [{ x: 892, y: 414 }, { x: 892, y: 440 }],
  [{ x: 790, y: 430 }, { x: 818, y: 448 }],
  [{ x: 252, y: 62 }, { x: 280, y: 64 }],
  [{ x: 654, y: 396 }, { x: 688, y: 398 }],
].filter(([a, b]) => isPointWalkable(a.x, a.y, 5) && isPointWalkable(b.x, b.y, 5)).map((pair) => [pair[0]!, pair[1]!] as [Pt, Pt])

const CONFETTI_COLORS = ['#ff7b89', '#ffd166', '#6bcb77', '#4ecdc4', '#8b7cf6', '#ff9f68']

function rr(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  const rad = Math.max(0, Math.min(r, w / 2, h / 2))
  ctx.beginPath()
  ctx.moveTo(x + rad, y)
  ctx.arcTo(x + w, y, x + w, y + h, rad)
  ctx.arcTo(x + w, y + h, x, y + h, rad)
  ctx.arcTo(x, y + h, x, y, rad)
  ctx.arcTo(x, y, x + w, y, rad)
  ctx.closePath()
}

function ellipse(ctx: CanvasRenderingContext2D, x: number, y: number, rx: number, ry: number): void {
  ctx.beginPath()
  ctx.ellipse(x, y, rx, ry, 0, 0, Math.PI * 2)
}

function wrapLines(ctx: CanvasRenderingContext2D, text: string, maxWidth: number, maxLines = 2): string[] {
  const out: string[] = []
  let line = ''
  for (const ch of String(text || '').replace(/\s+/g, ' ').trim()) {
    const test = line + ch
    if (ctx.measureText(test).width > maxWidth && line) {
      out.push(line)
      line = ch
      if (out.length >= maxLines) break
    } else {
      line = test
    }
  }
  if (out.length < maxLines && line) out.push(line)
  if (out.length === maxLines) {
    const all = String(text || '').replace(/\s+/g, ' ').trim()
    if (out.join('').length < all.length && out[maxLines - 1]) {
      let last = out[maxLines - 1]!
      while (last.length > 2 && ctx.measureText(last + '…').width > maxWidth) last = last.slice(0, -1)
      out[maxLines - 1] = last + '…'
    }
  }
  return out
}

export class OfficeStage {
  private ctx: CanvasRenderingContext2D
  private actors = new Map<string, Actor>()
  private affinities: Record<string, number> = {}
  private envelopes: EnvelopeAnim[] = []
  private particles: Particle[] = []
  private spotClaims = new Map<string, string>()
  private staticLayer: HTMLCanvasElement | null = null
  private staticKey = ''
  private raf = 0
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

  private chars: OfficeCharacter[] = []
  private charMap = new Map<string, OfficeCharacter>()
  private tasks: OfficeTask[] = []
  private groups: OfficeGroup[] = []
  private settings: OfficeSettings = { teamName: 'AI 办公室', bulletin: '', ambient: true, lighting: 'day', concurrency: 3 }
  private selected = new Set<string>()
  private hoveredId = ''
  private showLinks = true
  private ambientTickAt = 0
  private catStartledUntil = 0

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
      this.ro = new ResizeObserver(() => this.resize())
      if (canvas.parentElement) this.ro.observe(canvas.parentElement)
    }
    this.resize()
    this.resetView()
  }

  setData(opts: { characters: OfficeCharacter[]; tasks: OfficeTask[]; groups: OfficeGroup[]; settings: OfficeSettings; selectedIds: string[]; showLinks?: boolean }): void {
    this.chars = opts.characters
    this.charMap = new Map(opts.characters.map((c) => [c.id, c]))
    this.tasks = opts.tasks
    this.groups = opts.groups
    this.settings = opts.settings
    this.selected = new Set(opts.selectedIds)
    if (opts.showLinks !== undefined) this.showLinks = opts.showLinks
    this.syncActors()
  }

  start(): void {
    if (this.started) return
    this.started = true
    this.lastFrame = performance.now()
    const loop = (now: number) => {
      if (!this.started) return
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
          idleUntil: 0, nextDecisionAt: performance.now() + 2500 + Math.random() * 5000,
          idleSpot: null, idleActionDone: false, localBubble: '', localBubbleUntil: 0,
          socialPartner: null, socialRole: '', socialStep: 0, socialNextAt: 0, loveUntil: 0,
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
        other.nextDecisionAt = performance.now() + 6000 + Math.random() * 8000
        if (clearBubble) { other.localBubble = ''; other.localBubbleUntil = 0 }
      }
    }
    a.socialPartner = null; a.socialRole = ''; a.socialStep = 0
    if (clearBubble) { a.localBubble = ''; a.localBubbleUntil = 0 }
  }

  private goTo(a: Actor, target: Pt, speedScale = 1): void {
    this.releaseClaims(a.id)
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
    const spot = MEET_SPOTS[(c.ord || 0) % MEET_SPOTS.length] || { x: 280, y: 416 }
    return { pt: { x: spot.x, y: spot.y }, dir: 'down' }
  }

  private isBusy(c: OfficeCharacter): boolean {
    const rt = c.runtime
    if (!rt) return false
    return !!rt.taskId || ['thinking', 'research', 'writing', 'command', 'executing', 'waiting', 'meeting'].includes(rt.phase)
  }

  private update(dt: number, now: number): void {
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
          a.sitting = false
          a.dir = 'down'
        } else if (Math.hypot(a.x - home.pt.x, a.y - home.pt.y) < 7 && !a.moving) {
          a.sitting = rtPhase !== 'executing'
          a.dir = 'up'
        }
        if (!a.path.length && !a.moving) {
          // 已到达工位附近，微调到椅位
          if (Math.hypot(a.x - home.pt.x, a.y - home.pt.y) > 4 && rtPhase !== 'waiting' && rtPhase !== 'error') {
            a.x += (home.pt.x - a.x) * Math.min(1, dt * 5)
            a.y += (home.pt.y - a.y) * Math.min(1, dt * 5)
          }
        }
      } else {
        a.workTaskId = null
        if (a.sitting && !a.idleSpot) a.sitting = false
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
            a.dir = rt?.phase === 'waiting' || rt?.phase === 'error' ? 'down' : 'up'
            a.sitting = rt?.phase !== 'waiting' && rt?.phase !== 'error'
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
        }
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
      if (a.moving || a.path.length || now < a.nextDecisionAt) continue

      // 结束旧社交配额兜底
      if (a.socialPartner) continue

      // 1) 尝试约一位空闲同事去茶水间/窗边聊两句（最多同时 2 场，安静克制）
      const sociable = Number(c.social?.sociable ?? 0.5)
      if (activeSocials < 2 && Math.random() < 0.22 * sociable + 0.05 && CHAT_PAIR_SPOTS.length) {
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

      // 2) 日常微活动：40% 时间安静留在工位或原位（留白），60% 挑个没被占的放松点
      if (Math.random() < 0.38 && Math.random() < 0.65) {
        a.sitting = true
        a.dir = a.sitting ? 'up' : a.dir
        a.idleSpot = null
        a.idleUntil = now + 12000 + Math.random() * 10000
        a.nextDecisionAt = a.idleUntil
        continue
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
      a.idleUntil = now + 16000 + Math.random() * 12000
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
      }
    }
  }

  // —— 对外特效/交互 API ——
  triggerEnvelope(fromCharId: string | null, toCharId: string | 'outbox' | 'command', kind: 'task' | 'report' | 'chat' | 'handoff' = 'task'): void {
    const from: Pt = fromCharId
      ? (() => { const a = this.actors.get(fromCharId); return a ? { x: a.x, y: a.y - 26 } : { x: WORLD_W / 2, y: WORLD_H - 40 } })()
      : { x: WORLD_W / 2, y: WORLD_H - 28 }
    let to: Pt = { x: 904, y: 500 }
    if (toCharId === 'outbox') to = { x: 904, y: 496 }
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
    const origin = a ? { x: a.x, y: a.y - 44 } : c ? this.homePoint(c).pt : { x: 904, y: 490 }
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
    this.catStartledUntil = performance.now() + 2200
  }

  pokeCharacter(charId: string): void {
    const a = this.actors.get(charId)
    if (!a) return
    a.loveUntil = performance.now() + 2000
    this.spawnHearts(a.x, a.y - 50)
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

  focusMeeting(): void {
    const cx = CONFERENCE_TABLE.x + CONFERENCE_TABLE.w / 2
    const cy = CONFERENCE_TABLE.y + CONFERENCE_TABLE.h / 2 - 6
    const targetScale = 1.12
    const baseScale = this.baseScale()
    const worldScale = baseScale * targetScale
    const tx = this.cssW / 2 - cx * worldScale
    const ty = this.cssH / 2 - cy * worldScale
    const centerOx = (this.cssW - WORLD_W * worldScale) / 2
    const centerOy = (this.cssH - WORLD_H * worldScale) / 2
    this.camAnim = { x: tx - centerOx, y: ty - centerOy, z: targetScale }
  }

  focusCharacter(charId: string): void {
    const a = this.actors.get(charId)
    if (!a) return
    const targetScale = Math.max(this.zoom, 1.12)
    const baseScale = this.baseScale()
    const worldScale = baseScale * targetScale
    const tx = this.cssW / 2 - a.x * worldScale
    const ty = this.cssH / 2 - a.y * worldScale
    const centerOx = (this.cssW - WORLD_W * worldScale) / 2
    const centerOy = (this.cssH - WORLD_H * worldScale) / 2
    this.camAnim = { x: tx - centerOx, y: ty - centerOy, z: targetScale }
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
    let bestD = 28
    for (const a of this.actors.values()) {
      const d = Math.hypot(p.x - a.x, p.y - (a.y - 24))
      if (d < bestD) { bestD = d; best = a.id }
    }
    return best
  }

  private deskAt(p: Pt): number | null {
    for (const d of DESK_SLOTS) {
      if (p.x >= d.x - 10 && p.x <= d.x + d.w + 10 && p.y >= d.y - 34 && p.y <= d.y + d.h + 14) return d.index
    }
    return null
  }

  private resize(): void {
    const parent = this.canvas.parentElement
    if (!parent) return
    this.cssW = Math.max(240, parent.clientWidth)
    this.cssH = Math.max(200, parent.clientHeight)
    this.dpr = Math.min(2, window.devicePixelRatio || 1)
    this.canvas.width = Math.round(this.cssW * this.dpr)
    this.canvas.height = Math.round(this.cssH * this.dpr)
    this.canvas.style.width = `${this.cssW}px`
    this.canvas.style.height = `${this.cssH}px`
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
        const overSpecial = pointInAnyRect(w, [OUTBOX_RECT, WHITEBOARD_RECT]) || deskIdx !== null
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
        this.cb.onSelect?.(hit, { additive: e.shiftKey })
        return
      }
      if (pointInAnyRect(w, [OUTBOX_RECT])) { this.cb.onOutboxClick?.(); return }
      if (pointInAnyRect(w, [WHITEBOARD_RECT])) { this.cb.onMeetingClick?.(); return }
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

  private occupantOfDesk(deskIndex: number): OfficeCharacter | null {
    return this.chars.find((c) => c.deskIndex === deskIndex) || null
  }

  private activeCollaborationLinks(): Array<[Pt, Pt]> {
    const links: Array<[Pt, Pt]> = []
    const activeGroups = this.groups.filter((g) => g.status === 'running').slice(0, 3)
    for (const g of activeGroups) {
      const mgr = this.actors.get(g.managerId)
      if (!mgr) continue
      for (const tid of (g.taskIds || []).slice(0, 5)) {
        const t = this.tasks.find((x) => x.id === tid)
        if (!t || !['running', 'queued'].includes(t.status)) continue
        const a = this.actors.get(t.characterId)
        if (a && a.id !== mgr.id) links.push([{ x: mgr.x, y: mgr.y - 6 }, { x: a.x, y: a.y - 6 }])
      }
    }
    return links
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

  // —— 绘制层 ——
  private ensureStaticLayer(): void {
    const key = `${this.settings.lighting || 'day'}`
    if (this.staticLayer && this.staticKey === key) return
    const pad = 48
    const c = document.createElement('canvas')
    c.width = WORLD_W + pad * 2
    c.height = WORLD_H + pad * 2
    const ctx = c.getContext('2d')!
    ctx.translate(pad, pad)

    // 深色立体底座与地毯式阴影，让办公室像一座漂浮沙盘
    ctx.save()
    ctx.shadowColor = 'rgba(0,0,0,0.48)'
    ctx.shadowBlur = 30
    ctx.shadowOffsetY = 16
    rr(ctx, 14, 14, WORLD_W - 28, WORLD_H - 28, 22)
    ctx.fillStyle = '#2b2b3c'
    ctx.fill()
    ctx.restore()

    // 房间地板与木纹
    for (const room of OFFICE_ROOMS) {
      const r = room.rect
      ctx.fillStyle = room.floor
      ctx.fillRect(r.x, r.y, r.w, r.h)
      ctx.strokeStyle = 'rgba(112, 86, 62, 0.10)'
      ctx.lineWidth = 1
      for (let y = r.y + 14; y < r.y + r.h; y += 14) {
        ctx.beginPath(); ctx.moveTo(r.x, y); ctx.lineTo(r.x + r.w, y); ctx.stroke()
        const shift = ((y / 14) % 3) * 37
        for (let x = r.x + 20 + shift; x < r.x + r.w; x += 92) {
          ctx.beginPath(); ctx.moveTo(x, y - 13); ctx.lineTo(x, y); ctx.stroke()
        }
      }
    }

    const rug = (x: number, y: number, w: number, h: number, col: string, alpha: number, border: string) => {
      ctx.save()
      ctx.globalAlpha = alpha
      rr(ctx, x, y, w, h, 12); ctx.fillStyle = col; ctx.fill()
      ctx.globalAlpha = Math.min(1, alpha * 1.6)
      ctx.strokeStyle = border; ctx.lineWidth = 2
      rr(ctx, x + 5, y + 5, w - 10, h - 10, 9); ctx.stroke()
      ctx.restore()
    }
    rug(54, 86, 420, 212, '#7f9dc4', 0.22, '#ffffff')
    rug(600, 86, 356, 212, '#b594d6', 0.20, '#ffffff')
    rug(92, 398, 376, 160, '#d39b54', 0.22, '#fff6e5')
    rug(596, 548, 190, 54, '#d98062', 0.38, '#fff4e8')

    // 会议室座椅（静态底，角色站在椅子前）
    for (const m of MEET_SPOTS) {
      ctx.fillStyle = 'rgba(0,0,0,0.10)'
      rr(ctx, m.x - 11, m.y - 6, 24, 20, 5); ctx.fill()
      ctx.fillStyle = '#6d7f96'
      rr(ctx, m.x - 11, m.y - 10, 22, 18, 5); ctx.fill()
      ctx.fillStyle = '#8ea2bd'
      rr(ctx, m.x - 9, m.y - 9, 18, 5, 3); ctx.fill()
    }

    // 室内门洞门槛条（温暖木地板压条）
    ctx.fillStyle = '#b99168'
    ctx.fillRect(190, 308, 60, 24)
    ctx.fillRect(460, 308, 64, 24)
    ctx.fillRect(700, 308, 60, 24)
    ctx.fillRect(550, 158, 24, 46)
    ctx.fillRect(550, 458, 24, 48)

    // 内墙（墙体主体 + 顶部亮边 + 底部踢脚线）
    for (const w of WALL_SEGMENTS.slice(4)) {
      ctx.fillStyle = '#efe4d2'
      ctx.fillRect(w.x, w.y, w.w, w.h)
      ctx.fillStyle = '#fffaf1'
      if (w.h <= 28) {
        ctx.fillRect(w.x, w.y + 2, w.w, 4)
        ctx.fillStyle = '#b7a088'
        ctx.fillRect(w.x, w.y + w.h - 4, w.w, 4)
      } else {
        ctx.fillRect(w.x + 2, w.y, 4, w.h)
        ctx.fillStyle = '#b7a088'
        ctx.fillRect(w.x + w.w - 5, w.y, 4, w.h)
      }
    }

    // 外墙
    for (const w of WALL_SEGMENTS.slice(0, 4)) {
      ctx.fillStyle = '#f5ecdd'
      ctx.fillRect(w.x, w.y, w.w, w.h)
      ctx.strokeStyle = '#c4ae92'
      ctx.lineWidth = 2
      ctx.strokeRect(w.x + 1, w.y + 1, w.w - 2, w.h - 2)
    }

    // 顶部四扇观景窗
    for (const win of [{ x: 84, w: 118 }, { x: 304, w: 118 }, { x: 636, w: 112 }, { x: 850, w: 108 }]) {
      ctx.fillStyle = '#8c6d4f'
      ctx.fillRect(win.x - 3, 6, win.w + 6, 28)
      ctx.fillStyle = '#ffffff'
      ctx.fillRect(win.x, 9, win.w, 22)
    }

    // 侧墙小幅挂画（放在左走廊窄墙边，不压房间标牌）
    ctx.fillStyle = '#8c6d4f'
    ctx.fillRect(26, 162, 12, 42)
    ctx.fillStyle = '#f4d4b8'
    ctx.fillRect(28, 166, 8, 34)

    // 白板外框（便签动态绘制）
    ctx.save()
    ctx.shadowColor = 'rgba(0,0,0,0.16)'; ctx.shadowBlur = 8; ctx.shadowOffsetY = 3
    rr(ctx, WHITEBOARD_RECT.x - 5, WHITEBOARD_RECT.y - 5, WHITEBOARD_RECT.w + 10, WHITEBOARD_RECT.h + 12, 7)
    ctx.fillStyle = '#6d5a49'; ctx.fill()
    ctx.restore()
    rr(ctx, WHITEBOARD_RECT.x, WHITEBOARD_RECT.y, WHITEBOARD_RECT.w, WHITEBOARD_RECT.h, 4)
    ctx.fillStyle = '#fbfaf6'; ctx.fill()

    // 墙带铭牌（嵌在横墙空段上，避开三个门洞、悬浮按钮与角色）
    this.drawWallPlaque(ctx, 38, 310, 88, '研发工坊', '#5b8def')
    this.drawWallPlaque(ctx, 264, 310, 106, '会议协作室', '#e09f3e')
    this.drawWallPlaque(ctx, 544, 310, 112, '设计与资料室', '#9b72cf')
    this.drawWallPlaque(ctx, 784, 310, 132, '茶水间 · 收发台', '#4db6a3')

    this.staticLayer = c
    this.staticKey = key
  }

  private drawWallPlaque(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, title: string, accent: string): void {
    ctx.save()
    ctx.shadowColor = 'rgba(50,35,20,0.18)'; ctx.shadowBlur = 4; ctx.shadowOffsetY = 1
    rr(ctx, x, y, w, 19, 5)
    ctx.fillStyle = '#fffaf1'
    ctx.fill()
    ctx.shadowBlur = 0; ctx.shadowOffsetY = 0
    ctx.strokeStyle = 'rgba(120, 96, 72, 0.22)'; ctx.lineWidth = 1; ctx.stroke()
    ctx.fillStyle = accent
    ctx.beginPath(); ctx.arc(x + 9, y + 9.5, 3, 0, Math.PI * 2); ctx.fill()
    ctx.font = '600 9.5px Inter, "PingFang SC", "Microsoft YaHei", sans-serif'
    ctx.fillStyle = '#4b3d36'
    ctx.textAlign = 'center'
    ctx.fillText(title, x + w / 2 + 4, y + 12.5, w - 20)
    ctx.textAlign = 'left'
    ctx.restore()
  }

  private render(now: number): void {
    this.updateParticles(now)
    this.ensureStaticLayer()
    const ctx = this.ctx
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0)
    // 沙盘外的夜幕蓝灰背景 + 微光晕
    const bg = ctx.createRadialGradient(this.cssW * 0.5, this.cssH * 0.45, 40, this.cssW * 0.5, this.cssH * 0.5, Math.max(this.cssW, this.cssH) * 0.75)
    bg.addColorStop(0, this.settings.lighting === 'night' ? '#283252' : '#2d3550')
    bg.addColorStop(1, '#191d2c')
    ctx.fillStyle = bg
    ctx.fillRect(0, 0, this.cssW, this.cssH)

    const s = this.worldScale()
    const ox = (this.cssW - WORLD_W * s) / 2 + this.panX
    const oy = (this.cssH - WORLD_H * s) / 2 + this.panY
    ctx.save()
    ctx.translate(ox, oy)
    ctx.scale(s, s)
    ctx.imageSmoothingEnabled = false

    ctx.drawImage(this.staticLayer!, -48, -48, WORLD_W + 96, WORLD_H + 96)
    ctx.imageSmoothingEnabled = true
    this.drawWindowsDynamic(ctx, now)
    this.drawWhiteboard(ctx, now)
    if (this.showLinks) this.drawCollaborationLinks(ctx, now)

    const items: Array<{ y: number; fn: () => void }> = []
    for (const d of DESK_SLOTS) {
      items.push({ y: d.y + d.h, fn: () => this.drawDesk(ctx, d, now) })
    }
    items.push({ y: CONFERENCE_TABLE.y + CONFERENCE_TABLE.h, fn: () => this.drawConferenceTable(ctx) })
    items.push({ y: SOFA_RECT.y + SOFA_RECT.h, fn: () => this.drawSofa(ctx, now) })
    items.push({ y: COFFEE_RECT.y + COFFEE_RECT.h, fn: () => this.drawCoffeeCounter(ctx, now) })
    items.push({ y: BOOKSHELF_RECT.y + BOOKSHELF_RECT.h, fn: () => this.drawBookshelf(ctx) })
    items.push({ y: OUTBOX_RECT.y + OUTBOX_RECT.h, fn: () => this.drawOutbox(ctx, now) })
    PLANTS.forEach((p, i) => items.push({ y: p.y + 8, fn: () => this.drawPlant(ctx, p, i) }))

    let dragged: { a: Actor; c: OfficeCharacter } | null = null
    for (const c of this.chars) {
      const a = this.actors.get(c.id)
      if (!a) continue
      if (this.pointer.draggingId === c.id) { dragged = { a, c }; continue }
      items.push({ y: a.y, fn: () => this.drawCharacter(ctx, a, c, now, false) })
    }
    items.sort((x, y) => x.y - y.y)
    for (const it of items) it.fn()

    if (dragged) this.drawCharacter(ctx, dragged.a, dragged.c, now, true)

    // 拖拽落点工位高亮
    if (this.pointer.draggingId && this.dragWorldPt) {
      const di = this.deskAt(this.dragWorldPt)
      if (di !== null) {
        const d = DESK_SLOTS[di]!
        ctx.save()
        ctx.strokeStyle = '#6bcb77'; ctx.lineWidth = 3; ctx.setLineDash([6, 4])
        rr(ctx, d.x - 6, d.y - 28, d.w + 12, d.h + 34, 10); ctx.stroke()
        ctx.restore()
      }
    }

    // 全息工作屏画在角色上方，不被遮挡
    for (const c of this.chars) {
      const a = this.actors.get(c.id)
      if (a && this.isBusy(c) && !a.moving && this.charAt({ x: a.x, y: a.y - 24 }) === c.id) this.drawHologram(ctx, a, c, now)
    }

    this.drawLighting(ctx)
    this.drawOverlays(ctx, now)
    ctx.restore()

    this.drawHoverCard(ctx)
  }

  private drawWindowsDynamic(ctx: CanvasRenderingContext2D, now: number): void {
    const wins = [{ x: 84, w: 118 }, { x: 304, w: 118 }, { x: 636, w: 112 }, { x: 850, w: 108 }]
    const lighting = this.settings.lighting || 'day'
    for (let i = 0; i < wins.length; i++) {
      const w = wins[i]!
      ctx.save()
      ctx.beginPath(); ctx.rect(w.x, 9, w.w, 22); ctx.clip()
      const sky = ctx.createLinearGradient(0, 9, 0, 31)
      if (lighting === 'day') { sky.addColorStop(0, '#7cc8f2'); sky.addColorStop(1, '#d9f2ff') }
      else if (lighting === 'sunset') { sky.addColorStop(0, '#f28c79'); sky.addColorStop(1, '#ffd88f') }
      else { sky.addColorStop(0, '#162244'); sky.addColorStop(1, '#3b5388') }
      ctx.fillStyle = sky; ctx.fillRect(w.x, 9, w.w, 22)
      if (lighting === 'night') {
        ctx.fillStyle = '#fff6c7'
        for (let s = 0; s < 5; s++) {
          const sx = w.x + 10 + ((s * 23) % (w.w - 18))
          const sy = 11 + ((s * 7) % 16)
          ctx.globalAlpha = 0.45 + 0.5 * Math.abs(Math.sin(now / 700 + s))
          ctx.fillRect(sx, sy, 2, 2)
        }
        ctx.globalAlpha = 1
        ctx.fillStyle = '#fff3b0'
        ctx.beginPath(); ctx.arc(w.x + w.w - 20, 18, 5, 0, Math.PI * 2); ctx.fill()
        ctx.fillStyle = '#273965'
        ctx.beginPath(); ctx.arc(w.x + w.w - 18, 16, 4.5, 0, Math.PI * 2); ctx.fill()
      } else {
        ctx.fillStyle = lighting === 'sunset' ? 'rgba(255,244,220,0.85)' : 'rgba(255,255,255,0.9)'
        for (let c = 0; c < 2; c++) {
          const cx = w.x + ((now * (0.006 + c * 0.003) + c * 64 + i * 37) % (w.w + 30)) - 15
          const cy = 14 + c * 8
          ellipse(ctx, cx, cy, 10, 3.2); ctx.fill()
          ellipse(ctx, cx + 6, cy + 1, 8, 2.6); ctx.fill()
        }
      }
      ctx.restore()
      // 窗框十字格
      ctx.fillStyle = '#f7efe2'
      ctx.fillRect(w.x + w.w / 2 - 1, 9, 2, 22)
      ctx.fillRect(w.x, 19, w.w, 2)
    }
  }

  private drawWhiteboard(ctx: CanvasRenderingContext2D, now: number): void {
    const r = WHITEBOARD_RECT
    ctx.save()
    ctx.font = '600 9px Inter, "PingFang SC", sans-serif'
    ctx.fillStyle = '#8d7b6b'
    ctx.fillText('协同白板 · 点击看板', r.x + 8, r.y + 11)
    // 磁吸装饰
    ctx.fillStyle = '#e76f51'; ctx.beginPath(); ctx.arc(r.x + r.w - 12, r.y + 8, 2.5, 0, Math.PI * 2); ctx.fill()

    const groups = this.groups.filter((g) => !['done', 'stopped', 'failed'].includes(g.status)).slice(0, 2)
    let notes: Array<{ title: string; status: string; color: string }> = []
    for (const g of groups) {
      if (g.status === 'planning') notes.push({ title: '主管拆单中', status: 'running', color: '#9b72cf' })
      for (const id of g.taskIds.slice(0, 8)) {
        const t = this.tasks.find((x) => x.id === id)
        if (t) notes.push({ title: t.title, status: t.status, color: this.chars.find((c) => c.id === t.characterId)?.avatar.shirt || '#5b8def' })
      }
    }
    if (!notes.length) notes = this.tasks.filter((t) => t.groupId).slice(0, 6).map((t) => ({ title: t.title, status: t.status, color: '#5b8def' }))
    const paperCols = ['#ffe8a3', '#ffd4dc', '#cdeedd', '#d8e7ff', '#eadbff']
    for (let i = 0; i < Math.min(8, notes.length); i++) {
      const n = notes[i]!
      const col = i % 4
      const row = Math.floor(i / 4)
      const nx = r.x + 8 + col * 43
      const ny = r.y + 16 + row * 22
      ctx.fillStyle = paperCols[i % paperCols.length]!
      rr(ctx, nx, ny, 39, 18, 2); ctx.fill()
      ctx.fillStyle = n.status === 'done' ? '#6bcb77' : n.status === 'running' ? '#5b8def' : n.color
      ctx.fillRect(nx, ny, 3, 18)
      ctx.font = '500 7.5px Inter, "PingFang SC", sans-serif'
      ctx.fillStyle = '#4b3d3a'
      const label = n.title.replace(/\s+/g, '').slice(0, 4)
      ctx.fillText(label || '子任务', nx + 5, ny + 12)
    }
    // 画笔槽
    ctx.fillStyle = '#9b8a79'; ctx.fillRect(r.x + 30, r.y + r.h + 2, 60, 3)
    ctx.fillStyle = '#5b8def'; ctx.fillRect(r.x + 38, r.y + r.h, 16, 2)
    void now
    ctx.restore()
  }

  private drawCollaborationLinks(ctx: CanvasRenderingContext2D, now: number): void {
    const links = this.activeCollaborationLinks()
    if (!links.length) return
    ctx.save()
    ctx.lineWidth = 1.6
    ctx.setLineDash([5, 6])
    ctx.lineDashOffset = -(now / 50) % 11
    for (const [a, b] of links) {
      ctx.strokeStyle = 'rgba(120, 140, 255, 0.34)'
      ctx.beginPath()
      ctx.moveTo(a.x, a.y)
      ctx.quadraticCurveTo((a.x + b.x) / 2, Math.min(a.y, b.y) - 26, b.x, b.y)
      ctx.stroke()
      // 沿曲线移动的小光点
      const t = ((now / 1800) % 1)
      const px = (1 - t) * (1 - t) * a.x + 2 * (1 - t) * t * ((a.x + b.x) / 2) + t * t * b.x
      const py = (1 - t) * (1 - t) * a.y + 2 * (1 - t) * t * (Math.min(a.y, b.y) - 26) + t * t * b.y
      ctx.fillStyle = '#ffd166'
      ctx.beginPath(); ctx.arc(px, py, 2.6, 0, Math.PI * 2); ctx.fill()
    }
    ctx.restore()
  }

  private drawDesk(ctx: CanvasRenderingContext2D, d: DeskSlot, now: number): void {
    const owner = this.occupantOfDesk(d.index)
    const phase = owner?.runtime?.phase || 'idle'
    const shirt = owner?.avatar.shirt || '#8d99ae'

    // 地板投影
    ctx.fillStyle = 'rgba(60, 40, 20, 0.13)'
    rr(ctx, d.x + 3, d.y + 6, d.w, d.h + 2, 6); ctx.fill()
    // 桌腿
    ctx.fillStyle = '#6e4d34'
    ctx.fillRect(d.x + 5, d.y + d.h - 6, 6, 8)
    ctx.fillRect(d.x + d.w - 11, d.y + d.h - 6, 6, 8)
    // 桌面侧面厚度
    ctx.fillStyle = '#a7754e'
    rr(ctx, d.x, d.y + 4, d.w, d.h - 6, 5); ctx.fill()
    // 桌面顶面
    ctx.fillStyle = owner ? '#d5a476' : '#c7ad8e'
    rr(ctx, d.x, d.y - 3, d.w, d.h - 7, 6); ctx.fill()
    ctx.strokeStyle = 'rgba(255,248,235,0.55)'; ctx.lineWidth = 1.2
    rr(ctx, d.x + 1, d.y - 2, d.w - 2, d.h - 10, 5); ctx.stroke()

    // 显示器居中在座位正前方，键盘正对角色双手
    const cx = d.seatX
    ctx.fillStyle = owner ? 'rgba(60,52,80,0.20)' : 'rgba(60,52,80,0.08)'
    rr(ctx, cx - 21, d.y + 13, 42, 11, 3); ctx.fill()

    ctx.fillStyle = '#4b5064'
    ctx.fillRect(cx - 2, d.y + 6, 4, 8)
    ctx.fillRect(cx - 8, d.y + 12, 16, 3)
    rr(ctx, cx - 19, d.y - 12, 38, 23, 4)
    ctx.fillStyle = '#2b3042'; ctx.fill()
    this.drawMonitorScreen(ctx, cx - 16, d.y - 9, 32, 16, phase, now, owner ? shirt : '')

    // 键盘
    rr(ctx, cx - 14, d.y + 15, 28, 8, 2)
    ctx.fillStyle = '#f5efe6'; ctx.fill()
    ctx.fillStyle = '#c8bfb3'
    for (let k = 0; k < 7; k++) ctx.fillRect(cx - 12 + k * 3.5, d.y + 17, 2, 3)

    // 水杯与小摆件
    ctx.fillStyle = owner ? shirt : '#d99b82'
    rr(ctx, d.x + d.w - 15, d.y + 9, 8, 9, 2); ctx.fill()
    ctx.fillStyle = 'rgba(255,255,255,0.55)'
    ctx.fillRect(d.x + d.w - 13, d.y + 11, 2, 4)

    // 桌角便利贴/绿植
    ctx.fillStyle = '#ffe28a'
    ctx.fillRect(d.x + d.w - 27, d.y + 22, 7, 5)

    if (!owner) {
      const pulse = 0.55 + 0.35 * Math.sin(now / 480 + d.index)
      ctx.save()
      ctx.globalAlpha = pulse
      ctx.strokeStyle = '#4db6a3'; ctx.lineWidth = 1.6; ctx.setLineDash([4, 3])
      rr(ctx, d.x + 48, d.y + 3, 46, 12, 5); ctx.stroke()
      ctx.restore()
      ctx.font = '600 8px Inter, "PingFang SC", sans-serif'
      ctx.fillStyle = '#2f7d6d'
      ctx.textAlign = 'center'
      ctx.fillText('+ 空工位', d.x + 71, d.y + 12)
      ctx.textAlign = 'left'
    }
  }

  private drawMonitorScreen(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, phase: string, now: number, shirt: string): void {
    const busy = ['thinking', 'research', 'writing', 'command', 'executing'].includes(phase)
    ctx.save()
    ctx.fillStyle = phase === 'waiting' ? '#f4a261' : phase === 'error' ? '#8c2d3a' : busy ? '#1b2336' : '#3c526e'
    ctx.fillRect(x, y, w, h)
    if (phase === 'idle') {
      ctx.fillStyle = shirt || '#6b8fc7'
      ctx.globalAlpha = 0.5
      ctx.beginPath(); ctx.moveTo(x, y + h); ctx.lineTo(x + 10, y + 5); ctx.lineTo(x + 19, y + 12); ctx.lineTo(x + 26, y + 3); ctx.lineTo(x + w, y + h); ctx.fill()
      ctx.globalAlpha = 1
    } else if (phase === 'thinking') {
      ctx.fillStyle = '#a78bfa'
      for (let i = 0; i < 5; i++) {
        const bh = 3 + Math.abs(Math.sin(now / 260 + i * 0.9)) * (h - 6)
        ctx.fillRect(x + 4 + i * 5, y + h - 3 - bh, 3, bh)
      }
    } else if (phase === 'research') {
      ctx.fillStyle = '#63c5f4'
      for (let i = 0; i < 4; i++) ctx.fillRect(x + 3, y + 3 + i * 3.2, 10 + ((i * 7 + Math.floor(now / 350)) % 15), 1.8)
      ctx.strokeStyle = '#ffd166'; ctx.lineWidth = 1.4
      ctx.beginPath(); ctx.arc(x + w - 8, y + h / 2, 4, 0, Math.PI * 2); ctx.stroke()
    } else if (phase === 'writing') {
      const cols = ['#8be9fd', '#f1fa8c', '#ff79c6', '#50fa7b']
      for (let i = 0; i < 5; i++) {
        const off = (Math.floor(now / 420) + i) % 6
        ctx.fillStyle = cols[i % cols.length]!
        ctx.fillRect(x + 3 + (off % 2) * 4, y + 2 + i * 2.8, 12 + (off * 3) % 14, 1.8)
      }
    } else if (phase === 'command') {
      ctx.fillStyle = '#7bf1a8'
      ctx.font = '600 7px monospace'
      ctx.fillText('>', x + 3, y + 7)
      ctx.fillRect(x + 10, y + 5, 14 * ((now % 1400) / 1400) + 2, 2)
      ctx.fillStyle = 'rgba(123,241,168,0.4)'
      ctx.fillRect(x + 3, y + 11, 22, 1.5)
    } else if (phase === 'waiting' || phase === 'error') {
      ctx.fillStyle = '#ffffff'
      ctx.font = '800 12px Inter, sans-serif'
      ctx.textAlign = 'center'
      ctx.fillText(phase === 'waiting' ? '?' : '!', x + w / 2, y + 12)
      ctx.textAlign = 'left'
    }
    ctx.restore()
  }

  private drawConferenceTable(ctx: CanvasRenderingContext2D): void {
    const r = CONFERENCE_TABLE
    ctx.save()
    ctx.shadowColor = 'rgba(60,40,20,0.20)'; ctx.shadowBlur = 10; ctx.shadowOffsetY = 6
    rr(ctx, r.x, r.y, r.w, r.h, 24)
    ctx.fillStyle = '#9f714a'; ctx.fill()
    ctx.restore()
    rr(ctx, r.x, r.y - 3, r.w, r.h - 5, 23)
    ctx.fillStyle = '#c89564'; ctx.fill()
    ctx.strokeStyle = '#e8bf91'; ctx.lineWidth = 2; ctx.stroke()
    // 中央桌旗
    rr(ctx, r.x + 26, r.y + r.h / 2 - 9, r.w - 52, 18, 6)
    ctx.fillStyle = 'rgba(90, 125, 168, 0.24)'; ctx.fill()
    // 小绿植花瓶与四个本子/杯子
    ctx.fillStyle = '#e8e2d8'; ctx.beginPath(); ctx.arc(r.x + r.w / 2, r.y + r.h / 2, 9, 0, Math.PI * 2); ctx.fill()
    ctx.fillStyle = '#5fa87c'
    for (let i = 0; i < 4; i++) {
      ctx.beginPath(); ctx.ellipse(r.x + r.w / 2 + Math.cos(i * 1.6) * 5, r.y + r.h / 2 + Math.sin(i * 1.6) * 5, 4, 2.5, i, 0, Math.PI * 2); ctx.fill()
    }
    const pads = [[r.x + 44, r.y + 16], [r.x + r.w - 72, r.y + 16], [r.x + 44, r.y + r.h - 28], [r.x + r.w - 72, r.y + r.h - 28]]
    for (const [px, py] of pads) {
      rr(ctx, px, py, 24, 12, 2); ctx.fillStyle = '#f7f3ec'; ctx.fill()
      ctx.fillStyle = '#8b7cf6'; ctx.fillRect(px, py, 24, 2)
    }
  }

  private drawSofa(ctx: CanvasRenderingContext2D, now: number): void {
    const r = SOFA_RECT
    ctx.fillStyle = 'rgba(60,40,20,0.14)'
    rr(ctx, r.x + 3, r.y + 6, r.w, r.h, 12); ctx.fill()
    // 靠背与扶手
    ctx.fillStyle = '#3b8f82'
    rr(ctx, r.x, r.y - 6, r.w, r.h - 4, 12); ctx.fill()
    ctx.fillStyle = '#4db6a3'
    rr(ctx, r.x + 4, r.y + 2, r.w - 8, r.h - 14, 9); ctx.fill()
    ctx.strokeStyle = 'rgba(255,255,255,0.24)'; ctx.lineWidth = 1.5
    ctx.beginPath(); ctx.moveTo(r.x + r.w / 2, r.y + 5); ctx.lineTo(r.x + r.w / 2, r.y + r.h - 14); ctx.stroke()
    // 抱枕
    ctx.fillStyle = '#ffd166'
    rr(ctx, r.x + 10, r.y + 8, 22, 18, 5); ctx.fill()
    ctx.fillStyle = '#ff9eb5'
    rr(ctx, r.x + r.w - 34, r.y + 8, 22, 18, 5); ctx.fill()

    // 沙发上睡着的橘猫：会呼吸，庆祝时会惊醒
    const startled = performance.now() < this.catStartledUntil
    const breath = Math.sin(now / 700) * 0.8
    const cx = r.x + 52
    const cy = r.y + 22
    ctx.save()
    ctx.fillStyle = '#eb9d4f'
    ctx.beginPath(); ctx.ellipse(cx, cy, startled ? 11 : 14, startled ? 8 : 8.5 + breath * 0.3, 0, 0, Math.PI * 2); ctx.fill()
    // 尾巴
    ctx.strokeStyle = '#d88435'; ctx.lineWidth = 3.5; ctx.lineCap = 'round'
    ctx.beginPath()
    ctx.moveTo(cx - 10, cy + 2)
    ctx.quadraticCurveTo(cx - 20, cy + (startled ? -10 : Math.sin(now / 900) * 3), cx - 15, cy - 5)
    ctx.stroke()
    // 猫头与耳朵
    ctx.fillStyle = '#f2ab60'
    ctx.beginPath(); ctx.arc(cx + 10, cy - 3, 7, 0, Math.PI * 2); ctx.fill()
    ctx.beginPath(); ctx.moveTo(cx + 4, cy - 8); ctx.lineTo(cx + 6, cy - 14); ctx.lineTo(cx + 10, cy - 9); ctx.fill()
    ctx.beginPath(); ctx.moveTo(cx + 11, cy - 9); ctx.lineTo(cx + 15, cy - 14); ctx.lineTo(cx + 17, cy - 7); ctx.fill()
    if (startled) {
      ctx.fillStyle = '#3b2b24'; ctx.fillRect(cx + 7, cy - 5, 2, 2); ctx.fillRect(cx + 12, cy - 5, 2, 2)
      ctx.fillStyle = '#e76f51'; ctx.font = '800 11px Inter, sans-serif'; ctx.fillText('!', cx + 4, cy - 18)
    } else {
      ctx.strokeStyle = '#5c3b25'; ctx.lineWidth = 1.2
      ctx.beginPath(); ctx.moveTo(cx + 6, cy - 3); ctx.lineTo(cx + 9, cy - 3); ctx.moveTo(cx + 12, cy - 3); ctx.lineTo(cx + 15, cy - 3); ctx.stroke()
    }
    ctx.restore()
  }

  private drawCoffeeCounter(ctx: CanvasRenderingContext2D, now: number): void {
    const r = COFFEE_RECT
    ctx.fillStyle = 'rgba(60,40,20,0.13)'
    rr(ctx, r.x + 3, r.y + 6, r.w, r.h, 6); ctx.fill()
    ctx.fillStyle = '#8b6244'
    rr(ctx, r.x, r.y, r.w, r.h, 5); ctx.fill()
    ctx.fillStyle = '#efe8dc'
    rr(ctx, r.x - 2, r.y - 3, r.w + 4, 10, 4); ctx.fill()
    // 咖啡机
    ctx.fillStyle = '#3b3f52'
    rr(ctx, r.x + 18, r.y - 18, 36, 21, 4); ctx.fill()
    ctx.fillStyle = '#ffd166'; ctx.fillRect(r.x + 22, r.y - 14, 6, 3); ctx.fillStyle = '#6bcb77'; ctx.fillRect(r.x + 32, r.y - 14, 5, 3)
    ctx.fillStyle = '#f7f3eb'; ctx.fillRect(r.x + 27, r.y - 6, 10, 7)
    // 蒸汽
    ctx.strokeStyle = 'rgba(255,255,255,0.65)'; ctx.lineWidth = 1.4
    for (let i = 0; i < 2; i++) {
      ctx.beginPath()
      for (let k = 0; k < 6; k++) {
        const sx = r.x + 30 + i * 4 + Math.sin(now / 350 + k * 0.8 + i) * 2
        const sy = r.y - 8 - k * 2.5
        if (k === 0) ctx.moveTo(sx, sy); else ctx.lineTo(sx, sy)
      }
      ctx.stroke()
    }
    // 杯架与茶罐
    const jars = ['#e76f51', '#4db6a3', '#e9c46a', '#9b72cf']
    jars.forEach((col, i) => {
      ctx.fillStyle = col
      rr(ctx, r.x + 66 + i * 11, r.y - 10, 8, 10, 2); ctx.fill()
    })
  }

  private drawBookshelf(ctx: CanvasRenderingContext2D): void {
    const r = BOOKSHELF_RECT
    ctx.fillStyle = 'rgba(60,40,20,0.13)'
    ctx.fillRect(r.x + 3, r.y + 5, r.w, r.h)
    ctx.fillStyle = '#7d5a40'
    rr(ctx, r.x, r.y - 2, r.w, r.h + 4, 4); ctx.fill()
    ctx.fillStyle = '#5b3f2c'
    ctx.fillRect(r.x + 4, r.y + 2, r.w - 8, r.h - 2)
    const cols = ['#e76f51', '#e9c46a', '#2a9d8f', '#457b9d', '#9b72cf', '#f4a261', '#6bcb77']
    let x = r.x + 6
    let i = 0
    while (x < r.x + r.w - 8) {
      const bw = 5 + (i % 3) * 2
      ctx.fillStyle = cols[i % cols.length]!
      ctx.fillRect(x, r.y + 3 + (i % 2), bw, r.h - 7 - (i % 2))
      x += bw + 1.5
      i++
    }
    // 奖杯
    ctx.fillStyle = '#f4c95d'
    ctx.beginPath(); ctx.arc(r.x + r.w - 10, r.y - 5, 4, 0, Math.PI * 2); ctx.fill()
  }

  private drawOutbox(ctx: CanvasRenderingContext2D, now: number): void {
    const r = OUTBOX_RECT
    const count = this.tasks.filter((t) => t.status === 'done' && t.deliverables?.length).length
    const hasNew = this.particles.length > 0
    ctx.save()
    ctx.fillStyle = 'rgba(40,60,50,0.16)'
    rr(ctx, r.x + 3, r.y + 7, r.w, r.h, 8); ctx.fill()
    // 发光外沿
    ctx.shadowColor = hasNew ? 'rgba(77, 230, 170, 0.8)' : 'rgba(77, 182, 163, 0.45)'
    ctx.shadowBlur = hasNew ? 22 : 12
    ctx.fillStyle = '#2d6f66'
    rr(ctx, r.x, r.y, r.w, r.h, 10); ctx.fill()
    ctx.shadowBlur = 0
    ctx.fillStyle = '#3c8c80'
    rr(ctx, r.x + 4, r.y + 4, r.w - 8, r.h - 10, 8); ctx.fill()
    // 文件托盘与叠起来的成果卡
    ctx.fillStyle = '#e8f5f0'
    rr(ctx, r.x + 14, r.y + 14, 56, 26, 4); ctx.fill()
    const sheets = Math.min(6, Math.max(1, count || 1))
    for (let i = 0; i < sheets; i++) {
      ctx.fillStyle = i === sheets - 1 ? '#fffdf7' : '#d7ece4'
      rr(ctx, r.x + 16 + i, r.y + 16 - i * 2.2, 52, 20, 3); ctx.fill()
      ctx.strokeStyle = 'rgba(45,111,102,0.2)'; ctx.lineWidth = 0.8; ctx.stroke()
    }
    if (count > 0) {
      ctx.fillStyle = '#2d6f66'
      ctx.font = '700 8px Inter, "PingFang SC", sans-serif'
      ctx.fillText('DONE', r.x + 27, r.y + 31)
    }
    // 发光投递口
    ctx.fillStyle = '#ffd166'
    rr(ctx, r.x + 82, r.y + 16, 22, 22, 6); ctx.fill()
    ctx.fillStyle = '#8a6414'
    ctx.font = '800 12px Inter, sans-serif'
    ctx.textAlign = 'center'; ctx.fillText('⇩', r.x + 93, r.y + 31); ctx.textAlign = 'left'

    // 标牌
    const label = `成果收发台 · ${count}`
    ctx.font = '600 10px Inter, "PingFang SC", sans-serif'
    const tw = Math.max(96, ctx.measureText(label).width + 22)
    rr(ctx, r.x + (r.w - tw) / 2, r.y - 17, tw, 18, 8)
    ctx.fillStyle = '#fffaf0'; ctx.fill()
    ctx.strokeStyle = 'rgba(45,111,102,0.3)'; ctx.lineWidth = 1; ctx.stroke()
    ctx.fillStyle = '#2d6f66'
    ctx.fillText(label, r.x + (r.w - tw) / 2 + 11, r.y - 4)
    void now
    ctx.restore()
  }

  private drawPlant(ctx: CanvasRenderingContext2D, p: Pt, seed: number): void {
    ctx.save()
    ctx.fillStyle = 'rgba(50,40,20,0.14)'
    ellipse(ctx, p.x + 2, p.y + 8, 11, 5); ctx.fill()
    // 叶子
    const greens = ['#4f9d69', '#63b578', '#3f8859', '#7bc98f']
    for (let i = 0; i < 6; i++) {
      const a = (i / 6) * Math.PI * 2 + seed * 0.4
      ctx.fillStyle = greens[(i + seed) % greens.length]!
      ctx.beginPath()
      ctx.ellipse(p.x + Math.cos(a) * 5, p.y - 6 + Math.sin(a) * 4, 7.5, 4, a, 0, Math.PI * 2)
      ctx.fill()
    }
    // 花盆
    ctx.fillStyle = '#c97b57'
    ctx.beginPath()
    ctx.moveTo(p.x - 9, p.y); ctx.lineTo(p.x + 9, p.y); ctx.lineTo(p.x + 6.5, p.y + 11); ctx.lineTo(p.x - 6.5, p.y + 11)
    ctx.closePath(); ctx.fill()
    ctx.fillStyle = '#de946e'
    ctx.fillRect(p.x - 10, p.y - 2, 20, 4)
    ctx.restore()
  }

  private drawCharacter(ctx: CanvasRenderingContext2D, a: Actor, c: OfficeCharacter, now: number, isDragging: boolean): void {
    const phase = c.runtime?.phase || 'idle'
    const mood: SpriteMood = a.loveUntil > now ? 'love' : a.localBubble && !this.isBusy(c) ? 'happy' : moodForPhase(phase)
    const frame = a.moving ? Math.floor(now / 150) % 4 : 0
    const sp = getSpriteCanvas(c.avatar, a.dir, frame, mood, a.sitting)
    ctx.save()
    // 脚下阴影
    ctx.fillStyle = isDragging ? 'rgba(0,0,0,0.10)' : 'rgba(42,30,25,0.22)'
    ellipse(ctx, a.x, a.y + 2, isDragging ? 14 : 17, isDragging ? 5 : 6); ctx.fill()

    if (c.runtime?.phase === 'meeting' && c.runtime.speaking && !a.moving) {
      const pulse = 0.5 + 0.5 * Math.sin(now / 260)
      ctx.save()
      ctx.strokeStyle = `rgba(233, 180, 76, ${0.45 + pulse * 0.4})`
      ctx.lineWidth = 2.2
      ellipse(ctx, a.x, a.y + 2, 23 + pulse * 5, 10 + pulse * 2); ctx.stroke()
      ctx.globalAlpha = 0.75
      ctx.fillStyle = '#f4c95d'
      for (let k = 0; k < 3; k++) {
        const wave = ((now / 500) + k / 3) % 1
        ctx.globalAlpha = (1 - wave) * 0.85
        ellipse(ctx, a.x + 16 + wave * 10, a.y - 36 - wave * 6, 2.2, 2.2)
        ctx.fill()
      }
      ctx.restore()
    }

    // 选中/悬停光圈
    if (a.selAmt > 0.02 || a.hoverAmt > 0.02) {
      ctx.save()
      ctx.globalAlpha = Math.max(a.selAmt, a.hoverAmt * 0.65)
      ctx.strokeStyle = c.avatar.accent
      ctx.lineWidth = a.selAmt > 0.4 ? 2.6 : 1.8
      if (a.selAmt > 0.4) { ctx.setLineDash([7, 4]); ctx.lineDashOffset = -(now / 60) % 11 }
      ellipse(ctx, a.x, a.y + 2, 24, 10); ctx.stroke()
      ctx.restore()
    }

    if (!sp) { ctx.restore(); return }
    const drawH = SPRITE_H * 1.72
    const drawW = SPRITE_W * 1.72
    const footY = a.y + (a.sitting ? 18 : 5) + (isDragging ? -14 : 0)
    const idleBob = !a.moving && !this.reducedMotion ? Math.sin(now / 520 + a.bobOffset) * 1.1 : 0
    const walkBob = a.moving && !this.reducedMotion ? -Math.abs(Math.sin(now / 110)) * 2.5 : 0
    const dx = Math.round(a.x - drawW / 2)
    const dy = Math.round(footY - drawH + idleBob + walkBob)
    ctx.imageSmoothingEnabled = false
    ctx.drawImage(sp, dx, dy, drawW, drawH)

    // 咖啡/书本小道具图标在角色手边
    if (a.idleSpot?.kind === 'coffee' && !a.moving && !this.isBusy(c)) {
      ctx.fillStyle = '#fffaf0'; rr(ctx, a.x + 13, a.y - 20, 7, 8, 2); ctx.fill()
      ctx.strokeStyle = '#fffaf0'; ctx.lineWidth = 1.5
      ctx.beginPath(); ctx.arc(a.x + 20, a.y - 16, 2.5, -1.2, 1.2); ctx.stroke()
    } else if (a.idleSpot?.kind === 'read' && !a.moving && !this.isBusy(c)) {
      ctx.fillStyle = '#e76f51'; ctx.fillRect(a.x - 4, a.y - 22, 13, 8)
      ctx.fillStyle = '#fffaf0'; ctx.fillRect(a.x - 3, a.y - 21, 5, 6); ctx.fillRect(a.x + 2, a.y - 21, 5, 6)
    }
    ctx.restore()
  }

  private drawHologram(ctx: CanvasRenderingContext2D, a: Actor, c: OfficeCharacter, now: number): void {
    const phase = c.runtime?.phase || 'thinking'
    const x = a.x + 25
    const y = a.y - 44 + Math.sin(now / 600 + a.bobOffset) * 1.5
    ctx.save()
    ctx.shadowColor = c.avatar.accent; ctx.shadowBlur = 10
    rr(ctx, x, y, 40, 28, 6)
    ctx.fillStyle = 'rgba(22, 28, 46, 0.90)'
    ctx.fill()
    ctx.shadowBlur = 0
    ctx.strokeStyle = c.avatar.accent; ctx.lineWidth = 1.1
    ctx.stroke()
    this.drawMonitorScreen(ctx, x + 4, y + 5, 32, 17, phase, now + 300, c.avatar.shirt)
    // 全息底座小光锥
    ctx.fillStyle = c.avatar.accent + '44'
    ctx.beginPath(); ctx.moveTo(x + 14, y + 28); ctx.lineTo(x + 26, y + 28); ctx.lineTo(x + 31, y + 35); ctx.lineTo(x + 9, y + 35); ctx.closePath(); ctx.fill()
    ctx.restore()
  }

  private drawLighting(ctx: CanvasRenderingContext2D): void {
    const lighting = this.settings.lighting || 'day'
    if (lighting === 'day') {
      // 窗外斜射的柔和光束与浮尘
      ctx.save()
      ctx.fillStyle = 'rgba(255, 246, 214, 0.12)'
      for (const wx of [90, 310, 642, 856]) {
        ctx.beginPath(); ctx.moveTo(wx, 30); ctx.lineTo(wx + 95, 30); ctx.lineTo(wx + 170, 230); ctx.lineTo(wx + 50, 230); ctx.closePath(); ctx.fill()
      }
      ctx.restore()
      return
    }
    ctx.save()
    if (lighting === 'sunset') {
      ctx.fillStyle = 'rgba(255, 142, 72, 0.13)'
      ctx.fillRect(20, 20, WORLD_W - 40, WORLD_H - 40)
    } else {
      ctx.fillStyle = 'rgba(18, 26, 58, 0.46)'
      ctx.fillRect(20, 20, WORLD_W - 40, WORLD_H - 40)
      ctx.globalCompositeOperation = 'screen'
    }
    const pools: Array<[number, number, number, string]> = []
    for (const d of DESK_SLOTS) {
      const owner = this.occupantOfDesk(d.index)
      const busy = owner && this.isBusy(owner)
      pools.push([d.x + d.w / 2, d.y + 18, busy ? 125 : 85, busy ? 'rgba(255, 214, 145, 0.34)' : 'rgba(255, 214, 145, 0.18)'])
    }
    pools.push([280, 468, 175, 'rgba(255, 220, 160, 0.30)'], [902, 374, 115, 'rgba(255, 204, 130, 0.32)'], [690, 516, 95, 'rgba(255, 210, 140, 0.22)'])
    for (const [x, y, r, col] of pools) {
      const g = ctx.createRadialGradient(x, y, 4, x, y, r)
      g.addColorStop(0, col)
      g.addColorStop(1, 'rgba(255,200,120,0)')
      ctx.fillStyle = g
      ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill()
    }
    ctx.restore()
  }

  private bubbleRect(ctx: CanvasRenderingContext2D, cx: number, bottomY: number, text: string, maxW = 196): { r: Rect; lines: string[] } {
    ctx.save()
    ctx.font = '500 11px Inter, "PingFang SC", "Microsoft YaHei", sans-serif'
    const lines = wrapLines(ctx, text, maxW - 22, 2)
    let maxLineW = 0
    for (const l of lines) maxLineW = Math.max(maxLineW, ctx.measureText(l).width)
    ctx.restore()
    const w = Math.max(48, Math.min(maxW, maxLineW + 26))
    const h = lines.length * 15 + 11
    return { r: { x: cx - w / 2, y: bottomY - h, w, h }, lines }
  }

  private paintBubble(ctx: CanvasRenderingContext2D, rect: Rect, lines: string[], accent: string, isAlert: boolean, anchorX: number, tailSide: 'down' | 'left' | 'right' = 'down'): void {
    ctx.save()
    ctx.shadowColor = 'rgba(20, 20, 40, 0.22)'; ctx.shadowBlur = 10; ctx.shadowOffsetY = 3
    rr(ctx, rect.x, rect.y, rect.w, rect.h, 10)
    ctx.fillStyle = isAlert ? '#fff2df' : '#fffaf2'
    ctx.fill()
    ctx.shadowBlur = 0; ctx.shadowOffsetY = 0
    ctx.strokeStyle = accent; ctx.lineWidth = 1.2; ctx.stroke()
    // 小尾巴（朝下或朝左右侧边）
    ctx.fillStyle = isAlert ? '#fff2df' : '#fffaf2'
    ctx.beginPath()
    if (tailSide === 'left') {
      const ty = Math.max(rect.y + 10, Math.min(rect.y + rect.h - 10, anchorX))
      ctx.moveTo(rect.x + 1, ty - 5); ctx.lineTo(rect.x + 1, ty + 5); ctx.lineTo(rect.x - 6, ty)
    } else if (tailSide === 'right') {
      const ty = Math.max(rect.y + 10, Math.min(rect.y + rect.h - 10, anchorX))
      ctx.moveTo(rect.x + rect.w - 1, ty - 5); ctx.lineTo(rect.x + rect.w - 1, ty + 5); ctx.lineTo(rect.x + rect.w + 6, ty)
    } else {
      const tx = Math.max(rect.x + 10, Math.min(rect.x + rect.w - 12, anchorX))
      ctx.moveTo(tx - 5, rect.y + rect.h - 1); ctx.lineTo(tx + 5, rect.y + rect.h - 1); ctx.lineTo(tx, rect.y + rect.h + 6)
    }
    ctx.closePath()
    ctx.fill()
    // 左侧色点
    ctx.fillStyle = accent
    ctx.beginPath(); ctx.arc(rect.x + 10, rect.y + 10, 2.8, 0, Math.PI * 2); ctx.fill()
    ctx.font = '500 11px Inter, "PingFang SC", "Microsoft YaHei", sans-serif'
    ctx.fillStyle = isAlert ? '#7a4419' : '#332b3d'
    for (let i = 0; i < lines.length; i++) ctx.fillText(lines[i]!, rect.x + 16, rect.y + 15 + i * 15)
    ctx.restore()
  }

  private drawOverlays(ctx: CanvasRenderingContext2D, now: number): void {
    const placed: Rect[] = []
    const items: Array<{ a: Actor; c: OfficeCharacter; cy: number }> = []
    for (const c of this.chars) {
      const a = this.actors.get(c.id)
      if (a) items.push({ a, c, cy: a.y })
    }
    items.sort((x, y) => x.cy - y.cy)

    for (const { a, c } of items) {
      const rt = c.runtime
      const phase = rt?.phase || 'idle'
      const meta = OFFICE_PHASE_META[phase] || OFFICE_PHASE_META.idle
      const footY = a.y + (a.sitting ? 18 : 5)
      const spriteTop = footY - SPRITE_H * 1.72

      ctx.save()
      // 名牌胶囊
      ctx.font = '600 10.5px Inter, "PingFang SC", "Microsoft YaHei", sans-serif'
      const nameText = c.name
      const nameW = ctx.measureText(nameText).width
      const showModel = this.selected.has(c.id) || this.hoveredId === c.id
      const mText = showModel ? shortModelName(rt?.model || c.model || '') : ''
      const mW = mText ? Math.min(92, ctx.measureText(mText).width + 12) : 0
      const mgrBadgeW = c.isManager ? 30 : 0
      const pillW = Math.ceil(nameW + 30 + mgrBadgeW + (mW ? mW + 4 : 0))
      const px = Math.max(18, Math.min(WORLD_W - pillW - 18, a.x - pillW / 2))
      const py = Math.max(48, spriteTop - (this.selected.has(c.id) ? 18 : 15))
      ctx.fillStyle = 'rgba(28, 31, 48, 0.90)'
      rr(ctx, px, py, pillW, 19, 9.5); ctx.fill()
      ctx.strokeStyle = this.selected.has(c.id) ? c.avatar.accent : 'rgba(255,255,255,0.14)'
      ctx.lineWidth = this.selected.has(c.id) ? 1.5 : 1; ctx.stroke()
      ctx.fillStyle = meta.color
      ctx.beginPath(); ctx.arc(px + 8, py + 9.5, 3, 0, Math.PI * 2); ctx.fill()
      ctx.fillStyle = '#f8f4ee'
      ctx.fillText(nameText, px + 14, py + 13.5)
      let cursorX = px + 16 + nameW
      if (c.isManager) {
        ctx.fillStyle = '#ffd166'
        rr(ctx, cursorX + 2, py + 3.5, 25, 12, 4); ctx.fill()
        ctx.fillStyle = '#5c4210'
        ctx.font = '700 8px Inter, "PingFang SC", sans-serif'
        ctx.fillText('主管', cursorX + 6, py + 12)
        cursorX += mgrBadgeW
      }
      if (mText) {
        ctx.font = '500 8.5px Inter, sans-serif'
        ctx.fillStyle = 'rgba(235,240,255,0.76)'
        ctx.save()
        ctx.beginPath(); ctx.rect(cursorX + 3, py + 1, mW - 4, 17); ctx.clip()
        ctx.fillText(mText, cursorX + 6, py + 12.8)
        ctx.restore()
      }
      // 上下文余量细条
      const ctxUsed = rt?.contextUsed || 0
      const ctxWin = rt?.contextWindow || 128000
      if (ctxUsed > 0) {
        const ratio = Math.max(0.03, Math.min(1, ctxUsed / Math.max(1, ctxWin)))
        ctx.fillStyle = 'rgba(255,255,255,0.20)'
        rr(ctx, px + 5, py + 21, pillW - 10, 3, 1.5); ctx.fill()
        ctx.fillStyle = ratio > 0.8 ? '#e76f51' : ratio > 0.55 ? '#f4a261' : '#6bcb77'
        rr(ctx, px + 5, py + 21, (pillW - 10) * ratio, 3, 1.5); ctx.fill()
      }
      ctx.restore()

      // 确认/异常/工作气泡
      let bottomAnchor = py - (ctxUsed > 0 ? 8 : 5)
      if (rt?.pendingCard) {
        const pulse = 0.55 + 0.45 * Math.sin(now / 240)
        ctx.save()
        ctx.globalAlpha = pulse
        ctx.fillStyle = '#f4a261'
        rr(ctx, a.x - 54, py - 24, 108, 19, 9.5); ctx.fill()
        ctx.restore()
        ctx.fillStyle = '#3a230c'
        ctx.font = '700 10px Inter, "PingFang SC", sans-serif'
        ctx.textAlign = 'center'
        ctx.fillText('⚠ 等你确认 · 点击', a.x, py - 11)
        ctx.textAlign = 'left'
        bottomAnchor = py - 29
      }

      let bubbleText = ''
      let isAlert = false
      if (rt?.bubble && rt.bubbleUntil > now && !rt.pendingCard) {
        bubbleText = rt.bubble
        isAlert = rt.bubbleKind === 'alert'
      } else if (a.localBubble && a.localBubbleUntil > now && !rt?.taskId) {
        bubbleText = a.localBubble
      } else if (!rt?.taskId && phase === 'idle' && this.selected.has(c.id) && rt?.activityText && rt.activityText !== '待命中') {
        bubbleText = rt.activityText
      }

      if (bubbleText) {
        const { r, lines } = this.bubbleRect(ctx, a.x, bottomAnchor, bubbleText)
        const box = { ...r }
        let tailSide: 'down' | 'left' | 'right' = 'down'
        let anchorCoord = a.x
        // 上排座位头顶离窗户很近：气泡放到角色侧旁，避开窗户与顶部 HUD
        if (py < 98) {
          const maxBW = 176
          const putRight = a.x < 780
          const bx = putRight ? a.x + 32 : a.x - 32 - Math.min(maxBW, box.w)
          box.x = Math.max(30, Math.min(WORLD_W - Math.min(maxBW, box.w) - 30, bx))
          box.y = Math.max(54, Math.min(WORLD_H - 40 - box.h, a.y - 62))
          tailSide = putRight ? 'left' : 'right'
          anchorCoord = a.y - 30
        } else {
          for (let attempt = 0; attempt < 4; attempt++) {
            const hit = placed.find((p) => !(box.x + box.w + 6 < p.x || box.x > p.x + p.w + 6 || box.y + box.h + 6 < p.y || box.y > p.y + p.h + 6))
            if (!hit) break
            box.y = hit.y - box.h - 6
          }
          box.x = Math.max(18, Math.min(WORLD_W - box.w - 18, box.x))
        }
        placed.push(box)
        this.paintBubble(ctx, box, lines, isAlert ? '#e89b4f' : c.avatar.shirt, isAlert, anchorCoord, tailSide)
      }
    }

    this.drawEnvelopes(ctx, now)
    this.drawParticles(ctx, now)
  }

  private drawEnvelopes(ctx: CanvasRenderingContext2D, now: number): void {
    for (const e of this.envelopes) {
      const t = Math.min(1, (now - e.born) / e.dur)
      const ease = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2
      const mx = (e.from.x + e.to.x) / 2
      const my = Math.min(e.from.y, e.to.y) - 70
      const x = (1 - ease) * (1 - ease) * e.from.x + 2 * (1 - ease) * ease * mx + ease * ease * e.to.x
      const y = (1 - ease) * (1 - ease) * e.from.y + 2 * (1 - ease) * ease * my + ease * ease * e.to.y
      const col = e.kind === 'task' ? '#5b8def' : e.kind === 'report' ? '#4db6a3' : e.kind === 'handoff' ? '#9b5de5' : '#e9b44c'
      ctx.save()
      ctx.globalAlpha = Math.min(1, (1 - t) * 4)
      ctx.fillStyle = col + '33'
      ellipse(ctx, x, y, 18, 14); ctx.fill()
      ctx.translate(x, y)
      ctx.rotate(Math.sin(t * Math.PI) * 0.25)
      ctx.fillStyle = '#fffdf7'
      rr(ctx, -11, -8, 22, 16, 3); ctx.fill()
      ctx.strokeStyle = col; ctx.lineWidth = 1.6; ctx.stroke()
      ctx.beginPath(); ctx.moveTo(-10, -7); ctx.lineTo(0, 1); ctx.lineTo(10, -7); ctx.stroke()
      ctx.fillStyle = col; ctx.beginPath(); ctx.arc(0, 0, 2.5, 0, Math.PI * 2); ctx.fill()
      ctx.restore()
      if (e.kind !== 'chat') {
        const label = e.kind === 'task' ? '派活' : e.kind === 'report' ? '汇报' : '接力'
        ctx.save()
        ctx.globalAlpha = Math.min(1, (1 - t) * 4)
        ctx.font = '700 9.5px Inter, "PingFang SC", sans-serif'
        const lw = ctx.measureText(label).width + 12
        rr(ctx, x - lw / 2, y - 32, lw, 17, 8.5)
        ctx.fillStyle = col; ctx.fill()
        ctx.fillStyle = '#ffffff'
        ctx.textAlign = 'center'
        ctx.textBaseline = 'middle'
        ctx.fillText(label, x, y - 23.5)
        ctx.restore()
      }
    }
  }

  private drawParticles(ctx: CanvasRenderingContext2D, now: number): void {
    for (const p of this.particles) {
      const age = (now - p.born) / p.life
      ctx.save()
      ctx.globalAlpha = Math.max(0, 1 - age)
      ctx.fillStyle = p.color
      ctx.translate(p.x, p.y)
      ctx.rotate(age * 6)
      ctx.fillRect(-p.size / 2, -p.size / 2, p.size, p.size)
      ctx.restore()
    }
  }

  private drawHoverCard(ctx: CanvasRenderingContext2D): void {
    const c = this.charMap.get(this.hoveredId)
    if (!c) return
    const rt = c.runtime
    const meta = OFFICE_PHASE_META[rt?.phase || 'idle'] || OFFICE_PHASE_META.idle
    const w = 256
    const h = 88
    const x = 14
    const y = this.cssH - h - 14
    ctx.save()
    ctx.shadowColor = 'rgba(0,0,0,0.32)'; ctx.shadowBlur = 16; ctx.shadowOffsetY = 4
    rr(ctx, x, y, w, h, 14)
    ctx.fillStyle = 'rgba(25, 29, 46, 0.95)'; ctx.fill()
    ctx.shadowBlur = 0; ctx.shadowOffsetY = 0
    ctx.strokeStyle = c.avatar.shirt; ctx.lineWidth = 1.3; ctx.stroke()

    const sp = getSpriteCanvas(c.avatar, 'down', 0, moodForPhase(rt?.phase), false)
    if (sp) { ctx.imageSmoothingEnabled = false; ctx.drawImage(sp, x + 10, y + 12, 46, 55) }

    ctx.fillStyle = '#f7f4ef'
    ctx.font = '700 12.5px Inter, "PingFang SC", sans-serif'
    ctx.fillText(c.name, x + 64, y + 23)
    ctx.font = '500 10.5px Inter, "PingFang SC", sans-serif'
    ctx.fillStyle = '#a9b4cc'
    ctx.fillText(c.role.slice(0, 16), x + 64 + ctx.measureText(c.name).width + 12, y + 23)

    ctx.fillStyle = meta.color
    ctx.beginPath(); ctx.arc(x + 68, y + 38, 3, 0, Math.PI * 2); ctx.fill()
    ctx.fillStyle = '#e7ecf7'
    ctx.font = '500 11px Inter, "PingFang SC", sans-serif'
    const act = rt?.pendingCard ? '等你确认操作（点击右侧处理）' : (rt?.activityText || meta.label)
    ctx.fillText(`${meta.label} · ${act}`.slice(0, 28), x + 76, y + 42)

    ctx.fillStyle = '#94a0bd'
    ctx.font = '500 9.5px Inter, sans-serif'
    const ctxPct = rt?.contextUsed ? `${Math.round((rt.contextUsed / Math.max(1, rt.contextWindow)) * 100)}%` : '—'
    ctx.fillText(`模型 ${shortModelName(rt?.model || c.model).slice(0, 22)}  ·  思考 ${rt ? c.thinking : c.thinking}`, x + 64, y + 58)
    ctx.fillText(`上下文 ${ctxPct}  ·  已完成 ${c.stats?.done || 0} 单  ·  再点一下可摸头`, x + 64, y + 73)
    ctx.restore()
  }
}

function pointInAnyRect(p: Pt, rects: Rect[]): boolean {
  for (const r of rects) if (p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h) return true
  return false
}

function spotDirForSeat(seat: number): SpriteDir {
  const m = ((seat % 6) + 6) % 6
  if (m < 3) return 'down'
  return 'up'
}
