// 二进制文件读取（格式识别 / hex 查看 / 上下文引导）与大输出截断提示测试。
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { SessionStore } from './src/store.ts'
import { runTool } from './src/tools.ts'
import { describeBinary, hexDump } from './src/lib/tools/bininspect.ts'
import { rememberPath } from './src/lib/tools/toolchain.ts'

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}` + (detail ? ` -- ${detail}` : '')) }
}

function fakePe() {
  const b = Buffer.alloc(0x100)
  b.write('MZ', 0, 'latin1')
  b.writeUInt32LE(0x40, 0x3c)
  b.write('PE\0\0', 0x40, 'latin1')
  b.writeUInt16LE(0x8664, 0x44) // x86-64
  b.writeUInt16LE(0x0022, 0x40 + 22) // EXE
  return b
}
function fakeElf() {
  const b = Buffer.alloc(64)
  b[0] = 0x7f; b.write('ELF', 1, 'latin1')
  b[4] = 2 // 64-bit
  b[5] = 1 // LSB
  b.writeUInt16LE(2, 16) // executable
  b.writeUInt16LE(0xb7, 18) // AArch64
  return b
}

async function main() {
  console.log('\n== 格式识别 ==')
  check('PE 可执行文件 x86-64', describeBinary(fakePe()) === 'PE 可执行文件（x86-64）', describeBinary(fakePe()))
  const dll = fakePe(); dll.writeUInt16LE(0x2022, 0x40 + 22)
  check('PE DLL', /PE DLL/.test(describeBinary(dll)), describeBinary(dll))
  check('ELF AArch64', describeBinary(fakeElf()) === 'ELF 64-bit LSB executable（AArch64）', describeBinary(fakeElf()))
  check('PNG', describeBinary(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0])) === 'PNG 图片')
  check('未知格式', describeBinary(Buffer.from([1, 2, 3, 4, 5, 6, 7, 8])) === '未知格式二进制数据')

  console.log('\n== hexDump ==')
  const dump = hexDump(Buffer.from('MZ\x90\x00Hello!', 'latin1'), 0x10)
  check('偏移按 baseOffset 标注', dump.startsWith('00000010  4d 5a 90 00 48 65 6c 6c 6f 21'), dump)
  check('ASCII 列可打印、不可打印为点', /\|MZ\.\.Hello!\|/.test(dump), dump)

  const root = mkdtempSync(join(tmpdir(), 'aivoice-bin-'))
  const store = new SessionStore(root)
  store.open().prepare('INSERT INTO workspaces(id, path, name, ts) VALUES(?,?,?,?)').run('w1', root, 'bin-ws', Date.now() / 1000)
  const ctx = (body = {}) => ({ store, body: { ws_id: 'w1', ...body }, readState: {} })

  try {
    console.log('\n== ws_read_file：二进制文件 ==')
    writeFileSync(join(root, 'fw.bin'), Buffer.concat([fakePe(), Buffer.alloc(4096, 0xaa)]))
    let r = await runTool('ws_read_file', { path: 'fw.bin' }, ctx())
    check('不再拒绝，返回类型与大小', /是二进制文件（PE 可执行文件（x86-64），4352 字节）/.test(r.summary || ''), r.summary)
    check('给出 hex 查看入口', /hex=true/.test(r.for_model || ''))
    check('给出反汇编落盘引导', /重定向到工作区文件/.test(r.for_model || '') && /objdump/.test(r.for_model || ''))
    check('开头 64 字节预览', /4d 5a 00 00/.test(r.for_model || ''))

    r = await runTool('ws_read_file', { path: 'fw.bin', hex: true, offset: 0, limit: 16 }, ctx())
    check('hex=true 返回十六进制', /00000000  4d 5a 00 00/.test(r.for_model || '') && /偏移 0（0x0）起 16 字节/.test(r.for_model || ''), r.for_model)
    check('hex 分页提示剩余字节', /后面还有 4336 字节，用 offset=16 继续看/.test(r.for_model || ''), r.for_model)

    r = await runTool('ws_read_file', { path: 'fw.bin', hex: true, offset: 16, limit: 16 }, ctx())
    check('hex 第二页偏移正确', /00000010/.test(r.for_model || ''), r.for_model)

    r = await runTool('ws_read_file', { path: 'fw.bin', hex: true, offset: 0, limit: 99999 }, ctx())
    const lines = (r.for_model || '').split('\n').filter((l) => /^[0-9a-f]{8}  /.test(l))
    check('hex limit 封顶 1024 字节（64 行）', lines.length === 64, String(lines.length))

    r = await runTool('ws_read_file', { path: 'fw.bin', hex: true, offset: 999999 }, ctx())
    check('hex 越界返回空提示', /已到文件末尾/.test(r.for_model || ''), r.for_model)

    writeFileSync(join(root, 'note.txt'), 'line1\nline2\n', 'utf-8')
    r = await runTool('ws_read_file', { path: 'note.txt' }, ctx())
    check('文本读取不回归（整读）', /line1\nline2/.test(r.for_model || ''), r.for_model)
    r = await runTool('ws_read_file', { path: 'note.txt', offset: 1, limit: 10 }, ctx())
    check('文本读取不回归（带行号分页）', /1\tline1\n2\tline2/.test(r.for_model || ''), r.for_model)

    // 反汇编落盘后直接对文件 grep（path 指到文件而不是目录）
    writeFileSync(join(root, 'disasm.txt'), '00401000 <_main>:\n  401000: sub $0x1c,%esp\n  401003: call 0x401050\n', 'utf-8')
    r = await runTool('ws_grep', { pattern: 'call 0x401050', path: 'disasm.txt' }, ctx())
    check('ws_grep 支持 path 直接指向单个文件', /disasm\.txt:3:/.test(r.for_model || ''), r.for_model)

    // 反汇编文本常 >1MB：显式单文件搜索不能因为目录遍历的 1MB 上限被静默跳过
    const bigLines = []
    for (let i = 0; i < 60000; i++) bigLines.push('  401000:\t90\tnop')
    bigLines.push('  401234:\tcall 0xdeadbeef')
    writeFileSync(join(root, 'bigdis.txt'), bigLines.join('\n'), 'utf-8')
    r = await runTool('ws_grep', { pattern: 'call 0xdeadbeef', path: 'bigdis.txt' }, ctx())
    check('ws_grep 单文件搜索支持 >1MB 反汇编文本', /bigdis\.txt:60001:/.test(r.for_model || ''), (r.for_model || '').slice(0, 200))
    r = await runTool('ws_grep', { pattern: 'MZ', path: 'fw.bin' }, ctx())
    check('ws_grep 直接搜二进制给出明确提示', r.ok === false && /二进制文件/.test(r.for_model || ''), r.for_model)

    console.log('\n== 大输出：UI 明细全量 / 模型侧精简 ==')
    r = await runTool('ws_run_command', { command: 'node -e "console.log(\'A\'.repeat(9000))"' }, ctx())
    check('模型侧截断提示带重定向引导', /输出过大/.test(r.for_model || '') && /重定向到工作区文件/.test(r.for_model || ''), (r.for_model || '').slice(0, 300))
    check('UI 输出不省略，模型侧总长仍受控', (r.output || '').length === 9000 && (r.for_model || '').length <= 4600, `ui=${(r.output || '').length} model=${(r.for_model || '').length}`)

    console.log('\n== ws_toolchain 记住的目录真正进入命令 PATH ==')
    const probeDir = join(root, 'aivoice-path-probe-dir')
    mkdirSync(probeDir, { recursive: true })
    rememberPath(root, [probeDir])
    r = await runTool('ws_run_command', { command: 'node -e "console.log(process.env.PATH.split(\';\').some(p=>p.toLowerCase().includes(\'aivoice-path-probe-dir\')))"' }, ctx())
    check('命令子进程 PATH 含 rememberedPath 目录', (r.output || '').trim() === 'true', r.output)
  } finally {
    store.close()
    setTimeout(() => { try { rmSync(root, { recursive: true, force: true }) } catch {} }, 100)
  }

  console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`)
  setTimeout(() => process.exit(fail ? 1 : 0), 250)
}
main().catch((e) => { console.error(e); process.exit(2) })
