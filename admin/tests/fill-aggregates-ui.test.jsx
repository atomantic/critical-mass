import React from 'react'
import { expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import FilledOrdersSection from '../src/components/regime/FilledOrdersSection'
import { FundReturnsContext } from '../src/components/regime/FundReturnsContext'


it('shows exact cycle and grand totals when a fragmented sell has no display rows', () => {
  render(<FilledOrdersSection
    liveFills={[]}
    fillAggregates={{
      fillCount: 515, cycleCount: 1, sellOrderCount: 1, latestCycleId: 'cycle-1',
      totalPnl: 90, totalHoldback: 0.1, detailsTruncated: true,
      cycles: [{ cycleId: 'cycle-1', entryCount: 510, exitCount: 5 }],
      fillCycleGroups: [{ cycleId: 'cycle-1', sellCount: 1, buyCount: 1,
        totalSize: 5, totalPnl: 90, totalHoldback: 0.1, minTs: 1, maxTs: 2 }],
      fillCycleCount: 1,
    }}
    isDryRun={false} dryRunFilled={[]} pendingOrdersList={[]}
    asset="BTC"
  />)
  expect(screen.getByText(/Recent order details shown/)).toBeTruthy()
  expect(document.body.textContent).toContain('515 fills')
  expect(screen.getByText(/1 sell across 1 cycle/)).toBeTruthy()
  expect(screen.queryByText('No filled sells yet')).toBeNull()
  expect(screen.getByRole('button', { name: /^Cycle #1\b/ })).toBeTruthy()
})

it('does not present a capped orphan sample as the full open-buy quantity', () => {
  render(<FilledOrdersSection
    liveFills={[{ tradeId: 'open-1', orderId: 'open-tp-buy', side: 'buy', cycleId: 'cycle-1',
      timestamp: 1, size: 1, price: 100, quoteAmount: 100 }]}
    fillAggregates={{ fillCount: 120, cycleCount: 1, latestCycleId: 'cycle-1',
      totalPnl: 0, totalHoldback: 0, detailsTruncated: true, openFillsTruncated: true,
      cycles: [{ cycleId: 'cycle-1', entryCount: 120, exitCount: 0 }],
      fillCycleGroups: [], fillCycleCount: 0 }}
    isDryRun={false} dryRunFilled={[]} pendingOrdersList={[]}
    asset="BTC"
  />)
  expect(screen.getByText(/Unpaired buy details exceed the display limit/)).toBeTruthy()
  expect(screen.queryByRole('button', { name: /^Orphaned/ })).toBeNull()
})

it('shows each cycle row\'s total cost, average entry and average exit from the server cycle totals', () => {
  render(<FilledOrdersSection
    liveFills={[]}
    fillAggregates={{
      fillCount: 4, cycleCount: 2, sellOrderCount: 1, latestCycleId: 'cycle-2',
      totalPnl: 8, totalHoldback: 0,
      cycles: [
        { cycleId: 'cycle-2', entryCount: 1, exitCount: 0, totalBought: 0.5, totalCost: 52, totalSold: 0, totalProceeds: 0 },
        { cycleId: 'cycle-1', entryCount: 2, exitCount: 1, totalBought: 2, totalCost: 200, totalSold: 1.5, totalProceeds: 165, soldProceeds: 165, totalPnl: 8 },
      ],
      fillCycleGroups: [
        { cycleId: 'cycle-2', sellCount: 0, buyCount: 1, totalSize: 0, totalPnl: 0, totalHoldback: 0, minTs: 3, maxTs: 3 },
        { cycleId: 'cycle-1', sellCount: 1, buyCount: 2, totalSize: 1.5, totalPnl: 8, totalHoldback: 0, minTs: 1, maxTs: 2 },
      ],
      fillCycleCount: 2,
    }}
    isDryRun={false} dryRunFilled={[]} pendingOrdersList={[]}
    asset="BTC"
  />)
  const line = label => [...document.querySelectorAll('span')].filter(span => span.firstChild?.textContent === label)
    .map(span => span.lastChild.textContent)
  expect(line('Bought in cycle ')).toEqual(['$52.00', '$200.00'])
  expect(line('Avg entry ')).toEqual(['$104.00', '$100.00'])
  // The open cycle has no sells, so only the closed cycle shows an exit.
  expect(line('Avg exit ')).toEqual(['$110.00'])
  // The closed cycle's sales reconcile to its P&L: proceeds − cost of sold.
  expect(screen.getByText(/^Sold/).textContent).toBe('Sold $165.00 − cost of sold $157.00 = +$8.00')
})

it('explains the part of the fund total that no single sale accounts for', () => {
  const aggregates = {
    fillCount: 2, cycleCount: 1, sellOrderCount: 1, latestCycleId: 'cycle-1', totalPnl: 8, totalHoldback: 0,
    cycles: [{ cycleId: 'cycle-1', entryCount: 1, exitCount: 1, totalBought: 1, totalCost: 100, totalSold: 1, totalProceeds: 108, soldProceeds: 108, totalPnl: 8 }],
    fillCycleGroups: [{ cycleId: 'cycle-1', sellCount: 1, buyCount: 1, totalSize: 1, totalPnl: 8, totalHoldback: 0, minTs: 1, maxTs: 2 }],
    fillCycleCount: 1,
  }
  const section = returns => (
    <FundReturnsContext value={{ reservesValue: 0, priceUnknown: false, lastPrice: 100, ...returns }}>
      <FilledOrdersSection liveFills={[]} fillAggregates={aggregates} isDryRun={false} dryRunFilled={[]} pendingOrdersList={[]} asset="BTC" />
    </FundReturnsContext>
  )
  const { unmount } = render(section({ realizedReturn: 5, unattributedReturn: -3 }))
  const note = screen.getByText(/older sales lost their buy links/)
  expect(note.textContent).toContain('The sales below add up to +$8.00; the other -$3.00 is not tied to one sale')
  unmount()
  render(section({ realizedReturn: 8, unattributedReturn: 0 }))
  expect(screen.queryByText(/older sales lost their buy links/)).toBeNull()
})

it('names the cycle P&L and holdback with a space between them for screen readers (#3795)', () => {
  render(<FilledOrdersSection
    liveFills={[]}
    fillAggregates={{
      fillCount: 2, cycleCount: 1, sellOrderCount: 1, latestCycleId: 'cycle-1',
      totalPnl: 145.5, totalHoldback: 0.0012,
      cycles: [{ cycleId: 'cycle-1', entryCount: 1, exitCount: 1, totalBought: 1, totalCost: 100, totalSold: 1, totalProceeds: 245.5, soldProceeds: 245.5, totalPnl: 145.5 }],
      fillCycleGroups: [{ cycleId: 'cycle-1', sellCount: 1, buyCount: 1, totalSize: 1, totalPnl: 145.5, totalHoldback: 0.0012, minTs: 1, maxTs: 2 }],
      fillCycleCount: 1,
    }}
    isDryRun={false} dryRunFilled={[]} pendingOrdersList={[]}
    asset="BTC"
  />)
  expect(screen.getByRole('button', { name: /^Cycle\s+#1 .*\+\$145\.50 \+0\.00120000$/ })).toBeTruthy()
})
