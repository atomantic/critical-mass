import { useEffect, useMemo, useState, useCallback, useRef, useLayoutEffect } from 'react'
import { useThree } from '@react-three/fiber'
import BloomEffect from './BloomEffect'
import OrbitControlsLite from './OrbitControlsLite'
import Starfield from './Starfield'
import HierarchicalOrbit from './HierarchicalOrbit'
import IncomingOrder from './IncomingOrder'
import { sortCelestialBodies, getSystemBounds, getIncomingOrderExtent } from './orbitLayout'
import { fitCameraToBounds } from './cameraFit'

const NOOP = () => {}

/**
 * Places the camera/controls so the whole orbital envelope is in frame. Runs on
 * mount and whenever the fitted distance or viewport aspect changes (a body or
 * layout change), never per frame, so manual orbit/zoom is left alone between.
 */
const CameraFit = ({ fit, controlsRef }) => {
  const camera = useThree(s => s.camera)
  const invalidate = useThree(s => s.invalidate)
  const [px, py, pz] = fit.position

  useLayoutEffect(() => {
    camera.position.set(px, py, pz)
    camera.far = fit.far
    camera.lookAt(0, 0, 0)
    camera.updateProjectionMatrix()
    const controls = controlsRef.current
    if (controls) {
      controls.minDistance = fit.minDistance
      controls.maxDistance = fit.maxDistance
      controls.target.set(0, 0, 0)
      controls.update()
      controls.saveState?.()
    }
    invalidate()
  }, [camera, controlsRef, invalidate, px, py, pz, fit.far, fit.minDistance, fit.maxDistance])

  return null
}

/**
 * R3F scene composition: lights, stars, hierarchical orbits, bloom, controls.
 * Bodies are sorted largest-first; the largest sits at center and each
 * subsequent body orbits the next-larger one in a nested chain.
 */
