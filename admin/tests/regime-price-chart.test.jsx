import React from 'react'
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import RegimePriceChart from '../src/components/charts/RegimePriceChart'
import VolatilityChart from '../src/components/charts/VolatilityChart'
import RegimeTimeline from '../src/components/charts/RegimeTimeline'
import { ensureSortedByTimestamp, isSortedByTimestamp } from '../src/components/charts/chartSeries'

vi.mock('../src/components/charts/primitives/chartMeasurement', async (importOriginal) => ({
  ...(await importOriginal()),
  useElementSize: () => [() => {}, { width: 800, height: 0 }],
}))

const now = Date.now()
const priceData = [
  { timestamp: now - 30 * 60 * 1000, price: 60000 },
  { timestamp: now - 1000, price: 60500 },
  { timestamp: now, price: 60400 },
]

describe('RegimePriceChart layout', () => {
  it('sizes the SVG to the requested height so the X-axis is not clipped', () => {
    const { container } = render(<RegimePriceChart priceData={priceData} regimeData={[]} height={280} />)
    const svg = container.querySelector('svg[role="img"]')
    expect(svg.style.height).toBe('280px')
  })

  it('clips ATR trigger bands to the plot area', () => {
    const { container } = render(
      <RegimePriceChart priceData={priceData} regimeData={[]} anchorPrice={60400} atr={300} kFactor={0.6} height={280} />,
    )
    const clipPath = container.querySelector('svg[role="img"] clipPath')
    expect(clipPath).not.toBeNull()
    const clipRect = clipPath.querySelector('rect')
    expect(clipRect.getAttribute('width')).toBe('680')
    expect(clipRect.getAttribute('height')).toBe('230')
    const id = clipPath.getAttribute('id')
    const triggerGroup = container.querySelector(`g[clip-path="url(#${id})"]`)
    expect(triggerGroup).not.toBeNull()
    expect(triggerGroup.querySelectorAll('rect').length).toBe(2)
  })

  it('preserves card padding, heading, plot height, and reserved footer slot when empty', () => {
    const { container } = render(<RegimePriceChart priceData={[]} regimeData={[]} height={280} />)
    const card = container.firstElementChild
    expect(card.className).toContain('p-4')
    const heading = card.querySelector('h2')
    expect(heading).not.toBeNull()
    expect(heading.textContent).toContain('Price & ATR Triggers')
    expect(card.textContent).toContain('Collecting price data...')
    const plotSlot = Array.from(card.children).find(el => el.style.height === '280px')
    expect(plotSlot).not.toBeUndefined()
    const footerSlot = card.querySelector('[aria-hidden="true"].invisible')
    expect(footerSlot).not.toBeNull()
  })

  it('never renders negative Y-axis ticks on flat sub-$50 price series', () => {
    for (const flatPrice of [0.5, 10, 49]) {
      const flatData = [
        { timestamp: now - 10 * 60 * 1000, price: flatPrice },
        { timestamp: now, price: flatPrice },
      ]
      const { container } = render(<RegimePriceChart priceData={flatData} regimeData={[]} height={280} />)
      const tickTexts = Array.from(container.querySelectorAll('svg[role="img"] g.axis text, svg[role="img"] text'))
        .map(el => el.textContent.trim())
        .filter(text => /^-?\$/.test(text))
      expect(tickTexts.length).toBeGreaterThan(0)
      for (const label of tickTexts) {
        expect(label.startsWith('-')).toBe(false)
      }
    }
  })

  it('skips Array.prototype.sort on monotonic series and sorts out-of-order inputs in RegimePriceChart and RegimeTimeline', () => {
    const monotonicPrices = [
      { timestamp: now - 20_000, price: 60000 },
      { timestamp: now - 10_000, price: 60100 },
      { timestamp: now - 5_000, price: 60200 },
    ]
    const monotonicRegimes = [
      { timestamp: now - 30_000, mode: 'HARVEST' },
      { timestamp: now - 15_000, mode: 'CAUTION' },
    ]

    expect(isSortedByTimestamp(monotonicPrices)).toBe(true)
    expect(ensureSortedByTimestamp(monotonicPrices)).toBe(monotonicPrices)

    const sortSpy = vi.spyOn(Array.prototype, 'sort')
    try {
      render(<RegimePriceChart priceData={monotonicPrices} regimeData={monotonicRegimes} height={280} />)
      render(<RegimeTimeline data={monotonicRegimes} height={60} />)
      expect(sortSpy).not.toHaveBeenCalled()

      const unsortedPrices = [
        { timestamp: now - 5_000, price: 60200 },
        { timestamp: now - 20_000, price: 60000 },
        { timestamp: now - 10_000, price: 60100 },
      ]
      const unsortedRegimes = [
        { timestamp: now - 10_000, mode: 'TREND' },
        { timestamp: now - 30_000, mode: 'HARVEST' },
      ]

      const sortedCopy = ensureSortedByTimestamp(unsortedPrices)
      expect(sortedCopy).not.toBe(unsortedPrices)
      expect(sortedCopy.map(d => d.timestamp)).toEqual([now - 20_000, now - 10_000, now - 5_000])
      expect(unsortedPrices[0].timestamp).toBe(now - 5_000)

      sortSpy.mockClear()
      const { container } = render(<RegimeTimeline data={unsortedRegimes} height={60} />)
      expect(sortSpy).toHaveBeenCalled()
      const segments = Array.from(container.querySelectorAll('rect.regime-segment'))
      expect(segments.map(el => el.getAttribute('data-regime'))).toEqual(['HARVEST', 'TREND'])
    } finally {
      sortSpy.mockRestore()
    }
  })

  it('renders an inline error state with Retry button on empty RegimePriceChart and VolatilityChart when error is set', () => {
    const retryPrice = vi.fn()
    const { container: priceContainer, unmount } = render(
      <RegimePriceChart priceData={[]} regimeData={[]} height={280} error="Chart cache unavailable (HTTP 500)" onRetry={retryPrice} />,
    )
    expect(priceContainer.querySelector('[data-chart-error]')).not.toBeNull()
    expect(priceContainer.textContent).toContain('Chart history unavailable')
    expect(priceContainer.textContent).toContain('Chart cache unavailable (HTTP 500)')
    expect(priceContainer.textContent).not.toContain('Collecting price data...')
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(retryPrice).toHaveBeenCalledTimes(1)
    unmount()

    const retryVol = vi.fn()
    const { container: volContainer } = render(
      <VolatilityChart atrData={[]} regimeData={[]} height={200} error="Chart cache unavailable (HTTP 500)" onRetry={retryVol} />,
    )
    expect(volContainer.querySelector('[data-chart-error]')).not.toBeNull()
    expect(volContainer.textContent).toContain('Chart history unavailable')
    expect(volContainer.textContent).not.toContain('Collecting volatility data...')
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(retryVol).toHaveBeenCalledTimes(1)
  })

  it('keeps existing chart SVG visible and shows a compact warning with Retry when live data is present despite a history error', () => {
    const retryPrice = vi.fn()
    const { container: priceContainer, unmount } = render(
      <RegimePriceChart priceData={priceData} regimeData={[]} height={280} error="Chart cache unavailable" onRetry={retryPrice} />,
    )
    expect(priceContainer.querySelector('svg[role="img"]')).not.toBeNull()
    expect(priceContainer.querySelector('[data-chart-error]')).toBeNull()
    const priceWarning = priceContainer.querySelector('[data-chart-warning]')
    expect(priceWarning).not.toBeNull()
    expect(priceWarning.getAttribute('role')).toBe('alert')
    expect(priceWarning.textContent).toContain('Chart cache unavailable')
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(retryPrice).toHaveBeenCalledTimes(1)
    unmount()

    const retryVol = vi.fn()
    const atrData = [
      { timestamp: now - 60_000, atr1m: 120, atr5m: 200, realizedVol: 1.5, volBaseline: 1.2 },
      { timestamp: now, atr1m: 130, atr5m: 210, realizedVol: 1.6, volBaseline: 1.2 },
    ]
    const { container: volContainer } = render(
      <VolatilityChart atrData={atrData} regimeData={[]} height={200} error="Chart history unavailable." onRetry={retryVol} />,
    )
    expect(volContainer.querySelector('svg[role="img"]')).not.toBeNull()
    expect(volContainer.querySelector('[data-chart-error]')).toBeNull()
    const volWarning = volContainer.querySelector('[data-chart-warning]')
    expect(volWarning).not.toBeNull()
    expect(volWarning.getAttribute('role')).toBe('alert')
    expect(volWarning.textContent).toContain('Chart history unavailable.')
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(retryVol).toHaveBeenCalledTimes(1)
  })
})
