import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { renderWithToasts } from './renderWithToasts'
import { jsonReply, mockApi } from './fixtures/vitestApi'
import TransactionsRegime from '../src/components/TransactionsRegime'
import NotificationsConfig from '../src/components/NotificationsConfig'
import SentinelDashboard from '../src/components/sentinel/Dashboard'
import ArbitrageDashboard from '../src/components/arbitrage/Dashboard'
import BackupRestore from '../src/components/BackupRestore'
import ScrollableTableRegion from '../src/components/ui/ScrollableTableRegion'
import LogViewer from '../src/components/LogViewer'

const { logStream } = vi.hoisted(() => ({
  logStream: {
    logs: [{ id: 1, timestamp: '2026-10-20T03:04:31.636Z', level: 'info', message: '[TAILING] Tailing last 500 lines' }],
    subscribed: true,
    error: null,
    terminal: null,
    clear: vi.fn(),
    flush: vi.fn(),
    flushing: false,
    flushResult: null,
    retry: vi.fn(),
  },
}))

vi.mock('../src/hooks/useLogStream', () => ({
  useLogStream: () => logStream,
}))

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('TransactionsRegime async state & empty handling', () => {
  it('shows pending reload state on filter change, hides empty ledger copy on server error, and resets zero-match filters', async () => {
    let resolveBuys
    let requestCount = 0
    const sampleFill = {
      tradeId: 't-1',
      orderId: 'o-1',
      timestamp: '2026-10-20T12:00:00Z',
      cycleId: 'cycle-1',
      side: 'sell',
      size: 0.01,
      price: 50000,
      quoteAmount: 500,
      fee: 1,
      holdbackAsset: null,
      pnl: 15,
    }
    const baseSummary = {
      totalBuys: 0,
      totalSells: 1,
      totalAssetBought: 0,
      totalBtcSold: 0.01,
      totalFees: 1,
      totalPnL: 15,
      totalHoldbackBtc: 0,
      totalHoldbackValue: 0,
    }

    const fillsUrl = (side, revision) => {
      const q = new URLSearchParams({
        pair: 'BTC-USDC',
        paged: 'true',
        page: '0',
        pageSize: '100',
        side,
        cycle: 'all',
        sortField: 'timestamp',
        sortDir: 'desc',
        cycleOptionsPaged: 'true',
        cycleSearch: '',
        cycleLimit: '100',
      })
      if (revision) q.set('revision', revision)
      return `GET /api/coinbase/regime/fills?${q}`
    }

    mockApi([
      'GET /api/coinbase/regime/status?pair=BTC-USDC',
      fillsUrl('all'),
      fillsUrl('buy', 'rev-1'),
      fillsUrl('all', 'rev-2'),
      'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC',
    ], async (url) => {
      if (url.includes('/regime/status')) {
        return jsonReply({ running: true, isDryRun: false })
      }
      if (url.includes('/manual-trades')) {
        return jsonReply({ trades: [] })
      }
      requestCount += 1
      const parsed = new URL(url, 'http://localhost')
      const side = parsed.searchParams.get('side')
      if (side === 'buy') {
        const { promise, resolve } = Promise.withResolvers()
        resolveBuys = () => resolve(jsonReply({
          revision: 'rev-2',
          fills: [],
          summary: { ...baseSummary, totalSells: 0 },
          pageInfo: { page: 0, pageCount: 1, total: 0, start: 0, end: 0, hasPrev: false, hasNext: false },
          cycleIds: ['cycle-1'],
        }))
        return promise
      }
      if (side === 'sell') {
        return jsonReply({ error: 'Ledger read timed out' }, 500)
      }
      return jsonReply({
        revision: 'rev-1',
        fills: [sampleFill],
        summary: baseSummary,
        pageInfo: { page: 0, pageCount: 1, total: 1, start: 1, end: 1, hasPrev: false, hasNext: false },
        cycleIds: ['cycle-1'],
      })
    })

    renderWithToasts(<TransactionsRegime exchange="coinbase" pair="BTC-USDC" productId="BTC-USDC" />)
    await screen.findByText('SELL')

    // Switch to Buys -> stays mounted and shows pending indicator while request is in flight.
    fireEvent.click(screen.getByRole('button', { name: 'Buys' }))
    expect(await screen.findByText('Updating...')).toBeTruthy()
    expect(screen.getByText('SELL')).toBeTruthy()

    await act(async () => { resolveBuys() })
    const emptyState = (await screen.findByText('No transactions match this filter.')).parentElement

    // The empty state's own Reset filters button (the toolbar has one too) returns to All and reloads.
    fireEvent.click(within(emptyState).getByRole('button', { name: 'Reset filters' }))
    await screen.findByText('SELL')
    expect(requestCount).toBeGreaterThanOrEqual(3)
  })

  it('hides default empty ledger copy when a non-offline server error occurs', async () => {
    const fillsQuery = new URLSearchParams({
      pair: 'BTC-USDC',
      paged: 'true',
      page: '0',
      pageSize: '100',
      side: 'all',
      cycle: 'all',
      sortField: 'timestamp',
      sortDir: 'desc',
      cycleOptionsPaged: 'true',
      cycleSearch: '',
      cycleLimit: '100',
    })
    mockApi([
      'GET /api/coinbase/regime/status?pair=BTC-USDC',
      `GET /api/coinbase/regime/fills?${fillsQuery}`,
      'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC',
    ], async (url) => {
      if (url.includes('/regime/status')) {
        return jsonReply({ running: true, isDryRun: false })
      }
      if (url.includes('/manual-trades')) {
        return jsonReply({ trades: [] })
      }
      return jsonReply({ error: 'Gateway database unavailable' }, 500)
    })

    renderWithToasts(<TransactionsRegime exchange="coinbase" pair="BTC-USDC" productId="BTC-USDC" />)
    expect(await screen.findByText(/Gateway database unavailable/)).toBeTruthy()
    expect(screen.queryByText(/Start the regime engine to begin trading/)).toBeNull()
  })
})

