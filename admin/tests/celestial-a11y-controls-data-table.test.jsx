import { useEffect, useRef } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { Spherical, Vector3 } from 'three'

const htmlCalls = vi.hoisted(() => [])
const sceneCalls = vi.hoisted(() => [])

vi.mock('@react-three/fiber', () => ({
  useFrame: () => {},
  useThree: (selector) => selector({
    camera: { fov: 45, position: { set() {} }, lookAt() {} },
    size: { width: 800, height: 500 },
    invalidate() {},
  }),
  Canvas: ({ children, onCreated, frameloop }) => {
    const hostRef = useRef(null)
    useEffect(() => {
      const gl = { setClearColor() {}, domElement: document.createElement('canvas') }
      hostRef.current.appendChild(gl.domElement)
      onCreated?.({ gl })
    }, []) // eslint-disable-line react-hooks/exhaustive-deps
    return <div ref={hostRef} data-testid="canvas-host" data-frameloop={frameloop}>{children}</div>
  },
}))

vi.mock('../src/components/celestial/Html', () => ({
  default: ({ children, style }) => {
    htmlCalls.push(style)
    return <div data-testid="html-overlay" style={style}>{children}</div>
  },
}))

vi.mock('../src/components/celestial/CelestialScene', () => ({
  default: (props) => {
    sceneCalls.push(props)
    return null
  },
}))

vi.mock('../src/components/celestial/CelestialBody', () => ({ default: () => null }))
vi.mock('../src/components/celestial/BlackHole', () => ({ default: () => null }))
vi.mock('../src/components/celestial/GalaxyBody', () => ({ default: () => null }))
vi.mock('../src/components/celestial/NebulaBody', () => ({ default: () => null }))
vi.mock('../src/components/celestial/BloomEffect', () => ({ default: () => null }))
vi.mock('../src/components/celestial/OrbitControlsLite', () => ({ default: () => null }))

vi.mock('../src/hooks/useCanvasActive', () => ({
  default: () => ({ active: true, nearView: true }),
  useCanvasActive: () => ({ active: true, nearView: true }),
}))
vi.mock('../src/hooks/useReducedMotion', () => ({ default: () => false }))

import {
  CAMERA_AZIMUTH_STEP,
  CAMERA_POLAR_STEP,
  CAMERA_ZOOM_IN_FACTOR,
  CAMERA_ZOOM_OUT_FACTOR,
  handleCameraKeyDown,
  stepOrbitCamera,
  stepZoomCamera,
} from '../src/components/celestial/cameraControls'
import CelestialCameraToolbar from '../src/components/celestial/CelestialCameraToolbar'
import CelestialTooltip from '../src/components/celestial/CelestialTooltip'
import CelestialDataTable from '../src/components/celestial/CelestialDataTable'
import CelestialVisualization from '../src/components/celestial/CelestialVisualization'
import Systems from '../src/components/Systems'
import { createLivePrice } from '../src/components/celestial/livePrice'
import { setMotionPaused } from '../src/hooks/useMotionPaused'

function makeFakeControls(position = [0, 8, 12], overrides = {}) {
  return {
    object: { position: new Vector3(...position) },
    target: new Vector3(0, 0, 0),
    minDistance: 4,
    maxDistance: 40,
    minPolarAngle: Math.PI * 0.15,
    maxPolarAngle: Math.PI * 0.85,
    enableRotate: true,
    enableZoom: true,
    update: vi.fn(),
    ...overrides,
  }
}

beforeEach(() => {
  htmlCalls.length = 0
  sceneCalls.length = 0
  window.localStorage.clear()
  setMotionPaused(false)
  window.localStorage.clear()
})

afterEach(() => {
  cleanup()
})

