import React from 'react'
import { cleanup, render, screen, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

// /systems holds one WebGL context (the showcase); Body Types cards are static
// SVG so the page stays under Safari's 8-context limit.
vi.mock('@react-three/fiber', () => ({
  useFrame: () => {},
  useThree: (selector) => selector({ camera: { position: { set() {} }, lookAt() {} }, invalidate() {} }),
  Canvas: () => <div data-testid="canvas-host" />,
}))
vi.mock('../src/hooks/useCanvasActive', () => ({
  default: () => ({ active: true, everInView: true }),
}))
const empty = vi.hoisted(() => () => ({ default: () => null }))
vi.mock('../src/components/celestial/CelestialScene', empty)
vi.mock('../src/components/celestial/CelestialBody', empty)
vi.mock('../src/components/celestial/BlackHole', empty)
vi.mock('../src/components/celestial/GalaxyBody', empty)
vi.mock('../src/components/celestial/NebulaBody', empty)
vi.mock('../src/components/celestial/BloomEffect', empty)
vi.mock('../src/components/celestial/OrbitControlsLite', () => ({ default: React.forwardRef(() => null) }))

import Systems from '../src/components/Systems'
import { TIER_ORDER } from '../src/components/celestial/celestialConstants'

afterEach(() => cleanup())

it('renders each body type as a static SVG and only one WebGL canvas', () => {
  render(<Systems />)
  expect(screen.getAllByTestId('canvas-host')).toHaveLength(1)
  for (const tier of TIER_ORDER) {
    const preview = screen.getByRole('img', { name: `${tier.replace('_', ' ')} body preview` })
    expect(preview.tagName.toLowerCase()).toBe('svg')
    expect(within(preview).queryByTestId('canvas-host')).toBeNull()
  }
})

it('keeps the Preview button that shows the body in the showcase', () => {
  render(<Systems />)
  for (const tier of TIER_ORDER) expect(screen.getByRole('button', { name: `Preview ${tier.replace('_', ' ')}` })).toBeTruthy()
})
