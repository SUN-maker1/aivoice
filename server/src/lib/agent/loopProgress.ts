// 按「结果内容新颖度」判断进展（对齐 kimi-guard 无增益/编辑churn 思路）：
// 不再因为换了个 tmp 文件名、微调 offset/limit 行号就把重复读代码算作新探索进展。
import { createHash } from 'node:crypto'

export function hashText(s: string): string {
  return createHash('md5').update(String(s || '')).digest('hex')
}

/** 写临时切片文件（tmp_a.txt / tmp_*.txt / tmp/... / *.tmp）属于读改绕路，不算有效交付进展。 */
export function isScratchWritePath(p: string): boolean {
  const norm = String(p || '').replace(/\\/g, '/').toLowerCase()
  if (!norm) return false
  if (norm.includes('/tmp/') || norm.startsWith('tmp/')) return true
  const base = norm.split('/').pop() || ''
  return /^(tmp|temp)([_.\-]|$)/.test(base) || base.endsWith('.tmp')
}

/** 从 ws_read_file 的 for_model 文本里提取模型实际看到的正文行（优先带行号的代码行，兼容整文件无前缀文本）。 */
export function extractReadContentLines(forModel: string): string[] {
  const raw = String(forModel || '').split(/\r?\n/)
  const numbered: string[] = []
  for (const ln of raw) {
    const m = ln.match(/^\s*\d+\t([\s\S]*)$/)
    if (m) {
      const t = m[1]!.trim()
      if (t) numbered.push(t)
    }
  }
  if (numbered.length >= 3) return numbered.slice(0, 500)
  const fallback: string[] = []
  for (const ln of raw.slice(1)) {
    if (ln.startsWith('…（') || ln.startsWith('【') || !ln.trim()) continue
    fallback.push(ln.trim())
  }
  return fallback.slice(0, 500)
}

/** 计算本次读取内容里「此前本轮没见过的行」占比，并把行哈希记入 seen（上限防膨胀）。 */
export function trackReadNovelty(lines: string[], seen: Set<string>, maxTrack = 30_000): { count: number; ratio: number } {
  const uniqHashes = [...new Set(lines.map((l) => hashText(l)))]
  if (!uniqHashes.length) return { count: 0, ratio: 0 }
  let count = 0
  for (const h of uniqHashes) if (!seen.has(h)) count++
  for (const h of uniqHashes) seen.add(h)
  while (seen.size > maxTrack) {
    const oldest = seen.values().next().value
    if (oldest === undefined) break
    seen.delete(oldest)
  }
  return { count, ratio: count / uniqHashes.length }
}

/** 有效读取进展阈值：大半是新行，或窗口移动带来足够多（≥50 行）真新增；微调重叠切片不再轻易重置无进展计数。 */
export function isNovelReadProgress(lines: string[], seen: Set<string>): boolean {
  const { count, ratio } = trackReadNovelty(lines, seen)
  return count >= 50 || ratio >= 0.5 || (count >= 30 && ratio >= 0.35)
}

/** shell 里把内容写进 tmp_* 切片文件（绕过写文件进展判定的绕路行为）。 */
export function isScratchShellWrite(cmd: string): boolean {
  const s = String(cmd || '')
  if (!/\btmp[_-][\w-]*\.(?:txt|mjs|js|cjs|json|log|md)\b/i.test(s)) return false
  return /writeFileSync|appendFileSync|Set-Content|Add-Content|Out-File|>\s*[^|>&]*tmp[_-]/i.test(s)
}

/** shell 里直接读/打印源码片段（Get-Content / readFileSync 等），应按输出内容新颖度而非命令字符串判进展。 */
export function isFileSliceShellCommand(cmd: string): boolean {
  const s = String(cmd || '')
  if (/writeFileSync|Set-Content|Out-File/i.test(s)) return false
  return /\breadFileSync\s*\(|\bReadAllText\b|\bGet-Content\b|\bopen\([^)]*\)\.read\(|(?:^|[|;&]\s*)type\s+["']?[\w./\-]+\.(?:html?|js|mjs|ts|css|json|py|txt)\b/i.test(s)
}
