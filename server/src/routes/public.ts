// 公开路由（不走访问口令；随机 id 即凭据）——对齐 ios/main.py 16471+ / 14717+：
//   /f/{sid}        扫码文件落地页（自包含 HTML，__SID__/__TITLE__ 服务端替换）
//   /f/{sid}/list   列目录（子文件夹在前）
//   /f/{sid}/file   预览/下载（200MB 上限，越界一律拒绝）
//   /f/{sid}/kb     存入资料库（需要主访问口令；分享码只管浏览）
//   /s/{shareId}    会话只读分享页
//   registerWebFallback：手机端 SPA 静态托管（/、/assets/*、其余路径回退 index.html）
import { createReadStream, existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { extname, join, relative, resolve, sep } from 'node:path'
import { Readable } from 'node:stream'
import type { Hono } from 'hono'
import { FS_PAGE } from '../lib/tools/fsPage.js'
import { extractUploadTextAsync } from '../lib/tools/extract.js'
import { tokenOk, extractToken } from '../auth.js'
import type { ConfigStore } from '../config.js'
import type { SessionStore } from '../store.js'

const FS_MAX_LIST = 500
const FS_MAX_FILE = 200 * 1024 * 1024
const KB_MAX_CHARS = 200_000

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.csv': 'text/plain; charset=utf-8',
  '.xml': 'text/xml',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.mp4': 'video/mp4',
  '.zip': 'application/zip',
  '.wasm': 'application/wasm',
  '.ttf': 'font/ttf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
}

function guessMime(name: string): string {
  return MIME[extname(name).toLowerCase()] || 'application/octet-stream'
}

function dlHeaders(name: string, download: boolean): Record<string, string> {
  const ascii = name.replace(/[^\x20-\x7e]/g, '') || 'file'
  return { 'Content-Disposition': `${download ? 'attachment' : 'inline'}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}` }
}

/** 把客户端传来的相对路径限制在分享根目录内（防 ../、绝对路径、符号链接逃逸）；null=越界 */
function fsSafe(root: string, rel: string): string | null {
  try {
    const clean = String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '')
    const target = resolve(root, clean)
    const rootR = resolve(root)
    if (target === rootR) return target
    const relBack = relative(rootR, target)
    if (!relBack || relBack.startsWith('..') || resolve(relBack) === relBack) return null
    return target
  } catch {
    return null
  }
}

