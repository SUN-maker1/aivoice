// 路由契约（静态、不烧 API）：禁止同名路由被先注册者遮蔽，且前端引用的 /api 路径必须存在。
// 背景：2026-12-17 审计发现 resources.ts 的两条空壳技能建议路由遮蔽了 misc.ts 的真实现。
import { readFileSync, readdirSync } from 'node:fs'
import { join, dirname, resolve, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..')

function walk(dir, exts, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', 'dist', '.git'].includes(e.name)) continue
    const p = join(dir, e.name)
    if (e.isDirectory()) walk(p, exts, out)
    else if (exts.some((x) => e.name.endsWith(x))) out.push(p)
  }
  return out
}
let pass = 0
let fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}` + (detail ? ` -- ${detail}` : '')) }
}

// 路由分散在 index / routes.ts / routes/* / chat.ts / tools.ts，必须全量扫描，漏一个文件就会误报。
const serverFiles = walk(join(REPO, 'server/src'), ['.ts']).map((f) => relative(REPO, f).replace(/\\/g, '/'))
const registered = new Map()
for (const f of serverFiles) {
  const src = readFileSync(join(REPO, f), 'utf-8')
  for (const m of src.matchAll(/\.(get|post|put|delete|patch)\('(\/[^']+)'/g)) {
    const key = `${m[1].toUpperCase()} ${m[2]}`
    if (!registered.has(key)) registered.set(key, [])
    registered.get(key).push(relative(REPO, join(REPO, f)).replace(/\\/g, '/'))
  }
}

console.log('\n== 重复注册（Hono 先注册者胜，后者是死代码） ==')
for (const [key, files] of [...registered.entries()].sort()) {
  check(`${key} 只注册一次`, files.length === 1, files.join(' | '))
}

const patterns = [...new Set([...registered.keys()].map((k) => k.split(' ')[1]))].map((p) => {
  const esc = p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/:[A-Za-z0-9_]+/g, '[^/]+').replace(/\*/g, '.*')
  return new RegExp(`^${esc}$`)
})
const clientFiles = [...walk(join(REPO, 'desktop/src'), ['.ts', '.vue']), ...walk(join(REPO, 'ios/web/src'), ['.ts', '.vue'])]
  .filter((f) => !/\.(?:spec|test)\.[cm]?[jt]sx?$/.test(f))
const used = new Map()
for (const f of clientFiles) {
  const src = readFileSync(f, 'utf-8')
  for (const m of src.matchAll(/['"`](\/api\/[A-Za-z0-9_/${}.?=&-]+)['"`]/g)) {
    const p = m[1].split('?')[0].replace(/\$\{[^}]+\}/g, '*').replace(/\/$/, '')
    // 跳过含嵌套引号的模板字面量被截断产生的半截 ${ 串，那不是真实接口路径
    if (p.includes('${')) continue
    if (!used.has(p)) used.set(p, [])
    used.get(p).push(relative(REPO, f).replace(/\\/g, '/'))
  }
}
console.log('\n== 前端 /api 路径都有服务端实现 ==')
for (const [p, files] of [...used.entries()].sort()) {
  // /api/preview 这类前端只写前缀、实际路径段由运行时拼出的，允许有 /api/preview/... 形式的注册。
  const prefix = [...registered.keys()].some((k) => k.split(' ')[1].startsWith(`${p}/`))
  check(`${p} 可达`, patterns.some((re) => re.test(p)) || prefix, files.slice(0, 2).join(','))
}

console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`)
process.exit(fail ? 1 : 0)
