import React from 'react'
import { expect, it } from 'vitest'
import { act, fireEvent, screen } from '@testing-library/react'
import { renderWithToasts as render } from './renderWithToasts'
import ManualTrades from '../src/components/manual-trades/ManualTrades'
import { mockApi } from './fixtures/vitestApi'


const ok = body => Response.json(body)
const order = { orderId: 'sell-order-1234567890', side: 'sell', totalBtc: 1.5, avgPrice: 2.5, totalUsdc: 3.75, time: '2026-09-01T12:00:00Z' }

it('shows a failed manual-trades read without also claiming no trades are tracked', async () => {
  mockApi(['GET /api/coinbase/regime/manual-trades?pair=BTC-USDC'], async () => Response.json({ success: false, error: 'Engine unavailable' }, { status: 503 }))
  render(<ManualTrades exchange="coinbase" pair="BTC-USDC" />)

  expect((await screen.findByRole('alert')).textContent).toContain('Engine unavailable')
  expect(screen.queryByText('No manual trades tracked yet.')).toBeNull()
})

it('reports a rejected dismissal and keeps the order listed', async () => {
  mockApi([
    'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC',
    'POST /api/coinbase/regime/dismiss-fills?pair=BTC-USDC',
    'POST /api/coinbase/regime/unaccounted-fills?pair=BTC-USDC',
  ], async url => {
    if (url.includes('/manual-trades')) return ok({ success: true, trades: [] })
    if (url.includes('/dismiss-fills')) return Response.json({ success: false, error: 'Engine not running' }, { status: 503 })
    return ok({ success: true, pending: false, unaccountedOrders: [order] })
  })
  render(<ManualTrades exchange="coinbase" pair="BTC-USDC" />)
  fireEvent.click(screen.getByRole('button', { name: /Manual Trades/ }))
  fireEvent.change(screen.getByLabelText('Start Date'), { target: { value: '2026-09-01' } })
  fireEvent.click(screen.getByRole('button', { name: 'Fetch' }))
  fireEvent.click(await screen.findByRole('button', { name: /^Dismiss(ing)? (SELL|BUY) order / }))

  expect(await screen.findByText(/Could not dismiss order sell-ord\.\.\.: Engine not running/)).toBeTruthy()
  expect(screen.getByRole('button', { name: /^Dismiss(ing)? (SELL|BUY) order / })).toBeTruthy()
})

it('allows keyboard activation of a match selection and enables pair import', async () => {
  const buyOrder = { ...order, orderId: 'buy-order-1234567890', side: 'buy' }
  mockApi(['GET /api/coinbase/regime/manual-trades?pair=BTC-USDC', 'POST /api/coinbase/regime/unaccounted-fills?pair=BTC-USDC'], async url => {
    if (url.includes('/manual-trades')) return ok({ success: true, trades: [] })
    return ok({ success: true, unaccountedOrders: [buyOrder, order] })
  })
  render(<ManualTrades exchange="coinbase" pair="BTC-USDC" />)
  fireEvent.click(screen.getByRole('button', { name: /Manual Trades/ }))
  fireEvent.change(screen.getByLabelText('Start Date'), { target: { value: '2026-09-01' } })
  fireEvent.click(screen.getByRole('button', { name: 'Fetch' }))
  fireEvent.click(await screen.findAllByRole('button', { name: /^Import (SELL|BUY) order / }).then(buttons => buttons[0]))
  fireEvent.click(screen.getByRole('button', { name: /Pair with Match/ }))

  const importPair = screen.getByRole('button', { name: 'Select a match' })
  expect(importPair.disabled).toBe(true)
  const selectMatch = screen.getByRole('button', { name: 'Select order sell-order-1234567890' })
  selectMatch.focus()
  // Native buttons dispatch click when activated by Enter or Space; detail: 0
  // models that keyboard-generated activation in this jsdom test.
  fireEvent.click(selectMatch, { detail: 0 })

  expect(selectMatch.getAttribute('aria-pressed')).toBe('true')
  expect(screen.getByRole('button', { name: 'Import Pair' }).disabled).toBe(false)
})

it('renders the trade table when a stored note is invalid', async () => {
  const trade = { id: 'trade-1', sellOrderId: 'sell-1', status: 'completed', note: { reason: 'rebalance' } }
  mockApi(['GET /api/coinbase/regime/manual-trades?pair=BTC-USDC'], async () => ok({ success: true, trades: [trade] }))
  render(<ManualTrades exchange="coinbase" pair="BTC-USDC" />)
  fireEvent.click(screen.getByRole('button', { name: /Manual Trades/ }))

  const row = (await screen.findByRole('row', { name: /Completed.*sell-1/ })).closest('tr')
  expect(row.cells[7].textContent).toBe('-')
})

