import Card from '../ui/Card'
import LoadingState from '../ui/LoadingState'
import { TOUCH_TARGET_RESET } from '../ui/touchTarget'

/**
 * Shared loading shell for lazy-loaded CelestialVisualization cards.
 * Reserves the exact Card border, header, 16:10 canvas frame, and footer chrome
 * space for both compact (Overview) and full (RegimeDashboard) modes so metrics
 * and PositionCard below do not shift vertically when the 3D chunk resolves.
 */
export default function CelestialLoadingShell({
  compact = false,
  hasSceneContent = true,
  showBodyFilter = false,
  message = 'Loading celestial system...',
  className = '',
}) {
  return (
    <Card
      className={className}
      data-testid="celestial-loading-shell"
      data-compact={String(Boolean(compact))}
    >
      <div className="flex items-center justify-between gap-2 mb-2">
        <div className="text-sm font-medium text-gray-400">Celestial System</div>
        <div aria-hidden="true" className="flex items-center gap-2 text-xs">
          <span className="inline-block h-3.5 w-14 rounded-sm bg-gray-700/70 motion-safe:animate-pulse" />
          {!compact && (
            <span className={`min-h-11 ${TOUCH_TARGET_RESET} inline-flex items-center px-1.5 py-0.5 text-xs border border-gray-700 rounded-sm bg-gray-700/40 text-transparent select-none motion-safe:animate-pulse`}>
              Pause motion
            </span>
          )}
        </div>
      </div>

      {/* 3D Canvas container - 16:10 aspect ratio */}
      <div
        data-testid="celestial-loading-frame"
        className="relative w-full rounded-lg overflow-hidden flex items-center justify-center"
        style={{ aspectRatio: '16/10', background: '#0f0f14' }}
      >
        <LoadingState
          message={message}
          className="text-xs text-gray-400"
        />
      </div>

      {!compact && hasSceneContent && (
        <div aria-hidden="true" className="mt-2 flex items-center justify-between gap-2 flex-wrap">
          <div className="inline-flex items-center gap-1">
            <span className={`min-h-11 ${TOUCH_TARGET_RESET} inline-flex items-center px-1.5 py-0.5 text-xs border border-gray-700 rounded-sm bg-gray-700/40 text-transparent select-none motion-safe:animate-pulse`}>
              Camera controls
            </span>
          </div>
        </div>
      )}

      {/* Tier legend space */}
      <div aria-hidden="true" className="flex flex-wrap gap-x-3 gap-y-1 mt-2 text-2xs">
        <span className="inline-flex items-center gap-1">
          <span className="w-2 h-2 rounded-full bg-gray-700/70 motion-safe:animate-pulse" />
          <span className="rounded-sm bg-gray-700/50 text-transparent select-none motion-safe:animate-pulse">sun ×1</span>
        </span>
        <span className="inline-flex items-center gap-1">
          <span className="w-2 h-2 rounded-full bg-gray-700/70 motion-safe:animate-pulse" />
          <span className="rounded-sm bg-gray-700/50 text-transparent select-none motion-safe:animate-pulse">planet ×2</span>
        </span>
      </div>

      {!compact && showBodyFilter && (
        <div aria-hidden="true">
          <p className="mt-1 text-2xs text-transparent select-none">Filter hint</p>
          <div className="mt-2 max-w-xs">
            <div className="block text-xs text-transparent mb-1 select-none">Filter Open Orders by body</div>
            <div className="w-full px-2 py-1.5 text-sm border border-gray-700 rounded-sm bg-gray-700/40 text-transparent select-none motion-safe:animate-pulse">
              All orders
            </div>
          </div>
        </div>
      )}

      {!compact && hasSceneContent && (
        <div aria-hidden="true" className="mt-2 text-xs">
          <div className="mt-1">
            <span className="inline-block rounded-sm bg-gray-700/50 text-transparent select-none motion-safe:animate-pulse">
              View celestial data
            </span>
          </div>
        </div>
      )}
    </Card>
  )
}
