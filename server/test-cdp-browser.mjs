// 无头 CDP 同会话自检 + 视觉证据门禁纯函数测试
import { createServer } from 'node:http'
import { runCdpBrowserAction, closeAllCdpBrowsers, findChromeExecutable } from './src/lib/tools/cdpBrowser.ts'
import { handleBrowserTool } from './src/chat.ts'

if (!findChromeExecutable()) {
  console.log('本机未找到 Chrome/Edge 可执行文件，跳过无头 CDP 浏览器测试（不报错）')
  process.exit(0)
}
import { notePreviewOpened, markPreviewDirty, getConvPreviewSnapshot } from './src/lib/tools/browserbridge.ts'
import { visualEvidenceGateCheck, classifyTaskRhythm } from './src/lib/agent/taskRhythm.ts'

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}`, detail) }
}

const html = `<!doctype html><html><head><title>cdp-test</title></head><body style="margin:0">
<canvas id="c" width="400" height="200"></canvas><div id="hud" style="position:fixed;top:4px;left:4px;color:#fff">HUD-0</div>
<button id="btn" style="position:fixed;bottom:4px;left:4px">add</button>
<script>
window.color = '#ff0000'; window.count = 0;
document.getElementById('btn').onclick = () => { window.count++; document.getElementById('hud').textContent = 'HUD-' + window.count; };
const x = document.getElementById('c').getContext('2d');
function draw(){ x.fillStyle = window.color; x.fillRect(0,0,400,200); requestAnimationFrame(draw); } draw();
</script></body></html>`

let flakyLoads = 0
const srv = createServer((req, res) => {
  if (req.url?.startsWith('/slowload')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end('<!doctype html><html><body style="margin:0;background:#000"><div id="mask" style="position:fixed;left:0;top:0;right:0;bottom:0;background:#08080c;color:#c99;display:flex;align-items:center;justify-content:center;font-size:20px">正在唤醒沙漠 …</div><canvas id="c" width="300" height="200" style="display:block;margin:200px auto"></canvas><script>const x=document.getElementById("c").getContext("2d");setTimeout(()=>{x.fillStyle="#22cc88";x.fillRect(0,0,300,200);document.getElementById("mask").remove();window.__ready=1},2600)</script></body></html>')
    return
  }
  if (req.url?.startsWith('/flaky')) {
    flakyLoads++
    const first = flakyLoads === 1
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(`<!doctype html><html><body style="margin:0;background:#222"><canvas id="c" width="200" height="100"></canvas><script>${first ? 'setTimeout(()=>{throw new Error("FIRST_LOAD_FAIL")},50)' : ''}</script></body></html>`)
    return
  }
  if (req.url?.startsWith('/err')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end('<!doctype html><html><head><title>err</title></head><body>bad</body><script>setTimeout(()=>{throw new Error("BOOM_VISUAL_ERR")},60)</script></body></html>')
    return
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
  res.end(html)
})
await new Promise((r) => srv.listen(0, '127.0.0.1', r))
const url = `http://127.0.0.1:${srv.address().port}/index.html`

