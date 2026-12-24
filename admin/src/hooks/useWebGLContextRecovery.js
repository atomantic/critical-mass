import { useCallback, useEffect, useRef, useState } from 'react'

/**
 * Tracks WebGL context loss and restoration on a Three.js canvas element,
 * detaching DOM listeners on unmount, canvas replacement, or when `mounted`
 * (e.g. `nearView`) turns false, and providing an in-place canvas remount key.
 */
export default function useWebGLContextRecovery(mounted = true) {
  const [contextLost, setContextLost] = useState(false)
  const [canvasKey, setCanvasKey] = useState(0)
  const cleanupRef = useRef(null)

  const detach = useCallback(() => {
    cleanupRef.current?.()
    cleanupRef.current = null
  }, [])

  const attachCanvas = useCallback((domElement, onRestored) => {
    detach()
    if (!domElement?.addEventListener) return

    const handleContextLost = (event) => {
      event.preventDefault()
      setContextLost(true)
    }
    const handleContextRestored = () => {
      setContextLost(false)
      onRestored?.()
    }

    domElement.addEventListener('webglcontextlost', handleContextLost, false)
    domElement.addEventListener('webglcontextrestored', handleContextRestored, false)
    cleanupRef.current = () => {
      domElement.removeEventListener('webglcontextlost', handleContextLost, false)
      domElement.removeEventListener('webglcontextrestored', handleContextRestored, false)
    }
  }, [detach])

  const reloadCanvas = useCallback(() => {
    detach()
    setContextLost(false)
    setCanvasKey((key) => key + 1)
  }, [detach])

  useEffect(() => {
    if (!mounted) {
      detach()
      setContextLost(false)
    }
  }, [mounted, detach])

  useEffect(() => detach, [detach])

  return { contextLost, canvasKey, attachCanvas, reloadCanvas }
}
