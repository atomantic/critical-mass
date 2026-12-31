import React from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { act, fireEvent, screen, within } from '@testing-library/react'
import ManualTrades from '../src/components/manual-trades/ManualTrades'
import { mockApi } from './fixtures/vitestApi'
import { renderWithToasts as render } from './renderWithToasts'

const pair = '?pair=BTC-USDC'
const base = '/api/coinbase/regime'
const tradesRead = `GET ${base}/manual-trades${pair}`
const sellOrder = { orderId: 'sell-order-1234567890', side: 'sell', totalBtc: 1.5, avgPrice: 2.5, totalUsdc: 3.75, time: '2026-09-01T12:00:00Z' }
const otherSell = { ...sellOrder, orderId: 'sell-order-0987654321', avgPrice: 2.6, time: '2026-09-01T13:00:00Z' }
const trades = (...rows) => ({ success: true, trades: rows })
const click = name => fireEvent.click(screen.getByRole('button', { name }))
const change = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } })
const posts = (api, path) => api.calls.filter(call => call.method === 'POST' && new URL(call.url).pathname === `${base}/${path}`)
const formOf = name => screen.getByRole('button', { name }).closest('form')

afterEach(() => {
  delete Element.prototype.scrollIntoView
})

async function openImport(orders, routes = {}) {
  const api = mockApi({
    [tradesRead]: trades(),
    [`POST ${base}/unaccounted-fills${pair}`]: { success: true, pending: false, unaccountedOrders: orders },
    ...routes,
  })
  await act(async () => { render(<ManualTrades pair="BTC-USDC" />) })
  click(/Manual Trades/)
  change('Start Date', '2026-09-01')
  click('Fetch')
  fireEvent.click((await screen.findAllByRole('button', { name: /^Import (SELL|BUY) order / }))[0])
  return api
}

it('exposes the full order ID on the table cell and the panel heading', async () => {
  await openImport([sellOrder])
  const fullIds = screen.getAllByTitle(sellOrder.orderId)
  expect(fullIds.map(el => el.tagName)).toEqual(expect.arrayContaining(['TD', 'H3']))
  expect(screen.getByRole('heading', { name: /Import SELL/ }).getAttribute('title')).toBe(sellOrder.orderId)
})

it('exposes the full order ID on a pair suggestion and on a tracked trade', async () => {
  const matchingBuy = { ...sellOrder, orderId: 'buy-order-1234567890', side: 'buy', avgPrice: 2.4 }
  const tracked = { id: 't1', tradeType: 'sell_first', status: 'completed', sellOrderId: 'tracked-sell-1234567890', sellPrice: 2.5, sellSize: 1.5, buyPrice: 2.4, buySize: 1.5 }
  await openImport([sellOrder, matchingBuy], { [tradesRead]: trades(tracked) })
  click(/^Pair with Match/)
  const suggestionRow = screen.getByRole('button', { name: `Select order ${matchingBuy.orderId}` }).closest('tr')
  expect(within(suggestionRow).getByTitle(matchingBuy.orderId).textContent).toBe('buy-orde...')
  expect(screen.getByTitle(tracked.sellOrderId).textContent).toBe('tracked-...')
})

it('highlights only the unaccounted row whose import panel is open', async () => {
  await openImport([sellOrder, otherSell])
  const rowOf = order => screen.getAllByTitle(order.orderId).find(el => el.tagName === 'TD').closest('tr')
  expect(rowOf(sellOrder).getAttribute('aria-current')).toBe('true')
  expect(rowOf(sellOrder).className).toContain('bg-purple-600/20')
  expect(rowOf(otherSell).getAttribute('aria-current')).toBeNull()
  expect(rowOf(otherSell).className).not.toContain('bg-purple-600/20')
})

it('scrolls the panel into view on open and when another order opens, not while typing', async () => {
  const scrollIntoView = vi.fn()
  Element.prototype.scrollIntoView = scrollIntoView
  await openImport([sellOrder, otherSell])
  expect(scrollIntoView).toHaveBeenCalledTimes(1)
  change('Note (optional)', 'rebalance')
  expect(scrollIntoView).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getAllByRole('button', { name: /^Import (SELL|BUY) order / })[1])
  expect(scrollIntoView).toHaveBeenCalledTimes(2)
})

