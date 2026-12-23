import vue from '@vitejs/plugin-vue'
import { defineConfig } from 'vite'

// 独立测试配置：Vitest 3 自带 Vite 6 的类型，与项目 Vite 8/rolldown 不兼容，
// 所以不在 vite.config.ts 里 import vitest/config；这里用 vite 的 defineConfig + 断言绕过类型差异。
export default defineConfig({
  plugins: [vue()],
  test: {
    environment: 'jsdom',
    include: ['src/**/*.spec.ts'],
  },
} as any)
