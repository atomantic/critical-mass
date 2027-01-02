import React from 'react'
import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import TransactionsRegime from '../src/components/TransactionsRegime'
import FilledOrdersSection from '../src/components/regime/FilledOrdersSection'
import { BrowserRouter } from '../src/lib/router'
import { jsonReply, mockApi } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'

const SAMPLE_FILLS = [
  {
    tradeId: 'trd-alpha-0001',
    orderId: 'ord-94f2-5544-a18c',
    timestamp: Date.UTC(2026, 11, 29, 14, 32, 18),
    cycleId: 'current',
    side: 'buy',
    size: 0.025,
    price: 93140,
    quoteAmount: 2328.5,
    fee: 2.33,
    netFee: 2.33,
    holdbackAsset: null,
    holdbackValue: null,
    pnl: null,
  },
  {
    tradeId: 'trd-beta-0002',
    orderId: 'ord-94f2-5544-7d04',
    timestamp: Date.UTC(2026, 11, 15, 11, 8, 44),
    cycleId: 'cyc-041',
    side: 'sell',
    size: 0.032,
    price: 93420,
    quoteAmount: 2989.44,
    fee: 2.99,
    netFee: 2.99,
    holdbackAsset: 0.00075,
    holdbackValue: 69.75,
    pnl: 142.8,
  },
  {
    tradeId: 'trd-gamma-0003',
    orderId: 'ord-other-1111-9999',
    timestamp: Date.UTC(2026, 11, 2, 9, 4, 37),
    cycleId: 'cyc-040',
    side: 'buy',
    size: 0.04,
    price: 92650,
    quoteAmount: 3706,
    fee: 3.71,
    netFee: 3.71,
    holdbackAsset: null,
    holdbackValue: null,
    pnl: null,
  },
]

function querySampleFills(q) {
  const needle = (q.search || '').trim().toLowerCase()
  const fromMs = q.from ? Date.parse(`${q.from}T00:00:00.000Z`) : null
  const toMs = q.to ? Date.parse(`${q.to}T23:59:59.999Z`) : null
  const rows = SAMPLE_FILLS.filter(row => {
    if (q.side && q.side !== 'all' && row.side !== q.side) return false
    if (q.cycle && q.cycle !== 'all' && (row.cycleId || 'current') !== q.cycle) return false
    if (needle && !row.orderId.toLowerCase().includes(needle) && !row.tradeId.toLowerCase().includes(needle)) return false
    if (fromMs !== null && row.timestamp < fromMs) return false
    if (toMs !== null && row.timestamp > toMs) return false
    return true
  })
  return {
    fills: rows,
    pageInfo: { page: 0, pageCount: 1, total: rows.length, start: rows.length ? 1 : 0, end: rows.length, hasPrev: false, hasNext: false },
    summary: {
      totalBuys: rows.filter(r => r.side === 'buy').length,
      totalSells: rows.filter(r => r.side === 'sell').length,
      totalAssetBought: rows.filter(r => r.side === 'buy').reduce((s, r) => s + r.size, 0),
      totalBtcSold: rows.filter(r => r.side === 'sell').reduce((s, r) => s + r.size, 0),
      totalFees: rows.reduce((s, r) => s + r.netFee, 0),
      totalPnL: rows.reduce((s, r) => s + (r.pnl || 0), 0),
      totalHoldbackBtc: rows.reduce((s, r) => s + (r.holdbackAsset || 0), 0),
      totalHoldbackValue: rows.reduce((s, r) => s + (r.holdbackValue || 0), 0),
    },
    cycleIds: ['cyc-041', 'cyc-040'],
    revision: 'rev-1',
  }
}

beforeEach(() => {
  fakeRealtime({ shared: true, startConnected: true })
  window.history.replaceState({}, '', '/funds/coinbase/BTC-USDC/transactions')
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  window.history.replaceState({}, '', '/')
})

