// L1 第六批测试：授权档位矩阵。
// 防的是「档位加了但某一层不认」这类静默失效——之前 acceptEdits 就是三处不一致：
// permissions.ts 的 MODES 没有它、/api/perm-mode 的白名单没有它、前端选了直接被 400 拒掉。
import {
  MODES, allows, configure, needConfirmWrite, needConfirmCommand, permMode,
  commandRisk, approvalPolicy, approvalsReviewer, confirmTimeoutMs,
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

async function main() {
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

  console.log('\n== 网络类命令风险分级（对齐 Codex 默认断网需显式授权） ==')
  check('curl / wget / iwr 判 network', commandRisk('curl https://example.com', 'cmd').level === 'network' && commandRisk('iwr https://x -OutFile a.zip', 'powershell').level === 'network')
  check('npm install / git clone / pip install 判 network', commandRisk('npm install lodash', 'cmd').level === 'network' && commandRisk('git clone https://x/y.git', 'cmd').level === 'network' && commandRisk('pip install requests', 'cmd').level === 'network')
  check('npm test 仍是 normal / 普通命令不受影响', commandRisk('npm test && node test.js', 'cmd').level === 'normal')
  check('auto 档网络命令要问', needConfirmCommand('auto', 'network') === true)
  check('bypass 档网络命令仍放行', needConfirmCommand('bypass', 'network') === false)

  console.log('\n== 细粒度审批策略（approval_policy）与审查员/超时 ==')
  check('approvalPolicy 只收合法取值', (() => {
    const p = approvalPolicy({ approval_policy: { write: 'deny', command: 'auto', desktop: 'ASK', network: 'bogus' } })
    return p.write === 'deny' && p.command === 'auto' && p.desktop === 'ask' && p.network === undefined
  })())
  check('未配置策略返回空对象', Object.keys(approvalPolicy({})).length === 0)
  check('approvalsReviewer 默认 user，auto 才启用', approvalsReviewer({}) === 'user' && approvalsReviewer({ approvals_reviewer: 'auto' }) === 'auto')
  check('confirmTimeoutMs 默认 300s 且 30..600 夹紧', confirmTimeoutMs({}) === 300_000 && confirmTimeoutMs({ confirm_timeout_sec: 60 }) === 60_000 && confirmTimeoutMs({ confirm_timeout_sec: 5 }) === 30_000 && confirmTimeoutMs({ confirm_timeout_sec: 9999 }) === 600_000)

  console.log('\n== 本地自动审查员（approvals_reviewer=auto_review 安全子集） ==')
  const { autoReviewDecision } = await import('./src/lib/agent/autoReview.ts')
  check('普通命令自动放行', autoReviewDecision({ category: 'command', mode: 'auto', risk: 'normal', command: 'node build.js' }).decision === 'approve')
  check('危险/敏感/联网命令不放行', ['dangerous', 'sensitive', 'network'].every((r) => autoReviewDecision({ category: 'command', mode: 'auto', risk: r, command: 'x' }).decision === 'ask'))
  check('联网类别永不自动放行', autoReviewDecision({ category: 'network', mode: 'auto' }).decision === 'ask')
  check('工作区内新建/小改自动放行，大改/越界/桌面需人工', autoReviewDecision({ category: 'write', mode: 'default', chars: 1000, exists: false, insideWorkspace: true }).decision === 'approve'
    && autoReviewDecision({ category: 'write', mode: 'default', chars: 20000, exists: true, insideWorkspace: true }).decision === 'ask'
    && autoReviewDecision({ category: 'write', mode: 'default', chars: 1000, exists: false, insideWorkspace: false }).decision === 'ask'
    && autoReviewDecision({ category: 'desktop', mode: 'default' }).decision === 'ask')

  console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`)
  process.exit(fail ? 1 : 0)
}
main()
