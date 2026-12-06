import React from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

// The celestial card defaults to the lightweight 2D SVG miniature and only
// loads the 3D WebGL canvas after the operator opts in via "3D View" and the
// card is in view with content.
const state = vi.hoisted(() => ({ canvas: { active: false, everInView: false }, loadScene: vi.fn() }))

vi.mock('@react-three/fiber', () => ({
  useFrame: () => {},
  useThree: (selector) => selector({ camera: { fov: 45 }, size: { width: 800, height: 500 }, invalidate() {} }),
  Canvas: ({ children, frameloop }) => <div data-testid="canvas-host" data-frameloop={frameloop}>{children}</div>,
}))
vi.mock('../src/components/celestial/CelestialScene', () => {
  state.loadScene()
  return { default: () => null }
})
vi.mock('../src/hooks/useCanvasActive', () => ({
  default: () => state.canvas,
  useCanvasActive: () => state.canvas,
}))

import CelestialVisualization from '../src/components/celestial/CelestialVisualization'

const celestial = { enabled: true, bodies: [{ id: 'a', tier: 'sun', costBasis: 100 }, { id: 'b', tier: 'planet', costBasis: 50 }] }

beforeEach(() => {
  window.matchMedia = vi.fn(() => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  window.localStorage.clear()
  state.loadScene.mockClear()
})
afterEach(() => { delete window.matchMedia })

it('renders the 2D SVG miniature by default and loads the 3D scene only after opting into 3D View while in view', async () => {
  state.canvas = { active: true, everInView: true }
  const { rerender } = render(<CelestialVisualization celestial={{ bodies: [] }} />)
  expect(screen.getByText('No celestial bodies yet')).toBeTruthy()
  expect(screen.getByRole('button', { name: '3D View' }).disabled).toBe(true)
  expect(screen.queryByTestId('canvas-host')).toBeNull()
  expect(state.loadScene).not.toHaveBeenCalled()

  // With bodies and even while in view, default mode stays 2D SVG with zero WebGL load.
  rerender(<CelestialVisualization celestial={celestial} />)
  const svg = screen.getByRole('img', { name: 'Celestial system: 1 sun, 1 planet' })
  expect(svg.tagName.toLowerCase()).toBe('svg')
  expect(screen.queryByTestId('canvas-host')).toBeNull()
  expect(state.loadScene).not.toHaveBeenCalled()

  // Opting into 3D View while off-screen still waits for visibility before loading WebGL.
  state.canvas = { active: false, everInView: false }
  rerender(<CelestialVisualization celestial={celestial} />)
  const toggle3d = screen.getByRole('button', { name: '3D View' })
  expect(toggle3d.getAttribute('aria-pressed')).toBe('false')
  fireEvent.click(toggle3d)
  expect(toggle3d.getAttribute('aria-pressed')).toBe('true')
  expect(screen.queryByTestId('canvas-host')).toBeNull()
  expect(state.loadScene).not.toHaveBeenCalled()

  // Coming into view with 3D View enabled loads the 3D scene once.
  state.canvas = { active: true, everInView: true }
  rerender(<CelestialVisualization celestial={{ bodies: [] }} pendingOrders={[{ side: 'buy', status: 'open' }]} />)
  expect((await screen.findByTestId('canvas-host')).dataset.frameloop).toBe('always')
  expect(state.loadScene).toHaveBeenCalledTimes(1)

  // Leaving the viewport drops frameloop to demand.
  state.canvas = { active: false, everInView: true }
  rerender(<CelestialVisualization celestial={celestial} />)
  expect(screen.getByTestId('canvas-host').dataset.frameloop).toBe('demand')

  // Toggling 3D View off returns to the 2D SVG miniature and unmounts the WebGL canvas.
  fireEvent.click(toggle3d)
  expect(toggle3d.getAttribute('aria-pressed')).toBe('false')
  expect(screen.queryByTestId('canvas-host')).toBeNull()
  expect(screen.getByRole('img', { name: 'Celestial system: 1 sun, 1 planet' }).tagName.toLowerCase()).toBe('svg')
})
