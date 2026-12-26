import { useMemo, useRef } from 'react'
import { useFrame } from '@react-three/fiber'
import { motionTime } from './frameMotion'
import { AdditiveBlending, BackSide, Color } from 'three'

const VERT = /* glsl */`
  varying vec3 vNormal;
  varying vec3 vViewDir;
  void main() {
    vNormal = normalize(normalMatrix * normal);
    vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
    vViewDir = normalize(-mvPos.xyz);
    gl_Position = projectionMatrix * mvPos;
  }
`

// Rendered on a BackSide-scaled sphere: |dot(N, V)| is 0 at the halo's outer
// silhouette and grows toward the occluded center, so brightness peaks right
// at the body's limb and falls off outward — a volumetric atmosphere look
// that flat-opacity shells can't produce.
const FRAG = /* glsl */`
  uniform vec3 uColor;
  uniform float uPower;
  uniform float uIntensity;
  varying vec3 vNormal;
  varying vec3 vViewDir;
  void main() {
    float rim = pow(abs(dot(normalize(vNormal), normalize(vViewDir))), uPower);
    gl_FragColor = vec4(uColor * rim * uIntensity, 1.0);
  }
`

const NOT_INTERACTIVE = { raycast: () => {} }

/**
 * View-dependent atmospheric rim glow (fresnel), additively blended.
 * Replaces flat BackSide opacity spheres. `scale` may be a number or
 * [x, y, z] array for ellipsoid glows (nebula clouds).
 * `pulse` > 0 adds a sine wobble on intensity. `intensityScale`, when given,
 * is called every frame and multiplies the intensity, so a value that changes
 * outside React (the live price) can drive the glow without a re-render.
 * `interactive={false}` keeps a glow that is often invisible out of pointer
 * hit-testing, so clicks on empty space around a body do not select it.
 */
const FresnelGlow = ({
  size,
  color,
  scale = 1.3,
  power = 2.5,
  intensity = 0.5,
  pulse = 0,
  pulseSpeed = 2,
  segments = 24,
  intensityScale,
  interactive = true,
}) => {
  const materialRef = useRef(null)
  // A new object on prop change makes R3F re-apply it, which also requests a
  // frame when the loop is demand-driven.
  const uniforms = useMemo(() => ({
    uColor: { value: new Color(color) },
    uPower: { value: power },
    uIntensity: { value: intensity },
  }), [color, power, intensity])

  useFrame((state) => {
    if (!materialRef.current) return
    // R3F copies each uniform onto the material, so write to the material's own
    const base = pulse > 0
      ? intensity + Math.sin(motionTime(state) * pulseSpeed) * pulse
      : intensity
    materialRef.current.uniforms.uIntensity.value = intensityScale ? base * intensityScale() : base
  })

  return (
    // Spread so an interactive glow keeps three's own raycast, never an undefined one.
    <mesh scale={scale} {...(interactive ? null : NOT_INTERACTIVE)}>
      <sphereGeometry args={[size, segments, segments]} />
      <shaderMaterial
        ref={materialRef}
        vertexShader={VERT}
        fragmentShader={FRAG}
        uniforms={uniforms}
        transparent
        depthWrite={false}
        side={BackSide}
        blending={AdditiveBlending}
      />
    </mesh>
  )
}

export default FresnelGlow
