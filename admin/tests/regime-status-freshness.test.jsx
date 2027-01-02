// Regime dashboard status freshness (#1388): a stopped emit replaces the running
// snapshot, the newest snapshot wins across socket/HTTP, and silence is flagged.
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import App from '../src/App'
import RegimeDashboard from '../src/components/RegimeDashboard'
import TransactionsRegime from '../src/components/TransactionsRegime'
import useRegimeDashboardData from '../src/components/regime/useRegimeDashboardData'
import useRegimeDashboardActions from '../src/components/regime/useRegimeDashboardActions'
import { mergeRegimeStatus, toUnreachableStatus, createFundStatusOwner } from '../src/utils/regimeStatusSnapshot.mjs'
import { STATUS_STALE_MS, useFundStatus } from '../src/hooks/useFundStatus'
import { BrowserRouter } from '../src/lib/router'
import { jsonReply, mockApi } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'

let socket
const emitStatus = status => act(() => {
  socket.emit('regime:status', { exchange: 'coinbase', pair: 'BTC-USDC', status })
})

const addToast = vi.hoisted(() => vi.fn())
vi.mock('../src/components/sentinel/AlertBanner', () => ({ default: () => null }))
vi.mock('../src/components/LegacyDcaBanner', () => ({ default: () => null }))
vi.mock('../src/components/charts/RegimePriceChart', () => ({ default: () => <div>Price chart</div> }))
vi.mock('../src/components/charts/VolatilityChart', () => ({ default: () => <div>Volatility chart</div> }))
vi.mock('../src/components/charts/RegimeTimeline', () => ({ default: () => <div>Regime timeline</div> }))
vi.mock('../src/components/celestial/CelestialVisualization', () => ({ default: () => <div>Celestial visualization</div> }))

function runningStatus(lastPrice = 60000) {
  return {
    isRunning: true, entryMode: 'ladder', lifecycle: { lifecycle: 'active' },
    market: { lastPrice, atr1m: 123, atr5m: 234, vwap: 59900, vwapDistance: 0.5, realizedVol: 1, volBaseline: 0.5 },
    position: { cycleBuys: 1, totalAsset: 0.1, totalCostBasis: 5000, avgCostBasis: 50000, ladderActive: true },
    regime: { mode: 'HARVEST', since: Date.now() }, health: { mode: 'ACTIVE' },
    risk: { currentDrawdownPercent: 2, isDrawdownPaused: true },
    ladder: { active: true, pendingOrders: 1, committedUsdc: 250 },
    pendingOrders: [],
    tpOptimizer: { enabled: true, currentConfig: { tpMinPercent: 1, tpMaxPercent: 2, holdbackRatio: 0.5 } },
    sizeOptimizer: { enabled: true, currentConfig: {} },
    fillTimeStats: { count: 5, avgMs: 1200, p50Ms: 1000, p90Ms: 2000, minMs: 500, maxMs: 2500, staleRate: 5 },
  }
}

// Shape of src/regime/regime-status.js buildStoppedRegimeStatus (market service while stopped).
function stoppedStatus(lastPrice = 60100, extra = {}) {
  return {
    isRunning: false, health: { mode: 'STOPPED' },
    position: { cycleBuys: 1, totalAsset: 0.1, totalCostBasis: 5000, avgCostBasis: 50000 },
    market: { lastPrice }, regime: { mode: 'HARVEST' }, pendingOrders: [], apy: {},
    lifecycle: { lifecycle: 'active' }, celestial: null, placementIntents: [], isDryRun: false,
    ...extra,
  }
}

const fundProps = { exchange: 'coinbase', pair: 'BTC-USDC' }
const config = { productId: 'BTC-USDC', maxCycleBuys: 3, baseSizeUsdc: 100, kFactor: 0.6, tpMinPercent: 1, tpMaxPercent: 2, aggressiveness: 'conservative' }
let httpStatus
let statusResponse
let mutationResponse

const reply = (data, status = 200) => jsonReply(data, status)
const statusReads = () => fetch.mock.calls.filter(([url]) => url.includes('/regime/status')).length

// Exercise the real confirmation dialogs in jsdom.

