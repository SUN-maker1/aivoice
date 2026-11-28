import { reactive } from 'vue'
import { listPairRequests, approvePairReq, denyPairReq, type PairReq } from './api'
import { ui, toast } from './state'
import { shell } from './shell'

/**
 * 全局配对请求监视：手机扫码登记后，不管用户停在哪个界面，
 * 电脑端都弹「允许连接」确认窗（AutoClaw 式），不再要求用户停在「手机连接」面板里轮询。
 *
 * 请求在服务端有 5 分钟 TTL；这里第一次见到某 req_id 时记下截止时刻，
 * 到点自动从队列移除（弹窗随之消失，与 AutoClaw「9:56 后自动关闭」一致）。
 * 用户正在看「手机连接」面板（PairSheet / 右面板手机页）时不弹窗——面板里已有内联确认卡。
 */

export type WatchedReq = PairReq & { deadline: number }

const POLL_MS = 3000

export const pairWatch = reactive({
  /** 当前待确认请求（按到达先后排）；弹窗一次展示一个，处理完自动展示下一个 */
  pending: [] as WatchedReq[],
  busy: false,
})

/** 用户已在配对面板里看过内联确认卡时，不再重复弹窗 */
export function pairPanelVisible(): boolean {
  return ui.pair || shell.page === 'remote' || (shell.panel && shell.tab === 'phone')
}

let timer: ReturnType<typeof setInterval> | null = null
let lastSeenReqAt = 0

async function poll() {
  const reqs = await listPairRequests()
  const now = Date.now()
  if (reqs.length) lastSeenReqAt = now
  // 网络抖动（拉取失败返回空数组）时不清空队列：8 秒内见过请求就先保留，等下一轮
  if (!reqs.length && pairWatch.pending.length && now - lastSeenReqAt < 8000) return
  // 保留服务端还在 pending 的请求；新请求记截止时刻，过期/已处理的移除
  const keep = new Map(pairWatch.pending.map((r) => [r.req_id, r]))
  const next: WatchedReq[] = []
  for (const r of reqs) {
    const old = keep.get(r.req_id)
    next.push(old ? { ...r, deadline: old.deadline } : { ...r, deadline: now + r.expires_in * 1000 })
  }
  pairWatch.pending = next.filter((r) => r.deadline > now)
}

function ensureTimer() {
  if (timer) return
  timer = setInterval(() => void poll(), POLL_MS)
}

/** App 挂载后调用一次；全程常驻 */
export function startPairWatch() {
  ensureTimer()
  void poll()
}

export function refreshPairWatch() {
  void poll()
}

export async function approveWatched(req: WatchedReq): Promise<boolean> {
  pairWatch.busy = true
  try {
    const ok = await approvePairReq(req.req_id)
    pairWatch.pending = pairWatch.pending.filter((r) => r.req_id !== req.req_id)
    if (ok) toast('已允许 ' + req.name + ' 连接', 2600)
    else toast('操作失败，请求可能已超时', 3200)
    return ok
  } finally {
    pairWatch.busy = false
  }
}

export async function denyWatched(req: WatchedReq): Promise<boolean> {
  pairWatch.busy = true
  try {
    const ok = await denyPairReq(req.req_id)
    pairWatch.pending = pairWatch.pending.filter((r) => r.req_id !== req.req_id)
    return ok
  } finally {
    pairWatch.busy = false
  }
}

/** 面板内联卡处理完的请求，从这里也同步移除，防止面板关闭后弹窗闪现已处理的旧请求 */
export function dropWatched(reqId: string) {
  pairWatch.pending = pairWatch.pending.filter((r) => r.req_id !== reqId)
}
