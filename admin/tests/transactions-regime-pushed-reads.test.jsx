import React, { Profiler } from 'react'
import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import TransactionsRegime from '../src/components/TransactionsRegime'
import { STATUS_STALE_MS } from '../src/hooks/useFundStatus'
import { getRealtimeClient } from '../src/lib/realtime'
import { mockApi } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'

// Transactions reads a 100-row page and refreshes on a pushed regime:changed event.
let socket
beforeEach(() => { socket = fakeRealtime({ shared: true, startConnected: true }) })
afterEach(() => { vi.useRealTimers() })
const response = body => Response.json(body)

it('reads a 100-row page and re-reads only on a pushed regime:changed', async () => {
  vi.useFakeTimers()
  const urls = []
  mockApi([
    'GET /api/coinbase/regime/fills?pair=BTC-USDC&paged=true&page=0&pageSize=100&side=all&cycle=all&sortField=timestamp&sortDir=desc&cycleOptionsPaged=true&cycleSearch=&cycleLimit=100',
    'GET /api/coinbase/regime/fills?pair=BTC-USDC&paged=true&page=0&pageSize=100&side=all&cycle=all&sortField=timestamp&sortDir=desc&cycleOptionsPaged=true&cycleSearch=&cycleLimit=100&revision=r1',
    'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC',
    'GET /api/coinbase/regime/status?pair=BTC-USDC',
  ], async url => {
    url = String(url)
    urls.push(url)
    if (url.includes('/regime/fills?')) {
      return response({ fills: [], summary: { totalBuys: 0, totalSells: 0 }, pageInfo: { page: 0, pageSize: 100, total: 0, totalPages: 1 }, cycleIds: [], revision: 'r1' })
    }
    if (url.includes('/regime/status')) return response({ status: { isRunning: true, isDryRun: false } })
    if (url.includes('/manual-trades')) return response({ success: true, trades: [] })
  })
  await act(async () => { render(<TransactionsRegime exchange="coinbase" pair="BTC-USDC" />) })
  expect(getRealtimeClient().listeners('regime:status')).toHaveLength(0)
  expect(socket.frames.some(frame => frame.t === 'sub' && frame.r.startsWith('regime:status:'))).toBe(false)
  expect(urls.some(u => u.includes('/regime/fills?'))).toBe(true)
  expect(urls.some(u => /\/api\/coinbase\/config\?pair=BTC-USDC/.test(u))).toBe(false)
  const fillsReads = () => urls.filter(u => u.includes('/regime/fills?'))
  expect(new URL(fillsReads()[0], 'http://localhost').searchParams.get('pageSize')).toBe('100')
  const before = fillsReads().length

  // An idle Transactions view does not arm the live status watchdog or poll fills.
  await act(() => vi.advanceTimersByTimeAsync(STATUS_STALE_MS))
  expect(urls.filter(u => u.includes('/regime/status'))).toHaveLength(1)
  expect(fillsReads().length).toBe(before)

  await act(async () => { socket.emit('regime:changed', { exchange: 'coinbase', pair: 'BTC-USDC' }) })
  expect(fillsReads().length).toBe(before + 1)

  await act(async () => {
    socket.emit('engine:up', { exchange: 'coinbase' })
    await vi.advanceTimersByTimeAsync(2000)
  })
  expect(fillsReads().length).toBe(before + 2)
})

it('keeps the open Export menu and its focus through a live refresh', async () => {
  vi.useFakeTimers()
  const fillsUrl = 'GET /api/coinbase/regime/fills?pair=BTC-USDC&paged=true&page=0&pageSize=100&side=all&cycle=all&sortField=timestamp&sortDir=desc&cycleOptionsPaged=true&cycleSearch=&cycleLimit=100'
  const page = { fills: [], summary: {}, cycleIds: [], revision: 'r1', pageInfo: { page: 0, pageCount: 1, total: 3 } }
  let finishRefresh
  mockApi({
    'GET /api/coinbase/regime/status?pair=BTC-USDC': { status: { isRunning: true } },
    'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC': { trades: [] },
    [fillsUrl]: page,
    [`${fillsUrl}&revision=r1`]: () => {
      const { promise, resolve } = Promise.withResolvers()
      finishRefresh = () => resolve(response(page))
      return promise
    },
  })
  await act(async () => { render(<TransactionsRegime exchange="coinbase" pair="BTC-USDC" />) })
  fireEvent.click(screen.getByRole('button', { name: /Export/ }))
  const item = screen.getByRole('menuitem', { name: 'Export CSV (3 rows)' })
  expect(document.activeElement).toBe(item)

  await act(async () => { socket.emit('regime:changed', { exchange: 'coinbase', pair: 'BTC-USDC' }) })
  // Live refreshes run at most once every two seconds.
  await act(() => vi.advanceTimersByTimeAsync(2000))
  expect(finishRefresh).toBeTypeOf('function')
  expect(document.activeElement).toBe(item)
  expect(item.getAttribute('aria-disabled')).toBe('true')
  await act(async () => { finishRefresh() })
  expect(document.activeElement).toBe(item)
  expect(item.getAttribute('aria-disabled')).not.toBe('true')
})

