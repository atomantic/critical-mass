import React from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import RegimeDashboard from '../src/components/RegimeDashboard'
import { mockApi } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'

const state = vi.hoisted(() => ({ allow3dLoad: false, canvasLoaded: vi.fn() }))

vi.mock('../src/hooks/useChartDataBuffer', () => ({
  useChartDataBuffer: () => ({ priceHistory: [], atrHistory: [], regimeHistory: [], initializeFromCache: () => {} }),
}))
vi.mock('../src/lib/router', async (importOriginal) => ({
  ...(await importOriginal()),
  Link: ({ children, to, ...props }) => <a href={to} {...props}>{children}</a>,
}))
vi.mock('../src/components/charts/RegimePriceChart', () => ({ default: () => <div>Price chart</div> }))
vi.mock('../src/components/charts/VolatilityChart', () => ({ default: () => <div>Volatility chart</div> }))
vi.mock('../src/components/charts/RegimeTimeline', () => ({ default: () => <div>Regime timeline</div> }))
vi.mock('../src/hooks/useCanvasActive', () => ({
  default: () => ({ active: true, everInView: true }),
}))
// Guard: RegimeDashboard must not pull in react-three-fiber or CelestialCanvas until the operator opts into 3D View.
vi.mock('@react-three/fiber', () => {
  throw new Error('RegimeDashboard must not load react-three-fiber on default render')
})
vi.mock('../src/components/celestial/CelestialCanvas', () => {
  if (!state.allow3dLoad) throw new Error('CelestialCanvas must not load before clicking 3D View')
  state.canvasLoaded()
  return { default: ({ label }) => <canvas role="img" aria-label={label} data-testid="celestial-3d-canvas" /> }
})

const config = {
  productId: 'BTC-USDC', maxCycleBuys: 3, macroEnabled: false, baseSizeUsdc: 100,
  kFactor: 0.6, minIntervalMs: 60000, maxIntervalMs: 3600000, tpMinPercent: 1, tpMaxPercent: 2,
  cautionScale: 0.5, trendScale: 0, aggressiveness: 'conservative', maxUsdcDeployed: 10000,
}

const status = {
  isRunning: true, entryMode: 'ladder', lifecycle: { lifecycle: 'active' },
  market: { lastPrice: 60000, atr1m: 123, atr5m: 234, vwap: 59900, vwapDistance: 0.5, realizedVol: 1, volBaseline: 0.5 },
  position: { cycleBuys: 2, totalAsset: 0.1, totalCostBasis: 5000, avgCostBasis: 50000, ladderActive: false },
  regime: { mode: 'HARVEST', since: Date.now() }, health: { mode: 'ACTIVE' },
  risk: { currentDrawdownPercent: 0, isDrawdownPaused: false },
  celestial: {
    bodiesActive: 2,
    bodiesCompleted: 1,
    bodies: [
      { id: 'b1', tier: 'sun', costBasis: 3000 },
      { id: 'b2', tier: 'planet', costBasis: 2000 },
    ],
  },
  pendingOrders: [],
  placementIntents: [],
}

beforeEach(() => {
  state.allow3dLoad = false
  state.canvasLoaded.mockClear()
  window.matchMedia = vi.fn(() => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  fakeRealtime({ shared: true, startConnected: true })
  mockApi([
    'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
    'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
    'GET /api/coinbase/regime/config?pair=BTC-USDC',
    'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
    'GET /api/coinbase/regime/status?pair=BTC-USDC',
    'GET /api/coinbase/state?pair=BTC-USDC',
    'GET /api/presets/aggressiveness',
  ], async (url) => {
    if (url.includes('/regime/config')) return { config }
    if (url.includes('/regime/status')) return { status }
    if (url.includes('/regime/fills')) return { detailFills: [], fillCount: 0, fillCycleGroups: [] }
    if (url.includes('/presets/')) return { presets: {} }
    return {}
  })
})

afterEach(() => {
  delete window.matchMedia
  vi.clearAllMocks()
})

it('shows PositionCard with the SVG miniature by default and loads 3D WebGL only after clicking 3D View', async () => {
  render(<RegimeDashboard exchange="coinbase" pair="BTC-USDC" />)
  const positionHeading = await screen.findByRole('heading', { name: 'Position', exact: true })
  const positionCard = positionHeading.closest('.bg-gray-800')

  // PositionCard shows the body hierarchy immediately via lightweight SVG miniature.
  const positionSvg = within(positionCard).getByRole('img', { name: 'Celestial system: 1 sun, 1 planet' })
  expect(positionSvg.tagName.toLowerCase()).toBe('svg')

  // Zero WebGL canvas or Three.js chunk loaded on initial dashboard render.
  expect(document.querySelector('canvas')).toBeNull()
  expect(state.canvasLoaded).not.toHaveBeenCalled()

  // Expanding Charts, regime and optimizers still renders 2D SVG by default until 3D View is clicked.
  const celestialCard = screen.getByRole('heading', { name: 'Celestial System' }).closest('.bg-gray-800')
  expect(within(celestialCard).getByRole('img', { name: 'Celestial system: 1 sun, 1 planet' }).tagName.toLowerCase()).toBe('svg')
  const toggle3d = within(celestialCard).getByRole('button', { name: '3D View' })
  expect(toggle3d.getAttribute('aria-pressed')).toBe('false')
  expect(state.canvasLoaded).not.toHaveBeenCalled()

  // Explicit opt-in loads the lazy 3D canvas chunk.
  state.allow3dLoad = true
  fireEvent.click(toggle3d)
  expect(toggle3d.getAttribute('aria-pressed')).toBe('true')
  const canvas = await within(celestialCard).findByTestId('celestial-3d-canvas')
  expect(canvas.tagName).toBe('CANVAS')
  expect(state.canvasLoaded).toHaveBeenCalledTimes(1)

  // Toggling 3D View off returns to SVG and unmounts the canvas.
  fireEvent.click(toggle3d)
  expect(toggle3d.getAttribute('aria-pressed')).toBe('false')
  expect(within(celestialCard).queryByTestId('celestial-3d-canvas')).toBeNull()
  expect(within(celestialCard).getByRole('img', { name: 'Celestial system: 1 sun, 1 planet' }).tagName.toLowerCase()).toBe('svg')
})
