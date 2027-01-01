import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { StrictMode } from 'react'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithToasts as render } from './renderWithToasts'
import SentinelDashboard from '../src/components/sentinel/Dashboard.jsx'
import { mockApi } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'

const makeStatus = (overrides = {}) => ({
  running: true,
  config: {
    enabled: true,
    pollIntervalMs: 300000,
    aiEnabled: false,
    notifyTelegram: false,
    feeds: [
      { name: 'CoinDesk', url: 'https://coindesk.example/rss', enabled: true },
      { name: 'The Block', url: 'https://theblock.example/rss', enabled: true },
    ],
    keywords: { critical: ['exploit'], warning: ['sec'], info: [] },
  },
  pollCount: 5,
  totalAlerts: 4,
  activeAlerts: 3,
  ...overrides,
})

const makeAlerts = () => [
  {
    id: 'alert-1',
    severity: 'critical',
    source: 'CoinDesk',
    category: 'exchange_incident',
    title: 'Exchange halts BTC withdrawals after exploit',
    summary: 'Hot wallet compromised.',
    matchedKeywords: ['exploit', 'withdrawals'],
    publishedAt: Date.now() - 60_000,
    dismissed: false,
  },
  {
    id: 'alert-2',
    severity: 'warning',
    source: 'The Block',
    category: 'regulatory',
    title: 'SEC delays ETF decision',
    summary: 'Review extended.',
    matchedKeywords: ['sec'],
    publishedAt: Date.now() - 120_000,
    dismissed: false,
  },
  {
    id: 'alert-3',
    severity: 'warning',
    source: 'CoinDesk',
    category: 'regulatory',
    title: 'CoinDesk reports regulatory update',
    summary: 'New compliance guidance.',
    matchedKeywords: ['sec'],
    publishedAt: Date.now() - 180_000,
    dismissed: false,
  },
  {
    id: 'alert-4',
    severity: 'info',
    source: 'CoinDesk',
    category: 'macro',
    title: 'CoinDesk archived liquidity note',
    summary: 'Older dismissed note.',
    matchedKeywords: ['liquidity'],
    publishedAt: Date.now() - 240_000,
    dismissed: true,
  },
]

const filterAlertsLikeServer = (allAlerts, url) => {
  const parsed = new URL(url, 'http://localhost')
  const severity = parsed.searchParams.get('severity')
  const q = (parsed.searchParams.get('q') || '').trim().toLowerCase()
  const source = (parsed.searchParams.get('source') || '').trim().toLowerCase()
  const category = (parsed.searchParams.get('category') || '').trim().toLowerCase()
  const limit = Number(parsed.searchParams.get('limit') || 50)
  const offset = Number(parsed.searchParams.get('offset') || 0)

  const filtered = allAlerts.filter(a => {
    if (severity && a.severity !== severity) return false
    if (source && String(a.source || '').toLowerCase() !== source) return false
    if (category && String(a.category || '').toLowerCase() !== category) return false
    if (q) {
      const haystack = [
        a.title,
        a.summary,
        a.source,
        a.category,
        a.suggestedAction,
        ...(Array.isArray(a.matchedKeywords) ? a.matchedKeywords : []),
      ].filter(Boolean).join(' ').toLowerCase()
      if (!haystack.includes(q)) return false
    }
    return true
  })

  return {
    items: filtered.slice(offset, offset + limit),
    total: filtered.length,
  }
}

