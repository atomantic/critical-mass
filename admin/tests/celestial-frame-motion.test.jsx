import React from 'react'
import { fireEvent, render } from '@testing-library/react'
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
import HierarchicalOrbit from '../src/components/celestial/HierarchicalOrbit'
import { createLivePrice } from '../src/components/celestial/livePrice'
import { TP_GLOW_BOOST, getBodySize, getIncomingOrderSize, getTpProximity, isClickWithoutDrag } from '../src/components/celestial/celestialConstants'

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

// Issue #3080: a body's glow brightens as the live price nears its take-profit.
// The price reaches the glow through a stable cell read per frame, so a tick
// writes the shader uniform without a React render.
const tpBody = { id: 'tp', tier: 'nebula', costBasis: 10, avgPrice: 100, tpPrice: 110, tpOrderId: 'tp-1' }

function mountGlowingBody(body, live) {
  let renders = 0
  const { container } = render(
    <React.Profiler id="body" onRender={() => { renders += 1 }}>
      <CelestialBody body={body} onHover={() => {}} maxUsdcDeployed={100} livePrice={live} />
    </React.Profiler>,
  )
  // jsdom elements stand in for the meshes the geometry's frame callbacks animate.
  container.querySelectorAll('mesh, group').forEach(el => { el.rotation = { x: 0, y: 0, z: 0 }; el.material = {} })
  const [halo] = container.querySelectorAll('shadermaterial')
  halo.uniforms = { uIntensity: { value: 0 } }
  return { halo, renderCount: () => renders }
}

const runFrames = (state) => fiber.frames.forEach(frame => frame(state, 1 / 60))

it('tracks the live price in the glow uniform without re-rendering the body', () => {
  const live = createLivePrice(100)
  const { halo, renderCount } = mountGlowingBody(tpBody, live)
  const rendersAfterMount = renderCount()

  runFrames(running)
  const atCost = halo.uniforms.uIntensity.value
  expect(atCost).toBeGreaterThan(0)

  live.set(105)
  runFrames(running)
  expect(halo.uniforms.uIntensity.value).toBeCloseTo(atCost * (1 + TP_GLOW_BOOST * 0.5))

  live.set(125)
  runFrames(running)
  expect(halo.uniforms.uIntensity.value).toBeCloseTo(atCost * (1 + TP_GLOW_BOOST))

  expect(renderCount()).toBe(rendersAfterMount)
})

it('lights a satellite only as the price nears its take-profit', () => {
  const live = createLivePrice(90)
  const { halo } = mountGlowingBody({ ...tpBody, tier: 'satellite' }, live)
  runFrames(running)
  expect(halo.uniforms.uIntensity.value).toBe(0)
  live.set(110)
  runFrames(running)
  expect(halo.uniforms.uIntensity.value).toBeGreaterThan(0)
})

it('holds a paused glow steady between price ticks', () => {
  const live = createLivePrice(104)
  const { halo } = mountGlowingBody({ ...tpBody, tpOrderId: null }, live)
  const seen = new Set()
  // Without a TP the halo pulses on scene time, which a paused canvas never advances.
  for (const elapsedTime of [1, 5, 30]) {
    runFrames({ frameloop: 'demand', clock: { elapsedTime } })
    seen.add(halo.uniforms.uIntensity.value)
  }
  expect(seen.size).toBe(1)
})

it('scales the TP proximity from cost to target and ignores bodies without a live TP', () => {
  expect(getTpProximity(tpBody, 100)).toBe(0)
  expect(getTpProximity(tpBody, 95)).toBe(0)
  expect(getTpProximity(tpBody, 107.5)).toBeCloseTo(0.75)
  expect(getTpProximity(tpBody, 200)).toBe(1)
  expect(getTpProximity({ ...tpBody, tpOrderId: null }, 109)).toBe(0)
  expect(getTpProximity(tpBody, 0)).toBe(0)
  // A target at or below cost has no cost-to-target path: full brightness once reached.
  for (const tpPrice of [100, 95]) {
    const below = { ...tpBody, tpPrice }
    expect(getTpProximity(below, tpPrice - 1)).toBe(0)
    expect(getTpProximity(below, tpPrice)).toBe(1)
  }
})

it('sizes an incoming order by its notional on the body-size curve', () => {
  const small = getIncomingOrderSize({ size: '0.001', price: '50000' }, 1000)
  const large = getIncomingOrderSize({ size: '0.01', price: '50000' }, 1000)
  expect(small).toBeCloseTo(getBodySize(50, 1000))
  expect(large).toBeCloseTo(getBodySize(500, 1000))
  expect(getIncomingOrderSize({ sizeUsdc: 500 }, 1000)).toBeCloseTo(large)
})

it('marks recovery and manual targets with static shapes that add no motion', () => {
  const sat = { id: 's', tier: 'satellite', costBasis: 10, tpOrderId: 'tp-s', tpPrice: 110, avgPrice: 100 }
  const framesFor = (body) => {
    fiber.frames.length = 0
    const { container, unmount } = render(<HierarchicalOrbit bodies={[body]} onBodyHover={() => {}} maxUsdcDeployed={100} />)
    const marks = {
      dashed: container.querySelectorAll('linedashedmaterial').length,
      manual: container.querySelectorAll('mesh[name="manual-target-marker"]').length,
    }
    unmount()
    return { frames: fiber.frames.length, ...marks }
  }
  const markup = framesFor({ ...sat, targetMode: 'markup' })
  expect(markup).toMatchObject({ dashed: 0, manual: 0 })
  expect(framesFor({ ...sat, targetMode: 'recovery', recovery: { source: 'stranded' } })).toEqual({ ...markup, dashed: 1 })
  expect(framesFor({ ...sat, targetMode: 'manual' })).toEqual({ ...markup, manual: 1 })
})

it('selects a body on click, not its orbiting children', () => {
  const onBodySelect = vi.fn()
  const parent = { id: 'p', tier: 'satellite', costBasis: 20, tpOrderId: 'tp-p' }
  const child = { id: 'c', tier: 'satellite', costBasis: 10, tpOrderId: 'tp-c' }
  const { container } = render(<HierarchicalOrbit bodies={[parent, child]} onBodyHover={() => {}} onBodySelect={onBodySelect} maxUsdcDeployed={100} />)
  // Each orbit level wraps its own body in a clickable group.
  const clickable = [...container.querySelectorAll('group')].filter(g => g.parentElement?.tagName === 'GROUP' && g === g.parentElement.firstElementChild)
  fireEvent.click(clickable[0])
  expect(onBodySelect).toHaveBeenLastCalledWith(parent)
  expect(onBodySelect).toHaveBeenCalledTimes(1)
})

it('treats a camera drag that ends over a body as a drag, not a selection', () => {
  // R3F reports the pointer travel between press and release as `delta` (px).
  expect(isClickWithoutDrag({ delta: 0 })).toBe(true)
  expect(isClickWithoutDrag({ delta: 3 })).toBe(true)
  expect(isClickWithoutDrag({ delta: 40 })).toBe(false)
  expect(isClickWithoutDrag({})).toBe(true)
})

it('builds outline edges for a solid satellite but none for the wireframe one', () => {
  render(<SatelliteGeometry size={1} color="#ffffff" emissiveInt={0.2} />)
  expect(three.edges).toBe(3)
  three.edges = 0
  render(<SatelliteGeometry size={1} color="#ffffff" wireframe />)
  expect(three.edges).toBe(0)
})
