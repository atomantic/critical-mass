import React from 'react'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within, cleanup as unmountRendered } from '@testing-library/react'
import App from '../src/App'
import { BrowserRouter } from '../src/lib/router'
import { mockApi } from './fixtures/vitestApi'
import { getRealtimeClient } from '../src/lib/realtime'
import { fakeRealtime } from './fixtures/fakeRealtime'

// The Simple DCA banner has its own tests (legacy-dca-notice.test.jsx).
vi.mock('../src/components/LegacyDcaBanner', () => ({ default: () => null }))


// Keep App, router, fund selector and ConfigEditor real. Socket traffic is the
// only mocked UI boundary: all HTTP below is synthetic and never leaves jsdom.
vi.mock('../src/hooks/useTradeEvents', () => ({ useTradeEvents: () => {} }))
vi.mock('../src/hooks/useRealtimeConnection', () => ({ useRealtimeConnection: () => true }))

// The shell's status updates arrive as `regime:state` socket events; tests
// drive them through this fake client.
let socket
beforeEach(() => { socket = fakeRealtime({ shared: true, startConnected: true }) })
const listenerCount = event => getRealtimeClient().listeners(event).length

const response = (data, ok = true) => Response.json(data, { status: ok ? 200 : 500 })
const config = (baseSizeUsdc, dryRun = false) => ({ productId: 'BTC-USDC', dryRun, regime: { enabled: true, baseSizeUsdc } })
const status = (isRunning, isDryRun = false, lifecycle = 'active') => ({ status: { isRunning, isDryRun, lifecycle: { lifecycle } } })
let read

// The first fund switch, running-status render and failed-load render in this
// file pay one-time costs (module init, first render) that the first tests
// absorb; under CPU load they exceed findBy*'s 1s budget. Run one throwaway
// pass through each path before any test so those costs land outside it.
beforeAll(async () => {
  await import('../src/components/ConfigEditor')
  const warmupSocket = fakeRealtime({ shared: true, startConnected: true, manualCleanup: true })
  window.history.replaceState({}, '', '/coinbase/BTC-USDC/config')
  const warmupApi = mockApi([
    'GET /api/coinbase/regime/status?pair=BTC-USDC',
    'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC',
    'GET /api/coinbase/config?pair=BTC-USDC',
    'GET /api/exchanges',
    'GET /api/gemini/regime/status?pair=BTC-USDC',
    'GET /api/gemini/config?pair=BTC-USDC',
    'GET /api/presets/aggressiveness',
    'GET /api/sentinel/status',
  ], (url, options) => {
    if (options?.method && options.method !== 'GET') return Promise.resolve(response({}))
    if (url === '/api/exchanges') return Promise.resolve(response({ exchanges: ['coinbase', 'gemini'].map(name => ({
      name, pair: 'BTC-USDC', productId: 'BTC-USDC',
    })) }))
    if (url.includes('/gemini/')) return Promise.resolve(response({}, false))
    if (url.includes('/regime/status')) return Promise.resolve(response(status(true, true)))
    if (url.includes('/regime/manual-trades')) return Promise.resolve(response({ success: true, trades: [] }))
    return Promise.resolve(response(config(111, true)))
  }, { manualCleanup: true })
  try {
    render(<BrowserRouter><App /></BrowserRouter>)
    await screen.findByDisplayValue('111')
    await screen.findByRole('button', { name: 'Stop', exact: true })
    await switchFund('gemini')
    // Also warm the failed-load render path (Retry actions) the failure tests hit.
    await screen.findByRole('button', { name: 'Retry configuration' })
    await screen.findByRole('button', { name: 'Retry connection' })
    warmupApi.assertComplete()
  } finally {
    unmountRendered()
    warmupSocket.close()
  }
})

let replyToApi
beforeEach(() => {
  window.history.replaceState({}, '', '/coinbase/BTC-USDC/config')
  read = vi.fn(url => {
    if (url.includes('/config?')) return response(config(111, true))
    if (url.includes('/regime/status')) return response(status(true, true))
    if (url.includes('/regime/manual-trades')) return response({ success: true, trades: [] })
    return response({})
  })
  replyToApi = vi.fn((url, options) => {
      if (options?.method && options.method !== 'GET') return Promise.resolve(response({}))
      if (url === '/api/exchanges') return Promise.resolve(response({ exchanges: [
        ...['coinbase', 'gemini'].map(name => ({
          name, pair: 'BTC-USDC', productId: 'BTC-USDC',
        })),
        { name: 'coinbase', productId: 'ETH-USDC' },
      ] }))
      return Promise.resolve(read(url, options))
    })
  mockApi([
    'GET /api/coinbase/regime/status?pair=BTC-USDC',
    'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC',
    'GET /api/coinbase/regime/config?pair=BTC-USDC',
    'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
    'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
    'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
    'GET /api/coinbase/regime/status?pair=ETH-USDC',
    'GET /api/coinbase/regime/manual-trades?pair=ETH-USDC',
    'GET /api/coinbase/config?pair=BTC-USDC',
    'GET /api/coinbase/config?pair=ETH-USDC',
    // Legacy state is read only for a stopped fund (see the stopped-fund test below).
    'GET /api/coinbase/state?pair=BTC-USDC',
    'GET /api/exchanges',
    'GET /api/gemini/regime/status?pair=BTC-USDC',
    'GET /api/gemini/regime/manual-trades?pair=BTC-USDC',
    'GET /api/gemini/regime/config?pair=BTC-USDC',
    'GET /api/gemini/regime/fills/cycles?pair=BTC-USDC',
    'GET /api/gemini/regime/chart-data?pair=BTC-USDC',
    'GET /api/gemini/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
    'GET /api/gemini/config?pair=BTC-USDC',
    'GET /api/presets/aggressiveness',
    'GET /api/sentinel/status',
    'POST /api/coinbase/regime/close?pair=BTC-USDC',
    'POST /api/coinbase/regime/dry-run/reset?pair=BTC-USDC',
    'POST /api/coinbase/regime/reopen?pair=BTC-USDC',
    'POST /api/coinbase/regime/start?pair=BTC-USDC',
    'POST /api/coinbase/regime/stop?pair=BTC-USDC',
    'POST /api/gemini/regime/stop?pair=BTC-USDC',
    'PUT /api/gemini/config?pair=BTC-USDC',
    'PUT /api/coinbase/config?pair=BTC-USDC',
    'DELETE /api/coinbase/funds/BTC-USDC',
  ], replyToApi)
})
afterEach(() => { vi.clearAllMocks() })

const mount = () => render(<BrowserRouter><App /></BrowserRouter>)
const selectorTrigger = () => document.querySelector('.exchange-selector > button')
async function switchFund(exchange) {
  fireEvent.click(selectorTrigger())
  fireEvent.click(screen.getByRole('button', { name: new RegExp(`${exchange} BTC-USDC`) }))
  await waitFor(() => expect(window.location.pathname).toBe(`/${exchange}/BTC-USDC/config`))
}
const saveButton = () => screen.getByRole('button', { name: 'Save Configuration' })
function expectUnknownStatus() {
  for (const label of ['Running', 'Stopped', 'Dry-Run', 'Draining', 'Closed']) {
    expect(screen.queryAllByText(label, { exact: true }).filter(node => !node.closest('.exchange-selector'))).toHaveLength(0)
  }
  for (const label of ['Start', 'Stop', 'Close Fund', 'Reopen', 'Remove fund', 'Reset']) expect(screen.queryByRole('button', { name: label, exact: true })).toBeNull()
}

