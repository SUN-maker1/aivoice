// 上传文件解析（对齐 ios/main.py 的 _extract_upload_text）：
// pdf/docx/xlsx/文本类 → 纯文本，多编码尝试 + 二进制嗅探。
// 返回 { text, err, chars, truncated, ext }；err 非空表示失败。资料库与对话附件共用。
// 解析库改为 npm 依赖（unpdf/mammoth/xlsx），随 server.cjs 打包，离线可用、无需按需安装。

const TEXT_SNIFF_EXEMPT = new Set(['txt', 'md', 'csv', 'json', 'log', 'xml', 'html', 'htm', 'py', 'js', 'ts', 'css'])

export interface ExtractResult {
  text: string
  err: string
  chars: number
  truncated: boolean
  ext: string
}

async function extractPdf(data: Buffer): Promise<string> {
  const { extractText, getDocumentProxy } = await import('unpdf')
  const pdf = await getDocumentProxy(new Uint8Array(data))
  const r = await extractText(pdf, { mergePages: false })
  const pages: string[] = Array.isArray(r.text) ? r.text : [String(r.text || '')]
  // 扫描件没有文字层：每页解出来是空串/空白，只有我们加的页码标记。
  // 这种情况必须返回空串让上层走"没有文字层"分支，否则模型拿到的是空壳文本、永远看不到图。
  const realChars = pages.reduce((n, t) => n + String(t || '').replace(/\s/g, '').length, 0)
  if (realChars === 0) return ''
  const out: string[] = []
  pages.slice(0, 400).forEach((t, i) => out.push(`[第${i + 1}页]\n${t || ''}`))
  return out.join('\n\n')
}

async function extractDocx(data: Buffer): Promise<string> {
  const mammoth = await import('mammoth')
  const r = await mammoth.extractRawText({ buffer: data })
  return String(r.value || '')
}

/** 老式 OLE .doc：word-extractor 纯 JS 读，无需 antiword/LibreOffice 等原生依赖 */
async function extractDoc(data: Buffer): Promise<string> {
  const mod: any = await import('word-extractor')
  const WordExtractor = mod.default || mod
  const extractor = new WordExtractor()
  const doc = await extractor.extract(data)
  return String(doc.getBody?.() || '')
}

/** 把底层解析异常翻译成用户能看懂的中文提示（加密/损坏/扫描件等） */
function friendlyError(ext: string, exc: any): string {
  const raw = String(exc?.message || exc || '')
  const low = raw.toLowerCase()
  if (/password|encrypt|passwordprotected|invalid password|wrong password|需要密码|已加密/.test(low)) {
    return ext === 'pdf'
      ? '这个 PDF 被加密了。请用密码打开后另存为未加密版本，或导出成图片发我识别。'
      : '这个 Word 文档被加密了。请用密码打开后另存为未加密版本再上传。'
  }
  if (/corrupt|damaged|invalid|malformed|not a valid|坏|损坏/.test(low)) {
    return `文件可能已损坏或不是有效的 ${ext.toUpperCase()} 格式，请确认能正常打开后重试。`
  }
  const lib = ext === 'pdf' ? 'PDF' : ext === 'docx' || ext === 'doc' ? 'Word' : '表格'
  return `${lib}解析失败：${raw.slice(0, 120)}。若文件是扫描版/图片版，请直接截图发我识别。`
}

async function extractSheet(data: Buffer): Promise<string> {
  const XLSX = await import('xlsx')
  const wb = XLSX.read(data, { type: 'buffer' })
  const parts: string[] = []
  for (const sheetName of (wb.SheetNames || []).slice(0, 20)) {
    const ws = wb.Sheets[sheetName]
    if (!ws) continue
    parts.push(`[工作表：${sheetName}]`)
    const rows = XLSX.utils.sheet_to_json(ws, { header: 1, raw: false, defval: '' }) as unknown[][]
    for (const row of rows.slice(0, 1000)) {
      const cells = (row.slice(0, 40) as unknown[]).map((v) => (v == null ? '' : String(v)))
      if (cells.some((c) => c.trim())) parts.push(cells.join(' | '))
    }
  }
  return parts.join('\n')
}

/** HTML/XML 提取正文：去掉 script/style 与标签，保留换行与实体。
 *  直接把 <html><body><p> 原样塞给模型纯属浪费 token。 */
function stripMarkup(text: string, ext: string): string {
  if (!['html', 'htm', 'xml'].includes(ext)) return text
  return text
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\/(p|div|li|tr|h[1-6]|br)\s*>/gi, '\n')
    .replace(/<br\s*\/?\s*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#39;/gi, "'")
    .replace(/[ \t]{2,}/g, ' ').replace(/\n{3,}/g, '\n\n')
    .trim()
}

