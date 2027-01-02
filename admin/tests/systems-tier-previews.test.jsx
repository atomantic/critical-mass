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
vi.mock('../src/components/celestial/OrbitControlsLite', () => ({
  default: ({ autoRotate }) => <div data-testid="orbit-controls" data-auto-rotate={String(Boolean(autoRotate))} />,
}))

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

it('renders each body type on demand while idle, at low power without bloom, and animates only the hovered or focused card', () => {
  render(<Systems />)
  const previews = tierPreviews()
  expect(previews).toHaveLength(TIER_ORDER.length)
  for (const preview of previews) {
    const canvas = within(preview).getByTestId('canvas-host')
    expect(canvas.dataset.frameloop).toBe('demand')
    expect(canvas.dataset.dpr).toBe('[1,1]')
    expect(canvas.dataset.power).toBe('low-power')
    expect(within(preview).getByTestId('orbit-controls').dataset.autoRotate).toBe('false')
    expect(within(preview).queryByTestId('bloom-effect')).toBeNull()
  }

  // Hovering one card promotes only that card to 60 FPS auto-rotation.
  const sunPreview = screen.getByRole('img', { name: 'sun body preview' })
  const sunCard = sunPreview.closest('.bg-gray-800')
  fireEvent.pointerEnter(sunCard)
  expect(within(sunPreview).getByTestId('canvas-host').dataset.frameloop).toBe('always')
  expect(within(sunPreview).getByTestId('orbit-controls').dataset.autoRotate).toBe('true')
  for (const preview of previews.filter(p => p !== sunPreview)) {
    expect(within(preview).getByTestId('canvas-host').dataset.frameloop).toBe('demand')
    expect(within(preview).getByTestId('orbit-controls').dataset.autoRotate).toBe('false')
  }

  fireEvent.pointerLeave(sunCard)
  expect(within(sunPreview).getByTestId('canvas-host').dataset.frameloop).toBe('demand')
  expect(within(sunPreview).getByTestId('orbit-controls').dataset.autoRotate).toBe('false')

  // Focusing the card's Preview button promotes only that card; blurring outside returns to demand.
  const sunButton = screen.getByRole('button', { name: 'Preview sun' })
  fireEvent.focus(sunButton)
  expect(within(sunPreview).getByTestId('canvas-host').dataset.frameloop).toBe('always')
  expect(within(sunPreview).getByTestId('orbit-controls').dataset.autoRotate).toBe('true')

  // Internal focus movement inside the same card keeps it engaged.
  fireEvent.blur(sunButton, { relatedTarget: sunPreview })
  expect(within(sunPreview).getByTestId('canvas-host').dataset.frameloop).toBe('always')

  fireEvent.blur(sunButton, { relatedTarget: document.body })
  expect(within(sunPreview).getByTestId('canvas-host').dataset.frameloop).toBe('demand')
  expect(within(sunPreview).getByTestId('orbit-controls').dataset.autoRotate).toBe('false')
})

