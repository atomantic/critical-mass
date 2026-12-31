import React from 'react'
import { createRequire } from 'node:module'
import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import TransactionsRegime from '../src/components/TransactionsRegime'
import { jsonReply, mockApi } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'
import { BrowserRouter } from '../src/lib/router'

// The page re-reads on `regime:changed`; tests push it through this fake client.
let socket
beforeEach(() => { socket = fakeRealtime({ shared: true, startConnected: true }) })
// Changes are throttled to one read per 2 s, counting the mount-time read.
const pushChange = async () => {
  vi.setSystemTime(Date.now() + 2000)
  await act(async () => { socket.emit('regime:changed', { exchange: 'coinbase', pair: 'BTC-USDC' }) })
}

const advanceSearch = async (ms = 300) => {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms) })
}
const useSearchClock = () => vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })

const require = createRequire(import.meta.url)
const { createTransactionsReadView } = require('../../src/ledger/transactions-regime-query.js')
const response = (body, status = 200) => jsonReply(body, status)
afterEach(() => { vi.useRealTimers() })

it('coalesces a burst of cycle-search edits into one ledger read', async () => {
  useSearchClock()
  const view = createTransactionsReadView(() => [], () => 'r1')
  const searches = []
  mockApi([
    'GET /api/coinbase/regime/fills?pair=BTC-USDC&paged=true&page=0&pageSize=100&side=all&cycle=all&sortField=timestamp&sortDir=desc&cycleOptionsPaged=true&cycleSearch=&cycleLimit=100',
    'GET /api/coinbase/regime/fills?pair=BTC-USDC&paged=true&page=0&pageSize=100&side=all&cycle=all&sortField=timestamp&sortDir=desc&cycleOptionsPaged=true&cycleSearch=cycle&cycleLimit=100&revision=r1',
    'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC',
    'GET /api/coinbase/regime/status?pair=BTC-USDC',
  ], async url => {
    url = String(url)
    if (url.includes('/regime/fills?')) {
      const query = Object.fromEntries(new URL(url, 'http://localhost').searchParams)
      searches.push(query.cycleSearch)
      return response(view.query(query))
    }
    if (url.includes('/regime/status')) return response({ status: { isDryRun: false } })
    if (url.includes('/manual-trades')) return response({ success: true, trades: [] })
  })
  await act(async () => { render(<TransactionsRegime exchange="coinbase" pair="BTC-USDC" />) })
  const input = screen.getByLabelText('Cycle ID')
  const before = searches.length
  for (const value of ['c', 'cy', 'cycle']) fireEvent.change(input, { target: { value } })
  await advanceSearch(299)
  expect(searches.length).toBe(before)
  await advanceSearch(1)
  expect(searches).toEqual(['', 'cycle'])
})

it('does not carry a pending cycle search to a newly selected fund', async () => {
  useSearchClock()
  const view = createTransactionsReadView(() => [], () => 'r1')
  const searches = []
  mockApi([
    'GET /api/coinbase/regime/fills?pair=BTC-USDC&paged=true&page=0&pageSize=100&side=all&cycle=all&sortField=timestamp&sortDir=desc&cycleOptionsPaged=true&cycleSearch=&cycleLimit=100',
    'GET /api/coinbase/regime/fills?pair=ETH-USDC&paged=true&page=0&pageSize=100&side=all&cycle=all&sortField=timestamp&sortDir=desc&cycleOptionsPaged=true&cycleSearch=&cycleLimit=100',
    'GET /api/coinbase/regime/fills?pair=ETH-USDC&paged=true&page=0&pageSize=100&side=all&cycle=all&sortField=timestamp&sortDir=desc&cycleOptionsPaged=true&cycleSearch=eth-search&cycleLimit=100&revision=r1',
    'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC',
    'GET /api/coinbase/regime/manual-trades?pair=ETH-USDC',
    'GET /api/coinbase/regime/status?pair=BTC-USDC',
    'GET /api/coinbase/regime/status?pair=ETH-USDC',
  ], async url => {
    url = String(url)
    if (url.includes('/regime/fills?')) {
      const query = Object.fromEntries(new URL(url, 'http://localhost').searchParams)
      searches.push({ pair: query.pair, search: query.cycleSearch })
      return response(view.query(query))
    }
    if (url.includes('/regime/status')) return response({ status: { isDryRun: false } })
    if (url.includes('/manual-trades')) return response({ success: true, trades: [] })
  })
  let page
  await act(async () => { page = render(<TransactionsRegime exchange="coinbase" pair="BTC-USDC" />) })
  const switchTo = pair => act(async () => { page.rerender(<TransactionsRegime exchange="coinbase" pair={pair} />) })
  fireEvent.change(screen.getByLabelText('Cycle ID'), { target: { value: 'old-fund' } })
  await switchTo('ETH-USDC')
  expect(searches.some(entry => entry.pair === 'ETH-USDC')).toBe(true)
  await advanceSearch()
  expect(searches.filter(entry => entry.pair === 'ETH-USDC').every(entry => entry.search === '')).toBe(true)

  fireEvent.change(screen.getByLabelText('Cycle ID'), { target: { value: 'eth-search' } })
  await advanceSearch()
  expect(searches).toContainEqual({ pair: 'ETH-USDC', search: 'eth-search' })
  await switchTo('BTC-USDC')
  expect(searches.at(-1)).toEqual({ pair: 'BTC-USDC', search: '' })
  const beforeReturn = searches.length
  await switchTo('ETH-USDC')
  expect(searches.slice(beforeReturn).some(entry => entry.pair === 'ETH-USDC')).toBe(true)
  await advanceSearch()
  expect(searches.slice(beforeReturn).filter(entry => entry.pair === 'ETH-USDC').every(entry => entry.search === '')).toBe(true)
})

