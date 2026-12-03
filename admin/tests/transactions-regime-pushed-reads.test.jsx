import React from 'react'
import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen, within } from '@testing-library/react'
import TransactionsRegime from '../src/components/TransactionsRegime'
import { mockApi } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'

// Replaces the source-text 'audit model stays aligned with the UI' test in
// tests/perf-route-audit.test.js: Transactions reads a 100-row page plus the
// fund config, and re-reads on a pushed regime:changed rather than a timer.
let socket
beforeEach(() => { socket = fakeRealtime({ shared: true, startConnected: true }) })
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals() })
const response = body => Response.json(body)

it('reads a 100-row page and the fund config, and re-reads only on a pushed regime:changed', async () => {
  vi.useFakeTimers()
  const urls = []
  mockApi([
    'GET /api/coinbase/config?pair=BTC-USDC',
    'GET /api/coinbase/regime/fills?pair=BTC-USDC&paged=true&page=0&pageSize=100&side=all&cycle=all&sortField=timestamp&sortDir=desc&cycleOptionsPaged=true&cycleSearch=&cycleLimit=100',
    'GET /api/coinbase/regime/fills?pair=BTC-USDC&paged=true&page=0&pageSize=100&side=all&cycle=all&sortField=timestamp&sortDir=desc&cycleOptionsPaged=true&cycleSearch=&cycleLimit=100&revision=r1',
    'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC',
    'GET /api/coinbase/regime/open-orders?pair=BTC-USDC',
    'GET /api/coinbase/regime/status?pair=BTC-USDC',
  ], async url => {
    url = String(url)
    urls.push(url)
    if (url.includes('/regime/fills?')) {
      return response({ fills: [], summary: { totalBuys: 0, totalSells: 0 }, pageInfo: { page: 0, pageSize: 100, total: 0, totalPages: 1 }, cycleIds: [], revision: 'r1' })
    }
    if (url.includes('/regime/status')) return response({ status: { isDryRun: false } })
    if (url.includes('/regime/open-orders')) return response({ orders: [] })
    if (url.includes('/manual-trades')) return response({ success: true, trades: [] })
    return response({ config: { productId: 'BTC-USDC' } })
  })
  await act(async () => { render(<TransactionsRegime exchange="coinbase" pair="BTC-USDC" />) })
  expect(urls.some(u => u.includes('/regime/fills?'))).toBe(true)
  expect(urls.some(u => /\/api\/coinbase\/config\?pair=BTC-USDC/.test(u))).toBe(true)
  const fillsReads = () => urls.filter(u => u.includes('/regime/fills?'))
  expect(new URL(fillsReads()[0], 'http://localhost').searchParams.get('pageSize')).toBe('100')
  const before = fillsReads().length

  // Idle: no short-interval timer re-read (longer intervals are barred by tests/no-admin-polling.test.js).
  await act(() => vi.advanceTimersByTimeAsync(2300))
  expect(fillsReads().length).toBe(before)

  await act(async () => { socket.emit('regime:changed', { exchange: 'coinbase', pair: 'BTC-USDC' }) })
  expect(fillsReads().length).toBe(before + 1)
})

it('labels a resting ladder buy as an entry', async () => {
  mockApi([
    'GET /api/coinbase/config?pair=BTC-USDC',
    'GET /api/coinbase/regime/fills?pair=BTC-USDC&paged=true&page=0&pageSize=100&side=all&cycle=all&sortField=timestamp&sortDir=desc&cycleOptionsPaged=true&cycleSearch=&cycleLimit=100',
    'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC',
    'GET /api/coinbase/regime/open-orders?pair=BTC-USDC',
    'GET /api/coinbase/regime/status?pair=BTC-USDC',
  ], async url => {
    if (url.includes('/regime/open-orders')) {
      return response({ orders: [{ orderId: 'ladder-buy', type: 'ladder_entry', side: 'buy', size: 0.01, price: 50000 }] })
    }
    if (url.includes('/regime/fills?')) return response({ fills: [], pageInfo: { total: 0, totalPages: 1 } })
    if (url.includes('/regime/status')) return response({ status: { isDryRun: false } })
    if (url.includes('/manual-trades')) return response({ trades: [] })
    return response({ config: { productId: 'BTC-USDC' } })
  })
  render(<TransactionsRegime exchange="coinbase" pair="BTC-USDC" />)
  const row = (await screen.findByText('ladder-buy')).closest('tr')
  expect(within(row).getByTitle('Limit buy entry order').textContent).toBe('Entry')
  expect(within(row).queryByText('TP')).toBeNull()
})
