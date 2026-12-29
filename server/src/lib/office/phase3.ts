// Office Phase 3 纯函数：部门、成长荣誉、定时排班、配方校验与今日站报渲染（零副作用，便于离线单测）。
type Cfg = Record<string, any>

const clampInt = (v: unknown, min: number, max: number, fallback: number) => {
  const n = Math.trunc(Number(v))
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback
}

export const OFFICE_DEPARTMENTS = ['管理部', '研发部', '设计部', '数据调研部', '质量部']

export function defaultDepartmentFor(c: Cfg): string {
  const matchDept = (text: string): string | null => {
    if (/主管|负责人|经理|总监/.test(text)) return '管理部'
    if (/UI|视觉|设计|美术|交互设计/.test(text)) return '设计部'
    if (/调研|数据|分析|检索/.test(text)) return '数据调研部'
    if (/质量|审阅|测试|风控/.test(text)) return '质量部'
    return null
  }
  if (c.isManager) return '管理部'
  const role = String(c.role || '').trim()
  const byRole = role ? matchDept(role) : null
  if (byRole) return byRole
  if (role && role !== '团队成员') return '研发部'
  return matchDept(String(c.specialty || '')) || '研发部'
}

export function sanitizeDepartment(v: unknown, ref: Cfg = {}): string {
  const s = String(v || '').trim().replace(/[\r\n]/g, '').slice(0, 20)
  return s || defaultDepartmentFor(ref)
}

const LEVEL_STEPS = [
  { min: 0, level: 0, title: '见习同事', color: '#8d99ae' },
  { min: 1, level: 1, title: '初级伙伴', color: '#5b8def' },
  { min: 5, level: 2, title: '团队骨干', color: '#4db6a3' },
  { min: 15, level: 3, title: '资深专家', color: '#9b5de5' },
  { min: 40, level: 4, title: '首席合伙人', color: '#e9a23b' },
]

export function computeCharAchievements(c: Cfg): Cfg {
  const done = Number(c.stats?.done || 0)
  const failed = Number(c.stats?.failed || 0)
  let cur = LEVEL_STEPS[0]!
  for (const s of LEVEL_STEPS) if (done >= s.min) cur = s
  const next = LEVEL_STEPS[cur.level + 1] || null
  const trophies: Cfg[] = []
  if (done >= 1) trophies.push({ id: 'first', label: '首秀告捷', desc: '完成第一份正式交付', color: '#5b8def', icon: 'star' })
  if (done >= 10) trophies.push({ id: 'ten', label: '小有所成', desc: '累计交付满 10 单', color: '#4db6a3', icon: 'sparkle' })
  if (done >= 30) trophies.push({ id: 'pro', label: '交付机器', desc: '累计交付满 30 单', color: '#9b5de5', icon: 'bolt' })
  if (done >= 5 && failed === 0) trophies.push({ id: 'clean', label: '零失误纪录', desc: '完成 5 单以上且零失败', color: '#e9a23b', icon: 'shield' })
  if (c.isManager && done >= 3) trophies.push({ id: 'lead', label: '运筹帷幄', desc: '作为主管带队交付 3 单以上', color: '#e06d53', icon: 'users' })
  return {
    level: cur.level, title: cur.title, color: cur.color,
    nextTitle: next ? next.title : null, nextAt: next ? next.min : null, prevMin: cur.min,
    trophies: trophies.slice(0, 5),
  }
}

