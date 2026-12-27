import { configDefaults, defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'

const testFiles = ['tests/**/*.test.{js,jsx}']

// Keep dedicated processes for native toolchains, timezone-changing parity
// tests, and cases that override browser globals.
const processTests = [
  'tests/{admin-tailwind-build,chart-math-parity,format,vite-hosts}.test.js',
  'tests/{app-fund-scoping,app-route-loading,chart-parity,transactions-cycle-options,use-candle-data}.test.jsx',
]

export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'jsdom',
    setupFiles: ['./tests/setup.js'],
    unstubGlobals: true,
    // Keep headroom for render-heavy tests on hosts running other workloads (#1507).
    testTimeout: 20000,
    projects: [
      {
        extends: true,
        test: {
          name: 'admin',
          include: testFiles,
          exclude: [...configDefaults.exclude, ...processTests],
          // Reuse worker environments, with an isolated VM for each test file.
          pool: 'vmThreads',
        },
      },
      {
        extends: true,
        test: { name: 'admin-process', include: processTests, pool: 'forks' },
      },
    ],
  },
})
