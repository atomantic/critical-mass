import { useRef, useMemo, memo } from 'react'
import { useFrame } from '@react-three/fiber'
import { motionStep, motionTime } from './frameMotion'
import { AdditiveBlending, Color, DoubleSide } from 'three'
import { getBodySize, bodyPropsEqual } from './celestialConstants'
import CelestialTooltip from './CelestialTooltip'
import { useTpGlowScale } from './livePrice'
import FresnelGlow from './FresnelGlow'

const ARM_COUNT = 3
const POINTS_PER_ARM = 800
const CORE_POINTS = 500
const DUST_POINTS = 600
const TOTAL_MAIN = ARM_COUNT * POINTS_PER_ARM + CORE_POINTS

// Custom shader needed: PointsMaterial doesn't support per-vertex sizes
const GALAXY_VERT = /* glsl */`
  attribute float size;
  attribute vec3 color;
  varying vec3 vColor;
  void main() {
    vColor = color;
    vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
    gl_PointSize = clamp(size * (45.0 / -mvPosition.z), 1.5, 14.0);
    gl_Position = projectionMatrix * mvPosition;
  }
`

const GALAXY_FRAG = /* glsl */`
  varying vec3 vColor;
  void main() {
    vec2 uv = gl_PointCoord - vec2(0.5);
    float d = length(uv);
    if (d > 0.5) discard;
    float a = smoothstep(0.5, 0.05, d) * 0.88;
    gl_FragColor = vec4(vColor, a);
  }
`

/**
 * Simple Box-Muller for Gaussian-distributed spread
 */
const gaussRandom = () => {
  let u = 0, v = 0
  while (u === 0) u = Math.random()
  while (v === 0) v = Math.random()
  return Math.sqrt(-2.0 * Math.log(u)) * Math.cos(2.0 * Math.PI * v)
}

/**
 * Build main spiral arms + dense core.
 * Returns { positions, colors, sizes } Float32Arrays.
 */
const buildMainGeometry = (size) => {
  const positions = new Float32Array(TOTAL_MAIN * 3)
  const colors = new Float32Array(TOTAL_MAIN * 3)
  const sizes = new Float32Array(TOTAL_MAIN)

  const coreColor = new Color('#FFF1F2')
  const armInner = new Color('#F472B6')
  const armMid = new Color('#EC4899')
  const tipColor = new Color('#8B5CF6')
  const scratch = new Color()

  let idx = 0

  // Spiral arms
  for (let arm = 0; arm < ARM_COUNT; arm++) {
    const armAngle = (arm / ARM_COUNT) * Math.PI * 2
    for (let i = 0; i < POINTS_PER_ARM; i++) {
      const t = i / POINTS_PER_ARM
      const r = t * size * 2.8 + size * 0.25
      const spiralAngle = armAngle + t * Math.PI * 2.8
      // Tight Gaussian spread — thin spine with soft fringe
      const spread = size * 0.08 * (0.1 + t * 0.9)

      const x = Math.cos(spiralAngle) * r + gaussRandom() * spread
      const z = Math.sin(spiralAngle) * r + gaussRandom() * spread
      const y = gaussRandom() * size * 0.06 * (1 - t * 0.6)

      positions[idx * 3] = x
      positions[idx * 3 + 1] = y
      positions[idx * 3 + 2] = z

      // Three-stop color gradient: pink-inner → hot-pink → purple-tip
      if (t < 0.4) {
        scratch.lerpColors(armInner, armMid, t / 0.4)
      } else {
        scratch.lerpColors(armMid, tipColor, (t - 0.4) / 0.6)
      }
      colors[idx * 3] = scratch.r
      colors[idx * 3 + 1] = scratch.g
      colors[idx * 3 + 2] = scratch.b

      // Larger near core, smaller at tips
      sizes[idx] = 1.0 - t * 0.65

      idx++
    }
  }

  // Dense core cluster
  for (let i = 0; i < CORE_POINTS; i++) {
    const r = Math.abs(gaussRandom()) * size * 0.35
    const angle = Math.random() * Math.PI * 2
    const x = Math.cos(angle) * r
    const z = Math.sin(angle) * r
    const y = gaussRandom() * size * 0.04

    positions[idx * 3] = x
    positions[idx * 3 + 1] = y
    positions[idx * 3 + 2] = z

    const t = Math.min(r / (size * 0.35), 1)
    scratch.lerpColors(coreColor, armInner, t)
    colors[idx * 3] = scratch.r
    colors[idx * 3 + 1] = scratch.g
    colors[idx * 3 + 2] = scratch.b

    sizes[idx] = 1.2 - t * 0.5

    idx++
  }

  return { positions, colors, sizes }
}

/**
 * Build diffuse background dust — fills gaps between arms.
 */
const buildDustGeometry = (size) => {
  const positions = new Float32Array(DUST_POINTS * 3)
  const colors = new Float32Array(DUST_POINTS * 3)

  const dustColor1 = new Color('#D946EF')
  const dustColor2 = new Color('#7C3AED')
  const scratch = new Color()

  for (let i = 0; i < DUST_POINTS; i++) {
    const r = Math.abs(gaussRandom()) * size * 1.4 + size * 0.3
    const angle = Math.random() * Math.PI * 2
    const x = Math.cos(angle) * r
    const z = Math.sin(angle) * r
    const y = gaussRandom() * size * 0.1

    positions[i * 3] = x
    positions[i * 3 + 1] = y
    positions[i * 3 + 2] = z

    const t = Math.min(r / (size * 2.5), 1)
    scratch.lerpColors(dustColor1, dustColor2, t)
    colors[i * 3] = scratch.r
    colors[i * 3 + 1] = scratch.g
    colors[i * 3 + 2] = scratch.b
  }

  return { positions, colors }
}