describe('cameraControls clamping', () => {
  it('orbits and clamps polar angle within [minPolarAngle, maxPolarAngle] without inverting', () => {
    const controls = makeFakeControls([0, 8, 12])
    const before = new Spherical().setFromVector3(controls.object.position.clone())

    expect(stepOrbitCamera(controls, CAMERA_AZIMUTH_STEP, 0)).toBe(true)
    const afterAzimuth = new Spherical().setFromVector3(controls.object.position.clone())
    expect(afterAzimuth.theta).toBeCloseTo(before.theta + CAMERA_AZIMUTH_STEP, 5)
    expect(controls.update).toHaveBeenCalledTimes(1)

    // Attempt to tilt far past both poles; phi stays clamped.
    stepOrbitCamera(controls, 0, -Math.PI * 2)
    const atMinPole = new Spherical().setFromVector3(controls.object.position.clone())
    expect(atMinPole.phi).toBeCloseTo(controls.minPolarAngle, 5)

    stepOrbitCamera(controls, 0, Math.PI * 2)
    const atMaxPole = new Spherical().setFromVector3(controls.object.position.clone())
    expect(atMaxPole.phi).toBeCloseTo(controls.maxPolarAngle, 5)
  })

  it('zooms and clamps radius within [minDistance, maxDistance]', () => {
    const controls = makeFakeControls([0, 0, 10], { minDistance: 4, maxDistance: 20 })

    expect(stepZoomCamera(controls, 0.1)).toBe(true)
    expect(controls.object.position.length()).toBeCloseTo(4, 5)

    expect(stepZoomCamera(controls, 10)).toBe(true)
    expect(controls.object.position.length()).toBeCloseTo(20, 5)

    controls.enableZoom = false
    expect(stepZoomCamera(controls, 0.5)).toBe(false)
  })

  it('ignores modified browser keyboard chords like Ctrl+=', () => {
    const controlsRef = { current: { orbitBy: vi.fn(), zoomBy: vi.fn(), resetView: vi.fn() } }
    const preventDefault = vi.fn()
    const handled = handleCameraKeyDown({ key: '+', ctrlKey: true, preventDefault }, controlsRef)
    expect(handled).toBe(false)
    expect(preventDefault).not.toHaveBeenCalled()
    expect(controlsRef.current.zoomBy).not.toHaveBeenCalled()
  })
})

