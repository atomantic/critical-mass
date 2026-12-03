// Regime dashboard status freshness (#1388): a stopped emit replaces the running
// snapshot, the newest snapshot wins across socket/HTTP, and silence is flagged.
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import RegimeDashboard from '../src/components/RegimeDashboard'
import ChartsRegime from '../src/components/ChartsRegime'
import CostBasisRegime from '../src/components/CostBasisRegime'
import TransactionsRegime from '../src/components/TransactionsRegime'
import useRegimeDashboardData from '../src/components/regime/useRegimeDashboardData'
import useRegimeDashboardActions from '../src/components/regime/useRegimeDashboardActions'
import { mergeRegimeStatus, toUnreachableStatus, createFundStatusOwner } from '../src/utils/regimeStatusSnapshot.mjs'
import { STATUS_STALE_MS, useFundStatus } from '../src/hooks/useFundStatus'
import { jsonReply, mockApi } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'

let socket
const emitStatus = status => act(() => {
  socket.emit('regime:status', { exchange: 'coinbase', pair: 'BTC-USDC', status })
})

vi.mock('../src/utils/productId.mjs', () => ({ getBaseCurrency: () => 'BTC', getQuoteCurrency: () => 'USDC' }))
const addToast = vi.hoisted(() => vi.fn())
vi.mock('../src/components/ui/Toast', () => ({ useToast: () => ({ addToast }) }))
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

// Shape of src/regime-status.js buildStoppedRegimeStatus (market service while stopped).
function stoppedStatus(lastPrice = 60100, extra = {}) {
  return {
    isRunning: false, health: { mode: 'STOPPED' },
    position: { cycleBuys: 1, totalAsset: 0.1, totalCostBasis: 5000, avgCostBasis: 50000 },
    market: { lastPrice }, regime: { mode: 'HARVEST' }, pendingOrders: [], apy: {},
    lifecycle: { lifecycle: 'active' }, celestial: null, placementIntents: [], isDryRun: false,
    ...extra,
  }
}

const config = { productId: 'BTC-USDC', maxCycleBuys: 3, baseSizeUsdc: 100, kFactor: 0.6, tpMinPercent: 1, tpMaxPercent: 2, aggressiveness: 'conservative' }
let httpStatus
let statusResponse
let mutationResponse

const reply = (data, status = 200) => jsonReply(data, status)
const statusReads = () => fetch.mock.calls.filter(([url]) => url.includes('/regime/status')).length

// Exercise the real confirmation dialogs in jsdom.
HTMLDialogElement.prototype.showModal = function () { this.open = true }
HTMLDialogElement.prototype.close = function () { this.open = false; this.dispatchEvent(new Event('close')) }

let replyToApi
beforeEach(() => {
  socket = fakeRealtime({ shared: true, startConnected: true })
  addToast.mockClear()
  httpStatus = runningStatus()
  statusResponse = null
  mutationResponse = null
  replyToApi = vi.fn(async (url, options) => {
    if (options?.method === 'POST' && mutationResponse) return mutationResponse()
    if (url.includes('/regime/status') && statusResponse) return statusResponse()
      if (url.includes('/regime/config')) return { config }
      if (url.includes('/regime/status')) return { status: httpStatus }
      if (url.includes('/regime/fills')) return { detailFills: [], fillCount: 0, fillCycleGroups: [] }
      if (url.includes('/regime/preview-ladder')) return { success: true, preview: { levelCount: 1, levels: [{ price: 59000, sizeUsdc: 100, assetQty: 0.001, distancePct: 1 }], totalBudget: 100, lowerBoundPct: 10 } }
      if (url.includes('/presets/')) return { presets: {} }
      return {}
    })
  mockApi([
    'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
    'GET /api/coinbase/config?pair=BTC-USDC',
    'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
    'GET /api/coinbase/regime/config?pair=BTC-USDC',
    'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
    'GET /api/coinbase/regime/fills?pair=BTC-USDC&paged=true&page=0&pageSize=100&side=all&cycle=all&sortField=timestamp&sortDir=desc&cycleOptionsPaged=true&cycleSearch=&cycleLimit=100',
    'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC',
    'GET /api/coinbase/regime/open-orders?pair=BTC-USDC',
    'GET /api/coinbase/regime/preview-ladder?pair=BTC-USDC',
    'GET /api/coinbase/regime/status?pair=BTC-USDC',
    'GET /api/coinbase/state?pair=BTC-USDC',
    'GET /api/presets/aggressiveness',
    'POST /api/coinbase/regime/cancel-ladder?pair=BTC-USDC',
    'POST /api/coinbase/regime/rebuild-ladder?pair=BTC-USDC',
    'POST /api/coinbase/regime/reconcile-placement-intent?pair=BTC-USDC',
    'POST /api/coinbase/regime/reset-cycle?pair=BTC-USDC',
    'POST /api/coinbase/regime/rollup-all?pair=BTC-USDC',
    'POST /api/coinbase/regime/rollup-body?pair=BTC-USDC',
    'POST /api/coinbase/regime/set-body-tp-price?pair=BTC-USDC',
    'POST /api/coinbase/regime/set-body-tp?pair=BTC-USDC',
  ], replyToApi)
})
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals() })

