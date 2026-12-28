import React, { Profiler } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { BrowserRouter } from '../src/lib/router'
import { ToastProvider } from '../src/components/ui/Toast'
import { FundConnectivityContext } from '../src/components/shell/FundConnectivityContext'
import { BannerStack, BannerStackProvider, BannerStackSlot } from '../src/components/ui/BannerStack'
import { createBannerStackStore } from '../src/components/ui/bannerStackStore'
import RealtimeOfflineBanner from '../src/components/shell/RealtimeOfflineBanner'
import RegimeDashboard from '../src/components/RegimeDashboard'
import RetryBanner from '../src/components/ui/RetryBanner'
import BuysPausedBanner from '../src/components/regime/BuysPausedBanner'
import * as bannerPriority from '../src/utils/bannerPriority.mjs'
import { BANNER_PRIORITY } from '../src/utils/bannerPriority.mjs'
import { jsonReply, mockApi } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'

vi.mock('../src/components/charts/RegimePriceChart', () => ({ default: () => <div>Price chart</div> }))
vi.mock('../src/components/charts/VolatilityChart', () => ({ default: () => <div>Volatility chart</div> }))
vi.mock('../src/components/charts/RegimeTimeline', () => ({ default: () => <div>Regime timeline</div> }))
vi.mock('../src/components/celestial/CelestialVisualization', () => ({ default: () => <div>Celestial visualization</div> }))

let socket
beforeEach(() => {
  socket = fakeRealtime({ shared: true, startConnected: true })
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.clearAllMocks()
})

describe('bannerStackStore equality guard', () => {
  it('triggers exactly 1 notification and 1 snapshot allocation across 1,000 identical setSource calls', () => {
    const store = createBannerStackStore()
    let notifications = 0
    const snapshots = new Set()
    store.subscribe(() => {
      notifications += 1
      snapshots.add(store.getSnapshot())
    })

    const onResetCycle = vi.fn()
    const makeItems = () => [{
      id: 'buys-paused',
      priority: BANNER_PRIORITY.BUYS_PAUSED,
      label: 'Buys paused',
      element: (
        <BuysPausedBanner
          buysPaused
          cycleBuys={5}
          maxCycleBuys={5}
          isRunning
          isDrainingOrClosed={false}
          onResetCycle={onResetCycle}
          resettingCycle={false}
          cycleResetHours={24}
        />
      ),
    }]

    const initialItems = makeItems()
    store.setSource('regime-dashboard', initialItems)
    const firstSnapshot = store.getSnapshot()

    // 500 calls with the exact same array reference
    for (let i = 0; i < 500; i += 1) {
      store.setSource('regime-dashboard', initialItems)
    }
    // 499 calls with fresh arrays and fresh React elements carrying identical shallow props
    for (let i = 0; i < 499; i += 1) {
      store.setSource('regime-dashboard', makeItems())
    }

    expect(notifications).toBe(1)
    expect(snapshots.size).toBe(1)
    expect(store.getSnapshot()).toBe(firstSnapshot)
  })

  it('notifies immediately when a scalar prop changes or when an inline JSX prop has a new reference', () => {
    const store = createBannerStackStore()
    let notifications = 0
    store.subscribe(() => { notifications += 1 })

    const onResetCycle = vi.fn()
    store.setSource('regime-dashboard', [{
      id: 'buys-paused',
      priority: BANNER_PRIORITY.BUYS_PAUSED,
      label: 'Buys paused',
      element: (
        <BuysPausedBanner
          buysPaused
          cycleBuys={5}
          maxCycleBuys={5}
          isRunning
          isDrainingOrClosed={false}
          onResetCycle={onResetCycle}
          resettingCycle={false}
          cycleResetHours={24}
        />
      ),
    }])
    expect(notifications).toBe(1)

    // Changing a dynamic scalar prop triggers a rebuild
    store.setSource('regime-dashboard', [{
      id: 'buys-paused',
      priority: BANNER_PRIORITY.BUYS_PAUSED,
      label: 'Buys paused',
      element: (
        <BuysPausedBanner
          buysPaused
          cycleBuys={6}
          maxCycleBuys={5}
          isRunning
          isDrainingOrClosed={false}
          onResetCycle={onResetCycle}
          resettingCycle={false}
          cycleResetHours={24}
        />
      ),
    }])
    expect(notifications).toBe(2)

    // Inline JSX props (like RetryBanner message fragments) are not deep-compared,
    // so a new JSX prop reference is always treated as unequal and never drops updates.
    const onRetry = vi.fn()
    store.setSource('dashboard-error', [{
      id: 'dashboard-error',
      priority: BANNER_PRIORITY.DASHBOARD_ERROR,
      label: 'Status error',
      element: <RetryBanner message={<>Error A</>} onRetry={onRetry} />,
    }])
    expect(notifications).toBe(3)

    store.setSource('dashboard-error', [{
      id: 'dashboard-error',
      priority: BANNER_PRIORITY.DASHBOARD_ERROR,
      label: 'Status error',
      element: <RetryBanner message={<>Error B</>} onRetry={onRetry} />,
    }])
    expect(notifications).toBe(4)
  })
})

