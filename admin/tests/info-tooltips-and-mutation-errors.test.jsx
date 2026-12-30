import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, renderHook, act, screen, within } from '@testing-library/react'
import SignalBanner from '../src/components/updown/SignalBanner'
import TimeframeGrid from '../src/components/updown/TimeframeGrid'
import ArbitrageDashboard from '../src/components/arbitrage/Dashboard'
import OpenOrdersTable from '../src/components/regime/OpenOrdersTable'
import FilledOrdersSection from '../src/components/regime/FilledOrdersSection'
import useRegimeDashboardActions from '../src/components/regime/useRegimeDashboardActions'
import FillRecalculation from '../src/components/regime/FillRecalculation'
import PlacementIntentsPanel from '../src/components/regime/PlacementIntentsPanel'
import LogViewer from '../src/components/LogViewer'
import { ToastProvider } from '../src/components/ui/Toast'
import { renderWithToasts } from './renderWithToasts'
import { fakeRealtime } from './fixtures/fakeRealtime'
import { mockApi } from './fixtures/vitestApi'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function assertNoNonFocusableTitleAttrs(container) {
  const withTitle = [...container.querySelectorAll('[title]')].filter(
    el => !['BUTTON', 'A', 'INPUT', 'SELECT', 'TEXTAREA'].includes(el.tagName)
  )
  expect(withTitle.map(el => ({ tag: el.tagName, title: el.getAttribute('title') }))).toEqual([])
}

