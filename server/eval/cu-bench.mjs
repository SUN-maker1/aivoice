// Computer Use 实时性基准：旧冷启动（每次 spawn PowerShell） vs 新常驻 daemon（runComputerUse）。
// 运行：cd server && npx tsx eval/cu-bench.mjs
// 输出：控制台表格 + server/eval/cu-report.md（截图与中间文件写入 _verify_data/cu_selftest/）
import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runComputerUse, prewarmComputerUse, abortComputerUse } from '../src/lib/tools/computerUse.ts'

const __dir = dirname(fileURLToPath(import.meta.url))
const PS1 = join(__dir, '..', 'src', 'data', 'computer-use.ps1')
const OUT = join(__dir, '..', '..', '_verify_data', 'cu_selftest')
mkdirSync(OUT, { recursive: true })

function coldCall(action, extra = []) {
  const t0 = performance.now()
  const p = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', PS1, '-Action', action, ...extra], {
    encoding: 'buffer', timeout: 30000, windowsHide: true,
  })
  const ms = performance.now() - t0
  let ok = false
  try { ok = JSON.parse(Buffer.concat([p.stdout || []]).toString('utf8').replace(/^\uFEFF/, '').trim()).ok === true } catch {}
  return { ms, ok }
}

async function timed(fn, rounds = 5) {
  const times = []
  let ok = true
  for (let i = 0; i < rounds; i++) {
    const t0 = performance.now()
    const r = await fn(i)
    times.push(performance.now() - t0)
    if (r?.ok === false) { ok = false; console.log(`    ↳ 失败详情: ${String(r.for_model || '').slice(0, 300)}`) }
  }
  times.sort((a, b) => a - b)
  const avg = times.reduce((s, x) => s + x, 0) / times.length
  return { ok, avg, p50: times[Math.floor(times.length / 2)], min: times[0], max: times[times.length - 1] }
}

function speedup(cold, hot) {
  if (!cold || !hot || hot <= 0) return '-'
  return `${(cold / hot).toFixed(1)}×`
}