let replyToApi
beforeEach(() => {
  socket = fakeRealtime({ shared: true, startConnected: true })
  addToast.mockClear()
  httpStatus = runningStatus()
  statusResponse = null
  mutationResponse = null
  replyToApi = vi.fn(async (url, options) => {
    if (url === '/api/exchanges') return { exchanges: [{ name: fundProps.exchange, pair: fundProps.pair }] }
    if (options?.method === 'POST' && mutationResponse) return mutationResponse()
    if (url.includes('/regime/status')) return statusResponse ? statusResponse(url, options) : { status: httpStatus }
    if (url.includes('/regime/config')) return { config }
    if (url.includes('/regime/fills')) return { detailFills: [], fillCount: 0, fillCycleGroups: [] }
    if (url.includes('/regime/preview-ladder')) return { success: true, preview: { levelCount: 1, levels: [{ price: 59000, sizeUsdc: 100, assetQty: 0.001, distancePct: 1 }], totalBudget: 100, lowerBoundPct: 10 } }
    if (url.includes('/presets/')) return { presets: {} }
    return {}
  })
  mockApi([
    'GET /api/exchanges',
    'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
    'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
    'GET /api/coinbase/regime/config?pair=BTC-USDC',
    'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
    'GET /api/coinbase/regime/fills?pair=BTC-USDC&paged=true&page=0&pageSize=100&side=all&cycle=all&sortField=timestamp&sortDir=desc&cycleOptionsPaged=true&cycleSearch=&cycleLimit=100',
    'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC',
    'GET /api/coinbase/regime/preview-ladder?pair=BTC-USDC',
    'GET /api/coinbase/regime/status?pair=BTC-USDC',
    'GET /api/coinbase/regime/status?pair=ETH-USDC',
    'GET /api/gemini/regime/status?pair=ETH-USDC',
    'GET /api/coinbase/state?pair=BTC-USDC',
    'GET /api/presets/aggressiveness',
    'POST /api/coinbase/regime/cancel-ladder?pair=BTC-USDC',
    'POST /api/coinbase/regime/rebuild-ladder?pair=BTC-USDC',
    'POST /api/coinbase/regime/reconcile-placement-intent?pair=BTC-USDC',
    'POST /api/coinbase/regime/reset-cycle?pair=BTC-USDC',
    'POST /api/coinbase/regime/rollup-all?pair=BTC-USDC',
    'POST /api/coinbase/regime/rollup-body?pair=BTC-USDC',
    'POST /api/coinbase/regime/set-body-tp?pair=BTC-USDC',
    'POST /api/coinbase/regime/clear-body-tp?pair=BTC-USDC',
  ], replyToApi)
})
afterEach(() => { vi.useRealTimers() })

// The Entry card's mode label (the help tooltip also mentions Ladder).
const entryModeLabel = () => screen.getAllByText(/^(Ladder|Single orders)$/).find(el => el.className.includes('text-xl'))?.textContent

const expectNoRunningPanels = () => {
  expect(screen.queryByRole('button', { name: 'Resume' })).toBeNull()
  expect(screen.queryByRole('heading', { name: 'TP Auto-Management' })).toBeNull()
  expect(screen.queryByRole('heading', { name: 'Size Auto-Management' })).toBeNull()
  expect(screen.queryByRole('heading', { name: 'Fill Time Stats (7d)' })).toBeNull()
  expect(entryModeLabel()).toBe('Single orders')
  expect(screen.queryByText('1 order ($250.00)')).toBeNull()
}

