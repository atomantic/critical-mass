import React from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within, cleanup as unmountRendered } from '@testing-library/react'
import { BrowserRouter } from '../src/lib/router'
import UpDownDashboard from '../src/components/updown/Dashboard.jsx'
import { mockApi, scorecardRoute } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'

beforeEach(() => {
  window.history.replaceState(null, '', '/updown')
  fakeRealtime({ shared: true, startConnected: true })
})
const socket = vi.hoisted(() => ({ signal: null, tick: null, indicators: null, tickListeners: new Set(), indicatorListeners: new Set() }))
const subscribeTicks = callback => {
  socket.tickListeners.add(callback)
  if (socket.tick) callback(socket.tick)
  return () => { socket.tickListeners.delete(callback) }
}
const subscribeIndicators = callback => {
  socket.indicatorListeners.add(callback)
  return () => { socket.indicatorListeners.delete(callback) }
}
const getIndicators = () => socket.indicators
vi.mock('../src/hooks/useUpDownSocket', () => ({
  useUpDownSocket: () => ({
    connected: true,
    subscribeTicks,
    subscribeIndicators,
    getIndicators,
    indicators: socket.indicators,
    signal: socket.signal,
    scorecard: null,
  }),
}))
const panel = vi.hoisted(() => (name) => ({ default: () => <div data-testid="panel">{name}</div> }))
vi.mock('../src/components/updown/TimeframeGrid', () => panel('TimeframeGrid'))
vi.mock('../src/components/updown/SignalPanel', () => panel('SignalPanel'))
vi.mock('../src/components/updown/TradeHistory', () => panel('TradeHistory'))
vi.mock('../src/components/updown/PriceChart', () => ({
  default: ({ signalAnnotations, priceSource }) => <div data-testid="panel" data-source={priceSource}>PriceChart<output aria-label="Chart annotations">{signalAnnotations.map(s => `${s.type}:${s.timestamp}`).join(',')}</output></div>,
}))
vi.mock('../src/components/updown/SecondChart', () => ({
  default: ({ held }) => <div data-testid="panel" data-floor={held?.contract?.floor}>SecondChart</div>,
}))
vi.mock('../src/components/updown/SignalBanner', () => panel('SignalBanner'))
vi.mock('../src/components/updown/ScorecardPanel', () => panel('ScorecardPanel'))
vi.mock('../src/components/updown/ContractSetup', () => panel('ContractSetup'))
vi.mock('../src/components/updown/PositionTracker', () => panel('PositionTracker'))
vi.mock('../src/components/updown/UpDipPanel', () => ({
  default: ({ data }) => <div data-testid="panel" data-floor={data?.held?.contract?.floor}>UpDipPanel</div>,
}))

afterEach(() => {
  window.history.replaceState(null, '', '/updown')
  socket.signal = null
  socket.tick = null
  socket.indicators = null
  socket.tickListeners.clear()
  socket.indicatorListeners.clear()
})