it('never renders or writes A config while B loads, then saves only B values without comparing A engine mode', async () => {
  const configB = Promise.withResolvers(), statusB = Promise.withResolvers()
  mount()
  await screen.findByDisplayValue('111')
  expect(await screen.findByRole('button', { name: 'Stop', exact: true })).toBeTruthy()
  read.mockImplementation(url => {
    if (url.includes('/gemini/config?')) return configB.promise
    if (url.includes('/gemini/regime/status')) return statusB.promise
    return response({})
  })
  await switchFund('gemini')
  expect(screen.queryByDisplayValue('111')).toBeNull()
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(screen.queryByRole('switch')).toBeNull()
  expect(saveButton().disabled).toBe(true)
  expect(screen.getByText('Loading configuration...')).toBeTruthy()
  expectUnknownStatus()
  fireEvent.click(saveButton())
  expect(fetch.mock.calls.some(([, options]) => options?.method && options.method !== 'GET')).toBe(false)

  await act(async () => configB.resolve(response(config(222))))
  const input = await screen.findByLabelText('Base Size (USDC)')
  expect(input.value).toBe('222')
  expect(screen.queryByRole('button', { name: 'Save Configuration' })).toBeNull()
  expectUnknownStatus()
  fireEvent.change(input, { target: { value: '333' } })
  fireEvent.click(saveButton())
  await waitFor(() => expect(fetch.mock.calls.some(([, options]) => options?.method === 'PUT')).toBe(true))
  const [url, options] = fetch.mock.calls.find(([, options]) => options?.method === 'PUT')
  expect(url).toBe('/api/gemini/config?pair=BTC-USDC')
  // Save sends only the edit made on B's draft (#1395).
  expect(JSON.parse(options.body)).toEqual({ regime: { baseSizeUsdc: 333 } })
  await act(async () => statusB.resolve(response(status(false, false, 'closed'))))
  expect(await screen.findByRole('button', { name: 'Reopen', exact: true })).toBeTruthy()
})

it('keeps an unsaved fund draft when tab navigation is cancelled and leaves when confirmed', async () => {
  mount()
  const input = await screen.findByLabelText('Base Size (USDC)')
  fireEvent.change(input, { target: { value: '123' } })
  const logs = screen.getByRole('link', { name: 'Logs' })
  fireEvent.click(logs)
  expect(await screen.findByRole('dialog', { name: 'Discard Unsaved Changes?' })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Keep Editing' }))
  expect(input.value).toBe('123')
  expect(window.location.pathname).toMatch(/\/config$/)
  fireEvent.click(logs)
  fireEvent.click(screen.getByRole('button', { name: 'Discard Changes' }))
  expect(window.location.pathname).toMatch(/\/logs$/)
})

it('returns focus to the mobile link when the operator keeps an unsaved draft', async () => {
  mount()
  const input = await screen.findByLabelText('Base Size (USDC)')
  fireEvent.change(input, { target: { value: '123' } })
  fireEvent.click(screen.getByRole('button', { name: 'Toggle menu' }))
  const mobile = screen.getAllByRole('navigation', { name: 'Sections' }).at(-1)
  const link = within(mobile).getByRole('link', { name: 'Backups' })
  link.focus()
  fireEvent.click(link)
  fireEvent.click(screen.getByRole('button', { name: 'Keep Editing' }))
  expect(link.isConnected).toBe(true)
  expect(document.activeElement).toBe(link)
  expect(input.value).toBe('123')
})

it('keeps fund-view navigation reachable beside the populated running dry-run controls', async () => {
  read.mockImplementation(url => {
    if (url.includes('/config?')) return response(config(111, true))
    if (url.includes('/regime/status')) return response(status(true, true, 'active'))
    return response({})
  })
  mount()
  const tabs = await screen.findByRole('navigation', { name: 'Fund views' })
  // Status is read once the fund list has named the fund, after the tabs render.
  await screen.findByText('Dry-Run')
  for (const label of ['Dashboard', 'Transactions', 'Config', 'API Keys', 'Logs', 'Backups']) {
    expect(within(tabs).getByRole('link', { name: label })).toBeTruthy()
  }
  // There are no Charts or Cost Basis tabs: both live on the Dashboard.
  expect(screen.queryByRole('link', { name: 'Charts' })).toBeNull()
  expect(screen.queryByRole('link', { name: 'Cost Basis' })).toBeNull()
  expect(screen.getByText('Dry-Run')).toBeTruthy()
  expect(within(tabs).queryByText('Running')).toBeNull()
  expect(within(tabs).queryByText('Live')).toBeNull()
  for (const label of ['Reset', 'Close Fund', 'Stop']) {
    expect(screen.getByRole('button', { name: label, exact: true })).toBeTruthy()
  }
  expect(tabs.querySelectorAll('a')).toHaveLength(6)

  for (const [label, route] of [['Config', 'config'], ['Logs', 'logs']]) {
    fireEvent.click(screen.getByRole('link', { name: label }))
    await waitFor(() => expect(window.location.pathname).toBe(`/coinbase/BTC-USDC/${route}`))
    expect(screen.getByRole('navigation', { name: 'Fund views' })).toBeTruthy()
  }
})

for (const failure of ['http', 'network']) it(`shows B ${failure} failures with independent Retry actions and no prior configuration/status`, async () => {
  mount()
  await screen.findByDisplayValue('111')
  await screen.findByRole('button', { name: 'Stop', exact: true })
  read.mockImplementation(url => {
    if (url.includes('/gemini/')) return failure === 'http' ? response({}, false) : Promise.reject(new Error('offline'))
    return response({})
  })
  await switchFund('gemini')
  await screen.findByRole('button', { name: 'Retry configuration' })
  await screen.findByRole('button', { name: 'Retry connection' })
  expect(screen.getByText(/Failed to load configuration/)).toBeTruthy()
  expect(screen.queryByDisplayValue('111')).toBeNull()
  expect(saveButton().disabled).toBe(true)
  expectUnknownStatus()

  const configB = Promise.withResolvers(), statusB = Promise.withResolvers()
  read.mockImplementation(url => url.includes('/config?') ? configB.promise : statusB.promise)
  fireEvent.click(screen.getByRole('button', { name: 'Retry configuration' }))
  fireEvent.click(screen.getByRole('button', { name: 'Retry connection' }))
  // Both retry buttons stay in place, busy, while their reads run.
  expect(screen.getAllByRole('button', { name: 'Retrying...' })).toHaveLength(2)
  expect(saveButton().disabled).toBe(true)
  await act(async () => configB.resolve(response(config(222))))
  expect((await screen.findByLabelText('Base Size (USDC)')).value).toBe('222')
  expectUnknownStatus()
  await act(async () => statusB.resolve(response(status(false))))
  expect(await screen.findByRole('button', { name: 'Start', exact: true })).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Retry connection' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Retry configuration' })).toBeNull()
})

