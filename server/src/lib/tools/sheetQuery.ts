// 表格行级查询：让模型按工作表/行范围/筛选/聚合取数，而不是把整张表 Dump 成文本。
// 纯逻辑，输入 xlsx 原始字节；xlsx 库随 server.cjs 打包，离线可用。
export type SheetAction = 'list' | 'sheets' | 'columns' | 'rows' | 'filter' | 'aggregate'

export interface SheetQueryArgs {
  file_id?: string
  sheet?: string | number     // 工作表名或从 0 开始的序号，默认第一个
  action?: SheetAction        // 默认 rows
  start?: number              // 起始数据行号（0 开始，不含表头）
  limit?: number              // 最多返回行数，默认 50，上限 500
  columns?: string[]          // 只返回这些列
  column?: string             // filter/aggregate 作用的列
  op?: string                 // filter 比较方式，默认 contains
  value?: string              // filter 比较值
  agg?: string                // count/sum/avg/min/max
  header_rows?: number        // 表头行数：1/2/3，0=自动识别（默认），合并多级表头
  cache_key?: string          // 解析缓存键（file_id|mtime|size）——同一文件多次查询不重复 XLSX.read
}

// 工作簿解析缓存：大表 XLSX.read 冷启动 ~300ms，长任务多次查询重复解析纯属浪费。
// 键由调用方给（含 mtime+size，文件一改自动失效）；最多 12 个，LRU。
const WB_CACHE_MAX = 12
const wbCache = new Map<string, any>()
function getWorkbook(buf: Buffer, cacheKey: string, XLSX: any): any {
  if (cacheKey && wbCache.has(cacheKey)) {
    const wb = wbCache.get(cacheKey)!
    wbCache.delete(cacheKey); wbCache.set(cacheKey, wb) // LRU: 提到队尾
    return wb
  }
  const wb = XLSX.read(buf, { type: 'buffer', cellDates: true })
  if (cacheKey) {
    wbCache.set(cacheKey, wb)
    if (wbCache.size > WB_CACHE_MAX) wbCache.delete(wbCache.keys().next().value!)
  }
  return wb
}
/** 清空工作簿缓存（文件被覆盖/上传新版本时可调用） */
export function clearWorkbookCache(key?: string): void {
  if (!key) { wbCache.clear(); return }
  for (const k of [...wbCache.keys()]) if (k.startsWith(key)) wbCache.delete(k)
}

export interface SheetQueryResult {
  ok: boolean
  err?: string
  text: string
  rows?: number
  total?: number
  header?: string[]
}

const MAX_OUT = 12_000
const cell = (v: any): string => {
  const s = v == null ? '' : String(v)
  return s.length > 300 ? s.slice(0, 300) + '…' : s.replace(/\r?\n/g, ' ')
}
const filled = (v: any) => String(v ?? '').trim().length > 0

function renderCols(header: string[], rows: any[][], only?: string | string[]): string {
  let idxs = header.map((_, i) => i)
  if (only) {
    const want = Array.isArray(only) ? only : String(only).split(',')
    const picked = want
      .map((w) => header.findIndex((h) => h === String(w).trim() || h.includes(String(w).trim())))
      .filter((i) => i >= 0)
    if (picked.length) idxs = picked
  }
  if (idxs.length > 20) idxs = idxs.slice(0, 20)
  const lines = [idxs.map((i) => header[i]).join(' | '), idxs.map(() => '---').join(' | ')]
  for (const r of rows) lines.push(idxs.map((i) => cell(r[i])).join(' | '))
  let out = lines.join('\n')
  if (out.length > MAX_OUT) out = out.slice(0, MAX_OUT) + '\n…（结果已截断，缩小 limit 或改用聚合）'
  return out
}

