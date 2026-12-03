import React from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import Dashboard from '../src/components/Dashboard'
import DcaPlacementRecovery from '../src/components/DcaPlacementRecovery'
import DcaPendingBuyRecovery from '../src/components/DcaPendingBuyRecovery'
import { mockApi } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'
import { renderWithToasts as render } from './renderWithToasts'

afterEach(() => { cleanup(); vi.useRealTimers() })

HTMLDialogElement.prototype.showModal ??= function () { this.open = true }

const intent = {
  id: 'intent-synthetic', clientOrderId: 'client-synthetic', side: 'buy', productId: 'ETH-USDC',
  createdAt: '2026-01-01T00:00:00Z', needsAttention: true,
}
const pendingBuy = { orderId: 'accepted-buy', runId: 'daily-2000-01-01', clientOrderId: 'accepted-client', lastError: 'Status unavailable' }
const dashboardSummary = { config: {}, state: { pendingDcaBuy: pendingBuy }, stats: {}, nextTrade: {} }
const base = '/api/coinbase'
const pair = '?pair=ETH-USDC'
const reconcile = `POST ${base}/reconcile-placement-intent${pair}`
const resume = `POST ${base}/resume-pending-buy${pair}`
const status = `GET ${base}/status${pair}`
const buyState = (pendingDcaBuy, placementIntents) => ({ state: { pendingDcaBuy }, placementIntents, config: {} })
const button = name => screen.getByRole('button', { name })
const click = name => fireEvent.click(button(name))
const discard = () => { click('Discard'); return within(screen.getByRole('dialog', { name: 'Discard the placement intent' })) }
const panel = () => within(screen.getByRole('region', { name: 'DCA buy fill recovery' }))
const writes = ({ calls }) => calls.filter(call => call.method === 'POST')

function renderPlacement(props = {}) {
  return render(<DcaPlacementRecovery exchange="coinbase" pair="ETH-USDC" intents={[intent]} {...props} />)
}

function stubDashboard(routes) {
  return {
    realtime: fakeRealtime({ shared: true }),
    ...mockApi({ [`GET ${base}/regime/status${pair}`]: { running: true }, ...routes }),
  }
}

function renderDashboard(summary = dashboardSummary) {
  return render(<Dashboard pair="ETH-USDC" summary={summary} />)
}

it('shows a stranded buy on cold load without any failed sells, and retains it on reload', () => {
  for (let reload = 0; reload < 2; reload++) {
    const view = renderPlacement()
    expect(screen.getByText(/Automation is blocked/)).toBeTruthy()
    expect(screen.getByText(/intent-synthetic/)).toBeTruthy()
    expect(screen.getByText(/client-synthetic/)).toBeTruthy()
    expect(button('Discard').disabled).toBe(false)
    view.unmount()
  }
})

it('keeps rejected discards visible and retryable without clearing the block', async () => {
  const api = mockApi({ [reconcile]: Response.json({ success: false, error: 'Intent could not be persisted; block retained' }, { status: 503 }) })
  renderPlacement()
  const dialog = discard()
  fireEvent.click(dialog.getByRole('button', { name: 'Discard intent' }))
  expect((await dialog.findByRole('alert')).textContent).toMatch(/Intent could not be persisted; block retained/)
  expect(writes(api)).toHaveLength(1)
  expect(await writes(api)[0].json()).toEqual({ intentId: intent.id, action: 'discard' })
  expect(dialog.getByRole('button', { name: 'Discard intent' }).disabled).toBe(false)
  expect(screen.getByText(/Automation is blocked/)).toBeTruthy()
})

