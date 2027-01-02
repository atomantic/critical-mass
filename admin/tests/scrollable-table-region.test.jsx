import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import ScrollableTableRegion from '../src/components/ui/ScrollableTableRegion'
import ScorecardAnalysis from '../src/components/updown/ScorecardAnalysis'
import TradeHistory from '../src/components/updown/TradeHistory'
import SignalPanel from '../src/components/updown/SignalPanel'
import UpDipPanel from '../src/components/updown/UpDipPanel'
import FillRecalculation from '../src/components/regime/FillRecalculation'
import TpSplitDialog from '../src/components/regime/TpSplitDialog'
import FilledOrdersSection from '../src/components/regime/FilledOrdersSection'
import OpenOrdersTable from '../src/components/regime/OpenOrdersTable'
import PairMatch from '../src/components/manual-trades/PairMatch'
import TrackedTradesTable from '../src/components/manual-trades/TrackedTradesTable'
import { BrowserRouter } from '../src/lib/router'
import { renderWithToasts } from './renderWithToasts'
import { mockApi } from './fixtures/vitestApi'

function setBoxMetrics(el, { clientWidth = 0, scrollWidth = 0, clientHeight = 0, scrollHeight = 0 }) {
  Object.defineProperty(el, 'clientWidth', { configurable: true, value: clientWidth })
  Object.defineProperty(el, 'scrollWidth', { configurable: true, value: scrollWidth })
  Object.defineProperty(el, 'clientHeight', { configurable: true, value: clientHeight })
  Object.defineProperty(el, 'scrollHeight', { configurable: true, value: scrollHeight })
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('ScrollableTableRegion', () => {
  it('renders a focusable named region with a positioned scroll wrapper and focus-visible outline', () => {
    render(
      <ScrollableTableRegion aria-label="Sample data table" className="max-h-96">
        <table><tbody><tr><td>Cell</td></tr></tbody></table>
      </ScrollableTableRegion>
    )
    const region = screen.getByRole('region', { name: 'Sample data table' })
    expect(region.tabIndex).toBe(0)
    expect(region.classList.contains('overflow-x-auto')).toBe(true)
    expect(region.classList.contains('relative')).toBe(true)
    expect(region.className).toContain('focus-visible:outline-2')
    expect(region.className).toContain('max-h-96')
    expect(region.querySelector('table')).toBeTruthy()
  })

  it('supports aria-labelledby and scrolls horizontally on ArrowLeft/ArrowRight', () => {
    render(
      <>
        <h2 id="table-heading">Metrics Table</h2>
        <ScrollableTableRegion aria-labelledby="table-heading">
          <table><tbody><tr><td>Value</td></tr></tbody></table>
        </ScrollableTableRegion>
      </>
    )
    const region = screen.getByRole('region', { name: 'Metrics Table' })
    region.scrollLeft = 80

    expect(fireEvent.keyDown(region, { key: 'ArrowRight' })).toBe(false)
    expect(region.scrollLeft).toBe(120)

    expect(fireEvent.keyDown(region, { key: 'ArrowLeft' })).toBe(false)
    expect(region.scrollLeft).toBe(80)

    // Non-arrow keys and modifier combos are left untouched.
    expect(fireEvent.keyDown(region, { key: 'Tab' })).toBe(true)
    expect(fireEvent.keyDown(region, { key: 'ArrowRight', altKey: true })).toBe(true)
    expect(fireEvent.keyDown(region, { key: 'ArrowLeft', ctrlKey: true })).toBe(true)
    expect(fireEvent.keyDown(region, { key: 'ArrowRight', metaKey: true })).toBe(true)
    expect(region.scrollLeft).toBe(80)
  })

  it('ignores arrow keys when focus is inside an interactive child control', () => {
    render(
      <ScrollableTableRegion aria-label="Interactive table">
        <table>
          <tbody>
            <tr>
              <td>
                <button type="button">Edit</button>
                <input aria-label="Amount" defaultValue="100" />
              </td>
            </tr>
          </tbody>
        </table>
      </ScrollableTableRegion>
    )
    const region = screen.getByRole('region', { name: 'Interactive table' })
    region.scrollLeft = 60

    const button = screen.getByRole('button', { name: 'Edit' })
    expect(fireEvent.keyDown(button, { key: 'ArrowRight' })).toBe(true)
    expect(region.scrollLeft).toBe(60)

    const input = screen.getByLabelText('Amount')
    expect(fireEvent.keyDown(input, { key: 'ArrowLeft' })).toBe(true)
    expect(region.scrollLeft).toBe(60)
  })

  it('respects a custom onKeyDown handler that prevents default', () => {
    const onKeyDown = vi.fn((e) => e.preventDefault())
    render(
      <ScrollableTableRegion aria-label="Custom keydown table" onKeyDown={onKeyDown}>
        <table><tbody><tr><td>Cell</td></tr></tbody></table>
      </ScrollableTableRegion>
    )
    const region = screen.getByRole('region', { name: 'Custom keydown table' })
    region.scrollLeft = 20
    fireEvent.keyDown(region, { key: 'ArrowRight' })
    expect(onKeyDown).toHaveBeenCalledOnce()
    expect(region.scrollLeft).toBe(20)
  })
})

describe('UpDown tables adopt ScrollableTableRegion', () => {
  it('wraps ScorecardAnalysis heatmap and Failure Patterns tables in named focusable regions', async () => {
    const to = new Date()
    const from = new Date(to.getTime() - 7 * 86400000)
    const params = new URLSearchParams({
      from: from.toISOString().slice(0, 10),
      to: to.toISOString().slice(0, 10),
    })
    mockApi({
      [`GET /api/updown/scorecard-analysis?${params}`]: {
        summary: {
          perpRealizedPnl: 120,
          perpRounds: 4,
          perpWinRate: 75,
          perpDirectionalAccuracy: 62,
          perpDirectionalOutcomes: 40,
          predictions: 50,
          bestIndicator: 'rsi',
          bestIndicatorSamples: 25,
        },
        perpAnalysis: { wins: 3, losses: 1 },
        heatmap: {
          rsi: { '15m': { accuracy: 65, correct: 13, total: 20 } },
        },
        failurePatterns: [
          { indicators: ['rsi', 'macd'], failureRate: 60, failures: 6, total: 10 },
        ],
      },
    })

    render(<BrowserRouter><ScorecardAnalysis /></BrowserRouter>)

    const heatmapRegion = await screen.findByRole('region', { name: 'Indicator × Timeframe Accuracy' })
    const failureRegion = screen.getByRole('region', { name: 'Failure Patterns' })

    for (const region of [heatmapRegion, failureRegion]) {
      expect(region.tabIndex).toBe(0)
      expect(region.className).toContain('overflow-x-auto')
      expect(region.querySelector('table')).toBeTruthy()
      region.scrollLeft = 50
      expect(fireEvent.keyDown(region, { key: 'ArrowRight' })).toBe(false)
      expect(region.scrollLeft).toBe(90)
      expect(fireEvent.keyDown(region, { key: 'ArrowLeft' })).toBe(false)
      expect(region.scrollLeft).toBe(50)
    }
  })

  it('wraps TradeHistory table in a named focusable region with max-h-96 and leaves row buttons untouched', async () => {
    mockApi({
      'GET /api/updown/trades?order=desc&limit=50&offset=0': {
        success: true,
        items: [{ id: 1, date: '2026-09-09', cost: 500, returnAmount: 650, pnl: 150, direction: 'up' }],
        total: 1,
        summary: { count: 1, wins: 1, losses: 0, totalCost: 500, totalReturn: 650, totalPnl: 150 },
      },
    })

    renderWithToasts(<TradeHistory />)

    const region = await screen.findByRole('region', { name: 'Trade History' })
    expect(region.tabIndex).toBe(0)
    expect(region.className).toContain('overflow-x-auto')
    expect(region.className).toContain('overflow-y-auto')
    expect(region.className).toContain('max-h-96')
    expect(region.querySelector('table')).toBeTruthy()

    region.scrollLeft = 40
    expect(fireEvent.keyDown(region, { key: 'ArrowRight' })).toBe(false)
    expect(region.scrollLeft).toBe(80)

    const editButton = screen.getByRole('button', { name: /Edit trade from/ })
    expect(fireEvent.keyDown(editButton, { key: 'ArrowLeft' })).toBe(true)
    expect(region.scrollLeft).toBe(80)
  })
})

describe('ScrollableTableRegion two-axis keyboard scrolling and overflow detection', () => {
  it('supports vertical scrolling with ArrowUp, ArrowDown, PageUp, PageDown, Home, and End when overflow="y"', () => {
    render(
      <ScrollableTableRegion overflow="y" aria-label="History log" className="max-h-48">
        <div>Row 1</div>
      </ScrollableTableRegion>
    )
    const region = screen.getByRole('region', { name: 'History log' })
    expect(region.className).toContain('overflow-y-auto')
    expect(region.className).not.toContain('overflow-x-auto')

    setBoxMetrics(region, { clientWidth: 300, scrollWidth: 300, clientHeight: 200, scrollHeight: 800 })
    region.scrollTop = 100

    expect(fireEvent.keyDown(region, { key: 'ArrowDown' })).toBe(false)
    expect(region.scrollTop).toBe(140)

    expect(fireEvent.keyDown(region, { key: 'ArrowUp' })).toBe(false)
    expect(region.scrollTop).toBe(100)

    // 90% of clientHeight (200) = 180
    expect(fireEvent.keyDown(region, { key: 'PageDown' })).toBe(false)
    expect(region.scrollTop).toBe(280)

    expect(fireEvent.keyDown(region, { key: 'PageUp' })).toBe(false)
    expect(region.scrollTop).toBe(100)

    expect(fireEvent.keyDown(region, { key: 'End' })).toBe(false)
    expect(region.scrollTop).toBe(600)

    expect(fireEvent.keyDown(region, { key: 'Home' })).toBe(false)
    expect(region.scrollTop).toBe(0)

    // Horizontal keys are ignored when overflow="y"
    region.scrollLeft = 20
    expect(fireEvent.keyDown(region, { key: 'ArrowRight' })).toBe(true)
    expect(region.scrollLeft).toBe(20)
  })

  it('supports both horizontal and vertical scrolling when overflow="both" and leaves interactive child controls untouched', () => {
    render(
      <ScrollableTableRegion overflow="both" aria-label="Two-axis table" className="max-h-48">
        <table>
          <tbody>
            <tr>
              <td>
                <select aria-label="Filter">
                  <option value="a">A</option>
                  <option value="b">B</option>
                </select>
                <input aria-label="Price" defaultValue="100" />
              </td>
            </tr>
          </tbody>
        </table>
      </ScrollableTableRegion>
    )
    const region = screen.getByRole('region', { name: 'Two-axis table' })
    expect(region.className).toContain('overflow-x-auto')
    expect(region.className).toContain('overflow-y-auto')

    setBoxMetrics(region, { clientWidth: 300, scrollWidth: 700, clientHeight: 200, scrollHeight: 600 })
    region.scrollLeft = 50
    region.scrollTop = 50

    expect(fireEvent.keyDown(region, { key: 'ArrowRight' })).toBe(false)
    expect(region.scrollLeft).toBe(90)
    expect(fireEvent.keyDown(region, { key: 'ArrowDown' })).toBe(false)
    expect(region.scrollTop).toBe(90)

    // Child interactive controls keep native arrow/page/home/end behavior.
    const select = screen.getByLabelText('Filter')
    expect(fireEvent.keyDown(select, { key: 'ArrowDown' })).toBe(true)
    expect(fireEvent.keyDown(select, { key: 'PageDown' })).toBe(true)
    expect(region.scrollTop).toBe(90)

    const input = screen.getByLabelText('Price')
    expect(fireEvent.keyDown(input, { key: 'Home' })).toBe(true)
    expect(fireEvent.keyDown(input, { key: 'ArrowLeft' })).toBe(true)
    expect(region.scrollLeft).toBe(90)
    expect(region.scrollTop).toBe(90)
  })

  it('toggles tabIndex and role="region" via ResizeObserver only when content overflows, preserving focus until blur', () => {
    let resizeCallback = null
    const observe = vi.fn()
    const disconnect = vi.fn()
    vi.stubGlobal('ResizeObserver', class MockResizeObserver {
      constructor(cb) {
        resizeCallback = cb
      }
      observe(...args) { observe(...args) }
      disconnect() { disconnect() }
    })

    const { container, unmount } = render(
      <ScrollableTableRegion aria-label="Responsive table">
        <table><tbody><tr><td>Cell</td></tr></tbody></table>
      </ScrollableTableRegion>
    )
    const wrapper = container.firstElementChild
    expect(observe).toHaveBeenCalled()

    // No overflow: wide viewport fits table -> omit tabIndex and role="region"
    setBoxMetrics(wrapper, { clientWidth: 800, scrollWidth: 800, clientHeight: 200, scrollHeight: 200 })
    act(() => { resizeCallback([]) })
    expect(wrapper.getAttribute('tabindex')).toBeNull()
    expect(wrapper.getAttribute('role')).toBeNull()

    // Narrow viewport -> horizontal overflow -> add tabIndex={0} and role="region"
    setBoxMetrics(wrapper, { clientWidth: 400, scrollWidth: 800, clientHeight: 200, scrollHeight: 200 })
    act(() => { resizeCallback([]) })
    expect(wrapper.getAttribute('tabindex')).toBe('0')
    expect(wrapper.getAttribute('role')).toBe('region')
    expect(screen.getByRole('region', { name: 'Responsive table' })).toBe(wrapper)

    // Focus the region and widen viewport again -> preserve focus while focused
    wrapper.focus()
    expect(document.activeElement).toBe(wrapper)
    setBoxMetrics(wrapper, { clientWidth: 900, scrollWidth: 800, clientHeight: 200, scrollHeight: 200 })
    act(() => { resizeCallback([]) })
    expect(wrapper.getAttribute('tabindex')).toBe('0')

    // Blur drops the now-unnecessary tab stop
    fireEvent.blur(wrapper)
    expect(wrapper.getAttribute('tabindex')).toBeNull()
    expect(wrapper.getAttribute('role')).toBeNull()

    unmount()
    expect(disconnect).toHaveBeenCalledOnce()
  })

  it('keeps tabIndex={0} and role="region" for overflow="both" when overflowing vertically even if fitting horizontally', () => {
    let resizeCallback = null
    vi.stubGlobal('ResizeObserver', class MockResizeObserver {
      constructor(cb) {
        resizeCallback = cb
      }
      observe() {}
      disconnect() {}
    })

    const { container } = render(
      <ScrollableTableRegion overflow="both" aria-label="Vertically overflowing table" className="max-h-96">
        <table><tbody><tr><td>Cell</td></tr></tbody></table>
      </ScrollableTableRegion>
    )
    const wrapper = container.firstElementChild

    // Fits horizontally (800 <= 800), overflows vertically (600 > 384)
    setBoxMetrics(wrapper, { clientWidth: 800, scrollWidth: 800, clientHeight: 384, scrollHeight: 600 })
    act(() => { resizeCallback([]) })
    expect(wrapper.getAttribute('tabindex')).toBe('0')
    expect(wrapper.getAttribute('role')).toBe('region')
    expect(screen.getByRole('region', { name: 'Vertically overflowing table' })).toBe(wrapper)

    // Fits on both axes -> drops tabIndex and role="region"
    setBoxMetrics(wrapper, { clientWidth: 800, scrollWidth: 800, clientHeight: 384, scrollHeight: 384 })
    act(() => { resizeCallback([]) })
    expect(wrapper.getAttribute('tabindex')).toBeNull()
    expect(wrapper.getAttribute('role')).toBeNull()
  })

  it('skips forced layout reads on children re-renders when ResizeObserver is active and table element is unchanged', () => {
    let resizeCallback = null
    const observe = vi.fn()
    const unobserve = vi.fn()
    vi.stubGlobal('ResizeObserver', class MockResizeObserver {
      constructor(cb) {
        resizeCallback = cb
      }
      observe(...args) { observe(...args) }
      unobserve(...args) { unobserve(...args) }
      disconnect() {}
    })

    const { container, rerender } = render(
      <ScrollableTableRegion aria-label="Live fleet table">
        <table><tbody><tr><td>$100.00</td></tr></tbody></table>
      </ScrollableTableRegion>
    )
    const wrapper = container.firstElementChild
    const initialTable = wrapper.firstElementChild
    expect(observe).toHaveBeenCalledWith(wrapper)
    expect(observe).toHaveBeenCalledWith(initialTable)

    let layoutReads = 0
    const metrics = { clientWidth: 400, scrollWidth: 800, clientHeight: 200, scrollHeight: 200 }
    for (const prop of ['clientWidth', 'scrollWidth', 'clientHeight', 'scrollHeight']) {
      Object.defineProperty(wrapper, prop, {
        configurable: true,
        get() {
          layoutReads += 1
          return metrics[prop]
        },
      })
    }

    // Re-rendering with a new table React element (same DOM node, updated cell value) must not read layout
    rerender(
      <ScrollableTableRegion aria-label="Live fleet table">
        <table><tbody><tr><td>$105.00</td></tr></tbody></table>
      </ScrollableTableRegion>
    )
    expect(wrapper.firstElementChild).toBe(initialTable)
    expect(layoutReads).toBe(0)

    // ResizeObserver callback still measures layout and updates overflow state
    metrics.clientWidth = 900
    act(() => { resizeCallback([]) })
    expect(layoutReads).toBeGreaterThan(0)
    expect(wrapper.getAttribute('tabindex')).toBeNull()
    expect(wrapper.getAttribute('role')).toBeNull()

    // Replacing the observed firstElementChild re-observes the new element and re-measures
    layoutReads = 0
    metrics.clientWidth = 400
    rerender(
      <ScrollableTableRegion aria-label="Live fleet table">
        <div>Replacement child</div>
      </ScrollableTableRegion>
    )
    const replacementChild = wrapper.firstElementChild
    expect(replacementChild).not.toBe(initialTable)
    expect(unobserve).toHaveBeenCalledWith(initialTable)
    expect(observe).toHaveBeenCalledWith(replacementChild)
    expect(layoutReads).toBeGreaterThan(0)
    expect(wrapper.getAttribute('tabindex')).toBe('0')
    expect(wrapper.getAttribute('role')).toBe('region')
  })

  it('falls back to measuring overflow on children updates when ResizeObserver is absent', () => {
    vi.stubGlobal('ResizeObserver', undefined)
    const { container, rerender } = render(
      <ScrollableTableRegion aria-label="Fallback table">
        <table><tbody><tr><td>Row 1</td></tr></tbody></table>
      </ScrollableTableRegion>
    )
    const wrapper = container.firstElementChild
    setBoxMetrics(wrapper, { clientWidth: 800, scrollWidth: 800, clientHeight: 200, scrollHeight: 200 })

    rerender(
      <ScrollableTableRegion aria-label="Fallback table">
        <table><tbody><tr><td>Row 2</td></tr></tbody></table>
      </ScrollableTableRegion>
    )
    expect(wrapper.getAttribute('tabindex')).toBeNull()
    expect(wrapper.getAttribute('role')).toBeNull()

    setBoxMetrics(wrapper, { clientWidth: 400, scrollWidth: 800, clientHeight: 200, scrollHeight: 200 })
    rerender(
      <ScrollableTableRegion aria-label="Fallback table">
        <table><tbody><tr><td>Row 3</td></tr></tbody></table>
      </ScrollableTableRegion>
    )
    expect(wrapper.getAttribute('tabindex')).toBe('0')
    expect(wrapper.getAttribute('role')).toBe('region')
  })

  it('skips ResizeObserver creation and layout reads while hidden, then attaches and updates indicators when shown', () => {
    let resizeCallback = null
    let observerConstructions = 0
    const observe = vi.fn()
    const disconnect = vi.fn()
    vi.stubGlobal('ResizeObserver', class MockResizeObserver {
      constructor(cb) {
        observerConstructions += 1
        resizeCallback = cb
      }
      observe(...args) { observe(...args) }
      disconnect() { disconnect() }
    })

    let layoutReads = 0
    const metrics = { clientWidth: 400, scrollWidth: 800, clientHeight: 200, scrollHeight: 200, scrollLeft: 50 }
    let spiedNode = null
    const attachMetricsSpy = (node) => {
      if (!node || node === spiedNode) return
      spiedNode = node
      for (const prop of ['clientWidth', 'scrollWidth', 'clientHeight', 'scrollHeight', 'scrollLeft']) {
        Object.defineProperty(node, prop, {
          configurable: true,
          get() {
            layoutReads += 1
            return metrics[prop]
          },
        })
      }
    }

    const { container, rerender } = render(
      <ScrollableTableRegion hidden ref={attachMetricsSpy} aria-label="Hidden cycle table">
        {null}
      </ScrollableTableRegion>
    )
    const wrapper = container.firstElementChild
    expect(observerConstructions).toBe(0)
    expect(layoutReads).toBe(0)
    expect(container.querySelector('[data-scroll-cue="true"]')).toBeNull()

    // Updating children while still hidden must not construct an observer or read layout
    rerender(
      <ScrollableTableRegion hidden ref={attachMetricsSpy} aria-label="Hidden cycle table">
        <table><tbody><tr><td>Row 1</td></tr></tbody></table>
      </ScrollableTableRegion>
    )
    expect(observerConstructions).toBe(0)
    expect(layoutReads).toBe(0)

    // Showing the region attaches ResizeObserver to container and child and updates overflow indicators
    rerender(
      <ScrollableTableRegion hidden={false} ref={attachMetricsSpy} aria-label="Hidden cycle table">
        <table><tbody><tr><td>Row 1</td></tr></tbody></table>
      </ScrollableTableRegion>
    )
    expect(observerConstructions).toBe(1)
    expect(observe).toHaveBeenCalledWith(wrapper)
    expect(observe).toHaveBeenCalledWith(wrapper.firstElementChild)
    expect(layoutReads).toBeGreaterThan(0)
    expect(wrapper.getAttribute('tabindex')).toBe('0')
    expect(wrapper.getAttribute('role')).toBe('region')
    expect(wrapper.getAttribute('data-scroll-left')).toBe('true')
    expect(wrapper.getAttribute('data-scroll-right')).toBe('true')
    expect(container.querySelector('[data-scroll-cue="true"]')).toBeTruthy()

    // Resize updates overflow state while visible
    metrics.clientWidth = 800
    metrics.scrollLeft = 0
    act(() => { resizeCallback([]) })
    expect(wrapper.getAttribute('tabindex')).toBeNull()
    expect(wrapper.getAttribute('role')).toBeNull()
    expect(wrapper.getAttribute('data-scroll-left')).toBeNull()
    expect(wrapper.getAttribute('data-scroll-right')).toBeNull()
    expect(container.querySelector('[data-scroll-cue="true"]')).toBeNull()

    // Re-hiding disconnects the observer and avoids further layout reads
    layoutReads = 0
    rerender(
      <ScrollableTableRegion hidden ref={attachMetricsSpy} aria-label="Hidden cycle table">
        {null}
      </ScrollableTableRegion>
    )
    expect(disconnect).toHaveBeenCalledOnce()
    expect(layoutReads).toBe(0)

    // Re-expanding attaches a fresh observer and measures horizontal overflow cleanly
    metrics.clientWidth = 400
    metrics.scrollLeft = 0
    rerender(
      <ScrollableTableRegion hidden={false} ref={attachMetricsSpy} aria-label="Hidden cycle table">
        <table><tbody><tr><td>Row 2</td></tr></tbody></table>
      </ScrollableTableRegion>
    )
    expect(observerConstructions).toBe(2)
    expect(wrapper.getAttribute('tabindex')).toBe('0')
    expect(wrapper.getAttribute('role')).toBe('region')
    expect(wrapper.getAttribute('data-scroll-left')).toBeNull()
    expect(wrapper.getAttribute('data-scroll-right')).toBe('true')
    expect(container.querySelector('[data-scroll-cue="true"]')).toBeTruthy()
  })

  it('skips layout reads while hidden and measures when shown when ResizeObserver is absent', () => {
    vi.stubGlobal('ResizeObserver', undefined)
    let layoutReads = 0
    const metrics = { clientWidth: 800, scrollWidth: 800, clientHeight: 200, scrollHeight: 200, scrollLeft: 0 }
    let spiedNode = null
    const attachMetricsSpy = (node) => {
      if (!node || node === spiedNode) return
      spiedNode = node
      for (const prop of ['clientWidth', 'scrollWidth', 'clientHeight', 'scrollHeight', 'scrollLeft']) {
        Object.defineProperty(node, prop, {
          configurable: true,
          get() {
            layoutReads += 1
            return metrics[prop]
          },
        })
      }
    }

    const { container, rerender } = render(
      <ScrollableTableRegion hidden ref={attachMetricsSpy} aria-label="Hidden fallback table">
        <table><tbody><tr><td>Row 1</td></tr></tbody></table>
      </ScrollableTableRegion>
    )
    const wrapper = container.firstElementChild
    expect(layoutReads).toBe(0)

    rerender(
      <ScrollableTableRegion hidden={false} ref={attachMetricsSpy} aria-label="Hidden fallback table">
        <table><tbody><tr><td>Row 1</td></tr></tbody></table>
      </ScrollableTableRegion>
    )
    expect(layoutReads).toBeGreaterThan(0)
    expect(wrapper.getAttribute('tabindex')).toBeNull()
    expect(wrapper.getAttribute('role')).toBeNull()
  })
})

describe('Retrofitted table views and semantic table markup', () => {
  it('renders FillRecalculation preview as a semantic table with caption, scope="col", and scope="row"', async () => {
    mockApi({
      'POST /api/coinbase/regime/recalculate?pair=BTC-USDC': {
        success: true,
        orphansFixed: 1,
        changes: {
          cyclesCompleted: { before: 2, after: 3 },
          realizedPnL: { before: 100, after: 150 },
          realizedAssetPnL: { before: 0.001, after: 0.002 },
          cycleBuys: { before: 4, after: 5 },
        },
        cycleDetails: [],
      },
    })

    render(
      <FillRecalculation
        asset="BTC"
        exchange="coinbase"
        pairQuery="?pair=BTC-USDC"
        quoteCurrency="USD"
      />
    )
    fireEvent.click(screen.getByRole('button', { name: 'Recalculate from Fills' }))

    const table = await screen.findByRole('table', { name: 'Recalculate preview comparison' })
    expect(table.querySelector('caption')?.textContent).toBe('Recalculate preview comparison')
    const colHeaders = [...table.querySelectorAll('thead th')]
    expect(colHeaders.map((th) => th.textContent)).toEqual(['Field', 'Before', 'After'])
    for (const th of colHeaders) {
      expect(th.getAttribute('scope')).toBe('col')
    }
    const rowHeaders = [...table.querySelectorAll('tbody th')]
    expect(rowHeaders.map((th) => th.textContent)).toEqual(['Cycles', 'P&L', 'BTC Reserves', 'Cycle Buys'])
    for (const th of rowHeaders) {
      expect(th.getAttribute('scope')).toBe('row')
    }
  })

  it('renders TpSplitDialog buys table inside ScrollableTableRegion with thead and scope="col" headers', async () => {
    mockApi({
      'GET /api/coinbase/regime/split-body-preview?pair=BTC-USDC&bodyId=body-1': {
        success: true,
        units: [
          { orderId: 'b1', price: 90000, assetQty: 0.01, costBasis: 900 },
          { orderId: 'b2', price: 95000, assetQty: 0.01, costBasis: 950 },
        ],
        suggestions: { count: 1, value: 1, price: 1 },
        cuts: [
          {
            cut: 1,
            error: null,
            moved: { buyCount: 1, assetQty: 0.01, costBasis: 900, avgPrice: 90000, tp: { tpPrice: 92000, tpPct: 2.22 } },
            kept: { buyCount: 1, assetQty: 0.01, costBasis: 950, avgPrice: 95000, tp: { tpPrice: 97000, tpPct: 2.11 } },
          },
        ],
      },
    })

    render(
      <TpSplitDialog
        split={{ bodyId: 'body-1', bodyLabel: '1' }}
        exchange="coinbase"
        pairQuery="?pair=BTC-USDC"
        asset="BTC"
        quoteCurrency="USD"
        onClose={vi.fn()}
        onConfirm={vi.fn()}
      />
    )

    const region = await screen.findByRole('region', { name: 'Buys in split preview' })
    expect(region.className).toContain('overflow-y-auto')
    const table = within(region).getByRole('table', { name: 'Buys in split preview' })
    const headers = [...table.querySelectorAll('thead th')]
    expect(headers.map((th) => th.textContent)).toEqual(['Price', 'Size (BTC)', 'Cost', 'Target'])
    for (const th of headers) {
      expect(th.getAttribute('scope')).toBe('col')
    }
  })

  it('adds scope="col" and Details label to FilledOrdersSection headers and wraps dry-run table', () => {
    const dryRunFilled = [
      { orderId: 'buy-1', type: 'entry', size: 0.01, price: 50000, filledAt: 1000, cycleId: 'c1' },
      { orderId: 'sell-1', type: 'body_tp', size: 0.01, price: 52000, filledAt: 2000, pnl: 20, cycleId: 'c1' },
    ]
    render(
      <FilledOrdersSection
        liveFills={[]}
        fillAggregates={null}
        isDryRun
        dryRunFilled={dryRunFilled}
        pendingOrdersList={[]}
        asset="BTC"
      />
    )
    const region = screen.getByRole('region', { name: 'Filled orders' })
    const table = within(region).getByRole('table', { name: 'Filled orders' })
    const headers = [...table.querySelectorAll('thead th')]
    expect(headers[0].textContent).toBe('Details')
    for (const th of headers) {
      expect(th.getAttribute('scope')).toBe('col')
    }
  })

  it('wraps SignalPanel history log, UpDipPanel cycles, OpenOrdersTable, PairMatch, and TrackedTradesTable in ScrollableTableRegion', () => {
    render(
      <>
        <SignalPanel
          signal={{ action: 'HOLD', type: 'NEUTRAL', confidence: 0.6, timestamp: 1700000000000 }}
          signalHistory={[{ action: 'OPEN_LONG', confidence: 0.8, timestamp: 1699999000000 }]}
          indicators={{ type: 'NEUTRAL', score: 0.2, confidence: 0.6 }}
          position={null}
        />
        <UpDipPanel
          data={{
            cycles: [{ openedAt: 1000, closedAt: 2000, entryBtc: 50000, exitBtc: 51000, reason: 'exit', pnl: 100 }],
          }}
          error={null}
          load={vi.fn()}
        />
        <OpenOrdersTable
          pendingOrdersList={[
            { orderId: 'sell-1', type: 'take_profit', status: 'open', size: 0.01, price: 52000, placedAt: 1000 },
            { orderId: 'buy-1', type: 'entry', status: 'open', size: 0.02, price: 49000, placedAt: 1000 },
          ]}
          liveFills={[]}
          openFillsTruncated={false}
          dryRunFilled={[]}
          isDryRun={false}
          celestialBodies={[]}
          asset="BTC"
          isRunning
          openSearchId=""
          setTpEditModal={vi.fn()}
          setRollUpConfirm={vi.fn()}
        />
        <PairMatch
          order={{ orderId: 'o-buy', side: 'buy', totalBtc: 0.01, avgPrice: 50000 }}
          suggestions={[{ orderId: 'o-sell', totalBtc: 0.01, avgPrice: 51000, totalUsdc: 510, score: 0.9, time: 1700000000000 }]}
          selectedMatch={null}
          onToggle={vi.fn()}
          remainderAsReserves={false}
          onRemainderAsReservesChange={vi.fn()}
          baseCurrency="BTC"
          quoteCurrency="USD"
        />
        <TrackedTradesTable
          baseCurrency="BTC"
          quoteCurrency="USD"
          trades={[{ id: 't1', tradeType: 'paired', status: 'completed', buyOrderId: 'b1', sellOrderId: 's1', buySize: 0.01, sellSize: 0.01, buyPrice: 50000, sellPrice: 51000 }]}
          loaded
          loading={false}
          error={null}
          onRefresh={vi.fn()}
          actions={{
            checking: {},
            rowNotices: {},
            recoveryForm: null,
            setRecoveryForm: vi.fn(),
            recovering: {},
            resumingImport: null,
            handleResumeImport: vi.fn(),
            handleCheckStatus: vi.fn(),
            openRecoveryForm: vi.fn(),
            handleContinueRecovery: vi.fn(),
            confirmingDelete: null,
            setConfirmingDelete: vi.fn(),
            deleting: null,
            handleDelete: vi.fn(),
          }}
        />
      </>
    )

    expect(screen.getByRole('region', { name: 'Signal history' }).className).toContain('overflow-y-auto')
    expect(screen.getByRole('region', { name: 'Open sell orders' })).toBeTruthy()
    expect(screen.getByRole('region', { name: 'Open entry orders' })).toBeTruthy()
    expect(screen.getByRole('region', { name: 'Matching orders' }).className).toContain('overflow-y-auto')
    expect(screen.getByRole('region', { name: 'Tracked manual trades' })).toBeTruthy()
    expect(screen.getByRole('table', { name: 'Open sell orders' })).toBeTruthy()
    expect(screen.getByRole('table', { name: 'Open entry orders' })).toBeTruthy()
    expect(screen.getByRole('table', { name: 'Matching orders' })).toBeTruthy()
    expect(screen.getByRole('table', { name: 'Tracked manual trades' })).toBeTruthy()
  })
})
