import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import {
  countExposedRunningFunds,
  countRunningActiveFunds,
  fundDashboardPath,
  matchAlertToFunds,
} from '../src/utils/sentinelFundMatcher.mjs'
import { SentinelAlertCard } from '../src/components/sentinel/Dashboard.jsx'
import AlertBanner from '../src/components/sentinel/AlertBanner.jsx'
import SentinelProvider from '../src/components/sentinel/SentinelProvider.jsx'
import { useSentinelContext } from '../src/components/sentinel/SentinelContext.js'
import Overview from '../src/components/Overview.jsx'
import { FLEET_PREFS_STORAGE_KEY } from '../src/utils/fleetTriage.mjs'
import { apiGet } from '../src/utils/apiClient'
import { fakeRealtime } from './fixtures/fakeRealtime'
import { mockApi } from './fixtures/vitestApi'

vi.mock('../src/lib/router', () => ({
  Link: ({ to, children, ...props }) => <a href={to} {...props}>{children}</a>,
}))
vi.mock('../src/lib/routerContext', async (importOriginal) => ({
  ...await importOriginal(),
  useNavigate: () => vi.fn(),
}))
vi.mock('../src/utils/apiClient', () => ({
  apiGet: vi.fn(),
  apiPost: vi.fn(),
  apiPut: vi.fn(),
  apiDelete: vi.fn(),
  describeMutationFailure: vi.fn(() => 'Request failed'),
}))
vi.mock('../src/components/AddFundModal', () => ({ default: () => null }))
vi.mock('../src/components/ClosedFundCard', () => ({ default: () => null }))
vi.mock('../src/components/icons', () => ({ ExternalLink: () => null, Pause: () => null, Play: () => null }))
vi.mock('../src/components/celestial/CelestialVisualization', () => ({
  default: () => <div data-testid="celestial-visualization" />,
}))

const SAMPLE_FUNDS = [
  { name: 'coinbase', pair: 'BTC-USDC', regimeRunning: true, lifecycle: 'active' },
  { name: 'coinbase', pair: 'ETH-USDC', regimeRunning: true, lifecycle: 'active' },
  { name: 'gemini', pair: 'BTCUSD', regimeRunning: false, lifecycle: 'active' },
  { name: 'cryptocom', pair: 'SOL_USD', regimeRunning: true, lifecycle: 'active' },
  { name: 'cryptocom', pair: 'CRO_USD', regimeRunning: false, lifecycle: 'closed' },
]

