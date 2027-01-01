import React, { Suspense } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import {
  installPreloadErrorRecovery,
  isChunkLoadError,
  lazyRetry,
  pageNavigation,
  resetFailedLazyChunks,
} from '../src/lib/lazyRetry'
import PanelErrorBoundary from '../src/components/ui/PanelErrorBoundary'
import App from '../src/App'
import { BrowserRouter } from '../src/lib/router'
import { mockApi } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'

vi.mock('../src/hooks/useTradeEvents', () => ({ useTradeEvents: () => {} }))
vi.mock('../src/hooks/useRealtimeConnection', () => ({ useRealtimeConnection: () => true }))
vi.mock('../src/components/sentinel/AlertBanner', () => ({ default: () => null }))
vi.mock('../src/components/LegacyDcaBanner', () => ({ default: () => null }))

const routeMocks = vi.hoisted(() => ({
  overviewMode: 'ok',
  regimeMode: 'ok',
}))

vi.mock('../src/components/Overview', () => ({
  default: () => {
    if (routeMocks.overviewMode === 'chunk-error') {
      const err = new TypeError('Failed to fetch dynamically imported module: https://localhost:5570/assets/Overview-abc123.js\n    at importModule (https://localhost:5570/assets/index.js:12:34)')
      throw err
    }
    if (routeMocks.overviewMode === 'render-error') {
      throw new Error('Unexpected render failure')
    }
    return <div>Overview loaded</div>
  },
}))

vi.mock('../src/components/RegimeDashboard', () => ({
  default: () => {
    if (routeMocks.regimeMode === 'chunk-error') {
      const err = new Error('Loading chunk RegimeDashboard-deadbeef failed.')
      err.name = 'ChunkLoadError'
      throw err
    }
    return <div>Regime dashboard loaded</div>
  },
}))

beforeEach(() => {
  routeMocks.overviewMode = 'ok'
  routeMocks.regimeMode = 'ok'
  fakeRealtime({ shared: true, startConnected: true })
  mockApi([
    'GET /api/exchanges',
    'GET /api/coinbase/regime/status?pair=BTC-USDC',
    'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC',
  ], (url) => {
    if (url === '/api/exchanges') {
      return Promise.resolve(Response.json({
        exchanges: [{ name: 'coinbase', pair: 'BTC-USDC', productId: 'BTC-USDC' }],
      }))
    }
    if (url.includes('/regime/status')) {
      return Promise.resolve(Response.json({
        status: { isRunning: false, lifecycle: { lifecycle: 'active' } },
      }))
    }
    if (url.includes('/regime/manual-trades')) {
      return Promise.resolve(Response.json({ success: true, trades: [] }))
    }
    return Promise.resolve(Response.json({}))
  })
})

afterEach(() => {
  cleanup()
  resetFailedLazyChunks()
  window.history.replaceState({}, '', '/')
  vi.restoreAllMocks()
})

describe('isChunkLoadError', () => {
  it('classifies browser and Vite dynamic-import chunk errors', () => {
    expect(isChunkLoadError(new TypeError('Failed to fetch dynamically imported module: /assets/Overview-123.js'))).toBe(true)
    expect(isChunkLoadError(new TypeError('error loading dynamically imported module: /assets/Systems-123.js'))).toBe(true)
    expect(isChunkLoadError(new Error('Importing a module script failed.'))).toBe(true)
    expect(isChunkLoadError(new Error('Unable to preload CSS for /assets/index-123.css'))).toBe(true)

    const namedErr = new Error('Loading chunk celestial-canvas failed.')
    namedErr.name = 'ChunkLoadError'
    expect(isChunkLoadError(namedErr)).toBe(true)
  })

  it('does not misclassify ordinary runtime render or transport errors', () => {
    expect(isChunkLoadError(new Error('Unexpected render failure'))).toBe(false)
    expect(isChunkLoadError(new Error('chunk failed'))).toBe(false)
    expect(isChunkLoadError(new TypeError('Cannot read properties of undefined (reading "price")'))).toBe(false)
    expect(isChunkLoadError(new Error('IPC not connected (coinbase)'))).toBe(false)
    expect(isChunkLoadError(null)).toBe(false)
  })
})

