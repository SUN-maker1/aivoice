import { apiHeaders } from './api'
import type {
  ContextPreviewData, OfficeCharacter, OfficeGroup, OfficeMeeting, OfficeMeta, OfficeBlackboardEntry, OfficeResultItem, OfficeRoutine, OfficeSettings, OfficeState, OfficeTask, OfficeWorktreeInfo, PlanDraftItem,
} from './officeTypes'

async function req<T = any>(url: string, method = 'GET', body?: unknown, timeoutMs = 30_000): Promise<T> {
  const ctrl = new AbortController()
  const timer = window.setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(url, {
      method,
      cache: 'no-store',
      headers: apiHeaders(body !== undefined ? { 'Content-Type': 'application/json' } : undefined),
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok || data?.ok === false) throw new Error(data?.error || `请求失败（${res.status}）`)
    return data as T
  } catch (e: any) {
    if (e?.name === 'AbortError') throw new Error('请求后端超时，请确认后端服务已启动或稍后重试')
    throw e
  } finally {
    window.clearTimeout(timer)
  }
}

export const fetchOfficeState = () => req<OfficeState>('/api/office/state', 'GET', undefined, 12_000)
export const fetchOfficeMeta = () => req<OfficeMeta>('/api/office/meta')
export const fetchOfficeTaskResult = (taskId: string) =>
  req<{ ok: boolean; taskId: string; title: string; status: string; report: string; runLogs: Array<{ cmd: string; output: string; exit?: number | null; ts: number }>; wsId: string; items: OfficeResultItem[] }>(`/api/office/tasks/${encodeURIComponent(taskId)}/result`)
export const fetchOfficeTaskResultContent = (taskId: string, key: string) =>
  req<{ ok: boolean; name: string; kind: string; content: string; path: string; wsId?: string; relPath?: string; taskTitle?: string }>(`/api/office/tasks/${encodeURIComponent(taskId)}/result-content?key=${encodeURIComponent(key)}`)
export const revealOfficePath = (wsId: string, path = '') => req<{ ok: boolean }>('/api/ws/reveal', 'POST', { ws_id: wsId, path })
export const fetchOfficeTask = async (id: string) => (await req<{ task: OfficeTask }>(`/api/office/tasks/${encodeURIComponent(id)}`)).task
export const fetchOfficeGroup = async (id: string) => (await req<{ group: OfficeGroup }>(`/api/office/groups/${encodeURIComponent(id)}`)).group
export const fetchCharacterMessages = async (id: string) =>
  (await req<{ messages: Array<{ id: string; role: string; content: string; ts: number; taskId?: string }> }>(`/api/office/characters/${encodeURIComponent(id)}/messages`)).messages

export const createOfficeCharacter = async (payload: Partial<OfficeCharacter>) =>
  (await req<{ character: OfficeCharacter }>('/api/office/characters', 'POST', payload)).character
export const createOfficeFromTemplate = async (key: string) =>
  (await req<{ character: OfficeCharacter }>('/api/office/characters/template', 'POST', { key })).character
export const updateOfficeCharacter = async (id: string, payload: Partial<OfficeCharacter>) =>
  (await req<{ character: OfficeCharacter }>(`/api/office/characters/${encodeURIComponent(id)}`, 'PUT', payload)).character
export const deleteOfficeCharacter = (id: string) => req(`/api/office/characters/${encodeURIComponent(id)}`, 'DELETE')
export const addOfficeMemory = async (id: string, text: string) =>
  (await req<{ character: OfficeCharacter }>(`/api/office/characters/${encodeURIComponent(id)}/memories`, 'POST', { text })).character
export const removeOfficeMemory = async (id: string, noteId: string) => {
  await req(`/api/office/characters/${encodeURIComponent(id)}/memories/${encodeURIComponent(noteId)}`, 'DELETE')
}
export const clearOfficeHistory = (id: string) => req(`/api/office/characters/${encodeURIComponent(id)}/clear-history`, 'POST', {})

export const updateOfficeSettings = async (payload: Partial<OfficeSettings>) =>
  (await req<{ settings: OfficeSettings }>('/api/office/settings', 'POST', payload)).settings

export const previewOfficeDispatch = (payload: { prompt: string; mode: string; targetIds: string[]; wsId?: string }) =>
  req<{
    ok: boolean; mode: string; label: string; managerId: string; targetIds: string[]
    candidates: Array<{ id: string; name: string; role: string; model: string }>
    contextPreview: ContextPreviewData | null; error?: string
  }>('/api/office/dispatch/preview', 'POST', payload, 8000)

export const officeDispatch = (payload: { prompt: string; mode: string; targetIds: string[]; wsId?: string; confirmPlan?: boolean; useWorktree?: boolean; writeScopes?: string[] }) =>
  req<{ ok: boolean; mode: string; taskId?: string; taskIds?: string[]; groupId?: string }>('/api/office/dispatch', 'POST', payload)

