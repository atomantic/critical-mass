import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { renderToStaticMarkup } from 'react-dom/server'
import { BrowserRouter } from '../src/lib/router'
import * as chartMath from '../src/lib/chart-math'
import { TooltipContent } from '../src/components/charts/primitives/Tooltip'
import { CartesianChart } from '../src/components/charts/primitives/CartesianChart'
import BTCPriceChart from '../src/components/charts/BTCPriceChart'
import ScorecardAnalysis from '../src/components/updown/ScorecardAnalysis'
import PriceChart from '../src/components/updown/PriceChart'
import { mockApi, scorecardRoute } from './fixtures/vitestApi'

vi.mock('../src/lib/chart-math', { spy: true })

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

  it('renders high-contrast text on dark tooltips with an aria-hidden series color swatch', () => {
    const { container } = render(
      <TooltipContent
        active
        label="12:00"
        payload={[
          { dataKey: 'accuracy', name: 'Accuracy', value: 55, color: '#3b82f6' },
          { dataKey: 'price', name: 'Price', value: 50000, color: 'transparent' },
        ]}
        contentStyle={{ backgroundColor: '#1f2937' }}
      />,
    )
    const items = [...container.querySelectorAll('.chart-tooltip li')]
    expect(items).toHaveLength(2)
    // Both rows render in high-contrast #f3f4f6 text instead of raw stroke color #3b82f6.
    expect(items[0].style.color).toBe('rgb(243, 244, 246)')
    expect(items[1].style.color).toBe('rgb(243, 244, 246)')
    // Colored series shows a decorative aria-hidden swatch; transparent series omits it.
    const swatch = items[0].querySelector('span[aria-hidden="true"]')
    expect(swatch).toBeTruthy()
    expect(swatch.style.backgroundColor).toBe('rgb(59, 130, 246)')
    expect(items[1].querySelector('span[aria-hidden="true"]')).toBeNull()
  })
})

