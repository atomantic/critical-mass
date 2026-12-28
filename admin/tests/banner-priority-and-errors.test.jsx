import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import App from '../src/App'
import AuthDeniedBanner from '../src/components/regime/AuthDeniedBanner'
import BuysPausedBanner from '../src/components/regime/BuysPausedBanner'
import DrawdownPausedBanner from '../src/components/regime/DrawdownPausedBanner'
import StoppedBanner from '../src/components/regime/StoppedBanner'
import AddFundModal from '../src/components/AddFundModal'
import UpDipHeld from '../src/components/updown/UpDipHeld'
import { BrowserRouter } from '../src/lib/router'
import { describeMutationFailure } from '../src/utils/apiClient'
import { tradeEventToToast, isBackgroundSystemError } from '../src/utils/tradeEventToToast.mjs'
import { partitionBanners, BANNER_PRIORITY } from '../src/utils/bannerPriority.mjs'
import { jsonReply, mockApi } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'

vi.mock('../src/hooks/useRealtimeConnection', () => ({ useRealtimeConnection: () => true }))
vi.mock('../src/components/charts/RegimePriceChart', () => ({ default: () => <div>Price chart</div> }))
vi.mock('../src/components/charts/VolatilityChart', () => ({ default: () => <div>Volatility chart</div> }))
vi.mock('../src/components/charts/RegimeTimeline', () => ({ default: () => <div>Regime timeline</div> }))
vi.mock('../src/components/celestial/CelestialVisualization', () => ({ default: () => <div>Celestial visualization</div> }))

let socket
beforeEach(() => {
  socket = fakeRealtime({ shared: true, startConnected: true })
  document.documentElement.style.removeProperty('--alert-banner-height')
  document.body.style.paddingBottom = ''
})

afterEach(() => {
  vi.useRealTimers()
  vi.clearAllMocks()
})

describe('shared banner priority stack and LegacyDca deduplication', () => {
  it('orders critical outages ahead of trading pauses and informational notices', () => {
    const items = [
      { id: 'dca', priority: BANNER_PRIORITY.LEGACY_DCA_PANEL, label: 'Simple DCA conversion' },
      { id: 'buys', priority: BANNER_PRIORITY.BUYS_PAUSED, label: 'Buys paused' },
      { id: 'drawdown', priority: BANNER_PRIORITY.DRAWDOWN_PAUSED, label: 'Drawdown pause' },
      { id: 'auth', priority: BANNER_PRIORITY.AUTH_DENIED, label: 'API key denied' },
      { id: 'offline', priority: BANNER_PRIORITY.ENGINE_CONNECTIVITY, label: 'Engine offline' },
    ]
    const { visible, hidden } = partitionBanners(items, 2)
    expect(visible.map(i => i.id)).toEqual(['auth', 'offline'])
    expect(hidden.map(i => i.id)).toEqual(['drawdown', 'buys', 'dca'])
  })

  it('caps visible top banners at 2, expands/collapses overflow alerts, and deduplicates LegacyDcaBanner on a stopped fund', async () => {
    mockApi([
      'GET /api/exchanges',
      'GET /api/sentinel/status',
      'GET /api/legacy-dca',
      'GET /api/presets/aggressiveness',
      'GET /api/coinbase/regime/status?pair=BTC-USDC',
      'GET /api/coinbase/regime/config?pair=BTC-USDC',
      'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
      'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
      'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
      'GET /api/coinbase/state?pair=BTC-USDC',
    ], async (url) => {
      if (url === '/api/exchanges') {
        return jsonReply({ exchanges: [{ name: 'coinbase', pair: 'BTC-USDC', productId: 'BTC-USDC' }] })
      }
      if (url === '/api/sentinel/status') return jsonReply({ criticalAlerts: 0, warningAlerts: 0 })
      if (url === '/api/legacy-dca') {
        return jsonReply({
          success: true,
          funds: [{ exchange: 'coinbase', pair: 'BTC-USDC', orders: 2, sells: 0, pendingBuy: 0, placements: 0 }],
          simpleDcaEnabled: false,
        })
      }
      if (url.includes('/presets/aggressiveness')) return jsonReply({ presets: {} })
      if (url.includes('/regime/status')) {
        return jsonReply({
          status: {
            isRunning: false,
            health: { mode: 'AUTH_DENIED', reason: 'HTTP 401: invalid API key signature' },
            regime: { mode: 'HARVEST' },
            market: { lastPrice: 64000 },
            position: { cycleBuys: 5, totalAsset: 0.1, totalCostBasis: 5000 },
            risk: { isDrawdownPaused: true, currentDrawdownPercent: 22.5, maxDrawdownPercent: 20, drawdownResetHours: 24 },
            pendingOrders: [],
            lifecycle: { lifecycle: 'active' },
          },
        })
      }
      if (url.includes('/regime/config')) {
        return jsonReply({ config: { productId: 'BTC-USDC', maxCycleBuys: 5, maxDrawdownPercent: 20 } })
      }
      if (url.includes('/regime/fills/cycles')) {
        return jsonReply({ detailFills: [], fillCount: 0, fillCycleGroups: [] })
      }
      if (url.includes('/api/coinbase/state')) {
        return jsonReply({ orders: [{ status: 'awaiting_sell' }, { status: 'awaiting_sell' }] })
      }
      return jsonReply({})
    })

    window.history.replaceState({}, '', '/coinbase/BTC-USDC')
    render(<BrowserRouter><App /></BrowserRouter>)

    // Top 2 highest-priority banners are visible inline: AuthDenied (10) and DrawdownPaused (30)
    await screen.findByText('API key denied — trading paused')
    expect(screen.getByText(/Drawdown pause active — new buys halted/)).toBeTruthy()
    // Raw health.reason is hidden until expanded
    expect(screen.queryByText('HTTP 401: invalid API key signature')).toBeNull()

    // Lower-priority banners (Engine Stopped, Buys Paused, LegacyDcaPanel) are collapsed behind the toggle
    const toggle = await screen.findByRole('button', { name: /Show all/i })
    expect(screen.getByText(/\+3 more alerts/)).toBeTruthy()
    expect(screen.queryByText('Engine Stopped')).toBeNull()
    expect(screen.queryByText(/New buys paused/)).toBeNull()
    expect(screen.queryByText('Simple DCA records need converting')).toBeNull()

    // Expanding reveals the remaining alerts, with only ONE deduplicated Simple DCA heading (no shell duplicate)
    fireEvent.click(toggle)
    expect(screen.getByText('Engine Stopped')).toBeTruthy()
    expect(screen.getByText(/New buys paused/)).toBeTruthy()
    expect(screen.getAllByText('Simple DCA records need converting')).toHaveLength(1)
    expect(screen.getByRole('button', { name: 'Convert DCA' })).toBeTruthy()

    // Collapsing hides them again
    fireEvent.click(screen.getByRole('button', { name: /Show fewer/i }))
    expect(screen.queryByText('Engine Stopped')).toBeNull()
  })
})

