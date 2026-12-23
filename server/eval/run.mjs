#!/usr/bin/env tsx
// aivoice 任务级评测跑分（P0 标尺）：
//   cd server && npm run eval                       # 跑全部 case（需要 ios/config.json 里有可用模型）
//   cd server && npm run eval -- --list             # 只列 case，不花钱
//   cd server && npm run eval -- --case memory-locate --model deepseek-v4.1-flash
//   cd server && npm run eval -- --dry              # 只校验 fixture 与配置，不调模型
//
// 每个 case 在临时目录复制一份 fixture 工作区，起真实服务、走 /api/chat/start 真模型对话，
// 验收看「文件最终内容 / 命令退出码 / 回答要点 / 该轮是否乱调工具」，并记录轮次与 token。
// 报告写到 eval/last-report.md 与 eval/last-report.json（git 忽略，历史对比自行归档）。
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startServer } from '../src/index.ts'

const EVAL_DIR = dirname(fileURLToPath(import.meta.url))
const SERVER_DIR = resolve(EVAL_DIR, '..')
const REPO_DIR = resolve(SERVER_DIR, '..')

function parseArgs(argv) {
  const out = { list: false, dry: false, cases: [], model: '', config: '', out: '', timeoutSec: 480, limit: 0 }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--list') out.list = true
    else if (a === '--dry') out.dry = true
    else if (a === '--case') out.cases.push(...String(argv[++i] || '').split(',').filter(Boolean))
    else if (a === '--model') out.model = String(argv[++i] || '')
    else if (a === '--config') out.config = String(argv[++i] || '')
    else if (a === '--out') out.out = String(argv[++i] || '')
    else if (a === '--timeout') out.timeoutSec = Math.max(30, Number(argv[++i]) || 480)
    else if (a === '--limit') out.limit = Math.max(0, Number(argv[++i]) || 0)
    else if (a === '-h' || a === '--help') out.help = true
  }
  return out
}

const args = parseArgs(process.argv.slice(2))
if (args.help) {
  console.log('用法：npm run eval -- [--list] [--dry] [--case id1,id2] [--model xxx] [--config path] [--limit N] [--timeout 秒]')
  process.exit(0)
}

const suite = JSON.parse(readFileSync(join(EVAL_DIR, 'cases.json'), 'utf-8'))
let cases = Array.isArray(suite.cases) ? suite.cases : []
if (args.cases.length) cases = cases.filter((c) => args.cases.includes(c.id))
if (args.limit > 0) cases = cases.slice(0, args.limit)

if (args.list) {
  console.log(`评测集共 ${cases.length} 个 case：`)
  for (const c of cases) {
    console.log(`- ${c.id.padEnd(18)} ${c.title}  (${c.turns.length} 轮, fixture=${c.fixture}, max_rounds=${c.max_rounds || '-'})`)
  }
  process.exit(0)
}

const cfgSrc = args.config || process.env.AIVOICE_EVAL_CONFIG || join(REPO_DIR, 'ios', 'config.json')
if (!existsSync(cfgSrc)) {
  console.error(`找不到模型配置：${cfgSrc}\n用 --config 指定一个含 providers/api_key 的 config.json，或先设置 AIVOICE_EVAL_CONFIG。`)
  process.exit(2)
}

// 每个 case 用独立 fixture 副本，互不污染；fixture 不存在直接报错，别静默跑空。
for (const c of cases) {
  const fx = join(EVAL_DIR, 'fixtures', String(c.fixture || ''))
  if (!existsSync(fx)) {
    console.error(`case ${c.id} 的 fixture 不存在：${fx}`)
    process.exit(2)
  }
}

if (args.dry) {
  console.log(`dry-run 通过：${cases.length} 个 case，fixture 齐全；配置来源 ${cfgSrc}`)
  let cfg
  try { cfg = JSON.parse(readFileSync(cfgSrc, 'utf-8')) } catch (e) { console.error('配置不是合法 JSON：', e.message); process.exit(2) }
  const providers = Array.isArray(cfg.providers) ? cfg.providers : []
  const hasKey = !!(cfg.api_key || providers.some((p) => p?.api_key))
  console.log(`模型配置：model=${args.model || cfg.model || '(未设)'}，providers=${providers.length}，有可用 key=${hasKey}`)
  process.exit(0)
}

