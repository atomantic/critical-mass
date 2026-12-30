import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen, within } from '@testing-library/react'

const state = vi.hoisted(() => ({
  canvas: { active: true, nearView: true },
  suspendShowcase: false,
  suspendTierBody: false,
  showcaseDeferred: null,
  tierDeferred: null,
}))

function createDeferred() {
  let resolve
  const promise = new Promise((r) => { resolve = r })
  return { promise, resolve }
}

vi.mock('@react-three/fiber', () => ({
  useFrame: () => {},
  useThree: (selector) => selector({
    camera: { fov: 45, position: { set() {} }, lookAt() {} },
    size: { width: 800, height: 500 },
    invalidate() {},
  }),
  Canvas: ({ children, onCreated, frameloop }) => {
    const hostRef = React.useRef(null)
    React.useEffect(() => {
      const gl = { setClearColor() {}, domElement: document.createElement('canvas') }
      hostRef.current?.appendChild(gl.domElement)
      onCreated?.({ gl, invalidate() {} })
      return () => { gl.domElement.remove() }
    }, []) // eslint-disable-line react-hooks/exhaustive-deps
    return <div ref={hostRef} data-testid="canvas-host" data-frameloop={frameloop}>{children}</div>
  },
}))

vi.mock('../src/hooks/useCanvasActive', () => ({
  default: () => state.canvas,
  useCanvasActive: () => state.canvas,
}))
vi.mock('../src/hooks/useReducedMotion', () => ({ default: () => false }))

vi.mock('../src/components/celestial/CelestialScene', () => ({
  default: () => {
    if (state.suspendShowcase && state.showcaseDeferred) {
      throw state.showcaseDeferred.promise
    }
    return <div data-testid="mock-celestial-scene" />
  },
}))

vi.mock('../src/components/celestial/CelestialBody', () => ({
  default: () => {
    if (state.suspendTierBody && state.tierDeferred) {
      throw state.tierDeferred.promise
    }
    return null
  },
}))
vi.mock('../src/components/celestial/BlackHole', () => ({
  default: () => {
    if (state.suspendTierBody && state.tierDeferred) {
      throw state.tierDeferred.promise
    }
    return null
  },
}))
vi.mock('../src/components/celestial/GalaxyBody', () => ({
  default: () => {
    if (state.suspendTierBody && state.tierDeferred) {
      throw state.tierDeferred.promise
    }
    return null
  },
}))
vi.mock('../src/components/celestial/NebulaBody', () => ({
  default: () => {
    if (state.suspendTierBody && state.tierDeferred) {
      throw state.tierDeferred.promise
    }
    return null
  },
}))
vi.mock('../src/components/celestial/BloomEffect', () => ({ default: () => null }))
vi.mock('../src/components/celestial/OrbitControlsLite', () => ({ default: () => null }))

import CelestialVisualization from '../src/components/celestial/CelestialVisualization'
import CelestialLoadingShell from '../src/components/celestial/CelestialLoadingShell'
import Systems from '../src/components/Systems'

const SAMPLE_CELESTIAL = {
  enabled: true,
  bodies: [
    { id: 'b-sun', tier: 'sun', assetQty: 0.1, costBasis: 5000, avgPrice: 50000, tpPrice: 55000, tpOrderId: 'tp-sun' },
    { id: 'b-planet', tier: 'planet', assetQty: 0.02, costBasis: 1000, avgPrice: 50000, tpPrice: 54000, tpOrderId: 'tp-planet' },
  ],
}

beforeEach(() => {
  state.canvas = { active: true, nearView: true }
  state.suspendShowcase = false
  state.suspendTierBody = false
  state.showcaseDeferred = null
  state.tierDeferred = null
  window.localStorage.clear()
})

afterEach(() => {
  cleanup()
})

