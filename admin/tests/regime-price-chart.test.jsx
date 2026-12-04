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
})