try {
  notePreviewOpened('cdp-conv', url)
  const s1 = await runCdpBrowserAction('cdp-conv', { action: 'screenshot' })
  check('无头截图返回完整 JPEG data URL 且无页面报错', !!s1?.screenshot?.startsWith('data:image/jpeg;base64,') && s1.screenshot.length > 3000 && !s1.error && (s1.page_errors || []).length === 0, JSON.stringify({ err: s1?.error, len: s1?.screenshot?.length }))

  const c1 = await runCdpBrowserAction('cdp-conv', { action: 'click', selector: '#btn' })
  const ev1 = await runCdpBrowserAction('cdp-conv', { action: 'eval', js: 'document.getElementById("hud").textContent + "|" + window.count' })
  check('同一会话 click 选择器真实生效，后续 eval 读到点击后状态', c1?.ok !== false && ev1?.eval_result === 'HUD-1|1', JSON.stringify(ev1?.eval_result))

  await runCdpBrowserAction('cdp-conv', { action: 'eval', js: 'window.color = "#0000ff"' })
  const s2 = await runCdpBrowserAction('cdp-conv', { action: 'screenshot' })
  check('eval 改场景后紧接着 screenshot 不重载页面、截到新状态', !!s2?.screenshot && s2.screenshot !== s1.screenshot)

  markPreviewDirty('cdp-conv')
  const ep = getConvPreviewSnapshot('cdp-conv').epoch
  await runCdpBrowserAction('cdp-conv', { action: 'eval', js: 'window.color = "#00ff00"' })
  await runCdpBrowserAction('cdp-conv', { action: 'screenshot' })
  const ev2 = await runCdpBrowserAction('cdp-conv', { action: 'eval', js: 'window.color' })
  check('文件未再改（epoch 不变）时持续保留页面内存状态', ep > 0 && ev2?.eval_result === '#00ff00', String(ev2?.eval_result))

  const se = await runCdpBrowserAction('cdp-err-conv', { action: 'screenshot', url: url.replace('/index.html', '/err') })
  await new Promise((r) => setTimeout(r, 300))
  const stE = await runCdpBrowserAction('cdp-err-conv', { action: 'status' })
  check('页面脚本报错单独进 page_errors 且截图仍返回图像', !!se?.screenshot && stE?.page_errors?.some((x) => String(x).includes('BOOM_VISUAL_ERR')), JSON.stringify(stE?.page_errors))

  const f1 = await runCdpBrowserAction('cdp-flaky', { action: 'screenshot', url: url.replace('/index.html', '/flaky') })
  await new Promise((r) => setTimeout(r, 200))
  const f2 = await runCdpBrowserAction('cdp-flaky', { action: 'screenshot' })
  check('上次截图有页面报错且中间无交互改动时，下次截图自动重载复查（不依赖手动 reload）', f1?.page_errors?.some((x) => String(x).includes('FIRST_LOAD_FAIL')) && (f2?.page_errors || []).length === 0 && flakyLoads >= 2, JSON.stringify({ loads: flakyLoads, f1: f1?.page_errors, f2: f2?.page_errors }))

  const tl0 = Date.now()
  const sl = await runCdpBrowserAction('cdp-slowload', { action: 'screenshot', url: url.replace('/index.html', '/slowload') })
  const loadMs = Date.now() - tl0
  check('截图自动等待「正在唤醒沙漠」加载层消失后再截（不截黑屏加载页）', !!sl?.screenshot && loadMs >= 3000 && loadMs < 15000 && !(sl?.log || []).some((l) => /favicon\.ico/i.test(l)), `loadMs=${loadMs} errs=${JSON.stringify(sl?.page_errors)}`)

  const preJsShot = await runCdpBrowserAction('cdp-combo-conv', { action: 'screenshot', url, js: "window.color='#0000ff'; 'pre-shot-ok'" })
  check('screenshot 带 js：先执行 js 再返回截图与 eval_result',
    preJsShot?.eval_result === 'pre-shot-ok' && !!preJsShot?.screenshot && !preJsShot?.error,
    JSON.stringify({ ev: preJsShot?.eval_result, err: preJsShot?.error, hasShot: !!preJsShot?.screenshot }))
  const afterPreJs = await runCdpBrowserAction('cdp-combo-conv', { action: 'eval', js: 'window.color' })
  check('screenshot 的 js 在同一会话真实生效（状态保留给后续 eval）', afterPreJs?.eval_result === '#0000ff', String(afterPreJs?.eval_result))

  const evalShot = await runCdpBrowserAction('cdp-combo-conv', { action: 'eval', js: "window.color='#123456'; 'eval-shot-ok'", screenshot: true })
  check('eval 带 screenshot:true：一次返回 eval 结果与当前截图',
    evalShot?.eval_result === 'eval-shot-ok' && !!evalShot?.screenshot && !evalShot?.error,
    JSON.stringify({ ev: evalShot?.eval_result, err: evalShot?.error, hasShot: !!evalShot?.screenshot }))
  const afterEvalShot = await runCdpBrowserAction('cdp-combo-conv', { action: 'eval', js: 'window.color' })
  check('eval screenshot:true 的 js 生效且截图后页面状态正确', afterEvalShot?.eval_result === '#123456')

  const badPre = await runCdpBrowserAction('cdp-combo-conv', { action: 'screenshot', js: "throw new Error('PRE_JS_BOOM')" })
  check('screenshot 前置 js 抛错时如实报错且不谎报成功截图',
    String(badPre?.error || '').includes('PRE_JS_BOOM') && !badPre?.screenshot,
    JSON.stringify({ err: badPre?.error, hasShot: !!badPre?.screenshot }))

  const toolCombo = await handleBrowserTool({ action: 'eval', js: "window.color='#abcdef'; 'tool-combo-ok'", screenshot: true, url }, 'cdp-combo-tool-conv', () => {})
  check('handleBrowserTool 的 eval+screenshot:true 挂 model_images 且 ok=true',
    toolCombo?.ok === true && toolCombo?.model_images?.length === 1 && String(toolCombo.for_model || '').includes('tool-combo-ok') && String(toolCombo.for_model || '').includes('已附最新渲染截图'),
    JSON.stringify({ ok: toolCombo?.ok, imgs: toolCombo?.model_images?.length }))

  console.log('\n== 视觉证据门禁纯函数 ==')
  check('视觉分类命中金字塔网页提示词', classifyTaskRhythm('帮我生成一个古埃及金字塔动画，写一个网页', true) === 'visual')
  const base = { kind: 'visual', enabled: true, lastWriteTs: 100, lastVisualVerifyTs: 0, previewUsed: false, screenshotCount: 0, nudgesUsed: 0 }
  const g1 = visualEvidenceGateCheck(base)
  check('写了文件从未截图想收尾 → 拦截', g1.block && g1.reason === 'visual_no_screenshot')
  const g2 = visualEvidenceGateCheck({ ...base, nudgesUsed: 2 })
  check('达到最大拦截次数后放行防死循环', !g2.block)
  const g3 = visualEvidenceGateCheck({ ...base, lastVisualVerifyTs: 200, screenshotCount: 1 })
  check('改完已截图复检 → 放行', !g3.block)
  const g4 = visualEvidenceGateCheck({ ...base, lastVisualVerifyTs: 50, screenshotCount: 1 })
  check('截图之后又改文件 → 以画面过期拦截', g4.block && g4.reason === 'visual_stale_screenshot')
  const g5 = visualEvidenceGateCheck({ ...base, lastVisualVerifyTs: 200, screenshotCount: 1, pageErrors: ['ReferenceError: x is not defined'], pageErrorTs: 210 })
  check('截图正常但页面仍有运行报错 → 拦截', g5.block && g5.reason === 'visual_page_errors')
  const g6 = visualEvidenceGateCheck({ ...base, enabled: false })
  check('非视觉任务或显式关闭 → 不拦', !g6.block)
  const g7 = visualEvidenceGateCheck({ ...base, lastVisualVerifyTs: 200, screenshotCount: 1, text: '这一版改动受工具轮数上限影响还没复检，回「继续」即可。' })
  check('视觉任务正文留「还没复检/回继续」尾巴也拦截', g7.block && g7.reason === 'visual_unfinished_claim')
} finally {
  await closeAllCdpBrowsers()
  srv.close()
}

console.log(`\nresult: ${pass} pass, ${fail} fail`)
process.exit(fail ? 1 : 0)
