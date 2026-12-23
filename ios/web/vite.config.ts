import vue from '@vitejs/plugin-vue'
import { defineConfig, type Plugin } from 'vite'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

/**
 * 樱花隧道不一定转发 WebSocket，Vite 的 HMR 通道会断。
 * 这个插件在 dev 下提供一个版本号（src/ 下所有文件 + index.html 的修改时间），
 * 前端轮询它：HMR 能用时不用它，HMR 断了就自动刷新，保证手机上「改完就变」。
 */
function devVersion(): Plugin {
  const snapshot = () => {
    const list: string[] = []
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name)
        if (e.isDirectory()) walk(p)
        else list.push(`${path.relative(process.cwd(), p)}:${fs.statSync(p).mtimeMs}`)
      }
    }
    const src = path.resolve(process.cwd(), 'src')
    if (fs.existsSync(src)) walk(src)
    const indexHtml = path.resolve(process.cwd(), 'index.html')
    if (fs.existsSync(indexHtml)) list.push(`index.html:${fs.statSync(indexHtml).mtimeMs}`)
    return crypto.createHash('sha1').update(list.join('|')).digest('hex').slice(0, 12)
  }

  return {
    name: 'dev-version-poll',
    configureServer(server) {
      server.middlewares.use('/__dev_version', (_req, res) => {
        res.setHeader('Content-Type', 'text/plain; charset=utf-8')
        res.setHeader('Cache-Control', 'no-store')
        res.end(snapshot())
      })
    },
  }
}

/**
 * 把打包出来的 CSS 直接内联进 index.html。
 *
 * 外链样式表是「渲染阻塞」的：HTML 到了之后浏览器还要再发一次请求拿 CSS，
 * 这段时间页面就是白屏。内联之后 HTML 一到就能画第一帧，省掉一个 RTT
 * ——移动网络下通常就是 300~600ms。
 */
function inlineCss(): Plugin {
  return {
    name: 'inline-css',
    apply: 'build',
    enforce: 'post',
    generateBundle(_options, bundle) {
      const html = bundle['index.html']
      if (!html || html.type !== 'asset') return
      let source = String(html.source)
      for (const [file, item] of Object.entries(bundle)) {
        if (item.type !== 'asset' || !file.endsWith('.css')) continue
        const base = (file.split('/').pop() || file).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        const linkRe = new RegExp(`<link[^>]*href="[^"]*${base}"[^>]*>`, 'i')
        if (!linkRe.test(source)) continue
        source = source.replace(linkRe, () => `<style>${String(item.source)}</style>`)
        delete bundle[file]
      }
      html.source = source
    },
  }
}

// 开发时：手机 → 樱花隧道(https) → 本机 8080(Vite) → /api 代理到 8081(FastAPI)
// 正式时：main.py 自己占 8080，不需要 Vite。两者不要同时开。
export default defineConfig({
  plugins: [vue(), devVersion(), inlineCss()],
  server: {
    host: true,
    port: 8080,
    strictPort: true,
    allowedHosts: ['localhost', 'www.u4213828.nyat.app', '.u4213828.nyat.app'],
    proxy: {
      '/api': { target: 'http://127.0.0.1:8081', changeOrigin: true },
      '/local-ca.crt': { target: 'http://127.0.0.1:8081', changeOrigin: true },
      '/local-ca.mobileconfig': { target: 'http://127.0.0.1:8081', changeOrigin: true },
    },
  },
  build: {
    outDir: 'dist',
    rolldownOptions: {
      output: {
        manualChunks(id: string) {
          if (!id.includes('node_modules')) return undefined
          if (/[\\/]node_modules[\\/](vue|@vue)[\\/]/.test(id)) return 'vue-vendor'
          if (/katex|marked|markdown|highlight|shiki|dompurify/i.test(id)) return 'markdown-vendor'
          if (/qrcode|jsqr|html2canvas/i.test(id)) return 'media-vendor'
          return 'vendor'
        },
      },
    },
  },
})