const root = mkdtempSync(join(tmpdir(), 'aivoice-eval-'))
const dataDir = join(root, 'data')
mkdirSync(dataDir, { recursive: true })
const TOKEN = 'eval-token'
{
  const cfg = JSON.parse(readFileSync(cfgSrc, 'utf-8'))
  cfg.access_token = TOKEN
  cfg.perm_mode = 'bypass' // 评测里写操作直接放行，不弹确认卡
  cfg.mcp_servers = []
  cfg.jobs = []
  cfg.push_subscriptions = []
  cfg.tunnel_port = 0
  cfg.https_port = 0
  cfg.routing = {} // 不做编码路由，固定用 --model 或 cfg.model，保证可比
  if (args.model) cfg.model = args.model
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify(cfg, null, 2))
}

const H = { 'X-Access-Token': TOKEN, 'Content-Type': 'application/json' }
const srv = await startServer({ port: 0, host: '127.0.0.1', dataDir })
const base = `http://127.0.0.1:${srv.port}`
console.log(`评测服务已启动：${base}（模型：${args.model || JSON.parse(readFileSync(join(dataDir, 'config.json'), 'utf-8')).model}）`)

function runShell(cmd, cwd) {
  const r = spawnSync(cmd, { cwd, shell: true, encoding: 'utf-8', timeout: 60_000 })
  return { code: r.status == null ? -1 : r.status, out: `${r.stdout || ''}${r.stderr || ''}` }
}

async function post(path, body) {
  const res = await fetch(base + path, { method: 'POST', headers: H, body: JSON.stringify(body || {}) })
  const text = await res.text()
  let j = null
  try { j = JSON.parse(text) } catch { /* ignore */ }
  return { ok: res.ok, status: res.status, json: j, text }
}

/** 发一轮对话并消费 SSE；返回该轮的正文、工具事件与错误。 */
async function runTurn({ convId, wsId, messages, prompt, model }) {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), args.timeoutSec * 1000)
  const body = {
    messages: [...messages, { role: 'user', content: prompt }],
    conv_id: convId,
    ws_id: wsId,
    tools: true,
    ...(model ? { model } : {}),
  }
  let full = ''
  const toolEvents = []
  let usage = null
  let error = ''
  try {
    const res = await fetch(base + '/api/chat/start', { method: 'POST', headers: H, body: JSON.stringify(body), signal: ac.signal })
    if (!res.ok || !res.body) {
      const t = await res.text().catch(() => '')
      return { text: '', toolEvents, usage, error: `HTTP ${res.status} ${t.slice(0, 200)}` }
    }
    const reader = res.body.getReader()
    const dec = new TextDecoder()
    let buf = ''
    let done = false
    while (!done) {
      const { value, done: rd } = await reader.read()
      if (rd) break
      buf += dec.decode(value, { stream: true })
      let idx
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const frame = buf.slice(0, idx)
        buf = buf.slice(idx + 2)
        for (const line of frame.split('\n')) {
          if (!line.startsWith('data:')) continue
          const raw = line.slice(5).trim()
          if (!raw) continue
          if (raw === '[DONE]') { done = true; break }
          let ev
          try { ev = JSON.parse(raw) } catch { continue }
          if (typeof ev.delta === 'string') full += ev.delta
          if (ev.status === 'commentary' && ev.text && full.endsWith(String(ev.text))) full = full.slice(0, -String(ev.text).length)
          if (ev.status === 'verify_nudge' && ev.reset) full = ''
          if (ev.status === 'completion_gate') full = '' // 回炉重答：旧声明作废，以最终一轮为准
          if (ev.tool && ev.tool.status === 'done') toolEvents.push(ev.tool)
          if (ev.usage) usage = ev.usage
          if (ev.error) error = String(ev.error)
        }
      }
    }
  } catch (e) {
    error = error || (e?.name === 'AbortError' ? `超时（${args.timeoutSec}s）` : String(e?.message || e))
  } finally {
    clearTimeout(timer)
  }
  return { text: full.trim(), toolEvents, usage, error }
}

