// 办公室世界几何、寻路（BFS + 视线拉直）与零 token 日常活动定义：纯函数，可在 Node 测试。
export interface Pt { x: number; y: number }
export interface Rect { x: number; y: number; w: number; h: number }

export const WORLD_W = 1280
export const WORLD_H = 840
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
  { id: 'office', name: '研发办公区', sub: '工位 · 代码 · 实现', rect: { x: 276, y: 52, w: 988, h: 400 }, accent: '#4f86c6', floor: '#efe9df' },
  { id: 'coffee', name: '咖啡水吧', sub: '手冲 · 甜点 · 闲聊', rect: { x: 34, y: 52, w: 226, h: 242 }, accent: '#d9834f', floor: '#e8cbb2' },
  { id: 'read', name: '阅读书房', sub: '书架 · 阅读椅 · 落地灯', rect: { x: 34, y: 306, w: 226, h: 138 }, accent: '#9b72cf', floor: '#dfd3ec' },
  { id: 'game', name: '娱乐游戏区', sub: '沙发 · 街机 · 猫爬架', rect: { x: 34, y: 456, w: 256, h: 142 }, accent: '#e05d8f', floor: '#ecd3de' },
  { id: 'meeting', name: '会议协作区', sub: '大屏 · 头脑风暴 · 白板', rect: { x: 386, y: 532, w: 448, h: 204 }, accent: '#3fa7a3', floor: '#d3eceb' },
  { id: 'garden', name: '阳光花房', sub: '绿植 · 花圃 · 小憩', rect: { x: 846, y: 548, w: 196, h: 240 }, accent: '#5aa469', floor: '#d4ead3' },
  { id: 'gym', name: '活力健身角', sub: '瑜伽 · 哑铃 · 骑行', rect: { x: 34, y: 610, w: 256, h: 200 }, accent: '#e59b3b', floor: '#f3e2c5' },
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

const DESK_COLS = [300, 536, 772, 1008]
const DESK_ROWS = [146, 326]
export const DESK_SLOTS: DeskSlot[] = DESK_ROWS.flatMap((y, r) =>
  DESK_COLS.map((x, c) => ({
    index: r * 4 + c,
    x, y, w: 142, h: 32,
    seatX: x + 71, seatY: y + 44,
    room: 'office',
  })),
)

export const CONFERENCE_TABLE: Rect = { x: 430, y: 614, w: 360, h: 78 }
export const SOFA_RECT: Rect = { x: 52, y: 504, w: 172, h: 42 }
export const COFFEE_RECT: Rect = { x: 50, y: 122, w: 194, h: 44 }
export const BOOKSHELF_RECT: Rect = { x: 48, y: 334, w: 190, h: 32 }
export const OUTBOX_RECT: Rect = { x: 1058, y: 628, w: 182, h: 64 }
export const WHITEBOARD_RECT: Rect = { x: 404, y: 480, w: 176, h: 44 }
export const MEETING_SCREEN_RECT: Rect = { x: 612, y: 480, w: 186, h: 44 }
export const ARCADE_RECT: Rect = { x: 236, y: 464, w: 38, h: 48 }
export const TV_CONSOLE_RECT: Rect = { x: 62, y: 446, w: 128, h: 46 }
export const READ_TABLE_RECT: Rect = { x: 62, y: 402, w: 54, h: 30 }
export const READ_CHAIR_RECT: Rect = { x: 188, y: 398, w: 42, h: 38 }
export const GYM_BIKE_RECT: Rect = { x: 214, y: 672, w: 52, h: 40 }
export const PRINTER_RECT: Rect = { x: 1072, y: 482, w: 68, h: 36 }
export const SERVER_RACK_RECTS: Rect[] = [{ x: 1184, y: 462, w: 26, h: 104 }, { x: 1214, y: 462, w: 26, h: 104 }]
export const GARDEN_TABLE_RECT: Rect = { x: 928, y: 620, w: 48, h: 36 }
export const GARDEN_PLANTERS: Rect[] = [{ x: 854, y: 572, w: 26, h: 68 }, { x: 1008, y: 572, w: 26, h: 92 }, { x: 892, y: 756, w: 104, h: 24 }]

