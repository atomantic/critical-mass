import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { renderToStaticMarkup } from 'react-dom/server'
import { BrowserRouter } from '../src/lib/router'
import { TooltipContent } from '../src/components/charts/primitives/Tooltip'
import { CartesianChart } from '../src/components/charts/primitives/CartesianChart'
import BTCPriceChart from '../src/components/charts/BTCPriceChart'
import ScorecardAnalysis from '../src/components/updown/ScorecardAnalysis'
import PriceChart from '../src/components/updown/PriceChart'
import { mockApi, scorecardRoute } from './fixtures/vitestApi'

const candles = vi.hoisted(() => ({ chartData: [] }))
vi.mock('../src/hooks/useCandleData', () => ({
  default: () => ({
    chartData: candles.chartData,
    isLoading: false,
    bucketMs: 60_000,
  }),
}))

// jsdom has no layout: give every element a fixed box (getBoundingClientRect stays at 0,0,
// so a pointer's clientX/clientY is its offset inside the hovered element). Legends report
// `legendHeight` (one 24px row unless a test wraps them).
function stubBox(width, height, legendHeight = 24) {
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(width)
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(function () {
    return this.classList?.contains('chart-legend-box') ? legendHeight : height
  })
}

const tickLabels = (axis) => [...axis.querySelectorAll('.tick text')].map((t) => t.textContent)
const axes = (container) => [...container.querySelectorAll('svg.cartesian-chart > g[text-anchor]')]
const tooltipRows = (container) => [...container.querySelectorAll('.chart-tooltip li')].map((li) => li.textContent)

afterEach(() => {
  vi.restoreAllMocks()
})

