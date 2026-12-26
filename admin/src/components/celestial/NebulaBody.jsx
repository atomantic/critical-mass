import { useRef, useMemo, memo } from 'react'
import { useFrame } from '@react-three/fiber'
import { motionStep } from './frameMotion'
import { AdditiveBlending, Color } from 'three'
import { getBodySize, bodyPropsEqual } from './celestialConstants'
import CelestialTooltip from './CelestialTooltip'
import { useTpGlowScale } from './livePrice'
import FresnelGlow from './FresnelGlow'

const CLOUD_LAYERS = 3
const POINTS_PER_LAYER = 800
const CORE_POINTS = 300
const TOTAL = CLOUD_LAYERS * POINTS_PER_LAYER + CORE_POINTS

// Soft circular particles for volumetric gas cloud — avoids harsh square pixel sparkles
const NEBULA_VERT = /* glsl */`
  attribute vec3 color;
  varying vec3 vColor;
  void main() {
    vColor = color;
    vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
    gl_PointSize = clamp(26.0 / -mvPosition.z, 2.0, 16.0);
    gl_Position = projectionMatrix * mvPosition;
  }
`

const NEBULA_FRAG = /* glsl */`
  varying vec3 vColor;
  void main() {
    vec2 uv = gl_PointCoord - vec2(0.5);
    float d = length(uv);
    if (d > 0.5) discard;
    float a = (1.0 - smoothstep(0.05, 0.5, d)) * 0.5;
    gl_FragColor = vec4(vColor, a);
  }
`

const buildNebulaGeometry = (size) => {
  const positions = new Float32Array(TOTAL * 3)
  const colors = new Float32Array(TOTAL * 3)

  const cyanCore = new Color('#CFFAFE')
  const teal = new Color('#06B6D4')
  const purple = new Color('#7C3AED')
  const rose = new Color('#F43F5E')
  const scratch = new Color()

  let idx = 0

  for (let layer = 0; layer < CLOUD_LAYERS; layer++) {
    const layerAngle = (layer / CLOUD_LAYERS) * Math.PI * 2
    const offsetX = Math.cos(layerAngle) * size * 0.3
    const offsetZ = Math.sin(layerAngle) * size * 0.3
    const layerColor = layer === 0 ? teal : layer === 1 ? purple : rose

    for (let i = 0; i < POINTS_PER_LAYER; i++) {
      const r = size * 1.8 * Math.sqrt(-2 * Math.log(Math.max(Math.random(), 0.001))) * 0.4
      const theta = Math.random() * Math.PI * 2
      const phi = Math.acos(2 * Math.random() - 1)

      const x = offsetX + r * Math.sin(phi) * Math.cos(theta)
      const y = r * Math.sin(phi) * Math.sin(theta) * 0.6
      const z = offsetZ + r * Math.cos(phi)

      positions[idx * 3] = x
      positions[idx * 3 + 1] = y
      positions[idx * 3 + 2] = z

      const dist = Math.sqrt(x * x + y * y + z * z) / (size * 1.5)
      scratch.lerpColors(cyanCore, layerColor, Math.min(dist, 1))
      colors[idx * 3] = scratch.r
      colors[idx * 3 + 1] = scratch.g
      colors[idx * 3 + 2] = scratch.b

      idx++
    }
  }

  for (let i = 0; i < CORE_POINTS; i++) {
    const r = Math.random() * size * 0.4
    const theta = Math.random() * Math.PI * 2
    const phi = Math.acos(2 * Math.random() - 1)

    positions[idx * 3] = r * Math.sin(phi) * Math.cos(theta)
    positions[idx * 3 + 1] = r * Math.sin(phi) * Math.sin(theta) * 0.5
    positions[idx * 3 + 2] = r * Math.cos(phi)

    scratch.lerpColors(cyanCore, teal, r / (size * 0.4))
    colors[idx * 3] = scratch.r
    colors[idx * 3 + 1] = scratch.g
    colors[idx * 3 + 2] = scratch.b

    idx++
  }

  return { positions, colors }
}

const NebulaBody = memo(({ body, showTooltip, onHover, onCloseTooltip, maxUsdcDeployed, baseCurrency = 'BTC', quoteCurrency, livePrice }) => {
  const tpGlowScale = useTpGlowScale(body, livePrice)
  const pointsRef = useRef(null)

  const size = getBodySize(body.costBasis, maxUsdcDeployed)
  const hasTP = body.tpPrice > 0

  const { positions, colors } = useMemo(() => buildNebulaGeometry(size), [size])

  useFrame((state, delta) => {
    if (pointsRef.current) {
      const step = motionStep(state, delta)
      pointsRef.current.rotation.y += 0.002 * step
      pointsRef.current.rotation.x += 0.0005 * step
    }
  })

  return (
    <group>
      <mesh onPointerOver={(e) => { e.stopPropagation(); onHover(body.id) }}>
        <sphereGeometry args={[size * 1.5, 8, 8]} />
        <meshBasicMaterial visible={false} />
      </mesh>

      <mesh>
        <sphereGeometry args={[size * 0.16, 16, 16]} />
        <meshBasicMaterial color="#CFFAFE" transparent opacity={0.65} />
      </mesh>

      {/* Core glow + ellipsoid gas envelopes — fresnel so density reads at the limbs */}
      <FresnelGlow size={size * 0.3} scale={2.0} color="#06B6D4" power={1.8} intensity={hasTP ? 0.6 : 0.5} pulse={hasTP ? 0 : 0.15} pulseSpeed={1.5} segments={12} intensityScale={tpGlowScale} />
      <group rotation={[0.25, 0.2, 0]}>
        <FresnelGlow size={size * 0.7} scale={[1.9, 1.15, 1.45]} color="#22D3EE" power={2.0} intensity={0.45} pulse={0.08} pulseSpeed={1.1} segments={18} />
      </group>
      <group rotation={[-0.18, -0.4, 0.12]}>
        <FresnelGlow size={size * 0.9} scale={[1.7, 0.95, 1.8]} color="#A78BFA" power={2.2} intensity={0.32} pulse={0.07} pulseSpeed={0.9} segments={18} />
      </group>

      <points ref={pointsRef}>
        {/* Keyed so a resized body gets fresh GPU buffers and bounds */}
        <bufferGeometry key={size}>
          <bufferAttribute attach="attributes-position" args={[positions, 3]} />
          <bufferAttribute attach="attributes-color" args={[colors, 3]} />
        </bufferGeometry>
        <shaderMaterial
          vertexShader={NEBULA_VERT}
          fragmentShader={NEBULA_FRAG}
          transparent
          depthWrite={false}
          blending={AdditiveBlending}
        />
      </points>

      {showTooltip && <CelestialTooltip body={body} position={[0, size + 0.8, 0]} maxUsdcDeployed={maxUsdcDeployed} baseCurrency={baseCurrency} quoteCurrency={quoteCurrency} livePrice={livePrice} onClose={onCloseTooltip} />}
    </group>
  )
}, bodyPropsEqual)

NebulaBody.displayName = 'NebulaBody'

export default NebulaBody