it('returns TierPreview cards to demand after pointer click or touch tap on Preview button, while preserving Tab engagement', () => {
  render(<Systems />)
  const sunPreview = screen.getByRole('img', { name: 'sun body preview' })
  const sunCard = sunPreview.closest('.bg-gray-800')
  const sunButton = screen.getByRole('button', { name: 'Preview sun' })

  // Mouse hover -> pointerDown + focus on Preview button -> pointer leaves while button retains DOM focus.
  fireEvent.pointerEnter(sunCard, { pointerType: 'mouse' })
  expect(within(sunPreview).getByTestId('canvas-host').dataset.frameloop).toBe('always')

  fireEvent.pointerDown(sunButton, { pointerType: 'mouse' })
  fireEvent.mouseDown(sunButton)
  sunButton.focus()
  fireEvent.focus(sunButton)
  expect(document.activeElement).toBe(sunButton)
  expect(within(sunPreview).getByTestId('canvas-host').dataset.frameloop).toBe('always')

  fireEvent.pointerLeave(sunCard, { pointerType: 'mouse' })
  expect(document.activeElement).toBe(sunButton)
  expect(within(sunPreview).getByTestId('canvas-host').dataset.frameloop).toBe('demand')
  expect(within(sunPreview).getByTestId('orbit-controls').dataset.autoRotate).toBe('false')

  // Full pointer click on Preview button followed by pointerLeave also returns to demand.
  fireEvent.pointerEnter(sunCard, { pointerType: 'mouse' })
  fireEvent.pointerDown(sunButton, { pointerType: 'mouse' })
  fireEvent.focus(sunButton)
  fireEvent.click(sunButton)
  fireEvent.pointerLeave(sunCard, { pointerType: 'mouse' })
  expect(within(sunPreview).getByTestId('canvas-host').dataset.frameloop).toBe('demand')
  expect(within(sunPreview).getByTestId('orbit-controls').dataset.autoRotate).toBe('false')

  // Touch tap on Preview button does not stick in hover or focus engagement (even if focus stays on button).
  const planetPreview = screen.getByRole('img', { name: 'planet body preview' })
  const planetCard = planetPreview.closest('.bg-gray-800')
  const planetButton = screen.getByRole('button', { name: 'Preview planet' })
  fireEvent.pointerEnter(planetCard, { pointerType: 'touch' })
  fireEvent.pointerDown(planetButton, { pointerType: 'touch' })
  planetButton.focus()
  fireEvent.focus(planetButton)
  fireEvent.pointerUp(planetButton, { pointerType: 'touch' })
  fireEvent.pointerLeave(planetCard, { pointerType: 'touch' })
  expect(document.activeElement).toBe(planetButton)
  expect(within(planetPreview).getByTestId('canvas-host').dataset.frameloop).toBe('demand')
  expect(within(planetPreview).getByTestId('orbit-controls').dataset.autoRotate).toBe('false')

  // Subsequent keyboard Tab navigation engages the focused card and keeps internal transitions engaged.
  fireEvent.keyDown(document, { key: 'Tab' })
  sunButton.focus()
  fireEvent.focus(sunButton)
  expect(within(sunPreview).getByTestId('canvas-host').dataset.frameloop).toBe('always')
  expect(within(sunPreview).getByTestId('orbit-controls').dataset.autoRotate).toBe('true')

  fireEvent.blur(sunButton, { relatedTarget: sunPreview })
  expect(within(sunPreview).getByTestId('canvas-host').dataset.frameloop).toBe('always')

  // Clicking an already keyboard-focused button transitions back to pointer modality so leave returns to demand.
  fireEvent.pointerEnter(sunCard, { pointerType: 'mouse' })
  fireEvent.pointerDown(sunButton, { pointerType: 'mouse' })
  fireEvent.click(sunButton)
  fireEvent.pointerLeave(sunCard, { pointerType: 'mouse' })
  expect(within(sunPreview).getByTestId('canvas-host').dataset.frameloop).toBe('demand')
  expect(within(sunPreview).getByTestId('orbit-controls').dataset.autoRotate).toBe('false')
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

it('keeps cards still when the OS asks for reduced motion, even on hover or focus', () => {
  state.reducedMotion = true
  render(<Systems />)
  const sunPreview = screen.getByRole('img', { name: 'sun body preview' })
  const sunCard = sunPreview.closest('.bg-gray-800')
  fireEvent.pointerEnter(sunCard)
  fireEvent.focus(screen.getByRole('button', { name: 'Preview sun' }))
  for (const preview of tierPreviews()) {
    expect(within(preview).getByTestId('canvas-host').dataset.frameloop).toBe('demand')
    expect(within(preview).getByTestId('orbit-controls').dataset.autoRotate).toBe('false')
  }
})

it('follows the shared Pause motion choice, which wins over the OS setting', () => {
  window.localStorage.setItem('celestial-motion-paused', 'true')
  const { unmount } = render(<Systems />)
  const showcaseRegion = screen.getByRole('region', { name: 'Celestial system preview' })
  const sunPreview = screen.getByRole('img', { name: 'sun body preview' })
  fireEvent.pointerEnter(sunPreview.closest('.bg-gray-800'))
  expect(within(showcaseRegion).getByTestId('canvas-host').dataset.frameloop).toBe('demand')
  expect(within(sunPreview).getByTestId('canvas-host').dataset.frameloop).toBe('demand')
  expect(within(sunPreview).getByTestId('orbit-controls').dataset.autoRotate).toBe('false')
  unmount()

  window.localStorage.setItem('celestial-motion-paused', 'false')
  state.reducedMotion = true
  render(<Systems />)
  const resumedShowcase = screen.getByRole('region', { name: 'Celestial system preview' })
  const resumedSun = screen.getByRole('img', { name: 'sun body preview' })
  expect(within(resumedShowcase).getByTestId('canvas-host').dataset.frameloop).toBe('always')
  expect(within(resumedSun).getByTestId('canvas-host').dataset.frameloop).toBe('demand')
  fireEvent.pointerEnter(resumedSun.closest('.bg-gray-800'))
  expect(within(resumedSun).getByTestId('canvas-host').dataset.frameloop).toBe('always')
  expect(within(resumedSun).getByTestId('orbit-controls').dataset.autoRotate).toBe('true')
  window.localStorage.clear()
})

it('resets hover and focus engagement when a TierPreview card becomes inactive', () => {
  const { rerender } = render(<Systems />)
  const sunPreview = screen.getByRole('img', { name: 'sun body preview' })
  const sunCard = sunPreview.closest('.bg-gray-800')

  fireEvent.pointerEnter(sunCard)
  fireEvent.focus(screen.getByRole('button', { name: 'Preview sun' }))
  expect(within(sunPreview).getByTestId('canvas-host').dataset.frameloop).toBe('always')

  state.canvas = { active: false, nearView: true }
  rerender(<Systems />)
  expect(within(sunPreview).getByTestId('canvas-host').dataset.frameloop).toBe('demand')

  // Returning to active must stay demand-rendered rather than stuck in always.
  state.canvas = { active: true, nearView: true }
  rerender(<Systems />)
  expect(within(sunPreview).getByTestId('canvas-host').dataset.frameloop).toBe('demand')
  expect(within(sunPreview).getByTestId('orbit-controls').dataset.autoRotate).toBe('false')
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
