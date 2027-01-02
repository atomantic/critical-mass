import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import LogViewer from '../src/components/LogViewer'
import TransactionsRegime from '../src/components/TransactionsRegime'
import OpenOrdersTable from '../src/components/regime/OpenOrdersTable'
import FilledOrdersSection from '../src/components/regime/FilledOrdersSection'
import PlacementIntentsPanel from '../src/components/regime/PlacementIntentsPanel'
import { ToastProvider } from '../src/components/ui/Toast'
import { BrowserRouter } from '../src/lib/router'
import {
  MAX_FILTER_QUERY_LENGTH,
  buildFundLogsHref,
  buildFundTransactionsHref,
  resolveFundFromPath,
  resolvePairFromQuery,
} from '../src/utils/fundLinks.mjs'
import { jsonReply, mockApi } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'

const { stream } = vi.hoisted(() => ({
  stream: {
    logs: [],
    evictedCount: 0,
    subscribed: true,
    connected: true,
    error: null,
    clear: vi.fn(),
    flush: vi.fn(),
    flushing: false,
    flushResult: null,
    terminal: null,
    retry: vi.fn(),
  },
}))

vi.mock('../src/hooks/useLogStream', () => ({
  useLogStream: () => stream,
}))

const LOG_ENTRIES = [
  { id: 1, timestamp: '2026-12-24T19:00:01.000Z', type: 'stdout', line: '[BTC-USDC] Placed order ord-123 at 96000' },
  { id: 2, timestamp: '2026-12-24T19:00:02.000Z', type: 'stderr', line: '[BTC-USDC] Order ord-123 rejected: timeout' },
  { id: 3, timestamp: '2026-12-24T19:00:03.000Z', type: 'stderr', line: '[ETH-USDC] Order ord-999 failed: rate limit' },
  { id: 4, timestamp: '2026-12-24T19:00:04.000Z', type: 'stdout', line: '[BTC-USDC] Heartbeat ok' },
]

describe('fundLinks URL helper', () => {
  it('builds encoded transactions and logs hrefs with consistent query params', () => {
    expect(buildFundTransactionsHref('coinbase', 'BTC-USDC', { search: 'ord/123 & 456' }))
      .toBe('/coinbase/BTC-USDC/transactions?search=ord%2F123+%26+456')
    expect(buildFundTransactionsHref('coinbase', 'BTC-USDC', { cycle: 'cycle-42', side: 'all' }))
      .toBe('/coinbase/BTC-USDC/transactions?cycle=cycle-42')
    expect(buildFundTransactionsHref('coinbase', 'BTC-USDC', { cycle: 'all' }))
      .toBe('/coinbase/BTC-USDC/transactions')
    expect(buildFundLogsHref('coinbase', 'BTC-USDC', { q: 'ord-123', errors: true, scope: 'all' }))
      .toBe('/coinbase/BTC-USDC/logs?q=ord-123&errors=1&scope=all')
    expect(buildFundTransactionsHref('', 'BTC-USDC', { search: 'x' })).toBeNull()
    expect(buildFundLogsHref('coinbase', '', { q: 'x' })).toBeNull()
  })

  it('clamps query values to MAX_FILTER_QUERY_LENGTH and parses paths/queries', () => {
    const oversized = 'a'.repeat(MAX_FILTER_QUERY_LENGTH + 50)
    const href = buildFundLogsHref('coinbase', 'BTC-USDC', { q: oversized })
    const params = new URL(href, 'http://localhost').searchParams
    expect(params.get('q')).toHaveLength(MAX_FILTER_QUERY_LENGTH)

    expect(resolveFundFromPath('/coinbase/BTC-USDC/transactions')).toEqual({ exchange: 'coinbase', pair: 'BTC-USDC' })
    expect(resolveFundFromPath('/funds/coinbase/BTC-USDC/transactions')).toEqual({ exchange: 'coinbase', pair: 'BTC-USDC' })
    expect(resolvePairFromQuery('?pair=BTC-USDC')).toBe('BTC-USDC')
  })
})