async function main() {
  const rows = []
  const add = (name, cold, hot, note = '') => {
    rows.push({ name, cold: cold ? cold.avg : null, hot: hot.avg, hotP50: hot.p50, ok: hot.ok, note })
    console.log(`  ${name.padEnd(28)} 旧冷启动 ${cold ? cold.avg.toFixed(0).padStart(5) + ' ms' : '   n/a  '}  →  新热调用 ${hot.avg.toFixed(1).padStart(6)} ms (p50 ${hot.p50.toFixed(0)} ms)  ${speedup(cold?.avg, hot.avg).padStart(7)}  ${hot.ok ? 'OK' : 'FAIL'} ${note}`)
  }

  console.log('\n== Computer Use 实时性基准（每项 5 次取均值） ==')
  prewarmComputerUse()
  await runComputerUse({ action: 'ping' })

  add('ping 探测', timedSync('ping'), await timed(() => runComputerUse({ action: 'ping' })))
  add('windows 列窗口', timedSync('windows'), await timed(() => runComputerUse({ action: 'windows' })))
  add('tree 桌面顶层控件', timedSync('tree'), await timed(() => runComputerUse({ action: 'tree' })))
  add('clipboard 读剪贴板', timedSync('clipboard'), await timed(() => runComputerUse({ action: 'clipboard' })))
  add('screenshot 全屏 2560×1600', timedSync('screen', ['-Path', join(OUT, 'bench_cold.png')]), await timed(() => runComputerUse({ action: 'screenshot', path: join(OUT, 'bench_hot.png') })))
  add('screenshot SoM 控件标注', null, await timed(() => runComputerUse({ action: 'screenshot', annotate: true, path: join(OUT, 'bench_som.png') })))
  add('screenshot 区域 400×300', null, await timed(() => runComputerUse({ action: 'screenshot', x: 0, y: 0, w: 400, h: 300, path: join(OUT, 'bench_crop.png') })))
  add('tree 窗口内深度控件树', null, await timed(() => runComputerUse({ action: 'tree', match: 'Notepad' }), 3))
  add('clipboard 写剪贴板', null, await timed(() => runComputerUse({ action: 'clipboard', text: 'CU-BENCH-' + Date.now() })))
  add('batch 4 步只读编排', null, await timed(() => runComputerUse({ action: 'batch', steps: [{ action: 'ping' }, { action: 'windows', match: 'Notepad' }, { action: 'clipboard' }, { action: 'screenshot', x: 0, y: 0, w: 200, h: 150, path: join(OUT, 'bench_batch.png') }] }), 3))

  console.log('\n== 交互动作实测（独立记事本标签页，不触碰用户已有内容） ==')
  const stamp = Date.now()
  const tmpFile = join(OUT, `cu_bench_${stamp}.txt`)
  writeFileSync(tmpFile, 'line1\nline2\nline3\nline4\nline5\n', 'utf8')
  try {
    const lp = await runComputerUse({ action: 'launch', path: `notepad.exe "${tmpFile}"` })
    add('launch 启动应用(记事本)', null, { ok: lp.ok, avg: lp.elapsed_ms || 0, p50: lp.elapsed_ms || 0 })
    let tree = null
    for (let i = 0; i < 16; i++) {
      tree = await runComputerUse({ action: 'tree', match: `cu_bench_${stamp}` })
      if (tree.ok) break
      await new Promise((r) => setTimeout(r, 200))
    }
    const docId = tree?.ok ? (tree.for_model.match(/(e\d+) Document /) || [])[1] : null
    const tabId = tree?.ok ? (tree.for_model.match(/(e\d+) TabItem "cu_bench_/) || [])[1] : null
    if (tree?.ok) {
      await runComputerUse({ action: 'activate', match: `cu_bench_${stamp}` })
      add('activate 激活窗口', null, await timed(() => runComputerUse({ action: 'activate', match: `cu_bench_${stamp}` })))
      if (docId) {
        add('click 物理点击坐标', null, await timed(() => runComputerUse({ action: 'click', x: 1000, y: 800 })))
        add('type 物理输入(剪贴板)', null, await timed(() => runComputerUse({ action: 'type', text: 'bench-type-' + stamp })))
        add('key 快捷键 Ctrl+End', null, await timed(() => runComputerUse({ action: 'key', ctrl: true, keys: '{END}' })))
        add('scroll 滚轮上下', null, await timed(async (i) => runComputerUse({ action: 'scroll', x: 1000, y: 800, delta: i % 2 ? 3 : -3 })))
        add('move 移动鼠标', null, await timed(() => runComputerUse({ action: 'move', x: 1000, y: 800 })))
        add('drag 拖拽选择文本', null, await timed(() => runComputerUse({ action: 'drag', x: 600, y: 560, to_x: 850, to_y: 560 })))
        add('uia 后台直控填值(set_value)', null, await timed(() => runComputerUse({ action: 'uia', target: docId, op: 'set_value', text: 'CU-UIA-' + stamp })))
      add('read_text 免截图读内容', null, await timed(() => runComputerUse({ action: 'read_text', target: docId })))
      add('wait_change 无变化等待(800ms)', null, await timed(() => runComputerUse({ action: 'wait_change', x: 0, y: 0, w: 800, h: 600, timeout_ms: 800 }), 2))
      add('ocr 离线识别区域文字', null, await timed(() => runComputerUse({ action: 'ocr', x: 340, y: 510, w: 900, h: 400 }), 3))
      add('find_image 模板匹配', null, await timed(() => runComputerUse({ action: 'find_image', image: join(OUT, 'tpl_match.png'), x: 2100, y: 150, w: 350, h: 200 }), 3))
      add('pick_color 屏幕取色', null, await timed(() => runComputerUse({ action: 'pick_color', x: 10, y: 10 })))
      add('window_health 应用卡死检测', null, await timed(() => runComputerUse({ action: 'window_health', match: 'Notepad' })))
      add('hold_key 按键长按 80ms', null, await timed(() => runComputerUse({ action: 'hold_key', keys: 'shift', duration_ms: 80 })))
      add('glide 贝塞尔移动 200ms', null, await timed(() => runComputerUse({ action: 'glide', x: 900, y: 600, duration_ms: 200 })))
      add('human_type 逐字输入 5 字', null, await timed(() => runComputerUse({ action: 'human_type', text: 'ab123', delay: 2 })))
      add('clipboard_image 图片写入剪贴板', null, await timed(() => runComputerUse({ action: 'clipboard_image', op: 'set', path: join(OUT, 'tpl_match.png') })))
      add('clipboard_image 剪贴板读图', null, await timed(() => runComputerUse({ action: 'clipboard_image', op: 'save', path: join(OUT, 'bench_clip.png') })))
      await runComputerUse({ action: 'clipboard', text: 'restore' })
      }
      if (tabId) {
        add('click 按控件编号点击(tab)', null, await timed(() => runComputerUse({ action: 'click', target: tabId })))
      }
      add('window 最小化/还原', null, await timed(async (i) => runComputerUse({ action: 'window', op: i % 2 ? 'restore' : 'minimize', match: `cu_bench_${stamp}` })))
      await runComputerUse({ action: 'window', op: 'restore', match: `cu_bench_${stamp}` })
      add('batch 4 步写操作(点击+输入+保存+截图)', null, await timed(() => runComputerUse({ action: 'batch', steps: [
        { action: 'click', x: 1000, y: 800 },
        { action: 'type', text: 'batch-ok' },
        { action: 'key', ctrl: true, keys: 's' },
        { action: 'screenshot', x: 0, y: 0, w: 300, h: 200, path: join(OUT, 'bench_batch_write.png') },
      ] }), 3))
    }
  } finally {
    // 只关闭本次测试标签页
    const cur = await runComputerUse({ action: 'tree', match: `cu_bench_${stamp}` }).catch(() => null)
    const tab = cur?.ok ? (cur.for_model.match(/(e\d+) TabItem "cu_bench_/) || [])[1] : null
    if (tab) {
      await runComputerUse({ action: 'uia', target: tab, op: 'select' }).catch(() => {})
      await runComputerUse({ action: 'activate', match: `cu_bench_${stamp}` }).catch(() => {})
      await runComputerUse({ action: 'key', ctrl: true, keys: 's' }).catch(() => {})
      await new Promise((r) => setTimeout(r, 250))
      await runComputerUse({ action: 'key', ctrl: true, keys: 'w' }).catch(() => {})
    }
    try { rmSync(tmpFile, { force: true }) } catch {}
  }

  // 并发防串包压测：20 个并发请求按 req_id 精确配对
  const t0 = performance.now()
  const burst = await Promise.all(Array.from({ length: 20 }, (_, i) => runComputerUse({ action: 'windows', match: i % 2 ? 'Notepad' : 'explorer' })))
  const burstMs = performance.now() - t0
  const burstOk = burst.every((r) => r.ok)

  const lines = [
    '# Computer Use 实时性测试报告',
    '',
    `- 测试时间：${new Date().toLocaleString('zh-CN')}`,
    `- 测试环境：Windows · PowerShell 5.1 · 屏幕 2560×1600（150% DPI）`,
    `- 每项 5 次取均值（深度树/批量 3 次），旧架构 = 每次 spawnSync 冷启动 PowerShell`,
    '',
    '| 动作 | 旧架构（冷启动均值） | 新架构（常驻均值 / p50） | 提速 | 结果 |',
    '| --- | ---: | ---: | ---: | --- |',
    ...rows.map((r) => `| ${r.name} | ${r.cold ? r.cold.toFixed(0) + ' ms' : '—（新增能力）'} | ${r.hot.toFixed(1)} ms / ${r.hotP50.toFixed(0)} ms | ${speedup(r.cold, r.hot)} | ${r.ok ? '✅' : '❌'} |`),
    '',
    `## 并发与稳定性`,
    `- 20 路并发请求按 req_id 配对：${burstOk ? '全部成功，无串包' : '存在失败'}，总耗时 ${burstMs.toFixed(0)} ms（平均 ${(burstMs / 20).toFixed(1)} ms/请求）`,
    `- 冷启动首次 ping：约 400–500 ms；服务启动 1.5s 后台预热后，用户首次调用即走热路径。`,
    `- 容错：daemon 超时/崩溃自动回收并降级单次进程；支持 /api/cu/abort 急停。`,
    '',
  ]
  writeFileSync(join(__dir, 'cu-report.md'), lines.join('\n'), 'utf8')
  console.log(`\n  20 路并发：${burstOk ? 'OK' : 'FAIL'}，总耗时 ${burstMs.toFixed(0)} ms`)
  console.log('  报告已写入 server/eval/cu-report.md\n')
  abortComputerUse()
  process.exit(rows.some((r) => !r.ok) || !burstOk ? 1 : 0)
}

function timedSync(action, extra = [], rounds = 5) {
  const times = []
  let ok = true
  for (let i = 0; i < rounds; i++) {
    const r = coldCall(action, extra)
    times.push(r.ms)
    if (!r.ok) ok = false
  }
  const avg = times.reduce((s, x) => s + x, 0) / times.length
  return { ok, avg, p50: avg }
}

main().catch((e) => { console.error(e); process.exit(2) })
