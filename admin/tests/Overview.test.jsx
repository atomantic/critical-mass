import { useCallback, useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import Overview from '../src/components/Overview'
import PanelErrorBoundary from '../src/components/ui/PanelErrorBoundary'
import OpenOrdersTable from '../src/components/regime/OpenOrdersTable'
import PositionCard from '../src/components/regime/PositionCard'
import { STATUS_STALE_MS } from '../src/hooks/useFundStatus'
import { mockApi } from './fixtures/vitestApi'
import { getRealtimeClient } from '../src/lib/realtime'
import { fakeRealtime } from './fixtures/fakeRealtime'
import * as deriveEntryBlockModule from '../src/utils/deriveEntryBlock.mjs'

const renderCounts = vi.hoisted(() => ({
  links: {},
  toolbar: 0,
  bulkActionBar: 0,
  comparisonTable: 0,
  suspendCelestial: null,
}))

let socket
beforeEach(() => {
  socket = fakeRealtime({ shared: true, startConnected: true })
  renderCounts.links = {}
  renderCounts.toolbar = 0
  renderCounts.bulkActionBar = 0
  renderCounts.comparisonTable = 0
  renderCounts.suspendCelestial = null
  localStorage.clear()
  window.history.replaceState({}, '', '/')
})
const emit = (event, data) => socket.emit(event, data)
const pushStatus = (value, exchange = 'coinbase', pair = 'BTC-USDC') =>
  emit('regime:status', { exchange, pair, status: value })
vi.mock('../src/lib/router', () => ({
  Link: ({ to, children, ...props }) => {
    renderCounts.links[to] = (renderCounts.links[to] || 0) + 1
    return <a href={to} {...props}>{children}</a>
  },
}))
vi.mock('../src/lib/routerContext', async (importOriginal) => ({ ...await importOriginal(), useNavigate: () => vi.fn() }))
vi.mock('../src/components/AddFundModal', () => ({ default: () => null }))
vi.mock('../src/components/ui/SegmentedControl', async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    default: (props) => {
      renderCounts.toolbar += 1
      return actual.default(props)
    },
  }
})
vi.mock('../src/components/FleetBulkActionBar', async (importOriginal) => {
  const { memo } = await import('react')
  const actual = await importOriginal()
  const Actual = actual.default
  return {
    ...actual,
    default: memo(function TrackedFleetBulkActionBar(props) {
      renderCounts.bulkActionBar += 1
      return <Actual {...props} />
    }),
  }
})
vi.mock('../src/components/FleetComparisonTable', async (importOriginal) => {
  const { memo } = await import('react')
  const actual = await importOriginal()
  const Actual = actual.default
  return {
    ...actual,
    default: memo(function TrackedFleetComparisonTable(props) {
      renderCounts.comparisonTable += 1
      return <Actual {...props} />
    }),
  }
})
vi.mock('../src/components/icons', () => ({ ExternalLink: () => null, Pause: () => null, Play: () => null }))
vi.mock('../src/components/celestial/CelestialVisualization', () => ({
  default: ({ celestial, pendingOrders, livePrice, compact, engaged }) => {
    if (renderCounts.suspendCelestial) {
      throw renderCounts.suspendCelestial
    }
    if (celestial.bodies.some(body => body.id === 'unavailable-webgl')) {
      throw new Error('Error creating WebGL context')
    }
    return <div data-testid="celestial-visualization" data-bodies={celestial.bodies.length}
      data-orders={pendingOrders?.length ?? 0} data-price={livePrice?.current ?? ''}
      data-compact={String(Boolean(compact))} data-engaged={String(Boolean(engaged))} />
  },
}))

const exchangeList = [
  { name: 'coinbase', pair: 'BTC-USDC' },
  { name: 'gemini', pair: 'ETH-USDC' },
]

// Hosts Overview the way App does: it owns the fund list, and refreshFunds replaces it.
function OverviewHost({ initial, refresh }) {
  const [funds, setFunds] = useState(initial)
  const refreshFunds = useCallback(async () => {
    const next = await refresh()
    setFunds(next)
    return next
  }, [refresh])
  return <Overview funds={funds} fundsLoaded refreshFunds={refreshFunds} />
}
const renderOverview = (initial = exchangeList, { refresh = async () => initial } = {}) =>
  render(<OverviewHost initial={initial} refresh={refresh} />)

function status(totalCostBasis, realizedPnL) {
  return {
    isRunning: true,
    position: { totalAsset: 1, totalCostBasis, realizedPnL },
    market: { lastPrice: 10 },
    apy: { deployedInPosition: totalCostBasis, realizedReturn: realizedPnL, totalReturn: realizedPnL, estimatedApy: 12, availableCapital: 5 },
    health: { mode: 'ACTIVE' },
  }
}

let replyToApi
beforeEach(() => {
  replyToApi = vi.fn()
  mockApi([
    'GET /api/coinbase/regime/status?pair=BTC-USDC',
    'GET /api/coinbase/regime/status?pair=ETH-USDC',
    'GET /api/gemini/regime/status?pair=ETH-USDC',
    'GET /api/coinbase/regime/status?pair=BTC-EUR',
  ], replyToApi)
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.clearAllMocks()
})

it('refreshes only the affected fund on pushed close and reopen, without waiting for silence', async () => {
  let lifecycle = 'draining'
  const affected = { name: 'coinbase', pair: 'BTC-USDC' }
  const sibling = { name: 'coinbase', pair: 'ETH-USDC' }
  const funds = [affected, sibling]
  replyToApi.mockImplementation(async url => Response.json({
      status: url.endsWith('BTC-USDC')
        ? { ...status(100, 7), isRunning: lifecycle === 'draining', lifecycle: { lifecycle } }
        : status(900, 90),
    }))
  render(<Overview funds={funds} fundsLoaded />)
  await screen.findByText('Draining')
  await screen.findByText('Running')
  const emitState = (pair, lifecycle) => emit('regime:state', {
    exchange: 'coinbase', pair, isRunning: false, isDryRun: false, lifecycle,
  })

  lifecycle = 'closed'
  act(() => {
    pushStatus({ ...status(100, 7), lifecycle: { lifecycle: 'draining' } })
    emitState(affected.pair, lifecycle)
  })
  await screen.findByRole('heading', { name: 'Closed Funds' })
  expect(screen.queryByText('Draining')).toBeNull()

  lifecycle = 'active'
  act(() => emitState(affected.pair, lifecycle))
  await screen.findByText('Stopped')
  expect(screen.queryByRole('heading', { name: 'Closed Funds' })).toBeNull()
  expect(screen.getByText('Running')).toBeTruthy()
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([
    '/api/coinbase/regime/status?pair=BTC-USDC',
    '/api/coinbase/regime/status?pair=ETH-USDC',
    '/api/coinbase/regime/status?pair=BTC-USDC',
    '/api/coinbase/regime/status?pair=BTC-USDC',
  ])
})

it('loads statuses for added funds, removes departed funds, and ignores changes in list order', async () => {
  const [coinbase, gemini] = exchangeList
  replyToApi.mockImplementation(async url => Response.json({ status: status(url.includes('/coinbase/') ? 100 : 900, 0) }))
  const { rerender } = render(<Overview funds={[coinbase]} fundsLoaded />)
  const capital = (await screen.findByText('Capital')).parentElement
  await within(capital).findByText('$100.00')

  rerender(<Overview funds={[coinbase, gemini]} fundsLoaded />)
  await within(capital).findByText('$1,000.00')

  rerender(<Overview funds={[gemini, coinbase]} fundsLoaded />)
  expect(fetch).toHaveBeenCalledTimes(2)

  rerender(<Overview funds={[gemini]} fundsLoaded />)
  await within(capital).findByText('$900.00')
  expect(screen.queryByRole('link', { name: /coinbase/i })).toBeNull()
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([
    '/api/coinbase/regime/status?pair=BTC-USDC',
    '/api/gemini/regime/status?pair=ETH-USDC',
  ])
})

