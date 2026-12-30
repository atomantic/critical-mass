import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { renderWithToasts } from './renderWithToasts'
import { jsonReply, mockApi } from './fixtures/vitestApi'
import { BrowserRouter, Link, Route, Routes } from '../src/lib/router'
import KeysConfig from '../src/components/KeysConfig'
import TpSplitDialog from '../src/components/regime/TpSplitDialog'
import EmptyRegimeState from '../src/components/regime/EmptyRegimeState'
import PlacementIntentsPanel from '../src/components/regime/PlacementIntentsPanel'
import PriceSourceControl from '../src/components/updown/PriceSourceControl'
import ResetBookButton from '../src/components/updown/ResetBookButton'
import AppQuoteForm from '../src/components/updown/AppQuoteForm'
import PositionTracker from '../src/components/updown/PositionTracker'
import UpDipHeld from '../src/components/updown/UpDipHeld'
import TradeHistory from '../src/components/updown/TradeHistory'

afterEach(() => {
  window.history.replaceState({}, '', '/')
})

describe('Retry banners and unavailable status', () => {
  it('KeysConfig shows Status unavailable, updated test hint, and a working Retry button when GET /keys fails', async () => {
    let attempt = 0
    mockApi(['GET /api/coinbase/keys'], async () => {
      attempt += 1
      if (attempt === 1) return Response.json({ error: 'gateway down' }, { status: 503 })
      return jsonReply({ configured: true, fields: { name: true, privateKey: true } })
    })

    renderWithToasts(<KeysConfig exchange="coinbase" funds={[{ pair: 'BTC-USDC' }]} />)

    expect(await screen.findByText('Failed to load keys')).toBeTruthy()
    expect(screen.getByText('Status unavailable')).toBeTruthy()
    expect(screen.queryByText('Not configured')).toBeNull()
    expect(screen.getByText('Reload key status or enter credentials above to test connection.')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

    expect(await screen.findByText('Configured')).toBeTruthy()
    expect(screen.queryByText('Failed to load keys')).toBeNull()
    expect(screen.queryByText('Status unavailable')).toBeNull()
    expect(attempt).toBe(2)
  })

  it('TpSplitDialog renders an inline Retry button on preview failure and recovers on retry', async () => {
    let attempt = 0
    const half = (buyCount, assetQty, costBasis, tpPrice, tpPct) => ({
      buyCount, assetQty, costBasis, avgPrice: costBasis / assetQty, tier: 'satellite', tp: { tpPrice, tpPct },
    })
    const preview = {
      success: true,
      body: { id: 'body-1', assetQty: 0.02, costBasis: 2000, avgPrice: 100000 },
      units: [
        { orderId: 'o1', price: 95000, assetQty: 0.01, costBasis: 950 },
        { orderId: 'o2', price: 105000, assetQty: 0.01, costBasis: 1050 },
      ],
      suggestions: { count: 1, value: 1, price: 1 },
      cuts: [{ cut: 1, error: null, moved: half(1, 0.01, 950, 96900, 2), kept: half(1, 0.01, 1050, 107100, 2) }],
    }
    mockApi(['GET /api/coinbase/regime/split-body-preview?pair=BTC-USDC&bodyId=body-1'], async () => {
      attempt += 1
      if (attempt === 1) return Response.json({ error: 'Engine timed out' }, { status: 504 })
      return jsonReply(preview)
    })

    render(
      <TpSplitDialog
        split={{ bodyId: 'body-1', bodyLabel: '1' }}
        exchange="coinbase"
        pairQuery="?pair=BTC-USDC"
        onClose={vi.fn()}
        onConfirm={vi.fn()}
      />,
    )

    expect(await screen.findByText('Engine timed out')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

    expect(await screen.findByText('New TP (cheaper buys)')).toBeTruthy()
    expect(attempt).toBe(2)
  })

  it('EmptyRegimeState renders an inline Retry button on keysError and recovers on retry', async () => {
    let attempt = 0
    mockApi(['GET /api/coinbase/keys'], async () => {
      attempt += 1
      if (attempt === 1) return Response.json({ error: 'boom' }, { status: 500 })
      return jsonReply({ configured: true })
    })

    render(
      <BrowserRouter>
        <EmptyRegimeState exchange="coinbase" pair="BTC-USDC" isDryRun={false} lifecycle="active" />
      </BrowserRouter>,
    )

    expect(await screen.findByText('Status unavailable')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

    expect(await screen.findByText('Configured')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
    expect(attempt).toBe(2)
  })
})

describe('PlacementIntentsPanel lock and error-preserving dialog', () => {
  it('keeps ConfirmDialog open with inline error on failure and blocks rapid double-clicks', async () => {
    const deferred = Promise.withResolvers()
    const api = mockApi(['POST /api/coinbase/regime/reconcile-placement-intent?pair=BTC-USDC'], () => deferred.promise)
    const addToast = vi.fn()

    render(
      <PlacementIntentsPanel
        placementIntents={[{ id: 'int-1', action: 'place', side: 'buy', clientOrderId: 'coid-1', needsAttention: true }]}
        asset="BTC"
        exchange="coinbase"
        pairQuery="?pair=BTC-USDC"
        addToast={addToast}
        fetchStatus={vi.fn()}
        fetchFills={vi.fn()}
        quoteCurrency="USD"
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Discard' }))
    const dialog = screen.getByRole('dialog', { name: 'Clear unresolved order' })
    const confirmBtn = within(dialog).getByRole('button', { name: 'Clear unresolved order' })

    fireEvent.click(confirmBtn)
    fireEvent.click(confirmBtn)
    expect(api.calls).toHaveLength(1)

    await act(async () => {
      deferred.resolve(Response.json({ success: false, error: 'Exchange lookup unavailable' }, { status: 503 }))
    })

    expect(screen.getByRole('dialog', { name: 'Clear unresolved order' })).toBeTruthy()
    expect(within(dialog).getByRole('alert').textContent).toContain('Exchange lookup unavailable')
    expect(within(dialog).getByRole('button', { name: 'Clear unresolved order' }).disabled).toBe(false)
    expect(addToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', title: 'Reconcile failed' }))
  })
})

describe('UpDown try/finally busy cleanup on thrown errors', () => {
  it('PriceSourceControl releases switching state when apiPut throws', async () => {
    mockApi(['GET /api/updown/config', 'PUT /api/updown/config'], async (_url, init) => {
      if (init?.method === 'PUT') throw new TypeError('Network dropped')
      return jsonReply({ success: true, priceSource: 'coinbase', stateSource: 'coinbase', lastArchive: null })
    })

    render(<PriceSourceControl status={{ priceSource: 'coinbase', stateSource: 'coinbase', pauseReason: null, substitutesLastHour: 0 }} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Crypto.com index' }))
    const dialog = screen.getByRole('dialog', { name: 'Switch price source to Crypto.com index' })

    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Switch to Crypto.com index' }))
    })

    expect(within(dialog).getByRole('alert')).toBeTruthy()
    expect(within(dialog).getByRole('button', { name: 'Cancel' }).disabled).toBe(false)
    expect(within(dialog).getByRole('button', { name: 'Switch to Crypto.com index' }).disabled).toBe(false)
  })

  it('ResetBookButton releases busy state when apiPost throws', async () => {
    mockApi(['POST /api/updown/paper/reset'], async () => {
      throw new TypeError('Connection reset')
    })

    render(<ResetBookButton book="perp" name="perp" pnl={25} onReset={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Reset book' }))
    const dialog = screen.getByRole('dialog', { name: 'Reset the perp paper book?' })

    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Reset book' }))
    })

    expect(within(dialog).getByRole('alert')).toBeTruthy()
    expect(within(dialog).getByRole('button', { name: 'Cancel' }).disabled).toBe(false)
    expect(within(dialog).getByRole('button', { name: 'Reset book' }).disabled).toBe(false)
  })

  it('AppQuoteForm.remove releases busy state when apiDelete throws', async () => {
    mockApi(['DELETE /api/updown/app-quotes/123'], async () => {
      throw new TypeError('Socket closed')
    })

    const last = { recordedAt: 123, range: 2000, up: 61172, down: 61074, floor: 60300 }
    render(<AppQuoteForm last={last} onRecorded={vi.fn()} />)

    fireEvent.click(screen.getByRole('button', { name: /remove last quote/i }))
    const dialog = screen.getByRole('dialog')
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Remove quote' }))
    })

    expect(within(dialog).getByRole('alert')).toBeTruthy()
    expect(within(dialog).getByRole('button', { name: 'Cancel' }).disabled).toBe(false)
    expect(within(dialog).getByRole('button', { name: 'Remove quote' }).disabled).toBe(false)
  })
})

describe('UpDown synchronous double-click mutation locks', () => {
  it('PositionTracker dispatches at most one PUT on rapid double-click', async () => {
    const deferred = Promise.withResolvers()
    const api = mockApi(['PUT /api/updown/position'], () => deferred.promise)

    render(<PositionTracker initialPosition={null} currentPrice={100000} priceFresh onPositionChange={vi.fn()} />)
    fireEvent.change(screen.getByLabelText(/entry price/i), { target: { value: '98000' } })
    fireEvent.change(screen.getByLabelText(/contracts/i), { target: { value: '2' } })

    const saveBtn = screen.getByRole('button', { name: 'Save' })
    fireEvent.click(saveBtn)
    fireEvent.click(saveBtn)

    expect(api.calls).toHaveLength(1)

    await act(async () => {
      deferred.resolve(jsonReply({ success: true }))
    })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save' }).disabled).toBe(false))
  })

  it('UpDipHeld dispatches at most one PUT on rapid double-click', async () => {
    const deferred = Promise.withResolvers()
    const api = mockApi(['PUT /api/updown/up-dip/held'], () => deferred.promise)
    const contract = { stop: '59800', target: '61800', range: '2000', direction: 'Up', expiry: '2099-11-28T09:00:00Z' }

    render(<UpDipHeld held={null} contract={contract} onChange={vi.fn()} />)
    fireEvent.change(screen.getByLabelText(/total cost/i), { target: { value: '750' } })

    const trackBtn = screen.getByRole('button', { name: /track/i })
    fireEvent.click(trackBtn)
    fireEvent.click(trackBtn)

    expect(api.calls).toHaveLength(1)

    await act(async () => {
      deferred.resolve(jsonReply({ success: true }))
    })
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Contract tracked'))
  })

  it('AppQuoteForm dispatches at most one POST on rapid double-click', async () => {
    const deferred = Promise.withResolvers()
    const api = mockApi(['POST /api/updown/app-quotes'], () => deferred.promise)

    render(<AppQuoteForm onRecorded={vi.fn()} />)
    fireEvent.change(screen.getByLabelText(/bitcoin price/i), { target: { value: '61118.69' } })
    fireEvent.change(screen.getByLabelText(/^up/i), { target: { value: '61172' } })
    fireEvent.change(screen.getByLabelText(/^down/i), { target: { value: '61074' } })
    fireEvent.change(screen.getByLabelText(/stop/i), { target: { value: '60200' } })

    const recordBtn = screen.getByRole('button', { name: /record quote/i })
    fireEvent.click(recordBtn)
    fireEvent.click(recordBtn)

    expect(api.calls).toHaveLength(1)

    await act(async () => {
      deferred.resolve(jsonReply({ success: true, quote: { halfSpread: 49 } }))
    })
    await waitFor(() => expect(screen.getByRole('button', { name: /record quote/i }).disabled).toBe(false))
  })

  it('TradeHistory dispatches at most one POST on rapid double-submit', async () => {
    const deferred = Promise.withResolvers()
    let postCount = 0
    mockApi(['GET /api/updown/trades?order=desc&limit=50&offset=0', 'POST /api/updown/trades'], async (_url, options = {}) => {
      if (options.method === 'POST') {
        postCount += 1
        return deferred.promise
      }
      return jsonReply({ success: true, items: [], total: 0, summary: null })
    })

    renderWithToasts(<TradeHistory />)
    fireEvent.click(screen.getByRole('button', { name: /Add Trade/ }))
    fireEvent.change(screen.getByLabelText('Cost (Open)'), { target: { value: '100' } })
    fireEvent.change(screen.getByLabelText('Return (Close)'), { target: { value: '150' } })

    const form = screen.getByRole('form', { name: 'New trade' })
    fireEvent.submit(form)
    fireEvent.submit(form)

    expect(postCount).toBe(1)

    await act(async () => {
      deferred.resolve(jsonReply({ success: true }))
    })
    await waitFor(() => expect(screen.queryByRole('form')).toBeNull())
  })
})

describe('UpDown useUnsavedChanges navigation guards', () => {
  it('PositionTracker activates useUnsavedChanges while dirty and clears it on save', async () => {
    window.history.replaceState({}, '', '/updown')
    mockApi(['PUT /api/updown/position'], async () => jsonReply({ success: true }))

    render(
      <BrowserRouter>
        <Link to="/gateway">Leave page</Link>
        <Routes>
          <Route path="/updown" element={<PositionTracker initialPosition={{ entryPrice: 100000, contracts: 1, direction: 'up' }} currentPrice={101000} priceFresh />} />
          <Route path="/gateway" element={<div>Gateway destination</div>} />
        </Routes>
      </BrowserRouter>,
    )

    fireEvent.change(screen.getByLabelText(/entry price/i), { target: { value: '95000' } })
    const unload = new Event('beforeunload', { cancelable: true })
    expect(window.dispatchEvent(unload)).toBe(false)

    fireEvent.click(screen.getByRole('link', { name: 'Leave page' }))
    expect(await screen.findByRole('dialog', { name: 'Discard Unsaved Changes?' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Keep Editing' }))

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    })
    fireEvent.click(screen.getByRole('link', { name: 'Leave page' }))
    expect(await screen.findByText('Gateway destination')).toBeTruthy()
  })

  it('AppQuoteForm activates useUnsavedChanges while dirty and clears it after saving', async () => {
    window.history.replaceState({}, '', '/updown')
    mockApi(['POST /api/updown/app-quotes'], async () => jsonReply({ success: true, quote: { halfSpread: 49 } }))

    render(
      <BrowserRouter>
        <Link to="/gateway">Leave page</Link>
        <Routes>
          <Route path="/updown" element={<AppQuoteForm onRecorded={vi.fn()} />} />
          <Route path="/gateway" element={<div>Gateway destination</div>} />
        </Routes>
      </BrowserRouter>,
    )

    fireEvent.change(screen.getByLabelText(/bitcoin price/i), { target: { value: '61118.69' } })
    fireEvent.change(screen.getByLabelText(/^up/i), { target: { value: '61172' } })
    fireEvent.change(screen.getByLabelText(/^down/i), { target: { value: '61074' } })
    fireEvent.change(screen.getByLabelText(/stop/i), { target: { value: '60200' } })

    fireEvent.click(screen.getByRole('link', { name: 'Leave page' }))
    expect(await screen.findByRole('dialog', { name: 'Discard Unsaved Changes?' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Keep Editing' }))

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /record quote/i }))
    })
    fireEvent.click(screen.getByRole('link', { name: 'Leave page' }))
    expect(await screen.findByText('Gateway destination')).toBeTruthy()
  })

  it('TradeHistory activates useUnsavedChanges while form is dirty and clears it on Cancel', async () => {
    window.history.replaceState({}, '', '/updown')
    mockApi(['GET /api/updown/trades?order=desc&limit=50&offset=0'], async () => jsonReply({ success: true, items: [], total: 0, summary: null }))

    renderWithToasts(
      <BrowserRouter>
        <Link to="/gateway">Leave page</Link>
        <Routes>
          <Route path="/updown" element={<TradeHistory />} />
          <Route path="/gateway" element={<div>Gateway destination</div>} />
        </Routes>
      </BrowserRouter>,
    )

    fireEvent.click(screen.getByRole('button', { name: /Add Trade/ }))
    fireEvent.change(screen.getByLabelText('Cost (Open)'), { target: { value: '250' } })

    fireEvent.click(screen.getByRole('link', { name: 'Leave page' }))
    expect(await screen.findByRole('dialog', { name: 'Discard Unsaved Changes?' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Keep Editing' }))

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    fireEvent.click(screen.getByRole('link', { name: 'Leave page' }))
    expect(await screen.findByText('Gateway destination')).toBeTruthy()
  })
})
