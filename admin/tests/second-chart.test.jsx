import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import SecondChart from '../src/components/updown/SecondChart.jsx'
import { ChartContext } from '../src/components/charts/primitives/chartContext'
import HeikinAshiRenderer from '../src/components/charts/HeikinAshiRenderer'
import VolumeRenderer from '../src/components/charts/VolumeRenderer'
import * as chartDataText from '../src/components/charts/chartDataText'
import { buildSlots, mergeByT, updateSlots } from '../src/utils/btcSeconds.mjs'

const feed = vi.hoisted(() => ({ current: null, ranges: [] }))
vi.mock('../src/hooks/useBtcSeconds', () => ({ default: (range) => { feed.ranges.push(range); return feed.current } }))
const api = vi.hoisted(() => ({ held: null, ok: true }))

const T0 = 1_800_000_000_000
const bar = (sec, close, over = {}) => ({ t: T0 + sec * 1000, open: close, high: close + 2, low: close - 2, close, buyVolume: 1, sellVolume: 1, trades: 2, ...over })
// 70 seconds ending now; the close 10s, 30s and 60s before the last is 61241, 61274 and 61191.
const closes = { 59: 61241, 39: 61274, 9: 61191, 69: 61203 }
const bars = () => Array.from({ length: 70 }, (_, i) => bar(i - 69, closes[i] ?? 61220))
const state = (over = {}) => ({ bars: bars(), index: [{ t: T0, value: 61210 }], nowMs: T0 + 400, ages: { coinbase: 400, index: 900 }, error: null, ...over })
const held = (action = 'HOLD') => ({ contract: { floor: 60607, ceiling: 62607 }, decision: { action } })

const show = async (over, props = {}) => {
  feed.current = state(over)
  const view = render(<SecondChart contract={null} held={api.ok ? api.held : undefined} {...props} />)
  await act(async () => {})
  return view
}
const button = (name) => screen.getByRole('button', { name })
const text = (id) => screen.getByTestId(id).textContent

beforeEach(() => {
  feed.ranges.length = 0
  api.held = null
  api.ok = true
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(800)
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(260)
})
afterEach(() => { vi.restoreAllMocks() })

describe('interval and range', () => {
  it('opens on 1s over 5m and disables longer ranges', async () => {
    await show()
    expect(screen.getByRole('group', { name: 'Bar' })).toBeTruthy()
    expect(screen.getByRole('group', { name: 'Window' })).toBeTruthy()
    expect(feed.ranges.at(-1)).toBe(300)
    expect(button('1s').getAttribute('aria-pressed')).toBe('true')
    expect(button('5m').disabled).toBe(false)
    expect(button('15m').disabled).toBe(true)
    expect(button('1h').disabled).toBe(true)
  })

  it('offers 15m at 5s and returns to 5m when 1s is chosen again', async () => {
    await show()
    fireEvent.click(button('5s'))
    expect(button('15m').disabled).toBe(false)
    expect(button('1h').disabled).toBe(true)
    fireEvent.click(button('15m'))
    expect(feed.ranges.at(-1)).toBe(900)
    fireEvent.click(button('1s'))
    expect(feed.ranges.at(-1)).toBe(300)
  })

  it('offers an hour at 15s', async () => {
    await show()
    fireEvent.click(button('15s'))
    fireEvent.click(button('1h'))
    expect(feed.ranges.at(-1)).toBe(3600)
  })
})

describe('freshness', () => {
  it('shows the age while live', async () => {
    await show()
    expect(text('second-freshness')).toContain('live 0.4s')
    expect(screen.getByTestId('second-freshness').className).toContain('text-green-400')
  })

  it('turns amber from 3s', async () => {
    await show({ ages: { coinbase: 4000, index: 900 } })
    expect(text('second-freshness')).not.toContain('live')
    expect(screen.getByTestId('second-freshness').className).toContain('text-amber-400')
  })

  it('is stale from 10s, with moves blanked', async () => {
    await show({ ages: { coinbase: 11_000, index: 900 } })
    expect(text('second-freshness')).toContain('stale')
    expect(screen.getByTestId('second-freshness').className).toContain('text-red-400')
    expect(text('second-moves')).toBe('10s --- 30s --- 60s ---')
  })

  it('is stale before any trade has arrived', async () => {
    await show({ bars: [], index: [], ages: { coinbase: null, index: null } })
    expect(text('second-freshness')).toContain('stale')
  })
})

