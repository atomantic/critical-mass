import React, { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { renderWithToasts as render } from './renderWithToasts'
import ArbitrageDashboard, { OpportunityCard, VenueCard } from '../src/components/arbitrage/Dashboard.jsx'
import SentinelDashboard, { SentinelAlertCard } from '../src/components/sentinel/Dashboard.jsx'
import VirtualizedList from '../src/components/ui/VirtualizedList.jsx'
import { mockApi } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'

function wrapMemoComponent(MemoComp, onRender) {
  const Inner = MemoComp.type
  expect(MemoComp.$$typeof).toBe(Symbol.for('react.memo'))
  return React.memo((props) => {
    onRender()
    return Inner(props)
  }, MemoComp.compare)
}

const makeArbitrageAlert = (index, overrides = {}) => ({
  id: `arb-${index}`,
  type: 'opportunity',
  status: 'closed',
  venue: 'kraken',
  venueLabel: 'Kraken',
  pair: `BTC/CAD-${index}`,
  openedAt: new Date(Date.UTC(2026, 0, 1, 0, index % 60)).toISOString(),
  lastSeenAt: new Date(Date.UTC(2026, 0, 1, 1, index % 60)).toISOString(),
  closedAt: new Date(Date.UTC(2026, 0, 1, 1, index % 60)).toISOString(),
  polls: 12,
  dismissed: false,
  current: {
    buyPair: 'BTC/CAD',
    sellPair: 'BTC/USD',
    legs: [{ from: 'USD', to: 'CAD' }, { from: 'CAD', to: 'BTC' }, { from: 'BTC', to: 'USD' }],
    netBps: 120 + (index % 50),
    profitUsd: 500 + index,
    notionalUsd: 10000,
    largestProfitableUsd: 25000,
  },
  peak: { netBps: 150, profitUsd: 600 },
  ...overrides,
})

const makeSentinelAlert = (index, overrides = {}) => ({
  id: `sent-${index}`,
  severity: index % 3 === 0 ? 'critical' : index % 3 === 1 ? 'warning' : 'info',
  category: 'market_structure',
  source: 'Market News',
  sourceUrl: `https://news.example/article-${index}`,
  title: `Sentinel Alert #${index}`,
  summary: index % 4 === 0
    ? `Detailed multi-line summary for alert ${index} explaining exchange liquidity shifts and cross-venue spread dislocations.`
    : `Short summary ${index}`,
  matchedKeywords: index % 2 === 0 ? ['btc', 'outage', 'liquidity', 'spread'] : ['btc'],
  publishedAt: Date.UTC(2026, 0, 1, 0, index % 60),
  dismissed: false,
  ...overrides,
})

const arbConfig = {
  enabled: true,
  pollIntervalMs: 60000,
  notionalUsd: 1000,
  alertMinNetBps: 50,
  minAlertNotionalUsd: 500,
  dislocationAlertBps: 300,
  confirmPolls: 2,
  closeAfterPolls: 3,
  bookDepth: 50,
  maxAlerts: 5000,
  quoteCurrencies: ['USD', 'CAD'],
  referenceFx: { enabled: false, refreshMs: 300000 },
  venues: { kraken: { enabled: true, takerFeeBps: 40 } },
}

const arbStatus = {
  success: true,
  running: true,
  enabled: true,
  pollCount: 10,
  alertRevision: 1,
  lastPollAt: new Date(Date.UTC(2026, 0, 1, 2, 0)).toISOString(),
  openOpportunities: 1,
  referenceFx: { enabled: false },
  venues: [{ id: 'kraken', label: 'Kraken', enabled: true, takerFeeBps: 40, ok: true, at: new Date(Date.UTC(2026, 0, 1, 2, 0)).toISOString() }],
  config: arbConfig,
}

const arbSnapshot = {
  success: true,
  venues: {
    kraken: {
      id: 'kraken',
      label: 'Kraken',
      ok: true,
      failedBooks: [],
      analysis: {
        home: 'USD',
        medianImplied: 96000,
        notionalUsd: 1000,
        unconvertible: [],
        pairs: [
          { symbol: 'XXBTZUSD', pair: 'BTC/USD', bid: 95990, ask: 96010, impliedMid: 96000, deviationBps: 0, conversionSource: 'home', conversionPath: [], priceBasis: 'executable', edgeBps: -80, spreadBps: 0 },
        ],
        routes: [{ id: 'a>b', buyPair: 'BTC/CAD', sellPair: 'BTC/USD', grossBps: 100, atNotional: { netBps: 80 } }],
      },
    },
  },
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('Alert card memoization', () => {
  it('skips re-rendering OpportunityCard, VenueCard, and SentinelAlertCard on unrelated parent ticks', () => {
    const counts = { opportunity: 0, venue: 0, sentinel: 0 }
    const CountedOpportunity = wrapMemoComponent(OpportunityCard, () => { counts.opportunity += 1 })
    const CountedVenue = wrapMemoComponent(VenueCard, () => { counts.venue += 1 })
    const CountedSentinel = wrapMemoComponent(SentinelAlertCard, () => { counts.sentinel += 1 })
    const arbAlert = makeArbitrageAlert(1, { status: 'open' })
    const sentAlert = makeSentinelAlert(1)
    const onDismiss = vi.fn()
    const venueStatus = arbStatus.venues[0]
    const venueData = arbSnapshot.venues.kraken

    function Harness() {
      const [tick, setTick] = useState(0)
      return (
        <div>
          <span data-testid="tick">{tick}</span>
          <button type="button" onClick={() => setTick((n) => n + 1)}>Tick</button>
          <CountedOpportunity alert={arbAlert} onDismiss={onDismiss} dismissing={false} />
          <CountedVenue status={venueStatus} venue={venueData} alertBps={50} monitorEnabled={true} />
          <CountedSentinel alert={sentAlert} onDismiss={onDismiss} dismissing={false} dismissingAll={false} />
        </div>
      )
    }

    render(<Harness />)
    expect(counts).toEqual({ opportunity: 1, venue: 1, sentinel: 1 })

    fireEvent.click(screen.getByRole('button', { name: 'Tick' }))
    fireEvent.click(screen.getByRole('button', { name: 'Tick' }))
    fireEvent.click(screen.getByRole('button', { name: 'Tick' }))

    expect(screen.getByTestId('tick').textContent).toBe('3')
    expect(counts).toEqual({ opportunity: 1, venue: 1, sentinel: 1 })
  })

  it('preserves VirtualizedList and SentinelAlertCard memoization in SentinelDashboard across unchanged polls and showDismissed toggles, while propagating feed enabled changes', async () => {
    let now = Date.UTC(2026, 0, 1, 3, 0, 0)
    vi.spyOn(Date, 'now').mockImplementation(() => now)

    const socket = fakeRealtime({ shared: true, startConnected: true })
    const alerts = [
      makeSentinelAlert(0, { source: 'Market News' }),
      makeSentinelAlert(1, { source: 'Macro Desk' }),
      makeSentinelAlert(2, { source: 'Market News', dismissed: true }),
    ]
    let status = {
      running: true,
      config: {
        enabled: true,
        feeds: [
          { name: 'Market News', url: 'https://news.example/rss', enabled: true },
          { name: 'Macro Desk', url: 'https://macro.example/rss', enabled: true },
        ],
      },
      pollCount: 5,
      totalAlerts: alerts.length,
      activeAlerts: 2,
      undismissedAlerts: 2,
      criticalAlerts: 1,
      warningAlerts: 1,
      alertRevision: 1,
      alertEpoch: 'epoch-1',
    }

    mockApi([
      'GET /api/sentinel/status',
      'GET /api/sentinel/alerts?limit=50',
    ], async (url) => {
      if (url === '/api/sentinel/status') return Response.json(JSON.parse(JSON.stringify(status)))
      if (url.startsWith('/api/sentinel/alerts')) {
        return Response.json({
          items: alerts,
          total: alerts.length,
          alertRevision: 1,
          alertEpoch: 'epoch-1',
        })
      }
      return Response.json({ success: true })
    })

    const listRenders = { active: 0, dismissed: 0 }
    const cardRenders = new Map()
    const origListType = VirtualizedList.type
    const origCardType = SentinelAlertCard.type
    vi.spyOn(VirtualizedList, 'type').mockImplementation((props) => {
      if (props.ariaLabel === 'Undismissed alerts') listRenders.active += 1
      else if (props.ariaLabel === 'Dismissed alerts') listRenders.dismissed += 1
      return origListType(props)
    })
    vi.spyOn(SentinelAlertCard, 'type').mockImplementation((props) => {
      cardRenders.set(props.alert.id, (cardRenders.get(props.alert.id) ?? 0) + 1)
      return origCardType(props)
    })

    render(<SentinelDashboard />)
    await screen.findByText('Sentinel Alert #0')
    await screen.findByText('Polls: 5')
    expect(screen.getAllByRole('button', { name: 'Pause feed' })).toHaveLength(2)

    const baselineListActive = listRenders.active
    const baselineCard0 = cardRenders.get('sent-0') ?? 0
    const baselineCard1 = cardRenders.get('sent-1') ?? 0
    expect(baselineListActive).toBeGreaterThan(0)
    expect(baselineCard0).toBeGreaterThan(0)
    expect(baselineCard1).toBeGreaterThan(0)

    // Unchanged status polls return fresh status.config.feeds objects with identical fields.
    for (const nextPollCount of [6, 7]) {
      status = { ...status, pollCount: nextPollCount }
      now += 3000
      await act(async () => {
        socket.emit('sentinel:status', { pollCount: nextPollCount, alertRevision: 1, alertEpoch: 'epoch-1' })
      })
      await screen.findByText(`Polls: ${nextPollCount}`)
    }

    expect(listRenders.active).toBe(baselineListActive)
    expect(cardRenders.get('sent-0')).toBe(baselineCard0)
    expect(cardRenders.get('sent-1')).toBe(baselineCard1)

    // Toggling showDismissed must not re-render the active VirtualizedList or its alert cards.
    fireEvent.click(screen.getByRole('button', { name: 'Show 1 dismissed alert' }))
    await screen.findByText('Sentinel Alert #2')
    expect(listRenders.active).toBe(baselineListActive)
    expect(cardRenders.get('sent-0')).toBe(baselineCard0)
    expect(cardRenders.get('sent-1')).toBe(baselineCard1)

    fireEvent.click(screen.getByRole('button', { name: 'Hide 1 dismissed alert' }))
    expect(screen.queryByText('Sentinel Alert #2')).toBeNull()
    expect(listRenders.active).toBe(baselineListActive)
    expect(cardRenders.get('sent-0')).toBe(baselineCard0)
    expect(cardRenders.get('sent-1')).toBe(baselineCard1)

    // A subsequent status poll with a changed feed enabled flag updates only the affected card.
    status = {
      ...status,
      pollCount: 8,
      config: {
        ...status.config,
        feeds: [
          { name: 'Market News', url: 'https://news.example/rss', enabled: false },
          { name: 'Macro Desk', url: 'https://macro.example/rss', enabled: true },
        ],
      },
    }
    now += 3000
    await act(async () => {
      socket.emit('sentinel:status', { pollCount: 8, alertRevision: 1, alertEpoch: 'epoch-1' })
    })
    await screen.findByText('Polls: 8')

    expect(screen.getByTitle('Resume Market News feed').textContent).toBe('Resume feed')
    expect(screen.getByTitle('Pause Macro Desk feed').textContent).toBe('Pause feed')
    expect(cardRenders.get('sent-0')).toBe(baselineCard0 + 1)
    expect(cardRenders.get('sent-1')).toBe(baselineCard1)
  })
})

describe('Alert list virtualization in ArbitrageDashboard and SentinelDashboard', () => {
  it('mounts only the visible viewport window plus overscan when 500 arbitrage alerts are loaded', async () => {
    fakeRealtime({ shared: true, startConnected: true })
    const alerts = Array.from({ length: 500 }, (_, i) => makeArbitrageAlert(i))
    mockApi([
      'GET /api/arbitrage/status',
      'GET /api/arbitrage/snapshot',
      'GET /api/arbitrage/alerts?limit=500',
    ], async (url) => {
      if (url === '/api/arbitrage/status') return Response.json(arbStatus)
      if (url === '/api/arbitrage/snapshot') return Response.json(arbSnapshot)
      if (url.startsWith('/api/arbitrage/alerts')) {
        return Response.json({ success: true, items: alerts, total: alerts.length, alertRevision: 1 })
      }
      return Response.json({ success: true })
    })

    const { container } = render(<ArbitrageDashboard />)
    await screen.findByText('BTC/CAD-0')

    const virtualRegion = container.querySelector('[data-virtualized-list]')
    expect(virtualRegion).toBeTruthy()
    const mountedItems = virtualRegion.querySelectorAll('[data-virtual-item]')
    expect(mountedItems.length).toBeGreaterThan(0)
    expect(mountedItems.length).toBeLessThan(30)
    expect(screen.queryByText('BTC/CAD-499')).toBeNull()

    // Scrolling deeper updates the rendered window without mounting all 500 cards.
    const origRaf = window.requestAnimationFrame
    window.requestAnimationFrame = (cb) => { cb(0); return 1 }
    try {
      fireEvent.scroll(virtualRegion, { target: { scrollTop: 30000 } })
    } finally {
      window.requestAnimationFrame = origRaf
    }

    await waitFor(() => {
      expect(screen.queryByText('BTC/CAD-0')).toBeNull()
    })
    const scrolledItems = virtualRegion.querySelectorAll('[data-virtual-item]')
    expect(scrolledItems.length).toBeGreaterThan(0)
    expect(scrolledItems.length).toBeLessThan(30)
  })

  it('mounts only the visible viewport window plus overscan when 500 sentinel alerts are loaded and preserves scroll and focus on dismiss', async () => {
    fakeRealtime({ shared: true, startConnected: true })
    let alerts = Array.from({ length: 500 }, (_, i) => makeSentinelAlert(i))
    let status = {
      running: true,
      config: { enabled: true, feeds: [{ name: 'Market News', url: 'https://news.example/rss', enabled: true }] },
      pollCount: 5,
      totalAlerts: alerts.length,
      activeAlerts: alerts.length,
      undismissedAlerts: alerts.length,
      alertRevision: 1,
      alertEpoch: 'epoch-1',
    }

    mockApi([
      'GET /api/sentinel/status',
      'GET /api/sentinel/alerts?limit=50',
      'POST /api/sentinel/dismiss/sent-100',
    ], async (url, options) => {
      if (url === '/api/sentinel/status') return Response.json(status)
      if (url.startsWith('/api/sentinel/alerts')) {
        return Response.json({
          items: alerts,
          total: alerts.length,
          alertRevision: 1,
          alertEpoch: 'epoch-1',
        })
      }
      if (url === '/api/sentinel/dismiss/sent-100' && options?.method === 'POST') {
        alerts = alerts.map((a) => (a.id === 'sent-100' ? { ...a, dismissed: true } : a))
        status = { ...status, activeAlerts: alerts.filter((a) => !a.dismissed).length }
        return Response.json({ success: true })
      }
      return Response.json({ success: true })
    })

    const { container } = render(<SentinelDashboard />)
    await screen.findByText('Sentinel Alert #0')

    const virtualRegion = container.querySelector('[data-virtualized-list]')
    expect(virtualRegion).toBeTruthy()
    const initialMounted = virtualRegion.querySelectorAll('[data-virtual-item]')
    expect(initialMounted.length).toBeGreaterThan(0)
    expect(initialMounted.length).toBeLessThan(30)
    expect(screen.queryByText('Sentinel Alert #499')).toBeNull()

    // Scroll to around item #100 (100 * (128 + 12) = 14000px)
    const origRaf = window.requestAnimationFrame
    window.requestAnimationFrame = (cb) => { cb(0); return 1 }
    try {
      virtualRegion.scrollTop = 14000
      fireEvent.scroll(virtualRegion, { target: { scrollTop: 14000 } })
    } finally {
      window.requestAnimationFrame = origRaf
    }

    await screen.findByText('Sentinel Alert #100')
    const item100 = virtualRegion.querySelector('[data-virtual-id="sent-100"]')
    expect(item100).toBeTruthy()
    const dismissButton = within(item100).getByRole('button', { name: 'Dismiss' })
    dismissButton.focus()
    expect(document.activeElement).toBe(dismissButton)

    await act(async () => {
      fireEvent.click(dismissButton)
    })

    await waitFor(() => {
      expect(screen.queryByText('Sentinel Alert #100')).toBeNull()
    })
    // Scroll position stays at 14000 without jumping back to 0.
    expect(virtualRegion.scrollTop).toBe(14000)
    // Focus moves cleanly into the next remaining card instead of dropping to document.body.
    expect(document.activeElement).not.toBe(document.body)
    expect(virtualRegion.contains(document.activeElement)).toBe(true)
    expect(screen.getByRole('button', { name: 'Show 1 dismissed alert' })).toBeTruthy()
  })
})

describe('VirtualizedList primitive edge cases', () => {
  it('bypasses virtualization for lists shorter than virtualizeThreshold', () => {
    const items = Array.from({ length: 10 }, (_, i) => ({ id: `item-${i}`, label: `Item ${i}` }))
    const { container } = render(
      <VirtualizedList
        items={items}
        renderItem={(item) => <div>{item.label}</div>}
        ariaLabel="Short list"
      />,
    )
    expect(container.querySelector('[data-virtualized-list]')).toBeNull()
    expect(container.querySelectorAll('[data-virtual-item]').length).toBe(10)
  })

  it('measures variable-height items accurately via ResizeObserver without overlap', () => {
    const observers = []
    class MockResizeObserver {
      constructor(cb) {
        this.cb = cb
        this.targets = new Set()
        observers.push(this)
      }
      observe(el) { this.targets.add(el) }
      unobserve(el) { this.targets.delete(el) }
      disconnect() { this.targets.clear() }
    }
    vi.stubGlobal('ResizeObserver', MockResizeObserver)

    const items = Array.from({ length: 40 }, (_, i) => ({
      id: `var-${i}`,
      height: i % 2 === 0 ? 90 : 220,
    }))
    const { container } = render(
      <VirtualizedList
        items={items}
        renderItem={(item) => <div style={{ height: item.height }}>{item.id}</div>}
        estimatedItemHeight={120}
        gap={12}
        overscan={2}
        ariaLabel="Variable height list"
      />,
    )

    const virtualRegion = container.querySelector('[data-virtualized-list]')
    expect(virtualRegion).toBeTruthy()

    // Trigger ResizeObserver entries for mounted items with variable heights.
    const itemObserver = observers.find((obs) => (
      [...obs.targets].some((el) => el.hasAttribute('data-virtual-id'))
    ))
    expect(itemObserver).toBeTruthy()
    const entries = [...itemObserver.targets].map((target) => {
      const id = target.getAttribute('data-virtual-id')
      const idx = Number(id.replace('var-', ''))
      return {
        target,
        borderBoxSize: [{ blockSize: idx % 2 === 0 ? 90 : 220 }],
      }
    })
    act(() => {
      itemObserver.cb(entries)
    })

    // Spacer height reflects measured variable heights rather than uniform estimates.
    const spacer = virtualRegion.firstElementChild
    const measuredHeight = Number.parseFloat(spacer.style.height)
    const uniformEstimateHeight = 40 * 120 + 39 * 12
    expect(measuredHeight).not.toBe(uniformEstimateHeight)
    expect(measuredHeight).toBeGreaterThan(0)

    vi.unstubAllGlobals()
  })

  it('hands off focus to the scroll container when a focused row scrolls outside the mounted window and restores it on scroll back', () => {
    const items = Array.from({ length: 200 }, (_, i) => ({ id: `row-${i}`, label: `Row ${i}` }))
    const { container } = render(
      <VirtualizedList
        items={items}
        renderItem={(item) => (
          <div>
            <span>{item.label}</span>
            <button type="button">Action {item.id}</button>
          </div>
        )}
        estimatedItemHeight={128}
        gap={12}
        overscan={5}
        virtualizeThreshold={25}
        ariaLabel="Scrollable alert list"
      />,
    )

    const virtualRegion = container.querySelector('[data-virtualized-list]')
    expect(virtualRegion).toBeTruthy()
    const row0Button = screen.getByRole('button', { name: 'Action row-0' })
    row0Button.focus()
    expect(document.activeElement).toBe(row0Button)

    const origRaf = window.requestAnimationFrame
    window.requestAnimationFrame = (cb) => { cb(0); return 1 }
    try {
      virtualRegion.scrollTop = 14000
      fireEvent.scroll(virtualRegion, { target: { scrollTop: 14000 } })
    } finally {
      window.requestAnimationFrame = origRaf
    }

    // Row 0 is unmounted outside the window, so focus hands off to the scroll container instead of BODY.
    expect(screen.queryByRole('button', { name: 'Action row-0' })).toBeNull()
    expect(document.activeElement).toBe(virtualRegion)
    expect(document.activeElement).not.toBe(document.body)

    // Scrolling back to the top restores focus to the tracked row's control.
    window.requestAnimationFrame = (cb) => { cb(0); return 1 }
    try {
      virtualRegion.scrollTop = 0
      fireEvent.scroll(virtualRegion, { target: { scrollTop: 0 } })
    } finally {
      window.requestAnimationFrame = origRaf
    }

    const restoredRow0Button = screen.getByRole('button', { name: 'Action row-0' })
    expect(document.activeElement).toBe(restoredRow0Button)
  })

  it('preserves surviving focused row DOM identity and focus without remounting when crossing below virtualizeThreshold', () => {
    const mountCounts = new Map()
    function TrackedRow({ item, onRemove }) {
      React.useEffect(() => {
        mountCounts.set(item.id, (mountCounts.get(item.id) ?? 0) + 1)
      }, [item.id])
      return (
        <div>
          <button type="button">Inspect {item.id}</button>
          <button type="button" onClick={() => onRemove(item.id)}>Dismiss {item.id}</button>
        </div>
      )
    }

    function Harness() {
      const [items, setItems] = useState(() => (
        Array.from({ length: 25 }, (_, i) => ({ id: `row-${i}` }))
      ))
      const removeById = (id) => setItems((prev) => prev.filter((item) => item.id !== id))
      return (
        <div>
          <button type="button" onClick={() => removeById('row-0')}>Remove row-0</button>
          <VirtualizedList
            items={items}
            renderItem={(item) => <TrackedRow item={item} onRemove={removeById} />}
            virtualizeThreshold={25}
            ariaLabel="Threshold list"
          />
        </div>
      )
    }

    const { container } = render(<Harness />)
    expect(container.querySelector('[data-virtualized-list]')).toBeTruthy()
    expect(mountCounts.get('row-5')).toBe(1)

    const row5Dismiss = screen.getByRole('button', { name: 'Dismiss row-5' })
    row5Dismiss.focus()
    expect(document.activeElement).toBe(row5Dismiss)

    // Removing an unrelated row crosses from 25 -> 24 (below virtualizeThreshold).
    fireEvent.click(screen.getByRole('button', { name: 'Remove row-0' }))

    expect(container.querySelector('[data-virtualized-list]')).toBeNull()
    expect(mountCounts.get('row-5')).toBe(1)
    expect(screen.getByRole('button', { name: 'Dismiss row-5' })).toBe(row5Dismiss)
    expect(document.activeElement).toBe(row5Dismiss)
    expect(document.activeElement).not.toBe(document.body)

    // Dismissing the focused row itself moves focus to the next remaining row instead of BODY.
    fireEvent.click(row5Dismiss)
    expect(screen.queryByRole('button', { name: 'Dismiss row-5' })).toBeNull()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Inspect row-6' }))
  })

  it('reconciles internal scrollTop with clamped DOM scrollTop when reentering virtualized mode', () => {
    const makeItems = (n) => Array.from({ length: n }, (_, i) => ({ id: `row-${i}`, label: `Row ${i}` }))
    function Harness() {
      const [items, setItems] = useState(() => makeItems(200))
      return (
        <div>
          <button type="button" onClick={() => setItems(makeItems(10))}>Shrink to 10</button>
          <button type="button" onClick={() => setItems([])}>Clear all</button>
          <button type="button" onClick={() => setItems(makeItems(200))}>Grow to 200</button>
          <button type="button" onClick={() => setItems((prev) => [...prev])}>Rerender</button>
          <VirtualizedList
            items={items}
            renderItem={(item) => <div>{item.label}</div>}
            estimatedItemHeight={128}
            gap={12}
            overscan={5}
            virtualizeThreshold={25}
            ariaLabel="Reentry list"
          />
        </div>
      )
    }

    const { container } = render(<Harness />)
    let virtualRegion = container.querySelector('[data-virtualized-list]')
    expect(virtualRegion).toBeTruthy()

    const scrollTo = (el, top) => {
      const origRaf = window.requestAnimationFrame
      window.requestAnimationFrame = (cb) => { cb(0); return 1 }
      try {
        el.scrollTop = top
        fireEvent.scroll(el, { target: { scrollTop: top } })
      } finally {
        window.requestAnimationFrame = origRaf
      }
    }

    // Scroll deep into the list (~row 100, startIndex 95, translateY(13300px)).
    scrollTo(virtualRegion, 14000)
    expect(screen.queryByText('Row 0')).toBeNull()
    expect(screen.getByText('Row 95')).toBeTruthy()

    // Drop below threshold (browser clamps scrollTop to 0), then reenter virtualized mode.
    fireEvent.click(screen.getByRole('button', { name: 'Shrink to 10' }))
    expect(container.querySelector('[data-virtualized-list]')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Grow to 200' }))
    virtualRegion = container.querySelector('[data-virtualized-list]')
    expect(virtualRegion).toBeTruthy()
    expect(virtualRegion.scrollTop).toBe(0)
    expect(virtualRegion.firstElementChild.firstElementChild.style.transform).toBe('translateY(0px)')
    expect(screen.getByText('Row 0')).toBeTruthy()
    expect(screen.queryByText('Row 95')).toBeNull()

    // Also verify empty -> 200 round-trip resets scroll offset cleanly.
    scrollTo(virtualRegion, 14000)
    expect(screen.getByText('Row 95')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Clear all' }))
    expect(container.querySelector('[data-virtualized-list]')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Grow to 200' }))
    virtualRegion = container.querySelector('[data-virtualized-list]')
    expect(virtualRegion.scrollTop).toBe(0)
    expect(virtualRegion.firstElementChild.firstElementChild.style.transform).toBe('translateY(0px)')
    expect(screen.getByText('Row 0')).toBeTruthy()

    // Also verify external browser scrollTop clamp to 0 without a scroll event reconciles on rerender.
    scrollTo(virtualRegion, 14000)
    expect(screen.getByText('Row 95')).toBeTruthy()
    virtualRegion.scrollTop = 0
    fireEvent.click(screen.getByRole('button', { name: 'Rerender' }))
    expect(virtualRegion.firstElementChild.firstElementChild.style.transform).toBe('translateY(0px)')
    expect(screen.getByText('Row 0')).toBeTruthy()
    expect(screen.queryByText('Row 95')).toBeNull()
  })
})
