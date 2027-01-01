import React from 'react'
import { expect, it } from 'vitest'
import { act, fireEvent, screen } from '@testing-library/react'
import ManualTrades from '../src/components/manual-trades/ManualTrades'
import { inputClassName } from '../src/components/ui/FormControls'
import { mockApi } from './fixtures/vitestApi'
import { renderWithToasts as render } from './renderWithToasts'


const pair = '?pair=BTC-USDC'
const base = '/api/coinbase/regime'
const tradesRead = `GET ${base}/manual-trades${pair}`
const sellOrder = { orderId: 'sell-order-1234567890', side: 'sell', totalBtc: 1.5, avgPrice: 2.5, totalUsdc: 3.75, time: '2026-09-01T12:00:00Z' }
const buyOrder = { ...sellOrder, orderId: 'buy-order-0987654321', side: 'buy', avgPrice: 2.4, time: '2026-09-01T13:00:00Z' }
const completedTrade = { id: 'trade-1', tradeType: 'paired', status: 'completed', sellOrderId: 'sell-1', buyPrice: 1, sellPrice: 2, sellSize: 1 }
const trades = (...rows) => ({ success: true, trades: rows })
const click = name => fireEvent.click(screen.getByRole('button', { name }))
const change = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } })
const reads = api => api.calls.filter(call => call.method === 'GET' && call.url.includes('/manual-trades')).length
const posts = (api, path) => api.calls.filter(call => call.method === 'POST' && new URL(call.url).pathname === `${base}/${path}`)

async function mount(routes) {
  const api = mockApi({ [tradesRead]: trades(), ...routes })
  await act(async () => { render(<ManualTrades pair="BTC-USDC" />) })
  return api
}

async function openImport(orders, routes = {}) {
  const api = await mount({ [`POST ${base}/unaccounted-fills${pair}`]: { success: true, pending: false, unaccountedOrders: orders }, ...routes })
  click(/Manual Trades/)
  change('Start Date', '2026-09-01')
  click('Fetch')
  fireEvent.click((await screen.findAllByRole('button', { name: /^Import (SELL|BUY) order / }))[0])
  return api
}

it('reads tracked trades once on mount and again when the section expands', async () => {
  const api = await mount()
  expect(reads(api)).toBe(1)
  await act(async () => { click(/Manual Trades/) })
  expect(reads(api)).toBe(2)
})

it('keeps the last good list on screen when a refresh fails', async () => {
  let fail = false
  await mount({
    [tradesRead]: () => fail
      ? Response.json({ success: false, error: 'Engine unavailable' }, { status: 503 })
      : trades(completedTrade),
  })
  await act(async () => { click(/Manual Trades/) })
  expect(screen.getByText('Completed')).toBeTruthy()
  fail = true
  await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'Refresh' })) })
  expect(screen.getByRole('alert').textContent).toContain('Engine unavailable')
  expect(screen.getByText('Completed')).toBeTruthy()
})

it('starts every Import click from a fresh draft with the recovery price 3% below the average', async () => {
  await openImport([sellOrder])
  click('Place Recovery Buy')
  expect(screen.getByLabelText('Recovery Buy Limit Price (USDC)').value).toBe('2.4250')
  change('Note (optional)', 'first try')
  click('Link Existing Buy')
  change('Existing Buy Order ID', 'buy-xyz')

  click(/^Import (SELL|BUY) order /)
  expect(screen.getByRole('button', { name: 'Record Sell' })).toBeTruthy()
  click('Place Recovery Buy')
  expect(screen.getByLabelText('Recovery Buy Limit Price (USDC)').value).toBe('2.4250')
  expect(screen.getByLabelText('Note (optional)').value).toBe('')
  expect(screen.queryByLabelText('Existing Buy Order ID')).toBeNull()
})

it('flags an invalid recovery price on the field and clears it on the next edit', async () => {
  const api = await openImport([sellOrder])
  click('Place Recovery Buy')
  change('Recovery Buy Limit Price (USDC)', '0')
  click('Import & Place Buy')
  const price = screen.getByLabelText('Recovery Buy Limit Price (USDC)')
  expect(screen.getByRole('alert').textContent).toBe('Recovery buy price must be a positive number')
  expect(price.getAttribute('aria-invalid')).toBe('true')
  expect(price.getAttribute('aria-describedby')).toBe('manual-trade-import-error')
  expect(posts(api, 'manual-trade')).toHaveLength(0)

  change('Recovery Buy Limit Price (USDC)', '2.3')
  expect(screen.queryByRole('alert')).toBeNull()
  expect(price.getAttribute('aria-invalid')).toBe('false')
})