describe('sentinelFundMatcher', () => {
  it('matches alerts by exchange name (including display names like Crypto.com) and sets single-exchange overviewPath', () => {
    const coinbaseAlert = {
      title: 'Coinbase Advanced Trade API experiencing elevated order latency',
      summary: 'Order placement degraded across spot pairs.',
      source: 'CoinDesk',
      category: 'market_event',
      matchedKeywords: ['outage'],
    }
    const result = matchAlertToFunds(coinbaseAlert, SAMPLE_FUNDS)
    expect(result.scope).toBe('matched')
    expect(result.funds.map(fundDashboardPath)).toEqual([
      '/coinbase/BTC-USDC',
      '/coinbase/ETH-USDC',
    ])
    expect(result.matchedExchanges).toEqual(['coinbase'])
    expect(result.overviewPath).toBe('/?exchange=coinbase')
    expect(result.runningCount).toBe(2)

    const cryptoComAlert = {
      title: 'Crypto.com schedules spot maintenance window',
      summary: 'Brief pause expected.',
      source: 'Status',
      category: 'market_event',
    }
    const cryptoMatch = matchAlertToFunds(cryptoComAlert, SAMPLE_FUNDS)
    expect(cryptoMatch.scope).toBe('matched')
    expect(cryptoMatch.funds.map(fundDashboardPath)).toEqual(['/cryptocom/SOL_USD'])
    expect(cryptoMatch.overviewPath).toBe('/?exchange=cryptocom')
  })

  it('uses word-boundary token checks so short asset symbols do not match substrings', () => {
    const falsePositiveAlert = {
      title: 'Macro solution consolidates whether crypto methods evolve',
      summary: 'No specific venue or ticker mentioned in this macro digest.',
      source: 'CoinDesk',
      category: 'other',
      matchedKeywords: ['consolidate', 'macro'],
    }
    const noMatch = matchAlertToFunds(falsePositiveAlert, SAMPLE_FUNDS)
    expect(noMatch.scope).toBe('none')
    expect(noMatch.funds).toEqual([])

    // USDC must not trigger USD-quoted funds (gemini/BTCUSD, cryptocom/SOL_USD)
    const usdcAlert = {
      title: 'USDC issuer publishes monthly reserve attestation',
      summary: 'Full backing confirmed.',
      source: 'Reuters',
      category: 'regulatory',
      matchedKeywords: ['USDC'],
    }
    const usdcMatch = matchAlertToFunds(usdcAlert, SAMPLE_FUNDS)
    expect(usdcMatch.scope).toBe('matched')
    expect(usdcMatch.funds.map(fundDashboardPath)).toEqual([
      '/coinbase/BTC-USDC',
      '/coinbase/ETH-USDC',
    ])

    // BTC across multiple exchanges -> overviewPath falls back to unfiltered '/'
    const btcAlert = {
      title: 'BTC volatility spikes on ETF flows',
      summary: 'Large spot volume across venues.',
      source: 'Bloomberg',
      category: 'market_event',
      matchedKeywords: ['BTC'],
    }
    const btcMatch = matchAlertToFunds(btcAlert, SAMPLE_FUNDS)
    expect(btcMatch.scope).toBe('matched')
    expect(btcMatch.funds.map(fundDashboardPath)).toEqual([
      '/coinbase/BTC-USDC',
      '/gemini/BTCUSD',
    ])
    expect(btcMatch.overviewPath).toBe('/')
  })

  it('classifies macro categories with no explicit exchange or asset match as market-wide across active funds', () => {
    for (const category of ['monetary_policy', 'economic_data', 'geopolitical']) {
      const alert = {
        title: 'Central bank signals slower pace of rate cuts',
        summary: 'Broad risk-asset repricing expected.',
        source: 'Reuters',
        category,
        matchedKeywords: ['rates'],
      }
      const result = matchAlertToFunds(alert, SAMPLE_FUNDS)
      expect(result.scope).toBe('market-wide')
      // Excludes the closed CRO_USD fund
      expect(result.funds).toHaveLength(4)
      expect(result.runningCount).toBe(3)
      expect(result.overviewPath).toBe('/')
    }
  })

  it('deduplicates exposed running funds across multiple alerts', () => {
    const alerts = [
      {
        id: 'a1',
        title: 'Coinbase API latency',
        category: 'market_event',
      },
      {
        id: 'a2',
        title: 'ETH gas fees surge',
        category: 'market_event',
      },
    ]
    // coinbase/BTC-USDC + coinbase/ETH-USDC (ETH-USDC matched by both, counted once)
    expect(countExposedRunningFunds(alerts, SAMPLE_FUNDS)).toBe(2)

    // Adding a macro alert brings in cryptocom/SOL_USD (running), excludes gemini/BTCUSD (stopped) and closed CRO_USD
    const withMacro = [
      ...alerts,
      { id: 'a3', title: 'Federal Reserve holds rates steady', category: 'monetary_policy' },
    ]
    expect(countExposedRunningFunds(withMacro, SAMPLE_FUNDS)).toBe(3)

    // Empty funds returns 0
    expect(countExposedRunningFunds(withMacro, [])).toBe(0)
    expect(countRunningActiveFunds(SAMPLE_FUNDS)).toBe(3)
  })
})