it('shares status with the shell and keeps live controls on a failed follow-up probe', async () => {
  httpStatus = {
    ...runningStatus(),
    pendingOrders: [
      { orderId: 'tp-low', type: 'body_tp', side: 'sell', status: 'open', price: 62000, size: 0.01 },
      { orderId: 'tp-high', type: 'body_tp', side: 'sell', status: 'open', price: 63000, size: 0.01 },
    ],
    celestial: { bodies: [
      { id: 'low', tpOrderId: 'tp-low', tpPrice: 62000, costBasis: 600, avgPrice: 60000 },
      { id: 'high', tpOrderId: 'tp-high', tpPrice: 63000, costBasis: 610, avgPrice: 61000 },
    ] },
  }
  // Discovery supplies the initial list, while both views share the status read.
  window.history.replaceState({}, '', '/coinbase/BTC-USDC')
  render(<BrowserRouter><App /></BrowserRouter>)
  await screen.findByRole('heading', { name: 'Open Orders' })
  expect(statusReads()).toBe(1)
  fireEvent.click(screen.getByRole('tab', { name: /Orders & Execution/ }))

  const expectOrderActions = () => {
    expect(screen.getByRole('button', { name: /Cancel Ladder/ }).disabled).toBe(false)
    expect(screen.getByRole('button', { name: 'Collapse All (2)' }).disabled).toBe(false)
    expect(screen.getAllByTitle('Edit TP target').length).toBeGreaterThan(0)
    expect(screen.getByTitle(/Roll up into/)).toBeTruthy()
  }
  expectOrderActions()
  expect(screen.getByRole('button', { name: 'Stop', exact: true })).toBeTruthy()

  const probeError = 'The engine status lookup timed out'
  statusResponse = async () => reply({ error: probeError }, 504)
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  const shellRetry = screen.getByRole('button', { name: 'Retry connection' })
  const alertBanner = shellRetry.closest('[role=alert]')
  expect(within(alertBanner).getByText(/Showing last known data/)).toBeTruthy()
  expect(screen.queryByText(probeError)).toBeNull()
  fireEvent.click(within(alertBanner).getByRole('button', { name: 'Show details' }))
  expect(within(alertBanner).getByText(probeError)).toBeTruthy()
  // Connectivity banner + DrawdownPausedBanner (both now expose role="alert"); only one connectivity retry banner exists.
  expect(screen.getAllByRole('button', { name: 'Retry connection' })).toHaveLength(1)
  expect(screen.getAllByRole('alert')).toHaveLength(2)
  expect(statusReads()).toBe(2)
  expect(screen.getByRole('button', { name: 'Stop', exact: true })).toBeTruthy()
  expectOrderActions()

  statusResponse = null
  httpStatus = stoppedStatus()
  fireEvent.click(shellRetry)
  await screen.findByRole('button', { name: 'Start', exact: true })
  expect(screen.queryByRole('button', { name: /Cancel Ladder/ })).toBeNull()
  expect(screen.queryByTitle('Edit TP target')).toBeNull()
  expect(screen.getByText('Engine Stopped')).toBeTruthy()

  emitStatus(runningStatus())
  expect(screen.getByRole('button', { name: 'Stop', exact: true })).toBeTruthy()
  expect(screen.queryByText('Engine Stopped')).toBeNull()
})

describe('regime status snapshot rules', () => {
  it('replaces on a stopped payload or a running-state change and merges running emits', () => {
    const running = runningStatus()
    const stopped = stoppedStatus()
    expect(mergeRegimeStatus(running, stopped)).toBe(stopped)
    expect(mergeRegimeStatus(stopped, running)).toBe(running)
    expect(mergeRegimeStatus(null, running)).toBe(running)
    expect(mergeRegimeStatus(running, { isRunning: true, market: { lastPrice: 1 } })).toEqual({ ...running, market: { lastPrice: 1 } })
  })

  it('reduces a silent snapshot to stopped-status fields flagged as an unreachable engine', () => {
    const view = toUnreachableStatus(runningStatus())
    expect(view).toMatchObject({ isRunning: false, engineDown: true, statusSilent: true, health: { mode: 'ENGINE_DOWN' }, market: { lastPrice: 60000, stale: true } })
    for (const field of ['risk', 'ladder', 'entryMode', 'tpOptimizer', 'sizeOptimizer', 'fillTimeStats']) expect(view).not.toHaveProperty(field)
  })

  it('keeps config on an unreachable view and treats a last-fill price as priced, not stale', () => {
    expect(toUnreachableStatus({ ...runningStatus(), config: { maxCycleBuys: 5 } }).config).toEqual({ maxCycleBuys: 5 })
    const owner = createFundStatusOwner({ staleMs: STATUS_STALE_MS, ...fundProps })
    owner.acceptSnapshot(stoppedStatus(70, { market: { lastPrice: 70, stale: true } }))
    expect(owner.getSnapshot()).toMatchObject({ isStale: false, priceStale: true })
    owner.dispose()
  })
})

