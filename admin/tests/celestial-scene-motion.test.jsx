import React from 'react'
import { render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

// Issue #539: the scene stops auto-rotating under reduced motion, and the
// starfield layers are static (no per-frame animation hook).
const fiber = vi.hoisted(() => ({ controls: [], controlProps: [], bloomSamples: [], useFrame: null, invalidate: null }))
fiber.useFrame = vi.fn()
fiber.invalidate = vi.fn()
vi.mock('@react-three/fiber', () => ({
  useFrame: (...args) => fiber.useFrame(...args),
  useThree: (selector) => selector({ camera: { fov: 45 }, size: { width: 800, height: 500 }, invalidate: fiber.invalidate }),
}))
vi.mock('../src/components/celestial/OrbitControlsLite', () => ({
  default: (props) => {
    fiber.controls.push(props.autoRotate)
    fiber.controlProps.push(props)
    return null
  },
}))
vi.mock('../src/components/celestial/BloomEffect', () => ({
  default: ({ samples = 4 }) => { fiber.bloomSamples.push(samples); return null },
}))
vi.mock('../src/components/celestial/HierarchicalOrbit', () => ({ default: () => null }))
vi.mock('../src/components/celestial/IncomingOrder', () => ({ default: () => null }))

import CelestialScene from '../src/components/celestial/CelestialScene'
import Starfield from '../src/components/celestial/Starfield'
import { createLivePrice } from '../src/components/celestial/livePrice'

afterEach(() => { fiber.controls.length = 0; fiber.controlProps.length = 0; fiber.bloomSamples.length = 0; vi.restoreAllMocks() })

it('auto-rotates only when motion is not reduced', () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  render(<CelestialScene bodies={[]} reducedMotion={false} />)
  expect(fiber.controls.at(-1)).toBe(true)
  render(<CelestialScene bodies={[]} reducedMotion />)
  expect(fiber.controls.at(-1)).toBe(false)
})

it('disables auto-rotation while inactive and restores it when active again', () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const { rerender } = render(<CelestialScene bodies={[]} reducedMotion={false} active={false} />)
  expect(fiber.controls.at(-1)).toBe(false)

  rerender(<CelestialScene bodies={[]} reducedMotion={false} active />)
  expect(fiber.controls.at(-1)).toBe(true)

  rerender(<CelestialScene bodies={[]} reducedMotion active />)
  expect(fiber.controls.at(-1)).toBe(false)
})

// Issue #3080: a paused (demand-rendered) canvas redraws once per price tick so
// the TP glow updates; motion clocks do not advance on those redraws.
it('redraws a demand-rendered scene once per live price change, and stops after unmount', () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const live = createLivePrice(100)
  const { unmount } = render(<CelestialScene bodies={[]} reducedMotion livePrice={live} />)
  fiber.invalidate.mockClear()
  live.set(101)
  live.set(101)
  expect(fiber.invalidate).toHaveBeenCalledTimes(1)
  unmount()
  live.set(102)
  expect(fiber.invalidate).toHaveBeenCalledTimes(1)
})

it('skips live price invalidations while inactive and syncs once on resume when price changed', () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const live = createLivePrice(100)
  const { rerender } = render(<CelestialScene bodies={[]} reducedMotion livePrice={live} active={false} />)
  fiber.invalidate.mockClear()

  live.set(101)
  live.set(102)
  expect(fiber.invalidate).not.toHaveBeenCalled()

  rerender(<CelestialScene bodies={[]} reducedMotion livePrice={live} active />)
  expect(fiber.invalidate).toHaveBeenCalledTimes(1)

  live.set(103)
  expect(fiber.invalidate).toHaveBeenCalledTimes(2)

  rerender(<CelestialScene bodies={[]} reducedMotion livePrice={live} active={false} />)
  live.set(104)
  live.set(105)
  expect(fiber.invalidate).toHaveBeenCalledTimes(2)

  rerender(<CelestialScene bodies={[]} reducedMotion livePrice={live} active />)
  expect(fiber.invalidate).toHaveBeenCalledTimes(3)
})

it('does not invalidate on resume when live price did not change while inactive', () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const live = createLivePrice(100)
  const { rerender } = render(<CelestialScene bodies={[]} reducedMotion livePrice={live} active={false} />)
  fiber.invalidate.mockClear()

  rerender(<CelestialScene bodies={[]} reducedMotion livePrice={live} active />)
  expect(fiber.invalidate).not.toHaveBeenCalled()

  live.set(101)
  expect(fiber.invalidate).toHaveBeenCalledTimes(1)

  rerender(<CelestialScene bodies={[]} reducedMotion livePrice={live} active={false} />)
  rerender(<CelestialScene bodies={[]} reducedMotion livePrice={live} active />)
  expect(fiber.invalidate).toHaveBeenCalledTimes(1)
})

it('renders the starfield without subscribing to the frame loop', () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  render(<CelestialScene bodies={[]} reducedMotion />)
  render(<Starfield count={10} />)
  expect(fiber.useFrame).not.toHaveBeenCalled()
})

it('uses 4x MSAA bloom by default and skips bloom in compact preview mode', () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  render(<CelestialScene bodies={[]} reducedMotion />)
  expect(fiber.bloomSamples).toEqual([4])
  fiber.bloomSamples.length = 0
  render(<CelestialScene bodies={[]} reducedMotion compact />)
  expect(fiber.bloomSamples).toEqual([])
})

it('disables OrbitControlsLite pointer interaction in compact mode and stops autoRotate when paused', () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const { rerender } = render(<CelestialScene bodies={[]} reducedMotion={false} active compact />)
  expect(fiber.controlProps.at(-1)).toMatchObject({
    enabled: false,
    enablePan: false,
    enableZoom: false,
    enableRotate: false,
    autoRotate: true,
  })

  rerender(<CelestialScene bodies={[]} reducedMotion active compact />)
  expect(fiber.controlProps.at(-1)).toMatchObject({
    enabled: false,
    autoRotate: false,
  })
})
