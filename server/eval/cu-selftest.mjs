// computer use 桌面操控自检：直接驱动 cu_desktop 的 PowerShell 底座，逐项验证能力。
// 运行：项目根目录双击「测试-电脑操控.bat」，或 server 目录 npx tsx eval/cu-selftest.mjs
// 只读动作（截图/窗口/控件树/剪贴板读/ping）自动跑；会改变桌面的动作（点击/输入/按键）只做安全演示。
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dir = dirname(fileURLToPath(import.meta.url))
const ROOT = join(__dir, '..', '..')
const PS1 = join(ROOT, 'server', 'src', 'data', 'computer-use.ps1')
const OUT = join(ROOT, '_verify_data', 'cu_selftest')
mkdirSync(OUT, { recursive: true })

const C = {
  ok: (s) => `\x1b[32m${s}\x1b[0m`,
  bad: (s) => `\x1b[31m${s}\x1b[0m`,
  dim: (s) => `\x1b[90m${s}\x1b[0m`,
  head: (s) => `\x1b[36m${s}\x1b[0m`,
}

let pass = 0
let fail = 0

function call(action, extra = []) {
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', PS1, '-Action', action, ...extra]
  const p = spawnSync('powershell.exe', args, { encoding: 'buffer', timeout: 30000, maxBuffer: 16 * 1024 * 1024, windowsHide: true })
  const out = Buffer.concat([p.stdout || Buffer.alloc(0)]).toString('utf8').replace(/^\uFEFF/, '').trim()
  const err = Buffer.concat([p.stderr || Buffer.alloc(0)]).toString('utf8').trim()
  try { return { ...JSON.parse(out), _rc: p.status, _err: err } }
  catch { return { ok: false, error: out.slice(0, 200) || err.slice(0, 200) || p.error?.message || `rc=${p.status}`, _rc: p.status } }
}

function report(name, r, detail) {
  const good = r?.ok === true
  if (good) pass++; else fail++
  const tag = good ? C.ok('  ✓') : C.bad('  ✗')
  console.log(`${tag} ${name}${detail ? C.dim('  ' + detail) : ''}`)
  if (!good) console.log(C.bad('      ' + (r?.error || r?._err || JSON.stringify(r).slice(0, 200))))
}

console.log('')
console.log(C.head('  SCODE · 电脑操控（computer use）自检'))
console.log(C.dim('  底座：' + PS1))
console.log('')
if (!existsSync(PS1)) {
  console.log(C.bad('  ✗ 找不到脚本 ' + PS1))
  process.exit(1)
}

console.log(C.head('  [1/4] 基础连通'))
report('ping 探测系统', call('ping'))

console.log('')
console.log(C.head('  [2/4] 屏幕感知'))
const shot = join(OUT, 'screen.png')
const sr = call('screen', ['-Path', shot])
report('screen 截图落盘', sr, sr.ok ? `${sr.width}×${sr.height}` : '')
if (sr.ok && existsSync(shot)) {
  const kb = (readFileSync(shot).length / 1024).toFixed(0)
  console.log(C.dim(`      PNG 已生成：${kb} KB  ${C.ok('(模型可直接看图)')}`))
}
const tr = call('tree')
report('tree 读控件树', tr, tr.ok ? `${tr.count} 个控件` : '')
const wr = call('windows')
report('windows 列窗口', wr, wr.ok ? `${wr.count} 个窗口` : '')
if (wr.ok && Array.isArray(wr.windows)) {
  const names = wr.windows.slice(0, 6).map((w) => w.title).filter(Boolean)
  console.log(C.dim('      前几个：' + names.join(' / ')))
}

console.log('')
console.log(C.head('  [3/4] 剪贴板（写入后读回，不改其它程序）'))
const marker = 'SCODE-CU-SELFTEST-' + Date.now()
const cw = call('clipboard', ['-Text', marker])
report('clipboard 写入', cw)
const cr = call('clipboard')
const readBack = String(cr?.text || '')
report('clipboard 读回一致', { ok: readBack === marker }, readBack === marker ? marker.slice(0, 28) : `期望 ${marker} / 实得 ${readBack}`)

console.log('')
console.log(C.head('  [4/4] 会改变桌面的动作（按需，跳过不影响结论）'))
console.log(C.dim('      这些动作真实移动鼠标/按键，脚本不自动执行，避免打扰你当前操作。'))
console.log(C.dim('      手动验证：在对话里让助手「把鼠标移到屏幕中央并截图」，走确认卡后观察。'))

console.log('')
console.log(`  结果：${C.ok(pass + ' 通过')} / ${fail ? C.bad(fail + ' 失败') : C.dim('0 失败')}`)
console.log('')
if (fail) {
  console.log(C.dim('  有失败项：把上面红色报错发我，我针对性修。'))
} else {
  console.log(C.dim('  底座全部可用。接下来在对话里实测：'))
  console.log(C.dim('    1) 「看看我现在屏幕上是什么」  → 应回一张截图并描述'))
  console.log(C.dim('    2) 「列出我打开的窗口」        → 应列出真实窗口名'))
  console.log(C.dim('    3) 「把鼠标移到屏幕中央」      → 应弹确认卡，同意后执行'))
}
console.log('')
process.exit(fail ? 1 : 0)