it('keeps the link button disabled for a whitespace-only buy ID and posts nothing on submit', async () => {
  const api = await openImport([sellOrder], { [`POST ${base}/manual-trade${pair}`]: { success: true } })
  click('Link Existing Buy')
  change('Existing Buy Order ID', '   ')
  expect(screen.getByRole('button', { name: 'Enter buy order ID' }).disabled).toBe(true)
  fireEvent.submit(formOf('Enter buy order ID'))
  expect(posts(api, 'manual-trade')).toHaveLength(0)
})

it('trims surrounding spaces from the existing buy ID in the posted body', async () => {
  const api = await openImport([sellOrder], { [`POST ${base}/manual-trade${pair}`]: { success: true } })
  click('Link Existing Buy')
  change('Existing Buy Order ID', '  buy-xyz  ')
  await act(async () => { click('Import & Link Buy') })
  expect(await posts(api, 'manual-trade')[0].json()).toEqual({ sellOrderId: sellOrder.orderId, note: '', existingBuyOrderId: 'buy-xyz' })
})

it('submits once from the import button', async () => {
  const api = await openImport([sellOrder], { [`POST ${base}/manual-trade${pair}`]: { success: true } })
  click('Place Recovery Buy')
  await act(async () => { click('Import & Place Buy') })
  expect(posts(api, 'manual-trade')).toHaveLength(1)
})

it('posts a decimal recovery price through the form', async () => {
  const api = await openImport([sellOrder], { [`POST ${base}/manual-trade${pair}`]: { success: true } })
  click('Place Recovery Buy')
  change(/Recovery Buy Limit Price/, '2.755')
  // jsdom does not run native step validation, so assert the attribute that disables it in browsers.
  expect(formOf('Import & Place Buy').noValidate).toBe(true)
  await act(async () => { click('Import & Place Buy') })
  expect(await posts(api, 'manual-trade')[0].json()).toEqual({ sellOrderId: sellOrder.orderId, note: '', recoveryBuyPrice: 2.755 })
})

it('does not post when Cancel or a mode tab is clicked', async () => {
  const api = await openImport([sellOrder], { [`POST ${base}/manual-trade${pair}`]: { success: true } })
  click('Pair with Match')
  click('Import as Orphan')
  click('Link Existing Buy')
  click('Cancel')
  expect(posts(api, 'manual-trade')).toHaveLength(0)
  expect(screen.queryByRole('heading', { name: /Import SELL/ })).toBeNull()
})

// Keyboard focus follows the operator's own action (#3728). A real click focuses
// the button first; fireEvent does not.
const press = button => { button.focus(); fireEvent.click(button) }
const importButtons = () => screen.getAllByRole('button', { name: /^Import (SELL|BUY) order / })
const dismissButtons = () => screen.getAllByRole('button', { name: /^Dismiss (SELL|BUY) order / })
const sectionHeading = () => screen.getByRole('heading', { name: 'Unaccounted Exchange Fills' })
const thirdSell = { ...sellOrder, orderId: 'sell-order-5555555555', avgPrice: 2.7, time: '2026-09-01T14:00:00Z' }
const dismissRoute = `POST ${base}/dismiss-fills${pair}`
const importRoute = `POST ${base}/manual-trade${pair}`

function deferred() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

it('focuses the form heading on Import, including a second press for the open order', async () => {
  await openImport([sellOrder, otherSell])
  const heading = () => screen.getByRole('heading', { name: /Import SELL/ })
  await act(async () => { press(importButtons()[1]) })
  expect(document.activeElement).toBe(heading())
  expect(heading().getAttribute('title')).toBe(otherSell.orderId)
  await act(async () => { press(importButtons()[1]) })
  expect(document.activeElement).toBe(heading())
})

