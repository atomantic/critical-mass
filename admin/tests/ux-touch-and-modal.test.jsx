import React from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import Dashboard from '../src/components/Dashboard'
import ManualTrades from '../src/components/ManualTrades'
import { ToastProvider } from '../src/components/ui/Toast'
import { mockApi } from './fixtures/vitestApi'

// jsdom does not implement <dialog> modality.
HTMLDialogElement.prototype.showModal = function () { this.open = true; this.querySelector('[autofocus]')?.focus() }
HTMLDialogElement.prototype.close = function () { this.open = false; this.dispatchEvent(new Event('close')) }

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

const summary = {
  config: { productId: 'BTC-USDC' },
  state: { assetReserves: 0, outstandingOrdersAsset: 0, orders: [{ orderId: 'o1', status: 'pending', createdAt: '2026-09-01T00:00:00Z', buyPrice: 1, sellPrice: 2, sellQuantity: 1 }] },
  stats: { pendingOrders: 1 },
  costBasis: {},
  nextTrade: null,
}
const preview = { merge: false, pending: 2, pendingBaseQty: 0.5, pendingCostBasis: 1000, existingBodies: 0 }

it('renders the DCA Export to Regime confirmation through the shared modal dialog', async () => {
  mockApi([
    'GET /api/coinbase/regime/status?pair=BTC-USDC',
    'GET /api/coinbase/status?pair=BTC-USDC',
    'POST /api/coinbase/regime/convert-dca?pair=BTC-USDC',
  ], async (url) => Response.json(url.includes('convert-dca') ? preview : url.includes('regime/status') ? { running: false } : {}))
  render(<ToastProvider><Dashboard pair="BTC-USDC" summary={summary} exchange="coinbase" /></ToastProvider>)
  fireEvent.click(await screen.findByRole('button', { name: 'Export to Regime' }))

  const dialog = await screen.findByRole('dialog', { name: 'Export to Regime Engine' })
  expect(dialog.tagName).toBe('DIALOG')
  expect(dialog.className).toContain('overflow-y-auto')
  expect(dialog.getAttribute('aria-describedby')).toBeTruthy()
  expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBe(document.activeElement)
  expect(within(dialog).getByRole('button', { name: 'Confirm Export' })).toBeTruthy()

  fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
})

it('keeps the DCA export dialog open while the export is in flight and sends the confirmed payload', async () => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  const exportBodies = []
  mockApi([
    'GET /api/coinbase/regime/status?pair=BTC-USDC',
    'GET /api/coinbase/status?pair=BTC-USDC',
    'POST /api/coinbase/regime/convert-dca?pair=BTC-USDC',
  ], async (url, options = {}) => {
    if (url.includes('convert-dca')) {
      const body = JSON.parse(options.body)
      if (body.preview) return Response.json(preview)
      exportBodies.push(body)
      await gate
      return Response.json({ summary: { pendingOrders: 2 } })
    }
    return Response.json(url.includes('regime/status') ? { running: false } : {})
  })
  render(<ToastProvider><Dashboard pair="BTC-USDC" summary={summary} exchange="coinbase" /></ToastProvider>)
  fireEvent.click(await screen.findByRole('button', { name: 'Export to Regime' }))
  const dialog = await screen.findByRole('dialog', { name: 'Export to Regime Engine' })
  fireEvent.click(within(dialog).getByRole('button', { name: 'Confirm Export' }))
  await waitFor(() => expect(exportBodies).toHaveLength(1))
  expect(exportBodies[0]).toEqual({ preview: false, merge: true })

  const cancel = new Event('cancel', { cancelable: true })
  act(() => { dialog.dispatchEvent(cancel) })
  expect(cancel.defaultPrevented).toBe(true)
  fireEvent.click(dialog)
  expect(screen.getByRole('dialog', { name: 'Export to Regime Engine' })).toBeTruthy()
  expect(within(dialog).getByRole('button', { name: 'Cancel' }).disabled).toBe(true)
  expect(within(dialog).getByRole('button', { name: 'Exporting...' }).disabled).toBe(true)

  release()
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
})

it('gives the unmatched-order Import and Dismiss actions a touch-sized target', async () => {
  mockApi(['GET /api/cryptocom/regime/manual-trades?pair=CRO_USD', 'POST /api/cryptocom/regime/unaccounted-fills?pair=CRO_USD'], async url => Response.json(url.includes('/manual-trades')
      ? { success: true, trades: [] }
      : { success: true, pending: false, unaccountedOrders: [{ orderId: 'sell-order-1234567890', side: 'sell', totalBtc: 1, avgPrice: 2, totalUsdc: 2, time: '2026-09-01T12:00:00Z' }] }))
  render(<ManualTrades exchange="cryptocom" pair="CRO_USD" />)
  fireEvent.click(screen.getByRole('button', { name: /Manual Trades/ }))
  fireEvent.change(screen.getByLabelText('Start Date for Unaccounted Fills'), { target: { value: '2026-09-01' } })
  fireEvent.click(screen.getByRole('button', { name: 'Fetch' }))
  for (const name of ['Import', 'Dismiss']) {
    const button = await screen.findByRole('button', { name })
    expect(button.className).toContain('min-h-11')
    expect(button.className).not.toContain('text-2xs')
  }
})
