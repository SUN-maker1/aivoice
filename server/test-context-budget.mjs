// 大规模上下文消耗压测：固定前缀（工具 schema / 大工程概览）、多轮编译输出滚雪球、
// 沙箱流重定向误拦、跨轮长历史压缩、不同窗口下的轮内守卫。全程本地，不烧 API。
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { selectToolSpec, runTool } from './src/tools.ts'
import { workspaceOverview, rootGuideForSystem, clearWorkspaceContextCache } from './src/lib/agent/workspaceContext.ts'
import { foldStaleToolOutputs } from './src/lib/agent/longtask.ts'
import { checkCommandSandbox } from './src/lib/tools/cmdSandbox.ts'
import { historyBudget, emergencyShrinkMessages } from './src/chat.ts'
import { estTokens } from './src/llm.ts'
import { SessionStore } from './src/store.ts'
import { createConfigStore } from './src/config.ts'

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}` + (detail ? ` -- ${detail}` : '')) }
}
const root = mkdtempSync(join(tmpdir(), 'aivoice-ctx-budget-'))

// 造一个 12 个子工程 × 每层 60 个源文件的大型嵌入式 SDK 目录
const sdkRoot = join(root, 'sdk')
for (let p = 0; p < 12; p++) {
  const proj = join(sdkRoot, `vendor_827x_project_${p}`, 'b85m_ble_single_connection_sdk')
  mkdirSync(join(proj, 'src'), { recursive: true })
  for (let f = 0; f < 60; f++) {
    writeFileSync(join(proj, 'src', `module_${f}.c`), `#include "module_${f}.h"\n/* ${'comment '.repeat(30)} */\nvoid fn_${f}(void) {}\n`)
    writeFileSync(join(proj, 'src', `module_${f}.h`), `#pragma once\nvoid fn_${f}(void);\n`)
  }
  writeFileSync(join(sdkRoot, `vendor_827x_project_${p}`, 'Makefile'), 'all:\n\t$(CC) -c src/*.c\n')
}
writeFileSync(join(sdkRoot, 'AGENTS.md'), '# SDK 约定\n' + '使用 tc32 工具链，构建入口在各 vendor 目录的 Makefile。'.repeat(80))

function simulateCompileLoop(rounds, policy) {
  // 复刻 chat.ts 轮内消息结构：system + 工具 schema + 用户任务，每轮 assistant.tool_calls + tool 输出
  const spec = selectToolSpec({ tools: true, ws_id: 'ws_sdk' })
  const messages = [
    { role: 'system', content: '你是编程代理。' },
    { role: 'user', content: '帮我编译工程' },
  ]
  const overhead = estTokens(JSON.stringify(spec))
  let cumulative = 0
  let finalPrompt = 0
  const buildLog = 'tc32-elf-gcc -O2 -c src/module.c -o build/module.o\n'.repeat(160) // ~8k 字符编译输出
  for (let r = 0; r < rounds; r++) {
    const prompt = overhead + messages.reduce((n, m) => n + estTokens(m.content), 0)
    cumulative += prompt
    finalPrompt = prompt
    messages.push({
      role: 'assistant',
      content: '',
      tool_calls: [{ id: `c${r}`, type: 'function', function: { name: 'ws_run_command', arguments: JSON.stringify({ kind: 'cmd', command: 'make all -j4' }) } }],
    })
    const capped = buildLog.length > policy.rawCap
      ? buildLog.slice(0, Math.floor(policy.rawCap * 0.6)) + '\n…（中间输出已省略）…\n' + buildLog.slice(-Math.floor(policy.rawCap * 0.4))
      : buildLog
    messages.push({ role: 'tool', tool_call_id: `c${r}`, content: `命令退出码 0：\n${capped}` })
    if (r + 1 >= policy.startFoldRound) {
      foldStaleToolOutputs(messages, policy.keepRecent, policy.foldChars)
    }
  }
  return { cumulative, finalPrompt, overhead }
}