it('places a recovery buy for an orphan sell with the same request body, then closes and re-reads', async () => {
  const api = await openImport([sellOrder], { [`POST ${base}/manual-trade${pair}`]: { success: true } })
  change('Note (optional)', 'rebalance')
  click('Place Recovery Buy')
  await act(async () => { click('Import & Place Buy') })
  const [request] = posts(api, 'manual-trade')
  expect(await request.text()).toBe('{"sellOrderId":"sell-order-1234567890","note":"rebalance","recoveryBuyPrice":2.425}')
  expect(screen.queryByLabelText('Recovery Buy Limit Price (USDC)')).toBeNull()
  expect(screen.queryByRole('button', { name: /^Import (SELL|BUY) order / })).toBeNull()
  expect(reads(api)).toBe(3)
})

it('links an existing buy for an orphan sell with the same request body', async () => {
  const api = await openImport([sellOrder], { [`POST ${base}/manual-trade${pair}`]: { success: true } })
  click('Link Existing Buy')
  change('Existing Buy Order ID', 'buy-xyz')
  await act(async () => { click('Import & Link Buy') })
  expect(await posts(api, 'manual-trade')[0].text()).toBe('{"sellOrderId":"sell-order-1234567890","note":"","existingBuyOrderId":"buy-xyz"}')
})

it('records a sell on its own by default, sending no price and no buy id (#3089)', async () => {
  const api = await openImport([sellOrder], { [`POST ${base}/manual-trade${pair}`]: { success: true } })
  // A buy id typed under another mode must not ride along.
  click('Link Existing Buy')
  change('Existing Buy Order ID', 'buy-xyz')
  click('Record Only')
  await act(async () => { click('Record Sell') })
  expect(await posts(api, 'manual-trade')[0].json()).toEqual({ sellOrderId: sellOrder.orderId, note: '' })
})

it('defaults the scan date to the last drift sweep start (#3089)', async () => {
  await mount({ [tradesRead]: { ...trades(), scanStartDate: '2026-08-15T09:30:00.000Z' } })
  await act(async () => { click(/Manual Trades/) })
  expect(screen.getByLabelText('Start Date').value).toBe('2026-08-15')
  change('Start Date', '')
  expect(screen.getByLabelText('Start Date').value).toBe('')
})

it('restores a dismissed order from the Dismissed list (#3089)', async () => {
  const api = await mount({
    [tradesRead]: { ...trades(), dismissedOrderIds: ['order-abc'] },
    [`POST ${base}/undismiss-fills${pair}`]: { success: true },
  })
  await act(async () => { click(/Manual Trades/) })
  click('Dismissed (1)')
  await act(async () => { click('Restore order order-abc') })
  expect(await posts(api, 'undismiss-fills')[0].json()).toEqual({ orderIds: ['order-abc'] })
})

it('keeps Restore focused and sends one request when it fails (#3727)', async () => {
  const reply = Promise.withResolvers()
  const api = await mount({
    [tradesRead]: { ...trades(), dismissedOrderIds: ['order-abc'] },
    [`POST ${base}/undismiss-fills${pair}`]: () => reply.promise,
  })
  await act(async () => { click(/Manual Trades/) })
  click('Dismissed (1)')
  const restore = screen.getByRole('button', { name: 'Restore order order-abc' })
  restore.focus()
  await act(async () => { fireEvent.click(restore) })
  fireEvent.click(restore)
  expect(restore.disabled).toBe(false)
  expect(restore.getAttribute('aria-disabled')).toBe('true')
  await act(async () => { reply.resolve({ success: false, error: 'request failed' }) })
  expect(posts(api, 'undismiss-fills')).toHaveLength(1)
  expect(document.activeElement).toBe(restore)
})

