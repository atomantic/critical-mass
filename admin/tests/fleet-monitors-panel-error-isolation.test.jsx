import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { renderWithToasts } from './renderWithToasts'
import { jsonReply, mockApi } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'

const threeState = vi.hoisted(() => ({
  throwShowcase: false,
  throwTier: null,
}))

vi.mock('@react-three/fiber', () => ({
  useFrame: () => {},
  useThree: (selector) => selector({ camera: { position: { set() {} }, lookAt() {} }, invalidate() {} }),
  Canvas: ({ children, dpr }) => {
    const isTierCard = Array.isArray(dpr) && dpr[1] === 1
    if (!isTierCard && threeState.throwShowcase) {
      throw new Error('Showcase WebGL shader compilation failed')
    }
    return <div data-testid={isTierCard ? 'tier-canvas' : 'showcase-canvas'}>{children}</div>
  },
}))

vi.mock('../src/hooks/useCanvasActive', () => ({
  default: () => ({ active: true, nearView: true }),
  useCanvasActive: () => ({ active: true, nearView: true }),
}))
vi.mock('../src/hooks/useReducedMotion', () => ({ default: () => false }))
vi.mock('../src/components/celestial/CelestialScene', () => ({
  default: () => <div data-testid="celestial-scene" />,
}))
vi.mock('../src/components/celestial/CelestialBody', () => ({
  default: ({ body }) => {
    if (threeState.throwTier && body?.tier === threeState.throwTier) {
      throw new Error(`Three.js geometry error for ${body.tier}`)
    }
    return null
  },
}))
vi.mock('../src/components/celestial/BlackHole', () => ({ default: () => null }))
vi.mock('../src/components/celestial/GalaxyBody', () => ({ default: () => null }))
vi.mock('../src/components/celestial/NebulaBody', () => ({ default: () => null }))
vi.mock('../src/components/celestial/BloomEffect', () => ({ default: () => null }))
vi.mock('../src/components/celestial/OrbitControlsLite', () => ({ default: () => null }))
vi.mock('../src/components/celestial/CelestialVisualization', () => ({
  default: () => <div data-testid="celestial-viz" />,
}))
vi.mock('../src/components/AddFundModal', () => ({ default: () => null }))

import ArbitrageDashboard from '../src/components/arbitrage/Dashboard.jsx'
import SentinelDashboard from '../src/components/sentinel/Dashboard.jsx'
import Systems from '../src/components/Systems.jsx'
import Overview from '../src/components/Overview.jsx'
import { BrowserRouter } from '../src/lib/router'

