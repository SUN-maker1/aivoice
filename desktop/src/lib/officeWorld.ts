// 办公室世界几何、寻路（BFS + 视线拉直）与零 token 日常活动定义：纯函数，可在 Node 测试。
export interface Pt { x: number; y: number }
export interface Rect { x: number; y: number; w: number; h: number }

export const WORLD_W = 1000
export const WORLD_H = 640
export const CELL = 16
export const GRID_W = Math.ceil(WORLD_W / CELL)
export const GRID_H = Math.ceil(WORLD_H / CELL)

export interface OfficeRoom {
  id: string
  name: string
  sub: string
  rect: Rect
  accent: string
  floor: string
}

export const OFFICE_ROOMS: OfficeRoom[] = [
  { id: 'studio', name: '研发工坊', sub: '代码 · 构建 · 实现', rect: { x: 24, y: 24, w: 524, h: 282 }, accent: '#5b8def', floor: '#d9cbb8' },
  { id: 'design', name: '设计与资料室', sub: '视觉 · 检索 · 灵感', rect: { x: 576, y: 24, w: 400, h: 282 }, accent: '#9b72cf', floor: '#dfd1c4' },
  { id: 'meeting', name: '会议协作室', sub: '协同单 · 讨论 · 白板', rect: { x: 24, y: 334, w: 524, h: 282 }, accent: '#e09f3e', floor: '#d8c7b2' },
  { id: 'lounge', name: '茶水间 · 收发台', sub: '休息 · 闲聊 · 交付成果', rect: { x: 576, y: 334, w: 400, h: 282 }, accent: '#4db6a3', floor: '#ddcbb9' },
]

export interface DeskSlot {
  index: number
  x: number
  y: number
  w: number
  h: number
  seatX: number
  seatY: number
  room: string
}

export const DESK_SLOTS: DeskSlot[] = [
  { index: 0, x: 76, y: 118, w: 100, h: 36, seatX: 126, seatY: 106, room: 'studio' },
  { index: 1, x: 330, y: 118, w: 100, h: 36, seatX: 380, seatY: 106, room: 'studio' },
  { index: 2, x: 76, y: 242, w: 100, h: 36, seatX: 126, seatY: 230, room: 'studio' },
  { index: 3, x: 330, y: 242, w: 100, h: 36, seatX: 380, seatY: 230, room: 'studio' },
  { index: 4, x: 618, y: 118, w: 92, h: 36, seatX: 664, seatY: 106, room: 'design' },
  { index: 5, x: 850, y: 118, w: 92, h: 36, seatX: 896, seatY: 106, room: 'design' },
  { index: 6, x: 618, y: 242, w: 92, h: 36, seatX: 664, seatY: 230, room: 'design' },
  { index: 7, x: 850, y: 242, w: 92, h: 36, seatX: 896, seatY: 230, room: 'design' },
]

export const CONFERENCE_TABLE: Rect = { x: 128, y: 432, w: 304, h: 80 }
export const SOFA_RECT: Rect = { x: 612, y: 500, w: 156, h: 42 }
export const COFFEE_RECT: Rect = { x: 846, y: 352, w: 116, h: 36 }
export const BOOKSHELF_RECT: Rect = { x: 600, y: 350, w: 116, h: 24 }
export const OUTBOX_RECT: Rect = { x: 846, y: 494, w: 116, h: 54 }
export const WHITEBOARD_RECT: Rect = { x: 58, y: 348, w: 184, h: 46 }

export const MEET_SPOTS: Pt[] = [
  { x: 180, y: 416 }, { x: 280, y: 414 }, { x: 380, y: 416 },
  { x: 180, y: 534 }, { x: 280, y: 536 }, { x: 380, y: 534 },
  { x: 102, y: 472 }, { x: 462, y: 472 },
]

const FURNITURE_OBSTACLES: Rect[] = [
  ...DESK_SLOTS.map((d) => ({ x: d.x - 2, y: d.y - 2, w: d.w + 4, h: d.h + 4 })),
  CONFERENCE_TABLE,
  SOFA_RECT,
  COFFEE_RECT,
  BOOKSHELF_RECT,
  OUTBOX_RECT,
]