it('rejects late A JSON responses after navigating A → B → A, even when fetch ignores abort', async () => {
  const oldConfig = Promise.withResolvers(), oldStatus = Promise.withResolvers()
  let configReads = 0, statusReads = 0
  read.mockImplementation(url => {
    if (url.includes('/coinbase/config?')) return ++configReads === 1
      ? Response.json(oldConfig.promise) : response(config(333))
    if (url.includes('/coinbase/regime/status')) return ++statusReads === 1
      ? Response.json(oldStatus.promise) : response(status(false))
    if (url.includes('/gemini/config?')) return response(config(222))
    if (url.includes('/gemini/regime/status')) return response(status(false))
    return response({})
  })
  mount()
  await screen.findByText('Loading configuration...')
  await switchFund('gemini')
  await screen.findByDisplayValue('222')
  await switchFund('coinbase')
  await screen.findByDisplayValue('333')
  expect(await screen.findByRole('button', { name: 'Start', exact: true })).toBeTruthy()
  await act(async () => {
    oldConfig.resolve(config(111, true))
    oldStatus.resolve(status(true, true, 'draining'))
  })
  expect(screen.queryByDisplayValue('111')).toBeNull()
  expect(screen.getByDisplayValue('333')).toBeTruthy()
  expect(screen.queryByText('Dry-Run', { exact: true })).toBeNull()
  expect(screen.queryByText('Draining', { exact: true })).toBeNull()
  expect(screen.getByRole('button', { name: 'Start', exact: true })).toBeTruthy()
})

it('refreshes clean configuration on a matching push and preserves a dirty baseline', async () => {
  mount()
  await screen.findByDisplayValue('111')
  vi.useFakeTimers()
  try {
    const endpoint = '/api/coinbase/config?pair=BTC-USDC'
    const configReads = () => fetch.mock.calls.filter(([url]) => url === endpoint).length
    const originalRead = read.getMockImplementation()
    let deployed = 500
    let pendingConfig
    const configWithCap = cap => ({ ...config(111, true), regime: { baseSizeUsdc: 111, maxUsdcDeployed: cap } })
    read.mockImplementation(url => url === endpoint
      ? pendingConfig?.promise ?? response(configWithCap(deployed))
      : originalRead(url))
    const push = pair => act(async () => {
      socket.emit('regime:changed', { exchange: 'coinbase', pair })
      await vi.advanceTimersByTimeAsync(5000)
    })

    await push('ETH-USDC')
    expect(configReads()).toBe(1)
    await push('BTC-USDC')
    expect(configReads()).toBe(2)
    const cap = screen.getByLabelText('Max Deployed (USDC)')
    expect(cap.value).toBe('500')

    pendingConfig = Promise.withResolvers()
    await push('BTC-USDC')
    expect(configReads()).toBe(3)

    const baseSize = screen.getByLabelText('Base Size (USDC)')
    fireEvent.change(baseSize, { target: { value: '222' } })
    fireEvent.blur(baseSize)
    await act(async () => pendingConfig.resolve(response(configWithCap(600))))
    pendingConfig = null
    deployed = 700
    await push('BTC-USDC')
    expect(configReads()).toBe(3)
    expect(cap.value).toBe('500')
    expect(baseSize.value).toBe('222')

    fireEvent.click(screen.getByRole('button', { name: 'Discard' }))
    expect(cap.value).toBe('600')
    await push('BTC-USDC')
    expect(configReads()).toBe(4)
    expect(cap.value).toBe('700')
  } finally {
    vi.useRealTimers()
  }
})

for (const lifecycle of ['draining', 'closed']) it(`clears the previous fund's ${lifecycle} badge and lifecycle actions while B status is pending`, async () => {
  read.mockImplementation(url => url.includes('/config?')
    ? response(config(111, true))
    : response(status(lifecycle === 'draining', true, lifecycle)))
  mount()
  await screen.findByDisplayValue('111')
  await screen.findByText(lifecycle === 'closed' ? 'Closed' : 'Draining', { exact: true })
  const pending = Promise.withResolvers()
  read.mockImplementation(url => url.includes('/config?') ? response(config(222)) : pending.promise)
  await switchFund('gemini')
  await screen.findByDisplayValue('222')
  expectUnknownStatus()
})

it('keeps known status on a failed reconnect read for the same fund and recovers through Retry', async () => {
  mount()
  await screen.findByDisplayValue('111')
  await screen.findByRole('button', { name: 'Stop', exact: true })
  read.mockImplementation(url => url.includes('/regime/status') ? response({}, false) : response({}))
  await act(async () => socket.reconnect())
  await screen.findByRole('button', { name: 'Retry connection' })
  expect(screen.getByRole('button', { name: 'Stop', exact: true })).toBeTruthy()
  expect(within(selectorTrigger()).getByText('Dry-Run')).toBeTruthy()
  read.mockImplementation(() => response(status(false)))
  fireEvent.click(screen.getByRole('button', { name: 'Retry connection' }))
  await screen.findByRole('button', { name: 'Start', exact: true })
})

it('updates the selector and header immediately after Stop and Start responses', async () => {
  const request = replyToApi.getMockImplementation()
  replyToApi.mockImplementation((url, options) => url.includes('/regime/start') && options?.method === 'POST'
    ? Promise.resolve(response({ success: true, ...status(true, true) }))
    : request(url, options))
  read.mockImplementation(url => url.includes('/regime/status')
    ? response(status(true))
    : response(config(111)))
  mount()
  const stop = await screen.findByRole('button', { name: 'Stop', exact: true })
  expect(within(selectorTrigger()).getByText('Running')).toBeTruthy()

  fireEvent.click(stop)
  const start = await screen.findByRole('button', { name: 'Start', exact: true })
  expect(within(selectorTrigger()).getByText('Off')).toBeTruthy()
  fireEvent.click(selectorTrigger())
  expect(screen.getByRole('button', { name: /coinbase BTC-USDC Off/ })).toBeTruthy()
  fireEvent.keyDown(document, { key: 'Escape' })

  const followup = Promise.withResolvers()
  read.mockReturnValue(followup.promise)
  fireEvent.click(start)
  await screen.findByRole('button', { name: 'Stop', exact: true })
  expect(screen.getByText('Dry-Run', { exact: true })).toBeTruthy()
  expect(within(selectorTrigger()).getByText('Dry-Run')).toBeTruthy()
  fireEvent.click(selectorTrigger())
  expect(screen.getByRole('button', { name: /coinbase BTC-USDC Dry-Run/ })).toBeTruthy()
  expect(fetch.mock.calls.filter(([url]) => url === '/api/exchanges')).toHaveLength(1)
  await act(async () => followup.resolve(response(status(true, true))))
})