describe('readouts', () => {
  it('shows signed moves', async () => {
    await show()
    expect(text('second-moves')).toBe('10s -$38 30s -$71 60s +$12')
  })

  it('labels the index as a proxy and shows the gap', async () => {
    await show()
    expect(text('second-index')).toContain('$61,210')
    expect(text('second-index')).toContain('(proxy)')
    expect(text('second-index')).toContain('gap -$7')
  })

  it('blanks the index, gap and bounds when only the index is stale', async () => {
    api.held = held()
    await show({ ages: { coinbase: 400, index: 11_000 } })
    expect(text('second-index')).toBe('Index --- (proxy) gap --- · stale')
    expect(text('second-bounds')).toBe('floor index --- / Coinbase -$596 · ceiling index --- / Coinbase +$1,404 (your contract)')
    expect(text('second-freshness')).toContain('live')
    expect(text('second-moves')).toContain('10s -$38')
  })

  it('blanks the gap and the Coinbase distances when only Coinbase is stale', async () => {
    api.held = held()
    await show({ ages: { coinbase: 11_000, index: 900 } })
    expect(text('second-index')).toBe('Index $61,210 (proxy) gap ---')
    expect(text('second-bounds')).toBe('floor index -$603 / Coinbase --- · ceiling index +$1,397 / Coinbase --- (your contract)')
  })

  it('measures the held contract from both sources', async () => {
    api.held = held()
    await show()
    expect(text('second-bounds')).toBe('floor index -$603 / Coinbase -$596 · ceiling index +$1,397 / Coinbase +$1,404 (your contract)')
  })

  it('asks to check the app after a suspected knock-out', async () => {
    api.held = held('CHECK_APP')
    await show()
    expect(text('second-bounds')).toContain('check the app')
  })

  it('falls back to a configured Up contract', async () => {
    await show({}, { contract: { direction: 'up', stop: 60210, target: 62210 } })
    expect(text('second-bounds')).toContain('floor index -$1,000')
    expect(text('second-bounds')).toContain('(configured contract)')
  })

  it('does not show the configured contract when the held one could not be read', async () => {
    api.ok = false
    await show({}, { contract: { direction: 'up', stop: 60210, target: 62210 } })
    expect(screen.queryByTestId('second-bounds')).toBeNull()
  })

  it('shows no bounds without a contract', async () => {
    await show()
    expect(screen.queryByTestId('second-bounds')).toBeNull()
  })
})