describe('RegimeDashboard status freshness', () => {
  it('drops running-only panels when a stopped regime:status follows a running one', async () => {
    window.history.replaceState(null, '', '/')
    render(<RegimeDashboard exchange="coinbase" pair="BTC-USDC" />)
    await screen.findByRole('heading', { name: 'Position' })
    fireEvent.click(screen.getByRole('tab', { name: /Analytics & Risk/ }))
    await screen.findByRole('heading', { name: 'Risk Limits' })
    emitStatus(runningStatus())
    expect(screen.getAllByRole('button', { name: 'Resume' }).length).toBeGreaterThan(0)
    expect(screen.getByRole('heading', { name: 'TP Auto-Management' })).toBeTruthy()
    expect(entryModeLabel()).toBe('Ladder')

    emitStatus(stoppedStatus())
    expect(screen.getByText('Engine Stopped')).toBeTruthy()
    expectNoRunningPanels()
  })

  it('does not claim live market data when the stopped price comes from the last fill', async () => {
    window.history.replaceState(null, '', '/')
    render(<RegimeDashboard exchange="coinbase" pair="BTC-USDC" />)
    await screen.findByRole('heading', { name: 'Position' })
    emitStatus(stoppedStatus(60100, { market: { lastPrice: 60100, stale: true } }))
    expect(screen.getByText('Engine Stopped')).toBeTruthy()
    expect(screen.queryByText(/Live market data streaming/)).toBeNull()
    expect(screen.getByText(/Price from the last fill/)).toBeTruthy()
  })

  it('shows a newer HTTP status over an earlier socket snapshot, and a later socket emit over that', async () => {
    const { result } = renderHook(() => useRegimeDashboardData('coinbase', 'BTC-USDC', '?pair=BTC-USDC'))
    await waitFor(() => expect(result.current.loading).toBe(false))
    emitStatus(runningStatus(61000))
    expect(result.current.status.market.lastPrice).toBe(61000)

    httpStatus = stoppedStatus(62000, { engineDown: true, health: { mode: 'ENGINE_DOWN' } })
    await act(async () => { await result.current.fetchStatus() })
    expect(result.current.status).toEqual(httpStatus)

    emitStatus(runningStatus(63000))
    expect(result.current.status.market.lastPrice).toBe(63000)
    expect(result.current.status.isRunning).toBe(true)
  })

  it('keeps a socket emit that lands while an HTTP status read is in flight', async () => {
    const { result } = renderHook(() => useRegimeDashboardData('coinbase', 'BTC-USDC', '?pair=BTC-USDC'))
    await waitFor(() => expect(result.current.loading).toBe(false))
    let respond
    statusResponse = () => { const { promise, resolve } = Promise.withResolvers(); respond = resolve; return promise }
    let read
    act(() => { read = result.current.fetchStatus() })
    emitStatus(stoppedStatus(60500))
    await act(async () => {
      respond(Response.json({ status: runningStatus(60400) }))
      await read
    })
    expect(result.current.status.isRunning).toBe(false)
    expect(result.current.status.market.lastPrice).toBe(60500)
  })

  it('flags the engine unreachable after the stale window with no status, until a fresh one arrives', async () => {
    window.history.replaceState(null, '', '/')
    vi.useFakeTimers({ shouldAdvanceTime: true })
    render(<RegimeDashboard exchange="coinbase" pair="BTC-USDC" />)
    await screen.findByRole('heading', { name: 'Position' })
    expect(socket.rooms.has('regime:status:coinbase:BTC-USDC')).toBe(true)
    fireEvent.click(screen.getByRole('tab', { name: /Analytics & Risk/ }))
    await screen.findByRole('heading', { name: 'Risk Limits' })
    emitStatus(runningStatus())
    const statusReads = () => fetch.mock.calls.filter(([url]) => url.includes('/regime/status')).length
    const readsBefore = statusReads()
    // The probe hangs, as a request to a wedged gateway path would.
    statusResponse = () => new Promise(() => {})

    await act(async () => { vi.advanceTimersByTime(STATUS_STALE_MS - 1000) })
    expect(screen.queryByText('Engine Unreachable')).toBeNull()

    await act(async () => { vi.advanceTimersByTime(1000) })
    expect(screen.getByText('Engine Unreachable')).toBeTruthy()
    expect(screen.getByText(`No status update in ${STATUS_STALE_MS / 1000}s · showing last known state`)).toBeTruthy()
    expectNoRunningPanels()
    expect(statusReads()).toBe(readsBefore + 1)

    emitStatus(runningStatus())
    expect(screen.queryByText('Engine Unreachable')).toBeNull()
    expect(screen.getByRole('heading', { name: 'TP Auto-Management' })).toBeTruthy()
  })

  it('leaves a quiet stopped fund as Engine Stopped without probing', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    httpStatus = stoppedStatus()
    render(<RegimeDashboard exchange="coinbase" pair="BTC-USDC" />)
    await screen.findByText('Engine Stopped')
    const statusReads = () => fetch.mock.calls.filter(([url]) => url.includes('/regime/status')).length
    const readsBefore = statusReads()
    await act(async () => { vi.advanceTimersByTime(STATUS_STALE_MS * 2) })
    expect(screen.getByText('Engine Stopped')).toBeTruthy()
    expect(screen.queryByText('Engine Unreachable')).toBeNull()
    expect(statusReads()).toBe(readsBefore)
  })
})


