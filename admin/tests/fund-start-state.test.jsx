// A fund the engine should be running but has not started (#3735): the status
// snapshot, badge, banner and fund page controls.
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import App from '../src/App'
import StoppedBanner from '../src/components/regime/StoppedBanner'
import { getEngineStatusBadge } from '../src/components/ui/statusBadgeTones.mjs'
import { BrowserRouter } from '../src/lib/router'
import { createFundStatusOwner } from '../src/utils/regimeStatusSnapshot.mjs'
import { formatDateTime } from '../src/utils/format.mjs'
import { fakeRealtime } from './fixtures/fakeRealtime'

vi.mock('../src/components/sentinel/AlertBanner', () => ({ default: () => null }))
vi.mock('../src/components/LegacyDcaBanner', () => ({ default: () => null }))
vi.mock('../src/components/charts/RegimePriceChart', () => ({ default: () => null }))
vi.mock('../src/components/charts/VolatilityChart', () => ({ default: () => null }))
vi.mock('../src/components/charts/RegimeTimeline', () => ({ default: () => null }))
vi.mock('../src/components/celestial/CelestialVisualization', () => ({ default: () => null }))

const NEXT_RETRY = new Date(2026, 0, 2, 14, 5).getTime()
const retrying = { state: 'retrying', error: 'fetch failed', nextRetryAt: NEXT_RETRY }
const blocked = { state: 'blocked', error: 'API keys not configured for this exchange', nextRetryAt: null }
const stoppedStatus = startup => ({
  isRunning: false, isDryRun: false, health: { mode: 'STOPPED' }, position: {}, market: null,
  regime: { mode: 'HARVEST' }, pendingOrders: [], apy: {}, lifecycle: { lifecycle: 'active' },
  ...(startup ? { startup } : {}),
})

describe('status snapshot', () => {
  it('keeps the start state of a pushed stopped status and drops it once running', () => {
    const owner = createFundStatusOwner({ exchange: 'coinbase', pair: 'BTC-USDC', watch: false })
    const push = status => owner.acceptSnapshot(status, undefined, { isSocket: true })
    push(stoppedStatus(retrying))
    push(stoppedStatus(retrying))
    expect(owner.getSnapshot().startup).toEqual(retrying)
    push({ isRunning: true, isDryRun: false })
    expect(owner.getSnapshot().startup).toBeNull()
    push({ isRunning: true, market: { lastPrice: 1 } })
    expect(owner.getSnapshot().status.startup).toBeUndefined()
    push(stoppedStatus({ state: 'stopped', error: null, nextRetryAt: null }))
    expect(owner.getSnapshot().startup).toBeNull()
    owner.dispose()
  })

  it('keeps the start state of a failed status read, until a read succeeds', async () => {
    let reply = () => Response.json({ success: false, status: null, error: 'saved state is unreadable', startup: blocked }, { status: 503 })
    vi.stubGlobal('fetch', vi.fn(async () => reply()))
    const owner = createFundStatusOwner({ exchange: 'coinbase', pair: 'BTC-USDC', watch: false })
    await owner.probe()
    expect(owner.getSnapshot()).toMatchObject({ status: null, probeFailed: true, startup: blocked })
    reply = () => Response.json({ status: stoppedStatus() })
    await owner.retry()
    expect(owner.getSnapshot().startup).toBeNull()
    owner.dispose()
    vi.unstubAllGlobals()
  })
})

describe('engine status badge', () => {
  it.each([
    ['starting', 'Starting', 'info'],
    ['retrying', 'Start failed, retrying', 'warning'],
    ['blocked', 'Start blocked', 'closed'],
  ])('labels a %s fund', (state, label, tone) => {
    const startup = { state }
    expect(getEngineStatusBadge({ startup })).toMatchObject({ label, tone })
    // It outranks a draining fund and the fund list's resume-intent "running".
    expect(getEngineStatusBadge({ startup, lifecycle: 'draining' }).label).toBe(label)
    expect(getEngineStatusBadge({ startup, isRunning: true }).label).toBe(label)
    expect(getEngineStatusBadge({ startup, engineDown: true }).label).toBe('Unreachable')
    expect(getEngineStatusBadge({ startup, lifecycle: 'closed' }).label).toBe('Closed')
  })

  it('shows nothing special for a fund stopped by the operator', () => {
    expect(getEngineStatusBadge({ startup: { state: 'stopped' } }).label).toBe('Stopped')
    expect(getEngineStatusBadge({ startup: null }).label).toBe('Stopped')
  })
})

