// L1 第五批测试：websearch 纯逻辑 / lspclient 辅助函数（不启动真实 language server）。
import {
  stripFiller, keywords, parseRss, extractText, rankHits, shouldSearch, autoSearch, wantsNews,
} from './src/lib/integrations/websearch.ts'
import { langOf, toUri, fromUri } from './src/lib/tools/lspclient.ts'

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}` + (detail ? ` -- ${detail}` : '')) }
}

function main() {
  console.log('\n== websearch 查询处理 ==')
  check('去填充词', stripFiller('请问黄仁勋近况怎么样') === '黄仁勋近况', stripFiller('请问黄仁勋近况怎么样'))
  check('去尾部语气', stripFiller('天气今天是 的') === '天气今天', stripFiller('天气今天是 的'))
  check('关键词提取', keywords('英伟达最新财报 2026') .some((k) => k.includes('英伟达')), JSON.stringify(keywords('英伟达最新财报 2026')))
  check('去后缀词', keywords('黄仁勋近况').includes('黄仁勋'))

  console.log('\n== websearch RSS 解析 ==')
  const rss = `<?xml version="1.0"?><rss><channel>
    <item><title>英伟达发布新芯片</title><link>https://ithome.com/123</link><description>这是摘要内容</description><pubDate>2026-12-14</pubDate></item>
    <item><title>GPT-5 上市</title><link>https://cnbeta.com.tw/456</link><description>摘要二</description></item>
  </channel></rss>`
  const items = parseRss(rss, 10)
  check('解析条目数', items.length === 2, JSON.stringify(items))
  check('标题清洗', items[0]?.title === '英伟达发布新芯片')
  check('日期解析', items[0]?.date === '2026-12-14', items[0]?.date)
  check('无日期条目', items[1]?.date === '')
  check('HTML 实体解码', parseRss('<rss><item><title>A&amp;B</title><link>https://x.com/1</link></item></rss>', 5)[0]?.title === 'A&B')

  console.log('\n== websearch 正文/排序 ==')
  const page = '<html><script>var x=1</script><p>这是一段足够长的正文内容用于测试提取逻辑是否正常工作。</p><div>另一段比较长的文本内容也需要被正确提取出来展示。</div></html>'
  const txt = extractText(page)
  check('正文提取去掉 script', !txt.includes('var x'))
  check('正文提取保留内容', txt.includes('正文内容'))
  const hits = rankHits(
    [{ title: '英伟达财报', url: 'https://ithome.com/a', snippet: '营收增长', date: '2026-12-14', from: '' },
     { title: '无关文章', url: 'https://random.com/b', snippet: '其他', date: '2020-01-01', from: '' }],
    ['英伟达 财报'],
  )
  check('相关性排序', hits[0]?.title === '英伟达财报', JSON.stringify(hits.map((h) => [h.title, h._score])))

  console.log('\n== websearch 搜索决策 ==')
  check('时间词触发搜索', shouldSearch('今天天气'))
  check('英文时间词', shouldSearch('latest news'))
  check('年份触发', shouldSearch('2026年发生了什么'))
  check('纯知识不搜', !shouldSearch('什么是闭包'))
  check('寒暄不搜', !autoSearch('你好'))
  check('写代码不搜', !autoSearch('帮我写一个排序函数'))
  check('普通问题默认搜', autoSearch('张三是谁'))
  check('带图不搜', !autoSearch('这张图里是什么', true))
  check('新闻意图', wantsNews('今天有什么新闻') && !wantsNews('写一个函数'))

  console.log('\n== lspclient 辅助 ==')
  check('语言识别', langOf('a.py') === 'python' && langOf('b.ts') === 'typescript' && langOf('c.rs') === 'rust' && langOf('d.txt') === '')
  const uri = toUri('D:/work/aivoice/src/main.ts')
  check('URI 转换往返', fromUri(uri).replace(/\\/g, '/').toLowerCase().endsWith('/src/main.ts'), `${uri} -> ${fromUri(uri)}`)
  check('非 file URI 原样', fromUri('https://example.com') === 'https://example.com')

  console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`)
  process.exit(fail ? 1 : 0)
}
main()
