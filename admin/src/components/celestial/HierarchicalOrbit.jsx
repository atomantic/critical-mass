import { useRef, useMemo, useLayoutEffect } from 'react'
import { useFrame } from '@react-three/fiber'
import { motionTime } from './frameMotion'
import CelestialBody from './CelestialBody'
import BlackHole from './BlackHole'
import GalaxyBody from './GalaxyBody'
import NebulaBody from './NebulaBody'
import {
  getHierarchicalRadius, getHierarchicalSpeed, getTargetMarkerReach, isClickWithoutDrag,
  TIER_COLORS, RING_OPACITY, RECOVERY_RING_COLOR, MANUAL_MARKER_COLOR, MANUAL_MARKER_LIFT, MANUAL_MARKER_SIZE,
} from './celestialConstants'
import { splitOrbitChain, getSiblingOrbitRadius } from './orbitLayout'

/**
 * Orbital path ring rendered relative to a parent body. `dashed` with its own
 * `color`/`opacity` draws the recovery ring around a body instead.
 */
const ChildOrbitRing = ({ radius, tier, color: colorOverride, opacity: opacityOverride, dashed = false }) => {
  const color = colorOverride || TIER_COLORS[tier] || TIER_COLORS.satellite
  const opacity = opacityOverride ?? (RING_OPACITY[tier] || 0.08)
  const lineRef = useRef(null)

  const points = useMemo(() => {
    const segments = 128
    const pts = []
    for (let i = 0; i <= segments; i++) {
      const angle = (i / segments) * Math.PI * 2
      pts.push(Math.cos(angle) * radius, 0, Math.sin(angle) * radius)
    }
    return new Float32Array(pts)
  }, [radius])

  // Dashes are laid out along the line's cumulative distances.
  useLayoutEffect(() => {
    if (dashed) lineRef.current?.computeLineDistances?.()
  }, [dashed, points])

  return (
    <line ref={lineRef}>
      {/* Keyed so a new radius gets fresh GPU buffers and bounds */}
      <bufferGeometry key={radius}>
        <bufferAttribute attach="attributes-position" args={[points, 3]} />
      </bufferGeometry>
      {dashed ? (
        <lineDashedMaterial color={color} transparent opacity={opacity} dashSize={radius * 0.12} gapSize={radius * 0.08} />
      ) : (
        <lineBasicMaterial color={color} transparent opacity={opacity} />
      )}
    </line>
  )
}

/**
 * Static marks for bodies whose take-profit is not the default markup: a cool
 * dashed ring around a recovery body, a small amber diamond above a manual one.
 */
const TargetModeMarker = ({ body, maxUsdcDeployed }) => {
  if (body.targetMode !== 'recovery' && body.targetMode !== 'manual') return null
  const { markerAt } = getTargetMarkerReach(body, maxUsdcDeployed)
  if (body.targetMode === 'recovery') {
    return <ChildOrbitRing radius={markerAt} color={RECOVERY_RING_COLOR} opacity={0.6} dashed />
  }
  return (
    <mesh position={[0, markerAt + MANUAL_MARKER_LIFT, 0]} name="manual-target-marker">
      <octahedronGeometry args={[MANUAL_MARKER_SIZE, 0]} />
      <meshBasicMaterial color={MANUAL_MARKER_COLOR} />
    </mesh>
  )
}

/**
 * Group that orbits its parent at a given radius and speed.
 * Depth 0 (center body) stays stationary.
 */
const OrbitingGroup = ({ radius, speed, angleOffset = 0, children }) => {
  const groupRef = useRef(null)

  useFrame((state) => {
    if (!groupRef.current || radius === 0) return
    const angle = motionTime(state) * speed + angleOffset
    groupRef.current.position.x = Math.cos(angle) * radius
    groupRef.current.position.z = Math.sin(angle) * radius
  })

  return <group ref={groupRef}>{children}</group>
}

/**
 * Recursive hierarchical orbit system.
 * Bodies must be sorted largest-first (by tier rank, then costBasis).
 * Same-tier bodies are rendered as siblings orbiting their shared parent
 * with angular offsets, rather than chaining off each other.
 *
 *   body[0] → center (stationary)
 *   Same-tier group after body[0] → all orbit body[0] as siblings
 *   Next tier group → orbits first sibling of previous tier, etc.
 */
const HierarchicalOrbit = ({ bodies, depth = 0, activeBodyId, onBodyHover, onCloseTooltip, onBodySelect, parentOrbitRadius, maxUsdcDeployed, baseCurrency = 'BTC', quoteCurrency, livePrice, angleOffset = 0 }) => {
  if (bodies.length === 0) return null

  const { current, siblings, descendants } = splitOrbitChain(bodies)
  // Use parent-computed dynamic radius if provided, otherwise fall back to depth-based
  const radius = parentOrbitRadius ?? getHierarchicalRadius(depth)
  const speed = getHierarchicalSpeed(depth)

  // Shared orbit radius for siblings (use max to prevent any overlap)
  const childOrbitRadius = getSiblingOrbitRadius(depth, current, siblings, maxUsdcDeployed)

  const bodyProps = { body: current, showTooltip: activeBodyId === current.id, onHover: onBodyHover, onCloseTooltip, maxUsdcDeployed, baseCurrency, quoteCurrency, livePrice }
  const bodyElement = current.tier === 'black_hole' ? (
    <BlackHole {...bodyProps} />
  ) : current.tier === 'galaxy' ? (
    <GalaxyBody {...bodyProps} />
  ) : current.tier === 'nebula' ? (
    <NebulaBody {...bodyProps} />
  ) : (
    <CelestialBody {...bodyProps} />
  )

  return (
    <OrbitingGroup radius={radius} speed={speed} angleOffset={angleOffset}>
      {/* Clicks on the body (not its orbiting children) select it; a drag that
          rotates the camera and ends over the body does not. */}
      <group onClick={onBodySelect ? (e) => {
        e.stopPropagation()
        if (isClickWithoutDrag(e)) onBodySelect(current)
      } : undefined}>
        {bodyElement}
      </group>
      <TargetModeMarker body={current} maxUsdcDeployed={maxUsdcDeployed} />
      {siblings.length > 0 && (
        <ChildOrbitRing radius={childOrbitRadius} tier={siblings[0].tier} />
      )}
      {siblings.map((child, i) => {
        const childAngleOffset = (i / siblings.length) * Math.PI * 2
        // First sibling carries descendants for further nesting
        const childBodies = i === 0 ? [child, ...descendants] : [child]
        return (
          <HierarchicalOrbit
            key={child.id}
            bodies={childBodies}
            depth={depth + 1}
            activeBodyId={activeBodyId}
            onBodyHover={onBodyHover}
            onCloseTooltip={onCloseTooltip}
            onBodySelect={onBodySelect}
            parentOrbitRadius={childOrbitRadius}
            maxUsdcDeployed={maxUsdcDeployed}
            baseCurrency={baseCurrency}
            quoteCurrency={quoteCurrency}
            livePrice={livePrice}
            angleOffset={childAngleOffset}
          />
        )
      })}
    </OrbitingGroup>
  )
}

export default HierarchicalOrbit