it('tells an empty filter apart from an empty history', async () => {
  const view = createTransactionsReadView(() => [], () => 'r1')
  const query = 'pageSize=100&side=all&cycle=all&sortField=timestamp&sortDir=desc&cycleOptionsPaged=true&cycleSearch=&cycleLimit=100'
  mockApi([
    `GET /api/coinbase/regime/fills?pair=BTC-USDC&paged=true&page=0&${query}`,
    `GET /api/coinbase/regime/fills?pair=BTC-USDC&paged=true&page=0&${query}&revision=r1`,
    `GET /api/coinbase/regime/fills?pair=BTC-USDC&paged=true&page=0&${query.replace('side=all', 'side=buy')}&revision=r1`,
    `GET /api/coinbase/regime/fills?pair=BTC-USDC&paged=true&page=0&${query.replace('cycle=all', 'cycle=cycle-9')}&revision=r1`,
    'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC',
    'GET /api/coinbase/regime/status?pair=BTC-USDC',
  ], async url => {
    url = String(url)
    if (url.includes('/regime/fills?')) return response(view.query(Object.fromEntries(new URL(url, 'http://localhost').searchParams)))
    if (url.includes('/regime/status')) return response({ status: { isDryRun: false } })
    if (url.includes('/manual-trades')) return response({ success: true, trades: [] })
  })
  await act(async () => { render(<TransactionsRegime exchange="coinbase" pair="BTC-USDC" />) })
  const unfiltered = 'No transactions found. Start the regime engine to begin trading.'
  const filtered = 'No transactions match this filter.'
  expect(screen.getByText(unfiltered)).toBeTruthy()
  expect(screen.getByText(unfiltered).closest('table')).toBeNull()

  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Buys' })) })
  expect(screen.getByText(filtered)).toBeTruthy()
  expect(screen.queryByText(unfiltered)).toBeNull()

  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'All' })) })
  fireEvent.change(screen.getByLabelText('Cycle ID'), { target: { value: 'cycle-9' } })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Go to cycle' })) })
  expect(screen.getByText(filtered)).toBeTruthy()
})

