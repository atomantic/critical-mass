import { useEffect, useRef } from 'react'
import { act, fireEvent, render, renderHook, screen, cleanup as unmountRendered } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

// Issue #539: the celestial visualization honours prefers-reduced-motion, gives
// the operator a persisted pause control, and names its <canvas>.
const fiber = vi.hoisted(() => ({ canvasProps: [], scene: [], controls: [], useFrame: null }))
fiber.useFrame = vi.fn()
vi.mock('@react-three/fiber', () => ({
  useFrame: (...args) => fiber.useFrame(...args),
  useThree: (selector) => selector({ camera: { fov: 45 }, size: { width: 800, height: 500 }, invalidate() {} }),
  Canvas: ({ children, onCreated, frameloop }) => {
    fiber.canvasProps.push({ frameloop })
    const hostRef = useRef(null)
    useEffect(() => {
      const gl = { setClearColor() {}, domElement: document.createElement('canvas') }
      hostRef.current.appendChild(gl.domElement)
      onCreated({ gl })
    }, []) // eslint-disable-line react-hooks/exhaustive-deps
    return <div ref={hostRef} data-testid="canvas-host" data-frameloop={frameloop}>{children}</div>
  },
}))
vi.mock('../src/components/celestial/CelestialScene', () => ({
  default: (props) => { fiber.scene.push(props.reducedMotion); return null },
}))
vi.mock('../src/hooks/useCanvasActive', () => ({
  default: () => ({ active: true, nearView: true }),
  useCanvasActive: () => ({ active: true, nearView: true }),
}))

import CelestialVisualization from '../src/components/celestial/CelestialVisualization'
import useReducedMotion from '../src/hooks/useReducedMotion'

const celestial = { enabled: true, bodies: [{ id: 'a', tier: 'sun', costBasis: 100 }, { id: 'b', tier: 'planet', costBasis: 50 }, { id: 'c', tier: 'planet', costBasis: 40 }] }
let osReduced
let listeners
const stubMatchMedia = () => {
  listeners = new Set()
  window.matchMedia = vi.fn(() => ({
    matches: osReduced,
    addEventListener: (_e, fn) => listeners.add(fn),
    removeEventListener: (_e, fn) => listeners.delete(fn),
  }))
}
beforeEach(() => {
  osReduced = false
  stubMatchMedia()
  window.localStorage.clear()
  fiber.canvasProps.length = 0
  fiber.scene.length = 0
})
afterEach(() => { delete window.matchMedia })

it('defaults to paused, demand-driven rendering when the OS prefers reduced motion', async () => {
  osReduced = true
  render(<CelestialVisualization celestial={celestial} />)
  const toggle = screen.getByRole('button', { name: 'Paused' })
  expect(toggle.getAttribute('aria-pressed')).toBe('true')
  expect((await screen.findByTestId('canvas-host')).dataset.frameloop).toBe('demand')
  expect(fiber.scene.at(-1)).toBe(true)
})

it('animates by default and lets the operator pause, persisting the explicit choice over the OS preference', async () => {
  render(<CelestialVisualization celestial={celestial} />)
  expect((await screen.findByTestId('canvas-host')).dataset.frameloop).toBe('always')
  const toggle = screen.getByRole('button', { name: 'Pause motion' })
  expect(toggle.getAttribute('aria-pressed')).toBe('false')
  expect(fiber.scene.at(-1)).toBe(false)

  fireEvent.click(toggle)
  expect(screen.getByRole('button', { name: 'Paused' }).getAttribute('aria-pressed')).toBe('true')
  expect((await screen.findByTestId('canvas-host')).dataset.frameloop).toBe('demand')
  expect(window.localStorage.getItem('celestial-motion-paused')).toBe('true')
  unmountRendered()

  // A stored "false" beats an OS preference for reduced motion on the next visit.
  window.localStorage.setItem('celestial-motion-paused', 'false')
  osReduced = true
  render(<CelestialVisualization celestial={celestial} />)
  expect(screen.getByRole('button', { name: 'Pause motion' }).getAttribute('aria-pressed')).toBe('false')
  expect((await screen.findByTestId('canvas-host')).dataset.frameloop).toBe('always')
})

it('pausing one card pauses every mounted card at once, and resuming resumes them all', async () => {
  render(<><CelestialVisualization celestial={celestial} /><CelestialVisualization celestial={celestial} /></>)
  await screen.findAllByTestId('canvas-host')
  const frameloops = () => screen.getAllByTestId('canvas-host').map(host => host.dataset.frameloop)
  expect(frameloops()).toEqual(['always', 'always'])

  fireEvent.click(screen.getAllByRole('button', { name: 'Pause motion' })[0])
  expect(screen.getAllByRole('button', { name: 'Paused' })).toHaveLength(2)
  expect(frameloops()).toEqual(['demand', 'demand'])

  fireEvent.click(screen.getAllByRole('button', { name: 'Paused' })[1])
  expect(screen.getAllByRole('button', { name: 'Pause motion' })).toHaveLength(2)
  expect(frameloops()).toEqual(['always', 'always'])
})

