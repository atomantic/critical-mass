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
import { tradeEventToToast, isBackgroundSystemWarning } from '../src/utils/tradeEventToToast.mjs'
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
      'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC',
      'GET /api/coinbase/regime/config?pair=BTC-USDC',
      'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
      'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
      'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
      'GET /api/coinbase/state?pair=BTC-USDC',
    ], async (url) => {
      if (url.includes('/regime/manual-trades')) return jsonReply({ success: true, trades: [] })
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

  it('keeps gateway LegacyDcaBanner inventory visible when LegacyDcaPanel is in local retry-only error state', async () => {
    mockApi([
      'GET /api/exchanges',
      'GET /api/sentinel/status',
      'GET /api/legacy-dca',
      'GET /api/presets/aggressiveness',
      'GET /api/coinbase/regime/status?pair=BTC-USDC',
      'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC',
      'GET /api/coinbase/regime/config?pair=BTC-USDC',
      'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
      'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
      'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
      'GET /api/coinbase/state?pair=BTC-USDC',
    ], async (url) => {
      if (url.includes('/regime/manual-trades')) return jsonReply({ success: true, trades: [] })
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
            health: { mode: 'ACTIVE' },
            regime: { mode: 'HARVEST' },
            market: { lastPrice: 64000 },
            position: { cycleBuys: 0, totalAsset: 0.1, totalCostBasis: 5000 },
            risk: { isDrawdownPaused: false },
            pendingOrders: [],
            lifecycle: { lifecycle: 'active' },
          },
        })
      }
      if (url.includes('/regime/config')) {
        return jsonReply({ config: { productId: 'BTC-USDC', maxCycleBuys: 5 } })
      }
      if (url.includes('/regime/fills/cycles')) {
        return jsonReply({ detailFills: [], fillCount: 0, fillCycleGroups: [] })
      }
      if (url.includes('/api/coinbase/state')) {
        return jsonReply({ error: 'IPC not connected (coinbase)' }, 503)
      }
      return jsonReply({})
    })

    window.history.replaceState({}, '', '/coinbase/BTC-USDC')
    render(<BrowserRouter><App /></BrowserRouter>)

    // Local LegacyDcaPanel shows the retry error (Engine Stopped + LegacyDcaPanel in top 2, LegacyDcaBanner in overflow)
    await screen.findByText(/Could not check for DCA orders to upgrade/)
    const toggle = await screen.findByRole('button', { name: /Show all/i })
    fireEvent.click(toggle)

    // Gateway-known inventory in LegacyDcaBanner is NOT suppressed by the local retry-only panel
    expect(screen.getByText(/2 order records/)).toBeTruthy()
    expect(screen.getByRole('link', { name: 'coinbase/BTC-USDC' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Convert DCA' })).toBeNull()
  })
})

