import { describe, it, expect } from 'vitest'
import {
  COMMAND_GROUP_MIN,
  groupConsecutiveCommands,
  commandGroupFailCount,
  isCommandFailed,
  cleanCommandText,
  shellKindLabel,
  opRowStableKey,
  buildOpRowKeys,
} from './toolGrouping'

type Row = {
  kind: string
  verb?: string
  target?: string
  meta?: string
  dur: number
  at: number
  cmd?: string
  out?: string
  exit?: number
  ok?: boolean
  running?: boolean
  count?: number
  detail?: null
  commandGroup?: Row[]
}

const cmd = (at: number, text: string, extra: Partial<Row> = {}): Row => ({
  kind: '命令',
  verb: '',
  target: text,
  meta: 'exit 0',
  dur: 1,
  at,
  cmd: `powershell: ${text}`,
  out: `out-${at}`,
  exit: 0,
  ok: true,
  ...extra,
})

describe('groupConsecutiveCommands：连续命令折叠', () => {
  it('1~2 条连续命令不折叠，保持独立行与各自输出', () => {
    const one = groupConsecutiveCommands([cmd(1, 'ls')])
    expect(one).toHaveLength(1)
    expect(one[0].commandGroup).toBeUndefined()

    const two = groupConsecutiveCommands([cmd(1, 'ls'), cmd(2, 'pwd')])
    expect(two).toHaveLength(2)
    expect(two.every((r) => !r.commandGroup)).toBe(true)
  })

  it(`连续 ≥${COMMAND_GROUP_MIN} 条合成一组：汇总行无单条 cmd，组内每条详情完整保留（含重复命令）`, () => {
    const rows = [cmd(10, 'Get-ChildItem .'), cmd(20, 'Get-ChildItem .'), cmd(30, 'npm test')]
    const out = groupConsecutiveCommands(rows)
    expect(out).toHaveLength(1)
    const g = out[0]
    expect(g.kind).toBe('命令')
    expect(g.count).toBe(3)
    expect(g.at).toBe(10)
    expect(g.target).toBe('')
    expect(g.meta).toBe('')
    expect(g.cmd).toBeUndefined()
    expect(g.out).toBeUndefined()
    expect(g.commandGroup).toHaveLength(3)
    // 前两条执行的是完全相同的命令文本，但 out/at 各自独立保留
    expect(g.commandGroup![0].cmd).toBe(g.commandGroup![1].cmd)
    expect(g.commandGroup!.map((c) => c.out)).toEqual(['out-10', 'out-20', 'out-30'])
    expect(g.commandGroup!.map((c) => c.at)).toEqual([10, 20, 30])
    expect(g.commandGroup!.every((c) => !c.commandGroup)).toBe(true)
  })

  it('非命令动作（读取/思考/修改等）打断连续段，只合并真正相邻的一批', () => {
    const rows = [
      cmd(1, 'a'), cmd(2, 'b'),
      { kind: '查阅', dur: 1, at: 3 },
      cmd(4, 'c'), cmd(5, 'd'),
    ]
    // 两段各 2 条，都不足阈值 → 原样保留
    expect(groupConsecutiveCommands(rows)).toHaveLength(5)

    const more = [
      cmd(1, 'a'), cmd(2, 'b'), cmd(3, 'c'),
      { kind: '思考', dur: 2, at: 4 },
      cmd(5, 'd'), cmd(6, 'e'), cmd(7, 'f'),
    ]
    const out = groupConsecutiveCommands(more)
    expect(out.map((r) => r.kind)).toEqual(['命令', '思考', '命令'])
    expect(out[0].commandGroup).toHaveLength(3)
    expect(out[2].commandGroup).toHaveLength(3)
  })

  it('正在执行的 running 命令不折进组，并打断当前连续段', () => {
    const running = cmd(4, 'npm run build', { running: true })
    const out = groupConsecutiveCommands([cmd(1, 'a'), cmd(2, 'b'), cmd(3, 'c'), running])
    expect(out).toHaveLength(2)
    expect(out[0].commandGroup).toHaveLength(3)
    expect(out[1]).toBe(running)

    // 前 2 条 + 运行中 1 条 + 后 1 条：没有任何一段达到 3，全部保持独立可见
    const split = groupConsecutiveCommands([cmd(1, 'a'), cmd(2, 'b'), running, cmd(5, 'd')])
    expect(split).toHaveLength(4)
    expect(split.every((r) => !r.commandGroup)).toBe(true)
  })

  it('失败统计同时认 ok=false 与退出码非 0，组 dur 为各条累加', () => {
    const rows = [
      cmd(1, 'ok-cmd', { dur: 2 }),
      cmd(2, 'exit-fail', { dur: 2, ok: true, exit: 1, meta: 'exit 1' }),
      cmd(3, 'ok-false', { dur: 2, ok: false, exit: 0 }),
    ]
    const out = groupConsecutiveCommands(rows)
    expect(out).toHaveLength(1)
    expect(out[0].ok).toBe(false)
    expect(out[0].dur).toBe(6)
    expect(commandGroupFailCount(out[0])).toBe(2)
    expect(isCommandFailed({ ok: true, exit: 0 })).toBe(false)
  })

  it('幂等：已经分组的行不会二次嵌套', () => {
    const once = groupConsecutiveCommands([cmd(1, 'a'), cmd(2, 'b'), cmd(3, 'c')])
    const twice = groupConsecutiveCommands(once)
    expect(twice).toHaveLength(1)
    expect(twice[0].commandGroup).toHaveLength(3)
    expect(twice[0].commandGroup!.every((c) => !c.commandGroup)).toBe(true)
  })
})