it('deletes a tracked pair only after its confirmation (#3089)', async () => {
  const path = `DELETE ${base}/manual-trade/trade-1${pair}`
  const api = await mount({ [tradesRead]: trades(completedTrade), [path]: { success: true } })
  await act(async () => { click(/Manual Trades/) })
  const deletes = () => api.calls.filter(call => call.method === 'DELETE')
  click(/^Delete trade /)
  expect(deletes()).toHaveLength(0)
  await act(async () => { click('Confirm delete') })
  expect(deletes()).toHaveLength(1)
})

it('imports a pair with the same request body', async () => {
  const api = await openImport([buyOrder, sellOrder], {
    [`POST ${base}/manual-trade-pair${pair}`]: { success: true },
  })
  click(/Pair with Match/)
  click(`Select order ${sellOrder.orderId}`)
  await act(async () => { click('Import Pair') })
  expect(await posts(api, 'manual-trade-pair')[0].text()).toBe('{"buyOrderId":"buy-order-0987654321","sellOrderId":"sell-order-1234567890","note":""}')
  expect(screen.queryByRole('button', { name: /^Import (SELL|BUY) order / })).toBeNull()
})

it('says a larger buy keeps its remainder open and sends the reserves choice only when made (#3088)', async () => {
  const bigBuy = { ...buyOrder, totalBtc: 1 }
  const halfSell = { ...sellOrder, totalBtc: 0.5 }
  const api = await openImport([bigBuy, halfSell], {
    [`POST ${base}/manual-trade-pair${pair}`]: { success: true },
  })
  click(/Pair with Match/)
  click(`Select order ${halfSell.orderId}`)
  expect(screen.getByText('0.50000000 BTC of the buy stays open.')).toBeTruthy()

  const reserves = screen.getByLabelText('Book the remainder as reserves')
  expect(reserves.checked).toBe(false)
  fireEvent.click(reserves)
  expect(screen.getByText('0.50000000 BTC of the buy is booked as zero-cost reserves, so the sale is charged the whole buy.')).toBeTruthy()
  await act(async () => { click('Import Pair') })
  expect(await posts(api, 'manual-trade-pair')[0].json()).toEqual({
    buyOrderId: bigBuy.orderId, sellOrderId: halfSell.orderId, note: '', remainderAsReserves: true,
  })
})

it('offers no reserves choice for an equal-size pair', async () => {
  await openImport([buyOrder, sellOrder])
  click(/Pair with Match/)
  click(`Select order ${sellOrder.orderId}`)
  expect(screen.queryByLabelText('Book the remainder as reserves')).toBeNull()
  expect(screen.queryByText(/stays open/)).toBeNull()
})

it('shows the server cycle-pairing P&L for a tracked pair (#3088)', async () => {
  await mount({ [tradesRead]: trades({ ...completedTrade, realizedPnl: 0.75 }, { ...completedTrade, id: 'trade-2', sellOrderId: 'sell-2' }) })
  await act(async () => { click(/Manual Trades/) })
  const cells = screen.getAllByTitle(/./).filter(cell => cell.tagName === 'TD')
  expect(cells.map(cell => cell.textContent)).toContain('+$0.75')
  // Without a server figure a pair shows no P&L, never the fee-free spread (+$1.00).
  expect(screen.queryByText('+$1.00')).toBeNull()
})

it('says when the server could not price a tracked trade (#3088)', async () => {
  await mount({ [tradesRead]: trades({ ...completedTrade, realizedPnlUnavailable: true }) })
  await act(async () => { click(/Manual Trades/) })
  expect(screen.getByTitle(/Realized P&L unavailable/).textContent).toBe('n/a')
})

it('imports an orphan buy with its create-body choice', async () => {
  const api = await openImport([buyOrder], { [`POST ${base}/manual-trade-buy${pair}`]: { success: true } })
  await act(async () => { click('Import & Create Body') })
  expect(await posts(api, 'manual-trade-buy')[0].text()).toBe('{"buyOrderId":"buy-order-0987654321","note":"","createBody":true}')
})

