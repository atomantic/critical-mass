import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import SecondChart from '../src/components/updown/SecondChart.jsx'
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
    expect(container.querySelectorAll('.candle')).toHaveLength(70)
  })

  it('draws true candles, not averaged ones', async () => {
    const { container } = await show({ bars: [bar(-1, 100), bar(0, 100, { open: 90, high: 110, low: 80 })], index: [] })
    const [, last] = container.querySelectorAll('.candle')
    const [upper, lower] = last.querySelectorAll('line')
    const body = last.querySelector('rect')
    const px = (el, name) => Number(el.getAttribute(name))
    const perDollar = (px(lower, 'y2') - px(upper, 'y1')) / 30
    expect(px(body, 'height') / perDollar).toBeCloseTo(10, 1)
    expect(body.getAttribute('fill')).toBe('transparent')
    expect(body.getAttribute('stroke')).toBe('#10b981')
    expect(body.getAttribute('stroke-width')).toBe('1.5')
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
    const height = (sel) => Number([...container.querySelectorAll(sel)].at(-1).getAttribute('height'))
    expect(height('.volume-buy') / height('.volume-sell')).toBeCloseTo(3, 1)
    expect([...container.querySelectorAll('.volume-buy')].at(-1).getAttribute('fill')).toBe('#10b981')
    expect([...container.querySelectorAll('.volume-sell')].at(-1).getAttribute('fill')).toBe('#ef4444')
    expect(container.querySelectorAll('.volume-buy')).toHaveLength(1)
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
    expect(container.querySelectorAll('.candle')).toHaveLength(0)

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
    expect(container.querySelectorAll('.candle')).toHaveLength(2)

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
