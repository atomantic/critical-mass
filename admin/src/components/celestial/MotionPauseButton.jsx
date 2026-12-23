import Button from '../ui/Button'
import { Pause, Play } from '../icons'
import useMotionPaused from '../../hooks/useMotionPaused'

const FOCUS_RING = 'focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-blue-400'

/**
 * Shared motion toggle backed by `useMotionPaused`. Toggling it pauses or
 * resumes every mounted 3D celestial scene (Overview, fund dashboards, and /systems).
 */
export default function MotionPauseButton({ className = '' }) {
  const [motionPaused, setMotionPaused] = useMotionPaused()

  return (
    <Button
      type="button"
      onClick={() => setMotionPaused(!motionPaused)}
      aria-pressed={motionPaused}
      variant="quiet-muted"
      size="pill"
      className={`pointer-events-auto gap-1 border border-gray-600 hover:border-gray-500 ${FOCUS_RING} ${className}`.trim()}
      title={motionPaused ? 'Resume motion' : 'Pause motion'}
    >
      {motionPaused ? <Play size={12} /> : <Pause size={12} />}
      <span>{motionPaused ? 'Paused' : 'Pause motion'}</span>
    </Button>
  )
}
