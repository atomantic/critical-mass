import { useEffect, useRef } from 'react'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

// Each Body Types card on /systems animates its own body again, but only once
// seen, only while visible, and never under reduced motion.
const state = vi.hoisted(() => ({ canvas: { active: true, nearView: true }, reducedMotion: false, canvases: [], clearColorCalls: [], invalidateCount: 0 }))

vi.mock('@react-three/fiber', () => ({
  useFrame: () => {},
  useThree: (selector) => selector({ camera: { position: { set() {} }, lookAt() {} }, invalidate() {} }),
  Canvas: ({ children, frameloop, dpr, gl, onCreated }) => {
    const hostRef = useRef(null)
    useEffect(() => {
      const domElement = document.createElement('canvas')
      hostRef.current?.appendChild(domElement)
      state.canvases.push(domElement)
      onCreated?.({
        gl: { setClearColor(color) { state.clearColorCalls.push(color) }, domElement },
        invalidate() { state.invalidateCount += 1 },
      })
      return () => { domElement.remove() }
    }, []) // eslint-disable-line react-hooks/exhaustive-deps
    return (
      <div ref={hostRef} data-testid="canvas-host" data-frameloop={frameloop} data-dpr={JSON.stringify(dpr)} data-power={gl?.powerPreference ?? ''}>
        {children}
      </div>
    )
  },
}))
vi.mock('../src/hooks/useCanvasActive', () => ({
  default: () => state.canvas,
  useCanvasActive: () => state.canvas,
}))
vi.mock('../src/hooks/useReducedMotion', () => ({ default: () => state.reducedMotion }))
const empty = vi.hoisted(() => () => ({ default: () => null }))
vi.mock('../src/components/celestial/CelestialScene', () => ({
  default: ({ compact }) => <div data-testid="celestial-scene" data-compact={String(Boolean(compact))} />,
}))
vi.mock('../src/components/celestial/CelestialBody', empty)
vi.mock('../src/components/celestial/BlackHole', empty)
vi.mock('../src/components/celestial/GalaxyBody', empty)
vi.mock('../src/components/celestial/NebulaBody', empty)
vi.mock('../src/components/celestial/BloomEffect', () => ({
  default: ({ samples = 4 }) => <div data-testid="bloom-effect" data-samples={String(samples)} />,
}))
vi.mock('../src/components/celestial/OrbitControlsLite', empty)

import Systems from '../src/components/Systems'
import CelestialCanvas from '../src/components/celestial/CelestialCanvas'
import { TIER_ORDER } from '../src/components/celestial/celestialConstants'

const tierPreviews = () => TIER_ORDER.map((tier) => screen.getByRole('img', { name: `${tier.replace('_', ' ')} body preview` }))

beforeEach(() => {
  state.canvas = { active: true, nearView: true }
  state.reducedMotion = false
  state.canvases.length = 0
  state.clearColorCalls.length = 0
  state.invalidateCount = 0
})
afterEach(() => cleanup())

it('animates each body type in its own card once seen, at low power without bloom', () => {
  render(<Systems />)
  const previews = tierPreviews()
  expect(previews).toHaveLength(TIER_ORDER.length)
  for (const preview of previews) {
    const canvas = within(preview).getByTestId('canvas-host')
    expect(canvas.dataset.frameloop).toBe('always')
    expect(canvas.dataset.dpr).toBe('[1,1]')
    expect(canvas.dataset.power).toBe('low-power')
    expect(within(preview).queryByTestId('bloom-effect')).toBeNull()
  }
})

