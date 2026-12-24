import { createRef } from 'react'
import { cleanup, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  instances: [],
  invalidate: null,
  useFrame: null,
}))
state.invalidate = vi.fn()
state.useFrame = vi.fn()

vi.mock('@react-three/fiber', () => ({
  useFrame: (...args) => state.useFrame(...args),
  useThree: (selector) => selector({
    camera: { id: 'camera' },
    gl: { domElement: { id: 'canvas' } },
    invalidate: state.invalidate,
  }),
}))

vi.mock('three/examples/jsm/controls/OrbitControls.js', () => ({
  OrbitControls: class MockOrbitControls {
    constructor(camera, domElement) {
      this.camera = camera
      this.domElement = domElement
      this.addEventListener = vi.fn()
      this.removeEventListener = vi.fn()
      this.dispose = vi.fn()
      this.update = vi.fn()
      this.reset = vi.fn()
      state.instances.push(this)
    }
  },
}))

import OrbitControlsLite from '../src/components/celestial/OrbitControlsLite'

afterEach(() => {
  cleanup()
  state.instances.length = 0
  vi.clearAllMocks()
})

it('exposes the controls instance via ref without assigning ref onto controls', () => {
  const ref = createRef()
  render(<OrbitControlsLite ref={ref} autoRotate enablePan minDistance={4} />)

  expect(state.instances).toHaveLength(1)
  const controls = state.instances[0]
  expect(ref.current).toBe(controls)
  expect(controls.ref).toBeUndefined()
  expect('ref' in controls).toBe(false)
  expect(controls.autoRotate).toBe(true)
  expect(controls.enablePan).toBe(true)
  expect(controls.minDistance).toBe(4)
  expect(typeof controls.orbitBy).toBe('function')
  expect(typeof controls.zoomBy).toBe('function')
  expect(typeof controls.resetView).toBe('function')
})

it('renders cleanly when ref is null or omitted', () => {
  const { unmount } = render(<OrbitControlsLite ref={null} enablePan={false} />)
  expect(state.instances).toHaveLength(1)
  expect(state.instances[0].ref).toBeUndefined()
  expect(state.instances[0].enablePan).toBe(false)
  unmount()

  render(<OrbitControlsLite enableZoom={false} />)
  expect(state.instances).toHaveLength(2)
  expect(state.instances[1].ref).toBeUndefined()
  expect(state.instances[1].enableZoom).toBe(false)
})