describe('Overview realtime engine availability', () => {
  const funds = [
    { name: 'coinbase', pair: 'BTC-USDC' },
    { name: 'coinbase', pair: 'ETH-USDC' },
  ]
  const pushEngineDown = () => emit('regime:state', {
    exchange: 'coinbase', pair: 'BTC-USDC', isRunning: false, engineDown: true,
  })
  const statusResponse = (value) => Response.json({ status: value })

  it.each(['Running', 'Stopped', 'Draining'])('marks a %s fund unreachable immediately and preserves its last figures', async (badge) => {
    replyToApi.mockImplementation(async url => url.endsWith('BTC-USDC')
      ? statusResponse({ ...status(100, 7), isRunning: badge !== 'Stopped',
        lifecycle: { lifecycle: badge === 'Draining' ? 'draining' : 'active' } })
      : statusResponse({ ...status(900, 90), isRunning: false }))
    render(<Overview funds={funds} fundsLoaded />)
    const capital = (await screen.findByText('Capital')).parentElement
    await within(capital).findByText('$1,000.00')
    const affected = screen.getByText('BTC-USDC').closest('.bg-gray-800')
    const sibling = screen.getByText('ETH-USDC').closest('.bg-gray-800')
    expect(within(affected).getByText(badge)).toBeTruthy()

    act(pushEngineDown)

    expect(within(affected).getByText('Unreachable')).toBeTruthy()
    expect(within(affected).getByText('$100.00 cost')).toBeTruthy()
    expect(within(sibling).getByText('Stopped')).toBeTruthy()
    expect(within(capital).getByText('$900.00')).toBeTruthy()
    expect(screen.getByText('1 fund unavailable; excluded from totals.')).toBeTruthy()
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('keeps the engine unreachable when its initial HTTP snapshot arrives after the push', async () => {
    const { promise: initialStatus, resolve: resolveStatus } = Promise.withResolvers()
    replyToApi.mockReturnValue(initialStatus)
    const selectedFunds = [funds[0]]
    render(<Overview funds={selectedFunds} fundsLoaded />)

    act(pushEngineDown)
    expect(screen.getByText('Unreachable')).toBeTruthy()
    await act(async () => {
      resolveStatus(statusResponse(status(100, 7)))
      await initialStatus
    })
    expect(screen.getByText('Unreachable')).toBeTruthy()
    expect(screen.queryByText('Running')).toBeNull()

    act(() => pushStatus(status(100, 7)))
    expect(screen.getByText('Running')).toBeTruthy()
    expect(screen.queryByText('Unreachable')).toBeNull()
  })

  it('skips a duplicate initial read and recovers a missed close and a failed probe on reconnect', async () => {
    vi.useFakeTimers()
    const reconnect = () => socket.reconnect()
    replyToApi.mockResolvedValueOnce(statusResponse({ ...status(100, 7), isRunning: false }))
      .mockResolvedValueOnce(Response.json({}, { status: 503 }))
    const view = render(<Overview funds={funds} fundsLoaded />)
    await act(async () => reconnect())
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(screen.getByText('Stopped')).toBeTruthy()
    expect(screen.getByText('Status unavailable')).toBeTruthy()

    replyToApi.mockResolvedValueOnce(statusResponse({ ...status(100, 7), isRunning: false,
      lifecycle: { lifecycle: 'closed' } }))
      .mockResolvedValueOnce(statusResponse({ ...status(900, 90), isRunning: false }))
    await act(async () => reconnect())

    expect(screen.getByRole('heading', { name: 'Closed Funds' })).toBeTruthy()
    expect(screen.queryByText('Status unavailable')).toBeNull()
    expect(fetch).toHaveBeenCalledTimes(4)
    view.unmount()
    expect(getRealtimeClient().listeners('connect')).toHaveLength(0)
  })

  it('rechecks a hidden reopen once per visibility burst and cancels pending refreshes on unmount', async () => {
    vi.useFakeTimers()
    const visibilityState = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    const dispatchVisibilityChange = () => document.dispatchEvent(new Event('visibilitychange'))
    const advance = async () => act(async () => vi.advanceTimersByTimeAsync(1000))
    const selectedFunds = [funds[0]]
    replyToApi.mockResolvedValueOnce(statusResponse({ ...status(100, 7), isRunning: false,
      lifecycle: { lifecycle: 'closed' } }))
      .mockResolvedValue(statusResponse({ ...status(100, 7), isRunning: false }))
    const view = render(<Overview funds={selectedFunds} fundsLoaded />)
    await act(async () => {})
    expect(screen.getByRole('heading', { name: 'Closed Funds' })).toBeTruthy()

    act(() => {
      emit('regime:state', {
        exchange: 'coinbase', pair: 'BTC-USDC', isRunning: false, isDryRun: false, lifecycle: 'active',
      })
      dispatchVisibilityChange()
    })
    await advance()
    // Reopen arrived while hidden; no HTTP fetch runs until the tab is visible again.
    expect(fetch).toHaveBeenCalledTimes(1)

    visibilityState.mockReturnValue('visible')
    await act(async () => {
      dispatchVisibilityChange()
      dispatchVisibilityChange()
      dispatchVisibilityChange()
    })
    expect(screen.getByText('Stopped')).toBeTruthy()
    expect(screen.queryByRole('heading', { name: 'Closed Funds' })).toBeNull()
    expect(fetch).toHaveBeenCalledTimes(2)

    // Arm a throttled visibility refresh after a hidden close, then unmount before it fires.
    visibilityState.mockReturnValue('hidden')
    act(() => {
      emit('regime:state', {
        exchange: 'coinbase', pair: 'BTC-USDC', isRunning: false, isDryRun: false, lifecycle: 'closed',
      })
    })
    visibilityState.mockReturnValue('visible')
    act(dispatchVisibilityChange)
    const removeListener = vi.spyOn(document, 'removeEventListener')
    view.unmount()
    expect(removeListener).toHaveBeenCalledWith('visibilitychange', expect.any(Function))
    expect(getRealtimeClient().listeners('disconnect')).toHaveLength(0)
    expect(getRealtimeClient().listeners('connect')).toHaveLength(0)
    await advance()
    dispatchVisibilityChange()
    await advance()
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('skips status reloads on repeated focus switches while the socket stays connected', async () => {
    vi.useFakeTimers()
    const visibilityState = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    const dispatchVisibilityChange = () => document.dispatchEvent(new Event('visibilitychange'))
    replyToApi.mockResolvedValue(statusResponse(status(100, 7)))
    render(<Overview funds={funds} fundsLoaded />)
    await act(async () => {})
    expect(fetch).toHaveBeenCalledTimes(2)

    for (let i = 0; i < 3; i += 1) {
      visibilityState.mockReturnValue('hidden')
      act(dispatchVisibilityChange)
      await act(async () => vi.advanceTimersByTimeAsync(2000))
      visibilityState.mockReturnValue('visible')
      await act(async () => { dispatchVisibilityChange() })
    }
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('reads an unreachable closed fund again when the gateway reaches its engine', async () => {
    const closed = { ...status(100, 70), isRunning: false, lifecycle: { lifecycle: 'closed' } }
    replyToApi.mockResolvedValueOnce(Response.json({}, { status: 503 }))
    const view = render(<Overview funds={[funds[0]]} fundsLoaded />)
    await screen.findByText('Status unavailable')

    replyToApi.mockResolvedValueOnce(statusResponse(closed))
    await act(async () => { emit('engine:up', { exchange: 'coinbase' }) })
    await screen.findByRole('heading', { name: 'Closed Funds' })
    expect(within(screen.getByText('Total Realized (USD + Reserves)').parentElement).getAllByText('+$70.00').length).toBeGreaterThan(0)
    expect(screen.queryByText(/unavailable; excluded from totals/)).toBeNull()
    view.unmount()
    expect(getRealtimeClient().listeners('engine:up')).toHaveLength(0)
  })

  it('defers an engine:up that arrives while hidden to one read on return', async () => {
    vi.useFakeTimers()
    const visibilityState = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    const dispatchVisibilityChange = () => document.dispatchEvent(new Event('visibilitychange'))
    replyToApi.mockImplementation(async () => statusResponse(status(100, 7)))
    render(<Overview funds={[funds[0]]} fundsLoaded />)
    await act(async () => {})

    visibilityState.mockReturnValue('hidden')
    await act(async () => vi.advanceTimersByTimeAsync(2000))
    await act(async () => {
      emit('engine:up', { exchange: 'coinbase' })
      emit('engine:up', { exchange: 'coinbase' })
    })
    expect(fetch).toHaveBeenCalledTimes(1)

    visibilityState.mockReturnValue('visible')
    await act(async () => { dispatchVisibilityChange() })
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('defers reconnect reconciliation while hidden and runs once when returning to visible', async () => {
    vi.useFakeTimers()
    const visibilityState = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    const dispatchVisibilityChange = () => document.dispatchEvent(new Event('visibilitychange'))
    replyToApi.mockResolvedValue(statusResponse(status(100, 7)))
    render(<Overview funds={funds} fundsLoaded />)
    await act(async () => {})
    expect(fetch).toHaveBeenCalledTimes(2)

    visibilityState.mockReturnValue('hidden')
    act(dispatchVisibilityChange)
    await act(async () => vi.advanceTimersByTimeAsync(2000))
    await act(async () => { socket.reconnect() })
    expect(fetch).toHaveBeenCalledTimes(2)

    visibilityState.mockReturnValue('visible')
    await act(async () => { dispatchVisibilityChange() })
    expect(fetch).toHaveBeenCalledTimes(4)

    // Subsequent clean focus switches do not refetch again.
    visibilityState.mockReturnValue('hidden')
    act(dispatchVisibilityChange)
    await act(async () => vi.advanceTimersByTimeAsync(2000))
    visibilityState.mockReturnValue('visible')
    await act(async () => { dispatchVisibilityChange() })
    expect(fetch).toHaveBeenCalledTimes(4)
  })
})

it('weights total-return APY by deposits and separates the realized run rate from held exposure', async () => {
  const large = status(0, 12)
  large.position.totalAsset = 0
  Object.assign(large.apy, { capitalBasis: 50000, deployedInPosition: 500, estimatedApy: -20,
    elapsedDays: 30, estimatedDailyUsdc: 2 })
  const small = status(1000, 0)
  Object.assign(small.apy, { capitalBasis: 1000, estimatedApy: 82, elapsedDays: 2, apyBasis: 'simple', isApyClamped: true })
  replyToApi.mockImplementation(async url => Response.json({ status: url.includes('/coinbase/') ? large : small }))
  renderOverview()
  await screen.findByText('-18.0%')
  expect(screen.getByText('Total return annualised, 2 days')).toBeTruthy()
  expect(screen.getByText('Total-return APY')).toBeTruthy()
  expect(screen.getByText('Blends in simple annualised returns (under 30 days)')).toBeTruthy()
  expect(screen.getByText('82.0% (capped)')).toBeTruthy()
  const runRate = screen.getByText('Realized run rate').parentElement
  expect(within(runRate).getByText('$730.00/yr')).toBeTruthy()
  expect(screen.getAllByText('if sold now')).toHaveLength(1)
})

it('shows each fund card\'s celestial system in 3D', async () => {
  const withBodies = status(100, 0)
  withBodies.celestial = { bodies: [{ id: 'a', tier: 'sun', costBasis: 60 }, { id: 'b', tier: 'planet', costBasis: 40 }] }
  replyToApi.mockResolvedValue(Response.json({ status: withBodies }))
  renderOverview([exchangeList[0]])
  const visualization = await screen.findByTestId('celestial-visualization')
  expect(visualization.dataset.bodies).toBe('2')
  expect(visualization.dataset.compact).toBe('true')
  expect(screen.queryByLabelText('Celestial bodies by tier')).toBeNull()
})

// Issue #3080: the card scene shows incoming buys and reads the live price.
it('passes the fund\'s open orders and live price to its celestial scene', async () => {
  const withOrders = status(100, 0)
  withOrders.celestial = { bodies: [{ id: 'a', tier: 'sun', costBasis: 60 }] }
  withOrders.pendingOrders = [{ orderId: 'buy-1', side: 'buy', status: 'open', size: 0.01, price: 99 }]
  replyToApi.mockResolvedValue(Response.json({ status: withOrders }))
  renderOverview([exchangeList[0]])
  const visualization = await screen.findByTestId('celestial-visualization')
  expect(visualization.dataset.orders).toBe('1')
  expect(Number(visualization.dataset.price)).toBe(withOrders.market.lastPrice)
})

it('keeps fund links and other visualizations available when one card cannot render 3D', async () => {
  replyToApi.mockImplementation(async url => Response.json({
    status: {
      ...status(100, 0),
      celestial: { bodies: [{ id: url.includes('/coinbase/') ? 'unavailable-webgl' : 'b', tier: 'sun' }] },
    },
  }))
  render(<Overview funds={exchangeList} fundsLoaded />, { onCaughtError: () => {} })

  const alert = await screen.findByRole('alert')
  expect(within(alert).getByText('Celestial visualization unavailable')).toBeTruthy()
  expect(screen.getByRole('link', { name: /coinbase.*BTC-USDC/i })).toBeTruthy()
  expect(screen.getByRole('link', { name: /gemini.*ETH-USDC/i })).toBeTruthy()
  expect(await screen.findByTestId('celestial-visualization')).toBeTruthy()
})

describe('Overview read failures', () => {
  it('shows an exchange error instead of the empty state and retries through refreshFunds', async () => {
    const refreshFunds = vi.fn(async () => [])
    const onAddFund = vi.fn()
    const { rerender } = render(<Overview funds={[]} fundsError="Exchange list request failed (HTTP 500)" refreshFunds={refreshFunds} onAddFund={onAddFund} />)
    const alert = await screen.findByRole('alert')
    expect(within(alert).getByText(/Unable to load exchanges/)).toBeTruthy()
    expect(screen.queryByRole('region', { name: 'Get started' })).toBeNull()

    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(refreshFunds).toHaveBeenCalledTimes(1))
    rerender(<Overview funds={[]} fundsLoaded refreshFunds={refreshFunds} onAddFund={onAddFund} />)
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByText('Capital')).toBeNull()
    expect(screen.queryByText('$0.00')).toBeNull()
    const emptyCard = screen.getByRole('region', { name: 'Get started' })
    expect(within(emptyCard).getByText('Get started with your first fund')).toBeTruthy()
    expect(within(emptyCard).getAllByRole('listitem')).toHaveLength(3)
    const addBtn = within(emptyCard).getByRole('button', { name: 'Add Fund' })
    expect(addBtn.className).toContain('bg-blue-600')
    fireEvent.click(addBtn)
    expect(onAddFund).toHaveBeenCalledTimes(1)
  })

  it('hides zeroed KPI tiles and shows a single primary Retry All banner when all funds are unavailable', async () => {
    replyToApi.mockImplementation(async () => Response.json({}, { status: 503 }))
    renderOverview()
    const notice = await screen.findByRole('region', { name: 'Unavailable funds notice' })
    expect(within(notice).getByRole('status').textContent).toContain('2 funds unavailable — totals hidden until live status loads')
    expect(screen.queryByText('Capital')).toBeNull()
    expect(screen.queryByText('Unrealized P&L')).toBeNull()
    expect(screen.queryByText('$0.00')).toBeNull()

    const retryAll = within(notice).getByRole('button', { name: 'Retry All' })
    expect(retryAll.className).toContain('bg-blue-600')
    expect(within(notice).getByRole('link', { name: 'Gateway logs' }).getAttribute('href')).toBe('/gateway/logs')

    const cardRetries = screen.getAllByRole('button', { name: 'Retry' })
    expect(cardRetries).toHaveLength(2)
    for (const button of cardRetries) {
      expect(button.className).toContain('bg-gray-700')
      expect(button.className).not.toContain('bg-blue-600')
    }
  })

  it('marks a failed fund unavailable, excludes it from totals, and retries the status read', async () => {
    replyToApi.mockImplementation(async (url) => {
      if (url.includes('/coinbase/')) return Response.json({ status: status(100, 7) })
      if (url.includes('/gemini/')) return fetch.geminiFails
        ? Response.json({}, { status: 504 })
        : Response.json({ status: status(900, 90) })
      return Response.json({})
    })
    fetch.geminiFails = true

    renderOverview()
    expect(await screen.findByText('Status unavailable')).toBeTruthy()
    expect(screen.getByText('1 fund unavailable; excluded from totals.')).toBeTruthy()
    expect(screen.queryByText('Stopped')).toBeNull()
    const unavailableCard = screen.getByText('Status unavailable').closest('.bg-gray-800')
    expect(within(unavailableCard).queryByText('$0.00 USD')).toBeNull()
    const capital = screen.getByText('Capital').parentElement
    expect(within(capital).getByText('$100.00')).toBeTruthy()
    expect(within(capital).queryByText('$1,000.00')).toBeNull()

    fetch.geminiFails = false
    fireEvent.click(within(unavailableCard).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.queryByText('Status unavailable')).toBeNull())
    expect(screen.queryByText(/fund unavailable/)).toBeNull()
    expect(fetch).toHaveBeenCalledTimes(4)
  })
})

describe('Overview HTTP and realtime status snapshot arbitration (#1817)', () => {
  it('survives a delayed pre-stop HTTP reply when a stopped socket event arrives during initial load', async () => {
    let resolveCoinbaseHttp
    replyToApi.mockImplementation(async (url) => {
      if (url.includes('/coinbase/')) {
        const { promise, resolve } = Promise.withResolvers()
        resolveCoinbaseHttp = () => resolve(Response.json({
          status: {
            isRunning: true,
            position: { totalAsset: 1, totalCostBasis: 100, realizedPnL: 5 },
            market: { lastPrice: 10 },
            apy: { deployedInPosition: 100, estimatedApy: 12, availableCapital: 5 },
            health: { mode: 'ACTIVE' },
          },
        }))
        return promise
      }
      return Response.json({})
    })

    renderOverview([exchangeList[0]])
    await waitFor(() => expect(resolveCoinbaseHttp).toBeTypeOf('function'))

    // Deliver a newer stopped socket event before the delayed HTTP read resolves
    act(() => pushStatus({
          isRunning: false,
          health: { mode: 'STOPPED' },
          position: { totalAsset: 1, totalCostBasis: 100, realizedPnL: 5 },
          market: { lastPrice: 10 },
          apy: { deployedInPosition: 100, estimatedApy: 0, availableCapital: 5 },
        }))

    // Now resolve the older running HTTP response
    resolveCoinbaseHttp()

    // Stopped socket event survives the delayed HTTP response
    expect((await screen.findAllByText('Stopped')).length).toBeGreaterThan(0)
    expect(screen.queryByText('Running')).toBeNull()
  })

  it('publishes staggered ticks together and keeps the latest snapshot for each fund', async () => {
    vi.useFakeTimers()
    replyToApi.mockImplementation(async url =>
      Response.json({ status: url.includes('/coinbase/') ? status(100, 7) : status(900, 90) }))
    renderOverview()
    await act(async () => {})
    act(() => pushStatus(status(101, 7)))
    await act(async () => vi.advanceTimersByTimeAsync(400))
    act(() => pushStatus(status(901, 90), 'gemini', 'ETH-USDC'))
    act(() => pushStatus(status(102, 7)))
    expect(screen.getByText('$100.00 cost')).toBeTruthy()
    expect(screen.getByText('$900.00 cost')).toBeTruthy()
    await act(async () => vi.advanceTimersByTimeAsync(600))
    expect(screen.getByText('$102.00 cost')).toBeTruthy()
    expect(screen.getByText('$901.00 cost')).toBeTruthy()
  })

  it('allows a newer HTTP status to replace an earlier socket snapshot', async () => {
    vi.useFakeTimers()
    const funds = [exchangeList[0]]
    replyToApi.mockResolvedValue(Response.json({ status: status(100, 7) }))
    render(<Overview funds={funds} fundsLoaded />)
    await act(async () => {})
    expect(screen.getByText('Running')).toBeTruthy()
    act(() => pushStatus(status(101, 7)))
    expect(screen.queryByText('$101.00 cost')).toBeNull()

    replyToApi.mockResolvedValue(Response.json({ status: { ...status(102, 7), isRunning: false } }))
    await act(async () => {
      socket.reconnect()
      socket.reconnect()
    })
    expect(screen.getAllByText('Stopped').length).toBeGreaterThan(0)
    await act(async () => vi.advanceTimersByTimeAsync(1000))
    expect(screen.getByText('$102.00 cost')).toBeTruthy()
    expect(screen.queryByText('$101.00 cost')).toBeNull()
  })

  it('replaces running-only fields when transitioning to stopped', async () => {
    replyToApi.mockImplementation(async (url) => {
      if (url.includes('/coinbase/')) {
        return Response.json({
            status: {
              isRunning: true,
              risk: { isDrawdownPaused: true },
              ladder: { active: true },
              position: { totalAsset: 1, totalCostBasis: 100, realizedPnL: 5 },
              market: { lastPrice: 10 },
              apy: { deployedInPosition: 100, estimatedApy: 12, availableCapital: 5 },
              health: { mode: 'ACTIVE' },
            },
          })
      }
      return Response.json({})
    })

    renderOverview([exchangeList[0]])
    expect(await screen.findByText('Running')).toBeTruthy()

    // Socket delivers a stopped snapshot without running fields
    act(() => pushStatus({
          isRunning: false,
          health: { mode: 'STOPPED' },
          position: { totalAsset: 1, totalCostBasis: 100, realizedPnL: 5 },
          market: { lastPrice: 10 },
          apy: { deployedInPosition: 100, estimatedApy: 0, availableCapital: 5 },
        }))

    expect((await screen.findAllByText('Stopped')).length).toBeGreaterThan(0)
    expect(screen.queryByText('Running')).toBeNull()
  })

  it('prevents a retry from resurrecting a fund the refreshed list dropped', async () => {
    replyToApi.mockImplementation(async (url) => {
      if (url.includes('/coinbase/')) return Response.json({ status: status(100, 7) })
      return Response.json({}, { status: 504 })
    })

    renderOverview(exchangeList, { refresh: async () => [exchangeList[0]] })
    expect(await screen.findByRole('link', { name: /coinbase/i })).toBeTruthy()
    const unavailableCard = await screen.findByText('Status unavailable')
    const retryBtn = within(unavailableCard.closest('.bg-gray-800')).getByRole('button', { name: 'Retry' })

    // The refreshed list holds only coinbase.
    fireEvent.click(retryBtn)

    // Gemini card is removed and not resurrected
    await waitFor(() => expect(screen.queryByText(/gemini/i)).toBeNull())
    expect(screen.getByRole('link', { name: /coinbase/i })).toBeTruthy()
  })
})

describe('Overview status freshness and silent engine expiration', () => {
  it('expires silent running fund within STATUS_STALE_MS and probes status', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    replyToApi.mockImplementation(async (url) => {
      if (url.includes('/coinbase/')) return Response.json({ status: status(100, 7) })
      if (url.includes('/gemini/')) return Response.json({ status: status(900, 90) })
      return Response.json({})
    })

    renderOverview()
    await screen.findByText('$1,000.00')
    const runningBadges = screen.getAllByText('Running')
    expect(runningBadges.length).toBe(2)

    const geminiProbeCalls = () => fetch.mock.calls.filter(([url]) => url.includes('/gemini/regime/status')).length
    const initialGeminiCalls = geminiProbeCalls()

    // Advance to just before STATUS_STALE_MS
    await act(async () => { vi.advanceTimersByTime(STATUS_STALE_MS - 1000) })
    expect(screen.getAllByText('Running').length).toBe(2)
    expect(geminiProbeCalls()).toBe(initialGeminiCalls)

    // Advance past STATUS_STALE_MS
    await act(async () => { vi.advanceTimersByTime(1000) })
    expect(geminiProbeCalls()).toBeGreaterThan(initialGeminiCalls)
  })

  it('handles offline success: removes running indication and shows Stopped without error', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let geminiCalls = 0
    replyToApi.mockImplementation(async (url) => {
      if (url.includes('/coinbase/')) return Response.json({ status: status(100, 7) })
      if (url.includes('/gemini/')) {
        geminiCalls++
        if (geminiCalls > 1) {
          // Probe returns stopped status
          return Response.json({
              status: {
                isRunning: false,
                position: { totalAsset: 1, totalCostBasis: 900, realizedPnL: 90 },
                market: { lastPrice: 10 },
                apy: { deployedInPosition: 900, estimatedApy: 0, availableCapital: 0 },
                health: { mode: 'STOPPED' },
              },
            })
        }
        return Response.json({ status: status(900, 90) })
      }
      return Response.json({})
    })

    renderOverview()
    await screen.findByText('$1,000.00')
    expect(screen.getAllByText('Running').length).toBe(2)

    await act(async () => { vi.advanceTimersByTime(STATUS_STALE_MS) })
    await waitFor(() => expect(screen.getAllByText('Running').length).toBe(1))
    expect(screen.getAllByText('Stopped').length).toBeGreaterThan(0)
    expect(screen.queryByText('Status probe failed')).toBeNull()
  })

  it('handles probe failure: retains last financial values with stale label, excludes from totals, and retries inline', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let geminiCalls = 0
    replyToApi.mockImplementation(async (url) => {
      if (url.includes('/coinbase/')) return Response.json({ status: status(100, 7) })
      if (url.includes('/gemini/')) {
        geminiCalls++
        if (geminiCalls > 1 && fetch.geminiFails) {
          return Response.json({ error: 'Gateway timeout' }, { status: 504 })
        }
        return Response.json({ status: status(900, 90) })
      }
      return Response.json({})
    })
    fetch.geminiFails = true

    renderOverview()
    await screen.findByText('$1,000.00')
    expect(screen.getAllByText('Running').length).toBe(2)

    // Trigger silence and failed probe
    await act(async () => { vi.advanceTimersByTime(STATUS_STALE_MS) })
    expect(await screen.findByText('Status stale')).toBeTruthy()
    expect(screen.getByText('Status probe failed')).toBeTruthy()

    // Gemini last financial data is retained
    expect(screen.getByText('$900.00 cost')).toBeTruthy()

    // Excluded from totals
    expect(screen.getByText('1 fund unavailable; excluded from totals.')).toBeTruthy()
    const capital = screen.getByText('Capital').parentElement
    expect(within(capital).getByText('$100.00')).toBeTruthy()
    expect(within(capital).queryByText('$1,000.00')).toBeNull()

    // Retry inline
    fetch.geminiFails = false
    const geminiCard = screen.getByText('Status probe failed').closest('.bg-gray-800')
    fireEvent.click(within(geminiCard).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.queryByText('Status stale')).toBeNull())
    expect(screen.queryByText('Status probe failed')).toBeNull()
    expect(within(capital).getByText('$1,000.00')).toBeTruthy()
  })

  it('two funds age independently; one active fund does not refresh another silent fund', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let geminiProbeCalled = false
    replyToApi.mockImplementation(async (url) => {
      if (url.includes('/coinbase/')) return Response.json({ status: status(100, 7) })
      if (url.includes('/gemini/')) {
        if (geminiProbeCalled) {
          return Response.json({}, { status: 503 })
        }
        return Response.json({ status: status(900, 90) })
      }
      return Response.json({})
    })

    renderOverview()
    await screen.findByText('$1,000.00')
    expect(screen.getAllByText('Running').length).toBe(2)

    // At 15s, coinbase emits a fresh status via socket
    await act(async () => { vi.advanceTimersByTime(15000) })
    act(() => pushStatus(status(105, 8)))

    // At 30s, gemini has had 30s of silence, while coinbase only had 15s
    geminiProbeCalled = true
    await act(async () => { vi.advanceTimersByTime(15000) })

    // Gemini expired and probed (probe failed -> stale)
    expect(await screen.findByText('Status stale')).toBeTruthy()

    // Coinbase is still running and healthy
    expect(screen.getAllByText('Running').length).toBe(1)
  })

  it('does not treat another fund update as fresh evidence for a cached silent fund', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let geminiReads = 0
    replyToApi.mockImplementation(async (url) => {
      if (url.includes('/coinbase/')) return Response.json({ status: status(100, 7) })
      if (url.includes('/gemini/')) {
        if (++geminiReads > 1) return Response.json({}, { status: 503 })
        return Response.json({ status: status(900, 90) })
      }
      return Response.json({})
    })
    renderOverview()
    await screen.findByText('$1,000.00')
    act(() => {
      pushStatus(status(100, 7))
      pushStatus(status(900, 90), 'gemini', 'ETH-USDC')
    })
    await act(async () => { vi.advanceTimersByTime(15000) })
    act(() => pushStatus(status(105, 8)))
    await act(async () => { vi.advanceTimersByTime(15000) })
    expect(await screen.findByText('Status stale')).toBeTruthy()
    expect(geminiReads).toBe(2)
    act(() => pushStatus(status(106, 8)))
    expect(screen.getByText('Status stale')).toBeTruthy()
    expect(screen.getByText('1 fund unavailable; excluded from totals.')).toBeTruthy()
  })
})

