import { afterEach, describe, expect, it, vi } from 'vitest'
import { render } from '@testing-library/react'
import { CHART_CONTRAST } from '../src/components/charts/chartStyles'
import BTCPriceChart from '../src/components/charts/BTCPriceChart'
import RegimePriceChart from '../src/components/charts/RegimePriceChart'
import VolatilityChart from '../src/components/charts/VolatilityChart'
import RegimeTimeline from '../src/components/charts/RegimeTimeline'

const candles = vi.hoisted(() => ({ chartData: [] }))
vi.mock('../src/hooks/useCandleData', () => ({
  default: () => ({
    chartData: candles.chartData,
    isLoading: false,
    bucketMs: 60_000,
  }),
}))

function stubBox(width, height) {
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(width)
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(height)
}

function hexToRgb(color) {
  const named = { green: '#008000', red: '#ff0000', white: '#ffffff' }
  const normalized = (named[color] || color).replace('#', '')
  const hex = normalized.length === 3 ? normalized.split('').map((c) => c + c).join('') : normalized
  const n = parseInt(hex, 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}

function relativeLuminance(rgb) {
  const channel = (v) => {
    const s = v / 255
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
  }
  return 0.2126 * channel(rgb[0]) + 0.7152 * channel(rgb[1]) + 0.0722 * channel(rgb[2])
}

function contrastRatio(fg, bg) {
  const l1 = relativeLuminance(hexToRgb(fg))
  const l2 = relativeLuminance(hexToRgb(bg))
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('Dark chart WCAG 2.2 AA contrast tokens', () => {
  it('renders BTCPriceChart Atomoku strokes at >= 3:1 and SignalAnnotationRenderer CLOSE labels at >= 4.5:1 on #1f2937', () => {
    stubBox(600, 260)
    candles.chartData = [50000, 50100, 50200].map((price, i) => ({
      label: `12:0${i}`,
      price,
      haOpen: price - 20,
      haClose: price + 20,
      haHigh: price + 40,
      haLow: price - 40,
      atomokuConv: price + 10,
      atomokuBase: price - 10,
      atomokuLead1: price + 15,
      atomokuLead2: price - 15,
      atomokuLagging: price,
      signalChange: i === 2 ? { type: 'CLOSE' } : i === 0 ? { type: 'OPEN' } : undefined,
    }))

    const { container } = render(
      <BTCPriceChart
        exchange="coinbase"
        historyUrl="/api/updown/candles"
        defaultInterval="5m"
        overlays={['atomoku', 'bollinger', 'vwap']}
        signalAnnotations={[{ type: 'CLOSE' }]}
      />,
    )

    const strokes = [...container.querySelectorAll('.series path')]
      .map((p) => p.getAttribute('stroke'))
      .filter((s) => s && s !== 'transparent')
    expect(strokes.length).toBeGreaterThanOrEqual(5)
    for (const stroke of strokes) {
      expect(contrastRatio(stroke, '#1f2937')).toBeGreaterThanOrEqual(3)
    }

    const closeLabel = [...container.querySelectorAll('text')].find((t) => t.textContent === 'CLOSE')
    expect(closeLabel).toBeTruthy()
    expect(closeLabel.getAttribute('fill')).toBe(CHART_CONTRAST.bearishText)
    expect(contrastRatio(closeLabel.getAttribute('fill'), '#1f2937')).toBeGreaterThanOrEqual(4.5)
  })

  it('uses shared accessible axis and bearish trigger tokens in RegimePriceChart and VolatilityChart', () => {
    stubBox(800, 280)
    const now = Date.now()
    const priceData = [
      { timestamp: now - 30 * 60 * 1000, price: 60000 },
      { timestamp: now - 10 * 60 * 1000, price: 60400 },
      { timestamp: now, price: 60300 },
    ]
    const atrData = [
      { timestamp: now - 10 * 60 * 1000, atr1m: 120, atr5m: 200, realizedVol: 1.5, volBaseline: 1.2 },
      { timestamp: now, atr1m: 140, atr5m: 210, realizedVol: 1.7, volBaseline: 1.2 },
    ]

    const { container: priceContainer } = render(
      <RegimePriceChart priceData={priceData} regimeData={[]} anchorPrice={60200} atr={200} kFactor={0.6} />,
    )
    const priceAxes = [...priceContainer.querySelectorAll('svg[role="img"] g[text-anchor]')]
    expect(priceAxes[0].querySelector('path.domain').getAttribute('stroke')).toBe(CHART_CONTRAST.axisStroke)
    expect(priceAxes[1].querySelector('path.domain').getAttribute('stroke')).toBe(CHART_CONTRAST.axisStroke)
    const lowerTriggerLabel = [...priceContainer.querySelectorAll('text')].find((t) => t.textContent.startsWith('-0.6x ATR'))
    expect(lowerTriggerLabel).toBeTruthy()
    expect(lowerTriggerLabel.getAttribute('fill')).toBe(CHART_CONTRAST.bearishText)
    expect(contrastRatio(lowerTriggerLabel.getAttribute('fill'), '#1f2937')).toBeGreaterThanOrEqual(4.5)

    const { container: volContainer } = render(<VolatilityChart atrData={atrData} regimeData={[]} />)
    const volAxes = [...volContainer.querySelectorAll('svg[role="img"] g[text-anchor]')]
    expect(volAxes[0].querySelector('path.domain').getAttribute('stroke')).toBe(CHART_CONTRAST.axisStroke)
    expect(volAxes[1].querySelector('path.domain').getAttribute('stroke')).toBe(CHART_CONTRAST.axisStroke)
  })

  it('uses shared high-contrast segment and axis label tokens in RegimeTimeline', () => {
    stubBox(800, 60)
    const now = Date.now()
    const data = [
      { mode: 'HARVEST', timestamp: now - 55 * 60 * 1000 },
      { mode: 'CAUTION', timestamp: now - 35 * 60 * 1000 },
      { mode: 'TREND', timestamp: now - 15 * 60 * 1000 },
    ]
    const { container } = render(<RegimeTimeline data={data} />)
    const texts = [...container.querySelectorAll('svg[role="img"] text')]
    const segmentLabels = texts.filter((t) => ['HARVEST', 'CAUTION', 'TREND'].includes(t.textContent))
    expect(segmentLabels).toHaveLength(3)
    for (const label of segmentLabels) {
      expect(label.getAttribute('fill')).toBe(CHART_CONTRAST.regimeSegmentText)
    }
    const nowLabel = texts.find((t) => t.textContent === 'Now')
    expect(nowLabel.getAttribute('fill')).toBe(CHART_CONTRAST.axisText)
    expect(contrastRatio(nowLabel.getAttribute('fill'), '#1f2937')).toBeGreaterThanOrEqual(4.5)
  })
})
