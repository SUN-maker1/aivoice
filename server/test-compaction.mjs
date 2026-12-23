// 自动 compaction / 熔断进展签名 / 读取窗口 纯函数测试（不烧 API、不碰网络）。
import { historyBudget, toolSignature, droppedText, digestLite, contentText } from './src/chat.ts'
import { readWindow } from './src/tools.ts'
import { applyUpstreamModelMeta, providerModelMeta } from './src/config.ts'

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}` + (detail ? ` -- ${detail}` : '')) }
}

function main() {
  console.log('\n== historyBudget 两级预算 ==')
  check('兜底档 24k 封顶', historyBudget(100000, false) === 24000, String(historyBudget(100000, false)))
  check('摘要档 65% 窗口', historyBudget(100000, true) === 65000, String(historyBudget(100000, true)))
  check('摘要档 80k 封顶', historyBudget(200000, true) === 80000, String(historyBudget(200000, true)))
  check('小窗口摘要档 ≥24k', historyBudget(10000, true) === 24000, String(historyBudget(10000, true)))
  check('小窗口兜底档 ≥4k', historyBudget(10000, false) === 4000, String(historyBudget(10000, false)))
  check('极小窗口下限 4k', historyBudget(1000, false) === 4000)

  console.log('\n== toolSignature 进展签名 ==')
  const a = { path: 'a.ts', offset: 1, limit: 100 }
  check('同参数同签名（键序无关）', toolSignature('ws_read_file', a) === toolSignature('ws_read_file', { limit: 100, offset: 1, path: 'a.ts' }))
  check('换 offset = 新签名', toolSignature('ws_read_file', a) !== toolSignature('ws_read_file', { ...a, offset: 101 }))
  check('换文件 = 新签名', toolSignature('ws_read_file', a) !== toolSignature('ws_read_file', { ...a, path: 'b.ts' }))
  check('自由文本字段不参与（换措辞不算新探索）', toolSignature('ws_grep', { pattern: 'x', note: '第1次' }) === toolSignature('ws_grep', { pattern: 'x', note: '换了个说法' }))
  check('不同工具名不同签名', toolSignature('ws_read_file', a) !== toolSignature('ws_glob', a))
  check('args 非对象容错', toolSignature('ws_read_file', null).startsWith('ws_read_file|'))
  check('同参数重试签名不变（该被熔断）', toolSignature('ws_read_file', a) === toolSignature('ws_read_file', { ...a, note: '再试一次' }))

  console.log('\n== droppedText / digestLite 序列化 ==')
  const msgs = [
    { role: 'user', content: '帮我修登录 bug' },
    { role: 'assistant', content: [{ type: 'text', text: '已定位 auth.ts:42' }] },
    { role: 'user', content: [{ type: 'image_url', image_url: {} }, { type: 'text', text: '看这张图' }] },
  ]
  const dt = droppedText(msgs)
  check('平铺 role: content', dt.includes('user: 帮我修登录 bug') && dt.includes('已定位 auth.ts:42'))
  check('多模态取 text 块', dt.includes('看这张图') && dt.includes('[图片]'))
  check('contentText 空容错', contentText(null) === '')
  const lite = digestLite(msgs)
  check('轻量摘要非空且有标记', lite.includes('轻量压缩') && lite.includes('auth.ts'))
  check('单条超长截到 200 字', digestLite([{ role: 'user', content: 'x'.repeat(9000) }]).length < 4200)
  check('空历史轻量摘要为空', digestLite([]) === '')

  console.log('\n== readWindow 读取窗口 ==')
  check('offset=1 limit=100', (() => { const w = readWindow(2000, 1, 100); return w.start === 0 && w.end === 100 })())
  check('offset 中段', (() => { const w = readWindow(2000, 1500, 100); return w.start === 1499 && w.end === 1599 })())
  check('limit 封顶 800 行', (() => { const w = readWindow(2000, 1, 100000); return w.end === 800 && w.truncated })())
  check('无 limit 也封顶 800 行', (() => { const w = readWindow(2000, 100, 0); return w.start === 99 && w.end === 899 && w.truncated })())
  check('文件尾自然截断', (() => { const w = readWindow(50, 1, 100); return w.end === 50 && !w.truncated })())
  check('offset 越界返回空窗口', (() => { const w = readWindow(50, 999, 10); return w.start === 998 && w.end === 50 })())
  check('空文件不炸', readWindow(0, 5, 10).end === 0)

  console.log('\n== 上游 /models 上下文窗口写回 ==')
  const prov = {
    id: 'amd', models: ['DeepSeek-V4.1-Flash', 'Manual-Model'],
    model_meta: { 'Manual-Model': { ctx: 65536, ctx_source: 'manual' } },
  }
  const n = applyUpstreamModelMeta(prov, [
    { id: 'DeepSeek-V4.1-Flash', context_length: 1048576 },
    { id: 'Manual-Model', context_length: 128000 },
    { id: 'No-Ctx', name: 'No-Ctx' },
  ])
  check('读取 AMD context_length=1M', n === 1 && providerModelMeta(prov)['DeepSeek-V4.1-Flash'].ctx === 1048576)
  check('标记来源为 upstream', providerModelMeta(prov)['DeepSeek-V4.1-Flash'].ctx_source === 'upstream')
  check('手动设置不被覆盖', providerModelMeta(prov)['Manual-Model'].ctx === 65536 && providerModelMeta(prov)['Manual-Model'].ctx_source === 'manual')
  check('重复刷新幂等', applyUpstreamModelMeta(prov, [{ id: 'DeepSeek-V4.1-Flash', context_length: 1048576 }]) === 0)

  console.log('\n== 上游多模态能力（OpenRouter input_modalities） ==')
  const prov2 = { id: 'p', models: ['V-Model', 'T-Model', 'U-Model'], model_meta: {} }
  applyUpstreamModelMeta(prov2, [
    { id: 'V-Model', context_length: 100000, architecture: { input_modalities: ['text', 'image'] } },
    { id: 'T-Model', context_length: 100000, architecture: { input_modalities: ['text'] } },
    { id: 'U-Model', context_length: 100000 },
  ])
  check('多模态模型写入 caps=[vision]', JSON.stringify(providerModelMeta(prov2)['V-Model'].caps) === '["vision"]')
  check('纯文本模型写入 caps=[]（决定性盲，不再靠名字猜）', Array.isArray(providerModelMeta(prov2)['T-Model'].caps) && providerModelMeta(prov2)['T-Model'].caps.length === 0)
  check('上游没说能力时不写 caps（保持名字推断）', providerModelMeta(prov2)['U-Model'].capsCustom === false)
  check('用户手填 caps 不被上游覆盖', (() => {
    const p3 = { id: 'p3', models: ['M'], model_meta: { M: { caps: ['vision'], caps_source: 'manual' } } }
    applyUpstreamModelMeta(p3, [{ id: 'M', context_length: 100000, architecture: { input_modalities: ['text'] }, supported_parameters: ['tools', 'reasoning'] }])
    return JSON.stringify(providerModelMeta(p3).M.caps) === '["vision"]'
  })())
  check('旧上游 caps（无 source 标记）可被新信号升级：补 reasoning', (() => {
    const p4 = { id: 'p4', models: ['M2'], model_meta: { M2: { caps: ['vision'] } } }
    applyUpstreamModelMeta(p4, [{ id: 'M2', context_length: 100000, architecture: { input_modalities: ['text', 'image'] }, supported_parameters: ['tools', 'reasoning'] }])
    return JSON.stringify(providerModelMeta(p4).M2.caps.sort()) === '["reasoning","vision"]'
  })())
  check('gemma 名字推断为 vision（Gemma 3/4 IT 是多模态）', providerModelMeta({ id: 'x', models: ['google/gemma-4-26b-a4b-it:free'], model_meta: { 'google/gemma-4-26b-a4b-it:free': { ctx: 262144, ctx_source: 'upstream' } } })['google/gemma-4-26b-a4b-it:free'].caps.includes('vision'))

  console.log('\n== supported_parameters 思考能力（OpenRouter reasoning 字段） ==')
  const prov3 = { id: 'p3x', models: ['R-Model', 'N-Model', 'VR-Model'], model_meta: {} }
  applyUpstreamModelMeta(prov3, [
    { id: 'R-Model', context_length: 100000, architecture: { input_modalities: ['text'] }, supported_parameters: ['tools', 'reasoning'] },
    { id: 'N-Model', context_length: 100000, supported_parameters: ['tools'] },
    { id: 'VR-Model', context_length: 100000, architecture: { input_modalities: ['text', 'image'] }, supported_parameters: ['tools', 'reasoning'] },
  ])
  check('支持 reasoning → caps 带推理标（且仍无 vision）', JSON.stringify(providerModelMeta(prov3)['R-Model'].caps) === '["reasoning"]')
  check('不支持 reasoning → caps 无推理标', !providerModelMeta(prov3)['N-Model'].caps.includes('reasoning'))
  check('vision+reasoning 双标合并', JSON.stringify(providerModelMeta(prov3)['VR-Model'].caps.sort()) === '["reasoning","vision"]')

  console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`)
  process.exit(fail ? 1 : 0)
}
main()
