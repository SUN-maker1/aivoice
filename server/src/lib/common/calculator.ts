// 安全表达式计算器：递归下降解析，绝不使用 eval / Function，无副作用。
// 支持 + - * / % ^、括号、一元负号、常用函数与常量 pi/e。
export type CalcResult = { ok: boolean; value?: number; error?: string }

const FUNCS: Record<string, (...a: number[]) => number> = {
  sqrt: Math.sqrt, abs: Math.abs, min: Math.min, max: Math.max,
  round: Math.round, floor: Math.floor, ceil: Math.ceil, trunc: Math.trunc,
  pow: Math.pow, log: Math.log10, ln: Math.log, log2: Math.log2, exp: Math.exp,
  sin: Math.sin, cos: Math.cos, tan: Math.tan, sign: Math.sign,
}
const CONSTS: Record<string, number> = { pi: Math.PI, e: Math.E, PI: Math.PI, E: Math.E }
const ARITY: Record<string, number> = { min: 2, max: 2, pow: 2 }

type TokKind = 'num' | 'id' | 'op' | '(' | ')' | ','
type Tok = { k: TokKind; v: string }
function tokenize(src: string): Tok[] {
  const out: Tok[] = []
  let i = 0
  while (i < src.length) {
    const c = src.charAt(i)
    if (/\s/.test(c)) { i++; continue }
    if (/[0-9.]/.test(c)) {
      const m = src.slice(i).match(/^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/)
      const num = m?.[0]
      if (!num) throw new Error(`数字格式错误：「${c}」`)
      out.push({ k: 'num', v: num }); i += num.length; continue
    }
    if (/[A-Za-z_]/.test(c)) {
      const m = src.slice(i).match(/^[A-Za-z_]\w*/)
      const id = m?.[0]
      if (!id) throw new Error(`标识符格式错误：「${c}」`)
      out.push({ k: 'id', v: id }); i += id.length; continue
    }
    if (c === '(' || c === ')' || c === ',') { out.push({ k: c, v: c }); i++; continue }
    if ('+-*/%^'.includes(c)) { out.push({ k: 'op', v: c }); i++; continue }
    // 兼容乘除的 Unicode 写法
    if (c === '×') { out.push({ k: 'op', v: '*' }); i++; continue }
    if (c === '÷') { out.push({ k: 'op', v: '/' }); i++; continue }
    throw new Error(`不支持的字符「${c}」`)
  }
  return out
}

/** 求值。失败返回 {ok:false,error}，永不抛异常。 */
export function calc(expr: string): CalcResult {
  const src = String(expr || '').trim().replace(/[，,]/g, ',').replace(/[（]/g, '(').replace(/[）]/g, ')')
  if (!src) return { ok: false, error: '表达式为空' }
  if (src.length > 400) return { ok: false, error: '表达式过长（上限 400 字符）' }
  let toks: Tok[]
  try { toks = tokenize(src) } catch (e: any) { return { ok: false, error: e?.message || String(e) } }
  if (!toks.length) return { ok: false, error: '表达式为空' }
  let pos = 0
  const peek = (): Tok | undefined => toks[pos]
  const eat = (): Tok | undefined => toks[pos++]

  function parseExpr(): number { // 加减
    let v = parseTerm()
    while (true) {
      const t = peek()
      if (!t || t.k !== 'op' || (t.v !== '+' && t.v !== '-')) break
      eat()
      const r = parseTerm()
      v = t.v === '+' ? v + r : v - r
    }
    return v
  }
  function parseTerm(): number { // 乘除取模
    let v = parseUnary()
    while (true) {
      const t = peek()
      if (!t || t.k !== 'op' || !['*', '/', '%'].includes(t.v)) break
      eat()
      const r = parseUnary()
      if ((t.v === '/' || t.v === '%') && r === 0) throw new Error('除数不能为 0')
      v = t.v === '*' ? v * r : t.v === '/' ? v / r : v % r
    }
    return v
  }
  function parseUnary(): number {
    const t = peek()
    if (t && t.k === 'op' && (t.v === '-' || t.v === '+')) {
      eat()
      const v = parseUnary()
      return t.v === '-' ? -v : v
    }
    return parsePower()
  }
  function parsePower(): number { // 右结合
    const base = parseAtom()
    const t = peek()
    if (t && t.k === 'op' && t.v === '^') {
      eat()
      const exp = parseUnary()
      const r = Math.pow(base, exp)
      if (!Number.isFinite(r) && Number.isFinite(base) && Number.isFinite(exp)) throw new Error('幂运算结果溢出')
      return r
    }
    return base
  }
  function parseAtom(): number {
    const t = peek()
    if (!t) throw new Error('表达式不完整')
    if (t.k === 'num') { eat(); return Number(t.v) }
    if (t.k === '(') {
      eat()
      const v = parseExpr()
      const close = peek()
      if (!close || close.k !== ')') throw new Error('缺少右括号')
      eat()
      return v
    }
    if (t.k === 'id') {
      eat()
      const name = t.v
      const next = peek()
      if (next && next.k === '(') {
        eat()
        const args: number[] = []
        const first = peek()
        if (!(first && first.k === ')')) {
          args.push(parseExpr())
          while (true) {
            const c = peek()
            if (!(c && c.k === ',')) break
            eat(); args.push(parseExpr())
          }
        }
        const close = peek()
        if (!close || close.k !== ')') throw new Error(`函数 ${name} 缺少右括号`)
        eat()
        const fn = FUNCS[name.toLowerCase()]
        if (!fn) throw new Error(`未知函数 ${name}`)
        const need = ARITY[name.toLowerCase()]
        if (need && args.length < need) throw new Error(`函数 ${name} 至少需要 ${need} 个参数`)
        return fn(...args)
      }
      if (name in CONSTS) return CONSTS[name] as number
      throw new Error(`未知符号 ${name}`)
    }
    throw new Error(`意外的符号「${t.v}」`)
  }

  try {
    const value = parseExpr()
    if (pos !== toks.length) throw new Error(`多余内容「${toks.slice(pos).map((t) => t.v).join('')}」`)
    if (!Number.isFinite(value)) throw new Error('结果不是有限数')
    const rounded = Math.round(value * 1e12) / 1e12
    return { ok: true, value: rounded }
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) }
  }
}