describe('TooltipContent', () => {
  const html = (props) => renderToStaticMarkup(<TooltipContent {...props} />)

  it('renders nothing while inactive or when every value is empty', () => {
    expect(html({ active: false, payload: [{ dataKey: 'price', value: 42000 }] })).toBe('')
    expect(html({ active: true, payload: [] })).toBe('')
    expect(html({ active: true, payload: [{ dataKey: 'price', value: null }] })).toBe('')
  })

  it('formats the label and each series row with the caller styles', () => {
    const out = html({
      active: true,
      label: '12:00',
      payload: [{ dataKey: 'price', name: 'price', value: 42000, color: '#f00' }, { dataKey: 'vwap', name: 'vwap', value: -1, color: '#0f0' }],
      contentStyle: { backgroundColor: '#111827' },
      labelStyle: { color: '#9ca3af' },
      formatter: (value) => (value > 0 ? [`$${value.toLocaleString()}`, 'Price'] : [null, null]),
    })
    expect(out).toMatch(/12:00/)
    expect(out).toMatch(/Price<\/span><span> : <\/span><span>\$42,000/)
    expect(out).toMatch(/#111827/)
    // A formatter returning a null value drops that row.
    expect(out).not.toMatch(/#0f0/)
  })
})

describe('CartesianChart', () => {
  it('exposes only named static charts to assistive technology', () => {
    stubBox(400, 200)
    const data = [{ v: 1 }, { v: 2 }]
    const { container, rerender } = render(<CartesianChart data={data} height={200} />)
    expect(container.querySelector('svg.cartesian-chart').getAttribute('aria-hidden')).toBe('true')

    rerender(<CartesianChart ariaLabel="Daily volume" data={data} height={200} />)
    const image = screen.getByRole('img', { name: 'Daily volume' })
    expect(image.hasAttribute('aria-hidden')).toBe(false)
    expect(image.hasAttribute('tabindex')).toBe(false)
  })

  it('breaks a line at empty samples unless connectNulls is set', () => {
    stubBox(400, 200)
    const data = [{ v: 1 }, { v: 2 }, { v: null }, { v: 3 }, { v: 4 }]
    const { container, rerender } = render(<CartesianChart data={data} height={200} series={[{ dataKey: 'v' }]} />)
    const path = () => container.querySelector('.series-line path').getAttribute('d')
    expect(path().match(/M/g)).toHaveLength(2)
    rerender(<CartesianChart data={data} height={200} series={[{ dataKey: 'v', connectNulls: true }]} />)
    expect(path().match(/M/g)).toHaveLength(1)
  })

  it('steps through samples with the arrow keys and clears on blur', () => {
    stubBox(400, 200)
    const data = [{ t: 'a', v: 1 }, { t: 'b', v: 2 }, { t: 'c', v: 3 }]
    const { container } = render(<CartesianChart data={data} height={200} xAxis={{ dataKey: 't' }} tooltip={{}} series={[{ dataKey: 'v' }]} />)
    const svg = screen.getByRole('application', { name: 'Chart: use the left and right arrow keys to inspect samples' })
    expect(svg.getAttribute('tabindex')).toBe('0')
    const label = () => container.querySelector('.chart-tooltip p')?.textContent
    fireEvent.keyDown(svg, { key: 'ArrowRight' })
    expect(label()).toBe('a')
    fireEvent.keyDown(svg, { key: 'ArrowRight' })
    fireEvent.keyDown(svg, { key: 'ArrowRight' })
    fireEvent.keyDown(svg, { key: 'ArrowRight' })
    expect(label()).toBe('c')
    fireEvent.keyDown(svg, { key: 'ArrowLeft' })
    expect(label()).toBe('b')
    expect(container.querySelector('[aria-live="polite"] .chart-tooltip')).toBeTruthy()
    fireEvent.blur(svg)
    expect(label()).toBeUndefined()
  })

  it('moves the hover cursor without rendering the candle layer again', () => {
    stubBox(400, 200)
    const Candles = vi.fn(() => <rect data-testid="candle" />)
    const tickFormatter = vi.fn(String)
    const { container } = render(<CartesianChart data={[{ v: 1 }, { v: 2 }]} height={200}
      tooltip={{}} series={[{ dataKey: 'v' }]} xAxis={{ tickFormatter }} underlay={<Candles />} />)
    const initialRenders = Candles.mock.calls.length
    const initialAxisRenders = tickFormatter.mock.calls.length
    const overlay = container.querySelector('rect.overlay')
    fireEvent.mouseMove(overlay, { clientX: 0, clientY: 10 })
    const firstX = container.querySelector('line.cursor').getAttribute('x1')
    expect(tooltipRows(container)[0]).toContain('1')
    fireEvent.mouseMove(overlay, { clientX: 330, clientY: 15 })
    expect(container.querySelector('line.cursor').getAttribute('x1')).not.toBe(firstX)
    expect(tooltipRows(container)[0]).toContain('2')
    expect(Candles).toHaveBeenCalledTimes(initialRenders)
    expect(tickFormatter).toHaveBeenCalledTimes(initialAxisRenders)
  })

  it('gives a wrapped legend its measured height', () => {
    stubBox(300, 200, 48)
    const { container } = render(<CartesianChart data={[{ v: 1 }, { v: 2 }]} height={200} legend series={[{ dataKey: 'v' }]} />)
    expect(container.querySelector('svg.cartesian-chart').getAttribute('height')).toBe('152')
  })

  it('clips series to the plot only on axes whose fixed domain the data may exceed', () => {
    stubBox(400, 200)
    const data = [{ v: 1 }, { v: 20 }, { v: 3 }]
    const { container, rerender } = render(<CartesianChart data={data} height={200} yAxes={[{ domain: [0, 10], allowDataOverflow: true }]} series={[{ dataKey: 'v' }]} />)
    const clipRef = container.querySelector('.series-line').getAttribute('clip-path')
    const rect = container.querySelector(`clipPath${clipRef.slice(4, -1)} rect`)
    // Plot: x 65..395 (60px axis + 5px margins), y 5..165 (200 - 2×5 margin - 30 axis).
    expect(['x', 'y', 'width', 'height'].map((k) => rect.getAttribute(k))).toEqual(['65', '5', '330', '160'])
    expect([...container.querySelectorAll('.tick text')].map((t) => t.textContent)).toContain('10')
    rerender(<CartesianChart data={data} height={200} yAxes={[{ domain: [0, 10] }]} series={[{ dataKey: 'v' }]} />)
    expect(container.querySelector('.series-line').getAttribute('clip-path')).toBeNull()
  })

  it('formats x-axis labels lazily on 300-point series and skips formatting when xAxis.hide is true', () => {
    stubBox(800, 240)
    const T0 = 1_800_000_000_000
    const data = Array.from({ length: 300 }, (_, i) => ({
      chartIndex: i,
      t: T0 + i * 1000,
      v: 60000 + (i % 20),
    }))
    const formatLabel = (i) => {
      const s = i % 60
      const m = Math.floor(i / 60)
      return `12:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    }

    // Reference full-series tick selection matching CartesianChart geometry:
    // width=800, margin left/right=5, yAxis width=60 => plot.x=65, plot.width=730, fontSize=12.
    const plotX = 65
    const plotWidth = 730
    const step = plotWidth / (data.length - 1)
    const expectedLabels = (interval) => {
      const labels = data.map((_, i) => formatLabel(i))
      const widths = labels.map((l) => String(l).length * 12 * 0.6)
      const centers = data.map((_, i) => Math.min(Math.max(plotX + i * step, plotX + widths[i] / 2), plotX + plotWidth - widths[i] / 2))
      const clear = (a, b) => Math.abs(centers[b] - centers[a]) >= (widths[a] + widths[b]) / 2 + 5
      if (interval === 'preserveStartEnd') {
        const kept = [0]
        for (let i = 1; i < data.length - 1; i++) {
          if (clear(kept[kept.length - 1], i) && clear(i, data.length - 1)) kept.push(i)
        }
        kept.push(data.length - 1)
        return kept.map((i) => labels[i])
      }
      const kept = [data.length - 1]
      for (let i = data.length - 2; i >= 0; i--) {
        if (clear(i, kept[kept.length - 1])) kept.push(i)
      }
      return kept.reverse().map((i) => labels[i])
    }

    for (const interval of ['preserveStartEnd', undefined]) {
      const tickFormatter = vi.fn((i) => formatLabel(i))
      const { container, unmount } = render(
        <CartesianChart
          data={data}
          height={240}
          xAxis={{ dataKey: 'chartIndex', tickFormatter, interval }}
          series={[{ dataKey: 'v' }]}
        />,
      )
      const [xAxis] = axes(container)
      expect(tickLabels(xAxis)).toEqual(expectedLabels(interval))
      expect(tickFormatter.mock.calls.length).toBeLessThan(30)
      unmount()
    }

    const hiddenFormatter = vi.fn((i) => formatLabel(i))
    render(
      <CartesianChart
        data={data}
        height={60}
        xAxis={{ dataKey: 'chartIndex', tickFormatter: hiddenFormatter, hide: true }}
        series={[{ dataKey: 'v' }]}
      />,
    )
    expect(hiddenFormatter).not.toHaveBeenCalled()
  })
})

describe('BTCPriceChart', () => {
  beforeEach(() => {
    stubBox(600, 260)
    // Every bucket shares one time label: positions must still come from the unique chartIndex.
    candles.chartData = [50000, 50100, 50200, 50300, 50400].map((price, i) => ({
      label: '12:00', price, haOpen: price - 20, haClose: price + 20, haHigh: price + 40, haLow: price - 40,
    }))
  })

  it('names the price chart using its interval', () => {
    const { rerender } = render(<BTCPriceChart exchange="coinbase" historyUrl="/api/updown/candles" defaultInterval="1h" />)
    expect(screen.getByRole('application', { name: /^BTC 1h price chart:/ })).toBeTruthy()
    rerender(<BTCPriceChart exchange="coinbase" historyUrl="/api/updown/candles" defaultInterval="1m" />)
    expect(screen.getByRole('application', { name: /^BTC 1m price chart:/ })).toBeTruthy()
  })

  it('exposes a distinct accessible name for each UpDown timeframe chart', () => {
    render(<PriceChart />)
    const names = () => screen.getAllByRole('application').map(chart => chart.getAttribute('aria-label'))
    const label = tf => `BTC ${tf} price chart: use the left and right arrow keys to inspect samples`
    expect(names()).toEqual(['1m', '5m'].map(label))
    fireEvent.click(screen.getByRole('button', { name: '1w' }))
    expect(names()).toEqual(['1m', '1W'].map(label))
  })

  it('renders price ticks, a positioned reference line and a hovered-index tooltip', () => {
    const { container } = render(
      <BTCPriceChart
        exchange="coinbase" historyUrl="/api/updown/candles"
        defaultInterval="1m"
        referenceLines={[{ y: 50200, stroke: '#10b981', label: 'Target $50,200' }]}
      />,
    )
    const [xAxis, yAxis] = axes(container)
    // Candle highs/lows widen the core range: [49960, 50440] padded 5% → [49936, 50464].
    expect(tickLabels(yAxis)).toEqual(['$50,000', '$50,100', '$50,200', '$50,300', '$50,400'])
    expect(tickLabels(xAxis)).toEqual(['12:00', '12:00', '12:00', '12:00', '12:00'])

    // Plot spans y 5..230 (260 - 5 top - 30 axis); 50200 sits at (50464-50200)/528 of it.
    const rule = container.querySelector('.reference-line line')
    expect(Number(rule.getAttribute('y1'))).toBeCloseTo(5 + 225 * (264 / 528), 6)
    expect(within(container.querySelector('.reference-line')).getByText('Target $50,200')).toBeTruthy()

    const candlesX = [...container.querySelectorAll('rect[stroke]')].map((r) => Number(r.getAttribute('x')))
    expect(candlesX).toHaveLength(5)
    expect(candlesX.every((x, i) => !i || x > candlesX[i - 1])).toBe(true)

    // Plot is 520px wide (600 - 2×5 margin - 70 axis): index 3 sits 390px in.
    fireEvent.mouseMove(container.querySelector('rect.overlay'), { clientX: 385, clientY: 40 })
    expect(container.querySelector('.chart-tooltip p').textContent).toBe('12:00')
    expect(tooltipRows(container)).toEqual(['Price : $50,300'])
    fireEvent.mouseLeave(container.querySelector('rect.overlay'))
    expect(container.querySelector('.chart-tooltip')).toBeNull()
  })
})

describe('ScorecardAnalysis charts', () => {
  it('names the heatmap table and exposes its headers and sample counts', async () => {
    const analysis = {
      summary: { predictions: 10, outcomes: 4 },
      catalog: { indicators: [{ key: 'rsi', label: 'RSI' }], timeframes: ['1m', '5m', '15m'] },
      heatmap: { rsi: {
        '1m': { correct: 2, total: 3, accuracy: 66.7 },
        '5m': { correct: 0, total: 2, accuracy: 0 },
        '15m': { correct: 0, total: 0, accuracy: null },
      } },
    }
    mockApi([scorecardRoute(7), scorecardRoute(3)], async () => Response.json(analysis))
    render(<BrowserRouter><ScorecardAnalysis /></BrowserRouter>)

    expect(screen.getAllByRole('heading', { level: 1 }).map(el => el.textContent)).toEqual(['Scorecard Analysis'])
    expect(screen.getByRole('link', { name: 'Back to UpDown dashboard' }).getAttribute('href')).toBe('/updown')
    const ranges = within(screen.getByRole('group', { name: 'Analysis date range' }))
    expect(ranges.getByRole('button', { pressed: true }).textContent).toBe('7d')
    fireEvent.click(ranges.getByRole('button', { name: '3d', pressed: false }))
    expect(ranges.getByRole('button', { pressed: true }).textContent).toBe('3d')

    const heatmap = within(await screen.findByRole('table', { name: 'Indicator × Timeframe Accuracy' }))
    expect(screen.getByRole('heading', { level: 2, name: 'Indicator × Timeframe Accuracy' })).toBeTruthy()
    const headers = heatmap.getAllByRole('columnheader')
    expect(headers.map(header => header.textContent)).toEqual(['Indicator', '1m', '5m', '15m'])
    expect(headers.map(header => header.scope)).toEqual(['col', 'col', 'col', 'col'])
    expect(heatmap.getByRole('rowheader', { name: 'RSI' }).scope).toBe('row')
    expect(heatmap.getByRole('cell', { name: /^67%\s*\(2 of 3\)$/ }).className).toContain('bg-green-900/60')
    expect(heatmap.getByRole('cell', { name: /^0%\s*\(0 of 2\)$/ }).className).toContain('bg-red-900/50')
    expect(heatmap.getByRole('cell', { name: 'No data' }).className).toContain('bg-gray-700/50')
  })

  it('draws accuracy ticks, the 50% coin-flip line and hovered tooltips', async () => {
    stubBox(600, 192)
    const analysis = {
      summary: { predictions: 10, outcomes: 4, perpDirectionalOutcomes: 3, perpDirectionalAccuracy: 55 },
      catalog: { indicators: [{ key: 'rsi', label: 'RSI' }, { key: 'macd', label: 'MACD' }], timeframes: ['1m'] },
      perpAccuracyOverTime: [
        { hour: '2026-10-18T09', accuracy: 40 },
        { hour: '2026-10-18T10', accuracy: 55 },
        { hour: '2026-10-18T11', accuracy: 70 },
      ],
      indicatorAccuracyOverTime: [
        { hour: '2026-10-18T09', rsi: 50, macd: 45 },
        { hour: '2026-10-18T10', rsi: 60, macd: null },
      ],
      failurePatterns: [],
    }
    mockApi([scorecardRoute(7)], async () => Response.json(analysis))
    const { container } = render(<BrowserRouter><ScorecardAnalysis /></BrowserRouter>)
    await screen.findByText('Perp Directional Accuracy Over Time')
    expect(screen.queryByText('3 scored windows')).not.toBeNull()
    await waitFor(() => expect(container.querySelectorAll('svg.cartesian-chart')).toHaveLength(2))

    const names = ['Perp Directional Accuracy Over Time', 'Indicator Accuracy Trends']
    const [accuracy, trends] = names.map(name => screen.getByRole('application', {
      name: `${name} chart: use the left and right arrow keys to inspect samples`,
    }).parentElement)
    const [xAxis, yAxis] = axes(accuracy)
    expect(tickLabels(xAxis)).toEqual(['10-18 09:00 UTC', '10-18 10:00 UTC', '10-18 11:00 UTC'])
    expect(tickLabels(yAxis)).toEqual(['0', '20', '40', '60', '80', '100'])
    // Plot spans y 5..157 (192 - 2×5 margin - 30 axis): 50% is its midpoint.
    expect(Number(accuracy.querySelector('.reference-line line').getAttribute('y1'))).toBe(81)

    fireEvent.mouseMove(accuracy.querySelector('rect.overlay'), { clientX: 240, clientY: 20 })
    expect(accuracy.querySelector('.chart-tooltip p').textContent).toBe('10-18 10:00 UTC')
    expect(tooltipRows(accuracy)).toEqual(['Accuracy : 55%'])

    expect([...trends.parentElement.querySelectorAll('.chart-legend li')].map((li) => li.textContent)).toEqual(['MACD', 'RSI'])
    fireEvent.mouseMove(trends.querySelector('rect.overlay'), { clientX: 470, clientY: 20 })
    expect(tooltipRows(trends)).toEqual(['RSI : 60%'])
  })
})
