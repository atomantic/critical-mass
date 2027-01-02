import { useEffect, useRef } from 'react'
import { Canvas } from '@react-three/fiber'
import useWebGLContextRecovery from '../../hooks/useWebGLContextRecovery'
import CelestialScene from './CelestialScene'
import WebGLContextFallback from './WebGLContextFallback'

const DEFAULT_DPR = [1, 1.5]
const COMPACT_DPR = [1, 1]
const DEFAULT_GL = { antialias: false, alpha: false }
const COMPACT_GL = { antialias: false, alpha: false, powerPreference: 'low-power' }

export default function CelestialCanvas({ label, describedBy, frameloop = 'always', canvasActive, bodies, buyOrders, maxUsdcDeployed, baseCurrency, quoteCurrency, motionPaused, compact = false, livePrice, onBodySelect, controlsRef, activeBodyId, onActiveBodyChange }) {
  // R3F forwards unknown props to its wrapper div. Name the actual canvas.
  const canvasRef = useRef(null)
  const { contextLost, canvasKey, attachCanvas, reloadCanvas } = useWebGLContextRecovery()
  const paused = motionPaused || !canvasActive || frameloop !== 'always'

  useEffect(() => {
    canvasRef.current?.setAttribute('aria-label', label)
  }, [label])
  useEffect(() => {
    if (!canvasRef.current) return
    if (describedBy) canvasRef.current.setAttribute('aria-describedby', describedBy)
    else canvasRef.current.removeAttribute('aria-describedby')
  }, [describedBy])

  return (
    <>
      <Canvas
        key={canvasKey}
        dpr={compact ? COMPACT_DPR : DEFAULT_DPR}
        camera={{ position: [0, 8, 12], fov: 45, near: 0.1, far: 100 }}
        gl={compact ? COMPACT_GL : DEFAULT_GL}
        frameloop={frameloop}
        onCreated={({ gl, invalidate }) => {
          gl.setClearColor('#0f0f14')
          canvasRef.current = gl.domElement
          gl.domElement.setAttribute('role', 'img')
          gl.domElement.setAttribute('aria-label', label)
          if (describedBy) gl.domElement.setAttribute('aria-describedby', describedBy)
          attachCanvas(gl.domElement, () => {
            gl.setClearColor('#0f0f14')
            invalidate()
          })
        }}
      >
        <CelestialScene
          bodies={bodies}
          buyOrders={buyOrders}
          maxUsdcDeployed={maxUsdcDeployed}
          baseCurrency={baseCurrency}
          quoteCurrency={quoteCurrency}
          controlsRef={controlsRef}
          reducedMotion={paused}
          active={canvasActive}
          fitCamera
          compact={compact}
          livePrice={livePrice}
          onBodySelect={onBodySelect}
          activeBodyId={activeBodyId}
          onActiveBodyChange={onActiveBodyChange}
        />
      </Canvas>
      {contextLost && <WebGLContextFallback compact={compact} onReload={reloadCanvas} />}
    </>
  )
}
