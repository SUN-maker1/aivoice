import vue from '@vitejs/plugin-vue'
import { defineConfig } from 'vite'

// 独立测试配置，避免 Vitest 内置 Vite 6 类型污染项目 Vite 8 的生产配置。
export default defineConfig({
  plugins: [vue()],
  test: {
    environment: 'jsdom',
    include: ['src/**/*.spec.ts'],
  },
} as any)
