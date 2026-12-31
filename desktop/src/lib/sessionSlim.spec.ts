import { describe, expect, it } from 'vitest'
import { buildSlimConvs, slimDetailForPersist } from './sessionSlim'

describe('sessionSlim Codex 式存储限容', () => {
  it('60 万字符 grep 单行在本地缓存里被压到预算内，且不 stringify 原巨型 detail', () => {
    const bigDetail = {
      t: 'grep', pattern: 'foo', matches: 41,
      files: [{ path: 'vendor/three.min.js', count: 2, total: 100, lines: [{ n: 1, text: 'x'.repeat(603_352) }] }],
    }
    const convs: any[] = [{
      id: 'c1', title: 't', ts: 100,
      messages: [
        { role: 'assistant', content: 'a', activity: [{ kind: '查阅', label: 's', out: 'cmd', diff: [{ t: '+', s: 'a' }], detail: bigDetail }] },
        { role: 'assistant', content: 'b', wsFiles: [{ path: 'f.ts', written: true, diff: Array.from({ length: 1000 }, (_, i) => ({ t: '+', s: 'line ' + i })), diffFull: new Array(500).fill({ t: '+', s: 'y' }) }] },
      ],
    }]
    const slim = buildSlimConvs(convs)
    const a0 = slim[0].messages[0].activity[0]
    expect(JSON.stringify(a0.detail).length).toBeLessThan(12_000)
    expect(a0.diff).toBeUndefined()
    expect('out' in a0).toBe(false)
    const wf0 = slim[0].messages[1].wsFiles[0]
    expect(wf0.diff.length).toBe(200)
    expect(wf0.diffFull).toBeUndefined()
    expect(wf0.diffTruncated).toBe(true)
    // 内存原对象不被改
    expect(convs[0].messages[0].activity[0].detail.files[0].lines[0].text.length).toBe(603_352)
  })

  it('普通小 detail 原引用返回零开销；上传模式保留有界 out 尾部', () => {
    const small = { t: 'grep', pattern: 'a', matches: 1, files: [{ path: 'a.ts', count: 1, total: 10, lines: [{ n: 1, text: 'const a = 1' }] }] }
    expect(slimDetailForPersist(small)).toBe(small)
    const convs = [{ id: 'c', messages: [{ role: 'assistant', content: '', activity: [{ out: 'q'.repeat(30_000) }] }] }]
    const up = buildSlimConvs(convs, { forUpload: true })
    expect(up[0].messages[0].activity[0].out.length).toBe(20_000)
  })

  it('activity.images 只保留短缓存 URL，丢弃 base64 防撑爆 localStorage', () => {
    const convs: any[] = [{
      id: 'c', messages: [{
        role: 'assistant', content: '',
        activity: [{
          kind: '查阅', label: '已读取图片 a.png',
          images: ['/api/tool-shots/0123456789abcdef0123456789abcdef.png', 'data:image/png;base64,' + 'A'.repeat(20_000)],
        }],
      }],
    }]
    const slim = buildSlimConvs(convs)
    expect(slim[0].messages[0].activity[0].images).toEqual(['/api/tool-shots/0123456789abcdef0123456789abcdef.png'])
  })
})
