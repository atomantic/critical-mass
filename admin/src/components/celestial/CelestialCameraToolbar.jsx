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

const CAMERA_ACTIONS = [
  {
    label: 'Orbit left',
    title: 'Orbit left (Left Arrow)',
    Icon: ArrowLeft,
    onAction: ({ controlsRef }) => controlsRef?.current?.orbitBy?.(CAMERA_AZIMUTH_STEP, 0),
  },
  {
    label: 'Orbit right',
    title: 'Orbit right (Right Arrow)',
    Icon: ArrowLeft,
    iconClassName: 'rotate-180',
    onAction: ({ controlsRef }) => controlsRef?.current?.orbitBy?.(-CAMERA_AZIMUTH_STEP, 0),
  },
  {
    label: 'Tilt up',
    title: 'Tilt up (Up Arrow)',
    Icon: ArrowUp,
    onAction: ({ controlsRef }) => controlsRef?.current?.orbitBy?.(0, -CAMERA_POLAR_STEP),
  },
  {
    label: 'Tilt down',
    title: 'Tilt down (Down Arrow)',
    Icon: ArrowDown,
    onAction: ({ controlsRef }) => controlsRef?.current?.orbitBy?.(0, CAMERA_POLAR_STEP),
  },
  {
    label: 'Zoom in',
    title: 'Zoom in (+)',
    Icon: Plus,
    requiresZoom: true,
    onAction: ({ controlsRef }) => controlsRef?.current?.zoomBy?.(CAMERA_ZOOM_IN_FACTOR),
  },
  {
    label: 'Zoom out',
    title: 'Zoom out (-)',
    Icon: Minus,
    requiresZoom: true,
    onAction: ({ controlsRef }) => controlsRef?.current?.zoomBy?.(CAMERA_ZOOM_OUT_FACTOR),
  },
  {
    label: 'Reset camera view',
    title: 'Reset camera view (0)',
    Icon: RotateCcw,
    onAction: ({ handleReset }) => handleReset(),
  },
]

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
      {CAMERA_ACTIONS.map(({ label, title, Icon, iconClassName, requiresZoom, onAction }) => (
        <Button
          key={label}
          type="button"
          variant="quiet-muted"
          size="pill"
          className={BUTTON_CLASS}
          aria-label={label}
          title={title}
          disabled={Boolean(requiresZoom && !allowZoom)}
          onClick={() => onAction({ controlsRef, handleReset })}
        >
          <Icon size={12} className={iconClassName} />
        </Button>
      ))}
    </div>
  )
}