it.each([
  ['start', false, 'active', 'Start', null, true, 'active', 'Dry-Run'],
  ['stop', true, 'active', 'Stop', null, false, 'active', 'Off'],
  ['close', true, 'active', 'Close Fund', 'Close Fund', true, 'draining', 'Draining'],
  ['reopen', false, 'closed', 'Reopen', null, false, 'active', 'Off'],
  ['reopen', true, 'draining', 'Reactivate', null, true, 'active', 'Dry-Run'],
  ['dry-run/reset', true, 'active', 'Reset', 'Reset Dry-Run', true, 'active', 'Dry-Run'],
])('posts %s while running=%s lifecycle=%s once when submitted twice before the first response', async (
  endpoint, running, lifecycle, control, confirmation, nextRunning, nextLifecycle, badge,
) => {
  const request = replyToApi.getMockImplementation()
  const mutation = Promise.withResolvers()
  const postUrl = `/api/coinbase/regime/${endpoint}?pair=BTC-USDC`
  replyToApi.mockImplementation((url, options) => url === postUrl && options?.method === 'POST'
    ? mutation.promise
    : request(url, options))
  read.mockImplementation(url => url.includes('/regime/status')
    ? response(status(running, true, lifecycle))
    : response(config(111, true)))

  mount()
  const button = await screen.findByRole('button', { name: control, exact: true })
  let submit = () => fireEvent.click(button)
  if (confirmation) {
    fireEvent.click(button)
    const dialog = screen.getByRole('dialog')
    const confirm = within(dialog).getByRole('button', { name: confirmation, exact: true })
    submit = () => fireEvent.click(confirm)
    if (endpoint === 'close') {
      const reason = within(dialog).getByLabelText('Reason (optional)')
      submit = () => fireEvent.keyDown(reason, { key: 'Enter' })
    }
  }

  act(() => {
    submit()
    submit()
  })
  expect(fetch.mock.calls.filter(([url, options]) => url === postUrl && options?.method === 'POST')).toHaveLength(1)

  read.mockImplementation(url => url.includes('/regime/status')
    ? response(status(nextRunning, true, nextLifecycle))
    : response(config(111, true)))
  await act(async () => mutation.resolve(response({ success: true, ...status(nextRunning, true, nextLifecycle) })))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(within(selectorTrigger()).getByText(badge, { exact: true })).toBeTruthy()
  expect(screen.queryByText(/Failed to (start|stop|close|reopen|reactivate|reset)/)).toBeNull()
})

it.each([
  [true, 'active', 'Close Fund'],
  [true, 'draining', 'Stop'],
  [false, 'active', 'Start'],
])('hides Remove fund when running=%s and lifecycle=%s', async (running, lifecycle, control) => {
  read.mockImplementation(url => url.includes('/regime/status')
    ? response(status(running, true, lifecycle))
    : response(config(111, true)))
  mount()
  await screen.findByRole('button', { name: control, exact: true })
  expect(screen.queryByRole('button', { name: 'Remove fund', exact: true })).toBeNull()
})

it('confirms removal once, refreshes the list, and goes to Overview even with an unsaved draft', async () => {
  const request = replyToApi.getMockImplementation()
  const mutation = Promise.withResolvers()
  const refresh = Promise.withResolvers()
  const note = 'On-disk state at data/coinbase/BTC-USDC/ was not deleted.'
  let removed = false
  replyToApi.mockImplementation((url, options) => {
    if (url === '/api/coinbase/funds/BTC-USDC' && options.method === 'DELETE') return mutation.promise
    if (url === '/api/exchanges' && removed) return refresh.promise
    return request(url, options)
  })
  read.mockImplementation(url => {
    if (url.includes('/regime/status')) return response(url.includes('/coinbase/') ? status(false, true, 'closed') : status(true))
    if (url === '/api/gemini/state?pair=BTC-USDC') return response({ pendingOrders: [] })
    return response(config(111, true))
  })

  window.history.replaceState({}, '', '/coinbase/btc-usdc/config')
  mount()
  const input = await screen.findByLabelText('Base Size (USDC)')
  fireEvent.change(input, { target: { value: '123' } })
  const trigger = await screen.findByRole('button', { name: 'Remove fund', exact: true })
  fireEvent.click(trigger)
  const dialog = screen.getByRole('dialog', { name: /Remove\s*coinbase\/BTC-USDC\s*\?/ })
  expect(dialog.textContent).toMatch(/trading history and backups are kept intact/)
  expect(dialog.textContent).toMatch(/move or archive its saved data on the gateway host first/)
  expect(dialog.textContent).not.toContain('data/coinbase/BTC-USDC/')
  fireEvent.click(within(dialog).getByRole('button', { name: 'Technical details' }))
  expect(dialog.textContent).toContain('data/coinbase/BTC-USDC/')
  expect(dialog.textContent).not.toMatch(/data directory|Restart the exchange engine|administrator/i)
  const confirm = within(dialog).getByRole('button', { name: 'Remove fund', exact: true })
  act(() => {
    fireEvent.click(confirm)
    fireEvent.click(confirm)
  })
  expect(fetch.mock.calls.filter(([, options]) => options?.method === 'DELETE')).toHaveLength(1)
  expect(within(dialog).getByRole('button', { name: 'Removing…' }).getAttribute('aria-disabled')).toBe('true')

  removed = true
  await act(async () => mutation.resolve(response({ success: true, note })))
  expect(window.location.pathname).toBe('/')
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.getByText(note)).toBeTruthy()
  expect(fetch.mock.calls.filter(([url]) => url === '/api/exchanges')).toHaveLength(2)
  const remaining = { name: 'gemini', pair: 'BTC-USDC', productId: 'BTC-USDC' }
  await act(async () => refresh.resolve(response({ exchanges: [remaining] })))
  // Wait for the loaded card. The loading placeholder's link is replaced
  // when the remaining fund's status arrives.
  const remainingLink = await screen.findByRole('link', { name: /gemini.*BTC-USDC.*Running/i })
  expect(screen.queryByRole('link', { name: /coinbase.*BTC-USDC/i })).toBeNull()
  fireEvent.click(remainingLink)
  await waitFor(() => expect(window.location.pathname).toBe('/gemini/BTC-USDC'))
  fireEvent.click(selectorTrigger())
  expect(screen.queryByRole('button', { name: /coinbase BTC-USDC/ })).toBeNull()
  expect(screen.getByRole('button', { name: /gemini BTC-USDC/ })).toBeTruthy()
})

it('shows the last-fund refusal inside the confirmation and keeps the configured fund', async () => {
  const error = 'Cannot remove the last remaining fund on coinbase'
  const request = replyToApi.getMockImplementation()
  replyToApi.mockImplementation((url, options) => url === '/api/coinbase/funds/BTC-USDC'
    ? Promise.resolve(Response.json({ success: false, error }, { status: 409 }))
    : request(url, options))
  read.mockImplementation(url => url.includes('/regime/status')
    ? response(status(false, false, 'closed'))
    : response(config(111)))

  mount()
  fireEvent.click(await screen.findByRole('button', { name: 'Remove fund', exact: true }))
  const dialog = screen.getByRole('dialog')
  fireEvent.click(within(dialog).getByRole('button', { name: 'Remove fund', exact: true }))
  expect((await within(dialog).findByRole('alert')).textContent).toBe(error)
  expect(window.location.pathname).toBe('/coinbase/BTC-USDC/config')
  expect(fetch.mock.calls.filter(([url]) => url === '/api/exchanges')).toHaveLength(1)
  fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
  expect(within(selectorTrigger()).getByText('Closed')).toBeTruthy()
})