it('initializes from URL search params, shows Order / Trade ID column with copy feedback, and syncs filter changes to URL', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  window.history.replaceState({}, '', '/funds/coinbase/BTC-USDC/transactions?search=ord-94f2')
  const baseQuery = 'pair=BTC-USDC&paged=true&page=0&pageSize=100&side=all&cycle=all&sortField=timestamp&sortDir=desc&cycleOptionsPaged=true&cycleSearch=&cycleLimit=100'
  const queries = []
  mockApi([
    `GET /api/coinbase/regime/fills?${baseQuery}&search=ord-94f2`,
    `GET /api/coinbase/regime/fills?${baseQuery}&search=ord-94f2&revision=rev-1`,
    `GET /api/coinbase/regime/fills?${baseQuery}&search=ord-94f2&from=2026-12-20&revision=rev-1`,
    `GET /api/coinbase/regime/fills?${baseQuery}&search=ord-94f2&from=2026-12-20&to=2026-12-30&revision=rev-1`,
    `GET /api/coinbase/regime/fills?${baseQuery}&revision=rev-1`,
    'GET /api/coinbase/regime/status?pair=BTC-USDC',
  ], async url => {
    url = String(url)
    if (url.includes('/regime/fills?')) {
      const q = Object.fromEntries(new URL(url, 'http://localhost').searchParams)
      queries.push(q)
      return jsonReply(querySampleFills(q))
    }
    if (url.includes('/regime/status')) return jsonReply({ status: { isDryRun: false } })
  })

  const writeText = vi.fn().mockResolvedValue(undefined)
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })

  await act(async () => {
    render(
      <BrowserRouter>
        <TransactionsRegime exchange="coinbase" pair="BTC-USDC" />
      </BrowserRouter>,
    )
  })

  // Prefilled from URL and queried immediately without debounce delay.
  const searchInput = screen.getByLabelText('Order or Trade ID')
  expect(searchInput.value).toBe('ord-94f2')
  expect(queries[0].search).toBe('ord-94f2')
  expect(screen.getByText('2 transactions')).toBeTruthy()
  expect(screen.getByText('Order / Trade ID')).toBeTruthy()
  expect(screen.getByText('ord-94f2…a18c')).toBeTruthy()

  // Click copy button for the first row's Order ID.
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Copy ID ord-94f2-5544-a18c' }))
  })
  expect(writeText).toHaveBeenCalledWith('ord-94f2-5544-a18c')
  expect(screen.getByRole('button', { name: 'Copied ord-94f2-5544-a18c' })).toBeTruthy()

  // Apply From/To date filters and verify URL sync and filtered count.
  await act(async () => {
    fireEvent.change(screen.getByLabelText('From date'), { target: { value: '2026-12-20' } })
  })
  await act(async () => {
    fireEvent.change(screen.getByLabelText('To date'), { target: { value: '2026-12-30' } })
  })
  expect(queries.at(-1).from).toBe('2026-12-20')
  expect(queries.at(-1).to).toBe('2026-12-30')
  expect(window.location.search).toContain('search=ord-94f2')
  expect(window.location.search).toContain('from=2026-12-20')
  expect(window.location.search).toContain('to=2026-12-30')
  expect(screen.getByText('1 transactions')).toBeTruthy()

  // Invalid date range (from > to) shows warning without issuing a broken API call.
  const callsBeforeInvalid = queries.length
  await act(async () => {
    fireEvent.change(screen.getByLabelText('To date'), { target: { value: '2026-12-10' } })
  })
  expect(screen.getByText('From date must be on or before To date.')).toBeTruthy()
  expect(queries.length).toBe(callsBeforeInvalid)

  // Clear ID search restores URL without search param.
  await act(async () => {
    fireEvent.change(screen.getByLabelText('To date'), { target: { value: '' } })
    fireEvent.change(screen.getByLabelText('From date'), { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: 'Clear Order or Trade ID filter' }))
  })
  expect(window.location.search).toBe('')
  expect(screen.getByText('3 transactions')).toBeTruthy()
})

