import { forwardRef, useEffect, useImperativeHandle, useMemo } from 'react'
import { useFrame, useThree } from '@react-three/fiber'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { stepOrbitCamera, stepZoomCamera } from './cameraControls'

/**
 * Minimal OrbitControls wrapper. Remaining props are assigned to the controls
 * instance (autoRotate, enablePan, minDistance, polar limits, ...). The
 * instance is exposed through the forwarded ref (e.g. `ref.current.target`)
 * alongside imperative camera-step helpers (`orbitBy`, `zoomBy`, `resetView`).
 */
const OrbitControlsLite = forwardRef((props, ref) => {
  const camera = useThree(s => s.camera)
  const domElement = useThree(s => s.gl.domElement)
  const invalidate = useThree(s => s.invalidate)
  const controls = useMemo(() => {
    const instance = new OrbitControls(camera, domElement)
    instance.orbitBy = (deltaAzimuth = 0, deltaPolar = 0) => {
      if (stepOrbitCamera(instance, deltaAzimuth, deltaPolar)) invalidate()
    }
    instance.zoomBy = (factor) => {
      if (stepZoomCamera(instance, factor)) invalidate()
    }
    instance.resetView = () => {
      instance.reset?.()
      instance.update?.()
      invalidate()
    }
    return instance
  }, [camera, domElement, invalidate])

  useImperativeHandle(ref, () => controls, [controls])

  useEffect(() => {
    Object.assign(controls, props)
  })

  useEffect(() => {
    controls.addEventListener('change', invalidate)
    return () => {
      controls.removeEventListener('change', invalidate)
      controls.dispose()
    }
  }, [controls, invalidate])

  useFrame(() => controls.update(), -1)

  return null
})

export default OrbitControlsLite