function fsListDir(root: string, rel: string): { entries: any[]; rel: string } {
  const target = fsSafe(root, rel)
  if (!target || !existsSync(target) || !statSync(target).isDirectory()) return { entries: [], rel: '' }
  const rootR = resolve(root)
  const entries: any[] = []
  let children: string[] = []
  try {
    children = readdirSync(target).slice(0, FS_MAX_LIST)
  } catch {
    return { entries: [], rel: '' }
  }
  for (const name of children) {
    try {
      const full = join(target, name)
      const st = statSync(full)
      const relChild = relative(rootR, full).split(sep).join('/')
      entries.push({ name, dir: st.isDirectory(), path: relChild, size: st.isDirectory() ? 0 : st.size, mtime: Math.floor(st.mtimeMs / 1000) })
    } catch {
      /* 单个文件 stat 失败跳过 */
    }
  }
  entries.sort((a, b) => {
    if (a.dir !== b.dir) return a.dir ? -1 : 1
    const an = a.name.toLowerCase()
    const bn = b.name.toLowerCase()
    return an < bn ? -1 : an > bn ? 1 : 0
  })
  const relOut = relative(rootR, target).split(sep).join('/')
  return { entries, rel: relOut === '.' ? '' : relOut }
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

/** 会话只读分享页（对齐 _share_page_html）：自包含、深色、气泡排版 */
function sharePageHtml(title: string, messages: any[]): string {
  const blocks: string[] = []
  for (const m of messages || []) {
    const role = String(m?.role || 'user')
    const content = String(m?.content || '')
    if (!content.trim()) continue
    const parts: string[] = []
    let buf: string[] | null = null
    for (const line of content.split('\n')) {
      if (line.trim().startsWith('```')) {
        if (buf === null) buf = []
        else {
          parts.push('<pre>' + esc(buf.join('\n')) + '</pre>')
          buf = null
        }
        continue
      }
      if (buf !== null) buf.push(line)
      else parts.push('<p>' + esc(line) + '</p>')
    }
    if (buf !== null) parts.push('<pre>' + esc(buf.join('\n')) + '</pre>')
    const cls = role === 'user' ? 'user' : 'ai'
    const who = role === 'user' ? '我' : 'AI'
    blocks.push(`<div class="msg ${cls}"><div class="who">${who}</div>${parts.join('')}</div>`)
  }
  const body = blocks.join('\n') || '<div class="msg ai"><div class="who">AI</div><p>（空会话）</p></div>'
  const now = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`
  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} · 分享会话</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{background:#171717;color:#ececec;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;line-height:1.7;padding:20px 16px 40px;max-width:760px;margin:0 auto}
h1{font-size:18px;font-weight:600;margin:6px 0 4px}
.meta{color:#8a8a8a;font-size:12px;margin-bottom:18px}
.msg{margin-bottom:22px}
.msg .who{font-size:11px;color:#8a8a8a;margin-bottom:6px;letter-spacing:.08em}
.msg.user p{background:#2f2f2f;border-radius:14px;display:inline-block;padding:9px 13px}
.msg.user{text-align:right}
.msg.user .who{text-align:right}
pre{background:#141414;border:1px solid #333;border-radius:12px;padding:12px;overflow-x:auto;font-family:ui-monospace,Menlo,monospace;font-size:13px;line-height:1.55;margin:8px 0;white-space:pre-wrap;word-break:break-word}
p{margin:0 0 10px;word-break:break-word;white-space:pre-wrap}
.foot{margin-top:36px;color:#8a8a8a;font-size:12px;text-align:center}
</style></head><body>
<h1>${esc(title)}</h1>
<div class="meta">只读分享 · ${esc(stamp)}</div>
${body}
<div class="foot">由 AI 语音助手生成</div>
</body></html>`
}

const NO_STORE = { 'Cache-Control': 'no-store' }
const LOCK_PAGE =
  "<!DOCTYPE html><html lang='zh-CN'><meta charset='UTF-8'><meta name='viewport' content='width=device-width,initial-scale=1'><body style='background:#111315;color:#f3f5f7;font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh'><div style='text-align:center'><div style='font-size:44px'>🔒</div><p>这个分享不存在或已被删除</p><p style='color:#8a919b;font-size:12px'>请在电脑上重新生成二维码</p></div></body></html>"

export function registerPublicRoutes(
  app: Hono,
  opts: { store: ConfigStore; sessions: SessionStore },
): void {
  const { store, sessions } = opts

  // ---- 扫码文件页 ----
  app.get('/f/:sid', (c) => {
    const sid = c.req.param('sid')
    const share = sessions.fileShareGet(String(sid)) as any
    if (!share || !existsSync(String(share.path || ''))) return c.html(LOCK_PAGE, 404)
    const root = String(share.path)
    const title = String(share.note || '').trim() || root.split(/[\\/]/).pop() || '文件访问'
    return c.html(FS_PAGE.split('__SID__').join(String(sid)).split('__TITLE__').join(title), 200, NO_STORE)
  })

  app.get('/f/:sid/list', (c) => {
    const share = sessions.fileShareGet(String(c.req.param('sid'))) as any
    const root = share && existsSync(String(share.path || '')) && statSync(String(share.path)).isDirectory() ? String(share.path) : null
    if (!root) return c.json({ ok: false, error: '分享不存在或文件夹已不在' }, 404, NO_STORE)
    const { entries, rel } = fsListDir(root, String(c.req.query('path') || ''))
    return c.json(
      { ok: true, path: rel, note: String(share.note || '').trim(), root: root.split(/[\\/]/).pop() || '', entries },
      200,
      NO_STORE,
    )
  })

  app.get('/f/:sid/file', (c) => {
    const share = sessions.fileShareGet(String(c.req.param('sid'))) as any
    const root = share && existsSync(String(share.path || '')) ? String(share.path) : null
    if (!root) return c.json({ ok: false, error: '分享不存在或文件夹已不在' }, 404, NO_STORE)
    const target = fsSafe(root, String(c.req.query('path') || ''))
    if (!target || !existsSync(target) || !statSync(target).isFile()) {
      return c.json({ ok: false, error: '文件不存在（或越界）' }, 404, NO_STORE)
    }
    const size = statSync(target).size
    if (size > FS_MAX_FILE) return c.json({ ok: false, error: '文件超过 200MB，暂不支持下载' }, 400, NO_STORE)
    const name = target.split(/[\\/]/).pop() || 'file'
    c.header('Content-Type', guessMime(name))
    for (const [k, v] of Object.entries(dlHeaders(name, c.req.query('dl') === '1'))) c.header(k, v)
    return c.body(Readable.toWeb(createReadStream(target)) as unknown as ReadableStream)
  })

  app.post('/f/:sid/kb', async (c) => {
    // 分享码只管浏览；入库需要主访问口令（与 Python 一致）
    if (!tokenOk(store, extractToken(c))) return c.json({ ok: false, error: '需要访问口令' }, 401, NO_STORE)
    const share = sessions.fileShareGet(String(c.req.param('sid'))) as any
    const root = share && existsSync(String(share.path || '')) ? String(share.path) : null
    if (!root) return c.json({ ok: false, error: '分享不存在或文件夹已不在' }, 404, NO_STORE)
    let body: any = {}
    try { body = await c.req.json() } catch { /* ignore */ }
    const target = fsSafe(root, String(body?.path || ''))
    if (!target || !existsSync(target) || !statSync(target).isFile()) {
      return c.json({ ok: false, error: '文件不存在（或越界）' }, 404, NO_STORE)
    }
    if (statSync(target).size > 25 * 1024 * 1024) return c.json({ ok: false, error: '文件超过 25MB，资料库暂不支持' }, 400, NO_STORE)
    const name = target.split(/[\\/]/).pop() || 'file'
    const r = await extractUploadTextAsync(name, readFileSync(target), KB_MAX_CHARS)
    if (r.err) return c.json({ ok: false, error: r.err }, 200, NO_STORE)
    const docId = sessions.kbAdd({
      title: name,
      folder: String(body?.folder || ''),
      source: 'scan:' + String(c.req.param('sid')).slice(0, 6),
      chars: r.chars,
      truncated: r.truncated,
      text: r.text,
    })
    return c.json({ ok: true, id: docId, chars: r.chars, truncated: r.truncated }, 200, NO_STORE)
  })

  // ---- 会话只读分享页 ----
  app.get('/s/:shareId', (c) => {
    const id = String(c.req.param('shareId'))
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(id)) return c.text('bad share id', 400)
    const row = sessions.shareGet(id) as any
    if (!row) return c.text('分享不存在或已过期', 404)
    let msgs: any[] = []
    try { msgs = JSON.parse(String(row.conv || '[]')) } catch { msgs = [] }
    return c.html(sharePageHtml(String(row.title || '分享会话'), msgs), 200)
  })
}

