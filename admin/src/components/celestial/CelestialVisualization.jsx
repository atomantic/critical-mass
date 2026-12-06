import Card from '../ui/Card'
import LoadingState from '../ui/LoadingState'
import Button from '../ui/Button'
import { lazy, memo, useMemo, useState, useRef, Suspense } from 'react'
import { Pause, Play } from '../icons'
import { TIER_COLORS, TIER_EMOJIS, TIER_ORDER } from './celestialConstants'
import CelestialMiniature from './CelestialMiniature'
import useReducedMotion from '../../hooks/useReducedMotion'
import useCanvasActive from '../../hooks/useCanvasActive'
import { plural } from '../../utils/plural.mjs'

const CelestialCanvas = lazy(() => import('./CelestialCanvas'))

const EMPTY_BODIES = []
const EMPTY_ORDERS = []
const MOTION_PAUSED_STORAGE_KEY = 'celestial-motion-paused'

// Explicit operator choice wins over the OS preference; null means "follow
// the media query" (the default until the operator touches the toggle).
function readStoredMotionPreference() {
  if (typeof window === 'undefined') return null
  const raw = window.localStorage.getItem(MOTION_PAUSED_STORAGE_KEY)
  if (raw === 'true') return true
  if (raw === 'false') return false
  return null
}

/**
 * Card wrapper: header, lightweight 2D SVG miniature by default with an
 * opt-in 3D WebGL view (zero Three.js chunk loaded until toggled), and legend.
 */
const CelestialCard = ({ celestial, pendingOrders = EMPTY_ORDERS, maxUsdcDeployed, baseCurrency = 'BTC', default3d = false }) => {
  const bodies = celestial?.bodies ?? EMPTY_BODIES
  const [show3d, setShow3d] = useState(Boolean(default3d))

  const prefersReducedMotion = useReducedMotion()
  const [explicitMotionPaused, setExplicitMotionPaused] = useState(readStoredMotionPreference)
  const motionPaused = explicitMotionPaused ?? prefersReducedMotion

  // Create the WebGL canvas only after the operator opts into 3D View and the
  // card is seen, and stop rendering frames while off-screen or hidden.
  const canvasBoxRef = useRef(null)
  const { active: canvasActive, everInView } = useCanvasActive(canvasBoxRef)
  const frameloop = motionPaused || !canvasActive ? 'demand' : 'always'

  const toggleMotionPaused = () => {
    const next = !motionPaused
    setExplicitMotionPaused(next)
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(MOTION_PAUSED_STORAGE_KEY, String(next))
    }
  }

  // Filter open buy orders
  const buyOrders = useMemo(() =>
    (pendingOrders || []).filter(o => o.side === 'buy' && o.status === 'open'),
  [pendingOrders])

  const hasContent = bodies.length > 0 || buyOrders.length > 0

  // Count bodies per tier for legend
  const tierSummary = useMemo(() => {
    const counts = {}
    for (const body of bodies) {
      counts[body.tier] = (counts[body.tier] || 0) + 1
    }
    return counts
  }, [bodies])

  // Accessible name for the canvas, since a 3D scene has no text content of
  // its own — mirrors the tier legend below it.
  const canvasLabel = useMemo(() => {
    const tierParts = TIER_ORDER
      .filter(tier => tierSummary[tier])
      .map(tier => `${tierSummary[tier]} ${tier.replace('_', ' ')}`)
    const parts = [...tierParts]
    if (buyOrders.length > 0) parts.push(`${plural(buyOrders.length, 'incoming buy order')}`)
    return parts.length > 0 ? `Celestial system: ${parts.join(', ')}` : 'Celestial system: no bodies yet'
  }, [tierSummary, buyOrders.length])

  return (
    <Card>
      <div className="flex items-center justify-between gap-2 mb-2">
        <h3 className="text-sm font-medium text-gray-400">Celestial System</h3>
        <div className="flex flex-wrap items-center justify-end gap-2 text-xs">
          <span className="text-cyan-400 font-mono">{plural(bodies.length, 'body', 'bodies')}</span>
          {buyOrders.length > 0 && (
            <span className="text-gray-400 font-mono">+{buyOrders.length} incoming</span>
          )}
          {show3d && hasContent && (
            <Button
              type="button"
              onClick={toggleMotionPaused}
              aria-pressed={motionPaused}
              variant="quiet-muted" size="pill" className="pointer-events-auto gap-1 border border-gray-600 hover:border-gray-500"
              title={motionPaused ? 'Resume motion' : 'Pause motion'}
            >
              {motionPaused ? <Play size={12} /> : <Pause size={12} />}
              <span>{motionPaused ? 'Paused' : 'Pause motion'}</span>
            </Button>
          )}
          <Button
            type="button"
            onClick={() => setShow3d(current => !current)}
            disabled={!hasContent}
            aria-pressed={show3d}
            variant={show3d ? 'accent' : 'quiet-muted'} size="pill" className="pointer-events-auto border border-gray-600 hover:border-gray-500"
            title={show3d ? 'Switch to lightweight 2D view' : 'Load interactive 3D WebGL view'}
          >
            3D View
          </Button>
        </div>
      </div>

      {/* Viewport container - 16:10 aspect ratio (2D SVG by default; opt-in 3D WebGL) */}
      <div
        ref={canvasBoxRef}
        className="relative w-full rounded-lg overflow-hidden"
        style={{ aspectRatio: '16/10', background: '#0f0f14' }}
      >
        {!hasContent ? (
          <div className="absolute inset-0 flex items-center justify-center text-gray-400 text-xs">
            No celestial bodies yet
          </div>
        ) : show3d ? (
          everInView && (
            <Suspense fallback={
              <LoadingState message="Loading 3D scene..." className="absolute inset-0 flex items-center justify-center text-xs" />
            }>
              <CelestialCanvas
                label={canvasLabel}
                frameloop={frameloop}
                bodies={bodies}
                buyOrders={buyOrders}
                maxUsdcDeployed={maxUsdcDeployed}
                baseCurrency={baseCurrency}
                motionPaused={motionPaused}
              />
            </Suspense>
          )
        ) : (
          <CelestialMiniature celestial={celestial} incomingCount={buyOrders.length} showLegend={false} />
        )}
      </div>

      {/* Tier legend */}
      <div className="flex flex-wrap gap-x-3 gap-y-1 mt-2 text-2xs">
        {TIER_ORDER.map((tier) => {
          const count = tierSummary[tier]
          if (!count) return null
          return (
            <div key={tier} className="flex items-center gap-1">
              <span className="w-2 h-2 rounded-full" style={{ backgroundColor: TIER_COLORS[tier] }} />
              <span className="text-gray-400">
                {TIER_EMOJIS[tier]} {tier.replace('_', ' ')} <span className="text-gray-400">×{count}</span>
              </span>
            </div>
          )
        })}
        {buyOrders.length > 0 && (
          <div className="flex items-center gap-1">
            <span className="w-2 h-2 rounded-full border border-gray-500" style={{ background: 'transparent' }} />
            <span className="text-gray-400">incoming ×{buyOrders.length}</span>
          </div>
        )}
      </div>
    </Card>
  )
}

export default memo(CelestialCard)
