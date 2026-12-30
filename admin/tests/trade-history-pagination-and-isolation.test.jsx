import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithToasts as render } from './renderWithToasts'
import TradeHistory from '../src/components/updown/TradeHistory'
import * as formatUtils from '../src/utils/format.mjs'
import { mockApi } from './fixtures/vitestApi'

const ok = data => Response.json(data)
const makeTrade = (id) => ({
  id,
  date: `2026-03-${String(((id - 1) % 28) + 1).padStart(2, '0')}`,
  cost: 100,
  returnAmount: 150,
  pnl: 50,
  note: `Trade #${id}`,
  direction: 'up',
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('TradeHistory newest-first pagination and form isolation', () => {
  it('loads only the newest 50-row page on mount with full-history summary and appends older pages on Load more without duplicates', async () => {
    const total = 120
    const allDesc = Array.from({ length: total }, (_, i) => makeTrade(total - i))
    const fullSummary = {
      count: total,
      wins: total,
      losses: 0,
      totalCost: total * 100,
      totalReturn: total * 150,
      totalPnl: total * 50,
      upCount: total,
      downCount: 0,
      upWinRate: 100,
      downWinRate: null,
      totalFees: 0,
      appSourcedCount: 0,
    }

    const api = mockApi([
      'GET /api/updown/trades?order=desc&limit=50&offset=0',
      'GET /api/updown/trades?order=desc&limit=50&offset=50',
      'GET /api/updown/trades?order=desc&limit=50&offset=100',
    ], async (url) => {
      const offset = Number(new URL(url, 'http://localhost').searchParams.get('offset'))
      // Include an overlapping duplicate id on page 2 to verify deduplication.
      const slice = offset === 50
        ? [allDesc[49], ...allDesc.slice(50, 100)]
        : allDesc.slice(offset, offset + 50)
      return ok({ success: true, items: slice, total, limit: 50, offset, summary: fullSummary })
    })

    render(<TradeHistory />)

    await screen.findByText('Note: Trade #120')
    expect(api.calls).toHaveLength(1)
    expect(screen.getByText('120 trades')).toBeTruthy()
    expect(screen.getByText('Showing 50 of 120')).toBeTruthy()
    expect(screen.getByText('Note: Trade #71')).toBeTruthy()
    expect(screen.queryByText('Note: Trade #70')).toBeNull()

    // First row in DOM is the newest trade (#120) without client-side reversal.
    const rows = screen.getAllByRole('row').slice(1)
    expect(rows).toHaveLength(50)
    expect(rows[0].textContent).toContain('Trade #120')
    expect(rows[49].textContent).toContain('Trade #71')

    // Click Load more -> fetches offset=50 and deduplicates overlapping Trade #71.
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
    await screen.findByText('Note: Trade #21')
    expect(screen.getByText('Showing 100 of 120')).toBeTruthy()
    expect(screen.getAllByText('Note: Trade #71')).toHaveLength(1)

    // Click Load more again -> loads final 20 trades and hides Load more button.
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
    await screen.findByText('Note: Trade #1')
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull()
    expect(screen.getAllByRole('row').slice(1)).toHaveLength(120)
  })

  it('aborts and ignores an in-flight Load more response when a mutation reloads page 0', async () => {
    const heldLoadMore = Promise.withResolvers()
    let loadMoreSignal
    let page0Reads = 0
    mockApi([
      'GET /api/updown/trades?order=desc&limit=50&offset=0',
      'GET /api/updown/trades?order=desc&limit=50&offset=1',
      'POST /api/updown/trades',
    ], async (url, options = {}) => {
      if (options.method === 'POST') return ok({ success: true })
      if (url.includes('offset=1')) {
        loadMoreSignal = options.signal
        return heldLoadMore.promise
      }
      page0Reads += 1
      return ok({
        success: true,
        items: [makeTrade(page0Reads === 1 ? 2 : 3)],
        total: page0Reads === 1 ? 2 : 3,
        summary: { count: page0Reads === 1 ? 2 : 3, wins: 2, losses: 0, totalCost: 200, totalReturn: 300, totalPnl: 100 },
      })
    })

    render(<TradeHistory />)
    fireEvent.click(await screen.findByRole('button', { name: 'Load more' }))
    await waitFor(() => expect(loadMoreSignal).toBeTruthy())

    // Save a new trade while Load more is still in flight.
    fireEvent.click(screen.getByRole('button', { name: /Add Trade/ }))
    fireEvent.change(screen.getByLabelText('Cost (Open)'), { target: { value: '100' } })
    fireEvent.change(screen.getByLabelText('Return (Close)'), { target: { value: '150' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await screen.findByText('Note: Trade #3')
    expect(loadMoreSignal.aborted).toBe(true)

    // Even if the stale Load more resolves anyway, it must not append obsolete rows.
    await act(async () => {
      heldLoadMore.resolve(ok({ success: true, items: [makeTrade(1)], total: 2, summary: null }))
      await heldLoadMore.promise
    })
    expect(screen.queryByText('Note: Trade #1')).toBeNull()
    expect(screen.getByText('Note: Trade #3')).toBeTruthy()
  })

  it('does not re-render existing table rows or call formatDateTime on rows when typing in Add or Edit form', async () => {
    const pageItems = Array.from({ length: 50 }, (_, i) => makeTrade(50 - i))
    mockApi(['GET /api/updown/trades?order=desc&limit=50&offset=0'], async () => ok({
      success: true,
      items: pageItems,
      total: 500,
      summary: { count: 500, wins: 500, losses: 0, totalCost: 50000, totalReturn: 75000, totalPnl: 25000 },
    }))

    render(<TradeHistory />)
    await screen.findByText('Note: Trade #50')

    // Open Add Trade form and spy on formatDateTime after form mount.
    fireEvent.click(screen.getByRole('button', { name: /Add Trade/ }))
    const dateSpy = vi.spyOn(formatUtils, 'formatDateTime')

    fireEvent.change(screen.getByLabelText('Cost (Open)'), { target: { value: '200' } })
    fireEvent.change(screen.getByLabelText('Cost (Open)'), { target: { value: '200+300' } })
    fireEvent.change(screen.getByLabelText('Return (Close)'), { target: { value: '650' } })
    fireEvent.change(screen.getByLabelText('Note (optional)'), { target: { value: 'Live trade note' } })
    expect(dateSpy).not.toHaveBeenCalled()

    // Switch to Edit form and verify typing does not re-render table rows.
    fireEvent.click(screen.getAllByRole('button', { name: /Edit trade from/ })[0])
    dateSpy.mockClear()

    fireEvent.change(screen.getByLabelText('Cost (Open)'), { target: { value: '125' } })
    fireEvent.change(screen.getByLabelText('Return (Close)'), { target: { value: '200' } })
    fireEvent.change(screen.getByLabelText('Note (optional)'), { target: { value: 'Edited live note' } })
    // In Edit mode, only the form heading calls formatDateTime(editingTrade.date, 'calendarDate') —
    // never the 50 existing table rows!
    expect(dateSpy.mock.calls.length).toBeLessThanOrEqual(3)
    expect(dateSpy.mock.calls.length).toBeLessThan(50)
  })

  it('reconciles external deletion during pagination via revision mismatch without losing ID 70, retaining deleted ID 120, or clobbering open form state', async () => {
    let tradesDesc = Array.from({ length: 120 }, (_, i) => makeTrade(120 - i))
    let revision = 'rev-1'
    const summaryFor = (list) => ({
      count: list.length,
      wins: list.length,
      losses: 0,
      totalCost: list.length * 100,
      totalReturn: list.length * 150,
      totalPnl: list.length * 50,
      upCount: list.length,
      downCount: 0,
      upWinRate: 100,
      downWinRate: null,
      totalFees: 0,
      appSourcedCount: 0,
    })

    mockApi([
      'GET /api/updown/trades?order=desc&limit=50&offset=0',
      'GET /api/updown/trades?order=desc&limit=50&offset=50&revision=rev-1',
      'GET /api/updown/trades?order=desc&limit=50&offset=50&revision=rev-2',
      'GET /api/updown/trades?order=desc&limit=50&offset=100&revision=rev-2',
    ], async (url) => {
      const params = new URL(url, 'http://localhost').searchParams
      const offset = Number(params.get('offset'))
      const reqRev = params.get('revision')
      if (offset > 0 && reqRev && reqRev !== revision) {
        return ok({
          success: true,
          items: tradesDesc.slice(0, 50),
          total: tradesDesc.length,
          limit: 50,
          offset: 0,
          revision,
          revisionMismatch: true,
          summary: summaryFor(tradesDesc),
        })
      }
      return ok({
        success: true,
        items: tradesDesc.slice(offset, offset + 50),
        total: tradesDesc.length,
        limit: 50,
        offset,
        revision,
        summary: summaryFor(tradesDesc),
      })
    })

    render(<TradeHistory />)
    await screen.findByText('Note: Trade #120')
    expect(screen.getByText('120 trades')).toBeTruthy()
    expect(screen.getByText('Note: Trade #71')).toBeTruthy()
    expect(screen.queryByText('Note: Trade #70')).toBeNull()

    // Open Add Trade form and type unsaved input to verify form state survives reconciliation.
    fireEvent.click(screen.getByRole('button', { name: /Add Trade/ }))
    fireEvent.change(screen.getByLabelText('Note (optional)'), { target: { value: 'Draft note' } })

    // External delete removes ID 120 before user clicks Load more.
    tradesDesc = tradesDesc.filter(t => t.id !== 120)
    revision = 'rev-2'

    // First Load more detects revision mismatch and restarts cleanly at page 0 (119..70).
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
    await screen.findByText('Note: Trade #70')
    expect(screen.queryByText('Note: Trade #120')).toBeNull()
    expect(screen.getByText('119 trades')).toBeTruthy()
    expect(screen.getByText('Showing 50 of 119')).toBeTruthy()
    expect(screen.getByLabelText('Note (optional)').value).toBe('Draft note')

    // Drain remaining pages cleanly against rev-2.
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
    await screen.findByText('Note: Trade #20')
    expect(screen.getByText('Showing 100 of 119')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
    await screen.findByText('Note: Trade #1')
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull()
    const finalRows = screen.getAllByRole('row').slice(1)
    expect(finalRows).toHaveLength(119)
    expect(finalRows[0].textContent).toContain('Trade #119')
    expect(finalRows[49].textContent).toContain('Trade #70')
    expect(finalRows[118].textContent).toContain('Trade #1')
    expect(screen.queryByText('Note: Trade #120')).toBeNull()
    expect(screen.getByText('119 trades')).toBeTruthy()
  })

  it('reconciles external insertion during pagination without omitting newest trade or looping at the end', async () => {
    let tradesDesc = Array.from({ length: 120 }, (_, i) => makeTrade(120 - i))
    let revision = 'rev-1'
    const summaryFor = (list) => ({
      count: list.length,
      wins: list.length,
      losses: 0,
      totalCost: list.length * 100,
      totalReturn: list.length * 150,
      totalPnl: list.length * 50,
      upCount: list.length,
      downCount: 0,
      upWinRate: 100,
      downWinRate: null,
      totalFees: 0,
      appSourcedCount: 0,
    })

    // Simulate a server that returns drifted revision without server-side restart,
    // verifying client-side fallback restart to offset=0 as well.
    mockApi([
      'GET /api/updown/trades?order=desc&limit=50&offset=0',
      'GET /api/updown/trades?order=desc&limit=50&offset=50&revision=rev-1',
      'GET /api/updown/trades?order=desc&limit=50&offset=50&revision=rev-2',
      'GET /api/updown/trades?order=desc&limit=50&offset=100&revision=rev-2',
    ], async (url) => {
      const params = new URL(url, 'http://localhost').searchParams
      const offset = Number(params.get('offset'))
      return ok({
        success: true,
        items: tradesDesc.slice(offset, offset + 50),
        total: tradesDesc.length,
        limit: 50,
        offset,
        revision,
        summary: summaryFor(tradesDesc),
      })
    })

    render(<TradeHistory />)
    await screen.findByText('Note: Trade #120')

    // External insertion prepends ID 121.
    tradesDesc = [makeTrade(121), ...tradesDesc]
    revision = 'rev-2'

    // Load more detects revision drift and restarts cleanly from page 0.
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
    await screen.findByText('Note: Trade #121')
    expect(screen.getByText('121 trades')).toBeTruthy()
    expect(screen.getByText('Showing 50 of 121')).toBeTruthy()

    // Drain remaining pages cleanly to the end without looping.
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
    await screen.findByText('Note: Trade #22')
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
    await screen.findByText('Note: Trade #1')

    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull()
    const finalRows = screen.getAllByRole('row').slice(1)
    expect(finalRows).toHaveLength(121)
    expect(finalRows[0].textContent).toContain('Trade #121')
    expect(finalRows[120].textContent).toContain('Trade #1')
    expect(screen.getByText('121 trades')).toBeTruthy()
  })

  it('closes the Edit form when the trade being edited is deleted', async () => {
    let trades = [makeTrade(2), makeTrade(1)]
    mockApi([
      'GET /api/updown/trades?order=desc&limit=50&offset=0',
      'DELETE /api/updown/trades/2',
    ], async (_url, options = {}) => {
      if (options.method === 'DELETE') {
        trades = trades.filter(t => t.id !== 2)
        return ok({ success: true })
      }
      return ok({
        success: true,
        items: trades,
        total: trades.length,
        revision: `rev-${trades.length}`,
        summary: { count: trades.length, wins: trades.length, losses: 0, totalCost: trades.length * 100, totalReturn: trades.length * 150, totalPnl: trades.length * 50 },
      })
    })

    render(<TradeHistory />)
    await screen.findByText('Note: Trade #2')

    // Open Edit form for Trade #2, then delete Trade #2.
    fireEvent.click(screen.getAllByRole('button', { name: /Edit trade from/ })[0])
    expect(screen.getByRole('button', { name: 'Update' })).toBeTruthy()

    fireEvent.click(screen.getAllByRole('button', { name: /Delete trade from/ })[0])
    fireEvent.click(await screen.findByRole('button', { name: 'Delete trade' }))

    await waitFor(() => expect(screen.queryByRole('button', { name: 'Update' })).toBeNull())
    expect(screen.queryByText('Note: Trade #2')).toBeNull()
    expect(screen.getByText('Note: Trade #1')).toBeTruthy()
  })
})