export const officeContextPreview = (payload: { characterId: string; prompt: string; extraBrief?: string; wsId?: string }) =>
  req<ContextPreviewData>('/api/office/context-preview', 'POST', payload)

export const officeUpdateGroupPlan = async (id: string, payload: { summary?: string; items: PlanDraftItem[] }) =>
  (await req<{ group: OfficeGroup }>(`/api/office/groups/${encodeURIComponent(id)}/plan`, 'POST', payload)).group
export const officeStartGroup = async (id: string) => (await req<{ group: OfficeGroup }>(`/api/office/groups/${encodeURIComponent(id)}/start`, 'POST', {})).group
export const officeReplanGroup = async (id: string, hint = '') => (await req<{ group: OfficeGroup }>(`/api/office/groups/${encodeURIComponent(id)}/replan`, 'POST', { hint })).group
export const officeCancelGroup = async (id: string) => (await req<{ group: OfficeGroup }>(`/api/office/groups/${encodeURIComponent(id)}/cancel`, 'POST', {})).group
export const officeRetryGroupFailed = async (id: string) => (await req<{ group: OfficeGroup }>(`/api/office/groups/${encodeURIComponent(id)}/retry-failed`, 'POST', {})).group

export const officeHandoffTask = async (id: string, toCharacterId: string, note = '') =>
  (await req<{ task: OfficeTask }>(`/api/office/tasks/${encodeURIComponent(id)}/handoff`, 'POST', { toCharacterId, note })).task

async function softPost<T extends { ok: boolean; error?: string; needsConfirm?: boolean; worktree?: OfficeWorktreeInfo }>(url: string, body: unknown): Promise<T> {
  const res = await fetch(url, {
    method: 'POST',
    cache: 'no-store',
    headers: apiHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(body),
  })
  return await res.json().catch(() => ({ ok: false, error: `请求失败（${res.status}）` })) as T
}

export const officeMergeWorktree = (taskId: string) =>
  softPost('/api/office/worktrees/merge', { taskId })
export const officeCleanupWorktree = (taskId: string, force = false) =>
  softPost('/api/office/worktrees/cleanup', { taskId, force })
export const officeFetchWorktreeDiff = (taskId: string) =>
  req<{ ok: boolean; diff: string; error?: string }>(`/api/office/worktrees/diff?taskId=${encodeURIComponent(taskId)}`)

export const officeCreateMeeting = async (payload: { topic: string; hostId: string; participantIds: string[]; rounds: number }) =>
  (await req<{ meeting: OfficeMeeting }>('/api/office/meetings', 'POST', payload)).meeting
export const officeFetchMeeting = async (id: string) =>
  (await req<{ meeting: OfficeMeeting }>(`/api/office/meetings/${encodeURIComponent(id)}`)).meeting
export const officeCancelMeeting = async (id: string) =>
  (await req<{ meeting: OfficeMeeting }>(`/api/office/meetings/${encodeURIComponent(id)}/cancel`, 'POST', {})).meeting
export const officeMeetingToTasks = async (id: string, mode: 'draft' | 'replan' = 'draft') =>
  req<{ ok: boolean; existed?: boolean; mode?: string; group: OfficeGroup }>(`/api/office/meetings/${encodeURIComponent(id)}/to-tasks`, 'POST', { mode })

export const createOfficeRoutine = async (payload: Partial<OfficeRoutine>) =>
  (await req<{ routine: OfficeRoutine }>('/api/office/routines', 'POST', payload)).routine
export const updateOfficeRoutine = async (id: string, payload: Partial<OfficeRoutine>) =>
  (await req<{ routine: OfficeRoutine }>(`/api/office/routines/${encodeURIComponent(id)}`, 'PUT', payload)).routine
export const deleteOfficeRoutine = (id: string) =>
  req(`/api/office/routines/${encodeURIComponent(id)}`, 'DELETE')
export const runOfficeRoutineNow = async (id: string) =>
  (await req<{ routine: OfficeRoutine }>(`/api/office/routines/${encodeURIComponent(id)}/run`, 'POST', {})).routine

export const officeReviewTask = async (id: string, payload: { approved: boolean; feedback?: string }) =>
  (await req<{ task: OfficeTask }>(`/api/office/tasks/${encodeURIComponent(id)}/review`, 'POST', payload)).task
export const officeReviewGroup = async (id: string, payload: { approved: boolean; feedback?: string; taskIds?: string[] }) =>
  (await req<{ group: OfficeGroup }>(`/api/office/groups/${encodeURIComponent(id)}/review`, 'POST', payload)).group

export const officeImportCharacters = async (payload: unknown) =>
  (await req<{ characters: OfficeCharacter[] }>('/api/office/characters/import', 'POST', { payload })).characters
export const officePostBlackboard = async (payload: { text: string; kind?: string; pinned?: boolean }) =>
  (await req<{ entry: OfficeBlackboardEntry & { deliveredTo?: number } }>('/api/office/blackboard', 'POST', payload)).entry