describe('NotificationsConfig stats skeleton and inline error alert', () => {
  const sampleConfig = {
    enabled: true,
    telegram: { botToken: '****1234', chatId: '123456' },
    rateLimitMs: 5000,
    dailySummaryEnabled: true,
    dailySummaryHour: 9,
    timezone: 'UTC',
    quietHours: { enabled: false, start: 22, end: 7 },
    events: {},
  }

  it('renders four skeleton stat cards while stats load, then populates values', async () => {
    let resolveStats
    mockApi([
      'GET /api/notifications/config',
      'GET /api/notifications/stats',
    ], async (url) => {
      if (url === '/api/notifications/config') return jsonReply(sampleConfig)
      const { promise, resolve } = Promise.withResolvers()
      resolveStats = () => resolve(jsonReply({
        isRunning: true,
        sent: 42,
        errors: 0,
        queueDepth: 1,
        lastSentAt: null,
      }))
      return promise
    })

    renderWithToasts(<NotificationsConfig />)
    const skeletonGroup = await screen.findByRole('status', { name: 'Loading notification statistics' })
    expect(skeletonGroup.querySelectorAll('[aria-hidden="true"]')).toHaveLength(4)

    await act(async () => { resolveStats() })
    expect(await screen.findByRole('group', { name: 'Notification statistics' })).toBeTruthy()
    expect(screen.getByText('42')).toBeTruthy()
  })

  it('shows an inline error alert with Retry when /api/notifications/stats fails', async () => {
    let attempts = 0
    mockApi([
      'GET /api/notifications/config',
      'GET /api/notifications/stats',
    ], async (url) => {
      if (url === '/api/notifications/config') return jsonReply(sampleConfig)
      attempts += 1
      if (attempts === 1) return jsonReply({ error: 'Stats store offline' }, 503)
      return jsonReply({ isRunning: true, sent: 7, errors: 0, queueDepth: 0, lastSentAt: null })
    })

    renderWithToasts(<NotificationsConfig />)
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('Stats store offline')

    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('7')).toBeTruthy()
    expect(attempts).toBe(2)
  })
})