it('renders and totals the ready fund while another status read is pending', async () => {
  let resolveSlow
  replyToApi.mockImplementation(async url => {
    if (url.includes('/gemini/')) {
      const { promise, resolve } = Promise.withResolvers()
      resolveSlow = resolve
      return promise
    }
    return Response.json({ status: status(100, 7) })
  })

  render(<Overview funds={exchangeList} fundsLoaded refreshFunds={vi.fn()} />)
  expect(await screen.findByText('Running')).toBeTruthy()
  expect(screen.getByText('Loading status…')).toBeTruthy()
  expect(screen.getByText('Waiting for 1 fund to report status. Totals reflect loaded funds.')).toBeTruthy()
  expect(within(screen.getByText('Capital').parentElement).getByText('$100.00')).toBeTruthy()

  await act(async () => resolveSlow(Response.json({ status: status(900, 90) })))
  expect(screen.queryByText('Loading status…')).toBeNull()
  expect(within(screen.getByText('Capital').parentElement).getByText('$1,000.00')).toBeTruthy()
})

it('shows position.cyclesCompleted, not celestial bodiesCompleted, and stopped maxCycleBuys', async () => {
  replyToApi.mockImplementation(async () => Response.json({
    status: {
      ...status(100, 0),
      isRunning: false,
      position: { totalAsset: 1, totalCostBasis: 100, realizedPnL: 0, cyclesCompleted: 4, cycleBuys: 2 },
      celestial: { bodiesCompleted: 11, bodiesActive: 0, bodies: [] },
      apy: { engineStartTime: 1, elapsedDays: 2, cyclesPerDay: 1 },
      config: { maxCycleBuys: 5 },
    },
  }))
  render(<Overview funds={[exchangeList[0]]} fundsLoaded />)
  await screen.findByText('Cycles: 4')
  expect(screen.getByText((_, el) => el?.tagName === 'SPAN' && el.textContent === 'Buys 2/5')).toBeTruthy()
})