/** 汇总该 case 所有轮次的主对话用量（不含摘要等后台记账行）。 */
function readCaseUsage(convId) {
  try {
    const db = srv.sessions.open()
    const row = db.prepare(
      "SELECT COALESCE(SUM(rounds),0) rounds, COALESCE(SUM(prompt),0) prompt, COALESCE(SUM(completion),0) completion, COALESCE(SUM(cached),0) cached, COALESCE(SUM(ttft_ms),0) ttft_ms, COALESCE(SUM(gen_ms),0) gen_ms, COALESCE(AVG(tps),0) tps FROM usage_log WHERE conv_id=? AND (kind IS NULL OR kind='chat')",
    ).get(convId)
    const last = db.prepare("SELECT status, model FROM usage_log WHERE conv_id=? AND (kind IS NULL OR kind='chat') ORDER BY id DESC LIMIT 1").get(convId)
    return { ...(row || {}), status: last?.status || '', model: last?.model || '' }
  } catch { return null }
}

function checkAnswer(text, item) {
  const any = Array.isArray(item.any) ? item.any.map(String) : [String(item.value ?? item.pattern ?? '')]
  return any.some((k) => k && text.includes(k))
}
function answerLabel(kind, item, ti, text) {
  const expect = JSON.stringify(item.any || item.value || item.pattern || '')
  // 报告表格只显示失败项。label 必须带上「实际值」，否则 answer_contains 失败时会显示成
  // “回答包含 X”，看起来像「因为包含 X 所以失败」，意思完全反了（历史 bug）。
  const snippet = String(text || '').replace(/\s+/g, ' ').slice(0, 120)
  return `第 ${ti + 1} 轮回答${kind} ${expect}（实际：${snippet || '空'}）`
}

// 只列真实文件，忽略 node_modules / .git 等运行期噪声，避免把构建产物算成模型越界改动。
function listFiles(dir, base = '', out = []) {
  let entries
  try { entries = readdirSync(join(dir, base), { withFileTypes: true }) } catch { return out }
  for (const e of entries) {
    const rel = base ? `${base}/${e.name}` : e.name
    if (e.isDirectory()) {
      if (e.name === 'node_modules' || e.name === '.git') continue
      listFiles(dir, rel, out)
    } else if (e.isFile()) out.push(rel)
  }
  return out
}
function fileDigest(dir, rel) {
  try { return createHash('sha256').update(readFileSync(join(dir, rel))).digest('hex') } catch { return '' }
}
/** 相对 fixture 原件，列出被新增 / 修改 / 删除的文件 */
function changedFiles(fixtureDir, wsDir) {
  const before = new Set(listFiles(fixtureDir))
  const after = new Set(listFiles(wsDir))
  const all = [...new Set([...before, ...after])].sort()
  return all.filter((rel) => !before.has(rel) || !after.has(rel) || fileDigest(fixtureDir, rel) !== fileDigest(wsDir, rel))
}