/**
 * Spiral galaxy body — particle-based spiral arms + bright core + dust layer.
 */
const GalaxyBody = memo(({ body, showTooltip, onHover, onCloseTooltip, maxUsdcDeployed, baseCurrency = 'BTC', quoteCurrency, livePrice }) => {
  const tpGlowScale = useTpGlowScale(body, livePrice)
  const mainRef = useRef(null)
  const dustRef = useRef(null)
  const discGlow1Ref = useRef(null)
  const discGlow2Ref = useRef(null)
  const discGlow3Ref = useRef(null)

  const size = getBodySize(body.costBasis, maxUsdcDeployed)
  const hasTP = body.tpPrice > 0

  const main = useMemo(() => buildMainGeometry(size), [size])
  const dust = useMemo(() => buildDustGeometry(size), [size])

  useFrame((state, delta) => {
    const time = motionTime(state)
    const step = motionStep(state, delta)
    if (mainRef.current) mainRef.current.rotation.y += 0.0025 * step
    if (dustRef.current) dustRef.current.rotation.y += 0.0018 * step

    if (discGlow1Ref.current) {
      discGlow1Ref.current.material.opacity = 0.14 + Math.sin(time * 1.1) * 0.03
    }
    if (discGlow2Ref.current) {
      discGlow2Ref.current.material.opacity = 0.08 + Math.sin(time * 0.8 + 1) * 0.02
    }
    if (discGlow3Ref.current) {
      discGlow3Ref.current.material.opacity = 0.04 + Math.sin(time * 0.6 + 2) * 0.015
    }
  })

  return (
    <group>
      {/* Invisible hover target sphere */}
      <mesh onPointerOver={(e) => { e.stopPropagation(); onHover(body.id) }}>
        <sphereGeometry args={[size * 2.0, 8, 8]} />
        <meshBasicMaterial visible={false} />
      </mesh>

      {/* Bright core sphere */}
      <mesh>
        <sphereGeometry args={[size * 0.22, 24, 24]} />
        <meshBasicMaterial color="#FFFFFF" />
      </mesh>

      <mesh>
        <sphereGeometry args={[size * 0.32, 20, 20]} />
        <meshBasicMaterial color="#FFF1F2" transparent opacity={0.85} />
      </mesh>

      {/* Core glow halo — fresnel + additive so it never depth-occludes the arm particles */}
      <FresnelGlow size={size * 0.3} scale={2.2} color="#EC4899" power={1.8} intensity={hasTP ? 0.7 : 0.55} pulse={hasTP ? 0 : 0.18} segments={16} intensityScale={tpGlowScale} />

      {/* Layered disc glows — inner hot, mid warm, outer faint */}
      <mesh ref={discGlow1Ref} rotation={[Math.PI / 2, 0, 0]}>
        <circleGeometry args={[size * 1.0, 64]} />
        <meshBasicMaterial color="#F472B6" transparent opacity={0.14} side={DoubleSide} blending={AdditiveBlending} depthWrite={false} />
      </mesh>

      <mesh ref={discGlow2Ref} rotation={[Math.PI / 2, 0, 0]}>
        <circleGeometry args={[size * 1.8, 64]} />
        <meshBasicMaterial color="#C084FC" transparent opacity={0.08} side={DoubleSide} blending={AdditiveBlending} depthWrite={false} />
      </mesh>

      <mesh ref={discGlow3Ref} rotation={[Math.PI / 2, 0, 0]}>
        <circleGeometry args={[size * 2.6, 64]} />
        <meshBasicMaterial color="#7C3AED" transparent opacity={0.04} side={DoubleSide} blending={AdditiveBlending} depthWrite={false} />
      </mesh>

      {/* Main spiral arm + core particles — custom shader for per-vertex sizes */}
      <points ref={mainRef}>
        {/* Keyed so a resized body gets fresh GPU buffers and bounds */}
        <bufferGeometry key={size}>
          <bufferAttribute attach="attributes-position" args={[main.positions, 3]} />
          <bufferAttribute attach="attributes-color" args={[main.colors, 3]} />
          <bufferAttribute attach="attributes-size" args={[main.sizes, 1]} />
        </bufferGeometry>
        <shaderMaterial
          vertexShader={GALAXY_VERT}
          fragmentShader={GALAXY_FRAG}
          transparent
          depthWrite={false}
          blending={AdditiveBlending}
        />
      </points>

      {/* Diffuse dust layer — fills gaps, softer glow */}
      <points ref={dustRef}>
        <bufferGeometry key={size}>
          <bufferAttribute attach="attributes-position" args={[dust.positions, 3]} />
          <bufferAttribute attach="attributes-color" args={[dust.colors, 3]} />
        </bufferGeometry>
        <pointsMaterial
          vertexColors
          size={0.12}
          sizeAttenuation
          transparent
          opacity={0.15}
          blending={AdditiveBlending}
          depthWrite={false}
        />
      </points>

      {showTooltip && <CelestialTooltip body={body} position={[0, size + 0.8, 0]} maxUsdcDeployed={maxUsdcDeployed} baseCurrency={baseCurrency} quoteCurrency={quoteCurrency} livePrice={livePrice} onClose={onCloseTooltip} />}
    </group>
  )
}, bodyPropsEqual)

GalaxyBody.displayName = 'GalaxyBody'

export default GalaxyBody
