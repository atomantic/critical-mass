import React from 'react'
import { describe, expect, it } from 'vitest'
import { act, fireEvent, screen, cleanup as unmountRendered } from '@testing-library/react'
import ManualTrades from '../src/components/manual-trades/ManualTrades'
import { mockApi } from './fixtures/vitestApi'
import { renderWithToasts as render } from './renderWithToasts'


const cancelledTrade = (overrides = {}) => ({
  id: 'trade-1',
  tradeType: 'sell_first',
  status: 'buy_cancelled',
  sellOrderId: 'sell-order-1',
  sellPrice: 100000,
  sellSize: 0.003,
  buyOrderId: 'buy-order-1',
  buyPrice: 95000,
  buySize: 0.001,
  recoveryAttempts: [{ orderId: 'buy-order-1', outcome: 'cancelled', filledSize: 0.001 }],
  lastCheck: { at: 1, error: null, message: 'Recovery buy buy-order-1 was CANCELLED after executing 0.001; 0.002 still to recover' },
  note: '',
  ...overrides,
})

const pendingImport = (overrides = {}) => ({
  id: 'import-1', tradeType: 'buy_first', status: 'buy_recorded',
  buyOrderId: 'imported-buy-1', buyPrice: 50000, buySize: 0.002,
  bodyIntent: { phase: 'pending', bodyId: 'imported-body-1' },
  ...overrides,
})
const completedImport = () => pendingImport({
  status: 'tp_pending', bodyId: 'imported-body-1',
  bodyIntent: { phase: 'committed', bodyId: 'imported-body-1' },
})


const pair = '?pair=BTC-USDC'
const base = '/api/coinbase/regime'
const retry = `POST ${base}/manual-trade/trade-1/retry${pair}`
const resume = `POST ${base}/manual-trade/import-1/resume${pair}`
const check = `POST ${base}/manual-trade/trade-1/check${pair}`
const trades = (...rows) => ({ success: true, trades: rows })
const button = name => screen.getByRole('button', { name })
const click = name => fireEvent.click(button(name))
const change = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } })
const writes = ({ calls }) => calls.filter(call => call.method === 'POST')

async function mount(read, routes = {}) {
  const api = mockApi({ [`GET ${base}/manual-trades${pair}`]: read, ...routes })
  await act(async () => { render(<ManualTrades pair="BTC-USDC" />) })
  return api
}

it('loads on mount and expands to show a cancelled recovery with its controls and last check', async () => {
  await mount(trades(cancelledTrade()))
  expect(document.getElementById('manual-trades-content')).toBeTruthy()
  expect(screen.getByText('Recovery Cancelled')).toBeTruthy()
  expect(screen.getByText(/Recovered 0\.00100000 of 0\.00300000/)).toBeTruthy()
  expect(screen.getByText(/0\.002 still to recover/)).toBeTruthy()
  expect(button(/^Retry recovery/)).toBeTruthy()
  expect(button(/^Link replacement/)).toBeTruthy()
  expect(screen.queryByRole('button', { name: /^Check Status/ })).toBeNull()
})

it('shows and checks a cold-loaded unconfirmed recovery without offering a replacement', async () => {
  const clientOrderId = 'recovery-client-1'
  const blocked = `Exchange lookup failed for ${clientOrderId}`
  let trade = cancelledTrade({
    status: 'sell_recorded', buyOrderId: null, recoveryAttempts: [],
    recoveryIntent: { clientOrderId }, lastCheck: { error: blocked },
  })
  const releasedMessage = `Recovery buy ${clientOrderId} was never received by the exchange`
  let available = false
  const api = await mount(() => {
    if (!trade.recoveryIntent) throw new Error('Status refresh failed')
    return trades(trade)
  }, {
    [check]: () => {
      if (!available) return { success: false, error: `Exchange still unavailable for ${clientOrderId}` }
      trade = { ...trade, recoveryIntent: null, lastCheck: { message: releasedMessage } }
      return { success: true, released: true, message: releasedMessage, trade }
    },
  })

  expect(document.getElementById('manual-trades-content')).toBeTruthy()
  expect(screen.getByText('Recovery unconfirmed')).toBeTruthy()
  expect(screen.getByRole('alert').textContent).toBe(blocked)
  expect(screen.queryByRole('button', { name: /^Retry recovery/ })).toBeNull()
  expect(screen.queryByRole('button', { name: /^Link replacement/ })).toBeNull()

  change('Filter tracked manual trades', 'recovery unconfirmed')
  click(/^Check Status/)
  expect(await screen.findByText(/Exchange still unavailable for recovery-client-1/)).toBeTruthy()
  expect(button(/^Check Status/)).toBeTruthy()
  change('Filter tracked manual trades', '')

  available = true
  click(/^Check Status/)
  expect(await screen.findByText(releasedMessage)).toBeTruthy()
  expect(await screen.findByText(/Status refresh failed/)).toBeTruthy()
  expect(button(/^Retry recovery/)).toBeTruthy()
  expect(button(/^Link replacement/)).toBeTruthy()
  expect(screen.queryByRole('button', { name: /^Check Status/ })).toBeNull()
  expect(writes(api)).toHaveLength(2)
})