it('opens Export dropdown and downloads filtered CSV and JSON exports', async () => {
  const baseQuery = 'pair=BTC-USDC&paged=true&page=0&pageSize=100&side=all&cycle=all&sortField=timestamp&sortDir=desc&cycleOptionsPaged=true&cycleSearch=&cycleLimit=100'
  const exportUrls = []
  mockApi([
    `GET /api/coinbase/regime/fills?${baseQuery}`,
    'GET /api/coinbase/regime/fills/export?pair=BTC-USDC&format=csv&side=all&cycle=all&sortField=timestamp&sortDir=desc',
    'GET /api/coinbase/regime/fills/export?pair=BTC-USDC&format=json&side=all&cycle=all&sortField=timestamp&sortDir=desc',
    'GET /api/coinbase/regime/status?pair=BTC-USDC',
  ], async url => {
    url = String(url)
    if (url.includes('/regime/fills/export?')) {
      exportUrls.push(url)
      const isJson = url.includes('format=json')
      return new Response(isJson ? '{"fills":[]}' : 'timestamp,orderId\r\n', {
        status: 200,
        headers: {
          'Content-Type': isJson ? 'application/json' : 'text/csv',
          'Content-Disposition': `attachment; filename="transactions-coinbase-BTC-USDC.${isJson ? 'json' : 'csv'}"`,
        },
      })
    }
    if (url.includes('/regime/fills?')) {
      const q = Object.fromEntries(new URL(url, 'http://localhost').searchParams)
      return jsonReply(querySampleFills(q))
    }
    if (url.includes('/regime/status')) return jsonReply({ status: { isDryRun: false } })
  })

  const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-export')
  const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})

  await act(async () => {
    render(<TransactionsRegime exchange="coinbase" pair="BTC-USDC" />)
  })

  const exportBtn = screen.getByRole('button', { name: /Export/ })
  await act(async () => { fireEvent.click(exportBtn) })
  const csvItem = screen.getByRole('menuitem', { name: 'Export CSV (3 rows)' })
  const jsonItem = screen.getByRole('menuitem', { name: 'Export JSON (3 rows)' })
  expect(document.activeElement).toBe(csvItem)
  fireEvent.keyDown(csvItem, { key: 'End' })
  expect(document.activeElement).toBe(jsonItem)
  fireEvent.keyDown(jsonItem, { key: 'ArrowDown' })
  expect(document.activeElement).toBe(csvItem)
  fireEvent.keyDown(csvItem, { key: 'ArrowUp' })
  expect(document.activeElement).toBe(jsonItem)
  fireEvent.keyDown(jsonItem, { key: 'Home' })
  expect(document.activeElement).toBe(csvItem)
  fireEvent.keyDown(csvItem, { key: 'Escape' })
  expect(screen.queryByRole('menu', { name: 'Export transactions' })).toBeNull()
  expect(document.activeElement).toBe(exportBtn)

  await act(async () => { fireEvent.click(exportBtn) })
  await act(async () => {
    fireEvent.click(screen.getByRole('menuitem', { name: 'Export CSV (3 rows)' }))
  })
  expect(document.activeElement).toBe(exportBtn)
  expect(exportUrls).toHaveLength(1)
  expect(exportUrls[0]).toContain('/api/coinbase/regime/fills/export?')
  expect(exportUrls[0]).toContain('format=csv')
  expect(createObjectURL).toHaveBeenCalledTimes(1)
  expect(clickSpy).toHaveBeenCalledTimes(1)

  await act(async () => { fireEvent.click(exportBtn) })
  await act(async () => {
    fireEvent.click(screen.getByRole('menuitem', { name: 'Export JSON (3 rows)' }))
  })
  expect(exportUrls).toHaveLength(2)
  expect(exportUrls[1]).toContain('format=json')
  expect(revokeObjectURL).toBeDefined()
})

it('keeps Export trigger arrows and clicks inert while an export request is pending', async () => {
  const baseQuery = 'pair=BTC-USDC&paged=true&page=0&pageSize=100&side=all&cycle=all&sortField=timestamp&sortDir=desc&cycleOptionsPaged=true&cycleSearch=&cycleLimit=100'
  let finishExport
  const exportUrls = []
  mockApi([
    `GET /api/coinbase/regime/fills?${baseQuery}`,
    'GET /api/coinbase/regime/fills/export?pair=BTC-USDC&format=csv&side=all&cycle=all&sortField=timestamp&sortDir=desc',
    'GET /api/coinbase/regime/status?pair=BTC-USDC',
  ], async url => {
    url = String(url)
    if (url.includes('/regime/fills/export?')) {
      exportUrls.push(url)
      const { promise, resolve } = Promise.withResolvers()
      finishExport = () => resolve(new Response('timestamp,orderId\r\n', {
        status: 200,
        headers: {
          'Content-Type': 'text/csv',
          'Content-Disposition': 'attachment; filename="transactions-coinbase-BTC-USDC.csv"',
        },
      }))
      return promise
    }
    if (url.includes('/regime/fills?')) {
      const q = Object.fromEntries(new URL(url, 'http://localhost').searchParams)
      return jsonReply(querySampleFills(q))
    }
    if (url.includes('/regime/status')) return jsonReply({ status: { isDryRun: false } })
  })

  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-export')
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})

  await act(async () => {
    render(<TransactionsRegime exchange="coinbase" pair="BTC-USDC" />)
  })

  const exportBtn = screen.getByRole('button', { name: /Export/ })
  await act(async () => { fireEvent.click(exportBtn) })
  await act(async () => {
    fireEvent.click(screen.getByRole('menuitem', { name: 'Export CSV (3 rows)' }))
  })

  expect(finishExport).toBeTypeOf('function')
  expect(exportUrls).toHaveLength(1)
  expect(exportBtn.getAttribute('aria-disabled')).toBe('true')
  expect(exportBtn.getAttribute('aria-busy')).toBe('true')
  expect(document.activeElement).toBe(exportBtn)
  expect(screen.queryByRole('menu', { name: 'Export transactions' })).toBeNull()

  fireEvent.click(exportBtn)
  expect(screen.queryByRole('menu', { name: 'Export transactions' })).toBeNull()
  expect(document.activeElement).toBe(exportBtn)

  fireEvent.keyDown(exportBtn, { key: 'ArrowDown' })
  expect(screen.queryByRole('menu', { name: 'Export transactions' })).toBeNull()
  expect(document.activeElement).toBe(exportBtn)

  fireEvent.keyDown(exportBtn, { key: 'ArrowUp' })
  expect(screen.queryByRole('menu', { name: 'Export transactions' })).toBeNull()
  expect(document.activeElement).toBe(exportBtn)

  await act(async () => { finishExport() })
  expect(exportBtn.getAttribute('aria-disabled')).not.toBe('true')
  expect(exportBtn.getAttribute('aria-busy')).toBeNull()

  fireEvent.keyDown(exportBtn, { key: 'ArrowDown' })
  expect(screen.getByRole('menu', { name: 'Export transactions' })).toBeTruthy()
  expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Export CSV (3 rows)' }))
})

