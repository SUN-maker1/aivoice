import vue from '@vitejs/plugin-vue'
import { defineConfig, type Plugin } from 'vite'

/**
 * 桌面端独立工程（Windows 应用界面）。
 *
 * - base=/desktop/：构建产物由 FastAPI 挂在 http://127.0.0.1:8080/desktop/ 托管，
 *   与手机端（/，web/dist）互不干扰；pywebview 窗口加载这个地址。
 * - dev 模式占 8082 端口，/api 代理到 8081（与 web/ 工程同一个后端 dev 约定）。
 * - 保留 inlineCss：CSS 内联进 index.html，窗口首帧不用等第二次请求。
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

export default defineConfig({
  base: '/desktop/',
  plugins: [vue(), inlineCss()],
  server: {
    host: true,
    port: 8082,
    strictPort: true,
    proxy: {
      '/api': { target: 'http://127.0.0.1:8081', changeOrigin: true },
    },
  },
  build: {
    outDir: 'dist',
  },
})