const fakeJsonResponse = (body) => {
  const res = new Response('{}', {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
  res.json = async () => body
  return res
}

beforeEach(() => {
  threeState.throwShowcase = false
  threeState.throwTier = null
  localStorage.clear()
  window.history.replaceState({}, '', '/')
  fakeRealtime({ shared: true, startConnected: true })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('ArbitrageDashboard panel error isolation', () => {
  it('isolates a failing VenueCard while sibling venues, opportunities, status bar, and history stay live', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    let breakKraken = true

    const config = {
      enabled: true, pollIntervalMs: 60000, notionalUsd: 1000, alertMinNetBps: 50, minAlertNotionalUsd: 500,
      dislocationAlertBps: 300, confirmPolls: 2, closeAfterPolls: 3,
      bookDepth: 50, maxAlerts: 500, quoteCurrencies: ['USD', 'CAD'],
      referenceFx: { enabled: false, refreshMs: 300000 },
      venues: {
        kraken: { enabled: true, takerFeeBps: 40 },
        coinbase: { enabled: true, takerFeeBps: 40 },
      },
    }
    const status = {
      success: true, running: true, enabled: true, pollCount: 5, lastPollAt: new Date().toISOString(), openOpportunities: 1,
      referenceFx: { enabled: false },
      venues: [
        { id: 'kraken', label: 'Kraken', enabled: true, takerFeeBps: 40, ok: true, at: new Date().toISOString() },
        { id: 'coinbase', label: 'Coinbase', enabled: true, takerFeeBps: 40, ok: true, at: new Date().toISOString() },
      ],
      config,
    }
    const healthyVenue = {
      id: 'coinbase', label: 'Coinbase', ok: true, failedBooks: [],
      analysis: {
        home: 'USD', medianImplied: 96000, notionalUsd: 1000, unconvertible: [],
        pairs: [
          { symbol: 'BTC-USD', pair: 'BTC/USD', bid: 95990, ask: 96010, impliedMid: 96000, deviationBps: 0, conversionSource: 'home', conversionPath: [], priceBasis: 'executable', edgeBps: -80, spreadBps: 0 },
        ],
        routes: [],
      },
    }
    const makeSnapshot = () => ({
      success: true,
      venues: {
        kraken: {
          id: 'kraken',
          label: 'Kraken',
          ok: true,
          failedBooks: [],
          get analysis() {
            if (breakKraken) throw new Error('Corrupt Kraken order book snapshot')
            return healthyVenue.analysis
          },
        },
        coinbase: healthyVenue,
      },
    })
    const opportunity = {
      id: 'opp-1', type: 'opportunity', status: 'open', venue: 'coinbase', venueLabel: 'Coinbase', pair: 'BTC/USD',
      openedAt: new Date().toISOString(), lastSeenAt: new Date().toISOString(), polls: 2,
      current: { buyPair: 'BTC/CAD', sellPair: 'BTC/USD', legs: [], netBps: 120, profitUsd: 12, notionalUsd: 1000 },
      peak: { netBps: 120, profitUsd: 12 },
    }

    mockApi([
      'GET /api/arbitrage/status',
      'GET /api/arbitrage/snapshot',
      'GET /api/arbitrage/alerts?limit=500',
    ], async url => {
      if (url === '/api/arbitrage/status') return jsonReply(status)
      if (url === '/api/arbitrage/snapshot') return fakeJsonResponse(makeSnapshot())
      return jsonReply({ success: true, items: [opportunity] })
    })

    renderWithToasts(<ArbitrageDashboard />)

    // Kraken VenueCard fails inside its compact PanelErrorBoundary
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('Kraken venue unavailable')

    // Sibling Coinbase VenueCard, status bar, open opportunities, and history remain live
    expect(screen.getByText('Coinbase', { selector: 'h3' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Poll now' })).toBeTruthy()
    expect(screen.getByRole('heading', { name: 'Open opportunities' })).toBeTruthy()
    expect(screen.getByRole('heading', { name: 'History' })).toBeTruthy()

    // Clicking Retry panel recovers Kraken VenueCard
    breakKraken = false
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry panel' }))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(screen.getByText('Kraken', { selector: 'h3' })).toBeTruthy()
  })

  it('refreshes monitor status unconditionally on Arbitrage status Retry after a successful malformed response and visibly recovers', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    let statusCalls = 0

    const config = {
      enabled: true, pollIntervalMs: 60000, notionalUsd: 1000, alertMinNetBps: 50, minAlertNotionalUsd: 500,
      dislocationAlertBps: 300, confirmPolls: 2, closeAfterPolls: 3,
      bookDepth: 50, maxAlerts: 500, quoteCurrencies: ['USD'],
      referenceFx: { enabled: false, refreshMs: 300000 },
      venues: {
        coinbase: { enabled: true, takerFeeBps: 40 },
      },
    }
    const makeStatus = (malformed) => ({
      success: true,
      running: true,
      enabled: true,
      pollCount: malformed ? { malformed: true } : 7,
      lastPollAt: new Date().toISOString(),
      openOpportunities: 0,
      referenceFx: { enabled: false },
      venues: [
        { id: 'coinbase', label: 'Coinbase', enabled: true, takerFeeBps: 40, ok: true, at: new Date().toISOString() },
      ],
      config,
    })

    mockApi([
      'GET /api/arbitrage/status',
      'GET /api/arbitrage/snapshot',
      'GET /api/arbitrage/alerts?limit=500',
    ], async url => {
      if (url === '/api/arbitrage/status') {
        statusCalls += 1
        return jsonReply(makeStatus(statusCalls === 1))
      }
      if (url === '/api/arbitrage/snapshot') {
        return jsonReply({ success: true, venues: {} })
      }
      return jsonReply({ success: true, items: [] })
    })

    renderWithToasts(<ArbitrageDashboard />)

    // First response was HTTP 200 (no monitorError), yet malformed pollCount threw inside ServiceStatusBar
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('Arbitrage status unavailable')
    expect(statusCalls).toBe(1)

    // Clicking Retry panel must unconditionally re-fetch /api/arbitrage/status and visibly recover
    await act(async () => {
      fireEvent.click(within(alert).getByRole('button', { name: 'Retry panel' }))
    })
    await waitFor(() => {
      expect(statusCalls).toBeGreaterThanOrEqual(2)
      expect(screen.queryByRole('alert')).toBeNull()
    })
    expect(screen.getByText('Polls: 7')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Poll now' })).toBeTruthy()
  })
})

describe('SentinelDashboard panel error isolation', () => {
  it('isolates a broken active alert card while status bar and filter stay usable, and resets when filter changes', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    let breakAlert = true

    const sentinelStatus = {
      running: true,
      pollCount: 4,
      totalAlerts: 1,
      activeAlerts: 1,
      config: {
        enabled: true,
        feeds: [{ name: 'CoinDesk', url: 'https://example.com/rss', enabled: true }],
        pollIntervalMs: 300_000,
        maxAlerts: 200,
        aiClassification: { enabled: false, maxPerHour: 10 },
        keywords: { critical: ['hack'], warning: ['sec'], info: ['etf'] },
      },
    }

    const makeAlert = () => ({
      id: 'alert-1',
      dismissed: false,
      title: 'Exchange outage alert',
      source: 'CoinDesk',
      get severity() {
        if (breakAlert) throw new Error('Malformed alert severity')
        return 'critical'
      },
      get category() {
        return 'exchange_outage'
      },
    })

    mockApi([
      'GET /api/sentinel/status',
      'GET /api/sentinel/alerts?limit=50',
      'GET /api/sentinel/alerts?limit=50&severity=critical',
    ], async url => {
      if (url === '/api/sentinel/status') return jsonReply(sentinelStatus)
      return fakeJsonResponse({ items: [makeAlert()] })
    })

    renderWithToasts(<SentinelDashboard />)

    // The undismissed alerts list fails in place
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('Undismissed alerts unavailable')

    // Status bar and filter control stay interactive
    expect(screen.getByRole('button', { name: 'Force Poll' })).toBeTruthy()
    const filterSelect = screen.getByLabelText('Alert filter')
    expect(filterSelect).toBeTruthy()

    // Changing filter clears the error boundary via resetKeys={[filter, activeTab]}
    breakAlert = false
    fireEvent.change(filterSelect, { target: { value: 'critical' } })
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(await screen.findByText('Exchange outage alert')).toBeTruthy()
  })
})

describe('Systems panel error isolation', () => {
  it('isolates a failing TierPreview canvas and showcase canvas while sibling cards and controls survive', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    threeState.throwTier = 'sun'
    threeState.throwShowcase = true

    render(<Systems />)

    const alerts = screen.getAllByRole('alert')
    expect(alerts.some(a => a.textContent.includes('Celestial showcase unavailable'))).toBe(true)
    expect(alerts.some(a => a.textContent.includes('sun preview unavailable'))).toBe(true)

    // Sibling tier cards (e.g. planet) still render their canvas and controls
    const planetPreview = screen.getByRole('img', { name: 'planet body preview' })
    expect(within(planetPreview).getByTestId('tier-canvas')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Preview planet' })).toBeTruthy()

    // Retry panel on the broken sun TierPreview must not sit inside role="img" so assistive technology can reach it
    threeState.throwTier = null
    const sunAlert = alerts.find(a => a.textContent.includes('sun preview unavailable'))
    expect(sunAlert.closest('[role="img"]')).toBeNull()
    expect(screen.queryByRole('img', { name: 'sun body preview' })).toBeNull()
    const retryButton = within(sunAlert).getByRole('button', { name: 'Retry panel' })
    expect(retryButton.closest('[role="img"]')).toBeNull()
    fireEvent.click(retryButton)
    const sunPreview = screen.getByRole('img', { name: 'sun body preview' })
    expect(within(sunPreview).getByTestId('tier-canvas')).toBeTruthy()

    // Switching camera view clears the showcase error via resetKeys={[view, revision, showcaseCanvasKey]}
    threeState.throwShowcase = false
    fireEvent.click(screen.getByRole('button', { name: 'Top Down' }))
    expect(screen.getByTestId('showcase-canvas')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })
})

describe('Overview panel error isolation', () => {
  it('isolates a failing FundCard while sibling FundCards remain interactive, and recovers on Retry panel', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    let breakBtcFund = true

    const funds = [
      { name: 'coinbase', pair: 'BTC-USDC' },
      { name: 'gemini', pair: 'ETH-USDC' },
    ]

    const makeStatus = (pair) => ({
      isRunning: true,
      position: { totalAsset: 1, totalCostBasis: 1000, realizedPnL: 50 },
      market: {
        get lastPrice() {
          if (pair === 'BTC-USDC' && breakBtcFund) {
            throw new Error('Malformed fund status payload')
          }
          return 50000
        },
      },
      apy: { deployedInPosition: 1000, realizedReturn: 50, totalReturn: 50, estimatedApy: 12, availableCapital: 500 },
      health: { mode: 'ACTIVE' },
    })

    // Return a status where FundCard's own render path throws on a malformed health.mode payload
    mockApi([
      'GET /api/coinbase/regime/status?pair=BTC-USDC',
      'GET /api/gemini/regime/status?pair=ETH-USDC',
    ], async url => {
      const pair = url.includes('BTC-USDC') ? 'BTC-USDC' : 'ETH-USDC'
      const body = {
        status: {
          ...makeStatus(pair),
          market: { lastPrice: 50000 },
          health: {
            mode: pair === 'BTC-USDC' && breakBtcFund ? { malformed: true } : 'ACTIVE',
          },
        },
      }
      return fakeJsonResponse(body)
    })

    render(<BrowserRouter><Overview funds={funds} fundsLoaded /></BrowserRouter>)

    // Sibling Gemini / ETH-USDC card renders normally
    expect(await screen.findByText('ETH-USDC')).toBeTruthy()
    // Broken Coinbase / BTC-USDC card is isolated in its compact PanelErrorBoundary
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('Coinbase / BTC-USDC unavailable')

    // Retry panel invokes retryFund and recovers once payload is healthy
    breakBtcFund = false
    await act(async () => {
      fireEvent.click(within(alert).getByRole('button', { name: 'Retry panel' }))
    })
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(screen.getByText('BTC-USDC')).toBeTruthy()
  })
})