describe('命令文本与稳定 key 辅助函数', () => {
  it('cleanCommandText 剥掉 shell 前缀并 trim', () => {
    expect(cleanCommandText('powershell: Get-ChildItem .')).toBe('Get-ChildItem .')
    expect(cleanCommandText('  pwsh : npm test  ')).toBe('npm test')
    expect(cleanCommandText('bash: ls -la')).toBe('ls -la')
    expect(cleanCommandText('cmd: dir')).toBe('dir')
    expect(cleanCommandText('cmd：dir v1.0.7\\vendor')).toBe('dir v1.0.7\\vendor')
    expect(cleanCommandText('powershell：Get-ChildItem')).toBe('Get-ChildItem')
    expect(cleanCommandText('git status')).toBe('git status')
    expect(cleanCommandText(undefined)).toBe('')
  })

  it('shellKindLabel 识别常见 shell 并给兜底文案', () => {
    expect(shellKindLabel('powershell: ls')).toBe('PowerShell')
    expect(shellKindLabel('pwsh: ls')).toBe('PowerShell')
    expect(shellKindLabel('cmd: dir')).toBe('CMD')
    expect(shellKindLabel('zsh: ls')).toBe('Shell')
    expect(shellKindLabel('ls', '命令')).toBe('命令')
  })

  it('opRowStableKey：组追加命令不换 key；普通行在分组前后 key 不变；同时间戳行不撞 key', () => {
    const list = [cmd(10, 'a'), cmd(10, 'b'), cmd(11, 'c'), cmd(12, 'd')]
    const before = list.map((r, i) => opRowStableKey(list, r, i))
    expect(new Set(before).size).toBe(4) // 两条同 at=10 的命令 key 也不同

    const g3 = groupConsecutiveCommands([cmd(20, 'x'), cmd(21, 'y'), cmd(22, 'z')])
    const g4 = groupConsecutiveCommands([cmd(20, 'x'), cmd(21, 'y'), cmd(22, 'z'), cmd(23, 'w')])
    expect(opRowStableKey(g3, g3[0], 0)).toBe(opRowStableKey(g4, g4[0], 0))

    // 前 3 条聚成组，第 4 条前面隔了一个「查阅」所以仍是独立普通行
    const mixed: Row[] = [cmd(30, 'a'), cmd(31, 'b'), cmd(32, 'c'), { kind: '查阅', dur: 1, at: 33 }, cmd(34, 'd')]
    const withGroup = groupConsecutiveCommands(mixed)
    const tail = withGroup[withGroup.length - 1]
    const tailIdx = withGroup.indexOf(tail)
    expect(tail.commandGroup).toBeUndefined()
    expect(opRowStableKey(withGroup, tail, tailIdx)).toBe(opRowStableKey(mixed, mixed[4], 4))
  })
})

describe('buildOpRowKeys 批量生成行 key', () => {
  it('与逐行 opRowStableKey 结果完全一致（含同时间戳命令组与普通行混合）', () => {
    const mixed: Row[] = [
      cmd(10, 'a'), cmd(10, 'b'), cmd(10, 'c'),
      { kind: '命令', verb: '命令', target: 'd', at: 10, dur: 1 } as Row,
      cmd(20, 'e'), cmd(21, 'f'),
      { kind: '查阅', dur: 1, at: 20 },
    ]
    const grouped = groupConsecutiveCommands(mixed)
    const batch = buildOpRowKeys(grouped)
    expect(batch.size).toBe(grouped.length)
    grouped.forEach((r, i) => {
      expect(batch.get(r)).toBe(opRowStableKey(grouped, r, i))
    })
  })
})
