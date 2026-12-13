import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

const isLoopbackPeer = (addr) => {
  const host = String(addr || '').trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0]
  if (!host) return false
  const mapped = host.startsWith('::ffff:') ? host.slice(7) : host
  return mapped === '::1' || mapped === 'localhost' || mapped.startsWith('127.')
}

// Vite keeps an inherited NODE_ENV, so a shell exporting development or test
// would ship that build. Forced here rather than in the npm script, which has to
// run without a POSIX shell.
const productionBuild = {
  name: 'production-build',
  config(_config, { command }) {
    if (command === 'build') process.env.NODE_ENV = 'production'
  },
}

// Default ports matching ecosystem.config.cjs
const UI_PORT = parseInt(process.env.VITE_PORT || '5571')
const API_PORT = parseInt(process.env.VITE_API_PORT || '5570')

export default defineConfig({
  plugins: [productionBuild, react()],
  server: {
    port: UI_PORT,
    host: '0.0.0.0',
    // Allow access over the private Tailscale network (e.g. *.ts.net MagicDNS hosts)
    allowedHosts: ['localhost', '127.0.0.1', '[::1]', '.ts.net'],
    proxy: {
      // Preserve the browser's Host and omit xfwd for direct loopback peers so
      // local fresh-install enrollment works on http://localhost:5571. Stamp
      // x-forwarded-for for any non-loopback peer so a LAN/Tailscale client
      // spoofing Host: localhost:5571 cannot look like a direct loopback browser.
      '/api': {
        target: `http://localhost:${API_PORT}`,
        changeOrigin: false,
        configure: (proxy) => {
          proxy.on('proxyReq', (proxyReq, req) => {
            const peer = req.socket?.remoteAddress || ''
            if (!isLoopbackPeer(peer)) {
              proxyReq.setHeader('x-forwarded-for', peer || 'unknown')
            }
          })
        },
      },
      // Realtime bus (src/realtime-bus.js). Keep the browser's Host: the
      // gateway only upgrades a page from its own origin or a configured CORS
      // origin.
      '/realtime': {
        target: `http://localhost:${API_PORT}`,
        changeOrigin: false,
        ws: true,
      },
    },
  },
})