describe('SentinelAlertCard inline Affected funds strip', () => {
  it('renders clickable matched fund chips with status and exchange-filtered View in Overview link', () => {
    const alert = {
      id: 'a1',
      severity: 'critical',
      category: 'market_event',
      source: 'CoinDesk',
      title: 'Coinbase Advanced Trade API experiencing elevated order latency',
      summary: 'Order placement endpoints are degraded.',
      suggestedAction: 'Monitor open Coinbase orders.',
      publishedAt: Date.now() - 120_000,
    }
    render(<SentinelAlertCard alert={alert} funds={SAMPLE_FUNDS} onDismiss={() => {}} />)

    expect(screen.getByText('Affected funds:')).toBeTruthy()
    const btcLink = screen.getByRole('link', { name: 'coinbase / BTC-USDC · Running' })
    const ethLink = screen.getByRole('link', { name: 'coinbase / ETH-USDC · Running' })
    const overviewLink = screen.getByRole('link', { name: /View in Overview/ })

    expect(btcLink.getAttribute('href')).toBe('/coinbase/BTC-USDC')
    expect(ethLink.getAttribute('href')).toBe('/coinbase/ETH-USDC')
    expect(overviewLink.getAttribute('href')).toBe('/?exchange=coinbase')
  })

  it('caps inline fund chips at 4 with a +N more overflow link to the filtered overview', () => {
    const manyCoinbaseFunds = [
      { name: 'coinbase', pair: 'BTC-USDC', regimeRunning: true, lifecycle: 'active' },
      { name: 'coinbase', pair: 'ETH-USDC', regimeRunning: true, lifecycle: 'active' },
      { name: 'coinbase', pair: 'SOL-USDC', regimeRunning: true, lifecycle: 'active' },
      { name: 'coinbase', pair: 'LINK-USDC', regimeRunning: false, lifecycle: 'active' },
      { name: 'coinbase', pair: 'AVAX-USDC', regimeRunning: false, lifecycle: 'active' },
      { name: 'coinbase', pair: 'DOGE-USDC', regimeRunning: false, lifecycle: 'active' },
    ]
    const alert = {
      id: 'a2',
      severity: 'critical',
      category: 'market_event',
      source: 'CoinDesk',
      title: 'Coinbase API degraded',
      publishedAt: Date.now(),
    }
    render(<SentinelAlertCard alert={alert} funds={manyCoinbaseFunds} onDismiss={() => {}} />)

    expect(screen.getByRole('link', { name: 'coinbase / BTC-USDC · Running' })).toBeTruthy()
    expect(screen.getByRole('link', { name: 'coinbase / ETH-USDC · Running' })).toBeTruthy()
    expect(screen.getByRole('link', { name: 'coinbase / SOL-USDC · Running' })).toBeTruthy()
    expect(screen.getByRole('link', { name: 'coinbase / AVAX-USDC · Stopped' })).toBeTruthy()
    expect(screen.queryByRole('link', { name: /LINK-USDC/ })).toBeNull()

    const moreLink = screen.getByRole('link', { name: '+2 more' })
    expect(moreLink.getAttribute('href')).toBe('/?exchange=coinbase')
  })

  it('labels macro alerts with no explicit match as Market-wide and links to fleet overview', () => {
    const alert = {
      id: 'a3',
      severity: 'warning',
      category: 'monetary_policy',
      source: 'Reuters',
      title: 'Federal Reserve signals slower pace of rate cuts',
      suggestedAction: 'Review leverage and volatility exposure across active funds.',
      publishedAt: Date.now(),
    }
    render(<SentinelAlertCard alert={alert} funds={SAMPLE_FUNDS} onDismiss={() => {}} />)

    expect(screen.getByText('Affected funds:')).toBeTruthy()
    expect(screen.getByText('Market-wide (4 active funds)')).toBeTruthy()
    expect(screen.getByRole('link', { name: /View in Overview/ }).getAttribute('href')).toBe('/')
  })
})

function buildMockSentinelApi(allItems, { failAlerts = () => false, statusOverrides = {} } = {}) {
  return async (url) => {
    const parsed = new URL(url, 'http://localhost')
    if (parsed.pathname.endsWith('/status')) {
      const criticalAlerts = allItems.filter(a => !a.dismissed && a.severity === 'critical').length
      const warningAlerts = allItems.filter(a => !a.dismissed && a.severity === 'warning').length
      return {
        ok: true,
        data: {
          criticalAlerts,
          warningAlerts,
          alertRevision: 1,
          alertEpoch: 'epoch-1',
          config: { enabled: true, feeds: [] },
          ...statusOverrides,
        },
      }
    }
    if (failAlerts(url)) {
      return { ok: false, error: 'Alerts endpoint unavailable' }
    }
    const activeOnly = parsed.searchParams.get('activeOnly') === 'true'
    const severitiesParam = parsed.searchParams.get('severities')
    const severities = severitiesParam ? new Set(severitiesParam.split(',')) : null
    const limit = Number(parsed.searchParams.get('limit') || 50)
    const offset = Number(parsed.searchParams.get('offset') || 0)

    const filtered = allItems.filter((item) => {
      if (activeOnly && item.dismissed) return false
      if (severities && !severities.has(item.severity)) return false
      return true
    })
    return {
      ok: true,
      data: {
        items: filtered.slice(offset, offset + limit),
        total: filtered.length,
        limit,
        offset,
        alertRevision: 1,
        alertEpoch: 'epoch-1',
      },
    }
  }
}