it('requires explicit discard confirmation and serializes repeated clicks', async () => {
  const pending = Promise.withResolvers()
  const api = mockApi({ [reconcile]: () => pending.promise })
  const onResolved = vi.fn()
  renderPlacement({ onResolved })
  const dialog = discard()
  expect(writes(api)).toHaveLength(0)
  expect(dialog.getByText(/confirming this placement has no live order/)).toBeTruthy()
  const action = dialog.getByRole('button', { name: 'Discard intent' })
  fireEvent.click(action)
  fireEvent.click(action)
  expect(writes(api)).toHaveLength(1)
  expect(await writes(api)[0].json()).toEqual({ intentId: intent.id, action: 'discard' })
  expect(dialog.getByRole('button', { name: 'Working…' }).disabled).toBe(true)
  const reply = { success: true, placementIntents: [], message: 'Discarded; placements resume' }
  await act(async () => { pending.resolve(reply) })
  expect(onResolved).toHaveBeenCalledWith(reply)
  expect(screen.getByText(/Discarded; placements resume/)).toBeTruthy()
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('preserves a successful discard when the follow-up read fails', async () => {
  mockApi({ [reconcile]: { success: true, placementIntents: [], message: 'Intent discarded; placements resume.' } })
  renderPlacement({ onResolved: async () => { throw new Error('offline') } })
  fireEvent.click(discard().getByRole('button', { name: 'Discard intent' }))
  expect(await screen.findByText(/Intent discarded; placements resume/)).toBeTruthy()
  expect(screen.getByText(/Placement reconciled, but the dashboard could not refresh/)).toBeTruthy()
  expect(screen.queryByText(/Transactions → Import|reconciliation failed/i)).toBeNull()
})

it('retains the row and confirmation after a lost response', async () => {
  mockApi({ [reconcile]: () => { throw new Error('Network interrupted') } })
  renderPlacement()
  const dialog = discard()
  fireEvent.click(dialog.getByRole('button', { name: 'Discard intent' }))
  expect(await dialog.findByText(/Network interrupted/)).toBeTruthy()
  expect(dialog.getByRole('button', { name: 'Cancel' })).toBeTruthy()
  expect(dialog.getByRole('button', { name: 'Discard intent' })).toBeTruthy()
  expect(screen.getByText(/Automation is blocked/)).toBeTruthy()
})

it('shows manual verification details without a client id and offers only file repair for corruption', () => {
  const { rerender } = renderPlacement({ intents: [{ ...intent, clientOrderId: null }] })
  expect(button('Discard').disabled).toBe(false)
  expect(screen.getByText(/No client order id was recorded/)).toBeTruthy()
  expect(screen.getByText(/Cancel any live order/)).toBeTruthy()
  expect(screen.getByText(/ETH-USDC/)).toBeTruthy()
  rerender(<DcaPlacementRecovery exchange="coinbase" pair="ETH-USDC" intents={[
    { ...intent, id: 'unreadable-intent-file', recoveryHint: 'Repair placement-intents.json' },
  ]} />)
  expect(screen.getByText(/Repair placement-intents.json/)).toBeTruthy()
  expect(screen.queryAllByRole('button')).toHaveLength(0)
})

it('renders nothing for an empty or still in-flight intent list', () => {
  const { container, rerender } = renderPlacement({ intents: [] })
  expect(container.textContent).toBe('')
  rerender(<DcaPlacementRecovery exchange="coinbase" pair="ETH-USDC" intents={[{ ...intent, needsAttention: false }]} />)
  expect(container.textContent).toBe('')
})

it('wires authoritative status into the dashboard above its controls and fences pre-reconcile reads', async () => {
  vi.useFakeTimers()
  const old = Promise.withResolvers()
  let reads = 0
  const { calls } = stubDashboard({
    [status]: () => {
      reads++
      if (reads === 2) return old.promise
      return { placementIntents: reads === 1 ? [intent] : [], failedSells: [] }
    },
    [reconcile]: { success: true, placementIntents: [] },
  })
  await act(async () => { renderDashboard() })
  const row = screen.getByText(/intent-synthetic/)
  const automation = screen.getByRole('switch', { name: 'Automation' })
  expect(row.compareDocumentPosition(automation) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
  expect(reads).toBe(2)
  const confirm = discard().getByRole('button', { name: 'Discard intent' })
  await act(async () => { fireEvent.click(confirm) })
  expect(reads).toBe(3)
  expect(calls.find(call => call.method === 'POST')).toBeTruthy()
  await act(async () => { old.resolve({ placementIntents: [intent] }) })
  expect(screen.queryByText(/intent-synthetic/)).toBeNull()
})

it('is expanded on cold load and reload, with the order identity, blocked step and safe exit', () => {
  for (let reload = 0; reload < 2; reload++) {
    const view = render(<DcaPendingBuyRecovery pendingBuy={pendingBuy} />)
    expect(panel().getByText(/accepted-buy/)).toBeTruthy()
    expect(panel().getByText(/accepted-client/)).toBeTruthy()
    expect(panel().getByText(/Further buys are withheld/).textContent).toMatch(/cannot place another buy/)
    expect(panel().getByText('Status unavailable')).toBeTruthy()
    expect(button('Resume buy recovery').disabled).toBe(false)
    view.unmount()
  }
})

it('explains disabled recovery and links the unresolved placement exit', () => {
  render(<DcaPendingBuyRecovery pendingBuy={pendingBuy} dryRun placementIntents={[intent]} />)
  expect(button('Resume buy recovery').disabled).toBe(true)
  expect(panel().getByText(/Turn off Dry Run/)).toBeTruthy()
  expect(panel().getByText(/Recovery is blocked/)).toBeTruthy()
  expect(panel().getByRole('link', { name: 'Reconcile the placement above' }).getAttribute('href')).toBe('#dca-placement-recovery')
})

it('feeds the panel from persisted summary and authoritative live status above controls', async () => {
  const pending = Promise.withResolvers()
  stubDashboard({ [status]: () => pending.promise })
  renderDashboard()
  expect(panel().getByText(/accepted-buy/)).toBeTruthy()
  await act(async () => { pending.resolve(buyState({ ...pendingBuy, orderId: 'live-buy' })) })
  const order = panel().getByText(/live-buy/)
  const automation = screen.getByRole('switch', { name: 'Automation' })
  expect(order.compareDocumentPosition(automation) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
})

it('posts the original id once, keeps unresolved recovery retryable, and recovers after a lost response', async () => {
  const pending = Promise.withResolvers()
  let fail = true
  const api = stubDashboard({
    [status]: buyState(pendingBuy),
    [resume]: async () => {
      await pending.promise
      if (fail) throw new Error('Disconnected')
      return { status: 'buy_fill_pending', pendingBuy, message: 'Still awaiting fill recovery' }
    },
  })
  await act(async () => { renderDashboard() })
  const action = button('Resume buy recovery')
  fireEvent.click(action)
  fireEvent.click(action)
  expect(button('Checking buy…').disabled).toBe(true)
  expect(writes(api)).toHaveLength(1)
  expect(await writes(api)[0].json()).toEqual({ orderId: pendingBuy.orderId })
  await act(async () => { pending.resolve() })
  expect(panel().getByRole('alert').textContent).toMatch(/Disconnected.*same order/)
  expect(panel().getByText(/accepted-buy/)).toBeTruthy()
  expect(button('Resume buy recovery').disabled).toBe(false)
  fail = false
  await act(async () => { click('Resume buy recovery') })
  expect(panel().getByRole('status').textContent).toMatch(/Still awaiting fill/)
  expect(panel().getByText(/accepted-buy/)).toBeTruthy()
})

it('preserves an acknowledged recovery when its follow-up status read fails', async () => {
  let reads = 0
  stubDashboard({
    [status]: () => {
      if (++reads > 1) throw new Error('Offline')
      return buyState(pendingBuy)
    },
    [resume]: { success: true, message: 'Buy fill recovered. No new buy was placed.' },
  })
  await act(async () => { renderDashboard() })
  await act(async () => { click('Resume buy recovery') })
  expect(panel().queryByRole('button', { name: 'Resume buy recovery' })).toBeNull()
  expect(panel().getByRole('status').textContent).toMatch(/Buy fill recovered.*status could not refresh/)
  expect(panel().queryByText(/retry recovery/)).toBeNull()
})

it('reports a recorded buy separately from covering-sell failure', async () => {
  let reads = 0
  stubDashboard({
    [status]: () => buyState(++reads === 1 ? pendingBuy : null),
    [resume]: Response.json({ status: 'sell_placement_failed', recoveredPendingBuy: true, error: 'Cover rejected' }, { status: 502 }),
  })
  await act(async () => { renderDashboard() })
  await act(async () => { click('Resume buy recovery') })
  expect(panel().queryByRole('button', { name: 'Resume buy recovery' })).toBeNull()
  expect(panel().getByRole('alert').textContent).toMatch(/Buy fill recorded.*covering sell failed.*Failed Sell Placements/)
  expect(panel().queryByText(/retry recovery/)).toBeNull()
})

it('does not resurrect a recovered buy from a status read started before recovery', async () => {
  vi.useFakeTimers()
  const old = Promise.withResolvers()
  let reads = 0
  const { realtime } = stubDashboard({
    [status]: () => {
      reads++
      return reads === 2 ? old.promise : buyState(reads === 1 ? pendingBuy : null)
    },
    [resume]: { success: true, message: 'Recovered' },
  })
  await act(async () => { renderDashboard() })
  await act(async () => {
    realtime.emit('trade:event', { exchange: 'coinbase' })
    await vi.advanceTimersByTimeAsync(5000)
  })
  expect(reads).toBe(2)
  await act(async () => { click('Resume buy recovery') })
  expect(reads).toBe(3)
  await act(async () => { old.resolve(buyState(pendingBuy)) })
  expect(panel().queryByRole('button', { name: 'Resume buy recovery' })).toBeNull()
  expect(panel().getByRole('status').textContent).toMatch(/Recovered/)
})
