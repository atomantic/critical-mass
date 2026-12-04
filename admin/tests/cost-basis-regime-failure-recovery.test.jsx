import React from 'react'
import { createRequire } from 'node:module'
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import CostBasisRegime from '../src/components/CostBasisRegime'
import { mockApi } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'

const { createTransactionsReadView } = createRequire(import.meta.url)('../../src/transactions-regime-query')

afterEach(() => { cleanup(); vi.useRealTimers() })

const revisions = [
  '11111111-1111-4111-8111-111111111111:0',
  '11111111-1111-4111-8111-111111111111:1',
  '22222222-2222-4222-8222-222222222222:0',
]
const empty = { fillCount: 0, cycles: [], detailFills: [] }
const status = price => ({ isRunning: true, position: {}, market: { lastPrice: price } })
const click = label => fireEvent.click(screen.getByRole('button', { name: label }))
const revisionOf = request => new URL(request.url).searchParams.get('revision')
const isFill = request => new URL(request.url).pathname.endsWith('/regime/fills/cycles')

function fixture() {
  vi.useFakeTimers()
  const socket = fakeRealtime({ shared: true })
  const pending = []
  const route = request => {
    const gate = Promise.withResolvers()
    pending.push({ request, ...gate })
    return gate.promise
  }
  const routes = {}
  for (const pair of ['BTC-USD', 'ETH-USD']) {
    routes[`GET /api/coinbase/regime/status?pair=${pair}`] = { status: status(100) }
    routes[`GET /api/coinbase/config?pair=${pair}`] = route
    routes[`GET /api/coinbase/regime/fills/cycles?pair=${pair}`] = route
    for (const revision of revisions) {
      routes[`GET /api/coinbase/regime/fills/cycles?pair=${pair}&revision=${encodeURIComponent(revision)}`] = route
    }
  }
  const api = mockApi(routes)
  let pair = 'BTC-USD'
  const view = render(<CostBasisRegime pair={pair} />)
  const reads = () => api.calls.filter(request => !new URL(request.url).pathname.endsWith('/regime/status'))
  const pendingFill = () => pending.find(({ request }) => isFill(request)).request
  function updatePrice(price) {
    socket.emit('regime:status', { exchange: 'coinbase', pair, status: status(price) })
  }
  async function tick() {
    await act(async () => {
      socket.emit('regime:changed', { exchange: 'coinbase', pair })
      await vi.advanceTimersByTimeAsync(2000)
    })
  }
  async function respond({ aggregate = empty, price, failure } = {}) {
    await act(async () => {
      if (price !== undefined) updatePrice(price)
      for (const gate of pending.splice(0)) {
        const endpoint = isFill(gate.request) ? 'fills' : 'config'
        if (failure?.endpoint === endpoint) {
          if (failure.kind === 'transport') gate.reject(new Error('Offline'))
          else if (failure.kind === 'http') gate.resolve(new Response(null, { status: 503 }))
          else gate.resolve(new Response('Invalid JSON'))
        } else {
          gate.resolve(endpoint === 'fills' ? aggregate : { config: { productId: pair } })
        }
      }
    })
  }
  // Let the handshake and initial status probe settle without releasing the
  // held fills and config responses.
  return {
    reads, pending, pendingFill, respond, tick, socket, text: () => view.container.textContent,
    async ready() { await act(async () => {}) },
    switchFund(next) { pair = next; view.rerender(<CostBasisRegime pair={pair} />) },
    unmount: view.unmount,
  }
}

for (const count of [0, 30000]) {
  it(`re-reads successful ${count}-fill responses once per pushed change`, async () => {
    const view = fixture()
    const aggregate = {
      fillCount: count, cycles: count ? [{
        cycleId: 'cycle-1', entryCount: count, exitCount: 0,
        totalBought: count * 0.001, totalSold: 0, totalCost: count * 0.1, totalProceeds: 0,
      }] : [], detailFills: [],
    }
    await view.ready()
    expect(view.reads()).toHaveLength(2)
    await view.respond({ aggregate })
    expect(view.reads()).toHaveLength(2)
    expect(view.socket.rooms).toEqual(new Set(['regime:status:coinbase:BTC-USD']))
    for (let push = 1; push <= 3; push++) {
      await view.tick()
      expect(view.reads()).toHaveLength(2 + push)
      await view.respond({ aggregate, price: 100 + push })
      expect(view.reads()).toHaveLength(2 + push)
      expect(view.text()).toContain(`$${100 + push}`)
    }
  })
}

