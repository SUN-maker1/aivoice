import { reactive } from 'vue'
import { t } from './i18n'
import { toast } from './state'

/**
 * 自动更新状态机（用户决定制）：
 *   idle         没有已知的新版本
 *   available    发现新版本，弹「发现新版本」框，等用户点「下载并更新」
 *   downloading  下载中（弹窗原地变进度条，percent 实时刷新）
 *   ready        下载完成，弹「已就绪」框，等用户点「立即重启」/「下次启动」
 * 服务端事件来自 Electron 主进程（updater.cjs → aivoice:update）；源码/浏览器无壳时静默跳过。
 *
 * 两个弹窗都走 UpdateDialog.vue，由 upd.dialog 控制：
 *   '' | 'available' | 'ready'
 */
const AUTO_KEY = 'sc.update.auto'
const SKIP_KEY = 'sc.update.skip'

function readAuto(): boolean {
  try {
    return localStorage.getItem(AUTO_KEY) === '1'
  } catch {
    return false
  }
}

export const upd = reactive({
  status: 'idle' as 'idle' | 'available' | 'downloading' | 'ready' | 'installing',
  version: '',
  /** 发布说明 Markdown + 发布日期 + 当前版本，弹窗展示 */
  notes: '',
  date: '',
  currentVersion: '',
  percent: 0,
  speed: 0, // 字节/秒
  stage: '', // 连接源 / 下载中，避免 0% 时像卡死
  error: '',
  /** 当前弹窗：'' 关闭 / 'available' 发现新版 / 'ready' 下载完 */
  dialog: '' as '' | 'available' | 'ready',
  /** 勾选「以后自动下载并安装更新」 */
  auto: readAuto(),
})

function markSkipped(v: string) {
  try {
    sessionStorage.setItem(SKIP_KEY, v)
  } catch {
    /* 无痕模式等场景忽略 */
  }
}
function isSkipped(v: string): boolean {
  try {
    return !!v && sessionStorage.getItem(SKIP_KEY) === v
  } catch {
    return false
  }
}

/** 后台检测到的新版：是否直接静默下载（勾选了自动更新，且本次没手动跳过） */
function shouldAutoDownload(v: string): boolean {
  return upd.auto && !!v && !isSkipped(v)
}

async function installNow() {
  upd.status = 'installing'
  upd.dialog = ''
  toast(t(t('正在退出并安装更新，完成后会自动重新打开…')), 5000)
  await new Promise((r) => setTimeout(r, 400))
  try {
    ;(window as any).aivoiceShell?.installUpdate?.()
  } catch {
    /* 无壳环境忽略 */
  }
}

/** 点「下载并更新」：开始下载，弹窗原地切进度。返回是否成功发起 */
export async function startDownload(): Promise<boolean> {
  const api = (window as any).aivoiceShell
  if (!api?.downloadUpdate || upd.status === 'downloading') return false
  // 立即切到下载态：隐藏「立即重启」，防止下载中误点安装（旧包引用已作废）
  upd.status = 'downloading'
  upd.percent = 0
  upd.stage = t('正在连接更新源')
  upd.error = ''
  const r = await api.downloadUpdate().catch(() => ({ ok: false, error: t('下载失败') }))
  if (r && r.ok === false) {
    upd.status = 'available'
    upd.error = r.error || t('网络问题，请重试')
    toast(t('下载失败：') + upd.error, 4200)
    return false
  }
  return true
}

/** 「本次跳过」：本次会话不再弹这个版本的框，重启后仍会提醒 */
export function skipThisVersion() {
  markSkipped(upd.version)
  upd.dialog = ''
}

/** 「下次启动」：关掉弹窗，退出应用时主进程自动装已下载的包 */
export function installLater() {
  upd.dialog = ''
  toast(t('下次退出应用时会自动安装更新'), 3500)
}

/** 立即安装（供「已就绪」弹窗调用） */
export { installNow }

export function setAutoUpdate(v: boolean) {
  upd.auto = v
  try {
    localStorage.setItem(AUTO_KEY, v ? '1' : '0')
  } catch {
    /* 忽略 */
  }
}