it('shows the same server-valued Unrealized P&L as the position card for a stopped fund (#2642)', async () => {
  // A browser recomputation (3 x $70 - $160 = +$50.00) must not reach the page:
  // the server valued the held position at its own price as +$47.25.
  const stopped = {
    isRunning: false,
    health: { mode: 'STOPPED' },
    position: { totalAsset: 3, totalCostBasis: 160, avgCostBasis: 160 / 3, realizedPnL: 40, realizedAssetPnL: 0.5, unrealizedPnL: 47.25 },
    market: { lastPrice: 70, stale: true },
    apy: { capitalBasis: 1000, deployedInPosition: 160, elapsedDays: 365 },
  }
  replyToApi.mockImplementation(async () => Response.json({ status: stopped }))
  render(<Overview funds={[exchangeList[0]]} fundsLoaded />)
  await screen.findAllByText('Stopped')
  // The last label is the fund card's (the first is the page summary).
  const overviewLabel = screen.getAllByText('Unrealized P&L').at(-1)
  expect(overviewLabel.nextElementSibling.textContent).toBe('+$47.25')
  expect(screen.queryByText('+$50.00')).toBeNull()

  const card = render(
    <PositionCard
      position={stopped.position} apy={stopped.apy} market={stopped.market} config={{}}
      asset="BTC" isDryRun={false} exchange="coinbase" pairQuery="?pair=BTC-USDC"
    />,
  )
  const cardLabel = within(card.container).getByText('Unrealized P&L')
  expect(cardLabel.nextElementSibling.textContent).toBe('+$47.25')
})