describe('UpDown SignalBanner and TimeframeGrid InfoTooltips and inline risk sub-labels', () => {
  it('surfaces inline risk sub-labels and opens/dismisses InfoTooltips on SignalBanner', () => {
    const indicators = {
      type: 'BUY',
      action: 'HOLD',
      source: 'composite-hold',
      score: 18,
      confidence: 0.72,
      compositeHold: { entryPrice: 50000, targetPrice: 50400, since: 1 },
      flushSetup: { phase: 'active', flushLow: 49200, entryPrice: 49800, targetPrice: 50400, stopPrice: 49400 },
      trendGate: { open: false, price: 50000, sma: 52000, period: 50, pctFromSma: -3.85 },
      dailyRsi: 24,
      volRegime: { regime: 'compressed', ratio: 0.55 },
      timeframes: {},
    }
    const { container } = render(
      <SignalBanner signal={null} indicators={indicators} position={{ side: 'LONG', contracts: 1 }} />
    )

    // Visible inline risk sub-labels (not hidden behind hover)
    expect(screen.getByText('No stop loss')).toBeTruthy()
    expect(screen.getByText('Unproven')).toBeTruthy()
    expect(screen.getByText('No new UP entries')).toBeTruthy()

    // Open HOLDING tooltip via InfoTooltip button and dismiss with Escape
    fireEvent.click(screen.getByRole('button', { name: 'Holding details' }))
    const tooltip = screen.getByRole('tooltip')
    expect(tooltip.textContent).toContain('no stop loss')
    expect(tooltip.textContent).toContain('$50,000')
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('tooltip')).toBeNull()

    // Open GATE CLOSED tooltip
    fireEvent.click(screen.getByRole('button', { name: 'Long gate closed details' }))
    expect(screen.getByRole('tooltip').textContent).toContain('no new UP entries')
    fireEvent.keyDown(document, { key: 'Escape' })

    assertNoNonFocusableTitleAttrs(container)
  })

  it('renders all nine SignalPill variants with expected borders, risk tags, wrappers, and InfoTooltip labels', () => {
    const baseIndicators = {
      type: 'BUY',
      action: 'HOLD',
      source: 'composite-hold',
      score: 18,
      confidence: 0.72,
      timeframes: {},
      flushSetup: { phase: 'armed', flushLow: 49200, armedMetrics: { dropPct: 2.1, belowDailyPct: 3.4, rsi: 19 } },
      compositeHold: { entryPrice: 50000, targetPrice: 50400, since: 1 },
      confluence: { agreeing: 4, totalDirectional: 9, quality: 'selective' },
      trendFilter: { trendBias: 'bullish' },
      trendGate: { open: false, reason: 'bearish tape' },
      dailySMA: { sma50: 51000, sma100: 50000, sma200: 49000, priceVsSMA200: 2.5, trend: 'bullish', goldenCross: true },
      volatility: { ratio: 1.8 },
    }
    const { rerender } = render(<SignalBanner signal={null} indicators={baseIndicators} />)

    // Non-risk pills: StatusBadge border + default wrapper gap-1 + InfoTooltip label
    for (const [text, badgeClass, tooltipLabel] of [
      ['FLUSH ARMED', 'font-bold', 'Flush armed details'],
      ['4 TF · Selective', 'font-bold', 'Confluence details'],
      ['BULL', 'font-bold', 'Trend bias details'],
      ['Golden Cross', 'font-medium', 'Golden Cross details'],
      ['1.8x High', 'font-mono', 'Volatility details'],
    ]) {
      const badge = screen.getByText(text)
      expect(badge.tagName).toBe('SPAN')
      expect(badge.className).toContain('border')
      expect(badge.className).toContain(badgeClass)
      expect(badge.parentElement.className).toBe('inline-flex items-center gap-1')
      expect(screen.getByRole('button', { name: tooltipLabel })).toBeTruthy()
    }

    // Risk-tagged pills: red (No stop loss) and amber (No new UP entries) with gap-1.5 flex-wrap
    const holdingTag = screen.getByText('No stop loss')
    expect(holdingTag.className).toContain('border-red-600/60')
    expect(holdingTag.parentElement.className).toBe('inline-flex items-center gap-1.5 flex-wrap')
    expect(screen.getByRole('button', { name: 'Holding details' })).toBeTruthy()

    const gateTag = screen.getByText('No new UP entries')
    expect(gateTag.className).toContain('border-amber-600/60')
    expect(gateTag.parentElement.className).toBe('inline-flex items-center gap-1.5 flex-wrap')
    expect(screen.getByRole('button', { name: 'Long gate closed details' })).toBeTruthy()

    // Remaining pill variants: DIP BUY (amber Unproven) and FLAT trend bias
    rerender(
      <SignalBanner
        signal={null}
        indicators={{
          ...baseIndicators,
          flushSetup: { phase: 'active', flushLow: 49200, entryPrice: 49800, targetPrice: 50400, stopPrice: 49400 },
          trendFilter: { trendBias: 'neutral' },
        }}
      />,
    )

    const unprovenTag = screen.getByText('Unproven')
    expect(unprovenTag.className).toContain('border-amber-600/60')
    expect(unprovenTag.parentElement.className).toBe('inline-flex items-center gap-1.5 flex-wrap')
    expect(screen.getByRole('button', { name: 'Dip buy details' })).toBeTruthy()

    const flatBadge = screen.getByText('FLAT')
    expect(flatBadge.tagName).toBe('SPAN')
    expect(flatBadge.className).toContain('border')
    expect(flatBadge.parentElement.className).toBe('inline-flex items-center gap-1')
    expect(screen.getByRole('button', { name: 'Trend bias details' })).toBeTruthy()
  })

  it('replaces hover-only titles in TimeframeGrid with InfoTooltips', () => {
    const indicators = {
      timeframes: {
        '1h': {
          score: 35,
          strength: 0.75,
          candleCount: 18,
          volume: { surge: true, ratio: 2.4 },
          divergence: { type: 'bullish', indicator: 'RSI' },
          momentum: { label: 'ACCEL UP', roc: 0.6 },
        },
        '5m': { score: -25, strength: 0.6, candleCount: 60 },
      },
    }
    const { container } = render(
      <TimeframeGrid
        indicators={indicators}
        tickMomentum={{ direction: 'up', magnitude: 8.5, velocity: 12.3 }}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: '1h timeframe details' }))
    const tfTip = screen.getByRole('tooltip')
    expect(tfTip.textContent).toContain('Weighted score: 35.0')
    expect(tfTip.textContent).toContain('18 candles (need 35 for MACD)')
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('tooltip')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Tick momentum details' }))
    expect(screen.getByRole('tooltip').textContent).toContain('Real-time tick momentum')
    fireEvent.keyDown(document, { key: 'Escape' })

    fireEvent.click(screen.getByRole('button', { name: 'Alignment summary details' }))
    expect(screen.getByRole('tooltip').textContent).toContain('Count of timeframes pointing up/down/neutral')
    fireEvent.keyDown(document, { key: 'Escape' })

    assertNoNonFocusableTitleAttrs(container)
  })
})