export function normalizeDailyTime(v: unknown): string {
  const m = String(v || '').trim().match(/^(\d{1,2}):(\d{2})$/)
  if (!m) return '09:00'
  const h = clampInt(m[1], 0, 23, 9)
  const min = clampInt(m[2], 0, 59, 0)
  return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`
}

export function computeRoutineNextRun(r: Cfg, fromMs: number): number {
  if (r.scheduleType === 'daily') {
    const t = normalizeDailyTime(r.dailyTime)
    const [h, m] = t.split(':').map(Number)
    const d = new Date(fromMs)
    d.setSeconds(0, 0)
    d.setHours(h!, m!, 0, 0)
    if (d.getTime() <= fromMs) d.setDate(d.getDate() + 1)
    return d.getTime()
  }
  const minutes = clampInt(r.intervalMinutes, 1, 1440, 30)
  return fromMs + minutes * 60_000
}

export function sanitizeRoutineInput(body: Cfg, charMap: Map<string, Cfg>, prev: Cfg | null = null): Cfg {
  const p = prev || {}
  const prompt = String(body.prompt ?? p.prompt ?? '').trim().slice(0, 6000)
  if (!prompt) throw new Error('请填写排班要自动执行的任务指令')
  const modeRaw = String(body.mode ?? p.mode ?? 'direct')
  const mode = ['direct', 'manager', 'broadcast', 'auto'].includes(modeRaw) ? modeRaw : 'direct'
  let ids: string[] = Array.isArray(body.targetIds) ? body.targetIds.map(String) : (Array.isArray(p.targetIds) ? p.targetIds.map(String) : [])
  ids = [...new Set(ids)].filter((id) => charMap.has(id))
  if (mode === 'direct' && !ids.length) throw new Error('定向排班请至少选择 1 位执行成员')
  if (mode === 'direct') ids = ids.slice(0, 1)
  const scheduleType = String(body.scheduleType ?? p.scheduleType ?? 'interval') === 'daily' ? 'daily' : 'interval'
  const name = String(body.name ?? p.name ?? '').trim().slice(0, 60) || prompt.replace(/\s+/g, ' ').slice(0, 24)
  const enabled = body.enabled !== undefined ? !!body.enabled : (prev ? !!p.enabled : true)
  const intervalMinutes = clampInt(body.intervalMinutes ?? p.intervalMinutes, 1, 1440, 30)
  const dailyTime = normalizeDailyTime(body.dailyTime ?? p.dailyTime ?? '09:00')
  const scheduleChanged = !prev || p.scheduleType !== scheduleType || Number(p.intervalMinutes) !== intervalMinutes || normalizeDailyTime(p.dailyTime) !== dailyTime
  const justEnabled = enabled && (!prev || !p.enabled)
  const nextBase = scheduleChanged || justEnabled || !p.nextRunAt ? Date.now() : Number(p.nextRunAt)
  return {
    id: p.id || `rt_${Math.random().toString(36).slice(2, 10)}`,
    name, prompt, mode, targetIds: ids,
    wsId: String(body.wsId ?? p.wsId ?? '').trim().slice(0, 40),
    scheduleType, intervalMinutes, dailyTime,
    enabled,
    useWorktree: body.useWorktree !== undefined ? !!body.useWorktree : (prev ? !!p.useWorktree : false),
    confirmPlan: body.confirmPlan !== undefined ? !!body.confirmPlan : (prev ? !!p.confirmPlan : false),
    lastRunAt: p.lastRunAt || null,
    nextRunAt: computeRoutineNextRun({ scheduleType, intervalMinutes, dailyTime }, nextBase),
    runCount: Number(p.runCount || 0), successCount: Number(p.successCount || 0), failCount: Number(p.failCount || 0),
    consecutiveErrors: justEnabled ? 0 : Number(p.consecutiveErrors || 0),
    lastStatus: String(p.lastStatus || ''), lastMessage: String(p.lastMessage || '').slice(0, 400),
    lastTaskId: String(p.lastTaskId || ''), lastGroupId: String(p.lastGroupId || ''),
    activeTaskIds: Array.isArray(p.activeTaskIds) ? p.activeTaskIds : [],
    activeGroupId: String(p.activeGroupId || ''),
    createdAt: p.createdAt || Date.now(), updatedAt: Date.now(),
  }
}

const RECIPE_FIELDS = [
  'name', 'role', 'specialty', 'persona', 'speechStyle', 'catchphrase', 'avatar', 'model', 'providerId',
  'thinking', 'lockModel', 'temperature', 'contextTurns', 'contextMaxTokens', 'contextSources',
  'permission', 'capabilities', 'customTools', 'wsId', 'writeScopes', 'maxRounds', 'memoryNotes', 'social', 'department',
]

export function sanitizeRecipeList(raw: unknown, maxCount: number): Cfg[] {
  let list: unknown[] = []
  if (Array.isArray(raw)) list = raw
  else if (raw && typeof raw === 'object' && Array.isArray((raw as Cfg).characters)) list = (raw as Cfg).characters
  else if (raw && typeof raw === 'object') list = [raw]
  if (!list.length) throw new Error('配方文件为空或格式不正确')
  if (list.length > maxCount) throw new Error(`一次最多导入 ${maxCount} 位成员（空工位不足）`)
  return list.map((item, idx) => {
    if (!item || typeof item !== 'object') throw new Error(`第 ${idx + 1} 个角色配方格式无效`)
    const src = item as Cfg
    const name = String(src.name || '').trim()
    if (!name) throw new Error(`第 ${idx + 1} 个角色配方缺少名字`)
    const out: Cfg = { deskIndex: null }
    for (const k of RECIPE_FIELDS) if (src[k] !== undefined) out[k] = src[k]
    out.isManager = false
    return out
  })
}

export interface DailyBriefingInput {
  teamName: string
  now: number
  characters: Cfg[]
  tasks: Cfg[]
  groups: Cfg[]
  meetings: Cfg[]
  usageToday: { cost: number; tokens: number }
}

function escHtml(s: string): string {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function dayStart(ms: number): number {
  const d = new Date(ms)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

export function buildDailyBriefingData(input: DailyBriefingInput): Cfg {
  const start = dayStart(input.now)
  const todayTasks = input.tasks.filter((t) => Number(t.updatedAt || t.createdAt || 0) >= start)
  const doneToday = todayTasks.filter((t) => t.status === 'done')
  const failedToday = todayTasks.filter((t) => ['failed', 'stopped', 'skipped'].includes(t.status))
  const runningNow = input.tasks.filter((t) => t.status === 'running')
  const queuedNow = input.tasks.filter((t) => t.status === 'queued')
  const pendingPlan = input.groups.filter((g) => g.status === 'awaiting_plan')
  const runningGroups = input.groups.filter((g) => g.status === 'running' || g.status === 'planning')
  const doneMeetings = input.meetings.filter((m) => m.finishedAt && m.finishedAt >= start && (m.status === 'done' || m.status === 'stopped'))
  const unmergedWorktrees = input.tasks.filter((t) => t.worktree && t.worktree.hasChanges && !t.worktree.merged && !t.worktree.cleaned)
  const pendingHuman = input.characters.filter((c) => c.runtime?.pendingCard)

  const memberRows = input.characters.map((c) => {
    const mineTodayDone = todayTasks.filter((t) => t.characterId === c.id && t.status === 'done').length
    const mineTodayFail = todayTasks.filter((t) => t.characterId === c.id && ['failed', 'stopped'].includes(t.status)).length
    const ach = computeCharAchievements(c)
    return {
      id: c.id, name: c.name, role: c.role, department: c.department || defaultDepartmentFor(c),
      todayDone: mineTodayDone, todayFail: mineTodayFail, totalDone: Number(c.stats?.done || 0),
      levelTitle: ach.title, levelColor: ach.color,
      statusText: c.runtime?.activityText || (c.runtime?.taskId ? '执行中' : '待命/休整'),
    }
  })

  const highlights = doneToday.slice(0, 8).map((t) => ({
    title: t.title, owner: input.characters.find((c) => c.id === t.characterId)?.name || '成员',
    summary: String(t.report || '').replace(/\s+/g, ' ').slice(0, 140), ts: t.finishedAt || t.updatedAt,
  }))
  const issues: string[] = []
  for (const t of failedToday.slice(0, 5)) issues.push(`「${t.title}」未顺利完成：${(t.error || '已终止或跳过').slice(0, 90)}`)
  for (const c of pendingHuman) issues.push(`${c.name} 正在等你审批操作确认卡`)
  if (pendingPlan.length) issues.push(`${pendingPlan.length} 份协同单待你确认开工`)
  if (unmergedWorktrees.length) issues.push(`${unmergedWorktrees.length} 份独立工作树成果尚未合并回主工作区`)

  const suggestions: string[] = []
  if (pendingHuman.length) suggestions.push(`优先处理 ${pendingHuman.map((c) => c.name).join('、')} 等待中的权限确认，让卡点任务继续跑。`)
  if (pendingPlan.length) suggestions.push(`审阅并确认 ${pendingPlan.length} 份待开工协同单，明确负责人与写入范围后一键放行。`)
  if (unmergedWorktrees.length) suggestions.push(`到任务卡片查看 Diff，把 ${unmergedWorktrees.length} 份已完成的独立分支成果合并回主工作区。`)
  if (failedToday.length) suggestions.push(`检查今日 ${failedToday.length} 条未成功任务的报错原因，修复后用「退回返工」或「一键补跑」恢复推进。`)
  if (!suggestions.length) suggestions.push('当前团队运转顺畅、无积压卡点，可安排下一阶段目标或在会议室做一次方向复盘。')

  return {
    dateStr: new Date(input.now).toLocaleDateString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' }).replace(/\//g, '-'),
    teamName: input.teamName || '我的 AI 办公室',
    kpis: {
      doneToday: doneToday.length, failedToday: failedToday.length, runningNow: runningNow.length,
      queuedNow: queuedNow.length, meetingsDone: doneMeetings.length,
      cost: input.usageToday.cost, tokens: input.usageToday.tokens,
      totalDone: input.characters.reduce((s, c) => s + Number(c.stats?.done || 0), 0),
    },
    members: memberRows, highlights, issues, suggestions,
    meetings: doneMeetings.slice(0, 3).map((m) => ({ topic: m.topic, summary: String(m.summary || '').slice(0, 200) })),
  }
}

export function renderBriefingMarkdown(d: Cfg): string {
  const k = d.kpis
  const lines = [
    `# ${d.teamName} · 每日站报（${d.dateStr}）`,
    '',
    `> 今日完成 **${k.doneToday}** 单 · 未成功 **${k.failedToday}** 单 · 进行中 **${k.runningNow}** / 排队 **${k.queuedNow}** · 会议 **${k.meetingsDone}** 场 · Token **${Number(k.tokens).toLocaleString()}** · 今日花费 **¥${Number(k.cost).toFixed(4)}**`,
    '',
    '## 一、今日核心数字',
    `- 累计总交付：${k.totalDone} 单（全部成员历史累计）`,
    `- 今日完成：${k.doneToday} 单；失败/停止/跳过：${k.failedToday} 单`,
    `- 当前进行中：${k.runningNow} 个任务，排队待办：${k.queuedNow} 个任务`,
    `- 今日已开会议：${k.meetingsDone} 场；今日估算花费：¥${Number(k.cost).toFixed(4)}（${Number(k.tokens).toLocaleString()} tokens）`,
    '',
    '## 二、成员今日战况',
    '| 成员（部门） | 称号 | 今日表现 | 累计交付 | 当前状态 |',
    '| --- | --- | --- | --- | --- |',
    ...d.members.map((m: Cfg) => `| ${m.name}（${m.department}） | ${m.levelTitle} | 完成 ${m.todayDone} / 异常 ${m.todayFail} | ${m.totalDone} | ${m.statusText} |`),
  ]
  lines.push('', '## 三、今日交付亮点')
  if (d.highlights.length) {
    for (const h of d.highlights) lines.push(`- **${h.title}**（${h.owner}）：${h.summary || '已交付，详情见收发台'}`)
  } else lines.push('- 今天还没有完成的任务，成员正在蓄力或处理中。')

  if (d.meetings.length) {
    lines.push('', '## 四、今日会议结论摘录')
    for (const m of d.meetings) lines.push(`- **${m.topic}**：${m.summary || '纪要已归档'}`)
  }

  lines.push('', '## 五、需要你关注的事项')
  if (d.issues.length) for (const x of d.issues) lines.push(`- ⚠ ${x}`)
  else lines.push('- 暂无待审批卡点或异常任务。')

  lines.push('', '## 六、下一步行动建议')
  for (let i = 0; i < d.suggestions.length; i++) lines.push(`${i + 1}. ${d.suggestions[i]}`)
  lines.push('', '---', '*本报告由 AI 办公室根据本地真实任务与记账数据自动生成。*')
  return lines.join('\n')
}