/** 读取工作表：保留空行索引 → 展开合并单元格 → 公式无缓存值时回退显示公式本身 */
function readMatrix(ws: any, XLSX: any): any[][] {
  const matrix = XLSX.utils.sheet_to_json(ws, { header: 1, raw: false, defval: '', blankrows: true }) as any[][]
  // 合并单元格：把左上角的值铺到整个合并区，避免表头/分组列出现空白
  for (const m of (ws['!merges'] || []) as any[]) {
    const top = matrix[m.s.r]?.[m.s.c]
    if (!filled(top)) continue
    for (let r = m.s.r; r <= m.e.r; r++) {
      const row = matrix[r]
      if (!row) continue
      for (let c = m.s.c; c <= m.e.c; c++) row[c] = top
    }
  }
  // 公式但无缓存值（部分工具生成的表没有 v）：显示 =公式 而不是空白
  for (let r = 0; r < matrix.length; r++) {
    const row = matrix[r]!
    for (let c = 0; c < row.length; c++) {
      if (filled(row[c])) continue
      const addr = XLSX.utils.encode_cell({ r, c })
      const cellObj = ws[addr]
      if (cellObj?.f) row[c] = '=' + String(cellObj.f) + '（未计算）'
    }
  }
  return matrix
}

/** 识别表头行数并合并多级表头：返回 { header, data }
 *  groupMerges：首行存在跨列合并 → 典型「分组表头 + 子表头」两行结构 */
function buildHeader(matrix: any[][], requested: number, groupMerges = false): { header: string[]; data: any[][]; headerRows: number } {
  const nonBlank = matrix.filter((r) => r?.some(filled))
  if (!nonBlank.length) return { header: [], data: [], headerRows: 0 }
  const width = Math.max(...nonBlank.map((r) => r.length), 0)
  const ratio = (r: any[]) => {
    let n = 0
    for (let c = 0; c < width; c++) if (filled(r?.[c])) n++
    return n / Math.max(1, width)
  }
  // 自动：首行有跨列合并（分组表头）或首行未满而次行满 → 两行表头
  let rows = requested
  if (!rows || rows < 1 || rows > 3) {
    rows = 1
    const r0 = matrix[0] || []
    const r1 = matrix[1] || []
    if (groupMerges || (ratio(r0) < 0.65 && ratio(r1) >= 0.65)) rows = 2
    else if (ratio(r0) < 0.5 && ratio(r1) < 0.8 && ratio(matrix[2] || []) >= 0.65) rows = 3
  }
  const headerRows = Math.min(rows, Math.max(1, matrix.length - 1))
  const header: string[] = []
  for (let c = 0; c < width; c++) {
    const parts: string[] = []
    for (let r = 0; r < headerRows; r++) {
      const v = String(matrix[r]?.[c] ?? '').trim()
      if (v && !parts.includes(v)) parts.push(v)
    }
    header.push(parts.join(' / ') || `列${c + 1}`)
  }
  const data = matrix.slice(headerRows).filter((r) => r.some(filled))
  return { header, data, headerRows }
}

