import { memo, useEffect, useRef, useState } from 'react'
import { formatDuration } from '../../utils/format.mjs'
import { Clock } from '../icons'
import { parseExpiry } from '../../utils/parseExpiry.mjs'
import useMotionPaused from '../../hooks/useMotionPaused'
import { useNow } from '../../hooks/useNow'

// Warning zone thresholds (must match signal-engine.js)
const WARNING_ZONE_H = 8
const NO_TRADE_ZONE_H = 6

const ZONE_ANNOUNCEMENTS = {
  Safe: 'Contract expiry status: Safe',
  Caution: 'Contract expiry warning: Caution — less than 8 hours remaining',
  Critical: 'Contract expiry warning: Critical — less than 6 hours remaining',
  Expired: 'Contract expiry warning: Expired',
}

function getTimeColor(hoursLeft) {
  if (hoursLeft > WARNING_ZONE_H) return { bg: 'bg-green-500', border: 'border-green-500/30', text: 'text-green-400', label: 'Safe' }
  if (hoursLeft >= NO_TRADE_ZONE_H) return { bg: 'bg-yellow-500', border: 'border-yellow-500/30', text: 'text-yellow-400', label: 'Caution' }
  return { bg: 'bg-red-500', border: 'border-red-500/30', text: 'text-red-300', label: 'Critical', pulse: true }
}

function TimeWarningBanner({ timeRemaining, expiry }) {
  const [motionPaused] = useMotionPaused()
  const [announcement, setAnnouncement] = useState({ text: '', revision: 0 })
  const prevZoneRef = useRef(null)
  // Own 1s clock: without a fresh tick the countdown must still advance from expiry.
  const now = useNow()

  const hasInput = Boolean(timeRemaining || expiry)
  const expiryMs = hasInput ? parseExpiry(expiry) : NaN
  const msLeft = hasInput ? (timeRemaining ?? (Number.isFinite(expiryMs) ? expiryMs - now : NaN)) : NaN
  const isValid = hasInput && Number.isFinite(msLeft)
  const isExpired = isValid && msLeft <= 0
  const hoursLeft = isValid && !isExpired ? msLeft / 3600000 : NaN
  const colors = isValid && !isExpired ? getTimeColor(hoursLeft) : null
  const zone = !isValid ? null : (isExpired ? 'Expired' : colors.label)

  useEffect(() => {
    if (!zone) {
      prevZoneRef.current = null
      return
    }
    if (prevZoneRef.current !== null && prevZoneRef.current !== zone) {
      setAnnouncement((prev) => ({
        text: ZONE_ANNOUNCEMENTS[zone] ?? '',
        revision: prev.revision + 1,
      }))
    }
    prevZoneRef.current = zone
  }, [zone])

  if (!isValid) return null

  const liveRegion = (
    <div
      data-testid="time-warning-live"
      role="status"
      aria-live="polite"
      aria-atomic="true"
      className="sr-only"
    >
      <span key={announcement.revision}>{announcement.text}</span>
    </div>
  )

  if (isExpired) {
    return (
      <>
        {liveRegion}
        <div className="rounded-lg border border-gray-700 bg-gray-800/50 p-3 flex items-center gap-3">
          {/* eslint-disable-next-line no-restricted-syntax -- icon-only element */}
          <Clock size={16} className="text-gray-500" aria-hidden="true" />
          <span className="text-sm text-gray-400">Contract has expired — signals are not expiry-gated until you set the contract you are trading in Contract Setup</span>
        </div>
      </>
    )
  }

  // Progress bar: show time remaining relative to the 8h warning zone reference
  const MAX_DISPLAY_MS = WARNING_ZONE_H * 3600000
  const progressPct = Math.max(0, Math.min(100, (msLeft / MAX_DISPLAY_MS) * 100))

  return (
    <>
      {liveRegion}
      <div className={`rounded-lg border ${colors.border} bg-gray-800/50 p-3`}>
        <div className="flex items-center justify-between mb-2">
          <div className="flex items-center gap-2">
            <Clock size={16} className={colors.text} aria-hidden="true" />
            <span className="text-sm font-medium text-white">Time Remaining</span>
            <span className={`px-1.5 py-0.5 text-xs rounded-sm ${colors.text} bg-gray-700`}>{colors.label}</span>
            {colors.pulse && (
              <span
                data-testid="time-warning-critical-dot"
                aria-hidden="true"
                className={`w-2 h-2 rounded-full bg-red-500${motionPaused ? '' : ' animate-bounded-pulse'}`}
              />
            )}
          </div>
          <span className={`text-lg font-mono font-bold ${colors.text}`}>
            {formatDuration(msLeft, 'clock')}
          </span>
        </div>
        <div className="w-full bg-gray-700 rounded-full h-2">
          <div
            className={`${colors.bg} h-2 rounded-full transition-all duration-1000`}
            style={{ width: `${progressPct}%` }}
          />
        </div>
      </div>
    </>
  )
}

export default memo(TimeWarningBanner)