it('uses the same fee-inclusive target gain as the Open Orders total', async () => {
  const tp = { orderId: 'tp', type: 'body_tp', status: 'open', placedAt: 1, size: 0.9, price: 110,
    estPnl: 8.901, estCostBasis: 90, estHoldback: 0.1, estSellFee: 0.099 }
  const snapshot = { ...status(100, 0), celestial: { expectedGainAtTarget: tp.estPnl,
    bodies: [{ id: 'body', tier: 'satellite', tpOrderId: 'tp', tpPrice: 110, avgPrice: 100, assetOnOrder: 0.9 }] } }
  replyToApi.mockImplementation(async () => Response.json({ status: snapshot }))
  renderOverview([exchangeList[0]])
  const gain = await screen.findByText('+$8.90 at target')
  const orders = render(<OpenOrdersTable pendingOrdersList={[tp]} celestialBodies={snapshot.celestial.bodies}
    openSearchId="" asset="BTC" priceDecimals={2} />)
  const totalsRow = within(orders.container).getByText('Totals').closest('tr')
  expect(within(totalsRow).getByText(gain.textContent.replace(' at target', ''))).toBeTruthy()
})

it('chips a drawdown-paused fund and its ledger gap, and leaves a healthy card alone', async () => {
  replyToApi.mockImplementation(async url => Response.json({ status: url.includes('/coinbase/')
    ? { ...status(100, 1), risk: { isDrawdownPaused: true }, positionCoverage: { hasLedgerGap: true } }
    : status(900, 1) }))
  renderOverview()

  await screen.findByText('Buys blocked: drawdown pause')
  await waitFor(() => expect(screen.getAllByText('Running')).toHaveLength(2))
  expect(screen.getAllByText(/Buys blocked/)).toHaveLength(1)
  expect(screen.getAllByText('Ledger gap')).toHaveLength(1)
})

it('names the quote currency on a EUR fund card instead of dollars', async () => {
  const snapshot = status(100, 42)
  snapshot.apy.capitalBasis = 500
  replyToApi.mockImplementation(async () => Response.json({ status: snapshot }))
  renderOverview([{ name: 'coinbase', pair: 'BTC-EUR' }])

  const card = (await screen.findByText('100.00 EUR cost')).closest('.rounded-lg')
  expect(within(card).getByText('10.00 EUR')).toBeTruthy()
  expect(within(card).getByText('Total Realized (EUR + Reserves)', { exact: false })).toBeTruthy()
  expect(card.textContent).not.toContain('$')
})

it('shows unpriced reserves and total return while keeping realized quote income visible', async () => {
  const snapshot = {
    isRunning: false,
    health: { mode: 'STOPPED' },
    position: { realizedAssetPnL: -0.5 },
    market: { lastPrice: 0 },
    apy: { capitalBasis: 1000, priceUnknown: true, realizedReturn: 42, totalReturn: 42, reservesValue: 0 },
  }
  replyToApi.mockImplementation(async () => Response.json({ status: snapshot }))
  renderOverview([exchangeList[0]])
  await screen.findAllByText('Stopped')
  for (const label of screen.getAllByText('Total Return')) {
    expect(label.nextElementSibling.textContent).toBe('Price unavailable')
  }
  expect(screen.getAllByText(/-0\.5\d* BTC \(price unavailable\)/)).toHaveLength(2)
  expect(screen.getAllByText('$42.00 USDC')).toHaveLength(2)

  const { container } = render(<PositionCard position={snapshot.position} apy={snapshot.apy} market={snapshot.market}
    config={{}} asset="BTC" exchange="coinbase" />)
  // Holdback value, Combined Value and Total Return; the empty position still values at $0.
  expect(within(container).getAllByText('Price unavailable')).toHaveLength(3)
  expect(within(container).getByText('+$42.00')).toBeTruthy()
})

