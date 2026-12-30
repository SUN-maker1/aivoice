// 独立服务模式（A 方案）：手机端/桌面端共用的常驻服务。
//   电脑端.bat → node server/dist/cli.cjs --port 8080 --data D:\work\aivoice\ios --desktop-dist ... --web-dist ... --open
// 与原 python ios/main.py 对齐的行为：监听 0.0.0.0、打印访问口令。
// 8443 隧道回源 / 8444 本地 HTTPS 由 startServer() 统一拉起（Electron 进程内模式也走它）。
import { randomBytes } from 'node:crypto'
import { spawn } from 'node:child_process'
import { startServer } from './index.js'
import { loadConfig, saveConfig } from './config.js'

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : undefined
}
function flag(name: string): boolean {
  return process.argv.includes(`--${name}`)
}

const port = Number(arg('port') || process.env.PORT || 8080)
const dataDir = arg('data')
const desktopDist = arg('desktop-dist') || process.env.AIVOICE_DESKTOP_DIST || undefined
const webDist = arg('web-dist') || process.env.AIVOICE_WEB_DIST || undefined
const marketDir = arg('market-dir') || process.env.AIVOICE_MARKET_DIR || undefined

startServer({ port, dataDir, desktopDist, webDist, marketDir, applyProviderPreset: true })
  .then(({ store, port: bound }) => {
    let cfg = loadConfig(store)
    let token = (cfg.access_token || '').trim()
    if (!token) {
      // 首次运行：生成随机访问口令并写回 config.json（对齐 python 的 bootstrap_first_run）
      cfg.access_token = randomBytes(16).toString('hex')
      saveConfig(store, cfg)
      token = cfg.access_token
      console.log('[aivoice-server] 首次运行：已生成访问口令（手机端首次打开要输入；「手机连接」扫码可免输）')
    }

    console.log(`[aivoice-server] listening on 0.0.0.0:${bound} (data=${store.dataDir})`)
    if (token) console.log(`[aivoice-server] 访问口令: ${token}`)
    else console.warn('[aivoice-server] 警告: config.json 里没有 access_token，所有 /api/* 都无法通过鉴权')
    // 桌面操控跟随主模型：realtime 主模型走 Skydive 实时通道，普通多模态走标准 CU 视觉定位
    console.log(`[aivoice-server] 桌面操控模型: ${(cfg.model || '').trim() || '(未配置)'}（跟随主模型）`)

    if (flag('open')) {
      const page = desktopDist ? '/desktop/' : '/'
      const url = `http://127.0.0.1:${bound}${page}` + (token ? `?token=${encodeURIComponent(token)}` : '')
      try {
        spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref?.()
        console.log(`[aivoice-server] 已打开浏览器：${url.split('?')[0]}（口令已带在参数里，首次自动免输）`)
      } catch {
        console.log(`[aivoice-server] 请手动打开：${url}`)
      }
    }
  })
  .catch((e) => {
    console.error('[aivoice-server] 启动失败:', e)
    process.exit(1)
  })