export const officePinBlackboard = async (id: string, pinned: boolean) =>
  (await req<{ entry: OfficeBlackboardEntry }>(`/api/office/blackboard/${encodeURIComponent(id)}`, 'PUT', { pinned })).entry
export const officeDeleteBlackboard = (id: string) =>
  req(`/api/office/blackboard/${encodeURIComponent(id)}`, 'DELETE')
export const officeUpdateGroupReviewConfig = async (id: string, payload: { autoReview?: boolean; reviewerId?: string; maxReviewRounds?: number }) =>
  (await req<{ group: OfficeGroup }>(`/api/office/groups/${encodeURIComponent(id)}/review-config`, 'POST', payload)).group
export const officeApplyTeamPreset = (key: string) =>
  req<{ ok: boolean; preset: { key: string; name: string }; created: string[]; reused: string[]; skipped: string[]; totalCharacters: number }>('/api/office/team-presets/apply', 'POST', { key })

export const officeGenerateBriefing = (payload: { polish?: boolean; characterId?: string }) =>
  req<{
    ok: boolean; taskId: string; htmlIndex: number; report: string; polished: boolean
    deliverables: OfficeTask['deliverables']; briefing: Record<string, any>
  }>('/api/office/briefing', 'POST', payload)

export const officeCancelTask = (id: string) => req(`/api/office/tasks/${encodeURIComponent(id)}/cancel`, 'POST', {})
export const officeDeleteTask = (id: string) => req(`/api/office/tasks/${encodeURIComponent(id)}`, 'DELETE')
export const officeClearTasks = (mode: 'done' | 'finished' = 'finished') =>
  req<{ ok: boolean; removed: number }>('/api/office/tasks/clear', 'POST', { mode })
export const officeRetryTask = (id: string) => req(`/api/office/tasks/${encodeURIComponent(id)}/retry`, 'POST', {})
export const officeInjectTask = (id: string, text: string) =>
  req<{ ok: boolean; injected?: boolean; appended?: boolean; error?: string }>(`/api/office/tasks/${encodeURIComponent(id)}/inject`, 'POST', { text })
export const officeStopAll = () => req<{ ok: boolean; stopped: number }>('/api/office/stop-all', 'POST', {})
export const officeAckCard = (taskId: string, cardId: string) => req('/api/office/ack-card', 'POST', { taskId, cardId })

export const answerOfficeConfirm = (id: string, ok: boolean, session = false) =>
  req('/api/tool_confirm', 'POST', { id, ok, session })
export const answerOfficeChoice = (id: string, optionId: string, custom = '') =>
  req('/api/answer-choice', 'POST', { id, option_id: optionId, custom })

export const fetchDeliverableContent = (taskId: string, index: number) =>
  req<{ ok: boolean; name: string; kind: string; content: string; path: string; taskTitle: string }>(`/api/office/deliverables/${encodeURIComponent(taskId)}?index=${index}`)

export function connectOfficeEvents(handlers: { onEvent: (ev: any) => void; onStatus?: (online: boolean) => void }): () => void {
  let stopped = false
  let outerAbort: AbortController | null = null
  let retryMs = 1000

  const loop = async () => {
    while (!stopped) {
      outerAbort = new AbortController()
      let lastActivity = Date.now()
      const watchdog = window.setInterval(() => {
        if (Date.now() - lastActivity > 45_000) outerAbort?.abort()
      }, 10_000)
      try {
        const res = await fetch('/api/office/events', { headers: apiHeaders(), cache: 'no-store', signal: outerAbort.signal })
        if (!res.ok || !res.body) throw new Error(`SSE ${res.status}`)
        handlers.onStatus?.(true)
        retryMs = 1000
        const reader = res.body.getReader()
        const decoder = new TextDecoder()
        let buf = ''
        while (!stopped) {
          const { value, done } = await reader.read()
          if (done) break
          lastActivity = Date.now()
          buf += decoder.decode(value, { stream: true })
          const frames = buf.split(/\r?\n\r?\n/)
          buf = frames.pop() || ''
          for (const frame of frames) {
            for (const line of frame.split(/\r?\n/)) {
              if (!line.startsWith('data:')) continue
              try {
                const ev = JSON.parse(line.slice(5).trim())
                handlers.onEvent(ev)
              } catch { /* 忽略非 JSON 行 */ }
            }
          }
        }
      } catch { /* 断线走重连 */ } finally {
        window.clearInterval(watchdog)
      }
      if (stopped) break
      handlers.onStatus?.(false)
      await new Promise((r) => window.setTimeout(r, retryMs))
      retryMs = Math.min(8000, retryMs * 1.6)
    }
  }
  void loop()
  return () => {
    stopped = true
    try { outerAbort?.abort() } catch { /* ignore */ }
  }
}
