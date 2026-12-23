// L1 第六批测试：授权档位矩阵。
// 防的是「档位加了但某一层不认」这类静默失效——之前 acceptEdits 就是三处不一致：
// permissions.ts 的 MODES 没有它、/api/perm-mode 的白名单没有它、前端选了直接被 400 拒掉。
import {
  MODES, allows, configure, needConfirmWrite, needConfirmCommand, permMode,
} from './src/lib/agent/permissions.ts'

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}` + (detail ? ` -- ${detail}` : '')) }
}

configure(() => ({}), ['ws_write_file', 'ws_edit_file', 'ws_run_command'])

/** 一档 + 一个动作 → 真实结局：拒（allows 拦掉）/ 问（弹确认卡）/ 放（直接执行） */
function outcome(mode, tool, risk = 'normal') {
  const cfg = { perm_mode: mode }
  if (!allows(cfg, tool).ok) return '拒'
  if (tool === 'ws_write_file') return needConfirmWrite(mode) ? '问' : '放'
  return needConfirmCommand(mode, risk) ? '问' : '放'
}

function main() {
  console.log('\n== 档位集合 ==')
  check('五个循环档位齐全', MODES.join(',') === 'plan,default,acceptEdits,auto,bypass', MODES.join(','))

  console.log('\n== 每档行为（写文件 / 命令按风险） ==')
  const RISKS = ['readonly', 'normal', 'dangerous', 'sensitive']
  const table = MODES.map((m) => ({
    m,
    key: outcome(m, 'ws_write_file') + '|' + RISKS.map((r) => outcome(m, 'ws_run_command', r)).join(''),
  }))
  for (const t of table) console.log(`  ${t.m.padEnd(12)} ${t.key}`)

  // 1) 任意两档不能行为完全相同，否则就是「选了没功能」
  const dup = table.filter((t, i) => table.findIndex((x) => x.key === t.key) !== i)
  check('五档两两不同', dup.length === 0, dup.map((d) => d.m).join('/'))

  // 2) 越往后越宽松，不能回退（拒=0 问=1 放=2）
  const score = { 拒: 0, 问: 1, 放: 2 }
  let mono = true
  for (let i = 1; i < table.length; i++) {
    const prev = table[i - 1].key.split('|').join('').split('').map((c) => score[c])
    const cur = table[i].key.split('|').join('').split('').map((c) => score[c])
    if (cur.some((v, j) => v < prev[j])) mono = false
  }
  check('宽松度单调递增', mono)

  console.log('\n== 关键档位的具体行为 ==')
  check('计划模式拦写文件', outcome('plan', 'ws_write_file') === '拒')
  check('计划模式拦命令', outcome('plan', 'ws_run_command', 'readonly') === '拒')
  check('每次询问：写文件要问', outcome('default', 'ws_write_file') === '问')
  check('接受编辑：写文件直接放', outcome('acceptEdits', 'ws_write_file') === '放')
  check('接受编辑：只读命令放', outcome('acceptEdits', 'ws_run_command', 'readonly') === '放')
  check('接受编辑：普通命令仍问', outcome('acceptEdits', 'ws_run_command', 'normal') === '问')
  check('自动判断：危险命令仍问', outcome('auto', 'ws_run_command', 'dangerous') === '问')
  check('自动判断：碰密钥命令仍问', outcome('auto', 'ws_run_command', 'sensitive') === '问')
  check('自动判断：普通命令放', outcome('auto', 'ws_run_command', 'normal') === '放')
  check('完全放行：危险命令也放', outcome('bypass', 'ws_run_command', 'dangerous') === '放')

  console.log('\n== 旧配置别名（不能静默降级成 default） ==')
  const alias = {
    ask: 'default', manual: 'default', full: 'bypass', fullaccess: 'bypass',
    acceptedits: 'acceptEdits', accept_edits: 'acceptEdits',
    bypasspermissions: 'bypass', bypass_permissions: 'bypass', yolo: 'auto',
  }
  for (const [k, want] of Object.entries(alias)) {
    const got = permMode({ perm_mode: k })
    check(`别名 ${k} → ${want}`, got === want, `实际 ${got}`)
  }
  check('未知值回落 default', permMode({ perm_mode: 'garbage' }) === 'default')

  console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`)
  process.exit(fail ? 1 : 0)
}
main()
