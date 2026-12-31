import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { CartesianChart } from '../src/components/charts/primitives/CartesianChart'
import { ChartPatterns } from '../src/components/charts/primitives/ChartPatterns'
import { useChartPatternIds } from '../src/components/charts/primitives/chartPatternIds'
import HeikinAshiRenderer from '../src/components/charts/HeikinAshiRenderer'
import VolumeRenderer from '../src/components/charts/VolumeRenderer'
import AtomokuCloudRenderer from '../src/components/charts/AtomokuCloudRenderer'
import VolatilityChart from '../src/components/charts/VolatilityChart'
import RegimeTimeline from '../src/components/charts/RegimeTimeline'
import BTCPriceChart from '../src/components/charts/BTCPriceChart'
import SecondChart from '../src/components/updown/SecondChart'
import SignalBanner from '../src/components/updown/SignalBanner'
import AggressivenessControl from '../src/components/regime/AggressivenessControl'
import TpSplitDialog from '../src/components/regime/TpSplitDialog'
import { apiGet } from '../src/utils/apiClient'

const candleState = vi.hoisted(() => ({
  chartData: [],
  overlayCloses: [],
  isLoading: false,
  error: null,
  retry: vi.fn(),
  bucketMs: 60_000,
}))

const secondFeed = vi.hoisted(() => ({ current: null }))

vi.mock('../src/hooks/useCandleData', () => ({ default: () => candleState }))
vi.mock('../src/hooks/useBtcSeconds', () => ({ default: () => secondFeed.current }))
vi.mock('../src/utils/apiClient', () => ({ apiGet: vi.fn(), apiPost: vi.fn() }))

function stubBox(width = 600, height = 260) {
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(width)
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(height)
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({
    left: 0, top: 0, right: width, bottom: height, width, height, x: 0, y: 0, toJSON() {},
  })
}

