// L1 第四批测试：loopguard / vision_image。
import {
  detect, detectHashLoop, trimTail, loopNudge, detectThinkStall,
  ToolLoopGuard, parseLoopVerdict, NoGainGuard,
} from './src/lib/agent/loopguard.ts'
import {
  optimalSide, edgeLadder, sniffMime, decodeDataUrl, encodeDataUrl,
  estimateTokens, imageSize, visualTokens, stripInternalFields, totalVisualTokens, dedupeHistoryImages,
} from './src/lib/tools/vision_image.ts'

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}` + (detail ? ` -- ${detail}` : '')) }
}

function main() {
  console.log('\n== loopguard 文本重复 ==')
  check('短文本不判', detect('你好') === null)
  check('句子级复读', (() => {
    const s = '这是一句足够长的完整句子表达。'.repeat(7)
    const r = detect(s)
    return r && r.kind === 'sentence'
  })())
  check('字符级刷屏', (() => {
    const r = detect('啊'.repeat(200))
    return r && r.kind === 'char'
  })())
  check('行级代码块复读', (() => {
    const block = 'const x = 1;\nconst y = 2;\n'
    const r = detect(block.repeat(6))
    return r && r.kind === 'line'
  })())
  check('正常文本不误判', detect('第一段讲了天气。第二段讲了付款。第三段讲了编程。第四段讲了别的。') === null)

  console.log('\n== loopguard 哈希循环 ==')
  const chunk = 'A'.repeat(100)
  const hashText = Array(12).fill(0).map(() => chunk + 'B'.repeat(50)).join('') // 间隔 150 ≤ 160
  const hl = detectHashLoop(hashText)
  check('间隔规律块检出', hl && hl.kind === 'hash', JSON.stringify(hl))
  check('短文本不判哈希循环', detectHashLoop('这是一段普通文字'.repeat(3)) === null)

  console.log('\n== loopguard 工具/思考 ==')
  const g = new ToolLoopGuard(3, 20)
  check('连续重复熔断', g.feed('ws_grep', 'a') === false && g.feed('ws_grep', 'a') === false && g.feed('ws_grep', 'a') === true)
  const g2 = new ToolLoopGuard(3, 20)
  let pingpong = false
  for (let i = 0; i < 8; i++) if (g2.feed(i % 2 ? 'A' : 'B', 'x')) pingpong = true
  check('A→B 交替循环熔断', pingpong)
  check('思考拖延意图判定', detectThinkStall('我来写代码实现这个功能。'.repeat(100))?.kind === 'think_stall')
  check('思考拖延硬闸', detectThinkStall('想'.repeat(10001))?.kind === 'think_stall')
  check('短思考不判', detectThinkStall('让我想想') === null)
  const ng = new NoGainGuard(3)
  const same = 'x'.repeat(100)
  check('无信息增益熔断', ng.feed(same, 100) === false && ng.feed(same, 100) === false && ng.feed(same, 100) === true)
  check('裁判解析', parseLoopVerdict('{"isLoop":true,"confidence":0.9,"reason":"原地打转"}').isLoop === true)
  check('裁判坏输出降级', parseLoopVerdict('not json').isLoop === false)
  check('trimTail 裁剪', trimTail('开头' + '啊'.repeat(4), '啊', 4) === '开头啊')
  check('纠偏提示', /工具/.test(loopNudge('测试', 'sentence')))

  console.log('\n== vision_image ==')
  check('模型最优边长', optimalSide('claude-sonnet') === 1568 && optimalSide('gemini-2') === 2048 && optimalSide('unknown') === 1024)
  check('压缩阶梯', edgeLadder(1024).includes(1024) && !edgeLadder(1024).includes(1536))
  // 1x1 PNG
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==', 'base64')
  check('PNG MIME 嗅探', sniffMime(png) === 'image/png')
  check('PNG 尺寸解析', (() => { const s = imageSize(png); return s.width === 1 && s.height === 1 })())
  const url = encodeDataUrl(png, 'image/png')
  const dec = decodeDataUrl(url)
  check('data URL 往返', dec && dec.mime === 'image/png' && dec.raw.equals(png))
  check('非图片 data URL 拒绝', decodeDataUrl('data:text/plain;base64,aGk=')?.mime === 'text/plain')
  check('token 估算', estimateTokens(1024, 1024) === 655 && estimateTokens(0, 0) === 1200)
  const msg = [{ role: 'user', content: [{ type: 'image_url', image_url: { url, _vt: 500, _vh: 'abc' } }] }]
  check('视觉 token 读缓存', visualTokens(msg[0].content) === 500)
  check('总视觉 token', totalVisualTokens(msg) === 500)
  stripInternalFields(msg)
  check('内部字段清理', !('_vt' in msg[0].content[0].image_url) && !('_vh' in msg[0].content[0].image_url))
  // 跨轮去重
  const hist = [
    { content: [{ type: 'image_url', image_url: { url } }, { type: 'text', text: '第一轮' }] },
    { content: [{ type: 'text', text: '第二轮' }] },
    { content: [{ type: 'image_url', image_url: { url } }] },
  ]
  const notes = dedupeHistoryImages(hist)
  check('跨轮图片去重', notes.length === 1 && hist[0].content.some((p) => p.type === 'text' && /省略/.test(p.text)), JSON.stringify(notes))

  console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`)
  process.exit(fail ? 1 : 0)
}
main()