// The Entry card's mode label (the help tooltip also mentions LADDER).
const entryModeLabel = () => screen.getAllByText(/^(LADDER|REACTIVE)$/).find(el => el.className.includes('text-xl'))?.textContent

const expectNoRunningPanels = () => {
  expect(screen.queryByRole('button', { name: 'Resume' })).toBeNull()
  expect(screen.queryByRole('heading', { name: 'TP Auto-Management' })).toBeNull()
  expect(screen.queryByRole('heading', { name: 'Size Auto-Management' })).toBeNull()
  expect(screen.queryByRole('heading', { name: 'Fill Time Stats (7d)' })).toBeNull()
  expect(entryModeLabel()).toBe('REACTIVE')
  expect(screen.queryByText('1 order ($250)')).toBeNull()
}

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
})

describe('RegimeDashboard status freshness', () => {
  it('drops running-only panels when a stopped regime:status follows a running one', async () => {
    render(<RegimeDashboard exchange="coinbase" pair="BTC-USDC" />)
    await screen.findByRole('heading', { name: 'Risk Limits' })
    emitStatus(runningStatus())
    expect(screen.getByRole('button', { name: 'Resume' })).toBeTruthy()
    expect(screen.getByRole('heading', { name: 'TP Auto-Management' })).toBeTruthy()
    expect(entryModeLabel()).toBe('LADDER')

    emitStatus(stoppedStatus())
    expect(screen.getByText('Engine Stopped')).toBeTruthy()
    expectNoRunningPanels()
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
    statusResponse = () => new Promise(resolve => { respond = resolve })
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
    vi.useFakeTimers({ shouldAdvanceTime: true })
    render(<RegimeDashboard exchange="coinbase" pair="BTC-USDC" />)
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
    ['ladder cancellation', 'handleExecuteCancelLadder', []],
  ])('refreshes current status after a late %s reply without reviving running state', async (_name, action, args) => {
    const { result } = renderHook(useDashboardWithActions)
    await waitFor(() => expect(result.current.loading).toBe(false))
    if (action === 'handleSetTp') act(() => result.current.setTpEditModal({ bodyId: 'body-1', inputValue: '2', priceValue: '61000', avgPrice: 50000 }))
    let respond
    mutationResponse = () => new Promise(resolve => { respond = resolve })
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
    statusResponse = () => new Promise(resolve => { respond = resolve })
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
    mutationResponse = () => new Promise(resolve => { respond = resolve })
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
    httpStatus = { ...runningStatus(), config: { entryMode: 'ladder' }, placementIntents: [{ id: 'intent-1', clientOrderId: 'client-1', status: 'unresolved', needsAttention: true, action: 'entry', side: 'buy' }] }
    render(<RegimeDashboard exchange="coinbase" pair="BTC-USDC" />)
    await screen.findByRole('heading', { name: 'Risk Limits' })
    let respond
    mutationResponse = () => new Promise(resolve => { respond = resolve })
    if (action === 'rebuild ladder') {
      fireEvent.click(screen.getByRole('button', { name: 'Rebuild Ladder' }))
      fireEvent.click(await screen.findByRole('button', { name: 'Place 1 Order' }))
    } else {
      fireEvent.click(screen.getByRole('button', { name: 'Adopt', exact: true }))
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Look up & adopt' }))
    }
    await waitFor(() => expect(respond).toBeTypeOf('function'))
    emitStatus(stoppedStatus(61000))
    httpStatus = stoppedStatus(62000)
    const readsBefore = statusReads()
    let respondStatus
    statusResponse = () => new Promise(resolve => { respondStatus = resolve })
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
    fireEvent.click(await screen.findByRole('button', { name: 'Reset cycle & resume buying' }))
    mutationResponse = async () => reply({ success: true, status: runningStatus() })
    statusResponse = async () => reply({}, 504)
    emitStatus(stoppedStatus(61000))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Reset cycle & resume buying' }))
    expect((await screen.findByRole('alert')).textContent).toContain('Status request failed')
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
    let probeCalled = 0
    let releaseProbe
    const owner = createFundStatusOwner({
      staleMs: STATUS_STALE_MS,
      exchange: 'coinbase',
      pair: 'BTC-USDC',
      initialStatus: runningStatus(),
      fetchStatus: async () => {
        probeCalled++
        return new Promise(resolve => { releaseProbe = resolve })
      },
    })

    expect(owner.getSnapshot().isRunning).toBe(true)
    expect(owner.getSnapshot().isSilent).toBe(false)
    expect(probeCalled).toBe(0)

    // Advance to STATUS_STALE_MS
    await act(async () => { vi.advanceTimersByTime(STATUS_STALE_MS) })

    expect(owner.getSnapshot().isRunning).toBe(false)
    expect(owner.getSnapshot().isSilent).toBe(true)
    expect(owner.getSnapshot().isStale).toBe(true)
    expect(probeCalled).toBe(1)

    // Settle probe with offline status
    await act(async () => {
      releaseProbe({ status: stoppedStatus() })
    })

    expect(owner.getSnapshot().isRunning).toBe(false)
    expect(owner.getSnapshot().isSilent).toBe(false)
    expect(owner.getSnapshot().probeFailed).toBe(false)

    owner.dispose()
  })

  it('keeps retryable failure and retains last financial snapshot on probe failure', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let probeAttempts = 0
    let failProbe = true
    const owner = createFundStatusOwner({
      staleMs: STATUS_STALE_MS,
      exchange: 'gemini',
      pair: 'ETH-USDC',
      initialStatus: runningStatus(3500),
      fetchStatus: async () => {
        probeAttempts++
        if (failProbe) throw new Error('Network timeout')
        return { status: runningStatus(3600) }
      },
    })

    await act(async () => { vi.advanceTimersByTime(STATUS_STALE_MS) })

    expect(probeAttempts).toBe(1)
    const snap = owner.getSnapshot()
    expect(snap.probeFailed).toBe(true)
    expect(snap.probeError).toContain('Network timeout')
    expect(snap.isStale).toBe(true)
    expect(snap.status.position.totalCostBasis).toBe(5000)
    expect(snap.status.market.lastPrice).toBe(3500)
    expect(snap.status.market.stale).toBe(true)

    // Retry succeeds
    failProbe = false
    await act(async () => { await owner.retry() })

    expect(probeAttempts).toBe(2)
    const recovered = owner.getSnapshot()
    expect(recovered.probeFailed).toBe(false)
    expect(recovered.isRunning).toBe(true)
    expect(recovered.status.market.lastPrice).toBe(3600)

    owner.dispose()
  })

  it('two owners age independently; active engine does not refresh a silent peer', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let btcProbed = 0
    let ethProbed = 0

    const btcOwner = createFundStatusOwner({
      staleMs: STATUS_STALE_MS,
      exchange: 'coinbase',
      pair: 'BTC-USDC',
      initialStatus: runningStatus(60000),
      fetchStatus: async () => { btcProbed++; return { status: runningStatus(60000) } },
    })

    const ethOwner = createFundStatusOwner({
      staleMs: STATUS_STALE_MS,
      exchange: 'coinbase',
      pair: 'ETH-USDC',
      initialStatus: runningStatus(3000),
      fetchStatus: async () => { ethProbed++; return { status: runningStatus(3000) } },
    })

    // At 15s, BTC receives fresh status
    await act(async () => { vi.advanceTimersByTime(15000) })
    btcOwner.acceptSnapshot(runningStatus(60500), undefined, { isSocket: true })

    // At 30s, ETH has reached 30s silence, but BTC has only reached 15s
    await act(async () => { vi.advanceTimersByTime(15000) })

    expect(ethProbed).toBe(1)
    expect(btcProbed).toBe(0)
    expect(ethOwner.getSnapshot().isSilent).toBe(false) // probe resolved
    expect(btcOwner.getSnapshot().isSilent).toBe(false)

    btcOwner.dispose()
    ethOwner.dispose()
  })

  it('stopped snapshots do not repeatedly probe and disposal cancels pending probe', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let probes = 0
    let signalAborted = false

    const owner = createFundStatusOwner({
      staleMs: STATUS_STALE_MS,
      exchange: 'coinbase',
      pair: 'BTC-USDC',
      initialStatus: stoppedStatus(),
      fetchStatus: async ({ signal }) => {
        probes++
        signal?.addEventListener('abort', () => { signalAborted = true })
        return new Promise(() => {})
      },
    })

    // Advance 60s
    await act(async () => { vi.advanceTimersByTime(STATUS_STALE_MS * 2) })
    expect(probes).toBe(0)

    // Switch to running, then dispose mid-probe
    owner.acceptSnapshot(runningStatus(), undefined, { isSocket: true })
    await act(async () => { vi.advanceTimersByTime(STATUS_STALE_MS) })
    expect(probes).toBe(1)
    owner.dispose()
    expect(owner.isDisposed).toBe(true)
    expect(signalAborted).toBe(true)

    await act(async () => { vi.advanceTimersByTime(STATUS_STALE_MS * 2) })
    expect(probes).toBe(1)
  })


})

