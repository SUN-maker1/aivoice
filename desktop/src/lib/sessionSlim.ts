// 会话持久化瘦身契约（对齐 Codex 不把完整原始输出塞进存储状态）：
// saveStore 本地缓存与 syncToServer 上传/收尾回写统一走这里，绝不再出现「一处瘦身、另一处全量写回」。

export const SLIM_DETAIL_JSON_BUDGET = 10_000
export const SLIM_READ_SNIPPET_CHARS = 12_000
export const SLIM_OUT_TAIL_CHARS = 4_000
export const SLIM_UPLOAD_OUT_TAIL_CHARS = 20_000
export const SLIM_WS_DIFF_MAX_LINES = 200

/** Codex aggregatedOutput 20K 尾部保留：状态里的命令输出字符串永不超过 maxChars。 */
export function capOutputTail(text: unknown, maxChars = 20_000): string {
  const s = String(text ?? '')
  if (s.length <= maxChars) return s
  return '[output truncated] ' + s.slice(-maxChars)
}

function tailSlice(s: string, n: number): string {
  return s.length <= n ? s : s.slice(s.length - n)
}

function headSliceAtNewline(s: string, n: number): string {
  if (s.length <= n) return s
  const cut = s.slice(0, n)
  const nl = cut.lastIndexOf('\n')
  return nl > 0 ? cut.slice(0, nl) : cut
}

/** 不 stringify 大对象先估算字符预算：grep 行文本长度累加是 O(1) 读 length，避免每次落盘 stringify 1.2MB。 */
export function slimDetailForPersist(d: any): any {
  if (!d || typeof d !== 'object') return d
  if (d.t === 'read') {
    const sn = String(d.snippet || '')
    if (sn.length <= SLIM_READ_SNIPPET_CHARS) return d
    const snip = headSliceAtNewline(sn, SLIM_READ_SNIPPET_CHARS)
    const lastNl = snip.lastIndexOf('\n')
    const lastLine = snip.slice(lastNl + 1)
    const lineNo = parseInt(lastLine.split('\t')[0] || '', 10)
    return { ...d, snippet: snip, ...(Number.isFinite(lineNo) && lineNo > 0 ? { to: lineNo } : {}) }
  }
  if (d.t === 'glob') {
    const files = Array.isArray(d.files) ? d.files : []
    if (files.length <= 300) return d
    return { ...d, files: files.slice(0, 300), truncated: true }
  }
  if (d.t === 'grep' && Array.isArray(d.files)) {
    let approx = d.pattern?.length || 0
    for (const f of d.files) {
      approx += String(f?.path || '').length + 60
      if (Array.isArray(f?.lines)) for (const l of f.lines) approx += String(l?.text || '').length
      if (approx > SLIM_DETAIL_JSON_BUDGET) break
    }
    if (approx <= SLIM_DETAIL_JSON_BUDGET) return d
    const outFiles: any[] = []
    let budget = SLIM_DETAIL_JSON_BUDGET
    let omittedFiles = 0
    for (const f of d.files) {
      const lines = Array.isArray(f.lines) ? f.lines : []
      const kept: any[] = []
      for (const l of lines) {
        const t = String(l?.text || '').slice(0, 300)
        const cost = t.length + 18
        if (kept.length >= 50 || cost > budget) break
        budget -= cost
        kept.push({ n: l?.n, text: t })
      }
      if (!kept.length) { omittedFiles++; continue }
      outFiles.push({ ...f, lines: kept, more: (f.more || 0) + (lines.length - kept.length) })
    }
    return { ...d, files: outFiles, moreFiles: (d.moreFiles || 0) + omittedFiles, truncated: true }
  }
  const s = JSON.stringify(d)
  if (s.length <= SLIM_DETAIL_JSON_BUDGET) return d
  const out: Record<string, any> = {}
  for (const [k, v] of Object.entries(d)) {
    out[k] = typeof v === 'string' && v.length > 3_000 ? headSliceAtNewline(v, 3_000) : v
  }
  return out
}

export function slimWsFilesForPersist(wsFiles: any): any {
  if (!Array.isArray(wsFiles) || !wsFiles.length) return wsFiles
  return wsFiles.map((f) => {
    if (!f || typeof f !== 'object') return f
    const { diffFull: _df, diffFullTruncated: _dft, ...rest } = f
    void _df; void _dft
    const diff = Array.isArray(f.diff) ? f.diff : null
    if (!diff) return rest
    const cut = diff.length > SLIM_WS_DIFF_MAX_LINES
    const rows = diff.slice(0, SLIM_WS_DIFF_MAX_LINES).map((d: any) => (d && typeof d.s === 'string' && d.s.length > 500 ? { ...d, s: d.s.slice(0, 500) } : d))
    return { ...rest, diff: rows, ...(cut || f.diffTruncated ? { diffTruncated: true } : {}) }
  })
}

export interface SlimOptions {
  /** 本地缓存（localStorage）默认剔除 activity.out；上传服务端时保留有界尾部让其他端也能看到命令输出 */
  forUpload?: boolean
}

export function buildSlimConvs(convs: any[], opts?: SlimOptions): any[] {
  const forUpload = !!opts?.forUpload
  const outTail = forUpload ? SLIM_UPLOAD_OUT_TAIL_CHARS : SLIM_OUT_TAIL_CHARS
  const list = Array.isArray(convs) ? convs : []
  return (forUpload ? list : list.slice(0, 80)).map((c) => ({
    ...c,
    messages: (Array.isArray(c?.messages) ? c.messages : []).map((m: any) => {
      const act = Array.isArray(m?.activity) ? m.activity : null
      const hasWf = Array.isArray(m?.wsFiles) && m.wsFiles.length > 0
      if (!act?.length && !hasWf) return m
      const nm: any = { ...m }
      // 思考全文去重：rowSegs 优先用 thinkSegs，非空时不再把同一份几十万字 reasoning 再持久化一遍（内存对象不动）
      if (Array.isArray(nm.thinkSegs) && nm.thinkSegs.length > 0 && nm.reasoning) delete nm.reasoning
      if (act?.length) {
        nm.activity = act.map((a: any) => {
          const { diff, diffFull, ...rest } = a
          void diff; void diffFull
          const next: any = { ...rest }
          if (Array.isArray(rest.images)) {
            const imgs = rest.images.filter((u: unknown) => typeof u === 'string' && u.length <= 4096).slice(0, 4)
            if (imgs.length) next.images = imgs
            else delete next.images
          }
          if (forUpload) next.out = typeof rest.out === 'string' ? tailSlice(rest.out, outTail) : rest.out
          else delete next.out
          if (rest.detail) next.detail = slimDetailForPersist(rest.detail)
          return next
        })
      }
      if (hasWf) nm.wsFiles = slimWsFilesForPersist(m.wsFiles)
      return nm
    }),
  }))
}