// 内墙矩形，门洞处在矩形里直接留出缺口
export const WALL_SEGMENTS: Rect[] = [
  { x: 0, y: 0, w: 1000, h: 24 }, { x: 0, y: 616, w: 1000, h: 24 },
  { x: 0, y: 0, w: 24, h: 640 }, { x: 976, y: 0, w: 24, h: 640 },
  { x: 548, y: 24, w: 28, h: 134 }, { x: 548, y: 204, w: 28, h: 102 },
  { x: 548, y: 334, w: 28, h: 124 }, { x: 548, y: 506, w: 28, h: 110 },
  { x: 24, y: 306, w: 166, h: 28 },
  { x: 250, y: 306, w: 210, h: 28 },
  { x: 524, y: 306, w: 176, h: 28 },
  { x: 760, y: 306, w: 216, h: 28 },
]

export const PLANTS: Pt[] = [
  { x: 44, y: 44 }, { x: 526, y: 44 }, { x: 598, y: 44 }, { x: 954, y: 44 },
  { x: 44, y: 596 }, { x: 526, y: 594 }, { x: 954, y: 594 }, { x: 794, y: 42 },
]

const PLANT_R = 10

function inRect(x: number, y: number, r: Rect): boolean {
  return x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h
}

export function isPointWalkable(x: number, y: number, pad = 6): boolean {
  for (const w of WALL_SEGMENTS) {
    if (x >= w.x - pad && x <= w.x + w.w + pad && y >= w.y - pad && y <= w.y + w.h + pad) return false
  }
  for (const f of FURNITURE_OBSTACLES) {
    if (x >= f.x - pad && x <= f.x + f.w + pad && y >= f.y - pad && y <= f.y + f.h + pad) return false
  }
  for (const p of PLANTS) {
    if (Math.hypot(x - p.x, y - p.y) < PLANT_R + pad) return false
  }
  return true
}

let WALK_GRID: Uint8Array | null = null
function walkGrid(): Uint8Array {
  if (WALK_GRID) return WALK_GRID
  const g = new Uint8Array(GRID_W * GRID_H)
  for (let gy = 0; gy < GRID_H; gy++) {
    for (let gx = 0; gx < GRID_W; gx++) {
      const cx = gx * CELL + CELL / 2
      const cy = gy * CELL + CELL / 2
      g[gy * GRID_W + gx] = isPointWalkable(cx, cy, 5) ? 1 : 0
    }
  }
  WALK_GRID = g
  return g
}

function nearestWalkableCell(gx: number, gy: number): number {
  const grid = walkGrid()
  const clampX = Math.max(0, Math.min(GRID_W - 1, gx))
  const clampY = Math.max(0, Math.min(GRID_H - 1, gy))
  if (grid[clampY * GRID_W + clampX]) return clampY * GRID_W + clampX
  for (let r = 1; r <= 10; r++) {
    let best = -1
    let bestD = Infinity
    for (let dy = -r; dy <= r; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        if (Math.abs(dx) !== r && Math.abs(dy) !== r) continue
        const x = clampX + dx
        const y = clampY + dy
        if (x < 0 || y < 0 || x >= GRID_W || y >= GRID_H) continue
        const idx = y * GRID_W + x
        if (!grid[idx]) continue
        const d = dx * dx + dy * dy
        if (d < bestD) { bestD = d; best = idx }
      }
    }
    if (best >= 0) return best
  }
  return clampY * GRID_W + clampX
}

export function lineWalkable(a: Pt, b: Pt): boolean {
  const dist = Math.hypot(b.x - a.x, b.y - a.y)
  const steps = Math.max(1, Math.ceil(dist / 5))
  for (let i = 0; i <= steps; i++) {
    const t = i / steps
    if (!isPointWalkable(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t, 5)) return false
  }
  return true
}

