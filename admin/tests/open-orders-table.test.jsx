import React from 'react'
import { describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import OpenOrdersTable from '../src/components/regime/OpenOrdersTable'
import OpenOrdersSummaryStrip from '../src/components/regime/OpenOrdersSummaryStrip'
import { formatTimestamp } from '../src/components/regime/regimeFormat'
import { formatAsset, formatDuration } from '../src/utils/format.mjs'


const baseProps = (overrides = {}) => ({
  pendingOrdersList: [],
  liveFills: [],
  openFillsTruncated: false,
  dryRunFilled: [],
  isDryRun: false,
  celestialBodies: [],
  asset: 'BTC',
  isRunning: true,
  openSearchId: '',
  setTpEditModal: () => {},
  setRollUpConfirm: () => {},
  ...overrides,
})

const now = Date.now()
const sellOrder = { orderId: 'tp-sell-1', type: 'take_profit', status: 'open', size: 0.01, price: 52000, placedAt: now - 60_000, estCostBasis: 500, estPnl: 19.48 }
const entryOrder = { orderId: 'entry-buy-1', type: 'entry', status: 'open', size: 0.02, price: 49000, placedAt: now - 120_000 }
const ladderOrder = { orderId: 'ladder-buy-1', type: 'ladder_entry', status: 'open', size: 0.03, price: 48000, placedAt: now - 30_000 }

describe('OpenOrdersTable', () => {
  it('shows the empty state when there are no pending orders', () => {
    render(<OpenOrdersTable {...baseProps()} />)
    expect(screen.getByText('No open orders')).toBeTruthy()
    expect(screen.queryByRole('table')).toBeNull()
  })

  const uncovered = { id: 'body-uncovered-12345678', tier: 'moon', emoji: '🌙', tpOrderId: null, tpPrice: 0, assetQty: 0.02, costBasis: 1000, avgPrice: 50000 }

  it('shows a body with no sell order instead of the empty state', () => {
    render(<OpenOrdersTable {...baseProps({ celestialBodies: [uncovered], setSplitTp: () => {} })} />)
    expect(screen.queryByText('No open orders')).toBeNull()
    expect(screen.getByText('1 body without a sell order')).toBeTruthy()
    const row = screen.getByText('Body 12345678').closest('tr')
    expect(within(row).getByText('No sell order').className).toContain('text-red-400')
    expect(within(row).getByText(formatAsset(0.02))).toBeTruthy()
    expect(within(row).getByText('avg. $50,000.00')).toBeTruthy()
    expect(within(row).queryByRole('button', { name: /edit tp|split|roll up|buy details/i })).toBeNull()
    expect(screen.queryByText('Totals')).toBeNull()
  })

  it('leaves the footer totals unchanged by a body with no sell order', () => {
    const props = baseProps({ pendingOrdersList: [sellOrder] })
    const { rerender } = render(<OpenOrdersTable {...props} />)
    const totals = () => screen.getByText('Totals').closest('tr').textContent
    const before = totals()
    rerender(<OpenOrdersTable {...props} celestialBodies={[uncovered]} openSearchId={sellOrder.orderId} />)
    expect(totals()).toBe(before)
    expect(screen.getByText('No sell order')).toBeTruthy()
  })

  it('renders sell and entry rows in separate tables with counts', () => {
    render(<OpenOrdersTable {...baseProps({ pendingOrdersList: [sellOrder, entryOrder, ladderOrder] })} />)
    expect(screen.getByText('1 sell order')).toBeTruthy()
    expect(screen.getByText('2 entry orders')).toBeTruthy()
    expect(screen.getAllByRole('table')).toHaveLength(2)
    expect(screen.getByText('tp-sell-1')).toBeTruthy()
    expect(screen.getByText('entry-buy-1')).toBeTruthy()
    expect(screen.getByText('ladder-buy-1')).toBeTruthy()
    // Sell row: 0.01 BTC @ 52,000 = $520.00 value
    expect(screen.getAllByText('$520.00').length).toBeGreaterThan(0)
    expect(screen.getByText('Totals')).toBeTruthy()
  })

  it('keeps counting order age between status pushes', () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-12-10T12:00:00Z'))
      const placedAt = Date.now() - 65_000
      const order = { ...entryOrder, placedAt }
      render(<OpenOrdersTable {...baseProps({ pendingOrdersList: [order] })} />)
      const ageCell = () => within(screen.getByText(order.orderId).closest('tr')).getAllByRole('cell').at(-1)
      expect(ageCell().textContent).toBe(formatDuration(65_000))
      // Same props: no status push re-renders the memoized table.
      act(() => { vi.advanceTimersByTime(5_000) })
      expect(ageCell().textContent).toBe(formatDuration(70_000))
    } finally {
      vi.useRealTimers()
    }
  })

  it('aligns an expanded buy timestamp under Age and leaves Holdback empty', () => {
    const buy = {
      orderId: 'linked-buy', sellOrderId: sellOrder.orderId, side: 'buy',
      size: 0.01, price: 50000, timestamp: now - 120_000,
    }
    render(<OpenOrdersTable {...baseProps({ pendingOrdersList: [sellOrder], liveFills: [buy] })} />)
    fireEvent.click(screen.getByRole('button', { name: `Buy details for open order ${sellOrder.orderId}` }))
    const headers = screen.getAllByRole('columnheader')
    const cells = within(screen.getByText(buy.orderId).closest('tr')).getAllByRole('cell')
    expect(cells).toHaveLength(headers.length)
    expect(cells[headers.findIndex(header => header.textContent === 'Holdback')].textContent).toBe('')
    expect(cells[headers.findIndex(header => header.textContent === 'Age')].textContent).toBe(formatTimestamp(buy.timestamp))
  })

  it('shows each sell order average cost basis under its price', () => {
    const { rerender } = render(<OpenOrdersTable {...baseProps({ pendingOrdersList: [sellOrder, entryOrder] })} />)
    expect(screen.getByText('avg. $50,000.00')).toBeTruthy()

    rerender(<OpenOrdersTable {...baseProps({ pendingOrdersList: [{ ...sellOrder, estCostBasis: null }, entryOrder] })} />)
    expect(screen.queryByText(/^avg\. /)).toBeNull()
  })

  it('shows the size-weighted cost basis for the sell orders included in Totals', () => {
    const bodyOrder = {
      ...sellOrder, orderId: 'body-tp', type: 'body_tp', size: 0.03, price: 65000,
      estCostBasis: 1800,
    }
    const props = baseProps({ pendingOrdersList: [sellOrder, entryOrder, bodyOrder], openFillsTruncated: true })
    const { rerender } = render(<OpenOrdersTable {...props} />)
    const averageCell = () => screen.getByText('Avg. cost basis').closest('td')
    // The Price header carries a help button whose hidden tip text is part of textContent.
    const priceColumn = screen.getAllByRole('columnheader').find(header => header.textContent.startsWith('Price'))
    expect(averageCell().cellIndex).toBe(priceColumn.cellIndex)
    expect(within(averageCell()).getByText('$57,500.00')).toBeTruthy()

    rerender(<OpenOrdersTable {...props} openSearchId={sellOrder.orderId} />)
    expect(within(averageCell()).getByText('$50,000.00')).toBeTruthy()

    rerender(<OpenOrdersTable {...props} pendingOrdersList={[{ ...sellOrder, estCostBasis: null }, entryOrder, bodyOrder]} />)
    expect(within(averageCell()).getByText('—')).toBeTruthy()
  })

  it('omits the sell table when only entry orders are open', () => {
    render(<OpenOrdersTable {...baseProps({ pendingOrdersList: [entryOrder] })} />)
    expect(screen.queryByText(/sell order/)).toBeNull()
    expect(screen.getByText('1 entry order')).toBeTruthy()
    expect(screen.getAllByRole('table')).toHaveLength(1)
  })

  it('ignores orders that are not open', () => {
    render(<OpenOrdersTable {...baseProps({ pendingOrdersList: [{ ...sellOrder, status: 'cancelled' }] })} />)
    expect(screen.queryByText('tp-sell-1')).toBeNull()
  })

  it('filters rows by the open-order search id', () => {
    render(<OpenOrdersTable {...baseProps({ pendingOrdersList: [entryOrder, ladderOrder], openSearchId: 'LADDER' })} />)
    expect(screen.queryByText('entry-buy-1')).toBeNull()
    expect(screen.getByText('ladder-buy-1')).toBeTruthy()
    expect(screen.getByRole('status').textContent).toBe('1 matching order')
  })

  it('leaves the filter status empty when no filter is set', () => {
    render(<OpenOrdersTable {...baseProps({ pendingOrdersList: [sellOrder, entryOrder] })} />)
    expect(screen.getByRole('status').textContent).toBe('')
  })

  it('renders EmptyState with a working Clear filter action when openSearchId matches no rows', () => {
    const onClearSearch = vi.fn()
    render(<OpenOrdersTable {...baseProps({
      pendingOrdersList: [sellOrder, entryOrder],
      openSearchId: 'does-not-exist',
      onClearSearch,
    })} />)
    expect(screen.queryByRole('table')).toBeNull()
    expect(screen.getByText('No open orders matching "does-not-exist"')).toBeTruthy()
    expect(screen.getByRole('status').textContent).toBe('No matching orders')
    fireEvent.click(screen.getByRole('button', { name: 'Clear filter' }))
    expect(onClearSearch).toHaveBeenCalledTimes(1)
  })

  it('keeps uncovered bodies visible instead of EmptyState even when openSearchId matches nothing', () => {
    render(<OpenOrdersTable {...baseProps({
      pendingOrdersList: [entryOrder],
      celestialBodies: [uncovered],
      openSearchId: 'does-not-exist',
      onClearSearch: vi.fn(),
    })} />)
    expect(screen.queryByText(/No open orders matching/)).toBeNull()
    expect(screen.getByText('1 body without a sell order')).toBeTruthy()
  })

  it('wraps the Entry Orders table in its own overflow-x-auto container so wide rows scroll', () => {
    render(<OpenOrdersTable {...baseProps({ pendingOrdersList: [sellOrder, entryOrder] })} />)
    const entryTable = screen.getAllByRole('table').find(t => t.textContent.includes('entry-buy-1'))
    expect(entryTable.parentElement.className).toContain('overflow-x-auto')
  })

  it('keeps TP edit and roll-up controls touch-sized on desktop and forwards their actions', () => {
    const onEdit = vi.fn()
    const onRollUp = vi.fn()
    const low = { ...sellOrder, orderId: 'tp-low', type: 'body_tp', price: 52000 }
    const high = { ...sellOrder, orderId: 'tp-high', type: 'body_tp', price: 55000 }
    const bodies = [
      { id: 'body-low', tpOrderId: 'tp-low', tpPrice: 52000, costBasis: 450, avgPrice: 50000 },
      { id: 'body-high', tpOrderId: 'tp-high', tpPrice: 55000, costBasis: 470, avgPrice: 51000 },
    ]
    render(<OpenOrdersTable {...baseProps({
      pendingOrdersList: [low, high], celestialBodies: bodies,
      setTpEditModal: onEdit, setRollUpConfirm: onRollUp,
    })} />)

    const edit = screen.getAllByTitle('Edit TP target').find(button => button.closest('tr').textContent.includes('tp-low'))
    expect(edit).toBeTruthy()
    const rollUp = screen.getByTitle(/Roll up into/)
    for (const button of [edit, rollUp]) {
      expect(button.className).toContain('min-h-11')
      expect(button.className).toContain('regime-order-touch-target')
      expect(button.className).not.toContain('md:min-h-0')
    }
    fireEvent.click(edit)
    fireEvent.click(rollUp)
    expect(onEdit).toHaveBeenCalledWith(expect.objectContaining({ bodyId: 'body-low' }))
    expect(onRollUp).toHaveBeenCalledWith(expect.objectContaining({ bodyId: 'body-low' }))
  })

  it('offers Split only on a running body TP with two or more buys and forwards the body', () => {
    const onSplit = vi.fn()
    const multi = { ...sellOrder, orderId: 'tp-multi', type: 'body_tp', price: 52000 }
    const single = { ...sellOrder, orderId: 'tp-single', type: 'body_tp', price: 55000 }
    const bodies = [
      { id: 'body-multi-0001', tpOrderId: 'tp-multi', tpPrice: 52000, costBasis: 450, avgPrice: 50000, buyOrderCount: 2 },
      { id: 'body-single-01', tpOrderId: 'tp-single', tpPrice: 55000, costBasis: 470, avgPrice: 51000, buyOrderCount: 1 },
    ]
    const { rerender } = render(<OpenOrdersTable {...baseProps({ pendingOrdersList: [multi, single], celestialBodies: bodies, setSplitTp: onSplit })} />)
    const split = screen.getAllByTitle('Split into two TPs')
    expect(split).toHaveLength(1)
    expect(split[0].closest('tr').textContent).toContain('tp-multi')
    expect(split[0].className).toContain('min-h-11')
    fireEvent.click(split[0])
    expect(onSplit).toHaveBeenCalledWith({ bodyId: 'body-multi-0001', bodyLabel: 'lti-0001' })

    rerender(<OpenOrdersTable {...baseProps({ pendingOrdersList: [multi, single], celestialBodies: bodies, setSplitTp: onSplit, isRunning: false })} />)
    expect(screen.queryByTitle('Split into two TPs')).toBeNull()
  })
})

