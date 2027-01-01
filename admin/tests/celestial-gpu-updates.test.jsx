import React from 'react'
import * as THREE from 'three'
import { act, createRoot, extend, flushSync } from '@react-three/fiber'
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import BloomEffect from '../src/components/celestial/BloomEffect'
import CelestialScene from '../src/components/celestial/CelestialScene'
import Starfield from '../src/components/celestial/Starfield'

// Issue #3007: these run the real R3F reconciler (only the WebGL renderer is a
// stub), because the bugs were in how R3F applies props to live three objects.
import FresnelGlow from '../src/components/celestial/FresnelGlow'
import SunGeometry from '../src/components/celestial/SunGeometry'
import HypergiantGeometry from '../src/components/celestial/HypergiantGeometry'
import HierarchicalOrbit from '../src/components/celestial/HierarchicalOrbit'

extend(THREE)

let root
let store

beforeEach(async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const canvas = document.createElement('canvas')
  root = createRoot(canvas)
  await root.configure({
    gl: { domElement: canvas, render() {}, setSize() {}, setPixelRatio() {}, getPixelRatio: () => 1, xr: { addEventListener() {}, removeEventListener() {} } },
    frameloop: 'never',
    size: { width: 100, height: 100, top: 0, left: 0 },
  })
})

afterEach(async () => {
  await act(async () => root.unmount())
})

const show = async (node) => {
  await act(async () => { flushSync(() => { store = root.render(node) }) })
}

// With frameloop="never" the clock reads the timestamp handed to advance()
const tick = (seconds) => act(async () => { store.getState().advance(seconds) })

const collect = (predicate) => {
  const found = []
  store.getState().scene.traverse((object) => { if (predicate(object)) found.push(object) })
  return found
}
const shaderMaterials = () => collect(o => o.material?.isShaderMaterial).map(o => o.material)

it.each([
  ['sun', SunGeometry],
  ['hypergiant', HypergiantGeometry],
])('advances uTime on the live %s surface material', async (_name, Geometry) => {
  await show(<Geometry size={1} />)
  const surface = shaderMaterials().find(m => m.uniforms.uTime)
  await tick(4)
  expect(surface.uniforms.uTime.value).toBe(4)
  await tick(9)
  expect(surface.uniforms.uTime.value).toBe(9)
})

it('pulses the live glow material and applies changed glow props', async () => {
  await show(<FresnelGlow size={1} color="#ff0000" power={2} intensity={0.5} pulse={0.2} pulseSpeed={1} />)
  const [material] = shaderMaterials()
  await tick(Math.PI / 2)
  expect(material.uniforms.uIntensity.value).toBeCloseTo(0.7)

  await show(<FresnelGlow size={1} color="#00ff00" power={3} intensity={0.9} />)
  await tick(5)
  expect(material.uniforms.uIntensity.value).toBe(0.9)
  expect(material.uniforms.uPower.value).toBe(3)
  expect(material.uniforms.uColor.value.getHexString()).toBe('00ff00')
})

const system = (costBasis) => [
  { id: 'a', tier: 'black_hole', costBasis },
  { id: 'b', tier: 'galaxy', costBasis: costBasis / 2 },
  { id: 'c', tier: 'nebula', costBasis: costBasis / 4 },
  { id: 'd', tier: 'nebula', costBasis: costBasis / 4 },
]

const vertexGeometries = () => collect(o => o.isPoints || o.isLine).map(o => o.geometry)

// Names each vertex layer by object type and the attributes it carries
const layerNames = (geometries) => geometries.map(g => Object.keys(g.attributes).sort().join('+')).sort()
const LAYERS = [
  'color+position', // galaxy dust
  'color+position', // nebula cloud
  'color+position', // nebula cloud
  'color+position+size', // galaxy arms
  'position', // galaxy orbit ring
  'position', // nebula orbit ring
]

it('renders the bloom pass into multisampled targets', async () => {
  const addPass = vi.spyOn(EffectComposer.prototype, 'addPass')
  await show(<BloomEffect />)
  const composer = addPass.mock.contexts[0]
  addPass.mockRestore()
  expect(composer.renderTarget1.samples).toBe(4)
  expect(composer.renderTarget2.samples).toBe(4)
})