describe('chart', () => {
  it('names both the price chart and the volume chart by interval and links their data alternatives', async () => {
    const { container } = await show()
    const priceSvg = screen.getByRole('application', {
      name: 'BTC 1s price chart: use the left and right arrow keys to inspect samples and Escape to dismiss',
    })
    expect(priceSvg.getAttribute('tabindex')).toBe('0')
    expect(priceSvg.hasAttribute('aria-hidden')).toBe(false)

    const volumeSvg = screen.getByRole('application', {
      name: 'BTC 1s volume chart: use the left and right arrow keys to inspect samples and Escape to dismiss',
    })
    expect(volumeSvg).toBe(container.querySelector('.volume-buy').closest('svg'))
    expect(volumeSvg.hasAttribute('aria-hidden')).toBe(false)
    expect(volumeSvg.getAttribute('tabindex')).toBe('0')

    const priceSummary = document.getElementById(priceSvg.getAttribute('aria-describedby'))
    expect(priceSummary.textContent).toContain('300 1s slots')
    expect(priceSummary.textContent).toContain('Coinbase close')
    expect(priceSummary.hasAttribute('aria-live')).toBe(false)

    const volumeSummary = document.getElementById(volumeSvg.getAttribute('aria-describedby'))
    expect(volumeSummary.textContent).toContain('Buy volume 70.00 BTC')
    expect(volumeSummary.textContent).toContain('sell volume 70.00 BTC')
    expect(volumeSummary.hasAttribute('aria-live')).toBe(false)

    const [priceDetails, volumeDetails] = container.querySelectorAll('details[data-chart-data]')
    priceDetails.open = true
    fireEvent(priceDetails, new Event('toggle'))
    const priceTable = within(priceDetails).getByRole('table', { name: /BTC 1s price and index samples/ })
    expect(within(priceTable).getAllByRole('columnheader').map(h => h.textContent)).toEqual([
      'Time', 'Open', 'High', 'Low', 'Close', 'Index (proxy)',
    ])
    expect(within(priceDetails).getByText('Rows 1 to 100 of 300')).toBeTruthy()

    volumeDetails.open = true
    fireEvent(volumeDetails, new Event('toggle'))
    const volumeTable = within(volumeDetails).getByRole('table', { name: /BTC 1s buy and sell volume/ })
    expect(within(volumeTable).getAllByRole('columnheader').map(h => h.textContent)).toEqual([
      'Time', 'Buy volume (BTC)', 'Sell volume (BTC)', 'Total volume (BTC)',
    ])
    expect(within(volumeDetails).getByText('Rows 1 to 100 of 300')).toBeTruthy()

    fireEvent.click(button('5s'))
    expect(screen.getByRole('application', { name: /^BTC 5s price chart:/ })).toBeTruthy()
    expect(screen.getByRole('application', { name: /^BTC 5s volume chart:/ })).toBeTruthy()
  })

  it('draws a candle per traded slot and none in a gap', async () => {
    const { container } = await show()
    const bodySubPaths = [...container.querySelectorAll('path.candle-bodies')]
      .flatMap(el => el.getAttribute('d').match(/M[^ ]+ [^ ]+h[^ ]+v[^ ]+h[^ ]+Z/g) ?? [])
    expect(bodySubPaths).toHaveLength(70)
  })

  it('draws true candles, not averaged ones', async () => {
    const { container } = await show({ bars: [bar(-1, 100), bar(0, 100, { open: 90, high: 110, low: 80 })], index: [] })
    const wicks = container.querySelector('path.candle-wicks[data-direction="bullish"]')
    const bodies = container.querySelector('path.candle-bodies[data-direction="bullish"]')
    const wickSegs = [...wicks.getAttribute('d').matchAll(/M([^ ]+) ([^ ]+)V([^ ]+)M([^ ]+) ([^ ]+)V([^ ]+)/g)]
    const bodySegs = [...bodies.getAttribute('d').matchAll(/M([^ ]+) ([^ ]+)h([^ ]+)v([^ ]+)h([^ ]+)Z/g)]
    const lastWick = wickSegs.at(-1)
    const lastBody = bodySegs.at(-1)
    const yHigh = Number(lastWick[2])
    const yLow = Number(lastWick[6])
    const bodyWidth = Number(lastBody[3])
    const bodyHeight = Number(lastBody[4])
    const strokeWidth = Number(bodies.getAttribute('stroke-width'))
    const perDollar = (yLow - yHigh) / 30
    expect(bodyHeight / perDollar).toBeCloseTo(10, 1)
    expect(bodies.getAttribute('fill')).toBe('transparent')
    expect(bodies.getAttribute('stroke')).toBe('#10b981')
    expect(strokeWidth).toBeGreaterThan(0)
    expect(strokeWidth).toBeLessThanOrEqual(1.5)
    expect(bodyWidth).toBeGreaterThan(strokeWidth)
  })

  it('draws a bound only when it is inside the visible prices', async () => {
    api.held = { contract: { floor: 61210, ceiling: 63210 }, decision: { action: 'HOLD' } }
    const { container } = await show()
    expect(container.querySelectorAll('.reference-line')).toHaveLength(1)
    api.held = held()
    const far = await show()
    expect(far.container.querySelectorAll('.reference-line')).toHaveLength(0)
  })

  it('draws buying green and selling red in proportion', async () => {
    const { container } = await show({ bars: [bar(0, 100, { buyVolume: 3, sellVolume: 1 }), bar(-1, 100, { buyVolume: 0, sellVolume: 0 })] })
    const buyPath = container.querySelector('path.volume-buy')
    const sellPath = container.querySelector('path.volume-sell')
    const rectHeights = (el) => [...el.getAttribute('d').matchAll(/M[^ ]+ [^ ]+h[^ ]+v([^ ]+)h[^ ]+Z/g)].map(m => Number(m[1]))
    const buyHeights = rectHeights(buyPath)
    const sellHeights = rectHeights(sellPath)
    expect(buyHeights.at(-1) / sellHeights.at(-1)).toBeCloseTo(3, 1)
    expect(buyPath.getAttribute('fill')).toBe('#10b981')
    expect(sellPath.getAttribute('fill')).toBe('#ef4444')
    expect(buyHeights).toHaveLength(1)
    expect(container.querySelectorAll('path.volume-buy')).toHaveLength(1)
  })

  it.each([320, 800, 1600])(
    'batches 300 candles and 300 volume bars into constant SVG path counts with non-overlapping painted bounds at %ipx',
    async (width) => {
      vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(width)
      const fullBars = Array.from({ length: 300 }, (_, i) =>
        bar(i - 299, 61200 + (i % 2 === 0 ? 5 : -5), {
          open: 61200,
          high: 61210,
          low: 61190,
          buyVolume: 1.5,
          sellVolume: 0.75,
        }),
      )
      const { container } = await show({ bars: fullBars })
      expect(container.querySelectorAll('path.candle-wicks')).toHaveLength(2)
      expect(container.querySelectorAll('path.candle-bodies')).toHaveLength(2)
      expect(container.querySelectorAll('path.candle-wicks, path.candle-bodies').length).toBeLessThanOrEqual(4)
      expect(container.querySelectorAll('path.volume-buy')).toHaveLength(1)
      expect(container.querySelectorAll('path.volume-sell')).toHaveLength(1)
      expect(container.querySelectorAll('path.volume-divider')).toHaveLength(1)

      const bullishBodies = container.querySelector('path.candle-bodies[data-direction="bullish"]')
      const bearishBodies = container.querySelector('path.candle-bodies[data-direction="bearish"]')
      const bullishStroke = Number(bullishBodies.getAttribute('stroke-width'))
      const bearishStroke = Number(bearishBodies.getAttribute('stroke-width'))
      const bullishBoxes = [...bullishBodies.getAttribute('d').matchAll(/M([^ ]+) [^ ]+h([^ ]+)v[^ ]+h[^ ]+Z/g)].map(m => ({
        left: Number(m[1]),
        width: Number(m[2]),
        paintedLeft: Number(m[1]) - bullishStroke / 2,
        paintedRight: Number(m[1]) + Number(m[2]) + bullishStroke / 2,
      }))
      const bearishBoxes = [...bearishBodies.getAttribute('d').matchAll(/M([^ ]+) [^ ]+h([^ ]+)v[^ ]+h[^ ]+Z/g)].map(m => ({
        left: Number(m[1]),
        width: Number(m[2]),
        paintedLeft: Number(m[1]) - bearishStroke / 2,
        paintedRight: Number(m[1]) + Number(m[2]) + bearishStroke / 2,
      }))
      const allCandleBoxes = [...bullishBoxes, ...bearishBoxes].sort((a, b) => a.left - b.left)
      expect(allCandleBoxes).toHaveLength(300)

      // Hollow bullish interior preserved across all widths (WCAG 2.2 SC 1.4.1 / G111)
      expect(bullishStroke).toBeGreaterThan(0)
      expect(bullishBoxes[0].width).toBeGreaterThan(bullishStroke)
      if (width === 1600) {
        expect(bullishStroke).toBe(1.5)
        expect(bearishStroke).toBe(1)
      }

      // Adjacent painted candle bounds never overlap
      for (let i = 1; i < allCandleBoxes.length; i++) {
        expect(allCandleBoxes[i].paintedLeft).toBeGreaterThanOrEqual(allCandleBoxes[i - 1].paintedRight - 1e-6)
      }

      // Wick strokes are clamped to xGap and adjacent painted wick extents never overlap
      const bullishWicks = container.querySelector('path.candle-wicks[data-direction="bullish"]')
      const bearishWicks = container.querySelector('path.candle-wicks[data-direction="bearish"]')
      const bullishWickStroke = Number(bullishWicks.getAttribute('stroke-width'))
      const bearishWickStroke = Number(bearishWicks.getAttribute('stroke-width'))
      expect(bullishWickStroke).toBeGreaterThan(0)
      expect(bullishWickStroke).toBe(bearishWickStroke)
      if (width === 320) {
        expect(bullishWickStroke).toBeLessThan(1)
      } else {
        expect(bullishWickStroke).toBe(1)
      }
      const parseWicks = (el, strokeWidth) =>
        [...el.getAttribute('d').matchAll(/M([^ ]+) [^ ]+V[^ ]+M[^ ]+ [^ ]+V[^ ]+/g)].map(m => ({
          x: Number(m[1]),
          paintedLeft: Number(m[1]) - strokeWidth / 2,
          paintedRight: Number(m[1]) + strokeWidth / 2,
        }))
      const allWicks = [
        ...parseWicks(bullishWicks, bullishWickStroke),
        ...parseWicks(bearishWicks, bearishWickStroke),
      ].sort((a, b) => a.x - b.x)
      expect(allWicks).toHaveLength(300)
      for (let i = 1; i < allWicks.length; i++) {
        expect(allWicks[i].paintedLeft).toBeGreaterThanOrEqual(allWicks[i - 1].paintedRight - 1e-6)
      }

      const buyBoxes = [...container.querySelector('path.volume-buy').getAttribute('d').matchAll(/M([^ ]+) [^ ]+h([^ ]+)v[^ ]+h[^ ]+Z/g)].map(m => ({
        left: Number(m[1]),
        right: Number(m[1]) + Number(m[2]),
      }))
      expect(buyBoxes).toHaveLength(300)
      expect(container.querySelector('path.volume-sell').getAttribute('d').match(/M[^ ]+ [^ ]+h[^ ]+v[^ ]+h[^ ]+Z/g)).toHaveLength(300)
      expect(container.querySelector('path.volume-divider').getAttribute('d').match(/M[^ ]+ [^ ]+h[^ ]+/g)).toHaveLength(300)
      for (let i = 1; i < buyBoxes.length; i++) {
        expect(buyBoxes[i].left).toBeGreaterThanOrEqual(buyBoxes[i - 1].right - 1e-6)
      }
    },
  )

  it('clamps painted candle bounds to xGap on the default 800px and dense 320px 300-slot charts', async () => {
    for (const width of [800, 320]) {
      vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(width)
      const { container, unmount } = await show({
        bars: [
          bar(-10, 61205, { open: 61195, high: 61210, low: 61190 }),
          bar(-2, 61192, { open: 61208, high: 61210, low: 61190 }),
          bar(-1, 61190, { open: 61210, high: 61212, low: 61188 }),
          bar(0, 61210, { open: 61190, high: 61212, low: 61188 }),
        ],
        index: [],
      })
      const candlePaths = [...container.querySelectorAll('path.candle-wicks, path.candle-bodies')]
      expect(candlePaths.length).toBeLessThanOrEqual(4)
      const bodyPaths = candlePaths.filter(el => el.classList.contains('candle-bodies'))
      expect(bodyPaths).toHaveLength(2)

      const boxes = bodyPaths.flatMap((el) => {
        const direction = el.getAttribute('data-direction')
        const strokeWidth = Number(el.getAttribute('stroke-width'))
        const halfStroke = strokeWidth / 2
        return [...el.getAttribute('d').matchAll(/M([^ ]+) [^ ]+h([^ ]+)v[^ ]+h[^ ]+Z/g)].map(m => ({
          direction,
          strokeWidth,
          bodyWidth: Number(m[2]),
          left: Number(m[1]),
          right: Number(m[1]) + Number(m[2]),
          paintedLeft: Number(m[1]) - halfStroke,
          paintedRight: Number(m[1]) + Number(m[2]) + halfStroke,
        }))
      })
      expect(boxes).toHaveLength(4)
      const sortedByX = [...boxes].sort((a, b) => a.left - b.left)
      const prevBearish = sortedByX[2]
      const latestBullish = sortedByX[3]
      expect(prevBearish.direction).toBe('bearish')
      expect(latestBullish.direction).toBe('bullish')
      expect(latestBullish.paintedLeft).toBeGreaterThanOrEqual(prevBearish.paintedRight - 1e-6)
      expect(latestBullish.bodyWidth).toBeGreaterThan(latestBullish.strokeWidth)

      const wickPaths = candlePaths.filter(el => el.classList.contains('candle-wicks'))
      expect(wickPaths).toHaveLength(2)
      const wicks = wickPaths.flatMap((el) => {
        const direction = el.getAttribute('data-direction')
        const strokeWidth = Number(el.getAttribute('stroke-width'))
        const halfStroke = strokeWidth / 2
        return [...el.getAttribute('d').matchAll(/M([^ ]+) [^ ]+V[^ ]+M[^ ]+ [^ ]+V[^ ]+/g)].map(m => ({
          direction,
          strokeWidth,
          x: Number(m[1]),
          paintedLeft: Number(m[1]) - halfStroke,
          paintedRight: Number(m[1]) + halfStroke,
        }))
      })
      expect(wicks).toHaveLength(4)
      const sortedWicks = [...wicks].sort((a, b) => a.x - b.x)
      const prevBearishWick = sortedWicks[2]
      const latestBullishWick = sortedWicks[3]
      expect(prevBearishWick.direction).toBe('bearish')
      expect(latestBullishWick.direction).toBe('bullish')
      expect(latestBullishWick.paintedLeft).toBeGreaterThanOrEqual(prevBearishWick.paintedRight - 1e-6)
      if (width === 320) {
        expect(latestBullishWick.strokeWidth).toBeLessThan(1)
        expect(prevBearishWick.strokeWidth).toBeLessThan(1)
      } else {
        expect(latestBullishWick.strokeWidth).toBe(1)
        expect(prevBearishWick.strokeWidth).toBe(1)
      }
      unmount()
    }
  })

  it('clamps volume bars to xGap on a dense 320px mobile chart while batching into 3 paths', async () => {
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(320)
    const { container } = await show({
      bars: [
        bar(-2, 61200, { buyVolume: 1, sellVolume: 2 }),
        bar(-1, 61200, { buyVolume: 0, sellVolume: 3 }),
        bar(0, 61200, { buyVolume: 3, sellVolume: 0 }),
      ],
      index: [],
    })
    expect(container.querySelectorAll('path.volume-buy')).toHaveLength(1)
    expect(container.querySelectorAll('path.volume-sell')).toHaveLength(1)
    expect(container.querySelectorAll('path.volume-divider')).toHaveLength(1)

    const parseBoxes = (selector) =>
      [...container.querySelectorAll(selector)].flatMap(el =>
        [...el.getAttribute('d').matchAll(/M([^ ]+) [^ h]+h([0-9.eE+-]+)/g)].map(m => ({
          left: Number(m[1]),
          right: Number(m[1]) + Number(m[2]),
        })),
      )

    const buys = parseBoxes('path.volume-buy').sort((a, b) => a.left - b.left)
    const sells = parseBoxes('path.volume-sell').sort((a, b) => a.left - b.left)
    const dividers = parseBoxes('path.volume-divider').sort((a, b) => a.left - b.left)

    expect(buys).toHaveLength(2)
    expect(sells).toHaveLength(2)
    expect(dividers).toHaveLength(1)
    expect(sells[1].left).toBeGreaterThanOrEqual(dividers[0].right - 1e-6)
    expect(buys[1].left).toBeGreaterThanOrEqual(sells[1].right - 1e-6)
  })

  it('preserves chronological painter order via flushRun when irregular or non-monotonic x causes marks to overlap', () => {
    const plot = { x: 0, y: 0, width: 200, height: 100 }
    const yScale = (v) => 100 - v
    const y = () => yScale

    // Points 0 -> 1 have a wide gap (40px), so candle widths are ~28px; point 2 sits only 2px after point 1.
    const irregularX = { 0: 20, 1: 60, 2: 62 }
    const candleData = [
      { chartIndex: 0, haOpen: 20, haHigh: 80, haLow: 10, haClose: 70 },
      { chartIndex: 1, haOpen: 70, haHigh: 80, haLow: 10, haClose: 20 },
      { chartIndex: 2, haOpen: 20, haHigh: 80, haLow: 10, haClose: 70 },
    ]
    const candleView = render(
      <svg>
        <ChartContext.Provider value={{ plot, x: (k) => irregularX[k], y }}>
          <HeikinAshiRenderer data={candleData} />
        </ChartContext.Provider>
      </svg>,
    )
    const candlePaths = [...candleView.container.querySelectorAll('path.candle-wicks, path.candle-bodies')]
    const bearishBodyIndex = candlePaths.findIndex(
      el => el.classList.contains('candle-bodies') && el.getAttribute('data-direction') === 'bearish',
    )
    const lastBullishWickIndex = candlePaths.findLastIndex(
      el => el.classList.contains('candle-wicks') && el.getAttribute('data-direction') === 'bullish',
    )
    const lastBullishBodyIndex = candlePaths.findLastIndex(
      el => el.classList.contains('candle-bodies') && el.getAttribute('data-direction') === 'bullish',
    )
    expect(lastBullishWickIndex).toBeGreaterThan(bearishBodyIndex)
    expect(lastBullishBodyIndex).toBeGreaterThan(bearishBodyIndex)
    candleView.unmount()

    // Non-monotonic x on VolumeRenderer: bar 2 overlaps earlier bar 1's sell/divider marks.
    const nonMonotonicX = { 0: 20, 1: 60, 2: 58 }
    const volumeData = [
      { chartIndex: 0, buyVolume: 20, sellVolume: 20 },
      { chartIndex: 1, buyVolume: 10, sellVolume: 30 },
      { chartIndex: 2, buyVolume: 30, sellVolume: 10 },
    ]
    const volumeView = render(
      <svg>
        <ChartContext.Provider value={{ plot, x: (k) => nonMonotonicX[k], y }}>
          <VolumeRenderer data={volumeData} />
        </ChartContext.Provider>
      </svg>,
    )
    const volumePaths = [...volumeView.container.querySelectorAll('path.volume-buy, path.volume-sell, path.volume-divider')]
    const firstDividerIndex = volumePaths.findIndex(el => el.classList.contains('volume-divider'))
    const lastBuyIndex = volumePaths.findLastIndex(el => el.classList.contains('volume-buy'))
    expect(volumeView.container.querySelectorAll('path.volume-buy').length).toBeGreaterThan(1)
    expect(lastBuyIndex).toBeGreaterThan(firstDividerIndex)
    volumeView.unmount()
  })

  it('reports an error with a manual Retry button when nothing is loaded', async () => {
    const retry = vi.fn()
    await show({ bars: [], index: [], nowMs: null, ages: { coinbase: null, index: null }, error: 'gateway down', retry })
    expect(screen.getByRole('alert').textContent).toContain('gateway down')
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(retry).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('second-chart-placeholder').style.minHeight).toBe('344px')
  })

  it('shows an inline Retry button on feed error when bars are already visible', async () => {
    const retry = vi.fn()
    await show({ error: 'gateway down', retry })
    expect(screen.getByRole('alert').textContent).toContain('gateway down')
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(retry).toHaveBeenCalledTimes(1)
  })

  it('waits quietly before the first trade while reserving full plot height', async () => {
    await show({ bars: [], index: [], nowMs: T0, ages: { coinbase: null, index: null } })
    expect(screen.getByText(/waiting for trades/i)).toBeTruthy()
    expect(screen.getByTestId('second-chart-placeholder').style.minHeight).toBe('344px')
  })

  it('renders the price chart, keyboard inspection, and accessible data alternative when only index points are available', async () => {
    const { container } = await show({
      bars: [],
      index: [{ t: T0 - 1000, value: 61200 }, { t: T0, value: 61210 }],
      nowMs: T0 + 400,
      ages: { coinbase: null, index: 400 },
      error: null,
    })

    expect(text('second-index')).toBe('Index $61,210 (proxy) gap ---')
    expect(screen.queryByTestId('second-chart-placeholder')).toBeNull()
    expect(screen.queryByText(/waiting for trades/i)).toBeNull()

    const priceSvg = screen.getByRole('application', {
      name: 'BTC 1s price chart: use the left and right arrow keys to inspect samples and Escape to dismiss',
    })
    expect(priceSvg.getAttribute('tabindex')).toBe('0')
    fireEvent.focus(priceSvg)
    // ArrowLeft from unfocused selects the newest slot (T0, indexValue 61210).
    fireEvent.keyDown(priceSvg, { key: 'ArrowLeft' })
    const liveStatus = container.querySelector('[aria-live="polite"]')
    expect(liveStatus.textContent).toContain('Index (proxy)')
    expect(liveStatus.textContent).toContain('$61,210')
    fireEvent.keyDown(priceSvg, { key: 'Escape' })
    expect(liveStatus.textContent).toBe('')

    const priceSummary = document.getElementById(priceSvg.getAttribute('aria-describedby'))
    expect(priceSummary.textContent).toContain('0 with Coinbase trades')
    expect(priceSummary.textContent).toContain('Index (proxy)')
    expect(priceSummary.textContent).toContain('$61,200')
    expect(priceSummary.textContent).toContain('$61,210')

    const [priceDetails] = container.querySelectorAll('details[data-chart-data]')
    priceDetails.open = true
    fireEvent(priceDetails, new Event('toggle'))
    fireEvent.click(within(priceDetails).getByRole('button', { name: 'Next' }))
    fireEvent.click(within(priceDetails).getByRole('button', { name: 'Next' }))
    const priceTable = within(priceDetails).getByRole('table', { name: /BTC 1s price and index samples/ })
    expect(priceTable.textContent).toContain('$61,200')
    expect(priceTable.textContent).toContain('$61,210')
  })

  it('preserves the inline Retry banner and chart when feed errors occur with only index data visible', async () => {
    const retry = vi.fn()
    await show({
      bars: [],
      index: [{ t: T0 - 1000, value: 61200 }, { t: T0, value: 61210 }],
      nowMs: T0 + 400,
      ages: { coinbase: null, index: 400 },
      error: 'gateway down',
      retry,
    })

    expect(screen.queryByTestId('second-chart-placeholder')).toBeNull()
    expect(screen.getByRole('application', { name: /^BTC 1s price chart:/ })).toBeTruthy()
    expect(screen.getByRole('alert').textContent).toContain('gateway down')
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(retry).toHaveBeenCalledTimes(1)
  })

  it('transitions cleanly across error, waiting, index-only, index-only error, candles, and out-of-window states', async () => {
    const retry = vi.fn()

    // 1. Initial error with no visible data -> page RetryBanner in reserved placeholder.
    feed.current = state({ bars: [], index: [], nowMs: null, ages: { coinbase: null, index: null }, error: 'gateway down', retry })
    const { rerender, container } = render(<SecondChart contract={null} held={null} tick={0} />)
    const candleBodies = () => [...container.querySelectorAll('path.candle-bodies')]
      .flatMap(el => el.getAttribute('d').match(/M[^ ]+ [^ ]+h[^ ]+v[^ ]+h[^ ]+Z/g) ?? [])
    expect(screen.getByTestId('second-chart-placeholder').style.minHeight).toBe('344px')
    expect(screen.queryByRole('application', { name: /^BTC 1s price chart:/ })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(retry).toHaveBeenCalledTimes(1)

    // 2. Waiting state before any visible series arrives.
    feed.current = state({ bars: [], index: [], nowMs: T0, ages: { coinbase: null, index: null }, error: null, retry })
    rerender(<SecondChart contract={null} held={null} tick={1} />)
    expect(screen.getByTestId('second-chart-placeholder')).toBeTruthy()
    expect(screen.getByText(/waiting for trades/i)).toBeTruthy()

    // 3. Index-only arrives -> chart mounts without candles.
    const indexOnly = [{ t: T0 - 1000, value: 61200 }, { t: T0, value: 61210 }]
    feed.current = state({ bars: [], index: indexOnly, nowMs: T0 + 400, ages: { coinbase: null, index: 400 }, error: null, retry })
    rerender(<SecondChart contract={null} held={null} tick={2} />)
    expect(screen.queryByTestId('second-chart-placeholder')).toBeNull()
    expect(screen.getByRole('application', { name: /^BTC 1s price chart:/ })).toBeTruthy()
    expect(container.querySelectorAll('path.candle-bodies')).toHaveLength(0)
    expect(candleBodies()).toHaveLength(0)

    // 4. Feed error while index-only -> inline RetryBanner renders above the chart.
    feed.current = state({ bars: [], index: indexOnly, nowMs: T0 + 400, ages: { coinbase: null, index: 400 }, error: 'socket dropped', retry })
    rerender(<SecondChart contract={null} held={null} tick={3} />)
    expect(screen.getByRole('alert').textContent).toContain('socket dropped')
    expect(screen.getByRole('application', { name: /^BTC 1s price chart:/ })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(retry).toHaveBeenCalledTimes(2)

    // 5. Candles arrive and error clears -> alert disappears and candles render.
    feed.current = state({
      bars: [bar(-1, 61200), bar(0, 61210)],
      index: indexOnly,
      nowMs: T0 + 400,
      ages: { coinbase: 400, index: 400 },
      error: null,
      retry,
    })
    rerender(<SecondChart contract={null} held={null} tick={4} />)
    expect(screen.queryByRole('alert')).toBeNull()
    expect(candleBodies()).toHaveLength(2)

    // 6. Data outside the visible window -> falls back to reserved placeholder instead of blank plot.
    feed.current = state({
      bars: [],
      index: [{ t: T0 - 600_000, value: 60000 }],
      nowMs: T0 + 400,
      ages: { coinbase: null, index: 600_400 },
      error: null,
      retry,
    })
    rerender(<SecondChart contract={null} held={null} tick={5} />)
    expect(screen.getByTestId('second-chart-placeholder')).toBeTruthy()
    expect(screen.queryByRole('application', { name: /^BTC 1s price chart:/ })).toBeNull()
  })
})

describe('sr-only summary throttling and incremental slot performance', () => {
  afterEach(() => { vi.useRealTimers() })

  it('populates sr-only summaries immediately on first non-empty data, throttles live ticks, and refreshes on config changes', async () => {
    vi.useFakeTimers({ now: T0 })
    const summarizeSpy = vi.spyOn(chartDataText, 'summarizeSeries')

    // Start empty (no trades yet), then receive first non-empty trade 200ms later.
    feed.current = state({ bars: [], index: [], nowMs: T0, ages: { coinbase: null, index: null } })
    const { rerender, container } = render(<SecondChart contract={null} held={null} tick={0} />)
    vi.advanceTimersByTime(200)

    feed.current = state({
      bars: [bar(0, 61200, { buyVolume: 2, sellVolume: 1 })],
      index: [{ t: T0, value: 61205 }],
      nowMs: T0 + 200,
      dirty: { full: true, minT: null, maxT: null },
    })
    rerender(<SecondChart contract={null} held={null} tick={1} />)

    const priceSvg = screen.getByRole('application', { name: /^BTC 1s price chart:/ })
    const volumeSvg = screen.getByRole('application', { name: /^BTC 1s volume chart:/ })
    const priceSummary = () => document.getElementById(priceSvg.getAttribute('aria-describedby')).textContent
    const volumeSummary = () => document.getElementById(volumeSvg.getAttribute('aria-describedby')).textContent

    expect(priceSummary()).toContain('1 with Coinbase trades')
    expect(volumeSummary()).toContain('Buy volume 2.00 BTC')
    const callsAfterFirstData = summarizeSpy.mock.calls.length

    // Live updates inside the 10s throttle window skip summary recomputation, while tables stay current.
    for (let tick = 1; tick <= 8; tick++) {
      vi.advanceTimersByTime(250)
      feed.current = state({
        bars: [
          bar(0, 61200, { buyVolume: 2, sellVolume: 1 }),
          bar(1, 61250 + tick, { buyVolume: 5, sellVolume: 3 }),
        ],
        index: [{ t: T0, value: 61205 }, { t: T0 + 1000, value: 61255 }],
        nowMs: T0 + 200 + tick * 250,
        dirty: { full: false, minT: T0 + 1000, maxT: T0 + 1000 },
      })
      rerender(<SecondChart contract={null} held={null} tick={tick + 1} />)
    }
    expect(summarizeSpy.mock.calls.length).toBe(callsAfterFirstData)
    expect(volumeSummary()).toContain('Buy volume 2.00 BTC')

    // Opening the disclosure while throttled still reads the latest slots.
    const [, volumeDetails] = container.querySelectorAll('details[data-chart-data]')
    volumeDetails.open = true
    fireEvent(volumeDetails, new Event('toggle'))
    expect(within(volumeDetails).getByRole('table', { name: /BTC 1s buy and sell volume/ })).toBeTruthy()
    expect(within(volumeDetails).getByText('Rows 1 to 100 of 300')).toBeTruthy()

    // Changing contract bounds refreshes the price summary immediately even inside the throttle window.
    rerender(<SecondChart contract={null} held={held()} tick={10} />)
    expect(priceSummary()).toContain('Contract bounds: floor $60,607')
    const callsAfterBounds = summarizeSpy.mock.calls.length
    expect(callsAfterBounds).toBeGreaterThan(callsAfterFirstData)

    // Advancing past the 10s throttle refreshes both summaries on the next live tick.
    vi.advanceTimersByTime(10_000)
    feed.current = state({
      bars: [
        bar(0, 61200, { buyVolume: 2, sellVolume: 1 }),
        bar(1, 61300, { buyVolume: 5, sellVolume: 3 }),
      ],
      index: [{ t: T0, value: 61205 }, { t: T0 + 1000, value: 61305 }],
      nowMs: T0 + 12_500,
      dirty: { full: false, minT: T0 + 1000, maxT: T0 + 1000 },
    })
    rerender(<SecondChart contract={null} held={held()} tick={11} />)
    expect(summarizeSpy.mock.calls.length).toBeGreaterThan(callsAfterBounds)
    expect(volumeSummary()).toContain('Buy volume 7.00 BTC')
  })

  it('preserves full buildSlots parity and reuses unchanged slots across a 1h/15s 4 Hz workload', () => {
    const interval = 15
    const range = 3600
    const slotMs = interval * 1000
    const ticks = 240
    let bars = Array.from({ length: range }, (_, i) => bar(i - range + 1, 61000 + (i % 50)))
    let index = Array.from({ length: range }, (_, i) => ({ t: T0 + (i - range + 1) * 1000, value: 61001 + (i % 50) }))
    let prevSlotNow = Math.floor(T0 / slotMs) * slotMs
    let incremental = buildSlots({ bars, index, interval, range, nowMs: prevSlotNow })
    const slotCount = range / interval

    let nonShiftTicks = 0
    let shiftTicks = 0
    for (let k = 0; k < ticks; k++) {
      const simMs = T0 + (k + 1) * 250
      const barT = Math.floor(simMs / 1000) * 1000
      const cutoff = simMs - range * 1000
      const slotNow = Math.floor(simMs / slotMs) * slotMs
      bars = mergeByT(bars, [{ t: barT, open: 61010, high: 61020, low: 61000, close: 61015 + (k % 4), buyVolume: 0.2 * ((k % 4) + 1), sellVolume: 0.1 * ((k % 4) + 1), trades: 1 }], cutoff)
      index = mergeByT(index, [{ t: barT, value: 61012 + (k % 4) }], cutoff)

      const prev = incremental
      incremental = updateSlots(prev, {
        bars,
        index,
        interval,
        range,
        nowMs: slotNow,
        dirty: { full: false, minT: barT, maxT: barT },
      })

      if (slotNow === prevSlotNow) {
        nonShiftTicks += 1
        let reused = 0
        for (let i = 0; i < slotCount; i++) {
          if (incremental[i] === prev[i]) reused += 1
        }
        expect(reused).toBe(slotCount - 1)
      } else {
        shiftTicks += 1
        expect(incremental).toEqual(buildSlots({ bars, index, interval, range, nowMs: slotNow }))
      }
      prevSlotNow = slotNow
    }

    expect(nonShiftTicks).toBeGreaterThan(0)
    expect(shiftTicks).toBeGreaterThan(0)
    expect(incremental).toEqual(buildSlots({ bars, index, interval, range, nowMs: prevSlotNow }))
  })
})