it('gives the five Manual Trades fields the shared field style', async () => {
  await openImport([sellOrder])
  const shared = inputClassName('compact')
  expect(screen.getByLabelText('Start Date').className).toContain(shared)
  click('Place Recovery Buy')
  expect(screen.getByLabelText('Recovery Buy Limit Price (USDC)').className).toContain(shared)
  expect(screen.getByLabelText('Note (optional)').className).toContain(shared)
  click('Link Existing Buy')
  const orderId = screen.getByLabelText('Existing Buy Order ID')
  expect(orderId.className).toContain(shared)
  expect(orderId.className).toContain('font-mono')
})

it('keeps an import in flight from being submitted again when its order is reopened', async () => {
  const pending = Promise.withResolvers()
  const api = await openImport([sellOrder], { [`POST ${base}/manual-trade${pair}`]: () => pending.promise })
  click('Place Recovery Buy')
  click('Import & Place Buy')
  click(/^Import (SELL|BUY) order /)
  expect(screen.getByRole('button', { name: 'Importing...' }).getAttribute('aria-disabled')).toBe('true')
  fireEvent.click(screen.getByRole('button', { name: 'Importing...' }))
  expect(posts(api, 'manual-trade')).toHaveLength(1)
  await act(async () => { pending.resolve({ success: true }) })
  expect(screen.queryByLabelText('Recovery Buy Limit Price (USDC)')).toBeNull()
})

it('keeps the import draft when the section is collapsed and reopened', async () => {
  await openImport([sellOrder])
  click('Place Recovery Buy')
  change('Recovery Buy Limit Price (USDC)', '2.31')
  change('Note (optional)', 'keep me')
  click(/Manual Trades/)
  await act(async () => { click(/Manual Trades/) })
  expect(screen.getByLabelText('Recovery Buy Limit Price (USDC)').value).toBe('2.31')
  expect(screen.getByLabelText('Note (optional)').value).toBe('keep me')
})

it('reports a recovery that fails while the section is collapsed and keeps its form', async () => {
  const pending = Promise.withResolvers()
  const cancelled = {
    id: 'trade-1', tradeType: 'sell_first', status: 'buy_cancelled', sellOrderId: 'sell-1', sellSize: 0.003,
    buyOrderId: 'buy-1', recoveryAttempts: [], lastCheck: null,
  }
  await mount({
    [tradesRead]: trades(cancelled),
    [`POST ${base}/manual-trade/trade-1/retry${pair}`]: () => pending.promise,
  })
  click(/^Retry recovery/)
  change('Recovery Buy Limit Price (USDC)', '94000')
  click('Place Recovery Buy')
  click(/Manual Trades/)
  expect(document.getElementById('manual-trades-content')).toBeNull()
  await act(async () => { pending.resolve(Response.json({ success: false, error: 'INSUFFICIENT_FUNDS' }, { status: 400 })) })
  await act(async () => { click(/Manual Trades/) })
  expect(screen.getByRole('alert').textContent).toMatch(/INSUFFICIENT_FUNDS/)
  expect(screen.getByLabelText('Recovery Buy Limit Price (USDC)').value).toBe('94000')
})

it('keeps the form opened for another order when an earlier import finishes, minus a match it used (#3175)', async () => {
  const imported = Promise.withResolvers()
  const otherSell = { ...sellOrder, orderId: 'sell-order-other', time: '2026-09-01T14:00:00Z' }
  await openImport([buyOrder, otherSell], { [`POST ${base}/manual-trade-buy${pair}`]: () => imported.promise })
  click('Import & Create Body')
  fireEvent.click(screen.getAllByRole('button', { name: /^Import (SELL|BUY) order / }).at(-1))
  expect(screen.getByRole('heading', { name: /Import SELL/ })).toBeTruthy()
  change('Note (optional)', 'typed for the sell')
  click(/Pair with Match/)
  fireEvent.click(screen.getByRole('button', { name: /^Select order .*buy-orde/i }))

  await act(async () => { imported.resolve(Response.json({ success: true })) })
  expect(screen.getByRole('heading', { name: /Import SELL/ })).toBeTruthy()
  expect(screen.getByLabelText('Note (optional)').value).toBe('typed for the sell')
  expect(screen.getByRole('button', { name: 'Select a match' }).disabled).toBe(true)
})

