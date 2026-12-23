// 新搜资料工具测试：意图识别 / 计算器 / 时间 / runTool 分发。纯离线，不联网、不烧 token。
import { calc } from './src/lib/common/calculator.ts'
import { currentTime } from './src/lib/common/datetime.ts'
import { unitConvert } from './src/lib/common/units.ts'
import { qrcode } from './src/lib/integrations/qrcode.ts'
import { planAngles } from './src/lib/integrations/deepResearch.ts'
import { planSources, cleanQuery } from './src/lib/integrations/websearch.ts'
import { wantsGithub, wantsArxiv, wantsWiki } from './src/lib/integrations/searchSources.ts'
import { selectToolSpec, CORE_TOOL_NAMES, runTool, fullToolSpec } from './src/tools.ts'
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { SessionStore } from './src/store.ts'

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}` + (detail ? ` -- ${detail}` : '')) }
}

async function main() {
  console.log('\n== 计算器 calc ==')
  check('四则运算与优先级', calc('2+3*4').value === 14, JSON.stringify(calc('2+3*4')))
  check('括号', calc('(2+3)*4').value === 20)
  check('幂运算', calc('2^10').value === 1024)
  check('一元负号', calc('-3+5').value === 2)
  check('函数 sqrt', Math.abs(calc('sqrt(9)').value - 3) < 1e-9)
  check('函数 min/max', calc('max(1,9,3)').value === 9 && calc('min(1,9,3)').value === 1)
  check('常量 pi', Math.abs(calc('pi').value - Math.PI) < 1e-9)
  check('实际算式 (1280*720)/1024', calc('(1280*720)/1024').value === 900)
  check('除零失败', calc('1/0').ok === false)
  check('未知函数失败', calc('foo(1)').ok === false)
  check('括号不匹配失败', calc('(1+2').ok === false)
  check('拒绝 eval 注入', calc('process.exit(1)').ok === false)
  check('Unicode 乘除', calc('6×7').value === 42 && calc('8÷2').value === 4)
  check('空表达式失败', calc('').ok === false)

  console.log('\n== 当前时间 currentTime ==')
  const t = currentTime({})
  check('返回 UTC 与北京时间', t.ok && /UTC/.test(t.for_model) && /北京时间/.test(t.for_model), JSON.stringify(t))
  check('返回 ISO 与时间戳', !!t.iso && typeof t.unix === 'number' && t.unix > 1700000000)
  const tj = currentTime({ tz: '东京', at: '2026-01-01T00:00:00Z' })
  check('指定时区与指定时间', tj.ok && /Asia\/Tokyo/.test(tj.for_model), JSON.stringify(tj))
  const diff = currentTime({ from: '2026-01-01', to: '2026-01-11' })
  check('日期差 10 天', /10 天/.test(diff.for_model || ''), JSON.stringify(diff))

  console.log('\n== 单位换算 unitConvert ==')
  check('公里→英里', Math.abs(unitConvert({ value: 1, from: 'km', to: 'mile' }).value - 0.621371) < 1e-4)
  check('华氏→摄氏 100℉=37.8℃', Math.abs(unitConvert({ value: 100, from: '华氏度', to: '摄氏度' }).value - 37.78) < 0.01)
  check('摄氏→华氏 0℃=32℉', unitConvert({ value: 0, from: 'c', to: 'f' }).value === 32)
  check('GB→MB（1024 进制）', unitConvert({ value: 1, from: 'gb', to: 'mb' }).value === 1024)
  check('斤→kg', unitConvert({ value: 1, from: '斤', to: 'kg' }).value === 0.5)
  check('公顷→亩', unitConvert({ value: 1, from: '公顷', to: '亩' }).value === 15)
  check('km/h→m/s', unitConvert({ value: 72, from: 'km/h', to: 'm/s' }).value === 20)
  check('kwh→kj', unitConvert({ value: 1, from: 'kwh', to: 'kj' }).value === 3600)
  check('跨类别拒绝', unitConvert({ value: 1, from: '米', to: 'kg' }).ok === false)
  check('未知单位拒绝', unitConvert({ value: 1, from: 'foo', to: 'bar' }).ok === false)
  check('缺参数拒绝', unitConvert({ from: 'km', to: 'm' }).ok === false)

  console.log('\n== 二维码 qrcode（纯本地）==')
  const qr = await qrcode({ text: 'https://github.com', title: 'GitHub' })
  check('生成二维码 SVG', qr.ok && qr.svg?.includes('<svg') && qr.widget?.code?.includes('<svg'), JSON.stringify(qr).slice(0, 120))
  check('二维码含数据码', qr.ok && qr.widget.code.includes('rect') && qr.widget.code.length > 500)
  check('二维码空文本拒绝', (await qrcode({ text: '' })).ok === false)
  check('二维码超长拒绝', (await qrcode({ text: 'x'.repeat(1300) })).ok === false)

  console.log('\n== 深度调研拆角度 planAngles ==')
  const angles = planAngles('RAG 检索增强生成')
  check('拆出多个角度', angles.length >= 2 && angles[0] === 'RAG 检索增强生成', JSON.stringify(angles))
  check('含原理角度', angles.some((a) => /原理/.test(a)))
  check('含最新进展角度', angles.some((a) => /最新进展/.test(a)))
  check('空主题返回空', planAngles('').length === 0)

  console.log('\n== 来源意图 planSources ==')
  check('普通问题只查网页', JSON.stringify(planSources('今天天气怎么样')) === '["web"]', JSON.stringify(planSources('今天天气怎么样')))
  check('GitHub 意图带上 github', planSources('去 github 搜一下 vue 的 issue').includes('github'))
  check('论文意图带上 arxiv', planSources('查一下 arxiv 上的 transformer 论文').includes('arxiv'))
  check('百科意图带上 wiki', planSources('李白是谁').includes('wiki'))
  check('多意图可叠加', (() => { const s = planSources('github 上关于 RAG 的论文'); return s.includes('github') && s.includes('arxiv') })())
  check('wantsGithub 识别仓库', wantsGithub('搜一下这个开源仓库'))
  check('wantsArxiv 识别论文', wantsArxiv('找几篇文献'))
  check('wantsWiki 识别是谁', wantsWiki('乔布斯是谁'))

  console.log('\n== 搜资料查询词清理 cleanQuery ==')
  check('去掉「去github搜一下」引导词', /^vue/.test(cleanQuery('去 github 搜一下 vue 的 issue')) && !/github|搜一下/i.test(cleanQuery('去 github 搜一下 vue 的 issue')), cleanQuery('去 github 搜一下 vue 的 issue'))
  check('去掉「搜搜资料」引导词', cleanQuery('上网搜搜 React 资料') === 'React', cleanQuery('上网搜搜 React 资料'))
  check('保留普通问句', cleanQuery('李白是谁').length > 0)
  check('空引导词不误清空', cleanQuery('python 教程').length > 0)

  console.log('\n== schema 注册 ==')
  check('核心高频工具进核心集', ['agent_search', 'current_time', 'calculator', 'weather', 'unit_convert', 'translate'].every((n) => CORE_TOOL_NAMES.has(n)))
  check('agent_search 有完整 schema', !!fullToolSpec('agent_search')?.function?.parameters?.properties?.query)
  check('描述覆盖搜资料意图', /搜资料|搜搜|查查/.test(fullToolSpec('agent_search').function.description))
  check('weather 有完整 schema', !!fullToolSpec('weather')?.function?.parameters?.properties?.city)
  check('unit_convert 有完整 schema', !!fullToolSpec('unit_convert')?.function?.parameters?.properties?.value)
  check('translate 有完整 schema', !!fullToolSpec('translate')?.function?.parameters?.properties?.text)
  check('ip_lookup/whois/qrcode 已注册', ['ip_lookup', 'whois', 'qrcode'].every((n) => !!fullToolSpec(n)))
  check('market/deep_research 已注册', !!fullToolSpec('market') && !!fullToolSpec('deep_research'))
  check('market 进核心集', CORE_TOOL_NAMES.has('market'))
  const spec = selectToolSpec({ tools: true })
  check('无工作区也下发 agent_search（纯聊天可搜）', spec.some((t) => t.function.name === 'agent_search'))

  console.log('\n== runTool 分发（离线部分）==')
  const root = mkdtempSync(join(tmpdir(), 'aivoice-search-'))
  const store = new SessionStore(root)
  const ctx = { store, body: {}, readState: {} }
  let r = await runTool('calculator', { expr: '2^8' }, ctx)
  check('calculator 走 runTool', r.ok && r.value === 256, JSON.stringify(r))
  r = await runTool('calculator', { expr: '1/0' }, ctx)
  check('calculator 错误返回 ok=false', r.ok === false)
  r = await runTool('current_time', {}, ctx)
  check('current_time 走 runTool', r.ok && /北京时间/.test(r.for_model || ''))
  r = await runTool('unit_convert', { value: 1, from: 'km', to: 'mile' }, ctx)
  check('unit_convert 走 runTool', r.ok && /mile/.test(r.for_model || ''), JSON.stringify(r))
  r = await runTool('agent_search', { query: '' }, ctx)
  check('agent_search 空查询报错', r.ok === false)
  r = await runTool('unit_convert', { value: 1, from: '米', to: 'kg' }, ctx)
  check('unit_convert 跨类报错', r.ok === false)
  r = await runTool('translate', { text: '' }, ctx)
  check('translate 空文本报错', r.ok === false)
  r = await runTool('whois', { domain: 'not a domain' }, ctx)
  check('whois 无效域名报错', r.ok === false)
  r = await runTool('ip_lookup', { ip: '192.168.1.1' }, ctx)
  check('ip_lookup 内网 IP 报错', r.ok === false)
  r = await runTool('qrcode', { text: 'https://aivoice.cn' }, ctx)
  check('qrcode 走 runTool 返回 widget', r.ok && !!r.widget, JSON.stringify(r).slice(0, 120))
  r = await runTool('market', { query: '' }, ctx)
  check('market 空查询报错', r.ok === false)
  r = await runTool('deep_research', { topic: '' }, ctx)
  check('deep_research 空主题报错', r.ok === false)
  store.close()

  console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`)
  setTimeout(() => { process.exit(fail ? 1 : 0) }, 100)
}
main().catch((e) => { console.error(e); process.exit(2) })
