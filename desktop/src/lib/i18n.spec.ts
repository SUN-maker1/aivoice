import { describe, it, expect, beforeEach } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { t, setLang, hasEn } from './i18n'

const CJK = /[\u4e00-\u9fff]/
const ROOT = path.resolve(process.cwd(), 'src')

function walk(dir: string, out: string[] = []): string[] {
  for (const f of fs.readdirSync(dir)) {
    const p = path.join(dir, f)
    const st = fs.statSync(p)
    if (st.isDirectory()) walk(p, out)
    else if (/\.(vue|ts)$/.test(f) && !f.endsWith('.spec.ts') && f !== 'i18n.ts') out.push(p)
  }
  return out
}

function unescapeJs(s: string): string {
  return s
    .replace(/\\n/g, '\n')
    .replace(/\\t/g, '\t')
    .replace(/\\r/g, '\r')
    .replace(/\\'/g, "'")
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, '\\')
}

describe('i18n 英文覆盖', () => {
  it('所有 t("中文") 调用在英文词典里都有对应翻译', () => {
    const callRe = /\bt\(\s*(['"])((?:\\.|(?!\1).)*?)\1/g
    const missing: string[] = []
    for (const file of walk(ROOT)) {
      const txt = fs.readFileSync(file, 'utf-8')
      let m: RegExpExecArray | null
      while ((m = callRe.exec(txt))) {
        const key = unescapeJs(m[2] || '')
        if (!CJK.test(key)) continue
        if (!hasEn(key)) missing.push(`${path.relative(ROOT, file)}: ${key.slice(0, 60)}`)
      }
    }
    expect(missing).toEqual([])
  })

  it('t() 支持插值，且语言切换即时生效', () => {
    setLang('zh')
    expect(t('act.exitCode', { code: '2' })).toContain('2')
    setLang('en')
    expect(t('act.exitCode', { code: '2' })).toContain('2')
    expect(t('act.exitCode', { code: '2' })).not.toMatch(CJK)
    expect(t('不存在的键')).toBe('不存在的键')
  })

  describe('英文界面不返回中文', () => {
    beforeEach(() => setLang('en'))
    it('常用固定文案', () => {
      for (const k of ['nav.newChat', 'act.edit', 'act.processed', 'td.request', 'pill.running', 'act.thinking']) {
        expect(t(k, { n: '1', t: '1s' })).not.toMatch(CJK)
      }
    })
  })
})
