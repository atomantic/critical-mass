import React from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { BrowserRouter } from '../src/lib/router'
import { ToastProvider } from '../src/components/ui/Toast'
import UpDownDashboard from '../src/components/updown/Dashboard.jsx'
import { mockApi, scorecardRoute } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'

const socket = vi.hoisted(() => ({
  signal: null,
  tick: null,
  indicators: null,
  tickListeners: new Set(),
  indicatorListeners: new Set(),
}))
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

// Keep ContractSetup and PositionTracker real; mock only heavy charts and non-form panels.
const panel = vi.hoisted(() => (name) => ({ default: () => <div data-testid="panel">{name}</div> }))
vi.mock('../src/components/updown/PriceChart', () => panel('PriceChart'))
vi.mock('../src/components/updown/SecondChart', () => panel('SecondChart'))
vi.mock('../src/components/updown/TradeHistory', () => panel('TradeHistory'))
vi.mock('../src/components/updown/SignalBanner', () => panel('SignalBanner'))
vi.mock('../src/components/updown/TimeframeGrid', () => panel('TimeframeGrid'))
vi.mock('../src/components/updown/SignalPanel', () => panel('SignalPanel'))
vi.mock('../src/components/updown/UpDipPanel', () => panel('UpDipPanel'))
vi.mock('../src/components/updown/ScorecardPanel', () => panel('ScorecardPanel'))

let realtime
beforeEach(() => {
  window.history.replaceState(null, '', '/updown')
  realtime = fakeRealtime({ shared: true, startConnected: true })
})

afterEach(() => {
  window.history.replaceState(null, '', '/updown')
  socket.signal = null
  socket.tick = null
  socket.indicators = null
  socket.tickListeners.clear()
  socket.indicatorListeners.clear()
  vi.restoreAllMocks()
})

function renderDashboard() {
  return render(
    <ToastProvider>
      <BrowserRouter>
        <UpDownDashboard />
      </BrowserRouter>
    </ToastProvider>,
  )
}

it('preserves unsaved ContractSetup and PositionTracker drafts across tab switches while hiding and marking the inactive manual panel inert', async () => {
  mockApi([
    'GET /api/updown/config',
    'GET /api/updown/status',
    'GET /api/updown/up-dip',
    'GET /api/updown/providers',
  ], async url => {
    if (url === '/api/updown/status') {
      return Response.json({
        running: false,
        priceSource: 'coinbase',
        contract: { target: 95000, stop: 94500, range: 500, direction: 'up' },
        position: null,
      })
    }
    if (url === '/api/updown/providers') return Response.json({ providers: [] })
    return Response.json({})
  })

  const { container } = renderDashboard()
  const targetInput = await screen.findByLabelText('Target Price ($)')
  const entryInput = screen.getByLabelText('Entry Price ($)')
  const contractsInput = screen.getByLabelText('Contracts (0.01 BTC each)')

  fireEvent.change(targetInput, { target: { value: '123456' } })
  fireEvent.change(entryInput, { target: { value: '98765' } })
  fireEvent.change(contractsInput, { target: { value: '2' } })
  expect(targetInput.value).toBe('123456')
  expect(entryInput.value).toBe('98765')
  expect(contractsInput.value).toBe('2')

  // Switch to Experimental Signals: manual panel stays mounted (hidden + inert) while heavy charts unmount.
  fireEvent.click(screen.getByRole('tab', { name: /Experimental Signals/ }))
  expect(window.location.search).toBe('?tab=signals')
  const manualPanel = container.querySelector('#updown-tab-panel-manual')
  expect(manualPanel.hidden).toBe(true)
  expect(manualPanel.hasAttribute('inert')).toBe(true)
  expect(screen.queryByText('PriceChart')).toBeNull()
  expect(screen.queryByText('SecondChart')).toBeNull()

  // Switch back to Manual Trading: unsaved drafts in both forms survive intact.
  fireEvent.click(screen.getByRole('tab', { name: 'Manual Trading' }))
  expect(window.location.search).toBe('')
  expect(manualPanel.hidden).toBe(false)
  expect(manualPanel.hasAttribute('inert')).toBe(false)
  expect(screen.getByLabelText('Target Price ($)').value).toBe('123456')
  expect(screen.getByLabelText('Entry Price ($)').value).toBe('98765')
  expect(screen.getByLabelText('Contracts (0.01 BTC each)').value).toBe('2')
  expect(within(screen.getByLabelText('Target Price ($)').closest('.bg-gray-800')).getByRole('button', { name: 'Discard' })).toBeTruthy()
  expect(within(screen.getByLabelText('Entry Price ($)').closest('.bg-gray-800')).getByRole('button', { name: 'Discard' })).toBeTruthy()
})