describe('lazyRetry', () => {
  it('automatically retries a single transient dynamic-import failure once with backoff and renders', async () => {
    let attempts = 0
    const TransientView = lazyRetry(() => {
      attempts += 1
      if (attempts === 1) {
        return Promise.reject(new TypeError('Failed to fetch dynamically imported module: /assets/Transient.js'))
      }
      return Promise.resolve({ default: () => <div>Recovered automatically</div> })
    }, { retryDelayMs: 5 })

    render(
      <PanelErrorBoundary title="Celestial visualization">
        <Suspense fallback={<div>Loading panel...</div>}>
          <TransientView />
        </Suspense>
      </PanelErrorBoundary>,
    )

    expect(await screen.findByText('Recovered automatically')).toBeTruthy()
    expect(attempts).toBe(2)
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('resets the cached React.lazy wrapper when Retry panel is clicked after repeated failures', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    let attempts = 0
    const FlakyCelestial = lazyRetry(() => {
      attempts += 1
      if (attempts <= 2) {
        return Promise.reject(new TypeError('Failed to fetch dynamically imported module: /assets/CelestialCanvas-stale.js'))
      }
      return Promise.resolve({ default: () => <div>Celestial 3D canvas ready</div> })
    }, { retryDelayMs: 5 })

    const reload = vi.spyOn(pageNavigation, 'reload').mockImplementation(() => {})

    render(
      <PanelErrorBoundary title="Celestial visualization">
        <Suspense fallback={<div>Loading celestial...</div>}>
          <FlakyCelestial />
        </Suspense>
      </PanelErrorBoundary>,
    )

    const alert = await screen.findByRole('alert')
    expect(attempts).toBe(2)
    expect(alert.textContent).toContain('Celestial visualization unavailable')
    expect(alert.textContent).toContain('A network drop or recent app update prevented this panel from loading.')
    expect(screen.getByRole('button', { name: 'Retry panel' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Reload page' })).toBeTruthy()

    // Technical details is collapsed by default and reveals the formatted error on expand.
    expect(screen.queryByText(/Failed to fetch dynamically imported module/)).toBeNull()
    const toggle = screen.getByRole('button', { name: 'Technical details' })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByText(/Failed to fetch dynamically imported module/)).toBeTruthy()

    // Reload page button provides a working full-reload escape path.
    fireEvent.click(screen.getByRole('button', { name: 'Reload page' }))
    expect(reload).toHaveBeenCalledTimes(1)

    // Clicking Retry panel resets the failed lazy wrapper and fetches the module fresh in place.
    fireEvent.click(screen.getByRole('button', { name: 'Retry panel' }))
    expect(await screen.findByText('Celestial 3D canvas ready')).toBeTruthy()
    expect(attempts).toBe(3)
    expect(screen.queryByRole('alert')).toBeNull()
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('treats undefined module responses from prevented vite:preloadError as chunk failures and recovers on retry', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const target = new EventTarget()
    const storage = {
      getItem: () => String(Date.now()),
      setItem: () => {},
    }
    const cleanupListener = installPreloadErrorRecovery({ target, storage, reload: vi.fn() })

    let attempts = 0
    const PreloadSwallowedView = lazyRetry(() => {
      attempts += 1
      if (attempts <= 2) {
        const evt = new Event('vite:preloadError', { cancelable: true })
        evt.payload = new TypeError('Failed to fetch dynamically imported module: /assets/Overview-stale.js')
        target.dispatchEvent(evt)
        return Promise.resolve(undefined)
      }
      return Promise.resolve({ default: () => <div>Recovered after preload swallow</div> })
    }, { retryDelayMs: 5 })

    try {
      render(
        <PanelErrorBoundary title="Overview">
          <Suspense fallback={<div>Loading...</div>}>
            <PreloadSwallowedView />
          </Suspense>
        </PanelErrorBoundary>,
      )

      const alert = await screen.findByRole('alert')
      expect(attempts).toBe(2)
      expect(alert.textContent).toContain('A network drop or recent app update prevented this panel from loading.')
      fireEvent.click(screen.getByRole('button', { name: 'Technical details' }))
      expect(screen.getByText(/Failed to fetch dynamically imported module: \/assets\/Overview-stale\.js/)).toBeTruthy()

      fireEvent.click(screen.getByRole('button', { name: 'Retry panel' }))
      expect(await screen.findByText('Recovered after preload swallow')).toBeTruthy()
      expect(attempts).toBe(3)
    } finally {
      cleanupListener()
    }
  })
})

describe('installPreloadErrorRecovery', () => {
  it('calls preventDefault and triggers at most one guarded reload per session window', () => {
    const target = new EventTarget()
    const store = new Map()
    const storage = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => { store.set(k, v) },
    }
    const reload = vi.fn()
    let currentTime = 10_000

    const cleanupListener = installPreloadErrorRecovery({
      target,
      storage,
      reload,
      now: () => currentTime,
      windowMs: 60_000,
    })

    try {
      const firstEvent = new Event('vite:preloadError', { cancelable: true })
      target.dispatchEvent(firstEvent)
      expect(firstEvent.defaultPrevented).toBe(true)
      expect(reload).toHaveBeenCalledTimes(1)

      // A second preload error within the same session window must NOT reload again.
      currentTime += 5_000
      const secondEvent = new Event('vite:preloadError', { cancelable: true })
      target.dispatchEvent(secondEvent)
      expect(secondEvent.defaultPrevented).toBe(true)
      expect(reload).toHaveBeenCalledTimes(1)

      // Once the session window expires, a fresh stale-chunk event may reload once again.
      currentTime += 60_001
      const thirdEvent = new Event('vite:preloadError', { cancelable: true })
      target.dispatchEvent(thirdEvent)
      expect(thirdEvent.defaultPrevented).toBe(true)
      expect(reload).toHaveBeenCalledTimes(2)
    } finally {
      cleanupListener()
    }
  })

  it('prevents infinite reload loops if sessionStorage throws', () => {
    const target = new EventTarget()
    const brokenStorage = {
      getItem: () => { throw new Error('SecurityError') },
      setItem: () => { throw new Error('SecurityError') },
    }
    const reload = vi.fn()

    const cleanupListener = installPreloadErrorRecovery({
      target,
      storage: brokenStorage,
      reload,
    })

    try {
      const event = new Event('vite:preloadError', { cancelable: true })
      target.dispatchEvent(event)
      expect(event.defaultPrevented).toBe(true)
      expect(reload).not.toHaveBeenCalled()
    } finally {
      cleanupListener()
    }
  })

  it('does not throw at startup and still registers the listener when the sessionStorage accessor throws', () => {
    const target = new EventTarget()
    const reload = vi.fn()
    const originalDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')
    Object.defineProperty(globalThis, 'sessionStorage', {
      configurable: true,
      get() {
        throw new DOMException('The operation is insecure.', 'SecurityError')
      },
    })

    let cleanupListener
    let cleanupDefaultListener
    try {
      expect(() => {
        cleanupDefaultListener = installPreloadErrorRecovery()
      }).not.toThrow()
      expect(() => {
        cleanupListener = installPreloadErrorRecovery({ target, reload })
      }).not.toThrow()

      const event = new Event('vite:preloadError', { cancelable: true })
      target.dispatchEvent(event)
      expect(event.defaultPrevented).toBe(true)
      expect(reload).not.toHaveBeenCalled()
    } finally {
      cleanupDefaultListener?.()
      cleanupListener?.()
      if (originalDescriptor) {
        Object.defineProperty(globalThis, 'sessionStorage', originalDescriptor)
      }
    }
  })
})

describe('AppErrorBoundary chunk-aware recovery card', () => {
  it('renders the centered dark recovery card with primary Reload page, secondary Try again, and collapsed Technical details', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    routeMocks.overviewMode = 'chunk-error'
    const reload = vi.spyOn(pageNavigation, 'reload').mockImplementation(() => {})

    window.history.replaceState({}, '', '/')
    render(<BrowserRouter><App /></BrowserRouter>)

    const alert = await screen.findByRole('alert')
    expect(screen.getByRole('heading', { level: 1, name: 'Page module could not be loaded' })).toBeTruthy()
    expect(alert.textContent).toContain('A network drop or recent app update prevented this view from loading.')

    const reloadButton = screen.getByRole('button', { name: 'Reload page' })
    const retryButton = screen.getByRole('button', { name: 'Try again' })
    expect(reloadButton.className).toContain('bg-blue-600')
    expect(retryButton.className).toContain('bg-gray-700')

    // Technical details is collapsed by default and strips V8 stack frames when expanded.
    expect(screen.queryByText(/Failed to fetch dynamically imported module/)).toBeNull()
    const detailsToggle = screen.getByRole('button', { name: 'Technical details' })
    expect(detailsToggle.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(detailsToggle)
    expect(detailsToggle.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByText(/Failed to fetch dynamically imported module/)).toBeTruthy()
    expect(alert.textContent).not.toContain('at importModule')

    fireEvent.click(reloadButton)
    expect(reload).toHaveBeenCalledTimes(1)

    routeMocks.overviewMode = 'ok'
    fireEvent.click(retryButton)
    expect(await screen.findByText('Overview loaded')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('uses an h2 heading inside the chunk recovery card on fund routes where PageHeader already renders h1', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    routeMocks.regimeMode = 'chunk-error'
    window.history.replaceState({}, '', '/coinbase/BTC-USDC')
    render(<BrowserRouter><App /></BrowserRouter>)

    await screen.findByRole('alert')
    expect(screen.getAllByRole('heading', { level: 1 }).map((h) => h.textContent)).toEqual(['Fund Dashboard'])
    expect(screen.getByRole('heading', { level: 2, name: 'Page module could not be loaded' })).toBeTruthy()

    routeMocks.regimeMode = 'ok'
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(screen.getByText('Regime dashboard loaded')).toBeTruthy())
  })

  it('preserves existing error boundary UI for non-chunk runtime render errors', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    routeMocks.overviewMode = 'render-error'
    window.history.replaceState({}, '', '/')
    render(<BrowserRouter><App /></BrowserRouter>)

    expect(await screen.findByText('This page could not be loaded.')).toBeTruthy()
    expect(screen.queryByText('Page module could not be loaded')).toBeNull()
  })
})