function useDashboardWithActions() {
  const data = useRegimeDashboardData('coinbase', 'BTC-USDC', '?pair=BTC-USDC')
  const actions = useRegimeDashboardActions({ exchange: 'coinbase', pairQuery: '?pair=BTC-USDC', addToast, ...data })
  return { ...data, ...actions }
}

describe('mutation/socket status ordering', () => {
  it.each([
    ['roll-up', 'handleRollUp', ['body-1']],
    ['collapse', 'handleCollapseAll', []],
    ['reset cycle', 'handleResetCycle', []],
    ['TP percentage', 'handleSetTp', ['pct']],
    ['TP price', 'handleSetTp', ['price']],
    ['TP back to auto', 'handleClearManualTp', []],
    ['ladder cancellation', 'handleExecuteCancelLadder', []],
  ])('refreshes current status after a late %s reply without reviving running state', async (_name, action, args) => {
    const { result } = renderHook(useDashboardWithActions)
    await waitFor(() => expect(result.current.loading).toBe(false))
    if (action === 'handleSetTp' || action === 'handleClearManualTp') act(() => result.current.setTpEditModal({ bodyId: 'body-1', inputValue: '2', priceValue: '61000', avgPrice: 50000 }))
    let respond
    mutationResponse = () => { const { promise, resolve } = Promise.withResolvers(); respond = resolve; return promise }
    let mutation
    act(() => { mutation = result.current[action](...args) })
    await waitFor(() => expect(respond).toBeTypeOf('function'))
    emitStatus(stoppedStatus(61000))
    httpStatus = stoppedStatus(62000)
    const readsBefore = statusReads()
    await act(async () => { respond(reply({ success: true, status: runningStatus(60000) })); await mutation })
    expect(statusReads()).toBe(readsBefore + 1)
    expect(result.current.status).toEqual(httpStatus)
    expect(result.current.isRunning).toBe(false)
    expect(addToast.mock.calls.some(([toast]) => toast.type === 'error')).toBe(false)
  })

  it('keeps a socket stop delivered during the post-mutation status read', async () => {
    const { result } = renderHook(useDashboardWithActions)
    await waitFor(() => expect(result.current.loading).toBe(false))
    mutationResponse = async () => reply({ success: true, status: runningStatus(60000) })
    let respond
    statusResponse = () => { const { promise, resolve } = Promise.withResolvers(); respond = resolve; return promise }
    let mutation
    act(() => { mutation = result.current.handleResetCycle() })
    await waitFor(() => expect(respond).toBeTypeOf('function'))
    emitStatus(stoppedStatus(63000))
    await act(async () => { respond(reply({ status: runningStatus(62000) })); await mutation })
    expect(result.current.status).toEqual(stoppedStatus(63000))
  })

  it.each([
    ['handleCollapseAll', 'Collapse failed'],
    ['handleResetCycle', 'Cycle reset failed'],
  ])('refreshes a partial %s failure without losing its action error or applying its snapshot', async (action, title) => {
    const { result } = renderHook(useDashboardWithActions)
    await waitFor(() => expect(result.current.loading).toBe(false))
    let respond
    mutationResponse = () => { const { promise, resolve } = Promise.withResolvers(); respond = resolve; return promise }
    let mutation
    act(() => { mutation = result.current[action]() })
    await waitFor(() => expect(respond).toBeTypeOf('function'))
    emitStatus(stoppedStatus(61000))
    httpStatus = stoppedStatus(62000)
    await act(async () => { respond(reply({ success: false, error: 'Synthetic partial failure', status: runningStatus() }, 400)); await mutation })
    expect(result.current.status).toEqual(httpStatus)
    expect(addToast).toHaveBeenCalledWith({ type: 'error', title, message: 'Synthetic partial failure' })
  })

  it.each(['rebuild ladder', 'reconcile placement'])('orders the rendered %s panel refresh after a late reply', async action => {
    window.history.replaceState(null, '', '/')
    httpStatus = { ...runningStatus(), config: { entryMode: 'ladder' }, placementIntents: [{ id: 'intent-1', clientOrderId: 'client-1', status: 'unresolved', needsAttention: true, action: 'entry', side: 'buy' }] }
    render(<RegimeDashboard exchange="coinbase" pair="BTC-USDC" />)
    await screen.findByRole('heading', { name: 'Position' })
    let respond
    mutationResponse = () => { const { promise, resolve } = Promise.withResolvers(); respond = resolve; return promise }
    if (action === 'rebuild ladder') {
      fireEvent.click(screen.getByRole('tab', { name: /Orders & Execution/ }))
      fireEvent.click(screen.getByRole('button', { name: 'Rebuild Ladder' }))
      fireEvent.click(await screen.findByRole('button', { name: 'Place 1 Order' }))
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Place 1 Order' }))
    } else {
      fireEvent.click(screen.getByRole('tab', { name: /Orders & Execution/ }))
      fireEvent.click(screen.getByRole('button', { name: 'Adopt', exact: true }))
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Look up & adopt' }))
    }
    await waitFor(() => expect(respond).toBeTypeOf('function'))
    emitStatus(stoppedStatus(61000))
    httpStatus = stoppedStatus(62000)
    const readsBefore = statusReads()
    let respondStatus
    statusResponse = () => { const { promise, resolve } = Promise.withResolvers(); respondStatus = resolve; return promise }
    await act(async () => { respond(reply({ success: true, status: runningStatus() })) })
    await waitFor(() => expect(statusReads()).toBe(readsBefore + 1))
    // Check before the read completes: reconciliation used to briefly install
    // the old running mutation snapshot even though it also fetched status.
    expect(screen.getByText('Engine Stopped')).toBeTruthy()
    expectNoRunningPanels()
    await act(async () => { respondStatus(reply({ status: httpStatus })) })
    expect(screen.getByText('Engine Stopped')).toBeTruthy()
    expectNoRunningPanels()
  })

  it('keeps the last valid stopped state and shows inline Retry when a mutation refresh fails', async () => {
    httpStatus = { ...runningStatus(), position: { ...runningStatus().position, cycleBuys: 3 } }
    render(<RegimeDashboard exchange="coinbase" pair="BTC-USDC" />)
    mutationResponse = async () => reply({ success: true, status: runningStatus() })
    statusResponse = async () => reply({ error: 'Engine status timed out' }, 504)
    // The banner button posts the reset directly; there is no confirmation dialog.
    fireEvent.click(await screen.findByRole('button', { name: 'Reset cycle & resume buying' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    emitStatus(stoppedStatus(61000))
    expect((await screen.findByRole('alert')).textContent).toContain('Engine status timed out')
    expect(screen.getByRole('alert').textContent).toContain('Showing last good data (stale)')
    expectNoRunningPanels()
    statusResponse = null
    httpStatus = stoppedStatus(62000)
    fireEvent.click(screen.getByRole('button', { name: 'Retry', exact: true }))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(screen.getByText('Engine Stopped')).toBeTruthy()
    expectNoRunningPanels()
  })
})

describe('shared per-fund status owner and freshness hook (#1816)', () => {
  it('keeps one status read and watchdog after Strict Mode replays effects', async () => {
    vi.useFakeTimers()
    const wrapper = ({ children }) => <React.StrictMode>{children}</React.StrictMode>
    const { result } = renderHook(() => useFundStatus('coinbase', 'BTC-USDC'), { wrapper })
    await act(async () => {})
    expect(statusReads()).toBe(1)
    expect(result.current.status.isRunning).toBe(true)
    statusResponse = async () => reply({}, 503)
    await act(async () => { vi.advanceTimersByTime(STATUS_STALE_MS) })
    expect(statusReads()).toBe(2)
    expect(result.current.unreachable).toBe(true)
    expect(result.current.error).toBeTruthy()
    emitStatus(runningStatus(52000))
    expect(result.current.unreachable).toBe(false)
    expect(result.current.error).toBeNull()
    expect(result.current.status.market.lastPrice).toBe(52000)
  })

  it('arms watchdog only for running status, marks silent after STATUS_STALE_MS and probes', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let releaseProbe
    statusResponse = () => { const { promise, resolve } = Promise.withResolvers(); releaseProbe = resolve; return promise }
    const owner = createFundStatusOwner({ staleMs: STATUS_STALE_MS, ...fundProps })
    owner.acceptSnapshot(runningStatus())

    expect(owner.getSnapshot().isRunning).toBe(true)
    expect(owner.getSnapshot().isSilent).toBe(false)
    expect(statusReads()).toBe(0)

    await act(async () => { vi.advanceTimersByTime(STATUS_STALE_MS) })

    expect(owner.getSnapshot().isRunning).toBe(false)
    expect(owner.getSnapshot().isSilent).toBe(true)
    expect(owner.getSnapshot().isStale).toBe(true)
    expect(statusReads()).toBe(1)

    await act(async () => { releaseProbe(reply({ status: stoppedStatus() })) })

    expect(owner.getSnapshot().isRunning).toBe(false)
    expect(owner.getSnapshot().isSilent).toBe(false)
    expect(owner.getSnapshot().probeFailed).toBe(false)

    owner.dispose()
  })

  it('keeps retryable failure and retains last financial snapshot on probe failure', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    statusResponse = () => reply({}, 503)
    const owner = createFundStatusOwner({
      staleMs: STATUS_STALE_MS,
      exchange: 'gemini',
      pair: 'ETH-USDC',
    })
    owner.acceptSnapshot(runningStatus(3500))

    await act(async () => { vi.advanceTimersByTime(STATUS_STALE_MS) })

    expect(statusReads()).toBe(1)
    const snap = owner.getSnapshot()
    expect(snap.probeFailed).toBe(true)
    expect(snap.probeError).toContain('temporarily unavailable')
    expect(snap.probeError).not.toContain('HTTP 503')
    expect(snap.isStale).toBe(true)
    expect(snap.isRunning).toBe(true)
    expect(snap.status.position.totalCostBasis).toBe(5000)
    expect(snap.status.market.lastPrice).toBe(3500)
    expect(snap.status.market.stale).toBe(true)

    statusResponse = () => reply({ status: runningStatus(3600) })
    await act(async () => { await owner.retry() })

    expect(statusReads()).toBe(2)
    const recovered = owner.getSnapshot()
    expect(recovered.probeFailed).toBe(false)
    expect(recovered.isRunning).toBe(true)
    expect(recovered.status.market.lastPrice).toBe(3600)

    owner.dispose()
  })

  it('two owners age independently; active engine does not refresh a silent peer', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    statusResponse = () => reply({ status: runningStatus(3000) })
    const btcOwner = createFundStatusOwner({ staleMs: STATUS_STALE_MS, ...fundProps })
    const ethOwner = createFundStatusOwner({ staleMs: STATUS_STALE_MS, exchange: 'coinbase', pair: 'ETH-USDC' })
    btcOwner.acceptSnapshot(runningStatus(60000))
    ethOwner.acceptSnapshot(runningStatus(3000))

    // At 15s, BTC receives fresh status
    await act(async () => { vi.advanceTimersByTime(15000) })
    btcOwner.acceptSnapshot(runningStatus(60500), undefined, { isSocket: true })

    // At 30s, ETH has reached 30s silence, but BTC has only reached 15s
    await act(async () => { vi.advanceTimersByTime(15000) })

    expect(statusReads()).toBe(1)
    expect(replyToApi).toHaveBeenCalledWith('/api/coinbase/regime/status?pair=ETH-USDC', expect.anything())
    expect(ethOwner.getSnapshot().isSilent).toBe(false)
    expect(btcOwner.getSnapshot().isSilent).toBe(false)
    expect(btcOwner.getSnapshot().status.market.lastPrice).toBe(60500)

    btcOwner.dispose()
    ethOwner.dispose()
  })

  it('reads once more when a state event supersedes the first read, and not again after a failure (#3175)', async () => {
    const replies = []
    statusResponse = () => { const { promise, resolve } = Promise.withResolvers(); replies.push(resolve); return promise }
    const owner = createFundStatusOwner({ staleMs: STATUS_STALE_MS, ...fundProps })
    const event = (extra) => owner.updateStatus(previous => ({ ...previous, isRunning: false, engineDown: false, ...extra }))
    owner.probe()
    event()
    expect(statusReads()).toBe(2)
    await act(async () => { replies[0](reply({ status: runningStatus() })) })
    expect(owner.getSnapshot().status.position).toBeUndefined()
    await act(async () => { replies[1](reply({}, 503)) })
    expect(owner.getSnapshot().probeFailed).toBe(true)
    expect(statusReads()).toBe(2)

    // An unreachable engine is not read; the event that reports it back reads it.
    event({ engineDown: true })
    expect(statusReads()).toBe(2)
    event()
    expect(statusReads()).toBe(3)
    await act(async () => { replies[2](reply({ status: stoppedStatus() })) })
    expect(owner.getSnapshot().status.position.totalCostBasis).toBe(5000)

    // With a full status held, a superseded read is simply dropped.
    owner.probe()
    event()
    expect(statusReads()).toBe(4)
    expect(owner.getSnapshot().status.position.totalCostBasis).toBe(5000)
    owner.dispose()
  })

  it('stopped snapshots do not repeatedly probe and disposal cancels pending probe', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let probeSignal
    statusResponse = (_url, { signal }) => {
      probeSignal = signal
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    }
    const owner = createFundStatusOwner({ staleMs: STATUS_STALE_MS, ...fundProps })
    owner.acceptSnapshot(stoppedStatus())

    await act(async () => { vi.advanceTimersByTime(STATUS_STALE_MS * 2) })
    expect(statusReads()).toBe(0)

    owner.acceptSnapshot(runningStatus(), undefined, { isSocket: true })
    await act(async () => { vi.advanceTimersByTime(STATUS_STALE_MS) })
    expect(statusReads()).toBe(1)
    expect(probeSignal.aborted).toBe(false)
    owner.dispose()
    expect(owner.isDisposed).toBe(true)
    expect(probeSignal.aborted).toBe(true)

    await act(async () => { vi.advanceTimersByTime(STATUS_STALE_MS * 2) })
    expect(statusReads()).toBe(1)
  })
})

