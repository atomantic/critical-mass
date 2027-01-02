import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

// Issue #539: the scene stops auto-rotating under reduced motion, and the
// starfield layers are static (no per-frame animation hook).
const fiber = vi.hoisted(() => ({
  controls: [],
  controlProps: [],
  bloomSamples: [],
  useFrame: null,
  invalidate: null,
  canvas: { active: true, nearView: true },
  reducedMotion: false,
}))
fiber.useFrame = vi.fn()
fiber.invalidate = vi.fn()
vi.mock('@react-three/fiber', () => ({
  useFrame: (...args) => fiber.useFrame(...args),
  useThree: (selector) => selector({ camera: { fov: 45, position: { set() {} }, lookAt() {}, updateProjectionMatrix() {} }, size: { width: 800, height: 500 }, invalidate: fiber.invalidate }),
  Canvas: ({ children, frameloop }) => <div data-testid="canvas-host" data-frameloop={frameloop}>{children}</div>,
}))
vi.mock('../src/hooks/useCanvasActive', () => ({
  default: () => fiber.canvas,
  useCanvasActive: () => fiber.canvas,
}))
vi.mock('../src/hooks/useReducedMotion', () => ({
  default: () => fiber.reducedMotion,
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
import CelestialVisualization from '../src/components/celestial/CelestialVisualization'
import Starfield from '../src/components/celestial/Starfield'
import { createLivePrice } from '../src/components/celestial/livePrice'
import { setMotionPaused } from '../src/hooks/useMotionPaused'

const SAMPLE_CELESTIAL = {
  enabled: true,
  bodies: [{ id: 'a', tier: 'sun', costBasis: 1000, avgPrice: 50000, tpPrice: 55000 }],
}

beforeEach(() => {
  fiber.canvas = { active: true, nearView: true }
  fiber.reducedMotion = false
  window.localStorage.clear()
  setMotionPaused(false)
  window.localStorage.clear()
})

afterEach(() => {
  cleanup()
  fiber.controls.length = 0
  fiber.controlProps.length = 0
  fiber.bloomSamples.length = 0
  fiber.invalidate.mockClear()
  vi.restoreAllMocks()
})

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

it('demand-renders compact CelestialVisualization while idle, promotes on hover or focus, and respects motionPaused', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const live = createLivePrice(50000)
  const { container, rerender } = render(
    <CelestialVisualization celestial={SAMPLE_CELESTIAL} maxUsdcDeployed={10000} livePrice={live} compact />,
  )

  const host = await screen.findByTestId('canvas-host')
  const card = container.firstElementChild
  expect(host.dataset.frameloop).toBe('demand')
  expect(fiber.controlProps.at(-1).autoRotate).toBe(false)

  // Price ticks still invalidate an idle visible compact card without starting a 60 FPS loop.
  fiber.invalidate.mockClear()
  live.set(50500)
  expect(fiber.invalidate).toHaveBeenCalledTimes(1)
  expect(host.dataset.frameloop).toBe('demand')

  // Hovering promotes to frameloop="always" and enables autoRotate.
  fireEvent.pointerEnter(card)
  expect(host.dataset.frameloop).toBe('always')
  expect(fiber.controlProps.at(-1).autoRotate).toBe(true)

  // Pointer leave returns immediately to demand and disables autoRotate.
  fireEvent.pointerLeave(card)
  expect(host.dataset.frameloop).toBe('demand')
  expect(fiber.controlProps.at(-1).autoRotate).toBe(false)

  // Focus promotes to frameloop="always"; internal blur keeps it engaged; external blur returns to demand.
  fireEvent.focus(card)
  expect(host.dataset.frameloop).toBe('always')
  expect(fiber.controlProps.at(-1).autoRotate).toBe(true)

  fireEvent.blur(card, { relatedTarget: host })
  expect(host.dataset.frameloop).toBe('always')

  fireEvent.blur(card, { relatedTarget: document.body })
  expect(host.dataset.frameloop).toBe('demand')
  expect(fiber.controlProps.at(-1).autoRotate).toBe(false)

  // Pointer click + leave does not leave the compact card stuck animating via pointer-induced focus.
  fireEvent.pointerEnter(card, { pointerType: 'mouse' })
  fireEvent.pointerDown(card, { pointerType: 'mouse' })
  fireEvent.focus(card)
  fireEvent.click(card)
  fireEvent.pointerLeave(card, { pointerType: 'mouse' })
  expect(host.dataset.frameloop).toBe('demand')
  expect(fiber.controlProps.at(-1).autoRotate).toBe(false)

  // Touch tap does not trigger sticky hover or focus engagement.
  fireEvent.pointerEnter(card, { pointerType: 'touch' })
  fireEvent.pointerDown(card, { pointerType: 'touch' })
  fireEvent.focus(card)
  fireEvent.pointerLeave(card, { pointerType: 'touch' })
  expect(host.dataset.frameloop).toBe('demand')
  expect(fiber.controlProps.at(-1).autoRotate).toBe(false)

  // Keyboard Tab after a pointer click re-engages the card.
  fireEvent.keyDown(document, { key: 'Tab' })
  fireEvent.focus(card)
  expect(host.dataset.frameloop).toBe('always')
  expect(fiber.controlProps.at(-1).autoRotate).toBe(true)
  fireEvent.blur(card, { relatedTarget: document.body })
  expect(host.dataset.frameloop).toBe('demand')

  // motionPaused overrides hover and focus promotion.
  fiber.reducedMotion = true
  rerender(<CelestialVisualization celestial={{ ...SAMPLE_CELESTIAL }} maxUsdcDeployed={10000} livePrice={live} compact />)
  fireEvent.pointerEnter(card)
  fireEvent.focus(card)
  expect(host.dataset.frameloop).toBe('demand')
  expect(fiber.controlProps.at(-1).autoRotate).toBe(false)
})

it('resets compact engagement when canvas becomes inactive and leaves non-compact CelestialVisualization animating', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const { container, rerender } = render(
    <CelestialVisualization celestial={SAMPLE_CELESTIAL} maxUsdcDeployed={10000} compact />,
  )
  const host = await screen.findByTestId('canvas-host')
  fireEvent.pointerEnter(container.firstElementChild)
  expect(host.dataset.frameloop).toBe('always')

  fiber.canvas = { active: false, nearView: true }
  rerender(<CelestialVisualization celestial={{ ...SAMPLE_CELESTIAL }} maxUsdcDeployed={10000} compact />)
  expect(host.dataset.frameloop).toBe('demand')

  fiber.canvas = { active: true, nearView: true }
  rerender(<CelestialVisualization celestial={{ ...SAMPLE_CELESTIAL }} maxUsdcDeployed={10000} compact />)
  expect(host.dataset.frameloop).toBe('demand')
  expect(fiber.controlProps.at(-1).autoRotate).toBe(false)

  // Full-size (non-compact) CelestialVisualization remains continuously animated when visible and unpaused.
  cleanup()
  render(<CelestialVisualization celestial={SAMPLE_CELESTIAL} maxUsdcDeployed={10000} />)
  expect((await screen.findByTestId('canvas-host')).dataset.frameloop).toBe('always')
  expect(fiber.controlProps.at(-1).autoRotate).toBe(true)
})
