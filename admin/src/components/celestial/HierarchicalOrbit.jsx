import { useRef, useMemo } from 'react'
import { useFrame } from '@react-three/fiber'
import { motionTime } from './frameMotion'
import CelestialBody from './CelestialBody'
import BlackHole from './BlackHole'
import GalaxyBody from './GalaxyBody'
import NebulaBody from './NebulaBody'
import {
  getHierarchicalRadius, getHierarchicalSpeed,
  TIER_COLORS, RING_OPACITY,
} from './celestialConstants'
import { splitOrbitChain, getSiblingOrbitRadius } from './orbitLayout'

/**
 * Orbital path ring rendered relative to a parent body
 */
const ChildOrbitRing = ({ radius, tier }) => {
  const color = TIER_COLORS[tier] || TIER_COLORS.satellite
  const opacity = RING_OPACITY[tier] || 0.08

  const points = useMemo(() => {
    const segments = 128
    const pts = []
    for (let i = 0; i <= segments; i++) {
      const angle = (i / segments) * Math.PI * 2
      pts.push(Math.cos(angle) * radius, 0, Math.sin(angle) * radius)
    }
    return new Float32Array(pts)
  }, [radius])

  return (
    <line>
      {/* Keyed so a new radius gets fresh GPU buffers and bounds */}
      <bufferGeometry key={radius}>
        <bufferAttribute attach="attributes-position" args={[points, 3]} />
      </bufferGeometry>
      <lineBasicMaterial color={color} transparent opacity={opacity} />
    </line>
  )
}

/**
 * Group that orbits its parent at a given radius and speed.
 * Depth 0 (center body) stays stationary.
 */
const OrbitingGroup = ({ radius, speed, angleOffset = 0, children }) => {
  const groupRef = useRef()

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
const HierarchicalOrbit = ({ bodies, depth = 0, activeBodyId, onBodyHover, parentOrbitRadius, maxUsdcDeployed, baseCurrency = 'BTC', quoteCurrency, angleOffset = 0 }) => {
  if (bodies.length === 0) return null

  const { current, siblings, descendants } = splitOrbitChain(bodies)
  // Use parent-computed dynamic radius if provided, otherwise fall back to depth-based
  const radius = parentOrbitRadius ?? getHierarchicalRadius(depth)
  const speed = getHierarchicalSpeed(depth)

  // Shared orbit radius for siblings (use max to prevent any overlap)
  const childOrbitRadius = getSiblingOrbitRadius(depth, current, siblings, maxUsdcDeployed)

  const bodyProps = { body: current, showTooltip: activeBodyId === current.id, onHover: onBodyHover, maxUsdcDeployed, baseCurrency, quoteCurrency }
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
      {bodyElement}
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
            parentOrbitRadius={childOrbitRadius}
            maxUsdcDeployed={maxUsdcDeployed}
            baseCurrency={baseCurrency}
            quoteCurrency={quoteCurrency}
            angleOffset={childAngleOffset}
          />
        )
      })}
    </OrbitingGroup>
  )
}

export default HierarchicalOrbit