it('keeps full DPR and 4x MSAA bloom on the Systems showcase while TierPreview cards skip BloomEffect', () => {
  render(<Systems />)
  const showcaseRegion = screen.getByRole('region', { name: 'Celestial system preview' })
  const showcaseCanvas = within(showcaseRegion).getByTestId('canvas-host')
  expect(showcaseCanvas.dataset.dpr).toBe('[1,1.5]')
  expect(showcaseCanvas.dataset.power).toBe('')
  expect(within(showcaseRegion).getByTestId('celestial-scene').dataset.compact).toBe('false')
  for (const preview of tierPreviews()) {
    expect(within(preview).queryByTestId('bloom-effect')).toBeNull()
  }

  fireEvent.click(screen.getByRole('button', { name: 'Preview sun' }))
  const sunShowcaseRegion = screen.getByRole('region', { name: 'sun preview' })
  expect(within(sunShowcaseRegion).getByTestId('canvas-host').dataset.dpr).toBe('[1,1.5]')
  expect(within(sunShowcaseRegion).getByTestId('bloom-effect').dataset.samples).toBe('4')
  for (const preview of tierPreviews()) {
    expect(within(preview).queryByTestId('bloom-effect')).toBeNull()
  }
})

it('mounts no card canvas while the card is far from the viewport', () => {
  state.canvas = { active: false, nearView: false }
  render(<Systems />)
  for (const preview of tierPreviews()) expect(within(preview).queryByTestId('canvas-host')).toBeNull()
})

it('renders cards on demand only while off-screen or in a hidden tab', () => {
  state.canvas = { active: false, nearView: true }
  render(<Systems />)
  for (const preview of tierPreviews()) expect(within(preview).getByTestId('canvas-host').dataset.frameloop).toBe('demand')
})

it('keeps cards still when the OS asks for reduced motion', () => {
  state.reducedMotion = true
  render(<Systems />)
  for (const preview of tierPreviews()) expect(within(preview).getByTestId('canvas-host').dataset.frameloop).toBe('demand')
})

it('follows the shared Pause motion choice, which wins over the OS setting', () => {
  window.localStorage.setItem('celestial-motion-paused', 'true')
  const { unmount } = render(<Systems />)
  const frameloops = () => screen.getAllByTestId('canvas-host').map(host => host.dataset.frameloop)
  expect(new Set(frameloops())).toEqual(new Set(['demand']))
  unmount()
  window.localStorage.setItem('celestial-motion-paused', 'false')
  state.reducedMotion = true
  render(<Systems />)
  expect(new Set(frameloops())).toEqual(new Set(['always']))
  window.localStorage.clear()
})

it('keeps the Preview button that shows the body in the showcase', () => {
  render(<Systems />)
  for (const tier of TIER_ORDER) expect(screen.getByRole('button', { name: `Preview ${tier.replace('_', ' ')}` })).toBeTruthy()
})

it('renders the 9-item body-type legend in a 2-column mobile grid without truncate', () => {
  const { container } = render(<Systems />)
  const legendGrid = container.querySelector('.grid-cols-2.sm\\:grid-cols-5.lg\\:grid-cols-9')
  expect(legendGrid).toBeTruthy()
  expect(legendGrid.children).toHaveLength(TIER_ORDER.length)
  expect(legendGrid.querySelector('.truncate')).toBeNull()
})

it('handles WebGL context loss and restoration on the showcase canvas while keeping CelestialDataTable accessible', () => {
  const { container } = render(<Systems />)
  const showcaseRegion = screen.getByRole('region', { name: 'Celestial system preview' })
  const showcaseCanvas = showcaseRegion.querySelector('canvas')
  expect(showcaseCanvas).toBeTruthy()

  const lostEvent = new Event('webglcontextlost', { cancelable: true })
  act(() => { showcaseCanvas.dispatchEvent(lostEvent) })
  expect(lostEvent.defaultPrevented).toBe(true)
  expect(within(showcaseRegion).getByRole('alert').textContent).toContain('3D graphics context was interrupted.')
  expect(within(showcaseRegion).getByRole('button', { name: 'Reload 3D view' })).toBeTruthy()

  // CelestialDataTable remains accessible while WebGL context is lost.
  const details = container.querySelector('details')
  details.open = true
  fireEvent(details, new Event('toggle'))
  expect(screen.getByRole('table', { name: 'Celestial bodies (10)' })).toBeTruthy()

  // Automatic restoration clears the fallback notice, restores clear color, and invalidates demand frames.
  const clearBefore = state.clearColorCalls.length
  const invalidateBefore = state.invalidateCount
  act(() => { showcaseCanvas.dispatchEvent(new Event('webglcontextrestored')) })
  expect(within(showcaseRegion).queryByRole('alert')).toBeNull()
  expect(state.clearColorCalls.length).toBe(clearBefore + 1)
  expect(state.clearColorCalls.at(-1)).toBe('#0f0f14')
  expect(state.invalidateCount).toBe(invalidateBefore + 1)

  // Clicking Reload 3D view remounts the canvas with a fresh DOM element.
  act(() => { showcaseCanvas.dispatchEvent(new Event('webglcontextlost', { cancelable: true })) })
  fireEvent.click(within(showcaseRegion).getByRole('button', { name: 'Reload 3D view' }))
  expect(within(showcaseRegion).queryByRole('alert')).toBeNull()
  const remountedCanvas = showcaseRegion.querySelector('canvas')
  expect(remountedCanvas).toBeTruthy()
  expect(remountedCanvas).not.toBe(showcaseCanvas)
})