describe('Overview funds priced from their last fill', () => {
  const lastFill = (extra = {}) => ({
    isRunning: false,
    health: { mode: 'STOPPED' },
    position: { totalAsset: 3, totalCostBasis: 160, realizedPnL: 40, unrealizedPnL: 47.25 },
    market: { lastPrice: 70, stale: true },
    apy: { capitalBasis: 1000, deployedInPosition: 160, realizedReturn: 40, totalReturn: 87, availableCapital: 5 },
    ...extra,
  })

  it('keeps a stopped fund in the totals without a stale pill', async () => {
    replyToApi.mockImplementation(async () => Response.json({ status: lastFill() }))
    renderOverview([exchangeList[0]])
    await screen.findAllByText('Stopped')
    expect(within(screen.getByText('Capital').parentElement).getByText('$160.00')).toBeTruthy()
    expect(screen.queryByText('Status stale')).toBeNull()
    expect(screen.queryByText(/unavailable; excluded from totals/)).toBeNull()
    expect(screen.getByText('as of last fill')).toBeTruthy()
    expect(within(screen.getByText('Total Realized (USD + Reserves)').parentElement).getByText('+$40.00')).toBeTruthy()
  })

  it('keeps a closed fund realized P&L in the totals', async () => {
    replyToApi.mockImplementation(async () => Response.json({
      status: lastFill({ lifecycle: { lifecycle: 'closed' }, position: { totalAsset: 0, totalCostBasis: 0, realizedPnL: 40 } }),
    }))
    renderOverview([exchangeList[0]])
    await screen.findByRole('heading', { name: 'Closed Funds' })
    expect(within(screen.getByText('Total Realized (USD + Reserves)').parentElement).getByText('+$40.00')).toBeTruthy()
    expect(screen.queryByText(/unavailable; excluded from totals/)).toBeNull()
  })

  it('qualifies the Unrealized P&L summary when a held position has no price', async () => {
    replyToApi.mockImplementation(async () => Response.json({
      status: lastFill({ market: { lastPrice: 0 }, position: { totalAsset: 3, totalCostBasis: 160, unrealizedPnL: 0 }, apy: { priceUnknown: true } }),
    }))
    renderOverview([exchangeList[0]])
    await screen.findAllByText('Stopped')
    expect(screen.getByText('excludes unpriced funds')).toBeTruthy()
  })
})

it('keeps the configured Buys limit after the engine goes down', async () => {
  replyToApi.mockImplementation(async () => Response.json({
    status: {
      ...status(100, 0),
      position: { totalAsset: 1, totalCostBasis: 100, realizedPnL: 0, cycleBuys: 2 },
      apy: { engineStartTime: 1, elapsedDays: 2, cyclesPerDay: 1 },
      config: { maxCycleBuys: 5 },
    },
  }))
  render(<Overview funds={[exchangeList[0]]} fundsLoaded />)
  await screen.findByText('Running')
  act(() => emit('regime:state', { exchange: 'coinbase', pair: 'BTC-USDC', isRunning: false, engineDown: true }))
  expect(screen.getByText('Unreachable')).toBeTruthy()
  expect(screen.getByText((_, el) => el?.tagName === 'SPAN' && el.textContent === 'Buys 2/5')).toBeTruthy()
})

it('shows Price unavailable for Unrealized P&L on a held position with no price', () => {
  const { container } = render(<PositionCard position={{ totalAsset: 1, totalCostBasis: 100, unrealizedPnL: 0 }}
    apy={{ priceUnknown: true }} market={{ lastPrice: 0 }} config={{}} asset="BTC" exchange="coinbase" />)
  expect(within(container).getByText('Unrealized P&L').nextElementSibling.textContent).toBe('Price unavailable')
})

it('renders summary and card skeletons during initial load', () => {
  const { container } = render(<Overview funds={[]} fundsLoaded={false} />)
  expect(screen.getByRole('status').textContent).toContain('Loading funds...')
  expect(container.querySelectorAll('.motion-safe\\:animate-pulse').length).toBeGreaterThan(0)
})

it('hides the zeroed aggregate summary bar when no funds are configured and offers a guided Add Fund CTA', () => {
  const onAddFund = vi.fn()
  render(<Overview funds={[]} fundsLoaded onAddFund={onAddFund} />)
  expect(screen.queryByText('Capital')).toBeNull()
  expect(screen.queryByText('Unrealized P&L')).toBeNull()
  const emptyCard = screen.getByRole('region', { name: 'Get started' })
  expect(within(emptyCard).getByText('Get started with your first fund')).toBeTruthy()
  fireEvent.click(within(emptyCard).getByRole('button', { name: 'Add Fund' }))
  expect(onAddFund).toHaveBeenCalledTimes(1)
})

it('reserves FundCard skeleton geometry while a fund status read is pending', async () => {
  replyToApi.mockImplementation(() => new Promise(() => {}))
  render(<Overview funds={[exchangeList[0]]} fundsLoaded />)
  const loadingText = screen.getByText('Loading status…')
  const card = loadingText.closest('.min-h-80')
  expect(card).toBeTruthy()
  expect(card.querySelectorAll('.motion-safe\\:animate-pulse').length).toBeGreaterThan(0)
})

it('renders offline fund cards with formatted exchange names, icon badges, guidance copy, and Retry/Config/Logs footer', async () => {
  mockApi(['GET /api/cryptocom/regime/status?pair=CRO_USD'], async () => Response.json({}, { status: 503 }))
  render(<Overview funds={[{ name: 'cryptocom', pair: 'CRO_USD' }]} fundsLoaded />)

  const statusPill = await screen.findByText('Status unavailable')
  const card = statusPill.closest('.bg-gray-800')
  expect(within(card).getByText('Crypto.com')).toBeTruthy()
  expect(within(card).getByText('CRO_USD')).toBeTruthy()
  expect(within(card).getByText('Engine offline. Check configuration or logs, then retry.')).toBeTruthy()
  expect(within(card).getByRole('link', { name: /Crypto\.com.*CRO_USD/ }).getAttribute('href')).toBe('/cryptocom/CRO_USD')
  expect(within(card).getByRole('button', { name: 'Retry' })).toBeTruthy()
  expect(within(card).getByRole('link', { name: 'Config' }).getAttribute('href')).toBe('/cryptocom/CRO_USD/config')
  expect(within(card).getByRole('link', { name: 'Logs' }).getAttribute('href')).toBe('/cryptocom/CRO_USD/logs')
})

