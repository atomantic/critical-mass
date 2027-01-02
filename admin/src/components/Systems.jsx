import PageHeader from './ui/PageHeader'
import Button from './ui/Button'
import LoadingState from './ui/LoadingState'
import PanelErrorBoundary from './ui/PanelErrorBoundary'
import { Suspense, useCallback, useEffect, useId, useRef, useState } from 'react'
import { Canvas, useThree } from '@react-three/fiber'
import useCanvasActive from '../hooks/useCanvasActive'
import useMotionPaused from '../hooks/useMotionPaused'
import usePreviewEngagement from '../hooks/usePreviewEngagement'
import useWebGLContextRecovery from '../hooks/useWebGLContextRecovery'
import BloomEffect from './celestial/BloomEffect'
import OrbitControlsLite from './celestial/OrbitControlsLite'
import CelestialScene from './celestial/CelestialScene'
import CelestialBody from './celestial/CelestialBody'
import BlackHole from './celestial/BlackHole'
import GalaxyBody from './celestial/GalaxyBody'
import NebulaBody from './celestial/NebulaBody'
import MotionPauseButton from './celestial/MotionPauseButton'
import CelestialCameraToolbar from './celestial/CelestialCameraToolbar'
import CelestialDataTable from './celestial/CelestialDataTable'
import WebGLContextFallback from './celestial/WebGLContextFallback'
import { handleCameraKeyDown } from './celestial/cameraControls'
import { TIERS as CELESTIAL_TIERS, formatTierPctRange } from '../../../shared/celestial-tiers.mjs'
import { TIER_COLORS, TIER_TEXT_COLORS, TIER_EMOJIS, TIER_DESCRIPTIONS, TIER_ORDER } from './celestial/celestialConstants'

const SHOWCASE_BODIES = [
  { id: 'showcase-black_hole', tier: 'black_hole', symbol: 'BTC', costBasis: 25000, tpPrice: 0, mergeCount: 8, assetQty: 0.5, avgPrice: 50000, currentPrice: 65000 },
  { id: 'showcase-galaxy', tier: 'galaxy', symbol: 'BTC', costBasis: 16000, tpPrice: 72000, tpPercent: '26.00', mergeCount: 6, assetQty: 0.28, avgPrice: 57142, currentPrice: 65000 },
  { id: 'showcase-nebula', tier: 'nebula', symbol: 'BTC', costBasis: 12000, tpPrice: 70000, tpPercent: '16.67', mergeCount: 5, assetQty: 0.2, avgPrice: 60000, currentPrice: 65000 },
  { id: 'showcase-hypergiant', tier: 'hypergiant', symbol: 'BTC', costBasis: 8500, tpPrice: 68000, tpPercent: '12.00', mergeCount: 4, assetQty: 0.14, avgPrice: 60714, currentPrice: 65000 },
  { id: 'showcase-sun', tier: 'sun', symbol: 'BTC', costBasis: 5000, tpPrice: 66000, tpPercent: '5.60', mergeCount: 2, assetQty: 0.08, avgPrice: 62500, currentPrice: 65000 },
  { id: 'showcase-planet', tier: 'planet', symbol: 'BTC', costBasis: 2500, tpPrice: 67000, tpPercent: '7.20', mergeCount: 3, assetQty: 0.04, avgPrice: 62500, currentPrice: 65000 },
  { id: 'showcase-moon', tier: 'moon', symbol: 'BTC', costBasis: 800, tpPrice: 66500, tpPercent: '8.06', mergeCount: 1, assetQty: 0.013, avgPrice: 61538, currentPrice: 65000 },
  { id: 'showcase-asteroid', tier: 'asteroid', symbol: 'BTC', costBasis: 350, tpPrice: 66200, tpPercent: '5.92', mergeCount: 1, assetQty: 0.0056, avgPrice: 62500, currentPrice: 65000 },
  { id: 'showcase-satellite', tier: 'satellite', symbol: 'BTC', costBasis: 200, tpPrice: 66000, tpPercent: '5.60', mergeCount: 0, assetQty: 0.0032, avgPrice: 62500, currentPrice: 65000 },
  { id: 'showcase-satellite-2', tier: 'satellite', symbol: 'BTC', costBasis: 100, tpPrice: 65500, tpPercent: '4.80', mergeCount: 0, assetQty: 0.0016, avgPrice: 62500, currentPrice: 65000 },
]

