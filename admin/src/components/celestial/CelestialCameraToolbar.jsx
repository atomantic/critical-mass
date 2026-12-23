import Button from '../ui/Button'
import { ArrowDown, ArrowLeft, ArrowUp, Minus, Plus, RotateCcw } from '../icons'
import {
  CAMERA_AZIMUTH_STEP,
  CAMERA_POLAR_STEP,
  CAMERA_ZOOM_IN_FACTOR,
  CAMERA_ZOOM_OUT_FACTOR,
  handleCameraKeyDown,
} from './cameraControls'

const FOCUS_RING = 'focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-blue-400'
const BUTTON_CLASS = `border border-gray-600 hover:border-gray-500 ${FOCUS_RING}`

/**
 * Single-pointer and keyboard camera controls for 3D celestial scenes.
 * Supports clicking buttons or pressing Arrow keys, +/-, and 0 while focused.
 */
export default function CelestialCameraToolbar({ controlsRef, allowZoom = true, onReset, className = '' }) {
  const onKeyDown = (event) => {
    handleCameraKeyDown(event, controlsRef, { allowZoom, onReset })
  }

  const handleReset = () => {
    if (onReset) onReset()
    else controlsRef?.current?.resetView?.()
  }

  return (
    <div
      role="toolbar"
      aria-label="3D camera controls"
      onKeyDown={onKeyDown}
      className={`pointer-events-auto inline-flex flex-wrap items-center gap-1 ${className}`.trim()}
    >
      <Button
        type="button"
        variant="quiet-muted"
        size="pill"
        className={BUTTON_CLASS}
        aria-label="Orbit left"
        title="Orbit left (Left Arrow)"
        onClick={() => controlsRef?.current?.orbitBy?.(CAMERA_AZIMUTH_STEP, 0)}
      >
        <ArrowLeft size={12} />
      </Button>
      <Button
        type="button"
        variant="quiet-muted"
        size="pill"
        className={BUTTON_CLASS}
        aria-label="Orbit right"
        title="Orbit right (Right Arrow)"
        onClick={() => controlsRef?.current?.orbitBy?.(-CAMERA_AZIMUTH_STEP, 0)}
      >
        <ArrowLeft size={12} className="rotate-180" />
      </Button>
      <Button
        type="button"
        variant="quiet-muted"
        size="pill"
        className={BUTTON_CLASS}
        aria-label="Tilt up"
        title="Tilt up (Up Arrow)"
        onClick={() => controlsRef?.current?.orbitBy?.(0, -CAMERA_POLAR_STEP)}
      >
        <ArrowUp size={12} />
      </Button>
      <Button
        type="button"
        variant="quiet-muted"
        size="pill"
        className={BUTTON_CLASS}
        aria-label="Tilt down"
        title="Tilt down (Down Arrow)"
        onClick={() => controlsRef?.current?.orbitBy?.(0, CAMERA_POLAR_STEP)}
      >
        <ArrowDown size={12} />
      </Button>
      <Button
        type="button"
        variant="quiet-muted"
        size="pill"
        className={BUTTON_CLASS}
        aria-label="Zoom in"
        title="Zoom in (+)"
        disabled={!allowZoom}
        onClick={() => controlsRef?.current?.zoomBy?.(CAMERA_ZOOM_IN_FACTOR)}
      >
        <Plus size={12} />
      </Button>
      <Button
        type="button"
        variant="quiet-muted"
        size="pill"
        className={BUTTON_CLASS}
        aria-label="Zoom out"
        title="Zoom out (-)"
        disabled={!allowZoom}
        onClick={() => controlsRef?.current?.zoomBy?.(CAMERA_ZOOM_OUT_FACTOR)}
      >
        <Minus size={12} />
      </Button>
      <Button
        type="button"
        variant="quiet-muted"
        size="pill"
        className={BUTTON_CLASS}
        aria-label="Reset camera view"
        title="Reset camera view (0)"
        onClick={handleReset}
      >
        <RotateCcw size={12} />
      </Button>
    </div>
  )
}