it('disables Export while ID search debounce is pending so displayed count and exported query never diverge', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  const baseQuery = 'pair=BTC-USDC&paged=true&page=0&pageSize=100&side=all&cycle=all&sortField=timestamp&sortDir=desc&cycleOptionsPaged=true&cycleSearch=&cycleLimit=100'
  const exportUrls = []
  mockApi([
    `GET /api/coinbase/regime/fills?${baseQuery}`,
    `GET /api/coinbase/regime/fills?${baseQuery}&search=gamma&revision=rev-1`,
    'GET /api/coinbase/regime/fills/export?pair=BTC-USDC&format=csv&side=all&cycle=all&sortField=timestamp&sortDir=desc&search=gamma',
    'GET /api/coinbase/regime/status?pair=BTC-USDC',
  ], async url => {
    url = String(url)
    if (url.includes('/regime/fills/export?')) {
      exportUrls.push(url)
      return new Response('timestamp,orderId\r\n2026-12-02T09:04:37.000Z,ord-other-1111-9999\r\n', {
        status: 200,
        headers: {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="transactions-coinbase-BTC-USDC.csv"',
        },
      })
    }
    if (url.includes('/regime/fills?')) {
      const q = Object.fromEntries(new URL(url, 'http://localhost').searchParams)
      return jsonReply(querySampleFills(q))
    }
    if (url.includes('/regime/status')) return jsonReply({ status: { isDryRun: false } })
  })

  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-export')
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})

  await act(async () => {
    render(<TransactionsRegime exchange="coinbase" pair="BTC-USDC" />)
  })

  const exportBtn = screen.getByRole('button', { name: /Export/ })
  expect(exportBtn.disabled).toBe(false)

  // Typing "gamma" immediately disables Export before the 300ms debounce settles.
  await act(async () => {
    fireEvent.change(screen.getByLabelText('Order or Trade ID'), { target: { value: 'gamma' } })
  })
  expect(exportBtn.disabled).toBe(true)
  expect(screen.queryByRole('menu', { name: 'Export transactions' })).toBeNull()
  expect(exportUrls).toHaveLength(0)
  // The unfiltered count is still on screen; it must not be announced as the result.
  expect(screen.queryByText(/match(es)? the filters$/)).toBeNull()

  // After the 300ms debounce fires and the filtered query settles, Export re-enables with the matching count (1 row).
  await act(async () => {
    await vi.advanceTimersByTimeAsync(350)
  })
  expect(exportBtn.disabled).toBe(false)
  expect(screen.getByText('1 transaction matches the filters').getAttribute('role')).toBe('status')
  await act(async () => { fireEvent.click(exportBtn) })
  const csvItem = screen.getByRole('menuitem', { name: 'Export CSV (1 row)' })
  expect(csvItem).toBeTruthy()
  expect(screen.getByRole('menuitem', { name: 'Export JSON (1 row)' })).toBeTruthy()

  await act(async () => { fireEvent.click(csvItem) })
  expect(exportUrls).toHaveLength(1)
  expect(exportUrls[0]).toContain('search=gamma')
})

it('appends ?search=<fillSearchId> to View all in Transactions link in FilledOrdersSection', () => {
  render(
    <BrowserRouter>
      <FilledOrdersSection
        isDryRun={false}
        liveFills={[]}
        dryRunFilled={[]}
        pendingOrdersList={[]}
        fillAggregates={{ detailsTruncated: true, fillCount: 600, cycles: [] }}
        transactionsPath="/funds/coinbase/BTC-USDC/transactions"
        asset="BTC"
        quoteCurrency="USDC"
      />
    </BrowserRouter>,
  )

  const linkBefore = screen.getByRole('link', { name: 'View all in Transactions' })
  expect(linkBefore.getAttribute('href')).toBe('/funds/coinbase/BTC-USDC/transactions')

  fireEvent.change(screen.getByLabelText('Filter fills by ID'), { target: { value: 'ord-94f2' } })
  const linkAfter = screen.getByRole('link', { name: 'View all in Transactions' })
  expect(linkAfter.getAttribute('href')).toBe('/funds/coinbase/BTC-USDC/transactions?search=ord-94f2')
})