for (const cycles of [3000, 15000]) it(`keeps 30,000-fill requests and rendered options bounded at ${cycles} cycles, including refreshes and historical selection`, async () => {
  useSearchClock()
  const history = Array.from({ length: 30000 }, (_, i) => ({ tradeId: `trade-${i}`, orderId: `order-${i}`, timestamp: i + 1000,
    cycleId: `cycle-${i % cycles}`, side: 'buy', size: 0.01, price: i + 1, quoteAmount: (i + 1) / 100, fee: 0 }))
  let revision = 'r1'
  const view = createTransactionsReadView(() => history, () => revision)
  const reads = []
  mockApi([
    `GET /api/coinbase/regime/fills?pair=BTC-USDC&paged=true&page=0&pageSize=100&side=all&cycle=cycle-${cycles - 1}&sortField=timestamp&sortDir=desc&cycleOptionsPaged=true&cycleSearch=&cycleLimit=100&revision=r1`,
    'GET /api/coinbase/regime/fills?pair=BTC-USDC&paged=true&page=0&pageSize=100&side=all&cycle=all&sortField=price&sortDir=desc&cycleOptionsPaged=true&cycleSearch=&cycleLimit=100&revision=r2',
    'GET /api/coinbase/regime/fills?pair=BTC-USDC&paged=true&page=0&pageSize=100&side=all&cycle=all&sortField=timestamp&sortDir=desc&cycleOptionsPaged=true&cycleSearch=&cycleLimit=100',
    'GET /api/coinbase/regime/fills?pair=BTC-USDC&paged=true&page=0&pageSize=100&side=all&cycle=all&sortField=timestamp&sortDir=desc&cycleOptionsPaged=true&cycleSearch=&cycleLimit=100&revision=r1',
    'GET /api/coinbase/regime/fills?pair=BTC-USDC&paged=true&page=0&pageSize=100&side=all&cycle=cycle-0&sortField=price&sortDir=desc&cycleOptionsPaged=true&cycleSearch=&cycleLimit=100',
    'GET /api/coinbase/regime/fills?pair=BTC-USDC&paged=true&page=0&pageSize=100&side=all&cycle=cycle-0&sortField=price&sortDir=desc&cycleOptionsPaged=true&cycleSearch=&cycleLimit=100&revision=r1',
    'GET /api/coinbase/regime/fills?pair=BTC-USDC&paged=true&page=0&pageSize=100&side=all&cycle=cycle-0&sortField=price&sortDir=desc&cycleOptionsPaged=true&cycleSearch=cycle-0&cycleLimit=100&revision=r1',
    'GET /api/coinbase/regime/fills?pair=BTC-USDC&paged=true&page=0&pageSize=100&side=all&cycle=cycle-0&sortField=timestamp&sortDir=desc&cycleOptionsPaged=true&cycleSearch=&cycleLimit=100&revision=r1',
    'GET /api/coinbase/regime/fills?pair=BTC-USDC&paged=true&page=0&pageSize=100&side=all&cycle=cycle-0&sortField=price&sortDir=desc&cycleOptionsPaged=true&cycleSearch=zz-&cycleLimit=100',
    'GET /api/coinbase/regime/fills?pair=BTC-USDC&paged=true&page=0&pageSize=100&side=all&cycle=cycle-0&sortField=price&sortDir=desc&cycleOptionsPaged=true&cycleSearch=zz-&cycleLimit=100&revision=r1',
    'GET /api/coinbase/regime/fills?pair=BTC-USDC&paged=true&page=0&pageSize=100&side=all&cycle=all&sortField=price&sortDir=desc&cycleOptionsPaged=true&cycleSearch=zz-&cycleLimit=100&revision=r2',
    'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC',
    'GET /api/coinbase/regime/status?pair=BTC-USDC',
  ], async url => {
    url = String(url)
    if (url.includes('/regime/fills?')) {
      const query = Object.fromEntries(new URL(url, 'http://localhost').searchParams)
      const body = view.query(query)
      reads.push({ query, body, bytes: Buffer.byteLength(JSON.stringify(body)) })
      return response(body, body.statusCode || 200)
    }
    if (url.includes('/regime/status')) return response({ status: { isDryRun: false } })
    if (url.includes('/manual-trades')) return response({ success: true, trades: [] })
  })
  await act(async () => { render(<TransactionsRegime exchange="coinbase" pair="BTC-USDC" />) })
  const input = screen.getByLabelText('Cycle ID')
  const suggestions = () => [...document.getElementById(input.getAttribute('list')).options].map(option => option.value)
  expect(suggestions()).toHaveLength(101)
  expect(reads[0].body.cycleIds.length).toBe(100)
  expect(reads[0].query.cycleOptionsPaged).toBe('true')
  const initialBytes = reads[0].bytes
  const beforePoll = reads.length
  await pushChange()
  expect(reads.length).toBe(beforePoll + 1)
  expect(reads.at(-1).query.revision).toBe('r1')
  expect(reads.at(-1).bytes).toBe(initialBytes)
  expect(suggestions()).toHaveLength(101)
  console.log(JSON.stringify({ cycles, fills: history.length, initialBytes, pollBytes: reads.at(-1).bytes, renderedCycleOptions: suggestions().length }))

  const listedCycle = suggestions().find(value => value !== 'current')
  await act(async () => { fireEvent.change(input, { target: { value: listedCycle } }) })
  expect(reads.at(-1).query.cycle).toBe(listedCycle)

  expect(suggestions()).not.toContain('cycle-0')
  fireEvent.change(input, { target: { value: 'cycle-0' } })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Go to cycle' })) })
  expect(reads.at(-1).query.cycle).toBe('cycle-0')
  expect(screen.getByText(new RegExp(`Rows 1 to ${30000 / cycles} of ${30000 / cycles}`))).toBeTruthy()
  expect(reads.at(-1).body.fills.every(fill => fill.cycleId === 'cycle-0')).toBe(true)
  expect(reads.at(-1).body.summary.totalBuys).toBe(30000 / cycles)
  const summary = reads.at(-1).body.summary
  const priceSort = screen.getByRole('button', { name: 'Price' })
  await act(async () => { fireEvent.click(priceSort) })
  expect(priceSort.closest('th').getAttribute('aria-sort')).toBe('descending')
  expect(reads.at(-1).query.sortField).toBe('price')
  expect(reads.at(-1).body.summary).toEqual(summary)
  const prices = reads.at(-1).body.fills.map(fill => fill.price)
  expect(prices).toEqual([...prices].sort((a, b) => b - a))

  // Browsing with a partial search never clears a selected historical filter; keep it visible
  // even while the current option page does not contain that selected cycle.
  await advanceSearch()
  expect(suggestions()).toEqual(['current', 'cycle-0'])
  fireEvent.change(screen.getByLabelText('Cycle ID'), { target: { value: 'zz-' } })
  await advanceSearch()
  expect(suggestions()).toEqual(['current'])
  expect(screen.getByText('Showing cycle cycle-0')).toBeTruthy()
  expect(reads.at(-1).query.cycle).toBe('cycle-0')
  revision = 'r2'
  const beforeRevision = reads.length
  await pushChange()
  expect(reads.length).toBe(beforeRevision + 2)
  expect(reads.at(-2).body.code).toBe('STALE_FILL_REVISION')
  expect(reads.at(-1).query.page).toBe('0')
  expect(reads.at(-1).body.revision).toBe('r2')
  expect(reads.at(-1).body.summary).toEqual(summary)
  expect(screen.getByText('Showing cycle cycle-0')).toBeTruthy()
  expect(suggestions()).toEqual(['current'])
  expect(reads.filter(read => !read.body.statusCode).every(read => read.body.cycleIds.length <= 100 && read.bytes < 45000)).toBe(true)
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'All cycles' })) })
  expect(reads.at(-1).query.cycle).toBe('all')
})