describe('LogViewer URL filter sync', () => {
  beforeEach(() => {
    stream.logs = LOG_ENTRIES
    stream.subscribed = true
    stream.connected = true
    stream.error = null
    window.history.replaceState({}, '', '/coinbase/BTC-USDC/logs')
  })

  afterEach(() => {
    vi.restoreAllMocks()
    window.history.replaceState({}, '', '/')
  })

  it('initializes search, errorsOnly, and scope from URL and filters lines immediately', () => {
    window.history.replaceState({}, '', '/coinbase/BTC-USDC/logs?q=ord-123&errors=1')
    render(
      <ToastProvider>
        <BrowserRouter>
          <LogViewer processName="critical-mass-coinbase" exchange="coinbase" pair="BTC-USDC" />
        </BrowserRouter>
      </ToastProvider>,
    )

    const searchInput = screen.getByRole('textbox', { name: 'Search logs' })
    expect(searchInput.value).toBe('ord-123')
    const errorsBtn = screen.getByRole('button', { name: /Errors only/i })
    expect(errorsBtn.getAttribute('aria-pressed')).toBe('true')

    expect(screen.getByText(/Order ord-123 rejected: timeout/)).toBeTruthy()
    expect(screen.queryByText(/Placed order ord-123/)).toBeNull()
    expect(screen.queryByText(/Order ord-999/)).toBeNull()
  })

  it('bounds incoming ?q= parameter to 200 characters', () => {
    const oversized = 'x'.repeat(250)
    window.history.replaceState({}, '', `/coinbase/BTC-USDC/logs?q=${oversized}`)
    render(
      <ToastProvider>
        <BrowserRouter>
          <LogViewer processName="critical-mass-coinbase" exchange="coinbase" pair="BTC-USDC" />
        </BrowserRouter>
      </ToastProvider>,
    )

    const searchInput = screen.getByRole('textbox', { name: 'Search logs' })
    expect(searchInput.value).toHaveLength(200)
  })

  it('bounds typed and pasted search queries to 200 characters so active filtering matches URL ?q=', () => {
    const prefix200 = 'x'.repeat(MAX_FILTER_QUERY_LENGTH)
    stream.logs = [
      { id: 1, timestamp: '2026-12-24T19:00:01.000Z', type: 'stdout', line: `[BTC-USDC] ${prefix200}A` },
      { id: 2, timestamp: '2026-12-24T19:00:02.000Z', type: 'stdout', line: '[BTC-USDC] unrelated line' },
    ]
    render(
      <ToastProvider>
        <BrowserRouter>
          <LogViewer processName="critical-mass-coinbase" exchange="coinbase" pair="BTC-USDC" />
        </BrowserRouter>
      </ToastProvider>,
    )

    const searchInput = screen.getByRole('textbox', { name: 'Search logs' })
    expect(searchInput.getAttribute('maxlength')).toBe(String(MAX_FILTER_QUERY_LENGTH))

    // Typing or pasting 201 chars (200 'x' + 'B') must clamp input, active filter, and URL equally
    fireEvent.change(searchInput, { target: { value: `${prefix200}B` } })

    const urlQ = new URLSearchParams(window.location.search).get('q')
    expect(searchInput.value).toBe(prefix200)
    expect(searchInput.value).toHaveLength(MAX_FILTER_QUERY_LENGTH)
    expect(urlQ).toBe(prefix200)
    expect(searchInput.value.trim()).toBe(urlQ)
    // Line ending in 'A' matches because the 201st char ('B') was dropped from active state too
    expect(screen.getByText(new RegExp(`${prefix200}A`))).toBeTruthy()
    expect(screen.queryByText(/unrelated line/)).toBeNull()
  })

  it('updates URL with replace: true on filter edits and does not rewrite canonical popstate URLs', () => {
    const pushSpy = vi.spyOn(window.history, 'pushState')
    const replaceSpy = vi.spyOn(window.history, 'replaceState')

    render(
      <ToastProvider>
        <BrowserRouter>
          <LogViewer processName="critical-mass-coinbase" exchange="coinbase" pair="BTC-USDC" />
        </BrowserRouter>
      </ToastProvider>,
    )

    const searchInput = screen.getByRole('textbox', { name: 'Search logs' })
    fireEvent.change(searchInput, { target: { value: 'ord-123' } })
    expect(window.location.search).toBe('?q=ord-123')

    const errorsBtn = screen.getByRole('button', { name: /Errors only/i })
    fireEvent.click(errorsBtn)
    expect(window.location.search).toBe('?q=ord-123&errors=1')

    const allScopeBtn = screen.getByRole('button', { name: /All/i })
    fireEvent.click(allScopeBtn)
    expect(window.location.search).toBe('?q=ord-123&errors=1&scope=all')
    expect(pushSpy).not.toHaveBeenCalled()
    expect(replaceSpy).toHaveBeenCalled()

    // Simulate browser back/forward popstate to an already-canonical filter URL.
    // Only the test's own replaceState call should occur — zero app rewrites.
    replaceSpy.mockClear()
    act(() => {
      window.history.replaceState({}, '', '/coinbase/BTC-USDC/logs?q=ord-999&scope=all')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })

    expect(replaceSpy).toHaveBeenCalledTimes(1)
    expect(window.location.search).toBe('?q=ord-999&scope=all')
    expect(searchInput.value).toBe('ord-999')
    expect(errorsBtn.getAttribute('aria-pressed')).toBe('false')
    expect(screen.getByText(/Order ord-999 failed/)).toBeTruthy()
  })

  it('renders standalone without RouterContext using local filter state', () => {
    render(
      <ToastProvider>
        <LogViewer processName="critical-mass" />
      </ToastProvider>,
    )
    const searchInput = screen.getByRole('textbox', { name: 'Search logs' })
    fireEvent.change(searchInput, { target: { value: 'Heartbeat' } })
    expect(searchInput.value).toBe('Heartbeat')
    expect(screen.getByText(/Heartbeat ok/)).toBeTruthy()
  })
})