describe('CelestialCameraToolbar', () => {
  it('operates camera via single-pointer buttons and keyboard shortcuts', () => {
    const controls = { orbitBy: vi.fn(), zoomBy: vi.fn(), resetView: vi.fn() }
    const controlsRef = { current: controls }
    render(<CelestialCameraToolbar controlsRef={controlsRef} />)

    fireEvent.click(screen.getByRole('button', { name: 'Orbit left' }))
    expect(controls.orbitBy).toHaveBeenLastCalledWith(CAMERA_AZIMUTH_STEP, 0)

    fireEvent.click(screen.getByRole('button', { name: 'Orbit right' }))
    expect(controls.orbitBy).toHaveBeenLastCalledWith(-CAMERA_AZIMUTH_STEP, 0)

    fireEvent.click(screen.getByRole('button', { name: 'Tilt up' }))
    expect(controls.orbitBy).toHaveBeenLastCalledWith(0, -CAMERA_POLAR_STEP)

    fireEvent.click(screen.getByRole('button', { name: 'Tilt down' }))
    expect(controls.orbitBy).toHaveBeenLastCalledWith(0, CAMERA_POLAR_STEP)

    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }))
    expect(controls.zoomBy).toHaveBeenLastCalledWith(CAMERA_ZOOM_IN_FACTOR)

    fireEvent.click(screen.getByRole('button', { name: 'Zoom out' }))
    expect(controls.zoomBy).toHaveBeenLastCalledWith(CAMERA_ZOOM_OUT_FACTOR)

    fireEvent.click(screen.getByRole('button', { name: 'Reset camera view' }))
    expect(controls.resetView).toHaveBeenCalledTimes(1)

    const toolbar = screen.getByRole('toolbar', { name: '3D camera controls' })
    fireEvent.keyDown(toolbar, { key: 'ArrowLeft' })
    expect(controls.orbitBy).toHaveBeenLastCalledWith(CAMERA_AZIMUTH_STEP, 0)
    fireEvent.keyDown(toolbar, { key: '+' })
    expect(controls.zoomBy).toHaveBeenLastCalledWith(CAMERA_ZOOM_IN_FACTOR)
    fireEvent.keyDown(toolbar, { key: '-' })
    expect(controls.zoomBy).toHaveBeenLastCalledWith(CAMERA_ZOOM_OUT_FACTOR)
    fireEvent.keyDown(toolbar, { key: '0' })
    expect(controls.resetView).toHaveBeenCalledTimes(2)
  })

  it('disables zoom buttons when allowZoom is false', () => {
    const controls = { orbitBy: vi.fn(), zoomBy: vi.fn(), resetView: vi.fn() }
    render(<CelestialCameraToolbar controlsRef={{ current: controls }} allowZoom={false} />)
    expect(screen.getByRole('button', { name: 'Zoom in' }).disabled).toBe(true)
    expect(screen.getByRole('button', { name: 'Zoom out' }).disabled).toBe(true)
    expect(screen.getByRole('button', { name: 'Orbit left' }).disabled).toBe(false)
    expect(screen.getByRole('button', { name: 'Orbit right' }).disabled).toBe(false)
    expect(screen.getByRole('button', { name: 'Tilt up' }).disabled).toBe(false)
    expect(screen.getByRole('button', { name: 'Tilt down' }).disabled).toBe(false)
    expect(screen.getByRole('button', { name: 'Reset camera view' }).disabled).toBe(false)
    fireEvent.keyDown(screen.getByRole('toolbar', { name: '3D camera controls' }), { key: '+' })
    expect(controls.zoomBy).not.toHaveBeenCalled()
  })

  it('uses custom onReset instead of controlsRef.current.resetView when provided', () => {
    const controls = { orbitBy: vi.fn(), zoomBy: vi.fn(), resetView: vi.fn() }
    const onReset = vi.fn()
    render(<CelestialCameraToolbar controlsRef={{ current: controls }} onReset={onReset} />)

    fireEvent.click(screen.getByRole('button', { name: 'Reset camera view' }))
    expect(onReset).toHaveBeenCalledTimes(1)
    expect(controls.resetView).not.toHaveBeenCalled()
  })
})

describe('CelestialTooltip hoverability and keyboard dismissal', () => {
  const sampleBody = {
    id: 'body-1',
    tier: 'planet',
    assetQty: 0.05,
    costBasis: 3000,
    avgPrice: 60000,
    tpPrice: 63000,
    tpPercent: '5.00',
    tpOrderId: 'tp-1',
  }

  it('enables pointerEvents auto and closes on Escape or close button without moving focus', () => {
    const onClose = vi.fn()
    render(
      <>
        <button type="button">Outside control</button>
        <CelestialTooltip body={sampleBody} onClose={onClose} livePrice={createLivePrice(61000)} />
      </>,
    )

    expect(htmlCalls.at(-1)).toEqual({ pointerEvents: 'auto' })
    const outside = screen.getByRole('button', { name: 'Outside control' })
    outside.focus()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(document.activeElement).toBe(outside)

    fireEvent.click(screen.getByRole('button', { name: 'Close body tooltip' }))
    expect(onClose).toHaveBeenCalledTimes(2)
  })
})

