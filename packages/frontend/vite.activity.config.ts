import { fileURLToPath } from 'node:url'
import vue from '@vitejs/plugin-vue'
import { defineConfig } from 'vite'

const base = (process.env.ACTIVITY_BASE_PATH || '/activity').replace(/\/+$/, '')
if (!/^\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/.test(base)) throw new Error('Invalid ACTIVITY_BASE_PATH')

export default defineConfig({
  root: fileURLToPath(new URL('./activity', import.meta.url)),
  base: `${base}/`,
  plugins: [vue()],
  build: {
    outDir: '../dist-activity', emptyOutDir: true,
    rollupOptions: { output: { manualChunks(id) {
      if (/node_modules\/(?:@codemirror\/lang-|@lezer\/(?:cpp|java|python))/.test(id)) return 'editor-languages'
      if (/node_modules\/(?:@codemirror\/|@lezer\/|codemirror\/)/.test(id)) return 'editor-core'
      if (/node_modules\/(?:marked|katex|dompurify)\//.test(id)) return 'statement'
    } } },
  },
})