describe('RegimeDashboard 1Hz tick banner memoization', () => {
  it('triggers 0 additional BannerStack renders on repeated unchanged 1Hz ticks and updates immediately when drawdown changes', async () => {
    const baseStatus = {
      isRunning: true,
      health: { mode: 'ACTIVE' },
      regime: { mode: 'HARVEST' },
      market: { lastPrice: 64000 },
      position: { cycleBuys: 5, totalAsset: 0.1, totalCostBasis: 5000 },
      risk: { isDrawdownPaused: true, currentDrawdownPercent: 22.5, maxDrawdownPercent: 20, drawdownResetHours: 24 },
      pendingOrders: [],
      lifecycle: { lifecycle: 'active' },
    }

    mockApi([
      'GET /api/presets/aggressiveness',
      'GET /api/coinbase/regime/status?pair=BTC-USDC',
      'GET /api/coinbase/regime/config?pair=BTC-USDC',
      'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
      'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
      'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
    ], async (url) => {
      if (url.includes('/presets/aggressiveness')) return jsonReply({ presets: {} })
      if (url.includes('/regime/status')) return jsonReply({ status: baseStatus })
      if (url.includes('/regime/config')) {
        return jsonReply({ config: { productId: 'BTC-USDC', maxCycleBuys: 5, maxDrawdownPercent: 20 } })
      }
      if (url.includes('/regime/fills/cycles')) {
        return jsonReply({ detailFills: [], fillCount: 0, fillCycleGroups: [] })
      }
      return jsonReply({})
    })

    const connectivity = { shellBannerActive: false, statusError: null, registerRetry: () => () => {} }
    let bannerStackCommits = 0
    const onBannerStackRender = () => { bannerStackCommits += 1 }

    render(
      <BrowserRouter>
        <ToastProvider>
          <FundConnectivityContext value={connectivity}>
            <BannerStackProvider>
              <Profiler id="banner-stack-slot" onRender={onBannerStackRender}>
                <BannerStackSlot />
              </Profiler>
              <RegimeDashboard exchange="coinbase" pair="BTC-USDC" />
            </BannerStackProvider>
          </FundConnectivityContext>
        </ToastProvider>
      </BrowserRouter>,
    )

    await screen.findByText(/Drawdown pause active — new buys halted/)
    expect(screen.getByText(/22\.5%/)).toBeTruthy()
    expect(screen.getByText(/New buys paused/)).toBeTruthy()

    const commitsAfterMount = bannerStackCommits

    // Push 25 repeated 1Hz regime:status frames with unchanged banner inputs
    // (including live price ticks that re-render RegimeDashboard without changing banner props).
    for (let i = 1; i <= 25; i += 1) {
      act(() => {
        socket.emit('regime:status', {
          exchange: 'coinbase',
          pair: 'BTC-USDC',
          status: {
            ...baseStatus,
            market: { lastPrice: 64000 + i },
          },
        })
      })
    }

    expect(bannerStackCommits).toBe(commitsAfterMount)

    // Mutating a dynamic banner prop updates the rendered banner immediately.
    act(() => {
      socket.emit('regime:status', {
        exchange: 'coinbase',
        pair: 'BTC-USDC',
        status: {
          ...baseStatus,
          market: { lastPrice: 63500 },
          risk: { ...baseStatus.risk, currentDrawdownPercent: 24.8 },
        },
      })
    })

    expect(bannerStackCommits).toBe(commitsAfterMount + 1)
    expect(screen.getByText(/24\.8%/)).toBeTruthy()
  })
})