describe('Overview 1 Hz tick memoization and layout read isolation', () => {
  it('skips unchanged rows, closed cards, toolbar renders, and overflow layout reads on a single-fund tick in Table view', async () => {
    vi.stubGlobal('ResizeObserver', class MockResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    })
    window.history.replaceState({}, '', '/?view=table')

    const funds = [
      { name: 'coinbase', pair: 'BTC-USDC' },
      { name: 'gemini', pair: 'ETH-USDC' },
      { name: 'coinbase', pair: 'BTC-EUR' },
    ]
    replyToApi.mockImplementation(async (url) => {
      if (url.includes('BTC-EUR')) {
        return Response.json({
          status: {
            ...status(0, 42),
            isRunning: false,
            lifecycle: { lifecycle: 'closed' },
            health: { mode: 'STOPPED' },
            position: { totalAsset: 0, totalCostBasis: 0, realizedPnL: 42, cyclesCompleted: 5 },
          },
        })
      }
      if (url.includes('/gemini/')) {
        return Response.json({ status: status(900, 90) })
      }
      return Response.json({ status: status(100, 7) })
    })

    const deriveSpy = vi.spyOn(deriveEntryBlockModule, 'deriveEntryBlock')
    renderOverview(funds)

    const tableRegion = await screen.findByRole('region', { name: 'Active funds comparison table' })
    await within(tableRegion).findByText('$100.00')
    await within(tableRegion).findByText('$900.00')
    await screen.findByRole('heading', { name: 'Closed Funds' })

    // Instrument ScrollableTableRegion layout metric getters to detect forced layout reads
    let layoutReads = 0
    for (const [prop, val] of [
      ['scrollWidth', 900],
      ['clientWidth', 600],
      ['scrollHeight', 200],
      ['clientHeight', 200],
    ]) {
      Object.defineProperty(tableRegion, prop, {
        configurable: true,
        get() {
          layoutReads += 1
          return val
        },
      })
    }

    const beforeLinks = { ...renderCounts.links }
    const beforeToolbar = renderCounts.toolbar
    deriveSpy.mockClear()
    layoutReads = 0

    vi.useFakeTimers()
    act(() => {
      pushStatus(status(125, 9), 'coinbase', 'BTC-USDC')
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000)
    })

    // Updated value is rendered for the ticking fund
    expect(within(tableRegion).getByText('$125.00')).toBeTruthy()

    // Only 1 card projection was recomputed
    expect(deriveSpy).toHaveBeenCalledTimes(1)

    // Only the ticking fund's row re-rendered; unchanged active row and closed card skipped
    expect(renderCounts.links['/coinbase/BTC-USDC']).toBe(beforeLinks['/coinbase/BTC-USDC'] + 1)
    expect(renderCounts.links['/gemini/ETH-USDC']).toBe(beforeLinks['/gemini/ETH-USDC'])
    expect(renderCounts.links['/coinbase/BTC-EUR']).toBe(beforeLinks['/coinbase/BTC-EUR'])

    // Toolbar skipped re-rendering because triageCounts and activeExchanges were unchanged
    expect(renderCounts.toolbar).toBe(beforeToolbar)

    // ScrollableTableRegion performed zero layout reads on the 1 Hz tick
    expect(layoutReads).toBe(0)
  })

  it('skips FleetBulkActionBar, unchanged FundCard, and card PanelErrorBoundary renders on quiet and single-fund 1-second ticks', async () => {
    const funds = [
      { name: 'coinbase', pair: 'BTC-USDC' },
      { name: 'gemini', pair: 'ETH-USDC' },
      { name: 'coinbase', pair: 'BTC-EUR' },
    ]
    const initialCelestial = { enabled: true, bodies: [{ id: 'sun-1', tier: 'sun', costBasis: 900 }] }
    const initialPendingOrders = [{ id: 'ord-1', side: 'BUY' }]
    replyToApi.mockImplementation(async (url) => {
      if (url.includes('BTC-EUR')) {
        return Response.json({
          status: {
            ...status(0, 42),
            isRunning: false,
            lifecycle: { lifecycle: 'closed' },
            health: { mode: 'STOPPED' },
            position: { totalAsset: 0, totalCostBasis: 0, realizedPnL: 42, cyclesCompleted: 5 },
          },
        })
      }
      if (url.includes('/gemini/')) {
        return Response.json({
          status: {
            ...status(900, 90),
            celestial: initialCelestial,
            pendingOrders: initialPendingOrders,
          },
        })
      }
      return Response.json({ status: status(100, 7) })
    })

    renderOverview(funds)
    await screen.findByText('$100.00 cost')
    await screen.findByTestId('celestial-visualization')
    await screen.findByRole('heading', { name: 'Closed Funds' })

    // Select one active fund so FleetBulkActionBar is actively mounted and visible
    fireEvent.click(screen.getByLabelText('Select Coinbase BTC-USDC'))
    expect(screen.getByText('1 selected')).toBeTruthy()

    const boundaryRenderSpy = vi.spyOn(PanelErrorBoundary.prototype, 'render')
    const beforeLinks = { ...renderCounts.links }
    const beforeBulk = renderCounts.bulkActionBar
    boundaryRenderSpy.mockClear()

    vi.useFakeTimers()

    // Quiet 1-second heartbeat with identical displayed fields and an unread raw status field
    act(() => {
      pushStatus({ ...status(100, 7), heartbeatSeq: 2 }, 'coinbase', 'BTC-USDC')
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000)
    })

    expect(renderCounts.bulkActionBar).toBe(beforeBulk)
    expect(renderCounts.links['/coinbase/BTC-USDC']).toBe(beforeLinks['/coinbase/BTC-USDC'])
    expect(renderCounts.links['/gemini/ETH-USDC']).toBe(beforeLinks['/gemini/ETH-USDC'])
    expect(renderCounts.links['/coinbase/BTC-EUR']).toBe(beforeLinks['/coinbase/BTC-EUR'])
    expect(boundaryRenderSpy).toHaveBeenCalledTimes(0)

    // Real single-fund update re-renders only that fund's card and boundary, not siblings or bulk bar
    act(() => {
      pushStatus(status(125, 9), 'coinbase', 'BTC-USDC')
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000)
    })

    expect(screen.getByText('$125.00 cost')).toBeTruthy()
    expect(renderCounts.bulkActionBar).toBe(beforeBulk)
    expect(renderCounts.links['/coinbase/BTC-USDC']).toBe(beforeLinks['/coinbase/BTC-USDC'] + 1)
    expect(renderCounts.links['/gemini/ETH-USDC']).toBe(beforeLinks['/gemini/ETH-USDC'])
    expect(renderCounts.links['/coinbase/BTC-EUR']).toBe(beforeLinks['/coinbase/BTC-EUR'])
    expect(boundaryRenderSpy).toHaveBeenCalledTimes(1)

    // Nested celestial reference change emits a new card and updates the visualization
    boundaryRenderSpy.mockClear()
    const nextCelestial = {
      enabled: true,
      bodies: [
        { id: 'sun-1', tier: 'sun', costBasis: 900 },
        { id: 'planet-1', tier: 'planet', costBasis: 100 },
      ],
    }
    act(() => {
      pushStatus({
        ...status(900, 90),
        celestial: nextCelestial,
        pendingOrders: [{ id: 'ord-1', side: 'BUY' }, { id: 'ord-2', side: 'SELL' }],
      }, 'gemini', 'ETH-USDC')
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000)
    })

    const viz = screen.getByTestId('celestial-visualization')
    expect(viz.dataset.bodies).toBe('2')
    expect(viz.dataset.orders).toBe('2')
    expect(renderCounts.links['/gemini/ETH-USDC']).toBe(beforeLinks['/gemini/ETH-USDC'] + 1)
    expect(renderCounts.links['/coinbase/BTC-USDC']).toBe(beforeLinks['/coinbase/BTC-USDC'] + 1)
    expect(renderCounts.links['/coinbase/BTC-EUR']).toBe(beforeLinks['/coinbase/BTC-EUR'])
    expect(renderCounts.bulkActionBar).toBe(beforeBulk)
  })

  it('skips FleetComparisonTable and FleetBulkActionBar renders on off-filter 1-second ticks in Table mode', async () => {
    vi.stubGlobal('ResizeObserver', class MockResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    })
    window.history.replaceState({}, '', '/?view=table')

    const funds = [
      { name: 'coinbase', pair: 'BTC-USDC' },
      { name: 'gemini', pair: 'ETH-USDC' },
    ]
    replyToApi.mockImplementation(async (url) => (
      url.includes('/gemini/')
        ? Response.json({ status: status(900, 90) })
        : Response.json({ status: status(100, 7) })
    ))

    renderOverview(funds)
    const tableRegion = await screen.findByRole('region', { name: 'Active funds comparison table' })
    await within(tableRegion).findByText('$100.00')
    await within(tableRegion).findByText('$900.00')

    // Filter to Coinbase and select the visible fund so both table and bulk bar are active
    fireEvent.change(screen.getByLabelText('Filter by exchange'), { target: { value: 'coinbase' } })
    expect(within(tableRegion).queryByText('ETH-USDC')).toBeNull()
    fireEvent.click(screen.getByLabelText('Select Coinbase BTC-USDC'))
    expect(screen.getByText('1 selected')).toBeTruthy()

    const beforeTable = renderCounts.comparisonTable
    const beforeBulk = renderCounts.bulkActionBar
    const beforeLinks = { ...renderCounts.links }

    vi.useFakeTimers()
    act(() => {
      pushStatus(status(950, 95), 'gemini', 'ETH-USDC')
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000)
    })

    expect(renderCounts.comparisonTable).toBe(beforeTable)
    expect(renderCounts.bulkActionBar).toBe(beforeBulk)
    expect(renderCounts.links['/coinbase/BTC-USDC']).toBe(beforeLinks['/coinbase/BTC-USDC'])
  })

  it('prunes stale selections immediately when a selected fund becomes unreachable', async () => {
    replyToApi.mockImplementation(async (url) => (
      url.includes('/gemini/')
        ? Response.json({ status: status(900, 90) })
        : Response.json({ status: status(100, 7) })
    ))

    renderOverview()
    await screen.findByText('$100.00 cost')

    fireEvent.click(screen.getByLabelText('Select Coinbase BTC-USDC'))
    expect(screen.getByText('1 selected')).toBeTruthy()

    act(() => {
      emit('regime:state', {
        exchange: 'coinbase',
        pair: 'BTC-USDC',
        isRunning: false,
        engineDown: true,
      })
    })

    expect(screen.queryByText('1 selected')).toBeNull()
  })

  it('renders CelestialLoadingShell compact fallback while suspended and omits pointer-events-none wrapper when mounted', async () => {
    const { promise: celestialPromise, resolve: resolveCelestial } = Promise.withResolvers()
    renderCounts.suspendCelestial = celestialPromise
    replyToApi.mockImplementation(async () => ({
      status: {
        ...status(100, 5),
        celestial: { enabled: true, bodies: [{ id: 'sun-1', tier: 'sun', costBasis: 100 }] },
      },
    }))

    renderOverview([{ name: 'coinbase', pair: 'BTC-USDC' }])
    const shell = await screen.findByTestId('celestial-loading-shell')
    expect(shell.dataset.compact).toBe('true')
    expect(within(shell).getByTestId('celestial-loading-frame').style.aspectRatio.replace(/\s+/g, '')).toBe('16/10')

    await act(async () => {
      renderCounts.suspendCelestial = null
      resolveCelestial()
      await Promise.resolve()
    })

    const viz = await screen.findByTestId('celestial-visualization')
    expect(viz.dataset.compact).toBe('true')
    expect(viz.closest('.pointer-events-none')).toBeNull()
  })

  it('renders a shared MotionPauseButton in the Overview header when compact celestial previews are visible and omits it when none are shown', async () => {
    replyToApi.mockImplementation(async () => ({
      status: {
        ...status(100, 5),
        celestial: { enabled: true, bodies: [{ id: 'sun-1', tier: 'sun', costBasis: 100 }] },
      },
    }))

    renderOverview([{ name: 'coinbase', pair: 'BTC-USDC' }])
    await screen.findByTestId('celestial-visualization')

    const pauseBtn = screen.getByRole('button', { name: 'Pause motion' })
    expect(pauseBtn.getAttribute('aria-pressed')).toBe('false')
    expect(pauseBtn.closest('[data-testid="celestial-visualization"]')).toBeNull()

    fireEvent.click(pauseBtn)
    expect(screen.getByRole('button', { name: 'Paused' }).getAttribute('aria-pressed')).toBe('true')
    expect(window.localStorage.getItem('celestial-motion-paused')).toBe('true')

    // Switching to Table view hides compact previews and hides the header pause toggle
    fireEvent.click(screen.getByRole('button', { name: 'Table' }))
    expect(screen.queryByRole('button', { name: /Pause motion|Paused/ })).toBeNull()
  })
})