const fundProps = { exchange: 'coinbase', pair: 'BTC-USDC' }

describe('status shared by mounted regime tabs', () => {
  it.each([
    ['Dashboard', RegimeDashboard],
    ['Charts', ChartsRegime],
    ['Cost Basis', CostBasisRegime],
    ['Transactions', TransactionsRegime],
  ])('shows Engine Unreachable on %s when a running engine falls silent', async (_name, Tab) => {
    vi.useFakeTimers()
    render(<Tab {...fundProps} />)
    await act(async () => {})
    expect(statusReads()).toBe(1)
    expect(screen.queryByText('Engine Unreachable')).toBeNull()
    statusResponse = async () => reply({}, 503)
    await act(async () => { vi.advanceTimersByTime(STATUS_STALE_MS) })
    expect(statusReads()).toBe(2)
    expect(screen.getByText('Engine Unreachable')).toBeTruthy()
    emitStatus(runningStatus())
    expect(screen.queryByText('Engine Unreachable')).toBeNull()
  })

  it('shows an unreachable status while Cost Basis is still reading its own data', async () => {
    const otherFetch = replyToApi.getMockImplementation()
    let releaseFills
    replyToApi.mockImplementation((url, options) => url.includes('/regime/fills/cycles')
      ? new Promise(resolve => { releaseFills = resolve })
      : otherFetch(url, options))
    statusResponse = async () => reply({ status: stoppedStatus(0, { engineDown: true }) })
    render(<CostBasisRegime {...fundProps} />)
    expect(await screen.findByText('Engine Unreachable')).toBeTruthy()
    expect(screen.getByText('Loading regime cost basis...')).toBeTruthy()
    await act(async () => releaseFills(reply({ cycles: [], detailFills: [] })))
    expect(screen.queryByText('Loading regime cost basis...')).toBeNull()
    expect(screen.getByText('Engine Unreachable')).toBeTruthy()
  })

  it('issues one status request while Dashboard and Charts mount in parallel', async () => {
    let releaseStatus
    statusResponse = () => new Promise(resolve => { releaseStatus = resolve })
    render(<><RegimeDashboard {...fundProps} /><ChartsRegime {...fundProps} /></>)
    expect(statusReads()).toBe(1)
    expect(releaseStatus).toBeTypeOf('function')
    await act(async () => releaseStatus(reply({ status: runningStatus() })))
    expect(screen.getByRole('heading', { name: 'Risk Limits' })).toBeTruthy()
    expect(screen.getByText('Total Entries')).toBeTruthy()
    expect(statusReads()).toBe(1)
  })

  it('reuses the fresh snapshot while switching across all four actual tabs', async () => {
    const view = render(<RegimeDashboard {...fundProps} />)
    await screen.findByRole('heading', { name: 'Risk Limits' })
    expect(statusReads()).toBe(1)
    view.rerender(<ChartsRegime {...fundProps} />)
    await screen.findByText('Total Entries')
    view.rerender(<CostBasisRegime {...fundProps} />)
    await screen.findByText('BTC Position')
    view.rerender(<TransactionsRegime {...fundProps} />)
    await screen.findByRole('heading', { name: 'Open Orders' })
    expect(statusReads()).toBe(1)
  })
})
