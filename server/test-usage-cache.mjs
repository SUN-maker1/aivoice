// usage 缓存字段兼容性测试：各厂商 cached 字段名不统一，漏读会把命中记成 0，
// 直接拉低成本基线命中率。这里锁住 usageOf 的字段覆盖，防止回归。
import { usageOf } from './src/llm.ts'

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}` + (detail ? ` -- ${detail}` : '')) }
}

console.log('\n=== usageOf 缓存字段兼容性 ===')

const base = (extra) => ({ usage: { prompt_tokens: 1000, completion_tokens: 50, ...extra } })

// OpenAI 系：prompt_tokens_details.cached_tokens
check('OpenAI prompt_tokens_details.cached_tokens', usageOf(base({ prompt_tokens_details: { cached_tokens: 800 } }))?.cached === 800)
// DeepSeek 官方：prompt_cache_hit_tokens
check('DeepSeek prompt_cache_hit_tokens', usageOf(base({ prompt_cache_hit_tokens: 700 }))?.cached === 700)
// Anthropic：cache_read_input_tokens
check('Anthropic cache_read_input_tokens', usageOf(base({ cache_read_input_tokens: 600 }))?.cached === 600)
// Gemini：cached_content_token_count
check('Gemini cached_content_token_count', usageOf(base({ cached_content_token_count: 500 }))?.cached === 500)
// 部分国产中转：cached_tokens
check('通用 cached_tokens', usageOf(base({ cached_tokens: 400 }))?.cached === 400)

// 优先级：更具体的字段应盖过通用字段
check('具体字段优先于通用字段', usageOf(base({ prompt_cache_hit_tokens: 700, cached_tokens: 400 }))?.cached === 700)

// 无缓存字段时记 0，不能 NaN
check('无缓存字段记 0', usageOf(base({}))?.cached === 0)
check('无效缓存值记 0 非 NaN', usageOf(base({ prompt_cache_hit_tokens: 'abc' }))?.cached === 0)

// prompt/completion 别名（Anthropic input_tokens/output_tokens）
check('Anthropic input/output_tokens 别名', (() => {
  const r = usageOf({ usage: { input_tokens: 900, output_tokens: 30, cache_read_input_tokens: 850 } })
  return r?.prompt === 900 && r?.completion === 30 && r?.cached === 850
})())

// 空 usage 返回 null
check('空 usage 返回 null', usageOf(null) === null && usageOf({}) === null)

console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`)
process.exit(fail ? 1 : 0)