it('shows the recovery client order id when a durable intent has no last check', async () => {
  await mount(trades(cancelledTrade({
    recoveryIntent: { clientOrderId: 'replacement-client-2' }, lastCheck: null,
  })))
  expect(screen.getByText('Recovery unconfirmed')).toBeTruthy()
  expect(screen.getByText('replacement-client-2')).toBeTruthy()
  expect(button(/^Check Status/)).toBeTruthy()
  expect(screen.queryByRole('button', { name: /^Retry recovery/ })).toBeNull()
})

it('stays collapsed when nothing is outstanding', async () => {
  await mount(trades(cancelledTrade({ status: 'completed', lastCheck: null })))
  expect(document.getElementById('manual-trades-content')).toBeNull()
})

it('submits Retry recovery for the existing trade and reports a refusal without losing the row', async () => {
  let trade = cancelledTrade()
  let refuse = true
  const api = await mount(() => trades(trade), {
    [retry]: () => {
      if (refuse) return { success: false, error: 'Failed to place recovery buy: INSUFFICIENT_FUNDS' }
      trade = cancelledTrade({ status: 'buy_pending', buyOrderId: 'buy-order-2' })
      return { success: true, placed: true, trade }
    },
  })
  click(/^Retry recovery/)
  change('Recovery Buy Limit Price (USDC)', '94000')
  click('Place Recovery Buy')
  expect((await screen.findByRole('alert')).textContent).toMatch(/INSUFFICIENT_FUNDS/)
  expect(await writes(api)[0].json()).toEqual({ recoveryBuyPrice: 94000 })
  expect(screen.getByLabelText('Recovery Buy Limit Price (USDC)').value).toBe('94000')
  expect(button(/^Link replacement/)).toBeTruthy()
  refuse = false
  click('Place Recovery Buy')
  expect(await screen.findByText(/Placed recovery buy buy-order-2/)).toBeTruthy()
  expect(screen.queryByLabelText('Recovery Buy Limit Price (USDC)')).toBeNull()
})

it('links a replacement order id through the same row action', async () => {
  let trade = cancelledTrade()
  const api = await mount(() => trades(trade), {
    [retry]: () => {
      trade = cancelledTrade({ status: 'buy_pending', buyOrderId: 'manual-buy-9' })
      return { success: true, linked: true, trade }
    },
  })
  click(/^Link replacement/)
  change('Replacement Buy Order ID', ' manual-buy-9 ')
  await act(async () => { click('Link Buy') })
  expect(await writes(api)[0].json()).toEqual({ existingBuyOrderId: 'manual-buy-9' })
})

it('shows a failed status check on a pending row and keeps Check Status available', async () => {
  await mount(trades(cancelledTrade({
    status: 'buy_pending', lastCheck: null, recoveryAttempts: [{ orderId: 'buy-order-1', outcome: null }],
  })), { [check]: { success: false, error: 'Failed to check buy order: 503 upstream' } })
  click(/^Check Status/)
  expect((await screen.findByRole('alert')).textContent).toMatch(/503 upstream/)
  expect(button(/^Check Status/)).toBeTruthy()
  expect(screen.queryByRole('button', { name: /^Retry recovery/ })).toBeNull()
})