it('closes the open import when its primary order is successfully dismissed', async () => {
  const api = await openImport([sellOrder], { [`POST ${base}/dismiss-fills${pair}`]: { success: true } })
  expect(screen.getByRole('heading', { name: /Import SELL/ })).toBeTruthy()
  await act(async () => { click(/^Dismiss (SELL|BUY) order /) })
  expect(screen.queryByRole('heading', { name: /Import SELL/ })).toBeNull()
  expect(posts(api, 'dismiss-fills')).toHaveLength(1)
})

it('clears a paired match and reserves choice when a completed scan removes the match', async () => {
  let scans = 0
  const bigBuy = { ...buyOrder, totalBtc: 1 }
  const halfSell = { ...sellOrder, totalBtc: 0.5 }
  const api = await openImport([bigBuy, halfSell], {
    [`POST ${base}/unaccounted-fills${pair}`]: () => {
      scans += 1
      return { success: true, pending: false, unaccountedOrders: scans === 1 ? [bigBuy, halfSell] : [bigBuy] }
    },
  })
  click(/Pair with Match/)
  click(`Select order ${halfSell.orderId}`)
  fireEvent.click(screen.getByLabelText('Book the remainder as reserves'))
  expect(screen.getByRole('button', { name: 'Import Pair' }).disabled).toBe(false)

  await act(async () => { click('Fetch') })
  expect(screen.getByRole('heading', { name: /Import BUY/ })).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Select a match' }).disabled).toBe(true)
  expect(screen.queryByLabelText('Book the remainder as reserves')).toBeNull()
  expect(posts(api, 'unaccounted-fills')).toHaveLength(2)
})

it('closes the import when a failed scan clears the primary order list', async () => {
  let scans = 0
  await openImport([sellOrder], {
    [`POST ${base}/unaccounted-fills${pair}`]: () => {
      scans += 1
      return scans === 1
        ? { success: true, pending: false, unaccountedOrders: [sellOrder] }
        : Response.json({ success: false, error: 'Scan unavailable' }, { status: 503 })
    },
  })
  expect(screen.getByRole('heading', { name: /Import SELL/ })).toBeTruthy()
  await act(async () => { click('Fetch') })
  expect(screen.queryByRole('heading', { name: /Import SELL/ })).toBeNull()
  expect(screen.getByRole('alert').textContent).toMatch(/Scan unavailable/)
})

it.each([
  {
    name: 'a sell whose recovery buy has an unknown outcome',
    order: sellOrder,
    path: 'manual-trade',
    prepare: () => click('Place Recovery Buy'),
    submit: () => click('Import & Place Buy'),
    saved: { id: 'trade-2', tradeType: 'sell_first', status: 'sell_recorded', sellOrderId: sellOrder.orderId, sellSize: 1.5, recoveryIntent: { clientOrderId: 'recovery-client-4' } },
    expected: () => {
      expect(screen.getByText('Recovery unconfirmed')).toBeTruthy()
      expect(screen.getByRole('button', { name: /^Check Status/ })).toBeTruthy()
    },
  },
  {
    name: 'a buy whose body was not saved',
    order: buyOrder,
    path: 'manual-trade-buy',
    prepare: () => {},
    submit: () => click('Import & Create Body'),
    saved: { id: 'import-2', tradeType: 'buy_first', status: 'buy_recorded', buyOrderId: buyOrder.orderId, buySize: 1.5, bodyIntent: { phase: 'pending', bodyId: 'body-2' } },
    expected: () => expect(screen.getByRole('button', { name: /^Resume import/ })).toBeTruthy(),
  },
])('reloads tracked trades after a failed import of $name, keeping the draft (#3743)', async ({ order, path, prepare, submit, saved, expected }) => {
  let rows = []
  await openImport([order], {
    [tradesRead]: () => trades(...rows),
    [`POST ${base}/${path}${pair}`]: () => {
      rows = [saved]
      return { success: false, error: 'Import outcome unknown' }
    },
  })
  prepare()
  change('Note (optional)', 'keep me')
  await act(async () => { submit() })

  expected()
  expect(screen.getByText(/Import outcome unknown/)).toBeTruthy()
  expect(screen.getByLabelText('Note (optional)').value).toBe('keep me')
  expect(screen.getByRole('button', { name: /^Import (SELL|BUY) order / })).toBeTruthy()
})
