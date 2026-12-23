import { useEffect, useRef } from 'react'
import { Canvas } from '@react-three/fiber'
import CelestialScene from './CelestialScene'

export default function CelestialCanvas({ label, frameloop, canvasActive, bodies, buyOrders, maxUsdcDeployed, baseCurrency, quoteCurrency, motionPaused, livePrice, onBodySelect }) {
  // R3F forwards unknown props to its wrapper div. Name the actual canvas.
  const canvasRef = useRef(null)
  useEffect(() => {
    canvasRef.current?.setAttribute('aria-label', label)
  }, [label])

  return (
    <Canvas
      dpr={[1, 1.5]}
      camera={{ position: [0, 8, 12], fov: 45, near: 0.1, far: 100 }}
      gl={{ antialias: false, alpha: false }}
      frameloop={frameloop}
      onCreated={({ gl }) => {
        gl.setClearColor('#0f0f14')
        canvasRef.current = gl.domElement
        gl.domElement.setAttribute('role', 'img')
        gl.domElement.setAttribute('aria-label', label)
      }}
    >
      <CelestialScene
        bodies={bodies}
        buyOrders={buyOrders}
        maxUsdcDeployed={maxUsdcDeployed}
        baseCurrency={baseCurrency}
        quoteCurrency={quoteCurrency}
        reducedMotion={motionPaused}
        active={canvasActive}
        fitCamera
        livePrice={livePrice}
        onBodySelect={onBodySelect}
      />
    </Canvas>
  )
}