it('keeps closed Export trigger arrows inert during a live refresh', async () => {
  vi.useFakeTimers()
  const fillsUrl = 'GET /api/coinbase/regime/fills?pair=BTC-USDC&paged=true&page=0&pageSize=100&side=all&cycle=all&sortField=timestamp&sortDir=desc&cycleOptionsPaged=true&cycleSearch=&cycleLimit=100'
  const page = { fills: [], summary: {}, cycleIds: [], revision: 'r1', pageInfo: { page: 0, pageCount: 1, total: 3 } }
  let finishRefresh
  mockApi({
    'GET /api/coinbase/regime/status?pair=BTC-USDC': { status: { isRunning: true } },
    'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC': { trades: [] },
    [fillsUrl]: page,
    [`${fillsUrl}&revision=r1`]: () => {
      const { promise, resolve } = Promise.withResolvers()
      finishRefresh = () => resolve(response(page))
      return promise
    },
  })
  await act(async () => { render(<TransactionsRegime exchange="coinbase" pair="BTC-USDC" />) })
  const exportBtn = screen.getByRole('button', { name: /Export/ })
  exportBtn.focus()

  await act(async () => { socket.emit('regime:changed', { exchange: 'coinbase', pair: 'BTC-USDC' }) })
  await act(() => vi.advanceTimersByTimeAsync(2000))
  expect(finishRefresh).toBeTypeOf('function')
  expect(exportBtn.getAttribute('aria-disabled')).toBe('true')
  expect(document.activeElement).toBe(exportBtn)

  fireEvent.keyDown(exportBtn, { key: 'ArrowDown' })
  expect(screen.queryByRole('menu', { name: 'Export transactions' })).toBeNull()
  expect(document.activeElement).toBe(exportBtn)

  fireEvent.keyDown(exportBtn, { key: 'ArrowUp' })
  expect(screen.queryByRole('menu', { name: 'Export transactions' })).toBeNull()
  expect(document.activeElement).toBe(exportBtn)

  await act(async () => { finishRefresh() })
  expect(exportBtn.getAttribute('aria-disabled')).not.toBe('true')

  fireEvent.keyDown(exportBtn, { key: 'ArrowDown' })
  expect(screen.getByRole('menu', { name: 'Export transactions' })).toBeTruthy()
  expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Export CSV (3 rows)' }))
})

it('reads only fills on page, sort, and filter and ignores pending orders on a status push', async () => {
  const base = '/api/coinbase/regime'
  const fillsUrl = ({ page = 0, side = 'all', sortDir = 'desc', revision = '' } = {}) =>
    `${base}/fills?pair=BTC-USDC&paged=true&page=${page}&pageSize=100&side=${side}&cycle=all&sortField=timestamp&sortDir=${sortDir}&cycleOptionsPaged=true&cycleSearch=&cycleLimit=100${revision}`
  const pageUrl = fillsUrl({ page: 1, revision: '&revision=r1' })
  const sortUrl = fillsUrl({ sortDir: 'asc', revision: '&revision=r1' })
  const filterUrl = fillsUrl({ side: 'buy', sortDir: 'asc', revision: '&revision=r1' })
  const order = { orderId: 'ladder-buy', type: 'ladder_entry', side: 'buy', size: 0.01, price: 50000 }
  const { calls } = mockApi({
    [`GET ${base}/status?pair=BTC-USDC`]: { status: { isRunning: true, pendingOrders: [order] } },
    [`GET ${base}/manual-trades?pair=BTC-USDC`]: { trades: [] },
    ...Object.fromEntries([fillsUrl(), pageUrl, sortUrl, filterUrl].map((url, index) => [
      `GET ${url}`,
      { fills: [], summary: {}, cycleIds: [], revision: 'r1', pageInfo: { page: Number(index === 1), pageCount: 2, total: 150, hasNext: index !== 1 } },
    ])),
  })
  const onRender = vi.fn()
  await act(async () => {
    render(<Profiler id="transactions" onRender={onRender}><TransactionsRegime exchange="coinbase" pair="BTC-USDC" /></Profiler>)
  })
  expect(screen.queryByText('ladder-buy')).toBeNull()
  expect(screen.queryByRole('heading', { name: 'Open Orders' })).toBeNull()

  for (const [button, url] of [['Next', pageUrl], ['Time', sortUrl], ['Buys', filterUrl]]) {
    const before = calls.length
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: button })) })
    expect(calls.slice(before).map(request => request.url)).toEqual([new URL(url, window.location.origin).href])
  }

  const before = calls.length
  onRender.mockClear()
  await act(async () => {
    socket.emit('regime:status', {
      exchange: 'coinbase', pair: 'BTC-USDC',
      status: { isRunning: true, pendingOrders: [{ ...order, orderId: 'partially-filled-buy', filledSize: 0.001 }] },
    })
  })
  expect(screen.queryByText('ladder-buy')).toBeNull()
  expect(screen.queryByText('partially-filled-buy')).toBeNull()
  expect(calls.length).toBe(before)
  expect(onRender).not.toHaveBeenCalled()
})

it('shows a stopped fund’s persisted take profit from its status', async () => {
  mockApi({
    'GET /api/coinbase/regime/fills?pair=BTC-USDC&paged=true&page=0&pageSize=100&side=all&cycle=all&sortField=timestamp&sortDir=desc&cycleOptionsPaged=true&cycleSearch=&cycleLimit=100':
      { fills: [], summary: {}, cycleIds: [], pageInfo: { page: 0, total: 0 } },
    'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC': { trades: [] },
    'GET /api/coinbase/regime/status?pair=BTC-USDC': { status: { isRunning: false, pendingOrders: [
      { orderId: 'stopped-tp', side: 'sell', type: 'body_tp', status: 'open', size: 0.015, price: 50000, tierEmoji: '☄️' },
    ] } },
  })
  render(<TransactionsRegime exchange="coinbase" pair="BTC-USDC" />)
  expect(await screen.findByRole('group', { name: 'Filter transactions by side' })).toBeTruthy()
  expect(screen.queryByText('stopped-tp')).toBeNull()
  expect(screen.queryByRole('heading', { name: 'Open Orders' })).toBeNull()
})
