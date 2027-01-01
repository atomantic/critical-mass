import { fakeRealtime } from './fixtures/fakeRealtime'
import React from 'react'
import { beforeEach, expect, it, vi } from 'vitest'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { renderWithToasts as render } from './renderWithToasts'
import ArbitrageDashboard from '../src/components/arbitrage/Dashboard.jsx'
import { mockApi } from './fixtures/vitestApi'


const config = {
  enabled: true, pollIntervalMs: 60000, notionalUsd: 1000, alertMinNetBps: 50, minAlertNotionalUsd: 500,
  dislocationAlertBps: 300, confirmPolls: 2, closeAfterPolls: 3,
  bookDepth: 50, maxAlerts: 500, quoteCurrencies: ['USD', 'CAD'],
  referenceFx: { enabled: false, refreshMs: 300000 },
  venues: { kraken: { enabled: true, takerFeeBps: 40 } },
}
const status = {
  success: true, running: true, enabled: true, pollCount: 3, lastPollAt: new Date().toISOString(), openOpportunities: 1,
  referenceFx: { enabled: false },
  venues: [{ id: 'kraken', label: 'Kraken', enabled: true, takerFeeBps: 40, ok: true, at: new Date().toISOString() }],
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
          { symbol: 'XXBTZCAD', pair: 'BTC/CAD', bid: 67100, ask: 67200, impliedMid: 47950, deviationBps: -5005, conversionSource: 'venue', conversionPath: ['USD/CAD'], priceBasis: 'executable', edgeBps: 9800, edgeSide: 'buy', spreadBps: 15 },
          { symbol: 'btceur', pair: 'BTC/EUR', bid: 59051, ask: 77600, impliedMid: 75090, deviationBps: 2479, conversionSource: 'external', conversionPath: null, priceBasis: 'indicative', edgeBps: 741, edgeSide: 'sell', spreadBps: 2716 },
        ],
        routes: [{ id: 'a>b', buyPair: 'BTC/CAD', sellPair: 'BTC/USD', grossBps: 9900, atNotional: { netBps: 9800 } }],
      },
    },
  },
}
const opportunity = {
  id: 'opp-1', type: 'opportunity', status: 'open', venue: 'kraken', venueLabel: 'Kraken', pair: 'BTC/CAD',
  openedAt: new Date(Date.now() - 3 * 3600_000).toISOString(), lastSeenAt: new Date().toISOString(), polls: 180,
  current: { buyPair: 'BTC/CAD', sellPair: 'BTC/USD', legs: [{ from: 'USD', to: 'CAD' }, { from: 'CAD', to: 'BTC' }, { from: 'BTC', to: 'USD' }], netBps: 9800, profitUsd: 23000, notionalUsd: 25000, largestProfitableUsd: 50000 },
  peak: { netBps: 9900, profitUsd: 23500 },
}
const ok = (body = {}) => Response.json(body)

let replyToApi
beforeEach(() => {
  replyToApi = vi.fn(async (url) => {
      if (url === '/api/arbitrage/status') return ok(status)
      if (url === '/api/arbitrage/snapshot') return ok(snapshot)
      if (url.startsWith('/api/arbitrage/alerts')) return ok({ success: true, items: [opportunity] })
      return ok({ success: true })
    })
  mockApi([
    'DELETE /api/arbitrage/alerts',
    'GET /api/arbitrage/alerts?limit=500',
    'GET /api/arbitrage/alerts?limit=500&offset=1',
    'GET /api/arbitrage/snapshot',
    'GET /api/arbitrage/status',
    'POST /api/arbitrage/poll',
    'PUT /api/arbitrage/config',
  ], replyToApi)
})