export const MEET_SPOTS: Pt[] = [
  { x: 482, y: 594 }, { x: 566, y: 594 }, { x: 654, y: 594 }, { x: 738, y: 594 },
  { x: 482, y: 712 }, { x: 566, y: 712 }, { x: 654, y: 712 }, { x: 738, y: 712 },
]

const FURNITURE_OBSTACLES: Rect[] = [
  ...DESK_SLOTS.map((d) => ({ x: d.x, y: d.y - 24, w: d.w, h: d.h + 24 })),
  CONFERENCE_TABLE,
  SOFA_RECT,
  COFFEE_RECT,
  BOOKSHELF_RECT,
  OUTBOX_RECT,
  ARCADE_RECT,
  TV_CONSOLE_RECT,
  { x: 44, y: 68, w: 208, h: 48 },
  READ_TABLE_RECT,
  READ_CHAIR_RECT,
  GYM_BIKE_RECT,
  PRINTER_RECT,
  ...SERVER_RACK_RECTS,
  GARDEN_TABLE_RECT,
  ...GARDEN_PLANTERS,
  { x: 190, y: 784, w: 82, h: 20 },
  { x: 248, y: 552, w: 28, h: 28 },
]

export const WALL_SEGMENTS: Rect[] = [
  { x: 386, y: 468, w: 448, h: 12 },
]

export const PLANTS: Pt[] = [
  { x: 38, y: 38 }, { x: 1242, y: 38 }, { x: 1238, y: 214 }, { x: 1184, y: 426 },
  { x: 1054, y: 790 }, { x: 1114, y: 790 }, { x: 1216, y: 790 }, { x: 366, y: 790 },
  { x: 368, y: 484 }, { x: 1242, y: 430 },
]

const PLANT_R = 10

function inRect(x: number, y: number, r: Rect): boolean {
  return x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h
}

export function isPointWalkable(x: number, y: number, pad = 6): boolean {
  if (x < 24 + pad || x > WORLD_W - 24 - pad || y < 24 + pad || y > WORLD_H - 24 - pad) return false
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
  { id: 'coffee', kind: 'coffee', label: '去水吧来杯热咖啡', x: 96, y: 206, dir: 'up' },
  { id: 'coffee2', kind: 'chat', label: '在咖啡吧台闲聊两句', x: 180, y: 206, dir: 'up' },
  { id: 'read', kind: 'read', label: '去图书角翻本书', x: 142, y: 404, dir: 'up' },
  { id: 'sofa', kind: 'sofa', label: '在沙发上歇一会儿', x: 118, y: 570, dir: 'up' },
  { id: 'game', kind: 'stretch', label: '去游戏区打两把街机', x: 214, y: 492, dir: 'right' },
  { id: 'gym', kind: 'stretch', label: '去瑜伽垫拉伸一下', x: 148, y: 724, dir: 'down' },
  { id: 'garden', kind: 'window', label: '去阳光花房赏赏花', x: 916, y: 694, dir: 'up' },
  { id: 'window', kind: 'window', label: '去落地窗边晒晒太阳', x: 1050, y: 76, dir: 'up' },
  { id: 'board', kind: 'think', label: '在白板前理理思路', x: 388, y: 504, dir: 'right' },
  { id: 'cat', kind: 'sofa', label: '去猫爬架逗逗小猫', x: 214, y: 568, dir: 'right' },
]

export const ALONE_LINES: Record<IdleSpot['kind'], string[]> = {
  coffee: ['这杯手冲真香', '续命咖啡 time', '慢慢喝一口再干'],
  read: ['这本书讲到点子上了', '记个小笔记', '翻两页找找灵感'],
  sofa: ['沙发太舒服了吧', '伸个懒腰～', '打两局放松一下'],
  window: ['花房的花又开了', '阳光晒得暖洋洋', '透口气，思路更清了'],
  think: ['问题其实就那两步', '先把骨架理顺', '嗯……换个角度试试'],
  stretch: ['肩膀松一松', '活动活动手腕', '走一走精神多了'],
  chat: ['小猫今天好乖', '要不要也来一杯', '歇口气再出发'],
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