describe('CelestialVisualization compact vs full mode', () => {
  it('omits MotionPauseButton, CelestialCameraToolbar, body filter, and CelestialDataTable in compact mode', async () => {
    const { container } = render(
      <CelestialVisualization
        celestial={SAMPLE_CELESTIAL}
        maxUsdcDeployed={10000}
        onBodySelect={vi.fn()}
        compact
      />,
    )

    const canvas = await screen.findByRole('img', { name: /^Celestial system:/ })
    expect(canvas.getAttribute('aria-describedby')).toBeNull()

    // Zero buttons, zero toolbar, zero combobox, zero details/data table inside compact preview
    expect(container.querySelectorAll('button')).toHaveLength(0)
    expect(screen.queryByRole('toolbar', { name: '3D camera controls' })).toBeNull()
    expect(screen.queryByRole('combobox', { name: 'Filter Open Orders by body' })).toBeNull()
    expect(container.querySelector('details')).toBeNull()

    // Header and tier legend remain visible
    expect(screen.getByText('Celestial System')).toBeTruthy()
    expect(screen.getByText('2 bodies')).toBeTruthy()
    expect(screen.getByText(/sun/)).toBeTruthy()
    expect(screen.getByText(/planet/)).toBeTruthy()
  })

  it('preserves MotionPauseButton, CelestialCameraToolbar, body filter, and CelestialDataTable in full mode', async () => {
    const { container } = render(
      <CelestialVisualization
        celestial={SAMPLE_CELESTIAL}
        maxUsdcDeployed={10000}
        onBodySelect={vi.fn()}
      />,
    )

    const canvas = await screen.findByRole('img', { name: /^Celestial system:/ })
    expect(canvas.getAttribute('aria-describedby')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Pause motion' })).toBeTruthy()
    expect(screen.getByRole('toolbar', { name: '3D camera controls' })).toBeTruthy()
    expect(screen.getByRole('combobox', { name: 'Filter Open Orders by body' })).toBeTruthy()
    expect(container.querySelector('details')).toBeTruthy()
  })
})

describe('CelestialLoadingShell', () => {
  it('reserves 16/10 dark canvas geometry, card border, header, and reduced-motion-safe animations in compact and full modes', () => {
    const { container, rerender } = render(<CelestialLoadingShell compact />)
    const shell = screen.getByTestId('celestial-loading-shell')
    expect(shell.dataset.compact).toBe('true')
    expect(shell.className).toContain('border-gray-700')
    expect(within(shell).getByText('Celestial System')).toBeTruthy()
    expect(within(shell).getByRole('status').textContent).toContain('Loading celestial system...')

    const frame = screen.getByTestId('celestial-loading-frame')
    expect(frame.style.aspectRatio.replace(/\s+/g, '')).toBe('16/10')
    expect(frame.style.background).toMatch(/#0f0f14|rgb\(15,\s*15,\s*20\)/)
    expect(container.querySelectorAll('button')).toHaveLength(0)

    // Reduced motion: all pulse/spin classes are gated behind motion-safe:
    const animated = container.querySelectorAll('[class*="animate-"]')
    expect(animated.length).toBeGreaterThan(0)
    for (const el of animated) {
      const classes = typeof el.className === 'string' ? el.className : el.getAttribute('class') || ''
      for (const token of classes.split(/\s+/).filter(c => c.includes('animate-'))) {
        expect(token.startsWith('motion-safe:')).toBe(true)
      }
    }

    rerender(<CelestialLoadingShell showBodyFilter />)
    expect(screen.getByTestId('celestial-loading-shell').dataset.compact).toBe('false')
    expect(screen.getByTestId('celestial-loading-frame').style.aspectRatio.replace(/\s+/g, '')).toBe('16/10')
    expect(container.querySelectorAll('button')).toHaveLength(0)
  })
})

describe('Systems loading indicators', () => {
  it('shows centered loading indicators while showcase and tier scenes suspend and clears them once mounted', async () => {
    state.showcaseDeferred = createDeferred()
    state.tierDeferred = createDeferred()
    state.suspendShowcase = true
    state.suspendTierBody = true

    render(<Systems />)

    const showcaseRegion = screen.getByRole('region', { name: 'Celestial system preview' })
    expect(within(showcaseRegion).getByRole('status').textContent).toContain('Loading celestial showcase...')

    const sunPreview = screen.getByRole('img', { name: 'sun body preview' })
    expect(within(sunPreview.closest('.h-48')).getByRole('status').textContent).toContain('Loading sun preview...')

    await act(async () => {
      state.suspendShowcase = false
      state.suspendTierBody = false
      state.showcaseDeferred.resolve()
      state.tierDeferred.resolve()
      await Promise.resolve()
    })

    expect(within(showcaseRegion).queryByRole('status')).toBeNull()
    expect(within(sunPreview.closest('.h-48')).queryByRole('status')).toBeNull()
  })
})
