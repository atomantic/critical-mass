import { afterEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, cleanup as unmountRendered } from '@testing-library/react'
import PriceChart from '../src/components/updown/PriceChart'

const lastProps = vi.hoisted(() => ({ instances: [] }))

vi.mock('../src/components/charts/BTCPriceChart', () => ({
  default: (props) => {
    lastProps.instances.push(props)
    return (
      <div
        data-testid={`btc-price-chart-${props.defaultInterval}`}
        data-max-buckets-override={props.maxBucketsOverride ?? 'null'}
      >
        BTCPriceChart {props.defaultInterval} ({props.maxBucketsOverride ?? 'auto'})
        <span data-testid={`header-${props.defaultInterval}`}>{props.headerLabel}</span>
      </div>
    )
  },
}))

afterEach(() => {
  lastProps.instances = []
  vi.restoreAllMocks()
})

describe('PriceChart candle-count interaction', () => {
  it('controls maxBucketsOverride across mounted charts via Auto, 100, and 300 selectors', () => {
    render(
      <PriceChart
        tick={{ price: 65000, timestamp: 120_000 }}
        indicators={{ '1m': { score: 50 }, '5m': { score: 10 } }}
      />
    )

    const autoBtn = screen.getByRole('button', { name: 'Auto' })
    const btn100 = screen.getByRole('button', { name: '100' })
    const btn300 = screen.getByRole('button', { name: '300' })

    expect(autoBtn).toBeTruthy()
    expect(btn100).toBeTruthy()
    expect(btn300).toBeTruthy()

    // 1-minute chart should be rendered with default null (Auto) override
    const chart1m = screen.getByTestId('btc-price-chart-1m')
    expect(chart1m.getAttribute('data-max-buckets-override')).toBe('null')

    // Click 100
    fireEvent.click(btn100)

    expect(chart1m.getAttribute('data-max-buckets-override')).toBe('100')
    const chart5m = screen.getByTestId('btc-price-chart-5m')
    expect(chart5m.getAttribute('data-max-buckets-override')).toBe('100')

    // Click 300
    fireEvent.click(btn300)

    expect(chart1m.getAttribute('data-max-buckets-override')).toBe('300')
    expect(chart5m.getAttribute('data-max-buckets-override')).toBe('300')

    // Click Auto
    fireEvent.click(autoBtn)

    expect(chart1m.getAttribute('data-max-buckets-override')).toBe('null')
    expect(chart5m.getAttribute('data-max-buckets-override')).toBe('null')
  })
})

describe('PriceChart contract levels', () => {
  const linesOn5m = (contract) => {
    render(<PriceChart contract={{ target: 69300, stop: 67300, ...contract }} />)
    return lastProps.instances.filter(p => p.defaultInterval === '5m').at(-1).referenceLines
  }

  it('drops the levels of an expired contract, which would flatten the candles', () => {
    expect(linesOn5m({ expiry: Date.now() - 1000 })).toEqual([])
  })

  it('drops levels when a legacy ISO expiry has passed', () => {
    expect(linesOn5m({ expiry: new Date(Date.now() - 1000).toISOString() })).toEqual([])
  })

  it('keeps them for a live contract or one without an expiry', () => {
    expect(linesOn5m({ expiry: Date.now() + 60_000 })).toHaveLength(2)
    unmountRendered()
    expect(linesOn5m({ expiry: null })).toHaveLength(2)
  })
})

describe('PriceChart source', () => {
  const INTERVALS = ['1m', '3m', '5m', '10m', '15m', '30m', '1h', '2h', '4h', '1d', '1w']

  it('chart headers carry a short source label, with the full name as its title', () => {
    render(<PriceChart priceSource="cryptocom" />)
    for (const interval of INTERVALS) {
      if (interval !== '1m') fireEvent.click(screen.getByRole('button', { name: interval, exact: true }))
      expect(screen.getAllByTestId(/^btc-price-chart-/)).toHaveLength(2)
      const header = screen.getByTestId(`header-${interval}`)
      expect(header.textContent).toContain('· CDC idx')
      expect(header.textContent).not.toContain('Crypto.com index')
      expect(header.querySelector('[title="Crypto.com index"]').textContent).toBe('· CDC idx')
    }
    expect(new Set(lastProps.instances.map(p => p.historyUrl))).toEqual(new Set(['/api/updown/candles']))
    expect(new Set(lastProps.instances.map(p => p.expectedSource))).toEqual(new Set(['cryptocom']))
    unmountRendered()
    lastProps.instances = []
    render(<PriceChart priceSource="coinbase" />)
    for (const interval of INTERVALS) {
      if (interval !== '1m') fireEvent.click(screen.getByRole('button', { name: interval, exact: true }))
      expect(screen.getAllByTestId(/^btc-price-chart-/)).toHaveLength(2)
      const header = screen.getByTestId(`header-${interval}`)
      expect(header.textContent).toContain('· CB')
      expect(header.textContent).not.toContain('CDC')
      expect(header.querySelector('[title="Coinbase"]').textContent).toBe('· CB')
    }
  })
})

describe('PriceChart indicator store slices', () => {
  it('reads dailySMA reference lines on 1d and weeklyBias on 1w from getIndicators', () => {
    const snapshot = {
      dailySMA: { sma50: 88000, sma100: 85000, sma200: 80000 },
      weeklyTrend: { weeklyBias: 'bullish' },
    }
    render(<PriceChart getIndicators={() => snapshot} />)

    fireEvent.click(screen.getByRole('button', { name: '1d', exact: true }))
    const lines1d = lastProps.instances.filter(p => p.defaultInterval === '1d').at(-1).referenceLines
    expect(lines1d.map(l => l.y)).toEqual([88000, 85000, 80000])
    expect(lines1d.map(l => l.label)).toEqual([
      expect.stringContaining('SMA50'),
      expect.stringContaining('SMA100'),
      expect.stringContaining('SMA200'),
    ])

    fireEvent.click(screen.getByRole('button', { name: '1w', exact: true }))
    const header1w = screen.getByTestId('header-1w')
    expect(header1w.textContent).toContain('1W: BULLISH')
    expect(header1w.querySelector('.text-green-400')?.textContent).toBe('BULLISH')
  })

  it('defaults dailySMA to empty and weeklyBias to NEUTRAL when getIndicators is omitted or bias is blank', () => {
    render(<PriceChart />)

    fireEvent.click(screen.getByRole('button', { name: '1d', exact: true }))
    expect(lastProps.instances.filter(p => p.defaultInterval === '1d').at(-1).referenceLines).toEqual([])

    fireEvent.click(screen.getByRole('button', { name: '1w', exact: true }))
    let header1w = screen.getByTestId('header-1w')
    expect(header1w.textContent).toContain('1W: NEUTRAL')
    expect(header1w.querySelector('.text-gray-400')?.textContent).toBe('NEUTRAL')

    unmountRendered()
    lastProps.instances = []

    const blankSnapshot = { weeklyTrend: { weeklyBias: '' } }
    render(<PriceChart getIndicators={() => blankSnapshot} />)

    fireEvent.click(screen.getByRole('button', { name: '1w', exact: true }))
    header1w = screen.getByTestId('header-1w')
    expect(header1w.textContent).toContain('1W: NEUTRAL')
    expect(header1w.querySelector('.text-gray-400')?.textContent).toBe('NEUTRAL')
  })
})
