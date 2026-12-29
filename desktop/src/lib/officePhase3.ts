import type { OfficeCharacter, OfficeRoutine } from './officeTypes'

export const OFFICE_DEPT_PRESETS = ['管理部', '研发部', '设计部', '数据调研部', '质量部']

export function deptNameOf(c: OfficeCharacter): string {
  return c.department || OFFICE_DEPT_PRESETS[1]!
}

export function departmentOptions(characters: OfficeCharacter[]): string[] {
  const out: string[] = []
  for (const d of OFFICE_DEPT_PRESETS) if (!out.includes(d)) out.push(d)
  for (const c of characters) {
    const d = deptNameOf(c)
    if (d && !out.includes(d)) out.push(d)
  }
  return out
}

export function formatCountdown(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return `${s} 秒后`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m} 分 ${s % 60} 秒后`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h} 小时 ${m % 60} 分后`
  const d = Math.floor(h / 24)
  return `${d} 天 ${h % 24} 小时后`
}

export function routineScheduleLabel(r: OfficeRoutine): string {
  return r.scheduleType === 'daily' ? `每天 ${r.dailyTime || '09:00'}` : `每 ${r.intervalMinutes || 30} 分钟`
}

export function routineModeLabel(mode: string): string {
  return ({ direct: '定向指派', manager: '主管协同', broadcast: '同文广播', auto: '自动分流' } as Record<string, string>)[mode] || mode
}

export function routineStatusMeta(r: OfficeRoutine): { label: string; color: string } {
  if (!r.enabled && ['circuit_paused', 'quota_paused'].includes(r.lastStatus)) {
    return r.lastStatus === 'quota_paused'
      ? { label: '欠费保护暂停', color: '#e76f51' }
      : { label: '连错熔断暂停', color: '#e76f51' }
  }
  if (r.lastStatus === 'running') return { label: '正在执行', color: '#5b8def' }
  if (r.lastStatus === 'awaiting_plan') return { label: '待确认开工', color: '#e09f3e' }
  if (!r.enabled) return { label: '已停用', color: '#8d99ae' }
  switch (r.lastStatus) {
    case 'done': return { label: '上次正常完成', color: '#4db6a3' }
    case 'failed': return { label: `上次未成功${r.consecutiveErrors ? ` (${r.consecutiveErrors}/3)` : ''}`, color: '#e76f51' }
    case 'stopped': return { label: '上次已停止', color: '#8d99ae' }
    default: return { label: '待命 · 按计划自动跑', color: '#9b72cf' }
  }
}

const RECIPE_KEYS = [
  'name', 'role', 'specialty', 'persona', 'speechStyle', 'catchphrase', 'avatar', 'model', 'providerId',
  'thinking', 'lockModel', 'temperature', 'contextTurns', 'contextMaxTokens', 'contextSources',
  'permission', 'capabilities', 'customTools', 'writeScopes', 'maxRounds', 'memoryNotes', 'social', 'department',
]

function stripChar(c: OfficeCharacter): Record<string, any> {
  const src = c as unknown as Record<string, any>
  const out: Record<string, any> = {}
  for (const k of RECIPE_KEYS) if (src[k] !== undefined) out[k] = JSON.parse(JSON.stringify(src[k]))
  return out
}

export function buildCharacterRecipe(c: OfficeCharacter): Record<string, any> {
  return { format: 'aivoice-office-recipe', version: 1, kind: 'character', exportedAt: Date.now(), characters: [stripChar(c)] }
}

export function buildTeamRecipe(characters: OfficeCharacter[], teamName = '我的 AI 办公室'): Record<string, any> {
  return { format: 'aivoice-office-recipe', version: 1, kind: 'team', teamName, exportedAt: Date.now(), characters: characters.map(stripChar) }
}

export function safeRecipeFilename(base: string): string {
  const clean = String(base || '角色').replace(/[\\/:*?"<>|\s]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || '角色'
  return `${clean}-配方.json`
}

export function fallbackAchievements(c: OfficeCharacter): NonNullable<OfficeCharacter['achievements']> {
  if (c.achievements) return c.achievements
  const done = Number(c.stats?.done || 0)
  if (done >= 40) return { level: 4, title: '首席合伙人', color: '#e9a23b', nextTitle: null, nextAt: null, prevMin: 40, trophies: [] }
  if (done >= 15) return { level: 3, title: '资深专家', color: '#9b5de5', nextTitle: '首席合伙人', nextAt: 40, prevMin: 15, trophies: [] }
  if (done >= 5) return { level: 2, title: '团队骨干', color: '#4db6a3', nextTitle: '资深专家', nextAt: 15, prevMin: 5, trophies: [] }
  if (done >= 1) return { level: 1, title: '初级伙伴', color: '#5b8def', nextTitle: '团队骨干', nextAt: 5, prevMin: 1, trophies: [] }
  return { level: 0, title: '见习同事', color: '#8d99ae', nextTitle: '初级伙伴', nextAt: 1, prevMin: 0, trophies: [] }
}