describe('OpenOrdersSummaryStrip', () => {
  const uncovered = { id: 'body-uncovered-12345678', tier: 'moon', emoji: '🌙', tpOrderId: null, tpPrice: 0, assetQty: 0.02, costBasis: 1000, avgPrice: 50000 }
  const covered = { id: 'body-covered-87654321', tier: 'planet', emoji: '🪐', tpOrderId: 'tp-sell-1', tpPrice: 52000, assetQty: 0.01, costBasis: 500, avgPrice: 50000 }

  it('shows No open orders when pendingOrdersList only contains non-open orders and all bodies are covered', () => {
    render(
      <OpenOrdersSummaryStrip
        pendingOrdersList={[
          { ...sellOrder, status: 'cancelled' },
          { ...entryOrder, status: 'filled' },
        ]}
        celestialBodies={[covered]}
        onOpenOrders={vi.fn()}
      />,
    )
    expect(screen.getByText('No open orders')).toBeTruthy()
    expect(screen.queryByText(/without a sell order/)).toBeNull()
  })

  it('ignores non-open orders and surfaces uncovered body warning without showing No open orders', () => {
    render(
      <OpenOrdersSummaryStrip
        pendingOrdersList={[{ ...sellOrder, status: 'cancelled' }]}
        celestialBodies={[uncovered]}
        onOpenOrders={vi.fn()}
      />,
    )
    expect(screen.queryByText('No open orders')).toBeNull()
    expect(screen.queryByText(/open order/)).toBeNull()
    expect(screen.getByText('1 body without a sell order')).toBeTruthy()
    expect(screen.queryByText(/entry|entries/)).toBeNull()
  })

  it('applies exact open-order status/type semantics and counts uncovered bodies separately from open orders', () => {
    render(
      <OpenOrdersSummaryStrip
        pendingOrdersList={[
          sellOrder,
          entryOrder,
          ladderOrder,
          { ...sellOrder, orderId: 'cancelled-tp', status: 'cancelled' },
          { orderId: 'body-uncovered-12345678', type: 'body_no_tp', status: 'open', size: 0.02 },
        ]}
        celestialBodies={[covered, uncovered, { ...uncovered, id: 'body-uncovered-2' }]}
        onOpenOrders={vi.fn()}
      />,
    )
    expect(screen.getByText('3 open orders')).toBeTruthy()
    expect(screen.getByText('(1 sell · 2 entries)')).toBeTruthy()
    expect(screen.getByText('2 bodies without a sell order')).toBeTruthy()
  })
})