/** 标题栏胶囊 / 帮助菜单「检查更新」：主动查，有新版弹框，没新版提示 */
export async function openUpdateDialog() {
  const api = (window as any).aivoiceShell
  if (!api?.checkUpdate) {
    toast(t('网页 / 源码模式没有自动更新，仅安装版生效'), 3200)
    return
  }
  if (!api?.appVersion) return
  try {
    upd.currentVersion = (await api.appVersion()) || upd.currentVersion
  } catch {
    /* 无壳环境忽略 */
  }
  // 已有已知新版：直接弹（手动点胶囊不受「本次跳过」限制）
  if (upd.status === 'ready') {
    upd.dialog = 'ready'
    return
  }
  if (upd.status === 'available' && upd.version) {
    upd.dialog = 'available'
    return
  }
  toast(t('正在检查更新…'), 1800)
  try {
    const r = await api.checkUpdate(true)
    if (r && r.error) {
      toast(t('检查失败：') + r.error, 3800)
      return
    }
    if (!r?.version) {
      toast(t('已是最新版本 ✓'), 2800)
      return
    }
    const newer = r.version.split('.').map((n: string) => parseInt(n, 10) || 0)
    const cur = (upd.currentVersion || '0').split('.').map((n) => parseInt(n, 10) || 0)
    let isNew = false
    for (let i = 0; i < 4; i++) {
      if ((newer[i] || 0) > (cur[i] || 0)) {
        isNew = true
        break
      }
      if ((newer[i] || 0) < (cur[i] || 0)) break
    }
    if (!isNew) {
      toast(t('已是最新版本 ✓'), 2800)
      return
    }
    upd.status = 'available'
    upd.version = r.version
    upd.notes = r.notes || ''
    upd.date = r.date || ''
    upd.dialog = 'available'
  } catch {
    toast(t('检查更新失败（网络问题）'), 3200)
  }
}

export function initUpdaterBridge() {
  const api = (window as any).aivoiceShell
  if (!api?.onUpdate) return
  api.appVersion?.().then((v: string) => (upd.currentVersion = v || '')).catch(() => {})
  api.onUpdate(
    (info: {
      status: string
      version?: string
      notes?: string
      date?: string
      currentVersion?: string
      percent?: number
      speed?: number
      stage?: string
    }) => {
      if (info.status === 'available') {
        // 下载中/已就绪时后台再推可用版本，不能把状态机打回去
        if (upd.status === 'downloading' || upd.status === 'ready') return
        upd.status = 'available'
        upd.version = info.version || ''
        upd.notes = info.notes || ''
        upd.date = info.date || ''
        if (info.currentVersion) upd.currentVersion = info.currentVersion
        if (isSkipped(upd.version)) return // 「本次跳过」：本次会话不再弹
        if (shouldAutoDownload(upd.version)) {
          void startDownload()
          return
        }
        upd.dialog = 'available'
      } else if (info.status === 'progress') {
        upd.status = 'downloading'
        upd.percent = Math.max(0, Math.min(100, Math.round(info.percent || 0)))
        upd.speed = info.speed || 0
        upd.stage = info.stage || ''
      } else if (info.status === 'ready') {
        upd.status = 'ready'
        upd.version = info.version || upd.version
        if (info.notes) upd.notes = info.notes
        if (info.date) upd.date = info.date
        upd.percent = 100
        if (upd.auto) {
          // 勾选了「自动下载并安装」：下载完自动安装（短暂提示后退出）
          toast(t('新版本已下载完成，即将自动安装…'), 3000)
          setTimeout(() => void installNow(), 1500)
        } else {
          upd.dialog = 'ready'
        }
      } else if (info.status === 'installing') {
        upd.status = 'installing'
        upd.dialog = ''
        toast(t(t('正在退出并安装更新，完成后会自动重新打开…')), 5000)
      } else if (info.status === 'updated') {
        toast(t('已更新到 v{version} ✨', { version: String(info.version || '') }))
      } else if (info.status === 'welcome') {
        toast(t('欢迎使用 SCODE v{version}', { version: String(info.version || '') }))
      } else if (info.status === 'ui-restarting') {
        toast(t('正在重启服务加载新界面 v{version}…', { version: String(info.version || '') }), 4000)
      } else if (info.status === 'error') {
        upd.status = 'idle'
        upd.dialog = ''
        toast(t('自动更新失败（网络问题），可在 帮助 → 检查更新 里重试'), 4200)
      }
    },
  )
}