export async function querySheet(buf: Buffer, args: SheetQueryArgs): Promise<SheetQueryResult> {
  const XLSX = await import('xlsx')
  let wb: any
  try {
    wb = getWorkbook(buf, String(args.cache_key || ''), XLSX)
  } catch (e: any) {
    return { ok: false, err: `表格解析失败：${e?.message || e}`, text: '' }
  }
  const names: string[] = wb.SheetNames || []
  if (!names.length) return { ok: false, err: '表格里没有工作表', text: '' }

  let sheetName: string = names[0]!
  if (typeof args.sheet === 'number') sheetName = names[args.sheet] || names[0]!
  else if (args.sheet && names.includes(String(args.sheet))) sheetName = String(args.sheet)
  const ws = wb.Sheets[sheetName]

  // 首两行有跨列合并 → 多级表头信号
  const groupMerges = (ws['!merges'] || []).some((m: any) => m.e.c > m.s.c && m.s.r <= 1)
  const matrix = readMatrix(ws, XLSX)
  if (!matrix.some((r) => r?.some(filled))) return { ok: true, text: `工作表「${sheetName}」为空。`, rows: 0, total: 0 }
  const { header, data, headerRows } = buildHeader(matrix, Number(args.header_rows) || 0, groupMerges)
  const col = (name: string) => header.findIndex((h) => h === name || h.includes(String(name)))

  const action = String(args.action || 'rows')
  const limit = Math.max(1, Math.min(Number(args.limit) || 50, 500))
  const start = Math.max(0, Number(args.start) || 0)
  const headInfo = headerRows > 1 ? `（合并了 ${headerRows} 行表头）` : ''

  if (action === 'sheets' || action === 'list') {
    const lines = names.map((n, i) => {
      const s = readMatrix(wb.Sheets[n], XLSX).filter((r) => r.some(filled))
      return `${i}. ${n}（约 ${Math.max(0, s.length - 1)} 行 × ${s[0]?.length || 0} 列）`
    })
    return { ok: true, text: `工作表清单：\n${lines.join('\n')}\n\n用 sheet 参数指定表名或序号查询。`, rows: names.length }
  }

  if (action === 'columns') {
    return {
      ok: true,
      header,
      text: `工作表「${sheetName}」共 ${data.length} 行${headInfo}，列名：\n${header.map((h, i) => `${i + 1}. ${h}`).join('\n')}`,
      rows: data.length,
    }
  }

  if (action === 'filter') {
    const ci = col(String(args.column || ''))
    if (ci < 0) return { ok: false, err: `找不到列「${args.column}」`, text: `可用列：${header.join('、')}`, header }
    const needle = String(args.value ?? '').toLowerCase()
    const op = String(args.op || 'contains')
    const num = Number(needle)
    const matched = data.filter((r) => {
      const raw = String(r[ci] ?? '').toLowerCase()
      if (op === 'eq') return raw === needle
      if (op === 'gt') return Number(raw) > num
      if (op === 'lt') return Number(raw) < num
      return raw.includes(needle)
    })
    const page = matched.slice(start, start + limit)
    return {
      ok: true,
      header,
      text: `工作表「${sheetName}」筛选 ${args.column} ${op}「${args.value}」命中 ${matched.length} 行，显示第 ${start + 1}-${start + page.length} 行${headInfo}：\n\n${page.length ? renderCols(header, page, args.columns) : '（无匹配）'}`,
      rows: matched.length,
    }
  }

  if (action === 'aggregate') {
    const ci = col(String(args.column || ''))
    if (ci < 0) return { ok: false, err: `找不到列「${args.column}」`, text: `可用列：${header.join('、')}`, header }
    const nums = data.map((r) => Number(r[ci])).filter((n) => Number.isFinite(n))
    const op = String(args.agg || 'sum')
    let value: number
    if (op === 'count') value = data.filter((r) => filled(r[ci])).length
    else if (op === 'avg') value = nums.length ? nums.reduce((a, b) => a + b, 0) / nums.length : 0
    else if (op === 'min') value = nums.length ? Math.min(...nums) : 0
    else if (op === 'max') value = nums.length ? Math.max(...nums) : 0
    else value = nums.reduce((a, b) => a + b, 0)
    return {
      ok: true, header,
      text: `工作表「${sheetName}」对列「${args.column}」求 ${op}：${Number(value.toFixed(4))}（有效数值 ${nums.length} 个，总行 ${data.length}）。`,
      rows: 1,
    }
  }

  const page = data.slice(start, start + limit)
  return {
    ok: true, header,
    text: `工作表「${sheetName}」共 ${data.length} 行 × ${header.length} 列${headInfo}，显示第 ${start + 1}-${start + page.length} 行：\n\n${page.length ? renderCols(header, page, args.columns) : '（无数据）'}`,
    rows: data.length,
  }
}
