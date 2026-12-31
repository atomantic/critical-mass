import React from 'react'
import { expect, it } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import ManualTrades from '../src/components/manual-trades/ManualTrades'
import { mockApi } from './fixtures/vitestApi'


const sellOrder = { orderId: 'sell-order-1234567890', side: 'sell', totalBtc: 1.5, avgPrice: 2.5, totalUsdc: 3.75, time: '2026-09-01T12:00:00Z' }
const buyOrder = { ...sellOrder, orderId: 'buy-order-0987654321', side: 'buy', avgPrice: 2.4 }

async function openImportFor(pair, unaccountedOrders) {
  mockApi([
    'GET /api/cryptocom/regime/manual-trades?pair=CRO_USD',
    'GET /api/cryptocom/regime/manual-trades?pair=ETH-USDC',
    'POST /api/cryptocom/regime/unaccounted-fills?pair=CRO_USD',
    'POST /api/cryptocom/regime/unaccounted-fills?pair=ETH-USDC',
  ], async url => Response.json(url.includes('/manual-trades')
      ? { success: true, trades: [] }
      : { success: true, pending: false, unaccountedOrders }))
  render(<ManualTrades exchange="cryptocom" pair={pair} />)
  fireEvent.click(screen.getByRole('button', { name: /Manual Trades/ }))
  fireEvent.change(screen.getByLabelText('Start Date'), { target: { value: '2026-09-01' } })
  fireEvent.click(screen.getByRole('button', { name: 'Fetch' }))
  fireEvent.click((await screen.findAllByRole('button', { name: /^Import (SELL|BUY) order / }))[0])
}

it('names each unaccounted row Import and Dismiss button by its order', async () => {
  mockApi([
    'GET /api/cryptocom/regime/manual-trades?pair=CRO_USD',
    'POST /api/cryptocom/regime/unaccounted-fills?pair=CRO_USD',
  ], async url => Response.json(url.includes('/manual-trades')
      ? { success: true, trades: [] }
      : { success: true, pending: false, unaccountedOrders: [sellOrder, buyOrder] }))
  render(<ManualTrades exchange="cryptocom" pair="CRO_USD" />)
  fireEvent.click(screen.getByRole('button', { name: /Manual Trades/ }))
  fireEvent.change(screen.getByLabelText('Start Date'), { target: { value: '2026-09-01' } })
  fireEvent.click(screen.getByRole('button', { name: 'Fetch' }))
  await screen.findByRole('button', { name: `Import SELL order ${sellOrder.orderId}` })

  const names = screen.getAllByRole('button', { name: /^(Import|Dismiss) / }).map(button => button.getAttribute('aria-label'))
  expect(names).toEqual([
    `Import SELL order ${sellOrder.orderId}`, `Dismiss SELL order ${sellOrder.orderId}`,
    `Import BUY order ${buyOrder.orderId}`, `Dismiss BUY order ${buyOrder.orderId}`,
  ])
})

it('labels sizes and the recovery buy with the fund asset instead of BTC and USD', async () => {
  await openImportFor('CRO_USD', [sellOrder])
  fireEvent.click(screen.getByRole('button', { name: 'Place Recovery Buy' }))

  expect(screen.getByText('Size (CRO)')).toBeTruthy()
  expect(screen.getByText('1.50000000 CRO')).toBeTruthy()
  expect(screen.getByLabelText('Recovery Buy Limit Price (USD)')).toBeTruthy()
  expect(screen.getByText('Will place a good-till-cancelled limit buy for 1.50000000 CRO')).toBeTruthy()
  expect(document.body.textContent).not.toContain('BTC')
})

it('uses the quote currency of a USDC-quoted fund in the recovery buy price', async () => {
  await openImportFor('ETH-USDC', [sellOrder])
  fireEvent.click(screen.getByRole('button', { name: 'Place Recovery Buy' }))

  expect(screen.getByLabelText('Recovery Buy Limit Price (USDC)')).toBeTruthy()
  expect(screen.getByText('1.50000000 ETH')).toBeTruthy()
})

it('says "1 unaccounted order" for a single order', async () => {
  await openImportFor('ETH-USDC', [buyOrder])

  expect(screen.getByText('1 unaccounted order')).toBeTruthy()
})