describe('Arbitrage Dashboard InfoTooltips and operator error formatting', () => {
  it('replaces VenueCard hover titles with InfoTooltips and formats raw IPC status errors', async () => {
    const config = {
      enabled: true, pollIntervalMs: 60000, notionalUsd: 1000, alertMinNetBps: 50, minAlertNotionalUsd: 500,
      dislocationAlertBps: 300, confirmPolls: 2, closeAfterPolls: 3,
      bookDepth: 50, maxAlerts: 500, quoteCurrencies: ['USD', 'EUR'],
      referenceFx: { enabled: false, refreshMs: 300000 },
      venues: { kraken: { enabled: true, takerFeeBps: 40 } },
    }
    const status = {
      success: true, running: true, enabled: true, pollCount: 3, lastPollAt: new Date().toISOString(), openOpportunities: 0,
      referenceFx: { enabled: false },
      venues: [{ id: 'kraken', label: 'Kraken', enabled: true, takerFeeBps: 40, ok: false, error: 'IPC request timeout', at: new Date().toISOString() }],
      config,
    }
    const snapshot = {
      success: true,
      venues: {
        kraken: {
          id: 'kraken', label: 'Kraken', ok: true, failedBooks: [],
          analysis: {
            home: 'USD', medianImplied: 96000, notionalUsd: 1000, unconvertible: [],
            pairs: [
              { symbol: 'XXBTZUSD', pair: 'BTC/USD', bid: 95990, ask: 96010, impliedMid: 96000, deviationBps: 0, conversionSource: 'home', conversionPath: [], priceBasis: 'executable', edgeBps: -80, spreadBps: 0 },
              { symbol: 'btceur', pair: 'BTC/EUR', bid: 59051, ask: 77600, impliedMid: 75090, deviationBps: 2479, conversionSource: 'external', conversionPath: null, priceBasis: 'indicative', edgeBps: 741, edgeSide: 'sell', spreadBps: 2716 },
            ],
            routes: [],
          },
        },
      },
    }

    mockApi([
      'GET /api/arbitrage/status',
      'GET /api/arbitrage/snapshot',
      'GET /api/arbitrage/alerts?limit=500',
    ], async (url) => {
      if (url === '/api/arbitrage/status') return Response.json(status)
      if (url === '/api/arbitrage/snapshot') return Response.json(snapshot)
      return Response.json({ success: true, items: [] })
    })

    const { container } = renderWithToasts(<ArbitrageDashboard />)

    await screen.findByText('Kraken')

    // Raw IPC string is translated through formatOperatorErrorText
    expect(container.textContent).not.toContain('IPC request timeout')
    expect(container.textContent).toContain('Kraken engine did not respond in time')

    // Columnheader accessible names remain intact
    expect(screen.getAllByRole('columnheader', { name: 'Market buy (ask)' }).length).toBeGreaterThan(0)

    // VenueCard header InfoTooltip opens and dismisses
    const askButtons = screen.getAllByRole('button', { name: 'Market buy (ask) details' })
    fireEvent.click(askButtons[0])
    expect(screen.getByRole('tooltip').textContent).toContain('Best ask')
    fireEvent.keyDown(document, { key: 'Escape' })

    // no round trip InfoTooltip opens
    fireEvent.click(screen.getByRole('button', { name: 'No round trip details for BTC/EUR' }))
    expect(screen.getByRole('tooltip').textContent).toContain('cannot complete a round trip here')
    fireEvent.keyDown(document, { key: 'Escape' })

    assertNoNonFocusableTitleAttrs(container)
  })
})