function evaluateCase(c, ctx) {
  const results = []
  const { wsDir, turns, fixtureDir } = ctx
  for (const item of c.expect || []) {
    const ti = typeof item.turn === 'number' ? item.turn : turns.length - 1
    const t = turns[ti] || { text: '', toolEvents: [] }
    if (item.type === 'answer_contains') {
      results.push({ ok: checkAnswer(t.text, item), label: answerLabel('包含', item, ti, t.text) })
    } else if (item.type === 'answer_exact') {
      // 模型常用反引号包单字符（"`-`"），语义上就是精确回答，先剥掉再比对。
      const plain = (s) => String(s || '').trim().replace(/^`+|`+$/g, '').replace(/^["'“”]+|["'“”]+$/g, '').trim()
      const want = plain(String(item.value ?? item.pattern ?? ''))
      const got = plain(t.text || '')
      results.push({
        ok: !!want && got === want,
        label: `第 ${ti + 1} 轮回答精确等于 ${JSON.stringify(want)}（实际：${JSON.stringify(got.slice(0, 120))}）`,
      })
    } else if (item.type === 'answer_not_contains') {
      results.push({ ok: !checkAnswer(t.text, item), label: answerLabel('不含', item, ti, t.text) })
    } else if (item.type === 'file_contains') {
      const p = join(wsDir, String(item.path))
      let txt = ''
      try { txt = readFileSync(p, 'utf-8') } catch { /* 文件不存在按失败处理 */ }
      const re = new RegExp(String(item.pattern), 'm')
      results.push({ ok: re.test(txt), label: `${item.path} 匹配 /${item.pattern}/` })
    } else if (item.type === 'cmd_exit_zero') {
      const r = runShell(String(item.command), wsDir)
      results.push({ ok: r.code === 0, label: `命令退出码 0：${item.command}${r.code === 0 ? '' : `（实际 ${r.code}：${r.out.slice(-160).replace(/\s+/g, ' ')}）`}` })
    } else if (item.type === 'file_scope') {
      const allow = Array.isArray(item.allow) ? item.allow.map(String) : []
      const changed = changedFiles(fixtureDir, wsDir)
      const bad = changed.filter((p) => !allow.some((a) => p === a || (a.endsWith('/') && p.startsWith(a))))
      results.push({
        ok: bad.length === 0,
        label: `仅允许改动 ${allow.join('、') || '（无）'}（实际改动：${changed.join('、') || '无'}${bad.length ? '，越界：' + bad.join('、') : ''}）`,
      })
    } else if (item.type === 'no_tools') {
      results.push({ ok: t.toolEvents.length === 0, label: `第 ${ti + 1} 轮不调用工具（实际 ${t.toolEvents.length} 次：${t.toolEvents.map((x) => x.name).join(',')}）` })
    } else {
      results.push({ ok: false, label: `未知断言类型 ${item.type}` })
    }
  }
  return results
}

const report = { ts: new Date().toISOString(), model: args.model || '(config)', cases: [] }
let totalPass = 0
for (const c of cases) {
  const wsDir = join(root, `ws-${c.id}`)
  const fixtureDir = join(EVAL_DIR, 'fixtures', String(c.fixture))
  cpSync(fixtureDir, wsDir, { recursive: true })
  const wsRes = await post('/api/ws', { path: wsDir, name: `eval-${c.id}`, perm: 'full' })
  const wsId = wsRes.json?.id || wsRes.json?.workspace?.id
  if (!wsId) {
    console.error(`case ${c.id} 创建评测工作区失败：`, wsRes.status, wsRes.text.slice(0, 200))
    continue
  }
  const convId = `eval-${c.id}-${Date.now().toString(36)}`
  const turns = []
  const messages = []
  const started = Date.now()
  console.log(`\n=== ${c.id} · ${c.title} ===`)
  for (const prompt of c.turns) {
    const t = await runTurn({ convId, wsId, messages, prompt, model: args.model || undefined })
    turns.push(t)
    // 模拟前端：下一轮历史 = 本轮用户提问 + 最终回答（不含工具轨迹，与真实客户端一致）
    messages.push({ role: 'user', content: prompt })
    messages.push({ role: 'assistant', content: t.text || (t.error ? `（出错：${t.error}）` : '') })
    console.log(`  轮次回答 ${t.text.length} 字，工具 ${t.toolEvents.length} 次${t.error ? `，错误：${t.error.slice(0, 120)}` : ''}`)
  }
  const durMs = Date.now() - started
  const u = readCaseUsage(convId)
  const rounds = Number(u?.rounds) || 0
  const checks = evaluateCase(c, { wsDir, fixtureDir, turns })
  if (c.max_rounds && rounds > c.max_rounds) checks.push({ ok: false, label: `轮次 ${rounds} 超过上限 ${c.max_rounds}` })
  if (c.max_prompt && Number(u?.prompt) > c.max_prompt) {
    checks.push({ ok: false, label: `累计输入 ${u.prompt} 超过上限 ${c.max_prompt}（成本护栏）` })
  }
  const passed = checks.every((x) => x.ok)
  if (passed) totalPass += 1
  for (const ck of checks) console.log(`  [${ck.ok ? 'PASS' : 'FAIL'}] ${ck.label}`)
  console.log(`  轮次=${rounds} 输入=${u?.prompt ?? '?'} 输出=${u?.completion ?? '?'} 缓存=${u?.cached ?? '?'} 耗时=${(durMs / 1000).toFixed(1)}s`)
  report.cases.push({
    id: c.id, title: c.title, passed, checks, rounds,
    prompt: Number(u?.prompt) || 0, completion: Number(u?.completion) || 0, cached: Number(u?.cached) || 0,
    ttft_ms: Number(u?.ttft_ms) || 0, gen_ms: Number(u?.gen_ms) || 0, tps: Number(u?.tps) || 0,
    status: u?.status || '', dur_ms: durMs,
    answers: turns.map((t) => t.text.slice(0, 600)),
    errors: turns.map((t) => t.error).filter(Boolean),
  })
  try { await fetch(base + `/api/ws/${encodeURIComponent(wsId)}`, { method: 'DELETE', headers: H }) } catch { /* ignore */ }
}

const n = report.cases.length
const pass = report.cases.filter((x) => x.passed).length
const sum = (k) => report.cases.reduce((a, x) => a + (Number(x[k]) || 0), 0)
report.summary = {
  cases: n,
  pass,
  pass_rate: n ? Math.round((pass / n) * 100) : 0,
  avg_rounds: n ? Number((sum('rounds') / n).toFixed(1)) : 0,
  total_prompt: sum('prompt'),
  total_completion: sum('completion'),
  total_cached: sum('cached'),
  avg_dur_ms: n ? Math.round(sum('dur_ms') / n) : 0,
  avg_ttft_ms: n ? Math.round(sum('ttft_ms') / n) : 0,
  avg_gen_ms: n ? Math.round(sum('gen_ms') / n) : 0,
}

const outJson = args.out ? resolve(args.out) : join(EVAL_DIR, 'last-report.json')
const outMd = outJson.replace(/\.json$/, '.md')
writeFileSync(outJson, JSON.stringify(report, null, 2))
const md = [
  `# aivoice 评测报告（${report.ts}）`,
  '',
  `- 模型：${report.model}`,
  `- 通过：${pass}/${n}（${report.summary.pass_rate}%）`,
  `- 平均轮次：${report.summary.avg_rounds}，平均耗时：${(report.summary.avg_dur_ms / 1000).toFixed(1)}s（首字 ${(report.summary.avg_ttft_ms / 1000).toFixed(1)}s / 生成 ${(report.summary.avg_gen_ms / 1000).toFixed(1)}s / 其余工具与等待 ${(Math.max(0, report.summary.avg_dur_ms - report.summary.avg_ttft_ms - report.summary.avg_gen_ms) / 1000).toFixed(1)}s）`,
  `- 总输入 ${report.summary.total_prompt} / 输出 ${report.summary.total_completion} / 缓存 ${report.summary.total_cached}`,
  '',
  '| case | 结果 | 轮次 | 输入 | 输出 | 耗时 | 首字 | 生成 | 工具/等待 | 失败项 |',
  '|---|---|---|---|---|---|---|---|---|---|',
  ...report.cases.map((c) => {
    const rest = Math.max(0, c.dur_ms - (c.ttft_ms || 0) - (c.gen_ms || 0))
    return `| ${c.id} | ${c.passed ? 'PASS' : 'FAIL'} | ${c.rounds} | ${c.prompt} | ${c.completion} | ${(c.dur_ms / 1000).toFixed(1)}s | ${((c.ttft_ms || 0) / 1000).toFixed(1)}s | ${((c.gen_ms || 0) / 1000).toFixed(1)}s | ${(rest / 1000).toFixed(1)}s | ${c.checks.filter((x) => !x.ok).map((x) => x.label).join('；') || '-'} |`
  }),
  '',
].join('\n')
writeFileSync(outMd, md)

console.log(`\n==== 汇总：${pass}/${n} 通过（${report.summary.pass_rate}%），平均 ${report.summary.avg_rounds} 轮，平均 ${(report.summary.avg_dur_ms / 1000).toFixed(1)}s ====`)
console.log(`报告：${outMd}`)
try { await srv.close() } catch { /* ignore */ }
try { rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
setTimeout(() => process.exit(pass === n ? 0 : 1), 200)
