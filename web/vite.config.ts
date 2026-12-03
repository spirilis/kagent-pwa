import react from '@vitejs/plugin-react'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'

// The Go server serves the built UI at /ui/ (web/embed.go), so the bundle is built for that base and lands
// in dist/app, which go:embed picks up. `npm run dev` proxies the API to KAGENT_PWA_DEV_API.
const apiTarget = process.env.KAGENT_PWA_DEV_API ?? 'http://127.0.0.1:8080'

export default defineConfig({
  base: '/ui/',
  plugins: [react()],
  // The vendored kagent conversation layer imports its generated code as @/generated/... .
  resolve: { alias: { '@/generated': fileURLToPath(new URL('./src/gen', import.meta.url)) } },
  build: {
    outDir: 'dist/app',
    // Never inline assets as data: URIs (small font subsets would be): the CSP allows fonts from 'self' only.
    assetsInlineLimit: 0,
  },
  server: {
    proxy: Object.fromEntries(['/api', '/token', '/mcp'].map((prefix) => [prefix, { target: apiTarget, changeOrigin: true }])),
  },
})