it('clearing the Cycle ID box by editing shows all cycles again, as its clear button does', async () => {
  useSearchClock()
  window.history.replaceState({}, '', '/funds/coinbase/BTC-USDC/transactions?cycle=cycle-12')
  const view = createTransactionsReadView(() => [], () => 'r1')
  const queries = []
  const base = 'pair=BTC-USDC&paged=true&page=0&pageSize=100&side=all'
  const tail = 'sortField=timestamp&sortDir=desc&cycleOptionsPaged=true&cycleSearch=&cycleLimit=100'
  mockApi([
    `GET /api/coinbase/regime/fills?${base}&cycle=cycle-12&${tail}`,
    `GET /api/coinbase/regime/fills?${base}&cycle=cycle-12&${tail}&revision=r1`,
    `GET /api/coinbase/regime/fills?${base}&cycle=all&${tail}`,
    `GET /api/coinbase/regime/fills?${base}&cycle=all&${tail}&revision=r1`,
    'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC',
    'GET /api/coinbase/regime/status?pair=BTC-USDC',
  ], async url => {
    url = String(url)
    if (url.includes('/regime/fills?')) {
      const query = Object.fromEntries(new URL(url, 'http://localhost').searchParams)
      queries.push(query)
      return response(view.query(query))
    }
    if (url.includes('/regime/status')) return response({ status: { isDryRun: false } })
    if (url.includes('/manual-trades')) return response({ success: true, trades: [] })
  })
  await act(async () => { render(<BrowserRouter><TransactionsRegime exchange="coinbase" pair="BTC-USDC" /></BrowserRouter>) })
  expect(screen.getByText('Showing cycle cycle-12')).toBeTruthy()
  expect(screen.getByRole('button', { name: 'All cycles' })).toBeTruthy()

  fireEvent.change(screen.getByLabelText('Cycle ID'), { target: { value: '' } })
  await advanceSearch()
  expect(queries.at(-1)).toMatchObject({ cycle: 'all', page: '0' })
  expect(window.location.search).not.toContain('cycle=')
  expect(screen.getByText('Showing all cycles')).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'All cycles' })).toBeNull()
  window.history.replaceState({}, '', '/')
})