beforeEach(() => {
  stubBox(600, 260)
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('ChartPatterns primitive (Requirement 1)', () => {
  function DemoPatterns({ names }) {
    const ids = useChartPatternIds()
    return (
      <svg>
        <ChartPatterns ids={ids} names={names} />
      </svg>
    )
  }

  it('scopes SVG pattern IDs uniquely across multiple chart instances via useId()', () => {
    const { container } = render(
      <>
        <DemoPatterns />
        <DemoPatterns />
      </>,
    )
    const patterns = [...container.querySelectorAll('defs pattern')]
    expect(patterns).toHaveLength(12)
    const ids = patterns.map((p) => p.getAttribute('id'))
    expect(new Set(ids).size).toBe(12)
    // Every pattern stroke/circle is >= 1.5px so hatches stay visible on 1x DPI screens.
    for (const strokeEl of container.querySelectorAll('pattern [stroke-width]')) {
      expect(Number(strokeEl.getAttribute('stroke-width'))).toBeGreaterThanOrEqual(1.5)
    }
  })
})

describe('HeikinAshiRenderer hollow vs solid candles (Requirement 2)', () => {
  it('renders bullish candles as hollow outlines (1.5px stroke) and bearish candles as solid fills', () => {
    const data = [
      { chartIndex: 0, haOpen: 100, haHigh: 115, haLow: 95, haClose: 110 },
      { chartIndex: 1, haOpen: 110, haHigh: 112, haLow: 92, haClose: 96 },
    ]
    const { container } = render(
      <CartesianChart
        data={data}
        height={240}
        xAxis={{ dataKey: 'chartIndex' }}
        yAxes={[{ domain: [90, 120] }]}
        underlay={<HeikinAshiRenderer data={data} />}
      />,
    )
    expect(container.querySelectorAll('path.candle-bodies')).toHaveLength(2)
    expect(container.querySelectorAll('path.candle-wicks')).toHaveLength(2)

    // Bullish: hollow outline
    const bullishBody = container.querySelector('path.candle-bodies[data-direction="bullish"]')
    const bullishWicks = container.querySelector('path.candle-wicks[data-direction="bullish"]')
    expect(bullishBody.getAttribute('fill')).toBe('transparent')
    expect(bullishBody.getAttribute('stroke')).toBe('#10b981')
    expect(bullishBody.getAttribute('stroke-width')).toBe('1.5')
    expect(bullishBody.getAttribute('d').match(/M[^ ]+ [^ ]+h[^ ]+v[^ ]+h[^ ]+Z/g)).toHaveLength(1)
    expect(bullishWicks.getAttribute('stroke')).toBe('#10b981')
    expect(bullishWicks.getAttribute('stroke-width')).toBe('1')

    // Bearish: solid fill
    const bearishBody = container.querySelector('path.candle-bodies[data-direction="bearish"]')
    const bearishWicks = container.querySelector('path.candle-wicks[data-direction="bearish"]')
    expect(bearishBody.getAttribute('fill')).toBe('#ef4444')
    expect(bearishBody.getAttribute('stroke')).toBe('#ef4444')
    expect(bearishBody.getAttribute('stroke-width')).toBe('1')
    expect(bearishBody.getAttribute('d').match(/M[^ ]+ [^ ]+h[^ ]+v[^ ]+h[^ ]+Z/g)).toHaveLength(1)
    expect(bearishWicks.getAttribute('stroke')).toBe('#ef4444')
    expect(bearishWicks.getAttribute('stroke-width')).toBe('1')
  })

  it('omits empty candle paths when OHLC values are missing or non-finite', () => {
    const data = [
      { chartIndex: 0, haOpen: null, haHigh: 115, haLow: 95, haClose: 110 },
      { chartIndex: 1, haOpen: 100, haHigh: Number.NaN, haLow: 95, haClose: 110 },
    ]
    const { container } = render(
      <CartesianChart
        data={data}
        height={240}
        xAxis={{ dataKey: 'chartIndex' }}
        yAxes={[{ domain: [90, 120] }]}
        underlay={<HeikinAshiRenderer data={data} />}
      />,
    )
    expect(container.querySelectorAll('path.candle-bodies, path.candle-wicks')).toHaveLength(0)
  })
})

describe('VolumeRenderer hatch pattern, divider, and SecondChart tooltip (Requirement 3)', () => {
  it('fills wide sell volume bars (>= 3px) with diagonal hatch pattern and draws a 1px divider', () => {
    const data = [
      { chartIndex: 0, buyVolume: 3, sellVolume: 2 },
      { chartIndex: 1, buyVolume: 1, sellVolume: 4 },
      { chartIndex: 2, buyVolume: 2, sellVolume: 0 },
    ]
    const { container } = render(
      <CartesianChart
        data={data}
        height={100}
        xAxis={{ dataKey: 'chartIndex', hide: true }}
        yAxes={[{ domain: [0, 6] }]}
        underlay={<VolumeRenderer data={data} />}
      />,
    )
    const pattern = container.querySelector('defs pattern')
    expect(pattern).toBeTruthy()
    const buyPaths = [...container.querySelectorAll('path.volume-buy')]
    const sellPaths = [...container.querySelectorAll('path.volume-sell')]
    const dividerPaths = [...container.querySelectorAll('path.volume-divider')]
    expect(buyPaths).toHaveLength(1)
    expect(sellPaths).toHaveLength(1)
    expect(dividerPaths).toHaveLength(1)
    expect(buyPaths[0].getAttribute('d').match(/M[^ ]+ [^ ]+h[^ ]+v[^ ]+h[^ ]+Z/g)).toHaveLength(3)
    expect(sellPaths[0].getAttribute('d').match(/M[^ ]+ [^ ]+h[^ ]+v[^ ]+h[^ ]+Z/g)).toHaveLength(2)
    expect(sellPaths[0].getAttribute('fill')).toBe(`url(#${pattern.getAttribute('id')})`)
    // Only bars with both buy and sell volume get a 1px horizontal divider
    expect(dividerPaths[0].getAttribute('d').match(/M[^ ]+ [^ ]+h[^ ]+/g)).toHaveLength(2)
    expect(dividerPaths[0].getAttribute('stroke')).toBe('#1f2937')
    expect(dividerPaths[0].getAttribute('stroke-width')).toBe('1')
  })

  it('falls back to solid red fill when bar width drops below 3px', () => {
    stubBox(180, 80)
    const data = Array.from({ length: 100 }, (_, i) => ({
      chartIndex: i, buyVolume: 1, sellVolume: 1,
    }))
    const { container } = render(
      <CartesianChart
        data={data}
        height={80}
        xAxis={{ dataKey: 'chartIndex', hide: true }}
        yAxes={[{ domain: [0, 3] }]}
        underlay={<VolumeRenderer data={data} />}
      />,
    )
    const sellBar = container.querySelector('path.volume-sell')
    const widthMatch = sellBar.getAttribute('d').match(/h([0-9.eE+-]+)/)
    expect(Number(widthMatch[1])).toBeLessThan(3)
    expect(sellBar.getAttribute('fill')).toBe('#ef4444')
  })

  it('inspects per-slot buy and sell BTC volume via keyboard on SecondChart volume plot', async () => {
    const T0 = 1_800_000_000_000
    secondFeed.current = {
      bars: [
        { t: T0 - 1000, open: 61000, high: 61010, low: 60990, close: 61005, buyVolume: 1.25, sellVolume: 0.75, trades: 2 },
        { t: T0, open: 61005, high: 61020, low: 61000, close: 61015, buyVolume: 2.5, sellVolume: 0.5, trades: 3 },
      ],
      index: [{ t: T0, value: 61010 }],
      nowMs: T0 + 200,
      ages: { coinbase: 200, index: 200 },
      error: null,
    }
    const { container } = render(<SecondChart contract={null} held={null} />)
    await act(async () => {})

    const volumeSvg = screen.getByRole('application', { name: /^BTC 1s volume chart:/ })
    fireEvent.keyDown(volumeSvg, { key: 'ArrowLeft' })
    const tooltip = volumeSvg.parentElement.querySelector('.chart-tooltip')
    expect(tooltip).toBeTruthy()
    expect(tooltip.textContent).toContain('Buy : 2.5000 BTC')
    expect(tooltip.textContent).toContain('Sell : 0.5000 BTC')
    expect(container.querySelector('.volume-divider')).toBeTruthy()
  })
})

describe('VolatilityChart dash patterns and legend (Requirement 4)', () => {
  it('gives ATR 5m a distinct 8,3 dash array and mirrors all three patterns in the legend', () => {
    const now = Date.now()
    const atrData = [
      { timestamp: now - 4 * 60_000, atr1m: 10, atr5m: 14, realizedVol: 0.5, volBaseline: 1.5 },
      { timestamp: now - 2 * 60_000, atr1m: 12, atr5m: 15, realizedVol: 0.8, volBaseline: 1.5 },
    ]
    const { container } = render(<VolatilityChart atrData={atrData} regimeData={[]} />)
    const atr1mPath = container.querySelector('path[stroke="#3b82f6"]')
    const atr5mPath = container.querySelector('path[stroke="#8b5cf6"]')
    const volPath = container.querySelector('path[stroke="#f59e0b"]')

    expect(atr1mPath.getAttribute('stroke-dasharray')).toBeNull()
    expect(atr5mPath.getAttribute('stroke-dasharray')).toBe('8,3')
    expect(volPath.getAttribute('stroke-dasharray')).toBe('4,2')

    const legendLines = [...container.querySelectorAll('g line[x1="0"][x2="16"]')]
    expect(legendLines).toHaveLength(3)
    expect(legendLines.map((l) => l.getAttribute('stroke-dasharray'))).toEqual(['none', '8,3', '4,2'])
  })
})

describe('AtomokuCloudRenderer hatch pattern and edge strokes (Requirement 5)', () => {
  it('fills bearish clouds with diagonal hatch pattern + dashed edges and bullish clouds with solid fill + solid edges', () => {
    const data = [
      { chartIndex: 0, atomokuLead1: 110, atomokuLead2: 100, atomokuConv: 108, atomokuBase: 102 },
      { chartIndex: 1, atomokuLead1: 112, atomokuLead2: 102, atomokuConv: 109, atomokuBase: 103 },
      { chartIndex: 2, atomokuLead1: 98, atomokuLead2: 106, atomokuConv: 99, atomokuBase: 105 },
      { chartIndex: 3, atomokuLead1: 95, atomokuLead2: 105, atomokuConv: 97, atomokuBase: 104 },
    ]
    const { container } = render(
      <CartesianChart
        data={data}
        height={240}
        xAxis={{ dataKey: 'chartIndex' }}
        yAxes={[{ domain: [90, 120] }]}
        underlay={<AtomokuCloudRenderer data={data} />}
      />,
    )
    const bullishPolys = [...container.querySelectorAll('polygon.cloud-bullish')]
    const bearishPolys = [...container.querySelectorAll('polygon.cloud-bearish')]
    expect(bullishPolys.length).toBeGreaterThanOrEqual(1)
    expect(bearishPolys.length).toBeGreaterThanOrEqual(1)

    for (const poly of bullishPolys) {
      expect(poly.getAttribute('fill')).toMatch(/^rgba\(/)
      expect(poly.getAttribute('stroke-dasharray')).toBeNull()
      expect(poly.getAttribute('stroke-width')).toBe('1')
    }
    for (const poly of bearishPolys) {
      expect(poly.getAttribute('fill')).toMatch(/^url\(#pat-bearishCloud/)
      expect(poly.getAttribute('stroke-dasharray')).toBe('4,2')
      expect(poly.getAttribute('stroke-width')).toBe('1')
    }
  })
})

describe('RegimeTimeline patterns, compact labels, and inline legend (Requirement 6)', () => {
  it('applies distinct SVG patterns per regime, renders H/C/T on 16-50px segments, and shows an inline legend', () => {
    stubBox(620, 60) // innerWidth = 600 -> 10px per minute over 60m window
    const now = Date.now()
    const data = [
      { timestamp: now - 60 * 60_000, mode: 'HARVEST' }, // 50m = 500px -> full HARVEST
      { timestamp: now - 10 * 60_000, mode: 'CAUTION' }, // 3m = 30px -> compact C
      { timestamp: now - 7 * 60_000, mode: 'TREND' },    // 3m = 30px -> compact T
      { timestamp: now - 4 * 60_000, mode: 'HARVEST' },  // 4m = 40px -> compact H
    ]
    const { container } = render(<RegimeTimeline data={data} />)
    const segments = [...container.querySelectorAll('rect.regime-segment')]
    expect(segments).toHaveLength(4)
    expect(segments[0].getAttribute('fill')).toMatch(/^url\(#pat-regimeHarvest-/)
    expect(segments[1].getAttribute('fill')).toMatch(/^url\(#pat-regimeCaution-/)
    expect(segments[2].getAttribute('fill')).toMatch(/^url\(#pat-regimeTrend-/)

    const svgTexts = [...container.querySelectorAll('svg[role="img"] text')].map((t) => t.textContent)
    expect(svgTexts).toContain('HARVEST')
    expect(svgTexts).toContain('C')
    expect(svgTexts).toContain('T')
    expect(svgTexts).toContain('H')

    const legend = screen.getByLabelText('Regime legend')
    expect(legend.textContent).toContain('H · HARVEST')
    expect(legend.textContent).toContain('C · CAUTION')
    expect(legend.textContent).toContain('T · TREND')
  })
})

describe('BTCPriceChart signalChange tooltip and dataAlternative (Requirement 7)', () => {
  it('announces OPEN/CLOSE signal changes on arrow-key inspection and exposes Signal column + summary count', () => {
    candleState.chartData = [
      { label: '12:00', price: 50000, open: 49980, high: 50050, low: 49950, haOpen: 49980, haHigh: 50050, haLow: 49950, haClose: 50000, signalChange: { type: 'BUY' } },
      { label: '12:05', price: 50200, open: 50000, high: 50250, low: 49990, haOpen: 50000, haHigh: 50250, haLow: 49990, haClose: 50200 },
      { label: '12:10', price: 50100, open: 50200, high: 50220, low: 50050, haOpen: 50200, haHigh: 50220, haLow: 50050, haClose: 50100, signalChange: { type: 'STRONG_SELL' } },
    ]
    const signalAnnotations = [{ timestamp: 1, type: 'BUY' }, { timestamp: 2, type: 'STRONG_SELL' }]
    const { container } = render(
      <BTCPriceChart
        exchange="coinbase"
        historyUrl="/api/updown/candles"
        defaultInterval="5m"
        signalAnnotations={signalAnnotations}
      />,
    )

    const svg = screen.getByRole('application', { name: /^BTC 5m price chart:/ })
    fireEvent.keyDown(svg, { key: 'ArrowRight' })
    expect(container.querySelector('.chart-tooltip p').textContent).toBe('12:00 · Signal: OPEN')

    fireEvent.keyDown(svg, { key: 'ArrowRight' })
    expect(container.querySelector('.chart-tooltip p').textContent).toBe('12:05')

    fireEvent.keyDown(svg, { key: 'ArrowRight' })
    expect(container.querySelector('.chart-tooltip p').textContent).toBe('12:10 · Signal: CLOSE')

    const summaryEl = document.getElementById(svg.getAttribute('aria-describedby'))
    expect(summaryEl.textContent).toContain('Signal changes: 2 (1 OPEN, 1 CLOSE).')

    const details = container.querySelector('details[data-chart-data]')
    details.open = true
    fireEvent(details, new Event('toggle'))
    const table = within(details).getByRole('table')
    expect(within(table).getAllByRole('columnheader').map((h) => h.textContent)).toContain('Signal')
    const cells = within(table).getAllByRole('cell').map((c) => c.textContent)
    expect(cells).toContain('OPEN')
    expect(cells).toContain('CLOSE')
    expect(cells).toContain('—')
  })
})

describe('SecondChart stale index cue (Requirement 8)', () => {
  it('displays a warning icon and visible stale text cue when indexStale is true', async () => {
    const T0 = 1_800_000_000_000
    secondFeed.current = {
      bars: [
        { t: T0 - 1000, open: 61000, high: 61010, low: 60990, close: 61005, buyVolume: 1, sellVolume: 1, trades: 2 },
        { t: T0, open: 61005, high: 61020, low: 61000, close: 61015, buyVolume: 1, sellVolume: 1, trades: 2 },
      ],
      index: [{ t: T0 - 20_000, value: 61000 }],
      nowMs: T0 + 200,
      ages: { coinbase: 200, index: 20_000 },
      error: null,
    }
    render(<SecondChart contract={null} held={null} />)
    await act(async () => {})
    const indexEl = screen.getByTestId('second-index')
    expect(indexEl.textContent).toContain('stale')
    expect(indexEl.querySelector('svg[aria-hidden="true"]')).toBeTruthy()
  })
})

describe('SignalBanner StatusBadge pills (Requirement 9)', () => {
  it.each([
    ['selective', 4, '4 TF · Selective', 1.8, '1.8x High'],
    ['moderate', 6, '6 TF · Moderate', 1.0, '1.0x Normal'],
    ['broad', 8, '7+ TF · Broad', 0.5, '0.5x Low'],
  ])('renders visible %s confluence and %s volatility labels inside StatusBadge', (quality, agreeing, expectedConfluence, ratio, expectedVol) => {
    render(
      <SignalBanner
        signal={null}
        indicators={{
          type: 'BUY',
          action: 'OPEN',
          score: 30,
          confidence: 0.7,
          timeframes: {},
          confluence: { agreeing, totalDirectional: 9, quality },
          volatility: { ratio },
        }}
      />,
    )
    const confluenceBadge = screen.getByText(expectedConfluence)
    const volBadge = screen.getByText(expectedVol)
    expect(confluenceBadge.tagName).toBe('SPAN')
    expect(confluenceBadge.className).toContain('border')
    expect(volBadge.tagName).toBe('SPAN')
    expect(volBadge.className).toContain('border')
  })
})

describe('AggressivenessControl Active cue, aria-current, and diff text (Requirement 10)', () => {
  const presets = {
    conservative: { kFactor: 0.8, minIntervalMs: 180000, maxIntervalMs: 7200000, entryOffsetBps: 25, entryOffsetUpBps: 13, entryOffsetDownBps: 38, orderStaleMs: 300000, cautionScale: 0.15, trendScale: 0, mergeProximityScale: 0.5 },
    moderate: { kFactor: 0.6, minIntervalMs: 120000, maxIntervalMs: 3600000, entryOffsetBps: 20, entryOffsetUpBps: 10, entryOffsetDownBps: 30, orderStaleMs: 240000, cautionScale: 0.25, trendScale: 0.1, mergeProximityScale: 0.6 },
    aggressive: { kFactor: 0.4, minIntervalMs: 60000, maxIntervalMs: 1800000, entryOffsetBps: 15, entryOffsetUpBps: 8, entryOffsetDownBps: 22, orderStaleMs: 180000, cautionScale: 0.4, trendScale: 0.2, mergeProximityScale: 0.75 },
    maximum: { kFactor: 0.25, minIntervalMs: 30000, maxIntervalMs: 900000, entryOffsetBps: 10, entryOffsetUpBps: 5, entryOffsetDownBps: 15, orderStaleMs: 120000, cautionScale: 0.6, trendScale: 0.3, mergeProximityScale: 0.9 },
  }

  it('marks the applied preset with checkmark, Active cue, and aria-current while keeping aria-pressed for preview', () => {
    render(
      <AggressivenessControl
        config={{ aggressiveness: 'moderate', ...presets.moderate }}
        exchange="coinbase"
        pairQuery=""
        presets={presets}
        onConfigUpdate={vi.fn()}
      />,
    )
    const activeBtn = screen.getByRole('button', { name: /Moderate.*Active/ })
    expect(activeBtn.getAttribute('aria-current')).toBe('true')
    expect(activeBtn.getAttribute('aria-pressed')).toBe('false')
    expect(activeBtn.querySelector('svg[aria-hidden="true"]')).toBeTruthy()

    const conservativeBtn = screen.getByRole('button', { name: 'Conservative' })
    expect(conservativeBtn.getAttribute('aria-current')).toBeNull()
    fireEvent.click(conservativeBtn)
    expect(conservativeBtn.getAttribute('aria-pressed')).toBe('true')
    expect(activeBtn.getAttribute('aria-current')).toBe('true')

    // Changed preview values show current -> preview text diff
    expect(screen.getByText('0.6 → 0.8')).toBeTruthy()
    expect(screen.getByText('20bps → 25bps')).toBeTruthy()
  })
})

describe('TpSplitDialog table headers, Target column, and divider row (Requirement 11)', () => {
  it('renders semantic column headers, New TP / Kept labels in every row, and a labeled split divider row', async () => {
    const half = (buyCount, assetQty, costBasis, tpPrice, tpPct) => ({
      buyCount, assetQty, costBasis, avgPrice: costBasis / assetQty, tier: 'satellite', tp: { tpPrice, tpPct },
    })
    apiGet.mockResolvedValue({
      ok: true,
      data: {
        success: true,
        body: { id: 'body-1', assetQty: 0.03, costBasis: 3000, avgPrice: 100000 },
        units: [
          { orderId: 'u1', price: 90000, assetQty: 0.01, costBasis: 900 },
          { orderId: 'u2', price: 100000, assetQty: 0.01, costBasis: 1000 },
          { orderId: 'u3', price: 110000, assetQty: 0.01, costBasis: 1100 },
        ],
        suggestions: { count: 1, value: 1, price: 1 },
        cuts: [
          { cut: 1, error: null, moved: half(1, 0.01, 900, 91800, 2), kept: half(2, 0.02, 2100, 107100, 2) },
          { cut: 2, error: null, moved: half(2, 0.02, 1900, 96900, 2), kept: half(1, 0.01, 1100, 112200, 2) },
        ],
      },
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

    const dialog = await screen.findByRole('dialog', { name: 'Split TP' })
    const table = await within(dialog).findByRole('table')
    expect(within(table).getAllByRole('columnheader').map((h) => h.textContent)).toEqual([
      'Price', 'Size', 'Cost', 'Target',
    ])
    expect(within(table).getAllByText('New TP')).toHaveLength(1)
    expect(within(table).getAllByText('Kept')).toHaveLength(2)
    expect(within(table).getByText(/Split line — above moves to New TP · below stays Kept/)).toBeTruthy()
  })
})