describe('status shared by mounted regime tabs', () => {
  it('shares the shell status read on Transactions and follows compact engine state', async () => {
    httpStatus = { ...runningStatus(), isDryRun: true }
    window.history.replaceState({}, '', '/coinbase/BTC-USDC/transactions')
    render(<BrowserRouter><App /></BrowserRouter>)

    const dryRunBanner = 'Viewing dry-run simulated transactions'
    const offlineBanner = 'Coinbase engine is offline'
    expect(await screen.findByText(dryRunBanner)).toBeTruthy()
    expect(statusReads()).toBe(1)
    expect(screen.queryByText(offlineBanner)).toBeNull()

    await act(async () => {
      socket.emit('regime:state', { ...fundProps, isRunning: true, isDryRun: false })
    })
    expect(screen.queryByText(dryRunBanner)).toBeNull()
    await act(async () => {
      socket.emit('regime:state', { ...fundProps, isRunning: false, engineDown: true })
    })
    expect(screen.getByText(offlineBanner)).toBeTruthy()
    expect(statusReads()).toBe(1)
  })

  it('issues one status request while Dashboard and Transactions mount in parallel', async () => {
    window.history.replaceState(null, '', '/')
    let releaseStatus
    statusResponse = () => { const { promise, resolve } = Promise.withResolvers(); releaseStatus = resolve; return promise }
    render(<><RegimeDashboard {...fundProps} /><TransactionsRegime {...fundProps} /></>)
    expect(statusReads()).toBe(1)
    expect(releaseStatus).toBeTypeOf('function')
    await act(async () => releaseStatus(reply({ status: runningStatus() })))
    expect(screen.getByRole('heading', { name: 'Position' })).toBeTruthy()
    expect(await screen.findAllByRole('heading', { name: 'Open Orders' })).toHaveLength(1)
    expect(statusReads()).toBe(1)
  })

  it('reuses the fresh snapshot while switching across the regime tabs that read status', async () => {
    window.history.replaceState(null, '', '/')
    const view = render(<RegimeDashboard {...fundProps} />)
    await screen.findByRole('heading', { name: 'Position' })
    expect(statusReads()).toBe(1)
    view.rerender(<TransactionsRegime {...fundProps} />)
    await screen.findByRole('group', { name: 'Filter transactions by side' })
    expect(screen.queryByRole('heading', { name: 'Open Orders' })).toBeNull()
    expect(socket.rooms.has('regime:status:coinbase:BTC-USDC')).toBe(false)
    expect(statusReads()).toBe(1)
  })
})
