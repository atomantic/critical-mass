import { useRef, memo } from 'react'
import { useFrame } from '@react-three/fiber'
import { ORBITAL_RADII, ORBITAL_SPEEDS, TIER_COLORS, getIncomingOrderSize } from './celestialConstants'
import SatelliteGeometry from './SatelliteGeometry'
import { motionStep, motionTime } from './frameMotion'

/**
 * Open buy orders rendered as wireframe "under construction" satellites,
 * sized by their notional on the same curve as the body they would become.
 */
const IncomingOrder = memo(({ order, index, total, radius = ORBITAL_RADII.satellite + 1, maxUsdcDeployed }) => {
  const groupRef = useRef(null)
  const meshRef = useRef(null)
  const materialsRef = useRef(null)

  const speed = ORBITAL_SPEEDS.satellite * 0.7
  const angleOffset = total > 1 ? (index / total) * Math.PI * 2 + Math.PI : Math.PI // Offset from real satellites
  const size = getIncomingOrderSize(order, maxUsdcDeployed)

  useFrame((state, delta) => {
    if (!groupRef.current) return
    const time = motionTime(state)
    const angle = time * speed + angleOffset

    groupRef.current.position.set(
      Math.cos(angle) * radius,
      0,
      Math.sin(angle) * radius
    )

    // Pulsing opacity + rotation on composite group
    if (meshRef.current) {
      // Cache material refs on first frame to avoid per-frame traversal
      if (!materialsRef.current) {
        materialsRef.current = []
        meshRef.current.traverse((child) => {
          if (!child.material) return
          const mats = Array.isArray(child.material) ? child.material : [child.material]
          materialsRef.current.push(...mats.filter(Boolean))
        })
      }
      const opacity = 0.2 + Math.sin(time * 3 + index) * 0.1
      materialsRef.current.forEach((mat) => {
        mat.opacity = opacity
        mat.transparent = opacity < 1
      })
      const step = motionStep(state, delta)
      meshRef.current.rotation.y += 0.01 * step
      meshRef.current.rotation.x += 0.005 * step
    }
  })

  return (
    <group ref={groupRef} position={[radius, 0, 0]}>
      <group ref={meshRef}>
        <SatelliteGeometry size={size} color={TIER_COLORS.satellite} wireframe />
      </group>
    </group>
  )
}, (prev, next) =>
  prev.index === next.index &&
  prev.total === next.total &&
  prev.radius === next.radius &&
  prev.maxUsdcDeployed === next.maxUsdcDeployed &&
  prev.order?.orderId === next.order?.orderId &&
  prev.order?.size === next.order?.size &&
  prev.order?.price === next.order?.price &&
  prev.order?.sizeUsdc === next.order?.sizeUsdc
)

IncomingOrder.displayName = 'IncomingOrder'

export default IncomingOrder
