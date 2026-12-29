// 高清沙盘办公室渲染器：具体功能区家具、状态屏幕、真实看板/收发台/会议信息、人森风矢量角色与昼夜氛围。
import type { OfficeCharacter, OfficeGroup, OfficeSettings, OfficeTask } from './officeTypes'
import {
  ARCADE_RECT, BOOKSHELF_RECT, COFFEE_RECT, CONFERENCE_TABLE, DESK_SLOTS, GARDEN_PLANTERS, GARDEN_TABLE_RECT,
  GYM_BIKE_RECT, MEETING_SCREEN_RECT, MEET_SPOTS, OFFICE_ROOMS, OUTBOX_RECT, PLANTS, PRINTER_RECT, READ_CHAIR_RECT,
  READ_TABLE_RECT, SERVER_RACK_RECTS, SOFA_RECT, TV_CONSOLE_RECT, WALL_SEGMENTS, WHITEBOARD_RECT, WORLD_H, WORLD_W,
  deskByIndex, type DeskSlot, type Pt, type Rect,
} from './officeWorld'
import { moodForPhase, shadeHex, type SpriteDir, type SpriteMood } from './officeSprites'
import { AVATAR_H, AVATAR_W, drawAvatarHd } from './officeAvatarHd'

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
function ell(ctx: CanvasRenderingContext2D, x: number, y: number, rx: number, ry: number): void {
  ctx.beginPath()
  ctx.ellipse(x, y, Math.max(0.1, rx), Math.max(0.1, ry), 0, 0, Math.PI * 2)
}
function shadow(ctx: CanvasRenderingContext2D, dark: boolean, blur = 12, oy = 6): void {
  ctx.shadowColor = dark ? 'rgba(0,0,0,0.36)' : 'rgba(58,42,24,0.18)'
  ctx.shadowBlur = blur; ctx.shadowOffsetY = oy
}
function noShadow(ctx: CanvasRenderingContext2D): void {
  ctx.shadowColor = 'transparent'; ctx.shadowBlur = 0; ctx.shadowOffsetY = 0
}
function rgba(hex: string, alpha: number): string {
  const s = String(hex || '#888888').replace('#', '')
  const full = s.length === 3 ? s.split('').map((c) => c + c).join('') : s.padEnd(6, '8')
  const n = parseInt(full, 16)
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${alpha})`
}
function txt(ctx: CanvasRenderingContext2D, str: string, x: number, y: number, size = 10, color = '#4a4038', weight = '600', align: CanvasTextAlign = 'left'): void {
  ctx.font = `${weight} ${size}px Inter, "PingFang SC", "Microsoft YaHei", sans-serif`
  ctx.fillStyle = color
  ctx.textAlign = align
  ctx.fillText(str, x, y)
  ctx.textAlign = 'left'
}

interface MTheme {
  dark: boolean
  floor: string
  slab: string
  slabEdge: string
  wall: string
  trim: string
  sky1: string
  sky2: string
  desk: string
  deskEdge: string
  deskWood: string
  deskWoodEdge: string
  metal: string
  chair: string
  chairMgr: string
  wood: string
  woodDark: string
  woodSoft: string
  sofa: string
  pot: string
  leaf: string
  ink: string
  muted: string
  label: string
  labelHalo: string
  plaque: string
  plaqueBorder: string
}

const MT: Record<string, MTheme> = {
  cream: {
    dark: false, floor: '#e4ded2', slab: '#f4efe6', slabEdge: '#cbbba6', wall: '#faf7f0', trim: '#d8cbb9',
    sky1: '#a9d7f5', sky2: '#e7f5fd', desk: '#fbfaf7', deskEdge: '#d9d0c3', deskWood: '#d5aa7c', deskWoodEdge: '#b5875b',
    metal: '#687180', chair: '#6f849a', chairMgr: '#4f6f8c', wood: '#b98b5f', woodDark: '#7c563b', woodSoft: '#e4ceb2',
    sofa: '#5ea89a', pot: '#d18b63', leaf: '#57956b', ink: '#3c332d', muted: '#85776b', label: '#4c433c', labelHalo: 'rgba(250,247,240,0.95)',
    plaque: '#fffaf1', plaqueBorder: 'rgba(125,98,72,0.22)',
  },
  mint: {
    dark: false, floor: '#dce8e0', slab: '#eff6f1', slabEdge: '#b6cbbd', wall: '#f8fcf9', trim: '#cfded3',
    sky1: '#a8dde2', sky2: '#ecfbf8', desk: '#fbfefc', deskEdge: '#d3e0d8', deskWood: '#cbb996', deskWoodEdge: '#a99675',
    metal: '#637a6e', chair: '#6e9484', chairMgr: '#4c7d6b', wood: '#b49c78', woodDark: '#735f43', woodSoft: '#dfd8c6',
    sofa: '#6da58f', pot: '#c98f70', leaf: '#4f9371', ink: '#2f4037', muted: '#6f8177', label: '#3f5348', labelHalo: 'rgba(248,252,249,0.95)',
    plaque: '#f8fcf9', plaqueBorder: 'rgba(70,110,90,0.22)',
  },
  cafe: {
    dark: false, floor: '#e7dccb', slab: '#f6efe4', slabEdge: '#c6ad8d', wall: '#fcf8f1', trim: '#deceb8',
    sky1: '#f0c894', sky2: '#fbead0', desk: '#fdf9f2', deskEdge: '#e2d3bf', deskWood: '#c89462', deskWoodEdge: '#a57347',
    metal: '#746457', chair: '#8c7464', chairMgr: '#6f5647', wood: '#ab7c52', woodDark: '#6e4a30', woodSoft: '#e2ccb0',
    sofa: '#c9825f', pot: '#b97050', leaf: '#758f62', ink: '#47382d', muted: '#8b7866', label: '#56463a', labelHalo: 'rgba(252,248,241,0.95)',
    plaque: '#fffaf2', plaqueBorder: 'rgba(130,95,60,0.24)',
  },
  cyber: {
    dark: true, floor: '#151923', slab: '#242a38', slabEdge: '#11151f', wall: '#2c3344', trim: '#3d475e',
    sky1: '#283c68', sky2: '#18243f', desk: '#313a4d', deskEdge: '#4b5872', deskWood: '#3d475c', deskWoodEdge: '#2b3344',
    metal: '#7c8ba5', chair: '#43536c', chairMgr: '#526d8c', wood: '#4a5368', woodDark: '#2b3140', woodSoft: '#3d475b',
    sofa: '#3d6c73', pot: '#555d78', leaf: '#55a78c', ink: '#e5ebf7', muted: '#9aa7bf', label: '#dce5f5', labelHalo: 'rgba(24,29,41,0.95)',
    plaque: '#323b4e', plaqueBorder: 'rgba(130,170,255,0.24)',
  },
}

const ROOM_FLOORS: Record<string, Record<string, string>> = {
  cream: { office: '#eadfce', coffee: '#ecd6bf', read: '#e2d8eb', game: '#ebd6df', meeting: '#d4e8e6', garden: '#d6e8d1', gym: '#e8dec8' },
  mint: { office: '#e5eee5', coffee: '#e8e5d6', read: '#e4e2ee', game: '#e7e0ea', meeting: '#d1ebe5', garden: '#d3ecd9', gym: '#e3ece1' },
  cafe: { office: '#e9d6bd', coffee: '#e8c8a9', read: '#e4d4c4', game: '#ead0c4', meeting: '#dce6dc', garden: '#dce6cb', gym: '#e8d8bf' },
  cyber: { office: '#2a3243', coffee: '#332f3b', read: '#2e2d43', game: '#342b40', meeting: '#253b43', garden: '#273b35', gym: '#32333f' },
}

function mtOf(s: OfficeSettings): MTheme {
  return MT[String(s.floorTheme || 'cream')] || MT.cream!
}

interface ActorV {
  id: string; x: number; y: number; dir: SpriteDir; path: Pt[]; moving: boolean; sitting: boolean
  idleSpot: { kind: string; label: string; dir?: SpriteDir } | null
  loveUntil: number; bobOffset: number
  localBubble?: string; localBubbleUntil?: number
}
interface EnvelopeV { from: Pt; to: Pt; born: number; dur: number; kind: string }
interface ParticleV { x: number; y: number; color: string; born: number; life: number; size: number }

export interface RichRenderInput {
  cssW: number; cssH: number; dpr: number; zoom: number; panX: number; panY: number
  chars: OfficeCharacter[]; charMap: Map<string, OfficeCharacter>
  tasks: OfficeTask[]; groups: OfficeGroup[]
  meetings?: Array<{ status: string; topic: string; currentRound?: number; rounds?: number }>
  settings: OfficeSettings; selected: Set<string>; hoveredId: string
  actors: Map<string, ActorV>
  envelopes: EnvelopeV[]; particles: ParticleV[]
  draggingId: string; dragWorldPt: Pt | null; showLinks: boolean
  isBusy: (c: OfficeCharacter) => boolean
}

const WINDOWS = [{ x: 326, w: 176 }, { x: 562, w: 176 }, { x: 798, w: 176 }, { x: 1034, w: 176 }]
const CUP_COLS = ['#e76f51', '#4f86c6', '#e9c46a', '#6bcb77', '#9b72cf', '#f4a261']

let floorCache: HTMLCanvasElement | null = null
let floorKey = ''

function drawPlaque(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, title: string, accent: string, t: MTheme, sub = ''): void {
  ctx.save()
  ctx.shadowColor = t.dark ? 'rgba(0,0,0,0.28)' : 'rgba(80,58,35,0.12)'
  ctx.shadowBlur = 5; ctx.shadowOffsetY = 2
  ctx.fillStyle = t.plaque
  rr(ctx, x, y, w, sub ? 30 : 20, 6); ctx.fill()
  noShadow(ctx)
  ctx.strokeStyle = t.plaqueBorder; ctx.lineWidth = 1; ctx.stroke()
  ctx.fillStyle = accent; rr(ctx, x + 6, y + 6, 4, 8, 2); ctx.fill()
  txt(ctx, title, x + 15, y + 14, 10, t.ink, '700')
  if (sub) txt(ctx, sub, x + 15, y + 25, 8, t.muted, '500')
  ctx.restore()
}

function woodGrain(ctx: CanvasRenderingContext2D, r: Rect, dark: boolean, step = 18): void {
  ctx.save()
  rr(ctx, r.x, r.y, r.w, r.h, 8); ctx.clip()
  ctx.strokeStyle = dark ? 'rgba(255,255,255,0.035)' : 'rgba(122,86,48,0.075)'
  ctx.lineWidth = 1
  for (let y = r.y + 10, row = 0; y < r.y + r.h; y += step, row++) {
    ctx.beginPath(); ctx.moveTo(r.x, y); ctx.lineTo(r.x + r.w, y); ctx.stroke()
    const off = (row % 3) * 37
    for (let x = r.x + 28 + off; x < r.x + r.w; x += 112) {
      ctx.beginPath(); ctx.moveTo(x, y - step + 1); ctx.lineTo(x, y); ctx.stroke()
    }
  }
  ctx.restore()
}

function tileFloor(ctx: CanvasRenderingContext2D, r: Rect, size: number, dark: boolean): void {
  ctx.save()
  rr(ctx, r.x, r.y, r.w, r.h, 8); ctx.clip()
  for (let y = r.y, row = 0; y < r.y + r.h; y += size, row++) {
    for (let x = r.x, col = 0; x < r.x + r.w; x += size, col++) {
      if ((row + col) % 2 === 0) {
        ctx.fillStyle = dark ? 'rgba(255,255,255,0.025)' : 'rgba(255,255,255,0.14)'
        ctx.fillRect(x, y, size, size)
      }
    }
  }
  ctx.strokeStyle = dark ? 'rgba(255,255,255,0.045)' : 'rgba(110,90,65,0.07)'
  ctx.lineWidth = 1
  for (let x = r.x; x <= r.x + r.w; x += size) { ctx.beginPath(); ctx.moveTo(x, r.y); ctx.lineTo(x, r.y + r.h); ctx.stroke() }
  for (let y = r.y; y <= r.y + r.h; y += size) { ctx.beginPath(); ctx.moveTo(r.x, y); ctx.lineTo(r.x + r.w, y); ctx.stroke() }
  ctx.restore()
}

function buildFloor(t: MTheme, themeKey: string): HTMLCanvasElement {
  const pad = 160
  const c = document.createElement('canvas')
  c.width = Math.round((WORLD_W + pad * 2) * 1.25)
  c.height = Math.round((WORLD_H + pad * 2) * 1.25)
  const ctx = c.getContext('2d')!
  ctx.scale(1.25, 1.25)
  ctx.translate(pad, pad)
  const palette = ROOM_FLOORS[themeKey] || ROOM_FLOORS.cream!

  // 立体沙盘底座
  ctx.save()
  ctx.shadowColor = 'rgba(35,28,20,0.24)'; ctx.shadowBlur = 26; ctx.shadowOffsetY = 12
  rr(ctx, 10, 12, WORLD_W - 20, WORLD_H - 22, 20)
  ctx.fillStyle = t.slabEdge; ctx.fill()
  noShadow(ctx)
  rr(ctx, 12, 10, WORLD_W - 24, WORLD_H - 24, 18)
  ctx.fillStyle = t.slab; ctx.fill()
  ctx.restore()

  // 分区地板与地毯
  for (const room of OFFICE_ROOMS) {
    const r = room.rect
    ctx.fillStyle = palette[room.id] || t.slab
    rr(ctx, r.x, r.y, r.w, r.h, room.id === 'office' ? 12 : 14); ctx.fill()
    ctx.strokeStyle = rgba(room.accent, t.dark ? 0.28 : 0.24); ctx.lineWidth = 1.2; ctx.stroke()

    if (room.id === 'office' || room.id === 'read') {
      woodGrain(ctx, r, t.dark)
    } else {
      tileFloor(ctx, r, room.id === 'coffee' ? 20 : 26, t.dark)
    }

    if (room.id === 'office') {
      for (const ry of [104, 284]) {
        ctx.fillStyle = t.dark ? 'rgba(255,255,255,0.025)' : 'rgba(255,250,240,0.34)'
        rr(ctx, 288, ry, 922, 130, 14); ctx.fill()
        ctx.strokeStyle = rgba('#4f86c6', 0.13); ctx.lineWidth = 1; ctx.stroke()
      }
      // 开放走廊导向虚线
      ctx.save()
      ctx.strokeStyle = rgba(room.accent, 0.18); ctx.lineWidth = 2; ctx.setLineDash([8, 10])
      ctx.beginPath(); ctx.moveTo(292, 252); ctx.lineTo(1180, 252); ctx.stroke()
      ctx.restore()
    } else if (room.id === 'read') {
      ctx.fillStyle = t.dark ? 'rgba(155,114,207,0.12)' : 'rgba(155,114,207,0.15)'
      rr(ctx, 44, 326, 206, 110, 12); ctx.fill()
      ctx.strokeStyle = rgba('#9b72cf', 0.32); ctx.setLineDash([5, 4]); ctx.stroke(); ctx.setLineDash([])
    } else if (room.id === 'game') {
      ctx.fillStyle = t.dark ? 'rgba(224,93,143,0.12)' : 'rgba(224,93,143,0.12)'
      rr(ctx, 44, 476, 234, 114, 14); ctx.fill()
      ctx.strokeStyle = rgba('#e05d8f', 0.32); ctx.lineWidth = 2; ctx.stroke()
      ctx.strokeStyle = rgba('#ffd166', 0.38); ctx.lineWidth = 1.2
      rr(ctx, 50, 482, 222, 102, 10); ctx.stroke()
    } else if (room.id === 'meeting') {
      ctx.fillStyle = t.dark ? 'rgba(63,167,163,0.12)' : 'rgba(255,255,255,0.28)'
      rr(ctx, 392, 536, 436, 194, 20); ctx.fill()
      ctx.strokeStyle = rgba('#3fa7a3', 0.34); ctx.lineWidth = 1.5
      rr(ctx, 398, 542, 424, 182, 16); ctx.stroke()

    } else if (room.id === 'gym') {
      // 两张瑜伽垫 + 防滑条纹
      const mats = [{ x: 56, col: '#668fc4' }, { x: 126, col: '#d9826b' }]
      for (const m of mats) {
        ctx.fillStyle = 'rgba(40,35,30,0.12)'; rr(ctx, m.x + 2, 678, 48, 100, 8); ctx.fill()
        ctx.fillStyle = t.dark ? shadeHex(m.col, -35) : m.col
        rr(ctx, m.x, 676, 46, 98, 7); ctx.fill()
        ctx.strokeStyle = 'rgba(255,255,255,0.45)'; ctx.lineWidth = 1.2
        rr(ctx, m.x + 5, 681, 36, 88, 5); ctx.stroke()
        ctx.fillStyle = 'rgba(255,255,255,0.28)'; ctx.fillRect(m.x + 8, 716, 30, 3)
      }
      // 壶铃与跳绳
      ctx.fillStyle = '#50586a'
      ell(ctx, 108, 790, 9, 8); ctx.fill()
      ctx.strokeStyle = '#50586a'; ctx.lineWidth = 3; ell(ctx, 108, 781, 5, 4); ctx.stroke()
      ctx.strokeStyle = rgba('#e59b3b', 0.7); ctx.lineWidth = 1.6
      ctx.beginPath(); ctx.moveTo(70, 792); ctx.bezierCurveTo(110, 774, 142, 806, 178, 790); ctx.stroke()
    }
  }

  // 地板过渡压条
  ctx.fillStyle = t.woodSoft
  for (const y of [296, 446, 602]) ctx.fillRect(36, y, 248, 4)

  // 花房玻璃温室框线
  ctx.save()
  ctx.strokeStyle = rgba('#5aa469', t.dark ? 0.5 : 0.42); ctx.lineWidth = 3
  rr(ctx, 848, 550, 192, 236, 12); ctx.stroke()
  ctx.strokeStyle = rgba('#ffffff', t.dark ? 0.12 : 0.45); ctx.lineWidth = 1
  for (const x of [892, 938, 984]) { ctx.beginPath(); ctx.moveTo(x, 552); ctx.lineTo(x, 784); ctx.stroke() }
  ctx.restore()

  // 外墙与左侧墙
  ctx.fillStyle = t.wall
  ctx.fillRect(12, 10, WORLD_W - 24, 48)
  ctx.fillRect(12, 10, 22, WORLD_H - 20)
  ctx.fillStyle = t.trim
  ctx.fillRect(12, 56, WORLD_W - 24, 4)
  ctx.fillRect(32, 10, 3, WORLD_H - 20)
  ctx.fillRect(12, WORLD_H - 12, WORLD_W - 24, 4)
  ctx.fillRect(WORLD_W - 14, 10, 4, WORLD_H - 20)

  // 左侧墙挂画（阅读与健身区过渡处）
  for (const [py, col] of [[322, '#9b72cf'], [458, '#e05d8f'], [612, '#e59b3b']] as Array<[number, string]>) {
    ctx.fillStyle = t.woodDark; rr(ctx, 15, py, 13, 38, 2); ctx.fill()
    ctx.fillStyle = t.plaque; ctx.fillRect(18, py + 3, 7, 32)
    ctx.fillStyle = col; ctx.fillRect(19.5, py + 9, 4, 16)
  }

  // 窗间小挂画（Git 分支 / 图表 / 火箭意象）
  const gapXs = [517, 753, 989]
  gapXs.forEach((gx, i) => {
    ctx.fillStyle = t.woodDark; rr(ctx, gx, 20, 28, 28, 4); ctx.fill()
    ctx.fillStyle = t.plaque; rr(ctx, gx + 3, 23, 22, 22, 2); ctx.fill()
    ctx.strokeStyle = ['#4f86c6', '#e59b3b', '#6bcb77'][i]!; ctx.lineWidth = 2
    if (i === 0) {
      ctx.beginPath(); ctx.moveTo(gx + 8, 41); ctx.lineTo(gx + 8, 28); ctx.moveTo(gx + 8, 33); ctx.lineTo(gx + 19, 28); ctx.stroke()
    } else if (i === 1) {
      ctx.fillStyle = '#e59b3b'; ctx.fillRect(gx + 7, 35, 3, 7); ctx.fillRect(gx + 12, 30, 3, 12); ctx.fillRect(gx + 17, 26, 3, 16)
    } else {
      ctx.beginPath(); ctx.moveTo(gx + 7, 39); ctx.lineTo(gx + 12, 32); ctx.lineTo(gx + 17, 35); ctx.lineTo(gx + 21, 27); ctx.stroke()
    }
  })

  return c
}

function drawWindowsDynamic(ctx: CanvasRenderingContext2D, lighting: string, now: number, t: MTheme): void {
  WINDOWS.forEach((win, i) => {
    ctx.save()
    ctx.fillStyle = t.woodDark; rr(ctx, win.x - 4, 16, win.w + 8, 40, 5); ctx.fill()
    ctx.fillStyle = t.desk; rr(ctx, win.x - 1, 19, win.w + 2, 34, 3); ctx.fill()
    ctx.beginPath(); ctx.rect(win.x + 2, 21, win.w - 4, 30); ctx.clip()
    const g = ctx.createLinearGradient(0, 20, 0, 52)
    if (lighting === 'night') { g.addColorStop(0, '#182749'); g.addColorStop(1, '#3b5488') }
    else if (lighting === 'sunset') { g.addColorStop(0, '#ef907d'); g.addColorStop(1, '#ffd895') }
    else { g.addColorStop(0, t.sky1); g.addColorStop(1, t.sky2) }
    ctx.fillStyle = g; ctx.fillRect(win.x, 20, win.w, 32)

    if (lighting === 'night') {
      ctx.fillStyle = '#fff4c2'
      for (let s = 0; s < 9; s++) {
        ctx.globalAlpha = 0.4 + 0.6 * Math.abs(Math.sin(now / 700 + s * 1.7 + i))
        ctx.fillRect(win.x + 8 + ((s * 31) % (win.w - 16)), 23 + ((s * 11) % 22), 2, 2)
      }
      ctx.globalAlpha = 1
      ctx.fillStyle = '#fff3c4'; ell(ctx, win.x + win.w - 24, 30, 6, 6); ctx.fill()
      ctx.fillStyle = '#22365f'; ell(ctx, win.x + win.w - 21, 28, 5.5, 5.5); ctx.fill()
    } else {
      // 远山与城市轮廓 + 移动云朵
      ctx.fillStyle = lighting === 'sunset' ? 'rgba(158,112,128,0.38)' : 'rgba(118,164,190,0.25)'
      for (let b = 0; b < 9; b++) {
        const bw = 14 + ((b * 7) % 12), bh = 8 + ((b * 13 + i * 5) % 15)
        ctx.fillRect(win.x + b * 20 - 2, 52 - bh, bw, bh)
      }
      ctx.fillStyle = lighting === 'sunset' ? 'rgba(255,236,210,0.85)' : 'rgba(255,255,255,0.85)'
      for (let c = 0; c < 2; c++) {
        const cx = win.x + ((now * (0.006 + c * 0.002) + c * 83 + i * 47) % (win.w + 36)) - 18
        const cy = 26 + c * 10
        ell(ctx, cx, cy, 11, 3.5); ctx.fill()
        ell(ctx, cx + 6, cy - 1, 8, 3.8); ctx.fill()
      }
    }
    ctx.restore()
    ctx.fillStyle = t.desk
    ctx.fillRect(win.x + win.w / 2 - 1.5, 20, 3, 32)
    ctx.fillRect(win.x + 2, 35, win.w - 4, 2)
    ctx.fillStyle = t.woodSoft; ctx.fillRect(win.x - 7, 55, win.w + 14, 4)
  })
}

function drawBrandSign(ctx: CanvasRenderingContext2D, teamName: string, t: MTheme): void {
  ctx.save()
  shadow(ctx, t.dark, 6, 2)
  ctx.fillStyle = t.dark ? '#3a4962' : '#3d5a52'
  rr(ctx, 46, 20, 202, 29, 7); ctx.fill(); noShadow(ctx)
  ctx.fillStyle = '#ffd166'; rr(ctx, 56, 27, 15, 15, 4); ctx.fill()
  ctx.fillStyle = '#3d5a52'; ctx.fillRect(61, 30, 5, 9); ctx.fillRect(59, 33, 9, 3)
  txt(ctx, (teamName || 'AI 办公室').slice(0, 13), 79, 39, 11.5, '#fffaf0', '700')
  ctx.restore()

  // 挂钟
  const d = new Date()
  ctx.fillStyle = t.woodDark; ell(ctx, 286, 34, 14, 14); ctx.fill()
  ctx.fillStyle = '#fffdf8'; ell(ctx, 286, 34, 11.5, 11.5); ctx.fill()
  ctx.strokeStyle = '#3c332d'; ctx.lineWidth = 1.6; ctx.lineCap = 'round'
  const ha = ((d.getHours() % 12) + d.getMinutes() / 60) / 12 * Math.PI * 2 - Math.PI / 2
  const ma = d.getMinutes() / 60 * Math.PI * 2 - Math.PI / 2
  ctx.beginPath(); ctx.moveTo(286, 34); ctx.lineTo(286 + Math.cos(ha) * 5.5, 34 + Math.sin(ha) * 5.5); ctx.stroke()
  ctx.beginPath(); ctx.moveTo(286, 34); ctx.lineTo(286 + Math.cos(ma) * 8, 34 + Math.sin(ma) * 8); ctx.stroke()
}

function drawScreen(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, phase: string, now: number, pending: boolean, dark = false): void {
  ctx.save()
  ctx.beginPath(); ctx.rect(x, y, w, h); ctx.clip()
  if (pending || phase === 'waiting') {
    ctx.fillStyle = '#f8e6c6'; ctx.fillRect(x, y, w, h)
    ctx.fillStyle = '#e59b3b'; ell(ctx, x + w / 2, y + h / 2, 7, 7); ctx.fill()
    ctx.fillStyle = '#fff'; ctx.fillRect(x + w / 2 - 1, y + h / 2 - 4, 2, 5); ctx.fillRect(x + w / 2 - 1, y + h / 2 + 2.5, 2, 2)
  } else if (phase === 'celebrate') {
    ctx.fillStyle = '#def4e6'; ctx.fillRect(x, y, w, h)
    ctx.fillStyle = '#45b06c'; ell(ctx, x + w / 2, y + h / 2, 8, 8); ctx.fill()
    ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 2; ctx.lineCap = 'round'
    ctx.beginPath(); ctx.moveTo(x + w / 2 - 4, y + h / 2); ctx.lineTo(x + w / 2 - 1, y + h / 2 + 3); ctx.lineTo(x + w / 2 + 4.5, y + h / 2 - 3); ctx.stroke()
  } else if (phase === 'error') {
    ctx.fillStyle = '#f9dfdc'; ctx.fillRect(x, y, w, h)
    ctx.fillStyle = '#d96b5f'; ell(ctx, x + w / 2, y + h / 2, 7, 7); ctx.fill()
    txt(ctx, '!', x + w / 2, y + h / 2 + 4, 11, '#ffffff', '800', 'center')
  } else if (phase === 'thinking') {
    ctx.fillStyle = '#222d46'; ctx.fillRect(x, y, w, h)
    for (let i = 0; i < 5; i++) {
      const bh = 4 + Math.abs(Math.sin(now / 280 + i * 0.9)) * (h - 10)
      ctx.fillStyle = i % 2 ? '#8ea8ff' : '#b79cff'
      ctx.fillRect(x + 6 + i * 8, y + h - 3 - bh, 4, bh)
    }
  } else if (phase === 'command' || phase === 'executing') {
    ctx.fillStyle = '#17261f'; ctx.fillRect(x, y, w, h)
    ctx.fillStyle = '#68d99b'
    const tick = Math.floor(now / 450)
    for (let i = 0; i < 4; i++) ctx.fillRect(x + 5, y + 5 + i * 5.5, 10 + ((i * 11 + tick * 7) % Math.max(12, w - 20)), 2)
    ctx.fillStyle = '#c7f7dc'; ctx.fillRect(x + 5, y + h - 4, 4 + (tick % 6), 2)
  } else if (phase === 'research') {
    ctx.fillStyle = '#f6faff'; ctx.fillRect(x, y, w, h)
    ctx.fillStyle = '#63a4e8'; ctx.fillRect(x, y, w, 4)
    ctx.fillStyle = '#d6e7fa'; rr(ctx, x + 4, y + 7, w * 0.3, h - 10, 2); ctx.fill()
    ctx.fillStyle = '#9db6d4'
    for (let i = 0; i < 3; i++) ctx.fillRect(x + w * 0.39, y + 8 + i * 5, w * 0.52 - (i % 2) * 6, 2)
  } else if (phase === 'writing') {
    ctx.fillStyle = '#f9fbff'; ctx.fillRect(x, y, w, h)
    const cols = ['#5b8def', '#9b72cf', '#45b6a0', '#e0a43c']
    for (let i = 0; i < 4; i++) {
      ctx.fillStyle = cols[i]!
      const ww = 12 + ((i * 13 + Math.floor(now / 600)) % 24)
      ctx.fillRect(x + 5 + (i % 2) * 4, y + 4 + i * 5.5, Math.min(w - 10, ww), 2.5)
    }
  } else if (phase === 'meeting') {
    ctx.fillStyle = '#26364d'; ctx.fillRect(x, y, w, h)
    const cc = ['#e5a99b', '#9bbbe5', '#9cd3b9', '#c2b5e5']
    for (let i = 0; i < 4; i++) {
      const cx = x + 3 + (i % 2) * ((w - 8) / 2 + 2), cy = y + 3 + Math.floor(i / 2) * ((h - 8) / 2 + 1)
      ctx.fillStyle = cc[i]!; ell(ctx, cx + (w - 10) / 4, cy + (h - 8) / 4, 3.5, 3.5); ctx.fill()
    }
  } else {
    // 待机桌面：代码编辑器壁纸
    ctx.fillStyle = dark ? '#26354a' : '#34506e'; ctx.fillRect(x, y, w, h)
    ctx.fillStyle = 'rgba(255,255,255,0.12)'; ctx.fillRect(x, y, w, 4)
    const bars = ['#7fd4c1', '#ffd166', '#9ec5ff', '#ff9eb5']
    for (let i = 0; i < 3; i++) {
      ctx.fillStyle = bars[i]!
      ctx.fillRect(x + 6 + (i % 2) * 4, y + 8 + i * 6, 12 + ((i * 9) % 18), 2.5)
    }
  }
  ctx.restore()
}

function drawChairFull(ctx: CanvasRenderingContext2D, x: number, y: number, col: string): void {
  ctx.fillStyle = 'rgba(45,35,25,0.14)'
  ell(ctx, x, y + 7, 18, 6.5); ctx.fill()
  // 五星脚爪与气压杆
  ctx.strokeStyle = '#4d5563'; ctx.lineWidth = 2.2; ctx.lineCap = 'round'
  ctx.beginPath(); ctx.moveTo(x - 13, y + 7); ctx.lineTo(x + 13, y + 7); ctx.moveTo(x - 9, y + 10); ctx.lineTo(x + 9, y + 4); ctx.stroke()
  ctx.fillStyle = '#5d6675'; ctx.fillRect(x - 2, y - 2, 4, 9)
  // 坐垫（面朝北，靠背后在南侧）
  ctx.fillStyle = shadeHex(col, -22)
  rr(ctx, x - 15, y - 8, 30, 16, 7); ctx.fill()
  ctx.fillStyle = col
  rr(ctx, x - 13, y - 8, 26, 12, 6); ctx.fill()
  // 空椅子时能看到椅背顶边
  ctx.fillStyle = shadeHex(col, -18)
  rr(ctx, x - 15.5, y + 2, 31, 8.5, 4.2); ctx.fill()
  ctx.fillStyle = col
  rr(ctx, x - 13, y + 3, 26, 5.2, 2.8); ctx.fill()
}

/** 有人坐下时的椅子底座（画在角色身体下方） */
function drawChairBase(ctx: CanvasRenderingContext2D, x: number, y: number, col: string): void {
  ctx.fillStyle = 'rgba(45,35,25,0.16)'
  ell(ctx, x, y + 9, 19, 6.5); ctx.fill()
  ctx.strokeStyle = '#4d5563'; ctx.lineWidth = 2.2; ctx.lineCap = 'round'
  ctx.beginPath(); ctx.moveTo(x - 14, y + 9); ctx.lineTo(x + 14, y + 9); ctx.moveTo(x - 10, y + 12); ctx.lineTo(x + 10, y + 6); ctx.stroke()
  ctx.fillStyle = '#5d6675'; ctx.fillRect(x - 2, y - 2, 4, 10)
  ctx.fillStyle = shadeHex(col, -24)
  rr(ctx, x - 15.5, y - 3, 31, 10, 5); ctx.fill()
}

/** 面朝电脑坐定时，椅背画在角色下半身前方（正确遮挡腰臀，露出背部和肩膀） */
function drawChairBackOverlay(ctx: CanvasRenderingContext2D, x: number, y: number, col: string): void {
  // 扶手两侧露出
  ctx.fillStyle = shadeHex(col, -30)
  rr(ctx, x - 21.5, y - 8, 4.5, 12, 2.2); ctx.fill()
  rr(ctx, x + 17, y - 8, 4.5, 12, 2.2); ctx.fill()
  // 椅背外壳与内垫
  ctx.fillStyle = shadeHex(col, -22)
  rr(ctx, x - 20, y - 13, 40, 18, 7); ctx.fill()
  ctx.fillStyle = col
  rr(ctx, x - 16.5, y - 10.5, 33, 12.5, 5); ctx.fill()
  ctx.fillStyle = 'rgba(255,255,255,0.26)'
  rr(ctx, x - 12.5, y - 9, 25, 2.4, 1.2); ctx.fill()
}

function drawMonitorBack(ctx: CanvasRenderingContext2D, mx: number, my: number, mw: number, mh: number, t: MTheme, occ: OfficeCharacter | undefined): void {
  const phase = occ?.runtime?.phase || 'idle'
  const active = !!occ?.runtime?.taskId || !!occ?.runtime?.pendingCard || ['thinking', 'research', 'writing', 'command', 'executing'].includes(phase)
  const led = phase === 'error' ? '#e06d5f' : phase === 'waiting' ? '#e59b3b' : phase === 'celebrate' ? '#6bcb77' : active ? '#5b9cf6' : '#8fa0b5'

  // 屏幕冷光洒在键盘与桌面上（提示屏幕正亮着、朝向使用者）
  ctx.save()
  const g = ctx.createRadialGradient(mx + mw / 2, my + mh + 3, 3, mx + mw / 2, my + mh + 3, 44)
  g.addColorStop(0, t.dark ? 'rgba(130,185,255,0.24)' : 'rgba(120,180,255,0.18)')
  g.addColorStop(1, 'rgba(120,180,255,0)')
  ctx.fillStyle = g
  ell(ctx, mx + mw / 2, my + mh + 3, 44, 26); ctx.fill()
  ctx.restore()

  // 支架底座（在桌面上）
  ctx.fillStyle = t.metal
  ctx.fillRect(mx + mw / 2 - 2.5, my + mh - 1, 5, 8)
  ell(ctx, mx + mw / 2, my + mh + 7, 11, 2.6); ctx.fill()

  // 显示器背面外壳
  ctx.save()
  if (active) { ctx.shadowColor = rgba(led, 0.45); ctx.shadowBlur = 9 }
  ctx.fillStyle = '#252d3c'
  rr(ctx, mx - 1.5, my - 1.5, mw + 3, mh + 3, 4.5); ctx.fill()
  noShadow(ctx)
  ctx.fillStyle = t.dark ? '#414c61' : '#c9d3e2'
  rr(ctx, mx, my, mw, mh, 3.2); ctx.fill()
  ctx.fillStyle = t.dark ? 'rgba(255,255,255,0.08)' : 'rgba(255,255,255,0.32)'
  rr(ctx, mx + 5, my + 2.5, mw - 10, 2.2, 1.1); ctx.fill()
  // 背部散热孔与品牌圆标
  ctx.fillStyle = t.dark ? '#384153' : '#bcc7d6'
  for (let k = 0; k < 6; k++) rr(ctx, mx + 13 + k * 6.8, my + mh - 6.5, 4, 2.2, 1); ctx.fill()
  ctx.fillStyle = t.dark ? '#6d7b92' : '#b2bfd0'
  ell(ctx, mx + mw / 2, my + 12.5, 3.8, 3.8); ctx.fill()
  // 顶部状态灯带（工作中泛蓝/琥珀/红光，站在背后也能一眼看出状态）
  ctx.fillStyle = led
  rr(ctx, mx + 8, my + 1, mw - 16, 2.2, 1.1); ctx.fill()
  ctx.restore()
}

function drawDesk(ctx: CanvasRenderingContext2D, d: DeskSlot, t: MTheme, occ: OfficeCharacter | undefined, now: number, selected: boolean, lighting: string, userFacingMonitor: boolean): void {
  ctx.save()
  ctx.fillStyle = t.dark ? 'rgba(0,0,0,0.3)' : 'rgba(80,55,30,0.13)'
  rr(ctx, d.x + 3, d.y + 5, d.w, d.h + 2, 7); ctx.fill()

  // 金属桌腿与横梁
  ctx.fillStyle = t.metal
  ctx.fillRect(d.x + 7, d.y + 8, 5, d.h - 1)
  ctx.fillRect(d.x + d.w - 12, d.y + 8, 5, d.h - 1)
  ctx.fillRect(d.x + 10, d.y + d.h - 5, d.w - 20, 3)

  // 原木桌面 + 前侧厚度
  ctx.fillStyle = t.deskWoodEdge
  rr(ctx, d.x, d.y + 4, d.w, d.h - 4, 6); ctx.fill()
  ctx.fillStyle = t.deskWood
  rr(ctx, d.x, d.y - 2, d.w, d.h - 7, 6); ctx.fill()
  ctx.strokeStyle = 'rgba(255,255,255,0.35)'; ctx.lineWidth = 1
  rr(ctx, d.x + 1, d.y - 1, d.w - 2, d.h - 10, 5); ctx.stroke()

  const cx = d.seatX
  // 显示器放在桌面远侧：坐定背对镜头时看到显示器背面 + 冷光；转身或空位时看到正面屏幕
  const mw = 66, mh = 30, mx = cx - mw / 2, my = d.y - 29
  if (occ && userFacingMonitor) {
    drawMonitorBack(ctx, mx, my, mw, mh, t, occ)
  } else {
    ctx.fillStyle = t.metal
    ctx.fillRect(cx - 2.5, my + mh, 5, 8)
    ell(ctx, cx, my + mh + 7, 11, 2.6); ctx.fill()
    ctx.save()
    if (occ?.runtime?.taskId || occ?.runtime?.pendingCard) {
      ctx.shadowColor = phaseGlow(occ.runtime.phase); ctx.shadowBlur = 10
    }
    ctx.fillStyle = '#2c3444'; rr(ctx, mx - 2, my - 2, mw + 4, mh + 4, 4.5); ctx.fill()
    noShadow(ctx)
    drawScreen(ctx, mx, my, mw, mh, occ?.runtime?.phase || 'idle', now, !!occ?.runtime?.pendingCard, t.dark)
    ctx.restore()
  }

  // 副屏（放在桌子右侧，人物坐定也不挡，露出工作内容屏幕）
  if (occ && d.index % 3 === 0) {
    const sx = d.x + d.w - 34, sy = d.y - 18
    ctx.fillStyle = t.metal; ctx.fillRect(sx + 10, sy + 23, 3, 4)
    ctx.fillStyle = '#2b3445'; rr(ctx, sx - 1, sy - 1, 26, 26, 3); ctx.fill()
    ctx.fillStyle = '#2c4a6e'; ctx.fillRect(sx + 2, sy + 2, 20, 20)
    ctx.fillStyle = '#7fd4c1'
    ctx.fillRect(sx + 4, sy + 5, 12, 2); ctx.fillRect(sx + 4, sy + 10, 15, 2); ctx.fillRect(sx + 6, sy + 15, 10, 2)
  } else if (!occ) {
    // 空工位上的收纳盒与电脑合盖
    ctx.fillStyle = t.woodSoft; rr(ctx, d.x + 14, d.y + 5, 22, 13, 2); ctx.fill()
    ctx.strokeStyle = t.woodDark; ctx.lineWidth = 1; ctx.stroke()
  }

  // 桌垫、键盘（靠近人物一侧，双手正好落在键位上）、鼠标
  ctx.fillStyle = t.dark ? '#252c3a' : '#5e6672'
  rr(ctx, cx - 26, d.y + 7, 52, 13, 3); ctx.fill()
  ctx.fillStyle = '#f6f4ef'; rr(ctx, cx - 21, d.y + 9, 37, 8.5, 2); ctx.fill()
  ctx.fillStyle = '#c2beb5'
  for (let k = 0; k < 8; k++) { ctx.fillRect(cx - 19 + k * 4.3, d.y + 10.6, 2.6, 2.2); ctx.fillRect(cx - 19 + k * 4.3, d.y + 13.8, 2.6, 2.2) }
  ctx.fillStyle = '#f6f4ef'; ell(ctx, cx + 20, d.y + 13, 2.9, 3.6); ctx.fill()

  // 水杯与桌角小物
  const mugCol = occ?.avatar.shirt || '#d98d62'
  ctx.fillStyle = mugCol; rr(ctx, d.x + 10, d.y + 6, 8, 9, 2); ctx.fill()
  ctx.strokeStyle = mugCol; ctx.lineWidth = 1.5; ell(ctx, d.x + 19, d.y + 10, 2.5, 2.5); ctx.stroke()
  if (occ && d.index % 2 === 1) {
    ctx.fillStyle = t.pot; rr(ctx, d.x + d.w - 14, d.y + 6, 9, 8, 2); ctx.fill()
    ctx.fillStyle = t.leaf; ell(ctx, d.x + d.w - 9.5, d.y + 4, 5, 4); ctx.fill()
  }

  // 工位铭牌（放在桌面左前角，人物坐下也不会挡住；空位居中提示可点击）
  if (!occ) {
    ctx.save()
    ctx.globalAlpha = 0.9
    ctx.strokeStyle = '#4db6a3'; ctx.lineWidth = 1.2; ctx.setLineDash([3, 2])
    rr(ctx, cx - 26, d.y + 20, 52, 11, 4); ctx.stroke()
    ctx.setLineDash([])
    ctx.restore()
    txt(ctx, '+ 空工位', cx, d.y + 28.5, 8, t.dark ? '#8be0cc' : '#2f8d7c', '700', 'center')
  } else {
    const role = (occ.role || '同事').replace(/\s+/g, '').slice(0, 4)
    ctx.fillStyle = t.dark ? 'rgba(60,70,92,0.92)' : 'rgba(255,251,244,0.94)'
    rr(ctx, d.x + 7, d.y + 19, 42, 11, 3); ctx.fill()
    txt(ctx, role, d.x + 28, d.y + 27, 7.5, t.dark ? '#d7e2f2' : t.ink, '600', 'center')
  }

  // 桌面台灯与暖光
  if (d.index % 2 === 0) {
    const lx = d.x + d.w - 22, ly = d.y + 6
    ctx.strokeStyle = t.metal; ctx.lineWidth = 2
    ctx.beginPath(); ctx.moveTo(lx, ly + 6); ctx.lineTo(lx, ly - 6); ctx.lineTo(lx + 6, ly - 10); ctx.stroke()
    ctx.fillStyle = '#f2c96b'; ell(ctx, lx + 7, ly - 9, 5, 3.5); ctx.fill()
    if (lighting === 'night' || t.dark) {
      const g = ctx.createRadialGradient(lx + 6, ly, 2, lx + 6, ly, 48)
      g.addColorStop(0, 'rgba(255,214,130,0.22)'); g.addColorStop(1, 'rgba(255,214,130,0)')
      ctx.fillStyle = g; ell(ctx, lx + 6, ly, 48, 32); ctx.fill()
    }
  }

  if (selected) {
    ctx.strokeStyle = '#5b9cf6'; ctx.lineWidth = 2
    rr(ctx, d.x - 5, d.y - 34, d.w + 10, d.seatY - d.y + 20, 11); ctx.stroke()
  }
  ctx.restore()
}

function phaseGlow(phase: string): string {
  if (phase === 'error') return 'rgba(217,107,95,0.55)'
  if (phase === 'waiting') return 'rgba(229,155,59,0.55)'
  return 'rgba(91,141,239,0.42)'
}

function phaseDotColor(phase: string, pending: boolean): string | null {
  if (pending || phase === 'waiting') return '#e59b3b'
  if (phase === 'error') return '#d96b5f'
  if (phase === 'celebrate') return '#45b06c'
  if (['thinking', 'research', 'writing', 'command', 'executing', 'meeting'].includes(phase)) return '#5b8def'
  return null
}

function drawWhiteboard(ctx: CanvasRenderingContext2D, input: RichRenderInput, t: MTheme): void {
  const r = WHITEBOARD_RECT
  ctx.save()
  shadow(ctx, t.dark, 10, 4)
  ctx.fillStyle = t.woodDark; rr(ctx, r.x - 4, r.y - 4, r.w + 8, r.h + 10, 6); ctx.fill()
  noShadow(ctx)
  ctx.fillStyle = '#fcfcf9'; rr(ctx, r.x, r.y, r.w, r.h, 3); ctx.fill()

  txt(ctx, '协同白板', r.x + 7, r.y + 11, 8.5, '#4a4038', '700')
  txt(ctx, '点击看板 ›', r.x + r.w - 7, r.y + 11, 7.5, '#3f8f86', '600', 'right')

  const activeGroups = input.groups.filter((g) => !['done', 'stopped', 'failed'].includes(g.status)).slice(0, 2)
  const notes: Array<{ title: string; status: string }> = []
  for (const g of activeGroups) {
    if (g.status === 'planning' || g.status === 'awaiting_plan') notes.push({ title: '待确认拆单', status: 'queued' })
    for (const id of g.taskIds.slice(0, 8)) {
      const task = input.tasks.find((x) => x.id === id)
      if (task) notes.push({ title: task.title, status: task.status })
    }
  }
  if (!notes.length) {
    for (const task of input.tasks.filter((x) => x.groupId || x.status === 'running').slice(0, 6)) notes.push({ title: task.title, status: task.status })
  }
  const paperCols = ['#ffe8a3', '#ffd4dc', '#cdeedd', '#d8e7ff']
  if (notes.length) {
    for (let i = 0; i < Math.min(8, notes.length); i++) {
      const col = i % 4, row = Math.floor(i / 4)
      const nx = r.x + 6 + col * 41.5, ny = r.y + 14 + row * 13
      ctx.fillStyle = paperCols[i % paperCols.length]!
      ctx.fillRect(nx, ny, 38, 11.5)
      ctx.fillStyle = notes[i]!.status === 'done' ? '#45a86b' : notes[i]!.status === 'running' ? '#4f86c6' : '#c98b4b'
      ctx.fillRect(nx, ny, 3, 11.5)
      txt(ctx, notes[i]!.title.replace(/\s+/g, '').slice(0, 4) || '任务', nx + 5, ny + 8.5, 7, '#4a3d35', '600')
    }
  } else {
    // 空闲时的架构流程示意 + 便签
    ctx.strokeStyle = '#9fb4c8'; ctx.lineWidth = 1.4
    for (const bx of [r.x + 12, r.x + 68, r.x + 124]) { rr(ctx, bx, r.y + 18, 28, 14, 2); ctx.stroke() }
    ctx.beginPath(); ctx.moveTo(r.x + 40, r.y + 25); ctx.lineTo(r.x + 66, r.y + 25); ctx.moveTo(r.x + 96, r.y + 25); ctx.lineTo(r.x + 122, r.y + 25); ctx.stroke()
  }
  // 笔槽与马克笔
  ctx.fillStyle = '#b5a895'; ctx.fillRect(r.x + 22, r.y + r.h + 2, 74, 2.5)
  ctx.fillStyle = '#e76f51'; ctx.fillRect(r.x + 30, r.y + r.h + 0.5, 18, 2)
  ctx.fillStyle = '#4f86c6'; ctx.fillRect(r.x + 56, r.y + r.h + 0.5, 18, 2)
  ctx.restore()
}

function drawMeetingScreen(ctx: CanvasRenderingContext2D, input: RichRenderInput, now: number, t: MTheme): void {
  const r = MEETING_SCREEN_RECT
  const running = (input.meetings || []).find((m) => m.status === 'running')
  ctx.save()
  shadow(ctx, t.dark, 10, 4)
  ctx.fillStyle = '#242c3b'; rr(ctx, r.x - 4, r.y - 4, r.w + 8, r.h + 10, 6); ctx.fill()
  noShadow(ctx)
  const g = ctx.createLinearGradient(r.x, r.y, r.x + r.w, r.y + r.h)
  g.addColorStop(0, '#1f334a'); g.addColorStop(1, '#2c4d5b')
  ctx.fillStyle = g; ctx.fillRect(r.x, r.y, r.w, r.h)

  if (running) {
    ctx.fillStyle = '#e76f51'; ell(ctx, r.x + 12, r.y + 11, 3.5, 3.5); ctx.fill()
    txt(ctx, `讨论中 · 第 ${running.currentRound || 1}/${running.rounds || '∞'} 轮`, r.x + 20, r.y + 14, 9, '#ffd166', '700')
    txt(ctx, running.topic.slice(0, 18), r.x + 10, r.y + 30, 10.5, '#ffffff', '600')
    txt(ctx, '点击查看实时讨论 ›', r.x + 10, r.y + 41, 8, '#a8ddd6', '500')
  } else {
    txt(ctx, '会议室 · 远程协作屏', r.x + 10, r.y + 14, 9, '#9be0d4', '700')
    // 四人视频小窗 + 议程条
    const cols = ['#e8b4a6', '#9fc2ec', '#a7dcc2', '#c9bdec']
    for (let i = 0; i < 4; i++) {
      const vx = r.x + 9 + i * 30, vy = r.y + 20
      ctx.fillStyle = 'rgba(255,255,255,0.12)'; rr(ctx, vx, vy, 26, 18, 3); ctx.fill()
      ctx.fillStyle = cols[i]!; ell(ctx, vx + 13, vy + 8, 4, 4); ctx.fill()
      ctx.fillRect(vx + 8, vy + 12, 10, 5)
    }
    ctx.fillStyle = 'rgba(255,255,255,0.16)'; rr(ctx, r.x + 132, r.y + 21, 44, 4, 2); ctx.fill()
    ctx.fillStyle = 'rgba(255,255,255,0.26)'; rr(ctx, r.x + 132, r.y + 29, 36, 4, 2); ctx.fill()
    txt(ctx, '点击发起会议 ›', r.x + 10, r.y + 41, 8, '#d5efeb', '600')
  }
  // 屏幕下方设备条与指示灯
  ctx.fillStyle = t.metal; rr(ctx, r.x + r.w / 2 - 18, r.y + r.h + 3, 36, 4, 2); ctx.fill()
  ctx.fillStyle = running ? (Math.sin(now / 300) > 0 ? '#6bcb77' : '#3b8f52') : '#6bcb77'
  ell(ctx, r.x + r.w - 10, r.y + r.h + 2, 1.6, 1.6); ctx.fill()
  ctx.restore()
}

function drawRoundTable(ctx: CanvasRenderingContext2D, r: Rect, t: MTheme, activeMeeting: boolean): void {
  ctx.save()
  ctx.fillStyle = t.dark ? 'rgba(0,0,0,0.3)' : 'rgba(60,48,32,0.16)'
  rr(ctx, r.x + 4, r.y + 7, r.w, r.h, 26); ctx.fill()

  // 桌腿与桌体
  ctx.fillStyle = t.woodDark
  ctx.fillRect(r.x + 28, r.y + r.h - 10, 14, 12)
  ctx.fillRect(r.x + r.w - 42, r.y + r.h - 10, 14, 12)
  ctx.fillStyle = t.deskWoodEdge
  rr(ctx, r.x, r.y + 4, r.w, r.h - 4, 25); ctx.fill()
  ctx.fillStyle = t.deskWood
  rr(ctx, r.x, r.y - 2, r.w, r.h - 7, 24); ctx.fill()
  ctx.strokeStyle = 'rgba(255,255,255,0.42)'; ctx.lineWidth = 1.4
  rr(ctx, r.x + 2, r.y, r.w - 4, r.h - 11, 22); ctx.stroke()

  // 中央桌旗与会议设备
  ctx.fillStyle = activeMeeting ? 'rgba(63,167,163,0.28)' : rgba('#3fa7a3', t.dark ? 0.22 : 0.2)
  rr(ctx, r.x + 24, r.y + r.h / 2 - 11, r.w - 48, 20, 8); ctx.fill()
  ctx.fillStyle = '#3a4658'; rr(ctx, r.x + r.w / 2 - 14, r.y + r.h / 2 - 6, 28, 11, 5); ctx.fill()
  ctx.fillStyle = activeMeeting ? '#6bcb77' : '#9adbd1'; ell(ctx, r.x + r.w / 2, r.y + r.h / 2 - 0.5, 3, 2.5); ctx.fill()

  // 8 个席位笔记本/本子与杯子，对齐 MEET_SPOTS
  MEET_SPOTS.forEach((m, i) => {
    const lx = m.x - 13
    const ly = i < 4 ? r.y + 6 : r.y + r.h - 24
    ctx.fillStyle = '#f4f6fa'; rr(ctx, lx, ly + 7, 26, 11, 2); ctx.fill()
    ctx.fillStyle = i % 2 ? '#3d4f66' : '#5b6f88'; rr(ctx, lx + 1, ly, 24, 8, 2); ctx.fill()
    ctx.fillStyle = i % 2 ? '#9fd4ff' : '#b8f0e5'; ctx.fillRect(lx + 4, ly + 2, 12, 4)
    ctx.fillStyle = CUP_COLS[i % CUP_COLS.length]!; ell(ctx, lx + 33, ly + 11, 3.5, 3.5); ctx.fill()
    // 小本子
    ctx.fillStyle = '#fffaf0'; rr(ctx, lx - 15, ly + 8, 10, 9, 1.5); ctx.fill()
    ctx.fillStyle = '#e0a43c'; ctx.fillRect(lx - 15, ly + 8, 2, 9)
  })

  // 中央小花瓶
  const vx = r.x + r.w / 2 - 42, vy = r.y + r.h / 2 - 1
  ctx.fillStyle = '#e8f1ef'; ell(ctx, vx, vy, 6, 5); ctx.fill()
  ctx.fillStyle = '#63ad7d'; ell(ctx, vx - 3, vy - 5, 4, 3); ctx.fill(); ell(ctx, vx + 3, vy - 5, 4, 3); ctx.fill()
  ctx.restore()
}

function drawCoffeeBackbar(ctx: CanvasRenderingContext2D, t: MTheme): void {
  ctx.save()
  // 黑板菜单（底部高于台面设备，不遮挡）
  ctx.fillStyle = t.woodDark; rr(ctx, 158, 62, 94, 35, 4); ctx.fill()
  ctx.fillStyle = t.dark ? '#263a35' : '#2f4a42'; rr(ctx, 161, 65, 88, 29, 2); ctx.fill()
  txt(ctx, 'COFFEE  ·  MENU', 205, 75, 8, '#f5d78e', '700', 'center')
  txt(ctx, '手冲  拿铁  美式', 205, 88, 7.5, '#eef5ef', '500', 'center')

  // 高位马克杯架（位于咖啡机顶部之上）
  for (let i = 0; i < 6; i++) {
    const bx = 50 + i * 16
    ctx.fillStyle = i % 2 ? '#f4efe6' : CUP_COLS[i]!
    rr(ctx, bx, 84 + (i % 2), 11, 10 - (i % 2), 2); ctx.fill()
    ctx.fillStyle = 'rgba(255,255,255,0.55)'; ctx.fillRect(bx + 2, 86, 2, 6)
  }
  ctx.fillStyle = t.woodDark; ctx.fillRect(46, 95, 104, 3)
  ctx.fillStyle = t.wood; ctx.fillRect(46, 94, 104, 2)
  ctx.restore()
}

function drawCoffeeCounter(ctx: CanvasRenderingContext2D, now: number, t: MTheme): void {
  const r = COFFEE_RECT
  ctx.save()
  ctx.fillStyle = t.dark ? 'rgba(0,0,0,0.28)' : 'rgba(80,50,25,0.16)'
  rr(ctx, r.x + 3, r.y + 6, r.w, r.h, 6); ctx.fill()
  // 木柜体与柜门
  ctx.fillStyle = t.wood; rr(ctx, r.x, r.y, r.w, r.h - 2, 5); ctx.fill()
  ctx.fillStyle = t.woodDark
  for (let i = 0; i < 4; i++) {
    rr(ctx, r.x + 7 + i * 46, r.y + 11, 40, 26, 3); ctx.strokeStyle = rgba('#5e3e25', 0.45); ctx.lineWidth = 1; ctx.stroke()
    ctx.fillStyle = t.woodDark; ctx.fillRect(r.x + 25 + i * 46, r.y + 15, 5, 2)
  }
  // 大理石台面
  ctx.fillStyle = '#f6f1e7'; rr(ctx, r.x - 3, r.y - 3, r.w + 6, 11, 4); ctx.fill()
  ctx.strokeStyle = 'rgba(120,100,80,0.2)'; ctx.lineWidth = 1; ctx.stroke()

  // 意式咖啡机
  const mx = r.x + 14, my = r.y - 23
  ctx.fillStyle = '#384354'; rr(ctx, mx, my, 40, 24, 4); ctx.fill()
  ctx.fillStyle = '#5c6b80'; rr(ctx, mx + 3, my + 3, 34, 7, 2); ctx.fill()
  ctx.fillStyle = '#6bcb77'; ell(ctx, mx + 7, my + 6.5, 1.5, 1.5); ctx.fill()
  ctx.fillStyle = '#e8edf3'; ctx.fillRect(mx + 9, my + 14, 12, 8)
  ctx.fillStyle = '#c98b5b'; ctx.fillRect(mx + 21, my + 15, 11, 3)
  // 蒸汽
  ctx.strokeStyle = 'rgba(255,255,255,0.72)'; ctx.lineWidth = 1.3; ctx.lineCap = 'round'
  for (let i = 0; i < 2; i++) {
    ctx.beginPath()
    for (let k = 0; k < 6; k++) {
      const sx = mx + 14 + i * 4 + Math.sin(now / 360 + k * 0.85 + i) * 2
      const sy = my + 8 - k * 2.8
      if (k === 0) ctx.moveTo(sx, sy); else ctx.lineTo(sx, sy)
    }
    ctx.stroke()
  }

  // 磨豆机
  ctx.fillStyle = '#4c5565'; rr(ctx, r.x + 62, r.y - 18, 16, 19, 3); ctx.fill()
  ctx.fillStyle = 'rgba(190,225,240,0.75)'; ell(ctx, r.x + 70, r.y - 21, 7, 5); ctx.fill()

  // 甜点展示柜
  const px = r.x + 88
  ctx.fillStyle = 'rgba(210,235,245,0.78)'; rr(ctx, px, r.y - 18, 50, 18, 3); ctx.fill()
  ctx.strokeStyle = '#9bb3bf'; ctx.lineWidth = 1; ctx.stroke()
  ctx.fillStyle = '#e5b263'; ell(ctx, px + 12, r.y - 6, 7, 3.5); ctx.fill()
  ctx.fillStyle = '#d98d62'; ell(ctx, px + 28, r.y - 7, 6, 4); ctx.fill()
  ctx.fillStyle = '#f4d06f'; ell(ctx, px + 40, r.y - 6, 5, 3); ctx.fill()

  // 叠放的纸杯与水壶
  for (let i = 0; i < 3; i++) {
    ctx.fillStyle = i % 2 ? '#e8f0eb' : '#fffaf0'
    rr(ctx, r.x + 150 + i * 11, r.y - 10, 8, 10, 2); ctx.fill()
    ctx.fillStyle = '#c98b5b'; ctx.fillRect(r.x + 150 + i * 11, r.y - 6, 8, 3)
  }
  ctx.fillStyle = '#b7c2cc'; ell(ctx, r.x + 184, r.y - 6, 6, 6); ctx.fill()

  // 吧凳
  for (const sx of [68, 212]) {
    ctx.fillStyle = 'rgba(50,35,20,0.14)'; ell(ctx, sx, 212, 13, 5); ctx.fill()
    ctx.fillStyle = t.metal; ctx.fillRect(sx - 1.5, 201, 3, 10)
    ctx.fillStyle = '#d98b5f'; ell(ctx, sx, 200, 13, 6); ctx.fill()
    ctx.strokeStyle = 'rgba(255,255,255,0.4)'; ctx.lineWidth = 1; ctx.stroke()
  }
  ctx.restore()
}

function drawBookshelf(ctx: CanvasRenderingContext2D, r: Rect, t: MTheme): void {
  ctx.save()
  ctx.fillStyle = 'rgba(50,35,20,0.15)'; ctx.fillRect(r.x + 3, r.y + 5, r.w, r.h + 2)
  ctx.fillStyle = t.woodDark; rr(ctx, r.x, r.y - 8, r.w, r.h + 10, 4); ctx.fill()
  ctx.fillStyle = t.wood; rr(ctx, r.x + 3, r.y - 5, r.w - 6, r.h + 3, 2); ctx.fill()

  const cols = ['#e76f51', '#e9c46a', '#4db6a3', '#457b9d', '#9b72cf', '#6bcb77', '#d9826b']
  // 上下两层书脊
  for (let tier = 0; tier < 2; tier++) {
    const top = r.y - 4 + tier * 14
    ctx.fillStyle = t.woodDark; ctx.fillRect(r.x + 5, top, r.w - 10, 13)
    let x = r.x + 8, i = 0
    while (x < r.x + r.w - 24) {
      const bw = 4 + (i % 3), bh = 9 + ((i * 3) % 4)
      ctx.fillStyle = cols[(i + tier * 3) % cols.length]!
      ctx.fillRect(x, top + 13 - bh, bw, bh)
      ctx.fillStyle = 'rgba(255,255,255,0.32)'; ctx.fillRect(x + 1, top + 13 - bh + 2, 1, bh - 4)
      x += bw + 1.5; i++
    }
    ctx.fillStyle = t.wood; ctx.fillRect(r.x + 3, top + 13, r.w - 6, 3)
  }
  // 顶部奖杯与多肉
  ctx.fillStyle = '#f4c95d'; ell(ctx, r.x + r.w - 13, r.y - 12, 5, 5); ctx.fill()
  ctx.fillRect(r.x + r.w - 15, r.y - 9, 4, 5); ctx.fillRect(r.x + r.w - 17, r.y - 4, 8, 2)
  ctx.restore()
}

function drawReadingProps(ctx: CanvasRenderingContext2D, t: MTheme): void {
  // 阅读小圆桌
  const r = READ_TABLE_RECT
  ctx.save()
  ctx.fillStyle = 'rgba(50,35,20,0.14)'; ell(ctx, r.x + r.w / 2, r.y + r.h, 30, 8); ctx.fill()
  ctx.fillStyle = t.woodDark; ell(ctx, r.x + r.w / 2, r.y + r.h - 2, 10, 4); ctx.fill()
  ctx.fillRect(r.x + r.w / 2 - 3, r.y + 10, 6, r.h - 8)
  ctx.fillStyle = t.wood; ell(ctx, r.x + r.w / 2, r.y + 12, 29, 16); ctx.fill()
  ctx.fillStyle = t.woodSoft; ell(ctx, r.x + r.w / 2, r.y + 10, 27, 14); ctx.fill()
  // 翻开的书
  ctx.fillStyle = '#fffdf7'; rr(ctx, r.x + 12, r.y + 5, 15, 11, 1); ctx.fill(); rr(ctx, r.x + 27, r.y + 5, 15, 11, 1); ctx.fill()
  ctx.strokeStyle = '#b9ab98'; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(r.x + 27, r.y + 5); ctx.lineTo(r.x + 27, r.y + 16); ctx.stroke()
  // 绿色银行家台灯
  ctx.fillStyle = '#c9a24b'; ctx.fillRect(r.x + 43, r.y + 8, 2, 10)
  ctx.fillStyle = '#3e8e6d'; rr(ctx, r.x + 38, r.y + 4, 12, 5, 2); ctx.fill()

  // 单人扶手阅读椅
  const c = READ_CHAIR_RECT
  ctx.fillStyle = 'rgba(50,35,20,0.15)'; rr(ctx, c.x + 2, c.y + 4, c.w, c.h, 10); ctx.fill()
  ctx.fillStyle = '#9b72cf'; rr(ctx, c.x, c.y, c.w, c.h - 4, 10); ctx.fill()
  ctx.fillStyle = '#b595df'; rr(ctx, c.x + 6, c.y + 8, c.w - 12, c.h - 14, 6); ctx.fill()
  ctx.fillStyle = '#ffd166'; rr(ctx, c.x + 11, c.y + 11, 15, 13, 4); ctx.fill()
  ctx.fillStyle = '#d98d62'; rr(ctx, c.x - 3, c.y + 10, 8, 24, 4); ctx.fill()

  // 落地灯
  const lx = 238, ly = 400
  ctx.fillStyle = 'rgba(40,30,20,0.14)'; ell(ctx, lx, ly + 10, 10, 4); ctx.fill()
  ctx.fillStyle = t.metal; ell(ctx, lx, ly + 8, 8, 3); ctx.fill(); ctx.fillRect(lx - 1.5, ly - 28, 3, 36)
  ctx.fillStyle = '#f3cf7a'; ctx.beginPath(); ctx.moveTo(lx - 10, ly - 18); ctx.lineTo(lx - 6, ly - 32); ctx.lineTo(lx + 6, ly - 32); ctx.lineTo(lx + 10, ly - 18); ctx.closePath(); ctx.fill()
  ctx.restore()
}

function drawSofa(ctx: CanvasRenderingContext2D, r: Rect, now: number, t: MTheme): void {
  ctx.save()
  ctx.fillStyle = 'rgba(50,35,20,0.16)'; rr(ctx, r.x + 3, r.y + 6, r.w, r.h, 12); ctx.fill()
  // 木脚
  ctx.fillStyle = t.woodDark
  for (const fx of [r.x + 10, r.x + r.w - 14]) ctx.fillRect(fx, r.y + r.h - 4, 5, 7)
  // 靠背与坐垫
  ctx.fillStyle = shadeHex(t.sofa, -22); rr(ctx, r.x, r.y - 8, r.w, r.h - 2, 13); ctx.fill()
  ctx.fillStyle = t.sofa; rr(ctx, r.x + 8, r.y - 3, r.w - 16, r.h - 12, 10); ctx.fill()
  const cw = (r.w - 30) / 3
  for (let i = 0; i < 3; i++) {
    ctx.fillStyle = shadeHex(t.sofa, i % 2 ? 8 : 14)
    rr(ctx, r.x + 11 + i * (cw + 2), r.y + 6, cw, r.h - 15, 7); ctx.fill()
  }
  // 扶手
  ctx.fillStyle = shadeHex(t.sofa, -14)
  rr(ctx, r.x - 2, r.y + 2, 15, r.h, 7); ctx.fill()
  rr(ctx, r.x + r.w - 13, r.y + 2, 15, r.h, 7); ctx.fill()
  // 抱枕
  ctx.fillStyle = '#ffd166'; rr(ctx, r.x + 17, r.y + 8, 20, 17, 5); ctx.fill()
  ctx.fillStyle = '#ff9eb5'; rr(ctx, r.x + r.w - 42, r.y + 8, 19, 16, 5); ctx.fill()

  // 沙发上打盹的橘猫（呼吸 + 摆尾）
  const breath = Math.sin(now / 680) * 0.8
  const cx = r.x + 68, cy = r.y + 21
  ctx.strokeStyle = '#cf7d32'; ctx.lineWidth = 3; ctx.lineCap = 'round'
  ctx.beginPath(); ctx.moveTo(cx - 10, cy + 2); ctx.quadraticCurveTo(cx - 19, cy + Math.sin(now / 900) * 2, cx - 14, cy - 5); ctx.stroke()
  ctx.fillStyle = '#efa252'; ell(ctx, cx, cy, 12, 6.5 + breath * 0.35); ctx.fill()
  ell(ctx, cx + 9, cy - 2, 6, 5.5); ctx.fill()
  ctx.beginPath(); ctx.moveTo(cx + 4, cy - 6); ctx.lineTo(cx + 6, cy - 11); ctx.lineTo(cx + 9, cy - 7); ctx.fill()
  ctx.beginPath(); ctx.moveTo(cx + 10, cy - 7); ctx.lineTo(cx + 13, cy - 11); ctx.lineTo(cx + 15, cy - 5); ctx.fill()
  ctx.strokeStyle = '#5c3b25'; ctx.lineWidth = 1
  ctx.beginPath(); ctx.moveTo(cx + 7, cy - 2); ctx.lineTo(cx + 9, cy - 2); ctx.stroke()

  // 地面游戏手柄与坐垫
  for (const [cx0, cy0, col] of [[180, 582, '#e9c46a'], [206, 584, '#4f86c6']] as Array<[number, number, string]>) {
    ctx.fillStyle = rgba(col, 0.8); ell(ctx, cx0, cy0, 12, 7); ctx.fill()
    ctx.strokeStyle = 'rgba(255,255,255,0.45)'; ctx.lineWidth = 1; ctx.stroke()
  }
  ctx.fillStyle = '#3c4354'; rr(ctx, 150, 579, 18, 11, 5); ctx.fill()
  ctx.fillStyle = '#e76f51'; ell(ctx, 163, 583, 1.8, 1.8); ctx.fill()
  ctx.fillStyle = '#6bcb77'; ell(ctx, 160, 586, 1.5, 1.5); ctx.fill()
  ctx.restore()
}

function drawTvConsole(ctx: CanvasRenderingContext2D, now: number, t: MTheme): void {
  const r = TV_CONSOLE_RECT
  ctx.save()
  ctx.fillStyle = 'rgba(45,30,35,0.18)'; rr(ctx, r.x + 3, r.y + 8, r.w, r.h - 4, 6); ctx.fill()
  // 电视柜
  ctx.fillStyle = t.woodDark; rr(ctx, r.x, r.y + 26, r.w, 20, 4); ctx.fill()
  ctx.fillStyle = t.wood; rr(ctx, r.x + 2, r.y + 26, r.w - 4, 16, 3); ctx.fill()
  ctx.fillStyle = t.woodDark; ctx.fillRect(r.x + r.w / 2, r.y + 27, 2, 15)
  ctx.fillStyle = '#f4e3c8'; ctx.fillRect(r.x + r.w / 2 - 14, r.y + 32, 8, 2); ctx.fillRect(r.x + r.w / 2 + 7, r.y + 32, 8, 2)
  // 游戏主机 + 手柄底座
  ctx.fillStyle = '#2d3442'; rr(ctx, r.x + 12, r.y + 20, 14, 8, 2); ctx.fill()
  ctx.fillStyle = '#4ecdc4'; ctx.fillRect(r.x + 14, r.y + 23, 10, 1.5)

  // 电视屏幕与支脚
  const tx = r.x + 4, ty = r.y, tw = r.w - 8, th = 29
  ctx.fillStyle = t.metal; ctx.fillRect(tx + 16, ty + th, 4, 5); ctx.fillRect(tx + tw - 20, ty + th, 4, 5)
  ctx.fillStyle = '#242c3a'; rr(ctx, tx - 3, ty - 3, tw + 6, th + 6, 5); ctx.fill()
  const tg = ctx.createLinearGradient(tx, ty, tx + tw, ty + th)
  tg.addColorStop(0, '#283e68'); tg.addColorStop(1, '#6d4c8e')
  ctx.fillStyle = tg; ctx.fillRect(tx, ty, tw, th)
  ctx.fillStyle = '#76d7b7'; ctx.fillRect(tx + 8, ty + 22, 32, 3); ctx.fillRect(tx + 50, ty + 17, 26, 3); ctx.fillRect(tx + 86, ty + 23, 30, 3)
  ctx.fillStyle = '#ffd166'; ctx.fillRect(tx + 19, ty + 14, 6, 8)
  ctx.fillStyle = '#ff8fab'; ell(ctx, tx + 63, ty + 9 + Math.sin(now / 400) * 2, 3, 3); ctx.fill()
  txt(ctx, 'CO-OP', tx + tw - 20, ty + 12, 7, 'rgba(255,255,255,0.8)', '700', 'center')
  ctx.restore()
}

function drawPartitionWall(ctx: CanvasRenderingContext2D, w: Rect, t: MTheme): void {
  ctx.save()
  ctx.fillStyle = 'rgba(45,32,20,0.15)'; rr(ctx, w.x + 2, w.y + 4, w.w, w.h + 4, 3); ctx.fill()
  ctx.fillStyle = t.trim; rr(ctx, w.x, w.y, w.w, w.h, 2); ctx.fill()
  ctx.fillStyle = t.wall; rr(ctx, w.x, w.y, w.w, w.h - 4, 2); ctx.fill()
  ctx.fillStyle = 'rgba(255,255,255,0.55)'; ctx.fillRect(w.x + 1, w.y + 1, w.w - 2, 2)
  ctx.restore()
}

function drawArcade(ctx: CanvasRenderingContext2D, now: number, t: MTheme): void {
  const r = ARCADE_RECT
  ctx.save()
  ctx.fillStyle = 'rgba(40,25,45,0.2)'; rr(ctx, r.x + 2, r.y + 6, r.w, r.h, 5); ctx.fill()
  ctx.fillStyle = '#5d3f8c'; rr(ctx, r.x, r.y, r.w, r.h, 5); ctx.fill()
  ctx.fillStyle = '#7b5ab0'; rr(ctx, r.x + 3, r.y + 2, r.w - 6, 9, 3); ctx.fill()
  txt(ctx, 'PLAY', r.x + r.w / 2, r.y + 8.5, 6.5, '#ffd166', '800', 'center')
  // 屏幕
  ctx.fillStyle = '#1d2438'; rr(ctx, r.x + 5, r.y + 13, r.w - 10, 19, 2); ctx.fill()
  const hueCols = ['#6bcb77', '#4ecdc4', '#ffd166']
  for (let row = 0; row < 2; row++) {
    for (let k = 0; k < 3; k++) {
      ctx.fillStyle = hueCols[(row + k + Math.floor(now / 500)) % hueCols.length]!
      ctx.fillRect(r.x + 9 + k * 7, r.y + 16 + row * 6, 4, 4)
    }
  }
  // 操控台
  ctx.fillStyle = '#3a2d55'; rr(ctx, r.x - 2, r.y + 33, r.w + 4, 8, 3); ctx.fill()
  ctx.fillStyle = '#e76f51'; ell(ctx, r.x + 12, r.y + 36, 2.2, 2.2); ctx.fill()
  ctx.fillStyle = '#ffd166'; ell(ctx, r.x + 18, r.y + 36, 2, 2); ctx.fill()
  ctx.strokeStyle = '#d7deea'; ctx.lineWidth = 1.5
  ctx.beginPath(); ctx.moveTo(r.x + 28, r.y + 37); ctx.lineTo(r.x + 28, r.y + 33); ctx.stroke()
  ctx.fillStyle = '#ff5d73'; ell(ctx, r.x + 28, r.y + 33, 2, 2); ctx.fill()
  // 投币口
  ctx.fillStyle = '#ffd166'; ctx.fillRect(r.x + 16, r.y + 43, 6, 3)
  void t
  ctx.restore()
}

function drawCatTree(ctx: CanvasRenderingContext2D, now: number): void {
  const cx = 262, cy = 568
  ctx.save()
  ctx.fillStyle = 'rgba(60,40,25,0.16)'; ell(ctx, cx, cy + 12, 20, 7); ctx.fill()
  ctx.fillStyle = '#c79b72'; ell(ctx, cx, cy + 9, 18, 7); ctx.fill()
  ctx.fillStyle = '#d9b38c'; ctx.fillRect(cx - 3, cy - 28, 6, 36)
  ctx.strokeStyle = 'rgba(120,85,50,0.35)'; ctx.lineWidth = 1
  for (let y = cy - 26; y < cy + 6; y += 3) { ctx.beginPath(); ctx.moveTo(cx - 3, y); ctx.lineTo(cx + 3, y); ctx.stroke() }
  // 顶窝与中跳台
  ctx.fillStyle = '#e8caa8'; ell(ctx, cx + 4, cy - 28, 17, 7); ctx.fill()
  ctx.fillStyle = '#f4dcc2'; ell(ctx, cx + 4, cy - 30, 13, 5); ctx.fill()
  ctx.fillStyle = '#e8caa8'; ell(ctx, cx - 10, cy - 10, 12, 5); ctx.fill()
  // 挂着的小毛球
  const sw = Math.sin(now / 650) * 3
  ctx.strokeStyle = '#8c6a4d'; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(cx + 16, cy - 26); ctx.lineTo(cx + 16 + sw, cy - 14); ctx.stroke()
  ctx.fillStyle = '#e76f51'; ell(ctx, cx + 16 + sw, cy - 12, 3.5, 3.5); ctx.fill()
  // 小毛线团
  ctx.fillStyle = '#4f86c6'; ell(ctx, cx - 18, cy + 12, 4, 4); ctx.fill()
  ctx.restore()
}

function drawGymProps(ctx: CanvasRenderingContext2D, t: MTheme): void {
  // 动感单车
  const r = GYM_BIKE_RECT
  ctx.save()
  ctx.fillStyle = 'rgba(40,35,25,0.16)'; ell(ctx, r.x + 26, r.y + 34, 28, 7); ctx.fill()
  ctx.strokeStyle = '#444d5c'; ctx.lineWidth = 4; ctx.lineCap = 'round'
  ctx.beginPath(); ctx.moveTo(r.x + 10, r.y + 30); ctx.lineTo(r.x + 44, r.y + 30); ctx.moveTo(r.x + 22, r.y + 29); ctx.lineTo(r.x + 33, r.y + 10); ctx.stroke()
  // 飞轮
  ctx.fillStyle = '#5b6575'; ell(ctx, r.x + 17, r.y + 25, 10, 10); ctx.fill()
  ctx.fillStyle = '#e59b3b'; ell(ctx, r.x + 17, r.y + 25, 4, 4); ctx.fill()
  // 座椅与把手
  ctx.strokeStyle = '#39414f'; ctx.lineWidth = 3
  ctx.beginPath(); ctx.moveTo(r.x + 34, r.y + 24); ctx.lineTo(r.x + 34, r.y + 7); ctx.lineTo(r.x + 43, r.y + 5); ctx.stroke()
  ctx.fillStyle = '#2f3542'; rr(ctx, r.x + 26, r.y + 4, 15, 5, 2); ctx.fill()
  ctx.strokeStyle = '#2f3542'; ctx.lineWidth = 2.5
  ctx.beginPath(); ctx.moveTo(r.x + 42, r.y + 6); ctx.lineTo(r.x + 46, r.y - 2); ctx.lineTo(r.x + 50, r.y - 1); ctx.stroke()

  // 哑铃架
  const dx = 190, dy = 784
  ctx.fillStyle = 'rgba(40,35,25,0.16)'; ctx.fillRect(dx, dy + 16, 82, 5)
  ctx.fillStyle = t.metal; ctx.fillRect(dx + 4, dy + 2, 74, 4); ctx.fillRect(dx + 4, dy + 11, 74, 4)
  for (let i = 0; i < 5; i++) {
    const x = dx + 10 + i * 14
    ctx.fillStyle = '#363c49'; ctx.fillRect(x, dy - 2, 3, 8); ctx.fillRect(x + 8, dy - 2, 3, 8)
    ctx.fillStyle = '#596275'; ctx.fillRect(x + 2, dy + 1, 7, 2.5)
  }
  // 水杯毛巾
  ctx.fillStyle = '#4db6a3'; rr(ctx, 178, 758, 6, 12, 2); ctx.fill()
  ctx.fillStyle = '#f6f2ea'; rr(ctx, 202, 762, 12, 8, 2); ctx.fill()
  ctx.restore()
}

function drawGardenProps(ctx: CanvasRenderingContext2D, now: number, t: MTheme): void {
  // 木框花圃
  GARDEN_PLANTERS.forEach((p, idx) => {
    ctx.fillStyle = 'rgba(45,65,35,0.16)'; rr(ctx, p.x + 2, p.y + 4, p.w, p.h, 4); ctx.fill()
    ctx.fillStyle = t.wood; rr(ctx, p.x, p.y, p.w, p.h, 4); ctx.fill()
    ctx.fillStyle = '#6d523b'; rr(ctx, p.x + 3, p.y + 3, p.w - 6, p.h - 6, 3); ctx.fill()
    const cols = ['#f28ca8', '#ffd166', '#b79cff', '#ffffff', '#ff9f68']
    const vertical = p.h > p.w
    const count = Math.floor((vertical ? p.h : p.w) / 14)
    for (let i = 0; i < count; i++) {
      const fx = vertical ? p.x + p.w / 2 + (i % 2 ? 3 : -3) : p.x + 9 + i * 13
      const fy = vertical ? p.y + 10 + i * 14 : p.y + p.h / 2 + (i % 2 ? 2 : -2)
      ctx.fillStyle = '#5aa469'; ell(ctx, fx, fy, 6, 5); ctx.fill()
      ctx.fillStyle = cols[(i + idx * 2) % cols.length]!; ell(ctx, fx, fy - 2, 3.5, 3.5); ctx.fill()
    }
  })

  // 花房圆桌与两把椅子
  const r = GARDEN_TABLE_RECT
  const cx = r.x + r.w / 2, cy = r.y + r.h / 2
  ctx.fillStyle = 'rgba(40,60,30,0.14)'; ell(ctx, cx, cy + 14, 26, 9); ctx.fill()
  for (const sy of [cy - 31, cy + 32]) {
    ctx.fillStyle = '#7fa889'; ell(ctx, cx, sy, 12, 7); ctx.fill()
    ctx.strokeStyle = '#5f8b6c'; ctx.lineWidth = 1; ctx.stroke()
  }
  ctx.fillStyle = t.metal; ctx.fillRect(cx - 2, cy, 4, 20)
  ctx.fillStyle = '#f8f5ee'; ell(ctx, cx, cy - 2, 25, 19); ctx.fill()
  ctx.strokeStyle = '#d8d0c2'; ctx.lineWidth = 1; ctx.stroke()
  ctx.fillStyle = '#e76f51'; ell(ctx, cx - 9, cy - 4, 3.5, 3.5); ctx.fill()
  ctx.fillStyle = '#4db6a3'; rr(ctx, cx + 5, cy - 7, 7, 8, 2); ctx.fill()
  ctx.fillStyle = '#d18b63'; rr(ctx, cx - 2, cy - 3, 5, 5, 1); ctx.fill()
  ctx.fillStyle = '#6bcb77'; ell(ctx, cx, cy - 5, 4, 3); ctx.fill()

  // 浇水壶
  ctx.fillStyle = '#6ab0a0'; rr(ctx, 984, 730, 14, 11, 3); ctx.fill()
  ctx.strokeStyle = '#6ab0a0'; ctx.lineWidth = 2.5
  ctx.beginPath(); ctx.moveTo(997, 734); ctx.lineTo(1005, 728); ctx.stroke()
  ctx.beginPath(); ell(ctx, 985, 735, 4, 4); ctx.stroke()

  // 飞舞的小蝴蝶
  for (let i = 0; i < 2; i++) {
    const bx = 890 + Math.sin(now / 1700 + i * 2.4) * 42 + i * 40
    const by = 640 + Math.cos(now / 1300 + i) * 34
    ctx.fillStyle = i ? '#ffd166' : '#ff9ec4'
    ell(ctx, bx - 2, by, 2.5, 1.8); ctx.fill(); ell(ctx, bx + 2, by, 2.5, 1.8); ctx.fill()
  }
}

function drawOutbox(ctx: CanvasRenderingContext2D, input: RichRenderInput, now: number, t: MTheme): void {
  const r = OUTBOX_RECT
  const count = input.tasks.filter((t) => t.status === 'done' && t.deliverables?.length).length
  const pending = input.tasks.filter((t) => t.status === 'running' || t.status === 'queued').length
  ctx.save()
  if (count > 0) {
    const pulse = 0.5 + 0.5 * Math.sin(now / 700)
    ctx.shadowColor = `rgba(77,182,163,${0.3 + pulse * 0.25})`; ctx.shadowBlur = 18
  }
  ctx.fillStyle = 'rgba(35,55,50,0.18)'; rr(ctx, r.x + 3, r.y + 7, r.w, r.h, 8); ctx.fill()
  ctx.fillStyle = '#2d756b'; rr(ctx, r.x, r.y, r.w, r.h, 9); ctx.fill()
  noShadow(ctx)
  ctx.fillStyle = '#3f9488'; rr(ctx, r.x + 3, r.y + 3, r.w - 6, r.h - 10, 7); ctx.fill()
  ctx.fillStyle = '#e8f4ef'; rr(ctx, r.x - 2, r.y - 2, r.w + 4, 8, 4); ctx.fill()

  // 文件托盘与成果纸张
  ctx.fillStyle = '#d8ebe4'; rr(ctx, r.x + 12, r.y + 14, 64, 38, 4); ctx.fill()
  ctx.fillStyle = '#b7d8cd'; ctx.fillRect(r.x + 12, r.y + 33, 64, 4)
  const sheets = Math.min(6, Math.max(1, count))
  for (let i = 0; i < sheets; i++) {
    ctx.fillStyle = i === sheets - 1 ? '#fffdf7' : '#e2f1eb'
    rr(ctx, r.x + 15 + i * 1.3, r.y + 19 - i * 2, 55, 22, 2); ctx.fill()
    ctx.strokeStyle = 'rgba(45,111,102,0.22)'; ctx.lineWidth = 0.8; ctx.stroke()
  }
  ctx.fillStyle = '#2d756b'
  for (let i = 0; i < 3; i++) ctx.fillRect(r.x + 21, r.y + 23 + i * 4, 28, 1.5)

  // 快递纸箱与封箱胶带
  ctx.fillStyle = '#c99a63'; rr(ctx, r.x + 88, r.y + 16, 38, 32, 3); ctx.fill()
  ctx.fillStyle = '#e2bc86'; ctx.fillRect(r.x + 88, r.y + 24, 38, 5)
  ctx.fillStyle = '#f7e8cf'; ctx.fillRect(r.x + 105, r.y + 16, 5, 32)
  ctx.fillStyle = '#f4efe4'; ctx.fillRect(r.x + 94, r.y + 32, 11, 7)

  // 投递槽与计数牌
  ctx.fillStyle = '#ffd166'; rr(ctx, r.x + 137, r.y + 15, 31, 26, 6); ctx.fill()
  txt(ctx, '⇩', r.x + 152.5, r.y + 33, 15, '#6f4f12', '800', 'center')
  txt(ctx, `进行中 ${pending}`, r.x + 137, r.y + 52, 8, '#e8fff8', '600')

  // 标牌
  const label = `成果收发台 · ${count} 份`
  ctx.font = '700 10px Inter, "PingFang SC", sans-serif'
  const tw = Math.max(124, ctx.measureText(label).width + 26)
  ctx.fillStyle = '#fffaf0'; rr(ctx, r.x + (r.w - tw) / 2, r.y - 24, tw, 20, 9); ctx.fill()
  ctx.strokeStyle = 'rgba(45,111,102,0.38)'; ctx.lineWidth = 1; ctx.stroke()
  ctx.fillStyle = '#2d756b'; ell(ctx, r.x + (r.w - tw) / 2 + 11, r.y - 14, 3, 3); ctx.fill()
  txt(ctx, label, r.x + (r.w - tw) / 2 + 19, r.y - 10.5, 10, '#2d756b', '700')
  txt(ctx, '点击打开交付成果', r.x + r.w / 2, r.y + r.h + 13, 8.5, t.muted, '600', 'center')
  ctx.restore()
}

function drawPrinterAndServers(ctx: CanvasRenderingContext2D, now: number, t: MTheme): void {
  // 打印机/扫描一体机
  const r = PRINTER_RECT
  ctx.save()
  ctx.fillStyle = 'rgba(40,35,25,0.14)'; rr(ctx, r.x + 2, r.y + 5, r.w, r.h, 6); ctx.fill()
  ctx.fillStyle = '#e9edf2'; rr(ctx, r.x, r.y + 4, r.w, r.h - 4, 6); ctx.fill()
  ctx.fillStyle = '#cbd3de'; rr(ctx, r.x + 6, r.y - 5, r.w - 12, 13, 3); ctx.fill()
  ctx.fillStyle = '#f8fafc'; rr(ctx, r.x + 10, r.y - 11, r.w - 20, 10, 1); ctx.fill()
  ctx.fillStyle = '#384354'; rr(ctx, r.x + 8, r.y + 14, r.w - 16, 11, 3); ctx.fill()
  ctx.fillStyle = '#ffffff'; ctx.fillRect(r.x + 16, r.y + 20, r.w - 32, 13)
  ctx.fillStyle = '#9eb1c7'; for (let i = 0; i < 3; i++) ctx.fillRect(r.x + 20, r.y + 24 + i * 3, 24, 1)
  ctx.fillStyle = '#6bcb77'; ell(ctx, r.x + r.w - 12, r.y + 11, 2, 2); ctx.fill()
  txt(ctx, '打印 · 扫描', r.x + r.w / 2, r.y + r.h + 13, 8.5, t.muted, '600', 'center')

  // 构建服务器机柜
  SERVER_RACK_RECTS.forEach((s, idx) => {
    ctx.fillStyle = 'rgba(20,25,40,0.26)'; rr(ctx, s.x + 2, s.y + 4, s.w, s.h, 4); ctx.fill()
    ctx.fillStyle = '#252c3a'; rr(ctx, s.x, s.y, s.w, s.h, 4); ctx.fill()
    ctx.fillStyle = '#394357'; ctx.fillRect(s.x + 2, s.y + 2, s.w - 4, 4)
    for (let u = 0; u < 8; u++) {
      const uy = s.y + 9 + u * 11.5
      ctx.fillStyle = '#1a202c'; rr(ctx, s.x + 3, uy, s.w - 6, 8.5, 1.5); ctx.fill()
      ctx.fillStyle = (u + idx + Math.floor(now / 600)) % 4 === 0 ? '#ffd166' : '#6bcb77'
      ctx.fillRect(s.x + 6, uy + 3, 2, 2)
      ctx.fillStyle = '#5bc8e8'; ctx.fillRect(s.x + 10, uy + 3, 2, 2)
      ctx.fillStyle = '#3b465a'; ctx.fillRect(s.x + 15, uy + 3, 7, 2)
    }
  })
  txt(ctx, 'BUILD', 1207, 580, 7.5, t.muted, '700', 'center')
  ctx.restore()
}

function drawPlantPot(ctx: CanvasRenderingContext2D, x: number, y: number, t: MTheme, big = false, seed = 0): void {
  const s = big ? 1.18 : 1
  ctx.save(); ctx.translate(x, y); ctx.scale(s, s)
  ctx.fillStyle = 'rgba(45,35,20,0.14)'; ell(ctx, 2, 6, 13, 5); ctx.fill()
  const greens = [t.leaf, shadeHex(t.leaf, 18), shadeHex(t.leaf, -18), '#78b383']
  for (let i = 0; i < 7; i++) {
    const a = (i / 7) * Math.PI * 2 + seed * 0.7
    ctx.save(); ctx.translate(Math.cos(a) * 4, -8 + Math.sin(a) * 3); ctx.rotate(a * 0.55)
    ctx.fillStyle = greens[(i + seed) % greens.length]!
    ell(ctx, 0, -4, 4.5, 10); ctx.fill()
    ctx.restore()
  }
  ctx.fillStyle = t.pot
  ctx.beginPath(); ctx.moveTo(-9, -3); ctx.lineTo(9, -3); ctx.lineTo(6.5, 10); ctx.lineTo(-6.5, 10); ctx.closePath(); ctx.fill()
  ctx.fillStyle = shadeHex(t.pot, 16); rr(ctx, -10, -5, 20, 4, 2); ctx.fill()
  ctx.restore()
}

function drawWanderCat(ctx: CanvasRenderingContext2D, now: number): void {
  const cycle = ((now % 30000) + 30000) % 30000
  const x0 = 350, x1 = 1000
  let x = x0, dir = 1, walking = false
  if (cycle < 10500) { const k = cycle / 10500; x = x0 + (x1 - x0) * (0.5 - 0.5 * Math.cos(k * Math.PI)); dir = 1; walking = true }
  else if (cycle < 15000) { x = x1; dir = -1 }
  else if (cycle < 25500) { const k = (cycle - 15000) / 10500; x = x1 - (x1 - x0) * (0.5 - 0.5 * Math.cos(k * Math.PI)); dir = -1; walking = true }
  const y = 446
  ctx.save(); ctx.translate(x, y); ctx.scale(dir, 1)
  ctx.fillStyle = 'rgba(0,0,0,0.1)'; ell(ctx, 0, 1, 13, 4); ctx.fill()
  ctx.strokeStyle = '#8c8896'; ctx.lineWidth = 2.6; ctx.lineCap = 'round'
  ctx.beginPath(); ctx.moveTo(-8, -7); ctx.quadraticCurveTo(-16, -12, -13, -18); ctx.stroke()
  ctx.fillStyle = '#9b97a5'; ell(ctx, 0, -7, 9.5, 5.2); ctx.fill(); ell(ctx, 7.5, -11, 5.2, 4.6); ctx.fill()
  ctx.beginPath(); ctx.moveTo(3, -13); ctx.lineTo(4, -19); ctx.lineTo(7.5, -15); ctx.fill()
  ctx.beginPath(); ctx.moveTo(7.5, -15); ctx.lineTo(10.5, -19); ctx.lineTo(11.5, -13); ctx.fill()
  ctx.fillStyle = '#7c7888'; ell(ctx, -3, -8, 3, 3); ctx.fill()
  if (walking) {
    const sw = Math.sin(now / 110) * 2.5
    ctx.fillStyle = '#7c7888'; ctx.fillRect(-5 + sw, -4, 2.5, 4); ctx.fillRect(4 - sw, -4, 2.5, 4)
  } else { ctx.fillStyle = '#7c7888'; ctx.fillRect(4, -4, 2.5, 4); ctx.fillRect(-5, -4, 2.5, 4) }
  ctx.restore()
}

function isHomeSeated(c: OfficeCharacter, a: ActorV): boolean {
  if (c.deskIndex === null || c.deskIndex === undefined || a.moving || a.path.length || !a.sitting) return false
  const d = deskByIndex(c.deskIndex)
  return !!d && Math.hypot(a.x - d.seatX, a.y - d.seatY) < 26
}

function isFacingDeskMonitor(c: OfficeCharacter, a: ActorV | undefined): boolean {
  return !!a && isHomeSeated(c, a) && a.dir === 'up'
}

function drawActor(ctx: CanvasRenderingContext2D, a: ActorV, c: OfficeCharacter, now: number, selected: boolean, t: MTheme, isBusy: boolean): void {
  const sitting = a.sitting && !a.moving && a.path.length === 0
  const scale = sitting ? 1.32 : 1.40
  const dw = AVATAR_W * scale, dh = AVATAR_H * scale
  // 坐姿把鞋底（逻辑 ly≈71）对齐到椅脚略上方 a.y+4；站姿对齐地面 a.y
  const feetY = sitting ? a.y + 4 + 5 * scale : a.y + 7

  ctx.fillStyle = t.dark ? 'rgba(0,0,0,0.28)' : 'rgba(65,48,30,0.14)'
  ell(ctx, a.x, sitting ? a.y + 7 : a.y + 1, sitting ? 19 : 18, 5.5); ctx.fill()
  if (selected) {
    ctx.strokeStyle = '#5b9cf6'; ctx.lineWidth = 2
    ell(ctx, a.x, a.y + 4, 25, 9); ctx.stroke()
  }

  const dir: SpriteDir = a.moving ? a.dir : (sitting ? a.dir : (a.idleSpot?.dir || a.dir))
  const frame = a.moving ? Math.floor(now / 145 + a.bobOffset) % 4 : (dir === 'up' ? Math.floor(now / 360) % 4 : 0)
  const phase = c.runtime?.phase
  const mood: SpriteMood = a.loveUntil > now ? 'love' : a.localBubble && a.localBubbleUntil && a.localBubbleUntil > now && !isBusy ? 'happy' : moodForPhase(phase)
  // 直接矢量绘制，不取整坐标也不经过位图缩放，保持边缘锐利
  drawAvatarHd(ctx, c.avatar, dir, frame, mood, sitting, a.x - dw / 2, feetY - dh, dw, dh)

  // 背对镜头坐定时：椅背在身体近镜头一侧遮挡腰臀；转身面向镜头时椅背在身后不挡脸
  if (sitting && dir === 'up') drawChairBackOverlay(ctx, a.x, a.y, c.isManager ? t.chairMgr : t.chair)
}

export function renderRichOfficeFrame(ctx: CanvasRenderingContext2D, input: RichRenderInput): void {
  const { cssW, cssH, dpr, zoom, panX, panY, settings } = input
  const t = mtOf(settings)
  const now = performance.now()

  ctx.save()
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.fillStyle = settings.lighting === 'night' && !t.dark ? '#202943' : settings.lighting === 'sunset' && !t.dark ? '#ead7c3' : t.floor
  ctx.fillRect(0, 0, cssW, cssH)

  const baseScale = Math.min(cssW / (WORLD_W + 36), cssH / (WORLD_H + 36))
  const s = baseScale * zoom
  const ox = (cssW - WORLD_W * s) / 2 + panX
  const oy = (cssH - WORLD_H * s) / 2 + panY
  const themeKey = String(settings.floorTheme || 'cream')

  if (!floorCache || floorKey !== themeKey) {
    floorCache = buildFloor(t, themeKey)
    floorKey = themeKey
  }
  ctx.save()
  ctx.translate(ox, oy); ctx.scale(s, s)
  ctx.drawImage(floorCache, -160, -160, WORLD_W + 320, WORLD_H + 320)

  // 墙面动态内容（先画，角色与家具在其前方）
  drawWindowsDynamic(ctx, settings.lighting || 'day', now, t)
  drawBrandSign(ctx, settings.teamName, t)
  drawPlaque(ctx, 286, 64, 126, '研发办公区', '#4f86c6', t, '工位 · 代码 · 实现')
  drawPlaque(ctx, 42, 58, 104, '咖啡水吧', '#d9834f', t)
  drawPlaque(ctx, 42, 308, 104, '阅读书房', '#9b72cf', t)
  drawPlaque(ctx, 42, 614, 112, '活力健身角', '#e59b3b', t)
  drawPlaque(ctx, 852, 552, 108, '阳光花房', '#5aa469', t)
  drawPlaque(ctx, 40, 576, 104, '娱乐游戏区', '#e05d8f', t)

  // 协作连线
  if (input.showLinks) {
    ctx.save()
    ctx.strokeStyle = t.dark ? 'rgba(130,180,255,0.32)' : 'rgba(79,134,198,0.32)'
    ctx.lineWidth = 1.8; ctx.setLineDash([5, 6]); ctx.lineDashOffset = -(now / 60) % 11
    for (const g of input.groups.filter((x) => x.status === 'running').slice(0, 2)) {
      const mgr = input.actors.get(g.managerId)
      if (!mgr) continue
      for (const tid of (g.taskIds || []).slice(0, 5)) {
        const task = input.tasks.find((x) => x.id === tid)
        if (!task || !['running', 'queued'].includes(task.status)) continue
        const a = input.actors.get(task.characterId)
        if (!a || a.id === mgr.id) continue
        ctx.beginPath(); ctx.moveTo(mgr.x, mgr.y - 8)
        ctx.quadraticCurveTo((mgr.x + a.x) / 2, Math.min(mgr.y, a.y) - 40, a.x, a.y - 8); ctx.stroke()
      }
    }
    ctx.restore()
  }

  interface Job { y: number; ord: number; fn: () => void }
  const jobs: Job[] = []
  const push = (y: number, ord: number, fn: () => void) => jobs.push({ y, ord, fn })

  // 工位座椅（全部可见，空工位也有椅子）
  const occByDesk = new Map<number, OfficeCharacter>()
  for (const c of input.chars) if (c.deskIndex !== null && c.deskIndex !== undefined) occByDesk.set(c.deskIndex, c)
  for (const d of DESK_SLOTS) {
    const occ = occByDesk.get(d.index)
    const oa = occ ? input.actors.get(occ.id) : undefined
    const someoneSeated = !!oa && !oa.moving && oa.sitting && oa.path.length === 0 && Math.hypot(oa.x - d.seatX, oa.y - d.seatY) < 14
    const chairCol = occ?.isManager ? t.chairMgr : t.chair
    push(d.seatY - 0.5, 1, () => {
      if (someoneSeated) drawChairBase(ctx, d.seatX, d.seatY, chairCol)
      else drawChairFull(ctx, d.seatX, d.seatY + 1, chairCol)
    })
    const facingMon = occ ? isFacingDeskMonitor(occ, oa) : false
    push(d.y + d.h, 3, () => drawDesk(ctx, d, t, occ, now, !!occ && input.selected.has(occ.id), settings.lighting || 'day', facingMon))
  }

  // 实体隔墙、白板和会议室大屏
  for (const w of WALL_SEGMENTS) push(w.y + w.h, 1, () => drawPartitionWall(ctx, w, t))
  push(WHITEBOARD_RECT.y + WHITEBOARD_RECT.h, 2, () => drawWhiteboard(ctx, input, t))
  push(MEETING_SCREEN_RECT.y + MEETING_SCREEN_RECT.h, 2, () => drawMeetingScreen(ctx, input, now, t))

  // 会议桌椅
  {
    const r = CONFERENCE_TABLE
    const runningMeeting = (input.meetings || []).some((m) => m.status === 'running')
    MEET_SPOTS.forEach((m) => push(m.y, 1, () => drawChairFull(ctx, m.x, m.y + 1, '#5d8c8a')))
    push(r.y + r.h, 3, () => drawRoundTable(ctx, r, t, runningMeeting))
  }

  // 各生活功能区家具
  push(118, 2, () => drawCoffeeBackbar(ctx, t))
  push(COFFEE_RECT.y + COFFEE_RECT.h, 2, () => drawCoffeeCounter(ctx, now, t))
  push(BOOKSHELF_RECT.y + BOOKSHELF_RECT.h, 2, () => drawBookshelf(ctx, BOOKSHELF_RECT, t))
  push(READ_TABLE_RECT.y + READ_TABLE_RECT.h, 2, () => drawReadingProps(ctx, t))
  push(SOFA_RECT.y + SOFA_RECT.h, 2, () => drawSofa(ctx, SOFA_RECT, now, t))
  push(TV_CONSOLE_RECT.y + TV_CONSOLE_RECT.h, 2, () => drawTvConsole(ctx, now, t))
  push(ARCADE_RECT.y + ARCADE_RECT.h, 2, () => drawArcade(ctx, now, t))
  push(578, 2, () => drawCatTree(ctx, now))
  push(712, 2, () => drawGymProps(ctx, t))
  push(GARDEN_TABLE_RECT.y + GARDEN_TABLE_RECT.h, 2, () => drawGardenProps(ctx, now, t))
  push(OUTBOX_RECT.y + OUTBOX_RECT.h, 2, () => drawOutbox(ctx, input, now, t))
  push(PRINTER_RECT.y + PRINTER_RECT.h, 2, () => drawPrinterAndServers(ctx, now, t))

  // 室内点缀绿植（过滤掉落在人物工位/碰撞家具内的盆位）
  PLANTS.forEach((p, i) => push(p.y + 8, 2, () => drawPlantPot(ctx, p.x, p.y, t, i % 3 === 0, i)))
  push(638, 2, () => drawPlantPot(ctx, 882, 636, t, true, 2))
  push(742, 2, () => drawPlantPot(ctx, 994, 740, t, false, 4))

  // 角色（按脚底 y 排序）
  for (const c of input.chars) {
    const a = input.actors.get(c.id)
    if (!a || input.draggingId === c.id) continue
    push(a.y + 6, 4, () => drawActor(ctx, a, c, now, input.selected.has(c.id), t, input.isBusy(c)))
  }
  push(446, 3, () => drawWanderCat(ctx, now))

  if (input.draggingId) {
    const a = input.actors.get(input.draggingId)
    const c = input.charMap.get(input.draggingId)
    if (a && c) push(a.y + 6, 6, () => drawActor(ctx, { ...a, moving: true, sitting: false }, c, now, true, t, false))
  }
  if (input.dragWorldPt && input.draggingId) {
    ctx.save(); ctx.strokeStyle = '#5b9cf6'; ctx.lineWidth = 2; ctx.setLineDash([5, 4])
    ell(ctx, input.dragWorldPt.x, input.dragWorldPt.y, 24, 11); ctx.stroke(); ctx.restore()
  }

  jobs.sort((a, b) => a.y - b.y || a.ord - b.ord)
  for (const j of jobs) j.fn()

  // 昼夜与色温氛围
  if (settings.lighting === 'night') {
    ctx.fillStyle = 'rgba(24,34,68,0.24)'
    ctx.fillRect(-160, -160, WORLD_W + 320, WORLD_H + 320)
    // 会议室与咖啡吧暖光池
    for (const [lx, ly, lr] of [[610, 650, 190], [145, 150, 120], [145, 410, 100], [940, 650, 120]] as Array<[number, number, number]>) {
      const g = ctx.createRadialGradient(lx, ly, 8, lx, ly, lr)
      g.addColorStop(0, 'rgba(255,215,140,0.13)'); g.addColorStop(1, 'rgba(255,215,140,0)')
      ctx.fillStyle = g; ell(ctx, lx, ly, lr, lr * 0.7); ctx.fill()
    }
  } else if (settings.lighting === 'sunset') {
    ctx.fillStyle = 'rgba(244,166,98,0.1)'
    ctx.fillRect(-160, -160, WORLD_W + 320, WORLD_H + 320)
    ctx.fillStyle = 'rgba(255,220,160,0.06)'
    for (const win of WINDOWS) {
      ctx.beginPath(); ctx.moveTo(win.x, 58); ctx.lineTo(win.x + win.w, 58); ctx.lineTo(win.x + win.w + 90, 240); ctx.lineTo(win.x + 50, 240); ctx.closePath(); ctx.fill()
    }
  }

  // 信封与彩纸粒子
  for (const e of input.envelopes) {
    const k = Math.min(1, (now - e.born) / e.dur)
    if (k >= 1) continue
    const ease = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2
    const mx = (e.from.x + e.to.x) / 2, my = Math.min(e.from.y, e.to.y) - 70
    const x = (1 - ease) * (1 - ease) * e.from.x + 2 * (1 - ease) * ease * mx + ease * ease * e.to.x
    const y = (1 - ease) * (1 - ease) * e.from.y + 2 * (1 - ease) * ease * my + ease * ease * e.to.y
    ctx.save(); ctx.globalAlpha = Math.min(1, (1 - k) * 4)
    ctx.fillStyle = e.kind === 'report' ? '#e2f5ee' : '#ffffff'; rr(ctx, x - 10, y - 7, 20, 14, 3); ctx.fill()
    ctx.strokeStyle = '#6c8fbd'; ctx.lineWidth = 1.2; ctx.stroke()
    ctx.beginPath(); ctx.moveTo(x - 10, y - 7); ctx.lineTo(x, y + 1); ctx.lineTo(x + 10, y - 7); ctx.stroke()
    ctx.restore()
  }
  for (const p of input.particles) {
    const age = (now - p.born) / p.life
    if (age < 0 || age > 1) continue
    ctx.save(); ctx.globalAlpha = 1 - age; ctx.fillStyle = p.color
    ctx.fillRect(p.x - p.size / 2, p.y - p.size / 2, p.size, p.size * 0.8)
    ctx.restore()
  }
  ctx.restore()

  // 屏幕坐标层：姓名、状态点与轻气泡
  ctx.save()
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.textBaseline = 'alphabetic'
  ctx.font = '600 11px Inter, "PingFang SC", "Microsoft YaHei", sans-serif'
  const placed: Rect[] = []
  const toScreen = (r: Rect): Rect => ({ x: ox + r.x * s - 2, y: oy + r.y * s - 2, w: r.w * s + 4, h: r.h * s + 4 })
  for (const pr of [
    { x: 286, y: 64, w: 126, h: 30 }, { x: 42, y: 58, w: 104, h: 20 }, { x: 42, y: 308, w: 104, h: 20 },
    { x: 42, y: 614, w: 112, h: 20 }, { x: 852, y: 552, w: 108, h: 20 }, { x: 40, y: 576, w: 104, h: 20 },
    WHITEBOARD_RECT, MEETING_SCREEN_RECT,
  ]) placed.push(toScreen(pr))
  const overlap = (r: Rect) => placed.some((p) => !(r.x + r.w + 4 < p.x || r.x > p.x + p.w + 4 || r.y + r.h + 3 < p.y || r.y > p.y + p.h + 3))
  const items = input.chars.map((c) => ({ c, a: input.actors.get(c.id) })).filter((x): x is { c: OfficeCharacter; a: ActorV } => !!x.a)
  items.sort((x, y) => Number(!!y.c.runtime?.pendingCard) - Number(!!x.c.runtime?.pendingCard) || Number(input.selected.has(y.c.id)) - Number(input.selected.has(x.c.id)) || x.a.y - y.a.y)

  const labelPos = new Map<string, { x: number; y: number; w: number }>()
  for (const { c, a } of items) {
    const ax = ox + a.x * s
    const ay = oy + (a.y + 5) * s
    const w = ctx.measureText(c.name).width + 23
    const bx = Math.round(Math.max(8, Math.min(cssW - w - 8, ax + 18)))
    const by0 = Math.round(Math.max(10, Math.min(cssH - 24, ay - 6)))
    const offs: Array<[number, number]> = [[0, 0], [0, 18], [0, -18], [14, 18], [-14, 18]]
    let px = bx, py = by0
    for (const [dx, dy] of offs) {
      const cx0 = Math.round(Math.max(8, Math.min(cssW - w - 8, bx + dx)))
      const cy0 = Math.round(Math.max(10, Math.min(cssH - 24, by0 + dy)))
      if (!overlap({ x: cx0, y: cy0, w, h: 17 })) { px = cx0; py = cy0; break }
    }
    placed.push({ x: px, y: py, w, h: 17 })
    labelPos.set(c.id, { x: px + w / 2, y: py, w })

    const isSel = input.selected.has(c.id)
    const dot = phaseDotColor(c.runtime?.phase || 'idle', !!c.runtime?.pendingCard)
    ctx.save()
    ctx.fillStyle = c.runtime?.pendingCard ? 'rgba(255,241,214,0.96)' : isSel ? (t.dark ? 'rgba(65,96,142,0.95)' : 'rgba(229,240,255,0.96)') : (t.dark ? 'rgba(44,52,68,0.88)' : 'rgba(255,252,246,0.88)')
    rr(ctx, px, py, w, 16, 8); ctx.fill()
    ctx.strokeStyle = isSel ? 'rgba(91,157,246,0.55)' : t.plaqueBorder; ctx.lineWidth = 1; ctx.stroke()
    ctx.fillStyle = dot || (isSel ? '#5b9cf6' : '#9aa79f')
    ell(ctx, px + 8, py + 8, dot ? 3.2 : 2, dot ? 3.2 : 2); ctx.fill()
    ctx.textAlign = 'left'
    ctx.fillStyle = c.runtime?.pendingCard ? '#6a4518' : isSel ? (t.dark ? '#ffffff' : '#2364b5') : t.label
    ctx.fillText(c.name, px + 15, py + 11.8)
    ctx.restore()
  }

  // 生活对话气泡（挂在名字牌下方，避开其他标签，最多 3 条）
  let bubbleCount = 0
  for (const { c, a } of items) {
    if (bubbleCount >= 3) break
    const text = a.localBubble
    if (!text || !a.localBubbleUntil || a.localBubbleUntil <= now || a.moving || isHomeSeated(c, a)) continue
    const lp = labelPos.get(c.id)
    if (!lp) continue
    const label = text.replace(/\s+/g, ' ').slice(0, 15)
    ctx.font = '500 11px Inter, "PingFang SC", sans-serif'
    const bw = Math.min(190, ctx.measureText(label).width + 20), bh = 24
    const cx0 = Math.round(Math.max(8, Math.min(cssW - bw - 8, lp.x - bw / 2)))
    const candidates = [lp.y + 21, lp.y - bh - 7, lp.y + 42]
    let bx = cx0, by = candidates[0]!
    for (const cy0 of candidates) {
      const r = { x: cx0, y: Math.max(8, Math.min(cssH - bh - 8, cy0)), w: bw, h: bh }
      if (!overlap(r)) { bx = r.x; by = r.y; break }
    }
    placed.push({ x: bx, y: by, w: bw, h: bh })
    ctx.save()
    shadow(ctx, t.dark, 8, 3)
    ctx.fillStyle = t.dark ? '#364056' : '#fffdf9'
    rr(ctx, bx, by, bw, bh, 10); ctx.fill(); noShadow(ctx)
    ctx.strokeStyle = t.plaqueBorder; ctx.lineWidth = 1; ctx.stroke()
    txt(ctx, label, bx + 10, by + 16, 11, t.ink, '500')
    ctx.restore()
    bubbleCount++
  }

  // 悬停信息卡（跟随角色附近，避开底部操作条）
  const hc = input.charMap.get(input.hoveredId)
  const ha = hc ? input.actors.get(hc.id) : null
  if (hc && ha && !input.draggingId) {
    const w = 262, h = 86
    const x = Math.round(Math.max(10, Math.min(cssW - w - 10, ox + ha.x * s + 36)))
    const y = Math.round(Math.max(10, Math.min(cssH - h - 10, oy + (ha.y - 70) * s - h / 2)))
    ctx.save()
    shadow(ctx, t.dark, 12, 4)
    ctx.fillStyle = t.dark ? '#2c3444' : '#fffdf9'
    rr(ctx, x, y, w, h, 12); ctx.fill(); noShadow(ctx)
    ctx.strokeStyle = t.plaqueBorder; ctx.lineWidth = 1; ctx.stroke()
    drawAvatarHd(ctx, hc.avatar, 'down', 0, 'idle', false, x + 9, y + 12, 48, 57)
    txt(ctx, hc.name, x + 64, y + 24, 13, t.ink, '700')
    txt(ctx, hc.role.slice(0, 16), x + 64, y + 42, 11, t.muted, '500')
    const st = hc.runtime?.pendingCard ? '等你确认 · 点击处理' : (hc.runtime?.activityText || '点击让 TA 转身看你 · 双击私聊')
    txt(ctx, st.slice(0, 20), x + 64, y + 63, 10.5, t.ink, '500')
    ctx.restore()
  }
  ctx.restore()
}
