import Card from '../ui/Card'
import LoadingState from '../ui/LoadingState'
import Button from '../ui/Button'
import { lazy, memo, useMemo, useRef, Suspense } from 'react'
import { Pause, Play } from '../icons'
import { TIER_COLORS, TIER_EMOJIS, TIER_ORDER, RECOVERY_RING_COLOR, MANUAL_MARKER_COLOR } from './celestialConstants'
import useMotionPaused from '../../hooks/useMotionPaused'
import useCanvasActive from '../../hooks/useCanvasActive'
import { plural } from '../../utils/plural.mjs'

const CelestialCanvas = lazy(() => import('./CelestialCanvas'))

const EMPTY_BODIES = []
const EMPTY_ORDERS = []

/**
 * Card wrapper: header, 3D canvas container, and legend.
 * `livePrice` (from useLivePrice) is a stable cell, so price ticks reach the
 * scene's glow and tooltip without re-rendering this card. `onBodySelect`
 * makes bodies clickable.
 */
const CelestialCard = ({ celestial, pendingOrders = EMPTY_ORDERS, maxUsdcDeployed, baseCurrency = 'BTC', livePrice, onBodySelect }) => {
  const bodies = celestial?.bodies ?? EMPTY_BODIES

  // Shared across every mounted card, so pausing one pauses them all.
  const [motionPaused, setMotionPaused] = useMotionPaused()

  // Mount the WebGL canvas only while the card is near the viewport (releasing
  // its context once scrolled far away), and stop rendering frames while it is
  // off-screen or the tab is hidden. The motion toggle / reduced-motion still
  // win: they never resume motion.
  const canvasBoxRef = useRef(null)
  const { active: canvasActive, nearView } = useCanvasActive(canvasBoxRef)
  const frameloop = motionPaused || !canvasActive ? 'demand' : 'always'

  const toggleMotionPaused = () => setMotionPaused(!motionPaused)

  // Filter open buy orders
  const buyOrders = useMemo(() =>
    (pendingOrders || []).filter(o => o.side === 'buy' && o.status === 'open'),
  [pendingOrders])

  // Count bodies per tier (and non-markup targets) for legend
  const { tierSummary, targetModeCounts } = useMemo(() => {
    const counts = {}
    const modes = { recovery: 0, manual: 0 }
    for (const body of bodies) {
      counts[body.tier] = (counts[body.tier] || 0) + 1
      if (body.targetMode in modes) modes[body.targetMode] += 1
    }
    return { tierSummary: counts, targetModeCounts: modes }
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
      <div className="flex items-center justify-between mb-2">
        <h3 className="text-sm font-medium text-gray-400">Celestial System</h3>
        <div className="flex items-center gap-2 text-xs">
          <span className="text-cyan-400 font-mono">{plural(bodies.length, 'body', 'bodies')}</span>
          {buyOrders.length > 0 && (
            <span className="text-gray-400 font-mono">+{buyOrders.length} incoming</span>
          )}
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
        </div>
      </div>

      {/* 3D Canvas container - 16:10 aspect ratio */}
      <div
        ref={canvasBoxRef}
        className="relative w-full rounded-lg overflow-hidden"
        style={{ aspectRatio: '16/10', background: '#0f0f14' }}
      >
        {bodies.length === 0 && buyOrders.length === 0 ? (
          <div className="absolute inset-0 flex items-center justify-center text-gray-400 text-xs">
            No celestial bodies yet
          </div>
        ) : nearView && (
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
              livePrice={livePrice}
              onBodySelect={onBodySelect}
            />
          </Suspense>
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
        {targetModeCounts.recovery > 0 && (
          <div className="flex items-center gap-1">
            <span className="w-2 h-2 rounded-full border border-dashed" style={{ borderColor: RECOVERY_RING_COLOR }} />
            <span className="text-gray-400">recovery target ×{targetModeCounts.recovery}</span>
          </div>
        )}
        {targetModeCounts.manual > 0 && (
          <div className="flex items-center gap-1">
            <span className="w-1.5 h-1.5 rotate-45" style={{ backgroundColor: MANUAL_MARKER_COLOR }} />
            <span className="text-gray-400">manual target ×{targetModeCounts.manual}</span>
          </div>
        )}
      </div>
      {onBodySelect && bodies.length > 0 && (
        <p className="mt-1 text-2xs text-gray-400">Click a body to filter Open Orders to its take-profit.</p>
      )}
    </Card>
  )
}

export default memo(CelestialCard)
