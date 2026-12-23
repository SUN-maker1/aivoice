// 帧代际栅栏（DisplayFrameFence，对齐官方 Skydive）：
// 模型规划动作依据的是某一次观察帧的取景（前台窗口 hwnd + 物理矩形），到本地真正执行键鼠前现场可能已经切窗/移动/缩放。
// 代际绑定由本地完成（不让模型自己填代际号）：每次观察帧记一个 fence 快照，执行坐标/盲打字/盲按键前与当前前台窗口做毫秒级 Win32 探针对账，
// 不一致即拒执行（stale_display_input）并把最新画面交回模型重看。只按「取景上下文」判失效，绝不按像素 diff 判失效（光标闪烁/视频播放不误伤）。

export interface CuFenceFrame {
  hwnd: number
  x: number
  y: number
  w: number
  h: number
}

export function fenceFromFrameMeta(meta: { ox?: number; oy?: number; scale?: number; width?: number; height?: number; hwnd?: number } | null | undefined): CuFenceFrame | null {
  if (!meta) return null
  const sc = Number(meta.scale) > 0 ? Number(meta.scale) : 1
  const w = Math.round((Number(meta.width) || 0) * sc)
  const h = Math.round((Number(meta.height) || 0) * sc)
  if (w <= 0 || h <= 0) return null
  return {
    hwnd: Number(meta.hwnd) || 0,
    x: Math.round(Number(meta.ox) || 0),
    y: Math.round(Number(meta.oy) || 0),
    w,
    h,
  }
}

export function fenceMatches(plan: CuFenceFrame, cur: CuFenceFrame, moveTol = 20, sizeTol = 20): boolean {
  if (plan.hwnd > 0 && cur.hwnd > 0 && plan.hwnd !== cur.hwnd) return false
  // 全虚拟桌面超宽取景：窗口矩形与桌面宽度不同属正常，只核对前台窗口身份（hwnd）
  if (plan.w >= 2600 || plan.h >= 2200) return true
  if (plan.hwnd === 0 && cur.hwnd === 0 && plan.w >= 2000) return true
  if (Math.abs(plan.x - cur.x) > moveTol || Math.abs(plan.y - cur.y) > moveTol) return false
  if (Math.abs(plan.w - cur.w) > sizeTol || Math.abs(plan.h - cur.h) > sizeTol) return false
  return true
}

/** 哪些已映射为 cu_desktop 的动作依赖「当前前台/旧像素位置」，需要过代际栅栏（自定位或 UIA 实时重校验的不在此列） */
export function actionNeedsFrameFence(args: Record<string, any>): boolean {
  const a = String(args?.action || '').toLowerCase()
  if (a === 'drag') return true
  if (a === 'scroll') return args?.x !== undefined && args?.y !== undefined
  if (a === 'click' || a === 'double_click' || a === 'right_click') return !args?.target
  if (a === 'type' || a === 'human_type') return !args?.target
  if (a === 'key' || a === 'hold_key') return true
  if (a === 'batch') {
    const steps = Array.isArray(args?.steps) ? args.steps : []
    return steps.some((s) => actionNeedsFrameFence(s as Record<string, any>))
  }
  return false
}

/** 毫秒级前台窗口探针（daemon 内纯 Win32 GetForegroundWindow，不抓屏不走 UIA）；探针异常返回 null 交调用方 fail-open */
export async function readLiveForegroundFence(timeoutMs = 220): Promise<CuFenceFrame | null> {
  try {
    const mod = await import('./computerUse.js')
    const p = mod.callCuDaemonRaw({ action: 'fg_info' }, { noSpawn: true, timeoutMs: Math.min(250, Math.max(80, timeoutMs)) })
    const timer = new Promise<null>((resolve) => {
      const t = setTimeout(() => resolve(null), timeoutMs)
      t.unref?.()
    })
    const r = await Promise.race([p, timer])
    if (!r?.ok) return null
    const hwnd = Number(r.hwnd) || 0
    const x = Number(r.x) || 0
    const y = Number(r.y) || 0
    const w = Number(r.w) || 0
    const h = Number(r.h) || 0
    if (!hwnd && (!w || !h)) return null
    return { hwnd, x, y, w, h }
  } catch {
    return null
  }
}