it('returns focus to the Import button of the same order on Cancel', async () => {
  await openImport([sellOrder, otherSell])
  await act(async () => { press(importButtons()[1]) })
  await act(async () => { press(screen.getByRole('button', { name: 'Cancel' })) })
  expect(document.activeElement).toBe(importButtons()[1])
})

it('moves focus to the next order after a successful import', async () => {
  const reply = deferred()
  await openImport([sellOrder, otherSell], { [importRoute]: () => reply.promise })
  const submit = screen.getByRole('button', { name: 'Record Sell' })
  await act(async () => { press(submit) })
  // The pending submit button stays focusable rather than dropping focus.
  expect(submit.disabled).toBe(false)
  expect(submit.getAttribute('aria-disabled')).toBe('true')
  await act(async () => { reply.resolve({ success: true }) })
  expect(importButtons()).toHaveLength(1)
  expect(document.activeElement).toBe(importButtons()[0])
})

it('leaves focus where the operator moved it while an import was running', async () => {
  const reply = deferred()
  await openImport([sellOrder, otherSell], { [importRoute]: () => reply.promise })
  await act(async () => { press(screen.getByRole('button', { name: 'Record Sell' })) })
  screen.getByLabelText('Start Date').focus()
  await act(async () => { reply.resolve({ success: true }) })
  expect(screen.queryByRole('heading', { name: /Import SELL/ })).toBeNull()
  expect(document.activeElement).toBe(screen.getByLabelText('Start Date'))
})

it.each([
  ['the next order after a middle row', 1, 1],
  ['the last remaining order after the last row', 2, 1],
])('moves focus on Dismiss to %s', async (_label, dismissed, expected) => {
  const reply = deferred()
  await openImport([sellOrder, otherSell, thirdSell], { [dismissRoute]: () => reply.promise })
  const button = dismissButtons()[dismissed]
  await act(async () => { press(button) })
  expect(button.disabled).toBe(false)
  expect(document.activeElement).toBe(button)
  await act(async () => { reply.resolve({ success: true }) })
  expect(importButtons()).toHaveLength(2)
  expect(document.activeElement).toBe(importButtons()[expected])
})

it('moves focus to the section heading after the only order is dismissed', async () => {
  await openImport([sellOrder], { [dismissRoute]: { success: true } })
  await act(async () => { press(dismissButtons()[0]) })
  expect(screen.queryByRole('button', { name: /^Import (SELL|BUY) order / })).toBeNull()
  expect(document.activeElement).toBe(sectionHeading())
  expect(sectionHeading().getAttribute('tabindex')).toBe('-1')
})

it('keeps focus on Dismiss when the request fails', async () => {
  const reply = deferred()
  await openImport([sellOrder, otherSell], { [dismissRoute]: () => reply.promise })
  const button = dismissButtons()[0]
  await act(async () => { press(button) })
  await act(async () => { reply.resolve(Response.json({ error: 'nope' }, { status: 500 })) })
  expect(importButtons()).toHaveLength(2)
  expect(document.activeElement).toBe(button)
})

it('leaves focus where the operator moved it while a dismiss was running', async () => {
  const reply = deferred()
  await openImport([sellOrder, otherSell], { [dismissRoute]: () => reply.promise })
  await act(async () => { press(dismissButtons()[0]) })
  screen.getByLabelText('Start Date').focus()
  await act(async () => { reply.resolve({ success: true }) })
  expect(importButtons()).toHaveLength(1)
  expect(document.activeElement).toBe(screen.getByLabelText('Start Date'))
})

it('does not move focus when a new scan removes a row and its form', async () => {
  let orders = [sellOrder, otherSell]
  await openImport(orders, { [`POST ${base}/unaccounted-fills${pair}`]: () => ({ success: true, pending: false, unaccountedOrders: orders }) })
  orders = [otherSell]
  // fireEvent leaves focus on <body>, as a change the operator did not make would.
  document.activeElement.blur()
  await act(async () => { click('Fetch') })
  expect(importButtons()).toHaveLength(1)
  expect(screen.queryByRole('heading', { name: /Import SELL/ })).toBeNull()
  expect(document.activeElement).toBe(document.body)
})
