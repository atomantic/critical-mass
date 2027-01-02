import Card from '../ui/Card'
import LoadingState from '../ui/LoadingState'
import { memo, useEffect, useId, useMemo, useRef, useState, Suspense } from 'react'
import { lazyRetry } from '../../lib/lazyRetry'
import { TIER_COLORS, TIER_EMOJIS, TIER_ORDER, RECOVERY_RING_COLOR, MANUAL_MARKER_COLOR } from './celestialConstants'
import useMotionPaused from '../../hooks/useMotionPaused'
import useCanvasActive from '../../hooks/useCanvasActive'
import usePreviewEngagement from '../../hooks/usePreviewEngagement'
import { plural } from '../../utils/plural.mjs'
import { quoteFormatters } from '../../utils/format.mjs'
import { FormSelect } from '../ui/FormControls'
import MotionPauseButton from './MotionPauseButton'
import CelestialCameraToolbar from './CelestialCameraToolbar'
import CelestialDataTable from './CelestialDataTable'

const CelestialCanvas = lazyRetry(() => import('./CelestialCanvas'))

const EMPTY_BODIES = []
const EMPTY_ORDERS = []

/**
 * Card wrapper: header, 3D canvas container, camera toolbar, legend, and data table.
 * `livePrice` (from useLivePrice) is a stable cell, so price ticks reach the
 * scene's glow and tooltip without re-rendering this card. `onBodySelect`
 * makes bodies clickable (and adds a body picker for the keyboard); it toggles
 * the filter, whose current value is `selectedTpOrderId`.
 */