const MOCK_BUY_ORDERS = [
  { orderId: 'incoming-1', side: 'buy', size: '0.001', price: '64000' },
  { orderId: 'incoming-2', side: 'buy', size: '0.001', price: '63500' },
]

const MAX_USDC = 25000

const TIER_RANGES = Object.fromEntries(CELESTIAL_TIERS.map(t => [t.name, formatTierPctRange(t)]))

const CAMERA_VIEWS = {
  perspective: { position: [0, 12, 18], name: 'Perspective' },
  top:         { position: [0, 25, 0.1], name: 'Top Down' },
  side:        { position: [25, 2, 0], name: 'Side' },
  close:       { position: [0, 6, 8], name: 'Close' },
}

const NOOP = () => {}
const CANVAS_BG = '#0f0f14'
const SHOWCASE_CAMERA = { position: CAMERA_VIEWS.perspective.position, fov: 50, near: 0.1, far: 150 }
const TIER_CAMERA = [0, 2, 4]
const TIER_BODIES = Object.fromEntries(TIER_ORDER.map(tier => [tier, SHOWCASE_BODIES.find(body => body.tier === tier)]))

function useSceneLoadState({ mounted, identityKey }) {
  const [mountState, setMountState] = useState({ mounted, identityKey, generation: 0 })
  const [readyGeneration, setReadyGeneration] = useState(null)
  const [pendingGeneration, setPendingGeneration] = useState(null)
  const [hasError, setHasError] = useState(false)

  let generation = mountState.generation
  if (mountState.mounted !== mounted || mountState.identityKey !== identityKey) {
    generation = mountState.generation + 1
    setMountState({ mounted, identityKey, generation })
  }

  const markReady = useCallback((readyGen) => {
    setReadyGeneration((prev) => (prev === readyGen ? prev : readyGen))
  }, [])

  const setPendingForGeneration = useCallback((gen, isPending) => {
    setPendingGeneration((prev) => {
      if (isPending) return gen
      return prev === gen ? null : prev
    })
  }, [])

  const isReady = mounted && readyGeneration === generation && pendingGeneration !== generation
  const showLoading = !hasError && !isReady

  return {
    generation,
    showLoading,
    markReady,
    setPendingForGeneration,
    setHasError,
  }
}

function SceneLoadingBoundary({ generation, onPendingChange }) {
  useEffect(() => {
    onPendingChange(generation, true)
    return () => onPendingChange(generation, false)
  }, [generation, onPendingChange])
  return null
}

function SceneReadyMarker({ generation, onReady }) {
  useEffect(() => {
    onReady(generation)
  }, [generation, onReady])
  return null
}

const CameraController = ({ targetView, controlsRef }) => {
  const camera = useThree(state => state.camera)
  const invalidate = useThree(state => state.invalidate)

  useEffect(() => {
    camera.position.set(...(CAMERA_VIEWS[targetView]?.position ?? TIER_CAMERA))
    camera.lookAt(0, 0, 0)
    const controls = controlsRef.current
    if (controls) {
      controls.target.set(0, 0, 0)
      controls.update()
      controls.saveState?.()
    }
    invalidate()
  }, [targetView, camera, controlsRef, invalidate])

  return null
}

/**
 * Render the appropriate body component for a tier.
 */
const renderBody = (bodyProps) => {
  const { tier } = bodyProps.body
  if (tier === 'black_hole') return <BlackHole {...bodyProps} />
  if (tier === 'galaxy') return <GalaxyBody {...bodyProps} />
  if (tier === 'nebula') return <NebulaBody {...bodyProps} />
  return <CelestialBody {...bodyProps} />
}