function decodeText(data: Buffer): string {
  // 文本类：多编码尝试（Node 自带全量 ICU，支持 gbk）
  const decoders = ['utf-8', 'gbk', 'utf-16le']
  for (const enc of decoders) {
    try {
      const text = new TextDecoder(enc, { fatal: true }).decode(data)
      if (text) return text
    } catch {
      /* 换下一种编码 */
    }
  }
  return ''
}

export function extractUploadText(name: string, data: Buffer, maxChars = 24_000): ExtractResult {
  const ext = name.includes('.') ? name.split('.').pop()!.toLowerCase() : ''
  let text = ''
  let err = ''
  try {
    if (ext === 'pdf') {
      // 同步接口里做不了 await：PDF 解析由异步包装 extractUploadTextAsync 处理，这里不会到达
      err = 'PDF 请走异步解析'
    } else if (ext === 'docx') {
      err = 'docx 请走异步解析'
    } else if (ext === 'xlsx' || ext === 'xls') {
      err = 'xlsx 请走异步解析'
    } else {
      // 未识别的扩展名先做二进制嗅探：开头含 NUL 字节基本可断定不是文本
      if (data.subarray(0, 4096).includes(0) && !TEXT_SNIFF_EXEMPT.has(ext)) {
        err = '无法识别的文件类型（支持 pdf/docx/xlsx/txt/md/csv 及各类文本）'
      } else {
        text = decodeText(data)
        text = stripMarkup(text, ext)
        // 解码出来大多是控制字符/替换符就当二进制拒绝
        if (text) {
          let bad = 0
          for (const ch of text) {
            const c = ch.codePointAt(0) || 0
            if (c < 9 || c === 0xfffd) bad++
          }
          if (bad / Math.max(1, text.length) > 0.05) text = ''
        }
        if (!text) err = '无法识别的文件类型（支持 pdf/docx/xlsx/txt/md/csv 及各类文本）'
      }
    }
  } catch (exc: any) {
    err = `${exc?.name || 'Error'}: ${exc?.message || exc}`.slice(0, 200)
  }
  if (err) return { text: '', err, chars: 0, truncated: false, ext }
  return finish(text, maxChars, ext)
}

/** 异步版：pdf/docx/xlsx 走解析库；其余与同步版一致。路由统一用这个。 */
export async function extractUploadTextAsync(name: string, data: Buffer, maxChars = 24_000): Promise<ExtractResult> {
  const ext = name.includes('.') ? name.split('.').pop()!.toLowerCase() : ''
  try {
    if (ext === 'pdf') {
      // 加密 PDF 的 /Encrypt 标志可能早于 pdfjs 抛出的具体错误；先嗅探给准确提示，
      // 避免用户看到"文件损坏"却不知道其实是加了密码。
      const head = data.subarray(0, Math.min(data.length, 64 * 1024)).toString('latin1')
      if (/\/Encrypt\b/.test(head)) {
        return { text: '', err: '这个 PDF 被加密了。请用密码打开后另存为未加密版本，或导出成图片发我识别。', chars: 0, truncated: false, ext }
      }
      return finish(await extractPdf(data), maxChars, ext)
    }
    if (ext === 'docx') return finish(await extractDocx(data), maxChars, ext)
    if (ext === 'doc') return finish(await extractDoc(data), maxChars, ext)
    if (ext === 'xlsx' || ext === 'xls') return finish(await extractSheet(data), maxChars, ext)
  } catch (exc: any) {
    return { text: '', err: friendlyError(ext, exc).slice(0, 240), chars: 0, truncated: false, ext }
  }
  return extractUploadText(name, data, maxChars)
}

function finish(text: string, maxChars: number, ext: string): ExtractResult {
  const rawLen = text.length
  const truncated = rawLen > maxChars
  if (truncated) text = text.slice(0, maxChars)
  if (!text.trim()) {
    const hint = ext === 'pdf' || ext === 'doc' || ext === 'docx'
      ? `这个${ext === 'pdf' ? ' PDF' : ' Word 文档'}没有文字层（通常是扫描件或图片版），暂时读不出文字。建议直接截图发我，我能看图识别；或把文档转成可复制文字的版本再上传。`
      : '没有提取到文本内容'
    return { text: '', err: hint, chars: rawLen, truncated: false, ext }
  }
  return { text, err: '', chars: rawLen, truncated, ext }
}