describe('RealtimeOfflineBanner memoization and live button updates', () => {
  it('updates reconnect button state immediately while skipping redundant commits on parent re-renders', () => {
    let bannerStackCommits = 0
    const onBannerStackRender = () => { bannerStackCommits += 1 }
    const MemoizedSlot = React.memo(function MemoizedSlot() {
      return (
        <Profiler id="offline-banner-stack" onRender={onBannerStackRender}>
          <BannerStackSlot />
        </Profiler>
      )
    })

    function Harness({ tick }) {
      return (
        <BannerStackProvider>
          <MemoizedSlot />
          <RealtimeOfflineBanner wsConnected={false} data-tick={tick} />
        </BannerStackProvider>
      )
    }

    const { rerender } = render(<Harness tick={0} />)
    act(() => {
      socket.emit('disconnect')
    })

    const reconnectButton = screen.getByRole('button', { name: 'Reconnect now' })
    const commitsAfterOffline = bannerStackCommits

    // Re-rendering RealtimeOfflineBanner with unchanged banner state must not
    // notify bannerStackStore or cause extra BannerStackSlot commits.
    for (let tick = 1; tick <= 10; tick += 1) {
      rerender(<Harness tick={tick} />)
    }
    expect(bannerStackCommits).toBe(commitsAfterOffline)

    // Clicking Reconnect updates the rendered button state immediately
    fireEvent.click(reconnectButton)
    const reconnectingButton = screen.getByRole('button', { name: 'Reconnecting...' })
    expect(reconnectingButton.getAttribute('aria-busy')).toBe('true')
    expect(reconnectingButton.getAttribute('aria-disabled')).toBe('true')
    expect(bannerStackCommits).toBe(commitsAfterOffline + 1)
  })
})

describe('BannerStack partitionBanners memoization', () => {
  it('toggles Show all and Show fewer without re-running partitionBanners', () => {
    const partitionSpy = vi.spyOn(bannerPriority, 'partitionBanners')
    const items = [
      { id: 'auth', priority: BANNER_PRIORITY.AUTH_DENIED, label: 'API key denied', element: <div>Auth alert</div> },
      { id: 'drawdown', priority: BANNER_PRIORITY.DRAWDOWN_PAUSED, label: 'Drawdown pause', element: <div>Drawdown alert</div> },
      { id: 'buys', priority: BANNER_PRIORITY.BUYS_PAUSED, label: 'Buys paused', element: <div>Buys alert</div> },
    ]

    render(<BannerStack items={items} maxVisible={2} />)
    expect(partitionSpy).toHaveBeenCalledTimes(1)
    expect(screen.queryByText('Buys alert')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /Show all/i }))
    expect(screen.getByText('Buys alert')).toBeTruthy()
    expect(partitionSpy).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: /Show fewer/i }))
    expect(screen.queryByText('Buys alert')).toBeNull()
    expect(partitionSpy).toHaveBeenCalledTimes(1)
  })
})
