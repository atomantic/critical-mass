import { useEffect, useState } from 'react'
import { useFrame, useThree } from '@react-three/fiber'
import { HalfFloatType, Vector2, WebGLRenderTarget } from 'three'
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js'
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js'
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js'
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js'

/**
 * Bloom post-processing built on three's own EffectComposer + UnrealBloomPass
 * (replaces @react-three/postprocessing). Rendering at useFrame priority 1
 * takes over fiber's default render, so it works with frameloop="demand" too.
 */
const BloomEffect = ({ threshold = 0.7, strength = 0.35, radius = 0.5, smoothWidth = 0.2, samples = 4 }) => {
  const gl = useThree((s) => s.gl)
  const scene = useThree((s) => s.scene)
  const camera = useThree((s) => s.camera)
  const size = useThree((s) => s.size)
  const invalidate = useThree((s) => s.invalidate)
  const dpr = useThree((s) => s.viewport.dpr)
  const [parts, setParts] = useState(null)

  useEffect(() => {
    // The composer's default targets have no samples, so the scene would be
    // drawn aliased. Multisample them here (or opt into 0 samples on compact
    // preview cards); the canvases need no `antialias`. Both sizes are
    // placeholders until the size effect below runs.
    const target = new WebGLRenderTarget(1, 1, { type: HalfFloatType, samples })
    const composer = new EffectComposer(gl, target)
    const bloom = new UnrealBloomPass(new Vector2(1, 1))
    composer.addPass(new RenderPass(scene, camera))
    composer.addPass(bloom)
    composer.addPass(new OutputPass())
    setParts({ composer, bloom })
    return () => {
      composer.passes.forEach((p) => p.dispose?.())
      composer.dispose()
      setParts(null)
    }
  }, [gl, scene, camera, samples])

  useEffect(() => {
    if (!parts) return
    parts.bloom.threshold = threshold
    parts.bloom.strength = strength
    parts.bloom.radius = radius
    if (parts.bloom.highPassUniforms?.smoothWidth) {
      parts.bloom.highPassUniforms.smoothWidth.value = smoothWidth
    }
    invalidate()
  }, [parts, threshold, strength, radius, smoothWidth, invalidate])

  useEffect(() => {
    if (!parts) return
    parts.composer.setPixelRatio(dpr)
    parts.composer.setSize(size.width, size.height)
    invalidate()
  }, [parts, size, dpr, invalidate])

  useFrame(() => {
    // Plain render until the composer exists so no frame is skipped.
    if (parts) parts.composer.render()
    else gl.render(scene, camera)
  }, 1)

  return null
}

export default BloomEffect