it('allows the same action on another fund while the previous request is still pending', async () => {
  const request = replyToApi.getMockImplementation()
  const stops = { coinbase: Promise.withResolvers(), gemini: Promise.withResolvers() }
  replyToApi.mockImplementation((url, options) => {
    const exchange = url.match(/^\/api\/(coinbase|gemini)\/regime\/stop\?/)?.[1]
    return exchange && options?.method === 'POST' ? stops[exchange].promise : request(url, options)
  })
  mount()
  fireEvent.click(await screen.findByRole('button', { name: 'Stop', exact: true }))
  await switchFund('gemini')
  fireEvent.click(await screen.findByRole('button', { name: 'Stop', exact: true }))

  const stopRequests = () => fetch.mock.calls.filter(([url, options]) => url.includes('/regime/stop?') && options?.method === 'POST')
  expect(stopRequests().map(([url]) => url)).toEqual([
    '/api/coinbase/regime/stop?pair=BTC-USDC',
    '/api/gemini/regime/stop?pair=BTC-USDC',
  ])
  await act(async () => stops.coinbase.resolve(response({ error: 'Coinbase stop failed' }, false)))
  expect(screen.queryByText('Failed to stop regime engine')).toBeNull()
  const pendingStop = screen.getByRole('button', { name: 'Stop', exact: true })
  expect(pendingStop.getAttribute('aria-disabled')).toBe('true')
  expect(pendingStop.getAttribute('aria-busy')).toBe('true')
  await act(async () => stops.gemini.resolve(response({ success: true })))
  expect(screen.getByRole('button', { name: 'Start', exact: true })).toBeTruthy()
})

it.each([
  ['close', true, 'active', 'Close Fund', 'Close Fund', 'Failed to close fund'],
  ['dry-run/reset', true, 'active', 'Reset', 'Reset Dry-Run', 'Failed to reset dry-run state'],
])('shows a failed %s once inside its open dialog and keeps the dialog open', async (
  endpoint, running, lifecycle, control, confirmation, toastTitle,
) => {
  const request = replyToApi.getMockImplementation()
  const postUrl = `/api/coinbase/regime/${endpoint}?pair=BTC-USDC`
  replyToApi.mockImplementation((url, options) => url === postUrl && options?.method === 'POST'
    ? Promise.resolve(response({ error: 'Exchange refused' }, false))
    : request(url, options))
  read.mockImplementation(url => url.includes('/regime/status')
    ? response(status(running, true, lifecycle))
    : response(config(111, true)))

  mount()
  fireEvent.click(await screen.findByRole('button', { name: control, exact: true }))
  const dialog = screen.getByRole('dialog')
  fireEvent.click(within(dialog).getByRole('button', { name: confirmation, exact: true }))

  const alert = await within(dialog).findByRole('alert')
  expect(alert.textContent).toMatch(/Exchange refused/)
  // One alert in the dialog, and no toast repeating it beneath the modal.
  expect(within(dialog).getAllByRole('alert')).toEqual([alert])
  expect(screen.getAllByText(/Exchange refused/)).toEqual([alert])
  expect(screen.getByRole('dialog')).toBe(dialog)
  expect(within(dialog).getByRole('button', { name: confirmation, exact: true }).disabled).toBe(false)
  expect(screen.queryByText(toastTitle)).toBeNull()

  fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
  expect(screen.queryByRole('dialog')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: control, exact: true }))
  expect(within(screen.getByRole('dialog')).queryByRole('alert')).toBeNull()
})

it.each([
  ['start', false, 'Start', 'Failed to start regime engine'],
  ['stop', true, 'Stop', 'Failed to stop regime engine'],
  ['reopen', false, 'Reopen', 'Failed to reopen fund', 'closed'],
])('toasts a failed %s', async (endpoint, running, control, toastTitle, lifecycle) => {
  const request = replyToApi.getMockImplementation()
  const postUrl = `/api/coinbase/regime/${endpoint}?pair=BTC-USDC`
  replyToApi.mockImplementation((url, options) => url === postUrl && options?.method === 'POST'
    ? Promise.resolve(response({ error: 'Engine refused' }, false))
    : request(url, options))
  read.mockImplementation(url => url.includes('/regime/status')
    ? response(status(running, true, lifecycle))
    : response(config(111, true)))

  mount()
  fireEvent.click(await screen.findByRole('button', { name: control, exact: true }))
  expect(await screen.findByText(toastTitle)).toBeTruthy()
  expect(screen.getByRole('button', { name: control, exact: true }).disabled).toBe(false)
})

it('changing fund closes the open dialog and clears the pending action', async () => {
  const request = replyToApi.getMockImplementation()
  const close = Promise.withResolvers()
  replyToApi.mockImplementation((url, options) => url === '/api/coinbase/regime/close?pair=BTC-USDC' && options?.method === 'POST'
    ? close.promise
    : request(url, options))

  mount()
  fireEvent.click(await screen.findByRole('button', { name: 'Close Fund', exact: true }))
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Close Fund', exact: true }))
  expect(within(screen.getByRole('dialog')).getByRole('button', { name: 'Closing...' }).getAttribute('aria-disabled')).toBe('true')

  await switchFund('gemini')
  expect(screen.queryByRole('dialog')).toBeNull()
  expect((await screen.findByRole('button', { name: 'Close Fund', exact: true })).disabled).toBe(false)

  await act(async () => close.resolve(response({ error: 'Coinbase close failed' }, false)))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.queryByText(/Coinbase close failed/)).toBeNull()
  expect(screen.queryByText('Failed to close fund')).toBeNull()
  expect(screen.getByRole('button', { name: 'Close Fund', exact: true }).disabled).toBe(false)
})

it('shows Closed in the selector and header when starting an already-drained fund', async () => {
  const request = replyToApi.getMockImplementation()
  replyToApi.mockImplementation((url, options) => url.includes('/regime/start') && options?.method === 'POST'
    ? Promise.resolve(response({ success: true, autoClosed: true }))
    : request(url, options))
  read.mockImplementation(url => url.includes('/regime/status')
    ? response(status(false, false, 'draining'))
    : response(config(111)))
  mount()
  const start = await screen.findByRole('button', { name: 'Start', exact: true })
  read.mockReturnValue(response({}, false))
  fireEvent.click(start)
  await screen.findByRole('button', { name: 'Reopen', exact: true })
  expect(screen.getByText('Closed', { exact: true })).toBeTruthy()
  expect(screen.getByText('Fund closed automatically')).toBeTruthy()
  expect(within(selectorTrigger()).getByText('Closed')).toBeTruthy()
  expect(screen.queryByText('Running', { exact: true })).toBeNull()
  fireEvent.click(selectorTrigger())
  expect(screen.getByRole('button', { name: /coinbase BTC-USDC Closed/ })).toBeTruthy()
  expect(fetch.mock.calls.filter(([url]) => url === '/api/exchanges')).toHaveLength(1)
})