it('expands a cold-loaded pending import with its full identities and resume action', async () => {
  await mount(trades(pendingImport()))
  expect(document.getElementById('manual-trades-content')).toBeTruthy()
  expect(screen.getByText('Import unfinished')).toBeTruthy()
  expect(screen.getByText(/Buy imported-buy-1.*body imported-body-1/)).toBeTruthy()
  expect(screen.getByText(/may place its take-profit sell/)).toBeTruthy()
  expect(button(/^Resume import/)).toBeTruthy()
})

it('does not treat an intentional ledger-only buy as an interrupted import', async () => {
  await mount(trades(pendingImport({ bodyIntent: null })))
  expect(document.getElementById('manual-trades-content')).toBeNull()
})

it('keeps failed recovery visible after a reload and retries the same trade', async () => {
  let trade = pendingImport()
  let refuse = true
  const api = await mount(() => trades(trade), {
    [resume]: () => {
      if (refuse) return { success: false, error: 'Body publication unavailable' }
      trade = completedImport()
      return { success: true, trade }
    },
  })
  click(/^Resume import/)
  expect(await screen.findByText(/Body publication unavailable/)).toBeTruthy()
  expect(button(/^Resume import/)).toBeTruthy()
  unmountRendered()
  await act(async () => { render(<ManualTrades pair="BTC-USDC" />) })
  expect(screen.getByText('Import unfinished')).toBeTruthy()
  refuse = false
  click(/^Resume import/)
  expect(await screen.findByText(/Import completed/)).toBeTruthy()
  expect(writes(api)).toHaveLength(2)
  expect(writes(api).every(request => request.body === null)).toBe(true)
  expect(screen.queryByRole('button', { name: /^Resume import/ })).toBeNull()
})

it('prevents duplicate submissions while the server is finishing the import', async () => {
  const pending = Promise.withResolvers()
  let trade = pendingImport()
  const api = await mount(() => trades(trade), { [resume]: () => pending.promise })
  const submit = button(/^Resume import/)
  fireEvent.click(submit)
  fireEvent.click(submit)
  expect(writes(api)).toHaveLength(1)
  expect(button(/^Resuming import/).getAttribute('aria-disabled')).toBe('true')
  trade = completedImport()
  await act(async () => { pending.resolve({ success: true, trade }) })
})

it('preserves successful completion when the follow-up read fails', async () => {
  let resumed = false
  await mount(() => {
    if (resumed) throw new Error('Status unavailable')
    return trades(pendingImport())
  }, { [resume]: () => {
    resumed = true
    return { success: true, trade: completedImport() }
  } })
  click(/^Resume import/)
  expect(await screen.findByText(/Import completed, but status could not refresh/)).toBeTruthy()
  expect(screen.queryByText(/Import recovery failed/)).toBeNull()
  expect(screen.queryByRole('button', { name: /^Resume import/ })).toBeNull()
})

it('cannot resurrect a pending intent from a read started before resume', async () => {
  let reads = 0
  const old = Promise.withResolvers()
  let trade = pendingImport()
  await mount(() => ++reads === 2 ? old.promise : trades(trade), {
    [resume]: () => {
      trade = completedImport()
      return { success: true, trade }
    },
  })
  click('Refresh')
  expect(reads).toBe(2)
  await act(async () => { click(/^Resume import/) })
  await act(async () => { old.resolve(trades(pendingImport())) })
  expect(screen.queryByText(/Import unfinished/)).toBeNull()
  expect(screen.getByText('TP Pending')).toBeTruthy()
})

it('makes an unavailable cold-load status visible with a refresh exit', async () => {
  await mount({ success: false, error: 'Engine disconnected' })
  expect(screen.getByText(/Engine disconnected/)).toBeTruthy()
  expect(button('Refresh')).toBeTruthy()
})

const priceInput = () => screen.getByLabelText('Recovery Buy Limit Price (USDC)')

