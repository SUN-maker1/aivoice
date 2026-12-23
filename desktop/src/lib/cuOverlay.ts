/** Computer Use 直播画面的坐标换算（纯函数，供面板与单测使用） */

export type CuMarkerPoint = {
  kind: string
  x: number
  y: number
  to_x?: number
  to_y?: number
}

/** 屏幕物理坐标 → 画面百分比坐标（0~100，自动夹取防止越界画出框外） */
export function toPercent(x: number, y: number, w: number, h: number): { left: string; top: string } {
  const px = w > 0 ? Math.min(100, Math.max(0, (x / w) * 100)) : 0
  const py = h > 0 ? Math.min(100, Math.max(0, (y / h) * 100)) : 0
  return { left: `${px.toFixed(2)}%`, top: `${py.toFixed(2)}%` }
}

/** 拖拽轨迹线几何：起点、长度、旋转角（用于 CSS 画带箭头的虚线） */
export function dragLineGeometry(p: CuMarkerPoint, w: number, h: number): { left: string; top: string; width: string; angleDeg: number } | null {
  if (p.kind !== 'drag' || p.to_x == null || p.to_y == null || w <= 0 || h <= 0) return null
  const dx = ((p.to_x - p.x) / w) * 100
  const dy = ((p.to_y - p.y) / h) * 100
  return {
    left: `${Math.min(100, Math.max(0, (p.x / w) * 100)).toFixed(2)}%`,
    top: `${Math.min(100, Math.max(0, (p.y / h) * 100)).toFixed(2)}%`,
    width: `${Math.hypot(dx, dy).toFixed(2)}%`,
    angleDeg: (Math.atan2(dy, dx) * 180) / Math.PI,
  }
}

export function cuActionLabel(action: string): string {
  const map: Record<string, string> = {
    screenshot: '截图', click: '点击', move: '移动', type: '输入', key: '按键',
    scroll: '滚动', drag: '拖拽', clipboard: '剪贴板', windows: '列窗口',
    activate: '激活窗口', window: '窗口管理', launch: '启动应用', tree: '控件树',
    uia: '控件直控', batch: '批量操作', displays: '显示器', ping: '探测',
    ocr: '文字识别', find_image: '图像匹配', read_text: '读取内容', wait_change: '等待变化',
    snap: '窗口贴边', tile: '左右分屏', macro_run: '宏回放', macro_save: '保存宏',
    macro_list: '宏列表', macro_delete: '删除宏', macro_record_start: '开始录宏', macro_record_stop: '结束录宏',
    hold_key: '按键长按', glide: '拟人移动', human_type: '逐字输入',
    clipboard_image: '剪贴板图片', pick_color: '屏幕取色', window_health: '卡死检测',
    focus_app: '聚焦应用', wechat_send: '微信发消息', apps: '应用清单', watch: '画面感知',
    look: '视觉定位', vision_click: '视觉定位点击', prepare: '准备操控',
  }
  return map[action] || action
}

export function formatClock(ts: number): string {
  const d = new Date(ts)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}