const CelestialCard = ({ celestial, pendingOrders = EMPTY_ORDERS, maxUsdcDeployed, baseCurrency = 'BTC', quoteCurrency, livePrice, onBodySelect, selectedTpOrderId, compact = false, engaged: externalEngaged = false, onInactive }) => {
  const bodies = celestial?.bodies ?? EMPTY_BODIES

  // Shared across every mounted card, so pausing one pauses them all.
  const [motionPaused] = useMotionPaused()

  // Mount the WebGL canvas only while the card is near the viewport (releasing
  // its context once scrolled far away), and stop rendering frames while it is
  // off-screen or the tab is hidden. Compact previews stay demand-rendered
  // while idle and animate only on hover or focus. The motion toggle /
  // reduced-motion still win: they never resume motion.
  const canvasBoxRef = useRef(null)
  const controlsRef = useRef(null)
  const summaryId = useId()
  const { active: canvasActive, nearView } = useCanvasActive(canvasBoxRef)
  const { engaged: selfEngaged, engagementProps } = usePreviewEngagement(compact && canvasActive)
  const previewEngaged = selfEngaged || externalEngaged
  const animating = canvasActive && !motionPaused && (!compact || previewEngaged)
  const frameloop = animating ? 'always' : 'demand'

  useEffect(() => {
    if (!canvasActive) onInactive?.()
  }, [canvasActive, onInactive])
  const [activeBodyId, setActiveBodyId] = useState(null)
  const resolvedActiveBodyId = bodies.some(b => b.id === activeBodyId) ? activeBodyId : null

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

  // Bodies with a resting TP can filter Open Orders; `selectedTpOrderId` is the active filter.
  const selectableBodies = useMemo(() => bodies.filter(b => b.tpOrderId), [bodies])
  const selectedBody = selectableBodies.find(b => b.tpOrderId === selectedTpOrderId) ?? null
  const bodyOptions = useMemo(() => {
    const { formatPrice } = quoteFormatters(quoteCurrency)
    return [
      { value: '', label: 'All orders' },
      ...selectableBodies.map(b => ({
        value: b.tpOrderId,
        label: `${TIER_EMOJIS[b.tier] || ''} ${b.tier.replace('_', ' ')} · avg ${formatPrice(b.avgPrice)} · TP ${formatPrice(b.tpPrice)}`,
      })),
    ]
  }, [selectableBodies, quoteCurrency])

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

  const summaryText = useMemo(() => {
    const parts = [plural(bodies.length, 'celestial body', 'celestial bodies')]
    if (buyOrders.length > 0) parts.push(plural(buyOrders.length, 'incoming buy order'))
    return `3D celestial system showing ${parts.join(' and ')}. Use the camera controls or open View celestial data for the full table.`
  }, [bodies.length, buyOrders.length])

  const hasSceneContent = bodies.length > 0 || buyOrders.length > 0

  return (
    <Card {...engagementProps}>
      <div className="flex items-center justify-between gap-2 mb-2">
        <h2 className="text-sm font-medium text-gray-400">Celestial System</h2>
        <div className="flex items-center gap-2 text-xs">
          <span className="text-cyan-400 font-mono">{plural(bodies.length, 'body', 'bodies')}</span>
          {buyOrders.length > 0 && (
            <span className="text-gray-400 font-mono">+{buyOrders.length} incoming</span>
          )}
          {!compact && <MotionPauseButton />}
        </div>
      </div>

      {/* 3D Canvas container - 16:10 aspect ratio */}
      <div
        ref={canvasBoxRef}
        className="relative w-full rounded-lg overflow-hidden"
        style={{ aspectRatio: '16/10', background: '#0f0f14' }}
      >
        {!hasSceneContent ? (
          <div className="absolute inset-0 flex items-center justify-center text-gray-400 text-xs">
            No celestial bodies yet
          </div>
        ) : nearView && (
          <Suspense fallback={
            <LoadingState message="Loading 3D scene..." className="absolute inset-0 flex items-center justify-center text-xs" />
          }>
            <CelestialCanvas
              label={canvasLabel}
              describedBy={compact ? undefined : summaryId}
              frameloop={frameloop}
              canvasActive={canvasActive}
              bodies={bodies}
              buyOrders={buyOrders}
              maxUsdcDeployed={maxUsdcDeployed}
              baseCurrency={baseCurrency}
              quoteCurrency={quoteCurrency}
              motionPaused={motionPaused}
              compact={compact}
              livePrice={livePrice}
              onBodySelect={onBodySelect}
              controlsRef={controlsRef}
              activeBodyId={resolvedActiveBodyId}
              onActiveBodyChange={setActiveBodyId}
            />
          </Suspense>
        )}
      </div>

      {!compact && hasSceneContent && (
        <div className="mt-2 flex items-center justify-between gap-2 flex-wrap">
          <CelestialCameraToolbar controlsRef={controlsRef} />
        </div>
      )}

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
      {!compact && onBodySelect && selectableBodies.length > 0 && (
        <>
          <p className="mt-1 text-2xs text-gray-400">Click a body to filter Open Orders to its take-profit.</p>
          {/* The same filter without a pointer: keyboard and screen reader users pick the body here. */}
          <FormSelect
            className="mt-2 max-w-xs pointer-events-auto"
            label="Filter Open Orders by body"
            value={selectedBody?.tpOrderId ?? ''}
            options={bodyOptions}
            onChange={(tpOrderId) => {
              const target = tpOrderId ? selectableBodies.find(b => b.tpOrderId === tpOrderId) : selectedBody
              setActiveBodyId(tpOrderId && target ? target.id : null)
              if (target) onBodySelect(target)
            }}
          />
        </>
      )}

      {!compact && hasSceneContent && (
        <CelestialDataTable
          summaryId={summaryId}
          summary={[summaryText]}
          bodies={bodies}
          buyOrders={buyOrders}
          maxUsdcDeployed={maxUsdcDeployed}
          baseCurrency={baseCurrency}
          quoteCurrency={quoteCurrency}
          livePrice={livePrice}
          highlightedBodyId={resolvedActiveBodyId}
          onHighlightBody={setActiveBodyId}
          onBodySelect={onBodySelect}
          selectedTpOrderId={selectedTpOrderId}
        />
      )}
    </Card>
  )
}

export default memo(CelestialCard)