it('clears a stale recovery error and aria-invalid as soon as the operator edits the price', async () => {
  const api = await mount(trades(cancelledTrade()))
  click(/^Retry recovery/)
  change('Recovery Buy Limit Price (USDC)', '0')
  click('Place Recovery Buy')
  expect(await screen.findByText(/must be a positive number/)).toBeTruthy()
  expect(priceInput().getAttribute('aria-invalid')).toBe('true')
  change('Recovery Buy Limit Price (USDC)', '95000')
  expect(screen.queryByText(/must be a positive number/)).toBeNull()
  expect(priceInput().getAttribute('aria-invalid')).not.toBe('true')
  expect(writes(api)).toHaveLength(0)
})

it('submits a decimal recovery price when the form is submitted', async () => {
  let trade = cancelledTrade()
  const api = await mount(() => trades(trade), {
    [retry]: () => {
      trade = cancelledTrade({ status: 'buy_pending', buyOrderId: 'buy-order-2' })
      return { success: true, placed: true, trade }
    },
  })
  click(/^Retry recovery/)
  change('Recovery Buy Limit Price (USDC)', '95000.5')
  expect(priceInput().form.noValidate).toBe(true)
  await act(async () => { fireEvent.submit(priceInput().form) })
  expect(await screen.findByText(/Placed recovery buy buy-order-2/)).toBeTruthy()
  expect(await writes(api)[0].json()).toEqual({ recoveryBuyPrice: 95000.5 })
})

it('submits a replacement order id when the form is submitted', async () => {
  let trade = cancelledTrade()
  const api = await mount(() => trades(trade), {
    [retry]: () => {
      trade = cancelledTrade({ status: 'buy_pending', buyOrderId: 'manual-buy-9' })
      return { success: true, linked: true, trade }
    },
  })
  click(/^Link replacement/)
  change('Replacement Buy Order ID', ' manual-buy-9 ')
  await act(async () => { fireEvent.submit(screen.getByLabelText('Replacement Buy Order ID').form) })
  expect(await writes(api)[0].json()).toEqual({ existingBuyOrderId: 'manual-buy-9' })
})

it('sends nothing when a blank recovery value is submitted', async () => {
  const api = await mount(trades(cancelledTrade()))
  click(/^Retry recovery/)
  await act(async () => { fireEvent.submit(priceInput().form) })
  expect(writes(api)).toHaveLength(0)
  expect(screen.queryByText(/must be a positive number/)).toBeNull()
})

it('keeps Delete in the same action group as Retry recovery and Link replacement on a sell_recorded row', async () => {
  // The pending import expands the section; sell_recorded alone would leave it collapsed.
  await mount(trades(cancelledTrade({ id: 'trade-2', status: 'sell_recorded', lastCheck: null, recoveryAttempts: [] }), pendingImport()))
  const group = button(/^Retry recovery/).parentElement
  expect(button(/^Link replacement/).parentElement).toBe(group)
  expect(button(/^Delete trade /).parentElement).toBe(group)
})

it('keeps Check Status focused and sends one check while it runs (#3727)', async () => {
  const reply = Promise.withResolvers()
  const api = await mount(trades(cancelledTrade({
    status: 'buy_pending', lastCheck: null, recoveryAttempts: [{ orderId: 'buy-order-1', outcome: null }],
  })), { [check]: () => reply.promise })
  const action = button(/^Check Status/)
  action.focus()
  await act(async () => { fireEvent.click(action) })
  fireEvent.click(action)
  expect(action.textContent).toBe('Checking...')
  expect(action.disabled).toBe(false)
  expect(action.getAttribute('aria-disabled')).toBe('true')
  await act(async () => { reply.resolve({ success: false, error: 'Failed to check buy order' }) })
  expect(writes(api)).toHaveLength(1)
  expect(document.activeElement).toBe(action)
})

it('keeps the tracked-trades Refresh focused and sends one read while it runs (#3727)', async () => {
  let reply = trades(cancelledTrade())
  const api = await mount(() => reply)
  const pending = Promise.withResolvers()
  reply = pending.promise
  const refresh = button('Refresh')
  refresh.focus()
  await act(async () => { fireEvent.click(refresh) })
  fireEvent.click(refresh)
  expect(refresh.textContent).toBe('...')
  expect(refresh.disabled).toBe(false)
  expect(refresh.getAttribute('aria-disabled')).toBe('true')
  await act(async () => { pending.resolve({ success: false, error: 'Status refresh failed' }) })
  expect(api.calls).toHaveLength(2)
  expect(refresh.textContent).toBe('Refresh')
  expect(document.activeElement).toBe(refresh)
})

