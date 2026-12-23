import { ui, state } from './state'
import { listTasks, notifyOS } from './api'
import { t } from './i18n'

/** 后台任务列表的拉取与轻轮询：
 *  - 打开「终端」面板 / 收到服务端 btask 推送时刷新；
 *  - 有任务在跑时 2 秒轮询一次，全部结束后停；
 *  - 任务从「运行中」变「完成」且窗口不在前台时，弹 Windows 右下角原生通知。
 * 失败的请求静默（服务还没起/断了，列表保持旧数据）。 */

let timer: ReturnType<typeof setInterval> | null = null
const doneSeen = new Set<string>()
let initialized = false

function syncPoll(tasks: { done: boolean }[]) {
  const anyRunning = tasks.some((t) => !t.done)
  if (anyRunning && !timer) {
    timer = setInterval(async () => {
      try {
        const ts = await listTasks(state.activeId)
        ui.btasks = ts
        notifyFinished(ts)
        if (!ts.some((t) => !t.done) && timer) {
          clearInterval(timer)
          timer = null
        }
      } catch {
        /* 静默：下次推送/打开再试 */
      }
    }, 2000)
  } else if (!anyRunning && timer) {
    clearInterval(timer)
    timer = null
  }
}

/** 新完成的任务（此前没见过它 done）→ 不在前台就发系统通知 */
function notifyFinished(tasks: { id: string; cmd: string; done: boolean; exit: number | null }[]) {
  for (const bt of tasks) {
    if (!bt.done || doneSeen.has(bt.id)) continue
    doneSeen.add(bt.id)
    if (doneSeen.size > 60) {
      const it = doneSeen.values().next().value
      if (it !== undefined) doneSeen.delete(it)
    }
    if (!document.hasFocus()) {
      const status = bt.exit === 0 ? t('已完成') : t('失败（退出码 {code}）', { code: String(bt.exit) })
      void notifyOS(t('后台命令') + status, bt.cmd)
    }
  }
}

export async function refreshBtasks() {
  try {
    const tasks = await listTasks(state.activeId)
    const first = !initialized
    initialized = true
    ui.btasks = tasks
    // 首屏只登记已有完成任务，不弹历史通知；之后新完成的才提醒
    if (first) for (const bt of tasks) if (bt.done) doneSeen.add(bt.id)
    else notifyFinished(tasks)
    syncPoll(tasks)
  } catch {
    /* 静默 */
  }
}