function LoadMoreTrigger() {
  const { loadMoreAlerts } = useSentinelContext()
  return <button type="button" onClick={() => loadMoreAlerts()}>Load more test alerts</button>
}

function SentinelBannerProbe() {
  const { alertsError, status, banner } = useSentinelContext()
  return (
    <output
      data-testid="sentinel-banner-probe"
      data-alerts-error={alertsError ? 'yes' : 'no'}
      data-status-active={(status?.criticalAlerts ?? 0) + (status?.warningAlerts ?? 0)}
      data-banner-failed={String(Boolean(banner.failed))}
      data-banner-fresh={String(banner.alertsFresh)}
    />
  )
}

describe('AlertBanner exposed running funds count', () => {
  beforeEach(() => {
    fakeRealtime({ shared: true, startConnected: true })
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('discloses partial exposure on off-/sentinel critical-only previews when warnings match other running funds, and omits when no funds are loaded', async () => {
    const now = new Date().toISOString()
    const items = [
      {
        id: 'c1',
        title: 'Coinbase API experiencing intermittent 503 errors',
        severity: 'critical',
        category: 'market_event',
        detectedAt: now,
      },
      {
        id: 'w1',
        title: 'Crypto.com schedules spot maintenance window',
        severity: 'warning',
        category: 'market_event',
        detectedAt: now,
      },
    ]
    apiGet.mockImplementation(buildMockSentinelApi(items))

    const { rerender } = render(<AlertBanner funds={SAMPLE_FUNDS} />)
    const pill = await screen.findByText('At least 2 running funds exposed')
    expect(pill.getAttribute('title')).toBe('Based on 1 of 2 active alerts loaded')
    expect(screen.queryByText(/^2 running funds exposed$/)).toBeNull()
    expect(screen.getByRole('link', { name: /View details/ }).textContent).toContain('(+1 more)')
    expect(screen.getByRole('button', { name: 'Dismiss all (2)' })).toBeTruthy()

    rerender(<AlertBanner funds={[]} />)
    expect(screen.queryByText(/running fund.*exposed/)).toBeNull()
  })

  it('shows exact exposure count when the banner preview contains all active alerts', async () => {
    const now = new Date().toISOString()
    const items = [
      {
        id: 'w1',
        title: 'Coinbase API experiencing intermittent 503 errors',
        severity: 'warning',
        category: 'market_event',
        detectedAt: now,
      },
      {
        id: 'w2',
        title: 'Crypto.com schedules spot maintenance window',
        severity: 'warning',
        category: 'market_event',
        detectedAt: now,
      },
    ]
    apiGet.mockImplementation(buildMockSentinelApi(items))

    render(<AlertBanner funds={SAMPLE_FUNDS} />)
    const pill = await screen.findByText('3 running funds exposed')
    expect(pill.getAttribute('title')).toBeNull()
    expect(screen.queryByText(/At least/)).toBeNull()
  })

  it('wraps the banner below md and keeps the headline a minimum basis when funds are exposed', async () => {
    const now = new Date().toISOString()
    apiGet.mockImplementation(buildMockSentinelApi([
      {
        id: 'w1',
        title: 'Coinbase API experiencing intermittent 503 errors',
        severity: 'warning',
        category: 'market_event',
        detectedAt: now,
      },
      {
        id: 'w2',
        title: 'Crypto.com schedules spot maintenance window',
        severity: 'warning',
        category: 'market_event',
        detectedAt: now,
      },
    ]))

    render(<AlertBanner funds={SAMPLE_FUNDS} />)
    const pill = await screen.findByText('3 running funds exposed')
    const link = screen.getByRole('link', { name: /View details/ })
    const banner = link.parentElement
    const dismiss = screen.getByRole('button', { name: 'Dismiss all (2)' })

    // Banner: one row at md+, wraps onto compact rows below md.
    expect(banner.className).toContain('flex-wrap')
    expect(banner.className).toContain('md:flex-nowrap')
    expect(banner.className).not.toContain('inline-flex')
    expect(dismiss.className).toContain('ml-auto')
    expect(dismiss.className).toContain('md:ml-0')

    // Below md the link keeps 16rem, so the actions wrap under it instead of squeezing the headline.
    expect(link.className).toContain('basis-64')
    expect(link.className).toContain('md:basis-0')
    expect(link.className).toContain('grow')
    expect(link.className).toContain('min-w-0')
    expect(link.className).toContain('flex-wrap')
    expect(link.className).toContain('md:flex-nowrap')

    // Headline group reserves a 12rem minimum basis next to the ALERT/WARNING label.
    const headlineGroup = link.querySelector('.basis-48')
    expect(headlineGroup).not.toBeNull()
    expect(headlineGroup.className).toContain('min-w-0')
    expect(headlineGroup.className).toContain('grow')
    expect(headlineGroup.textContent).toMatch(/ALERT|WARNING/)
    expect(headlineGroup.contains(pill)).toBe(false)
    expect(pill.className).toContain('shrink-0')
    expect(screen.getByText('View details').className).toContain('hidden md:inline')
  })

  it('discloses partial exposure when active warnings exceed the 10-item banner preview cap', async () => {
    const now = new Date().toISOString()
    const items = [
      ...Array.from({ length: 10 }, (_, i) => ({
        id: `w${i}`,
        title: `Coinbase API latency spike #${i + 1}`,
        severity: 'warning',
        category: 'market_event',
        detectedAt: now,
      })),
      {
        id: 'w10',
        title: 'Crypto.com schedules spot maintenance window',
        severity: 'warning',
        category: 'market_event',
        detectedAt: now,
      },
    ]
    apiGet.mockImplementation(buildMockSentinelApi(items))

    render(<AlertBanner funds={SAMPLE_FUNDS} />)
    const pill = await screen.findByText('At least 2 running funds exposed')
    expect(pill.getAttribute('title')).toBe('Based on 10 of 11 active alerts loaded')
  })

  it('discloses partial exposure on paginated /sentinel routes until remaining active alerts are loaded', async () => {
    const now = new Date().toISOString()
    const items = [
      {
        id: 'c1',
        title: 'Coinbase API experiencing intermittent 503 errors',
        severity: 'critical',
        category: 'market_event',
        detectedAt: now,
      },
      ...Array.from({ length: 49 }, (_, i) => ({
        id: `info-${i}`,
        title: `Routine digest #${i + 1}`,
        severity: 'info',
        category: 'other',
        detectedAt: now,
      })),
      {
        id: 'w1',
        title: 'Crypto.com schedules spot maintenance window',
        severity: 'warning',
        category: 'market_event',
        detectedAt: now,
      },
    ]
    apiGet.mockImplementation(buildMockSentinelApi(items))

    render(
      <SentinelProvider isSentinelRoute>
        <AlertBanner funds={SAMPLE_FUNDS} />
        <LoadMoreTrigger />
      </SentinelProvider>,
    )

    await screen.findByText('At least 2 running funds exposed')
    expect(screen.queryByText(/^2 running funds exposed$/)).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Load more test alerts' }))
    await screen.findByText('3 running funds exposed')
    expect(screen.queryByText(/At least/)).toBeNull()
  })

  it('omits exposure count when a refresh fails and banner alerts are stale', async () => {
    const now = new Date().toISOString()
    const items = [
      {
        id: 'c1',
        title: 'Coinbase API experiencing intermittent 503 errors',
        severity: 'critical',
        category: 'market_event',
        detectedAt: now,
      },
    ]
    let failAlerts = false
    let revision = 1
    apiGet.mockImplementation((url) => {
      const handler = buildMockSentinelApi(items, {
        failAlerts: () => failAlerts,
        statusOverrides: { alertRevision: revision },
      })
      return handler(url)
    })

    const rt = fakeRealtime({ shared: true, startConnected: true })
    render(<AlertBanner funds={SAMPLE_FUNDS} />)
    await screen.findByText('2 running funds exposed')

    failAlerts = true
    revision = 2
    rt.emit('sentinel:alert', {})

    await screen.findByText(/Sentinel alerts unavailable\./)
    expect(screen.queryByText(/running fund.*exposed/)).toBeNull()
  })

  it('hides exposure count on /sentinel when history read fails after status reports zero active alerts, without altering legacy banner error UI', async () => {
    const now = new Date().toISOString()
    const items = [
      {
        id: 'c1',
        title: 'Coinbase API experiencing intermittent 503 errors',
        severity: 'critical',
        category: 'market_event',
        detectedAt: now,
      },
    ]
    let failAlerts = false
    let revision = 1
    let criticalAlerts = 1
    apiGet.mockImplementation((url) => {
      const handler = buildMockSentinelApi(items, {
        failAlerts: () => failAlerts,
        statusOverrides: { alertRevision: revision, criticalAlerts, warningAlerts: 0 },
      })
      return handler(url)
    })

    const rt = fakeRealtime({ shared: true, startConnected: true })
    render(
      <SentinelProvider isSentinelRoute>
        <AlertBanner funds={SAMPLE_FUNDS} />
        <SentinelBannerProbe />
      </SentinelProvider>,
    )
    await screen.findByText('2 running funds exposed')

    failAlerts = true
    revision = 2
    criticalAlerts = 0
    rt.emit('sentinel:status', { alertRevision: 2 })

    await waitFor(() => {
      const probe = screen.getByTestId('sentinel-banner-probe')
      expect(probe.getAttribute('data-alerts-error')).toBe('yes')
      expect(probe.getAttribute('data-status-active')).toBe('0')
      expect(probe.getAttribute('data-banner-failed')).toBe('false')
      expect(probe.getAttribute('data-banner-fresh')).toBe('false')
    }, { timeout: 4000 })

    // Retained history must not be presented as a valid lower bound or exact count.
    expect(screen.queryByText(/running fund.*exposed/)).toBeNull()
    // Legacy banner error UI stays tied to banner.failed / statusError.
    expect(screen.queryByText(/Sentinel alerts unavailable\./)).toBeNull()
    expect(screen.getByRole('link', { name: /View details/ }).textContent).toContain('Coinbase API experiencing intermittent 503 errors')
  })

  it('hides exposure count on /sentinel when history read fails while status still reports active alerts', async () => {
    const now = new Date().toISOString()
    const items = [
      {
        id: 'c1',
        title: 'Coinbase API experiencing intermittent 503 errors',
        severity: 'critical',
        category: 'market_event',
        detectedAt: now,
      },
    ]
    let failAlerts = false
    let revision = 1
    apiGet.mockImplementation((url) => {
      const handler = buildMockSentinelApi(items, {
        failAlerts: () => failAlerts,
        statusOverrides: { alertRevision: revision, criticalAlerts: 1, warningAlerts: 0 },
      })
      return handler(url)
    })

    const rt = fakeRealtime({ shared: true, startConnected: true })
    render(
      <SentinelProvider isSentinelRoute>
        <AlertBanner funds={SAMPLE_FUNDS} />
        <SentinelBannerProbe />
      </SentinelProvider>,
    )
    await screen.findByText('2 running funds exposed')

    failAlerts = true
    revision = 2
    rt.emit('sentinel:status', { alertRevision: 2 })

    await waitFor(() => {
      const probe = screen.getByTestId('sentinel-banner-probe')
      expect(probe.getAttribute('data-alerts-error')).toBe('yes')
      expect(probe.getAttribute('data-status-active')).toBe('1')
      expect(probe.getAttribute('data-banner-failed')).toBe('true')
      expect(probe.getAttribute('data-banner-fresh')).toBe('false')
    }, { timeout: 4000 })

    expect(screen.queryByText(/running fund.*exposed/)).toBeNull()
    expect(screen.getByText(/Sentinel alerts unavailable\./)).toBeTruthy()
  })

  it('keeps exposure count hidden on fallback history during route transition off /sentinel after a failed history read', async () => {
    const now = new Date().toISOString()
    const items = [
      {
        id: 'c1',
        title: 'Coinbase API experiencing intermittent 503 errors',
        severity: 'critical',
        category: 'market_event',
        detectedAt: now,
      },
    ]
    let failAlerts = false
    let revision = 1
    let criticalAlerts = 1
    let holdStatusGate = null
    apiGet.mockImplementation(async (url) => {
      if (holdStatusGate && url.endsWith('/status')) {
        await holdStatusGate.promise
      }
      const handler = buildMockSentinelApi(items, {
        failAlerts: () => failAlerts,
        statusOverrides: { alertRevision: revision, criticalAlerts, warningAlerts: 0 },
      })
      return handler(url)
    })

    const rt = fakeRealtime({ shared: true, startConnected: true })
    const { rerender } = render(
      <SentinelProvider isSentinelRoute>
        <AlertBanner funds={SAMPLE_FUNDS} />
        <SentinelBannerProbe />
      </SentinelProvider>,
    )
    await screen.findByText('2 running funds exposed')

    failAlerts = true
    revision = 2
    criticalAlerts = 0
    rt.emit('sentinel:status', { alertRevision: 2 })

    await waitFor(() => {
      const probe = screen.getByTestId('sentinel-banner-probe')
      expect(probe.getAttribute('data-alerts-error')).toBe('yes')
      expect(probe.getAttribute('data-banner-fresh')).toBe('false')
    }, { timeout: 4000 })
    expect(screen.queryByText(/running fund.*exposed/)).toBeNull()

    // Navigate off /sentinel while the off-route status refresh is still in flight:
    // fallback derivedBannerAlerts is shown, but alertsFresh remains false.
    holdStatusGate = Promise.withResolvers()
    rerender(
      <SentinelProvider isSentinelRoute={false}>
        <AlertBanner funds={SAMPLE_FUNDS} />
        <SentinelBannerProbe />
      </SentinelProvider>,
    )
    expect(screen.getByTestId('sentinel-banner-probe').getAttribute('data-banner-fresh')).toBe('false')
    expect(screen.queryByText(/running fund.*exposed/)).toBeNull()

    holdStatusGate.resolve()
    await waitFor(() => {
      expect(screen.queryByRole('link', { name: /View details/ })).toBeNull()
    })
  })
})

describe('Overview ?exchange= URL hydration', () => {
  beforeEach(() => {
    localStorage.clear()
    window.history.replaceState({}, '', '/')
    fakeRealtime({ shared: true, startConnected: true })
  })

  afterEach(() => {
    localStorage.clear()
    window.history.replaceState({}, '', '/')
    vi.restoreAllMocks()
  })

  it('hydrates exchangeFilter from ?exchange= on mount and overrides stored localStorage preference', async () => {
    localStorage.setItem(FLEET_PREFS_STORAGE_KEY, JSON.stringify({
      viewMode: 'cards',
      triageFilter: 'all',
      exchangeFilter: 'gemini',
      sortField: 'api',
      sortDir: 'asc',
    }))
    window.history.replaceState({}, '', '/?exchange=Coinbase')

    const funds = [
      { name: 'coinbase', pair: 'BTC-USDC' },
      { name: 'gemini', pair: 'BTCUSD' },
    ]
    mockApi([
      'GET /api/coinbase/regime/status?pair=BTC-USDC',
      'GET /api/gemini/regime/status?pair=BTCUSD',
    ], async () => Response.json({
      status: {
        isRunning: true,
        health: { mode: 'ACTIVE' },
        regime: { mode: 'HARVEST' },
        entryGate: {},
        positionCoverage: { hasLedgerGap: false },
        position: { totalAsset: 1, totalCostBasis: 1000, unrealizedPnL: 50, realizedPnL: 100, cyclesCompleted: 5 },
        market: { lastPrice: 100 },
        apy: {
          deployedInPosition: 1000,
          availableCapital: 200,
          capitalBasis: 1200,
          realizedReturn: 100,
          totalReturn: 150,
          estimatedApy: 20,
          elapsedDays: 30,
          projectionReady: true,
        },
        celestial: { bodiesActive: 1, bodies: [{ id: 'sun-1', tier: 'sun', costBasis: 1000 }] },
      },
    }))

    render(<Overview funds={funds} fundsLoaded={true} fundsError={null} refreshFunds={() => {}} onAddFund={() => {}} />)

    await waitFor(() => {
      expect(screen.getByText('1 of 2 active funds shown')).toBeTruthy()
    })
    expect(screen.getByRole('link', { name: /BTC-USDC/ })).toBeTruthy()
    expect(screen.queryByRole('link', { name: /BTCUSD/ })).toBeNull()
  })
})