it('keeps Resume import focused and sends one request while it runs (#3727)', async () => {
  const reply = Promise.withResolvers()
  const api = await mount(trades(pendingImport()), { [resume]: () => reply.promise })
  const action = button(/^Resume import/)
  action.focus()
  await act(async () => { fireEvent.click(action) })
  fireEvent.click(action)
  expect(action.textContent).toBe('Resuming import...')
  expect(action.disabled).toBe(false)
  expect(action.getAttribute('aria-disabled')).toBe('true')
  await act(async () => { reply.resolve({ success: false, error: 'Import recovery failed' }) })
  expect(writes(api)).toHaveLength(1)
  expect(action.textContent).toBe('Resume import')
  expect(document.activeElement).toBe(action)
})

it('keeps the recovery submit focused and places one buy while it runs (#3727)', async () => {
  const reply = Promise.withResolvers()
  const api = await mount(trades(cancelledTrade()), { [retry]: () => reply.promise })
  click(/^Retry recovery/)
  const submit = button('Place Recovery Buy')
  expect(submit.disabled).toBe(true)
  change('Recovery Buy Limit Price (USDC)', '94000')
  submit.focus()
  await act(async () => { fireEvent.click(submit) })
  fireEvent.click(submit)
  fireEvent.submit(submit.closest('form'))
  expect(submit.textContent).toBe('Submitting...')
  expect(submit.disabled).toBe(false)
  expect(submit.getAttribute('aria-disabled')).toBe('true')
  await act(async () => { reply.resolve({ success: false, error: 'Recovery failed' }) })
  expect(writes(api)).toHaveLength(1)
  expect(submit.textContent).toBe('Place Recovery Buy')
  expect(document.activeElement).toBe(submit)
})

it('shows an unconfirmed recovery after a Retry recovery whose outcome is unknown (#3743)', async () => {
  let trade = cancelledTrade()
  await mount(() => trades(trade), {
    [retry]: () => {
      trade = cancelledTrade({ status: 'sell_recorded', buyOrderId: null, recoveryIntent: { clientOrderId: 'recovery-client-3' } })
      return { success: false, error: 'Recovery buy outcome unknown' }
    },
  })
  click(/^Retry recovery/)
  change('Recovery Buy Limit Price (USDC)', '94000')
  await act(async () => { click('Place Recovery Buy') })

  expect(screen.getByText('Recovery unconfirmed')).toBeTruthy()
  expect(screen.getByRole('alert').textContent).toMatch(/Recovery buy outcome unknown/)
  expect(button(/^Check Status/)).toBeTruthy()
  expect(screen.queryByRole('button', { name: /^Retry recovery/ })).toBeNull()
  expect(screen.queryByRole('button', { name: /^Link replacement/ })).toBeNull()
  expect(screen.queryByLabelText('Recovery Buy Limit Price (USDC)')).toBeNull()
})

