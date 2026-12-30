// 写后语法校验门（对齐 ios/main.py 的 _syntax_check_on_write）：
// 写完立刻做廉价语法检查，模型下一轮就能看到真实报错，而不是等整套构建跑完才发现写坏了。
// 支持 py / json / js(mjs,cjs) / ts(tsx,vue)；无错返回 ''，有错返回给模型的提示文本。
// JS/TS 用纯 JS 的 TypeScript 解析器 parseDiagnostics：不依赖 esbuild 原生二进制（安装版只单文件打包 server.cjs，外置 esbuild 会导致启动失败），
// 也不把 esbuild JS API 打进来（它的 transformSync 在 bundle 内找不到原生可执行文件，曾把正常的 .js 全部误报成语法错误）。
import { spawn, spawnSync } from 'node:child_process'
import { extname } from 'node:path'
import ts from 'typescript'

export function syntaxCheck(content: string, rel: string, base?: string): string {
  const ext = extname(rel).toLowerCase()
  try {
    if (ext === '.py') return pyCheck(content, rel)
    if (ext === '.json') return jsonCheck(content)
    if (['.js', '.mjs', '.cjs'].includes(ext)) return jsCheck(content, rel, base)
    if (['.ts', '.tsx', '.vue'].includes(ext)) return tsCheck(content, rel)
  } catch { /* 校验器本身失败不该阻塞写入 */ }
  return ''
}

/** 异步语法检查（供工具循环调用）：Python 检查用异步 spawn，绝不 spawnSync 卡死 Electron 主进程 / SSE / 停止按钮。 */
export async function syntaxCheckAsync(content: string, rel: string, base?: string): Promise<string> {
  const ext = extname(rel).toLowerCase()
  try {
    if (ext === '.py') return await pyCheckAsync(content, rel)
    if (ext === '.json') return jsonCheck(content)
    if (['.js', '.mjs', '.cjs'].includes(ext)) return jsCheck(content, rel, base)
    if (['.ts', '.tsx', '.vue'].includes(ext)) return tsCheck(content, rel)
  } catch { /* 校验器本身失败不该阻塞写入 */ }
  return ''
}

function pyCheckAsync(content: string, rel: string): Promise<string> {
  return new Promise((resolve) => {
    try {
      const p = spawn('python', ['-c', PY_CODE, rel], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
      let out = '', err = '', settled = false
      const done = (res: string) => { if (!settled) { settled = true; clearTimeout(timer); resolve(res) } }
      const timer = setTimeout(() => {
        try { p.kill() } catch { /* ignore */ }
        done('')
      }, 10_000)
      p.stdout.on('data', (d) => { out += String(d); if (out.length > 4000) out = out.slice(0, 4000) })
      p.stderr.on('data', (d) => { err += String(d); if (err.length > 4000) err = err.slice(0, 4000) })
      p.on('error', () => done(''))
      p.on('close', (code) => {
        if (code === 0) done('')
        else done(`Python 语法错误：\n${out + err}`.trim().slice(0, 800))
      })
      p.stdin.on('error', () => {})
      p.stdin.end(content)
    } catch {
      resolve('')
    }
  })
}
const PY_CODE = 'import sys\nsrc=sys.stdin.read()\ntry:\n compile(src, sys.argv[1], "exec")\nexcept SyntaxError as e:\n print(f"{e.msg}（第 {e.lineno} 行）")\n line=(e.text or "").strip()\n if line: print("> "+line)\n sys.exit(1)\n'

function pyCheck(content: string, rel: string): string {
  // 用 python -c "compile(...)" 检查语法，源码从 stdin 送入避免命令行转义问题
  const code = 'import sys\nsrc=sys.stdin.read()\ntry:\n compile(src, sys.argv[1], "exec")\nexcept SyntaxError as e:\n print(f"{e.msg}（第 {e.lineno} 行）")\n line=(e.text or "").strip()\n if line: print("> "+line)\n sys.exit(1)\n'
  const p = spawnSync('python', ['-c', code, rel], { input: content, encoding: 'utf-8', timeout: 10000, windowsHide: true })
  if (p.status === 0) return ''
  return `Python 语法错误：\n${String(p.stdout || '') + String(p.stderr || '')}`.trim().slice(0, 800)
}

function jsonCheck(content: string): string {
  try { JSON.parse(content); return '' }
  catch (e: any) {
    const msg = String(e?.message || e)
    // Node 不同版本：有的把位置写进 message（position N），有的放在 error.position
    let pos = Number((e as any)?.position) || Number(msg.match(/position (\d+)/)?.[1]) || 0
    if (!pos && (e as any)?.pos != null) pos = Number((e as any).pos)
    // Node 20+ 的错误消息形如 `Unexpected token '}', "{"a": }" is not valid JSON`，
    // 没有 position 字段：用 token 字符在原文中兜底定位
    if (!pos) {
      const tok = msg.match(/Unexpected token '([^']*)'/)?.[1]
      if (tok) pos = content.indexOf(tok) + 1
    }
    let loc = ''
    if (pos > 0) {
      const before = content.slice(0, pos)
      loc = `（第 ${before.split('\n').length} 行第 ${pos - before.lastIndexOf('\n')} 列）`
    }
    return `JSON 语法错误${loc}：${msg.slice(0, 200)}`
  }
}

function parseCheck(code: string, fileName: string, scriptKind: ts.ScriptKind, label: string): string {
  try {
    const sf = ts.createSourceFile(fileName, code, ts.ScriptTarget.ES2022, true, scriptKind)
    const diags = ((sf as unknown as { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics || [])
      .filter((d) => d.category === ts.DiagnosticCategory.Error)
    if (!diags.length) return ''
    const lines = diags.slice(0, 4).map((d) => {
      const msg = ts.flattenDiagnosticMessageText(d.messageText, '\n').slice(0, 300)
      if (d.file && typeof d.start === 'number') {
        const p = ts.getLineAndCharacterOfPosition(d.file, d.start)
        return `（第 ${p.line + 1} 行第 ${p.character + 1} 列）${msg}`
      }
      return msg
    })
    return `${label}：\n${lines.join('\n')}`.slice(0, 1200)
  } catch {
    // 校验器自身异常绝不误伤写入
    return ''
  }
}

function jsCheck(content: string, rel: string, _base?: string): string {
  return parseCheck(content, rel || 'a.js', ts.ScriptKind.JS, 'JS 语法错误')
}

function tsCheck(content: string, rel: string): string {
  if (rel.endsWith('.vue')) {
    const m = content.match(/<script[^>]*>([\s\S]*?)<\/script>/)
    if (!m) return ''
    const kind = /lang=["']ts["']/i.test(m[0] || '') ? ts.ScriptKind.TS : ts.ScriptKind.JS
    return parseCheck(m[1] || '', 'script.ts', kind, 'TS/JS 语法错误')
  }
  const kind = rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  return parseCheck(content, rel || 'a.ts', kind, 'TS/JS 语法错误')
}
