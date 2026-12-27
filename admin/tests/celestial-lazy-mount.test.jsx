import React from 'react'
import { render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

// The fund-system card creates its WebGL canvas only once it has been seen, so a
// page of fund cards doesn't open a GPU context per card up front.
const state = vi.hoisted(() => ({ canvas: { active: false, nearView: false }, loadScene: vi.fn(), sceneActive: undefined, sceneReducedMotion: undefined }))

vi.mock('@react-three/fiber', () => ({
  useFrame: () => {},
  useThree: (selector) => selector({ camera: { fov: 45 }, size: { width: 800, height: 500 }, invalidate() {} }),
  Canvas: ({ children, frameloop }) => <div data-testid="canvas-host" data-frameloop={frameloop}>{children}</div>,
}))
vi.mock('../src/components/celestial/CelestialScene', () => {
  state.loadScene()
  return { default: ({ active, reducedMotion }) => { state.sceneActive = active; state.sceneReducedMotion = reducedMotion; return null } }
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
})
afterEach(() => { delete window.matchMedia })

it('loads the scene only after a card with content has been in view', async () => {
  state.canvas = { active: true, nearView: true }
  const { rerender } = render(<CelestialVisualization celestial={{ bodies: [] }} />)
  expect(screen.getByText('No celestial bodies yet')).toBeTruthy()
  expect(screen.queryByTestId('canvas-host')).toBeNull()
  expect(state.loadScene).not.toHaveBeenCalled()

  state.canvas = { active: false, nearView: false }
  rerender(<CelestialVisualization celestial={{ ...celestial }} />)
  expect(screen.getByText(/sun/)).toBeTruthy()
  expect(screen.queryByTestId('canvas-host')).toBeNull()
  expect(state.loadScene).not.toHaveBeenCalled()

  state.canvas = { active: true, nearView: true }
  rerender(<CelestialVisualization celestial={{ bodies: [] }} pendingOrders={[{ side: 'buy', status: 'open' }]} />)
  expect((await screen.findByTestId('canvas-host')).dataset.frameloop).toBe('always')
  expect(state.loadScene).toHaveBeenCalledTimes(1)

  state.canvas = { active: false, nearView: true }
  rerender(<CelestialVisualization celestial={celestial} />)
  expect(screen.getByTestId('canvas-host').dataset.frameloop).toBe('demand')

  // Scrolled far away: the canvas unmounts so its WebGL context is released,
  // and it mounts again when the card comes back near the viewport.
  // (A fresh props object each time: the card is memoized.)
  state.canvas = { active: false, nearView: false }
  rerender(<CelestialVisualization celestial={{ ...celestial }} />)
  expect(screen.queryByTestId('canvas-host')).toBeNull()
  state.canvas = { active: true, nearView: true }
  rerender(<CelestialVisualization celestial={{ ...celestial }} />)
  expect((await screen.findByTestId('canvas-host')).dataset.frameloop).toBe('always')
})

it('forwards canvasActive state changes through CelestialCanvas to CelestialScene', async () => {
  state.sceneActive = undefined
  state.canvas = { active: true, nearView: true }
  const { rerender } = render(<CelestialVisualization celestial={{ ...celestial }} />)
  await screen.findByTestId('canvas-host')
  expect(state.sceneActive).toBe(true)

  state.canvas = { active: false, nearView: true }
  rerender(<CelestialVisualization celestial={{ ...celestial }} />)
  expect(screen.getByTestId('canvas-host').dataset.frameloop).toBe('demand')
  expect(state.sceneActive).toBe(false)

  state.canvas = { active: true, nearView: true }
  rerender(<CelestialVisualization celestial={{ ...celestial }} />)
  expect(screen.getByTestId('canvas-host').dataset.frameloop).toBe('always')
  expect(state.sceneActive).toBe(true)
})

it('passes reducedMotion={true} and active={false} through CelestialCanvas when canvas is inactive', async () => {
  state.sceneActive = undefined
  state.sceneReducedMotion = undefined
  state.canvas = { active: false, nearView: true }
  const { rerender } = render(<CelestialVisualization celestial={{ ...celestial }} />)
  expect((await screen.findByTestId('canvas-host')).dataset.frameloop).toBe('demand')
  expect(state.sceneActive).toBe(false)
  expect(state.sceneReducedMotion).toBe(true)

  state.canvas = { active: true, nearView: true }
  rerender(<CelestialVisualization celestial={{ ...celestial }} />)
  expect(screen.getByTestId('canvas-host').dataset.frameloop).toBe('always')
  expect(state.sceneActive).toBe(true)
  expect(state.sceneReducedMotion).toBe(false)
})
