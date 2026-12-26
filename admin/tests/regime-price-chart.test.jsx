import React from 'react'
import { describe, expect, it, vi } from 'vitest'
import { render } from '@testing-library/react'
import RegimePriceChart from '../src/components/charts/RegimePriceChart'

vi.mock('../src/components/charts/primitives/chartMeasurement', () => ({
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
})