it('focuses the fund search after the empty state resets the filters', async () => {
  renderOverview()
  const search = await screen.findByLabelText('Search funds by pair or asset')
  fireEvent.change(search, { target: { value: 'no-such-fund' } })
  const title = screen.getByText('No funds match the active filters')
  const reset = within(title.parentElement).getByRole('button', { name: 'Reset filters' })
  reset.focus()
  fireEvent.click(reset)
  expect(search.value).toBe('')
  expect(document.activeElement).toBe(search)
})

it('stacks unavailable and pending card status badges below the identity link with a 44px mobile touch target', async () => {
  const pendingStatus = Promise.withResolvers()
  replyToApi.mockImplementation(async url => {
    if (url.includes('/coinbase/')) return Response.json({}, { status: 503 })
    return pendingStatus.promise
  })

  renderOverview([
    { name: 'coinbase', pair: 'BTC-USDC' },
    { name: 'gemini', pair: 'ETH-USDC' },
  ])

  const unavailableBadge = await screen.findByText('Status unavailable')
  const unavailableLink = screen.getByRole('link', { name: /Coinbase.*BTC-USDC/ })
  expect(unavailableLink.className).toContain('min-h-11')
  expect(unavailableLink.className).toContain('md:pointer-fine:min-h-6')
  expect(unavailableLink.parentElement).not.toBe(unavailableBadge.parentElement)
  expect(unavailableLink.parentElement.className).not.toContain('flex-nowrap')
  expect(unavailableBadge.parentElement.className).toContain('flex-wrap')

  const pendingLabel = screen.getByText('Loading status…')
  const pendingLink = screen.getByRole('link', { name: /Gemini.*ETH-USDC/ })
  expect(pendingLink.className).toContain('min-h-11')
  expect(pendingLink.className).toContain('md:pointer-fine:min-h-6')
  expect(pendingLink.parentElement).not.toBe(pendingLabel.closest('div'))
  expect(pendingLabel.closest('div').className).toContain('flex-wrap')

  pendingStatus.resolve(Response.json({ status: status(100, 0) }))
})

it('engages only the hovered or keyboard-focused FundCard compact celestial preview', async () => {
  const withBody = {
    ...status(1000, 50),
    celestial: { enabled: true, bodies: [{ id: 'b-sun', tier: 'sun', costBasis: 1000 }] },
  }
  replyToApi.mockImplementation(async () => Response.json({ status: withBody }))

  renderOverview([
    { name: 'coinbase', pair: 'BTC-USDC' },
    { name: 'gemini', pair: 'ETH-USDC' },
  ])

  const previews = await screen.findAllByTestId('celestial-visualization')
  expect(previews).toHaveLength(2)
  expect(previews.map(p => p.dataset.engaged)).toEqual(['false', 'false'])

  const firstLink = screen.getByRole('link', { name: /Coinbase.*BTC-USDC/ })
  const firstCard = firstLink.closest('.bg-gray-800')
  fireEvent.pointerEnter(firstCard)
  expect(previews.map(p => p.dataset.engaged)).toEqual(['true', 'false'])

  fireEvent.pointerLeave(firstCard)
  expect(previews.map(p => p.dataset.engaged)).toEqual(['false', 'false'])

  fireEvent.focus(firstLink)
  expect(previews.map(p => p.dataset.engaged)).toEqual(['true', 'false'])

  fireEvent.blur(firstLink, { relatedTarget: document.body })
  expect(previews.map(p => p.dataset.engaged)).toEqual(['false', 'false'])
})

it('returns FundCard preview to idle after clicking or touch-tapping its checkbox and leaving, while preserving Tab focus transitions', async () => {
  const withBody = {
    ...status(1000, 50),
    celestial: { enabled: true, bodies: [{ id: 'b-sun', tier: 'sun', costBasis: 1000 }] },
  }
  replyToApi.mockImplementation(async () => Response.json({ status: withBody }))

  renderOverview([
    { name: 'coinbase', pair: 'BTC-USDC' },
    { name: 'gemini', pair: 'ETH-USDC' },
  ])

  const previews = await screen.findAllByTestId('celestial-visualization')
  expect(previews.map(p => p.dataset.engaged)).toEqual(['false', 'false'])

  const firstLink = screen.getByRole('link', { name: /Coinbase.*BTC-USDC/ })
  const firstCard = firstLink.closest('.bg-gray-800')
  const firstCheckbox = within(firstCard).getByRole('checkbox')

  // Mouse hover -> click checkbox -> pointer leaves while checkbox stays focused.
  fireEvent.pointerEnter(firstCard, { pointerType: 'mouse' })
  expect(previews.map(p => p.dataset.engaged)).toEqual(['true', 'false'])

  fireEvent.pointerDown(firstCheckbox, { pointerType: 'mouse' })
  fireEvent.mouseDown(firstCheckbox)
  firstCheckbox.focus()
  fireEvent.focus(firstCheckbox)
  fireEvent.click(firstCheckbox)
  expect(firstCheckbox.checked).toBe(true)
  expect(document.activeElement).toBe(firstCheckbox)

  fireEvent.pointerLeave(firstCard, { pointerType: 'mouse' })
  expect(document.activeElement).toBe(firstCheckbox)
  expect(previews.map(p => p.dataset.engaged)).toEqual(['false', 'false'])

  // Touch tap on checkbox leaves the card idle without sticky hover or focus.
  fireEvent.pointerEnter(firstCard, { pointerType: 'touch' })
  fireEvent.pointerDown(firstCheckbox, { pointerType: 'touch' })
  firstCheckbox.focus()
  fireEvent.focus(firstCheckbox)
  fireEvent.pointerUp(firstCheckbox, { pointerType: 'touch' })
  fireEvent.click(firstCheckbox)
  fireEvent.pointerLeave(firstCard, { pointerType: 'touch' })
  expect(firstCheckbox.checked).toBe(false)
  expect(previews.map(p => p.dataset.engaged)).toEqual(['false', 'false'])

  // Pressing Tab from the pointer-focused checkbox to another control in the same card engages it.
  fireEvent.keyDown(firstCheckbox, { key: 'Tab' })
  fireEvent.blur(firstCheckbox, { relatedTarget: firstLink })
  firstLink.focus()
  fireEvent.focus(firstLink)
  expect(previews.map(p => p.dataset.engaged)).toEqual(['true', 'false'])

  // Tabbing out of the card returns it to idle.
  fireEvent.blur(firstLink, { relatedTarget: document.body })
  expect(previews.map(p => p.dataset.engaged)).toEqual(['false', 'false'])
})
