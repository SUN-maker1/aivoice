// 二进制文件「看一眼是什么」：格式/架构识别 + 十六进制转储。
// 只负责让模型在 ws_read_file 里低成本拿到文件类型和开头字节；
// 真正的反汇编/字符串提取交给本机 objdump / llvm-objdump / dumpbin / strings 等命令，
// 不额外造一套反编译器，也不新增工具 schema（避免每轮多付 token）。

export const HEX_MAX_BYTES = 1024

const ELF_MACHINES: Record<number, string> = {
  0x03: 'x86', 0x3e: 'x86-64', 0x28: 'ARM', 0xb7: 'AArch64', 0x08: 'MIPS', 0xf3: 'RISC-V',
  0x14: 'PowerPC', 0x2b: 'SPARC', 0x04: 'm68k', 0x0a: 'MIPS-R6', 0x16: 'S/390', 0x3a: 'Xtensa',
}
const PE_MACHINES: Record<number, string> = {
  0x14c: 'x86', 0x8664: 'x86-64', 0x1c0: 'ARM', 0x1c4: 'ARMv7', 0xaa64: 'ARM64', 0x200: 'IA64',
}
const ELF_TYPES: Record<number, string> = { 1: 'relocatable', 2: 'executable', 3: 'shared object', 4: 'core' }

/** 根据文件头判断格式/架构，如 "ELF 64-bit LSB executable（ARM AArch64）"、"PE 可执行文件（x86-64）"。 */
export function describeBinary(buf: Buffer): string {
  if (!buf || !buf.length) return '空文件'
  const ascii = (a: number, b: number) => buf.subarray(a, b).toString('latin1')

  // PE：MZ 头 + 0x3c 处的 e_lfanew 指向 "PE\0\0"
  if (buf.length >= 2 && buf[0] === 0x4d && buf[1] === 0x5a) {
    const pe = buf.length >= 0x40 ? buf.readUInt32LE(0x3c) : 0
    if (pe > 0 && pe + 24 <= buf.length && ascii(pe, pe + 4) === 'PE\0\0') {
      const machine = buf.readUInt16LE(pe + 4)
      const chars = buf.readUInt16LE(pe + 22)
      const arch = PE_MACHINES[machine] || `machine 0x${machine.toString(16)}`
      return `PE ${chars & 0x2000 ? 'DLL' : '可执行文件'}（${arch}）`
    }
    return 'DOS/MZ 可执行文件'
  }
  // ELF
  if (buf.length >= 20 && buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) {
    const cls = buf[4] === 2 ? '64-bit' : buf[4] === 1 ? '32-bit' : '?'
    const be = buf[5] === 2
    const u16 = (off: number) => (be ? buf.readUInt16BE(off) : buf.readUInt16LE(off))
    const type = ELF_TYPES[u16(16)] || 'unknown'
    const machine = ELF_MACHINES[u16(18)] || `machine 0x${u16(18).toString(16)}`
    return `ELF ${cls} ${be ? 'MSB' : 'LSB'} ${type}（${machine}）`
  }
  // Mach-O（含 fat/universal）
  if (buf.length >= 4) {
    const magic = buf.readUInt32BE(0)
    if (magic === 0xcffaedfe || magic === 0xcefaedfe || magic === 0xfeedface || magic === 0xfeedfacf) return 'Mach-O 可执行文件'
    if (magic === 0xcafebabe && buf.length >= 8) {
      const n = buf.readUInt32BE(4)
      if (n >= 1 && n <= 20) return 'Mach-O Universal 二进制'
      return 'Java class 文件'
    }
  }
  // 压缩/归档
  if (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && (buf[2] === 0x03 || buf[2] === 0x05 || buf[2] === 0x07)) return 'ZIP 容器（可能为 APK/JAR/DOCX/XLSX）'
  if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) return 'gzip 压缩数据'
  if (ascii(0, 3) === 'BZh') return 'bzip2 压缩数据'
  if (buf.length >= 6 && buf.subarray(0, 6).equals(Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]))) return '7z 压缩包'
  if (ascii(0, 4) === 'Rar!') return 'RAR 压缩包'
  if (buf.length >= 6 && buf.subarray(0, 6).equals(Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]))) return 'xz 压缩数据'
  if (buf.length >= 4 && buf.readUInt32LE(0) === 0xfd2fb528) return 'zstd 压缩数据'
  if (ascii(0, 8) === '!<arch>\n') return 'ar 静态库归档'
  if (ascii(0, 4) === 'MSCF') return 'CAB 安装包'
  // 文档/数据
  if (ascii(0, 5) === '%PDF-') return 'PDF 文档'
  if (ascii(0, 15) === 'SQLite format 3') return 'SQLite 数据库'
  if (buf.length >= 4 && buf[0] === 0x00 && buf[1] === 0x61 && buf[2] === 0x73 && buf[3] === 0x6d) return 'WebAssembly 模块'
  if (ascii(0, 4) === 'dex\n') return 'Android DEX 字节码'
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]))) return 'OLE2 复合文档（MS Office 97-2003 / MSI）'
  if (buf.length >= 4 && buf.subarray(0, 4).equals(Buffer.from([0x4c, 0x00, 0x00, 0x00])) && buf[4] === 0x01 && buf[5] === 0x14) return 'Windows 快捷方式 (.lnk)'
  // 图片/音视频
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'PNG 图片'
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'JPEG 图片'
  if (ascii(0, 4) === 'GIF8') return 'GIF 图片'
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'WebP 图片'
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WAVE') return 'WAV 音频'
  if (ascii(0, 4) === 'fLaC') return 'FLAC 音频'
  if (ascii(0, 4) === 'OggS') return 'Ogg 媒体'
  if (ascii(4, 8) === 'ftyp') return 'MP4/ISO-BMFF 媒体'
  return '未知格式二进制数据'
}

/** 经典十六进制转储：每行 16 字节，含偏移、hex、ASCII。baseOffset 为 buf[0] 在原文件里的偏移。 */
export function hexDump(buf: Buffer, baseOffset = 0): string {
  const lines: string[] = []
  for (let i = 0; i < buf.length; i += 16) {
    const row = buf.subarray(i, Math.min(i + 16, buf.length))
    const hex = Array.from(row).map((b) => b.toString(16).padStart(2, '0')).join(' ').padEnd(47, ' ')
    const asc = Array.from(row).map((b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : '.')).join('')
    lines.push(`${(baseOffset + i).toString(16).padStart(8, '0')}  ${hex}  |${asc}|`)
  }
  return lines.join('\n')
}
