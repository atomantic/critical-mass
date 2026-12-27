import React from 'react'
import { expect, it } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import FilledOrdersSection from '../src/components/regime/FilledOrdersSection'

// Issue #3096: a buy row's fill duration must not sit under the P&L header.
const fills = [
  { tradeId: 'b1', orderId: 'buy-1', side: 'buy', cycleId: 'cycle-1', timestamp: 1000, size: 1, price: 100, quoteAmount: 100, sellOrderId: 'sell-1', fillTimeMs: 65000 },
  { tradeId: 's1', orderId: 'sell-1', side: 'sell', cycleId: 'cycle-1', timestamp: 2000, size: 1, price: 110, quoteAmount: 110, bodyPnl: 10 },
]

it('puts a buy row fill duration under Filled, leaving the P&L cell empty', async () => {
  render(<FilledOrdersSection liveFills={fills} fillAggregates={null} isDryRun={false} dryRunFilled={[]} pendingOrdersList={[]} asset="BTC" />)
  // The latest cycle opens on mount; the sell row's own disclosure reveals its buys.
  fireEvent.click(await screen.findByRole('button', { name: /Buy details for filled sell sell-1/ }))
  const row = (await screen.findByText('BUY')).closest('tr')
  const headers = Array.from(row.closest('table').querySelectorAll('thead th')).map(th => th.textContent)
  // The P&L header carries a help button whose hidden tip text is part of textContent.
  const pnlColumn = headers.findIndex(text => text.startsWith('P&L'))
  expect(pnlColumn).toBeGreaterThan(-1)
  expect(row.cells[pnlColumn].textContent).toBe('')
  expect(row.cells[row.cells.length - 1].textContent).toContain('in ')
})