export function renderBriefingHtml(d: Cfg): string {
  const k = d.kpis
  const memberCards = d.members.map((m: Cfg) => `
    <div class="mrow"><div class="mdot" style="background:${escHtml(m.levelColor)}"></div><b>${escHtml(m.name)}</b><span class="dept">${escHtml(m.department)}</span><span class="lv" style="color:${escHtml(m.levelColor)}">${escHtml(m.levelTitle)}</span><span class="num">今日 ${m.todayDone}</span><span class="muted">${escHtml(m.statusText)}</span></div>`).join('')
  const hlItems = d.highlights.length
    ? d.highlights.map((h: Cfg) => `<li><b>${escHtml(h.title)}</b><span class="who">${escHtml(h.owner)}</span><p>${escHtml(h.summary)}</p></li>`).join('')
    : '<li class="muted">今天暂无新完成的任务交付</li>'
  const issues = d.issues.length ? d.issues.map((x: string) => `<li>${escHtml(x)}</li>`).join('') : '<li class="ok">暂无卡点，全员运转顺畅</li>'
  const suggs = d.suggestions.map((s: string, i: number) => `<div class="sug"><span>${i + 1}</span>${escHtml(s)}</div>`).join('')
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${escHtml(d.teamName)} 每日站报</title>
<style>
*{box-sizing:border-box}body{margin:0;padding:32px 20px;font-family:"PingFang SC","Microsoft YaHei",system-ui,sans-serif;background:linear-gradient(145deg,#fbf6ee,#f3ede4);color:#2f2a26}
.wrap{max-width:880px;margin:0 auto}.hero{background:linear-gradient(135deg,#2c2734,#4a3f55);color:#fff;border-radius:24px;padding:28px 32px;position:relative;overflow:hidden;box-shadow:0 18px 40px rgba(60,40,30,.14)}
.hero:after{content:"";position:absolute;right:-40px;top:-40px;width:200px;height:200px;border-radius:50%;background:radial-gradient(circle,rgba(233,178,76,.38),transparent 70%)}
.eyebrow{font-size:12px;letter-spacing:2px;color:#e9b44c;font-weight:700}.hero h1{margin:8px 0 6px;font-size:28px}.hero p{margin:0;color:#cfc6da;font-size:13px}
.kpis{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin:18px 0}
.kpi{background:rgba(255,255,255,.92);border-radius:18px;padding:16px 18px;box-shadow:0 6px 20px rgba(80,55,30,.06)}
.kpi b{display:block;font-size:26px;color:#2f2a26}.kpi span{font-size:12px;color:#8b7d72}
.grid{display:grid;grid-template-columns:1.2fr 1fr;gap:16px}@media(max-width:700px){.grid,.kpis{grid-template-columns:1fr 1fr}}
.card{background:rgba(255,255,255,.94);border-radius:20px;padding:20px 22px;box-shadow:0 8px 24px rgba(80,55,30,.06)}
.card h2{margin:0 0 12px;font-size:16px;color:#3b2f2a}.mrow{display:flex;align-items:center;gap:8px;padding:9px 0;border-bottom:1px dashed #eee5da;font-size:13px}
.mrow:last-child{border-bottom:none}.mdot{width:8px;height:8px;border-radius:50%;flex:none}.dept{font-size:11px;color:#8b7d72}.lv{font-size:11px;font-weight:700;margin-left:auto}
.num{font-size:12px;font-weight:700;color:#3b2f2a}.muted{color:#9a8d82;font-size:11px}.mrow .muted{max-width:120px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
ul{margin:0;padding-left:18px;line-height:1.7;font-size:13px}li{margin-bottom:7px}li p{margin:3px 0 0;color:#6f6359;font-size:12px}.who{margin-left:8px;font-size:11px;color:#d48c1e;background:#fdf2dc;padding:1px 7px;border-radius:6px}
.sug{display:flex;align-items:flex-start;gap:9px;padding:9px 0;font-size:13px;line-height:1.55}.sug span{width:20px;height:20px;border-radius:7px;background:#fff1d6;color:#c9821a;font-weight:700;font-size:12px;display:inline-flex;align-items:center;justify-content:center;flex:none}
.warn li{color:#b45036}.ok{color:#3f9d5c}.foot{text-align:center;font-size:11px;color:#9a8d82;margin-top:18px}
</style></head><body><div class="wrap">
<div class="hero"><div class="eyebrow">DAILY STANDUP · ${escHtml(d.dateStr)}</div><h1>${escHtml(d.teamName)} · 每日站报</h1><p>由真实任务与记账数据汇总，一眼看懂团队今天干了什么、卡在哪里</p></div>
<div class="kpis"><div class="kpi"><b>${k.doneToday}</b><span>今日完成交付</span></div><div class="kpi"><b>${k.runningNow} / ${k.queuedNow}</b><span>进行中 / 排队中</span></div><div class="kpi"><b>${k.failedToday}</b><span>未成功任务</span></div><div class="kpi"><b>¥${Number(k.cost).toFixed(3)}</b><span>今日花费（${(Number(k.tokens) / 1000).toFixed(1)}k tok）</span></div></div>
<div class="grid"><div class="card"><h2>成员战况</h2>${memberCards}</div><div class="card"><h2>需要你关注</h2><ul class="${d.issues.length ? 'warn' : ''}">${issues}</ul><h2 style="margin-top:18px">下一步建议</h2>${suggs}</div></div>
<div class="card" style="margin-top:16px"><h2>今日交付亮点</h2><ul>${hlItems}</ul></div>
<div class="foot">AI 办公室 · 站报生成时间 ${escHtml(new Date(d.now || Date.now()).toLocaleTimeString('zh-CN'))}</div>
</div></body></html>`
}