it('preserves unsaved Manual Trading drafts when switching to Analysis and changing range without triggering unsaved-changes blockers', async () => {
  mockApi([
    'GET /api/updown/config',
    'GET /api/updown/status',
    'GET /api/updown/up-dip',
    'GET /api/updown/providers',
    scorecardRoute(7),
    scorecardRoute(30),
  ], async url => {
    if (url === '/api/updown/status') {
      return Response.json({
        running: false,
        priceSource: 'coinbase',
        contract: { target: 95000, stop: 94500, range: 500, direction: 'up' },
        position: null,
      })
    }
    if (url === '/api/updown/providers') return Response.json({ providers: [] })
    if (url.startsWith('/api/updown/scorecard-analysis')) return Response.json({ summary: null })
    return Response.json({})
  })

  const { container } = renderDashboard()
  const targetInput = await screen.findByLabelText('Target Price ($)')
  fireEvent.change(targetInput, { target: { value: '125000' } })
  expect(targetInput.value).toBe('125000')

  // Switch to Analysis tab: no unsaved-changes dialog appears and manual panel stays mounted (hidden + inert).
  fireEvent.click(screen.getByRole('tab', { name: 'Analysis' }))
  expect(window.location.search).toBe('?tab=analysis')
  expect(screen.queryByRole('dialog')).toBeNull()
  const manualPanel = container.querySelector('#updown-tab-panel-manual')
  expect(manualPanel.hidden).toBe(true)
  expect(manualPanel.hasAttribute('inert')).toBe(true)

  // Change lookback range to 30d: still no unsaved-changes dialog.
  const btn30d = await screen.findByRole('button', { name: '30d' })
  fireEvent.click(btn30d)
  expect(window.location.search).toBe('?tab=analysis&range=30d')
  expect(screen.queryByRole('dialog')).toBeNull()

  // Return to Manual Trading: unsaved form field is intact.
  fireEvent.click(screen.getByRole('tab', { name: 'Manual Trading' }))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(manualPanel.hidden).toBe(false)
  expect(manualPanel.hasAttribute('inert')).toBe(false)
  expect(screen.getByLabelText('Target Price ($)').value).toBe('125000')
})

