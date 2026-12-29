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
    // 拆块后最大块约 579KB（原 1.05MB），剩余是聊天/状态核心；异步组件化后再降阈值。
    chunkSizeWarningLimit: 600,
    // 主包 1MB+ 会拖慢首屏；把稳定的第三方库拆出来，让应用代码改动不使整包失效。
    rolldownOptions: {
      output: {
        manualChunks(id: string) {
          if (id.includes('node_modules')) {
            // three.js 仅在进入 AI 工作台 3D 场景/捏脸时按需加载，不进首屏公共 vendor
            if (/[\\/]node_modules[\\/]three([\\/]|$)/.test(id)) return 'three-vendor'
            if (/[\\/]node_modules[\\/](vue|@vue)[\\/]/.test(id)) return 'vue-vendor'
            if (/katex|marked|markdown|highlight|shiki|dompurify/i.test(id)) return 'markdown-vendor'
            if (/qrcode|jsqr|html2canvas/i.test(id)) return 'media-vendor'
            return 'vendor'
          }
          if (/[\\/]src[\\/]lib[\\/]office(Mii3D|Stage3D|Portrait3D|MiiFaceTexture)\.ts$/.test(id)) return 'office-3d'
          if (/[\\/]src[\\/]components[\\/]/.test(id)) return 'ui-components'
          if (/[\\/]src[\\/]lib[\\/]/.test(id)) return 'app-lib'
          return undefined
        },
      },
    },
  },
})