it('follows a pause chosen in another tab', async () => {
  render(<CelestialVisualization celestial={celestial} />)
  expect((await screen.findByTestId('canvas-host')).dataset.frameloop).toBe('always')
  act(() => {
    window.localStorage.setItem('celestial-motion-paused', 'true')
    window.dispatchEvent(new StorageEvent('storage', { key: 'celestial-motion-paused' }))
  })
  expect(screen.getByRole('button', { name: 'Paused' })).toBeTruthy()
})

it('still pauses every card when storage refuses to save the choice', async () => {
  const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('QuotaExceededError') })
  render(<><CelestialVisualization celestial={celestial} /><CelestialVisualization celestial={celestial} /></>)
  await screen.findAllByTestId('canvas-host')
  fireEvent.click(screen.getAllByRole('button', { name: 'Pause motion' })[0])
  expect(screen.getAllByRole('button', { name: 'Paused' })).toHaveLength(2)
  setItem.mockRestore()
  // A preference saved from another tab replaces the unsaved one.
  act(() => { window.dispatchEvent(new StorageEvent('storage', { key: null })) })
  expect(screen.getAllByRole('button', { name: 'Pause motion' })).toHaveLength(2)
})

it('renders and pauses when the browser blocks localStorage, ignoring sessionStorage events', async () => {
  const blocked = vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => { throw new Error('SecurityError') })
  render(<><CelestialVisualization celestial={celestial} /><CelestialVisualization celestial={celestial} /></>)
  await screen.findAllByTestId('canvas-host')
  fireEvent.click(screen.getAllByRole('button', { name: 'Pause motion' })[0])
  expect(screen.getAllByRole('button', { name: 'Paused' })).toHaveLength(2)
  act(() => { window.dispatchEvent(new StorageEvent('storage', { key: null, storageArea: window.sessionStorage })) })
  expect(screen.getAllByRole('button', { name: 'Paused' })).toHaveLength(2)
  blocked.mockRestore()
  act(() => { window.dispatchEvent(new StorageEvent('storage', { key: null, storageArea: window.localStorage })) })
  expect(screen.getAllByRole('button', { name: 'Pause motion' })).toHaveLength(2)
})

it('names the real canvas element from the tier and order counts', async () => {
  render(<CelestialVisualization celestial={celestial} pendingOrders={[{ side: 'buy', status: 'open' }]} />)
  const canvas = await screen.findByRole('img', { name: /^Celestial system:/ })
  expect(canvas.tagName).toBe('CANVAS')
  expect(canvas.getAttribute('aria-label')).toBe('Celestial system: 1 sun, 2 planet, 1 incoming buy order')
})

// Issue #3080: the click-to-filter has a keyboard path: a body picker under the scene.
it('lets the keyboard pick a body to filter Open Orders, and clear it', async () => {
  const withTps = { bodies: [
    { id: 'a', tier: 'sun', costBasis: 100, tpOrderId: 'tp-a', avgPrice: 100, tpPrice: 110 },
    { id: 'b', tier: 'planet', costBasis: 50, tpOrderId: 'tp-b', avgPrice: 90, tpPrice: 99 },
    { id: 'c', tier: 'planet', costBasis: 40 },
  ] }
  const onBodySelect = vi.fn()
  const { rerender } = render(<CelestialVisualization celestial={withTps} onBodySelect={onBodySelect} selectedTpOrderId="" />)
  const picker = screen.getByRole('combobox', { name: 'Filter Open Orders by body' })
  // Only bodies with a resting TP are offered.
  expect([...picker.options].map(o => o.value)).toEqual(['', 'tp-a', 'tp-b'])
  fireEvent.change(picker, { target: { value: 'tp-b' } })
  expect(onBodySelect).toHaveBeenLastCalledWith(withTps.bodies[1])

  rerender(<CelestialVisualization celestial={withTps} onBodySelect={onBodySelect} selectedTpOrderId="tp-b" />)
  expect(picker.value).toBe('tp-b')
  fireEvent.change(picker, { target: { value: '' } })
  // Toggling the selected body off clears the filter.
  expect(onBodySelect).toHaveBeenLastCalledWith(withTps.bodies[1])
})

it('offers no body picker where bodies are not selectable (Overview cards)', () => {
  render(<CelestialVisualization celestial={celestial} />)
  expect(screen.queryByRole('combobox')).toBeNull()
})

it('does not use window.confirm or alert when toggling', () => {
  const confirm = vi.spyOn(window, 'confirm').mockImplementation(() => true)
  const alert = vi.spyOn(window, 'alert').mockImplementation(() => {})
  render(<CelestialVisualization celestial={celestial} />)
  fireEvent.click(screen.getByRole('button', { name: 'Pause motion' }))
  expect(confirm).not.toHaveBeenCalled()
  expect(alert).not.toHaveBeenCalled()
})

it('useReducedMotion follows live preference changes and unsubscribes on unmount', () => {
  const { result, unmount } = renderHook(() => useReducedMotion())
  expect(result.current).toBe(false)
  expect(listeners.size).toBe(1)
  act(() => { listeners.forEach(fn => fn({ matches: true })) })
  expect(result.current).toBe(true)
  unmount()
  expect(listeners.size).toBe(0)
})
