import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { StrictMode } from 'react'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { renderWithToasts as render } from './renderWithToasts'
import ArbitrageDashboard from '../src/components/arbitrage/Dashboard.jsx'
import { BrowserRouter } from '../src/lib/router'
import { mockApi } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'

const baseConfig = {
  enabled: true,
  pollIntervalMs: 30000,
  notionalUsd: 1000,
  alertMinNetBps: 50,
  minAlertNotionalUsd: 100,
  dislocationAlertBps: 100,
  dislocationMaxSpreadBps: 50,
  homeCurrency: 'USD',
  referenceFxEnabled: false,
  venues: {
    coinbase: { enabled: true, makerFeeBps: 40, takerFeeBps: 60 },
    kraken: { enabled: true, makerFeeBps: 16, takerFeeBps: 26 },
  },
}

const baseStatus = {
  dashboardVersion: 5,
  enabled: true,
  running: true,
  pollCount: 4,
  lastPollAt: '2026-01-01T12:00:00.000Z',
  openOpportunities: 1,
  config: baseConfig,
  venues: [
    { id: 'coinbase', label: 'Coinbase', enabled: true, ok: true, pairCount: 2 },
    { id: 'kraken', label: 'Kraken', enabled: true, ok: true, pairCount: 2 },
  ],
}

const baseSnapshot = {
  venues: {
    coinbase: {
      analysis: {
        home: 'USD',
        pairs: [
          { symbol: 'BTC-USD', pair: 'BTC/USD', bid: 100000, ask: 100010, spreadBps: 1, priceBasis: 'executable', edgeBps: 0, conversionSource: 'home' },
          { symbol: 'BTC-USDC', pair: 'BTC/USDC', bid: 100700, ask: 100720, spreadBps: 2, priceBasis: 'executable', edgeBps: 62, conversionSource: 'parity' },
        ],
      },
    },
    kraken: {
      analysis: {
        home: 'USD',
        pairs: [
          { symbol: 'XXBTZUSD', pair: 'BTC/USD', bid: 100000, ask: 100020, spreadBps: 2, priceBasis: 'executable', edgeBps: 0, conversionSource: 'home' },
          { symbol: 'XXBTZEUR', pair: 'BTC/EUR', bid: 92000, ask: 92050, spreadBps: 5, priceBasis: 'executable', edgeBps: 120, conversionSource: 'external' },
        ],
      },
    },
  },
}

const makeAlerts = () => [
  {
    id: 'opp-open-1',
    type: 'opportunity',
    status: 'open',
    dismissed: false,
    venue: 'coinbase',
    venueLabel: 'Coinbase',
    pair: 'BTC/USDC',
    homeCurrency: 'USD',
    direction: 'sell-pair',
    netEdgeBps: 62,
    netProfitHome: 6.2,
    notionalHome: 1000,
    openedAt: '2026-01-01T11:50:00.000Z',
  },
  {
    id: 'dis-open-1',
    type: 'dislocation',
    status: 'open',
    dismissed: false,
    venue: 'kraken',
    venueLabel: 'Kraken',
    pair: 'BTC/EUR',
    homeCurrency: 'USD',
    direction: 'sell-pair',
    netEdgeBps: 120,
    notionalHome: 1000,
    openedAt: '2026-01-01T11:52:00.000Z',
  },
  {
    id: 'dis-open-2',
    type: 'dislocation',
    status: 'open',
    dismissed: false,
    venue: 'coinbase',
    venueLabel: 'Coinbase',
    pair: 'BTC/GBP',
    homeCurrency: 'USD',
    direction: 'sell-pair',
    netEdgeBps: 110,
    notionalHome: 1000,
    openedAt: '2026-01-01T11:53:00.000Z',
  },
  {
    id: 'hist-opp-1',
    type: 'opportunity',
    status: 'closed',
    dismissed: false,
    venue: 'coinbase',
    venueLabel: 'Coinbase',
    pair: 'BTC/USDC',
    homeCurrency: 'USD',
    direction: 'sell-pair',
    netEdgeBps: 55,
    peakEdgeBps: 70,
    netProfitHome: 5.5,
    durationMs: 60000,
    openedAt: '2026-01-01T10:00:00.000Z',
    closedAt: '2026-01-01T10:01:00.000Z',
  },
  {
    id: 'hist-dis-1',
    type: 'dislocation',
    status: 'closed',
    dismissed: false,
    venue: 'kraken',
    venueLabel: 'Kraken',
    pair: 'BTC/EUR',
    homeCurrency: 'USD',
    direction: 'sell-pair',
    netEdgeBps: 130,
    peakEdgeBps: 140,
    durationMs: 90000,
    openedAt: '2026-01-01T09:00:00.000Z',
    closedAt: '2026-01-01T09:01:30.000Z',
  },
]