describe('SentinelDashboard skeletons, filter reset, and wrap-safe metrics', () => {
  it('shows loading skeletons on Feeds & Settings tab while status is loading', async () => {
    let resolveStatus
    mockApi([
      'GET /api/sentinel/status',
      'GET /api/sentinel/alerts?limit=50',
    ], async (url) => {
      if (url.startsWith('/api/sentinel/alerts')) return jsonReply({ items: [] })
      const { promise, resolve } = Promise.withResolvers()
      resolveStatus = () => resolve(jsonReply({
        running: true,
        pollCount: 3,
        totalAlerts: 1,
        activeAlerts: 1,
        config: {
          enabled: true,
          feeds: [{ name: 'CoinDesk', url: 'https://example.com/rss', enabled: true }],
          pollIntervalMs: 300_000,
          maxAlerts: 200,
          aiClassification: { enabled: false, maxPerHour: 10 },
          keywords: { critical: [], warning: [], info: [] },
        },
      }))
      return promise
    })

    renderWithToasts(<SentinelDashboard />)
    fireEvent.click(await screen.findByRole('tab', { name: /Feeds & Settings/ }))

    expect(await screen.findByText('Loading RSS feeds...')).toBeTruthy()
    expect(screen.getByText('Loading sentinel settings...')).toBeTruthy()

    await act(async () => { resolveStatus() })
    expect(await screen.findByText('CoinDesk')).toBeTruthy()
    expect(await screen.findByRole('heading', { name: 'Sentinel Settings' })).toBeTruthy()
  })

  it('uses wrap-safe flex gap on metrics and provides a reset action on empty alert filters', async () => {
    mockApi([
      'GET /api/sentinel/status',
      'GET /api/sentinel/alerts?limit=50',
      'GET /api/sentinel/alerts?limit=50&severity=critical',
    ], async (url) => {
      if (url === '/api/sentinel/status') {
        return jsonReply({
          running: true,
          pollCount: 5,
          totalAlerts: 1,
          activeAlerts: 1,
          config: {
            enabled: true,
            feeds: [{ name: 'CoinDesk', url: 'https://example.com/rss', enabled: true }],
            pollIntervalMs: 300_000,
            maxAlerts: 200,
            aiClassification: { enabled: false, maxPerHour: 10 },
            keywords: { critical: [], warning: [], info: [] },
          },
        })
      }
      if (url.includes('severity=critical')) return jsonReply({ items: [], total: 0 })
      return jsonReply({
        items: [{ id: 'a1', severity: 'info', title: 'Market update', source: 'CoinDesk', dismissed: false }],
        total: 1,
      })
    })

    renderWithToasts(<SentinelDashboard />)
    const pollsMetric = await screen.findByText('Polls: 5')
    expect(pollsMetric.parentElement.className).toContain('flex-wrap')
    expect(pollsMetric.parentElement.className).toContain('gap-x-4')
    expect(pollsMetric.parentElement.className).not.toContain('space-x-4')

    fireEvent.change(screen.getByLabelText('Alert filter'), { target: { value: 'critical' } })
    expect(await screen.findByText('No matching alerts.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Show all alerts' }))
    expect(await screen.findByText('Market update')).toBeTruthy()
  })
})