it('shows a zero-result confirmation naming the scanned start date, clears stale fills on failed rescan, and retries from the error alert', async () => {
  let mode = 'empty'
  let scanCalls = 0
  mockApi([
    'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC',
    'POST /api/coinbase/regime/unaccounted-fills?pair=BTC-USDC',
  ], async url => {
    if (url.includes('/manual-trades')) return ok({ success: true, trades: [] })
    scanCalls += 1
    if (mode === 'empty') return ok({ success: true, pending: false, unaccountedOrders: [] })
    if (mode === 'orders') return ok({ success: true, pending: false, unaccountedOrders: [order] })
    return Response.json({ success: false, error: 'Exchange history unavailable' }, { status: 503 })
  })

  render(<ManualTrades exchange="coinbase" pair="BTC-USDC" />)
  fireEvent.click(screen.getByRole('button', { name: /Manual Trades/ }))
  fireEvent.change(screen.getByLabelText('Start Date'), { target: { value: '2026-09-01' } })
  fireEvent.click(screen.getByRole('button', { name: 'Fetch' }))

  expect(await screen.findByText('No unaccounted fills found since 2026-09-01.')).toBeTruthy()
  expect(scanCalls).toBe(1)

  // Rescan finds an order
  mode = 'orders'
  fireEvent.change(screen.getByLabelText('Start Date'), { target: { value: '2026-08-01' } })
  fireEvent.click(screen.getByRole('button', { name: 'Fetch' }))
  expect(await screen.findByRole('button', { name: /^Import (SELL|BUY) order / })).toBeTruthy()
  expect(screen.queryByText(/No unaccounted fills found/)).toBeNull()

  // Subsequent failed rescan clears stale fills and offers Retry
  mode = 'fail'
  fireEvent.change(screen.getByLabelText('Start Date'), { target: { value: '2026-07-01' } })
  fireEvent.click(screen.getByRole('button', { name: 'Fetch' }))
  const alert = await screen.findByRole('alert')
  expect(alert.textContent).toContain('Exchange history unavailable')
  expect(screen.queryByRole('button', { name: /^Import (SELL|BUY) order / })).toBeNull()

  // Clicking Retry re-runs the scan and shows zero-result confirmation for 2026-07-01
  mode = 'empty'
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  expect(await screen.findByText('No unaccounted fills found since 2026-07-01.')).toBeTruthy()
  expect(scanCalls).toBe(4)
})

it('keeps Fetch focused and starts one scan while it runs (#3727)', async () => {
  const scan = Promise.withResolvers()
  let scans = 0
  mockApi([
    'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC',
    'POST /api/coinbase/regime/unaccounted-fills?pair=BTC-USDC',
  ], async url => {
    if (url.includes('/manual-trades')) return ok({ success: true, trades: [] })
    scans += 1
    return scan.promise
  })
  render(<ManualTrades exchange="coinbase" pair="BTC-USDC" />)
  fireEvent.click(screen.getByRole('button', { name: /Manual Trades/ }))
  const fetchButton = screen.getByRole('button', { name: 'Fetch' })
  expect(fetchButton.disabled).toBe(true)
  fireEvent.change(screen.getByLabelText('Start Date'), { target: { value: '2026-09-01' } })
  fetchButton.focus()
  fireEvent.click(fetchButton)
  fireEvent.click(fetchButton)
  expect(fetchButton.textContent).toBe('Fetching...')
  expect(fetchButton.disabled).toBe(false)
  expect(fetchButton.getAttribute('aria-disabled')).toBe('true')
  await act(async () => { scan.resolve(Response.json({ success: false, error: 'Exchange history unavailable' }, { status: 503 })) })
  expect(scans).toBe(1)
  expect(fetchButton.textContent).toBe('Fetch')
  expect(document.activeElement).toBe(fetchButton)
})

it('moves focus from a failed scan\'s Retry to Fetch, which stays on the page (#3727)', async () => {
  let scans = 0
  mockApi([
    'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC',
    'POST /api/coinbase/regime/unaccounted-fills?pair=BTC-USDC',
  ], async url => {
    if (url.includes('/manual-trades')) return ok({ success: true, trades: [] })
    scans += 1
    return Response.json({ success: false, error: 'Exchange history unavailable' }, { status: 503 })
  })
  render(<ManualTrades exchange="coinbase" pair="BTC-USDC" />)
  fireEvent.click(screen.getByRole('button', { name: /Manual Trades/ }))
  fireEvent.change(screen.getByLabelText('Start Date'), { target: { value: '2026-09-01' } })
  fireEvent.click(screen.getByRole('button', { name: 'Fetch' }))
  const retry = await screen.findByRole('button', { name: 'Retry' })
  retry.focus()
  await act(async () => { fireEvent.click(retry) })
  expect(scans).toBe(2)
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Fetch' }))
})
