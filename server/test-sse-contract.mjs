// SSE 事件契约（纯静态、不烧 API）：服务端会自动重试/降级的状态，前端必须有且只有一处处理分支。
// 背景：2026-12-17 审计发现 first_token_timeout 等 4 个事件两端静默，verify_nudge 两端各重复一次（后者是死代码）。
import { readFileSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..')
const read = (p) => readFileSync(join(REPO, p), 'utf-8')

const chatSrc = read('server/src/chat.ts')
const clients = [
  ['桌面端', read('desktop/src/lib/chat.ts')],
  ['手机端', read('ios/web/src/lib/chat.ts')],
]

const REQUIRED = [
  'reasoning', 'commentary', 'round_usage', 'failover', 'retry_native_tools',
  'tools_unsupported', 'nudge', 'plan_nudge', 'loop', 'tool_loop', 'retry_empty',
  'continue', 'tool_limit', 'verify_nudge', 'tool_prep', 'retry_5xx',
  'resumed_after_restart', 'stream_stalled', 'empty_reply_retry', 'retry_temp',
  'retry_ctx', 'first_token_timeout', 'stream_disconnected', 'cache_param_stripped',
  'completion_gate', 'turn_reset', 'thinking_adapted',
]
let pass = 0
let fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}` + (detail ? ` -- ${detail}` : '')) }
}

console.log('\n== 服务端确实发出这些状态 ==')
for (const k of ['reasoning', 'commentary', 'round_usage', 'failover', 'tools_unsupported',
  'resumed_after_restart', 'stream_stalled', 'empty_reply_retry', 'retry_temp', 'retry_ctx',
  'first_token_timeout', 'stream_disconnected', 'cache_param_stripped', 'completion_gate', 'tool_loop', 'turn_reset', 'thinking_adapted']) {
  check(`chat.ts 发出 ${k}`, chatSrc.includes(`status: '${k}'`))
}

for (const [label, src] of clients) {
  console.log(`\n== ${label} 事件处理 ==`)
  for (const k of REQUIRED) {
    const n = (src.match(new RegExp(`obj\\.status === '${k}'`, 'g')) || []).length
    check(`${label} 处理 ${k}`, n === 1, `分支数=${n}`)
  }
  const all = [...src.matchAll(/obj\.status === '([a-z_]+)'/g)].map((m) => m[1])
  const dup = [...new Set(all.filter((x, i) => all.indexOf(x) !== i))]
  check(`${label} 无重复分支（无死代码）`, dup.length === 0, dup.join(','))
}

check('服务端发出 llm_first_token 且桌面端不再用 obj.tool 冒充首字 TTFT', chatSrc.includes("status: 'llm_first_token'") && clients[0][1].includes("obj.status === 'llm_first_token'") && !clients[0][1].includes('obj.reasoning || obj.tool'))
check('自由模式纯 CU 轮跳过 MCP 工具拉取（不再白连 stdio MCP 后又全丢弃）', chatSrc.includes('!isFreeCuTurnTools && Array.isArray(cfg.mcp_servers)'))

console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`)
process.exit(fail ? 1 : 0)