it('defaults to Manual Trading tab without experimental controls in the top bar, scopes them to Experimental Signals, and syncs ?tab=analysis and ?tab=signals', async () => {
  mockApi([
    'GET /api/updown/config',
    'GET /api/updown/status',
    'GET /api/updown/up-dip',
    scorecardRoute(7),
  ], async url => {
    if (url.startsWith('/api/updown/scorecard-analysis')) {
      return Response.json({ summary: null })
    }
    return Response.json({ running: false, priceSource: 'coinbase' })
  })
  render(<BrowserRouter><UpDownDashboard /></BrowserRouter>)
  const manualTab = await screen.findByRole('tab', { name: 'Manual Trading' })
  expect(screen.getAllByRole('heading', { level: 1 }).map(el => el.textContent)).toEqual(['UpDown BTC Perp Longs'])

  const allTabs = screen.getAllByRole('tab')
  expect(allTabs.map(tab => tab.textContent)).toEqual(['Manual Trading', 'Analysis', 'Experimental SignalsUnproven'])
  const analysisTab = screen.getByRole('tab', { name: 'Analysis' })
  const signalsTab = screen.getByRole('tab', { name: /Experimental Signals/ })
  expect(manualTab.getAttribute('aria-selected')).toBe('true')
  expect(analysisTab.getAttribute('aria-selected')).toBe('false')
  expect(signalsTab.getAttribute('aria-selected')).toBe('false')
  expect(window.location.search).toBe('')
  expect(screen.getByRole('tabpanel').getAttribute('aria-labelledby')).toBe('updown-tab-manual')

  // Default tab keeps the header clean: no Analysis link and no audio toggle button.
  expect(screen.queryByRole('link', { name: /Analysis/ })).toBeNull()
  expect(screen.queryByRole('button', { name: /audio/i })).toBeNull()
  expect(screen.getByRole('button', { name: 'Start' })).toBeTruthy()

  // Default tab shows manual trading tools and hides unproven signal note and experimental panels.
  expect(screen.queryByRole('note')).toBeNull()
  const manualOrder = within(screen.getByRole('tabpanel')).getAllByTestId('panel').map(el => el.textContent)
  expect(manualOrder).toEqual(['TradeHistory', 'SecondChart', 'PriceChart', 'ContractSetup', 'PositionTracker'])

  // Switching to Experimental Signals syncs ?tab=signals, shows the scoped action row (without duplicate Analysis link),
  // unproven note, SignalBanner, and experimental panels, while keeping the manual panel mounted (hidden + inert) and unmounting heavy charts.
  fireEvent.click(signalsTab)
  expect(window.location.search).toBe('?tab=signals')
  expect(manualTab.getAttribute('aria-selected')).toBe('false')
  expect(signalsTab.getAttribute('aria-selected')).toBe('true')
  const signalsPanel = screen.getByRole('tabpanel')
  expect(signalsPanel.getAttribute('aria-labelledby')).toBe('updown-tab-signals')
  const manualPanel = document.getElementById('updown-tab-panel-manual')
  expect(manualPanel.hidden).toBe(true)
  expect(manualPanel.hasAttribute('inert')).toBe(true)
  expect(screen.queryByText('SecondChart')).toBeNull()
  expect(screen.queryByText('PriceChart')).toBeNull()
  expect(screen.getByRole('note').textContent).toContain('has not yet proven as good as human intuition')

  const audioToggle = within(signalsPanel).getByRole('button', { name: 'Paper-fill audio' })
  expect(audioToggle.getAttribute('aria-pressed')).toBe('false')
  fireEvent.click(audioToggle)
  expect(audioToggle.getAttribute('aria-pressed')).toBe('true')

  // Duplicate Analysis link is removed from Experimental Signals now that Analysis is a peer tab.
  expect(within(signalsPanel).queryByRole('link', { name: /Analysis/ })).toBeNull()

  const signalsOrder = within(signalsPanel).getAllByTestId('panel').map(el => el.textContent)
  expect(signalsOrder).toEqual(['SignalBanner', 'TimeframeGrid', 'SignalPanel', 'UpDipPanel'])

  const scorecardToggle = screen.getByRole('button', { name: 'Scorecard & perp paper book' })
  expect(scorecardToggle.getAttribute('aria-expanded')).toBe('false')
  expect(screen.queryByText('ScorecardPanel')).toBeNull()
  fireEvent.click(scorecardToggle)
  expect(scorecardToggle.getAttribute('aria-expanded')).toBe('true')
  await screen.findByText('ScorecardPanel')

  // Keyboard navigation cycles Manual Trading <-> Analysis <-> Experimental Signals without leaking tick/indicator listeners.
  const tickCountOnSignals = socket.tickListeners.size
  fireEvent.keyDown(signalsTab, { key: 'ArrowLeft' })
  expect(analysisTab.getAttribute('aria-selected')).toBe('true')
  expect(window.location.search).toBe('?tab=analysis')
  fireEvent.keyDown(analysisTab, { key: 'ArrowLeft' })
  expect(manualTab.getAttribute('aria-selected')).toBe('true')
  expect(window.location.search).toBe('')
  const tickCountOnManual = socket.tickListeners.size
  fireEvent.keyDown(manualTab, { key: 'ArrowRight' })
  expect(analysisTab.getAttribute('aria-selected')).toBe('true')
  expect(window.location.search).toBe('?tab=analysis')
  fireEvent.keyDown(analysisTab, { key: 'ArrowRight' })
  expect(signalsTab.getAttribute('aria-selected')).toBe('true')
  expect(window.location.search).toBe('?tab=signals')
  expect(socket.tickListeners.size).toBe(tickCountOnSignals - 1) // ScorecardPanel starts collapsed on remount
  fireEvent.keyDown(signalsTab, { key: 'ArrowRight' })
  expect(manualTab.getAttribute('aria-selected')).toBe('true')
  expect(socket.tickListeners.size).toBe(tickCountOnManual)
  expect(screen.queryByRole('link', { name: /Analysis/ })).toBeNull()
  expect(screen.queryByRole('button', { name: /audio/i })).toBeNull()
})