describe('CelestialDataTable', () => {
  const bodies = [
    {
      id: 'b-sun',
      tier: 'sun',
      assetQty: 0.1,
      costBasis: 6000,
      avgPrice: 60000,
      tpPrice: 64000,
      tpPercent: '6.67',
      tpOrderId: 'tp-sun',
      targetMode: 'markup',
      buyOrderCount: 2,
      createdAt: Date.now() - 2 * 3_600_000,
    },
    {
      id: 'b-moon',
      tier: 'moon',
      assetQty: 0.01,
      costBasis: 600,
      avgPrice: 60000,
      tpPrice: 62000,
      tpPercent: '3.33',
      targetMode: 'recovery',
      recovery: { source: 'stranded' },
      buyOrderCount: 1,
      createdAt: Date.now() - 3 * 86_400_000,
    },
  ]
  const buyOrders = [
    { orderId: 'buy-1', side: 'buy', status: 'open', price: '59000', size: '0.005' },
  ]

  it('renders captioned paginated native tables with scope headers, no aria-live, and row actions', () => {
    const onHighlightBody = vi.fn()
    const onBodySelect = vi.fn()
    const { container } = render(
      <CelestialDataTable
        summaryId="celestial-summary-test"
        summary={['Celestial system: 1 sun, 1 moon']}
        bodies={bodies}
        buyOrders={buyOrders}
        maxUsdcDeployed={10000}
        baseCurrency="BTC"
        livePrice={createLivePrice(61000)}
        highlightedBodyId={null}
        onHighlightBody={onHighlightBody}
        onBodySelect={onBodySelect}
        pageSize={1}
      />,
    )

    const summaryEl = container.querySelector('#celestial-summary-test')
    expect(summaryEl).toBeTruthy()
    expect(summaryEl.getAttribute('aria-live')).toBeNull()
    expect(container.querySelector('[aria-live]')).toBeNull()
    expect(screen.queryByRole('table')).toBeNull()

    const details = container.querySelector('details')
    details.open = true
    fireEvent(details, new Event('toggle'))

    const bodiesTable = screen.getByRole('table', { name: 'Celestial bodies (2)' })
    expect(within(bodiesTable).getByRole('columnheader', { name: 'Unrealized PnL' }).getAttribute('scope')).toBe('col')
    const rowHeaders = within(bodiesTable).getAllByRole('rowheader')
    expect(rowHeaders).toHaveLength(1)
    expect(rowHeaders[0].getAttribute('scope')).toBe('row')
    expect(rowHeaders[0].textContent).toContain('sun')
    expect(within(bodiesTable).getByText('+$100.00')).toBeTruthy()

    fireEvent.click(within(bodiesTable).getByRole('button', { name: 'Highlight sun in 3D scene' }))
    expect(onHighlightBody).toHaveBeenCalledWith('b-sun')

    fireEvent.click(within(bodiesTable).getByRole('button', { name: 'Filter Open Orders by sun' }))
    expect(onBodySelect).toHaveBeenCalledWith(bodies[0])

    // Pagination moves to second body and applies explicit focus-visible classes
    const bodiesNav = screen.getByRole('navigation', { name: 'Celestial bodies (2) pages' })
    const bodiesPrev = within(bodiesNav).getByRole('button', { name: 'Previous' })
    const bodiesNext = within(bodiesNav).getByRole('button', { name: 'Next' })
    for (const btn of [bodiesPrev, bodiesNext]) {
      expect(btn.className).toContain('focus-visible:outline-solid')
      expect(btn.className).toContain('focus-visible:outline-2')
      expect(btn.className).toContain('focus-visible:outline-blue-400')
    }
    fireEvent.click(bodiesNext)
    expect(within(bodiesTable).getByRole('rowheader').textContent).toContain('moon')
    expect(within(bodiesTable).getByText('No sell order')).toBeTruthy()
    expect(within(bodiesTable).getByText('Recovery (stranded)')).toBeTruthy()

    // Incoming buy orders table (single page hides pagination nav)
    const ordersTable = screen.getByRole('table', { name: 'Incoming buy orders (1)' })
    expect(within(ordersTable).getByRole('rowheader', { name: 'buy-1' }).getAttribute('scope')).toBe('row')
    expect(screen.queryByRole('navigation', { name: 'Incoming buy orders (1) pages' })).toBeNull()
  })

  it('clamps the active page when bodies shrink below the current page', () => {
    const { container, rerender } = render(
      <CelestialDataTable
        summaryId="celestial-summary-clamp"
        bodies={bodies}
        buyOrders={buyOrders}
        maxUsdcDeployed={10000}
        baseCurrency="BTC"
        livePrice={createLivePrice(61000)}
        pageSize={1}
      />,
    )

    const details = container.querySelector('details')
    details.open = true
    fireEvent(details, new Event('toggle'))

    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    expect(screen.getByRole('rowheader', { name: /moon/ })).toBeTruthy()

    rerender(
      <CelestialDataTable
        summaryId="celestial-summary-clamp"
        bodies={[bodies[0]]}
        buyOrders={buyOrders}
        maxUsdcDeployed={10000}
        baseCurrency="BTC"
        livePrice={createLivePrice(61000)}
        pageSize={1}
      />,
    )

    expect(screen.getByRole('rowheader', { name: /sun/ })).toBeTruthy()
    expect(screen.queryByRole('navigation', { name: /Celestial bodies/ })).toBeNull()
  })
})