describe('CartesianChart', () => {
  it('only hides static charts when explicitly marked decorative', () => {
    stubBox(400, 200)
    const data = [{ v: 1 }, { v: 2 }]
    const { container, rerender } = render(<CartesianChart data={data} height={200} />)
    const defaultImg = screen.getByRole('img', { name: 'Chart' })
    expect(defaultImg.hasAttribute('aria-hidden')).toBe(false)
    expect(defaultImg.hasAttribute('tabindex')).toBe(false)

    rerender(<CartesianChart data={data} height={200} decorative />)
    const hiddenSvg = container.querySelector('svg.cartesian-chart')
    expect(hiddenSvg.getAttribute('aria-hidden')).toBe('true')
    expect(hiddenSvg.hasAttribute('role')).toBe(false)
    expect(hiddenSvg.hasAttribute('tabindex')).toBe(false)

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

  it('steps through samples with the arrow keys, dismisses on Escape without losing focus, and clears on blur', () => {
    stubBox(400, 200)
    const data = [{ t: 'a', v: 1 }, { t: 'b', v: 2 }, { t: 'c', v: 3 }]
    const { container } = render(<CartesianChart data={data} height={200} xAxis={{ dataKey: 't' }} tooltip={{}} series={[{ dataKey: 'v' }]} />)
    const svg = screen.getByRole('application', {
      name: 'Chart: use the left and right arrow keys to inspect samples and Escape to dismiss',
    })
    expect(svg.getAttribute('tabindex')).toBe('0')
    svg.focus()
    expect(document.activeElement).toBe(svg)

    const label = () => container.querySelector('.chart-tooltip p')?.textContent
    fireEvent.keyDown(svg, { key: 'ArrowRight' })
    expect(label()).toBe('a')
    expect(container.querySelector('line.cursor')).toBeTruthy()

    // Escape dismisses tooltip and cursor line without blurring the SVG.
    fireEvent.keyDown(svg, { key: 'Escape' })
    expect(label()).toBeUndefined()
    expect(container.querySelector('line.cursor')).toBeNull()
    expect(document.activeElement).toBe(svg)

    // Subsequent arrow navigation re-activates normally.
    fireEvent.keyDown(svg, { key: 'ArrowRight' })
    expect(label()).toBe('a')
    fireEvent.keyDown(svg, { key: 'ArrowRight' })
    fireEvent.keyDown(svg, { key: 'ArrowRight' })
    fireEvent.keyDown(svg, { key: 'ArrowRight' })
    expect(label()).toBe('c')
    fireEvent.keyDown(svg, { key: 'ArrowLeft' })
    expect(label()).toBe('b')
    // The visible tooltip is not live; a separate region carries the announcement.
    const live = container.querySelector('[aria-live="polite"]')
    expect(live.querySelector('.chart-tooltip')).toBeNull()
    expect(live.textContent).toBe('b, v : 2')
    fireEvent.keyDown(svg, { key: 'Escape' })
    expect(live.textContent).toBe('')
    fireEvent.keyDown(svg, { key: 'ArrowRight' })
    expect(live.textContent).toBe('a, v : 1')
    fireEvent.blur(svg)
    expect(label()).toBeUndefined()
    expect(live.textContent).toBe('')
  })

  it('keeps the announcement fixed while new data shifts under the selected sample', () => {
    stubBox(400, 200)
    const props = {
      height: 200, xAxis: { dataKey: 't' }, series: [{ dataKey: 'v', name: 'Price' }],
      tooltip: { labelFormatter: (t) => `at ${t}`, formatter: (value) => `$${value}` },
    }
    const { container, rerender } = render(<CartesianChart {...props} data={[{ t: 'a', v: 1 }, { t: 'b', v: 2 }]} />)
    const svg = screen.getByRole('application')
    const live = container.querySelector('[aria-live="polite"]')
    fireEvent.keyDown(svg, { key: 'ArrowRight' })
    expect(live.textContent).toBe('at a, Price : $1')
    const announced = live.firstChild

    rerender(<CartesianChart {...props} data={[{ t: 'b', v: 2 }, { t: 'c', v: 3 }]} />)
    expect(container.querySelector('.chart-tooltip p').textContent).toBe('at b')
    expect(live.textContent).toBe('at a, Price : $1')
    expect(live.firstChild).toBe(announced)

    // Stepping back after the shift lands on an identical string; it is still announced anew.
    fireEvent.keyDown(svg, { key: 'ArrowRight' })
    expect(live.textContent).toBe('at c, Price : $3')
    const second = live.firstChild
    fireEvent.keyDown(svg, { key: 'ArrowRight' })
    expect(live.firstChild).not.toBe(second)
    expect(live.textContent).toBe('at c, Price : $3')
  })

  it('dismisses hover-triggered tooltips on window Escape without moving the pointer or focus', () => {
    stubBox(400, 200)
    const data = [{ t: 'a', v: 1 }, { t: 'b', v: 2 }]
    const { container } = render(
      <>
        <div data-testid="other" tabIndex={0}>Other</div>
        <CartesianChart data={data} height={200} xAxis={{ dataKey: 't' }} tooltip={{}} series={[{ dataKey: 'v' }]} />
      </>,
    )
    const other = screen.getByTestId('other')
    other.focus()

    const overlay = container.querySelector('rect.overlay')
    fireEvent.mouseMove(overlay, { clientX: 0, clientY: 10 })
    expect(container.querySelector('.chart-tooltip')).toBeTruthy()
    expect(container.querySelector('line.cursor')).toBeTruthy()
    expect(container.querySelector('.chart-tooltip').parentElement.className).toContain('pointer-events-none')
    // Hover does not announce.
    expect(container.querySelector('[aria-live="polite"]').textContent).toBe('')

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(container.querySelector('.chart-tooltip')).toBeNull()
    expect(container.querySelector('line.cursor')).toBeNull()
    expect(document.activeElement).toBe(other)

    // Moving the mouse again re-activates the hover tooltip.
    fireEvent.mouseMove(overlay, { clientX: 330, clientY: 15 })
    expect(container.querySelector('.chart-tooltip')).toBeTruthy()
    expect(tooltipRows(container)[0]).toContain('2')
  })

  it('uses accessible default axis stroke and text colors', () => {
    stubBox(400, 200)
    const data = [{ t: 'a', v: 1 }, { t: 'b', v: 2 }]
    const { container } = render(<CartesianChart data={data} height={200} xAxis={{ dataKey: 't' }} series={[{ dataKey: 'v' }]} />)
    const [xAxis, yAxis] = axes(container)
    expect(xAxis.querySelector('path.domain').getAttribute('stroke')).toBe('#9ca3af')
    expect(xAxis.querySelector('.tick text').getAttribute('fill')).toBe('#9ca3af')
    expect(yAxis.querySelector('path.domain').getAttribute('stroke')).toBe('#9ca3af')
    expect(yAxis.querySelector('.tick text').getAttribute('fill')).toBe('#9ca3af')
  })

  it('links aria-describedby to the ChartDataAlternative summary and renders its table disclosure', () => {
    stubBox(400, 200)
    const data = [{ t: '10:00', v: 10 }, { t: '10:01', v: 20 }]
    const dataAlternative = {
      summary: ['2 samples from 10:00 to 10:01.'],
      getTables: () => [{
        caption: 'Sample values',
        columns: [{ key: 't', label: 'Time' }, { key: 'v', label: 'Value' }],
        rows: data,
      }],
    }
    const { container } = render(
      <CartesianChart ariaLabel="Test metric" data={data} height={200} tooltip={{}} series={[{ dataKey: 'v' }]} dataAlternative={dataAlternative} />,
    )
    const svg = screen.getByRole('application', { name: /^Test metric:/ })
    const summaryId = svg.getAttribute('aria-describedby')
    expect(summaryId).toBeTruthy()
    const summaryEl = document.getElementById(summaryId)
    expect(summaryEl.textContent).toContain('2 samples from 10:00 to 10:01.')
    expect(summaryEl.hasAttribute('aria-live')).toBe(false)

    const details = container.querySelector('details[data-chart-data]')
    details.open = true
    fireEvent(details, new Event('toggle'))
    const table = within(details).getByRole('table', { name: 'Sample values' })
    expect(within(table).getByRole('columnheader', { name: 'Value' }).scope).toBe('col')
    expect(within(table).getByRole('rowheader', { name: '10:00' }).scope).toBe('row')
    expect(within(table).getByRole('cell', { name: '20' })).toBeTruthy()
  })

  it('moves the hover cursor without rendering the candle layer again', async () => {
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
    await waitFor(() => {
      expect(container.querySelector('line.cursor').getAttribute('x1')).not.toBe(firstX)
    })
    expect(tooltipRows(container)[0]).toContain('2')
    expect(Candles).toHaveBeenCalledTimes(initialRenders)
    expect(tickFormatter).toHaveBeenCalledTimes(initialAxisRenders)
  })

  it('coalesces mousemoves per animation frame, samples overlay rect once per processed frame, and avoids re-renders on vertical moves within a bucket', () => {
    stubBox(400, 200)
    const frames = new Map()
    let nextFrameId = 1
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      const id = nextFrameId++
      frames.set(id, cb)
      return id
    })
    const cancelSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
      frames.delete(id)
    })
    const flushFrame = () => {
      const queued = [...frames.entries()]
      frames.clear()
      act(() => {
        for (const [, cb] of queued) cb(16)
      })
    }

    const data = Array.from({ length: 10 }, (_, i) => ({ t: `t${i}`, v: (i + 1) * 10 }))
    const formatter = vi.fn((value) => `$${value}`)
    const labelFormatter = vi.fn((label) => `at ${label}`)
    const { container, rerender } = render(
      <CartesianChart
        data={data}
        height={200}
        xAxis={{ dataKey: 't' }}
        tooltip={{ formatter, labelFormatter }}
        series={[{ dataKey: 'v', name: 'Price' }]}
      />,
    )

    const overlay = container.querySelector('rect.overlay')
    let overlayTop = 5
    const rectSpy = vi.spyOn(overlay, 'getBoundingClientRect').mockImplementation(() => ({
      left: 65, top: overlayTop, right: 395, bottom: overlayTop + 160, width: 330, height: 160, x: 65, y: overlayTop, toJSON: () => {},
    }))

    // Initial hover reads getBoundingClientRect once and activates immediately.
    fireEvent.mouseMove(overlay, { clientX: 65, clientY: 25 })
    expect(rectSpy).toHaveBeenCalledTimes(1)
    expect(container.querySelector('.chart-tooltip p').textContent).toBe('at t0')
    const tooltipWrapper = container.querySelector('.chart-tooltip').parentElement
    // Bucket 0: activeX = 65 (<= 200 -> right), y = plot.y(5) + (25 - 5) = 25 (<= 100 -> down).
    expect(tooltipWrapper.style.transform).toBe('translate(75px, 35px)')

    const rendersAfterInitial = formatter.mock.calls.length
    const labelsAfterInitial = labelFormatter.mock.calls.length

    // Burst of vertical moves inside bucket 0 within one frame reads getBoundingClientRect once
    // on frame flush (not per raw mousemove) and causes zero TooltipContent re-renders.
    fireEvent.mouseMove(overlay, { clientX: 65, clientY: 50 })
    fireEvent.mouseMove(overlay, { clientX: 65, clientY: 80 })
    fireEvent.mouseMove(overlay, { clientX: 65, clientY: 145 })
    expect(rafSpy).toHaveBeenCalledTimes(1)
    expect(rectSpy).toHaveBeenCalledTimes(1)
    flushFrame()
    // y = plot.y(5) + (145 - 5) = 145 (> svgHeight / 2 = 100 -> flipped up).
    expect(tooltipWrapper.style.transform).toBe('translate(75px, calc(-100% + 135px))')
    expect(rectSpy).toHaveBeenCalledTimes(2)
    expect(formatter).toHaveBeenCalledTimes(rendersAfterInitial)
    expect(labelFormatter).toHaveBeenCalledTimes(labelsAfterInitial)

    // Live data update preserves the ref-managed vertical position (145, flipped up).
    const updatedData = data.map((row) => ({ ...row, v: row.v + 1 }))
    rerender(
      <CartesianChart
        data={updatedData}
        height={200}
        xAxis={{ dataKey: 't' }}
        tooltip={{ formatter, labelFormatter }}
        series={[{ dataKey: 'v', name: 'Price' }]}
      />,
    )
    expect(tooltipRows(container)).toEqual(['Price : $11'])
    expect(tooltipWrapper.style.transform).toBe('translate(75px, calc(-100% + 135px))')

    // Rapid horizontal burst across multiple buckets coalesces to 1 rAF, 1 rect read, and commits only the last point.
    const rendersBeforeBurst = formatter.mock.calls.length
    rafSpy.mockClear()
    for (let step = 1; step <= 9; step++) {
      fireEvent.mouseMove(overlay, { clientX: 65 + Math.round((330 * step) / 9), clientY: 30 })
    }
    expect(rafSpy).toHaveBeenCalledTimes(1)
    expect(rectSpy).toHaveBeenCalledTimes(2)
    expect(formatter).toHaveBeenCalledTimes(rendersBeforeBurst)
    flushFrame()
    expect(container.querySelector('.chart-tooltip p').textContent).toBe('at t9')
    // Bucket 9: activeX = 395 (> 200 -> flipped left), y = 30 (<= 100 -> down).
    expect(tooltipWrapper.style.transform).toBe('translate(calc(-100% + 385px), 40px)')
    expect(formatter).toHaveBeenCalledTimes(rendersBeforeBurst + 1)
    expect(rectSpy).toHaveBeenCalledTimes(3)

    // Sibling expansion / layout shift while actively hovering (without scroll or resize events)
    // is reflected on the next processed frame.
    overlayTop = 55
    fireEvent.mouseMove(overlay, { clientX: 65, clientY: 80 })
    flushFrame()
    // py = 80 - 55 = 25, y = plot.y(5) + 25 = 30 -> translate(75px, 40px).
    expect(tooltipWrapper.style.transform).toBe('translate(75px, 40px)')
    expect(rectSpy).toHaveBeenCalledTimes(4)

    // Escape dismiss followed by scroll with the pointer still inside (no mouseLeave)
    // reads the updated overlay rect on the next mouseMove instead of a stale cached top.
    overlayTop = 5
    fireEvent.mouseMove(overlay, { clientX: 65, clientY: 25 })
    flushFrame()
    expect(tooltipWrapper.style.transform).toBe('translate(75px, 35px)')
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(container.querySelector('.chart-tooltip')).toBeNull()
    overlayTop = -45
    fireEvent(window, new Event('scroll'))
    const readsBeforePostScrollMove = rectSpy.mock.calls.length
    fireEvent.mouseMove(overlay, { clientX: 65, clientY: 25 })
    // py = 25 - (-45) = 70, y = plot.y(5) + 70 = 75 -> translate(75px, 85px).
    expect(rectSpy).toHaveBeenCalledTimes(readsBeforePostScrollMove + 1)
    expect(tooltipWrapper.style.transform).toBe('translate(75px, 85px)')

    // Keyboard navigation resets vertical placement to the plot midpoint (plot.y + plot.height / 2 = 85).
    const svg = screen.getByRole('application')
    fireEvent.keyDown(svg, { key: 'ArrowRight' })
    expect(container.querySelector('.chart-tooltip p').textContent).toBe('at t1')
    expect(tooltipWrapper.style.transform).toContain('95px)')

    // mouseLeave cancels any queued rAF so stale frames cannot re-open tooltip.
    fireEvent.mouseMove(overlay, { clientX: 100, clientY: 30 })
    expect(frames.size).toBe(1)
    fireEvent.mouseLeave(overlay)
    expect(cancelSpy).toHaveBeenCalled()
    expect(frames.size).toBe(0)
    expect(container.querySelector('.chart-tooltip')).toBeNull()
    flushFrame()
    expect(container.querySelector('.chart-tooltip')).toBeNull()

    // Escape and blur also cancel queued animation frames without re-opening the tooltip.
    overlayTop = 5
    fireEvent.mouseMove(overlay, { clientX: 65, clientY: 25 })
    fireEvent.mouseMove(overlay, { clientX: 200, clientY: 40 })
    expect(frames.size).toBe(1)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(frames.size).toBe(0)
    expect(container.querySelector('.chart-tooltip')).toBeNull()
    flushFrame()
    expect(container.querySelector('.chart-tooltip')).toBeNull()

    fireEvent.mouseMove(overlay, { clientX: 65, clientY: 25 })
    fireEvent.mouseMove(overlay, { clientX: 200, clientY: 40 })
    expect(frames.size).toBe(1)
    fireEvent.blur(svg)
    expect(frames.size).toBe(0)
    expect(container.querySelector('.chart-tooltip')).toBeNull()
    flushFrame()
    expect(container.querySelector('.chart-tooltip')).toBeNull()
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

  it('skips linePath and SVG path nodes for transparent non-area series while preserving default-stroke series', () => {
    stubBox(400, 200)
    const data = [{ t: 'a', a: 10, b: 20, c: 30, d: 40 }, { t: 'b', a: 15, b: 25, c: 35, d: 45 }]
    vi.mocked(chartMath.linePath).mockClear()
    const { container, rerender } = render(
      <CartesianChart
        data={data}
        height={200}
        series={[
          { dataKey: 'a', stroke: 'transparent' },
          { dataKey: 'b', stroke: 'none' },
          { dataKey: 'c', strokeWidth: 0 },
        ]}
      />,
    )
    expect(chartMath.linePath).not.toHaveBeenCalled()
    expect(container.querySelectorAll('.series')).toHaveLength(0)
    expect(container.querySelectorAll('.series-line')).toHaveLength(0)
    expect(container.querySelectorAll('svg.cartesian-chart g.series path')).toHaveLength(0)

    // Omitting stroke falls back to DEFAULT_COLOR and still renders its path.
    rerender(
      <CartesianChart
        data={data}
        height={200}
        series={[
          { dataKey: 'a', stroke: 'transparent' },
          { dataKey: 'd' },
        ]}
      />,
    )
    expect(chartMath.linePath).toHaveBeenCalledTimes(1)
    expect(container.querySelectorAll('.series-line')).toHaveLength(1)
    const visiblePath = container.querySelector('.series-line path')
    expect(visiblePath).toBeTruthy()
    expect(visiblePath.getAttribute('stroke')).toBe('#3182bd')
  })

  it('preserves hover tooltips, keyboard announcements, active dots, y-axis domains, and legend items for transparent series', () => {
    stubBox(400, 200)
    const data = [
      { t: '10:00', close: 100, buyVolume: 200 },
      { t: '10:01', close: 150, buyVolume: 250 },
    ]
    const { container } = render(
      <CartesianChart
        data={data}
        height={200}
        xAxis={{ dataKey: 't' }}
        tooltip={{}}
        legend={{}}
        series={[
          { dataKey: 'close', name: 'Coinbase', stroke: 'transparent' },
          { dataKey: 'buyVolume', name: 'Buy', stroke: 'transparent' },
        ]}
      />,
    )

    expect(container.querySelectorAll('.series')).toHaveLength(0)

    // Y-axis domain reflects transparent series values (0..250).
    const [, yAxis] = axes(container)
    expect(tickLabels(yAxis)).toContain('250')

    // Legend includes transparent series entries.
    expect([...container.querySelectorAll('.chart-legend li')].map((li) => li.textContent)).toEqual(['Buy', 'Coinbase'])

    // Hover populates tooltip rows and active dots.
    const overlay = container.querySelector('rect.overlay')
    fireEvent.mouseMove(overlay, { clientX: 330, clientY: 20 })
    expect(container.querySelector('.chart-tooltip p').textContent).toBe('10:01')
    expect(tooltipRows(container)).toEqual(['Buy : 250', 'Coinbase : 150'])
    expect(container.querySelectorAll('circle.active-dot')).toHaveLength(2)

    // Keyboard navigation announces transparent series values.
    fireEvent.mouseLeave(overlay)
    const svg = screen.getByRole('application')
    fireEvent.keyDown(svg, { key: 'ArrowRight' })
    expect(container.querySelector('[aria-live="polite"]').textContent).toBe('10:00, Buy : 200, Coinbase : 100')
    expect(container.querySelectorAll('circle.active-dot')).toHaveLength(2)
  })

  it('renders area path without stroke path for transparent-stroke area series', () => {
    stubBox(400, 200)
    const data = [{ v: 10 }, { v: 25 }, { v: 15 }]
    vi.mocked(chartMath.linePath).mockClear()
    vi.mocked(chartMath.areaPath).mockClear()
    const { container } = render(
      <CartesianChart
        data={data}
        height={200}
        series={[{ type: 'area', dataKey: 'v', stroke: 'transparent', fill: '#10b981', fillOpacity: 0.4 }]}
      />,
    )
    expect(chartMath.areaPath).toHaveBeenCalledTimes(1)
    expect(chartMath.linePath).not.toHaveBeenCalled()
    const areaGroup = container.querySelector('.series-area')
    expect(areaGroup).toBeTruthy()
    const paths = areaGroup.querySelectorAll('path')
    expect(paths).toHaveLength(1)
    expect(paths[0].getAttribute('fill')).toBe('#10b981')
    expect(paths[0].getAttribute('stroke')).toBe('none')
    expect(paths[0].getAttribute('d')).toBeTruthy()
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
    const label = tf => `BTC ${tf} price chart: use the left and right arrow keys to inspect samples and Escape to dismiss`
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

    const candlesX = [...container.querySelectorAll('path.candle-bodies')]
      .flatMap((p) => [...p.getAttribute('d').matchAll(/M([^ ]+) /g)].map((m) => Number(m[1])))
      .sort((a, b) => a - b)
    expect(candlesX).toHaveLength(5)
    expect(candlesX.every((x, i) => !i || x > candlesX[i - 1])).toBe(true)

    // Plot is 520px wide (600 - 2×5 margin - 70 axis): index 3 sits 390px in.
    fireEvent.mouseMove(container.querySelector('rect.overlay'), { clientX: 385, clientY: 40 })
    expect(container.querySelector('.chart-tooltip p').textContent).toBe('12:00')
    expect(tooltipRows(container)).toEqual(['Price : $50,300'])
    fireEvent.mouseLeave(container.querySelector('rect.overlay'))
    expect(container.querySelector('.chart-tooltip')).toBeNull()
  })

  it('exposes a linked text summary and OHLC/overlay data table', () => {
    candles.chartData = [50000, 50250].map((price, i) => ({
      label: i === 0 ? '12:00' : '12:05',
      price,
      open: price - 10,
      high: price + 30,
      low: price - 30,
      haOpen: price - 20,
      haClose: price + 20,
      haHigh: price + 40,
      haLow: price - 40,
      vwap: price + 5,
    }))
    const { container } = render(
      <BTCPriceChart
        exchange="coinbase"
        historyUrl="/api/updown/candles"
        defaultInterval="5m"
        overlays={['vwap']}
        referenceLines={[{ y: 50200, stroke: '#10b981', label: 'Target' }]}
      />,
    )
    const svg = screen.getByRole('application', { name: /^BTC 5m price chart:/ })
    expect(svg.hasAttribute('aria-hidden')).toBe(false)
    const summaryEl = document.getElementById(svg.getAttribute('aria-describedby'))
    expect(summaryEl.textContent).toContain('2 5m candles from 12:00 to 12:05.')
    expect(summaryEl.textContent).toContain('$50,000')
    expect(summaryEl.textContent).toContain('$50,250')
    expect(summaryEl.textContent).toContain('Target ($50,200)')

    const details = container.querySelector('details[data-chart-data]')
    details.open = true
    fireEvent(details, new Event('toggle'))
    const table = within(details).getByRole('table', { name: /BTC 5m OHLC and overlay values/ })
    expect(within(table).getAllByRole('columnheader').map(h => h.textContent)).toEqual([
      'Time', 'Open', 'High', 'Low', 'Close', 'VWAP',
    ])
    expect(within(table).getByRole('rowheader', { name: '12:00' }).scope).toBe('row')
    expect(within(table).getByRole('cell', { name: '$50,005' })).toBeTruthy()
    expect(within(table).getByRole('cell', { name: '$50,250' })).toBeTruthy()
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
    expect(screen.getByRole('link', { name: 'Back to Experimental Signals' }).getAttribute('href')).toBe('/updown?tab=signals')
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
    const [accuracySvg, trendsSvg] = names.map(name => screen.getByRole('application', {
      name: `${name} chart: use the left and right arrow keys to inspect samples and Escape to dismiss`,
    }))
    const [accuracy, trends] = [accuracySvg.parentElement, trendsSvg.parentElement]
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

    // Both scorecard charts link aria-describedby to their text summaries and render accessible data tables.
    const accuracySummary = document.getElementById(accuracySvg.getAttribute('aria-describedby'))
    expect(accuracySummary.textContent).toContain('3 hourly windows')
    expect(accuracySummary.textContent).toContain('40% to 70%')
    const trendsSummary = document.getElementById(trendsSvg.getAttribute('aria-describedby'))
    expect(trendsSummary.textContent).toContain('RSI 50% to 60%')
    expect(trendsSummary.textContent).toContain('MACD 45%')

    const [accuracyDetails, trendsDetails] = container.querySelectorAll('details[data-chart-data]')
    accuracyDetails.open = true
    fireEvent(accuracyDetails, new Event('toggle'))
    const accuracyTable = within(accuracyDetails).getByRole('table', { name: /Perp directional accuracy by hour/ })
    expect(within(accuracyTable).getByRole('columnheader', { name: 'Accuracy' }).scope).toBe('col')
    expect(within(accuracyTable).getByRole('rowheader', { name: '10-18 09:00 UTC' }).scope).toBe('row')
    expect(within(accuracyTable).getByRole('cell', { name: '70%' })).toBeTruthy()

    trendsDetails.open = true
    fireEvent(trendsDetails, new Event('toggle'))
    const trendsTable = within(trendsDetails).getByRole('table', { name: /Indicator accuracy trends by hour/ })
    expect(within(trendsTable).getAllByRole('columnheader').map(h => h.textContent)).toEqual(['Hour (UTC)', 'RSI', 'MACD'])
    expect(within(trendsTable).getByRole('rowheader', { name: '10-18 10:00 UTC' }).scope).toBe('row')
    expect(within(trendsTable).getByRole('cell', { name: '60%' })).toBeTruthy()
    expect(within(trendsTable).getByRole('cell', { name: 'missing' })).toBeTruthy()
  })
})