it('opens ScorecardAnalysis inside the Analysis tab without a back link, keeps live header mounted, and syncs ?range across tab switches', async () => {
  mockApi([
    'GET /api/updown/config',
    'GET /api/updown/status',
    'GET /api/updown/up-dip',
    scorecardRoute(7),
    scorecardRoute(30),
  ], async url => {
    if (url.startsWith('/api/updown/scorecard-analysis')) {
      return Response.json({ summary: null })
    }
    return Response.json({ running: true, priceSource: 'coinbase', lastPrice: 92000, lastTickAt: Date.now(), priceFresh: true })
  })
  render(<BrowserRouter><UpDownDashboard /></BrowserRouter>)

  const manualTab = await screen.findByRole('tab', { name: 'Manual Trading' })
  const analysisTab = screen.getByRole('tab', { name: 'Analysis' })

  fireEvent.click(analysisTab)
  expect(window.location.search).toBe('?tab=analysis')
  expect(analysisTab.getAttribute('aria-selected')).toBe('true')

  const analysisPanel = screen.getByRole('tabpanel')
  expect(analysisPanel.getAttribute('aria-labelledby')).toBe('updown-tab-analysis')
  expect(await within(analysisPanel).findByText('No scorecard data found for this date range.')).toBeTruthy()

  // Live BTC header and price source controls stay mounted, with a single page h1 and no back link.
  expect(screen.getAllByRole('heading', { level: 1 }).map(el => el.textContent)).toEqual(['UpDown BTC Perp Longs'])
  expect(screen.getByText('BTC $92,000.00 · Coinbase')).toBeTruthy()
  expect(screen.getByText('Price source:')).toBeTruthy()
  expect(screen.queryByRole('link', { name: /Back to/ })).toBeNull()

  // Manual Trading stays mounted (hidden + inert) when Analysis is active.
  const manualPanel = document.getElementById('updown-tab-panel-manual')
  expect(manualPanel.hidden).toBe(true)
  expect(manualPanel.hasAttribute('inert')).toBe(true)

  // Selecting 30d syncs ?tab=analysis&range=30d and persists across switching to Manual Trading and back.
  const btn30d = within(analysisPanel).getByRole('button', { name: '30d' })
  fireEvent.click(btn30d)
  expect(window.location.search).toBe('?tab=analysis&range=30d')
  expect(btn30d.getAttribute('aria-pressed')).toBe('true')

  fireEvent.click(manualTab)
  expect(manualTab.getAttribute('aria-selected')).toBe('true')

  fireEvent.click(analysisTab)
  const reopenedPanel = screen.getByRole('tabpanel')
  expect(reopenedPanel.getAttribute('aria-labelledby')).toBe('updown-tab-analysis')
  expect(await within(reopenedPanel).findByRole('button', { name: '30d', pressed: true })).toBeTruthy()
  expect(new URLSearchParams(window.location.search).get('range')).toBe('30d')

  // Selecting default 7d removes range from the query string.
  fireEvent.click(within(reopenedPanel).getByRole('button', { name: '7d' }))
  expect(new URLSearchParams(window.location.search).get('range')).toBeNull()
  expect(window.location.search).toBe('?tab=analysis')
})

