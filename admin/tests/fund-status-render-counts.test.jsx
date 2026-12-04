// One render per status push (#2490): the admin shell follows the compact
// `regime:state` event, and a fund tab renders once per full `regime:status` push.
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react'
import App from '../src/App'
import Overview from '../src/components/Overview'
import { useFundStatus } from '../src/hooks/useFundStatus'
import { BrowserRouter } from '../src/lib/router'
import { jsonReply, mockApi } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'

HTMLDialogElement.prototype.showModal = function () { this.open = true }

const renders = vi.hoisted(() => ({ shell: 0, logs: 0, config: 0, cards: {} }))
vi.mock('../src/components/shell/FundSubNav', async () => {
  const { default: Real } = await vi.importActual('../src/components/shell/FundSubNav')
  return { default: props => { renders.shell += 1; return Real(props) } }
})
// FundCard renders one Link to its fund, so Link renders per target count card renders.
vi.mock('../src/lib/router', async () => {
  const actual = await vi.importActual('../src/lib/router')
  return { ...actual, Link: props => { renders.cards[props.to] = (renders.cards[props.to] || 0) + 1; return actual.Link(props) } }
})
vi.mock('../src/components/LogViewer', () => ({ default: () => { renders.logs += 1; return <div>Logs page</div> } }))
vi.mock('../src/components/ConfigEditor', () => ({ default: () => { renders.config += 1; return <div>Config page</div> } }))
vi.mock('../src/components/Dashboard', () => ({ default: () => null }))
vi.mock('../src/components/sentinel/AlertBanner', () => ({ default: () => null }))
vi.mock('../src/utils/productId.mjs', () => ({ getBaseCurrency: () => 'BTC', getQuoteCurrency: () => 'USDC' }))

let socket
const fund = (name, pair = 'BTC-USDC') => ({ name, pair, productId: pair, strategy: 'regime', regimeEnabled: true })
const runningStatus = (lastPrice = 60000) => ({
  isRunning: true, isDryRun: false, lifecycle: { lifecycle: 'active' },
  market: { lastPrice }, position: { totalAsset: 0.1 }, pendingOrders: [],
})
const pushStatus = (exchange, status, pair = 'BTC-USDC') =>
  act(() => socket.emit('regime:status', { exchange, pair, status: JSON.parse(JSON.stringify(status)) }))
const pushState = state => act(() => socket.emit('regime:state', { exchange: 'coinbase', pair: 'BTC-USDC', ...state }))
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })

beforeEach(() => {
  socket = fakeRealtime({ shared: true, startConnected: true })
  Object.assign(renders, { shell: 0, logs: 0, config: 0, cards: {} })
  mockApi([
    'GET /api/exchanges',
    'GET /api/coinbase/regime/status?pair=BTC-USDC',
    'GET /api/coinbase/summary?pair=BTC-USDC',
    'POST /api/coinbase/regime/stop?pair=BTC-USDC',
  ], url => {
    if (url === '/api/exchanges') return jsonReply({ exchanges: [fund('coinbase')] })
    if (url.includes('/regime/status')) return jsonReply({ status: runningStatus() })
    if (url.includes('/summary')) return jsonReply({ config: { productId: 'BTC-USDC' } })
    return jsonReply({ success: true })
  })
})
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

const mountAt = path => {
  window.history.replaceState({}, '', path)
  return render(<BrowserRouter><App /></BrowserRouter>)
}

describe('the shell follows compact state, not the full status stream', () => {
  for (const [tab, pageKey, text] of [['logs', 'logs', 'Logs page'], ['config', 'config', 'Config page']]) {
    it(`10 price-only pushes render neither the shell nor the ${tab} page`, async () => {
      mountAt(`/coinbase/BTC-USDC/${tab}`)
      await screen.findByText(text)
      await screen.findByRole('button', { name: 'Stop', exact: true })
      await settle()
      // The shell holds no subscription to the full status room.
      expect(socket.rooms.has('regime:status:coinbase:BTC-USDC')).toBe(false)
      const before = { shell: renders.shell, page: renders[pageKey] }
      for (let i = 0; i < 10; i++) await pushStatus('coinbase', runningStatus(60000 + i))
      expect(renders.shell).toBe(before.shell)
      expect(renders[pageKey]).toBe(before.page)
    })
  }

  it('Stop, lifecycle and dry-run changes update the header within one compact event', async () => {
    mountAt('/coinbase/BTC-USDC/logs')
    await screen.findByRole('button', { name: 'Stop', exact: true })
    await pushState({ isRunning: true, isDryRun: true, lifecycle: 'active' })
    expect(screen.getAllByText('DRY-RUN').length).toBeGreaterThan(0)
    await pushState({ isRunning: true, isDryRun: true, lifecycle: 'draining' })
    expect(screen.getByText('DRAINING')).toBeTruthy()
    await pushState({ isRunning: false, isDryRun: true, lifecycle: 'closed' })
    expect(screen.getByText('CLOSED')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Stop', exact: true })).toBeNull()
    await pushState({ isRunning: false, isDryRun: false, lifecycle: 'active' })
    expect(screen.getByRole('button', { name: 'Start', exact: true })).toBeTruthy()
    expect(screen.queryByText('DRY-RUN')).toBeNull()
    await pushState({ isRunning: false, engineDown: true })
    expect(await screen.findByRole('button', { name: 'Retry engine status' })).toBeTruthy()
  })

  it('the Stop button updates the header and still reloads status', async () => {
    mountAt('/coinbase/BTC-USDC/logs')
    fireEvent.click(await screen.findByRole('button', { name: 'Stop', exact: true }))
    await screen.findByRole('button', { name: 'Start', exact: true })
  })
})

describe('useFundStatus', () => {
  it('renders a consumer once per push and releases the room on unmount', async () => {
    mockApi(['GET /api/coinbase/regime/status?pair=BTC-USDC'], () => jsonReply({ status: runningStatus() }))
    let count = 0
    const { result, unmount } = renderHook(() => { count += 1; return useFundStatus('coinbase', 'BTC-USDC') })
    await settle()
    expect(result.current.status.market.lastPrice).toBe(60000)
    const before = count
    for (let i = 1; i <= 5; i++) await pushStatus('coinbase', runningStatus(60000 + i))
    expect(count).toBe(before + 5)
    expect(result.current.status.market.lastPrice).toBe(60005)
    expect(socket.rooms.has('regime:status:coinbase:BTC-USDC')).toBe(true)
    unmount()
    await settle()
    expect(socket.rooms.size).toBe(0)
  })
})

describe('Overview cards', () => {
  it('a push for fund A re-renders only the fund A card', async () => {
    const funds = [fund('coinbase'), fund('gemini')]
    mockApi([
      'GET /api/coinbase/regime/status?pair=BTC-USDC',
      'GET /api/gemini/regime/status?pair=BTC-USDC',
    ], () => jsonReply({ status: runningStatus() }))
    render(
      <BrowserRouter>
        <Overview funds={funds} fundsLoaded refreshFunds={async () => funds} onAddFund={() => {}} />
      </BrowserRouter>,
    )
    await settle()
    await screen.findAllByText(/60,000/)
    const before = { ...renders.cards }
    await pushStatus('coinbase', runningStatus(61000))
    await screen.findAllByText(/61,000/)
    expect(renders.cards['/coinbase/BTC-USDC']).toBeGreaterThan(before['/coinbase/BTC-USDC'])
    expect(renders.cards['/gemini/BTC-USDC']).toBe(before['/gemini/BTC-USDC'])
  })
})