/** 手机端 SPA 静态托管：/ → index.html；/assets/* 与根目录文件直出；其余无扩展名路径回退 index.html。
 *  必须最后注册（前面的路由优先）。/api/、/desktop、/f/、/s/ 不在此兜底范围内。 */
export function registerWebFallback(app: Hono, webDist: string): void {
  // 统一解析成绝对路径再比较：调用方传相对路径（如 --web-dist ios/web/dist）时，
  // join() 出来的 file 也是相对路径，startsWith(绝对根) 恒为 false，会把所有 /assets/* 误判 404
  const root = resolve(webDist)
  const indexHtml = join(root, 'index.html')
  const serveFile = (c: any, file: string) => {
    if (!existsSync(file) || !statSync(file).isFile()) return null
    c.header('Content-Type', guessMime(file))
    return c.body(readFileSync(file))
  }
  app.get('/', (c) => {
    const out = serveFile(c, indexHtml)
    return out || c.text('手机端页面未构建（缺 ios/web/dist）', 404)
  })
  app.get('/assets/*', (c) => {
    const rel = decodeURIComponent(c.req.path.replace(/^\/assets\//, ''))
    const file = resolve(root, 'assets', rel)
    if (rel.includes('..') || !(file === root || file.startsWith(root + sep))) return c.text('not found', 404)
    const out = serveFile(c, file)
    return out || c.text('not found', 404)
  })
  app.get('*', (c) => {
    const p = c.req.path
    if (p.startsWith('/api/') || p === '/desktop' || p.startsWith('/desktop/') || p.startsWith('/f/') || p.startsWith('/s/')) {
      return c.json({ ok: false, error: 'not found' }, 404)
    }
    const rel = decodeURIComponent(p.replace(/^\/+/, ''))
    if (rel && !rel.includes('..')) {
      const out = serveFile(c, resolve(root, rel))
      if (out) return out
    }
    if (!extname(rel || '')) {
      const out = serveFile(c, indexHtml)
      if (out) return out
    }
    return c.text('not found', 404)
  })
}
