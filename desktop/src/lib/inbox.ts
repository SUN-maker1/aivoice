// 收件箱条目的唯一计算口径：InboxSheet（列表展示）与 Sidebar（角标计数）共用，
// 避免两边各算一份导致「角标有数字、打开是空的」（典型：条目被Dismiss 后列表滤掉、角标还在计）。
import { ref } from 'vue'
import { t } from './i18n'
import { state, liveFor } from './state'
import { artifacts, kindLabel } from './artifacts'
import type { AgentRow } from './api'

export type InboxGroup = 'approval' | 'running' | 'done' | 'failed' | 'artifact'

export interface InboxItem {
  id: string
  group: InboxGroup
  icon: string
  title: string
  detail: string
  ts: number
  convId?: string
  /** 所属工作区：id + 显示名（从会话反查，无工作区的对话归到「普通对话」） */
  wsId?: string
  wsName?: string
  action?: { label: string; kind: 'agent-retry' | 'confirm-ok' | 'confirm-no' | 'choice' | 'go-conv' | 'open-artifact' | 'open-agents' | 'resume'; id?: string }
}

/** 给条目补上工作区归属 */
export function inboxWithWs<T extends { convId?: string }>(item: T): T & { wsId: string; wsName: string } {
  const c = item.convId ? state.convs.find((x) => x.id === item.convId) : null
  const w = c?.ws ? state.workspaces.find((x) => x.id === c.ws) : null
  return { ...item, wsId: c?.ws || '', wsName: w?.name || (c?.wsName || '') }
}

/* 已读/不再显示的条目（子代理完成、失败提醒等）：本地持久化，删了就不再冒出来。
   放共享模块是因为 Sidebar 角标也要按同一份过滤，否则Dismiss 后角标永远清不掉。 */
const DISMISS_LS = 'aivoice.inbox.dismissed'
export const inboxDismissed = ref<Set<string>>(new Set(JSON.parse(localStorage.getItem(DISMISS_LS) || '[]') as string[]))
export function persistInboxDismissed() {
  try { localStorage.setItem(DISMISS_LS, JSON.stringify([...inboxDismissed.value].slice(-300))) } catch { /* 存不下就算了 */ }
}

function convTitle(id: string): string {
  return state.convs.find((c) => c.id === id)?.title || t('已删除的对话')
}