describe('focus after restoring a dismissed order (#3795)', () => {
  const restoreRoute = `POST ${base}/undismiss-fills${pair}`
  const scanRoute = `POST ${base}/unaccounted-fills${pair}`
  const restoreButton = id => button(`Restore order ${id}`)
  const listing = (dismissedOrderIds, overrides = {}) => ({
    success: true, trades: [], dismissedOrderIds, scanStartDate: '2026-12-01T00:00:00Z', ...overrides,
  })
  // A fund whose dismissed list shrinks when a restore lands, as the server's re-read does.
  function dismissedFund(initial, { restore = () => ({ success: true, restored: 1 }), scanStart = '2026-12-01T00:00:00Z' } = {}) {
    let dismissed = initial
    return mount(() => listing(dismissed, { scanStartDate: scanStart }), {
      [restoreRoute]: async (request) => {
        const { orderIds: [orderId] } = await request.json()
        const result = restore(orderId)
        if (result.success) dismissed = dismissed.filter(id => id !== orderId)
        return result
      },
      [scanRoute]: () => ({ success: true, pending: false, unaccountedOrders: [] }),
    })
  }
  async function openDismissed(count) {
    click(/^Manual Trades/)
    await act(async () => {})
    click(`Dismissed (${count})`)
  }
  async function restoreAndSettle(name) {
    await act(async () => { fireEvent.click(restoreButton(name)) })
  }

  it('moves focus to the next Restore button when one of several is restored', async () => {
    await dismissedFund(['order-a', 'order-b', 'order-c'])
    await openDismissed(3)
    restoreButton('order-b').focus()
    await restoreAndSettle('order-b')
    expect(document.activeElement).toBe(restoreButton('order-c'))
  })

  it('clamps focus to the new last Restore button when the last-positioned one is restored', async () => {
    await dismissedFund(['order-a', 'order-b', 'order-c'])
    await openDismissed(3)
    restoreButton('order-c').focus()
    await restoreAndSettle('order-c')
    expect(document.activeElement).toBe(restoreButton('order-b'))
  })

  it('moves focus to the next Restore button when a restore finds the order already on a tracked trade', async () => {
    await dismissedFund(['order-a', 'order-b'], { restore: () => ({ success: true, restored: 0 }) })
    await openDismissed(2)
    restoreButton('order-a').focus()
    await restoreAndSettle('order-a')
    expect(document.activeElement).toBe(restoreButton('order-b'))
  })

  it('moves focus to Fetch when the only dismissed order is restored', async () => {
    await dismissedFund(['order-a'])
    await openDismissed(1)
    restoreButton('order-a').focus()
    await restoreAndSettle('order-a')
    expect(document.activeElement).toBe(button(/^Fetch/))
  })

  it('moves focus to the unaccounted heading when the only dismissed order is restored and Fetch is disabled', async () => {
    await dismissedFund(['order-a'], { scanStart: null })
    await openDismissed(1)
    restoreButton('order-a').focus()
    await restoreAndSettle('order-a')
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Unaccounted Exchange Fills' }))
  })

  it('leaves focus alone when the operator moved it elsewhere during the restore', async () => {
    const reply = Promise.withResolvers()
    let dismissed = ['order-a', 'order-b']
    await mount(() => listing(dismissed), {
      [restoreRoute]: () => reply.promise,
      [scanRoute]: () => ({ success: true, pending: false, unaccountedOrders: [] }),
    })
    await openDismissed(2)
    const toggle = button('Dismissed (2)')
    restoreButton('order-a').focus()
    await act(async () => { fireEvent.click(restoreButton('order-a')) })
    toggle.focus()
    dismissed = ['order-b']
    await act(async () => { reply.resolve({ success: true, restored: 1 }) })
    expect(document.activeElement).toBe(toggle)
  })

  it('does not move focus when a background refresh removes a dismissed order', async () => {
    let dismissed = ['order-a', 'order-b']
    await mount(() => listing(dismissed))
    await openDismissed(2)
    dismissed = ['order-b']
    // Focus sits on the row that goes away, and nothing was restored from here.
    restoreButton('order-a').focus()
    await act(async () => { fireEvent.click(button('Refresh')) })
    expect(screen.queryByRole('button', { name: 'Restore order order-a' })).toBeNull()
    expect(document.activeElement).toBe(document.body)
  })

  it('keeps focus on the Restore button when the restore fails', async () => {
    await dismissedFund(['order-a', 'order-b'], { restore: () => ({ success: false, error: 'Restore failed' }) })
    await openDismissed(2)
    restoreButton('order-a').focus()
    await restoreAndSettle('order-a')
    expect(document.activeElement).toBe(restoreButton('order-a'))
  })

  it('moves focus to Fetch when the error banner Dismiss button is used', async () => {
    await mount(() => listing([]), {
      [scanRoute]: () => ({ success: false, error: 'Scan failed' }),
    })
    click(/^Manual Trades/)
    await act(async () => { fireEvent.click(button('Fetch')) })
    const dismissError = screen.getByRole('button', { name: 'Dismiss error' })
    dismissError.focus()
    fireEvent.click(dismissError)
    expect(screen.queryByRole('button', { name: 'Dismiss error' })).toBeNull()
    expect(document.activeElement).toBe(button(/^Fetch/))
  })
})