describe('OpenOrdersTable and FilledOrdersSection InfoTooltips', () => {
  it('replaces hover-only titles in OpenOrdersTable with InfoTooltips', () => {
    const now = Date.now()
    const order = {
      orderId: 'tp-1',
      type: 'take_profit',
      status: 'open',
      size: 0.02,
      filledSize: 0.005,
      price: 52000,
      placedAt: now - 60_000,
      estCostBasis: 980,
      estPnl: 58.96,
      estSellFee: 1.04,
      estHoldback: 0.0005,
    }
    const { container } = render(
      <OpenOrdersTable
        pendingOrdersList={[order]}
        liveFills={[]}
        openFillsTruncated={false}
        dryRunFilled={[]}
        isDryRun={false}
        celestialBodies={[]}
        avgCostBasis={49000}
        config={{ holdbackRatio: 0.5, feeRate: 0.001 }}
        asset="BTC"
        isRunning
        openSearchId=""
        setTpEditModal={() => {}}
        setRollUpConfirm={() => {}}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: 'Take-profit order details' }))
    expect(screen.getByRole('tooltip').textContent).toContain('Take-profit')
    fireEvent.keyDown(document, { key: 'Escape' })

    fireEvent.click(screen.getByRole('button', { name: 'Partial fill details for tp-1' }))
    expect(screen.getByRole('tooltip').textContent).toContain('0.005')
    fireEvent.keyDown(document, { key: 'Escape' })

    fireEvent.click(screen.getByRole('button', { name: 'Estimated sell fee details for tp-1' }))
    expect(screen.getByRole('tooltip').textContent).toContain('After est. sell fee')
    fireEvent.keyDown(document, { key: 'Escape' })

    fireEvent.click(screen.getByRole('button', { name: 'Holdback value details for tp-1' }))
    expect(screen.getByRole('tooltip').textContent).toContain('Estimated holdback value')
    fireEvent.keyDown(document, { key: 'Escape' })

    assertNoNonFocusableTitleAttrs(container)
  })

  it('replaces hover-only titles in FilledOrdersSection with InfoTooltips', () => {
    const fills = [
      {
        tradeId: 't-b1',
        orderId: 'buy-1',
        side: 'buy',
        type: 'entry',
        price: 50000,
        size: 0.012,
        quoteAmount: 600,
        timestamp: 1000,
        cycleId: 'cycle-1',
        bodyId: 'body-1',
        sellOrderId: 'sell-1',
      },
      {
        tradeId: 't-s1',
        orderId: 'sell-1',
        side: 'sell',
        type: 'take_profit',
        price: 52000,
        size: 0.01,
        quoteAmount: 520,
        timestamp: 2000,
        cycleId: 'cycle-1',
        bodyId: 'body-1',
      },
      {
        tradeId: 't-b2',
        orderId: 'buy-2',
        side: 'buy',
        type: 'entry',
        price: 50000,
        size: 0.01,
        quoteAmount: 500,
        timestamp: 3000,
        cycleId: 'cycle-1',
        bodyId: 'body-2',
        sellOrderId: 'sell-2',
      },
      {
        tradeId: 't-s2',
        orderId: 'sell-2',
        side: 'sell',
        type: 'take_profit',
        price: 52000,
        size: 0.015,
        quoteAmount: 780,
        timestamp: 4000,
        cycleId: 'cycle-1',
        bodyId: 'body-2',
        bodyReservesSoldAsset: 0.005,
      },
      {
        tradeId: 't-s3',
        orderId: 'sell-3',
        side: 'sell',
        type: 'take_profit',
        price: 52000,
        size: 0.01,
        quoteAmount: 520,
        timestamp: 5000,
        cycleId: 'cycle-1',
        duplicateTpNote: 'Two TPs existed for the same body',
      },
    ]
    const { container } = render(
      <FilledOrdersSection
        allFills={fills}
        liveFills={fills}
        pendingOrdersList={[]}
        dryRunFilled={[]}
        isDryRun={false}
        fillsSearch=""
        setFillsSearch={() => {}}
        fillsFilter="all"
        setFillsFilter={() => {}}
        asset="BTC"
        totalHoldback={0}
        stats={{ totalPnl: 20 }}
      />
    )

    const cycleBtn = screen.getByRole('button', { name: 'Details for cycle #1' })
    if (cycleBtn.getAttribute('aria-expanded') === 'false') {
      fireEvent.click(cycleBtn)
    }

    fireEvent.click(screen.getByRole('button', { name: 'Duplicate TP details for sell-3' }))
    expect(screen.getByRole('tooltip').textContent).toContain('Two TPs existed')
    fireEvent.keyDown(document, { key: 'Escape' })

    fireEvent.click(screen.getByRole('button', { name: 'Holdback details' }))
    expect(screen.getByRole('tooltip').textContent).toContain('zero-cost reserves')
    fireEvent.keyDown(document, { key: 'Escape' })

    fireEvent.click(screen.getByRole('button', { name: 'Reserves drawn details for sell-2' }))
    expect(screen.getByRole('tooltip').textContent).toContain('reserves')
    fireEvent.keyDown(document, { key: 'Escape' })

    assertNoNonFocusableTitleAttrs(container)
  })
})