describe('ArbitrageDashboard settings error panel and Load more spinner', () => {
  it('shows a retryable error panel on the Settings tab when initial load fails', async () => {
    let attempts = 0
    mockApi([
      'GET /api/arbitrage/status',
      'GET /api/arbitrage/alerts?limit=500',
      'GET /api/arbitrage/snapshot',
    ], async (url) => {
      if (url === '/api/arbitrage/status') {
        attempts += 1
        if (attempts === 1) return jsonReply({ error: 'Arbitrage service unreachable' }, 503)
        return jsonReply({
          running: false,
          pollCount: 0,
          openOpportunities: 0,
          venues: [],
          config: {
            enabled: false,
            homeCurrency: 'USD',
            pollIntervalMs: 60000,
            alertMinNetBps: 50,
            alertMinEdgeUsd: 10,
            orderSizeUsd: 1000,
            minTopBookUsd: 500,
            maxSpreadBps: 25,
            quoteCurrencies: ['USD', 'EUR'],
            referenceFx: { enabled: false, refreshMs: 3600000 },
            venues: {},
          },
        })
      }
      if (url.startsWith('/api/arbitrage/alerts')) return jsonReply({ items: [], total: 0 })
      return jsonReply({ venues: {} })
    })

    renderWithToasts(<ArbitrageDashboard />)
    fireEvent.click(await screen.findByRole('tab', { name: /Settings/ }))

    const settingsPanel = screen.getByRole('tabpanel', { name: /Settings/ })
    expect(await within(settingsPanel).findByText(/Could not load alert settings/)).toBeTruthy()
    fireEvent.click(within(settingsPanel).getByRole('button', { name: 'Retry' }))

    expect(await within(settingsPanel).findByLabelText('Home currency')).toBeTruthy()
  })

  it('sets loading spinner state on Load more button while fetching next alert page', async () => {
    let resolvePage2
    mockApi([
      'GET /api/arbitrage/status',
      'GET /api/arbitrage/alerts?limit=500',
      'GET /api/arbitrage/alerts?limit=500&offset=1',
      'GET /api/arbitrage/snapshot',
    ], async (url) => {
      if (url === '/api/arbitrage/status') {
        return jsonReply({ running: true, pollCount: 1, openOpportunities: 0, venues: [], config: { enabled: true } })
      }
      if (url.includes('offset=1')) {
        const { promise, resolve } = Promise.withResolvers()
        resolvePage2 = () => resolve(jsonReply({
          items: [
            { id: '2', status: 'closed', kind: 'arbitrage', venue: 'coinbase', buyPair: 'BTC/GBP', sellPair: 'BTC/USD', netBps: 55, openedAt: '2026-10-20T00:05:00Z' },
          ],
          total: 2,
        }))
        return promise
      }
      if (url.startsWith('/api/arbitrage/alerts')) {
        return jsonReply({
          items: [
            { id: '1', status: 'closed', kind: 'arbitrage', venue: 'coinbase', buyPair: 'BTC/USD', sellPair: 'BTC/EUR', netBps: 60, openedAt: '2026-10-20T00:00:00Z' },
          ],
          total: 2,
        })
      }
      return jsonReply({ venues: {} })
    })

    renderWithToasts(<ArbitrageDashboard />)
    const loadMore = await screen.findByRole('button', { name: 'Load more' })
    fireEvent.click(loadMore)

    await waitFor(() => expect(loadMore.getAttribute('aria-busy')).toBe('true'))
    expect(loadMore.getAttribute('aria-disabled')).toBe('true')

    await act(async () => { resolvePage2() })
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull())
  })
})