describe('Sentinel triage toolbar, server-backed filters, URL tab sync, and inline actions', () => {
  let alerts
  let status
  let alertUrls
  let dismissAllRequests
  let configPuts

  beforeEach(() => {
    alerts = makeAlerts()
    status = makeStatus()
    alertUrls = []
    dismissAllRequests = []
    configPuts = []

    mockApi([
      'GET /api/sentinel/status',
      'GET /api/sentinel/alerts?limit=50',
      'GET /api/sentinel/alerts?limit=50&source=CoinDesk',
      'GET /api/sentinel/alerts?limit=50&q=exploit',
      'POST /api/sentinel/dismiss-all',
      'PUT /api/sentinel/config',
    ], async (url, options) => {
      if (url === '/api/sentinel/status') return Response.json(status)
      if (url.startsWith('/api/sentinel/alerts')) {
        alertUrls.push(url)
        return Response.json(filterAlertsLikeServer(alerts, url))
      }
      if (url === '/api/sentinel/dismiss-all' && options?.method === 'POST') {
        const body = JSON.parse(options.body)
        dismissAllRequests.push(body)
        const idSet = new Set(body.ids || [])
        alerts = alerts.map(a => (idSet.has(a.id) ? { ...a, dismissed: true } : a))
        status = { ...status, activeAlerts: alerts.filter(a => !a.dismissed).length }
        return Response.json({ success: true, dismissed: idSet.size })
      }
      if (url === '/api/sentinel/config' && options?.method === 'PUT') {
        const body = JSON.parse(options.body)
        configPuts.push(body)
        status = { ...status, config: { ...status.config, ...body } }
        return Response.json({ success: true, config: status.config })
      }
      return Response.json({ success: true })
    })
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('syncs the active tab with ?tab= and restores ?tab=settings on reload', async () => {
    const { unmount } = render(<SentinelDashboard />)
    await screen.findByText('Exchange halts BTC withdrawals after exploit')

    fireEvent.click(screen.getByRole('tab', { name: /Feeds & Settings/ }))
    await screen.findByText('RSS Feeds')
    expect(window.location.search).toBe('?tab=settings')

    unmount()
    render(<SentinelDashboard />)
    await screen.findByText('RSS Feeds')
    expect(screen.getByRole('tab', { name: /Feeds & Settings/ }).getAttribute('aria-selected')).toBe('true')
  })

  it('queries server-backed q/source/category filters and scopes Dismiss matching active to explicit ids', async () => {
    render(<SentinelDashboard />)
    await screen.findByText('Exchange halts BTC withdrawals after exploit')

    // Click source chip on alert-1 to filter by CoinDesk
    const sourceChips = screen.getAllByTitle('Filter by source: CoinDesk')
    fireEvent.click(sourceChips[0])

    await waitFor(() => {
      expect(alertUrls.some(u => u.includes('source=CoinDesk'))).toBe(true)
    })

    // The Block alert is filtered out; both CoinDesk active alerts remain
    await waitFor(() => {
      expect(screen.queryByText('SEC delays ETF decision')).toBeNull()
    })
    expect(screen.getByText('Exchange halts BTC withdrawals after exploit')).toBeTruthy()
    expect(screen.getByText('CoinDesk reports regulatory update')).toBeTruthy()

    // Dismiss matching active sends only the matching active CoinDesk IDs
    const dismissBtn = screen.getByRole('button', { name: 'Dismiss matching (2)' })
    fireEvent.click(dismissBtn)

    await waitFor(() => {
      expect(dismissAllRequests).toHaveLength(1)
    })
    expect(dismissAllRequests[0]).toEqual({ ids: ['alert-1', 'alert-3'] })

    // Reset filters restores The Block active alert
    fireEvent.click(screen.getByRole('button', { name: 'Reset filters' }))
    await screen.findByText('SEC delays ETF decision')
  })

  it('filters by clicking a matched keyword chip', async () => {
    render(<SentinelDashboard />)
    await screen.findByText('Exchange halts BTC withdrawals after exploit')

    fireEvent.click(screen.getByTitle('Filter by keyword: exploit'))

    await waitFor(() => {
      expect(alertUrls.some(u => u.includes('q=exploit'))).toBe(true)
    })
    await waitFor(() => {
      expect(screen.queryByText('SEC delays ETF decision')).toBeNull()
    })
    expect(screen.getByText('Exchange halts BTC withdrawals after exploit')).toBeTruthy()
  })

  it('pauses and resumes a feed inline via PUT /api/sentinel/config and jumps to Feed settings', async () => {
    render(<SentinelDashboard />)
    await screen.findByText('Exchange halts BTC withdrawals after exploit')

    const pauseButtons = screen.getAllByRole('button', { name: 'Pause feed' })
    fireEvent.click(pauseButtons[0])

    await waitFor(() => {
      expect(configPuts).toHaveLength(1)
    })
    const coinDeskAfterPause = configPuts[0].feeds.find(f => f.name === 'CoinDesk')
    expect(coinDeskAfterPause.enabled).toBe(false)

    // Button flips to Resume feed after config readback
    await screen.findAllByRole('button', { name: 'Resume feed' })

    // Jump to Feed settings switches to ?tab=settings and highlights the feed
    const settingsButtons = screen.getAllByRole('button', { name: 'Feed settings' })
    fireEvent.click(settingsButtons[0])

    await screen.findByText('RSS Feeds')
    expect(window.location.search).toBe('?tab=settings')
    const feedRow = document.querySelector('[data-feed-name="CoinDesk"]')
    expect(feedRow).toBeTruthy()
  })
})

it('does not dismiss stale source results while the new query is pending', async () => {
  const alerts = makeAlerts()
  const pending = Promise.withResolvers()
  const submissions = []
  let queries = 0
  mockApi([
    'GET /api/sentinel/status', 'GET /api/sentinel/alerts?limit=50',
    'GET /api/sentinel/alerts?limit=50&source=CoinDesk',
    'GET /api/sentinel/alerts?limit=50&source=The+Block',
    'POST /api/sentinel/dismiss-all',
  ], async (url, options) => {
    if (url === '/api/sentinel/status') return Response.json(makeStatus())
    if (url === '/api/sentinel/dismiss-all') {
      submissions.push(JSON.parse(options.body))
      return Response.json({ success: true })
    }
    if (url.includes('source=The+Block')) { queries++; return pending.promise }
    return Response.json(filterAlertsLikeServer(alerts, url))
  })
  render(<SentinelDashboard />)
  await screen.findByText(alerts[0].title)
  fireEvent.change(screen.getByLabelText('Filter by source'), { target: { value: 'CoinDesk' } })
  await screen.findByRole('button', { name: 'Dismiss matching (2)' })
  fireEvent.change(screen.getByLabelText('Filter by source'), { target: { value: 'The Block' } })
  await waitFor(() => expect(queries).toBe(1))
  const stale = screen.queryByRole('button', { name: 'Dismiss matching (2)' })
  if (stale) fireEvent.click(stale)
  expect(screen.queryByText(alerts[0].title)).toBeNull()
  pending.resolve(Response.json(filterAlertsLikeServer(alerts, '/api/sentinel/alerts?source=The+Block')))
  await screen.findByText(alerts[1].title)
  expect(submissions).toEqual([])
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss matching (1)' }))
  await waitFor(() => expect(submissions).toEqual([{ ids: ['alert-2'] }]))
})

describe('Sentinel filter resets keep keyboard focus (#3728)', () => {
  const press = button => { button.focus(); fireEvent.click(button) }
  const search = () => screen.getByLabelText('Search alerts')

  beforeEach(() => {
    // The only info alert is dismissed, so the Info severity leaves no active alerts.
    const alerts = makeAlerts()
    mockApi(['GET /api/sentinel/status', 'GET /api/sentinel/alerts?limit=50', 'GET /api/sentinel/alerts?limit=50&severity=info'], async url => (
      url === '/api/sentinel/status'
        ? Response.json(makeStatus())
        : Response.json(filterAlertsLikeServer(alerts, url))
    ))
  })

  const emptyBySeverity = async () => {
    render(<SentinelDashboard />)
    await screen.findByText('SEC delays ETF decision')
    fireEvent.change(screen.getByLabelText('Alert filter'), { target: { value: 'info' } })
    return screen.findByRole('button', { name: 'Show all alerts' })
  }

  it('focuses the search field after the toolbar Reset filters', async () => {
    await emptyBySeverity()
    press(screen.getByRole('button', { name: 'Reset filters' }))
    expect(document.activeElement).toBe(search())
  })

  it('focuses the search field after Show all alerts', async () => {
    press(await emptyBySeverity())
    expect(document.activeElement).toBe(search())
    await screen.findByText('SEC delays ETF decision')
  })
})

it('re-reads a severity-filtered list on a live alert and keeps pages added with Load more (#3757)', async () => {
  const socket = fakeRealtime({ shared: true, startConnected: true })
  let alerts = Array.from({ length: 60 }, (_, i) => ({ id: `c${i}`, severity: 'critical', title: `Critical ${i}`, dismissed: false }))
  mockApi([
    'GET /api/sentinel/status', 'GET /api/sentinel/alerts?limit=50',
    'GET /api/sentinel/alerts?limit=50&severity=critical',
    'GET /api/sentinel/alerts?limit=50&offset=50&severity=critical',
  ], async url => (
    url === '/api/sentinel/status'
      ? Response.json(makeStatus())
      : Response.json(filterAlertsLikeServer(alerts, url))
  ))
  render(<SentinelDashboard />)
  await screen.findByText('Critical 0')
  fireEvent.change(screen.getByLabelText('Alert filter'), { target: { value: 'critical' } })
  await screen.findByText('Showing 50 of 60 alerts')
  fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
  await screen.findByRole('button', { name: 'Dismiss matching (60)' })

  alerts = [{ id: 'new', severity: 'critical', title: 'Fresh critical', dismissed: false }, ...alerts]
  socket.emit('sentinel:alert', alerts[0])
  await screen.findByRole('button', { name: 'Dismiss matching (61)' }, { timeout: 4000 })
  expect(screen.getByText('Fresh critical')).toBeTruthy()
})

describe('Sentinel Feed settings shortcut focuses its feed once (#3756)', () => {
  let status
  let statusReads

  beforeEach(() => {
    status = makeStatus()
    statusReads = 0
    const alerts = makeAlerts()
    mockApi(['GET /api/sentinel/status', 'GET /api/sentinel/alerts?limit=50', 'PUT /api/sentinel/config'], async (url, options) => {
      if (url === '/api/sentinel/config') {
        status = { ...status, config: { ...status.config, ...JSON.parse(options.body) } }
        return Response.json({ success: true, config: status.config })
      }
      if (url !== '/api/sentinel/status') return Response.json(filterAlertsLikeServer(alerts, url))
      statusReads++
      return Response.json(status)
    })
  })

  const feedSwitch = name => screen.getByRole('switch', { name: `Enable ${name} feed` })
  // The Block is the second feed, so a jump is told apart from the default order.
  const openTheBlock = async () => {
    await screen.findByText('SEC delays ETF decision')
    fireEvent.click(screen.getAllByRole('button', { name: 'Feed settings' })[1])
  }
  const tab = name => screen.getByRole('tab', { name })

  it('keeps focus where the operator put it across a status refresh and a feed switch', async () => {
    const realtime = fakeRealtime({ shared: true, startConnected: true })
    render(<StrictMode><SentinelDashboard /></StrictMode>)
    await openTheBlock()
    await waitFor(() => expect(document.activeElement).toBe(feedSwitch('The Block')))

    const field = screen.getByLabelText('Feed name')
    field.focus()
    const scroll = vi.fn()
    document.querySelector('[data-feed-name="The Block"]').scrollIntoView = scroll
    const reads = statusReads
    status = { ...status, pollCount: 6 }
    act(() => realtime.emit('sentinel:status', { pollCount: 6 }))
    await waitFor(() => expect(statusReads).toBeGreaterThan(reads))
    await act(async () => {})
    expect(document.activeElement).toBe(field)

    feedSwitch('CoinDesk').focus()
    fireEvent.click(feedSwitch('CoinDesk'))
    await waitFor(() => expect(feedSwitch('CoinDesk').getAttribute('aria-checked')).toBe('false'))
    await act(async () => {})
    expect(document.activeElement).toBe(feedSwitch('CoinDesk'))
    expect(scroll).not.toHaveBeenCalled()
  })

  it('does not jump when the tab is opened by hand, and jumps again from the shortcut', async () => {
    render(<SentinelDashboard />)
    await openTheBlock()
    await waitFor(() => expect(document.activeElement).toBe(feedSwitch('The Block')))

    // Leave by keyboard, return by click.
    fireEvent.keyDown(tab(/Feeds & Settings/), { key: 'Home' })
    await screen.findByText('SEC delays ETF decision')
    tab(/Feeds & Settings/).focus()
    fireEvent.click(tab(/Feeds & Settings/))
    await screen.findByText('RSS Feeds')
    expect(document.activeElement).toBe(tab(/Feeds & Settings/))
    expect(document.querySelector('[data-feed-name="The Block"]').className).not.toContain('ring-2')

    fireEvent.click(tab(/Alerts/))
    await openTheBlock()
    await waitFor(() => expect(document.activeElement).toBe(feedSwitch('The Block')))
  })
})
