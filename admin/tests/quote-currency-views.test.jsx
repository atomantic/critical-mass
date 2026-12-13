import React from 'react'
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import PositionCard from '../src/components/regime/PositionCard'
import OpenOrdersTable from '../src/components/regime/OpenOrdersTable'
import FilledOrdersSection from '../src/components/regime/FilledOrdersSection'
import LiveStatusBar from '../src/components/regime/LiveStatusBar'
import CumulativePnlCard from '../src/components/regime/CumulativePnlCard'
import ClosedFundCard from '../src/components/ClosedFundCard'
import TransactionsRegime from '../src/components/TransactionsRegime'

vi.mock('../src/lib/router', () => ({ Link: ({ to, children, ...props }) => <a href={to} {...props}>{children}</a> }))
vi.mock('../src/hooks/useFundStatus', () => ({ useFundHeaderStatus: () => ({ header: { hasStatus: false }, reload: () => {} }) }))
vi.mock('../src/hooks/useRealtimeRefresh', () => ({ default: () => {} }))
vi.mock('../src/components/manual-trades/ManualTrades', () => ({ default: () => null }))
vi.mock('../src/utils/transactionsRead.mjs', () => ({
  createTransactionsReader: () => ({
    invalidate: () => {},
    read: async () => ({ owned: true, ok: true, data: {
      revision: '1',
      cycleIds: [],
      pageInfo: { page: 0, pageCount: 1, total: 1, start: 1, end: 1 },
      summary: { totalBuys: 0, totalSells: 1, totalAssetBought: 0, totalBtcSold: 1, totalFees: 1.5, totalPnL: 10, totalHoldbackBtc: 0.1, totalHoldbackValue: 11 },
      fills: [{ orderId: 's', side: 'sell', timestamp: 1000, size: 1, price: 110, quoteAmount: 110, fee: 1.5, netFee: 1.5, holdbackAsset: 0.1, holdbackValue: 11, pnl: 10 }],
    } }),
  }),
}))

const noDollar = (container) => {
  expect(container.textContent).toContain('EUR')
  expect(container.innerHTML).not.toMatch(/\$\d|\$</)
}

const fills = [
  { tradeId: 'b1', orderId: 'buy-1', side: 'buy', cycleId: 'cycle-1', timestamp: 1000, size: 1, price: 100, quoteAmount: 100, sellOrderId: 'sell-1' },
  { tradeId: 's1', orderId: 'sell-1', side: 'sell', cycleId: 'cycle-1', timestamp: 2000, size: 1, price: 110, quoteAmount: 110, bodyPnl: 10 },
]

describe('EUR-quoted fund views', () => {
  it('PositionCard names EUR for every quote amount', () => {
    const { container } = render(<PositionCard
      quoteCurrency="EUR" asset="BTC" config={{}} market={{ lastPrice: 120 }}
      position={{ totalAsset: 1, totalCostBasis: 100, avgCostBasis: 100, unrealizedPnL: 20 }}
      apy={{ engineStartTime: 1, elapsedDays: 2, capitalBasis: 500, maxUsdcDeployed: 600, availableCapital: 400, realizedReturn: 10, totalReturn: 30, estimatedDailyUsdc: 1 }}
    />)
    expect(screen.getByText('+20.00 EUR')).toBeTruthy()
    expect(screen.getByText(/Available: 400\.00 EUR/)).toBeTruthy()
    noDollar(container)
  })

  it('OpenOrdersTable and FilledOrdersSection name EUR', () => {
    const orders = render(<OpenOrdersTable
      quoteCurrency="EUR" asset="BTC" openSearchId="" celestialBodies={[]}
      pendingOrdersList={[{ orderId: 'tp', type: 'body_tp', status: 'open', placedAt: 1, size: 1, price: 110, estPnl: 9 }]}
    />)
    noDollar(orders.container)

    const filled = render(<FilledOrdersSection
      quoteCurrency="EUR" asset="BTC" liveFills={fills} fillAggregates={null} dryRunFilled={[]} pendingOrdersList={[]}
    />)
    fireEvent.click(filled.getByRole('button', { name: /Buy details for filled sell/ }))
    noDollar(filled.container)
  })

  it('LiveStatusBar, the cumulative P&L card and the closed fund card name EUR', () => {
    const bar = render(<LiveStatusBar
      quoteCurrency="EUR" asset="BTC" config={{ kFactor: 1 }} health={{}} regime={{}}
      market={{ lastPrice: 120, spread: 0.5, atr1m: 10 }} position={{ anchorPrice: 115 }}
      entryMode="ladder" ladder={{ active: true, pendingOrders: 2, committedUsdc: 50 }}
    />)
    expect(bar.getByText('120.00 EUR')).toBeTruthy()
    noDollar(bar.container)

    const pnl = render(<CumulativePnlCard quoteCurrency="EUR" fillAggregates={{ pnlPoints: [{ timestamp: 1000, pnl: 10, cumulative: 10 }] }} />)
    noDollar(pnl.container)

    const closed = render(<ClosedFundCard card={{ quoteCurrency: 'EUR', realizedPnL: 5, cyclesCompleted: 1 }} />)
    expect(closed.getByText('+5.00 EUR')).toBeTruthy()
  })

  it('TransactionsRegime names EUR', async () => {
    const { container } = render(<TransactionsRegime exchange="coinbase" pair="BTC-EUR" />)
    expect(await screen.findAllByText('110.00 EUR', { selector: 'td' })).toHaveLength(2)
    noDollar(container)
  })
})
