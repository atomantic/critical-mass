import { afterEach, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import FilledOrdersSection from '../src/components/regime/FilledOrdersSection'

afterEach(() => {
  vi.unstubAllGlobals()
})

// Issue #968: expanded cycle and orphan tables stay horizontally scrollable
// inside narrow cards, are keyboard reachable, and are named regions.

const fills = [
  { tradeId: 'b1', orderId: 'buy-1', side: 'buy', cycleId: 'cycle-1', timestamp: 1000, size: 1, price: 100, quoteAmount: 100, sellOrderId: 'sell-1' },
  { tradeId: 's1', orderId: 'sell-1', side: 'sell', cycleId: 'cycle-1', timestamp: 2000, size: 1, price: 110, quoteAmount: 110, bodyPnl: 10 },
  { tradeId: 'o1', orderId: 'orphan-1', side: 'buy', cycleId: 'cycle-2', timestamp: 3000, size: 2, price: 90, quoteAmount: 180 },
]

const mount = () => render(<FilledOrdersSection
  liveFills={fills} fillAggregates={null} isDryRun={false} dryRunFilled={[]}
  pendingOrdersList={[]} asset="BTC"
/>)

it('renders the cycle table in a focusable named region that scrolls with ArrowLeft/ArrowRight', () => {
  mount()
  // The most recent cycle auto-expands; cycle-1 is expanded on demand.
  fireEvent.click(screen.getByRole('button', { name: /^Cycle #1\b/ }))
  const region = screen.getByRole('region', { name: 'Cycle #1 scrollable table' })
  expect(region.tabIndex).toBe(0)
  expect(region.className).toContain('overflow-x-auto')
  expect(region.querySelector('table')).toBeTruthy()

  region.scrollLeft = 100
  const right = fireEvent.keyDown(region, { key: 'ArrowRight' })
  expect(right).toBe(false) // default prevented
  expect(region.scrollLeft).toBe(140)
  fireEvent.keyDown(region, { key: 'ArrowLeft' })
  expect(region.scrollLeft).toBe(100)
  // Other keys are left alone.
  expect(fireEvent.keyDown(region, { key: 'Tab' })).toBe(true)
  expect(region.scrollLeft).toBe(100)
})

it('shows the same column headers in the cycle table and the orphan table, and keeps the orphan region scrollable', () => {
  mount()
  fireEvent.click(screen.getByRole('button', { name: /^Orphaned/ }))
  const orphans = screen.getByRole('region', { name: 'Orphaned buys scrollable table' })
  expect(orphans.tabIndex).toBe(0)
  expect(orphans.className).toContain('overflow-x-auto')
  const headers = (root) => [...root.querySelectorAll('th')].map(th => th.textContent)
  expect(headers(orphans)).toEqual(expect.arrayContaining(['Order ID', 'Size (BTC)', 'Price', 'Value']))

  fireEvent.click(screen.getByRole('button', { name: /^Cycle #1\b/ }))
  const cycle = screen.getByRole('region', { name: 'Cycle #1 scrollable table' })
  expect(headers(cycle)).toEqual(expect.arrayContaining(['Order ID', 'Size (BTC)', 'Price', 'Value']))

  orphans.scrollLeft = 10
  fireEvent.keyDown(orphans, { key: 'ArrowRight' })
  expect(orphans.scrollLeft).toBe(50)
})

it('assigns fills to matching cycles and the unknown cycle in order with fillAggregates and skips observers for collapsed regions', () => {
  let observerConstructions = 0
  const disconnect = vi.fn()
  vi.stubGlobal('ResizeObserver', class MockResizeObserver {
    constructor() {
      observerConstructions += 1
    }
    observe() {}
    unobserve() {}
    disconnect() { disconnect() }
  })

  const aggregatedFills = [
    { tradeId: 'b1a', orderId: 'buy-1a', side: 'buy', cycleId: 'cycle-1', timestamp: 1000, size: 1, price: 100, quoteAmount: 100, sellOrderId: 'sell-1a' },
    { tradeId: 's1a', orderId: 'sell-1a', side: 'sell', cycleId: 'cycle-1', timestamp: 1100, size: 1, price: 110, quoteAmount: 110, bodyPnl: 10 },
    { tradeId: 'b1b', orderId: 'buy-1b', side: 'buy', cycleId: 'cycle-1', timestamp: 2000, size: 1, price: 105, quoteAmount: 105, sellOrderId: 'sell-1b' },
    { tradeId: 's1b', orderId: 'sell-1b', side: 'sell', cycleId: 'cycle-1', timestamp: 2100, size: 1, price: 115, quoteAmount: 115, bodyPnl: 10 },
    { tradeId: 'bu1', orderId: 'buy-u1', side: 'buy', timestamp: 1500, size: 1, price: 95, quoteAmount: 95, sellOrderId: 'sell-u1' },
    { tradeId: 'su1', orderId: 'sell-u1', side: 'sell', timestamp: 1600, size: 1, price: 105, quoteAmount: 105, bodyPnl: 10 },
    { tradeId: 'bu2', orderId: 'buy-u2', side: 'buy', timestamp: 2500, size: 1, price: 98, quoteAmount: 98, sellOrderId: 'sell-u2' },
    { tradeId: 'su2', orderId: 'sell-u2', side: 'sell', timestamp: 2600, size: 1, price: 108, quoteAmount: 108, bodyPnl: 10 },
    { tradeId: 'b2a', orderId: 'buy-2a', side: 'buy', cycleId: 'cycle-2', timestamp: 3000, size: 1, price: 120, quoteAmount: 120, sellOrderId: 'sell-2a' },
    { tradeId: 's2a', orderId: 'sell-2a', side: 'sell', cycleId: 'cycle-2', timestamp: 3100, size: 1, price: 130, quoteAmount: 130, bodyPnl: 10 },
    { tradeId: 'o1', orderId: 'orphan-1', side: 'buy', cycleId: 'cycle-2', timestamp: 3200, size: 2, price: 90, quoteAmount: 180 },
  ]

  const fillAggregates = {
    latestCycleId: 'cycle-2',
    fillCount: aggregatedFills.length,
    cycleCount: 3,
    totalPnl: 50,
    totalHoldback: 0,
    cycles: [],
    fillCycleGroups: [
      { cycleId: 'cycle-2', sellCount: 1, buyCount: 2, totalSize: 1, totalPnl: 10, totalHoldback: 0, minTs: 3000, maxTs: 3200 },
      { cycleId: 'cycle-1', sellCount: 2, buyCount: 2, totalSize: 2, totalPnl: 20, totalHoldback: 0, minTs: 1000, maxTs: 2100 },
      { cycleId: 'cycle-0', sellCount: 0, buyCount: 0, totalSize: 0, totalPnl: 0, totalHoldback: 0, minTs: 500, maxTs: 500 },
      { cycleId: 'unknown', sellCount: 2, buyCount: 2, totalSize: 2, totalPnl: 20, totalHoldback: 0, minTs: 1500, maxTs: 2600 },
    ],
  }

  render(
    <FilledOrdersSection
      liveFills={aggregatedFills}
      fillAggregates={fillAggregates}
      isDryRun={false}
      dryRunFilled={[]}
      pendingOrdersList={[]}
      asset="BTC"
    />
  )

  // Only the auto-expanded most recent cycle (#2) should create a ResizeObserver;
  // collapsed cycles (#1, #0, Unassigned) and collapsed orphans must not.
  expect(observerConstructions).toBe(1)

  const getSellOrderIds = (region) => [...region.querySelectorAll('tbody tr td:nth-child(2)')]
    .map((td) => td.textContent.match(/^sell-[\w-]+/)?.[0])
    .filter(Boolean)

  const cycle2Region = screen.getByRole('region', { name: 'Cycle #2 scrollable table' })
  expect(getSellOrderIds(cycle2Region)).toEqual(['sell-2a'])

  // Expand Cycle #1 and verify sells are assigned in identical descending recency order
  fireEvent.click(screen.getByRole('button', { name: /^Cycle #1\b/ }))
  expect(observerConstructions).toBe(2)
  const cycle1Region = screen.getByRole('region', { name: 'Cycle #1 scrollable table' })
  expect(getSellOrderIds(cycle1Region)).toEqual(['sell-1b', 'sell-1a'])

  // Expand Unassigned ('unknown') cycle and verify unassigned sells map in identical order
  fireEvent.click(screen.getByRole('button', { name: /^Cycle Unassigned\b/ }))
  expect(observerConstructions).toBe(3)
  const unknownRegion = screen.getByRole('region', { name: 'Cycle unknown scrollable table' })
  expect(getSellOrderIds(unknownRegion)).toEqual(['sell-u2', 'sell-u1'])

  // Expand Cycle #0 (zero matching detail sells) and verify it renders cleanly with no sell rows
  fireEvent.click(screen.getByRole('button', { name: /^Cycle #0\b/ }))
  expect(observerConstructions).toBe(4)
  const cycle0Region = screen.getByRole('region', { name: 'Cycle #0 scrollable table' })
  expect(within(cycle0Region).getByRole('table')).toBeTruthy()
  expect(getSellOrderIds(cycle0Region)).toEqual([])

  // Collapsing Cycle #1 disconnects its observer
  fireEvent.click(screen.getByRole('button', { name: /^Cycle #1\b/ }))
  expect(disconnect).toHaveBeenCalledOnce()
})