describe('AuthDeniedBanner for refused orders', () => {
  it('routes the exchange reason through Technical details without inline interpolation or IP allowlist advice', () => {
    const reason = 'Coinbase API 403: Order entry is disabled (PERMISSION_DENIED)'
    render(<AuthDeniedBanner health={{ mode: 'AUTH_DENIED', denialScope: 'orders', reason }} handleResumeFromAuthDenied={vi.fn()} resumingAuth={false} />)

    const banner = screen.getByRole('alert')
    expect(banner.textContent).toContain('Exchange refusing new orders')
    expect(banner.textContent).not.toContain(reason)
    expect(banner.textContent).not.toMatch(/allowlist|API key/i)

    const toggle = within(banner).getByRole('button', { name: 'Technical details' })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(banner.textContent).toContain(reason)
  })

  it('scrubs secrets and stack traces from health.reason and collapses when health.reason changes', () => {
    const rawReason = 'Coinbase API 401: Authorization: Bearer secret-jwt-token\n    at sign (/app/src/adapters/coinbase/auth.js:18:5)'
    const { rerender } = render(
      <AuthDeniedBanner
        health={{ mode: 'AUTH_DENIED', denialScope: 'orders', reason: rawReason }}
        handleResumeFromAuthDenied={vi.fn()}
        resumingAuth={false}
      />,
    )

    const banner = screen.getByRole('alert')
    expect(banner.textContent).not.toContain('secret-jwt-token')
    expect(banner.textContent).not.toContain('auth.js:18:5')

    const toggle = within(banner).getByRole('button', { name: 'Technical details' })
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(banner.textContent).toContain('Authorization: Bearer [REDACTED]')
    expect(banner.textContent).not.toContain('secret-jwt-token')
    expect(banner.textContent).not.toContain('auth.js:18:5')

    rerender(
      <AuthDeniedBanner
        health={{ mode: 'AUTH_DENIED', denialScope: 'orders', reason: 'Coinbase API 403: Account restricted' }}
        handleResumeFromAuthDenied={vi.fn()}
        resumingAuth={false}
      />,
    )
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(banner.textContent).not.toContain('Account restricted')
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

    const toggle = screen.getByRole('button', { name: 'Technical details' })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByText('401 Unauthorized: IP 1.2.3.4 not allowlisted')).toBeTruthy()

    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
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
    mockApi([
      'GET /api/coinbase/keys',
      'GET /api/presets/aggressiveness',
      'POST /api/coinbase/funds',
    ], (url, options) => {
      if (options?.method === 'POST') return jsonReply({ error: 'Engine unavailable: IPC not connected (coinbase)' }, 503)
      if (url === '/api/coinbase/keys') return jsonReply({ configured: true })
      return jsonReply({ presets: { moderate: { kFactor: 0.65, minIntervalMs: 120000 } } })
    })
    render(<AddFundModal open onClose={vi.fn()} onCreated={vi.fn()} exchanges={[{ name: 'coinbase' }]} />)
    const createButton = screen.getByRole('button', { name: 'Create Fund' })
    await waitFor(() => expect(createButton.disabled).toBe(false))
    fireEvent.click(createButton)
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
  it('positively identifies fund-state snapshot errors and keeps non-snapshot system errors as persistent errors', () => {
    const snapshotEvent = {
      type: 'error',
      exchange: 'system',
      message: 'Fund-state snapshot failed 1 time(s): IPC not connected (coinbase). Next retry in 5 min.',
      data: { kind: 'fundState', failures: 1, error: 'IPC not connected (coinbase)' },
    }
    expect(isBackgroundSystemWarning(snapshotEvent)).toBe(true)
    const snapshotToast = tradeEventToToast(snapshotEvent)
    expect(snapshotToast.type).toBe('warning')
    expect(snapshotToast.sticky).toBe(false)
    expect(snapshotToast.message).toContain('Coinbase engine is offline')
    expect(snapshotToast.message).not.toContain('IPC not connected')

    // Message-only fallback still matches an explicit fund-state snapshot error
    const messageOnlySnapshot = {
      type: 'error',
      exchange: 'system',
      message: 'Fund-state snapshot failed: IPC not connected (coinbase)',
    }
    expect(isBackgroundSystemWarning(messageOnlySnapshot)).toBe(true)

    // Scheduled full archive backup first routine retry (data.kind === 'archive', failures === 1) routes as a background warning
    const archiveEvent = {
      type: 'error',
      exchange: 'system',
      message: 'Scheduled backup failed 1 time(s): Engine coinbase is disconnected. Next retry in 5 min.',
      data: { kind: 'archive', failures: 1, error: 'Engine coinbase is disconnected' },
    }
    expect(isBackgroundSystemWarning(archiveEvent)).toBe(true)
    const archiveToast = tradeEventToToast(archiveEvent)
    expect(archiveToast.type).toBe('warning')
    expect(archiveToast.title).toBe('Scheduled backup warning')
    expect(archiveToast.sticky).toBe(false)
    expect(archiveToast.message).toContain('Coinbase engine is offline')
    expect(archiveToast.message).not.toContain('Engine coinbase is disconnected')

    // Repeated/capped scheduled archive escalation (failures > 1) stays a persistent high-severity error toast
    const escalatedArchiveEvent = {
      type: 'error',
      exchange: 'system',
      message: 'Scheduled backup failed 5 time(s): Engine coinbase is disconnected. Next retry in 1440 min.',
      data: { kind: 'archive', failures: 5, error: 'Engine coinbase is disconnected' },
    }
    expect(isBackgroundSystemWarning(escalatedArchiveEvent)).toBe(false)
    const escalatedArchiveToast = tradeEventToToast(escalatedArchiveEvent)
    expect(escalatedArchiveToast.type).toBe('error')
    expect(escalatedArchiveToast.title).toBe('[system] Error')
    expect(escalatedArchiveToast.sticky).not.toBe(false)
    expect(escalatedArchiveToast.message).toContain('Coinbase engine is offline')

    // Repeated/capped fund-state snapshot escalation (failures > 1) also stays a persistent error toast
    const escalatedSnapshotEvent = {
      type: 'error',
      exchange: 'system',
      message: 'Fund-state snapshot failed 5 time(s): disk full. Next retry in 60 min.',
      data: { kind: 'fundState', failures: 5, error: 'disk full', atCap: true },
    }
    expect(isBackgroundSystemWarning(escalatedSnapshotEvent)).toBe(false)
    const escalatedSnapshotToast = tradeEventToToast(escalatedSnapshotEvent)
    expect(escalatedSnapshotToast.type).toBe('error')
    expect(escalatedSnapshotToast.sticky).not.toBe(false)

    // At the supported 5-minute minimum interval (300,000ms === FAILURE_RETRY_MS),
    // failure #1 is already at cap (atCap: true / capReached: true) and no later
    // escalation is emitted — preserve persistent error toast visibility for both kinds.
    const minIntervalArchiveEvent = {
      type: 'error',
      exchange: 'system',
      message: 'Scheduled backup failed 1 time(s): Engine coinbase is disconnected. Next retry in 5 min.',
      data: { kind: 'archive', failures: 1, error: 'Engine coinbase is disconnected', atCap: true },
    }
    expect(isBackgroundSystemWarning(minIntervalArchiveEvent)).toBe(false)
    const minIntervalArchiveToast = tradeEventToToast(minIntervalArchiveEvent)
    expect(minIntervalArchiveToast.type).toBe('error')
    expect(minIntervalArchiveToast.title).toBe('[system] Error')
    expect(minIntervalArchiveToast.sticky).not.toBe(false)
    expect(minIntervalArchiveToast.message).toContain('Coinbase engine is offline')

    const minIntervalSnapshotEvent = {
      type: 'error',
      exchange: 'system',
      message: 'Fund-state snapshot failed 1 time(s): disk full. Next retry in 5 min.',
      data: { kind: 'fundState', failures: 1, error: 'disk full', atCap: true },
    }
    expect(isBackgroundSystemWarning(minIntervalSnapshotEvent)).toBe(false)
    const minIntervalSnapshotToast = tradeEventToToast(minIntervalSnapshotEvent)
    expect(minIntervalSnapshotToast.type).toBe('error')
    expect(minIntervalSnapshotToast.title).toBe('[system] Error')
    expect(minIntervalSnapshotToast.sticky).not.toBe(false)

    // capReached: true alias is also respected even on failure #1
    expect(isBackgroundSystemWarning({
      type: 'error',
      exchange: 'system',
      message: 'Fund-state snapshot failed 1 time(s): disk full. Next retry in 5 min.',
      data: { kind: 'fundState', failures: 1, error: 'disk full', capReached: true },
    })).toBe(false)

    // Ordinary first-retry (atCap: false) still routes as non-sticky background warning
    expect(isBackgroundSystemWarning({
      type: 'error',
      exchange: 'system',
      message: 'Scheduled backup failed 1 time(s): disk full. Next retry in 5 min.',
      data: { kind: 'archive', failures: 1, error: 'disk full', atCap: false },
    })).toBe(true)
    expect(isBackgroundSystemWarning({
      type: 'error',
      exchange: 'system',
      message: 'Fund-state snapshot failed 1 time(s): disk full. Next retry in 5 min.',
      data: { kind: 'fundState', failures: 1, error: 'disk full', atCap: false },
    })).toBe(true)

    // Message-only scheduled backup fallback matches first routine retry, but escalates repeated or uncounted failures
    const messageOnlyArchive = {
      type: 'error',
      exchange: 'system',
      message: 'Scheduled backup failed 1 time(s): disk full. Next retry in 5 min.',
    }
    expect(isBackgroundSystemWarning(messageOnlyArchive)).toBe(true)

    const messageOnlyArchiveEscalation = {
      type: 'error',
      exchange: 'system',
      message: 'Scheduled backup failed 4 time(s): disk full. Next retry in 1440 min.',
    }
    expect(isBackgroundSystemWarning(messageOnlyArchiveEscalation)).toBe(false)

    const messageOnlyArchiveUncounted = {
      type: 'error',
      exchange: 'system',
      message: 'Scheduled backup failed: disk full',
    }
    expect(isBackgroundSystemWarning(messageOnlyArchiveUncounted)).toBe(false)

    // Explicit unrelated kind stays a persistent error even if the message mentions "fund-state snapshot"
    const unrelatedKindEvent = {
      type: 'error',
      exchange: 'system',
      message: 'System service failed: waiting on fund-state snapshot lock',
      data: { kind: 'gateway', failures: 1 },
    }
    expect(isBackgroundSystemWarning(unrelatedKindEvent)).toBe(false)

    // Generic [system] error without snapshot metadata or label stays a standard error toast
    const genericSystemEvent = {
      type: 'error',
      exchange: 'system',
      message: 'IPC not connected (coinbase)',
    }
    expect(isBackgroundSystemWarning(genericSystemEvent)).toBe(false)
    const genericToast = tradeEventToToast(genericSystemEvent)
    expect(genericToast.type).toBe('error')
    expect(genericToast.title).toBe('[system] Error')
    expect(genericToast.message).toContain('Coinbase engine is offline')
  })

  it('routes [system] fund-state snapshot errors to header status on /arbitrage while keeping non-snapshot system errors as toasts', async () => {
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
        message: 'Fund-state snapshot failed 1 time(s): IPC not connected (coinbase). Next retry in 5 min.',
        data: { kind: 'fundState', failures: 1, error: 'IPC not connected (coinbase)' },
      })
    })

    // No toast is pinned over /arbitrage for a fund-state snapshot error
    const toastStack = screen.getByTestId('toast-stack')
    expect(within(toastStack).queryByRole('alert')).toBeNull()

    // Instead, a non-blocking status indicator appears in the header
    const indicator = await screen.findByTestId('background-warning-indicator')
    expect(indicator.getAttribute('role')).toBe('status')
    expect(indicator.textContent).toContain('Fund-state snapshot failed')

    // Scheduled backup retries ALSO route to the non-blocking header warning instead of a red toast
    act(() => {
      socket.emit('trade:event', {
        type: 'error',
        exchange: 'system',
        message: 'Scheduled backup failed 1 time(s): Engine coinbase is disconnected. Next retry in 5 min.',
        data: { kind: 'archive', failures: 1, error: 'Engine coinbase is disconnected' },
      })
    })
    expect(within(toastStack).queryByRole('alert')).toBeNull()
    expect(indicator.textContent).toContain('Scheduled backup failed 1 time(s): Coinbase engine is offline')

    // A generic non-backup [system] error STILL raises a persistent error toast
    act(() => {
      socket.emit('trade:event', {
        type: 'error',
        exchange: 'system',
        message: 'Disk quota exceeded on gateway host',
      })
    })
    const alertToast = await within(toastStack).findByRole('alert')
    expect(alertToast.textContent).toContain('[system] Error')
    expect(alertToast.textContent).toContain('Disk quota exceeded on gateway host')
  })

  it('shows an auto-dismissing warning toast on a fund route for a [system] snapshot error', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    mockApi([
      'GET /api/exchanges',
      'GET /api/sentinel/status',
      'GET /api/legacy-dca',
      'GET /api/presets/aggressiveness',
      'GET /api/coinbase/regime/status?pair=BTC-USDC',
      'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC',
      'GET /api/coinbase/regime/config?pair=BTC-USDC',
      'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
      'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
      'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
    ], async (url) => {
      if (url === '/api/exchanges') return jsonReply({ exchanges: [{ name: 'coinbase', pair: 'BTC-USDC', productId: 'BTC-USDC' }] })
      if (url === '/api/sentinel/status') return jsonReply({ criticalAlerts: 0, warningAlerts: 0 })
      if (url.includes('/manual-trades')) return jsonReply({ success: true, trades: [] })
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
        message: 'Fund-state snapshot failed 1 time(s): Snapshot retry scheduled',
        data: { kind: 'fundState', failures: 1, error: 'Snapshot retry scheduled' },
      })
    })

    const toastStack = screen.getByTestId('toast-stack')
    expect(within(toastStack).getByText(/Snapshot retry scheduled/)).toBeTruthy()

    // Auto-dismisses after 5s (not persistent)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5500)
    })
    await waitFor(() => {
      expect(within(toastStack).queryByText(/Snapshot retry scheduled/)).toBeNull()
    })
  })
})