async function main() {
  console.log('\n== 1. 固定请求前缀（工具 schema + 大型 SDK 概览） ==')
  const lean = selectToolSpec({ tools: true, ws_id: 'ws_sdk' })
  const full = selectToolSpec({ tools: true, ws_id: 'ws_sdk', tool_full: true })
  const leanTok = estTokens(JSON.stringify(lean))
  const fullTok = estTokens(JSON.stringify(full))
  const toolchain = lean.find((t) => t.function.name === 'ws_toolchain')
  check('工具 schema 两级下发省 ≥35%', leanTok < fullTok * 0.65, `lean=${leanTok} full=${fullTok}`)
  check('ws_toolchain 保留完整参数可直接调用', Object.keys(toolchain?.function?.parameters?.properties || {}).length > 0)
  clearWorkspaceContextCache()
  const ov = workspaceOverview('ws_sdk', sdkRoot)
  const ovTok = estTokens(ov)
  check('大型 SDK 概览 ≤ 4000 字符', ov.length <= 4000, `chars=${ov.length} tokens=${ovTok}`)
  check('概览包含工程画像，AGENTS.md 指引独立完整进 system', /技术栈/.test(ov) && /SDK 约定/.test(rootGuideForSystem(sdkRoot)) && !/SDK 约定/.test(ov))

  console.log('\n== 2. 15 轮编译工具循环：新旧上下文策略对比 ==')
  const oldPolicy = simulateCompileLoop(15, { rawCap: 8000, startFoldRound: 3, keepRecent: 4, foldChars: 2400 })
  const newPolicy = simulateCompileLoop(15, { rawCap: 4000, startFoldRound: 2, keepRecent: 3, foldChars: 1000 })
  const savedPct = Math.round((1 - newPolicy.cumulative / oldPolicy.cumulative) * 100)
  console.log(`  旧策略：15 轮累计 ${oldPolicy.cumulative} tok，末轮 ${oldPolicy.finalPrompt} tok`)
  console.log(`  新策略：15 轮累计 ${newPolicy.cumulative} tok，末轮 ${newPolicy.finalPrompt} tok（省 ${savedPct}%）`)
  // 常驻核心工具含 show_widget 与视觉自检 ws_preview/ws_browser 后共 24 个完整 schema（较 22 基线增约 550 token），阈值相应校准，仍约束折叠有显著节省与有界末轮
  check('15 轮累计输入下降 ≥32%（24 常驻核心基线）', savedPct >= 32, `saved=${savedPct}%`)
  check('末轮请求控制在 18.2k tokens 内（24 常驻核心基线）', newPolicy.finalPrompt < 18_200, String(newPolicy.finalPrompt))
  const loop30 = simulateCompileLoop(30, { rawCap: 4000, startFoldRound: 2, keepRecent: 3, foldChars: 1000 })
  check('30 轮极限循环末轮仍 < 23.8k tokens（24 常驻核心基线）', loop30.finalPrompt < 23_800, String(loop30.finalPrompt))

  console.log('\n== 3. 沙箱流重定向与完全访问 ==')
  const ws = join(root, 'ws')
  mkdirSync(ws, { recursive: true })
  check('if exist 工具链 + >nul 2>&1 不误拦', checkCommandSandbox('if exist "C:\\TelinkSDK\\opt\\tc32\\bin\\gcc.exe" (echo ok) >nul 2>&1', 'cmd', ws).ok)
  check('where make 2>&1 不误拦', checkCommandSandbox('where make >nul 2>&1', 'cmd', ws).ok)
  check('工作区内写日志 2>&1 放行', checkCommandSandbox('make all -j4 > build.log 2>&1', 'cmd', ws).ok)
  check('默认模式仍拦工作区外删除', !checkCommandSandbox('del /q C:\\outside\\a.txt 2>&1', 'cmd', ws).ok)
  check('完全访问放行外部工具链写入', checkCommandSandbox('echo test > D:\\outside\\probe.txt 2>&1', 'cmd', ws, { allowOutsideWrite: true }).ok)
  check('完全访问仍拦系统目录', !checkCommandSandbox('echo bad > C:\\Windows\\temp.txt 2>&1', 'cmd', ws, { allowOutsideWrite: true }).ok)

  console.log('\n== 4. 真实命令输出截断与跨轮长历史压缩 ==')
  const store = new SessionStore(join(root, 'data'))
  const cfgStore = createConfigStore(join(root, 'data'))
  mkdirSync(join(root, 'data'), { recursive: true })
  writeFileSync(cfgStore.configPath, JSON.stringify({ perm_mode: 'default', providers: [] }))
  store.open().prepare('INSERT INTO workspaces (id, path, name, ts) VALUES (?,?,?,?)').run('ws1', ws, 'ws1', Date.now())
  const cmdRes = await runTool('ws_run_command', {
    kind: 'cmd',
    command: `for /l %i in (1,1,500) do @echo compile line %i xxxxxxxxxxxxxxxxxxxxxxxxxxxxxx`,
    timeout_ms: 15000,
  }, { store, cfgStore, body: { ws_id: 'ws1', conv_id: 'c1' }, readState: {} })
  check('真实命令成功且输出 ≤4000 字符', cmdRes.exit === 0 && cmdRes.for_model.length < 4200, `len=${cmdRes.for_model?.length}`)
  const longHist = Array.from({ length: 120 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `第 ${i} 轮：${'调试记录与构建输出 '.repeat(150)}` }))
  const usable = 128000 - 16384 - 22000
  const budget = historyBudget(usable, false)
  const keptRev = []
  let acc = 0
  for (const m of [...longHist].reverse()) {
    const t = estTokens(m.content)
    if (keptRev.length && acc + t > budget) break
    keptRev.push(m)
    acc += t
  }
  check('长历史按预算裁剪且被裁部分可摘要', keptRev.length > 0 && keptRev.length < longHist.length, `kept=${keptRev.length}`)
  const singleTurn = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: '编译工程' },
  ]
  for (let i = 0; i < 20; i++) {
    singleTurn.push({ role: 'assistant', content: '', tool_calls: [{ id: `t${i}`, type: 'function', function: { name: 'ws_run_command', arguments: '{}' } }] })
    singleTurn.push({ role: 'tool', tool_call_id: `t${i}`, content: 'X'.repeat(12000) })
  }
  const shrunk = emergencyShrinkMessages(singleTurn)
  const firstNonSys = shrunk.find((m) => m.role !== 'system')
  check('单轮超窗紧急瘦身生效', shrunk.reduce((n, m) => n + String(m.content || '').length, 0) < 15000)
  check('紧急瘦身不保留孤立 tool 消息', firstNonSys?.role !== 'tool' && shrunk[shrunk.length - 1]?.role !== 'tool' || shrunk[shrunk.length - 2]?.tool_calls)
  store.close()

  console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`)
  setTimeout(() => { try { rmSync(root, { recursive: true, force: true }) } catch {}; process.exit(fail ? 1 : 0) }, 200)
}
main().catch((e) => { console.error(e); process.exit(2) })