describe('TransactionsRegime cycle pill toggle and inline Logs link', () => {
  const FILLS = [
    {
      tradeId: 'trd-1',
      orderId: 'ord-94f2-5544-a18c',
      timestamp: Date.UTC(2026, 11, 29, 14, 32, 18),
      cycleId: 'cycle-42',
      side: 'buy',
      size: 0.025,
      price: 93140,
      quoteAmount: 2328.5,
      fee: 2.33,
      netFee: 2.33,
      holdbackAsset: null,
      holdbackValue: null,
      pnl: null,
    },
    {
      tradeId: 'trd-2',
      orderId: 'ord-11aa-2233-7d04',
      timestamp: Date.UTC(2026, 11, 28, 11, 8, 44),
      cycleId: 'current',
      side: 'sell',
      size: 0.025,
      price: 94100,
      quoteAmount: 2352.5,
      fee: 2.35,
      netFee: 2.35,
      holdbackAsset: 0.0005,
      holdbackValue: 47.05,
      pnl: 24,
    },
  ]

  beforeEach(() => {
    fakeRealtime({ shared: true, startConnected: true })
    window.history.replaceState({}, '', '/coinbase/BTC-USDC/transactions')
  })

  afterEach(() => {
    vi.restoreAllMocks()
    window.history.replaceState({}, '', '/')
  })

  it('toggles ?cycle=<id> when clicking a Cycle pill and links each ID to Engine Logs', async () => {
    const baseQuery = 'pair=BTC-USDC&paged=true&page=0&pageSize=100&side=all'
    const tailQuery = 'sortField=timestamp&sortDir=desc&cycleOptionsPaged=true'
    mockApi([
      `GET /api/coinbase/regime/fills?${baseQuery}&cycle=all&${tailQuery}&cycleSearch=&cycleLimit=100`,
      `GET /api/coinbase/regime/fills?${baseQuery}&cycle=cycle-42&${tailQuery}&cycleSearch=&cycleLimit=100&revision=rev-1`,
      `GET /api/coinbase/regime/fills?${baseQuery}&cycle=cycle-42&${tailQuery}&cycleSearch=cycle-42&cycleLimit=100&revision=rev-1`,
      `GET /api/coinbase/regime/fills?${baseQuery}&cycle=all&${tailQuery}&cycleSearch=cycle-42&cycleLimit=100&revision=rev-1`,
      `GET /api/coinbase/regime/fills?${baseQuery}&cycle=all&${tailQuery}&cycleSearch=&cycleLimit=100&revision=rev-1`,
      'GET /api/coinbase/regime/status?pair=BTC-USDC',
    ], async (url) => {
      url = String(url)
      if (url.includes('/regime/fills?')) {
        const params = new URL(url, 'http://localhost').searchParams
        const cycle = params.get('cycle') || 'all'
        const rows = cycle === 'all' ? FILLS : FILLS.filter(f => (f.cycleId || 'current') === cycle)
        return jsonReply({
          fills: rows,
          pageInfo: { page: 0, pageCount: 1, total: rows.length, start: 1, end: rows.length, hasPrev: false, hasNext: false },
          summary: { totalBuys: 1, totalSells: 1, totalAssetBought: 0.025, totalBtcSold: 0.025, totalFees: 4.68, totalPnL: 24, totalHoldbackBtc: 0.0005, totalHoldbackValue: 47.05 },
          cycleIds: ['cycle-42'],
          revision: 'rev-1',
        })
      }
      if (url.includes('/regime/status')) return jsonReply({ status: { isDryRun: false } })
    })

    await act(async () => {
      render(
        <ToastProvider>
          <BrowserRouter>
            <TransactionsRegime exchange="coinbase" pair="BTC-USDC" />
          </BrowserRouter>
        </ToastProvider>,
      )
    })

    // Inline Logs link next to Copy button
    const logsLink = screen.getByRole('link', { name: 'View engine logs for ord-94f2-5544-a18c' })
    expect(logsLink.getAttribute('href')).toBe('/coinbase/BTC-USDC/logs?q=ord-94f2-5544-a18c')

    // Click cycle-42 pill to activate filter
    const cycleBtn = screen.getByRole('button', { name: 'Filter by cycle cycle-42' })
    expect(cycleBtn.getAttribute('aria-pressed')).toBe('false')
    await act(async () => {
      fireEvent.click(cycleBtn)
    })
    expect(window.location.search).toBe('?cycle=cycle-42')

    const activeCycleBtn = screen.getByRole('button', { name: 'Clear cycle filter cycle-42' })
    expect(activeCycleBtn.getAttribute('aria-pressed')).toBe('true')

    // Click again to reset to all
    await act(async () => {
      fireEvent.click(activeCycleBtn)
    })
    expect(window.location.search).toBe('')
  })
})