it('cleans up WebGL listeners when nearView unmounts off-screen TierPreview canvases', () => {
  const { rerender } = render(<Systems />)
  const firstPreview = tierPreviews()[0]
  const previewCanvas = firstPreview.querySelector('canvas')
  expect(previewCanvas).toBeTruthy()
  const removeSpy = vi.spyOn(previewCanvas, 'removeEventListener')

  state.canvas = { active: false, nearView: false }
  rerender(<Systems />)

  expect(within(firstPreview).queryByTestId('canvas-host')).toBeNull()
  expect(removeSpy).toHaveBeenCalledWith('webglcontextlost', expect.any(Function), false)
  expect(removeSpy).toHaveBeenCalledWith('webglcontextrestored', expect.any(Function), false)
})

it('handles WebGL context loss, Reload 3D view remount, and unmount cleanup in CelestialCanvas', () => {
  const { unmount } = render(
    <CelestialCanvas
      label="Celestial system: 1 sun"
      frameloop="always"
      canvasActive
      bodies={[]}
      buyOrders={[]}
      maxUsdcDeployed={1000}
      baseCurrency="BTC"
      quoteCurrency="USDC"
      motionPaused={false}
    />,
  )
  const firstCanvas = state.canvases[0]
  expect(firstCanvas).toBeTruthy()

  const lostEvent = new Event('webglcontextlost', { cancelable: true })
  act(() => { firstCanvas.dispatchEvent(lostEvent) })
  expect(lostEvent.defaultPrevented).toBe(true)
  expect(screen.getByRole('alert').textContent).toContain('3D graphics context was interrupted.')

  fireEvent.click(screen.getByRole('button', { name: 'Reload 3D view' }))
  expect(screen.queryByRole('alert')).toBeNull()
  expect(state.canvases.length).toBe(2)
  const secondCanvas = state.canvases[1]
  const removeSpy = vi.spyOn(secondCanvas, 'removeEventListener')

  unmount()
  expect(removeSpy).toHaveBeenCalledWith('webglcontextlost', expect.any(Function), false)
  expect(removeSpy).toHaveBeenCalledWith('webglcontextrestored', expect.any(Function), false)
})

it('applies compact preview settings in CelestialCanvas only when compact is enabled', () => {
  const baseProps = {
    label: 'Celestial system: 1 sun',
    frameloop: 'always',
    canvasActive: true,
    bodies: [],
    buyOrders: [],
    maxUsdcDeployed: 1000,
    baseCurrency: 'BTC',
    quoteCurrency: 'USDC',
    motionPaused: false,
  }
  const { rerender } = render(<CelestialCanvas {...baseProps} />)
  let host = screen.getByTestId('canvas-host')
  expect(host.dataset.dpr).toBe('[1,1.5]')
  expect(host.dataset.power).toBe('')
  expect(screen.getByTestId('celestial-scene').dataset.compact).toBe('false')

  rerender(<CelestialCanvas {...baseProps} compact />)
  host = screen.getByTestId('canvas-host')
  expect(host.dataset.dpr).toBe('[1,1]')
  expect(host.dataset.power).toBe('low-power')
  expect(screen.getByTestId('celestial-scene').dataset.compact).toBe('true')
})