/** BFS 最短路 + 视线拉直：返回世界坐标路点（不含起点，含终点）。 */
export function findOfficePath(from: Pt, to: Pt): Pt[] {
  const grid = walkGrid()
  const sx = Math.floor(from.x / CELL)
  const sy = Math.floor(from.y / CELL)
  const tx = Math.floor(to.x / CELL)
  const ty = Math.floor(to.y / CELL)
  const start = nearestWalkableCell(sx, sy)
  const goal = nearestWalkableCell(tx, ty)
  if (start === goal) return isPointWalkable(to.x, to.y, 5) ? [{ x: to.x, y: to.y }] : []

  const prev = new Int32Array(GRID_W * GRID_H).fill(-1)
  const queue = new Int32Array(GRID_W * GRID_H)
  let head = 0
  let tail = 0
  queue[tail++] = start
  prev[start] = start
  const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]]
  while (head < tail) {
    const cur = queue[head++]!
    if (cur === goal) break
    const cx = cur % GRID_W
    const cy = Math.floor(cur / GRID_W)
    for (const [dx, dy] of dirs) {
      const nx = cx + dx
      const ny = cy + dy
      if (nx < 0 || ny < 0 || nx >= GRID_W || ny >= GRID_H) continue
      const ni = ny * GRID_W + nx
      if (prev[ni] !== -1 || !grid[ni]) continue
      prev[ni] = cur
      queue[tail++] = ni
    }
  }
  if (prev[goal] === -1) return []

  const cells: Pt[] = []
  let cur = goal
  while (cur !== start) {
    cells.push({ x: (cur % GRID_W) * CELL + CELL / 2, y: Math.floor(cur / GRID_W) * CELL + CELL / 2 })
    cur = prev[cur]!
  }
  cells.reverse()
  const raw: Pt[] = [cells.length ? cells[0]! : { x: from.x, y: from.y }, ...cells.slice(1)]
  const smooth: Pt[] = []
  let anchor = { x: from.x, y: from.y }
  let i = 0
  while (i < raw.length) {
    let far = i
    for (let j = raw.length - 1; j >= i; j--) {
      if (lineWalkable(anchor, raw[j]!)) { far = j; break }
    }
    const pt = raw[far]!
    smooth.push(pt)
    anchor = pt
    i = far + 1
  }
  if (isPointWalkable(to.x, to.y, 5)) {
    if (!lineWalkable(anchor, to) && smooth.length) {
      // 终点在桌边格内，沿最后可达格微调
      return smooth
    }
    smooth.push({ x: to.x, y: to.y })
  }
  return smooth
}

export interface IdleSpot {
  id: string
  kind: 'coffee' | 'read' | 'sofa' | 'window' | 'think' | 'stretch' | 'chat'
  label: string
  x: number
  y: number
  dir?: 'up' | 'down' | 'left' | 'right'
}

export const IDLE_SPOTS: IdleSpot[] = [
  { id: 'coffee', kind: 'coffee', label: '来杯热咖啡', x: 892, y: 414, dir: 'up' },
  { id: 'read', kind: 'read', label: '翻翻书架上的资料', x: 654, y: 396, dir: 'up' },
  { id: 'sofa1', kind: 'sofa', label: '在沙发上歇一会儿', x: 654, y: 554, dir: 'up' },
  { id: 'sofa2', kind: 'sofa', label: '坐在地毯上放空', x: 726, y: 556, dir: 'up' },
  { id: 'window', kind: 'window', label: '看看窗外的云', x: 790, y: 64, dir: 'up' },
  { id: 'window2', kind: 'window', label: '在窗边透透气', x: 252, y: 62, dir: 'up' },
  { id: 'think', kind: 'think', label: '在白板前理理思路', x: 150, y: 410, dir: 'up' },
  { id: 'stretch', kind: 'stretch', label: '起来活动一下筋骨', x: 282, y: 582, dir: 'down' },
  { id: 'lounge_chat', kind: 'chat', label: '去茶水间转转', x: 790, y: 430, dir: 'down' },
]

export const ALONE_LINES: Record<IdleSpot['kind'], string[]> = {
  coffee: ['这杯香气不错', '续命咖啡 time', '慢慢喝一口再干'],
  read: ['这本书讲到点子上了', '记个小笔记', '翻两页找找灵感'],
  sofa: ['发会儿呆也挺好', '伸个懒腰～', '阳光晒得暖洋洋'],
  window: ['今天云走得真慢', '看看远处的树', '透口气，思路更清了'],
  think: ['问题其实就那两步', '先把骨架理顺', '嗯……换个角度试试'],
  stretch: ['肩膀松一松', '走一走精神多了', '活动活动手腕'],
  chat: ['茶水间的茶包换新了', '要不要也来一杯', '歇口气再出发'],
}

export const SOCIAL_OPENERS = [
  '刚忙完一小段，歇口气？',
  '你觉得先抓重点还是抠细节？',
  '今天进度还挺顺的～',
  '有空帮我看看这个思路？',
  '要不要一起去接杯水？',
  '刚才那个点子我觉得能行',
]

export const SOCIAL_REPLIES = [
  '我觉得先跑通最小闭环！',
  '行啊，回头咱俩碰一下',
  '听起来靠谱，就这么试',
  '细节交给我把关，放心',
  '哈哈我也这么觉得',
  '先喝口水，等会儿接着弄',
]

export function deskByIndex(index: number | null | undefined): DeskSlot | null {
  if (index === null || index === undefined) return null
  return DESK_SLOTS[index] || null
}

export function pointInRect(p: Pt, r: Rect): boolean {
  return inRect(p.x, p.y, r)
}
