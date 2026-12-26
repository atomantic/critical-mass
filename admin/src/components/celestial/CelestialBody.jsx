import { useRef, memo } from 'react'
import { useFrame } from '@react-three/fiber'
import {
  TIER_COLORS, CORE_COLORS,
  GLOW_INTENSITY, EMISSIVE_INTENSITY, MIN_GLOW_OPACITY, STELLAR_TIERS, getBodySize, bodyPropsEqual,
} from './celestialConstants'
import { useTpGlowScale } from './livePrice'
import CelestialTooltip from './CelestialTooltip'
import FresnelGlow from './FresnelGlow'
import MoonGeometry from './MoonGeometry'
import SatelliteGeometry from './SatelliteGeometry'
import HypergiantGeometry from './HypergiantGeometry'
import AsteroidGeometry from './AsteroidGeometry'
import SunGeometry from './SunGeometry'
import PlanetGeometry from './PlanetGeometry'
import { motionStep } from './frameMotion'

/**
 * Individual celestial body (visual only — parent handles orbital positioning).
 *
 * Rocky/mechanical bodies (satellite, asteroid, moon, planet):
 *   MeshStandardMaterial with emissive tint + thin BackSide glow halo
 *
 * Stellar bodies (sun, hypergiant):
 *   Bright MeshBasicMaterial (unlit, full brightness -> bloom does the glow)
 *   + one thin BackSide halo for color tint. Bloom handles the rest.
 */
const CelestialBody = memo(({ body, showTooltip, onHover, onCloseTooltip, maxUsdcDeployed, baseCurrency = 'BTC', quoteCurrency, livePrice }) => {
  const meshRef = useRef(null)
  // Brightens the halo as the price nears this body's take-profit.
  const tpGlowScale = useTpGlowScale(body, livePrice)

  const color = TIER_COLORS[body.tier] || TIER_COLORS.satellite
  const glowInt = GLOW_INTENSITY[body.tier] || 0.3
  const minGlowOpacity = MIN_GLOW_OPACITY[body.tier] || 0.08
  const emissiveInt = EMISSIVE_INTENSITY[body.tier] || 0.2
  const size = getBodySize(body.costBasis, maxUsdcDeployed)
  const hasTP = body.tpPrice > 0
  const isStellar = STELLAR_TIERS.has(body.tier)
  const coreColor = CORE_COLORS[body.tier] || '#ffffff'

  useFrame((state, delta) => {
    // Slow self-rotation
    if (meshRef.current) {
      meshRef.current.rotation.y += 0.005 * motionStep(state, delta)
    }
  })

  const isMoon = body.tier === 'moon'
  const isSatellite = body.tier === 'satellite'
  const isAsteroid = body.tier === 'asteroid'
  const isHypergiant = body.tier === 'hypergiant'
  const isSun = body.tier === 'sun'
  const isPlanet = body.tier === 'planet'
  const useGroupGeometry = isMoon || isSatellite || isAsteroid || isHypergiant || isSun || isPlanet
  const usesSphericalHalo = !isSatellite && !isAsteroid
  const glowScale = isMoon ? 1.16 : isStellar ? 1.3 : 1.4

  return (
    <group>
      {/* Main body */}
      {useGroupGeometry ? (
        <group
          ref={meshRef}
          onPointerOver={(e) => { e.stopPropagation(); onHover(body.id) }}
        >
          {isMoon && <MoonGeometry size={size} color={color} emissiveInt={emissiveInt} />}
          {isSatellite && <SatelliteGeometry size={size} color={color} emissiveInt={emissiveInt} />}
          {isAsteroid && <AsteroidGeometry size={size} color={color} emissiveInt={emissiveInt} />}
          {isHypergiant && <HypergiantGeometry size={size} />}
          {isSun && <SunGeometry size={size} />}
          {isPlanet && <PlanetGeometry size={size} color={color} emissiveInt={emissiveInt} mergeCount={body.mergeCount} />}
        </group>
      ) : (
        <mesh
          ref={meshRef}
          onPointerOver={(e) => { e.stopPropagation(); onHover(body.id) }}
        >
          <sphereGeometry args={[size, 24, 24]} />
          {isStellar ? (
            <meshBasicMaterial color={coreColor} />
          ) : (
            <meshStandardMaterial
              color={color}
              emissive={color}
              emissiveIntensity={emissiveInt}
              roughness={0.4}
              metalness={0.3}
            />
          )}
        </mesh>
      )}

      {/* Spherical halo works for round bodies; irregular/mechanical bodies handle readability in their own geometry */}
      {usesSphericalHalo && (
        <FresnelGlow
          size={size}
          scale={glowScale}
          color={color}
          power={isStellar ? 1.8 : 2.4}
          intensity={hasTP ? Math.max(minGlowOpacity * 4, glowInt * 0.5) : minGlowOpacity * 4}
          pulse={hasTP ? 0 : 0.1}
          segments={16}
          intensityScale={tpGlowScale}
        />
      )}

      {/* Satellites and asteroids carry no halo of their own; this one is dark
          until the price nears their take-profit, then lights up. */}
      {!usesSphericalHalo && hasTP && (
        <FresnelGlow
          size={size}
          scale={glowScale}
          color={color}
          power={2.4}
          intensity={glowInt * 0.5}
          segments={16}
          intensityScale={() => tpGlowScale() - 1}
          interactive={false}
        />
      )}

      {/* Pinned tooltip */}
      {showTooltip && <CelestialTooltip body={body} position={[0, size + 0.5, 0]} maxUsdcDeployed={maxUsdcDeployed} baseCurrency={baseCurrency} quoteCurrency={quoteCurrency} livePrice={livePrice} onClose={onCloseTooltip} />}
    </group>
  )
}, bodyPropsEqual)

CelestialBody.displayName = 'CelestialBody'

export default CelestialBody