describe('CelestialVisualization and Systems integration', () => {
  it('links canvas aria-describedby to summary and synchronizes highlighted body from data table and picker', async () => {
    const celestial = {
      bodies: [
        { id: 'body-sun', tier: 'sun', assetQty: 0.1, costBasis: 5000, avgPrice: 50000, tpPrice: 55000, tpOrderId: 'tp-sun' },
        { id: 'body-planet', tier: 'planet', assetQty: 0.02, costBasis: 1000, avgPrice: 50000, tpPrice: 54000, tpOrderId: 'tp-planet' },
      ],
    }
    const onBodySelect = vi.fn()
    const { container } = render(
      <CelestialVisualization
        celestial={celestial}
        maxUsdcDeployed={10000}
        onBodySelect={onBodySelect}
        selectedTpOrderId=""
      />,
    )

    const canvas = await screen.findByRole('img', { name: /^Celestial system:/ })
    const describedById = canvas.getAttribute('aria-describedby')
    expect(describedById).toBeTruthy()
    expect(container.querySelector(`#${CSS.escape(describedById)}`)?.textContent).toContain('3D celestial system showing 2 celestial bodies')

    expect(screen.getByRole('toolbar', { name: '3D camera controls' })).toBeTruthy()

    const details = container.querySelector('details')
    details.open = true
    fireEvent(details, new Event('toggle'))

    fireEvent.click(screen.getByRole('button', { name: 'Highlight planet in 3D scene' }))
    expect(sceneCalls.at(-1).activeBodyId).toBe('body-planet')

    const picker = screen.getByRole('combobox', { name: 'Filter Open Orders by body' })
    fireEvent.change(picker, { target: { value: 'tp-sun' } })
    expect(sceneCalls.at(-1).activeBodyId).toBe('body-sun')
  })

  it('pauses showcase and engaged TierPreview canvases on /systems via shared MotionPauseButton and exposes data table', () => {
    const { container } = render(<Systems />)

    const frameloops = () => screen.getAllByTestId('canvas-host').map(host => host.dataset.frameloop)
    expect(frameloops().length).toBeGreaterThanOrEqual(10)
    // Top showcase animates while idle Body Types cards stay demand-rendered.
    expect(frameloops()[0]).toBe('always')
    expect(new Set(frameloops().slice(1))).toEqual(new Set(['demand']))

    // Hovering a TierPreview card promotes only that card to always.
    const sunPreview = screen.getByRole('img', { name: 'sun body preview' })
    fireEvent.pointerEnter(sunPreview.closest('.bg-gray-800'))
    expect(within(sunPreview).getByTestId('canvas-host').dataset.frameloop).toBe('always')

    const pauseBtn = screen.getByRole('button', { name: 'Pause motion' })
    expect(pauseBtn.getAttribute('aria-pressed')).toBe('false')
    fireEvent.click(pauseBtn)

    const pausedBtn = screen.getByRole('button', { name: 'Paused' })
    expect(pausedBtn.getAttribute('aria-pressed')).toBe('true')
    expect(new Set(frameloops())).toEqual(new Set(['demand']))
    expect(window.localStorage.getItem('celestial-motion-paused')).toBe('true')

    expect(screen.getByRole('toolbar', { name: '3D camera controls' })).toBeTruthy()

    const details = container.querySelector('details')
    details.open = true
    fireEvent(details, new Event('toggle'))

    expect(screen.getByRole('table', { name: 'Celestial bodies (10)' })).toBeTruthy()
    expect(screen.getByRole('table', { name: 'Incoming buy orders (2)' })).toBeTruthy()
  })
})
