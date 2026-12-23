// Freefall 元素表与变化门控（移植 freefall elements.py + loop.py needs_replan / _small_change / _already_changing）：
// 1. 把窗口 UIA 控件整理为 #N 紧凑清单，模型优先按编号操作（click/type target="#N"）而非估算像素；
// 2. 外部画面变化门控：忽略 <2% 的光标/小计数器跳动；同一脏矩形内反复变化（视频/广告）且控件表签名未变时跳过模型判定。

export interface CuElementItem {
  id: string
  name?: string
  type?: string
  aid?: string
  x?: number
  y?: number
  w?: number
  h?: number
  cx?: number
  cy?: number
  enabled?: boolean
  patterns?: string[]
}

const MAX_PROMPT_ELEMENTS = 60
type TableSnapshot = { tableId: string; hwnd: number; sig: string; lines: string; count: number }
let lastTable: TableSnapshot = { tableId: '', hwnd: 0, sig: '', lines: '', count: 0 }
const tablesByHwnd = new Map<number, TableSnapshot>()

function cleanText(v: unknown, max = 60): string {
  return String(v ?? '').replace(/[\u200b-\u200f\ufeff]/g, '').replace(/\s+/g, ' ').trim().slice(0, max)
}

export function shortRole(type: string): string {
  return String(type || 'group').replace(/^ControlType\./, '')
}

/**
 * 判断 UIA 控件是否「真正可用」：Chromium/Electron 应用（QQ NT 等）的 UIA 往往只暴露一个覆盖全窗口的
 * Document(Chrome Legacy Window) + 最小化/最大化/关闭等窗口框架按钮，没有任何业务控件。
 * 这类窗口必须按「自绘界面」处理（走视觉定位），否则会误以为 UIA 可用而让通用流程依赖 wait_for/assert_text 失败。
 */
const CHROME_NAME_RE = /^(最小化|最大化|还原|关闭|切换为经典模式|窗口控制区域|系统|标题栏)$/i
export function isUsefulCuItem(it: CuElementItem | null | undefined): boolean {
  if (!it) return false
  const role = shortRole(String(it.type || ''))
  if (/^(Document|Window|Pane|TitleBar|Group|ScrollBar|Thumb|Separator)$/i.test(role)) return false
  const nm = cleanText(it.name, 60)
  if (CHROME_NAME_RE.test(nm)) return false
  return true
}

export function countUsefulCuItems(items: CuElementItem[]): number {
  return Array.isArray(items) ? items.filter(isUsefulCuItem).length : 0
}

/** Freefall ElementTable.lines：`#1 edit "搜索" @734,144`（编号兼容 e1 与 #1） */
export function formatCuElementLines(items: CuElementItem[], limit = MAX_PROMPT_ELEMENTS): string {
  const out: string[] = []
  for (const it of items.slice(0, limit)) {
    if (!it || it.w === 0 || it.h === 0) continue
    const n = String(it.id || '').replace(/^e/i, '')
    const cx = it.cx ?? (Number(it.x || 0) + Math.floor(Number(it.w || 0) / 2))
    const cy = it.cy ?? (Number(it.y || 0) + Math.floor(Number(it.h || 0) / 2))
    const name = cleanText(it.name)
    let line = `#${n} ${shortRole(String(it.type || 'group'))}`
    if (name) line += ` "${name}"`
    if (it.enabled === false) line += ' (disabled)'
    line += ` @${cx},${cy}`
    out.push(line)
  }
  return out.join('\n')
}

/** 控件表签名（对齐 Freefall _same_elements：编号、类型、名称、位置一致即视为界面结构未变） */
export function cuElementsSignature(items: CuElementItem[], limit = 40): string {
  return items
    .slice(0, limit)
    .map((it) => `${it.id}:${shortRole(String(it.type || ''))}:${cleanText(it.name, 40)}@${it.cx ?? it.x},${it.cy ?? it.y}`)
    .join('|')
}

export function syncCuElementTable(hwnd: number, tableId: string, items: CuElementItem[]): { tableId: string; sig: string; lines: string; count: number } {
  const sig = cuElementsSignature(items)
  const lines = formatCuElementLines(items)
  // count 语义 = 可用业务控件数（排除 Chromium 外壳 Document / 窗口框架按钮）：
  // isKnownSelfDrawn / 自绘兜底 / 通用发消息是否走视觉状态机 都以它为准
  lastTable = { tableId, hwnd, sig, lines, count: countUsefulCuItems(items) }
  if (hwnd > 0) {
    tablesByHwnd.set(hwnd, lastTable)
    if (tablesByHwnd.size > 32) {
      const k0 = tablesByHwnd.keys().next().value
      if (k0 !== undefined) tablesByHwnd.delete(k0)
    }
  }
  return lastTable
}

export function getCuElementTableSnapshot(hwnd = 0): { tableId: string; hwnd: number; sig: string; lines: string; count: number } {
  return (hwnd > 0 ? tablesByHwnd.get(hwnd) : undefined) || lastTable
}

/** 已知自绘窗口（该 hwnd 最近一次非超时 UIA 控件表 < 3 个控件）：按窗口独立缓存，不被其它窗口覆盖 */
export function isKnownSelfDrawn(hwnd: number): boolean {
  const t = hwnd > 0 ? (tablesByHwnd.get(hwnd) || (lastTable.hwnd === hwnd ? lastTable : undefined)) : undefined
  return !!t && !!t.tableId && t.count < 3
}

export function resetCuElementTableForTest(): void {
  lastTable = { tableId: '', hwnd: 0, sig: '', lines: '', count: 0 }
  tablesByHwnd.clear()
}

/**
 * Freefall _small_change + _already_changing + _same_elements：
 * 当外部画面变化落在「此前已反复变化的区域」内、且 UIA 控件表未变时，跳过 needs_replan 模型调用（省一次视觉往返）。
 */
export function shouldSkipExternalReplan(opts: {
  changedArea?: number
  changedRect?: number[]
  elementsSig?: string
  prevElementsSig?: string
  changingAreas: number[][]
  marginPx?: number
}): { skip: boolean; reason: string } {
  const { changedArea, changedRect, elementsSig, prevElementsSig, changingAreas } = opts
  const margin = opts.marginPx ?? 24
  if (changedArea !== undefined && changedArea > 0 && changedArea < 0.02) {
    return { skip: true, reason: 'small_change(<2%)' }
  }
  if (!Array.isArray(changedRect) || changedRect.length !== 4) return { skip: false, reason: 'no_rect' }
  const [x = 0, y = 0, w = 0, h = 0] = changedRect
  if (w <= 0 || h <= 0) return { skip: false, reason: 'empty_rect' }
  const known = changingAreas.some(([ax = 0, ay = 0, aw = 0, ah = 0]) =>
    x >= ax - margin && y >= ay - margin && x + w <= ax + aw + margin && y + h <= ay + ah + margin)
  if (!known) {
    changingAreas.push([x, y, w, h])
    if (changingAreas.length > 16) changingAreas.shift()
    return { skip: false, reason: 'new_area' }
  }
  if (elementsSig && prevElementsSig && elementsSig === prevElementsSig) {
    return { skip: true, reason: 'same_elements_in_changing_area' }
  }
  return { skip: false, reason: 'elements_changed' }
}