it('shows the open opportunity, the venue pair table and saves settings changes', async () => {
  render(<ArbitrageDashboard />)
  expect(await screen.findByText('Opportunity')).toBeTruthy()
  expect(screen.getByText('BTC/CAD', { selector: 'td' })).toBeTruthy()
  // The mid-based deviation is no longer a table column; edge is.
  expect(screen.queryByText('-50.05%')).toBeNull()
  expect(screen.getAllByText('+9,800 bps').length).toBeGreaterThan(0)
  expect(screen.getByText(/nothing here places orders/)).toBeTruthy()
  expect(screen.getByRole('columnheader', { name: 'Market buy (ask)' })).toBeTruthy()
  expect(screen.getByRole('columnheader', { name: 'Market sell (bid)' })).toBeTruthy()
  expect(screen.getByRole('columnheader', { name: 'Spread' })).toBeTruthy()
  // Edge ranks the rows, so it sits beside Pair where narrow cards still show it.
  expect(screen.getAllByRole('columnheader').slice(0, 2).map(th => th.textContent)).toEqual(['Pair', expect.stringContaining('Exec. edge')])
  expect(screen.getByText('27.16%')).toBeTruthy()
  // A matching gateway shows no stale-build warning.
  expect(screen.queryByText(/This page is older than the gateway/)).toBeNull()
  // A pair with no on-venue conversion uses a muted surface and StatusBadge without opacity dimming, its edge uncolored.
  const eurRow = screen.getByText('BTC/EUR', { selector: 'td' }).closest('tr')
  expect(eurRow.className).not.toContain('opacity-60')
  expect(eurRow.className).toContain('bg-gray-900/40')
  expect(eurRow.textContent).toContain('no round trip')
  expect(screen.getByText('+741 bps sell').className).toContain('text-gray-400')
  expect(screen.getByText('+9,800 bps buy').className).toContain('text-green-300')

  // Alert settings live on the Settings tab, not inline between Venues and History.
  expect(screen.getByRole('tab', { name: /Monitor/ }).getAttribute('aria-selected')).toBe('true')
  expect(screen.getByRole('tab', { name: /Monitor/ }).textContent).toContain('1')
  expect(screen.queryByRole('heading', { name: 'Alert settings' })).toBeNull()

  fireEvent.click(screen.getByRole('tab', { name: /Settings/ }))
  const input = await screen.findByLabelText('Alert at net edge (bps, after fees)')
  fireEvent.change(input, { target: { value: '75' } })
  const pollInput = screen.getByLabelText('Poll every')
  expect(pollInput.value).toBe('1')
  expect(screen.getByLabelText('Poll every unit').value).toBe('min')
  fireEvent.change(screen.getByLabelText('Poll every unit'), { target: { value: 's' } })
  fireEvent.change(pollInput, { target: { value: '45' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save Settings' }))
  await waitFor(() => {
    const put = fetch.mock.calls.find(([url, o]) => url === '/api/arbitrage/config' && o?.method === 'PUT')
    expect(put).toBeTruthy()
    expect(JSON.parse(put[1].body)).toEqual({ alertMinNetBps: 75, pollIntervalMs: 45000 })
  })
})

it('renders home-currency amounts, validates the code inline and saves it', async () => {
  let current = { ...config, homeCurrency: 'EUR' }
  const analysis = snapshot.venues.kraken.analysis
  const euroAnalysis = {
    ...analysis, home: 'EUR',
    pairs: [{ ...analysis.pairs[0], topAskHome: 12_340, topBidHome: 1_200_000 }],
  }
  const euroAlert = {
    ...opportunity,
    current: { ...opportunity.current, home: 'EUR' },
    peak: { ...opportunity.peak, home: 'EUR' },
  }
  replyToApi.mockImplementation(async (url, options = {}) => {
    if (options.method === 'PUT') {
      current = { ...current, ...JSON.parse(options.body) }
      return ok({ config: current })
    }
    if (url === '/api/arbitrage/status') return ok({ ...status, config: current })
    if (url === '/api/arbitrage/snapshot') {
      return ok({ venues: { kraken: { ...snapshot.venues.kraken, analysis: euroAnalysis } } })
    }
    return ok({ items: [euroAlert, { ...opportunity, id: 'legacy', status: 'closed' }] })
  })

  render(<ArbitrageDashboard />)
  expect(await screen.findByText('Reference 96,000 EUR')).toBeTruthy()
  expect(screen.getByText('12.3k EUR / 1.2M EUR')).toBeTruthy()
  expect(screen.getByText(/net at 1,000 EUR/)).toBeTruthy()
  expect(screen.getByText('23,000 EUR')).toBeTruthy()
  expect(screen.getByText('at 25,000 EUR')).toBeTruthy()
  expect(screen.getByText('50,000 EUR')).toBeTruthy()
  expect(screen.getByText('+9,900 bps / 23,500 EUR')).toBeTruthy()
  expect(screen.getByText('+9,900 bps / $23,500')).toBeTruthy()

  fireEvent.click(screen.getByRole('tab', { name: /Settings/ }))
  const home = screen.getByLabelText('Home currency')
  expect(home.value).toBe('EUR')
  expect(screen.getByLabelText('Minimum executable size (EUR)')).toBeTruthy()
  expect(screen.getByLabelText('Quote routes at (EUR)')).toBeTruthy()
  fireEvent.change(home, { target: { value: 'E2' } })
  fireEvent.blur(home)
  expect(home.getAttribute('aria-invalid')).toBe('true')
  expect(screen.getByRole('button', { name: 'Save Settings' }).disabled).toBe(true)

  fireEvent.change(home, { target: { value: 'gbp' } })
  expect(home.value).toBe('GBP')
  expect(screen.getByLabelText('Quote routes at (GBP)')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Save Settings' }))
  await waitFor(() => {
    const put = replyToApi.mock.calls.find(([url, options]) => url === '/api/arbitrage/config' && options?.method === 'PUT')
    expect(JSON.parse(put[1].body)).toEqual({ homeCurrency: 'GBP' })
    expect(screen.queryByRole('button', { name: 'Save Settings' })).toBeNull()
    expect(screen.queryByText('Modified')).toBeNull()
  })
})

it('keeps dirty settings across refreshes and ignores a status read that predates the save', async () => {
  let current = config
  let holdRead = false
  let finishRead, finishWrite
  const writes = vi.fn()
  const defaultRead = replyToApi.getMockImplementation()
  replyToApi.mockImplementation(async (url, options) => {
    if (url === '/api/arbitrage/status') {
      const snapshot = { ...status, config: current }
      if (holdRead) {
        holdRead = false
        const { promise, resolve } = Promise.withResolvers()
        finishRead = () => resolve(ok(snapshot))
        return promise
      }
      return ok(snapshot)
    }
    if (url === '/api/arbitrage/config' && options.method === 'PUT') {
      const updates = JSON.parse(options.body)
      writes(updates)
      const { promise, resolve } = Promise.withResolvers()
      finishWrite = () => {
        current = { ...current, ...updates }
        resolve(ok({ config: current }))
      }
      return promise
    }
    return defaultRead(url, options)
  })
  render(<ArbitrageDashboard />)
  fireEvent.click(screen.getByRole('tab', { name: /Settings/ }))
  const input = await screen.findByLabelText('Alert at net edge (bps, after fees)')
  const notional = screen.getByLabelText('Quote routes at ($)')
  const poll = () => fireEvent.click(screen.getByRole('button', { name: 'Poll now' }))
  const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save Settings' }))

  current = { ...current, notionalUsd: 1500 }
  poll()
  await waitFor(() => expect(notional.value).toBe('1500'))
  fireEvent.change(input, { target: { value: '75' } })
  expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false)

  current = { ...current, notionalUsd: 1750 }
  holdRead = true
  poll()
  await waitFor(() => expect(finishRead).toBeTypeOf('function'))
  save()
  const saveBtn = screen.getByRole('button', { name: 'Save Settings' })
  expect(saveBtn.getAttribute('aria-disabled')).toBe('true')
  expect(saveBtn.getAttribute('aria-busy')).toBe('true')
  expect(input.matches(':disabled')).toBe(true)
  expect(writes).toHaveBeenCalledExactlyOnceWith({ alertMinNetBps: 75 })

  await act(async () => finishWrite())
  expect(await screen.findByText('Settings saved.')).toBeTruthy()
  await act(async () => finishRead())
  expect(input.value).toBe('75')
  expect(notional.value).toBe('1750')
  expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(true)
})

it('keeps confirmed settings and shows the persistence warning when readback fails', async () => {
  const message = 'Config saved and monitor restarted, but alert state could not be written'
  const defaultRead = replyToApi.getMockImplementation()
  let saved = false
  replyToApi.mockImplementation(async (url, options) => {
    if (url === '/api/arbitrage/config' && options.method === 'PUT') {
      saved = true
      return Response.json({
        success: true,
        config: { ...config, alertMinNetBps: 75 },
        warning: message,
      })
    }
    if (url === '/api/arbitrage/status' && saved) return Response.json({}, { status: 503 })
    return defaultRead(url, options)
  })
  render(<ArbitrageDashboard />)
  fireEvent.click(screen.getByRole('tab', { name: /Settings/ }))
  const input = await screen.findByLabelText('Alert at net edge (bps, after fees)')
  fireEvent.change(input, { target: { value: '75' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save Settings' }))

  expect(await screen.findByText('Settings saved.')).toBeTruthy()
  expect(screen.getByText(message)).toBeTruthy()
  expect(input.value).toBe('75')
  expect(screen.queryByRole('button', { name: 'Save Settings' })).toBeNull()
})

it('shows every validation issue when a settings save fails', async () => {
  const read = replyToApi.getMockImplementation()
  replyToApi.mockImplementation(async (url, options) => {
    if (url === '/api/arbitrage/config' && options.method === 'PUT') {
      return Response.json({ errors: ['Invalid threshold', 'Invalid poll interval'] }, { status: 400 })
    }
    return read(url, options)
  })
  render(<ArbitrageDashboard />)
  fireEvent.click(screen.getByRole('tab', { name: /Settings/ }))
  const input = await screen.findByLabelText('Alert at net edge (bps, after fees)')
  fireEvent.change(input, { target: { value: '75' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save Settings' }))
  expect((await screen.findByRole('alert')).textContent).toContain('Invalid threshold; Invalid poll interval')
  expect(input.value).toBe('75')
})

it('names each Dismiss button by venue, pair and opening time', async () => {
  const alerts = [
    opportunity,
    { ...opportunity, id: 'opp-2', venueLabel: 'Coinbase' },
    { ...opportunity, id: 'opp-3', status: 'closed', openedAt: '2026-12-01T08:00:00.000Z', closedAt: '2026-12-01T09:00:00.000Z' },
  ]
  replyToApi.mockImplementation(async (url) => {
    if (url === '/api/arbitrage/status') return ok(status)
    if (url === '/api/arbitrage/snapshot') return ok(snapshot)
    return ok({ success: true, items: alerts })
  })
  render(<ArbitrageDashboard />)
  const names = (await screen.findAllByRole('button', { name: /^Dismiss .* BTC\/CAD alert opened / })).map(button => button.getAttribute('aria-label'))
  expect(names).toHaveLength(3)
  expect(new Set(names).size).toBe(3)
})

it('hides dismissed alerts behind a collapsed toggle', async () => {
  const dismissed = { ...opportunity, id: 'opp-2', pair: 'BTC/EUR', dismissed: true, status: 'closed', closedAt: new Date().toISOString() }
  replyToApi.mockImplementation(async (url) => {
    if (url === '/api/arbitrage/status') return ok(status)
    if (url === '/api/arbitrage/snapshot') return ok(snapshot)
    if (url.startsWith('/api/arbitrage/alerts')) return ok({ success: true, items: [opportunity, dismissed] })
    return ok({ success: true })
  })
  render(<ArbitrageDashboard />)
  const toggle = await screen.findByRole('button', { name: 'Show 1 dismissed alert' })
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
  // Only the undismissed opportunity card renders until the toggle opens.
  expect(screen.getAllByText('Opportunity')).toHaveLength(1)
  expect(screen.getByText('No closed alerts yet.')).toBeTruthy()
  fireEvent.click(toggle)
  expect(screen.getAllByText('Opportunity')).toHaveLength(2)
  expect(screen.getByRole('button', { name: 'Hide 1 dismissed alert' })).toBeTruthy()
})

it('shows the close reason on a closed alert and plain "closed" when none was recorded', async () => {
  const stopped = { ...opportunity, id: 'closed-venue', pair: 'BTC/GBP', status: 'closed', closedAt: new Date().toISOString(), closeReason: 'venue disabled' }
  const ended = { ...opportunity, id: 'closed-market', pair: 'BTC/JPY', status: 'closed', closedAt: new Date().toISOString() }
  replyToApi.mockImplementation(async (url) => {
    if (url === '/api/arbitrage/status') return ok(status)
    if (url === '/api/arbitrage/snapshot') return ok(snapshot)
    if (url.startsWith('/api/arbitrage/alerts')) return ok({ success: true, items: [opportunity, stopped, ended] })
    return ok({ success: true })
  })
  render(<ArbitrageDashboard />)
  const stoppedCard = (await screen.findByText('closed: venue disabled')).closest('.rounded-lg')
  expect(within(stoppedCard).queryByText('closed', { exact: true })).toBeNull()
  const endedCard = screen.getByText('BTC/JPY').closest('.rounded-lg')
  expect(within(endedCard).getByText('closed', { exact: true })).toBeTruthy()
  expect(within(endedCard).queryByText(/closed:/)).toBeNull()
})

it('warns when the gateway is newer than this admin build', async () => {
  replyToApi.mockImplementation(async (url) => {
    if (url === '/api/arbitrage/status') return ok({ ...status, dashboardVersion: 99 })
    if (url === '/api/arbitrage/snapshot') return ok(snapshot)
    if (url.startsWith('/api/arbitrage/alerts')) return ok({ success: true, items: [] })
    return ok({ success: true })
  })
  render(<ArbitrageDashboard />)
  expect(await screen.findByText(/This page is older than the gateway/)).toBeTruthy()
})

it('confirms clearing history and serializes the delete while it is pending', async () => {
  let finish
  const closed = { ...opportunity, id: 'closed-1', status: 'closed' }
  let items = [opportunity, closed]
  replyToApi.mockImplementation(async (url, options) => {
    if (options?.method === 'DELETE') {
      const { promise, resolve } = Promise.withResolvers()
      finish = () => { items = [opportunity]; resolve(ok({ success: true })) }
      return promise
    }
    if (url === '/api/arbitrage/status') return ok(status)
    if (url === '/api/arbitrage/snapshot') return ok(snapshot)
    return ok({ success: true, items })
  })
  const deletes = () => fetch.mock.calls.filter(([, options]) => options?.method === 'DELETE')
  render(<ArbitrageDashboard />)
  const clear = await screen.findByRole('button', { name: 'Clear history' })
  fireEvent.click(clear)
  const dialog = screen.getByRole('dialog', { name: 'Clear Alert History' })
  fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
  expect(deletes()).toHaveLength(0)
  fireEvent.click(clear)
  const confirm = within(screen.getByRole('dialog')).getByRole('button', { name: 'Clear History' })
  act(() => {
    fireEvent.click(confirm)
    fireEvent.click(confirm)
  })
  expect(deletes()).toHaveLength(1)
  expect(confirm.getAttribute('aria-disabled')).toBe('true')
  await act(async () => finish())
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.getByText('No closed alerts yet.')).toBeTruthy()
  expect(screen.getByText('Opportunity')).toBeTruthy()
})

it('shows a failed history clear inline in the open dialog and clears it on retry', async () => {
  let failDelete = true
  replyToApi.mockImplementation(async (url, options) => {
    if (options?.method === 'DELETE') return failDelete ? Response.json({ errors: ['Disk full'] }, { status: 500 }) : ok({ success: true })
    if (url === '/api/arbitrage/status') return ok(status)
    if (url === '/api/arbitrage/snapshot') return ok(snapshot)
    return ok({ success: true, items: [opportunity, { ...opportunity, id: 'closed-1', status: 'closed' }] })
  })
  render(<ArbitrageDashboard />)
  fireEvent.click(await screen.findByRole('button', { name: 'Clear history' }))
  const dialog = screen.getByRole('dialog', { name: 'Clear Alert History' })
  fireEvent.click(within(dialog).getByRole('button', { name: 'Clear History' }))
  const alert = await within(dialog).findByRole('alert')
  expect(alert.textContent).toContain('Disk full')
  // Error is shown only inline inside the open dialog, never as a second background toast.
  expect(screen.getAllByText(/Disk full/)).toHaveLength(1)
  failDelete = false
  const retry = Promise.withResolvers()
  replyToApi.mockImplementationOnce(() => retry.promise)
  fireEvent.click(within(dialog).getByRole('button', { name: 'Clear History' }))
  // Retry clears the stale error while the dialog is still open and pending.
  await waitFor(() => expect(within(dialog).queryByRole('alert')).toBeNull())
  expect(screen.getByRole('dialog')).toBeTruthy()
  await act(async () => retry.resolve(ok({ success: true })))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
})

it('discards a slow monitor snapshot when a newer realtime refresh finishes first', async () => {
  const realtime = fakeRealtime({ shared: true, startConnected: true })
  const start = Date.now()
  const clock = vi.spyOn(Date, 'now')
  clock.mockReturnValue(start)
  const olderRead = Promise.withResolvers()
  const newerRead = Promise.withResolvers()
  replyToApi
    .mockImplementationOnce(() => olderRead.promise)
    .mockImplementationOnce(async () => ok(snapshot))
    .mockImplementationOnce(async () => ok({ items: [] }))
    .mockImplementationOnce(() => newerRead.promise)
    .mockImplementationOnce(async () => ok(snapshot))
    .mockImplementationOnce(async () => ok({ items: [] }))
  try {
    render(<ArbitrageDashboard />)
    await waitFor(() => expect(replyToApi).toHaveBeenCalledTimes(3))
    clock.mockReturnValue(start + 2100)
    act(() => realtime.emit('arbitrage:status', {}))
    await waitFor(() => expect(replyToApi).toHaveBeenCalledTimes(6))
    await act(async () => newerRead.resolve(ok({ ...status, config: { ...config, alertMinNetBps: 75 } })))
    fireEvent.click(screen.getByRole('tab', { name: /Settings/ }))
    const field = await screen.findByLabelText('Alert at net edge (bps, after fees)')
    expect(field.value).toBe('75')
    await act(async () => olderRead.resolve(ok({ ...status, config: { ...config, alertMinNetBps: 5 } })))
    expect(field.value).toBe('75')
  } finally {
    clock.mockRestore()
  }
})

it('renders Loading status and section skeletons before initial data resolves', async () => {
  const pendingStatus = Promise.withResolvers()
  const pendingSnapshot = Promise.withResolvers()
  const pendingAlerts = Promise.withResolvers()
  replyToApi.mockImplementation((url) => {
    if (url === '/api/arbitrage/status') return pendingStatus.promise
    if (url === '/api/arbitrage/snapshot') return pendingSnapshot.promise
    return pendingAlerts.promise
  })
  render(<ArbitrageDashboard />)
  expect(screen.getByText('Loading')).toBeTruthy()
  expect(screen.getByText('Loading open opportunities...')).toBeTruthy()
  expect(screen.getByText('Loading venues...')).toBeTruthy()
  expect(screen.getByText('Loading alert history...')).toBeTruthy()
  fireEvent.click(screen.getByRole('tab', { name: /Settings/ }))
  expect(screen.getByText('Loading alert settings...')).toBeTruthy()
  fireEvent.click(screen.getByRole('tab', { name: /Monitor/ }))

  await act(async () => {
    pendingStatus.resolve(ok(status))
    pendingSnapshot.resolve(ok(snapshot))
    pendingAlerts.resolve(ok({ success: true, items: [opportunity] }))
  })
  expect(await screen.findByText('Opportunity')).toBeTruthy()
  expect(screen.queryByText('Loading open opportunities...')).toBeNull()
  expect(screen.queryByText('Loading venues...')).toBeNull()
  expect(screen.queryByText('Loading alert settings...')).toBeNull()
  expect(screen.queryByText('Loading alert history...')).toBeNull()
})

it('disables Dismiss with aria-busy while pending and re-enables it on failure', async () => {
  const pendingDismiss = Promise.withResolvers()
  const secondOpp = { ...opportunity, id: 'opp-2', pair: 'BTC/EUR' }
  mockApi([
    'GET /api/arbitrage/alerts?limit=500',
    'GET /api/arbitrage/snapshot',
    'GET /api/arbitrage/status',
    'POST /api/arbitrage/dismiss/opp-1',
  ], async (url, options) => {
    if (url === '/api/arbitrage/dismiss/opp-1' && options?.method === 'POST') return pendingDismiss.promise
    if (url === '/api/arbitrage/status') return ok(status)
    if (url === '/api/arbitrage/snapshot') return ok(snapshot)
    return ok({ success: true, items: [opportunity, secondOpp] })
  })
  render(<ArbitrageDashboard />)
  const dismissButtons = await screen.findAllByRole('button', { name: /^Dismiss .* alert/ })
  expect(dismissButtons).toHaveLength(2)

  fireEvent.click(dismissButtons[0])
  expect(dismissButtons[0].getAttribute('aria-disabled')).toBe('true')
  expect(dismissButtons[0].getAttribute('aria-busy')).toBe('true')
  expect(dismissButtons[1].disabled).toBe(false)

  await act(async () => pendingDismiss.resolve(Response.json({ error: 'Dismiss failed' }, { status: 503 })))
  await waitFor(() => {
    expect(dismissButtons[0].disabled).toBe(false)
    expect(dismissButtons[0].getAttribute('aria-busy')).toBeNull()
  })
})

it('preserves out-of-range inputs, shows inline range errors on blur without flashing while typing, blocks PUT, and keeps Discard active', async () => {
  render(<ArbitrageDashboard />)
  fireEvent.click(screen.getByRole('tab', { name: /Settings/ }))
  const netEdge = await screen.findByLabelText('Alert at net edge (bps, after fees)')
  const confirmPolls = screen.getByLabelText('Polls to confirm')
  const takerFee = screen.getByLabelText('Taker fee (bps)')
  expect(screen.queryByRole('button', { name: 'Save Settings' })).toBeNull()

  // Typing out-of-range values does not flash red prematurely before blur.
  fireEvent.change(netEdge, { target: { value: '-5' } })
  fireEvent.change(confirmPolls, { target: { value: '0' } })
  fireEvent.change(takerFee, { target: { value: '1500' } })
  expect(netEdge.getAttribute('aria-invalid')).toBeNull()
  expect(confirmPolls.getAttribute('aria-invalid')).toBeNull()
  expect(takerFee.getAttribute('aria-invalid')).toBeNull()

  // Blurring surfaces inline errors and disables Save while keeping Discard active.
  fireEvent.blur(netEdge)
  fireEvent.blur(confirmPolls)
  fireEvent.blur(takerFee)

  expect(netEdge.value).toBe('-5')
  expect(confirmPolls.value).toBe('0')
  expect(takerFee.value).toBe('1500')
  expect(netEdge.getAttribute('aria-invalid')).toBe('true')
  expect(confirmPolls.getAttribute('aria-invalid')).toBe('true')
  expect(takerFee.getAttribute('aria-invalid')).toBe('true')
  expect(screen.getByText('Enter a number from 0 to 10,000.')).toBeTruthy()
  expect(screen.getByText('Enter a whole number from 1 to 20.')).toBeTruthy()
  expect(screen.getByText('Enter a number from 0 to 1,000.')).toBeTruthy()
  const save = screen.getByRole('button', { name: 'Save Settings' })
  const discard = screen.getByRole('button', { name: 'Discard' })
  expect(save.disabled).toBe(true)
  expect(discard.disabled).toBe(false)
  expect(screen.getByText('Fix 3 fields: Alert at net edge')).toBeTruthy()
  fireEvent.change(netEdge, { target: { value: '50' } })
  fireEvent.change(confirmPolls, { target: { value: '2' } })
  expect(screen.getByText('Fix 1 field: Kraken taker fee (bps)')).toBeTruthy()

  fireEvent.click(save)
  expect(fetch.mock.calls.filter(([, o]) => o?.method === 'PUT')).toHaveLength(0)

  fireEvent.click(discard)
  expect(netEdge.value).toBe('50')
  expect(confirmPolls.value).toBe('2')
  expect(takerFee.value).toBe('40')
  expect(netEdge.getAttribute('aria-invalid')).toBeNull()
})

it('clears a prior configWarning banner on a subsequent clean save', async () => {
  const warningText = 'Monitor restarted, but alert state could not be written'
  let saveCount = 0
  const defaultRead = replyToApi.getMockImplementation()
  replyToApi.mockImplementation(async (url, options) => {
    if (url === '/api/arbitrage/config' && options.method === 'PUT') {
      saveCount += 1
      const updates = JSON.parse(options.body)
      return Response.json({
        success: true,
        config: { ...config, ...updates },
        ...(saveCount === 1 ? { warning: warningText } : {}),
      })
    }
    return defaultRead(url, options)
  })
  render(<ArbitrageDashboard />)
  fireEvent.click(screen.getByRole('tab', { name: /Settings/ }))
  const input = await screen.findByLabelText('Alert at net edge (bps, after fees)')

  fireEvent.change(input, { target: { value: '75' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save Settings' }))
  expect(await screen.findByText(warningText)).toBeTruthy()

  fireEvent.change(input, { target: { value: '80' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save Settings' }))
  await waitFor(() => expect(screen.queryByText(warningText)).toBeNull())
})

it('retains unsaved settings draft and shows Modified badge when switching between Monitor and Settings tabs', async () => {
  render(<ArbitrageDashboard />)
  await screen.findByText('Opportunity')
  const settingsTab = screen.getByRole('tab', { name: /Settings/ })
  expect(settingsTab.textContent).not.toContain('Modified')

  fireEvent.click(settingsTab)
  const netEdge = await screen.findByLabelText('Alert at net edge (bps, after fees)')
  fireEvent.change(netEdge, { target: { value: '125' } })
  expect(settingsTab.textContent).toContain('Modified')

  fireEvent.click(screen.getByRole('tab', { name: /Monitor/ }))
  expect(screen.queryByLabelText('Alert at net edge (bps, after fees)')).toBeNull()
  expect(screen.getByRole('tab', { name: /Settings/ }).textContent).toContain('Modified')

  fireEvent.click(screen.getByRole('tab', { name: /Settings/ }))
  expect(screen.getByLabelText('Alert at net edge (bps, after fees)').value).toBe('125')

  fireEvent.click(screen.getByRole('button', { name: 'Discard' }))
  expect(screen.getByRole('tab', { name: /Settings/ }).textContent).not.toContain('Modified')
})

it('validates and discards market data and retention settings, then sends a normalized patch', async () => {
  let saved = config
  const answer = replyToApi.getMockImplementation()
  replyToApi.mockImplementation(async (url, options) => {
    if (url === '/api/arbitrage/config' && options.method === 'PUT') {
      const patch = JSON.parse(options.body)
      saved = { ...saved, ...patch, referenceFx: { ...saved.referenceFx, ...patch.referenceFx } }
      return ok({ success: true, config: saved })
    }
    if (url === '/api/arbitrage/status') return ok({ ...status, config: saved })
    return answer(url, options)
  })
  render(<ArbitrageDashboard />)
  fireEvent.click(screen.getByRole('tab', { name: /Settings/ }))
  const quotes = await screen.findByLabelText('Quote currencies')
  const depth = screen.getByLabelText('Order book depth (levels)')
  const maxAlerts = screen.getByLabelText('Max alerts retained')
  const enableFx = screen.getByLabelText('Enable Reference FX')
  expect(screen.queryByLabelText('Refresh Reference FX every')).toBeNull()
  fireEvent.click(enableFx)
  const duration = screen.getByLabelText('Refresh Reference FX every')
  for (const [field, value] of [[quotes, 'U1'], [depth, '4'], [maxAlerts, '5001'], [duration, '0']]) {
    fireEvent.change(field, { target: { value } })
    fireEvent.blur(field)
    expect(field.getAttribute('aria-invalid')).toBe('true')
  }
  fireEvent.change(quotes, { target: { value: '' } })
  expect(screen.getByText('Enter 1 to 40 currency codes.')).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Save Settings' }).disabled).toBe(true)
  expect(fetch.mock.calls.filter(([, options]) => options?.method === 'PUT')).toHaveLength(0)
  fireEvent.click(screen.getByRole('button', { name: 'Discard' }))
  expect([quotes.value, quotes.getAttribute('rows'), depth.value, maxAlerts.value, enableFx.getAttribute('aria-checked')]).toEqual(['USD, CAD', '4', '50', '500', 'false'])
  expect(screen.queryByLabelText('Refresh Reference FX every')).toBeNull()

  fireEvent.change(quotes, { target: { value: ' usd, eur\ncad, UsD ' } })
  fireEvent.change(depth, { target: { value: '80' } })
  fireEvent.change(maxAlerts, { target: { value: '800' } })
  fireEvent.click(enableFx)
  fireEvent.change(screen.getByLabelText('Refresh Reference FX every'), { target: { value: '10' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save Settings' }))
  await waitFor(() => {
    const put = fetch.mock.calls.find(([, options]) => options?.method === 'PUT')
    expect(put).toBeTruthy()
    expect(JSON.parse(put[1].body)).toEqual({
      quoteCurrencies: ['USD', 'EUR', 'CAD'],
      bookDepth: 80,
      maxAlerts: 800,
      referenceFx: { enabled: true, refreshMs: 600000 },
    })
    expect(quotes.value).toBe('USD, EUR, CAD')
    expect(enableFx.disabled).toBe(false)
  })
  fireEvent.click(enableFx)
  fireEvent.click(screen.getByRole('button', { name: 'Save Settings' }))
  await waitFor(() => {
    const writes = fetch.mock.calls.filter(([, options]) => options?.method === 'PUT')
    expect(writes).toHaveLength(2)
    expect(JSON.parse(writes[1][1].body)).toEqual({ referenceFx: { enabled: false } })
  })
})

it('loads older alerts at the next offset and hides pagination once all alerts are loaded', async () => {
  const pendingNextPage = Promise.withResolvers()
  const answer = replyToApi.getMockImplementation()
  replyToApi.mockImplementation(async (url, options) => {
    if (url === '/api/arbitrage/alerts?limit=500') return ok({ items: [opportunity], total: 2 })
    if (url === '/api/arbitrage/alerts?limit=500&offset=1') return pendingNextPage.promise
    return answer(url, options)
  })
  render(<ArbitrageDashboard />)
  expect(await screen.findByText('Showing 1 of 2 alerts')).toBeTruthy()
  const callsBeforeLoadMore = replyToApi.mock.calls.length

  const loadMoreBtn = screen.getByRole('button', { name: 'Load more' })
  fireEvent.click(loadMoreBtn)
  expect(loadMoreBtn.getAttribute('aria-disabled')).toBe('true')
  expect(loadMoreBtn.getAttribute('aria-busy')).toBe('true')

  await act(async () => pendingNextPage.resolve(
    ok({ items: [{ ...opportunity, id: 'older', pair: 'BTC/GBP', status: 'closed' }], total: 2 }),
  ))
  expect(await screen.findByText('BTC/GBP')).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull()
  expect(screen.getByRole('button', { name: 'Dismiss all closed (1)' })).toBeTruthy()

  // Incremental Load more fetches only the next offset, never refetching status, snapshot, or offset 0.
  const callsAfter = replyToApi.mock.calls.slice(callsBeforeLoadMore).map(([url]) => url)
  expect(callsAfter).toEqual(['/api/arbitrage/alerts?limit=500&offset=1'])
})

it('reconciles ongoing open-alert measurements on arbitrage:status while Monitor is active and skips alerts on settings saves', async () => {
  const realtime = fakeRealtime({ shared: true, startConnected: true })
  const start = Date.now()
  const clock = vi.spyOn(Date, 'now')
  clock.mockReturnValue(start)
  let pollCount = status.pollCount
  let savedConfig = config
  let currentAlert = opportunity
  const answer = replyToApi.getMockImplementation()
  replyToApi.mockImplementation(async (url, options) => {
    if (url === '/api/arbitrage/status') return ok({ ...status, pollCount, config: savedConfig })
    if (url === '/api/arbitrage/alerts?limit=500') return ok({ success: true, items: [currentAlert], total: 1 })
    if (url === '/api/arbitrage/config' && options?.method === 'PUT') {
      savedConfig = { ...savedConfig, ...JSON.parse(options.body) }
      return ok({ success: true, config: savedConfig })
    }
    return answer(url, options)
  })
  try {
    render(<ArbitrageDashboard />)
    expect(await screen.findByText('Polls: 3')).toBeTruthy()
    expect(screen.getByText(/180 polls/)).toBeTruthy()
    expect(screen.getAllByText('+9,800 bps').length).toBeGreaterThan(0)

    // Ongoing open-alert measurements advance and server emits only arbitrage:status.
    pollCount = 4
    currentAlert = {
      ...opportunity,
      polls: 181,
      lastSeenAt: new Date(start + 60_000).toISOString(),
      current: { ...opportunity.current, netBps: 7123, profitUsd: 17800 },
    }
    clock.mockReturnValue(start + 2100)
    act(() => realtime.emit('arbitrage:status', {}))
    expect(await screen.findByText('Polls: 4')).toBeTruthy()
    expect(await screen.findByText(/181 polls/)).toBeTruthy()
    expect(screen.getByText('+7,123 bps')).toBeTruthy()

    // Saving settings refreshes status + snapshot only, never alerts.
    fireEvent.click(screen.getByRole('tab', { name: /Settings/ }))
    const input = await screen.findByLabelText('Alert at net edge (bps, after fees)')
    const callsBeforeSave = replyToApi.mock.calls.length
    fireEvent.change(input, { target: { value: '80' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save Settings' }))
    expect(await screen.findByText('Settings saved.')).toBeTruthy()
    const saveUrls = replyToApi.mock.calls.slice(callsBeforeSave).map(([url]) => url)
    expect(saveUrls).not.toContain('/api/arbitrage/alerts?limit=500')
  } finally {
    clock.mockRestore()
  }
})

it('reconciles another client dismiss and clear history when only arbitrage:status is emitted', async () => {
  const realtime = fakeRealtime({ shared: true, startConnected: true })
  const start = Date.now()
  const clock = vi.spyOn(Date, 'now')
  clock.mockReturnValue(start)
  const closedAlert = { ...opportunity, id: 'closed-1', pair: 'BTC/GBP', status: 'closed', polls: 12 }
  let currentStatus = status
  let currentAlerts = [opportunity, closedAlert]
  const answer = replyToApi.getMockImplementation()
  replyToApi.mockImplementation(async (url, options) => {
    if (url === '/api/arbitrage/status') return ok(currentStatus)
    if (url.startsWith('/api/arbitrage/alerts')) {
      return ok({ success: true, items: currentAlerts, total: currentAlerts.length })
    }
    return answer(url, options)
  })
  try {
    render(<ArbitrageDashboard />)
    expect(await screen.findByText('BTC/GBP')).toBeTruthy()
    expect(screen.getByText(/180 polls/)).toBeTruthy()

    // Another client dismisses the open opportunity; server broadcasts only arbitrage:status.
    currentStatus = { ...status, openOpportunities: 0 }
    currentAlerts = [{ ...opportunity, dismissed: true }, closedAlert]
    clock.mockReturnValue(start + 2100)
    act(() => realtime.emit('arbitrage:status', {}))
    expect(await screen.findByText('No executable cross-pair opportunities right now.')).toBeTruthy()

    // Another client clears closed alert history; server broadcasts only arbitrage:status.
    currentAlerts = [{ ...opportunity, dismissed: true }]
    clock.mockReturnValue(start + 4500)
    act(() => realtime.emit('arbitrage:status', {}))
    expect(await screen.findByText('No closed alerts yet.')).toBeTruthy()
    expect(screen.queryByText('BTC/GBP')).toBeNull()
  } finally {
    clock.mockRestore()
  }
})

it('pauses alert reloads on the Settings tab and syncs once when returning to Monitor', async () => {
  const realtime = fakeRealtime({ shared: true, startConnected: true })
  const start = Date.now()
  const clock = vi.spyOn(Date, 'now')
  clock.mockReturnValue(start)
  let alertItems = [opportunity]
  let currentStatus = status
  const answer = replyToApi.getMockImplementation()
  replyToApi.mockImplementation(async (url, options) => {
    if (url === '/api/arbitrage/status') return ok(currentStatus)
    if (url.startsWith('/api/arbitrage/alerts')) return ok({ success: true, items: alertItems, total: alertItems.length })
    return answer(url, options)
  })
  try {
    render(<ArbitrageDashboard />)
    expect(await screen.findByText('Opportunity')).toBeTruthy()
    const alertCallsAfterMount = () => replyToApi.mock.calls.filter(([url]) => url.startsWith('/api/arbitrage/alerts')).length
    expect(alertCallsAfterMount()).toBe(1)

    fireEvent.click(screen.getByRole('tab', { name: /Settings/ }))
    await screen.findByLabelText('Alert at net edge (bps, after fees)')

    // Alert events while on Settings tab do not fetch alerts; status events still update status.
    alertItems = [opportunity, { ...opportunity, id: 'opp-new', pair: 'BTC/GBP', status: 'closed' }]
    currentStatus = { ...status, pollCount: 9, openOpportunities: 2 }
    clock.mockReturnValue(start + 2100)
    act(() => {
      realtime.emit('arbitrage:alert', {})
      realtime.emit('arbitrage:status', {})
    })
    expect(await screen.findByText('Polls: 9')).toBeTruthy()
    expect(screen.getByRole('tab', { name: /Monitor/ }).textContent).toContain('2')
    expect(alertCallsAfterMount()).toBe(1)

    // Returning to Monitor triggers one alert reload to sync missed alerts.
    fireEvent.click(screen.getByRole('tab', { name: /Monitor/ }))
    expect(await screen.findByText('BTC/GBP')).toBeTruthy()
    expect(alertCallsAfterMount()).toBe(2)
  } finally {
    clock.mockRestore()
  }
})

it('reloads loaded alert pages in bounded parallel batches of 4 and stops when total shrinks', async () => {
  const realtime = fakeRealtime({ shared: true, startConnected: true })
  const start = Date.now()
  const clock = vi.spyOn(Date, 'now')
  clock.mockReturnValue(start)
  const makeAlert = (i) => ({
    ...opportunity,
    id: `alert-${i}`,
    pair: `PAIR-${i}`,
    status: i === 0 ? 'open' : 'closed',
  })
  const allAlerts = Array.from({ length: 7 }, (_, i) => makeAlert(i))
  let totalAvailable = 7
  let gatedReload = false
  let activeFetches = 0
  let maxConcurrentFetches = 0
  const pendingPages = new Map()

  const routes = [
    'GET /api/arbitrage/status',
    'GET /api/arbitrage/snapshot',
    'GET /api/arbitrage/alerts?limit=500',
    ...Array.from({ length: 6 }, (_, i) => `GET /api/arbitrage/alerts?limit=500&offset=${i + 1}`),
  ]
  const handler = vi.fn(async (url) => {
    if (url === '/api/arbitrage/status') return ok(status)
    if (url === '/api/arbitrage/snapshot') return ok(snapshot)
    if (url.startsWith('/api/arbitrage/alerts')) {
      const parsed = new URL(url, 'http://localhost')
      const offset = Number(parsed.searchParams.get('offset') || 0)
      if (gatedReload && offset > 0) {
        activeFetches += 1
        maxConcurrentFetches = Math.max(maxConcurrentFetches, activeFetches)
        const deferred = Promise.withResolvers()
        pendingPages.set(offset, () => {
          activeFetches -= 1
          deferred.resolve(ok({ items: allAlerts.slice(offset, offset + 1), total: totalAvailable }))
        })
        return deferred.promise
      }
      return ok({ items: allAlerts.slice(offset, offset + 1), total: totalAvailable })
    }
    return ok({ success: true })
  })
  mockApi(routes, handler)

  try {
    render(<ArbitrageDashboard />)
    expect(await screen.findByText('Showing 1 of 7 alerts')).toBeTruthy()

    // Click Load more 6 times so 7 pages are loaded.
    for (let page = 1; page < 7; page++) {
      fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
      expect(await screen.findByText(`PAIR-${page}`)).toBeTruthy()
    }
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull()

    // Trigger arbitrage:alert reload: page 0 runs first, then offsets 1..6 run with concurrency <= 4.
    gatedReload = true
    clock.mockReturnValue(start + 2100)
    act(() => realtime.emit('arbitrage:alert', {}))

    await waitFor(() => expect(pendingPages.size).toBe(4))
    expect(maxConcurrentFetches).toBe(4)
    expect([...pendingPages.keys()].sort((a, b) => a - b)).toEqual([1, 2, 3, 4])

    // Resolve batch 1 out of order to verify ascending page order is preserved.
    await act(async () => {
      pendingPages.get(4)()
      pendingPages.get(2)()
      pendingPages.get(1)()
      pendingPages.get(3)()
    })
    await waitFor(() => expect(pendingPages.has(5) && pendingPages.has(6)).toBe(true))
    expect(maxConcurrentFetches).toBe(4)
    await act(async () => {
      pendingPages.get(6)()
      pendingPages.get(5)()
    })

    // All 7 alerts remain in newest-first order.
    await waitFor(() => {
      const pairs = allAlerts.map(a => screen.getByText(a.pair))
      for (let i = 0; i < pairs.length - 1; i++) {
        expect(pairs[i].compareDocumentPosition(pairs[i + 1]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      }
    })

    // When total shrinks to 2, reload stops at offset >= total instead of requesting offsets 2..6.
    gatedReload = false
    totalAvailable = 2
    const callsBeforeShrink = handler.mock.calls.length
    clock.mockReturnValue(start + 4500)
    act(() => realtime.emit('arbitrage:alert', {}))
    await waitFor(() => expect(screen.queryByText('PAIR-2')).toBeNull())
    const shrinkAlertUrls = handler.mock.calls
      .slice(callsBeforeShrink)
      .map(([url]) => url)
      .filter(url => url.startsWith('/api/arbitrage/alerts'))
    expect(shrinkAlertUrls).toEqual([
      '/api/arbitrage/alerts?limit=500',
      '/api/arbitrage/alerts?limit=500&offset=1',
    ])
  } finally {
    clock.mockRestore()
  }
})

it('ignores a stale Load more response if an arbitrage:alert reload starts while it is in flight', async () => {
  const realtime = fakeRealtime({ shared: true, startConnected: true })
  const start = Date.now()
  const clock = vi.spyOn(Date, 'now')
  clock.mockReturnValue(start)
  const staleLoadMore = Promise.withResolvers()
  let loadMoreSignal
  let reloadCount = 0
  const answer = replyToApi.getMockImplementation()
  replyToApi.mockImplementation(async (url, options) => {
    if (url === '/api/arbitrage/alerts?limit=500') {
      reloadCount += 1
      if (reloadCount === 1) return ok({ items: [opportunity], total: 2 })
      return ok({ items: [{ ...opportunity, id: 'fresh-1', pair: 'BTC/JPY' }], total: 1 })
    }
    if (url === '/api/arbitrage/alerts?limit=500&offset=1') {
      loadMoreSignal = options?.signal
      return staleLoadMore.promise
    }
    return answer(url, options)
  })
  try {
    render(<ArbitrageDashboard />)
    expect(await screen.findByText('Showing 1 of 2 alerts')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
    await waitFor(() => expect(loadMoreSignal).toBeTruthy())
    expect(loadMoreSignal.aborted).toBe(false)

    // An arbitrage:alert reload starts while Load more is still pending.
    clock.mockReturnValue(start + 2100)
    act(() => realtime.emit('arbitrage:alert', {}))
    expect(await screen.findByText('BTC/JPY')).toBeTruthy()
    expect(loadMoreSignal.aborted).toBe(true)

    // Even if the stale Load more promise resolves afterwards, it does not overwrite newer state.
    await act(async () => staleLoadMore.resolve(
      ok({ items: [{ ...opportunity, id: 'stale-older', pair: 'BTC/STALE', status: 'closed' }], total: 2 }),
    ))
    expect(screen.queryByText('BTC/STALE')).toBeNull()
    expect(screen.getByText('BTC/JPY')).toBeTruthy()
  } finally {
    clock.mockRestore()
  }
})

it('resets loaded alert pages back to 1 after clearing history', async () => {
  const closed = { ...opportunity, id: 'older', pair: 'BTC/GBP', status: 'closed' }
  let cleared = false
  const answer = replyToApi.getMockImplementation()
  replyToApi.mockImplementation(async (url, options) => {
    if (options?.method === 'DELETE') {
      cleared = true
      return ok({ success: true })
    }
    if (url === '/api/arbitrage/alerts?limit=500') {
      return cleared
        ? ok({ items: [opportunity], total: 1 })
        : ok({ items: [opportunity], total: 2 })
    }
    if (url === '/api/arbitrage/alerts?limit=500&offset=1') {
      return ok({ items: [closed], total: 2 })
    }
    return answer(url, options)
  })
  render(<ArbitrageDashboard />)
  expect(await screen.findByText('Showing 1 of 2 alerts')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
  expect(await screen.findByText('BTC/GBP')).toBeTruthy()

  const callsBeforeClear = replyToApi.mock.calls.length
  fireEvent.click(screen.getByRole('button', { name: 'Clear history' }))
  const dialog = screen.getByRole('dialog', { name: 'Clear Alert History' })
  fireEvent.click(within(dialog).getByRole('button', { name: 'Clear History' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(screen.getByText('No closed alerts yet.')).toBeTruthy()

  const alertUrlsAfterClear = replyToApi.mock.calls
    .slice(callsBeforeClear)
    .filter(([url, options]) => url.startsWith('/api/arbitrage/alerts') && options?.method !== 'DELETE')
    .map(([url]) => url)
  expect(alertUrlsAfterClear).toEqual(['/api/arbitrage/alerts?limit=500'])
})

it('shows why Reference FX is unavailable', async () => {
  const answer = replyToApi.getMockImplementation()
  replyToApi.mockImplementation(async (url, options) => url === '/api/arbitrage/status'
    ? ok({ ...status, referenceFx: { enabled: true, error: 'no reference rates for ABCDEF' } })
    : answer(url, options))
  render(<ArbitrageDashboard />)
  expect(await screen.findByText('Reference FX: unavailable (no reference rates for ABCDEF)')).toBeTruthy()
})

it('dispatches only one dismiss POST on rapid pre-render double clicks and re-enables after error', async () => {
  const pendingDismiss = Promise.withResolvers()
  const dismissCalls = []
  mockApi([
    'GET /api/arbitrage/alerts?limit=500',
    'GET /api/arbitrage/snapshot',
    'GET /api/arbitrage/status',
    'POST /api/arbitrage/dismiss/opp-1',
  ], async (url, options) => {
    if (url === '/api/arbitrage/dismiss/opp-1' && options?.method === 'POST') {
      dismissCalls.push(url)
      return pendingDismiss.promise
    }
    if (url === '/api/arbitrage/status') return ok(status)
    if (url === '/api/arbitrage/snapshot') return ok(snapshot)
    if (url.startsWith('/api/arbitrage/alerts')) return ok({ success: true, items: [opportunity] })
    return ok({ success: true })
  })

  render(<ArbitrageDashboard />)
  expect(await screen.findByText('Opportunity')).toBeTruthy()
  const dismissBtn = screen.getByRole('button', { name: /^Dismiss .* alert/ })

  act(() => {
    fireEvent.click(dismissBtn)
    fireEvent.click(dismissBtn)
  })

  expect(dismissCalls).toHaveLength(1)
  expect(dismissBtn.getAttribute('aria-disabled')).toBe('true')
  expect(dismissBtn.getAttribute('aria-busy')).toBe('true')

  await act(async () => {
    pendingDismiss.resolve(Response.json({ error: 'Dismiss unavailable' }, { status: 503 }))
  })
  expect((await screen.findByRole('alert')).textContent).toContain('Dismiss unavailable')
  await waitFor(() => {
    expect(dismissBtn.getAttribute('aria-disabled')).toBeNull()
    expect(dismissBtn.getAttribute('aria-busy')).toBeNull()
  })
})

it('shows disabled-state guidance, EmptyState, and venue copy when monitor is disabled, and restores waiting state when enabled', async () => {
  let currentConfig = { ...config, enabled: false }
  const makeStatus = (isEnabled) => ({
    success: true,
    running: isEnabled,
    enabled: isEnabled,
    pollCount: 0,
    lastPollAt: null,
    openOpportunities: 0,
    referenceFx: { enabled: false },
    venues: [
      { id: 'coinbase', label: 'Coinbase', enabled: true, takerFeeBps: 60, ok: null, at: null },
      { id: 'kraken', label: 'Kraken', enabled: true, takerFeeBps: 40, ok: null, at: null },
    ],
    config: currentConfig,
  })

  replyToApi.mockImplementation(async (url, options = {}) => {
    if (url === '/api/arbitrage/config' && options.method === 'PUT') {
      currentConfig = { ...currentConfig, ...JSON.parse(options.body) }
      return ok({ success: true, config: currentConfig })
    }
    if (url === '/api/arbitrage/status') return ok(makeStatus(currentConfig.enabled))
    if (url === '/api/arbitrage/snapshot') return ok({ success: true, venues: {} })
    if (url.startsWith('/api/arbitrage/alerts')) return ok({ success: true, items: [] })
    return ok({ success: true })
  })

  render(<ArbitrageDashboard />)

  // Status bar shows Disabled and explains why Poll now is disabled via aria-describedby
  expect(await screen.findByText('Monitor is disabled')).toBeTruthy()
  const pollBtn = screen.getByRole('button', { name: 'Poll now' })
  expect(pollBtn.disabled).toBe(true)
  expect(pollBtn.getAttribute('aria-describedby')).toBe('arbitrage-poll-now-hint')
  expect(document.getElementById('arbitrage-poll-now-hint')?.textContent).toBe('Enable the monitor first')

  // Open opportunities shows EmptyState with Enable monitor CTA
  expect(screen.getByText('Enable the monitor to start polling public order books for cross-pair opportunities.')).toBeTruthy()
  const enableButtons = screen.getAllByRole('button', { name: 'Enable monitor' })
  expect(enableButtons.length).toBe(2)

  // Every enabled venue card says Monitoring is disabled instead of Waiting for the first poll
  expect(screen.getAllByText('Monitoring is disabled.')).toHaveLength(2)
  expect(screen.queryByText('Waiting for the first poll.')).toBeNull()

  // Enabling the monitor restores Waiting for the first poll and enables Poll now
  fireEvent.click(enableButtons[1])
  await waitFor(() => {
    expect(screen.getByRole('button', { name: 'Poll now' }).disabled).toBe(false)
    expect(screen.queryByText('Enable the monitor first')).toBeNull()
    expect(screen.queryByText('Monitor is disabled')).toBeNull()
    expect(screen.getAllByText('Waiting for the first poll.')).toHaveLength(2)
  })
})

it('skips alert refetches on idle arbitrage:status with matching alertRevision and reloads when alertRevision changes or arbitrage:alert fires', async () => {
  const realtime = fakeRealtime({ shared: true, startConnected: true })
  const start = Date.now()
  const clock = vi.spyOn(Date, 'now')
  clock.mockReturnValue(start)
  let pollCount = 3
  let alertRevision = 7
  let currentAlert = opportunity
  const answer = replyToApi.getMockImplementation()
  replyToApi.mockImplementation(async (url, options) => {
    if (url === '/api/arbitrage/status') return ok({ ...status, pollCount, alertRevision })
    if (url.startsWith('/api/arbitrage/alerts')) {
      return ok({ success: true, items: [currentAlert], total: 1, alertRevision })
    }
    return answer(url, options)
  })
  const alertFetches = () => replyToApi.mock.calls.filter(([url]) => url.startsWith('/api/arbitrage/alerts')).length

  try {
    render(<ArbitrageDashboard />)
    expect(await screen.findByText('Polls: 3')).toBeTruthy()
    expect(alertFetches()).toBe(1)

    // Idle poll: pollCount advances, alertRevision is unchanged -> status updates, 0 alert fetches.
    pollCount = 4
    clock.mockReturnValue(start + 2100)
    act(() => realtime.emit('arbitrage:status', { pollCount, alertRevision }))
    expect(await screen.findByText('Polls: 4')).toBeTruthy()
    expect(alertFetches()).toBe(1)

    // Alert mutation: alertRevision increments -> alerts reload automatically.
    pollCount = 5
    alertRevision = 8
    currentAlert = { ...opportunity, polls: 185 }
    clock.mockReturnValue(start + 4500)
    act(() => realtime.emit('arbitrage:status', { pollCount, alertRevision }))
    expect(await screen.findByText(/185 polls/)).toBeTruthy()
    expect(alertFetches()).toBe(2)

    // Subsequent idle poll at revision 8 triggers 0 alert fetches.
    pollCount = 6
    clock.mockReturnValue(start + 7000)
    act(() => realtime.emit('arbitrage:status', { pollCount, alertRevision }))
    expect(await screen.findByText('Polls: 6')).toBeTruthy()
    expect(alertFetches()).toBe(2)

    // arbitrage:alert still reconciles even if alertRevision did not arrive on the event payload.
    currentAlert = { ...opportunity, polls: 186 }
    clock.mockReturnValue(start + 9500)
    act(() => realtime.emit('arbitrage:alert', { id: opportunity.id }))
    expect(await screen.findByText(/186 polls/)).toBeTruthy()
    expect(alertFetches()).toBe(3)
  } finally {
    clock.mockRestore()
  }
})

it('requires identical valid alertRevision tokens across pages and reconciles on mixed restarts or missing tokens', async () => {
  const realtime = fakeRealtime({ shared: true, startConnected: true })
  const start = Date.now()
  const clock = vi.spyOn(Date, 'now')
  clock.mockReturnValue(start)
  const page0Old = { ...opportunity, id: 'a-0', pair: 'PAIR-OLD' }
  const page1Old = { ...opportunity, id: 'a-1', pair: 'PAIR-1', status: 'closed' }
  const page0Fresh = { ...opportunity, id: 'a-0', pair: 'PAIR-FRESH' }
  const page0AfterMissing = { ...opportunity, id: 'a-0', pair: 'PAIR-AFTER-MISSING' }
  const page1Restarted = { ...opportunity, id: 'a-1', pair: 'PAIR-RESTARTED', status: 'closed' }
  let phase = 'mount'
  const answer = replyToApi.getMockImplementation()
  replyToApi.mockImplementation(async (url, options) => {
    if (url === '/api/arbitrage/status') {
      const rev = phase === 'mount' ? 10 : 1
      return ok({ ...status, alertRevision: rev })
    }
    if (url === '/api/arbitrage/alerts?limit=500') {
      if (phase === 'mount') return ok({ items: [page0Old], total: 2, alertRevision: 10 })
      if (phase === 'restart-mixed') return ok({ items: [page0Old], total: 2, alertRevision: 10 })
      if (phase === 'missing-token') return ok({ items: [page0Fresh], total: 2, alertRevision: 1 })
      if (phase === 'clean-after-missing') return ok({ items: [page0AfterMissing], total: 2, alertRevision: 1 })
      return ok({ items: [page0Fresh], total: 2, alertRevision: 1 })
    }
    if (url === '/api/arbitrage/alerts?limit=500&offset=1') {
      if (phase === 'mount') return ok({ items: [page1Old], total: 2, alertRevision: 10 })
      if (phase === 'restart-mixed') return ok({ items: [page1Restarted], total: 2, alertRevision: 1 })
      if (phase === 'missing-token') return ok({ items: [page1Restarted], total: 2 })
      return ok({ items: [page1Restarted], total: 2, alertRevision: 1 })
    }
    return answer(url, options)
  })
  const alertFetches = () => replyToApi.mock.calls.filter(([url]) => url.startsWith('/api/arbitrage/alerts')).length

  try {
    render(<ArbitrageDashboard />)
    expect(await screen.findByText('Showing 1 of 2 alerts')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
    expect(await screen.findByText('PAIR-1')).toBeTruthy()
    expect(alertFetches()).toBe(2)

    // 1. Server restarts mid-pagination: page 0 is old rev 10, page 1 is new rev 1.
    // Must record unknown (null) rather than min(10, 1) = 1.
    phase = 'restart-mixed'
    clock.mockReturnValue(start + 2100)
    act(() => realtime.emit('arbitrage:alert', {}))
    await waitFor(() => expect(alertFetches()).toBe(4))

    // Next arbitrage:status at rev 1 MUST reconcile instead of being suppressed.
    phase = 'clean'
    clock.mockReturnValue(start + 4500)
    act(() => realtime.emit('arbitrage:status', { alertRevision: 1 }))
    expect(await screen.findByText('PAIR-FRESH')).toBeTruthy()
    expect(alertFetches()).toBe(6)

    // Once cleanly loaded with identical valid rev 1 across every page, another status at rev 1 skips alert fetches.
    clock.mockReturnValue(start + 7000)
    act(() => realtime.emit('arbitrage:status', { alertRevision: 1 }))
    await waitFor(() => expect(replyToApi).toHaveBeenCalled())
    expect(alertFetches()).toBe(6)

    // 2. Missing token on page 1 (page 0 has rev 1, page 1 omits alertRevision) must record unknown (null).
    phase = 'missing-token'
    clock.mockReturnValue(start + 9500)
    act(() => realtime.emit('arbitrage:alert', {}))
    await waitFor(() => expect(alertFetches()).toBe(8))

    // Next status at rev 1 MUST reconcile because page 1 lacked a valid revision token.
    phase = 'clean-after-missing'
    clock.mockReturnValue(start + 12000)
    act(() => realtime.emit('arbitrage:status', { alertRevision: 1 }))
    expect(await screen.findByText('PAIR-AFTER-MISSING')).toBeTruthy()
    expect(alertFetches()).toBe(10)
  } finally {
    clock.mockRestore()
  }
})

it('marks alertRevision unknown when Load more returns a restarted or missing revision token', async () => {
  const realtime = fakeRealtime({ shared: true, startConnected: true })
  const start = Date.now()
  const clock = vi.spyOn(Date, 'now')
  clock.mockReturnValue(start)
  const page0Old = { ...opportunity, id: 'a-0', pair: 'PAIR-OLD' }
  const page1Restarted = { ...opportunity, id: 'a-1', pair: 'PAIR-PAGE1', status: 'closed' }
  const page0Fresh = { ...opportunity, id: 'a-0', pair: 'PAIR-RECONCILED' }
  let reconciled = false
  const answer = replyToApi.getMockImplementation()
  replyToApi.mockImplementation(async (url, options) => {
    if (url === '/api/arbitrage/status') return ok({ ...status, alertRevision: reconciled ? 1 : 10 })
    if (url === '/api/arbitrage/alerts?limit=500') {
      return reconciled
        ? ok({ items: [page0Fresh], total: 2, alertRevision: 1 })
        : ok({ items: [page0Old], total: 2, alertRevision: 10 })
    }
    if (url === '/api/arbitrage/alerts?limit=500&offset=1') {
      // Simulate server restart between initial page 0 (rev 10) and Load more page 1 (rev 1).
      return ok({ items: [page1Restarted], total: 2, alertRevision: 1 })
    }
    return answer(url, options)
  })
  const alertFetches = () => replyToApi.mock.calls.filter(([url]) => url.startsWith('/api/arbitrage/alerts')).length

  try {
    render(<ArbitrageDashboard />)
    expect(await screen.findByText('Showing 1 of 2 alerts')).toBeTruthy()
    expect(alertFetches()).toBe(1)

    // Load more returns rev 1 while page 0 was rev 10 -> recorded revision becomes unknown (null).
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
    expect(await screen.findByText('PAIR-PAGE1')).toBeTruthy()
    expect(alertFetches()).toBe(2)

    // Next arbitrage:status at rev 1 MUST trigger a clean reload instead of suppressing refresh.
    reconciled = true
    clock.mockReturnValue(start + 2100)
    act(() => realtime.emit('arbitrage:status', { alertRevision: 1 }))
    expect(await screen.findByText('PAIR-RECONCILED')).toBeTruthy()
    expect(alertFetches()).toBe(4)
  } finally {
    clock.mockRestore()
  }
})

it('says only the loaded closed alerts are dismissed while more remain unloaded', async () => {
  const answer = replyToApi.getMockImplementation()
  replyToApi.mockImplementation(async (url, options) => {
    if (url === '/api/arbitrage/alerts?limit=500') return ok({ items: [{ ...opportunity, status: 'closed' }], total: 2 })
    return answer(url, options)
  })
  render(<ArbitrageDashboard />)
  expect(await screen.findByRole('button', { name: 'Dismiss loaded closed (1)' })).toBeTruthy()
})
