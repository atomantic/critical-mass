import React from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import TransactionsRegime from '../src/components/TransactionsRegime'
import { ToastProvider } from '../src/components/ui/Toast'
import { BrowserRouter } from '../src/lib/router'
import { jsonReply, mockApi } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'

const FILLS = [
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
    orderId: 'ord-11aa-2233-7d04',
    timestamp: Date.UTC(2026, 11, 28, 11, 8, 44),
    cycleId: 'current',
    side: 'buy',
    size: 0.01,
    price: 93000,
    quoteAmount: 930,
    fee: 0.93,
    netFee: 0.93,
    holdbackAsset: null,
    holdbackValue: null,
    pnl: null,
  },
]

const FILLS_QUERY = 'pair=BTC-USDC&paged=true&page=0&pageSize=100&side=all&cycle=all&sortField=timestamp&sortDir=desc&cycleOptionsPaged=true&cycleSearch=&cycleLimit=100'

function fillsReply() {
  return jsonReply({
    fills: FILLS,
    pageInfo: { page: 0, pageCount: 1, total: FILLS.length, start: 1, end: FILLS.length, hasPrev: false, hasNext: false },
    summary: {
      totalBuys: 2, totalSells: 0, totalAssetBought: 0.035, totalBtcSold: 0, totalFees: 3.26,
      totalPnL: 0, totalHoldbackBtc: 0, totalHoldbackValue: 0,
    },
    cycleIds: [],
    revision: 'rev-1',
  })
}

// Stub navigator.clipboard for one test. Restored in afterEach.
function stubClipboard(value) {
  Object.defineProperty(navigator, 'clipboard', { value, configurable: true })
}

async function renderTransactions() {
  mockApi([
    `GET /api/coinbase/regime/fills?${FILLS_QUERY}`,
    'GET /api/coinbase/regime/status?pair=BTC-USDC',
  ], async url => {
    url = String(url)
    if (url.includes('/regime/fills?')) return fillsReply()
    if (url.includes('/regime/status')) return jsonReply({ status: { isDryRun: false } })
  })
  await act(async () => {
    render(
      <ToastProvider>
        <BrowserRouter>
          <TransactionsRegime exchange="coinbase" pair="BTC-USDC" />
        </BrowserRouter>
      </ToastProvider>,
    )
  })
}

beforeEach(() => {
  fakeRealtime({ shared: true, startConnected: true })
  window.history.replaceState({}, '', '/funds/coinbase/BTC-USDC/transactions')
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  delete navigator.clipboard
  window.history.replaceState({}, '', '/')
})

it('does not show Copied when navigator.clipboard is unavailable and explains HTTPS or localhost', async () => {
  stubClipboard(undefined)
  await renderTransactions()

  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Copy ID ord-94f2-5544-a18c' }))
  })

  expect(screen.queryByRole('button', { name: 'Copied ord-94f2-5544-a18c' })).toBeNull()
  expect(screen.getByRole('button', { name: 'Copy ID ord-94f2-5544-a18c' })).toBeTruthy()
  expect(screen.getByText('Copy Failed')).toBeTruthy()
  expect(screen.getByText(/needs HTTPS or localhost/)).toBeTruthy()
})

it('does not show Copied when writeText rejects and clears an earlier Copied state', async () => {
  const writeText = vi.fn()
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new Error('Permission denied'))
  stubClipboard({ writeText })
  await renderTransactions()

  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Copy ID ord-94f2-5544-a18c' }))
  })
  expect(screen.getByRole('button', { name: 'Copied ord-94f2-5544-a18c' })).toBeTruthy()

  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Copy ID ord-11aa-2233-7d04' }))
  })

  expect(writeText).toHaveBeenLastCalledWith('ord-11aa-2233-7d04')
  expect(screen.queryByRole('button', { name: 'Copied ord-94f2-5544-a18c' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Copied ord-11aa-2233-7d04' })).toBeNull()
  expect(screen.getByText('Copy Failed')).toBeTruthy()
  expect(screen.getByText('Permission denied')).toBeTruthy()
})

it('copies the full ID and shows the temporary Copied check when writeText resolves', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined)
  stubClipboard({ writeText })
  await renderTransactions()

  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Copy ID ord-94f2-5544-a18c' }))
  })

  expect(writeText).toHaveBeenCalledWith('ord-94f2-5544-a18c')
  expect(screen.getByRole('button', { name: 'Copied ord-94f2-5544-a18c' })).toBeTruthy()
  expect(screen.queryByText('Copy Failed')).toBeNull()
})