describe('BackupRestore compatibility inline retry', () => {
  it('offers an inline Retry button in the compatibility error alert instead of telling operators to reopen', async () => {
    let compatCalls = 0
    mockApi([
      'GET /api/backups',
      'GET /api/backups/backup-1.zip/compatibility',
    ], async (url) => {
      if (url.endsWith('/compatibility')) {
        compatCalls += 1
        if (compatCalls === 1) return jsonReply({ error: 'Archive index busy' }, 503)
        return jsonReply({ success: true, compatible: true, legacy: false })
      }
      return jsonReply({
        config: { enabled: true, intervalMs: 86_400_000 },
        backups: [{ filename: 'backup-1.zip', sizeBytes: 1024, createdAt: '2026-10-20T00:00:00Z' }],
        fundStateBackups: [],
      })
    })

    renderWithToasts(<BackupRestore />)
    fireEvent.click(await screen.findByRole('tab', { name: /Full Archives/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Restore backup-1.zip' }))

    const dialog = await screen.findByRole('dialog')
    const alert = await within(dialog).findByRole('alert')
    expect(alert.textContent).toContain('Could not check archive compatibility: Archive index busy.')
    expect(alert.textContent).not.toContain('Reopen this dialog to retry')

    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Confirm Restore' }).disabled).toBe(false))
    expect(compatCalls).toBe(2)
  })
})

describe('ScrollableTableRegion horizontal scroll edge cues', () => {
  it('tracks horizontal scroll edges, applies fade mask, and renders mobile scroll cue when overflowing', () => {
    let resizeCallback = null
    vi.stubGlobal('ResizeObserver', class MockResizeObserver {
      constructor(cb) { resizeCallback = cb }
      observe() {}
      disconnect() {}
    })

    const { container } = render(
      <ScrollableTableRegion aria-label="Overview table">
        <table><tbody><tr><td>Wide content</td></tr></tbody></table>
      </ScrollableTableRegion>,
    )
    const region = container.firstElementChild
    Object.defineProperty(region, 'clientWidth', { configurable: true, value: 337 })
    Object.defineProperty(region, 'scrollWidth', { configurable: true, value: 1288 })
    Object.defineProperty(region, 'clientHeight', { configurable: true, value: 200 })
    Object.defineProperty(region, 'scrollHeight', { configurable: true, value: 200 })
    region.scrollLeft = 0

    act(() => { resizeCallback([]) })
    expect(region.getAttribute('data-scroll-left')).toBeNull()
    expect(region.getAttribute('data-scroll-right')).toBe('true')
    expect(region.style.maskImage).toContain('linear-gradient')
    const cue = container.querySelector('[data-scroll-cue="true"]')
    expect(cue).toBeTruthy()
    expect(cue.textContent).toContain('Swipe to scroll →')

    // Mid-scroll shows both left and right edges
    region.scrollLeft = 400
    fireEvent.scroll(region)
    expect(region.getAttribute('data-scroll-left')).toBe('true')
    expect(region.getAttribute('data-scroll-right')).toBe('true')
    expect(container.querySelector('[data-scroll-cue="true"]').textContent).toContain('← Swipe to scroll →')

    // End of scroll shows only left edge
    region.scrollLeft = 951
    fireEvent.scroll(region)
    expect(region.getAttribute('data-scroll-left')).toBe('true')
    expect(region.getAttribute('data-scroll-right')).toBeNull()
    expect(container.querySelector('[data-scroll-cue="true"]').textContent).toContain('← Swipe to scroll')
  })
})

describe('LogViewer mobile toolbar touch targets and layout', () => {
  it('uses 44px mobile touch target classes on search input and Lines select and wraps actions cleanly', () => {
    render(<LogViewer processName="critical-mass" />)

    const searchInput = screen.getByLabelText('Search logs')
    expect(searchInput.className).toContain('min-h-11')
    expect(searchInput.className).toContain('md:pointer-fine:min-h-6')

    const linesSelect = screen.getByLabelText('Lines:')
    expect(linesSelect.className).toContain('min-h-11')
    expect(linesSelect.className).toContain('md:pointer-fine:min-h-6')

    const actionsBar = screen.getByTestId('log-viewer-actions')
    expect(actionsBar.className).toContain('flex-wrap')
    for (const label of ['Copy', 'Download', 'Clear view', 'Fullscreen', 'Wrap', 'More']) {
      expect(within(actionsBar).getByRole('button', { name: label })).toBeTruthy()
    }
    expect(within(actionsBar).queryByRole('button', { name: 'Flush' })).toBeNull()
  })
})