describe('start banner', () => {
  const banner = props => render(<StoppedBanner hasStatus={false} isRunning={false} hasPriceOrPosition={false} showStopped {...props} />)

  it('says when a failed start is retried, and why, without a price or position', () => {
    banner({ startup: retrying })
    const text = screen.getByRole('status').textContent
    expect(text).toContain(`Start failed, retrying at ${formatDateTime(NEXT_RETRY, 'timeInput')}`)
    expect(text).toContain('fetch failed')
    expect(text).not.toContain('Engine Stopped')
  })

  it.each([
    [blocked, 'Start blocked', 'API keys not configured'],
    [{ state: 'starting', error: null }, 'Starting', ''],
  ])('renders $state', (startup, label, error) => {
    banner({ startup })
    expect(screen.getByRole('status').textContent).toContain(label)
    expect(screen.getByRole('status').textContent).toContain(error)
  })
})

describe('fund page', () => {
  let socket
  let statusReply
  let posts
  beforeEach(() => {
    socket = fakeRealtime({ shared: true, startConnected: true })
    posts = []
    vi.stubGlobal('fetch', vi.fn(async (input, options) => {
      const url = String(input)
      if (options?.method === 'POST') {
        posts.push(url)
        return Response.json({ success: true })
      }
      if (url === '/api/exchanges') return Response.json({ exchanges: [{ name: 'coinbase', pair: 'BTC-USDC' }] })
      if (url.includes('/regime/status')) return statusReply()
      if (url.includes('/regime/fills')) return Response.json({ detailFills: [], fillCount: 0, fillCycleGroups: [] })
      return Response.json({})
    }))
    window.history.replaceState({}, '', '/coinbase/BTC-USDC')
  })
  afterEach(() => { vi.unstubAllGlobals() })

  const open = () => render(<BrowserRouter><App /></BrowserRouter>)
  const push = status => act(() => {
    socket.emit('regime:status', { exchange: 'coinbase', pair: 'BTC-USDC', status })
  })
  const button = name => screen.queryByRole('button', { name, exact: true })

  it('shows a retrying start with Stop beside Start, and Stop cancels it', async () => {
    statusReply = () => Response.json({ status: stoppedStatus(retrying) })
    open()
    await screen.findByText(/Start failed, retrying at/)
    expect(button('Start')).toBeTruthy()
    expect(screen.queryByText('Engine Stopped')).toBeNull()

    fireEvent.click(button('Stop'))
    await waitFor(() => expect(screen.queryByText(/Start failed, retrying at/)).toBeNull())
    expect(posts).toEqual(['/api/coinbase/regime/stop?pair=BTC-USDC'])
    expect(button('Stop')).toBeNull()
    expect(button('Start')).toBeTruthy()
  })

  it('follows pushed changes of the start state and clears it on a successful start', async () => {
    statusReply = () => Response.json({ status: stoppedStatus(retrying) })
    open()
    await screen.findByText(/Start failed, retrying at/)
    push(stoppedStatus(blocked))
    // The banner and the fund selector badge.
    await waitFor(() => expect(screen.getAllByText('Start blocked')).toHaveLength(2))
    expect(button('Stop')).toBeTruthy()
    push({ isRunning: true, isDryRun: false, lifecycle: { lifecycle: 'active' } })
    await waitFor(() => expect(screen.queryByText('Start blocked')).toBeNull())
  })

  it('shows an operator-stopped fund as stopped, with no Stop button', async () => {
    statusReply = () => Response.json({ status: { ...stoppedStatus({ state: 'stopped' }), market: { lastPrice: 100 } } })
    open()
    await screen.findByText('Engine Stopped')
    expect(button('Stop')).toBeNull()
  })

  it('shows Start blocked and the reason when the saved state cannot be read', async () => {
    statusReply = () => Response.json({
      success: false, status: null, error: 'Saved state is unreadable. Repair or move the file aside',
      startup: { state: 'blocked', error: 'Fund startup failed — see engine logs for details', nextRetryAt: null },
    }, { status: 503 })
    open()
    await waitFor(() => expect(screen.getAllByText('Start blocked')).toHaveLength(2))
    expect(screen.getByText(/Repair or move the file aside/)).toBeTruthy()
    expect(screen.queryByText(/Engine Unreachable|engine connection issue|engine is offline/i)).toBeNull()
  })
})