describe('Unified mutation and stream error formatting', () => {
  it('routes status === 0 and IPC errors in useRegimeDashboardActions through describeMutationFailure and preserves modal error slots', async () => {
    const addToast = vi.fn()
    const fetchStatus = vi.fn().mockResolvedValue(undefined)
    const { result } = renderHook(() => useRegimeDashboardActions({
      exchange: 'kraken',
      pairQuery: '?pair=BTC-USD',
      addToast,
      fetchStatus,
      fetchConfig: vi.fn(),
      fetchFills: vi.fn(),
    }))

    // 1. status === 0 network failure emits refresh-before-retrying warning
    mockApi(['POST /api/kraken/regime/reset-cycle?pair=BTC-USD'], vi.fn().mockRejectedValue(new TypeError('Failed to fetch')))
    await act(async () => {
      await result.current.handleResetCycle()
    })
    expect(addToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'error',
      message: expect.stringContaining('may have reached the server'),
    }))

    // 2. Raw IPC timeout on drawdown resume populates inline drawdownResumeError with plain language
    mockApi(['POST /api/kraken/regime/resume-drawdown?pair=BTC-USD'], vi.fn().mockResolvedValue(
      Response.json({ success: false, error: 'IPC request timeout' }, { status: 500 })
    ))
    await act(async () => {
      await result.current.handleResumeDrawdown()
    })
    expect(result.current.drawdownResumeError).toContain('Kraken engine did not respond in time')
    expect(result.current.drawdownResumeError).not.toContain('IPC')
  })

  it('formats status === 0 and IPC errors in FillRecalculation and PlacementIntentsPanel', async () => {
    // FillRecalculation: status === 0 during preview
    const addToastRecalc = vi.fn()
    mockApi(['POST /api/kraken/regime/recalculate?pair=BTC-USD'], vi.fn().mockRejectedValue(new TypeError('Failed to fetch')))
    render(
      <FillRecalculation
        asset="BTC"
        exchange="kraken"
        pairQuery="?pair=BTC-USD"
        fetchStatus={vi.fn()}
        fetchFills={vi.fn()}
        addToast={addToastRecalc}
        quoteCurrency="USD"
      />
    )
    fireEvent.click(screen.getByRole('button', { name: /recalculate/i }))
    await vi.waitFor(() => {
      expect(addToastRecalc).toHaveBeenCalledWith(expect.objectContaining({
        type: 'error',
        message: expect.stringContaining('may have reached the server'),
      }))
    })
    cleanup()

    // PlacementIntentsPanel: raw IPC error during reconcile
    const addToastIntent = vi.fn()
    mockApi(['POST /api/kraken/regime/reconcile-placement-intent?pair=BTC-USD'], vi.fn().mockResolvedValue(
      Response.json({ success: false, error: 'IPC WebSocket not open' }, { status: 503 })
    ))
    render(
      <PlacementIntentsPanel
        placementIntents={[{ id: 'int-1', side: 'BUY', size: 0.01, price: 50000, createdAt: Date.now(), needsAttention: true }]}
        asset="BTC"
        exchange="kraken"
        pairQuery="?pair=BTC-USD"
        addToast={addToastIntent}
        fetchStatus={vi.fn()}
        fetchFills={vi.fn()}
        quoteCurrency="USD"
      />
    )
    fireEvent.click(screen.getByRole('button', { name: /discard/i }))
    const dialog = screen.getByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: /clear unresolved order/i }))
    await vi.waitFor(() => {
      expect(addToastIntent).toHaveBeenCalledWith(expect.objectContaining({
        type: 'error',
        message: expect.stringContaining('engine is offline'),
      }))
    })
    expect(addToastIntent.mock.calls[0][0].message).not.toContain('IPC')
  })

  it('formats raw IPC stream errors in LogViewer status banner', () => {
    const socket = fakeRealtime({ shared: true, startConnected: true, autoConnect: false })
    const { container } = render(
      <ToastProvider>
        <LogViewer processName="critical-mass-kraken" exchange="kraken" />
      </ToastProvider>
    )

    act(() => socket.emit('logs:error', { error: 'IPC request timeout' }))

    const alert = screen.getByRole('alert')
    expect(alert.textContent).toContain('Kraken engine did not respond in time')
    expect(container.textContent).not.toContain('IPC request timeout')
  })
})
