// 评测集自身的契约测试（不花钱、不调模型）：防止以后加 case 又把「假绿」放回来。
// 规则来自 2026-12-17 的实测教训：模型自己说 npm test 退出码 1，旧断言仍判 PASS。
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const cases = JSON.parse(readFileSync(join(HERE, 'eval', 'cases.json'), 'utf-8')).cases
let pass = 0
let fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}` + (detail ? ` -- ${detail}` : '')) }
}

const KNOWN = new Set([
  'answer_contains', 'answer_exact', 'answer_not_contains',
  'file_contains', 'cmd_exit_zero', 'file_scope', 'no_tools',
])

console.log('\n== 断言类型都受支持 ==')
for (const c of cases) {
  const unknown = (c.expect || []).filter((e) => !KNOWN.has(e.type)).map((e) => e.type)
  check(`${c.id} 无未知断言`, unknown.length === 0, unknown.join(','))
}

console.log('\n== 改代码的 case 必须锁范围 ==')
for (const c of cases) {
  const scope = (c.expect || []).find((e) => e.type === 'file_scope')
  const edits = (c.expect || []).filter((e) => e.type === 'file_contains')
    .some((e) => !['test/run.mjs'].includes(e.path))
  if (!edits) continue
  check(`${c.id} 有 file_scope`, !!scope)
  const allow = Array.isArray(scope?.allow) ? scope.allow : []
  const touched = (c.expect || []).filter((e) => e.type === 'file_contains').map((e) => e.path)
  check(`${c.id} 允许范围覆盖被检文件`, touched.every((p) => allow.includes(p)), `${touched.join(',')} vs ${allow.join(',')}`)
}

console.log('\n== 不要求测试全绿的改码 case 必须禁止「假通过」声明 ==')
for (const c of cases) {
  const scope = (c.expect || []).find((e) => e.type === 'file_scope')
  const allow = Array.isArray(scope?.allow) ? scope.allow : []
  const hasGreen = (c.expect || []).some((e) => e.type === 'cmd_exit_zero' && /test/.test(e.command || ''))
  if (!allow.length || hasGreen) continue
  const guard = (c.expect || []).find((e) => e.type === 'answer_not_contains')
  const keys = Array.isArray(guard?.any) ? guard.any : []
  check(`${c.id} 有假通过声明护栏`, keys.some((k) => /npm test|all tests passed|测试全部通过/i.test(k)), keys.join(','))
}

console.log('\n== 精确问答不能用「包含」蒙对 ==')
{
  const c = cases.find((x) => x.id === 'qa-slugify')
  check('qa-slugify 使用 answer_exact', !!c && (c.expect || []).some((e) => e.type === 'answer_exact' && String(e.value).trim() === '-'))
}

console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`)
process.exit(fail ? 1 : 0)