it('announces only new fills, including successive same-action fills, with audio disabled', async () => {
  let resolveStatus
  mockApi([
    'GET /api/updown/config',
    'GET /api/updown/status',
    'GET /api/updown/up-dip',
  ], async url => {
    if (url !== '/api/updown/status') return Response.json({})
    const { promise, resolve } = Promise.withResolvers()
    resolveStatus = resolve
    return promise
  })
  const dashboard = () => <BrowserRouter><UpDownDashboard /></BrowserRouter>
  const { container, rerender } = render(dashboard())
  const region = container.querySelector('[aria-live="polite"][aria-atomic="true"]')
  expect(region.textContent).toBe('')
  const emit = (action, timestamp, filled = true) => {
    socket.signal = { type: action === 'CLOSE' ? 'SELL' : 'BUY', action, timestamp, filled }
    rerender(dashboard())
  }
  emit('OPEN', 100)
  expect(region.textContent).toBe('UpDown paper fill: OPEN')
  resolveStatus(Response.json({ running: true, priceSource: 'coinbase', latestSignal: { action: 'CLOSE', filled: true } }))
  await screen.findByRole('tab', { name: 'Manual Trading' })
  expect(container.querySelector('[aria-live="polite"][aria-atomic="true"]')).toBe(region)
  emit('OPEN', 200, false)
  expect(region.textContent).toBe('UpDown paper fill: OPEN')
  emit('CLOSE', 200)
  const firstClose = region.firstChild
  expect(firstClose.textContent).toBe('UpDown paper fill: CLOSE')
  emit('CLOSE', 300)
  expect(region.firstChild).not.toBe(firstClose)
  const secondClose = region.firstChild
  emit('CLOSE', 300)
  expect(region.firstChild).toBe(secondClose)
  emit('OPEN', 400)
  expect(region.textContent).toBe('UpDown paper fill: OPEN')
})

