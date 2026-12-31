import React from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import TransactionsRegime from '../src/components/TransactionsRegime'
import { BrowserRouter } from '../src/lib/router'
import { jsonReply } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'

const ROWS = [
  { tradeId: 'trd-a', orderId: 'ord-buy-0001', timestamp: Date.UTC(2026, 11, 29, 14), cycleId: 'current', side: 'buy', size: 0.02, price: 93000, quoteAmount: 1860, fee: 1, netFee: 1, holdbackAsset: null, holdbackValue: null, pnl: null },
  { tradeId: 'trd-b', orderId: 'ord-sell-0002', timestamp: Date.UTC(2026, 11, 15, 11), cycleId: 'cyc-041', side: 'sell', size: 0.03, price: 93400, quoteAmount: 2802, fee: 2, netFee: 2, holdbackAsset: 0.001, holdbackValue: 93, pnl: 120 },
]

// Filters the fixture rows the way the regime fills endpoint does for these tests.
function fillsReply(q) {
  const needle = (q.search || '').trim().toLowerCase()
  const fromMs = q.from ? Date.parse(`${q.from}T00:00:00.000Z`) : null
  const toMs = q.to ? Date.parse(`${q.to}T23:59:59.999Z`) : null
  const rows = ROWS.filter(row => {
    if (q.side && q.side !== 'all' && row.side !== q.side) return false
    if (needle && !row.orderId.includes(needle) && !row.tradeId.includes(needle)) return false
    if (fromMs !== null && row.timestamp < fromMs) return false
    if (toMs !== null && row.timestamp > toMs) return false
    return true
  })
  return {
    fills: rows,
    pageInfo: { page: 0, pageCount: 1, total: rows.length, start: rows.length ? 1 : 0, end: rows.length, hasPrev: false, hasNext: false },
    summary: { totalBuys: 0, totalSells: 0, totalAssetBought: 0, totalBtcSold: 0, totalFees: 0, totalPnL: 0, totalHoldbackBtc: 0, totalHoldbackValue: 0 },
    cycleIds: ['cyc-041'],
    revision: 'rev-1',
  }
}

const resetButtons = () => screen.queryAllByRole('button', { name: 'Reset filters' })

async function mountTransactions() {
  vi.stubGlobal('fetch', vi.fn(async (input) => {
    const url = new URL(String(input), 'http://localhost')
    if (url.pathname.endsWith('/regime/fills')) return jsonReply(fillsReply(Object.fromEntries(url.searchParams)))
    if (url.pathname.endsWith('/regime/status')) return jsonReply({ status: { isDryRun: false } })
    return jsonReply({ success: true })
  }))
  await act(async () => {
    render(
      <BrowserRouter>
        <TransactionsRegime exchange="coinbase" pair="BTC-USDC" />
      </BrowserRouter>,
    )
  })
  await screen.findByText('2 transactions')
}

beforeEach(() => {
  fakeRealtime({ shared: true, startConnected: true })
  window.history.replaceState({}, '', '/funds/coinbase/BTC-USDC/transactions')
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  window.history.replaceState({}, '', '/')
})

it('shows no toolbar Reset filters button when no filter is active', async () => {
  await mountTransactions()
  expect(resetButtons()).toHaveLength(0)
})

it('shows Reset filters for an active side filter and clears it', async () => {
  await mountTransactions()
  fireEvent.click(screen.getByRole('button', { name: 'Buys' }))
  await screen.findByText('1 transactions')
  fireEvent.click(screen.getByRole('button', { name: 'Reset filters' }))
  await screen.findByText('2 transactions')
  expect(resetButtons()).toHaveLength(0)
  // The button is gone, so focus must not fall back to <body>.
  expect(document.activeElement).toBe(screen.getByLabelText('Order or Trade ID'))
})

it('shows Reset filters as soon as an ID is typed, before the debounce settles, and clears the typed ID', async () => {
  await mountTransactions()
  const idInput = screen.getByLabelText('Order or Trade ID')
  fireEvent.change(idInput, { target: { value: 'ord-buy' } })
  expect(resetButtons()).toHaveLength(1)
  fireEvent.click(resetButtons()[0])
  expect(idInput.value).toBe('')
  await screen.findByText('2 transactions')
  expect(resetButtons()).toHaveLength(0)
})

it('clears a settled ID search', async () => {
  await mountTransactions()
  fireEvent.change(screen.getByLabelText('Order or Trade ID'), { target: { value: 'ord-sell' } })
  await screen.findByText('1 transactions')
  fireEvent.click(resetButtons()[0])
  await screen.findByText('2 transactions')
  expect(screen.getByLabelText('Order or Trade ID').value).toBe('')
})

it('shows Reset filters for an invalid date range and clears the dates', async () => {
  await mountTransactions()
  fireEvent.change(screen.getByLabelText('From date'), { target: { value: '2026-12-20' } })
  fireEvent.change(screen.getByLabelText('To date'), { target: { value: '2026-12-01' } })
  expect(screen.getByText('From date must be on or before To date.')).toBeTruthy()
  fireEvent.click(resetButtons()[0])
  await waitFor(() => expect(screen.getByLabelText('From date').value).toBe(''))
  expect(screen.getByLabelText('To date').value).toBe('')
  expect(resetButtons()).toHaveLength(0)
})

it('keeps From and To labels paired with their own date inputs in separate inline wrappers', async () => {
  await mountTransactions()
  const fromInput = screen.getByLabelText('From date')
  const toInput = screen.getByLabelText('To date')
  const fromLabel = screen.getByText('From')
  const toLabel = screen.getByText('To')

  expect(fromLabel.parentElement).toBe(fromInput.parentElement)
  expect(toLabel.parentElement).toBe(toInput.parentElement)
  expect(fromLabel.parentElement).not.toBe(toLabel.parentElement)
  expect(fromInput.className).toContain('min-h-11')
  expect(toInput.className).toContain('min-h-11')
})

it('keeps focus on the page when the empty-state Reset filters is pressed', async () => {
  await mountTransactions()
  fireEvent.change(screen.getByLabelText('Order or Trade ID'), { target: { value: 'no-such-order' } })
  const title = await screen.findByText('No transactions match this filter.')
  const reset = within(title.parentElement).getByRole('button', { name: 'Reset filters' })
  reset.focus()
  fireEvent.click(reset)
  expect(document.activeElement).toBe(screen.getByLabelText('Order or Trade ID'))
  await screen.findByText('2 transactions')
})
