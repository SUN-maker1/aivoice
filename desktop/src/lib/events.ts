import { toast, syncToServer, state, upsertResumeTask, saveStore } from './state'
import { t } from './i18n'
import { refreshBtasks } from './btasks'
import { resumeStoredTasks } from './chat'

/**
 * 跨设备实时事件：连接后端的 /api/events WebSocket。
 * 服务端在任一设备的会话变化时广播 convs-changed，本端收到后立刻拉取同步——
 * 手机发一条消息，电脑端 1 秒内出现在列表里，不再等下次手动触发。
 * 断线指数退避重连；窗口隐藏时暂停重连，切回前台立即恢复。
 */

let ws: WebSocket | null = null
let retry = 0
let timer: ReturnType<typeof setTimeout> | null = null

function wsUrl() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws'
  return `${proto}://${location.host}/api/events?token=${encodeURIComponent(state.accessToken || '')}`
}

function scheduleReconnect() {
  if (timer) return
  const delay = Math.min(30000, 1000 * Math.pow(2, retry++))
  timer = setTimeout(() => {
    timer = null
    if (!document.hidden) startEvents()
  }, delay)
}

export function startEvents() {
  if (ws) return
  if (!state.accessToken) {
    scheduleReconnect() // 口令还没就绪（首次启动），稍后重试
    return
  }
  try {
    ws = new WebSocket(wsUrl())
  } catch {
    ws = null
    scheduleReconnect()
    return
  }
  ws.onopen = () => {
    retry = 0
  }
  ws.onmessage = (e) => {
    try {
      const j = JSON.parse(e.data)
      if (j?.type === 'convs-changed') {
        void syncToServer()
        if (document.hidden) toast(t('手机端有新消息'), 3000)
      } else if (j?.type === 'btask') {
        // 后台命令状态变化（启动/完成/失败）：刷新「终端」页任务列表
        void refreshBtasks()
      } else if (j?.type === 'btask_resume' && j.task_id && j.conv_id) {
        // 后台任务完成且本会话空闲时，服务端自动起了新回合并把结果喂给模型。
        // 登记这个 task 再接回它的 SSE 流，否则界面看不到自动续跑的正文。
        if (j.conv_id === state.activeId) {
          upsertResumeTask(j.conv_id, { taskId: j.task_id, cursor: 0, startedAt: Date.now(), status: 'running' })
          saveStore(true)
          void resumeStoredTasks(j.conv_id)
        }
      }
    } catch {
      /* 非 JSON 消息忽略 */
    }
  }
  ws.onclose = () => {
    ws = null
    scheduleReconnect()
  }
  ws.onerror = () => {
    try {
      ws?.close()
    } catch {
      /* 忽略 */
    }
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && !ws) {
    retry = 0
    startEvents()
  }
})