it('preserves ContractSetup in-flight save guard and confirmed revision state across tab switches', async () => {
  const pendingSave = Promise.withResolvers()
  let statusPayload = {
    running: false,
    priceSource: 'coinbase',
    contract: { version: 1, target: 95000, stop: 94500, range: 500, direction: 'up' },
    position: null,
  }
  const putCalls = []
  mockApi([
    'GET /api/updown/config',
    'GET /api/updown/status',
    'GET /api/updown/up-dip',
    'GET /api/updown/providers',
    'PUT /api/updown/contract',
  ], async (url, options) => {
    if (url === '/api/updown/contract' && options?.method === 'PUT') {
      putCalls.push(JSON.parse(options.body))
      return pendingSave.promise
    }
    if (url === '/api/updown/status') return Response.json(structuredClone(statusPayload))
    if (url === '/api/updown/providers') return Response.json({ providers: [] })
    return Response.json({})
  })

  renderDashboard()
  const targetInput = await screen.findByLabelText('Target Price ($)')
  const contractCard = targetInput.closest('.bg-gray-800')
  fireEvent.change(targetInput, { target: { value: '123456' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save Contract' }))

  expect(putCalls).toHaveLength(1)
  expect(putCalls[0].target).toBe(123456)
  const saveButton = screen.getByRole('button', { name: 'Save Contract' })
  expect(saveButton.getAttribute('aria-disabled')).toBe('true')
  expect(saveButton.getAttribute('aria-busy')).toBe('true')
  expect(within(contractCard).getByRole('button', { name: 'Discard' }).disabled).toBe(true)

  // Switch away and back while PUT /api/updown/contract is still in flight.
  fireEvent.click(screen.getByRole('tab', { name: /Experimental Signals/ }))
  fireEvent.click(screen.getByRole('tab', { name: 'Manual Trading' }))

  const savingButton = screen.getByRole('button', { name: 'Save Contract' })
  expect(savingButton.getAttribute('aria-disabled')).toBe('true')
  expect(savingButton.getAttribute('aria-busy')).toBe('true')
  expect(within(contractCard).getByRole('button', { name: 'Discard' }).disabled).toBe(true)
  fireEvent.click(savingButton)
  expect(putCalls).toHaveLength(1)

  // Resolve save with revision 2, then deliver a stale revision 1 status snapshot.
  pendingSave.resolve(Response.json({
    ok: true,
    contract: { version: 2, target: 123456, stop: 94500, range: 500, direction: 'up' },
  }))
  await waitFor(() => expect(screen.getByRole('button', { name: 'Saved' })).toBeTruthy())

  act(() => realtime.emit('updown:changed', { field: 'contract' }))
  await act(async () => {})
  expect(screen.getByLabelText('Target Price ($)').value).toBe('123456')
})

it('preserves PositionTracker in-flight save guard across tab switches', async () => {
  const pendingPositionSave = Promise.withResolvers()
  const putCalls = []
  mockApi([
    'GET /api/updown/config',
    'GET /api/updown/status',
    'GET /api/updown/up-dip',
    'GET /api/updown/providers',
    'PUT /api/updown/position',
  ], async (url, options) => {
    if (url === '/api/updown/position' && options?.method === 'PUT') {
      putCalls.push(JSON.parse(options.body))
      return pendingPositionSave.promise
    }
    if (url === '/api/updown/status') {
      return Response.json({
        running: false,
        priceSource: 'coinbase',
        contract: { target: 95000, stop: 94500, range: 500, direction: 'up' },
        position: { entryPrice: 97000, contracts: 1, direction: 'up' },
      })
    }
    if (url === '/api/updown/providers') return Response.json({ providers: [] })
    return Response.json({})
  })

  renderDashboard()
  const entryInput = await screen.findByLabelText('Entry Price ($)')
  const positionCard = entryInput.closest('.bg-gray-800')
  // The tracker fills itself from the saved position in an effect after the field appears;
  // wait for that before editing so the late fill cannot overwrite the typed value.
  await waitFor(() => expect(entryInput.value).toBe('97000'))
  fireEvent.change(entryInput, { target: { value: '99100' } })
  fireEvent.click(within(positionCard).getByRole('button', { name: 'Save' }))

  expect(putCalls).toHaveLength(1)
  expect(putCalls[0].entryPrice).toBe(99100)
  const saveBtn = within(positionCard).getByRole('button', { name: 'Save' })
  expect(saveBtn.getAttribute('aria-disabled')).toBe('true')
  expect(saveBtn.getAttribute('aria-busy')).toBe('true')
  expect(within(positionCard).getByRole('button', { name: 'Discard' }).disabled).toBe(true)
  expect(within(positionCard).getByRole('button', { name: 'Clear tracker' }).disabled).toBe(true)

  // Switch away and back while PUT /api/updown/position is still in flight.
  fireEvent.click(screen.getByRole('tab', { name: /Experimental Signals/ }))
  fireEvent.click(screen.getByRole('tab', { name: 'Manual Trading' }))

  const savingButton = within(positionCard).getByRole('button', { name: 'Save' })
  expect(savingButton.getAttribute('aria-disabled')).toBe('true')
  expect(savingButton.getAttribute('aria-busy')).toBe('true')
  expect(within(positionCard).getByRole('button', { name: 'Discard' }).disabled).toBe(true)
  expect(within(positionCard).getByRole('button', { name: 'Clear tracker' }).disabled).toBe(true)
  fireEvent.click(savingButton)
  expect(putCalls).toHaveLength(1)

  pendingPositionSave.resolve(Response.json({ ok: true }))
  await waitFor(() => expect(within(positionCard).getByText('Position tracker saved.')).toBeTruthy())
})
