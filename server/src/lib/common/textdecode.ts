// 字节流 → 文本的自动解码（Windows 中文环境关键路径）。
// Node 的 Buffer.toString() 只认 utf8/utf16le/latin1 等，不支持 gbk/cp936，
// 传 'gbk' 会直接抛 ERR_UNKNOWN_ENCODING；且 toString('utf-8') 对非法字节不抛异常、
// 只吐 U+FFFD 乱码——所以「try utf8 catch gbk」的写法是死代码。
// 这里用 full-ICU 的 TextDecoder：utf-8 严格模式探测，失败按 GBK 解码。

/** 自动探测解码：UTF-8（严格）→ GBK → UTF-8（宽松兜底）。GBK 工具输出（cl/msbuild/gcc 中文版）不再乱码。 */
export function decodeBufferAuto(raw: Buffer | Uint8Array): string {
  const buf = raw instanceof Uint8Array && !(raw instanceof Buffer) ? Buffer.from(raw) : (raw as Buffer)
  // UTF-16 BOM 优先（10 MiB 内）：LE/BE 明确，无损解码；损坏序列用替换字符而非整文件失败
  if (buf.length >= 2 && buf[0] === 0xFF && buf[1] === 0xFE) {
    try { return new TextDecoder('utf-16le').decode(buf) } catch { /* 落到下面 */ }
  }
  if (buf.length >= 2 && buf[0] === 0xFE && buf[1] === 0xFF) {
    try { return new TextDecoder('utf-16be').decode(buf) } catch { /* 落到下面 */ }
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf)
  } catch {
    try {
      return new TextDecoder('gbk').decode(buf)
    } catch {
      return new TextDecoder('utf-8').decode(buf)
    }
  }
}

const ANSI_RE = /\x1B\[[0-?]*[ -/]*[@-~]|\x1B\][^\x07]*\x07|\x1B[@-_]|\x1B(?=[^\x1B]|$)/g

/** 剥掉命令输出里的 ANSI 颜色/光标控制序列（msbuild、测试框架默认开颜色），省 token 也免得污染模型。 */
export function stripAnsi(text: string): string {
  return String(text || '').replace(ANSI_RE, '')
}