describe('OpenOrdersTable, FilledOrdersSection, and PlacementIntentsPanel cross-view links', () => {
  afterEach(() => {
    window.history.replaceState({}, '', '/')
  })

  it('links non-uncovered open order IDs and expanded buys to Transactions and Engine Logs', () => {
    const now = Date.now()
    const sellOrder = { orderId: 'tp-sell-1', type: 'take_profit', status: 'open', size: 0.01, price: 52000, placedAt: now - 60_000, estCostBasis: 500, estPnl: 19.48 }
    const entryOrder = { orderId: 'entry-buy-1', type: 'entry', status: 'open', size: 0.02, price: 49000, placedAt: now - 120_000 }
    const linkedBuy = { orderId: 'linked-buy-1', sellOrderId: 'tp-sell-1', side: 'buy', size: 0.01, price: 50000, timestamp: now - 180_000 }
    const uncovered = { id: 'body-uncovered-12345678', tier: 'moon', emoji: '🌙', tpOrderId: null, tpPrice: 0, assetQty: 0.02, costBasis: 1000, avgPrice: 50000 }

    render(
      <BrowserRouter>
        <OpenOrdersTable
          exchange="coinbase"
          pair="BTC-USDC"
          pendingOrdersList={[sellOrder, entryOrder]}
          liveFills={[linkedBuy]}
          openFillsTruncated={false}
          dryRunFilled={[]}
          isDryRun={false}
          celestialBodies={[uncovered]}
          asset="BTC"
          isRunning={true}
          openSearchId=""
          setTpEditModal={() => {}}
          setRollUpConfirm={() => {}}
        />
      </BrowserRouter>,
    )

    expect(screen.getByRole('link', { name: 'tp-sell-1' }).getAttribute('href'))
      .toBe('/coinbase/BTC-USDC/transactions?search=tp-sell-1')
    expect(screen.getByRole('link', { name: 'View engine logs for tp-sell-1' }).getAttribute('href'))
      .toBe('/coinbase/BTC-USDC/logs?q=tp-sell-1')

    expect(screen.getByRole('link', { name: 'entry-buy-1' }).getAttribute('href'))
      .toBe('/coinbase/BTC-USDC/transactions?search=entry-buy-1')
    expect(screen.getByRole('link', { name: 'View engine logs for entry-buy-1' }).getAttribute('href'))
      .toBe('/coinbase/BTC-USDC/logs?q=entry-buy-1')

    // Uncovered body remains plain text (no links in its row)
    const uncoveredRow = screen.getByText('Body 12345678').closest('tr')
    expect(within(uncoveredRow).queryByRole('link')).toBeNull()

    // Expand paired buy row and verify links
    fireEvent.click(screen.getByRole('button', { name: 'Buy details for open order tp-sell-1' }))
    expect(screen.getByRole('link', { name: 'linked-buy-1' }).getAttribute('href'))
      .toBe('/coinbase/BTC-USDC/transactions?search=linked-buy-1')
    expect(screen.getByRole('link', { name: 'View engine logs for linked-buy-1' }).getAttribute('href'))
      .toBe('/coinbase/BTC-USDC/logs?q=linked-buy-1')
  })

  it('links sell/buy order IDs and cycle headers in FilledOrdersSection even without truncation', () => {
    const liveFills = [
      {
        orderId: 'buy-ord-1',
        sellOrderId: 'sell-ord-1',
        side: 'buy',
        size: 0.01,
        price: 50000,
        quoteAmount: 500,
        fee: 0.5,
        cycleId: 'cycle-7',
        timestamp: Date.UTC(2026, 11, 20, 10, 0, 0),
      },
      {
        orderId: 'sell-ord-1',
        side: 'sell',
        size: 0.01,
        price: 52000,
        quoteAmount: 520,
        fee: 0.52,
        bodyPnl: 18.98,
        cycleId: 'cycle-7',
        timestamp: Date.UTC(2026, 11, 20, 12, 0, 0),
      },
    ]

    render(
      <BrowserRouter>
        <FilledOrdersSection
          exchange="coinbase"
          pair="BTC-USDC"
          liveFills={liveFills}
          isDryRun={false}
          dryRunFilled={[]}
          pendingOrdersList={[]}
          asset="BTC"
        />
      </BrowserRouter>,
    )

    // Cycle header links to Transactions filtered by cycle-7 even though there is no truncation
    const cycleLink = screen.getByRole('link', { name: 'View cycle #7 in Transactions' })
    expect(cycleLink.getAttribute('href')).toBe('/coinbase/BTC-USDC/transactions?cycle=cycle-7')

    // Expand cycle to check sell order links
    const cycleToggle = screen.getByRole('button', { name: /#7/ })
    if (cycleToggle.getAttribute('aria-expanded') !== 'true') {
      fireEvent.click(cycleToggle)
    }

    expect(screen.getByRole('link', { name: 'sell-ord-1' }).getAttribute('href'))
      .toBe('/coinbase/BTC-USDC/transactions?search=sell-ord-1')
    expect(screen.getByRole('link', { name: 'View engine logs for sell-ord-1' }).getAttribute('href'))
      .toBe('/coinbase/BTC-USDC/logs?q=sell-ord-1')

    // Expand sell row to check paired buy order links
    fireEvent.click(screen.getByRole('button', { name: /Buy details for filled sell sell-ord-1/ }))
    expect(screen.getByRole('link', { name: 'buy-ord-1' }).getAttribute('href'))
      .toBe('/coinbase/BTC-USDC/transactions?search=buy-ord-1')
    expect(screen.getByRole('link', { name: 'View engine logs for buy-ord-1' }).getAttribute('href'))
      .toBe('/coinbase/BTC-USDC/logs?q=buy-ord-1')
  })

  it('renders Engine Logs for clientOrderId and only offers Transactions when exchange orderId/tradeId exists', () => {
    const intents = [
      {
        id: 'intent-client-only',
        status: 'unresolved',
        needsAttention: true,
        action: 'entry',
        side: 'buy',
        size: 0.01,
        price: 95000,
        clientOrderId: 'cm-client-abc123',
        createdAt: Date.UTC(2026, 11, 29, 10, 0, 0),
        recoveryHint: 'Check the exchange before reconciling.',
      },
      {
        id: 'intent-with-exchange-order',
        status: 'unresolved',
        needsAttention: true,
        action: 'entry',
        side: 'buy',
        size: 0.01,
        price: 94500,
        clientOrderId: 'cm-client-def456',
        orderId: 'exchange-123',
        createdAt: Date.UTC(2026, 11, 29, 10, 2, 0),
        recoveryHint: 'Mapped exchange order id exists.',
      },
      {
        id: 'intent-no-ids',
        status: 'unresolved',
        needsAttention: true,
        action: 'entry',
        side: 'buy',
        size: 0.01,
        price: 94000,
        clientOrderId: '',
        createdAt: Date.UTC(2026, 11, 29, 10, 5, 0),
        recoveryHint: 'No client order id recorded.',
      },
    ]

    render(
      <BrowserRouter>
        <PlacementIntentsPanel
          placementIntents={intents}
          asset="BTC"
          exchange="coinbase"
          pair="BTC-USDC"
          pairQuery="?pair=BTC-USDC"
          addToast={vi.fn()}
          fetchStatus={vi.fn()}
          fetchFills={vi.fn()}
          quoteCurrency="USD"
        />
      </BrowserRouter>,
    )

    // Client-only intent gets Engine Logs, but NOT a misleading Transactions link
    expect(screen.getByRole('link', { name: 'View engine logs for cm-client-abc123' }).getAttribute('href'))
      .toBe('/coinbase/BTC-USDC/logs?q=cm-client-abc123')
    expect(screen.queryByRole('link', { name: 'View transactions for cm-client-abc123' })).toBeNull()

    // Intent with verified exchange orderId gets both Engine Logs (clientOrderId) and Transactions (orderId)
    expect(screen.getByRole('link', { name: 'View engine logs for cm-client-def456' }).getAttribute('href'))
      .toBe('/coinbase/BTC-USDC/logs?q=cm-client-def456')
    expect(screen.getByRole('link', { name: 'View transactions for exchange-123' }).getAttribute('href'))
      .toBe('/coinbase/BTC-USDC/transactions?search=exchange-123')

    // 3 links total: 2 Engine Logs + 1 Transactions
    expect(screen.getAllByRole('link')).toHaveLength(3)
    // Existing Adopt and Discard controls remain intact
    expect(screen.getAllByRole('button', { name: 'Adopt' })).toHaveLength(3)
    expect(screen.getAllByRole('button', { name: 'Discard' })).toHaveLength(3)
  })
})