it('renders the bloom pass with 0 samples when configured for compact previews', async () => {
  const addPass = vi.spyOn(EffectComposer.prototype, 'addPass')
  await show(<BloomEffect samples={0} />)
  const composer = addPass.mock.contexts[0]
  addPass.mockRestore()
  expect(composer.renderTarget1.samples).toBe(0)
  expect(composer.renderTarget2.samples).toBe(0)
})

it('reuses cached Starfield position and color buffers across mounts with identical props', async () => {
  await show(<Starfield radius={60} depth={50} count={120} factor={3.2} saturation={0.15} seed={1} />)
  const [firstGeometry] = vertexGeometries()
  const firstPositions = firstGeometry.attributes.position.array
  const firstColors = firstGeometry.attributes.color.array
  expect(firstPositions).toBeInstanceOf(Float32Array)
  expect(firstColors).toBeInstanceOf(Float32Array)
  expect(firstPositions).toHaveLength(360)
  expect(firstColors).toHaveLength(360)

  await show(null)
  await show(<Starfield radius={60} depth={50} count={120} factor={1.5} saturation={0.15} seed={1} />)
  const [secondGeometry] = vertexGeometries()
  expect(secondGeometry.attributes.position.array).toBe(firstPositions)
  expect(secondGeometry.attributes.color.array).toBe(firstColors)

  await show(<Starfield radius={60} depth={50} count={120} factor={3.2} saturation={0.15} seed={2} />)
  const [differentGeometry] = vertexGeometries()
  expect(differentGeometry.attributes.position.array).not.toBe(firstPositions)
  expect(differentGeometry.attributes.color.array).not.toBe(firstColors)
})

it('skips BloomEffect and mounts a single 500-star layer in compact CelestialScene mode', async () => {
  const addPass = vi.spyOn(EffectComposer.prototype, 'addPass')
  try {
    await show(<CelestialScene bodies={[]} reducedMotion compact />)
    expect(addPass).not.toHaveBeenCalled()

    const starLayers = collect(o => o.isPoints)
    expect(starLayers).toHaveLength(1)
    expect(starLayers[0].geometry.attributes.position.count).toBe(500)
  } finally {
    addPass.mockRestore()
  }
})

it('mounts 4x MSAA BloomEffect and all 3 Starfield layers (5,800 stars) in full-size CelestialScene mode', async () => {
  const addPass = vi.spyOn(EffectComposer.prototype, 'addPass')
  try {
    await show(<CelestialScene bodies={[]} reducedMotion />)
    expect(addPass).toHaveBeenCalled()
    const composer = addPass.mock.contexts[0]
    expect(composer.renderTarget1.samples).toBe(4)
    expect(composer.renderTarget2.samples).toBe(4)

    const starLayers = collect(o => o.isPoints)
    expect(starLayers).toHaveLength(3)
    const counts = starLayers.map(layer => layer.geometry.attributes.position.count)
    expect(counts).toEqual([1800, 1600, 2400])
    expect(counts.reduce((sum, n) => sum + n, 0)).toBe(5800)
  } finally {
    addPass.mockRestore()
  }
})

it('advances the accretion disk and rebuilds vertex buffers when bodies are resized', async () => {
  await show(<HierarchicalOrbit bodies={system(100)} onBodyHover={() => {}} maxUsdcDeployed={1000} />)
  await tick(3)
  const disk = shaderMaterials().find(m => m.uniforms.uInner)
  expect(disk.uniforms.uTime.value).toBe(3)

  const before = vertexGeometries()
  expect(layerNames(before)).toEqual(LAYERS)
  expect(collect(o => o.isLine)).toHaveLength(2)
  const spans = before.map(g => { g.computeBoundingSphere(); return g.boundingSphere.radius })
  let disposed = 0
  before.forEach(g => g.addEventListener('dispose', () => { disposed += 1 }))

  await show(<HierarchicalOrbit bodies={system(900)} onBodyHover={() => {}} maxUsdcDeployed={1000} />)

  const after = vertexGeometries()
  expect(layerNames(after)).toEqual(LAYERS)
  after.forEach((geometry, i) => {
    expect(geometry).not.toBe(before[i])
    geometry.computeBoundingSphere()
    expect(geometry.boundingSphere.radius).toBeGreaterThan(spans[i])
  })
  // R3F disposes replaced objects in an idle callback
  await expect.poll(() => disposed).toBe(before.length)

  await tick(6)
  expect(disk.uniforms.uTime.value).toBe(6)
})