const SingleBodyScene = ({ body, controlsRef, paused, bloom = true, bloomSamples = 4 }) => {
  const bodyProps = { body, showTooltip: false, onHover: NOOP, maxUsdcDeployed: MAX_USDC, baseCurrency: 'BTC' }

  return (
    <>
      <ambientLight intensity={0.3} />
      <pointLight position={[0, 3, 3]} intensity={1.5} distance={15} decay={2} />
      <pointLight position={[0, 0, 0]} color={TIER_COLORS[body.tier]} intensity={0.8} distance={10} decay={2} />

      <OrbitControlsLite ref={controlsRef} enablePan={false} enableZoom={false} autoRotate={!paused} autoRotateSpeed={1.5} minPolarAngle={Math.PI * 0.3} maxPolarAngle={Math.PI * 0.7} />

      {renderBody(bodyProps)}

      {bloom && <BloomEffect threshold={0.78} strength={0.22} radius={0.4} smoothWidth={0.18} samples={bloomSamples} />}
    </>
  )
}

const TIER_CARD_CAMERA = { position: TIER_CAMERA, fov: 40, near: 0.01, far: 50 }
const TIER_CARD_GL = { antialias: false, alpha: false, powerPreference: 'low-power' }
const TIER_CARD_DPR = [1, 1]

/**
 * A Body Types card's own rotating body. The canvas is mounted only while the
 * card is near the viewport (so the page never holds more WebGL contexts than
 * the browser allows), stays demand-rendered while idle, and animates only
 * while the card is hovered or focused on screen in a visible tab and motion is
 * not paused (the shared Pause motion choice, or the OS reduced-motion setting
 * until one is made).
 */
const TierPreview = ({ tier, body, boxRef, active, nearView, engaged }) => {
  const [motionPaused] = useMotionPaused()
  const animating = active && !motionPaused && engaged
  const paused = !animating
  const { contextLost, canvasKey, attachCanvas, reloadCanvas } = useWebGLContextRecovery(nearView)
  const loadState = useSceneLoadState({
    mounted: nearView,
    identityKey: `${tier}:${canvasKey}`,
  })
  const showLoading = !contextLost && loadState.showLoading

  return (
    <div ref={boxRef} className="relative h-48" style={{ background: CANVAS_BG }}>
      <PanelErrorBoundary
        title={`${tier.replace('_', ' ')} preview`}
        compact
        resetKeys={[tier, canvasKey]}
        onRetry={reloadCanvas}
        onErrorChange={loadState.setHasError}
        className="h-full flex flex-col justify-between"
      >
        <div role="img" aria-label={`${tier.replace('_', ' ')} body preview`} className="h-full w-full">
          {nearView && (
            <Canvas
              key={canvasKey}
              dpr={TIER_CARD_DPR}
              camera={TIER_CARD_CAMERA}
              frameloop={animating ? 'always' : 'demand'}
              gl={TIER_CARD_GL}
              onCreated={({ gl, invalidate }) => {
                gl.setClearColor(CANVAS_BG)
                attachCanvas(gl.domElement, () => {
                  gl.setClearColor(CANVAS_BG)
                  invalidate()
                })
              }}
            >
              <Suspense
                fallback={
                  <SceneLoadingBoundary
                    generation={loadState.generation}
                    onPendingChange={loadState.setPendingForGeneration}
                  />
                }
              >
                <SingleBodyScene body={body} paused={paused} bloom={false} />
                <SceneReadyMarker generation={loadState.generation} onReady={loadState.markReady} />
              </Suspense>
            </Canvas>
          )}
        </div>
      </PanelErrorBoundary>
      {showLoading && (
        <LoadingState
          message={`Loading ${tier.replace('_', ' ')} preview...`}
          className="pointer-events-none absolute inset-0 flex items-center justify-center text-xs text-gray-400"
        />
      )}
      {contextLost && <WebGLContextFallback compact onReload={reloadCanvas} />}
    </div>
  )
}

