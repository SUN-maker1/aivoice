import type { OfficeGroup, OfficeMeeting, OfficeTask } from './officeTypes'

export function parseScopeText(text: string): string[] {
  const out: string[] = []
  for (const raw of String(text || '').split(/[,，、\n\s]+/)) {
    const s = raw.trim().replace(/^['"]|['"]$/g, '')
    if (s && !out.includes(s) && out.length < 10) out.push(s.slice(0, 120))
  }
  return out
}

export function formatScopeText(scopes?: string[] | null): string {
  return (Array.isArray(scopes) ? scopes : []).filter(Boolean).join(', ')
}

export function estimateMeetingCalls(participantCount: number, rounds: number): number {
  const n = Math.max(2, Math.min(6, Math.round(participantCount || 2)))
  const r = Math.max(1, Math.min(4, Math.round(rounds || 1)))
  return n * r + 1
}

export function shortCommit(hash?: string | null): string {
  const s = String(hash || '').trim()
  return s ? s.slice(0, 7) : '—'
}

export function upstreamTasksFor(task: OfficeTask | null | undefined, tasks: OfficeTask[]): OfficeTask[] {
  if (!task?.dependsOn?.length) return []
  return task.dependsOn.map((id) => tasks.find((t) => t.id === id)).filter((t): t is OfficeTask => !!t)
}

export function downstreamTasksFor(taskId: string, tasks: OfficeTask[]): OfficeTask[] {
  if (!taskId) return []
  return tasks.filter((t) => (t.dependsOn || []).includes(taskId))
}

export function groupCanRetryFailed(group: OfficeGroup | null | undefined): boolean {
  if (!group) return false
  if (!['failed', 'stopped', 'done'].includes(group.status)) return false
  if (group.status === 'done' && group.finishedAt && !(group.subtasks || []).some((t) => ['failed', 'stopped', 'skipped'].includes(t.status))) return false
  const subs = group.subtasks || []
  if (subs.length) return subs.some((t) => ['failed', 'stopped', 'skipped'].includes(t.status)) && !subs.some((t) => t.status === 'running' || t.status === 'queued')
  return group.status === 'failed' || group.status === 'stopped'
}

export function meetingSpeakersInOrder(m: OfficeMeeting): string[] {
  return m.participantIds.filter(Boolean)
}