it.each([
  ['start', 'Start', false, true, 'active', { expectedDryRun: true }, status(true, false), 'Stop'],
  ['stop', 'Stop', true, false, 'active', { expectedDryRun: false }, status(false), 'Start'],
  ['reopen', 'Reactivate', true, true, 'draining', { expectedLifecycle: 'draining', expectedDryRun: true }, status(false, true, 'closed'), 'Reopen'],
  ['reopen', 'Reopen', false, false, 'closed', { expectedLifecycle: 'closed', expectedDryRun: false }, status(false), 'Start'],
])('sends what %s shows with %s and re-reads the fund after a 409', async (
  endpoint, control, running, dryRun, lifecycle, body, serverStatus, nextControl,
) => {
  const request = replyToApi.getMockImplementation()
  const postUrl = `/api/coinbase/regime/${endpoint}?pair=BTC-USDC`
  replyToApi.mockImplementation((url, options) => url === postUrl && options?.method === 'POST'
    ? Promise.resolve(Response.json({ success: false, error: 'Precondition refused' }, { status: 409 }))
    : request(url, options))
  let current = status(running, dryRun, lifecycle)
  read.mockImplementation(url => url.includes('/regime/status') ? response(current) : response(config(111, dryRun)))
  mount()
  const button = await screen.findByRole('button', { name: control, exact: true })
  const listReads = () => fetch.mock.calls.filter(([url]) => url === '/api/exchanges').length
  expect(listReads()).toBe(1)

  current = serverStatus
  fireEvent.click(button)
  expect(await screen.findByText(/Precondition refused/)).toBeTruthy()
  await screen.findByRole('button', { name: nextControl, exact: true })
  expect(listReads()).toBe(2)
  const [, options] = fetch.mock.calls.find(([url, options]) => url === postUrl && options?.method === 'POST')
  expect(JSON.parse(options.body)).toEqual(body)
})

it.each([
  ['succeeds', true],
  ['fails', false],
])('locks Dry Run on the Config tab while a Start that %s is in flight', async (_label, succeeds) => {
  const request = replyToApi.getMockImplementation()
  const start = Promise.withResolvers()
  replyToApi.mockImplementation((url, options) => url.includes('/regime/start') && options?.method === 'POST'
    ? start.promise
    : request(url, options))
  read.mockImplementation(url => url.includes('/regime/status')
    ? response(status(false))
    : response(config(111)))
  mount()
  const dryRun = () => screen.getByRole('switch', { name: 'Dry Run' })
  const startingHint = () => screen.queryByText('Wait for the fund to finish starting before changing Dry Run.')
  await screen.findByRole('switch', { name: 'Dry Run' })
  fireEvent.click(await screen.findByRole('button', { name: 'Start', exact: true }))

  expect(dryRun().disabled).toBe(true)
  expect(startingHint()).toBeTruthy()
  fireEvent.click(dryRun())
  expect(fetch.mock.calls.some(([, options]) => options?.method === 'PUT')).toBe(false)

  // The pending start belongs to this fund only.
  if (!succeeds) {
    await switchFund('gemini')
    await waitFor(() => expect(dryRun().disabled).toBe(false))
    expect(startingHint()).toBeNull()
  }

  // Hold the follow-up status read, so the Start response alone keeps the lock.
  const followup = Promise.withResolvers()
  if (succeeds) read.mockReturnValue(followup.promise)
  const unlocks = new MutationObserver(() => {})
  unlocks.observe(dryRun(), { attributeFilter: ['disabled'] })
  await act(async () => start.resolve(succeeds
    ? response({ success: true, ...status(true) })
    : response({ error: 'Start failed' }, false)))
  expect(startingHint()).toBeNull()
  // A started fund stays locked, now as a running one.
  expect(dryRun().disabled).toBe(succeeds)
  expect(Boolean(screen.queryByText('Stop the fund to change Dry Run.'))).toBe(succeeds)
  if (succeeds) {
    // It never unlocked between the pending Start and the running status.
    expect(unlocks.takeRecords()).toHaveLength(0)
    await act(async () => followup.resolve(response(status(true))))
    expect(dryRun().disabled).toBe(true)
  }
  unlocks.disconnect()
})

it('starts with the mode just saved on the Config tab', async () => {
  let dryRun = true
  const request = replyToApi.getMockImplementation()
  replyToApi.mockImplementation((url, options) => {
    if (options?.method !== 'PUT') return request(url, options)
    dryRun = false
    return Promise.resolve(response({ success: true, config: config(111, false) }))
  })
  read.mockImplementation(url => url.includes('/regime/status')
    ? response(status(false, dryRun))
    : response(config(111, dryRun)))
  mount()
  await screen.findByRole('button', { name: 'Start', exact: true })
  const reads = () => fetch.mock.calls.filter(([url]) => url.includes('/regime/status')).length
  const before = reads()
  fireEvent.click(await screen.findByRole('switch', { name: 'Dry Run' }))
  await waitFor(() => expect(reads()).toBeGreaterThan(before))
  await act(async () => {})
  fireEvent.click(screen.getByRole('button', { name: 'Start', exact: true }))

  const post = () => fetch.mock.calls.find(([url, options]) => url.includes('/regime/start') && options?.method === 'POST')
  await waitFor(() => expect(post()).toBeTruthy())
  expect(JSON.parse(post()[1].body)).toEqual({ expectedDryRun: false })
})

const overviewFunds = ['coinbase', 'gemini'].map(name => ({
  name, pair: 'BTC-USDC',
  regimeRunning: true, dryRun: false, lifecycle: 'active',
}))
const overviewFundLink = (name) => screen.getByRole('link', { name: new RegExp(`${name} */ *BTC-USDC`, 'i') })
const overviewFundCard = (name) => within(overviewFundLink(name).closest('.bg-gray-800'))
const overviewReads = () => fetch.mock.calls.filter(([url]) => url === '/api/exchanges' || url.includes('/regime/status'))