const TierCard = ({ tier, body, selected, onPreview }) => {
  const boxRef = useRef(null)
  const { active, nearView } = useCanvasActive(boxRef)
  const { engaged, engagementProps } = usePreviewEngagement(active)

  return (
    <div
      className="bg-gray-800 rounded-lg border border-gray-700 overflow-hidden"
      style={{ borderTop: `2px solid ${TIER_COLORS[tier]}` }}
      {...engagementProps}
    >
      <TierPreview tier={tier} body={body} boxRef={boxRef} active={active} nearView={nearView} engaged={engaged} />
      <div className="p-3 space-y-1">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <span className="w-3 h-3 rounded-full" style={{ backgroundColor: TIER_COLORS[tier] }} />
            <span className="text-white font-medium capitalize">
              {TIER_EMOJIS[tier]} {tier.replace('_', ' ')}
            </span>
          </div>
          <span
            className="text-xs font-mono font-medium px-1.5 py-0.5 rounded-sm"
            style={{ backgroundColor: `${TIER_COLORS[tier]}22`, color: TIER_TEXT_COLORS[tier], border: `1px solid ${TIER_COLORS[tier]}55` }}
          >{TIER_RANGES[tier]}</span>
        </div>
        <p className="text-gray-400 text-xs leading-relaxed">
          {TIER_DESCRIPTIONS[tier]}
        </p>
        <Button type="button" onClick={() => onPreview(tier)} aria-pressed={selected} variant="secondary" size="compact" touchTarget="always">
          Preview {tier.replace('_', ' ')}
        </Button>
      </div>
    </div>
  )
}

