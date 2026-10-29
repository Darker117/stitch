import { resolve } from 'node:path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

const shared = resolve(__dirname, 'src/shared')

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    resolve: { alias: { '@shared': shared } }
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    resolve: { alias: { '@shared': shared } }
  },
  renderer: {
    root: resolve(__dirname, 'src/renderer'),
    resolve: {
      alias: {
        '@': resolve(__dirname, 'src/renderer/src'),
        '@shared': shared
      }
    },
    plugins: [react(), tailwindcss()],
    // electron-vite leaves the renderer unminified by default: the window parsed 3.7 MB of readable code at every
    // start (1.9 MB minified; all renderer JS 14 → 8.4 MB). Main stays readable for the log's stack traces.
    // r1.html = Stitch for the Rabbit R1 (`src/renderer/src/r1`), served to it by the phone remote server (`main/remote/r1.ts`).
    build: { minify: 'esbuild', rollupOptions: { input: { index: resolve(__dirname, 'src/renderer/index.html'), r1: resolve(__dirname, 'src/renderer/r1.html') } } }
  }
})