it('conditionally re-reads 30,000 fills on pushed changes, refreshes prices, and recovers changed or restarted ledgers', async () => {
  let fills = Array.from({ length: 30000 }, (_, i) => ({
    tradeId: `trade-${i}`, orderId: `order-${i}`, side: i % 2 ? 'sell' : 'buy',
    cycleId: `cycle-${Math.floor(i / 2)}`, timestamp: 1000 + i,
    size: 0.01, price: 100, quoteAmount: 1, netFee: 0.01,
    ...(i % 2 ? { bodyPnl: 0.1, bodyHoldbackAsset: 0.001 } : { sellOrderId: `order-${i + 1}` }),
  }))
  let revision = revisions[0]
  const ledger = createTransactionsReadView(() => fills, () => revision)
  const view = fixture()
  const aggregateRead = () => ledger.aggregates({ revision: revisionOf(view.pendingFill()) || undefined })
  await view.ready()
  expect(revisionOf(view.pendingFill())).toBeNull()
  await view.respond({ aggregate: aggregateRead() })
  for (let push = 1; push <= 2; push++) {
    await view.tick()
    expect(revisionOf(view.pendingFill())).toBe(revision)
    const unchanged = aggregateRead()
    expect(unchanged).toEqual({ unchanged: true, revision })
    expect(Buffer.byteLength(JSON.stringify(unchanged))).toBeLessThan(100)
    await view.respond({ aggregate: unchanged, price: 100 + push })
    expect(view.text()).toContain(`$${100 + push}`)
    expect(view.text()).toContain('latest 250 of 15000 cycles')
  }
  fills = [...fills, { tradeId: 'added', orderId: 'added', side: 'buy', cycleId: 'cycle-15000', timestamp: 40000, size: 1, price: 100, quoteAmount: 100 }]
  revision = revisions[1]
  await view.tick()
  await view.respond({ failure: { endpoint: 'fills', kind: 'transport' } })
  expect(view.text()).toContain('Data is stale')
  expect(view.text()).toContain('latest 250 of 15000 cycles')
  click('Refresh Now')
  expect(revisionOf(view.pendingFill())).toBe(revisions[0])
  await view.respond({ aggregate: aggregateRead(), price: 200 })
  expect(view.text()).toContain('latest 250 of 15001 cycles')
  expect(view.text()).not.toContain('Data is stale')

  revision = revisions[2]
  await view.tick()
  const restarted = aggregateRead()
  expect(restarted.unchanged).toBeUndefined()
  await view.respond({ aggregate: restarted, price: 201 })
  expect(view.text()).toContain('$201')
  view.switchFund('ETH-USD')
  expect(revisionOf(view.pendingFill())).toBeNull()
  expect(view.text()).toMatch(/Loading/)
  await view.respond()
})

it('rejects an unchanged response without an owned snapshot and retries a full read', async () => {
  const view = fixture()
  await view.ready()
  await view.respond({ aggregate: { unchanged: true, revision: 'unknown' } })
  expect(view.text()).toMatch(/Error: Fill cycles returned an invalid unchanged revision/)
  click('Retry')
  expect(revisionOf(view.pendingFill())).toBeNull()
  await view.respond()
  expect(view.text()).toContain('BTC Position')
})

it('queues one more read for changes during a batch or failed batch remainder, without releasing its reads', async () => {
  const view = fixture()
  await view.ready()
  await view.tick()
  await view.tick()
  expect(view.reads()).toHaveLength(2)
  const failed = view.pending.splice(view.pending.findIndex(({ request }) => isFill(request)), 1)[0]
  await act(async () => { failed.reject(new Error('Offline')) })
  await view.tick()
  expect(view.reads()).toHaveLength(2)
  await view.respond()
  expect(view.text()).toContain('Error: Offline')
  expect(view.reads()).toHaveLength(4)
  await view.respond()
  expect(view.text()).not.toMatch(/Error:|Data is stale/)
  expect(view.reads()).toHaveLength(4)
})

for (const kind of ['transport', 'http', 'parse']) {
  for (const endpoint of ['fills', 'config']) {
    it(`shows retry for initial ${endpoint} ${kind} failure and recovers`, async () => {
      const view = fixture()
      await view.ready()
      await view.respond({ failure: { endpoint, kind } })
      expect(view.text()).toMatch(/Error:/)
      expect(view.text()).not.toMatch(/Position|Data is stale/)
      click('Retry')
      expect(view.reads()).toHaveLength(4)
      await view.respond()
      expect(view.text()).toContain('BTC Position')
      expect(view.text()).not.toMatch(/Error:|Data is stale/)
    })
  }
}

it('retains a valid empty snapshot on stale refresh failure and explicitly recovers', async () => {
  const view = fixture()
  await view.ready()
  await view.respond({ price: 123 })
  await view.tick()
  await view.respond({ failure: { endpoint: 'fills', kind: 'parse' }, price: 999 })
  expect(view.text()).toContain('Data is stale')
  expect(view.text()).toContain('$999')
  expect(view.text()).not.toContain('Error:')
  click('Refresh Now')
  click('Refresh Now')
  expect(view.reads()).toHaveLength(4)
  await view.respond({ price: 456 })
  expect(view.text()).toContain('$456')
  expect(view.text()).not.toContain('Data is stale')
})

it('invalidates old fund responses, resets prior snapshots and cleans up on unmount', async () => {
  const view = fixture()
  await view.ready()
  await view.respond({ price: 111 })
  await view.tick()
  const old = view.pending.splice(0)
  view.switchFund('ETH-USD')
  await act(async () => {}) // the old fund's status entry releases its room after the swap settles
  expect(view.socket.rooms).toEqual(new Set(['regime:status:coinbase:ETH-USD']))
  expect(view.text()).toMatch(/Loading/)
  await act(async () => {
    for (const gate of old) {
      expect(gate.request.signal.aborted).toBe(true)
      gate.resolve({ ...empty, status: status(999) })
    }
  })
  expect(view.text()).toMatch(/Loading/)
  await view.respond({ price: 222 })
  expect(view.text()).toContain('ETH Position')
  expect(view.text()).not.toMatch(/\$111|\$999/)
  await view.tick()
  view.unmount()
  await act(async () => {})
  expect(view.socket.rooms.size).toBe(0)
  expect(view.pending.length).toBeGreaterThan(0)
  expect(view.pending.every(gate => gate.request.signal.aborted)).toBe(true)
  await view.respond({ price: 333 })
  expect(view.text()).toBe('')
})