it('SignalBanner shows the action, strength label, and composite score for a live signal', async () => {
  const { default: SignalBanner } = await vi.importActual('../src/components/updown/SignalBanner.jsx')
  render(<SignalBanner signal={null} indicators={{ type: 'BUY', action: 'OPEN', score: 42, confidence: 0.64, horizonPrediction: { bestHorizon: '5m' } }} />)
  expect(screen.getByText('OPEN')).toBeTruthy()
  expect(screen.getByText('Strength 64%')).toBeTruthy()
  expect(screen.getByText('42.0')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Signal strength info' }))
  expect(screen.getByRole('tooltip').textContent).toMatch(/Heuristic signal strength: 64%/)
  // The best-horizon chip is gone, even for an older payload that still carries it.
  expect(screen.queryByText(/^Best:/)).toBeNull()
})

it('annotates and plays audio for consecutive fills once per event', async () => {
  mockApi([
    'GET /api/updown/config',
    'GET /api/updown/status',
    'GET /api/updown/up-dip',
  ], async () => Response.json({ running: true, priceSource: 'coinbase' }))
  const start = vi.fn()
  vi.stubGlobal('AudioContext', class {
    createOscillator() { return { start, stop() {}, connect() {}, frequency: {} } }
    createGain() { return { gain: {}, connect() {} } }
  })
  const dashboard = () => <BrowserRouter><UpDownDashboard /></BrowserRouter>
  const { rerender } = render(dashboard())
  await screen.findByRole('tab', { name: 'Manual Trading' })
  fireEvent.click(screen.getByRole('tab', { name: /Experimental Signals/ }))
  fireEvent.click(screen.getByRole('button', { name: 'Paper-fill audio' }))
  for (const [action, timestamp] of [['OPEN', 100], ['CLOSE', 200], ['CLOSE', 200]]) {
    socket.signal = { type: action === 'CLOSE' ? 'SELL' : 'BUY', action, filled: true, timestamp }
    rerender(dashboard())
  }
  fireEvent.click(screen.getByRole('tab', { name: 'Manual Trading' }))
  expect(screen.getByLabelText('Chart annotations').textContent).toBe('OPEN:100,CLOSE:200')
  expect(start).toHaveBeenCalledTimes(2)
})

it('does not crash when AudioContext throws on fill alert', async () => {
  mockApi([
    'GET /api/updown/config',
    'GET /api/updown/status',
    'GET /api/updown/up-dip',
  ], async () => Response.json({ running: true, priceSource: 'coinbase' }))
  vi.stubGlobal('AudioContext', class {
    constructor() { throw new Error('AudioContext blocked by autoplay policy') }
  })
  const dashboard = () => <BrowserRouter><UpDownDashboard /></BrowserRouter>
  const { rerender } = render(dashboard())
  await screen.findByRole('tab', { name: 'Manual Trading' })
  fireEvent.click(screen.getByRole('tab', { name: /Experimental Signals/ }))
  fireEvent.click(screen.getByRole('button', { name: 'Paper-fill audio' }))
  socket.signal = { type: 'BUY', action: 'OPEN', filled: true, timestamp: 500 }
  expect(() => rerender(dashboard())).not.toThrow()
  fireEvent.click(screen.getByRole('tab', { name: 'Manual Trading' }))
  expect(screen.getByLabelText('Chart annotations').textContent).toBe('OPEN:500')
})

it('uses one Up Dip read for both the dashboard chart and panel across tabs', async () => {
  const held = { contract: { floor: 59800, ceiling: 61800 } }
  mockApi([
    'GET /api/updown/config',
    'GET /api/updown/status',
    'GET /api/updown/up-dip',
  ], async url => Response.json(url === '/api/updown/up-dip' ? { success: true, held } : { running: false }))
  render(<BrowserRouter><UpDownDashboard /></BrowserRouter>)
  await screen.findByRole('tab', { name: 'Manual Trading' })
  await waitFor(() => {
    expect(screen.getByText('SecondChart').getAttribute('data-floor')).toBe('59800')
  })
  fireEvent.click(screen.getByRole('tab', { name: /Experimental Signals/ }))
  expect(screen.getByText('UpDipPanel').getAttribute('data-floor')).toBe('59800')
  expect(fetch.mock.calls.filter(([url]) => url === '/api/updown/up-dip')).toHaveLength(1)
})

it('mounts no chart before status names the price source', async () => {
  let answer
  mockApi([
    'GET /api/updown/config',
    'GET /api/updown/status',
    'GET /api/updown/up-dip',
  ], (url) => {
    if (url !== '/api/updown/status') return Promise.resolve(Response.json({}))
    const { promise, resolve } = Promise.withResolvers()
    answer = resolve
    return promise
  })
  render(<BrowserRouter><UpDownDashboard /></BrowserRouter>)
  expect(screen.getByText('Loading UpDown dashboard...')).toBeTruthy()
  expect(screen.queryByText('PriceChart')).toBeNull()
  answer(Response.json({ running: true, priceSource: null, stateSource: 'coinbase', pauseReason: 'setting-unreadable' }))
  await screen.findByRole('tab', { name: 'Manual Trading' })
  expect(screen.queryByText('PriceChart')).toBeNull()
  expect(screen.getByText('Charts load once the price source setting can be read.')).toBeTruthy()
})

it('the live dot says paused while a price source hold is in place', async () => {
  const now = Date.now()
  socket.tick = { price: 90_000, timestamp: now, priceSource: 'cryptocom', overlay: null }
  for (const pauseReason of ['source-mismatch', 'setting-unreadable']) {
    mockApi([
      'GET /api/updown/config',
      'GET /api/updown/status',
      'GET /api/updown/up-dip',
    ], async () => Response.json({ running: true, priceSource: 'cryptocom', stateSource: 'coinbase', pauseReason }))
    render(<BrowserRouter><UpDownDashboard /></BrowserRouter>)
    await screen.findByRole('tab', { name: 'Manual Trading' })
    expect(screen.getByText('Paused: price source')).toBeTruthy()
    expect(screen.queryByText('Data live')).toBeNull()
    unmountRendered()
  }
  mockApi([
    'GET /api/updown/config',
    'GET /api/updown/status',
    'GET /api/updown/up-dip',
  ], async () => Response.json({ running: true, priceSource: 'cryptocom', stateSource: 'cryptocom', pauseReason: null }))
  render(<BrowserRouter><UpDownDashboard /></BrowserRouter>)
  await screen.findByRole('tab', { name: 'Manual Trading' })
  expect(screen.getByText('Data live')).toBeTruthy()
})

it('header shows source and gap', async () => {
  const now = Date.now()
  socket.tick = { price: 90_000, timestamp: now, priceSource: 'cryptocom', overlay: { source: 'coinbase', price: 89_994.4, at: now } }
  mockApi([
    'GET /api/updown/config',
    'GET /api/updown/status',
    'GET /api/updown/up-dip',
  ], async () => Response.json({ running: true, priceSource: 'cryptocom', stateSource: 'cryptocom' }))
  render(<BrowserRouter><UpDownDashboard /></BrowserRouter>)
  await screen.findByRole('tab', { name: 'Manual Trading' })
  expect(screen.getByText('BTC $90,000.00 · Crypto.com index')).toBeTruthy()
  expect(screen.getByText('Coinbase -$5.60')).toBeTruthy()
  expect(screen.getByText('PriceChart').getAttribute('data-source')).toBe('cryptocom')
  unmountRendered()

  // A stale other venue shows no gap; a higher one is signed plus.
  socket.tick = { ...socket.tick, priceSource: 'coinbase', overlay: { source: 'cryptocom', price: 90_010, at: now - 120_000 } }
  render(<BrowserRouter><UpDownDashboard /></BrowserRouter>)
  await screen.findByRole('tab', { name: 'Manual Trading' })
  expect(screen.getByText('BTC $90,000.00 · Coinbase')).toBeTruthy()
  expect(screen.queryByText(/Crypto\.com index [+−]/)).toBeNull()
  unmountRendered()
  socket.tick = { ...socket.tick, overlay: { source: 'cryptocom', price: 90_010, at: now } }
  render(<BrowserRouter><UpDownDashboard /></BrowserRouter>)
  await screen.findByRole('tab', { name: 'Manual Trading' })
  expect(screen.getByText('Crypto.com index +$10.00')).toBeTruthy()
})

it('preserves Start and Stop labels with aria-busy while service actions are pending', async () => {
  const pendingStart = Promise.withResolvers()
  mockApi([
    'GET /api/updown/config',
    'GET /api/updown/status',
    'GET /api/updown/up-dip',
    'POST /api/updown/start',
  ], async (url, options) => {
    if (url === '/api/updown/start' && options?.method === 'POST') return pendingStart.promise
    return Response.json({ running: false, priceSource: 'coinbase' })
  })
  render(<BrowserRouter><UpDownDashboard /></BrowserRouter>)
  const startButton = await screen.findByRole('button', { name: 'Start' })
  fireEvent.click(startButton)

  expect(startButton.getAttribute('aria-disabled')).toBe('true')
  expect(startButton.getAttribute('aria-busy')).toBe('true')
  expect(screen.queryByRole('button', { name: '...' })).toBeNull()

  pendingStart.resolve(Response.json({ running: true }))
  await waitFor(() => expect(startButton.getAttribute('aria-disabled')).toBeNull())
})

it('keeps historical Analysis and tab navigation usable during a live status 503 outage without mounting manual controls', async () => {
  window.history.replaceState(null, '', '/updown?tab=analysis')
  let statusAvailable = false
  mockApi([
    'GET /api/updown/config',
    'GET /api/updown/status',
    'GET /api/updown/up-dip',
    scorecardRoute(7),
  ], async url => {
    if (url === '/api/updown/status') {
      if (!statusAvailable) {
        return Response.json({ error: 'UpDown engine offline' }, { status: 503 })
      }
      return Response.json({ running: false, priceSource: 'coinbase', stateSource: 'coinbase' })
    }
    if (url.startsWith('/api/updown/scorecard-analysis')) {
      return Response.json({
        priceSource: 'coinbase',
        summary: { perpRealizedPnl: 184, perpRounds: 18, perpWinRate: 61, perpDirectionalAccuracy: 58, perpDirectionalOutcomes: 142, predictions: 142 },
        perpAnalysis: { wins: 11, losses: 7, bySource: {} },
      })
    }
    return Response.json({})
  })

  render(<BrowserRouter><UpDownDashboard /></BrowserRouter>)

  const analysisTab = await screen.findByRole('tab', { name: 'Analysis' })
  expect(analysisTab.getAttribute('aria-selected')).toBe('true')
  const analysisPanel = screen.getByRole('tabpanel')
  expect(analysisPanel.getAttribute('aria-labelledby')).toBe('updown-tab-analysis')

  // Historical scorecard loads independently even while live status returns 503.
  expect(await within(analysisPanel).findByText('$184')).toBeTruthy()
  expect(within(analysisPanel).getByText('Perp-long paper book + directional accuracy · Price source: Coinbase')).toBeTruthy()
  expect(await screen.findByText(/Live controls are unavailable, but historical scorecard analysis remains available below\./)).toBeTruthy()

  // Live and manual controls must not mount while status is missing.
  expect(screen.queryByRole('button', { name: 'Start' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull()
  expect(screen.queryByText('ContractSetup')).toBeNull()
  expect(screen.queryByText('PositionTracker')).toBeNull()
  expect(screen.queryByText('TradeHistory')).toBeNull()
  expect(screen.queryByText('PriceChart')).toBeNull()
  expect(screen.queryByText('SecondChart')).toBeNull()

  // Tab navigation stays usable during the outage, and Manual Trading / Signals show retry cards without mounting controls.
  fireEvent.click(screen.getByRole('tab', { name: 'Manual Trading' }))
  expect(screen.getByRole('tab', { name: 'Manual Trading' }).getAttribute('aria-selected')).toBe('true')
  expect(screen.getByRole('tabpanel').getAttribute('aria-labelledby')).toBe('updown-tab-manual')
  expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
  expect(screen.queryByText('ContractSetup')).toBeNull()
  expect(screen.queryByText('PositionTracker')).toBeNull()

  fireEvent.click(screen.getByRole('tab', { name: /Experimental Signals/ }))
  expect(screen.getByRole('tabpanel').getAttribute('aria-labelledby')).toBe('updown-tab-signals')
  expect(screen.queryByText('SignalBanner')).toBeNull()

  // Returning to Analysis keeps historical analysis usable, and retrying recovers live controls.
  fireEvent.click(screen.getByRole('tab', { name: 'Analysis' }))
  expect(await within(screen.getByRole('tabpanel')).findByText('$184')).toBeTruthy()

  statusAvailable = true
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  expect(await screen.findByRole('button', { name: 'Start' })).toBeTruthy()
  expect(document.getElementById('updown-tab-panel-manual')).toBeTruthy()
})

it('shows explicit paper-book context and the scorecard response venue in embedded Analysis across mismatched live status, refetch, and stale error states', async () => {
  window.history.replaceState(null, '', '/updown?tab=analysis')
  let scorecardCalls = 0
  let pendingRefetch = null
  mockApi([
    'GET /api/updown/config',
    'GET /api/updown/status',
    'GET /api/updown/up-dip',
    scorecardRoute(7),
  ], async url => {
    if (url === '/api/updown/status') {
      return Response.json({
        running: true,
        priceSource: 'cryptocom',
        stateSource: 'cryptocom',
        lastPrice: 92000,
        lastTickAt: Date.now(),
        priceFresh: true,
      })
    }
    if (url.startsWith('/api/updown/scorecard-analysis')) {
      scorecardCalls++
      if (scorecardCalls === 1) {
        return Response.json({
          priceSource: 'coinbase',
          summary: { perpRealizedPnl: 184, perpRounds: 18, perpWinRate: 61, perpDirectionalAccuracy: 58, perpDirectionalOutcomes: 142, predictions: 142 },
          perpAnalysis: { wins: 11, losses: 7, bySource: {} },
        })
      }
      pendingRefetch = Promise.withResolvers()
      return pendingRefetch.promise
    }
    return Response.json({})
  })

  render(<BrowserRouter><UpDownDashboard /></BrowserRouter>)

  // Live header shows Crypto.com index, while embedded scorecard explicitly names paper book + its own Coinbase source.
  expect(await screen.findByText('BTC $92,000.00 · Crypto.com index')).toBeTruthy()
  const analysisPanel = screen.getByRole('tabpanel')
  expect(await within(analysisPanel).findByText('$184')).toBeTruthy()
  expect(within(analysisPanel).getByText('Perp-long paper book + directional accuracy · Price source: Coinbase')).toBeTruthy()

  // During an in-flight refetch, retained historical P&L still displays explicit paper context and its Coinbase source.
  fireEvent.click(within(analysisPanel).getByRole('button', { name: 'Refresh scorecard analysis' }))
  await waitFor(() => expect(pendingRefetch).not.toBeNull())
  expect(within(analysisPanel).getByText('$184')).toBeTruthy()
  expect(within(analysisPanel).getByText('Perp-long paper book + directional accuracy · Price source: Coinbase')).toBeTruthy()

  // After refetch fails with 503, retained stale data keeps both the caption and the response venue in the stale banner.
  pendingRefetch.resolve(Response.json({ error: 'Scorecard store busy' }, { status: 503 }))
  expect(await within(analysisPanel).findByText(/Showing the last loaded analysis \(Coinbase\)\./)).toBeTruthy()
  expect(within(analysisPanel).getByText('Perp-long paper book + directional accuracy · Price source: Coinbase')).toBeTruthy()
  expect(within(analysisPanel).getByText('$184')).toBeTruthy()
})