describe('regime banners use StatusAlert ARIA roles and progressive disclosure', () => {
  it('exposes role=alert/status on all four banners and hides AuthDenied health.reason until toggled', () => {
    render(
      <BrowserRouter>
        <div data-testid="regime-banners">
          <AuthDeniedBanner
            health={{ mode: 'AUTH_DENIED', reason: '401 Unauthorized: IP 1.2.3.4 not allowlisted' }}
            handleResumeFromAuthDenied={vi.fn()}
            resumingAuth={false}
          />
          <BuysPausedBanner buysPaused cycleBuys={3} maxCycleBuys={3} isRunning isDrainingOrClosed={false} onResetCycle={vi.fn()} resettingCycle={false} cycleResetHours={0} />
          <DrawdownPausedBanner isDrawdownPaused currentDrawdownPercent={25} maxDrawdownPercent={20} exchange="coinbase" pair="BTC-USDC" onRequestResume={vi.fn()} />
          <StoppedBanner hasStatus isRunning={false} hasPriceOrPosition unreachable={false} showStopped />
        </div>
      </BrowserRouter>,
    )

    const group = screen.getByTestId('regime-banners')
    expect(within(group).getAllByRole('alert')).toHaveLength(3)
    expect(within(group).getAllByRole('status')).toHaveLength(1)
    expect(screen.queryByText('401 Unauthorized: IP 1.2.3.4 not allowlisted')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Show technical details' }))
    expect(screen.getByText('401 Unauthorized: IP 1.2.3.4 not allowlisted')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Hide technical details' }))
    expect(screen.queryByText('401 Unauthorized: IP 1.2.3.4 not allowlisted')).toBeNull()
  })
})

describe('standardized operator error formatting', () => {
  it('routes describeMutationFailure through formatOperatorErrorText by default', () => {
    const text = describeMutationFailure({ status: 503, error: 'IPC not connected (coinbase)' }, 'Action failed')
    expect(text).toContain('Coinbase engine is offline')
    expect(text).not.toContain('IPC not connected')
  })

  it('translates raw transport errors in AddFundModal', async () => {
    mockApi(['POST /api/coinbase/funds'], () => jsonReply({ error: 'Engine unavailable: IPC not connected (coinbase)' }, 503))
    render(<AddFundModal open onClose={vi.fn()} onCreated={vi.fn()} exchanges={[{ name: 'coinbase' }]} />)
    fireEvent.click(screen.getByRole('button', { name: 'Create Fund' }))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('Coinbase engine is offline')
    expect(alert.textContent).not.toContain('IPC not connected')
  })

  it('maps UpDipHeld uppercase action enums to human-readable labels', () => {
    const baseHeld = { contract: { floor: 59800, ceiling: 61800, expiryDate: '2026-11-28' }, contracts: 1, cost: 750, entryPrice: 61300, pnl: 10 }
    const { rerender } = render(<UpDipHeld held={{ ...baseHeld, decision: { action: 'CHECK_APP', reasons: [] } }} onChange={vi.fn()} />)
    expect(screen.getByTestId('up-dip-held').textContent).toContain('Check app')
    expect(screen.getByTestId('up-dip-held').textContent).not.toContain('CHECK_APP')

    rerender(<UpDipHeld held={{ ...baseHeld, decision: { action: 'HOLD', reasons: [] } }} onChange={vi.fn()} />)
    expect(screen.getByTestId('up-dip-held').textContent).toContain('Hold position')
    expect(screen.getByTestId('up-dip-held').textContent).not.toContain('HOLD')
  })
})

describe('background system snapshot error scoping', () => {
  it('maps system error events to non-sticky warnings with formatted text', () => {
    const event = { type: 'error', exchange: 'system', message: 'IPC not connected (coinbase)' }
    expect(isBackgroundSystemError(event)).toBe(true)
    const toast = tradeEventToToast(event)
    expect(toast.type).toBe('warning')
    expect(toast.sticky).toBe(false)
    expect(toast.message).toContain('Coinbase engine is offline')
    expect(toast.message).not.toContain('IPC not connected')
  })

  it('does not pin a persistent error toast over /arbitrage when a [system] snapshot error arrives', async () => {
    mockApi([
      'GET /api/exchanges',
      'GET /api/sentinel/status',
      'GET /api/legacy-dca',
      'GET /api/arbitrage/status',
      'GET /api/arbitrage/snapshot',
      'GET /api/arbitrage/alerts?limit=500',
      'GET /api/arbitrage/alerts?limit=50&offset=0',
    ], async (url) => {
      if (url === '/api/exchanges') return jsonReply({ exchanges: [] })
      if (url === '/api/sentinel/status') return jsonReply({ criticalAlerts: 0, warningAlerts: 0 })
      if (url === '/api/legacy-dca') return jsonReply({ success: true, funds: [] })
      if (url.includes('/api/arbitrage/status')) return jsonReply({ dashboardVersion: 5, status: { enabled: true, config: {} } })
      if (url.includes('/api/arbitrage/snapshot')) return jsonReply({ opportunities: [], balances: {} })
      return jsonReply({ items: [], alerts: [], total: 0 })
    })

    window.history.replaceState({}, '', '/arbitrage')
    render(<BrowserRouter><App /></BrowserRouter>)
    await screen.findByRole('heading', { level: 1, name: /Arbitrage/i })

    act(() => {
      socket.emit('trade:event', {
        type: 'error',
        exchange: 'system',
        message: 'Fund-state snapshot failed: IPC not connected (coinbase)',
      })
    })

    // No toast is pinned over /arbitrage
    const toastStack = screen.getByTestId('toast-stack')
    expect(within(toastStack).queryByRole('alert')).toBeNull()

    // Instead, a non-blocking status indicator appears in the header
    const indicator = await screen.findByTestId('background-warning-indicator')
    expect(indicator.getAttribute('role')).toBe('status')
    expect(indicator.textContent).toContain('Fund-state snapshot failed')
  })

  it('shows an auto-dismissing warning toast on a fund route for a [system] snapshot error', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    mockApi([
      'GET /api/exchanges',
      'GET /api/sentinel/status',
      'GET /api/legacy-dca',
      'GET /api/presets/aggressiveness',
      'GET /api/coinbase/regime/status?pair=BTC-USDC',
      'GET /api/coinbase/regime/config?pair=BTC-USDC',
      'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
      'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
      'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
    ], async (url) => {
      if (url === '/api/exchanges') return jsonReply({ exchanges: [{ name: 'coinbase', pair: 'BTC-USDC', productId: 'BTC-USDC' }] })
      if (url === '/api/sentinel/status') return jsonReply({ criticalAlerts: 0, warningAlerts: 0 })
      if (url === '/api/legacy-dca') return jsonReply({ success: true, funds: [] })
      if (url.includes('/presets/aggressiveness')) return jsonReply({ presets: {} })
      if (url.includes('/regime/status')) {
        return jsonReply({
          status: { isRunning: true, health: { mode: 'ACTIVE' }, regime: { mode: 'HARVEST' }, market: { lastPrice: 64000 }, position: { cycleBuys: 0, totalAsset: 0 }, pendingOrders: [], lifecycle: { lifecycle: 'active' } },
        })
      }
      if (url.includes('/regime/config')) return jsonReply({ config: { productId: 'BTC-USDC', maxCycleBuys: 3 } })
      if (url.includes('/regime/fills/cycles')) return jsonReply({ detailFills: [], fillCount: 0, fillCycleGroups: [] })
      return jsonReply({})
    })

    window.history.replaceState({}, '', '/coinbase/BTC-USDC')
    render(<BrowserRouter><App /></BrowserRouter>)
    await screen.findByRole('heading', { level: 1, name: 'Fund Dashboard' })

    act(() => {
      socket.emit('trade:event', {
        type: 'error',
        exchange: 'system',
        message: 'Snapshot retry scheduled',
      })
    })

    const toastStack = screen.getByTestId('toast-stack')
    expect(within(toastStack).getByText('Snapshot retry scheduled')).toBeTruthy()

    // Auto-dismisses after 5s (not persistent)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5500)
    })
    await waitFor(() => {
      expect(within(toastStack).queryByText('Snapshot retry scheduled')).toBeNull()
    })
  })
})