/** 收件箱全量条目（未过滤 dismissed）；agents 由调用方轮询传入 */
export function inboxItems(agents: AgentRow[]): InboxItem[] {
  const out: InboxItem[] = []
  // 待审批：写文件确认卡 / 方案选择卡（最高优先级）
  if (state.pendingConfirm) {
    const c = state.pendingConfirm as any
    out.push({
      id: 'confirm-' + (c.id || ''), group: 'approval', icon: 'shield',
      title: t('等你批准写入'), detail: c.title || c.path || c.note || t('AI 想改动工作区文件'),
      ts: Date.now(), convId: c.conv_id || state.activeId,
      action: { label: t('批准'), kind: 'confirm-ok', id: c.id },
    })
    out.push({
      id: 'confirm-no-' + (c.id || ''), group: 'approval', icon: 'close',
      title: t('拒绝这次写入'), detail: t('不批准，AI 会按你的意思改方案'),
      ts: Date.now() - 1, convId: state.activeId,
      action: { label: t('拒绝'), kind: 'confirm-no', id: c.id },
    })
  }
  if (state.pendingChoice) {
    const ch = state.pendingChoice as any
    out.push({
      id: 'choice-' + (ch.id || ''), group: 'approval', icon: 'layers',
      title: t('等你选方案'), detail: ch.question || ch.title || t('AI 给了几个选项让你拍板'),
      ts: Date.now(), convId: state.activeId,
      action: { label: t('去选择'), kind: 'choice', id: ch.id },
    })
  }
  // 后台 Agent：跑着 / 完成 / 失败
  for (const a of agents) {
    if (a.status === 'running') {
      out.push({
        id: 'ag-' + a.id, group: 'running', icon: 'brain', title: `${t('子代理处理中')} · ${a.role || 'agent'}`,
        detail: a.task || '', ts: a.ts || Date.now(), convId: a.conv_id,
        action: { label: t('看详情'), kind: 'open-agents', id: a.id },
      })
    } else if (a.status === 'error' || a.status === 'failed') {
      out.push({
        id: 'ag-' + a.id, group: 'failed', icon: 'bug', title: `${t('子代理失败')} · ${a.role || 'agent'}`,
        detail: a.error || a.task || '', ts: a.ts || Date.now(), convId: a.conv_id,
        action: { label: t('重试'), kind: 'agent-retry', id: a.id },
      })
    } else if (a.status === 'done' || a.status === 'complete') {
      out.push({
        id: 'ag-' + a.id, group: 'done', icon: 'check', title: `${t('子代理完成')} · ${a.role || 'agent'}`,
        detail: a.task || '', ts: a.ts || Date.now(), convId: a.conv_id,
        action: { label: t('看汇报'), kind: 'open-agents', id: a.id },
      })
    }
  }
  // 进行中的主对话
  for (const id of state.streamingConvIds) {
    if (liveFor(id).active || state.streamingConvIds.includes(id)) {
      out.push({
        id: 'run-' + id, group: 'running', icon: 'bolt', title: t('任务进行中'),
        detail: convTitle(id), ts: Date.now(), convId: id,
        action: { label: t('打开'), kind: 'go-conv' },
      })
    }
  }
  // 断线保存的主对话任务：可跨会话恢复，过期任务引导回原对话重试。
  for (const c of state.convs) {
    for (const task of c.resumeTasks || []) {
      if (state.streamingConvIds.includes(c.id)) continue
      const expired = task.status === 'expired' || task.status === 'failed'
      out.push({
        id: 'resume-' + c.id + '-' + task.taskId,
        group: expired ? 'failed' : 'running',
        icon: expired ? 'bug' : 'bolt',
        title: expired ? t('任务已过期') : t('任务等待恢复'),
        detail: expired ? (task.error || t('服务端任务已结束，请打开对话重试')) : t('连接中断，内容已保存在本地，可继续接回'),
        ts: task.startedAt || Date.now(),
        convId: c.id,
        action: expired
          ? { label: t('打开'), kind: 'go-conv' }
          : { label: t('继续'), kind: 'resume', id: task.taskId },
      })
    }
  }
  // 最近结束的任务（失败 / 停止）
  for (const j of state.recentJobs.slice(0, 6)) {
    if (j.status === 'error' || j.status === 'stopped') {
      out.push({
        id: 'job-' + j.convId + '-' + j.ts, group: 'failed', icon: 'bug',
        title: j.status === 'error' ? t('任务失败') : t('任务已停止'), detail: j.note || j.title || convTitle(j.convId), ts: j.ts, convId: j.convId, action: { label: t('打开'), kind: 'go-conv' },
      })
    }
  }
  // 最近的产物
  for (const a of artifacts.slice(0, 4)) {
    out.push({
      id: 'af-' + a.id, group: 'artifact', icon: 'layers', title: `${t('新产物')} · ${kindLabel(a.kind)}`,
      detail: a.title, ts: a.ts, convId: a.convId, action: { label: t('查看'), kind: 'open-artifact', id: a.id },
    })
  }
  const order: Record<InboxGroup, number> = { approval: 0, running: 1, failed: 2, done: 3, artifact: 4 }
  return out
    .filter((it) => !inboxDismissed.value.has(it.id))
    .map(inboxWithWs)
    .sort((a, b) => order[a.group] - order[b.group] || b.ts - a.ts)
}

/** 角标口径 = 过滤 dismissed 后的可见条目数（与待办列表完全一致） */
export function inboxVisibleCount(agents: AgentRow[]): number {
  return inboxItems(agents).length
}