const filterAlertsLikeServer = (allAlerts, url) => {
  const parsed = new URL(url, 'http://localhost')
  const statusParam = parsed.searchParams.get('status')
  const typeParam = parsed.searchParams.get('type')
  const limit = Number(parsed.searchParams.get('limit') || 500)
  const offset = Number(parsed.searchParams.get('offset') || 0)

  const filtered = allAlerts.filter(a => {
    if (statusParam && a.status !== statusParam) return false
    if (typeParam && a.type !== typeParam) return false
    return true
  })

  return {
    success: true,
    items: filtered.slice(offset, offset + limit),
    total: filtered.length,
    alertRevision: 1,
  }
}

describe('Arbitrage Monitor URL tabs, history filters, bulk dismiss, and triage links', () => {
  let alerts
  let alertUrls
  let dismissAllRequests

  beforeEach(() => {
    alerts = makeAlerts()
    alertUrls = []
    dismissAllRequests = []

    mockApi([
      'GET /api/arbitrage/status',
      'GET /api/arbitrage/snapshot',
      'GET /api/arbitrage/alerts?limit=500',
      'GET /api/arbitrage/alerts?limit=500&status=closed&type=opportunity',
      'POST /api/arbitrage/dismiss-all',
    ], async (url, options) => {
      if (url === '/api/arbitrage/status') return Response.json(baseStatus)
      if (url === '/api/arbitrage/snapshot') return Response.json(baseSnapshot)
      if (url.startsWith('/api/arbitrage/alerts')) {
        alertUrls.push(url)
        return Response.json(filterAlertsLikeServer(alerts, url))
      }
      if (url === '/api/arbitrage/dismiss-all' && options?.method === 'POST') {
        const body = JSON.parse(options.body)
        dismissAllRequests.push(body)
        const idSet = new Set(body.ids || [])
        alerts = alerts.map(a => (idSet.has(a.id) ? { ...a, dismissed: true } : a))
        return Response.json({ success: true, dismissed: idSet.size })
      }
      return Response.json({ success: true })
    })
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('syncs active tab with ?tab= and restores ?tab=settings on reload', async () => {
    const { unmount } = render(<ArbitrageDashboard funds={[]} />)
    await screen.findByText('Open opportunities')

    fireEvent.click(screen.getByRole('tab', { name: /Settings/ }))
    await screen.findByLabelText('Alert at net edge (bps, after fees)')
    expect(window.location.search).toBe('?tab=settings')

    unmount()
    render(<ArbitrageDashboard funds={[]} />)
    await screen.findByLabelText('Alert at net edge (bps, after fees)')
    expect(screen.getByRole('tab', { name: /Settings/ }).getAttribute('aria-selected')).toBe('true')
  })

  it('dismisses all watch-only alerts with explicit ids', async () => {
    render(<ArbitrageDashboard funds={[]} />)
    const btn = await screen.findByRole('button', { name: 'Dismiss all watch-only' })
    fireEvent.click(btn)

    await waitFor(() => {
      expect(dismissAllRequests).toHaveLength(1)
    })
    expect(dismissAllRequests[0]).toEqual({ ids: ['dis-open-1', 'dis-open-2'] })
  })

  it('filters History by type, status, and venue/pair without affecting Open opportunities, and dismisses filtered ids', async () => {
    render(<ArbitrageDashboard funds={[]} />)
    await screen.findByRole('button', { name: 'Dismiss all closed (2)' })

    // Filter History by type = opportunity
    const typeSelect = screen.getByLabelText('History type filter')
    fireEvent.change(typeSelect, { target: { value: 'opportunity' } })

    await waitFor(() => {
      expect(alertUrls.some(u => u.includes('type=opportunity') && u.includes('status=closed'))).toBe(true)
    })
    await screen.findByRole('button', { name: 'Dismiss filtered (1)' })

    // Open opportunity remains visible
    expect(screen.getByText('Open opportunities')).toBeTruthy()

    // Dismiss filtered sends only hist-opp-1
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss filtered (1)' }))
    await waitFor(() => {
      expect(dismissAllRequests).toHaveLength(1)
    })
    expect(dismissAllRequests[0]).toEqual({ ids: ['hist-opp-1'] })
  })

  it('keeps keyboard focus on the history search after either Reset filters button', async () => {
    render(<ArbitrageDashboard funds={[]} />)
    await screen.findByRole('button', { name: 'Dismiss all closed (2)' })
    const search = screen.getByLabelText('Filter history by venue or pair')

    for (const index of [0, 1]) {
      // A search nothing matches shows the toolbar button and the empty-state button.
      fireEvent.change(search, { target: { value: 'no-such-venue' } })
      const resets = screen.getAllByRole('button', { name: 'Reset filters' })
      expect(resets).toHaveLength(2)
      resets[index].focus()
      fireEvent.click(resets[index])

      expect(screen.queryByRole('button', { name: 'Reset filters' })).toBeNull()
      expect(document.activeElement).toBe(search)
    }
  })

  it('renders fund links only for matching active funds and jumps to Venue settings', async () => {
    const funds = [
      { name: 'coinbase', pair: 'BTC-USDC', lifecycle: 'active' },
      { name: 'kraken', pair: 'BTC-EUR', lifecycle: 'closed' },
    ]
    render(
      <BrowserRouter>
        <ArbitrageDashboard funds={funds} />
      </BrowserRouter>
    )
    await screen.findByText('Open opportunities')

    // Active Coinbase BTC-USDC fund gets links on open OpportunityCard, VenueCard, and History
    const coinbaseFundLinks = await screen.findAllByRole('link', { name: 'BTC/USDC' })
    expect(coinbaseFundLinks.length).toBe(3)
    for (const link of coinbaseFundLinks) {
      expect(link.getAttribute('href')).toBe('/coinbase/BTC-USDC')
    }

    // Closed Kraken BTC-EUR fund must NOT get a link
    const allLinks = screen.getAllByRole('link')
    expect(allLinks.some(link => link.getAttribute('href') === '/kraken/BTC-EUR')).toBe(false)

    // Venue settings button jumps to ?tab=settings and renders the venue card
    const venueSettingsButtons = screen.getAllByRole('button', { name: 'Venue settings' })
    fireEvent.click(venueSettingsButtons[0])

    await screen.findByLabelText('Alert at net edge (bps, after fees)')
    expect(window.location.search).toBe('?tab=settings')
    expect(document.querySelector('[data-venue-settings="coinbase"]')).toBeTruthy()
  })
})

it('does not dismiss stale history results while new status query is pending', async () => {
  const alerts = makeAlerts()
  const submissions = []
  const pending = Promise.withResolvers()
  let openQueries = 0
  mockApi([
    'GET /api/arbitrage/status', 'GET /api/arbitrage/snapshot', 'GET /api/arbitrage/alerts?limit=500',
    'GET /api/arbitrage/alerts?limit=500&status=closed&type=opportunity',
    'GET /api/arbitrage/alerts?limit=500&status=open&type=opportunity', 'POST /api/arbitrage/dismiss-all',
  ], async (url, options) => {
    if (url === '/api/arbitrage/status') return Response.json(baseStatus)
    if (url === '/api/arbitrage/snapshot') return Response.json(baseSnapshot)
    if (url === '/api/arbitrage/dismiss-all') {
      submissions.push(JSON.parse(options.body))
      return Response.json({ success: true })
    }
    if (url.includes('status=open')) { openQueries++; return pending.promise }
    return Response.json(filterAlertsLikeServer(alerts, url))
  })
  render(<ArbitrageDashboard funds={[]} />)
  await screen.findByRole('button', { name: 'Dismiss all closed (2)' })
  fireEvent.change(screen.getByLabelText('History type filter'), { target: { value: 'opportunity' } })
  await screen.findByRole('button', { name: 'Dismiss filtered (1)' })
  fireEvent.change(screen.getByLabelText('History status filter'), { target: { value: 'open' } })
  await waitFor(() => expect(openQueries).toBe(1))
  const stale = screen.queryByRole('button', { name: 'Dismiss filtered (1)' })
  if (stale) fireEvent.click(stale)
  expect(submissions).toEqual([])
  pending.resolve(Response.json(filterAlertsLikeServer(alerts, '/api/arbitrage/alerts?status=open&type=opportunity')))
  const current = await screen.findByRole('button', { name: 'Dismiss filtered (1)' })
  fireEvent.click(current)
  await waitFor(() => expect(submissions).toEqual([{ ids: ['opp-open-1'] }]))
})

it('re-reads a filtered History list when an open alert changes (#3757)', async () => {
  const socket = fakeRealtime({ shared: true, startConnected: true })
  let polls = 27
  let revision = 1
  mockApi([
    'GET /api/arbitrage/status', 'GET /api/arbitrage/snapshot', 'GET /api/arbitrage/alerts?limit=500',
    'GET /api/arbitrage/alerts?limit=500&status=open',
  ], async url => {
    if (url === '/api/arbitrage/status') return Response.json(baseStatus)
    if (url === '/api/arbitrage/snapshot') return Response.json(baseSnapshot)
    const alerts = makeAlerts().map(a => ({ ...a, polls }))
    return Response.json({ ...filterAlertsLikeServer(alerts, url), alertRevision: revision })
  })
  render(<ArbitrageDashboard funds={[]} />)
  await screen.findByText('Open opportunities')
  fireEvent.change(screen.getByLabelText('History status filter'), { target: { value: 'open' } })
  await screen.findByRole('button', { name: 'Dismiss filtered (3)' })
  expect(screen.queryByText(/29 polls/)).toBeNull()

  polls = 29
  revision = 2
  socket.emit('arbitrage:status', { alertRevision: revision })
  // The open card and the filtered History entry for the same alert both move.
  await waitFor(() => expect(screen.queryByText(/27 polls/)).toBeNull(), { timeout: 4000 })
  expect(screen.getAllByText(/29 polls/).length).toBeGreaterThan(3)
})

describe('Arbitrage Venue settings shortcut focuses its venue once (#3756)', () => {
  let statusReads
  let heldStatus

  beforeEach(() => {
    statusReads = 0
    heldStatus = null
    const alerts = makeAlerts()
    mockApi(['GET /api/arbitrage/status', 'GET /api/arbitrage/snapshot', 'GET /api/arbitrage/alerts?limit=500'], async url => {
      if (url === '/api/arbitrage/snapshot') return Response.json(baseSnapshot)
      if (url !== '/api/arbitrage/status') return Response.json(filterAlertsLikeServer(alerts, url))
      statusReads++
      await heldStatus
      return Response.json(baseStatus)
    })
  })

  const venueCheckbox = id => within(document.querySelector(`[data-venue-settings="${id}"]`)).getByRole('checkbox')
  // The Kraken alert's button, so a jump is told apart from the first venue.
  const openKraken = async () => {
    await screen.findAllByText('BTC/EUR')
    let node = screen.getAllByText('BTC/EUR')[0]
    while (!within(node).queryByRole('button', { name: 'Venue settings' })) node = node.parentElement
    fireEvent.click(within(node).getByRole('button', { name: 'Venue settings' }))
  }
  const tab = name => screen.getByRole('tab', { name })

  it('keeps focus where the operator put it across a status refresh and a venue switch', async () => {
    const realtime = fakeRealtime({ shared: true, startConnected: true })
    const start = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start)
    try {
      render(<StrictMode><ArbitrageDashboard funds={[]} /></StrictMode>)
      await openKraken()
      await waitFor(() => expect(document.activeElement).toBe(venueCheckbox('kraken')))

      const field = screen.getByLabelText('Alert at net edge (bps, after fees)')
      field.focus()
      const scroll = vi.fn()
      document.querySelector('[data-venue-settings="kraken"]').scrollIntoView = scroll
      const reads = statusReads
      clock.mockReturnValue(start + 2100)
      act(() => realtime.emit('arbitrage:status', {}))
      await waitFor(() => expect(statusReads).toBeGreaterThan(reads))
      await act(async () => {})
      expect(document.activeElement).toBe(field)

      venueCheckbox('coinbase').focus()
      fireEvent.click(venueCheckbox('coinbase'))
      clock.mockReturnValue(start + 4200)
      const later = statusReads
      act(() => realtime.emit('arbitrage:status', {}))
      await waitFor(() => expect(statusReads).toBeGreaterThan(later))
      await act(async () => {})
      expect(document.activeElement).toBe(venueCheckbox('coinbase'))
      expect(scroll).not.toHaveBeenCalled()
    } finally {
      clock.mockRestore()
    }
  })

  it('does not jump when the tab is opened by hand, and jumps again from the shortcut', async () => {
    render(<ArbitrageDashboard funds={[]} />)
    await openKraken()
    await waitFor(() => expect(document.activeElement).toBe(venueCheckbox('kraken')))

    // Leave by keyboard, return by click.
    fireEvent.keyDown(tab(/Settings/), { key: 'Home' })
    await screen.findByText('Open opportunities')
    tab(/Settings/).focus()
    fireEvent.click(tab(/Settings/))
    await screen.findByLabelText('Alert at net edge (bps, after fees)')
    expect(document.activeElement).toBe(tab(/Settings/))
    expect(document.querySelector('[data-venue-settings="kraken"]').className).not.toContain('ring-2')

    fireEvent.click(tab(/Monitor/))
    await openKraken()
    await waitFor(() => expect(document.activeElement).toBe(venueCheckbox('kraken')))
  })

  it('focuses the venue when the status loads after the tab opens', async () => {
    const pending = Promise.withResolvers()
    heldStatus = pending.promise
    render(<ArbitrageDashboard funds={[]} />)
    await openKraken()
    expect(document.querySelector('[data-venue-settings="kraken"]')).toBeNull()
    await act(async () => pending.resolve())
    await waitFor(() => expect(document.activeElement).toBe(venueCheckbox('kraken')))
  })
})
