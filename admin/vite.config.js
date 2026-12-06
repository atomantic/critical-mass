import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// Default ports matching ecosystem.config.cjs
const UI_PORT = parseInt(process.env.VITE_PORT || '5571')
const API_PORT = parseInt(process.env.VITE_API_PORT || '5570')

export default defineConfig({
  plugins: [react()],
  server: {
    port: UI_PORT,
    host: '0.0.0.0',
    // Allow access over the private Tailscale network (e.g. *.ts.net MagicDNS hosts)
    allowedHosts: ['localhost', '127.0.0.1', '[::1]', '.ts.net'],
    proxy: {
      // Preserve the browser's Host and omit xfwd headers so local dev requests
      // from http://localhost:5571 remain direct same-origin loopback traffic
      // for fresh-install operator password enrollment.
      '/api': {
        target: `http://localhost:${API_PORT}`,
        changeOrigin: false,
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