it.each(['omitted', 'explicit'])('supersedes only the affected Overview read when engineDown is %s in the list', async (listShape) => {
  window.history.replaceState({}, '', '/')
  const coinbase = Promise.withResolvers()
  const gemini = Promise.withResolvers()
  const funds = listShape === 'explicit' ? overviewFunds.map(fund => ({ ...fund, engineDown: false })) : overviewFunds
  replyToApi.mockImplementation(async (url) => {
    if (url === '/api/exchanges') return response({ exchanges: funds })
    if (url.includes('/coinbase/regime/status')) return coinbase.promise
    if (url.includes('/gemini/regime/status')) return gemini.promise
    return response({})
  })
  mount()
  await screen.findByRole('heading', { name: 'Funds' })
  await waitFor(() => expect(overviewReads()).toHaveLength(3))
  const [, ...initialReads] = overviewReads()

  const push = (lifecycle, engineDown) => act(async () => socket.emit('regime:state', {
    exchange: 'coinbase', pair: 'BTC-USDC', isRunning: !engineDown, lifecycle, engineDown,
  }))
  await push('active', false)
  await push('draining', false)
  await push('draining', true)
  expect(overviewReads()).toHaveLength(3)
  expect(initialReads.map(([, { signal }]) => signal.aborted)).toEqual([true, false])
  expect(overviewFundCard('coinbase').getByText('Unreachable')).toBeTruthy()

  await act(async () => {
    coinbase.resolve(Response.json({}, { status: 503 }))
    gemini.resolve(response(status(true)))
  })
  expect(overviewFundCard('gemini').getByText('Running')).toBeTruthy()
  expect(overviewFundCard('coinbase').getByText('Showing last known data (stale)')).toBeTruthy()
  expect(screen.queryByText('Status probe failed')).toBeNull()
  expect(overviewReads()).toHaveLength(3)

  // The selector is mounted on fund pages, and uses the state carried over
  // from the Overview route by the app's fund controller.
  fireEvent.click(overviewFundLink('gemini'))
  fireEvent.click(selectorTrigger())
  expect(screen.getByRole('button', { name: /coinbase BTC-USDC Unreachable/ })).toBeTruthy()
})

it('refreshes the exchange list and starts fresh Overview status reads on Retry with unchanged membership', async () => {
  window.history.replaceState({}, '', '/')
  const retryList = Promise.withResolvers()
  const oldGemini = Promise.withResolvers()
  let listReads = 0
  let geminiReads = 0
  let coinbaseReads = 0
  replyToApi.mockImplementation(async (url) => {
    if (url === '/api/exchanges') return ++listReads === 1 ? response({ exchanges: overviewFunds }) : retryList.promise
    if (url.includes('/coinbase/regime/status')) {
      return ++coinbaseReads === 1 ? Response.json({}, { status: 503 }) : response(status(false))
    }
    if (url.includes('/gemini/regime/status')) {
      return ++geminiReads === 1 ? oldGemini.promise : response(status(true))
    }
    return response({})
  })
  mount()
  await screen.findByText('Status unavailable')
  const oldGeminiSignal = overviewReads().find(([url]) => url.includes('/gemini/regime/status'))[1].signal
  fireEvent.click(overviewFundCard('coinbase').getByRole('button', { name: 'Retry' }))
  expect(listReads).toBe(2)
  expect(overviewReads()).toHaveLength(4)
  expect(oldGeminiSignal.aborted).toBe(false)

  await act(async () => retryList.resolve(response({ exchanges: [...overviewFunds].reverse() })))
  expect(overviewFundCard('coinbase').getAllByText('Stopped').length).toBeGreaterThan(0)
  expect(overviewFundCard('gemini').getByText('Running')).toBeTruthy()
  expect(oldGeminiSignal.aborted).toBe(true)
  await act(async () => oldGemini.resolve(response(status(false))))
  expect(overviewFundCard('gemini').getByText('Running')).toBeTruthy()
  expect(overviewReads()).toHaveLength(6)
})