const CelestialScene = ({ bodies = [], buyOrders = [], maxUsdcDeployed, baseCurrency = 'BTC', quoteCurrency, controlsRef, reducedMotion = false, active = true, fitCamera = false, compact = false, livePrice, onBodySelect, activeBodyId: controlledActiveBodyId, onActiveBodyChange }) => {
  const sortedBodies = useMemo(() => sortCelestialBodies(bodies), [bodies])

  // A price tick changes only what frame callbacks read; a visible
  // demand-rendered (paused) canvas needs one redraw to show it. Off-screen
  // and hidden-tab canvases skip ticks while inactive and sync once on resume
  // if the price moved while hidden. That redraw moves nothing: motion advances
  // only while the loop is running.
  const invalidate = useThree(s => s.invalidate)
  const lastSyncedPriceRef = useRef(livePrice?.current)
  useEffect(() => {
    if (!livePrice || !active) return
    if (!Object.is(lastSyncedPriceRef.current, livePrice.current)) {
      lastSyncedPriceRef.current = livePrice.current
      invalidate()
    }
    return livePrice.subscribe(() => {
      lastSyncedPriceRef.current = livePrice.current
      invalidate()
    })
  }, [livePrice, invalidate, active])

  // Opt-in framing (previews): derive the camera from the actual hierarchy
  // bounds instead of the caller's fixed camera.
  const aspect = useThree(s => s.size.width / s.size.height)
  const fov = useThree(s => s.camera.fov)
  const incomingCount = buyOrders.length
  const incomingExtent = useMemo(
    () => buyOrders.reduce((max, order) => Math.max(max, getIncomingOrderExtent(order, maxUsdcDeployed)), 0),
    [buyOrders, maxUsdcDeployed],
  )
  const bounds = useMemo(
    () => getSystemBounds(bodies, maxUsdcDeployed, { incomingCount, incomingExtent }),
    [bodies, maxUsdcDeployed, incomingCount, incomingExtent],
  )
  const fit = useMemo(
    () => (fitCamera ? fitCameraToBounds(bounds, { aspect, fov }) : null),
    [fitCamera, bounds, aspect, fov],
  )
  const internalControlsRef = useRef(null)
  const activeControlsRef = controlsRef ?? internalControlsRef

  const hasHighTier = bodies.some(b => ['sun', 'hypergiant', 'nebula', 'galaxy', 'black_hole'].includes(b.tier))
  const hasBlackHole = bodies.some(b => b.tier === 'black_hole')

  // Pinned tooltip: stays on last-hovered or keyboard-highlighted body until replaced or dismissed
  const [uncontrolledActiveBodyId, setUncontrolledActiveBodyId] = useState(null)
  const isControlled = controlledActiveBodyId !== undefined
  const activeBodyId = isControlled ? controlledActiveBodyId : uncontrolledActiveBodyId
  const setActiveBodyId = useCallback((nextBodyId) => {
    if (!isControlled) setUncontrolledActiveBodyId(nextBodyId)
    onActiveBodyChange?.(nextBodyId)
  }, [isControlled, onActiveBodyChange])
  const onBodyHover = useCallback((bodyId) => setActiveBodyId(bodyId), [setActiveBodyId])
  const onCloseTooltip = useCallback(() => setActiveBodyId(null), [setActiveBodyId])

  return (
    <>
      {/* Camera controls — pan enabled for better navigation */}
      <OrbitControlsLite
        ref={activeControlsRef}
        enabled={!compact}
        autoRotate={!reducedMotion && active}
        autoRotateSpeed={0.3}
        enablePan={!compact}
        enableZoom={!compact}
        enableRotate={!compact}
        panSpeed={0.8}
        minDistance={fit?.minDistance ?? 4}
        maxDistance={fit?.maxDistance ?? 40}
        maxPolarAngle={Math.PI * 0.85}
        minPolarAngle={Math.PI * 0.15}
      />
      {fit && <CameraFit fit={fit} controlsRef={activeControlsRef} />}

      {/* Fog for depth — keep it subtle so the scene retains contrast */}
      <fog attach="fog" args={['#111827', fit?.fogNear ?? 38, fit?.fogFar ?? 96]} />

      {/* Ambient and Global Depth Lighting */}
      <hemisphereLight intensity={0.32} groundColor="#020617" color="#C7D2FE" />
      <ambientLight intensity={hasHighTier ? 0.24 : 0.42} />

      {/* Central point light - amber/red glow from center */}
      <pointLight
        position={[0, 0, 0]}
        color={hasBlackHole ? '#EF4444' : '#F59E0B'}
        intensity={hasHighTier ? 4.0 : 2.0}
        distance={50}
        decay={1.5}
      />

      {/* Secondary fill lights for visibility on dark sides */}
      <pointLight position={[0, 10, 0]} color="#ffffff" intensity={0.6} distance={34} decay={1.5} />
      <pointLight position={[0, -10, 0]} color="#60A5FA" intensity={0.35} distance={34} decay={2} />

      {/* Rim fill light */}
      <directionalLight position={[5, 3, 5]} intensity={0.45} color="#ffffff" />
      <directionalLight position={[-4, 2, 6]} intensity={0.2} color="#FDBA74" />

      {/* Starfield background — single lightweight layer on compact preview cards */}
      {compact ? (
        <Starfield radius={60} depth={50} count={500} factor={3.2} saturation={0.15} seed={1} />
      ) : (
        <>
          <Starfield radius={60} depth={50} count={1800} factor={3.2} saturation={0.15} seed={1} />
          <Starfield radius={100} depth={80} count={1600} factor={2.1} saturation={0.25} seed={2} />
          <Starfield radius={140} depth={110} count={2400} factor={1.2} saturation={0.4} seed={3} />
        </>
      )}

      {/* Hierarchical celestial bodies - largest at center, each smaller orbits the next-larger */}
      <HierarchicalOrbit
        bodies={sortedBodies}
        activeBodyId={compact ? null : activeBodyId}
        onBodyHover={compact ? NOOP : onBodyHover}
        onCloseTooltip={compact ? NOOP : onCloseTooltip}
        onBodySelect={compact ? undefined : onBodySelect}
        maxUsdcDeployed={maxUsdcDeployed}
        baseCurrency={baseCurrency}
        quoteCurrency={quoteCurrency}
        livePrice={livePrice}
      />

      {/* Incoming buy orders as wireframe satellites */}
      {buyOrders.map((order, i) => (
        <IncomingOrder
          key={order.orderId || i}
          order={order}
          index={i}
          total={buyOrders.length}
          maxUsdcDeployed={maxUsdcDeployed}
          // With orders, the fitted bounds end just past their ring. The
          // unfitted showcase keeps the default: its camera cannot see that far out.
          radius={fitCamera ? bounds.incomingRadius : undefined}
        />
      ))}

      {/* Bloom post-processing (skipped on compact previews so R3F renders directly) */}
      {!compact && <BloomEffect threshold={0.75} strength={0.25} radius={0.45} smoothWidth={0.18} samples={4} />}
    </>
  )
}

export default CelestialScene
