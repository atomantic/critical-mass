import React from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within, cleanup as unmountRendered } from '@testing-library/react'
import { BrowserRouter } from '../src/lib/router'
import UpDownDashboard from '../src/components/updown/Dashboard.jsx'
import { mockApi } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'

beforeEach(() => { fakeRealtime({ shared: true, startConnected: true }) })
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
  socket.signal = null
  socket.tick = null
  socket.indicators = null
  socket.tickListeners.clear()
  socket.indicatorListeners.clear()
})

it('defaults to Manual Trading tab with manual panels, hides experimental signals, and switches cleanly to Experimental Signals', async () => {
  mockApi([
    'GET /api/updown/config',
    'GET /api/updown/status',
    'GET /api/updown/up-dip',
  ], async () => Response.json({ running: false, priceSource: 'coinbase' }))
  render(<BrowserRouter><UpDownDashboard /></BrowserRouter>)
  await screen.findByRole('link', { name: 'Analysis' })
  expect(screen.getAllByRole('heading', { level: 1 }).map(el => el.textContent)).toEqual(['UpDown BTC Perp Longs'])

  const manualTab = screen.getByRole('tab', { name: 'Manual Trading' })
  const signalsTab = screen.getByRole('tab', { name: /Experimental Signals/ })
  expect(manualTab.getAttribute('aria-selected')).toBe('true')
  expect(signalsTab.getAttribute('aria-selected')).toBe('false')
  expect(screen.getByRole('tabpanel').getAttribute('aria-labelledby')).toBe('updown-tab-manual')

  // Default tab shows manual trading tools and hides unproven signal note and experimental panels.
  expect(screen.queryByRole('note')).toBeNull()
  const manualOrder = within(screen.getByRole('tabpanel')).getAllByTestId('panel').map(el => el.textContent)
  expect(manualOrder).toEqual(['TradeHistory', 'SecondChart', 'PriceChart', 'ContractSetup', 'PositionTracker'])

  // Switching to Experimental Signals shows the unproven note, SignalBanner, and experimental panels,
  // while keeping the manual panel mounted (hidden + inert) and unmounting heavy charts.
  fireEvent.click(signalsTab)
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
  const signalsOrder = within(signalsPanel).getAllByTestId('panel').map(el => el.textContent)
  expect(signalsOrder).toEqual(['SignalBanner', 'TimeframeGrid', 'SignalPanel', 'UpDipPanel'])

  const scorecardToggle = screen.getByRole('button', { name: 'Scorecard & perp paper book' })
  expect(scorecardToggle.getAttribute('aria-expanded')).toBe('false')
  expect(screen.queryByText('ScorecardPanel')).toBeNull()
  fireEvent.click(scorecardToggle)
  expect(scorecardToggle.getAttribute('aria-expanded')).toBe('true')
  await screen.findByText('ScorecardPanel')

  // Keyboard navigation switches back to Manual Trading without leaking tick/indicator listeners.
  const tickCountOnSignals = socket.tickListeners.size
  fireEvent.keyDown(signalsTab, { key: 'ArrowLeft' })
  expect(manualTab.getAttribute('aria-selected')).toBe('true')
  const tickCountOnManual = socket.tickListeners.size
  fireEvent.keyDown(manualTab, { key: 'ArrowRight' })
  expect(signalsTab.getAttribute('aria-selected')).toBe('true')
  expect(socket.tickListeners.size).toBe(tickCountOnSignals - 1) // ScorecardPanel starts collapsed on remount
  fireEvent.keyDown(signalsTab, { key: 'ArrowLeft' })
  expect(socket.tickListeners.size).toBe(tickCountOnManual)

  const analysisLink = screen.getByRole('link', { name: /Analysis/ })
  expect(analysisLink.getAttribute('href')).toBe('/updown/analysis')
  expect(screen.getByText('Analysis').className).not.toContain('sr-only')
})

it('announces only new fills, including successive same-action fills, with audio disabled', async () => {
  let resolveStatus
  mockApi([
    'GET /api/updown/config',
    'GET /api/updown/status',
    'GET /api/updown/up-dip',
  ], async url => url === '/api/updown/status'
    ? new Promise(resolve => { resolveStatus = resolve })
    : Response.json({}))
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
  await screen.findByRole('link', { name: 'Analysis' })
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
  await screen.findByRole('link', { name: 'Analysis' })
  fireEvent.click(screen.getByRole('button', { name: /enable audio/i }))
  for (const [action, timestamp] of [['OPEN', 100], ['CLOSE', 200], ['CLOSE', 200]]) {
    socket.signal = { type: action === 'CLOSE' ? 'SELL' : 'BUY', action, filled: true, timestamp }
    rerender(dashboard())
  }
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
  await screen.findByRole('link', { name: 'Analysis' })
  fireEvent.click(screen.getByRole('button', { name: /enable audio/i }))
  socket.signal = { type: 'BUY', action: 'OPEN', filled: true, timestamp: 500 }
  expect(() => rerender(dashboard())).not.toThrow()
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
  await screen.findByRole('link', { name: 'Analysis' })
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
  ], (url) => (url === '/api/updown/status'
    ? new Promise((resolve) => { answer = resolve })
    : Promise.resolve(Response.json({}))))
  render(<BrowserRouter><UpDownDashboard /></BrowserRouter>)
  expect(screen.getByText('Loading UpDown dashboard...')).toBeTruthy()
  expect(screen.queryByText('PriceChart')).toBeNull()
  answer(Response.json({ running: true, priceSource: null, stateSource: 'coinbase', pauseReason: 'setting-unreadable' }))
  await screen.findByRole('link', { name: 'Analysis' })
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
    await screen.findByRole('link', { name: 'Analysis' })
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
  await screen.findByRole('link', { name: 'Analysis' })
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
  await screen.findByRole('link', { name: 'Analysis' })
  expect(screen.getByText('BTC $90,000.00 · Crypto.com index')).toBeTruthy()
  expect(screen.getByText('Coinbase -$5.60')).toBeTruthy()
  expect(screen.getByText('PriceChart').getAttribute('data-source')).toBe('cryptocom')
  unmountRendered()

  // A stale other venue shows no gap; a higher one is signed plus.
  socket.tick = { ...socket.tick, priceSource: 'coinbase', overlay: { source: 'cryptocom', price: 90_010, at: now - 120_000 } }
  render(<BrowserRouter><UpDownDashboard /></BrowserRouter>)
  await screen.findByRole('link', { name: 'Analysis' })
  expect(screen.getByText('BTC $90,000.00 · Coinbase')).toBeTruthy()
  expect(screen.queryByText(/Crypto\.com index [+−]/)).toBeNull()
  unmountRendered()
  socket.tick = { ...socket.tick, overlay: { source: 'cryptocom', price: 90_010, at: now } }
  render(<BrowserRouter><UpDownDashboard /></BrowserRouter>)
  await screen.findByRole('link', { name: 'Analysis' })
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
