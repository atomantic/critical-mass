import React from 'react'
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import PositionCard from '../src/components/regime/PositionCard'
import OpenOrdersTable from '../src/components/regime/OpenOrdersTable'
import FilledOrdersSection from '../src/components/regime/FilledOrdersSection'
import LiveStatusBar from '../src/components/regime/LiveStatusBar'
import CumulativePnlCard from '../src/components/regime/CumulativePnlCard'
import ClosedFundCard from '../src/components/ClosedFundCard'
import TransactionsRegime from '../src/components/TransactionsRegime'
import Overview from '../src/components/Overview'
import MacroRegimePanel from '../src/components/regime/MacroRegimePanel'
import VolatilityMetrics from '../src/components/regime/VolatilityMetrics'
import SizeOptimizerPanel from '../src/components/regime/SizeOptimizerPanel'
import PlacementIntentsPanel from '../src/components/regime/PlacementIntentsPanel'
import FillRecalculation from '../src/components/regime/FillRecalculation'
import CelestialTooltip from '../src/components/celestial/CelestialTooltip'
import RegimePriceChart from '../src/components/charts/RegimePriceChart'
import VolatilityChart from '../src/components/charts/VolatilityChart'
import { priceTickFormatter } from '../src/components/charts/chartUtils'
import { jsonReply, mockApi } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'

// Stable per-pair objects: Overview re-reports whenever a status changes identity.
const funds = vi.hoisted(() => ({ statuses: {}, reload: () => {} }))

vi.mock('../src/lib/router', () => ({ Link: ({ to, children, ...props }) => <a href={to} {...props}>{children}</a> }))
vi.mock('../src/components/celestial/Html', () => ({ default: ({ children }) => <div>{children}</div> }))
vi.mock('../src/hooks/useFundStatus', () => ({
  useFundHeaderStatus: () => ({ header: { hasStatus: false }, reload: () => {} }),
  useFundStatus: (_name, pair) => ({ status: funds.statuses[pair], loading: false, socketStatus: null, reload: funds.reload }),
  updateFundStatus: () => {},
}))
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

  it('MacroRegimePanel, VolatilityMetrics and SizeOptimizerPanel name EUR', () => {
    const { container } = render(<>
      <MacroRegimePanel quoteCurrency="EUR" config={{ macroEnabled: true }} macro={{ mode: 'RANGING', score: 1, emas: { h21: 100, h50: 101, h200: 102, d20: 103 } }} />
      <VolatilityMetrics quoteCurrency="EUR" market={{ atr1m: 10, atr5m: 12, vwap: 100 }} />
      <SizeOptimizerPanel quoteCurrency="EUR" sizeOptimizer={{ enabled: true, totalCycleCount: 3, lastKnownBalance: 900, currentConfig: { baseSizeUsdc: 25, maxUsdcDeployed: 600 } }} />
    </>)
    expect(screen.getByText('25 EUR')).toBeTruthy()
    expect(screen.getByText('600.00 EUR')).toBeTruthy()
    noDollar(container)
  })

  it('PlacementIntentsPanel, FillRecalculation and CelestialTooltip name EUR', async () => {
    mockApi(['POST /api/coinbase/regime/recalculate?pair=BTC-EUR'], () => jsonReply({
      success: true, changes: { realizedPnL: { before: 1, after: 2 } }, cycleDetails: [{ cycleId: 'cycle-1', buys: 1, pnl: 2, holdbackAsset: 0.1 }],
    }))
    const { container } = render(<>
      <PlacementIntentsPanel quoteCurrency="EUR" asset="BTC" placementIntents={[{ id: 'i1', price: 110, size: 1 }]} />
      <FillRecalculation quoteCurrency="EUR" asset="BTC" exchange="coinbase" pairQuery="?pair=BTC-EUR" />
      <CelestialTooltip quoteCurrency="EUR" position={[0, 0, 0]} body={{ tier: 'planet', costBasis: 100, avgPrice: 100, assetQty: 1, tpOrderId: 't', tpPrice: 110 }} />
    </>)
    fireEvent.click(screen.getByRole('button', { name: 'Recalculate from Fills' }))
    expect(await screen.findByText('2.00 EUR')).toBeTruthy()
    noDollar(container)
  })

  it('the price and volatility charts name EUR', () => {
    const now = Date.now()
    const samples = [{ timestamp: now - 2000, price: 100, atr1m: 10, atr5m: 12, realizedVol: 1, volBaseline: 1 },
      { timestamp: now - 1000, price: 101, atr1m: 11, atr5m: 13, realizedVol: 1, volBaseline: 1 }]
    const { container } = render(<>
      <RegimePriceChart quoteCurrency="EUR" priceData={samples} anchorPrice={100} atr={10} />
      <VolatilityChart quoteCurrency="EUR" atrData={samples} />
    </>)
    for (const details of container.querySelectorAll('details')) {
      details.open = true
      fireEvent(details, new Event('toggle'))
    }
    expect(screen.getByRole('columnheader', { name: 'Price (EUR)' })).toBeTruthy()
    expect(screen.getByRole('columnheader', { name: 'ATR 1m (EUR)' })).toBeTruthy()
    noDollar(container)
  })
})

describe('Overview summary bar with mixed quotes', () => {
  const status = (deployed, available) => ({
    isRunning: true,
    position: { totalAsset: 1, totalCostBasis: deployed },
    market: { lastPrice: 10 },
    apy: { deployedInPosition: deployed, availableCapital: available, capitalBasis: 1000, estimatedApy: 10, elapsedDays: 2 },
  })
  const tile = label => screen.getByText(label, { selector: '.mb-1' }).parentElement
  const renderFunds = pairs => {
    fakeRealtime({ shared: true, startConnected: true })
    render(<Overview funds={pairs.map(pair => ({ name: 'coinbase', pair }))} fundsLoaded />)
  }

  it('shows one line per currency and never adds them', () => {
    funds.statuses = { 'BTC-USDC': status(100, 5), 'BTC-EUR': status(250, 7) }
    renderFunds(['BTC-USDC', 'BTC-EUR'])

    const capital = tile('Capital')
    expect(capital.textContent).toContain('$100.00')
    expect(capital.textContent).toContain('250.00 EUR')
    expect(capital.textContent).not.toContain('350')
    const apy = within(tile('Deposit-weighted total-return APY'))
    expect(apy.getByText('EUR').parentElement.textContent).toContain('10.0%')
    expect(within(capital).getByText('EUR').parentElement.textContent).toContain('250.00 EUR')
    expect(screen.getByText('Total Realized (USD / EUR + Reserves)')).toBeTruthy()
  })

  it('names a single non-USD currency outside the truncatable amounts', () => {
    funds.statuses = { 'BTC-EUR': status(250, 7) }
    renderFunds(['BTC-EUR'])

    expect(within(tile('Capital')).getByText('EUR')).toBeTruthy()
    expect(priceTickFormatter('BTC')(0.000002)).toBe('0.000002')
  })

  it('adds USD-pegged quotes together as one total', () => {
    funds.statuses = { 'BTC-USDC': status(100, 5), 'ETH-USD': status(250, 7) }
    renderFunds(['BTC-USDC', 'ETH-USD'])

    expect(tile('Capital').textContent).toBe('Capital$350.00deployed$12.00available')
    expect(tile('Total Realized (USD + Reserves)')).toBeTruthy()
  })
})