const Systems = () => {
  const [{ view, revision }, setSelection] = useState({ view: 'perspective', revision: 0 })
  const [activeBodyId, setActiveBodyId] = useState(null)
  const controlsRef = useRef(null)
  const showcaseRef = useRef(null)
  const summaryId = useId()
  const { active, nearView } = useCanvasActive(showcaseRef)
  const [motionPaused] = useMotionPaused()
  const paused = motionPaused || !active
  const {
    contextLost: showcaseContextLost,
    canvasKey: showcaseCanvasKey,
    attachCanvas: attachShowcaseCanvas,
    reloadCanvas: reloadShowcaseCanvas,
  } = useWebGLContextRecovery(nearView)
  const selectedBody = TIER_BODIES[view]
  const showcaseLoadState = useSceneLoadState({
    mounted: nearView,
    identityKey: `${view}:${revision}:${showcaseCanvasKey}`,
  })
  const showShowcaseLoading = !showcaseContextLost && showcaseLoadState.showLoading

  const selectView = (nextView) => setSelection(previous => ({ view: nextView, revision: previous.revision + 1 }))
  const previewTier = (tier) => {
    selectView(tier)
    showcaseRef.current?.focus({ preventScroll: true })
    showcaseRef.current?.scrollIntoView?.({ block: 'nearest' })
  }
  const handleHighlightBody = (bodyId) => {
    if (bodyId && selectedBody) selectView('perspective')
    setActiveBodyId(bodyId)
  }
  const showcaseSummary = `Celestial body showcase: ${SHOWCASE_BODIES.length} bodies across ${TIER_ORDER.length} tiers and ${MOCK_BUY_ORDERS.length} incoming buy orders.`

  return (
    <div className="space-y-6">
      <PageHeader title="Celestial Body Showcase" description={
        selectedBody
          ? 'Drag or use the camera controls to orbit the selected body. Choose a camera view to return to the full system.'
          : 'Full hierarchical system with every body type at scale. Drag, scroll, or use the camera controls and keyboard shortcuts to navigate.'
      } />

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-gray-400 text-xs uppercase tracking-wider mr-1">View:</span>
          {Object.entries(CAMERA_VIEWS).map(([key, cameraView]) => (
            <Button
              key={key}
              onClick={() => selectView(key)}
              aria-pressed={view === key}
              variant={view === key ? 'accent' : 'secondary'} size="compact-xs"
              className="focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-blue-400"
            >
              {cameraView.name}
            </Button>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <CelestialCameraToolbar
            controlsRef={controlsRef}
            allowZoom={!selectedBody}
            onReset={() => selectView(view)}
          />
          <MotionPauseButton />
        </div>
      </div>

      <div
        ref={showcaseRef}
        tabIndex={-1}
        role="region"
        aria-label={selectedBody ? `${view.replace('_', ' ')} preview` : 'Celestial system preview'}
        aria-describedby={summaryId}
        onKeyDown={(event) => handleCameraKeyDown(event, controlsRef, { allowZoom: !selectedBody, onReset: () => selectView(view) })}
        className="relative rounded-lg overflow-hidden border border-gray-700 bg-gray-900 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-blue-400"
        style={{ aspectRatio: '16/9' }}
      >
        {nearView && (
          <PanelErrorBoundary
            title={selectedBody ? `${view.replace('_', ' ')} preview` : 'Celestial showcase'}
            resetKeys={[view, revision, showcaseCanvasKey]}
            onRetry={reloadShowcaseCanvas}
            onErrorChange={showcaseLoadState.setHasError}
            className="h-full flex flex-col justify-between"
          >
            <Canvas
              key={showcaseCanvasKey}
              dpr={[1, 1.5]}
              camera={SHOWCASE_CAMERA}
              frameloop={paused ? 'demand' : 'always'}
              gl={{ antialias: false, alpha: false }}
              onCreated={({ gl, invalidate }) => {
                gl.setClearColor(CANVAS_BG)
                gl.domElement?.setAttribute?.('aria-describedby', summaryId)
                attachShowcaseCanvas(gl.domElement, () => {
                  gl.setClearColor(CANVAS_BG)
                  invalidate()
                })
              }}
            >
              <Suspense
                fallback={
                  <SceneLoadingBoundary
                    generation={showcaseLoadState.generation}
                    onPendingChange={showcaseLoadState.setPendingForGeneration}
                  />
                }
              >
                {selectedBody
                  ? <SingleBodyScene key={view} body={selectedBody} controlsRef={controlsRef} paused={paused} />
                  : (
                    <CelestialScene
                      bodies={SHOWCASE_BODIES}
                      buyOrders={MOCK_BUY_ORDERS}
                      maxUsdcDeployed={MAX_USDC}
                      controlsRef={controlsRef}
                      reducedMotion={paused}
                      activeBodyId={activeBodyId}
                      onActiveBodyChange={setActiveBodyId}
                    />
                  )}
                <CameraController key={revision} targetView={view} controlsRef={controlsRef} />
                <SceneReadyMarker generation={showcaseLoadState.generation} onReady={showcaseLoadState.markReady} />
              </Suspense>
            </Canvas>
          </PanelErrorBoundary>
        )}
        {showShowcaseLoading && (
          <LoadingState
            message={selectedBody ? `Loading ${view.replace('_', ' ')} preview...` : 'Loading celestial showcase...'}
            className="pointer-events-none absolute inset-0 flex items-center justify-center text-xs text-gray-400"
          />
        )}
        {showcaseContextLost && <WebGLContextFallback onReload={reloadShowcaseCanvas} />}
      </div>

      <CelestialDataTable
        summaryId={summaryId}
        summary={[showcaseSummary]}
        bodies={SHOWCASE_BODIES}
        buyOrders={MOCK_BUY_ORDERS}
        maxUsdcDeployed={MAX_USDC}
        baseCurrency="BTC"
        highlightedBodyId={selectedBody ? null : activeBodyId}
        onHighlightBody={handleHighlightBody}
      />

      <div className="grid grid-cols-2 sm:grid-cols-5 lg:grid-cols-9 gap-2 text-sm">
        {TIER_ORDER.map((tier) => (
          <div key={tier} className="flex items-center gap-2 px-3 py-2 bg-gray-800 rounded-sm">
            <span className="w-3 h-3 rounded-full shrink-0" style={{ backgroundColor: TIER_COLORS[tier] }} />
            <span className="text-gray-300">{TIER_EMOJIS[tier]} {tier.replace('_', ' ')}</span>
          </div>
        ))}
      </div>

      <div>
        <h2 className="text-lg font-semibold text-white mb-3">Body Types</h2>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
          {TIER_ORDER.map((tier) => {
            const body = TIER_BODIES[tier]
            if (!body) return null

            return (
              <TierCard
                key={tier}
                tier={tier}
                body={body}
                selected={view === tier}
                onPreview={previewTier}
              />
            )
          })}
        </div>
      </div>
    </div>
  )
}

export default Systems