it('keeps unselected and productId-only funds current as the gateway broadcasts state', async () => {
  mount()
  await screen.findByRole('button', { name: 'Stop', exact: true })
  await act(async () => socket.emit('regime:state', {
    exchange: 'GEMINI', pair: 'btc-usdc', isRunning: false, lifecycle: 'draining',
  }))
  fireEvent.click(selectorTrigger())
  expect(screen.getByRole('button', { name: /gemini BTC-USDC Draining/ })).toBeTruthy()
  for (const [state, label] of [
    [{ isRunning: true, lifecycle: 'active' }, 'Running'],
    [{ isRunning: true, lifecycle: 'draining', engineDown: true }, 'Unreachable'],
    [{ isRunning: false, lifecycle: 'closed' }, 'Closed'],
    [{ isRunning: false, lifecycle: 'active' }, 'Off'],
  ]) {
    await act(async () => socket.emit('regime:state', { exchange: 'COINBASE', pair: 'eth-usdc', ...state }))
    expect(screen.getByRole('button', { name: new RegExp(`coinbase ETH-USDC ${label}`) })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Stop', exact: true })).toBeTruthy()
    expect(within(selectorTrigger()).getByText('Dry-Run')).toBeTruthy()
  }
  expect(fetch.mock.calls.filter(([url]) => url === '/api/exchanges')).toHaveLength(1)

  const statusRead = Promise.withResolvers()
  read.mockImplementation(url => url.includes('/regime/status') ? statusRead.promise : response({}))
  fireEvent.click(screen.getByRole('button', { name: /coinbase ETH-USDC Off/ }))
  expect(window.location.pathname).toBe('/coinbase/ETH-USDC/config')
  expect(within(selectorTrigger()).getByText('Off')).toBeTruthy()
  await act(async () => statusRead.resolve(response(status(false))))
})

it('applies broadcast state received before the initial exchange list arrives', async () => {
  const list = Promise.withResolvers()
  const request = replyToApi.getMockImplementation()
  replyToApi.mockImplementation((url, options) => url === '/api/exchanges' ? list.promise : request(url, options))
  mount()
  await act(async () => socket.emit('regime:state', {
    exchange: 'gemini', pair: 'BTC-USDC', isRunning: false, lifecycle: 'closed',
  }))
  await act(async () => list.resolve(response({ exchanges: ['coinbase', 'gemini'].map(name => ({
    name, pair: 'BTC-USDC', regimeRunning: true, lifecycle: 'active',
  })) })))
  await screen.findByRole('button', { name: 'Stop', exact: true })
  fireEvent.click(selectorTrigger())
  expect(screen.getByRole('button', { name: /gemini BTC-USDC Closed/ })).toBeTruthy()
})

it('follows pushed regime:state events for the current fund without polling status', async () => {
  const intervals = vi.spyOn(globalThis, 'setInterval')
  try {
    mount()
    await screen.findByDisplayValue('111')
    await screen.findByRole('button', { name: 'Stop', exact: true })
    const statusReads = () => read.mock.calls.filter(([url]) => url.includes('/regime/status')).length
    const before = statusReads()
    expect(intervals.mock.calls.some(([, delay]) => delay === 5000)).toBe(false)
    await act(async () => socket.emit('regime:state', { exchange: 'gemini', pair: 'BTC-USDC', isRunning: false, isDryRun: false, lifecycle: 'active' }))
    expect(screen.getByRole('button', { name: 'Stop', exact: true })).toBeTruthy()
    await act(async () => socket.emit('regime:state', { exchange: 'coinbase', pair: 'BTC-USDC', isRunning: false, isDryRun: false, lifecycle: 'draining' }))
    await screen.findByRole('button', { name: 'Start', exact: true })
    await screen.findByText('Draining', { exact: true })
    expect(within(selectorTrigger()).getByText('Draining')).toBeTruthy()
    expect(statusReads()).toBe(before)
  } finally {
    intervals.mockRestore()
  }
})

it('hides fund controls while the engine is unreachable and restores them on recovery', async () => {
  mount()
  await screen.findByRole('button', { name: 'Stop', exact: true })
  await act(async () => socket.emit('regime:state', {
    exchange: 'coinbase', pair: 'BTC-USDC', isRunning: false, isDryRun: false,
    lifecycle: 'active', engineDown: true,
  }))
  await screen.findByText('Coinbase engine is offline')
  expectUnknownStatus()
  read.mockImplementation(url => url.includes('/regime/status')
    ? response({ ...status(false), engineDown: true })
    : response(config(111, true)))
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry connection' })) })
  await waitFor(() => expect(screen.getByText('Coinbase engine is offline')).toBeTruthy())
  expectUnknownStatus()
  await act(async () => socket.emit('regime:state', {
    exchange: 'coinbase', pair: 'BTC-USDC', isRunning: false, isDryRun: false, lifecycle: 'active',
  }))
  await screen.findByRole('button', { name: 'Start', exact: true })
  expect(screen.queryByText('Coinbase engine is offline')).toBeNull()
  expect(within(selectorTrigger()).getByText('Off')).toBeTruthy()
})

it('treats an offline status payload as unreachable on the initial read', async () => {
  read.mockImplementation(url => url.includes('/regime/status')
    ? response({ status: { isRunning: false, engineDown: true } })
    : response(config(111, true)))
  mount()
  await screen.findByText('Coinbase engine is offline')
  expect(within(selectorTrigger()).getByText('Unreachable')).toBeTruthy()
  expectUnknownStatus()
})

it('reconciles on tab focus, defers hidden reconnects until visible, and detaches its listeners on unmount', async () => {
  const page = mount()
  await screen.findByDisplayValue('111')
  await screen.findByRole('button', { name: 'Stop', exact: true })
  // The header state hook and the config refresh each listen.
  expect(listenerCount('regime:state')).toBe(2)
  const exchangeReads = () => fetch.mock.calls.filter(([url]) => url === '/api/exchanges').length
  const statusReads = () => fetch.mock.calls.filter(([url]) => url.includes('/regime/status')).length
  const beforeExchanges = exchangeReads()
  const beforeStatus = statusReads()

  read.mockImplementation(url => url.includes('/regime/status') ? response(status(false)) : response(config(111, true)))
  const visibilityState = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  visibilityState.mockReturnValue('visible')
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  // Returning to visible reconciles the fund list and status even when the socket stayed connected.
  await screen.findByRole('button', { name: 'Start', exact: true })
  expect(exchangeReads()).toBe(beforeExchanges + 1)
  expect(statusReads()).toBe(beforeStatus + 1)

  // A reconnect while hidden defers reconciliation until the tab becomes visible again.
  read.mockImplementation(url => url.includes('/regime/status') ? response(status(true, true)) : response(config(111, true)))
  visibilityState.mockReturnValue('hidden')
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  await act(async () => {
    socket.reconnect()
    socket.reconnect()
  })
  expect(exchangeReads()).toBe(beforeExchanges + 1)
  expect(statusReads()).toBe(beforeStatus + 1)

  visibilityState.mockReturnValue('visible')
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  await screen.findByRole('button', { name: 'Stop', exact: true })
  expect(exchangeReads()).toBe(beforeExchanges + 2)
  expect(statusReads()).toBe(beforeStatus + 2)

  visibilityState.mockRestore()
  page.unmount()
  expect(listenerCount('regime:state')).toBe(0)
  expect(listenerCount('connect')).toBe(0)
  expect(listenerCount('disconnect')).toBe(0)
})

it('removes a fund deleted in another tab from the selector on healthy connected tab focus', async () => {
  let serverFunds = [
    { name: 'coinbase', pair: 'BTC-USDC', productId: 'BTC-USDC' },
    { name: 'gemini', pair: 'BTC-USDC', productId: 'BTC-USDC' },
  ]
  const request = replyToApi.getMockImplementation()
  replyToApi.mockImplementation((url, options) => url === '/api/exchanges'
    ? Promise.resolve(response({ exchanges: serverFunds }))
    : request(url, options))

  mount()
  await screen.findByDisplayValue('111')
  await screen.findByRole('button', { name: 'Stop', exact: true })

  fireEvent.click(selectorTrigger())
  expect(screen.getByRole('button', { name: /gemini BTC-USDC/ })).toBeTruthy()
  fireEvent.keyDown(document, { key: 'Escape' })

  // Simulate Gemini BTC-USDC being removed in another tab while this tab stays connected.
  serverFunds = [{ name: 'coinbase', pair: 'BTC-USDC', productId: 'BTC-USDC' }]
  const visibilityState = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
  try {
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    visibilityState.mockReturnValue('visible')
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  } finally {
    visibilityState.mockRestore()
  }

  fireEvent.click(selectorTrigger())
  await waitFor(() => expect(screen.queryByRole('button', { name: /gemini BTC-USDC/ })).toBeNull())
  expect(screen.getByRole('button', { name: /coinbase BTC-USDC/ })).toBeTruthy()
  expect(fetch.mock.calls.filter(([url]) => url === '/api/exchanges')).toHaveLength(2)
})

it('re-reads the fund list after a reconnect so an unselected fund recovers from a missed event (#3175)', async () => {
  let geminiRunning = true
  const request = replyToApi.getMockImplementation()
  replyToApi.mockImplementation((url, options) => url === '/api/exchanges'
    ? Promise.resolve(response({ exchanges: ['coinbase', 'gemini'].map(name => ({
      name, pair: 'BTC-USDC', productId: 'BTC-USDC', lifecycle: 'active', regimeRunning: name === 'gemini' && geminiRunning,
    })) }))
    : request(url, options))
  mount()
  await screen.findByRole('button', { name: 'Stop', exact: true })
  fireEvent.click(selectorTrigger())
  expect(screen.getByRole('button', { name: /gemini BTC-USDC Running/ })).toBeTruthy()
  geminiRunning = false
  await act(async () => socket.reconnect())
  expect(screen.getByRole('button', { name: /gemini BTC-USDC Off/ })).toBeTruthy()
  // The selected fund keeps the badge of its own status read.
  expect(within(selectorTrigger()).getByText('Dry-Run')).toBeTruthy()
  expect(fetch.mock.calls.filter(([url]) => url === '/api/exchanges')).toHaveLength(2)
})

it('makes no legacy state read on mount for a running fund', async () => {
  window.history.replaceState({}, '', '/coinbase/BTC-USDC')
  mount()
  await screen.findByRole('button', { name: 'Stop', exact: true })
  expect(read.mock.calls.map(([url]) => url).filter(url => url.startsWith('/api/coinbase/state?'))).toEqual([])
})

it('reads legacy state for a stopped fund once its status arrives', async () => {
  window.history.replaceState({}, '', '/coinbase/BTC-USDC')
  read.mockImplementation(url => {
    if (url.includes('/coinbase/regime/status')) return response(status(false, true, 'closed'))
    if (url.includes('/config?')) return response(config(111, true))
    return response({})
  })
  mount()
  await screen.findByRole('button', { name: 'Reopen', exact: true })
  await waitFor(() => expect(read.mock.calls.map(([url]) => url)).toContain('/api/coinbase/state?pair=BTC-USDC'))
})
