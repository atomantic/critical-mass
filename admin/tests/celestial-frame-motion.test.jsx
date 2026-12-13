import React from 'react'
import { render } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

// Issue #3008: celestial rotation advances by frame time, not frame count, so
// spin speed is the same on 60 Hz and 120/144 Hz displays, and a paused
// (demand-rendered) scene neither spins nor orbits when a camera drag redraws it. The
// wireframe satellite (an incoming order) builds no outline geometry.
const fiber = vi.hoisted(() => ({ frames: [] }))
vi.mock('@react-three/fiber', () => ({
  useFrame: (fn) => { fiber.frames.push(fn) },
}))
const three = vi.hoisted(() => ({ edges: 0 }))
vi.mock('three', async (importOriginal) => {
  const actual = await importOriginal()
  class CountingEdgesGeometry extends actual.EdgesGeometry {
    constructor(...args) { super(...args); three.edges += 1 }
  }
  return { ...actual, EdgesGeometry: CountingEdgesGeometry }
})

import { motionStep, motionTime, seekMotionTime } from '../src/components/celestial/frameMotion'
import CelestialBody from '../src/components/celestial/CelestialBody'
import IncomingOrder from '../src/components/celestial/IncomingOrder'
import SatelliteGeometry from '../src/components/celestial/SatelliteGeometry'

beforeEach(() => {
  fiber.frames.length = 0
  three.edges = 0
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => vi.restoreAllMocks())

const running = { frameloop: 'always', clock: { elapsedTime: 0 } }
const paused = { frameloop: 'demand', clock: { elapsedTime: 0 } }

it('scales motion to 60 Hz frames, clamps stalls, and stops while demand-rendered', () => {
  expect(motionStep(running, 1 / 60)).toBeCloseTo(1)
  expect(motionStep(running, 1 / 120)).toBeCloseTo(0.5)
  expect(motionStep(running, 2)).toBeCloseTo(3)
  expect(motionStep(running, -1)).toBe(0)
  expect(motionStep(paused, 1 / 60)).toBe(0)
})

it('runs the scene animation clock only on running frames, so paused redraws hold still', () => {
  const clock = { elapsedTime: 10 }
  const at = (elapsedTime, frameloop) => { clock.elapsedTime = elapsedTime; return motionTime({ frameloop, clock }) }
  expect(at(10, 'always')).toBe(0)
  expect(at(10.016, 'always')).toBeCloseTo(0.016)
  expect(at(10.032, 'always')).toBeCloseTo(0.032)
  // Paused: a camera drag 30 s later redraws, but nothing moves.
  expect(at(40, 'demand')).toBeCloseTo(0.032)
  expect(at(40.5, 'demand')).toBeCloseTo(0.032)
  // Resumed: picks up where it stopped; a long gap counts as one clamped frame.
  expect(at(60, 'always')).toBeCloseTo(0.082)
  // A posed paused scene reads the sought time on its next redraw.
  seekMotionTime({ clock }, 90)
  expect(at(61, 'demand')).toBe(90)
  // A manually advanced canvas keeps the caller's own timeline.
  expect(motionTime({ frameloop: 'never', clock: { elapsedTime: 4 } })).toBe(4)
})

it('keeps an incoming order still on its orbit while paused', () => {
  const { container } = render(<IncomingOrder order={{ orderId: 'o1' }} index={0} total={1} />)
  // jsdom renders the groups as unknown elements; give them what the frame writes.
  const [group, body] = container.querySelectorAll('group')
  const positions = []
  group.position = { set: (...xyz) => positions.push(xyz) }
  body.traverse = () => {}
  body.rotation = { x: 0, y: 0 }
  const clock = { elapsedTime: 0 }
  const orbit = fiber.frames[0]
  for (const t of [0, 0.016, 5, 20]) {
    clock.elapsedTime = t
    orbit({ frameloop: t < 0.02 ? 'always' : 'demand', clock }, 0.016)
  }
  expect(positions[2]).toEqual(positions[1])
  expect(positions[3]).toEqual(positions[1])
  expect(positions[1]).not.toEqual(positions[0])
})

// Render a plain-sphere body, run its self-rotation frame callback `frames`
// times at `hz`, and return how far it turned. In jsdom the body's <mesh> ref
// is an unknown DOM element, so it is given a rotation to write to.
function spinFor(state, hz, frames) {
  const { container, unmount } = render(<CelestialBody body={{ id: 'a', tier: 'nebula', costBasis: 10 }} onHover={() => {}} maxUsdcDeployed={100} />)
  const mesh = container.querySelector('mesh')
  mesh.rotation = { y: 0 }
  const spin = fiber.frames[0]
  for (let i = 0; i < frames; i++) spin(state, 1 / hz)
  unmount()
  return mesh.rotation.y
}

it('spins a body the same amount per second at 60 Hz and 144 Hz, and not at all when paused', () => {
  const at60 = spinFor(running, 60, 60)
  fiber.frames.length = 0
  const at144 = spinFor(running, 144, 144)
  expect(at60).toBeCloseTo(0.3)
  expect(at144).toBeCloseTo(at60)
  fiber.frames.length = 0
  expect(spinFor(paused, 60, 60)).toBe(0)
})

it('builds outline edges for a solid satellite but none for the wireframe one', () => {
  render(<SatelliteGeometry size={1} color="#ffffff" emissiveInt={0.2} />)
  expect(three.edges).toBe(3)
  three.edges = 0
  render(<SatelliteGeometry size={1} color="#ffffff" wireframe />)
  expect(three.edges).toBe(0)
})
